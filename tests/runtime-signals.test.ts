import { describe, expect, test } from "bun:test";
import { analyze } from "../src/rules.ts";
import type { EventLite, Finding } from "../src/types.ts";
import { event, ids, pod, snapshot } from "./helpers.ts";

const find = (findings: Finding[], id: string) => findings.find((f) => f.id === id);
const probeEvent = (message: string, container = "app"): EventLite => ({
  ...event("Unhealthy", message, 3),
  container,
});

describe("exec-format", () => {
  test("exec format error no log anterior vira finding crítico com dica de multi-arch", () => {
    const f = analyze(
      snapshot(
        pod({
          containers: [{ name: "app", image: "ghcr.io/juninmd/api:1.2.3" }],
          statuses: [
            {
              name: "app",
              ready: false,
              state: { waiting: { reason: "CrashLoopBackOff" } },
              lastState: { terminated: { reason: "Error", exitCode: 1 } },
            },
          ],
        }),
        [],
        {
          app: {
            previous: "standard_init_linux.go:228: exec user process caused: exec format error",
          },
        },
      ),
    );
    const finding = find(f, "exec-format");
    expect(finding?.severity).toBe("critical");
    expect(finding?.detail).toContain("ghcr.io/juninmd/api:1.2.3");
    expect(finding?.hint).toContain("buildx");
    expect(finding?.hint).toContain("linux/arm64");
    expect(finding?.evidence?.join("\n")).toContain("exec format error");
  });

  test("cannot execute binary file no init container também é detectado", () => {
    const f = analyze(
      snapshot(
        pod({
          initContainers: [{ name: "migrate", image: "migrate:1" }],
          statuses: [{ name: "app", ready: false }],
        }),
        [],
        { migrate: { current: "/bin/bash: ./migrate: cannot execute binary file: Exec format error" } },
      ),
    );
    expect(find(f, "exec-format")?.severity).toBe("critical");
  });

  test("log normal não dispara exec-format", () => {
    const f = analyze(
      snapshot(
        pod({ statuses: [{ name: "app", ready: true }] }),
        [],
        { app: { current: "server listening on :3000" } },
      ),
    );
    expect(ids(f)).not.toContain("exec-format");
  });
});

describe("crlf-shebang", () => {
  test("shebang com ^M aponta conversão para LF", () => {
    const f = analyze(
      snapshot(
        pod({ statuses: [{ name: "app", ready: false }] }),
        [],
        {
          app: {
            previous: "bash: ./entrypoint.sh: /bin/sh^M: bad interpreter: No such file or directory",
          },
        },
      ),
    );
    const finding = find(f, "crlf-shebang");
    expect(finding?.severity).toBe("critical");
    expect(finding?.hint).toContain("eol=lf");
    expect(finding?.evidence?.join("\n")).toContain("^M");
  });

  test("bad interpreter sem CRLF não vira crlf-shebang", () => {
    const f = analyze(
      snapshot(
        pod({ statuses: [{ name: "app", ready: false }] }),
        [],
        { app: { previous: "bash: ./entrypoint.sh: /bin/sh: bad interpreter: No such file or directory" } },
      ),
    );
    expect(ids(f)).not.toContain("crlf-shebang");
  });

  test("CR literal no caminho do interpretador também é detectado", () => {
    const f = analyze(
      snapshot(
        pod({ statuses: [{ name: "app", ready: false }] }),
        [],
        {
          app: {
            previous: "bash: ./entrypoint.sh: /bin/sh\r: bad interpreter: No such file or directory",
          },
        },
      ),
    );
    expect(find(f, "crlf-shebang")?.severity).toBe("critical");
  });

  test("env sem encontrar interpretador com CR no nome é detectado", () => {
    const f = analyze(
      snapshot(
        pod({ statuses: [{ name: "app", ready: false }] }),
        [],
        { app: { previous: "env: 'bash\r': No such file or directory" } },
      ),
    );
    expect(find(f, "crlf-shebang")?.severity).toBe("critical");
  });

  test("fim de linha CRLF em log comum não dispara crlf-shebang", () => {
    const f = analyze(
      snapshot(
        pod({ statuses: [{ name: "app", ready: true }] }),
        [],
        { app: { current: "server listening on :3000\r" } },
      ),
    );
    expect(ids(f)).not.toContain("crlf-shebang");
  });
});

