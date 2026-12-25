import type { ServiceSnapshot } from "../service-types.ts";
import type { Finding, Pod, PodSnapshot } from "../types.ts";
import { content } from "./content.ts";
import type { Input } from "./keys.ts";
import { clean } from "../sanitize.ts";
import { type ApiResource, bySadness, byName, resolveKind, type Row, type Table } from "./table.ts";

/**
 * O estado da TUI e a única função que o muda. Nada aqui fala com o kubectl nem com o terminal:
 * `update` devolve efeitos, o effects.ts executa e a resposta volta como mensagem. É o que permite
 * testar a navegação inteira sem cluster e sem tela.
 */

/** Onde ler. Sem namespace = todos. O contexto é fixo: trocar o do kubeconfig por fora não muda a TUI. */
export interface Scope {
  context?: string;
  namespace?: string;
}

export interface Ref {
  kind: string;
  name: string;
  namespace?: string;
}

export interface ListScreen {
  type: "list";
  id: number;
  kind: string;
  namespace?: string;
  /** Lista derivada de outra coisa: os pods de um Deployment, de um nó. */
  origin?: { label: string; selector?: string; fieldSelector?: string };
  table?: Table;
  /** Momento da última leitura boa. */
  at?: number;
  error?: string;
  loading: boolean;
  /** O cursor segue o item, não a posição: a lista se reordena sozinha. */
  cursorKey?: string;
  cursor: number;
  filter: string;
  sadOnly: boolean;
  sortByName: boolean;
}

export interface DiagnosisScreen {
  type: "diagnosis";
  id: number;
  ref: Ref;
  pod?: PodSnapshot;
  service?: ServiceSnapshot;
  findings?: Finding[];
  at?: number;
  error?: string;
  loading: boolean;
  scroll: number;
}

export interface TextScreen {
  type: "text";
  id: number;
  what: "logs" | "yaml" | "describe" | "events";
  ref: Ref;
  lines?: string[];
  error?: string;
  scroll: number;
  wrap: boolean;
  search: string;
  /** Só nos logs. */
  log?: {
    containers: string[];
    container: string;
    previous: boolean;
    timestamps: boolean;
    follow: boolean;
    ended?: string;
  };
  /** YAML de um Secret: valores escondidos até alguém pedir. */
  secret?: "hidden" | "shown";
  /** O que a última tecla pediu, e não o que a última resposta trouxe. */
  reveal: boolean;
}

export type Screen = ListScreen | DiagnosisScreen | TextScreen;

export interface PickerItem {
  value: string;
  label: string;
  current?: boolean;
}

export type Overlay =
  | { type: "help" }
  | {
      type: "picker";
      id: number;
      purpose: "namespace" | "context" | "container";
      title: string;
      items?: PickerItem[];
      error?: string;
      query: string;
      cursor: number;
    }
  | { type: "prompt"; purpose: "filter" | "command" | "search"; value: string };

export interface State {
  scope: Scope;
  stack: Screen[];
  overlay?: Overlay;
  flash?: { text: string; bad?: boolean };
  resources: ApiResource[];
  cols: number;
  rows: number;
  nextId: number;
}

export type Effect =
  | { type: "list"; id: number; kind: string; scope: Scope; origin?: ListScreen["origin"] }
  | { type: "diagnose"; id: number; ref: Ref; context?: string }
  | { type: "text"; id: number; what: "yaml" | "describe" | "events"; ref: Ref; context?: string; reveal: boolean; objectKind?: string }
  | { type: "logs"; id: number; ref: Ref; context?: string; log: NonNullable<TextScreen["log"]> }
  | { type: "stop-logs" }
  | { type: "pick"; id: number; purpose: "namespace" | "context"; context?: string }
  | { type: "open-pods-of"; from: number; ref: Ref; context?: string }
  | { type: "open-logs-of"; from: number; ref: Ref; context?: string; previous: boolean }
  | { type: "switch-context"; context: string }
  | { type: "resources"; context?: string }
  | { type: "quit" };

