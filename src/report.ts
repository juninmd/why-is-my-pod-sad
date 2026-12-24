#!/usr/bin/env bun
import { analyze } from "./rules.ts";
import { analyzeService, readyAddresses } from "./service-rules.ts";
import type { ServiceSnapshot } from "./service-types.ts";
import type { Finding, Pod, PodSnapshot, Severity } from "./types.ts";

export interface ScanRow {
  name: string;
  namespace?: string;
  phase: string;
  score?: number;
  note?: string;
}

const HELP = `
wimps-report — transforma um diagnóstico do wimps em relatório Markdown

  wimps-report <arquivo.json>        lê um snapshot/JSON salvo e imprime Markdown
  wimps-report -                    lê o JSON do stdin
  wimps-api ... | wimps-report      encadeia com a saída --json ou o scan

opções:
  -o, --output <arquivo.md>  grava o relatório em vez de imprimir
  -h, --help

aceita: saída de \`wimps --json\` ({findings, snapshot}), snapshot de pod/Service
cru, \`kubectl get pod -o json\` e a lista JSON do scan do namespace.
exit: 0 relatório gerado · 3 entrada inválida
`;

const ICON: Record<Severity, string> = { critical: "✖", warn: "▲", info: "•" };
const LABEL: Record<Severity, string> = { critical: "crítico", warn: "aviso", info: "info" };

