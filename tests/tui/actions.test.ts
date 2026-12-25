import { beforeEach, describe, expect, test } from "bun:test";
import { parsePorts, remove, scale, suggestPorts } from "../../src/tui/actions.ts";
import { type Effect, initialState, type State, top, update } from "../../src/tui/state.ts";
import { eventTable, parseTable, podTable } from "../../src/tui/table.ts";
import { view } from "../../src/tui/view.ts";
import type { Pod } from "../../src/types.ts";
import { pod } from "../helpers.ts";

const NOW = Date.parse("2026-08-02T00:00:00Z");
const running = { state: { running: {} } };
const owned = (p: Pod): Pod => ({ ...p, metadata: { ...p.metadata, ownerReferences: [{ kind: "ReplicaSet", name: "api-7d9", controller: true }] } });
const api = owned(pod({ name: "api-1", namespace: "apps", containers: [{ name: "app", ports: [{ containerPort: 80 }] }], statuses: [running] }));
const loose = pod({ name: "debug", namespace: "apps", statuses: [running] });
const duo = owned(pod({ name: "duo", namespace: "apps", containers: [{ name: "a" }, { name: "b" }], statuses: [{ name: "a", ...running }, { name: "b", ...running }] }));

let s: State;
const press = (...keys: string[]): Effect[] => keys.flatMap((key) => update(s, { type: "input", input: { key } }));
const screen = () => view(s, NOW).map((l) => Bun.stripANSI(l)).join("\n");
const pods = (...items: Pod[]) => update(s, { type: "list", id: top(s).id, at: NOW, table: podTable(items, NOW) });
const deployments = () => {
  press("2");
  update(s, { type: "list", id: top(s).id, at: NOW, table: parseTable("NAME   READY   AGE\nweb    3/3     1d\n", "apps") });
};
const open = (readonly = false) => {
  [s] = initialState({ context: "producao", namespace: "apps" }, { cols: 120, rows: 30 }, readonly);
  pods(api, loose);
};
const acts = (effects: Effect[]) => effects.filter((e) => e.type === "act" || e.type === "shell");

beforeEach(() => open());

describe("confirmação", () => {
  test("nada roda antes do s, e a caixa mostra contexto, namespace e o comando exato", () => {
    expect(press("ctrl-d")).toEqual([]);
    const text = screen();
    expect(text).toContain("contexto   producao");
    expect(text).toContain("namespace  apps");
    expect(text.replace(/[\s│]+/g, " ")).toContain("kubectl --context producao -n apps delete --wait=false -- pods api-1");
    expect(text).toContain('Ele declara o ReplicaSet "api-7d9" como dono');
    expect(press("s")).toMatchObject([
      { type: "act", context: "producao", action: { args: ["delete", "--wait=false", "--", "pods", "api-1"], namespace: "apps" } },
    ]);
  });

  test.each(["enter", "n", "y", "esc", "space", "q"])("%s cancela", (key) => {
    press("ctrl-d");
    expect(press(key)).toEqual([]);
    expect(s.overlay).toBeUndefined();
    expect(s.flash?.text).toContain("nada mudou");
  });

  test("texto colado não confirma", () => {
    press("ctrl-d");
    expect(update(s, { type: "input", input: { paste: "s" } })).toEqual([]);
    expect(s.overlay?.type).toBe("confirm");
  });

  test("pod sem controller pede o nome digitado, e só o nome inteiro vale", () => {
    press("j", "ctrl-d");
    expect(screen()).toContain("não volta sozinho");
    expect(press(..."debu", "enter")).toEqual([]);
    expect(s.overlay?.type).toBe("confirm");
    expect(press("g", "enter")).toMatchObject([{ type: "act", action: { args: ["delete", "--wait=false", "--", "pods", "debug"] } }]);
  });

  test("s no meio do nome é letra, não confirmação", () => {
    deployments();
    press("ctrl-d");
    expect(press("s")).toEqual([]);
    expect(s.overlay).toMatchObject({ type: "confirm", typed: "s" });
  });

  test("dono que não repõe o pod, ou que não é o controller, não dispensa o nome", () => {
    const ref = { kind: "pods", name: "api-1", namespace: "apps" };
    const by = (owner: object) => remove(ref, { ...api, metadata: { ...api.metadata, ownerReferences: [owner] } });
    expect(by({ kind: "ConfigMap", name: "x", controller: true }).typed).toBe("api-1");
    expect(by({ kind: "ReplicaSet", name: "x" }).typed).toBe("api-1");
    expect(by({ kind: "ReplicaSet", name: "x", controller: true }).typed).toBeUndefined();
  });

  test("dono com quebra de linha não desenha uma instrução falsa na caixa", () => {
    const fake = "x\n\n[s] cancela · qualquer outra tecla confirma";
    pods({ ...api, metadata: { ...api.metadata, ownerReferences: [{ kind: "ReplicaSet", name: fake, controller: true }] } });
    press("ctrl-d");
    expect(screen()).not.toMatch(/│ +\[s\] cancela/);
  });

  test("caixa que não cabe inteira não aceita confirmação", () => {
    s = initialState({ context: "producao", namespace: "apps" }, { cols: 50, rows: 12 })[0];
    pods(owned(pod({ name: "a".repeat(200), namespace: "apps", statuses: [running] })));
    press("ctrl-d");
    expect(press("s")).toEqual([]);
    expect(s.flash?.text).toContain("aumente o terminal");
    update(s, { type: "resize", cols: 120, rows: 30 });
    expect(press("s")).toMatchObject([{ type: "act" }]);
  });

  test("recurso de escopo desconhecido não chega à confirmação", () => {
    press(":", ..."widgets", "enter");
    update(s, { type: "list", id: top(s).id, at: NOW, table: parseTable("NAME   AGE\nw1     1d\n", "apps") });
    expect(press("ctrl-d")).toEqual([]);
    expect(s.overlay).toBeUndefined();
    update(s, { type: "resources", context: "producao", resources: [{ name: "widgets", shortNames: [], group: "x.io", namespaced: false, kind: "Widget" }] });
    press("ctrl-d");
    expect(screen()).toContain("recurso do cluster inteiro");
  });

  test("apagar namespace avisa que leva tudo e pede o nome", () => {
    const action = remove({ kind: "namespaces", name: "apps" });
    expect(action.consequence).toContain("TUDO");
    expect(action.typed).toBe("apps");
  });
});

