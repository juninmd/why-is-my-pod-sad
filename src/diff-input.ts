import { analyze } from "./rules.ts";
import { analyzeService, readyAddresses } from "./service-rules.ts";
import type { ServiceSnapshot } from "./service-types.ts";
import type { Finding, Pod, PodSnapshot } from "./types.ts";

export type Kind = "pod" | "service";

export interface Diagnosis {
  kind: Kind;
  name: string;
  namespace: string;
  findings: Finding[];
  state: Record<string, string>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function validFindings(value: unknown): Finding[] {
  if (!Array.isArray(value)) throw new Error("findings precisa ser uma lista");
  for (const f of value) {
    if (
      !isObject(f) ||
      typeof f.id !== "string" ||
      typeof f.title !== "string" ||
      !["critical", "warn", "info"].includes(String(f.severity))
    ) {
      throw new Error("finding inválido no JSON");
    }
  }
  return value as Finding[];
}

function podState(snap: PodSnapshot): Record<string, string> {
  const { pod } = snap;
  const statuses = [
    ...(pod.status.initContainerStatuses ?? []),
    ...(pod.status.containerStatuses ?? []),
  ];
  const ready = (pod.status.containerStatuses ?? []).filter((s) => s.ready).length;
  const total = (pod.spec?.containers ?? []).length;
  const restarts = Math.max(0, ...statuses.map((s) => s.restartCount ?? 0));
  return {
    phase: pod.status?.phase ?? "?",
    ready: `${ready}/${total}`,
    restarts: String(restarts),
    node: pod.spec?.nodeName ?? "(nenhum)",
  };
}

function serviceState(snap: ServiceSnapshot): Record<string, string> {
  const { service } = snap;
  return {
    type: service.spec?.type ?? "ClusterIP",
    endpoints: String(readyAddresses(snap.endpointSlices ?? [])),
    pods: String((snap.pods ?? []).length),
    ingresses: String((snap.ingresses ?? []).length),
  };
}

function fromPod(snap: PodSnapshot, findings: Finding[]): Diagnosis {
  return {
    kind: "pod",
    name: snap.pod.metadata.name,
    namespace: snap.pod.metadata.namespace,
    findings,
    state: podState(snap),
  };
}

function fromService(snap: ServiceSnapshot, findings: Finding[]): Diagnosis {
  return {
    kind: "service",
    name: snap.service.metadata.name,
    namespace: snap.service.metadata.namespace,
    findings,
    state: serviceState(snap),
  };
}

/** Parse any supported JSON (wimps --json, snapshot, raw Pod) into a diagnosis. */
export function parseDiagnosis(raw: unknown): Diagnosis {
  if (Array.isArray(raw)) {
    throw new Error("a lista do scan não é suportada: use um diagnóstico de pod ou Service");
  }
  if (!isObject(raw)) throw new Error("JSON precisa ser um objeto");

  if ("findings" in raw && "snapshot" in raw) {
    const findings = validFindings(raw.findings);
    const snap = raw.snapshot;
    if (!isObject(snap)) throw new Error("snapshot inválido");
    if ("service" in snap) return fromService(snap as unknown as ServiceSnapshot, findings);
    if ("pod" in snap) return fromPod(snap as unknown as PodSnapshot, findings);
    throw new Error("snapshot não contém pod nem service");
  }
  if ("service" in raw) {
    const snap = raw as unknown as ServiceSnapshot;
    return fromService(snap, analyzeService(snap));
  }
  if ("pod" in raw) {
    const snap = raw as unknown as PodSnapshot;
    return fromPod(snap, analyze(snap));
  }
  if ("metadata" in raw && "spec" in raw && "status" in raw) {
    const snap: PodSnapshot = { pod: raw as unknown as Pod, events: [], logs: {} };
    return fromPod(snap, analyze(snap));
  }
  throw new Error("JSON não parece um diagnóstico, snapshot ou pod do kubectl");
}
