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

const DEAF_MS = 60;

export interface TuiOptions {
  context?: string;
  namespace?: string;
  allNamespaces: boolean;
  readonly: boolean;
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
  const [state, first] = initialState({ context, namespace }, size(), options.readonly);

  let drawn: string[] = [];
  let scheduled = false;
  let done = false;
  /** O terminal está com um `kubectl exec` ou `edit`: nada de desenhar nem de ler teclas. */
  let lent = false;
  let deafUntil = 0;
  const { promise: finished, resolve: finish } = Promise.withResolvers<number>();

  const draw = () => {
    scheduled = false;
    if (done || lent) return;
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
  const lend = async (title: string, work: () => Promise<number>): Promise<number> => {
    if (lent) throw new Error("o terminal já está com outro comando");
    lent = true;
    clearTimeout(escTimer);
    parser.reset();
    stdin.off("data", onData);
    stdin.pause();
    stdin.setRawMode(false);
    stdout.write(`${LEAVE}\n── ${title} · contexto ${state.scope.context ?? "padrão"} · saia para voltar ao wimps ──\n`);
    try {
      return await work();
    } finally {
      lent = false;
      drawn = [];
      if (!done) {
        stdin.setRawMode(true);
        // O que sobrou do comando (respostas do terminal, teclas a mais) não é para a TUI.
        deafUntil = Date.now() + DEAF_MS;
        stdin.on("data", onData);
        stdin.resume();
        stdout.write(ENTER);
        send({ type: "resize", ...size() });
      }
    }
  };
  const runner = new Runner(send, lend);
  const run = (effects: Effect[]) => {
    for (const e of effects) {
      if (e.type === "quit") finish(0);
      else void runner.run(e);
    }
  };

  const parser = new KeyParser();
  let escTimer: Timer | undefined;
  const onData = (chunk: Buffer | string) => {
    if (Date.now() < deafUntil) return;
    clearTimeout(escTimer);
    for (const input of parser.feed(chunk.toString())) {
      // Uma tecla deste bloco abriu um shell: as seguintes não podem virar comando da TUI.
      if (lent) return;
      send({ type: "input", input });
    }
    if (parser.waiting) {
      escTimer = setTimeout(() => {
        for (const input of parser.flush()) send({ type: "input", input });
      }, ESC_WAIT_MS);
    }
  };
  const onResize = () => {
    // A tela é do shell ou do editor; o tamanho novo é lido quando ela voltar.
    if (lent) return;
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
  // Num `kubectl edit`, o Ctrl-C é do editor, não da TUI.
  process.on("SIGINT", () => {
    if (!lent) onSignal();
  });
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
