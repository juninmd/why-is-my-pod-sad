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

test("sem terminal interativo recusa com exit 3, em vez de travar um script", () => {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/index.ts"), "tui"]);
  expect(run.exitCode).toBe(3);
  expect(run.stderr.toString()).toContain("terminal interativo");
});