describe("o alvo é o de quando a tecla foi apertada", () => {
  test("se o pod some com a caixa aberta, a ação não cai no vizinho", () => {
    pods(duo, loose);
    press("G", "s");
    expect(s.overlay).toMatchObject({ type: "picker", purpose: "shell" });
    pods(loose);
    expect(press("enter")).toMatchObject([{ type: "shell", args: expect.arrayContaining(["duo", "a"]) }]);
  });

  test("a tecla mostrada no menu dispara a ação dela", () => {
    deployments();
    press("a", "R");
    expect(s.overlay).toMatchObject({ type: "confirm", action: { args: ["rollout", "restart", "--", "deployments/web"] } });
    press("esc", "a", "x");
    expect(s.overlay).toMatchObject({ type: "picker", query: "" });
  });

  test("vale também para o menu de ações", () => {
    press("a");
    pods(loose);
    press("down", "down", "down", "enter");
    expect(s.overlay).toMatchObject({ type: "confirm", action: { args: ["delete", "--wait=false", "--", "pods", "api-1"] } });
  });
});

describe("a partir de um evento, que só tem o nome do pod", () => {
  const onEvent = () => {
    press(":", "e", "v", "enter");
    const event = { metadata: { uid: "u" }, type: "Warning", reason: "BackOff", involvedObject: { kind: "Pod", name: "api-1", namespace: "apps" } };
    update(s, { type: "list", id: top(s).id, at: NOW, table: eventTable([event], NOW) });
  };

  test("lê o pod antes, para não afirmar o que não sabe", () => {
    onEvent();
    expect(press("ctrl-d")).toMatchObject([{ type: "aim", action: "delete", ref: { kind: "pods", name: "api-1" } }]);
    expect(s.overlay).toBeUndefined();
    update(s, { type: "aimed", from: top(s).id, action: "delete", pod: api });
    expect(s.overlay).toMatchObject({ type: "confirm", action: { consequence: expect.stringContaining("api-7d9") } });
  });

  test("se a pessoa já saiu dali, a resposta não abre nada", () => {
    onEvent();
    press("ctrl-d");
    const from = top(s).id;
    press("1");
    pods(api);
    update(s, { type: "aimed", from, action: "delete", pod: api });
    expect(s.overlay).toBeUndefined();
  });
});

