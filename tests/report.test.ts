import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport, parseReportArgs, renderScanReport } from "../src/report.ts";
import { pod, snapshot } from "./helpers.ts";

const root = join(import.meta.dir, "..");
const fixture = (name: string) => join(root, "tests", "fixtures", name);

function runCli(args: string[], stdin?: string): { code: number; stdout: string; stderr: string } {
  const run = Bun.spawnSync([process.execPath, "run", "src/report.ts", ...args], {
    cwd: root,
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: run.exitCode,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
  };
}

describe("buildReport — pod", () => {
  test("analisa snapshot cru e gera relatório Markdown com evidência e comandos", () => {
    const md = buildReport(JSON.parse(readFileSync(fixture("sad-crashloop.json"), "utf8")));
    expect(md).toContain("# 🩹 Pod `api-7d9dc8796-cd5l7` · ns/`apps`");
    expect(md).toContain("container \"api\" foi morto por falta de memória (OOMKilled)");
    expect(md).toContain("**Severidade:** crítico (critical)");
    expect(md).toContain("`oom-killed`");
    expect(md).toContain("**Evidência:**");
    expect(md).toContain("kubectl -n apps describe pod api-7d9dc8796-cd5l7");
    expect(md.endsWith("\n")).toBe(true);
  });

  test("usa findings fornecidos pelo --json e respeita a ordem", () => {
    const snap = snapshot(pod(), []);
    const md = buildReport({
      findings: [
        { id: "custom-a", severity: "warn", title: "Primeiro <script>", detail: "linha1\nlinha2" },
        { id: "custom-b", severity: "info", title: "Segundo", hint: "Use `<b>`" },
      ],
      snapshot: snap,
    });
    expect(md.indexOf("custom-a")).toBeLessThan(md.indexOf("custom-b"));
    expect(md).toContain("Primeiro &lt;script&gt;");
    expect(md).toContain("linha1 linha2");
    expect(md).toContain("Use `<b>`");
  });

  test("neutraliza escapes ANSI, controles e cerca de código dentro da evidência", () => {
    const snap = snapshot(pod(), []);
    const md = buildReport({
      findings: [
        {
          id: "weird",
          severity: "critical",
          title: "Evidência hostil",
          evidence: ["\x1b[31mred\x1b[0m\x1b]0;title\x07\n```js\nalert(1)\n```"],
        },
      ],
      snapshot: snap,
    });
    expect(md).not.toContain("\x1b");
    expect(md).toContain("red");
    expect(md).toContain("````text");
    expect(md).toContain("```js");
  });

  test("escapa o nome do pod nos comandos sugeridos (sem injeção de shell)", () => {
    const snap = snapshot(pod({ name: "api'; rm -rf /" }), []);
    const md = buildReport({ findings: [{ id: "x", severity: "info", title: "x" }], snapshot: snap });
    expect(md).toContain("kubectl -n default describe pod 'api'\\''; rm -rf /'");
  });

  test("lista leituras incompletas no cabeçalho", () => {
    const snap = { ...snapshot(pod(), []), unavailable: ["eventos: forbidden"] };
    const md = buildReport(snap);
    expect(md).toContain("**Leituras incompletas:** eventos: forbidden");
  });
});

describe("buildReport — Service e scan", () => {
  test("gera relatório de Service a partir do fixture real", () => {
    const md = buildReport(JSON.parse(readFileSync(fixture("real-service.json"), "utf8")));
    expect(md).toContain("# 🩹 Service `litellm` · ns/`ai`");
    expect(md).toContain("**Endpoints prontos:**");
    expect(md).toContain("kubernetes.io/service-name=litellm");
    expect(md).toContain("Este Service não está triste");
  });

  test("renderiza a lista JSON do scan como tabela escapada", () => {
    const md = buildReport([
      { name: "api|x", namespace: "apps", phase: "Pending", score: 80, note: "a|b\nc" },
    ]);
    expect(md).toContain("| Pod | Namespace | Fase | Score | Nota |");
    expect(md).toContain("`api\\|x`");
    expect(md).toContain("a\\|b c");
  });

  test("scan vazio vira mensagem de sucesso", () => {
    expect(renderScanReport([])).toContain("Nenhum pod triste neste namespace");
  });
});

describe("entrada inválida", () => {
  test("rejeita JSON sem formato reconhecido e findings malformados", () => {
    expect(() => buildReport({ hello: 1 })).toThrow("não parece");
    expect(() => buildReport("texto")).toThrow("objeto ou uma lista");
    expect(() => buildReport({ findings: [{ id: "x" }], snapshot: { pod: pod() } })).toThrow(
      "finding inválido",
    );
  });

  test("parseReportArgs valida flags", () => {
    expect(parseReportArgs(["snap.json", "-o", "out.md"])).toEqual({
      input: "snap.json",
      output: "out.md",
      help: false,
    });
    expect(() => parseReportArgs(["--output"])).toThrow("exige um valor");
    expect(() => parseReportArgs(["--nope"])).toThrow("opção desconhecida");
  });
});

describe("CLI wimps-report", () => {
  test("lê arquivo, grava com --output e sai 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "wimps-report-"));
    try {
      const out = join(dir, "report.md");
      const run = runCli([fixture("sad-crashloop.json"), "--output", out]);
      expect(run.code).toBe(0);
      const text = readFileSync(out, "utf8");
      expect(text).toContain("# 🩹 Pod");
      expect(text).toContain("oom-killed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("lê JSON do stdin quando o arquivo é -", () => {
    const input = JSON.stringify([{ name: "api", phase: "Pending", note: "sem nó" }]);
    const run = runCli(["-"], input);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("| `api` |");
  });

  test("JSON inválido ou vazio sai 3 com erro no stderr", () => {
    expect(runCli([], "").code).toBe(3);
    const bad = runCli(["-"], "{nope");
    expect(bad.code).toBe(3);
    expect(bad.stderr).toContain("✖");
  });
});
