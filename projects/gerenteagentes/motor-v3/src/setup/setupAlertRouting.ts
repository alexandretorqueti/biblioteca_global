/**
 * setupAlertRouting — D6 (AUDITORIA-CATALOGO-EVENTOS-REACOES §3/§10,
 * task-p2-1279, subtarefa 2152).
 *
 * Os quatro alertas de setup que eram gravados direto por
 * `insertDeduplicatedChatMessage` (SetupGateRecovery ×2, SetupBlockedVisibility,
 * SetupCompletionConsumer) passam a ter código de evento próprio no catálogo
 * (E70/E71/E72, seed 0132) com reação terminal `A_SETUP_ALERT_CHAT` — a política
 * de "quem é notificado, quando" vira linha de tabela, e a inserção direta
 * permanece como FALLBACK (flag desligada, handler ausente, ação não terminal ou
 * falha de execução).
 *
 * Idioma compartilhado com 2150/2151 (GovernedTerminalFailureBridge,
 * TaskCoordinator.handleGovernedFailure, routeDevelopmentBudgetExhausted):
 * o legado é dispensado SOMENTE quando `governed && action.success &&
 * classification.action.isTerminal`. Qualquer outro desfecho devolve false e o
 * chamador roda o caminho direto — com dedupe por marcador (`NOT EXISTS ...
 * texto LIKE %marker%`), até a duplicação de tentativa é inofensiva.
 *
 * Injeção do handler: os pontos de setup são funções de módulo (pool como
 * argumento), não classes com construtor. O registro é feito UMA vez no boot
 * (start.ts, logo após o `governedFailureHandler` real nascer) via
 * `setSetupAlertHandler` — o mesmo padrão de holder late-bound usado para
 * DeployRepository/primitivas em 2150. Handler ausente = roteamento nunca tenta
 * (zero queries, paridade byte a byte com o comportamento pré-2152).
 */
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { GovernedFailureBridgeLike } from '../queue/GovernedTerminalFailureBridge.js'

/** Pontos D6 roteáveis (a flag canônica de cada um é `governed_failure_<ponto>`). */
export type SetupAlertPoint =
  | 'setup_gate_recovered'
  | 'setup_gate_blocked'
  | 'setup_stagnation'
  | 'setup_reconciled'

/** Códigos canônicos emitidos ao classifier (padrões exact/code da seed 0132). */
export type SetupAlertCode =
  | 'SETUP_GATE_RECOVERED'
  | 'SETUP_BLOCKED'
  | 'SETUP_RECONCILED'

export interface SetupAlertRoutingInput {
  point: SetupAlertPoint
  code: SetupAlertCode
  /**
   * Texto determinístico para o classifier (sem evidência crua — mensagens de
   * setup em PT-BR fixas; a evidência completa vive só em metadata/mensagem do
   * alerta). Regra da classe de bugs: o texto lido pelo classifier nunca deve
   * carregar substring que roupe pattern `contains` de outro evento.
   */
  message: string
  /** Pool/conexão do ponto de detecção — repassada à primitiva `chat_notify`. */
  pool: Pool
  /** Id numérico da tarefa dona do chat (o mesmo alvo do INSERT legado). */
  databaseTaskId: number
  /** External id da tarefa (escopo de ocorrência B13 + trilha de auditoria). */
  taskId: string
  /** Marcador de dedupe idêntico ao usado pelo INSERT legado. */
  marker: string
  /** Texto final do alerta (o mesmo que o caminho direto gravaria). */
  texto: string
  subtaskId?: number | null
  generation?: number
  metadata?: Record<string, unknown>
}

let registeredHandler: GovernedFailureBridgeLike | null = null

/** Registro no boot (start.ts). `null` desliga o roteamento (teste/rollback). */
export function setSetupAlertHandler(handler: GovernedFailureBridgeLike | null): void {
  registeredHandler = handler
}

/**
 * Espelho leitura do dedup por marcador de `insertDeduplicatedChatMessage`
 * (SELECT 1 ... WHERE texto LIKE %marker%). Usado ONLY nos pontos sem gate
 * atômico de janela (estagnação/reconciliação) quando há handler registrado:
 * evita que o roteamento inflacione ocorrências/eventos de auditoria em
 * redelivery de uma janela já alertada — paridade com o no-op legado.
 */
export async function chatAlertExists(pool: Pool, databaseTaskId: number, marker: string): Promise<boolean> {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT 1 AS exists FROM tarefa_chats WHERE tarefa_id = ? AND texto LIKE ? LIMIT 1',
      [databaseTaskId, `%${marker}%`],
    )
    return rows.length > 0
  } catch {
    // Falha de leitura nunca suprime o alerta: segue como se não existisse.
    return false
  }
}

/** Exposto para testes/diagnóstico — nunca para decisão de negócio. */
export function getSetupAlertHandler(): GovernedFailureBridgeLike | null {
  return registeredHandler
}

/**
 * Emite o ponto D6 pelo GovernedFailureHandler e devolve true SOMENTE quando o
 * catálogo assumiu o alerta (terminal + executado com sucesso). Nunca lança:
 * erro no roteamento é trilha (warn) e o chamador roda o fallback legado.
 */
export async function routeSetupAlert(input: SetupAlertRoutingInput): Promise<boolean> {
  const handler = registeredHandler
  if (!handler) return false
  try {
    const result = await handler.handleFailure(
      input.point,
      {
        taskId: input.taskId,
        subtaskId: input.subtaskId ?? null,
        executionId: `setup-alert-${input.point}`,
        generation: input.generation ?? 1,
        // A primitiva `chat_notify` resolve o queryable em context.pool
        // (mesmo canal da D2/2151 — deps.pool ausente no registerFeaturePrimitives).
        pool: input.pool,
        metadata: {
          databaseTaskId: input.databaseTaskId,
          marker: input.marker,
          mensagem: input.texto,
          point: input.point,
          ...input.metadata,
        },
      },
      { code: input.code, message: input.message },
    )
    return Boolean(
      result?.governed && result?.action?.success && result?.classification?.action?.isTerminal,
    )
  } catch (error) {
    console.warn(
      `[Motor v3] setupAlertRouting: roteamento do ponto ${input.point} falhou, legado decide:`,
      error instanceof Error ? error.message : String(error),
    )
    return false
  }
}
