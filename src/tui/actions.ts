import type { Pod } from "../types.ts";
import type { Ref } from "./state.ts";

/**
 * O que a TUI faz além de olhar. Aqui só se descreve a ação: qual comando, o que avisar e quanto
 * custa confirmar. Quem mostra é o view.ts, quem executa é o effects.ts.
 */

export type ActionId = "shell" | "forward" | "restart" | "undo" | "scale" | "edit" | "delete";

export interface Action {
  title: string;
  /** Argumentos do kubectl sem contexto e namespace, que a confirmação mostra à parte. */
  args: string[];
  namespace?: string;
  /** O que muda no cluster, em uma frase. */
  consequence: string;
  /** Texto a digitar para confirmar; sem ele, basta uma tecla. */
  typed?: string;
  /** Assume o terminal (`kubectl edit`) em vez de rodar por trás da tela. */
  interactive?: boolean;
  done: string;
}

interface Entry {
  id: ActionId;
  key: string;
  label: string;
  /** Muda o cluster ou entra nele: fora do `--readonly`. */
  writes: boolean;
  on(kind: string): boolean;
}

const ROLLOUT = ["deployments", "statefulsets", "daemonsets"];
const SCALABLE = ["deployments", "statefulsets", "replicasets"];
const FORWARDABLE = ["pods", "services", "deployments", "statefulsets"];

export const ACTIONS: Entry[] = [
  { id: "shell", key: "s", label: "abrir um shell no container", writes: true, on: (k) => k === "pods" },
  { id: "forward", key: "f", label: "port-forward para esta máquina", writes: false, on: (k) => FORWARDABLE.includes(k) },
  { id: "restart", key: "R", label: "reiniciar (rollout restart)", writes: true, on: (k) => ROLLOUT.includes(k) },
  { id: "undo", key: "U", label: "voltar para a versão anterior (rollout undo)", writes: true, on: (k) => ROLLOUT.includes(k) },
  { id: "scale", key: "S", label: "mudar o número de réplicas", writes: true, on: (k) => SCALABLE.includes(k) },
  { id: "edit", key: "e", label: "editar o YAML no seu editor", writes: true, on: (k) => k !== "events" },
  { id: "delete", key: "ctrl-d", label: "apagar", writes: true, on: (k) => k !== "events" },
];

export const actionsFor = (kind: string, readonly: boolean): Entry[] =>
  ACTIONS.filter((a) => a.on(kind) && !(readonly && a.writes));

const at = (ref: Ref) => ({ ...(ref.namespace ? { namespace: ref.namespace } : {}) });
const full = (ref: Ref) => `${ref.kind}/${ref.name}`;

export function restart(ref: Ref): Action {
  return {
    title: `Reiniciar ${full(ref)}`,
    args: ["rollout", "restart", "--", full(ref)],
    ...at(ref),
    consequence: "Os pods são trocados aos poucos, na estratégia de rollout do recurso.",
    done: `${full(ref)} reiniciando`,
  };
}

export function undo(ref: Ref): Action {
  return {
    title: `Voltar ${full(ref)} para a versão anterior`,
    args: ["rollout", "undo", "--", full(ref)],
    ...at(ref),
    consequence: "O template volta para a revisão anterior. Se um GitOps cuida dele, a próxima sincronização desfaz isto.",
    done: `${full(ref)} voltando para a versão anterior`,
  };
}

export function scale(ref: Ref, replicas: number, current?: number): Action {
  const off = replicas === 0;
  return {
    title: `Escalar ${full(ref)} ${current === undefined ? "" : `de ${current} `}para ${replicas}`,
    args: ["scale", `--replicas=${replicas}`, "--", full(ref)],
    ...at(ref),
    consequence: off
      ? "Com zero réplicas ele sai do ar até alguém escalar de volta."
      : "Se um HPA ou um GitOps cuida dele, o número pode voltar sozinho.",
    ...(off ? { typed: ref.name } : {}),
    done: `${full(ref)} escalado para ${replicas}`,
  };
}

export function edit(ref: Ref): Action {
  return {
    title: `Editar ${full(ref)}`,
    args: ["edit", "--", full(ref)],
    ...at(ref),
    consequence: `Abre no seu $KUBE_EDITOR ou $EDITOR. O que você salvar vale na hora; sair sem salvar não muda nada.${
      ref.kind === "secrets" ? " Os valores do Secret aparecem no editor, em base64." : ""
    }`,
    interactive: true,
    done: `edição de ${full(ref)} encerrada`,
  };
}

/** Controllers do próprio Kubernetes que repõem o pod apagado. */
const REPLACES = ["ReplicaSet", "StatefulSet", "DaemonSet", "Job", "ReplicationController"];

/** Pod com controller se confirma com uma tecla; o resto pede o nome digitado. */
export function remove(ref: Ref, pod?: Pod): Action {
  const owner = pod?.metadata.ownerReferences?.find((o) => o.controller && REPLACES.includes(o.kind ?? ""));
  let consequence = "Isto não tem volta: o que depende dele para de funcionar.";
  if (ref.kind === "namespaces") consequence = "Isto não tem volta e apaga TUDO que está dentro do namespace.";
  if (ref.kind === "pods") {
    consequence = owner
      // Quem cria o pod escreve este campo: é o que ele declara, não uma garantia.
      ? `Ele declara o ${owner.kind} "${owner.name}" como dono, que deve criar outro no lugar.`
      : "Este pod não tem controller: apagado, ele não volta sozinho.";
  }
  return {
    title: `Apagar ${full(ref)}`,
    // Sem esperar: finalizer pendente seguraria a tela, e a lista já mostra o Terminating.
    args: ["delete", "--wait=false", "--", ref.kind, ref.name],
    ...at(ref),
    consequence,
    ...(ref.kind === "pods" && owner ? {} : { typed: ref.name }),
    done: `${full(ref)} apagado`,
  };
}

/** bash quando existe, sh quando não. */
export const shellArgs = (pod: string, container: string): string[] => [
  "exec",
  "-it",
  pod,
  "-c",
  container,
  "--",
  "sh",
  "-c",
  "command -v bash >/dev/null 2>&1 && exec bash || exec sh",
];

/** Container onde dá para abrir shell: o primeiro que está rodando. */
export const runningContainers = (pod: Pod): string[] =>
  [...(pod.status.containerStatuses ?? []), ...(pod.status.initContainerStatuses ?? [])]
    .filter((c) => c.state?.running)
    .map((c) => c.name);

const PORTS = /^(\d{1,5})(?::(\d{1,5}))?$/;

/** "8080" ou "8080:80" -> o que o port-forward espera; undefined se não for porta. */
export function parsePorts(typed: string): string | undefined {
  const m = PORTS.exec(typed.trim());
  if (!m) return undefined;
  const ports = [m[1], m[2] ?? m[1]].map(Number);
  return ports.every((p) => p >= 1 && p <= 65535) ? ports.join(":") : undefined;
}

/** Porta abaixo de 1024 exige root na máquina de quem usa: 80 vira 8080, 443 vira 8443. */
export const suggestPorts = (remote: number | undefined): string =>
  remote ? `${remote < 1024 ? remote + 8000 : remote}:${remote}` : "";