export type Message =
  | { type: "input"; input: Input }
  | { type: "resize"; cols: number; rows: number }
  | { type: "tick"; now: number }
  | { type: "list"; id: number; at: number; table?: Table; error?: string }
  | {
      type: "diagnosis";
      id: number;
      at: number;
      pod?: PodSnapshot;
      service?: ServiceSnapshot;
      findings?: Finding[];
      error?: string;
    }
  | { type: "text"; id: number; lines?: string[]; error?: string; secret?: "hidden" | "shown" }
  | { type: "log"; id: number; lines: string[] }
  | { type: "log-problem"; id: number; error: string }
  | { type: "log-end"; id: number; error?: string }
  | { type: "picker"; id: number; items?: PickerItem[]; error?: string }
  | { type: "pods-of"; from: number; ref: Ref; selector: string }
  | { type: "logs-of"; from: number; pod: Pod; previous: boolean }
  | { type: "context"; context: string; namespace: string }
  | { type: "resources"; context?: string; resources: ApiResource[] }
  | { type: "flash"; text: string; bad?: boolean };

/** Atalhos numéricos, também desenhados como abas: dá para navegar sem decorar comando. */
export const TABS = [
  "pods",
  "deployments",
  "services",
  "ingresses",
  "statefulsets",
  "jobs",
  "configmaps",
  "secrets",
  "nodes",
];

/** Para antes de o `api-resources` responder, ou quando ele não responde. */
const CLUSTER_SCOPED = new Set([
  "nodes",
  "namespaces",
  "persistentvolumes",
  "storageclasses",
  "ingressclasses",
  "priorityclasses",
  "runtimeclasses",
  "clusterroles",
  "clusterrolebindings",
  "customresourcedefinitions",
  "apiservices",
  "validatingwebhookconfigurations",
  "mutatingwebhookconfigurations",
]);
export const WITH_PODS = new Set(["deployments", "statefulsets", "daemonsets", "replicasets", "jobs"]);
const MAX_LOG_LINES = 5000;
const DIAGNOSIS_EVERY_MS = 10_000;

export function initialState(scope: Scope, size: { cols: number; rows: number }): [State, Effect[]] {
  const s: State = { scope, stack: [], resources: [], ...size, nextId: 1 };
  return [s, [...openRoot(s, "pods"), { type: "resources", context: scope.context }]];
}

export const top = (s: State): Screen => s.stack[s.stack.length - 1] as Screen;

const resourceOf = (s: State, kind: string): ApiResource | undefined =>
  s.resources.find((r) => `${r.name}.${r.group}` === kind) ?? s.resources.find((r) => r.name === kind);

export const isNamespaced = (s: State, kind: string): boolean => {
  const known = resourceOf(s, kind);
  return known ? known.namespaced : !CLUSTER_SCOPED.has(kind);
};

/** Linhas visíveis depois do filtro, do "só tristes" e da ordenação. */
export function visibleRows(screen: ListScreen): Row[] {
  const words = screen.filter.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (row: Row) => {
    const text = [row.namespace, ...row.cells, row.verdict?.title].join(" ").toLowerCase();
    return words.every((w) =>
      w.length > 1 && w.startsWith("!") ? !text.includes(w.slice(1)) : text.includes(w),
    );
  };
  const rows = (screen.table?.rows ?? []).filter(
    (r) => (!screen.sadOnly || r.mood === "critical" || r.mood === "warn") && matches(r),
  );
  // Eventos já chegam do mais novo para o mais velho: reordenar perderia a linha do tempo.
  if (screen.kind === "events") return rows;
  return rows.sort(screen.sortByName ? byName : bySadness);
}

export const selectedRow = (screen: ListScreen): Row | undefined => visibleRows(screen)[screen.cursor];

/** Altura do corpo: a tela toda menos cabeçalho e rodapé (e, na lista, abas, colunas e veredito). */
export const bodyHeight = (s: State): number => {
  const screen = top(s);
  if (screen.type !== "list") return Math.max(1, s.rows - 3);
  return Math.max(1, s.rows - 5 - verdictHeight(s));
};

/** O painel de veredito some em terminal baixo e nos recursos que não têm regra. */
export const verdictHeight = (s: State): number => {
  const screen = top(s);
  return screen.type === "list" && ["pods", "services"].includes(screen.kind) && s.rows >= 18 ? 4 : 0;
};

