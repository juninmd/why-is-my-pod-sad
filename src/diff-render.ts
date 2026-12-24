import type { DiffResult } from "./diff.ts";
import type { Finding, Severity } from "./types.ts";

const ICON: Record<Severity, string> = { critical: "✖", warn: "▲", info: "•" };
const SEV_LABEL: Record<Severity, string> = { critical: "crítico", warn: "aviso", info: "info" };
const STATE_LABEL: Record<string, string> = {
  phase: "fase",
  ready: "ready",
  restarts: "restarts",
  node: "nó",
  type: "tipo",
  endpoints: "endpoints",
  pods: "pods",
  ingresses: "ingress",
};

const useColor = () =>
  !process.env.NO_COLOR && (process.env.FORCE_COLOR === "1" || Boolean(process.stdout.isTTY));
const paint = (code: string, s: string) => (useColor() ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = (s: string) => paint("1", s);
const dim = (s: string) => paint("2", s);
const red = (s: string) => paint("31", s);
const yellow = (s: string) => paint("33", s);
const cyan = (s: string) => paint("36", s);
const green = (s: string) => paint("32", s);
const mark = (sev: Severity, s: string) =>
  sev === "critical" ? red(s) : sev === "warn" ? yellow(s) : cyan(s);

/** Cluster text is untrusted: strip ANSI/control sequences before printing. */
function clean(input: unknown): string {
  return String(input ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function verdict(f: Finding | undefined): string {
  if (!f) return green("✔ sem problema");
  return mark(f.severity, `${ICON[f.severity]} ${clean(f.title)}`);
}

function findingLine(f: Finding): string {
  return `    ${mark(f.severity, ICON[f.severity])} ${clean(f.title)} ${dim(`[${f.id}]`)}`;
}

export function renderDiff(d: DiffResult): string {
  const out: string[] = [];
  const sameTarget =
    d.before.kind === d.after.kind &&
    d.before.name === d.after.name &&
    d.before.namespace === d.after.namespace;
  const names = sameTarget
    ? `${d.after.name} · ns/${d.after.namespace}`
    : `${d.before.kind}/${d.before.name} → ${d.after.kind}/${d.after.name} · ns/${d.after.namespace}`;

  out.push("");
  out.push(`  ${bold("wimps-diff")} ${dim(`· ${names}`)}`);
  out.push(`  antes:  ${verdict(d.worstBefore)}`);
  out.push(`  depois: ${verdict(d.worstAfter)}`);
  if (d.stateChanges.length) {
    const state = d.stateChanges
      .map((c) => `${STATE_LABEL[c.field] ?? c.field} ${c.before} → ${c.after}`)
      .join(" · ");
    out.push(`  ${dim(`estado: ${state}`)}`);
  }
  out.push(
    `  resumo: ${green(`${d.fixed.length} corrigido(s)`)} · ${
      d.regressed.length ? red(`${d.regressed.length} novo(s)`) : `${d.regressed.length} novo(s)`
    } · ${d.worsened.length ? red(`${d.worsened.length} piorou`) : `${d.worsened.length} piorou`} · ${
      d.improved.length ? green(`${d.improved.length} melhorou`) : `${d.improved.length} melhorou`
    } · ${d.persisted.length} mantido(s)`,
  );
  out.push("");

  if (d.fixed.length) {
    out.push(`  ${green(`✔ corrigidos (${d.fixed.length})`)}`);
    for (const f of d.fixed) out.push(`    ${dim("✔")} ${clean(f.title)} ${dim(`[${f.id}]`)}`);
    out.push("");
  }
  if (d.regressed.length) {
    out.push(`  ${red(`✖ novos (${d.regressed.length})`)}`);
    for (const f of d.regressed) {
      out.push(findingLine(f));
      if (f.detail) out.push(`       ${clean(f.detail)}`);
      if (f.hint) out.push(`       ${cyan("→")} ${clean(f.hint)}`);
    }
    out.push("");
  }
  if (d.worsened.length) {
    out.push(`  ${red(`▲ pioraram (${d.worsened.length})`)}`);
    for (const c of d.worsened) {
      out.push(`    ${red("▲")} ${clean(c.before.title)} ${dim(`[${c.id}]`)}`);
      out.push(
        `       ${SEV_LABEL[c.before.severity]} → ${SEV_LABEL[c.after.severity]}: ${clean(c.after.title)}`,
      );
      if (c.after.hint) out.push(`       ${cyan("→")} ${clean(c.after.hint)}`);
    }
    out.push("");
  }
  if (d.improved.length) {
    out.push(`  ${green(`▼ melhoraram (${d.improved.length})`)}`);
    for (const c of d.improved) {
      out.push(`    ${green("▼")} ${clean(c.before.title)} ${dim(`[${c.id}]`)}`);
      out.push(
        `       ${SEV_LABEL[c.before.severity]} → ${SEV_LABEL[c.after.severity]}: ${clean(c.after.title)}`,
      );
    }
    out.push("");
  }
  if (d.changed.length) {
    out.push(`  ${cyan(`• mudaram (${d.changed.length})`)}`);
    for (const c of d.changed) {
      out.push(`    ${dim("•")} ${clean(c.before.title)} → ${clean(c.after.title)} ${dim(`[${c.id}]`)}`);
    }
    out.push("");
  }
  if (d.persisted.length) {
    out.push(`  ${dim(`• mantidos (${d.persisted.length})`)}`);
    for (const f of d.persisted) {
      out.push(`    ${dim(ICON[f.severity])} ${clean(f.title)} ${dim(`[${f.id}]`)}`);
    }
    out.push("");
  }
  if (
    !d.fixed.length &&
    !d.regressed.length &&
    !d.worsened.length &&
    !d.improved.length &&
    !d.changed.length
  ) {
    out.push(dim("  nenhuma mudança nos achados"));
    out.push("");
  }
  return out.join("\n");
}
