import type {
  EventLite,
  Finding,
  Pod,
  PodSnapshot,
  Probe,
} from "./types.ts";

const eventText = (e: EventLite) =>
  `${e.reason ?? "?"}${e.count && e.count > 1 ? ` (x${e.count})` : ""}: ${(e.message ?? "").trim()}`;

const allContainers = (pod: Pod) =>
  [...(pod.spec.initContainers ?? []), ...(pod.spec.containers ?? [])];

const describeProbe = (probe: Probe | undefined): string => {
  if (!probe) return "sem probe";
  if (probe.httpGet)
    return `httpGet ${probe.httpGet.scheme?.toLowerCase() ?? "http"}://:${probe.httpGet.port}${probe.httpGet.path ?? "/"}`;
  if (probe.tcpSocket) return `tcpSocket :${probe.tcpSocket.port}`;
  if (probe.exec) return `exec ${(probe.exec.command ?? []).join(" ")}`;
  return "probe desconhecida";
};

const logLines = (snap: PodSnapshot, container: string): string[] => {
  const logs = snap.logs[container];
  if (!logs) return [];
  const raw = [logs.previous, logs.current].filter(Boolean).join("\n");
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const line of raw.split("\n")) {
    const key = line.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
  }
  return lines;
};

/** "exec format error" in a container log almost always means the image architecture differs from the node. */
const EXEC_FORMAT = /exec format error|cannot execute binary file/i;

const hasCrMarker = (line: string): boolean => {
  const withoutTrailingCr = line.replace(/\r+$/, "");
  return (
    withoutTrailingCr.includes("\r") ||
    line.includes("^M") ||
    line.includes("\\r")
  );
};

/** CRLF in the shebang leaves a carriage return in the interpreter path (`/bin/sh^M`, `'bash\r'`). */
const isCrlfShebang = (line: string): boolean => {
  if (!hasCrMarker(line)) return false;
  if (/bad interpreter/i.test(line)) return true;
  return /env:[\s\S]*no such file or directory/i.test(line);
};

function logFindings(snap: PodSnapshot): Finding[] {
  const found: Finding[] = [];
  const { pod } = snap;
  const node = pod.spec.nodeName ?? "(desconhecido)";

  for (const spec of allContainers(pod)) {
    const lines = logLines(snap, spec.name);
    if (!lines.length) continue;
    const label = `container "${spec.name}"`;
    const image = spec.image ?? "(imagem desconhecida)";

    const execLines = lines.filter((l) => EXEC_FORMAT.test(l)).slice(-3);
    if (execLines.length) {
      found.push({
        id: "exec-format",
        severity: "critical",
        title: `${label} não executa: binário incompatível com a arquitetura do nó`,
        detail: `A imagem ${image} tem um binário de outra arquitetura (ELF exec format error). O nó atual é ${node}.`,
        hint: `Compare a arquitetura do nó (\`kubectl get node ${node} -o jsonpath='{.status.nodeInfo.architecture}'\`) com a da imagem (\`docker image inspect ${image} --format '{{.Architecture}}'\`). Publique multi-arch com \`docker buildx build --platform linux/amd64,linux/arm64\` ou restrinja o pod com nodeSelector kubernetes.io/arch.`,
        evidence: execLines,
      });
    }

    const crlfLines = lines.filter(isCrlfShebang).slice(-2);
    if (crlfLines.length) {
      found.push({
        id: "crlf-shebang",
        severity: "critical",
        title: `${label} falha com ^M no shebang (fim de linha Windows)`,
        detail: 'O script tem CRLF no shebang; o kernel tentou executar o interpretador "/bin/sh^M".',
        hint: "Converta o entrypoint para LF no build (`sed -i 's/\\r$//' entrypoint.sh`) e fixe `*.sh text eol=lf` no .gitattributes.",
        evidence: crlfLines,
      });
    }
  }
  return found;
}

