import type { Pool, RowDataPacket } from 'mysql2/promise'
import { providerFromModel } from '../execution/ProviderCapacity.js'

/**
 * Payload do alerta estruturado de divergência provider↔modelo no caminho
 * ANALYSIS (task-p2-1239 subtarefa 5). Espelha o formato do precedente
 * `provider_config_unresolved` (MySqlTaskCoordinatorRepository): evento JSON
 * em `console.warn`, sem tabela/canal novo.
 */
export interface ProviderModelMismatchEvent {
  event: 'provider_model_mismatch'
  phase: 'analysis'
  taskId: string
  executionId: string
  reservedProvider: string
  effectiveModel: string
  effectiveProvider: string
}

export interface ProviderModelMismatchInput {
  /** Identificador externo da tarefa (mesmo valor do contexto do runner). */
  taskId: string
  /** Execução de análise vigente (correlação com motor_active_executions). */
  executionId: string
  /** Id numérico da tarefa (chave de `task_runtime_facts`). */
  tarefaId: number
  /** Modelo efetivo com o qual a sessão de análise foi criada. */
  effectiveModel?: string | null
  /**
   * Provider do PAR efetivo (coluna `project_model_selection.provider`),
   * resolvido pelo wiring de `onSessionCreated` — Bug B (tarefa
   * fix-analyst-reserva-pre-claim, subtarefa 2). Quando informado tem
   * prioridade sobre a derivação pelo prefixo `org/model`; é o único jeito de
   * comparar reserva × efetivo em modelos de nome puro (`qwen4-35b-a3b-cpu`),
   * onde `providerFromModel` devolve null. Omitido → comportamento legado.
   */
  effectiveProvider?: string | null
  /**
   * Provider reservado capturado ANTES da persistência do par efetivo
   * (task-p2-1381 subtarefa 2 — "Limites por provider"). Quando informado
   * (mesmo `null`), o alerta compara reserva × par efetivo persistido sem
   * reler `task_runtime_facts`: após a persistência a coluna `provider` já
   * contém o provider efetivo e uma releitura mascararia a divergência.
   * Quando omitido (`undefined`), mantém o comportamento legado de ler o
   * fato no banco.
   */
  reservedProvider?: string | null
}

/**
 * Observabilidade da propagação reserved→runner na análise (incidente 08/12
 * ~11:40: gate reservou slots em providers diferentes e todas as sessões
 * rodaram o modelo da cabeça da cadeia — contagem por uma porta, uso por
 * outra). As correções A/B/C atacam a causa; este alerta fecha o que resta:
 * fallback de erro/429/cooldown legitimo TAMBÉM troca o provider efetivo
 * depois da reserva, e sem sinalização a divergência ficaria invisível.
 *
 * Regras (fail-open preservado, como `provider_config_unresolved`):
 * - modelo sem prefixo `org/model` (provider não derivável) → sem alerta;
 * - tarefa sem provider reservado (sem cadeia/legado, fato ausente) → sem alerta;
 * - qualquer falha de consulta/emissão → engolida: NUNCA bloqueia/rejeita a
 *   sessão de análise (mesma postura de `subtaskProvider` no lease DEV).
 *
 * Comparação case-insensitive após trim: os dois lados vêm da mesma base
 * (`motor_provider_limits.provider` / prefixo do modelo em
 * `project_model_selection`), e divergência de casing não é incidente.
 */
export function createAnalystProviderModelMismatchAlert(
  pool: Pool,
  emit: (event: ProviderModelMismatchEvent) => void =
    (event) => console.warn(JSON.stringify(event)),
): (input: ProviderModelMismatchInput) => Promise<ProviderModelMismatchEvent | null> {
  return async (input) => {
    try {
      const effectiveModel = String(input.effectiveModel ?? '').trim()
      const effectiveProvider = String(input.effectiveProvider ?? '').trim() || providerFromModel(effectiveModel)
      if (!effectiveProvider) return null
      // task-p2-1381 subtarefa 2: parâmetro explícito tem prioridade sobre a
      // leitura do fato (o fato já pode carregar o par efetivo persistido).
      let reservedProvider: string
      if (input.reservedProvider !== undefined) {
        reservedProvider = String(input.reservedProvider ?? '').trim()
      } else {
        const [rows] = await pool.query<Array<RowDataPacket & { provider: string | null }>>(
          'SELECT provider FROM task_runtime_facts WHERE tarefa_id = ? LIMIT 1',
          [input.tarefaId],
        )
        reservedProvider = String(rows[0]?.provider ?? '').trim()
      }
      if (!reservedProvider) return null
      if (reservedProvider.toLowerCase() === effectiveProvider.trim().toLowerCase()) return null
      const event: ProviderModelMismatchEvent = {
        event: 'provider_model_mismatch',
        phase: 'analysis',
        taskId: input.taskId,
        executionId: input.executionId,
        reservedProvider,
        effectiveModel,
        effectiveProvider,
      }
      emit(event)
      return event
    } catch {
      return null
    }
  }
}
