/** Teclado cru do terminal -> nomes de tecla. Puro: quem lê o stdin é o app.ts. */

export type Input = { key: string } | { paste: string };

const SEQUENCES: Record<string, string> = {
  "\x1b[A": "up",
  "\x1b[B": "down",
  "\x1b[C": "right",
  "\x1b[D": "left",
  "\x1bOA": "up",
  "\x1bOB": "down",
  "\x1bOC": "right",
  "\x1bOD": "left",
  "\x1b[H": "home",
  "\x1b[F": "end",
  "\x1bOH": "home",
  "\x1bOF": "end",
  "\x1b[1~": "home",
  "\x1b[4~": "end",
  "\x1b[7~": "home",
  "\x1b[8~": "end",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[3~": "delete",
  "\x1b[Z": "shift-tab",
};

const CONTROLS: Record<string, string> = {
  "\r": "enter",
  "\n": "enter",
  "\t": "tab",
  "\x7f": "backspace",
  "\b": "backspace",
  " ": "space",
};

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
/** Resposta do terminal a uma consulta (OSC, DCS…): não é tecla, vai inteira para o lixo. */
const REPLY = /^\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)/;
const ESCAPE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[ -~]|\[?$)/;

export class KeyParser {
  private pending = "";

  /** Há um ESC sozinho ou uma sequência pela metade: o app espera um pouco e chama flush(). */
  get waiting(): boolean {
    return this.pending !== "" && !this.pending.startsWith(PASTE_START);
  }

  feed(chunk: string): Input[] {
    this.pending += chunk;
    const out: Input[] = [];
    while (this.pending) {
      // Texto colado vem marcado: sem isso, colar "y" num lugar errado confirmaria uma ação.
      if (this.pending.startsWith(PASTE_START)) {
        const end = this.pending.indexOf(PASTE_END);
        if (end < 0) break;
        out.push({ paste: this.pending.slice(PASTE_START.length, end) });
        this.pending = this.pending.slice(end + PASTE_END.length);
        continue;
      }
      if (this.pending[0] === "\x1b") {
        const reply = REPLY.exec(this.pending)?.[0];
        if (reply) {
          this.pending = this.pending.slice(reply.length);
          continue;
        }
        if (/^\x1b[\]PX^_]/.test(this.pending)) break;
        const seq = ESCAPE.exec(this.pending)?.[0];
        if (seq === "\x1b" || seq === "\x1b[") break;
        if (seq) {
          const key = SEQUENCES[seq];
          if (key) out.push({ key });
          this.pending = this.pending.slice(seq.length);
          continue;
        }
        if (/^\x1b\[/.test(this.pending)) break;
        out.push({ key: "esc" });
        this.pending = this.pending.slice(1);
        continue;
      }
      const char = String.fromCodePoint(this.pending.codePointAt(0) as number);
      this.pending = this.pending.slice(char.length);
      const code = char.charCodeAt(0);
      if (CONTROLS[char]) out.push({ key: CONTROLS[char] });
      else if (code < 32) out.push({ key: `ctrl-${String.fromCharCode(code + 96)}` });
      else out.push({ key: char });
    }
    return out;
  }

  reset(): void {
    this.pending = "";
  }

  /** Nada chegou depois do ESC: era a tecla Esc mesmo. */
  flush(): Input[] {
    const had = this.waiting;
    if (had) this.pending = "";
    return had ? [{ key: "esc" }] : [];
  }
}
