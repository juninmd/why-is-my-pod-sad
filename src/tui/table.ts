import { sadness } from "../collect.ts";
import { analyze } from "../rules.ts";
import { readyAddresses } from "../service-rules.ts";
import type { EndpointSlice, Service } from "../service-types.ts";
import type { Finding, Pod } from "../types.ts";

/** Linhas das listas da TUI. Tudo aqui é função pura sobre o que o kubectl devolveu. */

/** `busy` é transição normal (subindo, saindo): aparece, mas não conta como triste. */
export type Mood = "critical" | "warn" | "busy" | "ok";

export interface Row {
  key: string;
  name: string;
  namespace?: string;
  cells: string[];
  mood: Mood;
  /** O veredito das regras só com o status; o diagnóstico completo lê eventos e logs. */
  verdict?: Pick<Finding, "title" | "detail" | "hint">;
  pod?: Pod;
  service?: Service;
}

export interface Table {
  columns: string[];
  rows: Row[];
}

const MOOD_ORDER: Record<Mood, number> = { critical: 0, warn: 1, busy: 2, ok: 3 };

/** Tristes primeiro; empate por namespace e nome, para a lista não dançar a cada atualização. */
export const bySadness = (a: Row, b: Row): number =>
  MOOD_ORDER[a.mood] - MOOD_ORDER[b.mood] || byName(a, b);

export const byName = (a: Row, b: Row): number =>
  (a.namespace ?? "").localeCompare(b.namespace ?? "") || a.name.localeCompare(b.name);

