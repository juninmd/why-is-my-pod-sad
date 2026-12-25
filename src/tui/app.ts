import { currentContext, currentNamespace, listContexts } from "../kubectl.ts";
import { Runner } from "./effects.ts";
import { KeyParser } from "./keys.ts";
import { type Effect, initialState, type Message, update } from "./state.ts";
import { view } from "./view.ts";

/** O laço da TUI: teclado e tamanho do terminal entram, linhas saem. O resto é puro. */

const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[2J";
const LEAVE = "\x1b[?2004l\x1b[?25h\x1b[?1049l";
const SYNC_ON = "\x1b[?2026h";
const SYNC_OFF = "\x1b[?2026l";

const REFRESH_MS = 3000;
/** Um ESC sozinho e o começo de uma seta são o mesmo byte: só o silêncio diz qual foi. */
const ESC_WAIT_MS = 40;

export interface TuiOptions {
  context?: string;
  namespace?: string;
  allNamespaces: boolean;
}

/** Motivo para não abrir a TUI aqui, ou undefined. */
export function cannotRun(): string | undefined {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return "a TUI precisa de um terminal interativo; em script, use `wimps` sem `tui`";
  }
  if (process.env.TERM === "dumb") return "este terminal (TERM=dumb) não desenha telas";
  return undefined;
}

export async function runTui(options: TuiOptions): Promise<number> {
  const problem = cannotRun();
  if (problem) throw new Error(problem);

  // Fixa o contexto na abertura: um `kubectl config use-context` em outra aba não pode mudar
  // para qual cluster esta tela aponta.
  const context = options.context ?? (await currentContext());
  if (!context) {
    // Sem kubeconfig nenhum (dentro de um pod) só há um cluster; com contextos, alguém tem de escolher.
    const known = await listContexts().catch(() => []);
    if (known.length) throw new Error(`o kubeconfig não tem contexto ativo; escolha com --context (${known.join(", ")})`);
  }
  const namespace = options.allNamespaces
    ? undefined
    : (options.namespace ?? (await currentNamespace(context)));

  const { stdin, stdout } = process;
  const size = () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 });
  const [state, first] = initialState({ context, namespace }, size());

  let drawn: string[] = [];
  let scheduled = false;
  let done = false;
  const { promise: finished, resolve: finish } = Promise.withResolvers<number>();

  const draw = () => {
    scheduled = false;
    if (done) return;
    const lines = view(state, Date.now());
    // Só as linhas que mudaram: sem piscar, e leve por SSH.
    const changes = lines.map((l, i) => (l === drawn[i] ? "" : `\x1b[${i + 1};1H${l}\x1b[0m`)).join("");
    drawn = lines;
    if (changes) stdout.write(SYNC_ON + changes + SYNC_OFF);
  };
  const redrawSoon = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(draw);
  };

  const send = (m: Message) => {
    if (done) return;
    run(update(state, m));
    redrawSoon();
  };
  const runner = new Runner(send);
  const run = (effects: Effect[]) => {
    for (const e of effects) {
      if (e.type === "quit") finish(0);
      else void runner.run(e);
    }
  };

  const parser = new KeyParser();
  let escTimer: Timer | undefined;
  const onData = (chunk: Buffer | string) => {
    clearTimeout(escTimer);
    for (const input of parser.feed(chunk.toString())) send({ type: "input", input });
    if (parser.waiting) {
      escTimer = setTimeout(() => {
        for (const input of parser.flush()) send({ type: "input", input });
      }, ESC_WAIT_MS);
    }
  };
  const onResize = () => {
    drawn = [];
    stdout.write("\x1b[2J");
    send({ type: "resize", ...size() });
  };

  const onSignal = () => finish(130);
  const restore = () => {
    if (done) return;
    done = true;
    runner.close();
    stdin.setRawMode(false);
    stdout.write(LEAVE);
  };
  // Se algo escapar, o terminal volta ao normal antes de a mensagem aparecer.
  const onCrash = (err: unknown) => {
    restore();
    console.error(err);
    process.exit(3);
  };

  stdout.write(ENTER);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  stdin.on("data", onData);
  stdin.on("end", onSignal);
  stdout.on("resize", onResize);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  process.on("SIGINT", onSignal);
  process.on("uncaughtException", onCrash);
  process.on("unhandledRejection", onCrash);

  run(first);
  draw();
  const ticker = setInterval(() => send({ type: "tick", now: Date.now() }), REFRESH_MS);

  try {
    return await finished;
  } finally {
    clearInterval(ticker);
    clearTimeout(escTimer);
    restore();
  }
}