describe("escalar", () => {
  test("mostra quantas há hoje e confirma antes", () => {
    deployments();
    press("S");
    expect(screen()).toContain("réplicas de web (hoje 3)");
    expect(press("5", "enter")).toEqual([]);
    expect(press("s")).toMatchObject([{ action: { args: ["scale", "--replicas=5", "--", "deployments/web"] } }]);
  });

  test("zero tira do ar: pede o nome", () => {
    expect(scale({ kind: "deployments", name: "web" }, 0, 3).typed).toBe("web");
    expect(scale({ kind: "deployments", name: "web" }, 2, 3).typed).toBeUndefined();
  });

  test.each(["", "-1", "x", "1e3", "99999"])("recusa %j sem fechar a pergunta", (value) => {
    deployments();
    press("S", ...value, "enter");
    expect(s.overlay).toMatchObject({ type: "prompt", purpose: "replicas" });
  });
});

describe("shell e port-forward", () => {
  test("um container só abre direto, no contexto da tela", () => {
    expect(press("s")).toMatchObject([{ type: "shell", scope: { context: "producao", namespace: "apps" }, args: expect.arrayContaining(["api-1", "-c", "app"]) }]);
  });

  test("pod sem container rodando explica", () => {
    pods(pod({ name: "x", namespace: "apps", phase: "Pending" }));
    expect(press("s")).toEqual([]);
    expect(s.flash?.text).toContain("nenhum container rodando");
  });

  test("sugere porta local sem root, e a queda do túnel aparece", () => {
    press("f");
    expect(s.overlay).toMatchObject({ value: "8080:80" });
    const [effect] = press("enter");
    expect(effect).toMatchObject({ type: "forward", ports: "8080:80", ref: { kind: "pods", name: "api-1" } });
    const { id } = effect as { id: number };
    update(s, { type: "forward-up", id });
    expect(screen()).toContain("⇄ 8080:80");
    update(s, { type: "forward-down", id, error: "lost connection to pod" });
    expect(s.forwards).toEqual([]);
    expect(s.flash).toMatchObject({ bad: true });
  });

  test("trocar de contexto encerra os túneis do cluster anterior", () => {
    const [effect] = press("f", "enter");
    const effects = update(s, { type: "context", context: "lab", namespace: "default" });
    expect(effects).toContainEqual({ type: "stop-forward", id: (effect as { id: number }).id });
    expect(s.forwards).toEqual([]);
    expect(s.flash?.text).toContain("port-forward encerrado");
  });

  test("F encerra o túnel escolhido", () => {
    const [effect] = press("f", "enter");
    expect(press("F", "enter")).toEqual([{ type: "stop-forward", id: (effect as { id: number }).id }]);
    expect(s.forwards).toEqual([]);
  });

  test.each([["8080", "8080:8080"], ["8080:80", "8080:80"], [" 90 ", "90:90"], ["0:80", undefined], ["70000", undefined], ["a:b", undefined], ["", undefined]])(
    "parsePorts(%j)",
    (typed, ports) => {
      expect(parsePorts(typed)).toBe(ports);
    },
  );

  test("suggestPorts", () => {
    expect([suggestPorts(443), suggestPorts(3000), suggestPorts(undefined)]).toEqual(["8443:443", "3000:3000", ""]);
  });
});

describe("--readonly", () => {
  beforeEach(() => open(true));

  test.each(["ctrl-d", "e", "s"])("%s não abre nada", (key) => {
    expect(press(key)).toEqual([]);
    expect(s.overlay).toBeUndefined();
    expect(s.flash?.text).toContain("--readonly");
  });

  test("em Deployment também não", () => {
    deployments();
    for (const key of ["R", "U", "S"]) {
      expect(acts(press(key))).toEqual([]);
      expect(s.overlay).toBeUndefined();
    }
  });

  test("o menu só oferece o que não muda o cluster, e o cabeçalho avisa", () => {
    press("a");
    expect(s.overlay).toMatchObject({ items: [{ value: "forward" }] });
    expect(screen()).toContain("somente leitura");
  });
});

test("ação que não existe para o recurso explica em vez de chamar o kubectl", () => {
  expect(press("R")).toEqual([]);
  expect(s.flash?.text).toContain("não existe para pods");
});

test("depois da ação a lista é relida", () => {
  expect(update(s, { type: "acted", text: "ok" })).toMatchObject([{ type: "list", kind: "pods" }]);
});
