import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diffDiagnoses,
  exitCodeFor,
  parseDiagnosis,
  parseDiffArgs,
  renderDiff,
} from "../src/diff.ts";
import { pod, snapshot } from "./helpers.ts";

const root = join(import.meta.dir, "..");
const fixture = (name: string) => join(root, "tests", "fixtures", name);

function runCli(args: string[], stdin?: string): { code: number; stdout: string; stderr: string } {
  const run = Bun.spawnSync([process.execPath, "run", "src/diff.ts", ...args], {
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

/** Same pod after fixing probes, restart state and clearing the old crash evidence. */
function fixedCrashloop(): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(fixture("sad-crashloop.json"), "utf8")) as {
    pod: {
      spec: { containers: { livenessProbe: { httpGet: { port: number } } }[] };
      status: { containerStatuses: Record<string, unknown>[] };
    };
    events: unknown[];
    logs: Record<string, unknown>;
  };
  raw.pod.spec.containers[0]!.livenessProbe.httpGet.port = 3000;
  raw.pod.status.containerStatuses[0] = {
    name: "api",
    ready: true,
    restartCount: 0,
    image: "ghcr.io/juninmd/api:1.4.2",
    state: { running: { startedAt: "2026-08-21T00:00:00Z" } },
  };
  raw.events = [];
  raw.logs = {};
  return raw;
}

describe("parseDiagnosis", () => {
  test("aceita snapshot cru de pod e aplica as regras", () => {
    const d = parseDiagnosis(JSON.parse(readFileSync(fixture("sad-crashloop.json"), "utf8")));
    expect(d.kind).toBe("pod");
    expect(d.name).toBe("api-7d9dc8796-cd5l7");
    expect(d.state.restarts).toBe("7");
    expect(d.findings.map((f) => f.id)).toContain("oom-killed");
  });

  test("aceita snapshot cru de Service", () => {
    const d = parseDiagnosis(JSON.parse(readFileSync(fixture("real-service.json"), "utf8")));
    expect(d.kind).toBe("service");
    expect(d.name).toBe("litellm");
    expect(d.state.endpoints).toBe("1");
    expect(d.findings.map((f) => f.id)).toEqual(["healthy"]);
  });

  test("aceita {findings, snapshot} e mantém os findings fornecidos", () => {
    const snap = snapshot(pod(), []);
    const d = parseDiagnosis({
      findings: [{ id: "custom", severity: "warn", title: "Aviso custom" }],
      snapshot: snap,
    });
    expect(d.findings.map((f) => f.id)).toEqual(["custom"]);
  });

  test("rejeita entradas fora do contrato", () => {
    expect(() => parseDiagnosis([])).toThrow("lista do scan");
    expect(() => parseDiagnosis("x")).toThrow("objeto");
    expect(() => parseDiagnosis({ hello: 1 })).toThrow("não parece");
    expect(() => parseDiagnosis({ findings: [{ id: "x" }], snapshot: { pod: pod() } })).toThrow(
      "finding inválido",
    );
    expect(() => parseDiagnosis({ findings: [], snapshot: {} })).toThrow("nem service");
  });
});

describe("diffDiagnoses", () => {
  test("snapshot quebrado → corrigido lista o que sumiu e a mudança de estado", () => {
    const before = parseDiagnosis(JSON.parse(readFileSync(fixture("sad-crashloop.json"), "utf8")));
    const after = parseDiagnosis(fixedCrashloop());
    const diff = diffDiagnoses(before, after);

    expect(diff.fixed.map((f) => f.id)).toContain("oom-killed");
    expect(diff.fixed.map((f) => f.id)).toContain("crashloop");
    expect(diff.regressed).toEqual([]);
    expect(diff.worsened).toEqual([]);
    expect(diff.stateChanges).toContainEqual({ field: "restarts", before: "7", after: "0" });
    expect(diff.stateChanges).toContainEqual({ field: "ready", before: "0/1", after: "1/1" });
    expect(diff.worstAfter).toBeUndefined();
    expect(exitCodeFor(after.findings)).toBe(0);

    const out = renderDiff(diff);
    expect(out).toContain("antes:");
    expect(out).toContain("depois: ✔ sem problema");
    expect(out).toContain("restarts 7 → 0");
    expect(out).toContain("✔ corrigidos");
    expect(out).toContain("oom-killed");
  });

  test("regressão: o que não existia no antes vira novo achado crítico", () => {
    const before = parseDiagnosis(fixedCrashloop());
    const after = parseDiagnosis(JSON.parse(readFileSync(fixture("sad-crashloop.json"), "utf8")));
    const diff = diffDiagnoses(before, after);

    expect(diff.fixed).toEqual([]);
    expect(diff.regressed.map((f) => f.id)).toContain("oom-killed");
    expect(exitCodeFor(after.findings)).toBe(2);
    const out = renderDiff(diff);
    expect(out).toContain("✖ novos");
    expect(out).toContain("→");
  });

  test("classifica piora, melhora, mudança de título e ids duplicados", () => {
    const snap = snapshot(pod(), []);
    const parse = (findings: { id: string; severity: "critical" | "warn" | "info"; title: string }[]) =>
      parseDiagnosis({ findings, snapshot: snap });
    const before = parse([
      { id: "same", severity: "info", title: "Estável" },
      { id: "up", severity: "info", title: "Piora" },
      { id: "down", severity: "critical", title: "Melhora" },
      { id: "retitle", severity: "warn", title: "Antigo" },
      { id: "dup", severity: "warn", title: "A" },
      { id: "dup", severity: "warn", title: "B" },
    ]);
    const after = parse([
      { id: "same", severity: "info", title: "Estável" },
      { id: "up", severity: "critical", title: "Piora" },
      { id: "down", severity: "warn", title: "Melhora" },
      { id: "retitle", severity: "warn", title: "Novo" },
      { id: "dup", severity: "warn", title: "A" },
      { id: "dup", severity: "critical", title: "B" },
    ]);
    const diff = diffDiagnoses(before, after);

    expect(diff.persisted.map((f) => f.id)).toEqual(["same", "dup"]);
    expect(diff.worsened.map((c) => c.id)).toEqual(["up", "dup"]);
    expect(diff.improved.map((c) => c.id)).toEqual(["down"]);
    expect(diff.changed.map((c) => c.id)).toEqual(["retitle"]);
    expect(diff.worsened).toHaveLength(2);
    expect(diff.persisted).toHaveLength(2);
    expect(diff.fixed).toEqual([]);
    expect(diff.regressed).toEqual([]);

    const out = renderDiff(diff);
    expect(out).toContain("▲ pioraram");
    expect(out).toContain("▼ melhoraram");
    expect(out).toContain("• mudaram");
    expect(out).toContain("• mantidos");
  });

  test("sem diferenças avisa explicitamente e não mistura tipos", () => {
    const podDiag = parseDiagnosis(fixedCrashloop());
    const same = diffDiagnoses(podDiag, podDiag);
    expect(renderDiff(same)).toContain("nenhuma mudança nos achados");

    const svcDiag = parseDiagnosis(JSON.parse(readFileSync(fixture("real-service.json"), "utf8")));
    expect(() => diffDiagnoses(podDiag, svcDiag)).toThrow("mesmo tipo");
  });

  test("Service: endpoints caindo gera achado novo e mudança de estado", () => {
    const raw = JSON.parse(readFileSync(fixture("real-service.json"), "utf8")) as Record<string, unknown>;
    const before = parseDiagnosis(raw);
    const broken = JSON.parse(JSON.stringify(raw)) as {
      endpointSlices: unknown[];
      pods: { status: { containerStatuses: { ready: boolean }[] } }[];
    };
    broken.endpointSlices = [];
    broken.pods[0]!.status.containerStatuses[0]!.ready = false;
    const after = parseDiagnosis(broken);
    const diff = diffDiagnoses(before, after);

    expect(diff.fixed).toEqual([]);
    expect(diff.regressed.map((f) => f.id)).toContain("svc-pods-not-ready");
    expect(diff.stateChanges).toContainEqual({ field: "endpoints", before: "1", after: "0" });
    expect(exitCodeFor(after.findings)).toBe(2);
  });

  test("neutraliza sequências ANSI/controle vindas do cluster na renderização", () => {
    const snap = snapshot(pod(), []);
    const before = parseDiagnosis({ findings: [], snapshot: snap });
    const after = parseDiagnosis({
      findings: [{ id: "weird", severity: "warn", title: "\x1b[31mvermelho\x1b[0m\x07 ok" }],
      snapshot: snap,
    });
    const out = renderDiff(diffDiagnoses(before, after));
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
    expect(out).toContain("vermelho ok");
  });
});

describe("CLI wimps-diff", () => {
  test("parseDiffArgs valida flags e posicionais", () => {
    expect(parseDiffArgs(["a.json", "b.json", "--json"])).toEqual({
      before: "a.json",
      after: "b.json",
      json: true,
      help: false,
    });
    expect(() => parseDiffArgs(["--nope"])).toThrow("opção desconhecida");
    expect(() => parseDiffArgs(["a", "b", "c"])).toThrow("argumento extra");
  });

  test("compara arquivos, aceita stdin e sai com o código do depois", () => {
    const dir = mkdtempSync(join(tmpdir(), "wimps-diff-"));
    try {
      const fixedFile = join(dir, "fixed.json");
      writeFileSync(fixedFile, JSON.stringify(fixedCrashloop()));
      const fixed = runCli([fixture("sad-crashloop.json"), fixedFile]);
      expect(fixed.code).toBe(0);
      expect(fixed.stdout).toContain("✔ corrigidos");
      expect(fixed.stdout).not.toContain("\x1b[");

      const viaStdin = runCli(["-", fixture("sad-crashloop.json")], JSON.stringify(fixedCrashloop()));
      expect(viaStdin.code).toBe(2);
      expect(viaStdin.stdout).toContain("✖ novos");

      const json = runCli(["--json", fixture("sad-crashloop.json"), fixedFile]);
      expect(json.code).toBe(0);
      const parsed = JSON.parse(json.stdout) as {
        fixed: { id: string }[];
        afterFindings: { id: string }[];
        stateChanges: { field: string }[];
      };
      expect(parsed.fixed.map((f) => f.id)).toContain("oom-killed");
      expect(parsed.afterFindings.map((f) => f.id)).toEqual(["healthy"]);
      expect(parsed.stateChanges.map((c) => c.field)).toContain("restarts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("entrada inválida e uso incorreto saem 3; --help sai 0", () => {
    expect(runCli(["--help"]).code).toBe(0);
    expect(runCli([fixture("sad-crashloop.json")]).code).toBe(3);
    expect(runCli(["-", "-"], "{}").code).toBe(3);
    const bad = runCli([fixture("sad-crashloop.json"), "-"], "{nope");
    expect(bad.code).toBe(3);
    expect(bad.stderr).toContain("JSON inválido");
  });
});
