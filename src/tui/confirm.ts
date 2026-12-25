import type { Overlay, State } from "./state.ts";
import { bold, cyan, dim, fit, inverse, red, wrap, yellow } from "./style.ts";

/**
 * A caixa que antecede qualquer mudança no cluster: onde vai agir, o quê e o comando exato. Onde vem
 * primeiro, porque é o que mais se erra.
 */
export function confirmLines(s: State, { action, typed }: Extract<Overlay, { type: "confirm" }>): string[] {
  const inner = Math.min(72, s.cols - 8);
  const { context } = s.scope;
  const command = [
    "kubectl",
    ...(context ? ["--context", context] : []),
    ...(action.namespace ? ["-n", action.namespace] : []),
    ...action.args,
  ];
  const field = (label: string, text: string, paint: (t: string) => string) =>
    wrap(oneLine(text), inner - 11).map((l, i) => `${dim(fit(i ? "" : label, 11))}${paint(l)}`);
  return [
    ...field("contexto", context ?? "(padrão do kubeconfig)", (t) => bold(yellow(t))),
    ...field("namespace", action.namespace ?? "(recurso do cluster inteiro)", (t) => bold(yellow(t))),
    "",
    ...wrap(oneLine(action.title), inner).map(bold),
    ...wrap(oneLine(action.consequence), inner),
    "",
    ...field("comando", command.join(" "), dim),
    "",
    ...(action.typed
      ? [
          ...wrap(`digite ${bold(action.typed)} e Enter para confirmar:`, inner),
          `${cyan("›")} ${typed}${inverse(" ")}`,
          dim("Esc cancela"),
        ]
      : [`${bold(red("s"))} confirma · ${dim("qualquer outra tecla cancela")}`]),
  ];
}

/** Quebra de linha vinda do cluster desenharia uma instrução falsa dentro da caixa. */
const oneLine = (text: string) => text.replace(/\s+/g, " ");

/** Bordas da caixa, cabeçalho e rodapé. */
const CHROME = 4;

/** Confirmação cortada não vale: o que ficou de fora pode ser justo o namespace. */
export const confirmFits = (s: State, overlay: Extract<Overlay, { type: "confirm" }>): boolean =>
  confirmLines(s, overlay).length <= s.rows - CHROME;
