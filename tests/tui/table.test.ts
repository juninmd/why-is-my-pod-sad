import { describe, expect, test } from "bun:test";
import type { Service } from "../../src/service-types.ts";
import {
  bySadness,
  eventTable,
  parseApiResources,
  parseTable,
  podRow,
  podStatus,
  resolveKind,
  serviceTable,
  shortAge,
} from "../../src/tui/table.ts";
import type { Pod } from "../../src/types.ts";
import { pod } from "../helpers.ts";
import real from "../fixtures/real-running.json";
import crash from "../fixtures/sad-crashloop.json";

const CREATED = Date.parse("2026-08-01T00:00:00Z");
const LATER = CREATED + 3_600_000;

describe("parseTable", () => {
  test("célula vazia no meio não desloca as seguintes", () => {
    const t = parseTable(
      "NAME   CLASS     HOSTS        ADDRESS   PORTS   AGE\nloja   traefik   loja.local             80      7m\n",
      "apps",
    );
    expect(t.columns).toEqual(["NAME", "CLASS", "HOSTS", "ADDRESS", "PORTS", "AGE"]);
    expect(t.rows[0]).toMatchObject({ name: "loja", namespace: "apps", cells: ["loja", "traefik", "loja.local", "", "80", "7m"] });
  });

  test("cabeçalho com espaço é uma coluna, e NAMESPACE sai das células", () => {
    const t = parseTable("NAMESPACE   NAME   NODE SELECTOR   AGE\napps        ds     <none>          3d\n");
    expect(t.columns).toEqual(["NAME", "NODE SELECTOR", "AGE"]);
    expect(t.rows[0]).toMatchObject({ key: "apps/ds", namespace: "apps", cells: ["ds", "<none>", "3d"] });
  });

  test("coluna NAMESPACE de um CRD não troca o namespace do objeto", () => {
    const row = parseTable("NAME    NAMESPACE   AGE\nfoo-1   prod        3d\n", "loja").rows[0];
    expect(row).toMatchObject({ namespace: "loja", cells: ["foo-1", "prod", "3d"] });
    expect(parseTable("NAME    NAMESPACE   AGE\nfoo-1   prod        3d\n").rows[0]?.namespace).toBeUndefined();
  });

  test("saída vazia é lista vazia", () => {
    expect(parseTable("")).toEqual({ columns: [], rows: [] });
  });
});

describe("eventTable", () => {
  const base = { type: "Normal", reason: "R", message: "m", involvedObject: { kind: "Pod", name: "a", namespace: "apps" } };

  test("evento do scheduler, que só tem eventTime, entra na ordem certa", () => {
    const t = eventTable(
      [
        { ...base, metadata: { uid: "velho" }, lastTimestamp: "2026-08-01T00:10:00Z" },
        { ...base, metadata: { uid: "scheduler" }, lastTimestamp: null, eventTime: "2026-08-01T00:50:00.000000Z", type: "Warning" },
        { ...base, metadata: { uid: "novo" }, lastTimestamp: "2026-08-01T00:55:00Z", count: 3 },
      ],
      LATER,
    );
    expect(t.rows.map((r) => r.key)).toEqual(["novo", "scheduler", "velho"]);
    expect(t.rows[0]?.cells).toEqual(["5m", "Normal", "R", "pod/a", "(3x) m"]);
    expect(t.rows[1]?.mood).toBe("warn");
  });
});

