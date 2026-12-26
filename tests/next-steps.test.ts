import { describe, expect, test } from "bun:test";
import { render, renderService } from "../src/render.ts";
import type { ServiceSnapshot } from "../src/service-types.ts";
import type { Pod } from "../src/types.ts";
import { pod, snapshot } from "./helpers.ts";

const steps = (p: Pod, context?: string) =>
  render(snapshot(p), [], context)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("kubectl"));

describe("próximos passos", () => {
  test("levam o --context da linha de comando", () => {
    expect(steps(pod({ namespace: "apps" }), "prod")[0]).toBe(
      "kubectl --context prod -n apps describe pod app-abc123",
    );
    expect(steps(pod({ namespace: "apps" }))[0]).toBe("kubectl -n apps describe pod app-abc123");
  });

  test("Service também leva o --context", () => {
    const snap: ServiceSnapshot = {
      service: { metadata: { name: "api", namespace: "apps" }, spec: {} },
      endpointSlices: [],
      pods: [],
      otherPods: [],
      ingresses: [],
      secretNames: [],
      events: [],
    };
    const out = renderService(snap, [], "prod");
    expect(out).toContain("kubectl --context prod -n apps describe svc api");
    expect(out).toContain("kubectl --context prod -n apps get endpointslices");
  });

  test("--previous só para quem reiniciou, e -c quando há mais de um container", () => {
    const p = pod({
      containers: [{ name: "app" }, { name: "proxy" }, { name: "ok" }],
      statuses: [
        { name: "app", ready: false, restartCount: 4, state: { waiting: { reason: "CrashLoopBackOff" } } },
        { name: "proxy", ready: false, state: { running: {} } },
        { name: "ok", ready: true, state: { running: {} } },
      ],
    });
    expect(steps(p).slice(1)).toEqual([
      "kubectl -n default logs app-abc123 -c app --previous --tail=200",
      "kubectl -n default logs app-abc123 -c proxy --tail=200",
    ]);
  });

  test("pod sem reinício não sugere --previous", () => {
    const p = pod({ statuses: [{ ready: true, state: { running: {} } }] });
    expect(steps(p)[1]).toBe("kubectl -n default logs app-abc123 --tail=200");
  });

  test("container que nunca rodou não ganha comando de log", () => {
    const p = pod({
      phase: "Pending",
      statuses: [{ ready: false, state: { waiting: { reason: "ImagePullBackOff" } } }],
    });
    expect(steps(p)).toHaveLength(1);
  });

  test("a app vem antes de init container que já terminou", () => {
    const done = (name: string, restartCount = 0) => ({
      name,
      ready: true,
      restartCount,
      state: { terminated: { exitCode: 0 } },
    });
    const inits = [{ name: "a" }, { name: "b" }, { name: "c" }];
    const healthy = pod({
      initContainers: inits,
      initStatuses: [done("a"), done("b"), done("c")],
      statuses: [{ name: "app", ready: true, state: { running: {} } }],
    });
    expect(steps(healthy).slice(1)).toEqual(["kubectl -n default logs app-abc123 -c app --tail=200"]);

    const crashing = pod({
      initContainers: inits,
      initStatuses: [done("a", 1), done("b", 1), done("c", 1)],
      statuses: [
        { name: "app", ready: false, restartCount: 9, state: { waiting: { reason: "CrashLoopBackOff" } } },
      ],
    });
    expect(steps(crashing)[1]).toBe("kubectl -n default logs app-abc123 -c app --previous --tail=200");
  });

  test("contexto com espaço sai entre aspas", () => {
    expect(steps(pod(), "meu cluster")[0]).toBe(
      "kubectl --context 'meu cluster' -n default describe pod app-abc123",
    );
  });
});