type SchemeIssue = {
  key: "readinessProbe" | "livenessProbe" | "startupProbe";
  direction: "http-on-https" | "https-on-http";
};

const HTTP_ON_HTTPS =
  /client sent an http request to an https server|plain http request was sent to https port|speaking plain http to an ssl-enabled server port/i;
const HTTPS_ON_HTTP =
  /server gave http response to https client|first record does not look like a tls handshake/i;
const TLS_CERT_ERROR =
  /TLS_CERT_ERROR|TLS[_\s-]?CERT[_\s-]?ERROR|x509:|certificate|self[- ]signed|unknown authority|tls: failed to verify|remote error: tls/i;

/** Read the failing probe kind (readiness/liveness/startup) and protocol mismatch from an Unhealthy event. */
function parseProbeEvent(message: string): SchemeIssue | undefined {
  const kind = /(readiness|liveness|startup) probe failed/i.exec(message)?.[1]?.toLowerCase();
  if (!kind) return undefined;
  if (TLS_CERT_ERROR.test(message)) return undefined;
  const key = `${kind}Probe` as SchemeIssue["key"];
  if (HTTP_ON_HTTPS.test(message)) return { key, direction: "http-on-https" };
  if (HTTPS_ON_HTTP.test(message)) return { key, direction: "https-on-http" };
  return undefined;
}

function probeSchemeFindings(snap: PodSnapshot): Finding[] {
  const found: Finding[] = [];
  const { pod, events } = snap;
  const groups = new Map<string, { issue: SchemeIssue; container: string; events: EventLite[] }>();

  for (const e of events) {
    if (e.reason !== "Unhealthy") continue;
    const issue = parseProbeEvent(e.message ?? "");
    if (!issue) continue;
    const container = e.container ?? "(desconhecido)";
    const id = `${container}|${issue.key}|${issue.direction}`;
    const group = groups.get(id) ?? { issue, container, events: [] };
    group.events.push(e);
    groups.set(id, group);
  }

  for (const { issue, container, events: matched } of groups.values()) {
    const spec = allContainers(pod).find((c) => c.name === container);
    const probe = spec?.[issue.key];
    const probeScheme = probe?.httpGet
      ? (probe.httpGet.scheme ?? "HTTP").toUpperCase()
      : undefined;
    const port = probe?.httpGet?.port ?? probe?.tcpSocket?.port ?? "?";
    const label = `container "${container}"`;
    if (issue.direction === "http-on-https") {
      if (probeScheme && probeScheme !== "HTTP") continue;
      found.push({
        id: "probe-scheme-mismatch",
        severity: "critical",
        title: `${issue.key} do ${label} fala HTTP com um endpoint HTTPS`,
        detail: `O endpoint responde TLS, mas o probe usa HTTP puro (probe atual: ${describeProbe(probe)}).`,
        hint: `Adicione \`scheme: HTTPS\` no ${issue.key} do ${label} (porta ${port}) para o kubelet fazer o handshake TLS.`,
        evidence: matched.slice(-2).map(eventText),
      });
    } else {
      if (probeScheme && probeScheme !== "HTTPS") continue;
      found.push({
        id: "probe-scheme-mismatch",
        severity: "critical",
        title: `${issue.key} do ${label} usa HTTPS contra um endpoint HTTP`,
        detail: `O endpoint responde HTTP puro, mas o probe tenta TLS (probe atual: ${describeProbe(probe)}).`,
        hint: `Remova \`scheme: HTTPS\` (ou use \`scheme: HTTP\`) no ${issue.key} do ${label} (porta ${port}).`,
        evidence: matched.slice(-2).map(eventText),
      });
    }
  }
  return found;
}

/**
 * Diagnosis that comes from what the container printed and from how probes failed:
 * wrong-architecture binaries, CRLF entrypoints and HTTP/HTTPS probe scheme mismatch.
 */
export function runtimeSignalFindings(snap: PodSnapshot): Finding[] {
  return [...logFindings(snap), ...probeSchemeFindings(snap)];
}
