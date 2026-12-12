import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

/**
 * Fases com TTL fixo em `motor_active_executions` que dependem exclusivamente
 * do `finally`/unregister do próprio processo para remover a linha. Se o
 * processo morre/reinicia no meio da execução, ou o DELETE de unregister falha
 * (os consumidores apenas `console.warn`), a linha expirada permanece para
 * sempre. Nenhum outro reconciliador varre essas fases por expiração
 * (tarefa 1026).
 */
const SWEEP_PHASES_SQL = "phase IN ('monitor', 'postdeploy_monitor')"

/**
 * Leases de worker (análise/DEV) com heartbeat. A remoção de linhas VENCIDAS
 * fecha o buraco do incidente 2026-12-04: um worker que morre no meio da
 * execução deixa o lease zumbi — o sweeper antigo nunca varria essas fases, e
 * leituras sem filtro de expiração (ex.: fila do gate de deploy) podiam enxergar
 * execução fantasma. Uma janela de graça (`workerLeaseGraceMs`) protege contra
 * renovação de heartbeat concorrente com o DELETE.
 */
const WORKER_LEASE_PHASES_SQL = "phase IN ('analysis', 'development')"

/**
 * Leases da sessão de revisão (phase 'review', gate de capacidade de
 * revisão). Mesma classe do incidente 2026-12-04: se o chamador revisor morre
 * no meio da execução, a linha permanece e segura capacidade de provider
 * silenciosamente. A varredura segue o padrão dos leases de worker — janela de
 * graça protege heartbeat em renovação concorrente. Constante separada:
 * as strings SQL das fases anteriores não mudam (testes antigos casam o texto
 * exato).
 */
const REVIEW_LEASE_PHASES_SQL = "phase = 'review'"

export interface ActiveExecutionSweeperConfig {
  /** Intervalo do ciclo periódico. Default: 5 minutos. */
  intervalMs?: number
  /**
   * Margem (ms) após `expires_at` antes de remover leases de worker
   * (analysis/development). Default: 120 segundos.
   */
  workerLeaseGraceMs?: number
  /**
   * Margem (ms) após `expires_at` antes de remover leases 'review'.
   * Default: `workerLeaseGraceMs` (120 segundos).
   */
  reviewLeaseGraceMs?: number
  /**
   * Modo urgente (Fase B): janela de graça (ms) antes de liberar a lock
   * `urgente-<taskId>` cujo ciclo não tem mais subtarefa `running` na tarefa
   * (crash entre terminal/push, bloqueio, ou finalização manual). Default:
   * 120 segundos. Zero desliga a varredura.
   */
  urgentLockGraceMs?: number
  /**
   * Porta de wake injetada pelo start.ts (task-p2-1235 subtarefa 1991):
   * recebe a MESMA conexão da transação que removeu os leases 'review'
   * vencidos e devolve quantas tarefas foram acordadas. A implementação
   * aponta para a primitiva canônica do caminho DEV
   * (`wakeCapacityWaiters` via repositório de desenvolvimento) — o sweeper
   * nunca reimplementa um segundo emissor de wake. Opcional: sem porta, o
   * ciclo apenas libera o lease varrido.
   */
  wakeOnReviewSweep?: ReviewCapacityWakePort
}

/** Lease 'review' varrido — contexto mínimo para o wake de capacidade. */
export interface ReviewSweptLease {
  executionId: string
  taskId: number
  subtaskId: number | null
  provider: string | null
}

/** Porta de wake de capacidade chamada na mesma transação do DELETE. */
export type ReviewCapacityWakePort = (
  connection: PoolConnection,
  swept: readonly ReviewSweptLease[],
) => Promise<number>

export interface ActiveExecutionSweepSummary {
  /** Linhas expiradas removidas neste ciclo. */
  swept: number
  /** Linhas ainda expiradas após o ciclo (esperado: 0). */
  remainingExpired: number
  /** Leases vencidos de analysis/development removidos (com janela de graça). */
  workerLeasesSwept: number
  /** Leases vencidos de 'review' removidos (com janela de graça). */
  reviewLeasesSwept: number
  /** Tarefas acordadas pelo wake emitido na MESMA transação do DELETE. */
  reviewWakesEmitted: number
}