function openRoot(s: State, kind: string): Effect[] {
  const effects: Effect[] = s.stack.some((x) => x.type === "text" && x.log) ? [{ type: "stop-logs" }] : [];
  s.stack = [];
  s.overlay = undefined;
  return [...effects, ...openList(s, kind)];
}

function openList(
  s: State,
  kind: string,
  origin?: ListScreen["origin"],
  namespace: string | null = s.scope.namespace ?? null,
): Effect[] {
  const screen: ListScreen = {
    type: "list",
    id: s.nextId++,
    kind,
    ...(isNamespaced(s, kind) && namespace ? { namespace } : {}),
    ...(origin ? { origin } : {}),
    loading: true,
    cursor: 0,
    filter: "",
    sadOnly: false,
    sortByName: false,
  };
  s.stack.push(screen);
  return [listEffect(s, screen)];
}

function refresh(s: State, screen: ListScreen | DiagnosisScreen): Effect[] {
  if (screen.loading) return [];
  screen.loading = true;
  return screen.type === "list"
    ? [listEffect(s, screen)]
    : [{ type: "diagnose", id: screen.id, ref: screen.ref, context: s.scope.context }];
}

const listEffect = (s: State, screen: ListScreen): Effect => ({
  type: "list",
  id: screen.id,
  kind: screen.kind,
  scope: { context: s.scope.context, namespace: screen.namespace },
  ...(screen.origin ? { origin: screen.origin } : {}),
});

function openDiagnosis(s: State, ref: Ref): Effect[] {
  const id = s.nextId++;
  s.stack.push({ type: "diagnosis", id, ref, loading: true, scroll: 0 });
  return [{ type: "diagnose", id, ref, context: s.scope.context }];
}

function openText(s: State, what: "yaml" | "describe" | "events", ref: Ref): Effect[] {
  s.stack.push({ type: "text", id: 0, what, ref, scroll: 0, wrap: what === "events", search: "", reveal: false });
  return readText(s, top(s) as TextScreen);
}

/** Cada leitura tem o seu id: uma resposta atrasada não traz de volta o Secret que se escondeu. */
function readText(s: State, screen: TextScreen): Effect[] {
  screen.id = s.nextId++;
  const { id, ref, reveal } = screen;
  const what = screen.what as "yaml" | "describe" | "events";
  const objectKind = what === "events" ? resourceOf(s, ref.kind)?.kind : undefined;
  return [{ type: "text", id, what, ref, context: s.scope.context, reveal, ...(objectKind ? { objectKind } : {}) }];
}

/** Containers do pod, com o que está com problema primeiro na escolha padrão. */
export function pickContainer(pod: Pod): string {
  const statuses = [
    ...(pod.status.containerStatuses ?? []),
    ...(pod.status.initContainerStatuses ?? []).filter((c) => c.state?.terminated?.exitCode !== 0),
  ];
  const broken =
    statuses.find((c) => c.ready === false && (c.restartCount ?? 0) > 0) ??
    statuses.find((c) => c.ready === false && c.state?.terminated?.exitCode !== 0);
  return broken?.name ?? pod.spec.containers[0]?.name ?? "";
}

function openLogs(s: State, pod: Pod, previous: boolean, container = pickContainer(pod)): Effect[] {
  const ref: Ref = { kind: "pods", name: pod.metadata.name, namespace: pod.metadata.namespace };
  const containers = [...pod.spec.containers, ...(pod.spec.initContainers ?? [])].map((c) => c.name);
  s.stack.push({
    type: "text",
    id: 0,
    what: "logs",
    ref,
    scroll: 0,
    wrap: true,
    search: "",
    reveal: false,
    log: { containers, container, previous, timestamps: false, follow: true },
  });
  return restartLogs(s, {});
}

/** Troca de container, de instância ou de timestamp: novo id, para o log antigo não se misturar. */
function restartLogs(s: State, change: Partial<NonNullable<TextScreen["log"]>>): Effect[] {
  const screen = top(s) as TextScreen;
  const { ended: _, ...log } = { ...(screen.log as NonNullable<TextScreen["log"]>), ...change };
  s.stack[s.stack.length - 1] = {
    ...screen,
    id: s.nextId++,
    lines: undefined,
    error: undefined,
    scroll: 0,
    log,
  };
  return [
    { type: "stop-logs" },
    { type: "logs", id: top(s).id, ref: screen.ref, context: s.scope.context, log },
  ];
}