/** Idade no formato do kubectl: 45s, 12m, 5h, 3d. */
export function shortAge(iso: string | undefined, now: number): string {
  const s = Math.floor((now - Date.parse(iso ?? "")) / 1000);
  if (Number.isNaN(s)) return "?";
  if (s < 120) return `${Math.max(0, s)}s`;
  if (s < 7200) return `${Math.floor(s / 60)}m`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** A coluna STATUS do `kubectl get pods`, a partir do JSON. */
export function podStatus(pod: Pod): string {
  if (pod.metadata.deletionTimestamp) return "Terminating";
  const init = pod.status.initContainerStatuses ?? [];
  const sidecars = new Set(
    (pod.spec.initContainers ?? []).filter((c) => c.restartPolicy === "Always").map((c) => c.name),
  );
  const blocked = init.findIndex((s) =>
    sidecars.has(s.name) ? !s.started : s.state?.terminated?.exitCode !== 0,
  );
  const blocker = init[blocked];
  if (blocker) {
    const why = blocker.state?.terminated?.reason ?? blocker.state?.waiting?.reason;
    return why && why !== "PodInitializing" ? `Init:${why}` : `Init:${blocked}/${init.length}`;
  }
  const statuses = pod.status.containerStatuses ?? [];
  const waiting = statuses.find((s) => s.state?.waiting?.reason)?.state?.waiting?.reason;
  if (waiting) return waiting;
  const running = statuses.some((s) => s.state?.running);
  const ended = statuses.find((s) => s.state?.terminated && s.state.terminated.exitCode !== 0) ??
    (running ? undefined : statuses.find((s) => s.state?.terminated));
  if (ended?.state?.terminated) {
    return ended.state.terminated.reason ?? `ExitCode:${ended.state.terminated.exitCode ?? "?"}`;
  }
  return pod.status.reason ?? pod.status.phase ?? "Unknown";
}

/** Tempo que um pod novo tem para subir antes de "ainda não está pronto" virar problema. */
const STARTING_MS = 60_000;
/** Folga depois do prazo de encerramento antes de "Terminating" virar "preso". */
const ENDING_MS = 30_000;

export function podRow(pod: Pod, now: number): Row {
  const score = sadness(pod);
  const statuses = [
    ...(pod.status.initContainerStatuses ?? []),
    ...(pod.status.containerStatuses ?? []),
  ];
  const failing = statuses.some(
    (s) =>
      (s.restartCount ?? 0) > 0 ||
      !["ContainerCreating", "PodInitializing", undefined].includes(s.state?.waiting?.reason) ||
      (s.state?.terminated && s.state.terminated.exitCode !== 0),
  );
  const starting =
    !failing &&
    ["Pending", "Running"].includes(pod.status.phase ?? "") &&
    now - Date.parse(pod.metadata.creationTimestamp ?? "") < STARTING_MS;
  // deletionTimestamp já é o prazo: hora do delete + grace period.
  const ending =
    pod.metadata.deletionTimestamp !== undefined &&
    now < Date.parse(pod.metadata.deletionTimestamp) + ENDING_MS;

  const worst = analyze({ pod, events: [], logs: {} }).find((f) => f.severity !== "info");
  let mood: Mood = "ok";
  if (score > 0 && (starting || ending)) mood = "busy";
  else if (score >= 50) mood = "critical";
  // Um ou outro restart antigo (score 10) num pod de pé não é notícia: a coluna RESTARTS já conta.
  else if (score >= 30 || worst) mood = "warn";

  const own = pod.status.containerStatuses ?? [];
  const restarts = Math.max(0, ...statuses.map((s) => s.restartCount ?? 0));
  return {
    key: `${pod.metadata.namespace}/${pod.metadata.name}`,
    name: pod.metadata.name,
    namespace: pod.metadata.namespace,
    cells: [
      pod.metadata.name,
      `${own.filter((s) => s.ready).length}/${pod.spec.containers.length}`,
      podStatus(pod),
      String(restarts),
      shortAge(pod.metadata.creationTimestamp, now),
    ],
    mood,
    ...(mood !== "ok" && mood !== "busy" && worst ? { verdict: worst } : {}),
    pod,
  };
}

export const podTable = (pods: Pod[], now: number): Table => ({
  columns: ["NAME", "READY", "STATUS", "RESTARTS", "AGE"],
  rows: pods.map((p) => podRow(p, now)),
});

type OwnedSlice = EndpointSlice & { metadata: { labels?: Record<string, string> } };

/** `slices` null = o kubectl não conseguiu ler: endpoint desconhecido não é endpoint zero. */
export function serviceTable(services: Service[], slices: OwnedSlice[] | null, now: number): Table {
  const bySvc = Map.groupBy(
    slices ?? [],
    (s) => `${s.metadata.namespace}/${s.metadata.labels?.["kubernetes.io/service-name"] ?? ""}`,
  );
  return {
    columns: ["NAME", "TYPE", "CLUSTER-IP", "PORTS", "ENDPOINTS", "AGE"],
    rows: services.map((service) => {
      const { name, namespace, creationTimestamp } = service.metadata;
      const type = service.spec.type ?? "ClusterIP";
      const key = `${namespace}/${name}`;
      const ready = slices ? readyAddresses(bySvc.get(key) ?? []) : undefined;
      // Sem selector o endpoint é manual, e ExternalName não tem: não há pod a cobrar.
      const expected = type !== "ExternalName" && Object.keys(service.spec.selector ?? {}).length > 0;
      const sad = expected && ready === 0;
      return {
        key,
        name,
        namespace,
        cells: [
          name,
          type,
          service.spec.clusterIP ?? "",
          (service.spec.ports ?? []).map((p) => `${p.port}→${p.targetPort ?? p.port}`).join(" "),
          ready === undefined ? "?" : String(ready),
          shortAge(creationTimestamp, now),
        ],
        mood: sad ? "critical" : "ok",
        ...(sad && {
          verdict: {
            title: "Nenhum endpoint pronto: o tráfego para este Service não chega em ninguém",
            detail: "",
            hint: "Enter mostra se o problema é o selector, a readiness dos pods ou a porta.",
          },
        }),
        service,
      };
    }),
  };
}

/**
 * Tabela em texto do `kubectl get`. Serve para qualquer recurso, CRD incluído: quem escolhe as
 * colunas é o servidor. O alinhamento vem do cabeçalho, porque há célula vazia e nome com espaço.
 * `namespace` é o da leitura; sem ele a lista é do cluster todo, e o kubectl põe NAMESPACE na frente.
 */
export function parseTable(text: string, namespace?: string): Table {
  const lines = text.split("\n").filter((l) => l.trim());
  const header = lines[0];
  if (!header) return { columns: [], rows: [] };
  const starts = [...header.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ at: m.index, title: m[0] }));
  const cellsOf = (line: string) => {
    const chars = [...line];
    return starts.map((s, i) => chars.slice(s.at, starts[i + 1]?.at).join("").trim());
  };
  const titles = starts.map((s) => s.title);
  // Um CRD pode ter uma coluna própria chamada NAMESPACE, que fala de outra coisa.
  const nsAt = !namespace && titles[0] === "NAMESPACE" ? 0 : -1;
  const nameAt = Math.max(0, titles.indexOf("NAME"));
  return {
    columns: titles.filter((_, i) => i !== nsAt),
    rows: lines.slice(1).map((line) => {
      const cells = cellsOf(line);
      const ns = nsAt >= 0 ? cells[nsAt] : namespace;
      const name = cells[nameAt] ?? "";
      return {
        key: `${ns ?? ""}/${name}`,
        name,
        ...(ns ? { namespace: ns } : {}),
        cells: cells.filter((_, i) => i !== nsAt),
        mood: moodOf(titles, cells),
      };
    }),
  };
}

