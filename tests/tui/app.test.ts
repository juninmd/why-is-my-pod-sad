import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pod } from "../helpers.ts";
import { TuiProcess } from "./terminal.ts";

const sad = pod({
  name: "api-1",
  namespace: "apps",
  statuses: [{ ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1 } } }],
});

const KUBECTL = `
case "$*" in
  "--request-timeout=15s config current-context") echo lab ;;
  *"config view"*) printf apps ;;
  *"api-resources"*) printf 'NAME   SHORTNAMES   APIVERSION   NAMESPACED   KIND\\npods   po           v1           true         Pod\\n' ;;
  *"get events"*) echo '{"items":[]}' ;;
  *"get pods"*) cat <<'JSON'
${JSON.stringify({ items: [sad] })}
JSON
  ;;
  *"get pod api-1"*) cat <<'JSON'
${JSON.stringify(sad)}
JSON
  ;;
  *"logs api-1"*"--follow"*) printf 'tentando\\n\\033[2J\\033]52;c;cGF5bG9hZA==\\007Error: ENOTFOUND fila\\n'; exec sleep 30 ;;
  *"logs api-1"*) echo "Error: ENOTFOUND fila" ;;
  *) echo "chamada inesperada: $*" >&2; exit 1 ;;
esac`;

let tui: TuiProcess | undefined;
afterEach(() => tui?.dispose());

