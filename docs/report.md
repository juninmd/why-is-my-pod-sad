# Relatório Markdown (`wimps-report`)

Transforma um diagnóstico salvo do `wimps` em um relatório Markdown pronto para colar em
issue, PR, incidente ou chat — sem cluster e sem depender de copiar a saída do terminal.

```bash
# a partir de um snapshot salvo (ou `kubectl get pod -o json`)
bun run src/report.ts tests/fixtures/sad-crashloop.json

# encadeado com o --json do wimps (pod ou Service)
bun run src/index.ts --from pod.json --json | bun run src/report.ts -

# a lista do scan do namespace também é aceita
bun run src/index.ts -A --json | bun run src/report.ts -o incidente.md

# instalado via `bun link`
wimps-report incidente.json
```

## O que entra

- `{findings, snapshot}` (saída de `wimps --json` para pod ou Service);
- snapshot cru de pod/Service do `--json`;
- um `Pod` cru de `kubectl get pod -o json`;
- a lista `[{name, namespace, phase, score, note}]` do scan do namespace.

Entradas que não trazem `findings` são analisadas com as mesmas regras do `wimps`
(`analyze` / `analyzeService`). O relatório inclui veredito, cabeçalho de status,
cada achado com severidade/detalhe/próximo passo, evidência em bloco de código
com cerca adaptativa, e comandos `kubectl` prontos.

Texto vindo do cluster é limpo de sequências de controle/ANSI, escapado em Markdown
(inline, tabelas e HTML) e os nomes usados nos comandos sugeridos passam por quoting
de shell. A saída é determinística (sem timestamp), então serve para diff e teste.

Exit codes: `0` relatório gerado, `3` entrada inválida ou erro de I/O.
