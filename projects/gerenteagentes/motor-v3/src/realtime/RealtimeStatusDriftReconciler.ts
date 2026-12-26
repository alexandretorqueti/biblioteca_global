import type { Pool, RowDataPacket } from 'mysql2/promise'
import { DerivedTaskStatusResolver } from '../status/DerivedTaskStatus.js'
import type { RealtimeMutationBoundary } from './RealtimeMutationBoundary.js'

/**
 * Reconciliador level-triggered de drift de status publicado (task-p2-1359/2396).
 *
 * O Mapa de agentes depende de `task.status.changed` no outbox realtime. Os
 * caminhos canônicos emitem via `RealtimeMutationBoundary`, mas há writers
 * legítimos fora dela: o trigger `trg_subtarefas_completion_net` (rede de
 * segurança de conclusão), SQL manual de emergência e qualquer caminho futuro
 * sem append. Quando um deles altera um fato sem publicar o evento, o front
 * fica com status superado até um reload — foi exatamente a queixa que originou
 * a tarefa ("tarefa já deployada devia pular para 'deployadas' sem
 * atualização de tela").
 *
 * Estratégia (a cada 5–10 s):
 * 1. Selecionar tarefas com fato alterado recentemente OU cujo status derivado
 *    depende de tempo (lease `monitor` expirado → `motor_fix` vence; espera de
 *    recurso com `capacity_wait_retry_at` vencido).
 * 2. Resolver o status derivado (fonte canônica `DerivedTaskStatusResolver`) e
 *    comparar com o último status publicado (`realtime_task_status_state`,
 *    alimentado pela fronteira em TODA emissão).
 * 3. Divergindo, emitir `task.status.changed` (+ contadores) pela própria
 *    fronteira, em transação que re-confirma o diff sob lock da tarefa —
 *    idempotente por construção: o mesmo status publicado duas vezes não gera
 *    segundo evento; ciclos sem drift não gravam linha alguma.
 *
 * Single-instance: o registro em `start.ts` acontece dentro de
 * `startDurableServices` (só o holder do lease `motor_queue_leadership`
 * executa — padrão blue/green do QueueLeadership) e cada varredura ainda
 * disputa um `GET_LOCK` não-bloqueante próprio, que serializa instâncias em
 * overlap de deploy mesmo sem depender da liderança das filas.
 */

const DEFAULT_INTERVAL_MS = 7_000
const MIN_INTERVAL_MS = 5_000
/** Janela de "fatos alterados recentemente": folga ≥ 2 intervalos para o critério
 *  de aceite "em até 2 intervalos do reconciliador", mesmo com um ciclo perdido. */
const DEFAULT_WINDOW_MS = 30_000
const DEFAULT_BATCH_SIZE = 50

export interface RealtimeStatusDriftReconcilerConfig {
  boundary: RealtimeMutationBoundary
  intervalMs?: number
  windowMs?: number
  batchSize?: number
  /** Chave do GET_LOCK da varredura (testes usam nomes próprios). */
  lockKey?: string
}

export interface RealtimeStatusDriftResult {
  lockOcupado: boolean
  verificadas: number
  emitidas: number
  taskIds: number[]
}

interface DriftCandidateRow extends RowDataPacket {
  task_id: number
  task_key: string
  last_status: string | null
}

export class RealtimeStatusDriftReconciler {
  private timer: NodeJS.Timeout | null = null
  private sweeping = false
  private readonly intervalMs: number
  private readonly windowMs: number
  private readonly batchSize: number
  private readonly lockKey: string
  private readonly resolver: DerivedTaskStatusResolver

  constructor(
    private readonly pool: Pool,
    private readonly boundary: RealtimeMutationBoundary,
    config: Omit<RealtimeStatusDriftReconcilerConfig, 'boundary'> = {},
  ) {
    this.intervalMs = Math.max(MIN_INTERVAL_MS, Number(config.intervalMs ?? DEFAULT_INTERVAL_MS))
    this.windowMs = Math.max(this.intervalMs * 2, Number(config.windowMs ?? DEFAULT_WINDOW_MS))
    this.batchSize = Math.max(1, Number(config.batchSize ?? DEFAULT_BATCH_SIZE))
    this.lockKey = config.lockKey ?? 'gerenteagentes_realtime_status_drift'
    this.resolver = new DerivedTaskStatusResolver(pool)
  }

