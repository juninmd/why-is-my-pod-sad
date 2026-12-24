interface SecretLike {
  items?: SecretLike[];
  kind?: string;
  metadata?: { annotations?: Record<string, string> };
  data?: Record<string, unknown> | null;
  stringData?: Record<string, unknown> | null;
}

/** O `kubectl apply` guarda o manifesto inteiro aqui, valores do Secret incluídos. */
const APPLIED = "kubectl.kubernetes.io/last-applied-configuration";

/**
 * YAML de um Secret sem os valores; com `reveal`, já decodificados. O que não é Secret passa
 * intacto, no formato do kubectl.
 */
export function redactSecret(yaml: string, reveal: boolean, kind = ""): { text: string; secret: boolean } {
  if (kind !== "secrets" && !/kind: ["']?Secret\b/.test(yaml)) return { text: yaml, secret: false };
  const root = Bun.YAML.parse(yaml) as SecretLike;
  const secrets = [root, ...(root.items ?? [])].filter((o) => o.kind === "Secret");
  // Pediu Secret e veio outra coisa: melhor não mostrar do que mostrar sem saber o que é.
  if (kind === "secrets" && !secrets.length) throw new Error("o kubectl não devolveu um Secret");
  if (!secrets.length) return { text: yaml, secret: false };
  for (const s of secrets) redact(s, reveal);
  return { text: Bun.YAML.stringify(root, null, 2), secret: true };
}

function redact(obj: SecretLike, reveal: boolean): void {
  const each = (values: SecretLike["data"], show: (v: string) => string) =>
    values && Object.fromEntries(Object.entries(values).map(([k, v]) => [k, show(String(v))]));
  const size = (v: string) => `<oculto: ${Buffer.from(v, "base64").length} bytes>`;
  obj.data = each(obj.data, reveal ? decode : size);
  obj.stringData = each(obj.stringData, reveal ? (v) => v : () => "<oculto>");
  const notes = obj.metadata?.annotations;
  if (notes?.[APPLIED] && !reveal) notes[APPLIED] = "<oculto: repete os valores do Secret>";
}

function decode(base64: string): string {
  const bytes = Buffer.from(base64, "base64");
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : `<binário: ${bytes.length} bytes>`;
}
