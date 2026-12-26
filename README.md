# 🩹 why-is-my-pod-sad

Diagnóstico de pod do Kubernetes **em uma tela só**, e uma TUI para navegar pelo cluster sem decorar `kubectl`.

`kubectl describe` + `kubectl logs --previous` + `kubectl get events` + ler o spec das probes
é o ritual de sempre. Esta CLI faz os quatro de uma vez, correlaciona, e devolve **um veredito
com o próximo passo** — não um dump para você interpretar.

```
  api-7d9dc8796-cd5l7 · ns/apps
  Running · 0/1 ready · 7 restart(s) · nó junin-vm · 5h

  ✖ container "api" foi morto por falta de memória (OOMKilled)

     [oom-killed]
     limits.memory = 128Mi — o processo passou disso.
     → Suba o limite ou corrija o vazamento. Meça o pico real com `kubectl top pod` antes de
       escolher o novo valor. Para JVM/Node, ajuste a heap ao limite (128Mi).
     ┌─
     │ <--- Last few GCs --->
     │ FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory
     └─

  ▲ livenessProbe do container "api" aponta para a porta 8080, que o container não declara
     containerPorts declaradas: 3000 / nomes: http
     → A probe só funciona se a app escutar nessa porta. Alinhe probe e containerPort.
```

![wimps diagnosticando um pod em CrashLoopBackOff a partir de um snapshot real](docs/evidence/cli-demo.png)

## TUI

`wimps` sem argumentos, num terminal, abre o cluster numa tela interativa. Os pods tristes ficam no topo, já com o veredito, e
`Enter` traz a causa, o próximo passo e o trecho de log que prova.

![Lista de pods na TUI: os tristes no topo, com o diagnóstico na própria linha](docs/evidence/tui-lista.png)

```bash
wimps                         # contexto e namespace atuais
wimps tui -n apps             # outro namespace (-A para todos, --context para outro cluster)
```

| tecla | faz |
|---|---|
| `Enter` | diagnóstico do pod ou Service; em Deployment, StatefulSet, Job e nó, os pods dele |
| `l` `p` | log ao vivo e log da instância anterior, já no container que está com problema |
| `v` `d` `y` | eventos do objeto, describe e YAML |
| `1`…`9` `:` | abas dos recursos mais usados; `:` abre qualquer outro, CRD incluído (`:pvc`, `:applications`) |
| `n` `c` `0` | trocar de namespace, de contexto, ver todos os namespaces |
| `/` `t` `o` | filtrar (`!palavra` esconde), só os tristes, ordenar por nome |
| `?` `Esc` `q` | ajuda, voltar, sair |
| `a` | menu com o que dá para fazer com o objeto sob o cursor |
| `s` `f` `F` | shell no container; abrir e encerrar port-forward |
| `R` `U` `S` | reiniciar, voltar para a versão anterior, mudar as réplicas |
| `e` `Ctrl-D` | editar o YAML no seu editor; apagar |

- A lista se atualiza a cada 3 segundos. Se o cluster para de responder, os dados ficam e o cabeçalho
  diz de quando são.
- O contexto é fixado na abertura: um `kubectl config use-context` em outra aba não muda o cluster da tela.
- Os valores de um Secret ficam escondidos no YAML até você apertar `x`.
- Toda mudança no cluster passa por uma confirmação com contexto, namespace e o comando exato. O que não
  volta sozinho (apagar um Deployment, escalar para zero) pede o nome digitado.
- `wimps tui --readonly` desliga o shell e tudo que muda o cluster. O port-forward continua.
- Os port-forwards são encerrados ao sair e ao trocar de contexto.
- Pod recém-criado ou saindo aparece como transição (`◌`), não como triste.

![Diagnóstico de um pod que falha ao subir, com o trecho do log que explica](docs/evidence/tui-diagnostico.png)

![Confirmação antes de reiniciar um Deployment, com contexto, namespace e comando](docs/evidence/tui-confirmar.png)

### Quando vale usar, e quando não

