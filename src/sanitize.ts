import type { Finding } from "./types.ts";

// OSC/DCS/APC/PM (título da janela, clipboard, hyperlink) terminam em BEL ou ESC \; CSI cobre cor e cursor.
const ESCAPES =
  /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c\n]*(?:\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;
// O que sobra de C0/C1 (menos \t e \n) e os controles de direção, que invertem o texto na tela.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Texto vindo do cluster (logs, eventos, mensagens) pronto para o terminal. Um container controla
 * o próprio log: sem isso ele apaga a tela, troca o título ou grava no clipboard de quem diagnostica.
 */
export const clean = (s: string): string => s.replace(ESCAPES, "").replace(CONTROLS, "");

export const cleanFinding = (f: Finding): Finding => ({
  ...f,
  title: clean(f.title),
  ...(f.detail && { detail: clean(f.detail) }),
  ...(f.hint && { hint: clean(f.hint) }),
  ...(f.evidence && { evidence: f.evidence.map((e) => clean(String(e))) }),
});
