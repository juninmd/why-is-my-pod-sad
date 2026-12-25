import { collect, listPods, resolvePod } from "../collect.ts";
import {
  currentNamespace,
  kubectl,
  KubectlError,
  kubectlInteractive,
  kubectlJson,
  kubectlStream,
  kubectlTry,
  listContexts,
  type Stream,
  type Target,
} from "../kubectl.ts";
import { analyze } from "../rules.ts";
import { clean } from "../sanitize.ts";
import { collectService } from "../service-collect.ts";
import { analyzeService } from "../service-rules.ts";
import type { EndpointSlice, Service } from "../service-types.ts";
import type { Pod } from "../types.ts";
import { redactSecret } from "./secret.ts";
import type { Effect, ListScreen, Message, Ref } from "./state.ts";
import { eventTable, type KubeEvent, parseApiResources, parseTable, podTable, serviceTable, type Table } from "./table.ts";

/** A ponte com o kubectl: executa os efeitos que `update` pediu e devolve mensagens. */

type Send = (m: Message) => void;
type EffectOf<T extends Effect["type"]> = Extract<Effect, { type: T }>;

/** Linhas de log que já existem ao abrir; as novas chegam pelo `-f`. */
const LOG_TAIL = 500;
/** O log chega em rajadas: junta o que veio neste intervalo num redesenho só. */
const LOG_FLUSH_MS = 80;

/** Texto do cluster pronto para uma tela de largura fixa: sem escape de terminal, sem tab. */
export const screenLines = (text: string): string[] =>
  clean(text.replace(/\r\n?/g, "\n").replaceAll("\t", "    "))
    .replace(/\n$/, "")
    .split("\n");

/**
 * O JSON do cluster com todo texto já limpo. Nome de imagem, dono do pod, `terminationMessage`: a API
 * aceita sequência de escape em vários campos, então a limpeza é na entrada, e não campo a campo.
 */
export const cleanDeep = <T>(value: T): T => {
  if (typeof value === "string") return clean(value) as T;
  if (Array.isArray(value)) return value.map(cleanDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), cleanDeep(v)])) as T;
  }
  return value;
};

/** Sem conexão, o kubectl escreve o próprio log interno (`E1224 16:26:54 …`) antes da frase útil. */
const INTERNAL_LOG = /^[EWI]\d{4} /;

export const errorText = (e: unknown): string => {
  if (!(e instanceof KubectlError)) return clean((e as Error).message);
  return clean(e.stderr.split("\n").find((l) => l.trim() && !INTERNAL_LOG.test(l)) ?? e.message);
};

export class Runner {
  private logs?: Stream;
  private readonly forwards = new Map<number, Stream>();

  constructor(
    private readonly send: Send,
    /** Empresta o terminal para um kubectl interativo e o toma de volta. */
    private readonly lend: (title: string, run: () => Promise<number>) => Promise<number>,
  ) {}

  private readonly closing = new AbortController();

  /** Mata o que ficaria vivo depois que a TUI fecha. */
  close(): void {
    this.closing.abort();
    this.logs?.stop();
    for (const f of this.forwards.values()) f.stop();
  }

  async run(e: Effect): Promise<void> {
    switch (e.type) {
      case "list":
        return this.answer(e.id, "list", async () => ({ at: Date.now(), table: await loadTable(e) }));
      case "diagnose":
        return this.answer(e.id, "diagnosis", () => diagnose(e));
      case "text":
        return this.answer(e.id, "text", () => loadText(e));
      case "logs":
        return this.follow(e);
      case "stop-logs":
        this.logs?.stop();
        this.logs = undefined;
        return;
      case "pick":
        return this.answer(e.id, "picker", () => pick(e));
      case "open-pods-of":
        return this.orFlash(async () => {
          this.send({ type: "pods-of", from: e.from, ref: e.ref, selector: await selectorOf(e.ref, e.context) });
        });
      case "open-logs-of":
        return this.orFlash(async () => {
          this.send({ type: "logs-of", from: e.from, pod: await podFor(e.ref, e.context), previous: e.previous });
        });
      case "switch-context":
        return this.orFlash(async () => {
          // `--context` com nome errado só falharia depois, em cada leitura.
          if (!(await listContexts()).includes(e.context)) throw new Error(`não há contexto "${e.context}" no kubeconfig`);
          this.send({ type: "context", context: e.context, namespace: await currentNamespace(e.context) });
        });
      case "act":
        return this.act(e);
      case "shell": {
        const code = await this.lend(e.title, () => kubectlInteractive(e.args, e.scope, this.closing.signal));
        // 130 é o Ctrl-C de quem saiu do shell; não é falha.
        const failed = code !== 0 && code !== 130;
        return this.send({ type: "acted", text: failed ? `o shell terminou com exit ${code}` : "shell encerrado", bad: failed });
      }
      case "aim":
        return this.orFlash(async () => {
          this.send({ type: "aimed", from: e.from, action: e.action, pod: cleanDeep(await podFor(e.ref, e.context)) });
        });
      case "forward":
        return this.forward(e);
      case "stop-forward":
        this.forwards.get(e.id)?.stop();
        this.forwards.delete(e.id);
        return;
      case "resources": {
        // Sem isso só se perde o completar do `:`; não vale um erro na tela.
        // Uma API agregada fora do ar faz o comando falhar no fim, com o resto já impresso.
        const out = await kubectl(["api-resources"], { context: e.context }).catch((err) =>
          err instanceof KubectlError ? err.stdout : "",
        );
        const resources = parseApiResources(clean(out));
        if (resources.length) this.send({ type: "resources", context: e.context, resources });
        return;
      }
    }
  }