/** Remove ANSI/control chars so cluster text cannot inject escapes or break markdown layout. */
function clean(input: unknown): string {
  return String(input ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** Single-line, HTML-safe inline markdown for cluster-provided strings. */
function inline(input: unknown): string {
  return clean(input)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\\/g, "\\\\")
    .replace(/([`*_[\]|])/g, "\\$1");
}

/** Hints contain intentional inline code; HTML is neutralized outside code spans only. */
function prose(input: unknown): string {
  return clean(input)
    .trim()
    .replace(/\n+/g, " ")
    .split(/(`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    )
    .join("");
}

/** A fenced block whose fence is longer than any backtick run inside the evidence. */
function codeBlock(text: string, lang = "text"): string[] {
  const body = clean(text).replace(/\n+$/, "");
  const runs = body.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  return [`${fence}${lang}`, ...body.split("\n"), fence];
}

function cell(input: unknown): string {
  return clean(input)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\|/g, "\\|");
}

function shQuote(value: string): string {
  if (/^[A-Za-z0-9._/@:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function worstOf(findings: Finding[]): Finding | undefined {
  return findings[0];
}

function findingHeading(f: Finding): string {
  return `### ${ICON[f.severity]} ${inline(f.title)} (\`${inline(f.id)}\`)`;
}

function renderFindings(findings: Finding[]): string[] {
  const lines: string[] = [];
  for (const f of findings) {
    lines.push(findingHeading(f));
    lines.push("");
    lines.push(`**Severidade:** ${LABEL[f.severity]} (${f.severity})`);
    lines.push("");
    if (f.detail) {
      lines.push(`**Detalhe:** ${prose(f.detail)}`);
      lines.push("");
    }
    if (f.hint) {
      lines.push(`**Próximo passo:** ${prose(f.hint)}`);
      lines.push("");
    }
    if (f.evidence?.length) {
      lines.push("**Evidência:**");
      lines.push("");
      lines.push(...codeBlock(f.evidence.join("\n")));
      lines.push("");
    }
  }
  return lines;
}

export function renderPodReport(snap: PodSnapshot, findings: Finding[]): string {
  const { pod } = snap;
  const statuses = [
    ...(pod.status.initContainerStatuses ?? []),
    ...(pod.status.containerStatuses ?? []),
  ];
  const ready = (pod.status.containerStatuses ?? []).filter((s) => s.ready).length;
  const total = (pod.spec.containers ?? []).length;
  const restarts = Math.max(0, ...statuses.map((s) => s.restartCount ?? 0));
  const worst = worstOf(findings);
  const name = pod.metadata.name;
  const ns = pod.metadata.namespace;
  const lines: string[] = [];

  lines.push(`# 🩹 Pod \`${inline(name)}\` · ns/\`${inline(ns)}\``);
  lines.push("");
  if (worst && worst.id !== "healthy") {
    lines.push(`> ${ICON[worst.severity]} **${inline(worst.title)}**`);
  } else {
    lines.push("> ✔ **Este pod não está triste**");
  }
  lines.push("");
  lines.push(
    `- **Fase:** ${inline(pod.status.phase ?? "?")} · **Ready:** ${ready}/${total} · **Restarts:** ${restarts} · **Nó:** ${inline(pod.spec.nodeName ?? "(nenhum)")}`,
  );
  const counts = (["critical", "warn", "info"] as const)
    .map((sev) => [sev, findings.filter((f) => f.severity === sev).length] as const)
    .filter(([, n]) => n > 0)
    .map(([sev, n]) => `${n} ${LABEL[sev]}`);
  if (counts.length) lines.push(`- **Achados:** ${counts.join(" · ")}`);
  if (snap.unavailable?.length) {
    lines.push(`- **Leituras incompletas:** ${inline(snap.unavailable.join("; "))}`);
  }
  lines.push("");
  lines.push(...renderFindings(findings));
  lines.push("## Próximos passos");
  lines.push("");
  lines.push(...codeBlock(`kubectl -n ${shQuote(ns)} describe pod ${shQuote(name)}\nkubectl -n ${shQuote(ns)} logs ${shQuote(name)} --previous --tail=200`, "bash"));
  lines.push("");
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

export function renderServiceReport(snap: ServiceSnapshot, findings: Finding[]): string {
  const { service } = snap;
  const worst = worstOf(findings);
  const name = service.metadata.name;
  const ns = service.metadata.namespace;
  const ready = readyAddresses(snap.endpointSlices);
  const ports = (service.spec.ports ?? [])
    .map((p) => `${p.port}→${p.targetPort ?? p.port}`)
    .join(" ");
  const lines: string[] = [];

  lines.push(`# 🩹 Service \`${inline(name)}\` · ns/\`${inline(ns)}\``);
  lines.push("");
  if (worst && worst.id !== "healthy") {
    lines.push(`> ${ICON[worst.severity]} **${inline(worst.title)}**`);
  } else {
    lines.push("> ✔ **Este Service não está triste**");
  }
  lines.push("");
  lines.push(
    `- **Tipo:** ${inline(service.spec.type ?? "ClusterIP")} · **Endpoints prontos:** ${ready} · **Pods no selector:** ${snap.pods.length} · **Ingresses:** ${snap.ingresses.length}`,
  );
  if (ports) lines.push(`- **Portas:** ${inline(ports)}`);
  const counts = (["critical", "warn", "info"] as const)
    .map((sev) => [sev, findings.filter((f) => f.severity === sev).length] as const)
    .filter(([, n]) => n > 0)
    .map(([sev, n]) => `${n} ${LABEL[sev]}`);
  if (counts.length) lines.push(`- **Achados:** ${counts.join(" · ")}`);
  if (snap.unavailable?.length) {
    lines.push(`- **Leituras incompletas:** ${inline(snap.unavailable.join("; "))}`);
  }
  lines.push("");
  lines.push(...renderFindings(findings));
  lines.push("## Próximos passos");
  lines.push("");
  lines.push(...codeBlock(`kubectl -n ${shQuote(ns)} get endpointslices -l kubernetes.io/service-name=${shQuote(name)}\nkubectl -n ${shQuote(ns)} describe svc ${shQuote(name)}`, "bash"));
  lines.push("");
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

export function renderScanReport(rows: ScanRow[]): string {
  const lines: string[] = ["# 🩹 Pods precisando de atenção", ""];
  if (!rows.length) {
    lines.push("> ✔ **Nenhum pod triste neste namespace**");
    lines.push("");
    return lines.join("\n");
  }
  lines.push(`${rows.length} pod(s) encontrados, ordenados por gravidade.`);
  lines.push("");
  lines.push("| Pod | Namespace | Fase | Score | Nota |");
  lines.push("|---|---|---|---:|---|");
  for (const r of rows) {
    lines.push(
      `| \`${cell(r.name)}\` | ${cell(r.namespace ?? "-")} | ${cell(r.phase)} | ${r.score ?? "-"} | ${cell(r.note ?? "")} |`,
    );
  }
  lines.push("");
  lines.push("## Próximos passos");
  lines.push("");
  lines.push(...codeBlock(`wimps ${shQuote(rows[0]?.name ?? "<pod>")}`, "bash"));
  lines.push("");
  return lines.join("\n");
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

function isScanRows(value: unknown): value is ScanRow[] {
  return (
    Array.isArray(value) &&
    value.every((r) => isObject(r) && typeof r.name === "string" && typeof r.phase === "string")
  );
}

/** Parse and render any supported JSON input to a Markdown report. Pure after parsing. */
export function buildReport(raw: unknown): string {
  if (isScanRows(raw)) return renderScanReport(raw);
  if (!isObject(raw)) throw new Error("JSON precisa ser um objeto ou uma lista de pods do scan");

  if ("snapshot" in raw) {
    const findings = validFindings(raw.findings);
    const snap = raw.snapshot;
    if (!isObject(snap)) throw new Error("snapshot inválido");
    if ("service" in snap) return renderServiceReport(snap as unknown as ServiceSnapshot, findings);
    if ("pod" in snap) return renderPodReport(snap as unknown as PodSnapshot, findings);
    throw new Error("snapshot não contém pod nem service");
  }
  if ("service" in raw) {
    const snap = raw as unknown as ServiceSnapshot;
    return renderServiceReport(snap, analyzeService(snap));
  }
  if ("pod" in raw) {
    const snap = raw as unknown as PodSnapshot;
    return renderPodReport(snap, analyze(snap));
  }
  // `kubectl get pod -o json` cru, igual ao --from do wimps
  if ("metadata" in raw && "spec" in raw && "status" in raw) {
    const snap: PodSnapshot = { pod: raw as unknown as Pod, events: [], logs: {} };
    return renderPodReport(snap, analyze(snap));
  }
  throw new Error("JSON não parece um diagnóstico, snapshot ou lista do scan");
}

interface CliArgs {
  input?: string;
  output?: string;
  help: boolean;
}

export function parseReportArgs(argv: string[]): CliArgs {
  const a: CliArgs = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || (v.startsWith("-") && v !== "-")) {
        throw new Error(`a opção ${arg} exige um valor`);
      }
      i++;
      return v;
    };
    if (arg === "-h" || arg === "--help") a.help = true;
    else if (arg === "-o" || arg === "--output") a.output = next();
    else if (arg === "-") a.input = "-";
    else if (arg.startsWith("-")) throw new Error(`opção desconhecida: ${arg}`);
    else if (a.input === undefined) a.input = arg;
    else throw new Error(`argumento extra: ${arg}`);
  }
  return a;
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseReportArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`\n  ✖ ${(err as Error).message}\n${HELP}`);
    return 3;
  }
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  try {
    const text =
      !args.input || args.input === "-"
        ? await Bun.stdin.text()
        : await Bun.file(args.input).text();
    if (!text.trim()) throw new Error("entrada vazia: informe um arquivo ou envie JSON pelo stdin");
    const report = buildReport(JSON.parse(text)).replace(/\n*$/, "\n");
    if (args.output) {
      await Bun.write(args.output, report);
    } else {
      process.stdout.write(report);
    }
    return 0;
  } catch (err) {
    console.error(`\n  ✖ ${(err as Error).message}`);
    return 3;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