export interface KubeEvent {
  metadata?: { uid?: string; namespace?: string; creationTimestamp?: string };
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  lastTimestamp?: string | null;
  eventTime?: string | null;
  series?: { count?: number; lastObservedTime?: string };
  involvedObject?: { kind?: string; name?: string; namespace?: string };
}

/** Evento do scheduler só traz `eventTime`: pelo `lastTimestamp` ele pareceria o mais velho. */
const lastSeen = (e: KubeEvent): string =>
  e.series?.lastObservedTime ?? e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? "";

/** Do mais novo para o mais velho. */
export function eventTable(events: KubeEvent[], now: number): Table {
  const sorted = [...events].sort((a, b) => Date.parse(lastSeen(b) || "0") - Date.parse(lastSeen(a) || "0"));
  return {
    columns: ["LAST SEEN", "TYPE", "REASON", "OBJECT", "MESSAGE"],
    rows: sorted.map((e, i) => {
      const { kind = "", name = "", namespace } = e.involvedObject ?? {};
      const object = `${kind.toLowerCase()}/${name}`;
      const times = e.series?.count ?? e.count ?? 1;
      return {
        key: e.metadata?.uid ?? `${i}`,
        name: object,
        ...((namespace ?? e.metadata?.namespace) ? { namespace: namespace ?? e.metadata?.namespace } : {}),
        cells: [
          shortAge(lastSeen(e), now),
          e.type ?? "",
          e.reason ?? "",
          object,
          `${times > 1 ? `(${times}x) ` : ""}${e.message ?? ""}`,
        ],
        mood: e.type === "Warning" ? "warn" : "ok",
      };
    }),
  };
}

const CRITICAL = /^(NotReady|Failed|Lost|Degraded|Missing|Error|Evicted|False)$/;
const WARN = /^(Pending|Terminating|OutOfSync|Released|SchedulingDisabled|Unknown|Suspended)$/;