describe("humor das linhas", () => {
  const moodFrom = (table: string) => parseTable(table).rows[0]?.mood;

  test.each([
    ["NAME   READY   AGE\na      3/3     1d", "ok"],
    ["NAME   READY   AGE\na      1/3     1d", "warn"],
    ["NAME   READY   AGE\na      0/3     1d", "critical"],
    ["NAME   READY   AGE\na      0/0     1d", "ok"],
    ["NAME   STATUS                     ROLES\nn      Ready,SchedulingDisabled   x", "warn"],
    ["NAME   STATUS     ROLES\nn      NotReady   x", "critical"],
    ["NAME   DESIRED   CURRENT   READY\nd      3         3         2", "warn"],
    ["NAME   SYNC STATUS   HEALTH STATUS\na      Synced        Degraded", "critical"],
    ["NAME   SYNC STATUS   HEALTH STATUS\na      OutOfSync     Healthy", "warn"],
    ["NAME   READY   SECRET\nc      False   tls", "critical"],
    ["NAME   STATUS    VOLUME\np      Pending   ", "warn"],
  ])("%j → %s", (table, mood) => {
    expect(moodFrom(table)).toBe(mood as never);
  });
});

describe("podRow", () => {
  test("pod real saudável não é triste nem tem veredito", () => {
    const row = podRow(("pod" in real ? real.pod : real) as unknown as Pod, Date.now());
    expect(row).toMatchObject({ mood: "ok" });
    expect(row.verdict).toBeUndefined();
  });

  test("CrashLoopBackOff traz o veredito das regras já na lista", () => {
    const row = podRow(("pod" in crash ? crash.pod : crash) as unknown as Pod, LATER);
    expect(row.mood).toBe("critical");
    expect(row.verdict?.title).toBeTruthy();
  });

  test("restart antigo em pod saudável não é tristeza; vários são", () => {
    const after = (restartCount: number) => podRow(pod({ statuses: [{ restartCount, state: { running: {} } }] }), LATER).mood;
    expect([after(1), after(5)]).toEqual(["ok", "warn"]);
  });

  const creating = pod({ phase: "Pending", statuses: [{ ready: false, state: { waiting: { reason: "ContainerCreating" } } }] });

  test("pod recém-criado está subindo; depois de um minuto, é problema", () => {
    expect(podRow(creating, CREATED + 5_000).mood).toBe("busy");
    expect(podRow(creating, CREATED + 61_000).mood).toBe("critical");
  });

  test("imagem que não baixa é triste desde o primeiro segundo", () => {
    const p = pod({ phase: "Pending", statuses: [{ ready: false, state: { waiting: { reason: "ErrImagePull" } } }] });
    expect(podRow(p, CREATED + 1_000).mood).toBe("critical");
  });

  test("Terminating dentro do prazo é saída normal; passou da folga, está preso", () => {
    const p = pod({ deletionTimestamp: "2026-08-01T01:00:00Z", statuses: [{}] });
    expect(podRow(p, LATER + 10_000).mood).toBe("busy");
    expect(podRow(p, LATER + 31_000).mood).toBe("critical");
  });
});

describe("podStatus", () => {
  test.each([
    [pod({ statuses: [{ state: { running: {} } }] }), "Running"],
    [pod({ deletionTimestamp: "2026-08-01T00:00:00Z" }), "Terminating"],
    [pod({ phase: "Succeeded", statuses: [{ ready: false, state: { terminated: { exitCode: 0, reason: "Completed" } } }] }), "Completed"],
    [
      pod({
        phase: "Pending",
        initContainers: [{ name: "a" }, { name: "b" }],
        initStatuses: [
          { name: "a", state: { terminated: { exitCode: 0 } } },
          { name: "b", state: { running: {} } },
        ],
        statuses: [{ ready: false, state: { waiting: { reason: "PodInitializing" } } }],
      }),
      "Init:1/2",
    ],
    [
      pod({
        initContainers: [{ name: "envoy", restartPolicy: "Always" }],
        initStatuses: [{ name: "envoy", started: true, state: { running: {} } }],
        statuses: [{ state: { running: {} } }],
      }),
      "Running",
    ],
  ])("%#", (p, status) => {
    expect(podStatus(p)).toBe(status);
  });
});