O [k9s](https://k9scli.io) é mais completo como painel de Kubernetes: métricas, plugins, temas, vários
recursos com tela própria. O [sofka](https://crates.io/crates/sofka), feito em Rust, já traz uma tela
que explica por que um objeto está quebrado. Para administrar cluster o dia todo, eles vão mais longe.

O wimps serve para a pergunta "por que isto está triste?": o veredito aparece já na lista, em português,
com o próximo passo, e segue a cadeia Service → EndpointSlice → Ingress. As mesmas regras rodam em script,
com `--json` e exit code, então o que a tela mostra é o que o CI enxerga.

## Uso

```bash
bun install --frozen-lockfile

bun run src/index.ts                 # abre a TUI (em pipe ou CI, faz o scan)
bun run src/index.ts scan            # escaneia o namespace: quem está triste?
bun run src/index.ts api             # diagnostica (aceita prefixo do nome)
bun run src/index.ts -l app=api      # o pod mais triste que bate no selector
bun run src/index.ts -A              # varre todos os namespaces
bun run src/index.ts svc             # quais Services estão sem endpoint pronto?
bun run src/index.ts svc api         # Service + endpoints + Ingress que apontam pra ele
bun run src/index.ts --from pod.json # analisa um snapshot salvo, sem cluster
bun run src/index.ts --help          # lista as opções e os exit codes
```

Instalando global (`bun link`) vira `wimps`:

```bash
bun link
wimps -n apps api
```

### Opções

| flag | efeito |
|---|---|
| `-n, --namespace <ns>` | namespace (padrão: o do contexto atual) |
| `--context <ctx>` | contexto do kubeconfig |
| `-A, --all-namespaces` | no modo lista, varre tudo |
| `-l, --selector <sel>` | label selector |
| `--from <arquivo>` | analisa um JSON salvo (`kubectl get pod -o json` ou snapshot do `--json`) — **offline**, sem cluster |
| `--tail <n>` | linhas de log por container (padrão 50) |
| `--readonly` | na TUI, desliga tudo que muda o cluster |
| `--no-logs` | pula os logs (mais rápido, menos evidência) |
| `--json` | saída JSON: `{findings, snapshot}` no diagnóstico; no scan do namespace, a lista de pods (ou de Services, em `svc`) tristes |

### Exit codes

| código | significado |
|---|---|
| `0` | saudável |
| `1` | só avisos |
| `2` | problema crítico |
| `3` | erro de execução (kubectl ausente, cluster fora, pod inexistente) |

Serve para script: `wimps api || alerta`.

## O que ele sabe diagnosticar

| id | dispara quando | o que entrega além do óbvio |
|---|---|---|
| `pending-unschedulable` | Pending sem nó | lê o `FailedScheduling` e diz **qual** recurso faltou, qual taint, qual PVC |
| `image-pull` | `ImagePullBackOff` / `ErrImagePull` | separa "tag não existe" de "401 sem imagePullSecrets" de "401 com secret sem escopo" |
| `config-error` | `CreateContainerConfigError` | nomeia o secret/configmap que falta |
| `oom-killed` | `OOMKilled` | mostra o `limits.memory` atual e o log da instância morta |
| `crashloop` | `CrashLoopBackOff` | traduz o exit code (0, 1, 126, 127, 137, 139, 143) |
| `terminated-error` | container saiu ≠ 0 | log do container |
| `init-blocked` | init container preso | explica que os containers principais nem começaram |
| `high-restarts` | ≥ 5 restarts | histórico instável mesmo com o pod de pé |
| `readiness-failing` | Running mas nunca Ready | lembra que o Service não roteia para ele |
| `liveness-kills` | liveness reprovando + restarts | sugere `startupProbe` em vez de subir o `initialDelaySeconds` |
| `probe-port-mismatch` | probe aponta porta não declarada | compara probe × `containerPorts` (aceita porta nomeada) |
| `mount-failed` | `FailedMount` | separa secret/configmap ausente de PVC/RWO preso em outro nó |
| `evicted` | pod despejado | qual pressão do nó causou |
| `stuck-terminating` | `deletionTimestamp` | culpa o finalizer pendente ou o SIGTERM ignorado |
| `no-resources` | sem requests/limits | higiene (severidade `info`) |

### `wimps svc`: quais Services estão sem endpoint?

Sem nome, `svc` cruza todos os Services com as EndpointSlices do namespace (ou do cluster, com `-A`)
e lista só os tristes: nenhum endpoint pronto (exit `2`), parte das réplicas fora ou `LoadBalancer`
sem IP (exit `1`). Service sem selector e `ExternalName` ficam de fora. `-l` filtra pelos labels do
próprio Service.

![wimps svc listando os Services sem endpoint pronto](docs/evidence/svc-scan-after.png)

### `wimps svc <nome>` — a camada seguinte

Pod Ready e o tráfego ainda não chega? O problema está entre o Service e o Ingress:

| id | dispara quando | o que entrega além do óbvio |
|---|---|---|
| `svc-selector-empty` | selector não bate em pod nenhum | lista os pods **quase-certos**: qual label diverge no valor, qual chave o Service exige a mais |
| `svc-pods-not-ready` | pods batem, nenhum Ready | explica que Ready fora = fora do balanceamento, e já dá o `wimps <pod>` |
| `svc-partial-endpoints` | parte das réplicas fora | normal em rollout, suspeito se persiste |
| `svc-missing-targetport` | `targetPort` omitido | lembra que a omissão vale `port`, e sugere a containerPort real |
| `svc-targetport-mismatch` | `targetPort` que ninguém escuta | compara com as portas (número **e** nome) dos pods |
| `svc-no-selector` | sem selector | separa "EndpointSlice manual" de "aponta para o vazio" |
| `svc-lb-pending` | LoadBalancer sem IP | contexto de self-hosted: sem MetalLB isso é esperado |
| `svc-headless` / `svc-externalname` | tipos que não balanceiam | evita caçar endpoint que nunca vai existir |
| `ing-backend-port` | Ingress → porta que o Service não expõe | lembra que o Ingress referencia a `port` do Service, não a do container |
| `ing-tls-secret` | secret TLS ausente | aponta cert-manager (Certificate/Order) quando for o caso |
| `ing-no-class` | sem `ingressClassName` | só o controller default adota |
| `ing-no-address` | `status` sem endereço | nenhum controller assumiu a regra |

O `svc` puxa sozinho as EndpointSlices, os pods do selector, os Ingresses que citam o Service e
os nomes de secret do namespace — é uma linha em vez de cinco `kubectl`.

## Guardrails de CI (`juninmd/base-actions@main`)

Os workflows em `.github/workflows/` chamam os reusable workflows centrais do `juninmd/base-actions@main`,
com permissões mínimas no topo e actions internas sempre por `@main` (nunca por SHA):

| Workflow | Reusable chamado | Gatilhos | Permissões |
|---|---|---|---|
| `validate.yml` | `reusable-validate.yml@main` | `pull_request`, `push` em `main` | `contents: read` |
| `security.yml` | `reusable-security-scan.yml@main` | `push` em `main`, agendamento semanal existente, `workflow_dispatch` | `contents: read` |
| `sast.yml` | `reusable-sast.yml@main` | `push` em `main`/`master`, `workflow_dispatch` | `contents: read` |
| `comments-scan.yml` | `reusable-comments-scan.yml@main` | `issue_comment`, `issues`, `pull_request_review`, `pull_request_review_comment`, `workflow_dispatch` | `contents`, `issues`, `pull-requests`: `read` |

- `validate` roda build/lint/test, auditoria de dependências e detecção de segredos no diff do PR; tem
  `concurrency` com `cancel-in-progress: true` para não acumular runs.
- `security` varre o histórico git com Gitleaks e TruffleHog; o `cron` semanal pré-existente foi preservado.
- `sast` roda TruffleHog, Trivy, Semgrep e zizmor no filesystem atual (`.trivyignore` cobre a baseline KSV-0014/KSV-0118).
- `comments-scan` varre segredos em issues, PRs, reviews e comentários **apenas por eventos + `workflow_dispatch`**,
  sem adicionar `cron` novo para manter o custo de Actions baixo.
- O repositório ainda não publica releases nem usa Release Drafter; se passar a usar, o guardrail é
  `reusable-release-drafter.yml@main` com `contents`/`pull-requests`/`issues: write`.

![Auditoria da frota e validação local dos guardrails de CI](docs/evidence/base-actions-guardrails.png)

## Arquitetura

```
src/kubectl.ts          spawn do kubectl (só aqui tem I/O)
src/collect.ts          resolve o pod e monta o PodSnapshot (pod + events + logs)
src/rules.ts            analyze(snapshot) -> Finding[]          ← pura, sem I/O
src/service-collect.ts  monta o ServiceSnapshot (svc + slices + pods + ingress + secrets)
src/service-rules.ts    analyzeService(snapshot) -> Finding[]   ← pura, sem I/O
src/types.ts            tipos do snapshot de pod e dos achados
src/service-types.ts    tipos do snapshot de Service
src/render.ts           Finding[] -> terminal
src/sanitize.ts         tira sequências de escape do texto que veio do cluster
src/index.ts            CLI
src/tui/state.ts        estado da TUI e a função que o muda        ← pura, sem I/O
src/tui/view.ts         estado -> linhas da tela                   ← pura, sem I/O
src/tui/table.ts        saída do kubectl -> linhas das listas      ← pura, sem I/O
src/tui/effects.ts      executa o que o estado pediu, via kubectl.ts
src/tui/app.ts          terminal: teclado, tamanho, desenho
```

A regra do projeto: **as regras nunca chamam kubectl**. Todo diagnóstico é uma função pura sobre
o snapshot, por isso cada regra tem teste com fixture — inclusive três snapshots reais tirados
do cluster (`tests/fixtures/real-*.json`, com env e topologia removidos) que garantem ausência
de falso positivo em pod saudável, em pod de Job que completou e em Service com Ingress no ar.

```bash
bun test            # unitários + fixtures (real-*.json e sad-*.json)
bun run typecheck   # tsc --noEmit
```

## Limitações conhecidas

- NetworkPolicy e DNS ficam de fora: `svc` para no Ingress.
- A TUI consulta o cluster de 3 em 3 segundos em vez de abrir um watch. Num namespace com milhares de
  pods, cada consulta baixa a lista inteira.
- Não busca métricas (`kubectl top`); sugere o comando em vez de adivinhar o pico.
- Os eventos do Kubernetes expiram (~1h por padrão). Pod quebrado há dias pode não ter mais
  evento — nesse caso o veredito vem só do `status` e dos logs.