describe("probe-scheme-mismatch", () => {
  test("probe HTTP contra endpoint HTTPS sugere scheme: HTTPS", () => {
    const f = analyze(
      snapshot(
        pod({
          statuses: [{ name: "app", ready: false, state: { running: { startedAt: "t" } } }],
          containers: [
            {
              name: "app",
              livenessProbe: { httpGet: { port: 8443, path: "/healthz" } },
            },
          ],
        }),
        [
          probeEvent(
            'Liveness probe failed: Get "http://10.0.0.7:8443/healthz": Client sent an HTTP request to an HTTPS server.',
          ),
        ],
      ),
    );
    const finding = find(f, "probe-scheme-mismatch");
    expect(finding?.severity).toBe("critical");
    expect(finding?.title).toContain("livenessProbe");
    expect(finding?.hint).toContain("scheme: HTTPS");
    expect(finding?.hint).toContain("8443");
    expect(finding?.evidence?.join("\n")).toContain("Client sent an HTTP request");
  });

  test("probe HTTPS contra endpoint HTTP sugere remover scheme", () => {
    const f = analyze(
      snapshot(
        pod({
          statuses: [{ name: "app", ready: false }],
          containers: [
            {
              name: "app",
              readinessProbe: { httpGet: { port: 8080, path: "/", scheme: "HTTPS" } },
            },
          ],
        }),
        [
          probeEvent(
            'Readiness probe failed: Get "https://10.0.0.7:8080/": http: server gave HTTP response to HTTPS client',
          ),
        ],
      ),
    );
    const finding = find(f, "probe-scheme-mismatch");
    expect(finding?.hint).toContain("Remova `scheme: HTTPS`");
    expect(finding?.hint).toContain("readinessProbe");
  });

  test("erro de certificado TLS não é confundido com scheme trocado", () => {
    const f = analyze(
      snapshot(
        pod({
          statuses: [{ name: "app", ready: false }],
          containers: [{ name: "app", readinessProbe: { httpGet: { port: 8443, scheme: "HTTPS" } } }],
        }),
        [probeEvent('Readiness probe failed: Get "https://10.0.0.7:8443/": tls: failed to verify certificate')],
      ),
    );
    expect(ids(f)).not.toContain("probe-scheme-mismatch");
  });

  test("erro de certificado x509 expirado também é ignorado", () => {
    const f = analyze(
      snapshot(
        pod({
          statuses: [{ name: "app", ready: false }],
          containers: [{ name: "app", readinessProbe: { httpGet: { port: 8443, scheme: "HTTPS" } } }],
        }),
        [
          probeEvent(
            'Readiness probe failed: Get "https://10.0.0.7:8443/": x509: certificate has expired or is not yet valid',
          ),
        ],
      ),
    );
    expect(ids(f)).not.toContain("probe-scheme-mismatch");
  });

  test("TLS_CERT_ERROR no evento de probe é ignorado", () => {
    const f = analyze(
      snapshot(
        pod({
          statuses: [{ name: "app", ready: false }],
          containers: [{ name: "app", readinessProbe: { httpGet: { port: 8443, scheme: "HTTPS" } } }],
        }),
        [
          probeEvent(
            'Readiness probe failed: Get "https://10.0.0.7:8443/": TLS_CERT_ERROR',
          ),
        ],
      ),
    );
    expect(ids(f)).not.toContain("probe-scheme-mismatch");
  });

  test("scheme do probe que contradiz a mensagem não gera falso positivo", () => {
    const f = analyze(
      snapshot(
        pod({
          statuses: [{ name: "app", ready: false }],
          containers: [{ name: "app", livenessProbe: { httpGet: { port: 8443, scheme: "HTTPS" } } }],
        }),
        [
          probeEvent(
            'Liveness probe failed: Get "http://10.0.0.7:8443/healthz": Client sent an HTTP request to an HTTPS server.',
          ),
        ],
      ),
    );
    expect(ids(f)).not.toContain("probe-scheme-mismatch");
  });

  test("evento Unhealthy de outro container não é atribuído ao errado", () => {
    const f = analyze(
      snapshot(
        pod({
          containers: [
            { name: "app", resources: { limits: { memory: "64Mi" } } },
            { name: "worker", resources: { limits: { memory: "64Mi" } } },
          ],
          statuses: [
            { name: "app", ready: true },
            { name: "worker", ready: false },
          ],
        }),
        [
          probeEvent(
            'Readiness probe failed: Get "http://10.0.0.7:9000/": Client sent an HTTP request to an HTTPS server.',
            "worker",
          ),
        ],
      ),
    );
    const finding = find(f, "probe-scheme-mismatch");
    expect(finding?.title).toContain('container "worker"');
  });
});