/**
 * Nome que pode ir para o kubectl e para a tela. A API não valida o objeto de um Event nem o nome de
 * uma Role: `--all` viraria flag, e um caractere de controle mentiria na confirmação.
 */
const isSafeName = (name: string | undefined): name is string =>
  /^[A-Za-z0-9][^\s/%]*$/.test(name ?? "") && clean(name ?? "") === name;

/** O objeto sob o cursor, ou o da tela aberta. */
export function currentRef(s: State): Ref | undefined {
  const screen = top(s);
  if (screen.type !== "list") return screen.ref;
  const row = selectedRow(screen);
  if (!row) return undefined;
  // A linha de evento fala de outro objeto: "pod/api-123".
  if (screen.kind === "events") {
    const slash = row.name.indexOf("/");
    const [kind, name] = [row.name.slice(0, slash), row.name.slice(slash + 1)];
    const resolved = resolveKind(kind ?? "", s.resources);
    if (!resolved || !isSafeName(name)) return undefined;
    return { kind: resolved, name, ...(isNamespaced(s, resolved) && row.namespace ? { namespace: row.namespace } : {}) };
  }
  if (!isSafeName(row.name)) return undefined;
  return {
    kind: screen.kind,
    name: row.name,
    ...(isNamespaced(s, screen.kind) && row.namespace ? { namespace: row.namespace } : {}),
  };
}

function refOrWarn(s: State): Ref | undefined {
  const ref = currentRef(s);
  const screen = top(s);
  if (!ref && screen.type === "list" && selectedRow(screen)) {
    s.flash = { text: "o nome deste item não é seguro para passar ao kubectl", bad: true };
  }
  return ref;
}

const currentPod = (s: State): Pod | undefined => {
  const screen = top(s);
  if (screen.type === "list") return selectedRow(screen)?.pod;
  return screen.type === "diagnosis" ? screen.pod?.pod : undefined;
};

export function update(s: State, m: Message): Effect[] {
  switch (m.type) {
    case "input":
      return onInput(s, m.input);
    case "resize":
      s.cols = m.cols;
      s.rows = m.rows;
      clampScroll(s);
      return [];
    case "tick": {
      const screen = top(s);
      if (screen.type === "text" || screen.loading) return [];
      // O diagnóstico faz uma leitura por container: atualiza mais devagar que a lista.
      if (screen.type === "diagnosis" && m.now - (screen.at ?? 0) < DIAGNOSIS_EVERY_MS) return [];
      return refresh(s, screen);
    }
    case "list": {
      const screen = s.stack.find((x): x is ListScreen => x.type === "list" && x.id === m.id);
      if (!screen) return [];
      screen.loading = false;
      // Falhou agora: fica o que já estava na tela, com o erro e a idade dos dados à vista.
      screen.error = m.error;
      if (m.table) {
        screen.table = m.table;
        screen.at = m.at;
        restoreCursor(screen);
      }
      return [];
    }
    case "diagnosis": {
      const screen = s.stack.find((x): x is DiagnosisScreen => x.type === "diagnosis" && x.id === m.id);
      if (!screen) return [];
      screen.loading = false;
      screen.error = m.error;
      if (m.findings) Object.assign(screen, { pod: m.pod, service: m.service, findings: m.findings, at: m.at });
      return [];
    }
    case "text": {
      const screen = textScreen(s, m.id);
      if (screen) Object.assign(screen, { lines: m.lines, error: m.error, secret: m.secret });
      return [];
    }
    case "log": {
      const screen = textScreen(s, m.id);
      if (!screen) return [];
      const lines = [...(screen.lines ?? []), ...m.lines];
      const dropped = Math.max(0, lines.length - MAX_LOG_LINES);
      screen.lines = dropped ? lines.slice(dropped) : lines;
      screen.error = undefined;
      // Lendo o passado: o texto fica parado mesmo quando o começo do buffer é descartado.
      if (!screen.log?.follow) screen.scroll = Math.max(0, screen.scroll - dropped);
      return [];
    }
    case "log-problem": {
      const screen = textScreen(s, m.id);
      if (screen) screen.error = m.error;
      return [];
    }
    case "log-end": {
      const screen = textScreen(s, m.id);
      if (!screen?.log) return [];
      screen.error = m.error;
      screen.lines ??= [];
      screen.log.ended = m.error ?? "o container parou de escrever";
      return [];
    }
    case "picker":
      if (s.overlay?.type === "picker" && s.overlay.id === m.id) {
        s.overlay.items = m.items;
        s.overlay.error = m.error;
        s.overlay.cursor = Math.max(0, (m.items ?? []).findIndex((i) => i.current));
      }
      return [];
    // Quem já saiu da tela enquanto o kubectl respondia não é puxado de volta.
    case "pods-of":
      if (top(s).id !== m.from) return [];
      return openList(s, "pods", { label: `${m.ref.kind}/${m.ref.name}`, selector: m.selector }, m.ref.namespace);
    case "logs-of":
      if (top(s).id !== m.from) return [];
      return openLogs(s, m.pod, m.previous);
    case "context":
      s.scope = { context: m.context, namespace: m.namespace };
      s.resources = [];
      return [...openRoot(s, "pods"), { type: "resources", context: m.context }];
    case "resources":
      // Resposta de um contexto que já não é o da tela.
      if (m.context === s.scope.context) s.resources = m.resources;
      return [];
    case "flash":
      s.flash = { text: m.text, bad: m.bad };
      return [];
  }
}

