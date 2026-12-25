/** Cor e largura de texto. As cores são as 16 do terminal, para seguir o tema de quem usa. */

const colorOn = () => !process.env.NO_COLOR;

const sgr =
  (open: number, close: number, always = false) =>
  (s: string) =>
    s && (always || colorOn()) ? `\x1b[${open}m${s}\x1b[${close}m` : s;

export const bold = sgr(1, 22, true);
export const dim = sgr(2, 22, true);
/** Vídeo invertido é atributo, não cor: a linha selecionada continua visível com NO_COLOR. */
export const inverse = sgr(7, 27, true);
export const red = sgr(31, 39);
export const green = sgr(32, 39);
export const yellow = sgr(33, 39);
export const cyan = sgr(36, 39);

export const width = (s: string): number => Bun.stringWidth(s);

/** Corta com reticências ou completa com espaços até a largura exata. */
export function fit(s: string, columns: number): string {
  if (columns <= 0) return "";
  const w = width(s);
  if (w <= columns) return s + " ".repeat(columns - w);
  // sliceAnsi inclui o caractere de duas colunas que cruza o limite: recua até caber.
  let end = columns - 1;
  let cut = Bun.sliceAnsi(s, 0, end);
  while (width(cut) > columns - 1) cut = Bun.sliceAnsi(s, 0, --end);
  return `${cut}…${" ".repeat(Math.max(0, columns - 1 - width(cut)))}`;
}

/** Esquerda e direita na mesma linha; se não couber, a direita cede. */
export function spread(left: string, right: string, columns: number): string {
  const gap = columns - width(left) - width(right);
  return gap >= 1 ? `${left}${" ".repeat(gap)}${right}` : fit(left, columns);
}

/** Quebra em palavras. O recuo do começo da linha fica; o espaço que sobra na quebra, não. */
export function wrap(s: string, columns: number): string[] {
  return s.split("\n").flatMap((line) =>
    Bun.wrapAnsi(line, Math.max(1, columns), { hard: true, trim: false })
      .split("\n")
      .map((part, i) => (i ? part.trimStart() : part)),
  );
}
