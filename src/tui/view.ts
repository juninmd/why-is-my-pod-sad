import { confirmLines } from "./confirm.ts";
import { content } from "./content.ts";
import {
  bodyHeight,
  type ListScreen,
  maxScroll,
  type Overlay,
  pickerItems,
  selectedRow,
  type State,
  suggestions,
  TABS,
  type TextScreen,
  top,
  verdictHeight,
  visibleRows,
} from "./state.ts";
import { bold, cyan, dim, fit, green, inverse, red, spread, width, wrap, yellow } from "./style.ts";
import type { Mood, Row } from "./table.ts";

/** Estado -> linhas da tela. Puro: devolve exatamente `rows` linhas de `cols` colunas. */

const MARK: Record<Mood, string> = { critical: "✖", warn: "▲", busy: "◌", ok: " " };
const TONE: Record<Mood, (s: string) => string> = {
  critical: red,
  warn: yellow,
  busy: cyan,
  ok: (s) => s,
};

const STALE_S = 10;

export function view(s: State, now: number): string[] {
  if (s.cols < 50 || s.rows < 12) {
    const lines = ["terminal pequeno demais", `preciso de 50x12, tenho ${s.cols}x${s.rows}`];
    return frame(lines, s);
  }
  const screen = top(s);
  const body = screen.type === "list" ? listBody(s, screen) : textBody(s);
  const lines = [header(s, now), ...body];
  while (lines.length < s.rows - 1) lines.push("");
  lines.length = s.rows - 1;
  lines.push(footer(s));
  return frame(s.overlay ? withOverlay(s, lines) : lines, s);
}