const textScreen = (s: State, id: number) =>
  s.stack.find((x): x is TextScreen => x.type === "text" && x.id === id);

function restoreCursor(screen: ListScreen): void {
  const rows = visibleRows(screen);
  const at = rows.findIndex((r) => r.key === screen.cursorKey);
  screen.cursor = at >= 0 ? at : Math.min(screen.cursor, Math.max(0, rows.length - 1));
  screen.cursorKey = rows[screen.cursor]?.key;
}

function moveCursor(screen: ListScreen, to: number): void {
  const rows = visibleRows(screen);
  screen.cursor = Math.max(0, Math.min(rows.length - 1, to));
  screen.cursorKey = rows[screen.cursor]?.key;
}

export const maxScroll = (s: State, screen: DiagnosisScreen | TextScreen): number =>
  Math.max(0, content(screen, s.cols).lines.length - bodyHeight(s));

function clampScroll(s: State): void {
  const screen = top(s);
  if (screen.type !== "list") screen.scroll = Math.min(screen.scroll, maxScroll(s, screen));
}

function onInput(s: State, input: Input): Effect[] {
  s.flash = undefined;
  if ("paste" in input) {
    // Colar só vale onde se digita; na lista, cada letra colada seria um comando.
    const text = input.paste.replace(/[\x00-\x1f\x7f]/g, "");
    if (s.overlay?.type === "prompt") return setPrompt(s, s.overlay.value + text);
    if (s.overlay?.type === "picker") s.overlay.query += text;
    return [];
  }
  const { key } = input;
  if (key === "ctrl-c") return [{ type: "quit" }];
  switch (s.overlay?.type) {
    case "help":
      s.overlay = undefined;
      return [];
    case "prompt":
      return onPromptKey(s, key);
    case "picker":
      return onPickerKey(s, key);
  }
  const screen = top(s);
  if (key === "?") {
    s.overlay = { type: "help" };
    return [];
  }
  if (key === ":") {
    s.overlay = { type: "prompt", purpose: "command", value: "" };
    return [];
  }
  if (key === "q" || key === "esc") return goBack(s, key);
  switch (screen.type) {
    case "list":
      return onListKey(s, screen, key);
    case "diagnosis":
      return onDiagnosisKey(s, screen, key);
    case "text":
      return onTextKey(s, screen, key);
  }
}

function goBack(s: State, key: "q" | "esc" | string): Effect[] {
  const screen = top(s);
  if (key === "esc" && screen.type === "list" && (screen.filter || screen.sadOnly)) {
    screen.filter = "";
    screen.sadOnly = false;
    restoreCursor(screen);
    return [];
  }
  if (key === "esc" && screen.type === "text" && screen.search) {
    screen.search = "";
    return [];
  }
  // Esc na raiz não fecha: é a tecla que se aperta a mais.
  if (s.stack.length === 1) return key === "q" ? [{ type: "quit" }] : [];
  s.stack.pop();
  return screen.type === "text" && screen.log ? [{ type: "stop-logs" }] : [];
}

