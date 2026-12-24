import { describe, expect, test } from "bun:test";
import { redactSecret } from "../../src/tui/secret.ts";

const SENHA = "s3nh4";
const yaml = `apiVersion: v1
data:
  binario: /9j/4A==
  senha: ${Buffer.from(SENHA).toString("base64")}
kind: Secret
metadata:
  annotations:
    kubectl.kubernetes.io/last-applied-configuration: |
      {"stringData":{"senha":"${SENHA}"}}
    dono: time-a
  name: db
type: Opaque
`;

describe("redactSecret", () => {
  test("esconde o valor no data e na cópia que o kubectl apply guarda", () => {
    const { text, secret } = redactSecret(yaml, false);
    expect(secret).toBe(true);
    expect(text).not.toContain(SENHA);
    expect(text).not.toContain(Buffer.from(SENHA).toString("base64"));
    expect(text).toContain("<oculto: 5 bytes>");
    expect(text).toContain("dono: time-a");
  });

  test("com reveal mostra decodificado; binário vira só o tamanho", () => {
    const { text } = redactSecret(yaml, true);
    expect(text).toContain(`senha: ${SENHA}`);
    expect(text).toContain("<binário: 4 bytes>");
  });

  test("outros recursos passam intactos, mesmo citando a palavra Secret", () => {
    const cm = "kind: ConfigMap\ndata:\n  a: |\n    kind: Secret\n";
    expect(redactSecret(cm, false)).toEqual({ text: cm, secret: false });
  });

  test("Secrets dentro de uma List também são escondidos", () => {
    const list = `apiVersion: v1\nitems:\n${yaml.trimEnd().split("\n").map((l, i) => (i ? `  ${l}` : `- ${l}`)).join("\n")}\nkind: List\n`;
    const { text, secret } = redactSecret(list, false);
    expect(secret).toBe(true);
    expect(text).not.toContain(SENHA);
    expect(text).not.toContain(Buffer.from(SENHA).toString("base64"));
  });

  test("pediu Secret e veio outra coisa: não mostra", () => {
    expect(() => redactSecret("kind: Coisa\ndata:\n  a: czNuaDQ=\n", false, "secrets")).toThrow();
  });

  test("Secret vazio não quebra", () => {
    expect(redactSecret("kind: Secret\nmetadata:\n  name: x\n", false).secret).toBe(true);
  });
});