/** Humor de um recurso sem regra própria: o que as colunas do kubectl já deixam ver. */
export function moodOf(columns: string[], cells: string[]): Mood {
  const get = (title: string) => cells[columns.indexOf(title)] ?? "";
  let mood: Mood = "ok";
  const worsen = (m: Mood) => {
    if (MOOD_ORDER[m] < MOOD_ORDER[mood]) mood = m;
  };
  const replicas = (ready: number, wanted: number) => {
    if (ready < wanted) worsen(ready === 0 ? "critical" : "warn");
  };
  const fraction = /^(\d+)\/(\d+)$/.exec(get("READY"));
  if (fraction) replicas(Number(fraction[1]), Number(fraction[2]));
  // DaemonSet e ReplicaSet mostram números soltos em vez de "1/3".
  if (columns.includes("DESIRED") && columns.includes("READY")) {
    replicas(Number(get("READY")), Number(get("DESIRED")));
  }
  // STATUS, SYNC STATUS e HEALTH STATUS (Argo CD), READY=False (cert-manager e outros CRDs).
  for (const [i, title] of columns.entries()) {
    if (!/STATUS$|^READY$|^HEALTHY$/.test(title)) continue;
    for (const word of (cells[i] ?? "").split(",")) {
      if (CRITICAL.test(word)) worsen("critical");
      else if (WARN.test(word)) worsen("warn");
    }
  }
  if (/<unknown>/.test(get("TARGETS"))) worsen("warn");
  return mood;
}

export interface ApiResource {
  name: string;
  shortNames: string[];
  group: string;
  namespaced: boolean;
  kind: string;
}

/** `kubectl api-resources`: o que este cluster tem, para completar e resolver apelidos. */
export function parseApiResources(text: string): ApiResource[] {
  const { columns, rows } = parseTable(text);
  const at = (title: string) => columns.indexOf(title);
  return rows.map(({ cells }) => {
    const apiVersion = cells[at("APIVERSION")] ?? "";
    return {
      name: cells[at("NAME")] ?? "",
      shortNames: (cells[at("SHORTNAMES")] ?? "").split(",").filter(Boolean),
      group: apiVersion.includes("/") ? (apiVersion.split("/")[0] ?? "") : "",
      namespaced: cells[at("NAMESPACED")] === "true",
      kind: cells[at("KIND")] ?? "",
    };
  });
}

/** Apelidos que funcionam mesmo quando o `api-resources` não respondeu. */
const ALIASES: Record<string, string> = {
  po: "pods", pod: "pods",
  svc: "services", service: "services",
  deploy: "deployments", deployment: "deployments", dp: "deployments",
  sts: "statefulsets", statefulset: "statefulsets",
  ds: "daemonsets", daemonset: "daemonsets",
  rs: "replicasets", replicaset: "replicasets",
  ing: "ingresses", ingress: "ingresses",
  cm: "configmaps", configmap: "configmaps",
  sec: "secrets", secret: "secrets",
  no: "nodes", node: "nodes",
  ev: "events", event: "events",
  job: "jobs", cj: "cronjobs", cronjob: "cronjobs",
  ns: "namespaces", namespace: "namespaces",
};

/** O que a pessoa digitou depois de `:` -> recurso do kubectl; undefined quando não existe. */
export function resolveKind(typed: string, resources: ApiResource[]): string | undefined {
  const q = typed.toLowerCase();
  // Nada de flag, lista separada por vírgula ou "all" (várias tabelas numa saída só).
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(q) || q === "all") return undefined;
  if (ALIASES[q]) return ALIASES[q];
  const hit = resources.find(
    (r) => r.name === q || r.shortNames.includes(q) || r.kind.toLowerCase() === q,
  );
  // Dois grupos com o mesmo nome (Service do Kubernetes e do Knative): sem o grupo, o kubectl
  // escolheria por conta própria qual deles listar, editar ou apagar.
  if (hit) {
    const alone = resources.filter((r) => r.name === hit.name).length === 1;
    return alone || !hit.group ? hit.name : `${hit.name}.${hit.group}`;
  }
  if (resources.some((r) => `${r.name}.${r.group}` === q)) return q;
  return resources.length ? undefined : q;
}
