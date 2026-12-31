import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { insertDeduplicatedChatMessage } from '../execution/blockerChatAlert.js'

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
/**
 * task-p2-1398 subtarefa 1 (funcionalidade revisao-de-plano-analista): a fase
 * própria `plan_review` entra na MESMA varredura dos leases de revisão — mesma
 * janela de graça, mesmo padrão SELECT+DELETE+wake numa única transação.
 */
const REVIEW_LEASE_PHASES_SQL = "phase IN ('review', 'plan_review')"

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
  /**
   * Porta do sweep de dono morto na lane pós-deploy (tarefa
   * posdeploy-lease-morte-heartbeat-1, subtarefa 2): ANTES dos DELETEs por
   * expiração, o verificador adjudica as leases 'postdeploy_monitor' com
   * heartbeat congelado pela Sonda de sessão da subtarefa 1 (R1 — nunca
   * liberar a lane por cima de sessão viva; sessão morta sai sem esperar
   * expires_at com waiters acordados na MESMA transação do DELETE). A
   * implementação aponta para `PostDeployVerifier.sweepDeadOwnerPostDeployLeases`
   * — o sweeper nunca reimplementa sonda nem decisão. Opcional: sem porta, o
   * ciclo é byte-idêntico ao comportamento anterior.
   */
  postDeployZombieSweep?: () => Promise<PostDeployZombieSweepCounts>
}

