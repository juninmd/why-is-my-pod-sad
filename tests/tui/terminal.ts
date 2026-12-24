import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "../../src/index.ts");

/** A CLI de verdade num pseudoterminal, com um kubectl falso no PATH que registra cada chamada. */
export class TuiProcess {
  private readonly dir = mkdtempSync(join(tmpdir(), "wimps-tui-"));
  private readonly screen: string[] = [];
  private readonly proc: Bun.Subprocess;
  raw = "";

  constructor(kubectl: string, args = ["tui"], size = { cols: 120, rows: 30 }) {
    const bin = join(this.dir, "kubectl");
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${this.dir}/calls"\n${kubectl}\n`);
    chmodSync(bin, 0o755);
    this.proc = Bun.spawn([process.execPath, CLI, ...args], {
      env: { ...process.env, PATH: `${this.dir}:${process.env.PATH}`, TERM: "xterm-256color" },
      terminal: { ...size, data: (_, bytes) => this.onData(new TextDecoder().decode(bytes)) },
    });
  }

  /** A mesma CLI, com o mesmo kubectl falso, fora de um terminal. */
  piped(args: string[]) {
    return Bun.spawnSync([process.execPath, CLI, ...args], { env: { ...process.env, PATH: `${this.dir}:${process.env.PATH}` } });
  }

  private onData(chunk: string): void {
    this.raw += chunk;
    // A TUI endereça linha a linha: a última escrita de cada uma é o que está na tela.
    for (const m of this.raw.matchAll(/\x1b\[(\d+);1H([^\n]*?)\x1b\[0m(?=\x1b\[\d+;1H|\x1b\[\?2026l)/g)) {
      this.screen[Number(m[1]) - 1] = Bun.stripANSI(m[2] ?? "");
    }
  }

  get text(): string {
    return this.screen.join("\n");
  }

  get calls(): string[] {
    return readFileSync(join(this.dir, "calls"), "utf8").trim().split("\n");
  }

  press(keys: string): void {
    this.proc.terminal?.write(keys);
  }

  /** Espera o texto aparecer na tela da TUI. */
  see(expected: string): Promise<void> {
    return this.until(expected, () => this.text);
  }

  /** Espera o texto passar pelo terminal, também fora da TUI (um shell, um editor). */
  output(expected: string): Promise<void> {
    return this.until(expected, () => this.raw);
  }

  private async until(expected: string, read: () => string): Promise<void> {
    const deadline = Date.now() + 8000;
    while (!read().includes(expected)) {
      if (Date.now() > deadline) throw new Error(`não apareceu "${expected}" em:\n${read()}`);
      await Bun.sleep(15);
    }
  }

  kill(signal: NodeJS.Signals): void {
    this.proc.kill(signal);
  }

  get exited(): Promise<number> {
    return this.proc.exited;
  }

  dispose(): void {
    this.proc.kill("SIGKILL");
    this.proc.terminal?.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
