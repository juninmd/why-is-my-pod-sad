export interface Target {
  namespace?: string;
  context?: string;
}

export class KubectlError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    /** O que saiu antes da falha: `api-resources` falha no fim, com quase tudo já listado. */
    readonly stdout = "",
  ) {
    super(message);
  }
}

/** Seconds before an unreachable cluster is reported instead of hanging. */
const REQUEST_TIMEOUT_S = 15;

function baseArgs(t: Target): string[] {
  return [`--request-timeout=${REQUEST_TIMEOUT_S}s`, ...scopeArgs(t)];
}

function scopeArgs(t: Target): string[] {
  const args: string[] = [];
  if (t.context) args.push("--context", t.context);
  if (t.namespace) args.push("-n", t.namespace);
  return args;
}

/** Run kubectl and return stdout. Throws KubectlError on non-zero exit. */
export async function kubectl(args: string[], t: Target = {}): Promise<string> {
  const full = [...baseArgs(t), ...args];
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(["kubectl", ...full], { stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new KubectlError("kubectl não encontrado no PATH", "");
    throw new KubectlError(`não foi possível executar kubectl: ${(e as Error).message}`, "");
  }
  // Vale o prazo, e não o fim dos pipes: um plugin de credencial (aws, gke, oidc) herda o stderr e
  // o mantém aberto depois que o kubectl morre.
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    proc.kill("SIGKILL");
    late.reject(
      new KubectlError(`kubectl demorou mais de ${REQUEST_TIMEOUT_S}s (cluster inalcançável?)`, ""),
    );
  }, (REQUEST_TIMEOUT_S + 5) * 1000);
  const [stdout, stderr, code] = await Promise.race([
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
    late.promise,
  ]).finally(() => clearTimeout(timer));
  if (code !== 0) {
    throw new KubectlError(`kubectl ${full.join(" ")} falhou (exit ${code})`, stderr.trim(), stdout);
  }
  return stdout;
}

export async function kubectlJson<T>(args: string[], t: Target = {}): Promise<T> {
  return JSON.parse(await kubectl([...args, "-o", "json"], t)) as T;
}

/** Same as kubectl(), but returns the failure reason instead of throwing (for optional data). */
export async function kubectlTry(
  args: string[],
  t: Target = {},
): Promise<{ out: string } | { error: string }> {
  try {
    return { out: await kubectl(args, t) };
  } catch (e) {
    const err = e as KubectlError;
    return { error: (err.stderr || err.message).split("\n")[0] || err.message };
  }
}

/** Same as kubectl(), but returns null instead of throwing (for optional data). */
export async function kubectlSoft(args: string[], t: Target = {}): Promise<string | null> {
  const r = await kubectlTry(args, t);
  return "out" in r ? r.out : null;
}

export async function currentNamespace(context?: string): Promise<string> {
  const out = await kubectlSoft([
    "config",
    "view",
    "--minify",
    "-o",
    "jsonpath={..namespace}",
    ...(context ? ["--context", context] : []),
  ]);
  return out?.trim() || "default";
}

/** Contexto ativo do kubeconfig; undefined quando não há (dentro do cluster, por exemplo). */
export async function currentContext(): Promise<string | undefined> {
  return (await kubectlSoft(["config", "current-context"]))?.trim() || undefined;
}

export async function listContexts(): Promise<string[]> {
  const out = await kubectl(["config", "get-contexts", "-o", "name"]);
  return out.split("\n").filter(Boolean);
}

export interface Stream {
  stop(): void;
}

/**
 * kubectl que não termina sozinho (`logs -f`). Sem `--request-timeout`: ele cortaria o log no meio.
 * O stderr chega na hora, em `problem`: sem permissão, o `logs -f` recente não sai, fica tentando.
 * Nada é chamado depois de `stop()`.
 */
export function kubectlStream(
  args: string[],
  t: Target,
  on: { data(chunk: string): void; problem(line: string): void; end(error?: string): void },
): Stream {
  let stopped = false;
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(["kubectl", ...scopeArgs(t), ...args], { stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    queueMicrotask(() => on.end((e as Error).message));
    return { stop() {} };
  }
  void (async () => {
    let last = "";
    const read = async (from: ReadableStream<Uint8Array>, each: (text: string) => void) => {
      const decoder = new TextDecoder();
      for await (const chunk of from) if (!stopped) each(decoder.decode(chunk, { stream: true }));
    };
    await Promise.all([
      read(proc.stdout, on.data),
      read(proc.stderr, (text) => {
        last = text.trim().split("\n").at(-1) || last;
        on.problem(last);
      }),
    ]);
    const code = await proc.exited;
    if (!stopped) on.end(code === 0 ? undefined : last || `exit ${code}`);
  })();
  return {
    stop() {
      stopped = true;
      proc.kill();
    },
  };
}

/** kubectl que assume o terminal (`exec -it`, `edit`). Devolve o exit code; `signal` o encerra. */
export async function kubectlInteractive(args: string[], t: Target, signal: AbortSignal): Promise<number> {
  const proc = Bun.spawn(["kubectl", ...scopeArgs(t), ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    signal,
  });
  return proc.exited;
}