/** Contadores devolvidos pela porta de dono morto pós-deploy (aditivos). */
export interface PostDeployZombieSweepCounts {
  candidates?: number
  probed?: number
  adopted?: number
  released?: number
  blocked?: number
  woken?: number
  kept?: number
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
  /** Locks urgentes órfãs (`urgente-*`) liberadas neste ciclo (task-p2-1283). */
  urgentLocksReleased: number
  /** Auditorias de liberação escritas no chat da tarefa neste ciclo (nunca silencioso). */
  urgentLockAuditsWritten: number
  /** Leases pós-deploy com sessão viva ADOTADAS neste ciclo (subtarefa 2; ausente sem porta). */
  postdeployLeasesAdopted?: number
  /** Leases pós-deploy de dono morto REMOVIDAS sem esperar expires_at (subtarefa 2). */
  postdeployLeasesReleased?: number
  /** Bloqueios honestos `postdeploy_session_died` fechados neste ciclo (subtarefa 2). */
  postdeploySessionDiedBlocked?: number
  /** Waiters (mensagens adiadas lane-cheia) acordados na mesma transação (subtarefa 2). */
  postdeployWaitersWoken?: number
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
 * 3. `phase IN ('review','plan_review') AND expires_at` vencido além da
 *    janela de graça — chamador revisor/revisor-de-plano morto no meio da
 *    execução (task-p2-1235/1991; task-p2-1398 subtarefa 1 acrescenta a fase
 *    PRÓPRIA do revisor de plano à mesma varredura canônica). O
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
  private readonly postDeployZombieSweep?: () => Promise<PostDeployZombieSweepCounts>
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
    this.postDeployZombieSweep = config.postDeployZombieSweep
  }

  /**
   * Uma passagem de limpeza. Segura para repetir (idempotente) e com guarda
   * anti-reentrância: um ciclo em andamento não sobrepõe outro.
   */
  async reconcile(): Promise<ActiveExecutionSweepSummary> {
    const summary: ActiveExecutionSweepSummary = {
      swept: 0, remainingExpired: 0, workerLeasesSwept: 0, reviewLeasesSwept: 0, reviewWakesEmitted: 0,
      urgentLocksReleased: 0, urgentLockAuditsWritten: 0,
    }
    if (this.reconciling) return summary
    this.reconciling = true
    try {
      // Dono morto pós-deploy ANTES dos DELETEs por expiração (subtarefa 2):
      // sessões vivas são adotadas (heartbeat/expires renovados — o DELETE
      // legado abaixo não as alcança mais) e sessões mortas saem com
      // bloqueio honesto sem esperar o TTL. Falha da porta nunca bloqueia as
      // varreduras legadas (cascata controlada ao contrário: o antigo segue).
      await this.sweepPostDeployZombies(summary)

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
      // urgente viraria barreira eterna contra todo o pipeline (incidente da
      // task-p16-1281: defer infinito no gate de dreno por lock nunca varrida).
      await this.sweepUrgentDeployLock(summary)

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
   * Chama a porta de dono morto pós-deploy (subtarefa 2) e espelha os
   * contadores no resumo. Sem porta ⇒ no-op byte-idêntico ao ciclo anterior;
   * com porta, falha é logada e NUNCA impede as varreduras legadas do ciclo.
   */
  private async sweepPostDeployZombies(summary: ActiveExecutionSweepSummary): Promise<void> {
    if (!this.postDeployZombieSweep) return
    try {
      const counts = await this.postDeployZombieSweep()
      summary.postdeployLeasesAdopted = Number(counts?.adopted ?? 0)
      summary.postdeployLeasesReleased = Number(counts?.released ?? 0)
      summary.postdeploySessionDiedBlocked = Number(counts?.blocked ?? 0)
      summary.postdeployWaitersWoken = Number(counts?.woken ?? 0)
    } catch (error) {
      console.warn('[ActiveExecutionSweeper] Falha no sweep de dono morto pós-deploy (varreduras legadas seguem):', error instanceof Error ? error.message : String(error))
    }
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
   * `locked_by = 'urgente-<taskId>'` (aceita `external_id` tipo `task-p16-1281`
   * e id numérico no sufixo) sem subtarefa `running` E sem execução ativa em
   * `motor_active_executions` (`expires_at > NOW()` — linhas zumbis já são de
   * responsabilidade dos DELETEs anteriores do mesmo ciclo). A janela de graça
   * evita caçar uma lock adquirida neste exato segundo.
   *
   * Duas correções estruturais (task-p2-1283, resíduo crítico 2026-12-13):
   *
   * 1. **Collation explícito** — `CAST(t.id AS CHAR)` herda a colação da
   *    SESSÃO (utf8mb4_general_ci no pool do motor) e colidia com as colunas
   *    utf8mb4_unicode_ci das tabelas (`ER_CANT_AGGREGATE_2COLLATIONS`), o
   *    UPDATE inteiro falhava e a lock nunca era varrida. Todo comparativo com
   *    `locked_by`/`SUBSTRING`/`CAST` agora traz `COLLATE utf8mb4_unicode_ci`
   *    explícito (mesmo padrão de `OrphanWorkWakeReconciler`).
   * 2. **Auditoria nunca silenciosa** — o release (`UPDATE` guardado pelo dono
   *    lido no SELECT, que fecha a corrida contra re-aquisição) e o INSERT da
   *    mensagem de auditoria em `tarefa_chats` (marcador de idempotência) vivem
   *    na MESMA transação: se o chat falhar, o rollback desfaz o release; lock
   *    liberada sem rastro legível não é aceitável. A leitura de candidato é
   *    assíncrona à transação (advisory) — a decisão é o guard do UPDATE.
   */
  private async sweepUrgentDeployLock(summary: ActiveExecutionSweepSummary): Promise<void> {
    if (this.urgentLockGraceMs <= 0) return
    const graceSeconds = Math.ceil(this.urgentLockGraceMs / 1000)
    const [rows] = await this.pool.query<Array<RowDataPacket & {
      tarefa_id: number; external_id: string | null; locked_by: string; locked_at: Date | string | null
    }>>(
      `SELECT t.id AS tarefa_id, t.external_id, l.locked_by, l.locked_at
         FROM motor_deploy_lock l
         JOIN tarefas t
           ON t.external_id COLLATE utf8mb4_unicode_ci
              = SUBSTRING(l.locked_by, 9) COLLATE utf8mb4_unicode_ci
             OR CAST(t.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
              = SUBSTRING(l.locked_by, 9) COLLATE utf8mb4_unicode_ci
        WHERE l.id = 1
          AND l.locked = TRUE
          AND l.locked_by LIKE 'urgente-%' COLLATE utf8mb4_unicode_ci
          AND (l.locked_at IS NULL OR l.locked_at < DATE_SUB(NOW(), INTERVAL ? SECOND))
          AND NOT EXISTS (
            SELECT 1 FROM subtarefas s
             WHERE s.tarefa_id = t.id AND s.status = 'running'
          )
          AND NOT EXISTS (
            SELECT 1 FROM motor_active_executions mae
             WHERE mae.tarefa_id = t.id AND mae.expires_at > NOW()
          )
        LIMIT 1`,
      [graceSeconds],
    )
    const candidate = rows[0]
    if (!candidate) return

    const owner = String(candidate.locked_by)
    const taskId = Number(candidate.tarefa_id)
    const lockedAtIso = candidate.locked_at instanceof Date
      ? candidate.locked_at.toISOString()
      : candidate.locked_at == null ? 'desconhecida' : String(candidate.locked_at)
    const marker = `[motor-v3:urgent-lock-sweep:${taskId}:${lockedAtIso}]`
    const readableTask = candidate.external_id ? String(candidate.external_id) : `id ${taskId}`
    const texto = [
      '🧹 **Varredura automática — lock urgente órfã liberada**',
      '',
      `**Tarefa:** ${readableTask} (id ${taskId})`,
      `**Trava:** \`motor_deploy_lock\` adquirida por \`${owner}\`${candidate.locked_at ? ` desde ${lockedAtIso}` : ''}`,
      '**Motivo:** a tarefa não tem mais subtarefa `running` nem execução ativa em `motor_active_executions` — o ciclo da urgente terminou sem liberar a trava (crash entre terminal/push, bloqueio ou finalização manual).',
      '**Ação:** o ActiveExecutionSweeper liberou a trava automaticamente e registrou esta auditoria. Nenhuma intervenção manual é necessária; o pipeline volta a fluir para as demais tarefas.',
      '',
      marker,
    ].join('\n')

    const connection = await this.pool.getConnection()
    let released = 0
    let audits = 0
    try {
      await connection.beginTransaction()
      const [update] = await connection.query<ResultSetHeader>(
        `UPDATE motor_deploy_lock
            SET locked = FALSE, locked_at = NULL, locked_by = NULL, reason = NULL
          WHERE id = 1
            AND locked = TRUE
            AND locked_by = ? COLLATE utf8mb4_unicode_ci`,
        [owner],
      )
      if (Number((update as { affectedRows?: number } | undefined)?.affectedRows ?? 0) > 0) {
        released = 1
        // Auditoria no chat da tarefa na MESMA transação do release — nunca
        // liberar em silêncio (requisito do resíduo 2026-12-13).
        const audit = await insertDeduplicatedChatMessage(connection, taskId, marker, texto)
        if (audit) audits = 1
      }
      await connection.commit()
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
    summary.urgentLocksReleased = released
    summary.urgentLockAuditsWritten = audits
    if (released > 0) {
      console.log(JSON.stringify({ event: 'urgent_deploy_lock_swept', released, auditsWritten: audits }))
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
