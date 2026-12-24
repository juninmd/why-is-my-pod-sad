import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rankServices } from "../src/service-collect.ts";
import type { EndpointSlice, Service } from "../src/service-types.ts";

const service = (name: string, spec: Partial<Service["spec"]> = {}): Service => ({
  metadata: { name, namespace: "apps" },
  spec: { selector: { app: name }, ...spec },
});

const slice = (
  owner: string,
  endpoints: { ready: boolean; terminating?: boolean }[],
  suffix = "a",
): EndpointSlice => ({
  metadata: {
    name: `${owner}-${suffix}`,
    namespace: "apps",
    labels: { "kubernetes.io/service-name": owner },
  },
  endpoints: endpoints.map((e, i) => ({
    addresses: [`10.0.0.${i + 1}`],
    conditions: e,
    targetRef: { kind: "Pod", name: `${owner}-${i}` },
  })),
});

const services = [
  service("web"),
  service("api"),
  service("worker"),
  service("cache"),
  service("edge", { type: "LoadBalancer" }),
  service("manual", { selector: undefined }),
  service("externo", { type: "ExternalName", externalName: "example.com" }),
];
const slices = [
  slice("web", [{ ready: true }, { ready: true }]),
  slice("worker", [{ ready: false }]),
  slice("cache", [{ ready: true }, { ready: false }]),
  slice("edge", [{ ready: true }]),
];

describe("rankServices", () => {
  test("lista só os tristes, sem endpoint primeiro", () => {
    expect(rankServices(services, slices).map((r) => [r.name, r.score, r.note])).toEqual([
      ["api", 70, "nenhum endpoint"],
      ["worker", 70, "nenhum endpoint pronto (1 fora)"],
      ["cache", 10, "1 de 2 endpoints prontos"],
      ["edge", 10, "LoadBalancer sem IP externo"],
    ]);
  });

  test("réplica em Terminating durante o rollout não conta como faltando", () => {
    const s = [slice("web", [{ ready: true }, { ready: false, terminating: true }])];
    expect(rankServices([service("web")], s)).toEqual([]);
  });

  test("dual-stack: a mesma réplica em duas slices conta uma vez", () => {
    const s = [slice("web", [{ ready: true }]), slice("web", [{ ready: true }], "v6")];
    expect(rankServices([service("web")], s)).toEqual([]);
  });

  test("mesmo nome em outro namespace não empresta o endpoint", () => {
    const other = { ...service("web"), metadata: { name: "web", namespace: "outro" } };
    expect(rankServices([other], [slice("web", [{ ready: true }])]).map((r) => r.namespace)).toEqual([
      "outro",
    ]);
  });
});

describe("wimps svc (CLI, kubectl falso no PATH)", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "wimps-"));
    writeFileSync(join(dir, "services.json"), JSON.stringify({ items: services }));
    writeFileSync(join(dir, "endpointslices.json"), JSON.stringify({ items: slices }));
    writeFileSync(
      join(dir, "kubectl"),
      `#!/bin/sh
case "$*" in
  *"get services"*) cat "${dir}/services.json" ;;
  *"get endpointslices"*) [ -n "$DENY" ] && { echo "Error: endpointslices is forbidden" >&2; exit 1; }; cat "${dir}/endpointslices.json" ;;
  *) echo apps ;;
esac
`,
    );
    chmodSync(join(dir, "kubectl"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (args: string[], env: Record<string, string> = {}) => {
    const r = Bun.spawnSync([process.execPath, "run", "src/index.ts", ...args], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, NO_COLOR: "1", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("sem nome varre o namespace e sai com 2", () => {
    const r = run(["svc"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("4 Service(s) precisando de atenção");
    expect(r.out).toContain("wimps svc <nome>");
    expect(r.out).not.toContain("manual");
  });

  test("o comando sugerido mantém namespace e contexto", () => {
    expect(run(["svc", "-n", "apps", "--context", "prod"]).out).toContain(
      "wimps svc <nome> -n apps --context prod",
    );
    expect(run(["svc", "-A"]).out).toContain("wimps svc <nome> -n <namespace>");
  });

  test("--json devolve a lista", () => {
    const list = JSON.parse(run(["svc", "--json"]).out) as { name: string }[];
    expect(list.map((s) => s.name)).toEqual(["api", "worker", "cache", "edge"]);
  });

  test("sem permissão para ler as slices é erro, não 'tudo sem endpoint'", () => {
    const r = run(["svc"], { DENY: "1" });
    expect(r.code).toBe(3);
    expect(r.err).toContain("forbidden");
  });
});
