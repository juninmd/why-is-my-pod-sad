import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

function runCli(args: string[]): { code: number; stdout: string } {
  const run = Bun.spawnSync([process.execPath, "run", "src/index.ts", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString() };
}

describe("--from --json", () => {
  test("mantém o contrato {findings, snapshot} para snapshot de pod", () => {
    const run = runCli(["--from", "tests/fixtures/sad-crashloop.json", "--json"]);
    expect(run.code).toBe(2);
    const out = JSON.parse(run.stdout) as {
      findings: { id: string }[];
      snapshot?: { pod?: { metadata?: { name?: string } } };
    };
    expect(out.findings.map((f) => f.id)).toContain("oom-killed");
    expect(out.snapshot?.pod?.metadata?.name).toBe("api-7d9dc8796-cd5l7");
  });

  test("mantém o contrato {findings, snapshot} para snapshot de Service", () => {
    const run = runCli(["--from", "tests/fixtures/real-service.json", "--json"]);
    expect(run.code).toBe(0);
    const out = JSON.parse(run.stdout) as {
      findings: { id: string }[];
      snapshot?: { service?: { metadata?: { name?: string } } };
    };
    expect(out.findings.map((f) => f.id)).toEqual(["healthy"]);
    expect(out.snapshot?.service?.metadata?.name).toBeTruthy();
  });
});
