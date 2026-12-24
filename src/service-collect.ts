import { kubectlJson, kubectlSoft, kubectlTry, type Target } from "./kubectl.ts";
import { readyAddresses } from "./service-rules.ts";
import type { EndpointSlice, Ingress, Service, ServiceSnapshot } from "./service-types.ts";
import type { EventLite, Pod } from "./types.ts";

interface List<T> {
  items?: T[];
}

/** Lists optional data; failure is recorded so the rules never read "empty" as evidence. */
async function readList<T>(
  args: string[],
  t: Target,
  label: string,
  unavailable: string[],
): Promise<T[]> {
  const res = await kubectlTry([...args, "-o", "json"], t);
  if ("error" in res) {
    unavailable.push(`${label}: ${res.error}`);
    return [];
  }
  try {
    return (JSON.parse(res.out) as List<T>).items ?? [];
  } catch {
    unavailable.push(`${label}: saída do kubectl não é JSON válido`);
    return [];
  }
}

const selectorArg = (selector: Record<string, string>) =>
  Object.entries(selector)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");

export async function resolveService(query: string, t: Target): Promise<Service> {
  try {
    return await kubectlJson<Service>(["get", "service", query], t);
  } catch {
    const list = await kubectlJson<List<Service>>(["get", "services"], t);
    const items = list.items ?? [];
    const hit = items.find(
      (s) => s.metadata.name.startsWith(query) || s.metadata.name.includes(query),
    );
    if (!hit) {
      throw new Error(
        `nenhum Service bate com "${query}" em "${t.namespace}". Disponíveis: ${items
          .map((s) => s.metadata.name)
          .slice(0, 10)
          .join(", ")}`,
      );
    }
    return hit;
  }
}

/** Ingresses do namespace que citam este Service em algum backend. */
export function ingressesFor(ingresses: Ingress[], serviceName: string): Ingress[] {
  return ingresses.filter((ing) =>
    (ing.spec.rules ?? []).some((r) =>
      (r.http?.paths ?? []).some((p) => p.backend?.service?.name === serviceName),
    ),
  );
}

export async function collectService(service: Service, t: Target): Promise<ServiceSnapshot> {
  const scoped: Target = { ...t, namespace: service.metadata.namespace };
  const name = service.metadata.name;
  const selector = service.spec.selector ?? {};

  const unavailable: string[] = [];
  const [slices, pods, ingressList, secretList, events] = await Promise.all([
    readList<EndpointSlice>(
      ["get", "endpointslices", "-l", `kubernetes.io/service-name=${name}`],
      scoped,
      "endpointSlices",
      unavailable,
    ),
    readList<Pod>(["get", "pods"], scoped, "pods", unavailable),
    readList<Ingress>(["get", "ingresses"], scoped, "ingresses", unavailable),
    kubectlSoft(["get", "secrets", "--no-headers"], scoped),
    readList<EventLite>(
      ["get", "events", "--field-selector", `involvedObject.name=${name}`],
      scoped,
      "eventos",
      unavailable,
    ),
  ]);

  const keys = Object.keys(selector);
  const matches = keys.length
    ? pods.filter((p) => keys.every((k) => p.metadata.labels?.[k] === selector[k]))
    : [];
  const matchNames = new Set(matches.map((p) => p.metadata.name));

  return {
    service,
    endpointSlices: slices,
    pods: matches,
    otherPods: pods
      .filter((p) => !matchNames.has(p.metadata.name))
      .map((p) => ({ name: p.metadata.name, labels: p.metadata.labels ?? {} })),
    ingresses: ingressesFor(ingressList, name),
    secretNames:
      secretList === null
        ? null
        : secretList
            .split("\n")
            .map((l) => l.trim().split(/\s+/)[0] ?? "")
            .filter(Boolean),
    events,
    ...(unavailable.length ? { unavailable } : {}),
  };
}

export interface SadService {
  name: string;
  namespace: string;
  type: string;
  score: number;
  note: string;
}

/** Service "triste": sem endpoint pronto, com parte das réplicas fora ou LoadBalancer sem IP. */
export function serviceSadness(service: Service, slices: EndpointSlice[]): { score: number; note: string } {
  const type = service.spec.type ?? "ClusterIP";
  // Sem selector o endpoint é manual (ou não existe, no ExternalName): não há pod a cobrar.
  if (type === "ExternalName" || !Object.keys(service.spec.selector ?? {}).length) {
    return { score: 0, note: "" };
  }
  const ready = readyAddresses(slices);
  // Pod em Terminating sai do balanceamento de propósito; não é réplica faltando.
  const known = readyAddresses(
    slices.map((s) => ({
      ...s,
      endpoints: (s.endpoints ?? [])
        .filter((e) => !e.conditions?.terminating)
        .map((e) => ({ ...e, conditions: { ...e.conditions, ready: true } })),
    })),
  );
  if (!ready) {
    return {
      score: 70,
      note: known ? `nenhum endpoint pronto (${known} fora)` : "nenhum endpoint",
    };
  }
  if (ready < known) return { score: 10, note: `${ready} de ${known} endpoints prontos` };
  if (type === "LoadBalancer" && !service.status?.loadBalancer?.ingress?.length) {
    return { score: 10, note: "LoadBalancer sem IP externo" };
  }
  return { score: 0, note: "" };
}

/** Só os Services tristes, do pior para o melhor. */
export function rankServices(services: Service[], slices: EndpointSlice[]): SadService[] {
  const byService = new Map<string, EndpointSlice[]>();
  for (const slice of slices) {
    const owner = slice.metadata.labels?.["kubernetes.io/service-name"];
    if (!owner) continue;
    const key = `${slice.metadata.namespace}/${owner}`;
    byService.set(key, [...(byService.get(key) ?? []), slice]);
  }
  return services
    .map((s) => ({
      name: s.metadata.name,
      namespace: s.metadata.namespace,
      type: s.spec.type ?? "ClusterIP",
      ...serviceSadness(s, byService.get(`${s.metadata.namespace}/${s.metadata.name}`) ?? []),
    }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

export async function scanServices(
  t: Target,
  opts: { allNamespaces: boolean; selector?: string },
): Promise<SadService[]> {
  const scope = opts.allNamespaces ? ["--all-namespaces"] : [];
  const target = opts.allNamespaces ? { context: t.context } : t;
  // As duas leituras são obrigatórias: sem as slices todo Service pareceria sem endpoint.
  const [services, slices] = await Promise.all([
    kubectlJson<List<Service>>(
      ["get", "services", ...scope, ...(opts.selector ? ["-l", opts.selector] : [])],
      target,
    ),
    kubectlJson<List<EndpointSlice>>(["get", "endpointslices", ...scope], target),
  ]);
  return rankServices(services.items ?? [], slices.items ?? []);
}

export { selectorArg };
