import { describe, expect, test } from "bun:test";
import { KeyParser } from "../../src/tui/keys.ts";

const keys = (...chunks: string[]) => {
  const p = new KeyParser();
  return [...chunks.flatMap((c) => p.feed(c)), ...p.flush()].map((i) =>
    "key" in i ? i.key : `paste:${i.paste}`,
  );
};

describe("KeyParser", () => {
  test("letras, setas e controles", () => {
    expect(keys("jk\x1b[A\x1bOB\r\x7f\x03 ")).toEqual(["j", "k", "up", "down", "enter", "backspace", "ctrl-c", "space"]);
  });

  test("Esc sozinho só sai no flush, e não vira começo de seta", () => {
    const p = new KeyParser();
    expect(p.feed("\x1b")).toEqual([]);
    expect(p.waiting).toBe(true);
    expect(p.flush()).toEqual([{ key: "esc" }]);
    expect(p.waiting).toBe(false);
  });

  test("seta partida em dois pedaços (SSH lento) continua sendo uma seta", () => {
    expect(keys("\x1b", "[A")).toEqual(["up"]);
    expect(keys("\x1b[", "B")).toEqual(["down"]);
  });

  test("Esc seguido de letra são duas teclas", () => {
    expect(keys("\x1bq")).toEqual(["esc", "q"]);
  });

  test("texto colado chega inteiro e marcado, mesmo em pedaços", () => {
    expect(keys("\x1b[200~kubectl y", "\nq\x1b[201~j")).toEqual(["paste:kubectl y\nq", "j"]);
  });

  test("sequência desconhecida é ignorada, não vira letras soltas", () => {
    expect(keys("\x1b[1;5Cx")).toEqual(["x"]);
  });

  test("resposta do terminal a uma consulta não vira tecla", () => {
    expect(keys("\x1b]99;i=Rs;ok\x1b\\j")).toEqual(["j"]);
    expect(keys("\x1b]11;rgb:0/0", "/0\x07k")).toEqual(["k"]);
  });

  test("acento e emoji são uma tecla só", () => {
    expect(keys("ç🩹")).toEqual(["ç", "🩹"]);
  });
});