  private async act({ action, context }: EffectOf<"act">): Promise<void> {
    const t: Target = { context, namespace: action.namespace };
    try {
      if (action.interactive) {
        const code = await this.lend(action.title, () => kubectlInteractive(action.args, t, this.closing.signal));
        if (code !== 0) throw new Error(`${action.title}: kubectl saiu com exit ${code}`);
      } else {
        await kubectl(action.args, t);
      }
      this.send({ type: "acted", text: `✔ ${action.done}` });
    } catch (err) {
      this.send({ type: "acted", text: errorText(err), bad: true });
    }
  }

  private forward({ id, ref, ports, context }: EffectOf<"forward">): void {
    let up = false;
    this.forwards.set(
      id,
      kubectlStream(["port-forward", "--", `${ref.kind}/${ref.name}`, ports], target(ref, context), {
        data: () => {
          if (!up) this.send({ type: "forward-up", id });
          up = true;
        },
        // Uma conexão que falha aparece aqui sem derrubar o túnel; o motivo da queda vem no end.
        problem: () => {},
        end: (error) => {
          this.forwards.delete(id);
          this.send({ type: "forward-down", id, ...(error ? { error: clean(error) } : {}) });
        },
      }),
    );
  }

  /** Uma leitura que pertence a uma tela: o erro aparece nela, não derruba a TUI. */
  private async answer<T extends "list" | "diagnosis" | "text" | "picker">(
    id: number,
    type: T,
    read: () => Promise<object>,
  ): Promise<void> {
    try {
      this.send({ type, id, at: Date.now(), ...(await read()) } as Message);
    } catch (err) {
      this.send({ type, id, at: Date.now(), error: errorText(err) } as Message);
    }
  }

  private async orFlash(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.send({ type: "flash", text: errorText(err), bad: true });
    }
  }

  private follow(e: EffectOf<"logs">): void {
    const { log, id } = e;
    const args = ["logs", e.ref.name, "-c", log.container, `--tail=${LOG_TAIL}`];
    if (log.timestamps) args.push("--timestamps");
    args.push(log.previous ? "--previous" : "--follow");
    let partial = "";
    let batch: string[] = [];
    let timer: Timer | undefined;
    const flush = () => {
      timer = undefined;
      if (batch.length) this.send({ type: "log", id, lines: batch });
      batch = [];
    };
    this.logs = kubectlStream(args, target(e.ref, e.context), {
      data: (chunk) => {
        const parts = (partial + chunk).split("\n");
        partial = parts.pop() ?? "";
        batch.push(...parts.flatMap(screenLines));
        timer ??= setTimeout(flush, LOG_FLUSH_MS);
      },
      problem: (line) => this.send({ type: "log-problem", id, error: clean(line) }),
      end: (error) => {
        clearTimeout(timer);
        if (partial) batch.push(...screenLines(partial));
        flush();
        this.send({ type: "log-end", id, ...(error ? { error: clean(error) } : {}) });
      },
    });
  }
}

const target = (ref: Ref, context?: string): Target => ({ context, namespace: ref.namespace });

async function loadTable({ kind, scope, origin }: EffectOf<"list">): Promise<Table> {
  const everywhere = !scope.namespace;
  const selection = selectionArgs(origin);
  if (kind === "pods") {
    const pods = selection.length
      ? ((await kubectlJson<{ items?: Pod[] }>(
          ["get", "pods", ...(everywhere ? ["--all-namespaces"] : []), ...selection],
          scope,
        )).items ?? [])
      : await listPods(scope, everywhere);
    return podTable(cleanDeep(pods), Date.now());
  }
  const all = everywhere ? ["--all-namespaces"] : [];
  if (kind === "services") {
    const [services, slices] = await Promise.all([
      kubectlJson<{ items?: Service[] }>(["get", "services", ...all], scope),
      kubectlTry(["get", "endpointslices", ...all, "-o", "json"], scope),
    ]);
    const known = "out" in slices ? ((JSON.parse(slices.out) as { items?: EndpointSlice[] }).items ?? []) : null;
    return serviceTable(cleanDeep(services.items ?? []), known, Date.now());
  }
  if (kind === "events") {
    const { items = [] } = await kubectlJson<{ items?: KubeEvent[] }>(["get", "events", ...all], scope);
    return cleanTable(eventTable(items, Date.now()));
  }
  return cleanTable(parseTable(await kubectl(["get", kind, ...all], scope), scope.namespace));
}

/**
 * Mensagem de evento e coluna de CRD são texto livre: passam pelo mesmo filtro dos logs. O nome fica
 * cru, porque é ele que vai para o kubectl; `currentRef` recusa o que não for seguro.
 */