/**
 * Sweeper de execuções expiradas em `motor_active_executions`.
 *
 * Remove duas classes, sempre por expiração real do TTL:
 *
 * 1. `phase IN ('monitor','postdeploy_monitor') AND expires_at <= NOW()`
 *    (fases sem heartbeat, tarefa 1026).
 * 2. `phase IN ('analysis','development') AND expires_at` vencido há mais de
 *    `workerLeaseGraceMs` — leases de worker cujo processo morreu sem
 *    liberar a linha (incidente 2026-12-04). Execuções vigentes (heartbeat em
 *    dia ou dentro da janela) nunca são alvo.
 * 3. `phase = 'review' AND expires_at` vencido além da janela de graça —
 *    chamador revisor morto no meio da execução (task-p2-1235/1991). O
 *    SELECT + DELETE + wake dos waiters acontecem numa única transação pela
 *    porta injetada (`wakeOnReviewSweep`), que reutiliza a primitiva
 *    canônica do caminho DEV (raiz de correlação própria por wake —
 *    incidente 1070 — e deduplicação contra comando pendente no outbox).
 *
 * Operação idempotente: os DELETEs casam apenas registros já vencidos; ciclos
 * repetidos sem linhas expiradas retornam contadores 0 sem erro. Falhas de
 * banco são registradas em log sem derrubar o processo nem o timer.
 *
 * Padrão de lifecycle/guarda seguido de `MonitorBlockerReconciler` e do
 * timer `deployOrphanBatchReconciler` do start.ts.
 */
export class ActiveExecutionSweeper {
  private readonly intervalMs: number
  private readonly workerLeaseGraceMs: number
  private readonly reviewLeaseGraceMs: number
  private readonly urgentLockGraceMs: number
  private readonly wakeOnReviewSweep?: ReviewCapacityWakePort
  private timer: NodeJS.Timeout | null = null
  private reconciling = false

  constructor(
    private readonly pool: Pool,
    config: ActiveExecutionSweeperConfig = {},
  ) {
    this.intervalMs = config.intervalMs ?? 300_000
    this.workerLeaseGraceMs = Math.max(0, config.workerLeaseGraceMs ?? 120_000)
    this.reviewLeaseGraceMs = Math.max(
      0,
      config.reviewLeaseGraceMs ?? config.workerLeaseGraceMs ?? 120_000,
    )
    this.urgentLockGraceMs = Math.max(0, config.urgentLockGraceMs ?? 120_000)
    this.wakeOnReviewSweep = config.wakeOnReviewSweep
  }

