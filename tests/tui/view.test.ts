import { afterEach, describe, expect, test } from "bun:test";
import { analyze } from "../../src/rules.ts";
import { initialState, type State, top, update } from "../../src/tui/state.ts";
import { fit, width, wrap } from "../../src/tui/style.ts";
import { podTable } from "../../src/tui/table.ts";
import { view } from "../../src/tui/view.ts";
import { event, pod, snapshot } from "../helpers.ts";

const NOW = Date.parse("2026-08-02T00:00:00Z");
const crashing = pod({
  name: "api-7d9dc8796-cd5l7",
  namespace: "apps",
  statuses: [{ ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1 } } }],
});

function open(cols: number, rows: number): State {
  const [s] = initialState({ context: "producao", namespace: "apps" }, { cols, rows });
  const many = Array.from({ length: 60 }, (_, i) => pod({ name: `web-${i}`, namespace: "apps", statuses: [{ state: { running: {} } }] }));
  update(s, { type: "list", id: top(s).id, at: NOW, table: podTable([...many, crashing], NOW) });
  return s;
}
const press = (s: State, ...keys: string[]) => {
  for (const key of keys) update(s, { type: "input", input: { key } });
};
const text = (s: State) => view(s, NOW).map((l) => Bun.stripANSI(l));
const diagnosed = (s: State) => {
  press(s, "enter");
  const snap = snapshot(crashing, [event("BackOff", "Back-off restarting")], { app: { previous: "Error: getaddrinfo ENOTFOUND fila" } });
  update(s, { type: "diagnosis", id: top(s).id, at: NOW, pod: snap, findings: analyze(snap) });
};

const SCREENS: Record<string, (s: State) => void> = {
  lista: () => {},
  "fim da lista": (s) => press(s, "G"),
  filtro: (s) => press(s, "/", "x", "y"),
  comando: (s) => press(s, ":", "s"),
  ajuda: (s) => press(s, "?"),
  namespaces: (s) => {
    press(s, "n");
    if (s.overlay?.type === "picker") {
      update(s, { type: "picker", id: s.overlay.id, items: [{ value: "a", label: "a" }, { value: "日本", label: "日本".repeat(40) }] });
    }
  },
  diagnóstico: diagnosed,
  log: (s) => {
    press(s, "l");
    update(s, { type: "log", id: top(s).id, lines: ["ok", "日本語".repeat(100), "x".repeat(500), "🩹 é"] });
  },
  "erro sem dados": (s) => {
    press(s, "3");
    update(s, { type: "list", id: top(s).id, at: NOW, error: "Unable to connect to the server ".repeat(9) });
  },
};

describe("a tela sempre tem exatamente o tamanho do terminal", () => {
  for (const [name, setup] of Object.entries(SCREENS)) {
    test.each([[80, 24], [50, 12], [200, 60], [61, 17], [30, 5]])(`${name} em %ix%i`, (cols, rows) => {
      const s = open(cols, rows);
      setup(s);
      const lines = view(s, NOW);
      expect(lines).toHaveLength(rows);
      expect([...new Set(lines.map(width))]).toEqual([cols]);
    });
  }
});

describe("lista", () => {
  test("cabeçalho diz o contexto e o namespace; o pod triste vem primeiro, com o veredito", () => {
    const lines = text(open(140, 30));
    expect(lines[0]).toContain("producao › apps › pods");
    expect(lines[0]).toContain("1 triste");
    expect(lines[3]).toContain("✖ api-7d9dc8796-cd5l7");
    expect(lines[3]).toContain("CrashLoopBackOff");
    expect(lines.slice(-6).join("\n")).toContain('container "app" está em CrashLoopBackOff');
  });

  test("a linha selecionada fica à vista em qualquer posição", () => {
    const s = open(100, 20);
    for (let i = 0; i < 61; i++) {
      const inverted = view(s, NOW).slice(3).filter((l) => l.startsWith("\x1b[7m"));
      expect(inverted).toHaveLength(1);
      press(s, "j");
    }
  });
});

test("diagnóstico mostra causa, próximo passo e o log da instância anterior", () => {
  const s = open(100, 30);
  diagnosed(s);
  const screen = text(s).join("\n");
  expect(screen).toContain('✖ container "app" está em CrashLoopBackOff');
  expect(screen).toContain("→ Os logs da instância anterior");
  expect(screen).toContain("│ Error: getaddrinfo ENOTFOUND fila");
});

test("nada que o cluster escreve chega ao terminal como comando", () => {
  const evil = "\x1b]52;c;ZXZpbA==\x07\x1b[2J\x1b[1;1H\u009b2J\x1b]0;x\x07";
  const hostile = pod({
    name: "api-1",
    namespace: "apps",
    phase: "Failed",
    containers: [{ name: "app", image: `img${evil}` }],
    statuses: [{ ready: false, state: { terminated: { exitCode: 1, message: `boom${evil}\nfalso` } } }],
  });
  const s = open(100, 30);
  // Sem a limpeza da entrada (cleanDeep), de propósito: é a última barreira que está em teste.
  update(s, { type: "list", id: top(s).id, at: NOW, table: podTable([hostile], NOW) });
  const list = view(s, NOW);
  press(s, "enter");
  update(s, { type: "diagnosis", id: top(s).id, at: NOW, pod: snapshot(hostile), findings: analyze(snapshot(hostile)) });
  for (const line of [...list, ...view(s, NOW)]) {
    expect(line.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  }
});

describe("NO_COLOR", () => {
  afterEach(() => {
    delete process.env.NO_COLOR;
  });

  test("tira as cores mas mantém a linha selecionada marcada", () => {
    process.env.NO_COLOR = "1";
    const screen = view(open(100, 30), NOW).join("");
    expect(screen).not.toMatch(/\x1b\[3\d/);
    expect(screen).toContain("\x1b[7m");
  });
});

describe("largura", () => {
  test.each([["abc", 5], ["abcdef", 5], ["日本語テキスト", 6], ["日本語テキスト", 7], ["\x1b[31mvermelho\x1b[39m", 4]])("fit(%j, %i)", (s, n) => {
    expect(width(fit(s, n))).toBe(n);
  });

  test("wrap mantém o recuo do começo e não deixa espaço na continuação", () => {
    expect(wrap("  um texto que precisa quebrar", 12).map((l) => l.trimEnd())).toEqual(["  um texto", "que precisa", "quebrar"]);
  });
});
