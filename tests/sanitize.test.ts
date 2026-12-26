import { describe, expect, test } from "bun:test";
import { render } from "../src/render.ts";
import { analyze } from "../src/rules.ts";
import { clean } from "../src/sanitize.ts";
import { event, pod, snapshot } from "./helpers.ts";

describe("clean", () => {
  test.each([
    ["cor", "\x1b[31mERRO\x1b[0m boot", "ERRO boot"],
    ["limpar tela e mover cursor", "a\x1b[2J\x1b[Hb", "ab"],
    ["título da janela (OSC 0)", "\x1b]0;hackeado\x07ok", "ok"],
    ["clipboard (OSC 52) com ST", "\x1b]52;c;cm0gLXJm\x1b\\ok", "ok"],
    ["hyperlink (OSC 8)", "\x1b]8;;http://x\x07clique\x1b]8;;\x07", "clique"],
    ["CSI de 8 bits", "\x9b31mx", "x"],
    ["reset do terminal", "\x1bcx", "x"],
    ["backspace e carriage return", "senha\b\b\rok", "senhaok"],
    ["inversão de texto (bidi)", "a\u202eb", "ab"],
    ["OSC sem terminador não leva a linha seguinte", "ok\x1b]0;abc\nlinha 2", "ok\nlinha 2"],
  ])("%s", (_, raw, expected) => {
    expect(clean(raw)).toBe(expected);
  });

  test("mantém acento, emoji, tab e quebra de linha", () => {
    const text = "memória\tcheia 🩹\nlinha 2 — ok";
    expect(clean(text)).toBe(text);
  });
});

test("log e evento hostis não chegam crus ao terminal", () => {
  const p = pod({
    statuses: [
      {
        ready: false,
        restartCount: 3,
        state: { waiting: { reason: "CrashLoopBackOff" } },
        lastState: { terminated: { exitCode: 1 } },
      },
    ],
  });
  const snap = snapshot(p, [event("FailedMount", "x\x1b[2J")], {
    app: { previous: "\x1b[2J\x1b]52;c;cm0=\x07panic: sem DATABASE_URL" },
  });
  const out = render(snap, analyze(snap));
  expect(out).toContain("panic: sem DATABASE_URL");
  expect(out).not.toMatch(/\x1b(?!\[\d*m)/);
  expect(out).not.toContain("cm0=");
});