const cleanTable = (t: Table): Table => ({
  columns: t.columns.map(clean),
  rows: t.rows.map((r) => ({ ...r, cells: r.cells.map((c) => clean(c).replaceAll("\n", " ")) })),
});

function selectionArgs(origin: ListScreen["origin"]): string[] {
  if (origin?.selector) return ["-l", origin.selector];
  if (origin?.fieldSelector) return ["--field-selector", origin.fieldSelector];
  return [];
}

async function diagnose({ ref, context }: EffectOf<"diagnose">): Promise<object> {
  const t = target(ref, context);
  const at = Date.now();
  if (ref.kind === "services") {
    const service = await collectService(await kubectlJson<Service>(["get", "service", ref.name], t), t);
    return { at, service: cleanDeep(service), findings: analyzeService(service).map(cleanEvidence) };
  }
  // Nome exato, e não resolvePod: se este pod sumiu, mostrar outro parecido enganaria.
  const pod = await collect(await kubectlJson<Pod>(["get", "pod", ref.name], t), t, { tail: 50, logs: true });
  return { at, pod: { ...pod, pod: cleanDeep(pod.pod) }, findings: analyze(pod).map(cleanEvidence) };
}

const cleanEvidence = <T extends { title: string; detail: string; hint?: string; evidence?: string[] }>(f: T): T => ({
  ...f,
  title: clean(f.title),
  detail: clean(f.detail),
  ...(f.hint ? { hint: clean(f.hint) } : {}),
  ...(f.evidence ? { evidence: f.evidence.flatMap((e) => screenLines(String(e))) } : {}),
});

async function loadText({ what, ref, context, reveal = false, objectKind }: EffectOf<"text">): Promise<object> {
  const t = target(ref, context);
  // `--` antes do que veio do cluster: um nome nunca é lido como flag.
  if (what === "describe") return { lines: screenLines(await kubectl(["describe", "--", ref.kind, ref.name], t)) };
  if (what === "events") {
    const selector = [`involvedObject.name=${ref.name}`, objectKind && `involvedObject.kind=${objectKind}`];
    const { items = [] } = await kubectlJson<{ items?: KubeEvent[] }>(
      // Evento de nó e de outros objetos do cluster mora em algum namespace, quase sempre no default.
      ["get", "events", ...(ref.namespace ? [] : ["--all-namespaces"]), "--field-selector", selector.filter(Boolean).join(",")],
      t,
    );
    const rows = eventTable(items, Date.now()).rows.map(({ cells: [age, type, reason, , message] }) =>
      `${(age ?? "").padEnd(5)} ${(type ?? "").padEnd(8)} ${reason}: ${message}`,
    );
    return { lines: rows.flatMap(screenLines) };
  }
  const yaml = await kubectl(["get", "-o", "yaml", "--", ref.kind, ref.name], t);
  const { text, secret } = redactSecret(yaml, reveal, ref.kind);
  return { lines: screenLines(text), ...(secret ? { secret: reveal ? "shown" : "hidden" } : {}) };
}

async function pick({ purpose, context }: EffectOf<"pick">): Promise<object> {
  if (purpose === "context") {
    return { items: (await listContexts()).map((c) => ({ value: c, label: c, current: c === context })) };
  }
  const out = await kubectl(["get", "namespaces", "-o", "name"], { context });
  const names = out.split("\n").filter(Boolean).map((l) => l.replace(/^namespace\//, ""));
  return { items: [{ value: "", label: "(todos)" }, ...names.map((n) => ({ value: n, label: n }))] };
}

interface Workload {
  spec?: {
    selector?: {
      matchLabels?: Record<string, string>;
      matchExpressions?: { key: string; operator: string; values?: string[] }[];
    };
  };
}

/** `spec.selector` no formato do `-l`. */
export function selectorArg(w: Workload): string {
  const { matchLabels = {}, matchExpressions = [] } = w.spec?.selector ?? {};
  return [
    ...Object.entries(matchLabels).map(([k, v]) => `${k}=${v}`),
    ...matchExpressions.map(({ key, operator, values = [] }) => {
      if (operator === "Exists") return key;
      if (operator === "DoesNotExist") return `!${key}`;
      return `${key} ${operator === "In" ? "in" : "notin"} (${values.join(",")})`;
    }),
  ].join(",");
}

async function selectorOf(ref: Ref, context?: string): Promise<string> {
  const selector = selectorArg(await kubectlJson<Workload>(["get", ref.kind, ref.name], target(ref, context)));
  // Selector vazio listaria o namespace inteiro como se fosse deste recurso.
  if (!selector) throw new Error(`${ref.kind}/${ref.name} não tem selector`);
  return selector;
}

/** O pod de quem o log interessa: o próprio, ou o mais triste do Deployment. */
async function podFor(ref: Ref, context?: string): Promise<Pod> {
  const t = target(ref, context);
  if (ref.kind === "pods") return kubectlJson<Pod>(["get", "pod", ref.name], t);
  return resolvePod(undefined, t, await selectorOf(ref, context));
}
