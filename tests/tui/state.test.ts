import { beforeEach, describe, expect, test } from "bun:test";
import {
  currentRef,
  type Effect,
  initialState,
  type ListScreen,
  type Message,
  type State,
  type TextScreen,
  top,
  update,
  visibleRows,
} from "../../src/tui/state.ts";
import { eventTable, parseTable, podTable } from "../../src/tui/table.ts";
import { view } from "../../src/tui/view.ts";
import { pod } from "../helpers.ts";

const event = (involvedObject: { kind: string; name: string }) => ({
  metadata: { uid: "u1", namespace: "apps" },
  type: "Warning",
  reason: "BackOff",
  message: "x",
  involvedObject: { ...involvedObject, namespace: "apps" },
});

const NOW = Date.parse("2026-08-02T00:00:00Z");
const sad = pod({ name: "api-1", namespace: "apps", statuses: [{ ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff" } } }] });
const fine = pod({ name: "web-1", namespace: "apps", statuses: [{ state: { running: {} } }] });
const two = pod({
  name: "worker-1",
  namespace: "apps",
  containers: [{ name: "app" }, { name: "metrics" }],
  statuses: [{ name: "app", state: { running: {} } }, { name: "metrics", ready: false, restartCount: 3, state: { running: {} } }],
});

let s: State;
let first: Effect[];

const press = (...keys: string[]): Effect[] => keys.flatMap((key) => update(s, { type: "input", input: { key } }));
const type = (text: string) => press(...text);
const send = (m: Message) => update(s, m);
const loadPods = (pods = [fine, sad, two]) => send({ type: "list", id: top(s).id, at: NOW, table: podTable(pods, NOW) });
const list = () => top(s) as ListScreen;
const names = () => visibleRows(list()).map((r) => r.name);

beforeEach(() => {
  [s, first] = initialState({ context: "lab", namespace: "apps" }, { cols: 120, rows: 30 });
  loadPods();
});

test("abre nos pods do namespace, com os tristes no topo", () => {
  expect(first[0]).toMatchObject({ type: "list", kind: "pods", scope: { context: "lab", namespace: "apps" } });
  expect(names()).toEqual(["api-1", "worker-1", "web-1"]);
});

describe("lista", () => {
  test("o cursor segue o pod quando a ordem muda", () => {
    press("G");
    expect(currentRef(s)?.name).toBe("web-1");
    const nowSad = pod({ name: "web-1", namespace: "apps", phase: "Failed", statuses: [{ ready: false }] });
    loadPods([fine, sad, two].map((p) => (p === fine ? nowSad : p)));
    expect(currentRef(s)?.name).toBe("web-1");
    expect(list().cursor).toBe(1);
  });

  test("pod que sumiu não deixa o cursor fora da lista", () => {
    press("G");
    loadPods([sad]);
    expect(currentRef(s)?.name).toBe("api-1");
    loadPods([]);
    expect(currentRef(s)).toBeUndefined();
    expect(press("enter")).toEqual([]);
  });

  test("filtro age ao digitar, aceita negação, e Esc limpa", () => {
    press("/");
    type("1");
    press("space");
    type("!web");
    expect(names()).toEqual(["api-1", "worker-1"]);
    press("enter");
    expect(names()).toEqual(["api-1", "worker-1"]);
    press("esc");
    expect(names()).toHaveLength(3);
  });

  test("t mostra só os tristes", () => {
    press("t");
    expect(names()).toEqual(["api-1", "worker-1"]);
  });

  test("não pede outra leitura enquanto a anterior não voltou", () => {
    expect(send({ type: "tick", now: NOW })).toHaveLength(1);
    expect(send({ type: "tick", now: NOW })).toEqual([]);
    loadPods();
    expect(send({ type: "tick", now: NOW })).toHaveLength(1);
  });

  test("falha na atualização mantém os dados e mostra há quanto tempo são", () => {
    send({ type: "list", id: top(s).id, at: NOW + 9_000, error: "connection refused" });
    expect(names()).toHaveLength(3);
    expect(Bun.stripANSI(view(s, NOW + 9_000)[0] ?? "")).toContain("falhou, dados de 9s atrás");
  });

  test("kubectl que não responde não deixa a tela passar por atual", () => {
    expect(Bun.stripANSI(view(s, NOW + 5_000)[0] ?? "")).toContain("2 tristes");
    expect(Bun.stripANSI(view(s, NOW + 15_000)[0] ?? "")).toContain("sem resposta, dados de 15s atrás");
  });

  test("resposta de uma lista já abandonada é descartada", () => {
    const old = top(s).id;
    press("3");
    send({ type: "list", id: old, at: NOW, table: podTable([sad], NOW) });
    expect(list().kind).toBe("services");
    expect(list().table).toBeUndefined();
  });
});

describe("navegação", () => {
  test("Enter diagnostica o pod exato, e Esc volta para a mesma linha", () => {
    press("j");
    expect(press("enter")).toEqual([
      { type: "diagnose", id: top(s).id, ref: { kind: "pods", name: "worker-1", namespace: "apps" }, context: "lab" },
    ]);
    press("esc");
    expect(currentRef(s)?.name).toBe("worker-1");
  });

  test("Esc na raiz não fecha a TUI; q fecha", () => {
    expect(press("esc", "esc")).toEqual([]);
    expect(press("q")).toEqual([{ type: "quit" }]);
  });

  test(":deploy outro-ns abre o recurso no namespace pedido", () => {
    press(":");
    type("deploy");
    press("space");
    type("pagamentos");
    expect(press("enter")).toMatchObject([{ type: "list", kind: "deployments", scope: { namespace: "pagamentos" } }]);
  });

  test("recurso que o cluster não tem avisa e não chama o kubectl", () => {
    send({ type: "resources", context: "lab", resources: [{ name: "pods", shortNames: ["po"], group: "", namespaced: true, kind: "Pod" }] });
    press(":");
    type("xyz");
    expect(press("enter")).toEqual([]);
    expect(s.flash).toMatchObject({ bad: true });
  });

  test("Enter no Deployment abre os pods dele, no namespace dele", () => {
    press("2");
    send({ type: "list", id: top(s).id, at: NOW, table: parseTable("NAME   READY   AGE\napi    0/1     1d\n", "apps") });
    expect(press("enter")).toMatchObject([{ type: "open-pods-of", ref: { kind: "deployments", name: "api", namespace: "apps" } }]);
    const effects = send({ type: "pods-of", from: top(s).id, ref: { kind: "deployments", name: "api", namespace: "apps" }, selector: "app=api" });
    expect(effects).toMatchObject([{ type: "list", kind: "pods", origin: { selector: "app=api" } }]);
  });

  test("resposta atrasada não puxa de volta quem já saiu da tela", () => {
    press("2");
    const from = top(s).id;
    press("3");
    expect(send({ type: "pods-of", from, ref: { kind: "deployments", name: "api" }, selector: "app=api" })).toEqual([]);
    expect(list().kind).toBe("services");
  });

  test("Enter no nó lista os pods de todos os namespaces daquele nó", () => {
    press("9");
    send({ type: "list", id: top(s).id, at: NOW, table: parseTable("NAME    STATUS   AGE\nnode1   Ready    1d\n") });
    expect(press("enter")).toMatchObject([
      { type: "list", kind: "pods", scope: { namespace: undefined }, origin: { fieldSelector: "spec.nodeName=node1" } },
    ]);
  });

  test("Enter no evento diagnostica o objeto dele", () => {
    press(":");
    type("ev");
    press("enter");
    send({ type: "list", id: top(s).id, at: NOW, table: eventTable([event({ kind: "Pod", name: "api-1" })], NOW) });
    expect(press("enter")).toMatchObject([{ type: "diagnose", ref: { kind: "pods", name: "api-1", namespace: "apps" } }]);
  });

  // A API não valida o objeto de um Event: quem cria eventos escolhe estes campos.
  test.each([
    { kind: "Pod", name: "--all" },
    { kind: "Secret", name: "--all-namespaces" },
    { kind: "--server=10.0.0.1", name: "pods" },
    { kind: "Pod", name: "a/b" },
    { kind: "Pod", name: "api\u009b2J" },
  ])("objeto forjado %j nunca vira argumento do kubectl", (object) => {
    press(":");
    type("ev");
    press("enter");
    send({ type: "list", id: top(s).id, at: NOW, table: eventTable([event(object)], NOW) });
    for (const key of ["enter", "y", "d", "v", "l", "p"]) {
      expect(press(key)).toEqual([]);
      expect(s.stack).toHaveLength(1);
    }
    expect(currentRef(s)).toBeUndefined();
  });

  test("lista de recursos de outro contexto é descartada", () => {
    const resources = [{ name: "foos", shortNames: [], group: "x.io", namespaced: true, kind: "Foo" }];
    send({ type: "resources", context: "prod", resources });
    expect(s.resources).toEqual([]);
    send({ type: "resources", context: "lab", resources });
    expect(s.resources).toHaveLength(1);
  });

  test("trocar de contexto recomeça nos pods do namespace dele", () => {
    press("enter");
    const effects = send({ type: "context", context: "prod", namespace: "loja" });
    expect(s.stack).toHaveLength(1);
    expect(effects[0]).toMatchObject({ type: "list", kind: "pods", scope: { context: "prod", namespace: "loja" } });
  });

  test("texto colado na lista não dispara comandos", () => {
    expect(update(s, { type: "input", input: { paste: "q2l" } })).toEqual([]);
    expect(list().kind).toBe("pods");
  });
});

describe("log", () => {
  const text = () => top(s) as TextScreen;
  const height = 27;
  const lines = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `linha ${from + i}`);

  test("abre no container que está com problema, não no primeiro", () => {
    press("j");
    press("l");
    expect(text().log).toMatchObject({ container: "metrics", containers: ["app", "metrics"], follow: true });
  });

  test("rolar para cima pausa; chegar ao fim volta a acompanhar", () => {
    press("l");
    send({ type: "log", id: text().id, lines: lines(100) });
    press("k");
    expect(text().log?.follow).toBe(false);
    expect(text().scroll).toBe(100 - height - 1);
    send({ type: "log", id: text().id, lines: lines(10, 100) });
    expect(text().scroll).toBe(100 - height - 1);
    press("G");
    expect(text().log?.follow).toBe(true);
  });

  test("o buffer tem teto e guarda as linhas mais novas", () => {
    press("l");
    send({ type: "log", id: text().id, lines: lines(6000) });
    expect(text().lines).toHaveLength(5000);
    expect(text().lines?.at(-1)).toBe("linha 5999");
  });

  test("trocar de instância encerra o log anterior e ignora o que ele ainda mandar", () => {
    press("l");
    const old = text().id;
    expect(press("p")).toMatchObject([{ type: "stop-logs" }, { type: "logs", log: { previous: true } }]);
    send({ type: "log", id: old, lines: ["velho"] });
    expect(text().lines).toBeUndefined();
  });

  test("sair da tela encerra o log", () => {
    press("l");
    expect(press("esc")).toEqual([{ type: "stop-logs" }]);
  });

  test("busca pula entre ocorrências e dá a volta", () => {
    press("l");
    send({ type: "log", id: text().id, lines: lines(200).map((l, i) => (i === 50 || i === 90 ? `${l} ERRO` : l)) });
    press("g", "/");
    type("erro");
    press("enter");
    expect(text().scroll).toBe(50);
    press("n");
    expect(text().scroll).toBe(90);
    press("n");
    expect(text().scroll).toBe(50);
    press("N");
    expect(text().scroll).toBe(90);
  });

  test("log de recurso que não cria pod explica em vez de falhar", () => {
    press("7");
    send({ type: "list", id: top(s).id, at: NOW, table: parseTable("NAME   DATA   AGE\ncfg    1      1d\n", "apps") });
    expect(press("l")).toEqual([]);
    expect(s.flash?.text).toContain("log só existe em pods");
  });
});

test("YAML de Secret pede revelação explícita, e reler mantém o que está na tela", () => {
  press("8");
  send({ type: "list", id: top(s).id, at: NOW, table: parseTable("NAME   TYPE     DATA   AGE\ndb     Opaque   1      1d\n", "apps") });
  const [effect] = press("y");
  expect(effect).toMatchObject({ type: "text", what: "yaml", reveal: false });
  send({ type: "text", id: top(s).id, lines: ["senha: <oculto>"], secret: "hidden" });
  expect(press("r")).toMatchObject([{ reveal: false }]);
  expect(press("x")).toMatchObject([{ reveal: true }]);
});

test("esconder o Secret vale na hora, e resposta atrasada não o traz de volta", () => {
  press("8");
  send({ type: "list", id: top(s).id, at: NOW, table: parseTable("NAME   TYPE     DATA   AGE\ndb     Opaque   1      1d\n", "apps") });
  press("y");
  send({ type: "text", id: top(s).id, lines: ["senha: <oculto>"], secret: "hidden" });
  press("x");
  send({ type: "text", id: top(s).id, lines: ["senha: s3nh4"], secret: "shown" });
  press("r");
  const late = top(s).id;
  expect(press("x")).toMatchObject([{ reveal: false }]);
  expect((top(s) as TextScreen).lines).toBeUndefined();
  send({ type: "text", id: late, lines: ["senha: s3nh4"], secret: "shown" });
  expect((top(s) as TextScreen).lines).toBeUndefined();
  expect(press("r")).toMatchObject([{ reveal: false }]);
});