/** Teclas de rolagem comuns ao diagnóstico e aos textos; false = não era uma delas. */
function onScrollKey(s: State, screen: DiagnosisScreen | TextScreen, key: string): boolean {
  const page = bodyHeight(s) - 1;
  const end = maxScroll(s, screen);
  const following = screen.type === "text" && screen.log?.follow === true;
  const from = following ? end : screen.scroll;
  const to: Record<string, number> = {
    up: from - 1,
    k: from - 1,
    down: from + 1,
    j: from + 1,
    pageup: from - page,
    "ctrl-b": from - page,
    "ctrl-u": from - Math.floor(page / 2),
    pagedown: from + page,
    space: from + page,
    "ctrl-f": from + page,
    "ctrl-d": from + Math.floor(page / 2),
    home: 0,
    g: 0,
    end,
    G: end,
  };
  const target = to[key];
  if (target === undefined) return false;
  screen.scroll = Math.max(0, Math.min(end, target));
  // Subir solta o log; chegar no fim volta a acompanhar.
  if (screen.type === "text" && screen.log) screen.log.follow = screen.scroll >= end;
  return true;
}

/** Teclas que olham o objeto atual, iguais em todas as telas. */
function onInspectKey(s: State, key: string): Effect[] | undefined {
  const what = { d: "describe", y: "yaml", v: "events" }[key] as "describe" | "yaml" | "events" | undefined;
  if (what) {
    const ref = refOrWarn(s);
    return ref ? openText(s, what, ref) : [];
  }
  if (key === "l" || key === "p") {
    const pod = currentPod(s);
    if (pod) return openLogs(s, pod, key === "p");
    const ref = currentRef(s);
    if (ref && (ref.kind === "pods" || WITH_PODS.has(ref.kind))) {
      return [{ type: "open-logs-of", from: top(s).id, ref, context: s.scope.context, previous: key === "p" }];
    }
    s.flash = { text: "log só existe em pods e no que cria pods (Deployment, Job…)" };
    return [];
  }
  return undefined;
}

function onListKey(s: State, screen: ListScreen, key: string): Effect[] {
  const page = bodyHeight(s) - 1;
  const moves: Record<string, number> = {
    up: screen.cursor - 1,
    k: screen.cursor - 1,
    down: screen.cursor + 1,
    j: screen.cursor + 1,
    pageup: screen.cursor - page,
    "ctrl-b": screen.cursor - page,
    pagedown: screen.cursor + page,
    "ctrl-f": screen.cursor + page,
    home: 0,
    g: 0,
    end: Infinity,
    G: Infinity,
  };
  const move = moves[key];
  if (move !== undefined) {
    moveCursor(screen, move);
    return [];
  }
  const tab = /^[1-9]$/.test(key) ? TABS[Number(key) - 1] : undefined;
  if (tab) return openRoot(s, tab);
  switch (key) {
    case "enter":
    case "right":
      return enter(s, screen);
    case "/":
      s.overlay = { type: "prompt", purpose: "filter", value: screen.filter };
      return [];
    case "t":
      screen.sadOnly = !screen.sadOnly;
      restoreCursor(screen);
      return [];
    case "o":
      screen.sortByName = !screen.sortByName;
      restoreCursor(screen);
      return [];
    case "0":
      s.scope.namespace = undefined;
      return openRoot(s, isNamespaced(s, screen.kind) ? screen.kind : "pods");
    case "n":
      return openPicker(s, "namespace");
    case "c":
      return openPicker(s, "context");
    case "r":
    case "ctrl-r":
      return refresh(s, screen);
  }
  return onInspectKey(s, key) ?? [];
}