describe("wimps tui num terminal de verdade", () => {
  test("lista, diagnostica, segue o log e sai devolvendo o terminal", async () => {
    tui = new TuiProcess(KUBECTL);
    await tui.see("api-1");
    await tui.see('container "app" está em CrashLoopBackOff');
    tui.press("\r");
    await tui.see("│ Error: ENOTFOUND fila");
    tui.press("l");
    await tui.see("● ao vivo");
    await tui.see("Error: ENOTFOUND fila");
    // O container não consegue limpar a tela nem gravar no clipboard de quem olha o log.
    expect(tui.raw).not.toContain("\x1b]52");
    expect(tui.raw.match(/\x1b\[2J/g)).toHaveLength(1);
    tui.press("\x1b");
    await tui.see("diagnóstico");
    tui.press("q");
    await tui.see("7 configmaps");
    tui.press("q");
    expect(await tui.exited).toBe(0);
    expect(tui.raw).toEndWith("\x1b[?2004l\x1b[?25h\x1b[?1049l");
    // O contexto foi fixado na abertura: nenhuma leitura depende do contexto ativo no kubeconfig.
    const reads = tui.calls.filter((c) => !c.includes("config"));
    expect(reads.length).toBeGreaterThan(4);
    expect(reads.filter((c) => !c.includes("--context lab"))).toEqual([]);
  }, 20_000);

  test("log sem permissão mostra o motivo, mesmo com o kubectl tentando para sempre", async () => {
    tui = new TuiProcess(
      KUBECTL.replace('*"logs api-1"*"--follow"*)', '*"--follow"*) echo "pods is forbidden" >&2; exec sleep 30 ;;\n  *nunca*)'),
    );
    await tui.see("api-1");
    tui.press("l");
    await tui.see("pods is forbidden");
    expect(tui.text).toContain("✖ falhou");
  }, 20_000);

  test("apagar só chega ao kubectl depois da confirmação, uma vez, no contexto da tela", async () => {
    tui = new TuiProcess(KUBECTL.replace("case", 'case "$*" in *" delete "*) exit 0 ;; esac\ncase'));
    await tui.see("api-1");
    const deletes = () => tui?.calls.filter((c) => c.includes(" delete ")) ?? [];
    tui.press("\x04");
    await tui.see("Confirmar");
    tui.press("\x1b");
    await tui.see("cancelado, nada mudou");
    expect(deletes()).toEqual([]);
    tui.press("\x04");
    await tui.see("Confirmar");
    // O pod da fixture não tem controller: pede o nome.
    tui.press("api-1\r");
    await tui.see("✔ pods/api-1 apagado");
    expect(deletes()).toEqual(["--request-timeout=15s --context lab -n apps delete --wait=false -- pods api-1"]);
  }, 20_000);

  test("o shell recebe o terminal e a TUI volta depois dele", async () => {
    const up = pod({ name: "api-1", namespace: "apps", statuses: [{ state: { running: {} } }] });
    tui = new TuiProcess(
      `case "$*" in *" exec "*) read linha; echo "ouvi:$linha"; exit 0 ;; esac\n${KUBECTL.replaceAll(JSON.stringify(sad), JSON.stringify(up))}`,
    );
    await tui.see("api-1");
    tui.press("s");
    await tui.output("saia para voltar");
    tui.press("oi\n");
    await tui.output("ouvi:oi");
    await tui.see("shell encerrado");
    await Bun.sleep(100);
    tui.press("?");
    await tui.see("Teclas");
  }, 20_000);

  test("tecla repetida abre um shell só, e o que vem no mesmo bloco não vira comando", async () => {
    const up = pod({ name: "api-1", namespace: "apps", statuses: [{ state: { running: {} } }] });
    tui = new TuiProcess(
      `case "$*" in *" exec "*) read linha; exit 0 ;; esac\n${KUBECTL.replaceAll(JSON.stringify(sad), JSON.stringify(up))}`,
    );
    await tui.see("api-1");
    tui.press("ssq");
    await tui.output("saia para voltar");
    tui.press("\n");
    await tui.see("shell encerrado");
    expect(tui.calls.filter((c) => c.includes(" exec "))).toHaveLength(1);
    await Bun.sleep(100);
    tui.press("q");
    expect(await tui.exited).toBe(0);
  }, 20_000);

  test("SIGTERM também devolve o terminal", async () => {
    tui = new TuiProcess(KUBECTL);
    await tui.see("api-1");
    tui.kill("SIGTERM");
    expect(await tui.exited).toBe(130);
    expect(tui.raw).toEndWith("\x1b[?1049l");
  }, 20_000);

  test("cluster fora do ar aparece como erro na tela, e q ainda sai", async () => {
    tui = new TuiProcess(`echo "E1224 16:26:54.752571 memcache.go:381] ruido interno" >&2; echo "Unable to connect to the server: dial tcp 10.0.0.1:6443" >&2; exit 1`, ["tui", "--context", "x", "-n", "apps"]);
    await tui.see("Unable to connect to the server");
    expect(tui.text).not.toContain("ruido interno");
    tui.press("q");
    expect(await tui.exited).toBe(0);
  }, 20_000);
});

describe("wimps sem argumentos", () => {
  test("num terminal abre a TUI", async () => {
    tui = new TuiProcess(KUBECTL, []);
    await tui.see("1 pods");
    tui.press("q");
    expect(await tui.exited).toBe(0);
  }, 20_000);

  test.each([[["scan"]], [["-n", "apps"]]])("%j continua sendo a lista com exit code, mesmo num terminal", async (args) => {
    tui = new TuiProcess(KUBECTL, args);
    expect(await tui.exited).toBe(2);
    expect(tui.raw).toContain("1 pod(s) precisando de atenção");
    expect(tui.raw).not.toContain("\x1b[?1049h");
  }, 20_000);

  test("fora de um terminal faz o scan, com o exit code de sempre", async () => {
    tui = new TuiProcess(KUBECTL, ["scan"]);
    await tui.exited;
    const run = tui.piped([]);
    expect(run.exitCode).toBe(2);
    expect(run.stdout.toString()).toContain("1 pod(s) precisando de atenção");
  }, 20_000);
});

test("sem terminal interativo recusa com exit 3, em vez de travar um script", () => {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/index.ts"), "tui"]);
  expect(run.exitCode).toBe(3);
  expect(run.stderr.toString()).toContain("terminal interativo");
});