/** Última barreira: daqui só sai cor. Quem limpa o texto do cluster é o effects.ts, na entrada. */
const onlyColor = (line: string) => line.replace(/\x1b(?!\[[0-9;]*m)|[\x00-\x1a\x1c-\x1f\x7f-\x9f]/g, "");

const frame = (lines: string[], s: State) =>
  Array.from({ length: s.rows }, (_, i) => fit(onlyColor(lines[i] ?? ""), s.cols));

function header(s: State, now: number): string {
  const screen = top(s);
  const context = s.scope.context ?? "contexto padrão";
  const crumbs: string[] = [cyan(context)];
  if (screen.type === "list") {
    if (screen.origin) crumbs.push(screen.namespace ?? "todos os namespaces", screen.origin.label);
    else crumbs.push(screen.namespace ?? "todos os namespaces");
    crumbs.push(bold(screen.kind));
  } else {
    if (screen.ref.namespace) crumbs.push(screen.ref.namespace);
    crumbs.push(bold(screen.ref.name));
  }
  const left = `${inverse(" wimps ")} ${crumbs.join(dim(" › "))}`;
  const badges = [
    ...(s.readonly ? [yellow("somente leitura")] : []),
    ...(s.forwards.length ? [cyan(`⇄ ${s.forwards.map((f) => f.ports).join(" ")}`)] : []),
    status(s, now),
  ];
  return spread(left, `${badges.join(dim(" · "))} `, s.cols);
}

/** À direita: quantos tristes, o modo do log ou há quanto tempo a tela não atualiza. */
function status(s: State, now: number): string {
  const screen = top(s);
  if (screen.type === "text") {
    if (!screen.log) return dim({ yaml: "YAML", describe: "describe", events: "eventos", logs: "log" }[screen.what]);
    const { log } = screen;
    const mode = screen.error ? red("✖ falhou") : log.ended ? dim("■ fim") : log.follow ? green("● ao vivo") : yellow("‖ pausado");
    return `${cyan(log.container)}${log.previous ? yellow(" (instância anterior)") : ""} ${mode}`;
  }
  const old = screen.at ? Math.round((now - screen.at) / 1000) : 0;
  if (screen.error) return red(`✖ falhou${screen.at ? `, dados de ${old}s atrás` : ""}`);
  // Sem erro mas sem resposta: a tela não pode passar por atual.
  if (old > STALE_S && screen.type === "list") return yellow(`▲ sem resposta, dados de ${old}s atrás`);
  if (screen.type === "diagnosis") return screen.findings ? dim("diagnóstico") : dim("lendo…");
  if (!screen.table) return dim("lendo…");
  const rows = screen.table.rows;
  const sad = rows.filter((r) => r.mood === "critical" || r.mood === "warn").length;
  if (screen.kind === "events") return `${dim(`${rows.length} no total ·`)} ${yellow(`${sad} Warning`)}`;
  const mood = sad ? red(`${sad} ${sad === 1 ? "triste" : "tristes"}`) : green("✔ nenhum triste");
  return `${dim(`${rows.length} no total ·`)} ${mood}`;
}

function listBody(s: State, screen: ListScreen): string[] {
  const height = bodyHeight(s);
  const rows = visibleRows(screen);
  const lines = [tabs(s, screen), ""];
  if (!screen.table) {
    return [...lines, ...(screen.error ? wrap(`  ${screen.error}`, s.cols - 2).map(red) : [dim("  lendo o cluster…")])];
  }
  const columns = [...(screen.namespace || !hasNamespace(screen) ? [] : ["NAMESPACE"]), ...screen.table.columns];
  const cellsOf = (r: Row) =>
    columns.length > r.cells.length ? [r.namespace ?? "", ...r.cells] : r.cells;
  const withVerdict = ["pods", "services"].includes(screen.kind);
  const widths = columnWidths(columns, rows.map(cellsOf), s.cols - 3, withVerdict);
  const verdictWidth = s.cols - 3 - widths.reduce((a, w) => a + w + 2, 0);

  const title = columns.map((c, i) => fit(c, widths[i] ?? 0)).join("  ");
  const verdictTitle = withVerdict && verdictWidth >= 12 ? "  DIAGNÓSTICO" : "";
  lines[1] = dim(`   ${title}${verdictTitle}`);

  // Janela que mantém o cursor à vista, com contexto acima e abaixo quando dá.
  const from = Math.max(0, Math.min(screen.cursor - Math.floor(height / 2), rows.length - height));
  for (const [i, row] of rows.slice(from, from + height).entries()) {
    const cells = cellsOf(row).map((c, j) => fit(c, widths[j] ?? 0));
    const verdict = verdictTitle ? `  ${fit(row.verdict?.title ?? "", verdictWidth)}` : "";
    const text = `${cells.join("  ")}${verdict}`;
    const selected = from + i === screen.cursor;
    lines.push(
      selected
        ? inverse(fit(` ${MARK[row.mood]} ${text}`, s.cols))
        : ` ${TONE[row.mood](MARK[row.mood])} ${paintRow(row, cells, columns)}${row.verdict ? TONE[row.mood](verdict) : dim(verdict)}`,
    );
  }
  if (!rows.length) lines.push(dim(`  ${emptyText(screen)}`));
  while (lines.length < height + 2) lines.push("");
  lines.push(filterLine(s, screen, rows.length));
  if (verdictHeight(s)) lines.push(...verdictPanel(s, screen));
  return lines;
}

const hasNamespace = (screen: ListScreen) => screen.table?.rows.some((r) => r.namespace) ?? false;

/** Só a célula que diz o problema ganha cor: a linha inteira colorida vira ruído. */
function paintRow(row: Row, cells: string[], columns: string[]): string {
  return cells
    .map((c, i) => {
      const title = columns[i] ?? "";
      if (/STATUS$|^READY$|^ENDPOINTS$|^TYPE$|^REASON$|^AVAILABLE$/.test(title)) return TONE[row.mood](c);
      return /^(AGE|NAMESPACE|LAST SEEN)$/.test(title) ? dim(c) : c;
    })
    .join("  ");
}

function emptyText(screen: ListScreen): string {
  if (screen.filter) return `nada bate com "${screen.filter}" (Esc limpa o filtro)`;
  if (screen.sadOnly) return "nenhum triste por aqui (Esc mostra todos)";
  return `nenhum recurso em ${screen.namespace ?? "nenhum namespace"}`;
}

function filterLine(s: State, screen: ListScreen, shown: number): string {
  const total = screen.table?.rows.length ?? 0;
  const parts = [
    screen.filter && `filtro "${screen.filter}"`,
    screen.sadOnly && "só tristes",
    screen.sortByName && "por nome",
  ].filter(Boolean);
  const left = parts.length ? ` ${yellow(`${parts.join(" · ")}: ${shown} de ${total}`)} ` : "";
  return `${left}${dim("─".repeat(Math.max(0, s.cols - width(left))))}`;
}

/** Larguras naturais; se não couber, a coluna mais larga cede primeiro. */
function columnWidths(columns: string[], rows: string[][], available: number, reserve: boolean): number[] {
  const widths = columns.map((c, i) => Math.max(width(c), ...rows.map((r) => width(r[i] ?? ""))));
  const room = available - 2 * columns.length - (reserve ? Math.min(30, Math.floor(available / 4)) : 0);
  let total = widths.reduce((a, w) => a + w, 0);
  while (total > room) {
    const widest = widths.indexOf(Math.max(...widths));
    if ((widths[widest] ?? 0) <= 8) break;
    widths[widest] = (widths[widest] ?? 0) - 1;
    total--;
  }
  return widths;
}

function verdictPanel(s: State, screen: ListScreen): string[] {
  const row = selectedRow(screen);
  if (!row) return [];
  if (row.mood === "busy") return [` ${cyan("◌")} ${row.name}: em transição, ainda dentro do tempo normal`];
  if (!row.verdict) {
    return row.mood === "ok"
      ? [` ${green("✔")} ${dim(`${row.name} não está triste`)}`]
      : [` ${TONE[row.mood](MARK[row.mood])} ${row.name}: Enter lê eventos e logs para achar a causa`];
  }
  const { title, detail, hint } = row.verdict;
  const paint = TONE[row.mood];
  return [
    ` ${paint(bold(`${MARK[row.mood]} ${title}`))}`,
    ...(detail ? [`   ${detail.split("\n")[0]}`] : []),
    ...(hint ? wrap(hint, s.cols - 6).map((l, i) => `   ${i ? " " : cyan("→")} ${l}`) : []),
  ].slice(0, verdictHeight(s));
}

function tabs(s: State, screen: ListScreen): string {
  const items = TABS.map((kind, i) => {
    const label = `${i + 1} ${kind}`;
    return kind === screen.kind && !screen.origin ? bold(cyan(label)) : dim(label);
  });
  let line = "";
  for (const item of items) {
    if (width(line) + width(item) + 3 > s.cols) break;
    line += ` ${item} `;
  }
  return line;
}

function textBody(s: State): string[] {
  const screen = top(s);
  if (screen.type === "list") return [];
  const height = bodyHeight(s);
  const { lines } = content(screen, s.cols);
  const end = maxScroll(s, screen);
  const following = screen.type === "text" && screen.log?.follow;
  const from = following ? end : Math.min(screen.scroll, end);
  const search = screen.type === "text" ? screen.search : "";
  const shown = lines.slice(from, from + height).map((l) => (search ? highlight(l, search) : l));
  if (!lines.length) {
    if (screen.error) shown.push("", ...wrap(` ${screen.error}`, s.cols - 2).map(red));
    else if (screen.type === "text" && screen.lines) shown.push("", dim(` ${emptyLog(screen)}`));
    else shown.push("", dim(" lendo o cluster…"));
  }
  while (shown.length < height) shown.push("");
  const place = lines.length > height ? ` ${Math.round((100 * (from + height)) / lines.length)}% ` : "";
  return [...shown, dim(`${"─".repeat(Math.max(0, s.cols - width(place) - 2))}${place}──`)];
}

const emptyLog = (screen: TextScreen) =>
  screen.what === "events"
    ? "nenhum evento: o Kubernetes guarda só a última hora, por padrão"
    : screen.log && !screen.log.ended
      ? "nada no log ainda"
      : "vazio";

function highlight(line: string, search: string): string {
  const plain = Bun.stripANSI(line);
  const at = plain.toLowerCase().indexOf(search.toLowerCase());
  if (at < 0) return line;
  const end = at + search.length;
  return `${plain.slice(0, at)}${inverse(plain.slice(at, end))}${highlight(plain.slice(end), search)}`;
}

function footer(s: State): string {
  if (s.overlay?.type === "prompt") return promptLine(s, s.overlay);
  if (s.flash) return ` ${(s.flash.bad ? red : yellow)(s.flash.text)}`;
  const screen = top(s);
  const keys: [string, string][] = [];
  if (screen.type === "list") {
    keys.push(["↵", enterLabel(screen.kind)], ["a", "ações"], ["l", "log"], ["v", "eventos"], ["d", "describe"], ["y", "yaml"]);
    keys.push(["/", "filtrar"], ["t", "só tristes"], ["n", "namespace"], ["c", "contexto"], [":", "recurso"]);
  } else if (screen.type === "diagnosis") {
    keys.push(["a", "ações"], ["l", "log"], ["p", "log anterior"], ["v", "eventos"], ["d", "describe"], ["y", "yaml"], ["r", "reler"]);
    keys.push(["Esc", "voltar"]);
  } else if (screen.log) {
    keys.push(["f", screen.log.follow ? "pausar" : "acompanhar"], ["p", screen.log.previous ? "instância atual" : "instância anterior"]);
    if (screen.log.containers.length > 1) keys.push(["c", "container"]);
    keys.push(["/", "buscar"], ["t", "hora"], ["w", "quebra"], ["Esc", "voltar"]);
  } else {
    if (screen.secret) keys.push(["x", screen.secret === "hidden" ? "mostrar valores" : "esconder valores"]);
    keys.push(["/", "buscar"], ["w", "quebra"], ["r", "reler"], ["Esc", "voltar"]);
  }
  if (screen.type === "text" && screen.search) keys.unshift(["n/N", "próximo/anterior"]);
  // "? ajuda" tem lugar garantido; o resto entra enquanto couber.
  const help = `${bold("?")} ${dim("ajuda")}`;
  let line = "";
  for (const [key, label] of keys) {
    const item = ` ${bold(key)} ${dim(label)} `;
    if (width(line) + width(item) + width(help) + 1 > s.cols) break;
    line += item;
  }
  return `${line} ${help}`;
}

const enterLabel = (kind: string) =>
  kind === "pods" || kind === "services"
    ? "diagnóstico"
    : kind === "namespaces"
      ? "entrar"
      : ["deployments", "statefulsets", "daemonsets", "replicasets", "jobs", "nodes"].includes(kind)
        ? "pods"
        : "abrir";

function promptLine(s: State, prompt: Extract<Overlay, { type: "prompt" }>): string {
  const label = {
    filter: "filtrar /",
    search: "buscar /",
    command: ":",
    replicas: `réplicas de ${prompt.ref?.name}${prompt.current === undefined ? "" : ` (hoje ${prompt.current})`}: `,
    ports: `port-forward de ${prompt.ref?.name}, local:remota: `,
  }[prompt.purpose];
  const left = ` ${cyan(label)}${prompt.value}${inverse(" ")}`;
  if (s.flash) return `${left}  ${red(s.flash.text)}`;
  if (prompt.purpose === "replicas" || prompt.purpose === "ports") return `${left}  ${dim("Enter segue · Esc cancela")}`;
  if (prompt.purpose !== "command") return `${left}  ${dim("Enter mantém · Esc limpa")}`;
  const options = suggestions(s, prompt.value);
  const right = options.length
    ? `Tab ${options.join("  ")}`
    : prompt.value
      ? ""
      : "pods · deploy kube-system · ns apps · ctx · q";
  return `${left}  ${dim(right)}`;
}

const HELP: [string, [string, string][]][] = [
  [
    "Navegar",
    [
      ["↑ ↓  j k", "mover"],
      ["PgUp PgDn  g G", "página, começo e fim"],
      ["Enter", "diagnóstico, ou os pods do recurso"],
      ["Esc", "voltar ou limpar o filtro"],
      ["1 … 9", "abas de recurso"],
      [":", "qualquer recurso: :cm, :pvc kube-system"],
      ["n  c  0", "namespace, contexto, todos os namespaces"],
      ["q", "voltar; na lista, sair"],
    ],
  ],
  [
    "Investigar",
    [
      ["l  p", "log e log da instância anterior"],
      ["v", "eventos do objeto"],
      ["d  y", "describe e YAML"],
      ["/", "filtrar a lista ou buscar no texto"],
      ["!palavra", "no filtro, esconde o que bate"],
      ["t  o", "só os tristes; ordem por nome"],
      ["r", "reler agora"],
    ],
  ],
  [
    "Agir (pede confirmação antes de mudar o cluster)",
    [
      ["a", "o que dá para fazer com o que está sob o cursor"],
      ["s  e", "shell no container; editar o YAML"],
      ["R  U  S", "reiniciar, voltar versão, escalar"],
      ["ctrl-d", "apagar"],
      ["f  F", "abrir e encerrar port-forward"],
    ],
  ],
];

function withOverlay(s: State, lines: string[]): string[] {
  const overlay = s.overlay;
  if (!overlay || overlay.type === "prompt") return lines;
  if (overlay.type === "confirm") return box(s, lines, "Confirmar", confirmLines(s, overlay));
  return box(s, lines, ...(overlay.type === "help" ? helpBox(s, overlay) : pickerBox(s, overlay)));
}

function helpBox(s: State, help: Extract<Overlay, { type: "help" }>): [string, string[]] {
  const lines = HELP.flatMap(([title, keys], i) => [
    ...(i ? [""] : []),
    bold(title),
    ...keys.map(([k, what]) => `  ${cyan(fit(k, 16))} ${what}`),
  ]);
  const height = s.rows - 6;
  const from = Math.min(help.scroll, Math.max(0, lines.length - height));
  const rest = lines.length > height ? "↓ ↑ rolam · " : "";
  return ["Teclas", [...lines.slice(from, from + height), "", dim(`${rest}qualquer outra tecla fecha`)]];
}

function pickerBox(s: State, picker: Extract<Overlay, { type: "picker" }>): [string, string[]] {
  const menu = picker.purpose === "action";
  const lines = menu ? [] : [`${cyan("›")} ${picker.query}${inverse(" ")}`, ""];
  if (picker.error) lines.push(...wrap(picker.error, 50).map(red));
  else if (!picker.items) lines.push(dim("lendo…"));
  const items = pickerItems(picker);
  if (picker.items && !items.length) lines.push(dim("nada bate"));
  const height = Math.max(3, Math.min(14, s.rows - 10));
  const from = Math.max(0, Math.min(picker.cursor - Math.floor(height / 2), items.length - height));
  for (const [i, item] of items.slice(from, from + height).entries()) {
    const text = fit(`${item.current ? "●" : " "} ${item.label}`, 46);
    lines.push(from + i === picker.cursor ? inverse(text) : text);
  }
  return [picker.title, [...lines, "", dim(menu ? "Enter ou a tecla escolhe · Esc cancela" : "Enter escolhe · Esc cancela · digite para filtrar")]];
}

/** Caixa centralizada por cima da tela; o que está atrás continua visível dos lados. */
function box(s: State, lines: string[], title: string, content: string[]): string[] {
  const inner = Math.min(s.cols - 6, Math.max(width(title) + 2, ...content.map(width)));
  const shown = content.slice(0, s.rows - 4);
  const framed = [
    `╭─ ${bold(title)} ${"─".repeat(Math.max(0, inner - width(title) - 1))}╮`,
    ...shown.map((l) => `│ ${fit(l, inner)} │`),
    `╰${"─".repeat(inner + 2)}╯`,
  ];
  const left = Math.floor((s.cols - inner - 4) / 2);
  const start = Math.max(1, Math.floor((s.rows - framed.length) / 2));
  return lines.map((line, i) => {
    const part = framed[i - start];
    if (part === undefined) return line;
    const full = fit(line, s.cols);
    return `${Bun.sliceAnsi(full, 0, left)}\x1b[0m${part}\x1b[0m${Bun.sliceAnsi(full, left + width(part), s.cols)}`;
  });
}