  /**
   * Uma passada completa. Nunca lança: erro de banco/projeção é logado e vira
   * resultado neutro — o próximo ciclo tenta de novo (level-triggered).
   */
  async reconcile(): Promise<RealtimeStatusDriftResult> {
    const noop: RealtimeStatusDriftResult = { lockOcupado: false, verificadas: 0, emitidas: 0, taskIds: [] }
    if (this.sweeping) return noop
    this.sweeping = true
    const connection = await this.pool.getConnection().catch(() => null)
    if (!connection) {
      this.sweeping = false
      return noop
    }
    let locked = false
    try {
      const [lockRows] = await connection.query<Array<RowDataPacket & { acquired: number }>>(
        'SELECT GET_LOCK(?, 0) AS acquired', [this.lockKey],
      )
      locked = Number(lockRows[0]?.acquired ?? 0) === 1
      if (!locked) {
        // Outra instância (overlap blue/green) está varrendo agora.
        return { ...noop, lockOcupado: true }
      }

      const windowSeconds = Math.ceil(this.windowMs / 1000)
      const [candidates] = await connection.query<DriftCandidateRow[]>(
        `SELECT t.id AS task_id,
                COALESCE(t.external_id, CAST(t.id AS CHAR)) AS task_key,
                s.last_status AS last_status
           FROM tarefas t
           LEFT JOIN realtime_task_status_state s ON s.task_id = t.id
          WHERE (
                    EXISTS (SELECT 1 FROM task_runtime_facts f
                             WHERE f.tarefa_id = t.id
                               AND f.updated_at >= DATE_SUB(NOW(), INTERVAL ? SECOND))
                 OR EXISTS (SELECT 1 FROM subtarefas st
                             WHERE st.tarefa_id = t.id
                               AND st.updated_at >= DATE_SUB(NOW(), INTERVAL ? SECOND))
                 OR EXISTS (SELECT 1 FROM bloqueios b
                             WHERE b.tarefa_id = t.id
                               AND (b.resolved_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)
                                    OR (b.resolved_at IS NULL AND b.blocked_at >= DATE_SUB(NOW(), INTERVAL ? SECOND))))
                 OR EXISTS (SELECT 1 FROM deploy_requests dr
                             WHERE dr.tarefa_id = t.id
                               AND dr.updated_at >= DATE_SUB(NOW(), INTERVAL ? SECOND))
                 OR EXISTS (SELECT 1 FROM tarefa_contextos_execucao cix
                             WHERE cix.tarefa_id = t.id
                               AND cix.updated_at >= DATE_SUB(NOW(), INTERVAL ? SECOND))
                 OR t.updated_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)
                 OR (s.last_status = 'motor_fix' AND NOT EXISTS (
                       SELECT 1 FROM motor_active_executions mae
                        WHERE mae.tarefa_id = t.id
                          AND mae.phase = 'monitor'
                          AND mae.expires_at > NOW()))
                 OR (t.resource_wait_key IS NOT NULL AND EXISTS (
                       SELECT 1 FROM task_runtime_facts w
                        WHERE w.tarefa_id = t.id
                          AND w.capacity_wait_retry_at IS NOT NULL
                          AND w.capacity_wait_retry_at <= NOW()))
                )
          ORDER BY t.id DESC
          LIMIT ?`,
        [
          windowSeconds, windowSeconds, windowSeconds, windowSeconds,
          windowSeconds, windowSeconds, windowSeconds, this.batchSize,
        ],
      )

      const taskIds: number[] = []
      for (const candidate of candidates) {
        // Pré-filtro barato sem transação: igual ao publicado não é drift.
        // A re-confirmação definitiva acontece dentro de publicarSeDivergente
        // (lock da tarefa + leitura do registro na mesma transação), então a
        // concorrência com um writer canônico no meio do ciclo não duplica nem
        // publica valor superado.
        const derived = await this.resolver.resolve(candidate.task_key)
        if (candidate.last_status !== null && candidate.last_status === derived) continue
        const event = await this.boundary.publicarSeDivergente(Number(candidate.task_id))
        if (event) taskIds.push(Number(candidate.task_id))
      }

      if (taskIds.length > 0) {
        console.log(JSON.stringify({
          event: 'realtime_status_drift_reconciled',
          verificadas: candidates.length,
          emitidas: taskIds.length,
          taskIds,
        }))
      }
      return { lockOcupado: false, verificadas: candidates.length, emitidas: taskIds.length, taskIds }
    } catch (error) {
      console.error('[RealtimeStatusDriftReconciler] falha na varredura:', error instanceof Error ? error.message : error)
      return noop
    } finally {
      if (locked) {
        try { await connection.query('SELECT RELEASE_LOCK(?)', [this.lockKey]) } catch { /* melhor esforço */ }
      }
      connection.release()
      this.sweeping = false
    }
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
