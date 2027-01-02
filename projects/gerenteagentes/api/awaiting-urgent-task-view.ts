/**
 * task-p2-1450 caso 1420 (subtarefa 2/2622): consumo da projeção do motor
 * "aguardando tarefa urgente" nas respostas da API (tarefas-com-status e
 * motor-detail).
 *
 * Fonte única: o motivo `awaiting_urgent_task` é DERIVADO NO MOTOR
 * (`motor-v3/src/status/UrgentDrainWaitVisibility.ts`, exposto como campo
 * ADITIVO `urgentDrainWaits` em `GET /api/motor/tasks/by-status`). Este arquivo
 * NÃO re-derive regra nenhuma: ele apenas interpreta o payload do by-status e
 * cruza o estado global do lock urgente vivo com a fila de retenção
 * (`capacityWaitQueue`, também projetada pelo motor) para saber QUAIS tarefas
 * retidas devem exibir o aviso. O critério de vida da urgente (lease ativo) e
 * a coincidência lock×dreno permanecem 100% no motor — level-triggered: ao
 * liberar o lock, o motor para de projetar e o campo vira `null` sozinho.
 *
 * Doutrina do repo: a API roda CommonJS e NÃO importa motor-v3 (ESM) em
 * runtime. O único acoplamento com o motor é a lista de códigos de retenção
 * por dreno, travada por paridade em
 * `api/__tests__/gerenteagentes.service.awaiting-urgent-task.spec.ts` contra
 * `isDrainRetentionRow` (mesmo padrão de setup-reverify-paridade.spec.ts).
 */

/** Rótulo canônico do motivo (espelho de AWAITING_URGENT_TASK_REASON no motor). */
export const AWAITING_URGENT_TASK_REASON = 'awaiting_urgent_task' as const;

/**
 * Códigos de retenção por dreno que o portão do motor grava em
 * `capacity_wait_reason_code` quando o dispatch fica segurado pelo dreno/swap
 * do deploy (espelho do filtro de `isDrainRetentionRow`; paridade travada em
 * teste — não é regra re-derivada, é a chave do join com a fila do motor).
 */
export const DRAIN_RETENTION_REASON_CODES: readonly string[] = ['deploy_drain', 'deploy_swap'];

/** Shape aditivo exposto por tarefa na API (campos do `details` do motor, achatados). */
export interface AwaitingUrgentTaskMotivo {
  reasonCode: typeof AWAITING_URGENT_TASK_REASON;
  /** external_id da urgente segurando o lock de deploy. */
  waitingForTaskId: string | null;
  /** Dono do lock (`locked_by`, prefixo `urgente-` incluído). */
  lockedBy: string | null;
  /** Início do lock/dreno em ISO (ausente quando o banco não tem relógio). */
  since: string | null;
  /** Título curto da urgente quando disponível. */
  urgentTitle: string | null;
}

/** Índice da projeção por chave de tarefa (id numérico e external_id). */
export interface ProjeccaoAguardandoUrgente {
  porTaskId: Map<number, AwaitingUrgentTaskMotivo>;
  porExternalId: Map<string, AwaitingUrgentTaskMotivo>;
}

/** Projeção vazia (motor sem lock urgente, payload legado ou falha de leitura). */
export function criarProjeccaoAguardandoUrgenteVazia(): ProjeccaoAguardandoUrgente {
  return { porTaskId: new Map(), porExternalId: new Map() };
}

function textoOuNull(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value);
  return text === '' ? null : text;
}

/** Normaliza um item de `urgentDrainWaits` do wire; shape inesperado → null (fail-open). */
function normalizarMotivo(entry: unknown): AwaitingUrgentTaskMotivo | null {
  if (!entry || typeof entry !== 'object') return null;
  const registro = entry as { reasonCode?: unknown; details?: unknown };
  if (registro.reasonCode !== AWAITING_URGENT_TASK_REASON) return null;
  const details = (registro.details ?? {}) as Record<string, unknown>;
  return {
    reasonCode: AWAITING_URGENT_TASK_REASON,
    waitingForTaskId: textoOuNull(details.waitingForTaskId),
    lockedBy: textoOuNull(details.lockedBy),
    since: textoOuNull(details.since),
    urgentTitle: textoOuNull(details.urgentTitle),
  };
}

/**
 * Interpreta o payload de `GET /api/motor/tasks/by-status` (shape já usada pelo
 * poller: `executions`/`capacityWaitQueue`/`capacityWaitVisible`, e — desde a
 * subtarefa 1 — `urgentDrainWaits`). Sem `urgentDrainWaits` (motor antigo ou
 * lock liberado) a projeção é vazia e o payload legado segue válido byte a
 * byte. Qualquer shape inesperado degrada para vazio — nunca lança.
 */
export function parsearProjeccaoAguardandoUrgente(payload: unknown): ProjeccaoAguardandoUrgente {
  const vazio = criarProjeccaoAguardandoUrgenteVazia();
  if (!payload || typeof payload !== 'object') return vazio;
  const waits = (payload as { urgentDrainWaits?: unknown }).urgentDrainWaits;
  if (!Array.isArray(waits) || waits.length === 0) return vazio;
  let motivo: AwaitingUrgentTaskMotivo | null = null;
  for (const entry of waits) {
    motivo = normalizarMotivo(entry);
    if (motivo) break;
  }
  if (!motivo) return vazio;

  const fila = (payload as { capacityWaitQueue?: unknown }).capacityWaitQueue;
  if (!Array.isArray(fila)) return vazio;
  const projecao = vazio;
  for (const entry of fila) {
    if (!entry || typeof entry !== 'object') continue;
    const linha = entry as { taskId?: unknown; externalId?: unknown; reasonCode?: unknown };
    if (!DRAIN_RETENTION_REASON_CODES.includes(String(linha.reasonCode))) continue;
    const taskId = Number(linha.taskId);
    if (Number.isSafeInteger(taskId) && taskId > 0) projecao.porTaskId.set(taskId, motivo);
    const externalId = textoOuNull(linha.externalId);
    if (externalId) projecao.porExternalId.set(externalId, motivo);
  }
  return projecao;
}

/** Busca o motivo de uma tarefa pelo id numérico ou external_id (null = sem espera). */
export function motivoAguardandoUrgenteParaTarefa(
  projecao: ProjeccaoAguardandoUrgente,
  taskId: number | null | undefined,
  externalId: string | null | undefined,
): AwaitingUrgentTaskMotivo | null {
  const porId = Number.isSafeInteger(Number(taskId)) ? projecao.porTaskId.get(Number(taskId)) : undefined;
  if (porId) return porId;
  const chave = textoOuNull(externalId);
  return chave ? projecao.porExternalId.get(chave) ?? null : null;
}