  /**
   * Uma passagem de limpeza. Segura para repetir (idempotente) e com guarda
   * anti-reentrância: um ciclo em andamento não sobrepõe outro.
   */
  async reconcile(): Promise<ActiveExecutionSweepSummary> {
    const summary: ActiveExecutionSweepSummary = {
      swept: 0, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0, reviewWakesEmitted: 0,
    }
    if (this.reconciling) return summary
    this.reconciling = true
    try {
      const [result] = await this.pool.query<ResultSetHeader>(
        `DELETE FROM motor_active_executions
          WHERE ${SWEEP_PHASES_SQL}
            AND expires_at <= NOW()`,
      )
      summary.swept = Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0)

      const [rows] = await this.pool.query<Array<RowDataPacket & { remaining: number | string }>>(
        `SELECT COUNT(*) AS remaining
           FROM motor_active_executions
          WHERE ${SWEEP_PHASES_SQL}
            AND expires_at <= NOW()`,
      )
      summary.remainingExpired = Number(rows[0]?.remaining ?? 0)

      // Leases de worker vencidos (análise/DEV): só cai fora da janela de
      // graça, que protege um heartbeat em renovação no mesmo instante.
      const graceSeconds = Math.ceil(this.workerLeaseGraceMs / 1000)
      const [workerResult] = await this.pool.query<ResultSetHeader>(
        `DELETE FROM motor_active_executions
          WHERE ${WORKER_LEASE_PHASES_SQL}
            AND expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)`,
        [graceSeconds],
      )
      summary.workerLeasesSwept = Number((workerResult as { affectedRows?: number } | undefined)?.affectedRows ?? 0)

      // Leases 'review' vencidos: SELECT + DELETE + wake numa única
      // transação (a porta injetada reutiliza a primitiva canônica do
      // caminho DEV; sem linhas vencidas o bloco é no-op idempotente).
      await this.sweepReviewLeases(summary)

      // Modo urgente (Fase B): lock `urgente-<taskId>` órfã (dono morreu entre
      // o terminal e o release, ou a tarefa foi bloqueada/encerrada com a
      // subtarefa fora de `running`). Sem esta varredura, a trava única da
      // urgente viraria barreira eterna contra todo o pipeline.
      await this.sweepUrgentDeployLock()

      console.log(JSON.stringify({ event: 'active_execution_sweep', ...summary }))
    } catch (error) {
      // Falha de banco não derruba o processo nem o timer (padrão dos
      // consumidores monitor); o próximo ciclo tenta de novo.
      console.warn('[ActiveExecutionSweeper] Falha no ciclo de limpeza:', error instanceof Error ? error.message : String(error))
    } finally {
      this.reconciling = false
    }
    return summary
  }

  /**
   * Varre leases 'review' vencidos (fora da janela de graça) e acorda os
   * waiters de capacidade pela porta injetada, tudo na mesma transação:
   * SELECT ... FOR UPDATE → DELETE pelo mesmo WHERE → wake (uma chamada por
   * ciclo). Sem linhas vencidas não emite DELETE nem wake (no-op
   * idempotente). Falha de banco propaga para o catch do ciclo, que loga via
   * console.warn sem derrubar o timer; o rollback libera os locks da transação.
   */
  /**
   * Libera a lock singleton de deploy quando o dono é uma urgente órfã:
   * `locked_by = 'urgente-<taskId>'` e a tarefa não tem mais nenhuma subtarefa
   * `running`. O join aceita tanto o `external_id` quanto o id numérico no
   * sufixo (o dono é montado a partir do taskId da mensagem). A janela de
   * graça evita caçar uma lock adquirida neste exato segundo. Idempotente e
   * silencioso quando nada casa.
   */
  private async sweepUrgentDeployLock(): Promise<void> {
    if (this.urgentLockGraceMs <= 0) return
    const graceSeconds = Math.ceil(this.urgentLockGraceMs / 1000)
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE motor_deploy_lock l
         JOIN tarefas t
           ON t.external_id = SUBSTRING(l.locked_by, 9)
           OR CAST(t.id AS CHAR) = SUBSTRING(l.locked_by, 9)
         SET l.locked = FALSE, l.locked_at = NULL, l.locked_by = NULL, l.reason = NULL
       WHERE l.id = 1
         AND l.locked = TRUE
         AND l.locked_by LIKE 'urgente-%'
         AND (l.locked_at IS NULL OR l.locked_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
         AND NOT EXISTS (
           SELECT 1 FROM subtarefas s
            WHERE s.tarefa_id = t.id AND s.status = 'running'
         )`,
      [graceSeconds],
    )
    const released = Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
    if (released > 0) {
      console.log(JSON.stringify({ event: 'urgent_deploy_lock_swept', released }))
    }
  }

  private async sweepReviewLeases(summary: ActiveExecutionSweepSummary): Promise<void> {
    const graceSeconds = Math.ceil(this.reviewLeaseGraceMs / 1000)
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [rows] = await connection.query<Array<RowDataPacket & {
        execution_id: string; tarefa_id: number; subtarefa_id: number | null; provider: string | null
      }>>(
        `SELECT execution_id, tarefa_id, subtarefa_id, provider
           FROM motor_active_executions
          WHERE ${REVIEW_LEASE_PHASES_SQL}
            AND expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)
          FOR UPDATE`,
        [graceSeconds],
      )
      if (rows.length === 0) {
        await connection.commit()
        return
      }
      const [deleted] = await connection.query<ResultSetHeader>(
        `DELETE FROM motor_active_executions
          WHERE ${REVIEW_LEASE_PHASES_SQL}
            AND expires_at < DATE_SUB(NOW(), INTERVAL ? SECOND)`,
        [graceSeconds],
      )
      const sweptCount = Number((deleted as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
      let woken = 0
      if (sweptCount > 0 && this.wakeOnReviewSweep) {
        const swept: ReviewSweptLease[] = rows.map(row => ({
          executionId: String(row.execution_id),
          taskId: Number(row.tarefa_id),
          subtaskId: row.subtarefa_id == null ? null : Number(row.subtarefa_id),
          provider: row.provider == null ? null : String(row.provider),
        }))
        woken = await this.wakeOnReviewSweep(connection, swept)
      }
      await connection.commit()
      // Contadores só são expostos após o commit: se a transação falhar e
      // sofrer rollback, nada foi removido de fato e o resumo não pode
      // sugerir o contrário.
      summary.reviewLeasesSwept = sweptCount
      summary.reviewWakesEmitted = woken
    } catch (error) {
      try {
        await connection.rollback()
      } catch {
        // Rollback não pode mascarar a falha original do ciclo.
      }
      throw error
    } finally {
      connection.release()
    }
  }

  /** Inicia o timer periódico (idempotente; timer não impede o exit do processo). */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
    this.timer.unref()
  }

  /** Para o timer. Duplo stop é seguro. */
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