describe("serviceTable", () => {
  const svc = (name: string, spec: Service["spec"]): Service => ({ metadata: { name, namespace: "apps" }, spec });
  const slice = (name: string, ready: boolean) => ({
    metadata: { name: `${name}-x`, namespace: "apps", labels: { "kubernetes.io/service-name": name } },
    endpoints: [{ addresses: ["10.0.0.1"], conditions: { ready } }],
  });
  const api = svc("api", { selector: { app: "api" }, ports: [{ port: 80, targetPort: 3000 }] });

  test("sem endpoint pronto é triste; com endpoint, não", () => {
    expect(serviceTable([api], [slice("api", false)], LATER).rows[0]?.mood).toBe("critical");
    expect(serviceTable([api], [slice("api", true)], LATER).rows[0]?.mood).toBe("ok");
  });

  test("sem permissão para ler as slices mostra ?, e não acusa ninguém", () => {
    const row = serviceTable([api], null, LATER).rows[0];
    expect(row?.mood).toBe("ok");
    expect(row?.cells[4]).toBe("?");
  });

  test("ExternalName e Service sem selector não são cobrados por endpoint", () => {
    const rows = serviceTable([svc("ext", { type: "ExternalName", externalName: "x" }), svc("manual", {})], [], LATER).rows;
    expect(rows.map((r) => r.mood)).toEqual(["ok", "ok"]);
  });
});

test("bySadness põe os piores no topo e desempata por nome", () => {
  const row = (name: string, mood: "critical" | "warn" | "busy" | "ok") => ({ key: name, name, cells: [name], mood });
  const sorted = [row("b", "ok"), row("a", "ok"), row("z", "critical"), row("m", "warn"), row("n", "busy")].sort(bySadness);
  expect(sorted.map((r) => r.name)).toEqual(["z", "m", "n", "a", "b"]);
});

test.each([[45, "45s"], [600, "10m"], [3 * 3600, "3h"], [49 * 3600, "2d"]])("shortAge(%is) = %s", (s, text) => {
  expect(shortAge("2026-08-01T00:00:00Z", CREATED + s * 1000)).toBe(text);
});

describe("resolveKind", () => {
  const resources = parseApiResources(
    [
      "NAME           SHORTNAMES   APIVERSION             NAMESPACED   KIND",
      "nodes          no           v1                     false        Node",
      "applications   app,apps     argoproj.io/v1alpha1   true         Application",
    ].join("\n"),
  );

  test("lê grupo, apelidos e escopo", () => {
    expect(resources[1]).toEqual({
      name: "applications",
      shortNames: ["app", "apps"],
      group: "argoproj.io",
      namespaced: true,
      kind: "Application",
    });
    expect(resources[0]?.namespaced).toBe(false);
  });

  test("apelido curto, Kind, nome e nome.grupo", () => {
    expect(["po", "App", "Application", "applications", "applications.argoproj.io"].map((k) => resolveKind(k, resources))).toEqual([
      "pods",
      "applications",
      "applications",
      "applications",
      "applications.argoproj.io",
    ]);
  });

  test("nome repetido em dois grupos sai com o grupo, para o kubectl não escolher sozinho", () => {
    const twin = parseApiResources(
      [
        "NAME       SHORTNAMES   APIVERSION                       NAMESPACED   KIND",
        "services   svc          v1                               true         Service",
        "gateways   gw           networking.istio.io/v1           true         Gateway",
        "gateways   gtw          gateway.networking.k8s.io/v1     true         Gateway",
        "services   ksvc         serving.knative.dev/v1           true         Service",
      ].join("\n"),
    );
    expect(["svc", "gw", "gtw", "ksvc"].map((k) => resolveKind(k, twin))).toEqual([
      "services",
      "gateways.networking.istio.io",
      "gateways.gateway.networking.k8s.io",
      "services.serving.knative.dev",
    ]);
  });

  test("flag, lista e recurso inexistente não chegam ao kubectl", () => {
    for (const bad of ["--raw", "-f", "pods,secrets", "all", "naoexiste", "a/b"]) {
      expect(resolveKind(bad, resources)).toBeUndefined();
    }
  });

  test("sem api-resources (RBAC), tenta o que a pessoa digitou", () => {
    expect(resolveKind("widgets", [])).toBe("widgets");
  });
});
