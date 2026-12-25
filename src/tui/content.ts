import { readyAddresses } from "../service-rules.ts";
import type { Finding, Severity } from "../types.ts";
import type { DiagnosisScreen, TextScreen } from "./state.ts";
import { bold, cyan, dim, green, red, wrap, yellow } from "./style.ts";
import { podStatus } from "./table.ts";

/** O texto rolável de uma tela, já quebrado na largura do terminal. */
export interface Content {
  lines: string[];
  /** Índices das linhas que batem com a busca. */
  matches: number[];
}

const PAINT: Record<Severity, (s: string) => string> = { critical: red, warn: yellow, info: cyan };
const ICON: Record<Severity, string> = { critical: "✖", warn: "▲", info: "•" };

/** Recalcular 5 mil linhas de log a cada tecla pesaria; só refaz quando algo que importa muda. */
const cache = new WeakMap<object, { key: string; value: Content }>();

export function content(screen: DiagnosisScreen | TextScreen, cols: number): Content {
  const source = screen.type === "diagnosis" ? screen.findings : screen.lines;
  if (!source) return { lines: [], matches: [] };
  const key = screen.type === "text" ? `${cols}|${screen.wrap}|${screen.search}` : String(cols);
  const hit = cache.get(source);
  if (hit?.key === key) return hit.value;
  const value =
    screen.type === "diagnosis"
      ? { lines: diagnosisLines(screen, cols), matches: [] }
      : textContent(screen, cols);
  cache.set(source, { key, value });
  return value;
}

function textContent(screen: TextScreen, cols: number): Content {
  const lines: string[] = [];
  const matches: number[] = [];
  const q = screen.search.toLowerCase();
  for (const line of screen.lines ?? []) {
    if (q && line.toLowerCase().includes(q)) matches.push(lines.length);
    // Texto ASCII curto é a maioria: não paga o custo de quebrar.
    if (!screen.wrap || line.length * 2 <= cols) lines.push(line);
    else lines.push(...wrap(line, cols));
  }
  return { lines, matches };
}

function diagnosisLines(screen: DiagnosisScreen, cols: number): string[] {
  const findings = screen.findings ?? [];
  const out: string[] = [];
  const inner = Math.max(20, cols - 6);
  const add = (indent: string, text: string, paint: (s: string) => string = (s) => s) => {
    for (const line of wrap(text, inner)) out.push(indent + paint(line));
  };

  out.push(...wrap(summary(screen), cols - 2).map((l) => ` ${dim(l)}`), "");

  const [first] = findings;
  if (!first || first.severity === "info") {
    const what = screen.service ? "Este Service" : "Este pod";
    // "healthy" com outro título = nenhuma regra bateu, mas nem tudo está pronto.
    const unknown = first?.id === "healthy" && !/não está triste/.test(first.title);
    out.push(unknown ? ` ${yellow(`? ${first?.title}`)}` : ` ${green(`✔ ${what} não está triste`)}`);
  }
  for (const f of findings) {
    if (f.id !== "healthy") add(" ", `${ICON[f.severity]} ${f.title}`, (s) => bold(PAINT[f.severity](s)));
    finding(f, add, out, inner);
    out.push("");
  }
  return out;
}

function finding(
  f: Finding,
  add: (indent: string, text: string, paint?: (s: string) => string) => void,
  out: string[],
  inner: number,
): void {
  if (f.detail) add("   ", f.detail);
  if (f.hint) {
    const [head = "", ...rest] = wrap(f.hint, inner - 2);
    out.push(`   ${cyan("→")} ${head}`, ...rest.map((l) => `     ${l}`));
  }
  const evidence = (f.evidence ?? []).flatMap((e) => e.split("\n"));
  if (evidence.length) {
    out.push(dim("   ┌─"));
    for (const line of evidence) add(dim("   │ "), line, dim);
    out.push(dim("   └─"));
  }
}

function summary(screen: DiagnosisScreen): string {
  if (screen.pod) {
    const { pod } = screen.pod;
    const own = pod.status.containerStatuses ?? [];
    const restarts = Math.max(0, ...own.map((s) => s.restartCount ?? 0));
    return [
      podStatus(pod),
      `${own.filter((s) => s.ready).length}/${pod.spec.containers.length} ready`,
      `${restarts} restart(s)`,
      `nó ${pod.spec.nodeName ?? "(nenhum)"}`,
      pod.spec.containers.map((c) => c.image).join(", "),
    ].join(" · ");
  }
  if (screen.service) {
    const { service, endpointSlices, pods, ingresses } = screen.service;
    const ports = (service.spec.ports ?? []).map((p) => `${p.port}→${p.targetPort ?? p.port}`);
    return [
      service.spec.type ?? "ClusterIP",
      `${readyAddresses(endpointSlices)} endpoint(s) prontos`,
      `${pods.length} pod(s) no selector`,
      `portas ${ports.join(" ") || "(nenhuma)"}`,
      ...(ingresses.length ? [`${ingresses.length} ingress`] : []),
    ].join(" · ");
  }
  return "";
}