function enter(s: State, screen: ListScreen): Effect[] {
  const ref = refOrWarn(s);
  if (!ref) return [];
  if (ref.kind === "pods" || ref.kind === "services") return openDiagnosis(s, ref);
  if (ref.kind === "namespaces") {
    s.scope.namespace = ref.name;
    return openRoot(s, "pods");
  }
  if (ref.kind === "nodes") {
    return openList(s, "pods", { label: `nó ${ref.name}`, fieldSelector: `spec.nodeName=${ref.name}` }, null);
  }
  if (WITH_PODS.has(ref.kind)) return [{ type: "open-pods-of", from: screen.id, ref, context: s.scope.context }];
  return openText(s, "describe", ref);
}

function openPicker(s: State, purpose: "namespace" | "context"): Effect[] {
  const id = s.nextId++;
  s.overlay = {
    type: "picker",
    id,
    purpose,
    title: purpose === "namespace" ? "Namespace" : "Contexto",
    query: "",
    cursor: 0,
  };
  return [{ type: "pick", id, purpose, context: s.scope.context }];
}

function onDiagnosisKey(s: State, screen: DiagnosisScreen, key: string): Effect[] {
  if (onScrollKey(s, screen, key)) return [];
  if (key === "r" || key === "ctrl-r") return refresh(s, screen);
  return onInspectKey(s, key) ?? [];
}

function onTextKey(s: State, screen: TextScreen, key: string): Effect[] {
  if (key === "/") {
    s.overlay = { type: "prompt", purpose: "search", value: screen.search };
    return [];
  }
  if (screen.search && (key === "n" || key === "N")) {
    jumpToMatch(s, screen, key === "n" ? 1 : -1);
    return [];
  }
  if (key === "w") {
    screen.wrap = !screen.wrap;
    return [];
  }
  if (screen.log) {
    const { log } = screen;
    switch (key) {
      case "f":
        log.follow = !log.follow;
        if (!log.follow) screen.scroll = maxScroll(s, screen);
        return [];
      case "p":
        return restartLogs(s, { previous: !log.previous });
      case "t":
        return restartLogs(s, { timestamps: !log.timestamps });
      case "r":
        return restartLogs(s, {});
      case "c":
        s.overlay = {
          type: "picker",
          id: s.nextId++,
          purpose: "container",
          title: "Container",
          items: log.containers.map((c) => ({ value: c, label: c, current: c === log.container })),
          query: "",
          cursor: Math.max(0, log.containers.indexOf(log.container)),
        };
        return [];
    }
  } else if (key === "r") {
    return readText(s, screen);
  } else if (key === "x" && screen.secret) {
    screen.reveal = !screen.reveal;
    // Esconder é na hora, sem esperar o kubectl.
    screen.lines = undefined;
    return readText(s, screen);
  }
  if (onScrollKey(s, screen, key)) return [];
  return [];
}

function jumpToMatch(s: State, screen: TextScreen, step: 1 | -1): void {
  const found = content(screen, s.cols).matches;
  if (!found.length) {
    s.flash = { text: `nada bate com "${screen.search}"` };
    return;
  }
  const end = maxScroll(s, screen);
  const from = screen.log?.follow ? end : screen.scroll;
  if (screen.log) screen.log.follow = false;
  const next =
    step > 0 ? found.find((l) => Math.min(l, end) > from) : found.findLast((l) => Math.min(l, end) < from);
  // Acabou de um lado: dá a volta.
  screen.scroll = Math.min(end, next ?? (step > 0 ? found[0] : found[found.length - 1]) ?? 0);
}

function setPrompt(s: State, value: string): Effect[] {
  if (s.overlay?.type !== "prompt") return [];
  s.overlay.value = value;
  const screen = top(s);
  // Filtro e busca agem enquanto se digita.
  if (s.overlay.purpose === "filter" && screen.type === "list") {
    screen.filter = value;
    screen.cursorKey = undefined;
    screen.cursor = 0;
    restoreCursor(screen);
  }
  if (s.overlay.purpose === "search" && screen.type === "text") screen.search = value;
  return [];
}

const eraseWord = (v: string) => v.replace(/\S+\s*$/, "");

