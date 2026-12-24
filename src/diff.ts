#!/usr/bin/env bun
import { parseDiagnosis, type Diagnosis } from "./diff-input.ts";
import { renderDiff } from "./diff-render.ts";
import type { Finding, Severity } from "./types.ts";

export { parseDiagnosis, type Diagnosis } from "./diff-input.ts";
export { renderDiff } from "./diff-render.ts";

export interface ChangedFinding {
  id: string;
  before: Finding;
  after: Finding;
}

export interface DiffResult {
  before: Omit<Diagnosis, "findings">;
  after: Omit<Diagnosis, "findings">;
  worstBefore?: Finding;
  worstAfter?: Finding;
  stateChanges: { field: string; before: string; after: string }[];
  fixed: Finding[];
  regressed: Finding[];
  persisted: Finding[];
  improved: ChangedFinding[];
  worsened: ChangedFinding[];
  changed: ChangedFinding[];
}

const HELP = `
wimps-diff — compara dois diagnósticos e mostra o que o conserto mudou

  wimps-diff <antes.json> <depois.json>
  wimps-diff - <depois.json>            lê o "antes" do stdin
  wimps --from pod.json --json > a.json && ... && wimps-diff a.json b.json

aceita: saída de \`wimps --json\` ({findings, snapshot}), snapshot cru de pod/Service
e \`kubectl get pod -o json\`.

opções:
      --json            saída JSON com o diff completo
  -h, --help

exit: 0 depois saudável · 1 avisos · 2 problema crítico · 3 entrada inválida
`;

const SEV_RANK: Record<Severity, number> = { critical: 0, warn: 1, info: 2 };

const byTitle = (a: Finding, b: Finding) => a.title.localeCompare(b.title);
const severityWorse = (after: Severity, before: Severity) => SEV_RANK[after] < SEV_RANK[before];

/** Match findings by id (multiple containers/probes/ingresses can share one id). */
export function diffDiagnoses(before: Diagnosis, after: Diagnosis): DiffResult {
  if (before.kind !== after.kind) {
    throw new Error(
      `não dá para comparar ${before.kind} com ${after.kind}: precisam ser do mesmo tipo`,
    );
  }

  // "healthy" is the absence of problems, not a finding that gets fixed or regressed.
  const issues = (findings: Finding[]) => findings.filter((f) => f.id !== "healthy");
  const beforeById = new Map<string, Finding[]>();
  const afterById = new Map<string, Finding[]>();
  for (const f of issues(before.findings)) beforeById.set(f.id, [...(beforeById.get(f.id) ?? []), f]);
  for (const f of issues(after.findings)) afterById.set(f.id, [...(afterById.get(f.id) ?? []), f]);

  const fixed: Finding[] = [];
  const regressed: Finding[] = [];
  const persisted: Finding[] = [];
  const improved: ChangedFinding[] = [];
  const worsened: ChangedFinding[] = [];
  const changed: ChangedFinding[] = [];

  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
  for (const id of ids) {
    const bs = [...(beforeById.get(id) ?? [])].sort(byTitle);
    const as = [...(afterById.get(id) ?? [])].sort(byTitle);
    const paired = Math.min(bs.length, as.length);
    for (let i = 0; i < paired; i++) {
      const b = bs[i] as Finding;
      const a = as[i] as Finding;
      if (b.severity === a.severity && b.title === a.title) persisted.push(a);
      else if (severityWorse(a.severity, b.severity)) worsened.push({ id, before: b, after: a });
      else if (severityWorse(b.severity, a.severity)) improved.push({ id, before: b, after: a });
      else changed.push({ id, before: b, after: a });
    }
    fixed.push(...bs.slice(paired));
    regressed.push(...as.slice(paired));
  }

  const stateChanges: DiffResult["stateChanges"] = [];
  for (const field of new Set([...Object.keys(before.state), ...Object.keys(after.state)])) {
    const b = before.state[field] ?? "?";
    const a = after.state[field] ?? "?";
    if (b !== a) stateChanges.push({ field, before: b, after: a });
  }

  const worst = (f: Finding[]) =>
    [...f]
      .filter((x) => x.id !== "healthy")
      .sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])[0];
  const metaOf = (d: Diagnosis): Omit<Diagnosis, "findings"> => ({
    kind: d.kind,
    name: d.name,
    namespace: d.namespace,
    state: d.state,
  });

  return {
    before: metaOf(before),
    after: metaOf(after),
    worstBefore: worst(before.findings),
    worstAfter: worst(after.findings),
    stateChanges,
    fixed,
    regressed,
    persisted,
    improved,
    worsened,
    changed,
  };
}

/** Exit code follows the "after" state: 2 critical, 1 warn, 0 healthy. */
export function exitCodeFor(findings: Finding[]): number {
  if (findings.some((f) => f.severity === "critical")) return 2;
  if (findings.some((f) => f.severity === "warn")) return 1;
  return 0;
}

interface Args {
  before?: string;
  after?: string;
  json: boolean;
  help: boolean;
}

export function parseDiffArgs(argv: string[]): Args {
  const a: Args = { json: false, help: false };
  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") a.help = true;
    else if (arg === "--json") a.json = true;
    else if (arg.startsWith("-") && arg !== "-") throw new Error(`opção desconhecida: ${arg}`);
    else if (a.before === undefined) a.before = arg;
    else if (a.after === undefined) a.after = arg;
    else throw new Error(`argumento extra: ${arg}`);
  }
  return a;
}

async function readJson(path: string): Promise<unknown> {
  const text = path === "-" ? await Bun.stdin.text() : await Bun.file(path).text();
  if (!text.trim()) throw new Error(`entrada vazia: ${path === "-" ? "stdin" : path}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`JSON inválido em ${path === "-" ? "stdin" : path}`);
  }
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseDiffArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`\n  ✖ ${(err as Error).message}\n${HELP}`);
    return 3;
  }
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (!args.before || !args.after) {
    console.error(`\n  ✖ informe os dois arquivos: wimps-diff <antes.json> <depois.json>\n${HELP}`);
    return 3;
  }
  if (args.before === "-" && args.after === "-") {
    console.error("\n  ✖ só um dos arquivos pode vir do stdin\n");
    return 3;
  }
  try {
    const before = parseDiagnosis(await readJson(args.before));
    const after = parseDiagnosis(await readJson(args.after));
    const diff = diffDiagnoses(before, after);
    if (args.json) console.log(JSON.stringify({ ...diff, afterFindings: after.findings }, null, 2));
    else console.log(renderDiff(diff));
    return exitCodeFor(after.findings);
  } catch (err) {
    console.error(`\n  ✖ ${(err as Error).message}`);
    return 3;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
