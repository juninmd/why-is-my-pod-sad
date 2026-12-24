import { describe, expect, test } from "bun:test";
import fixture from "./fixtures/sad-sandbox-cni.json" with { type: "json" };
import { analyze } from "../src/rules.ts";
import type { ContainerStatus, Finding, PodSnapshot } from "../src/types.ts";
import { event, ids, pod, snapshot } from "./helpers.ts";

const find = (findings: Finding[], id: string) => findings.find((f) => f.id === id);

const pendingOnNode = (statuses: ContainerStatus[] = []) =>
  pod({
    name: "checkout-6c9f7d8b5-4xk2q",
    namespace: "loja",
    phase: "Pending",
    nodeName: "junin-worker-2",
    containers: [{ name: "app", resources: { limits: { memory: "256Mi" } } }],
    statuses,
  });

describe("sandbox-failed", () => {
  test("FailedCreatePodSandBox com CNI sem IP vira finding crítico com dica de CIDR", () => {
    const f = analyze(fixture as PodSnapshot);
    const finding = find(f, "sandbox-failed");
    expect(finding?.severity).toBe("critical");
    expect(finding?.detail).toContain("junin-worker-2");
    expect(finding?.hint).toContain("CIDR");
    expect(finding?.evidence?.join("\n")).toContain("no IP addresses available");
  });

  test("plugin CNI ausente aponta configuração de CNI no nó", () => {
    const f = analyze(
      snapshot(pendingOnNode(), [
        event(
          "FailedCreatePodSandBox",
          'Failed to create pod sandbox: failed to find plugin "calico" in path [/opt/cni/bin]',
          3,
        ),
      ]),
    );
    const finding = find(f, "sandbox-failed");
    expect(ids(f)).toContain("sandbox-failed");
    expect(finding?.hint).toContain("CNI");
  });

  test("erro de runtime sugere containerd/CRI-O", () => {
    const f = analyze(
      snapshot(pendingOnNode(), [
        event("FailedCreatePodSandBox", "rpc error: code = DeadlineExceeded desc = failed to start sandbox", 2),
      ]),
    );
    const finding = find(f, "sandbox-failed");
    expect(finding?.hint).toContain("containerd/CRI-O");
  });

  test("pod Pending no nó sem evento de sandbox não inventa a falha", () => {
    const f = analyze(snapshot(pendingOnNode()));
    expect(ids(f)).not.toContain("sandbox-failed");
  });

  test("evento de sandbox em pod já Running continua explicando o histórico", () => {
    const f = analyze(
      snapshot(pod({ name: "app-1", statuses: [{ name: "app", ready: true }] }), [
        event("FailedCreatePodSandBox", "no IP addresses available in range set", 1),
      ]),
    );
    expect(find(f, "sandbox-failed")?.severity).toBe("critical");
  });
});