function onPromptKey(s: State, key: string): Effect[] {
  const prompt = s.overlay as Extract<Overlay, { type: "prompt" }>;
  switch (key) {
    case "esc":
      if (prompt.purpose !== "command") setPrompt(s, "");
      s.overlay = undefined;
      return [];
    case "backspace":
      if (!prompt.value) {
        s.overlay = undefined;
        return [];
      }
      return setPrompt(s, [...prompt.value].slice(0, -1).join(""));
    case "ctrl-u":
      return setPrompt(s, "");
    case "ctrl-w":
      return setPrompt(s, eraseWord(prompt.value));
    case "space":
      return setPrompt(s, `${prompt.value} `);
    case "tab": {
      const first = prompt.purpose === "command" ? suggestions(s, prompt.value)[0] : undefined;
      return first ? setPrompt(s, first) : [];
    }
    case "enter": {
      s.overlay = undefined;
      const screen = top(s);
      if (prompt.purpose === "search" && screen.type === "text" && screen.search) jumpToMatch(s, screen, 1);
      return prompt.purpose === "command" ? runCommand(s, prompt.value.trim()) : [];
    }
  }
  return isText(key) ? setPrompt(s, prompt.value + key) : [];
}

/** Um caractere imprimível, e não o nome de uma tecla. */
const isText = (key: string) => [...key].length === 1;

const COMMANDS = ["contexto", "namespace", "sair"];

export function suggestions(s: State, typed: string): string[] {
  const q = typed.trim().toLowerCase();
  if (!q || typed.includes(" ")) return [];
  const names = [...COMMANDS, ...new Set([...TABS, "events", ...s.resources.map((r) => r.name)])];
  return names.filter((n) => n.startsWith(q)).slice(0, 6);
}

/** `:pods`, `:deploy kube-system`, `:ns apps`, `:ctx`, `:q` — os mesmos do k9s, para quem já tem o hábito. */
function runCommand(s: State, line: string): Effect[] {
  const [verb = "", arg] = line.split(/\s+/);
  if (!verb) return [];
  if (["q", "quit", "sair"].includes(verb)) return [{ type: "quit" }];
  if (["ctx", "context", "contexto", "contexts"].includes(verb)) {
    return arg ? [{ type: "switch-context", context: arg }] : openPicker(s, "context");
  }
  if (["ns", "namespace", "namespaces"].includes(verb)) {
    if (!arg) return openPicker(s, "namespace");
    s.scope.namespace = arg === "all" ? undefined : arg;
    return openRoot(s, "pods");
  }
  const kind = resolveKind(verb, s.resources);
  if (!kind) {
    s.flash = { text: `este cluster não tem o recurso "${verb}"`, bad: true };
    return [];
  }
  if (arg) s.scope.namespace = arg === "all" ? undefined : arg;
  return openRoot(s, kind);
}

export function pickerItems(overlay: Extract<Overlay, { type: "picker" }>): PickerItem[] {
  const q = overlay.query.toLowerCase();
  return (overlay.items ?? []).filter((i) => i.label.toLowerCase().includes(q));
}

function onPickerKey(s: State, key: string): Effect[] {
  const picker = s.overlay as Extract<Overlay, { type: "picker" }>;
  const items = pickerItems(picker);
  const move = { up: -1, down: 1, "ctrl-p": -1, "ctrl-n": 1, pageup: -10, pagedown: 10 }[key];
  if (move) {
    picker.cursor = Math.max(0, Math.min(items.length - 1, picker.cursor + move));
    return [];
  }
  switch (key) {
    case "esc":
      s.overlay = undefined;
      return [];
    case "enter": {
      const item = items[picker.cursor];
      if (!item) return [];
      s.overlay = undefined;
      return picked(s, picker.purpose, item.value);
    }
    case "backspace":
      picker.query = [...picker.query].slice(0, -1).join("");
      break;
    case "ctrl-u":
      picker.query = "";
      break;
    default:
      if (!isText(key)) return [];
      picker.query += key;
  }
  picker.cursor = 0;
  return [];
}

function picked(s: State, purpose: "namespace" | "context" | "container", value: string): Effect[] {
  if (purpose === "container") return restartLogs(s, { container: value });
  if (purpose === "context") return [{ type: "switch-context", context: value }];
  s.scope.namespace = value || undefined;
  const screen = top(s);
  const kind = screen.type === "list" && isNamespaced(s, screen.kind) ? screen.kind : "pods";
  return openRoot(s, kind);
}
