/**
 * task-p2-1272 / subtarefa 2 — Reconciler da fila de integrações held.
 *
 * A fila `motor_held_integrations` (migration 0126) recebe, na mesma transação
 * do verified, as integrações cuja janela de integração está tomada por um
 * batch (flag `motor.deploy.drain.integrationQueue`). Este ciclo periódico —
 * level-triggered, no padrão de `OrphanCapacityQueueReconciler` (regra
 * MEMORY 2026-12-04: nunca só edge-event) — reaplica cada item `held` na
 * primeira janela livre, já sobre a base NOVA (sync origin antes do merge),
 * via `integrateCommitIntoBase`, sob o MESMO lease de integração do caminho
 * imediato (jamais duas integrações concorrentes — journal single-writer).
 *
 * Janela (por ciclo e re-checada por linha):
 *  - `batch`   → lock de deploy tomado por batch vivo (pending/running): não
 *                integra; linhas seguem held para o próximo ciclo;
 *  - `swap`    → batch `running` com deploy remoto em curso (remote_pid): não
 *                integra durante a virada blue-green;
 *  - `stale_lock` → lock tomado cujo batch dono não existe ou já terminou
 *                (lease/vencedor morto): NUNCA integrar nem deployar pela
 *                metade (R7) — alerta único com damping e o caminho legado
 *                assume (os ciclos de batches pendentes já re-disparam os
 *                requests via `enqueuePendingDispatches`);
 *  - `free`    → aplicar.
 *
 * Desfechos por linha:
 *  - sucesso → `held→applied` (UPDATE condicional por `status='held'`: dois
 *    ciclos nunca aplicam/wakeiam a mesma linha duas vezes),
 *    `markTaskIntegrated`, evento de chat `TASK_INTEGRATED_TO_BASE` e wake
 *    deduplicado (`DEPLOY_BATCH_DISPATCH_REQUESTED` com correlação
 *    determinística `held-integration-<id>`; pula se já há dispatch pendente);
 *  - conflito real de merge → `held→failed` + `TASK_INTEGRATION_CONFLICT` +
 *    `routeGovernedFailure('integration_conflict')` (bloqueio/chat pelo
 *    catálogo, como no caminho imediato);
 *  - falha operacional (git/lease/repo indisponível) → a LINHA FICA `held`
 *    para o próximo ciclo.
 *
 * As integrações aplicadas aqui ficam visíveis ao próximo `claimBatch` pela
 * contenção existente em `composeBatch` (patches já na base são pulados), e o
 * `base_commit_esperada` da linha é referencial: o merge sempre é feito sobre
 * o tip atual de `branch_alvo` após o sync com origin.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { promisify } from 'node:util'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { integrationResourceKey, mapHostRepoPathToContainer } from '../execution/GitWorktreePreparer.js'
import type { GovernedFailureHandler } from '../governance/GovernedFailureHandler.js'
import { createQueueMessage, insertOutboxMessage } from '../queue/index.js'
import { truncateResultadoUtf8 } from '../shared/utf8Truncate.js'
import { integrateCommitIntoBase, type IntegrateIntoBaseOutcome } from './IntegrateOnVerify.js'

const execFileAsync = promisify(execFile)

const SHA_RE = /^[a-f0-9]{7,64}$/i

/** Subconjunto de `DeployRepository` usado pelo reconciler (injetável p/ teste). */
export interface HeldIntegrationReconcilerRepository {
  isIntegrationQueueEnabled(): Promise<boolean>
  withIntegrationLease<T>(key: string, fn: () => Promise<T>, deps?: {
    instanceId?: string
    leaseTtlMs?: number
    leaseRetryDelayMs?: number
    leaseWaitTimeoutMs?: number
    sleep?: (ms: number) => Promise<void>
  }): Promise<T>
  markTaskIntegrated(databaseTaskId: number, baseCommit: string): Promise<void>
  /**
   * R4 (posdeploy-lease-morte-heartbeat-1/2419): destrava lock de deploy
   * vazada por batch terminal/ausente, com auditoria na mesma transação.
   * Opcional: fake/legado sem o método mantém o comportamento histórico
   * (`stale_lock` = só alertar). Dono vivo/não-batch nunca é liberado aqui.
   */
  releaseLeakedDeployLock?(opts?: { graceMs?: number; source?: string }): Promise<{
    released: boolean
    lockedBy: string | null
    ownerStatus: string | null
    ageSeconds: number | null
    skipReason?: string
  }>
}

export interface HeldIntegrationAlertSender {
  send(summary: string): Promise<void>
}

export interface HeldIntegrationReconcilerConfig {
  repository: HeldIntegrationReconcilerRepository
  taskEvents?: TaskEventSink
  governedFailureHandler?: GovernedFailureHandler
  alertSender?: HeldIntegrationAlertSender
  /** Intervalo do ciclo (default 60s, como os demais reconcilers do boot). */
  intervalMs?: number
  /** Máximo de linhas `held` processadas por ciclo (limita duração da varredura). */
  batchSize?: number
  /**
   * Tempo de espera pelo lease de integração. Default 0 = uma única tentativa
   * por ciclo: lease ocupado é falha operacional e a linha fica `held` (o
   * ciclo seguinte reavalia — level-triggered, sem fila de espera no ciclo).
   */
  leaseWaitTimeoutMs?: number
  /**
   * Graça antes de declarar o lock stale: batches recém-claimados podem ter
   * gravado o lock um instante antes de alguma atualização visível de status.
   * Default 120s (mesma janela de graça do ActiveExecutionSweeper).
   */
  staleLockGraceMs?: number
  /** Damping do alerta de lock stale (default 30min; alerta único durável). */
  alertDampingMs?: number
}

export type HeldIntegrationWindow = 'free' | 'batch' | 'swap' | 'stale_lock' | 'unknown'

export interface HeldIntegrationReconcileSummary {
  enabled: boolean
  window: HeldIntegrationWindow
  checked: number
  applied: number
  conflicts: number
  deferred: number
  alerts: number
  skipped?: 'cycle_in_progress'
}

interface HeldRow extends RowDataPacket {
  id: number
  tarefa_id: number
  subtarefa_id: number | null
  integracao_commit: string
  branch_alvo: string
  base_commit_esperada: string
  external_id: string | null
  tipo: string
  project_layout: string | null
  repo_path: string | null
  git_remote: string | null
  funcionalidade_project_slug: string | null
  blocked: number | string
  terminal_status: string | null
}

export class HeldIntegrationQueueReconciler {
  private readonly pool: Pool
  private readonly config: HeldIntegrationReconcilerConfig
  private readonly intervalMs: number
  private readonly batchSize: number
  private readonly leaseWaitTimeoutMs: number
  private readonly staleLockGraceMs: number
  private readonly alertDampingMs: number
  private readonly instanceId: string
  private timer: NodeJS.Timeout | null = null
  private running = false
  private lastStaleAlertAt = 0

  constructor(pool: Pool, config: HeldIntegrationReconcilerConfig) {
    this.pool = pool
    this.config = config
    this.intervalMs = Math.max(5_000, Number(config.intervalMs ?? 60_000))
    this.batchSize = Math.max(1, Number(config.batchSize ?? 10))
    this.leaseWaitTimeoutMs = Math.max(0, Number(config.leaseWaitTimeoutMs ?? 0))
    this.staleLockGraceMs = Math.max(0, Number(config.staleLockGraceMs ?? 120_000))
    this.alertDampingMs = Math.max(0, Number(config.alertDampingMs ?? 1_800_000))
    this.instanceId = `held-integration-reconciler@${hostname()}`
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Uma passada level-triggered: janela → linhas held → aplicar/conflito/adiar. */
  async reconcile(): Promise<HeldIntegrationReconcileSummary> {
    const summary: HeldIntegrationReconcileSummary = {
      enabled: false, window: 'unknown', checked: 0, applied: 0, conflicts: 0, deferred: 0, alerts: 0,
    }
    if (this.running) {
      summary.skipped = 'cycle_in_progress'
      return summary
    }
    this.running = true
    try {
      let enabled = false
      try {
        enabled = await this.config.repository.isIntegrationQueueEnabled()
      } catch {
        enabled = false
      }
      summary.enabled = enabled
      if (!enabled) return summary

      let rows: HeldRow[] = []
      try {
        const [result] = await this.pool.query<HeldRow[]>(`
          SELECT h.id, h.tarefa_id, h.subtarefa_id, h.integracao_commit, h.branch_alvo, h.base_commit_esperada,
                 t.external_id, t.tipo,
                 pmc.project_layout, pmc.repo_path, pmc.git_remote,
                 fn.project_slug AS funcionalidade_project_slug,
                 EXISTS(SELECT 1 FROM bloqueios b WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL) AS blocked,
                 f.terminal_status
            FROM motor_held_integrations h
            INNER JOIN tarefas t ON t.id = h.tarefa_id
            LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
            LEFT JOIN funcionalidades fn ON fn.id = t.funcionalidade_id
            LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
           WHERE h.status = 'held'
           ORDER BY h.id ASC
           LIMIT ${this.batchSize}`,
        )
        rows = result
      } catch (error) {
        console.warn(JSON.stringify({
          event: 'held_integration_reconcile_query_failed',
          error: error instanceof Error ? error.message : String(error),
        }))
        return summary
      }
      summary.checked = rows.length
      if (rows.length === 0) return summary

      // Janela avaliada ANTES de qualquer git; e re-checada por linha para que
      // um batch que comece no meio da varredura trave as linhas restantes.
      const initialWindow = await this.windowState()
      summary.window = initialWindow
      if (initialWindow !== 'free') {
        summary.deferred = rows.length
        if (initialWindow === 'stale_lock') summary.alerts += await this.alertStaleLock(rows.length)
        return summary
      }

      for (const row of rows) {
        const window = await this.windowState()
        summary.window = window
        if (window === 'stale_lock') {
          summary.deferred += 1
          summary.alerts += await this.alertStaleLock(rows.length)
          // Trava o ciclo: com lock inconsistente nada mais é integrado
          // (caminho legado assume; o reconciliador de batches resolve o lock).
          break
        }
        if (window !== 'free') {
          summary.deferred += 1
          continue
        }
        const outcome = await this.applyHeld(row, summary)
        if (!outcome) summary.deferred += 1
      }
      if (summary.applied > 0 || summary.conflicts > 0 || summary.alerts > 0) {
        console.log(JSON.stringify({ event: 'held_integration_reconcile_completed', ...summary }))
      }
      return summary
    } finally {
      this.running = false
    }
  }

  /**
   * Estado da janela de integração. `batch`/`swap` = esperar; `stale_lock` =
   * lock tomado sem dono vivo (alertar, NÃO integrar, legado assume);
   * `free` = pode aplicar; `unknown` = erro de leitura (falha segura: adia).
   */
  private async windowState(): Promise<HeldIntegrationWindow> {
    try {
      const [lockRows] = await this.pool.query<Array<RowDataPacket & {
        locked: number | string; locked_by: string | null; locked_age_s: number | string | null
      }>>(
        `SELECT locked, locked_by, TIMESTAMPDIFF(SECOND, locked_at, NOW()) AS locked_age_s
           FROM motor_deploy_lock WHERE id = 1 LIMIT 1`,
      )
      const lock = lockRows[0]
      if (lock && Number(lock.locked) === 1) {
        const lockedBy = String(lock.locked_by ?? '').trim()
        let ownerAlive = false
        if (lockedBy) {
          const [batchRows] = await this.pool.query<Array<RowDataPacket & { status: string }>>(
            `SELECT status FROM deploy_batches WHERE batch_id = ? LIMIT 1`, [lockedBy],
          )
          const status = String(batchRows[0]?.status ?? '')
          ownerAlive = status === 'pending' || status === 'running'
        }
        if (ownerAlive) return 'batch'
        const ageMs = lock.locked_age_s == null ? Number.POSITIVE_INFINITY : Number(lock.locked_age_s) * 1000
        if (ageMs < this.staleLockGraceMs) return 'batch'
        // R4 (posdeploy-lease-morte-heartbeat-1/2419): antes de tratar como
        // stale-alerta, tenta o resgate do vazamento. A decisão (terminal vs
        // ausente vs dono não-batch vs graça) vive em
        // `DeployRepository.releaseLeakedDeployLock` — fonte única com o boot
        // sweep. Liberou ⇒ reavalia a janela (swap abaixo ainda protege o
        // blue-green); não liberou ⇒ comportamento histórico (alerta, nunca
        // integra pela metade).
        if (this.config.repository.releaseLeakedDeployLock) {
          try {
            const leaked = await this.config.repository.releaseLeakedDeployLock({
              graceMs: this.staleLockGraceMs, source: 'held_integration_cycle',
            })
            if (leaked.released) {
              console.log(JSON.stringify({
                event: 'held_integration_leaked_lock_released',
                lockedBy: leaked.lockedBy, ownerStatus: leaked.ownerStatus,
                ageSeconds: leaked.ageSeconds,
              }))
            } else {
              return 'stale_lock'
            }
          } catch (error) {
            console.warn(JSON.stringify({
              event: 'held_integration_leaked_lock_release_failed',
              error: error instanceof Error ? error.message : String(error),
            }))
            return 'stale_lock'
          }
        } else {
          return 'stale_lock'
        }
      }
      // Janela de swap: lote com deploy remoto em curso (lock já liberado,
      // API/motor podem reiniciar a qualquer momento). O ciclo de órfãos de
      // batches encerra lotes mortos; aqui é só evitar cortar a integração.
      const [swapRows] = await this.pool.query<Array<RowDataPacket & { one: number }>>(
        `SELECT 1 AS one FROM deploy_batches
          WHERE status = 'running' AND remote_pid IS NOT NULL
          LIMIT 1`,
      )
      if (swapRows.length > 0) return 'swap'
      return 'free'
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'held_integration_window_state_failed',
        error: error instanceof Error ? error.message : String(error),
      }))
      return 'unknown'
    }
  }

  /** Alerta único durável de lock stale com damping (padrão dos alertas do motor). */
  private async alertStaleLock(pendingRows: number): Promise<number> {
    const now = Date.now()
    if (now - this.lastStaleAlertAt < this.alertDampingMs) return 0
    this.lastStaleAlertAt = now
    const message = `[Motor v3] Fila de integrações held travada: lock de deploy tomado por batch morto/ausente (lock stale). `
      + `${pendingRows} integração(s) held aguardando; nenhuma será aplicada até o lock ser resolvido pelo reconciliador de batches (caminho legado).`
    console.warn(JSON.stringify({ event: 'held_integration_stale_lock', pendingRows, detail: message }))
    try {
      await this.config.alertSender?.send(message)
      return 1
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'held_integration_stale_lock_alert_failed',
        error: error instanceof Error ? error.message : String(error),
      }))
      return 1
    }
  }

  /**
   * Aplica UMA linha held sob o lease de integração (invariante: nenhum
   * caminho aplica held sem lease adquirido). Retorna `true` quando a linha
   * saiu de `held` (applied/failed) e `false` quando permaneceu para o
   * próximo ciclo (falha operacional).
   */
  private async applyHeld(row: HeldRow, summary: HeldIntegrationReconcileSummary): Promise<boolean> {
    const taskId = String(row.external_id ?? row.tarefa_id)
    if (row.terminal_status === 'cancelled') {
      // Tarefa cancelada não tem mais para onde ir: encerra a linha (o gate
      // de aplicação é condicional por status, nunca perde corrida).
      const won = await this.finishHeld(row.id, 'failed', `tarefa cancelada; integração ${row.integracao_commit.slice(0, 12)} abandonada pelo reconciler`)
      return won
    }
    if (String(row.tipo) !== 'desenvolvimento') {
      this.defer(row, 'tipo de tarefa não é desenvolvimento')
      return false
    }
    if (Number(row.blocked) !== 0) {
      // Bloqueio aberto: o monitor resolve; a linha aguarda (level-triggered).
      this.defer(row, 'tarefa possui bloqueio ativo')
      return false
    }
    if (!SHA_RE.test(String(row.integracao_commit))) {
      const won = await this.finishHeld(row.id, 'failed', `commit de integração inválido: ${String(row.integracao_commit).slice(0, 80)}`)
      return won
    }
    const rawPath = String(row.repo_path ?? '').trim()
    if (!rawPath) {
      this.defer(row, 'repo_path ausente (configuração de projeto pendente)')
      return false
    }
    const projectLayout = row.project_layout === 'standalone' ? 'standalone' : 'monorepo'
    const remote = projectLayout === 'standalone' ? String(row.git_remote ?? '').trim() : 'origin'
    if (!remote) {
      this.defer(row, 'projeto standalone sem git_remote cadastrado')
      return false
    }
    const repoPath = await this.resolveRepoPath(rawPath)
    if (!repoPath) {
      this.defer(row, `repositório inacessível no container (repo_path=${rawPath})`)
      return false
    }

    const leaseKey = integrationResourceKey({
      projectLayout,
      repoPath,
      projectSlug: row.funcionalidade_project_slug ? String(row.funcionalidade_project_slug) : null,
    })
    const worktreePath = `${repoPath}/.motor-v3-held-int-${row.tarefa_id}-${String(row.integracao_commit).slice(0, 12)}`

    let outcome: IntegrateIntoBaseOutcome
    try {
      // LEASE SEMPRE ANTES DO GIT: é ele que serializa com promote/lote e com
      // a integração imediata do verified (journal single-writer preservado).
      outcome = await this.config.repository.withIntegrationLease(
        leaseKey,
        () => integrateCommitIntoBase({
          repoPath,
          baseBranch: String(row.branch_alvo),
          integrationCommit: String(row.integracao_commit),
          worktreePath,
          remote,
          // "sync origin antes": adianta a base local ao origin (mesma
          // semântica best-effort do consumidor de deploy) ANTES do merge.
          syncBase: () => this.syncBaseBranchWithOrigin(repoPath, String(row.branch_alvo)),
        }),
        {
          instanceId: this.instanceId,
          leaseWaitTimeoutMs: this.leaseWaitTimeoutMs,
          sleep: async () => undefined,
        },
      )
    } catch (error) {
      // lease_indisponivel ou exceção do git: falha operacional — a linha
      // continua `held` e o próximo ciclo reavalia a janela.
      this.defer(row, error instanceof Error ? error.message : String(error))
      return false
    }

    if (outcome.ok) {
      // Claim condicional: só o ciclo que vira held→applied emite eventos/wake.
      // Dois ciclos consecutivos nunca aplicam nem wakeiam a mesma linha.
      const won = await this.finishHeld(row.id, 'applied', undefined)
      if (!won) {
        console.log(JSON.stringify({
          event: 'held_integration_apply_race_lost', heldId: row.id, taskId,
          detail: 'linha já conduzida por outro caminho; nenhum segundo wake/evento',
        }))
        return true
      }
      try {
        await this.config.repository.markTaskIntegrated(Number(row.tarefa_id), outcome.baseCommit)
      } catch (error) {
        console.warn(JSON.stringify({
          event: 'held_integration_mark_integrated_failed', heldId: row.id, taskId,
          error: error instanceof Error ? error.message : String(error),
        }))
      }
      await this.recordEvent(taskId, 'TASK_INTEGRATED_TO_BASE', {
        commit: outcome.baseCommit,
        alreadyContained: outcome.alreadyContained,
        baseBranch: String(row.branch_alvo),
        heldReconciled: true,
        heldIntegrationId: Number(row.id),
      })
      console.log(JSON.stringify({
        event: 'held_integration_applied', heldId: row.id, taskId,
        commit: outcome.baseCommit, alreadyContained: outcome.alreadyContained,
        baseBranch: String(row.branch_alvo), baseCommitEsperada: row.base_commit_esperada,
      }))
      summary.applied += 1
      await this.wakeBatchDispatch(row)
      return true
    }

    if (outcome.isMergeConflict) {
      const won = await this.finishHeld(
        row.id, 'failed',
        `conflito de merge ao integrar ${String(row.integracao_commit).slice(0, 12)} em ${row.branch_alvo}: ${(outcome.conflicts ?? []).join(', ') || outcome.error}`,
      )
      await this.recordEvent(taskId, 'TASK_INTEGRATION_CONFLICT', {
        conflicts: outcome.conflicts ?? [],
        baseCommit: outcome.baseCommit,
        mergeBaseCommit: outcome.mergeBaseCommit ?? null,
        baseBranch: String(row.branch_alvo),
        heldReconciled: true,
      })
      console.warn(JSON.stringify({
        event: 'held_integration_conflict', heldId: row.id, taskId,
        conflicts: (outcome.conflicts ?? []).length, error: outcome.error,
      }))
      summary.conflicts += 1
      if (won && this.config.governedFailureHandler) {
        try {
          await this.config.governedFailureHandler.handleFailure(
            'integration_conflict',
            {
              taskId,
              subtaskId: row.subtarefa_id == null ? null : Number(row.subtarefa_id),
              executionId: `held-integration-${row.id}`,
              generation: 0,
              metadata: { point: 'integration_conflict', source: 'held_integration_reconciler', heldIntegrationId: Number(row.id) },
            },
            { code: 'DEPLOY_FAILED', message: outcome.error },
          )
        } catch (error) {
          console.warn(JSON.stringify({
            event: 'held_integration_conflict_governance_failed', heldId: row.id, taskId,
            error: error instanceof Error ? error.message : String(error),
          }))
        }
      }
      return true
    }

    // Sem conflito: falha operacional (git indisponível, push recusado etc.)
    this.defer(row, outcome.error)
    return false
  }

  /**
   * Resolve o caminho git canônico acessível neste container (incidente
   * task-p6-929: repo_path pode ser caminho do host). `null` = inacessível.
   */
  private async resolveRepoPath(rawPath: string): Promise<string | null> {
    const mapped = mapHostRepoPathToContainer(rawPath)
    const accessible = existsSync(rawPath)
      ? rawPath
      : mapped && existsSync(mapped) ? mapped : null
    if (!accessible) return null
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: accessible, encoding: 'utf8' })
      const root = stdout.trim()
      if (!root || !existsSync(root)) return null
      return mapHostRepoPathToContainer(root) ?? root
    } catch {
      return null
    }
  }

  /**
   * Adianta a branch-alvo local ao origin antes do merge (mesma semântica
   * best-effort de `DeployConsumer.syncBaseBranchWithOrigin`: FETCH_HEAD é
   * global e imune a corrida só via ref remota rastreada; divergência real
   * pertence ao fluxo de conflito de promoção, não daqui).
   */
  private async syncBaseBranchWithOrigin(repo: string, baseBranch: string): Promise<void> {
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repo, encoding: 'utf8', timeout: 120_000 })
      const { stdout: remoteOut } = await execFileAsync('git', ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`], { cwd: repo, encoding: 'utf8' })
      const remoteCommit = remoteOut.trim()
      if (!SHA_RE.test(remoteCommit)) return
      const { stdout: localOut } = await execFileAsync('git', ['rev-parse', baseBranch], { cwd: repo, encoding: 'utf8' })
      const localCommit = localOut.trim()
      if (!SHA_RE.test(localCommit) || localCommit === remoteCommit) return
      const pureLag = await execFileAsync('git', ['merge-base', '--is-ancestor', localCommit, remoteCommit], { cwd: repo }).then(() => true, () => false)
      if (!pureLag) return
      const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      if (headRef.trim() === baseBranch) {
        await execFileAsync('git', ['merge', '--ff-only', remoteCommit], { cwd: repo, encoding: 'utf8' })
        return
      }
      const { stdout: worktrees } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).catch(() => ({ stdout: '' }))
      const heldElsewhere = worktrees.split('\n').some(line => line.trim() === `branch refs/heads/${baseBranch}`)
      if (heldElsewhere) return
      await execFileAsync('git', ['update-ref', `refs/heads/${baseBranch}`, remoteCommit], { cwd: repo, encoding: 'utf8' })
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'held_integration_base_sync_skipped', baseBranch,
        detail: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  /**
   * Transição `held → applied|failed` condicional ao status atual. `true`
   * apenas para o chamador que VENCEU a corrida (affectedRows > 0) — é isso
   * que garante no máximo um wake/aplicação por linha entre ciclos.
   */
  private async finishHeld(heldId: number, status: 'applied' | 'failed', motivo?: string): Promise<boolean> {
    try {
      if (status === 'applied') {
        const [result] = await this.pool.query<ResultSetHeader>(
          `UPDATE motor_held_integrations
              SET status = 'applied', aplicada_em = NOW(), updated_at = NOW()
            WHERE id = ? AND status = 'held'`,
          [heldId],
        )
        return result.affectedRows > 0
      }
      const [result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_held_integrations
              SET status = 'failed', motivo = ?, aplicada_em = NULL, updated_at = NOW()
            WHERE id = ? AND status = 'held'`,
        [truncateResultadoUtf8(motivo ?? 'falha na integração held', 4_000), heldId],
      )
      return result.affectedRows > 0
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'held_integration_state_update_failed', heldId, status,
        error: error instanceof Error ? error.message : String(error),
      }))
      return false
    }
  }

  /**
   * Wake deduplicado do lote: reemite `DEPLOY_BATCH_DISPATCH_REQUESTED` para
   * a tarefa cujo pedido segue `pending` (a base acabou de avançar). Correlação
   * determinística (`held-integration-<id>`) + UNIQUE lógico do outbox +
   * checagem de dispatch ainda não publicado = no máximo um wake por linha.
   */
  private async wakeBatchDispatch(row: HeldRow): Promise<void> {
    const taskId = String(row.external_id ?? row.tarefa_id)
    try {
      const [requestRows] = await this.pool.query<Array<RowDataPacket & {
        repo_path: string; base_branch: string; requested_commit: string
      }>>(
        `SELECT dr.repo_path, dr.base_branch, dr.requested_commit
           FROM deploy_requests dr
          WHERE dr.tarefa_id = ? AND dr.status = 'pending'
          ORDER BY dr.id DESC
          LIMIT 1`,
        [Number(row.tarefa_id)],
      )
      const request = requestRows[0]
      if (!request) return
      const [pendingRows] = await this.pool.query<Array<RowDataPacket & { total: number | string }>>(
        `SELECT COUNT(*) AS total
           FROM motor_outbox
          WHERE type = 'DEPLOY_BATCH_DISPATCH_REQUESTED'
            AND task_id IN (?, ?)
            AND status = 'pending'`,
        [taskId, String(row.tarefa_id)],
      )
      if (Number(pendingRows[0]?.total ?? 0) > 0) {
        console.log(JSON.stringify({
          event: 'held_integration_wake_deduplicated', heldId: row.id, taskId,
          detail: 'dispatch pendente já publicado; nenhum segundo wake',
        }))
        return
      }
      const message = createQueueMessage({
        type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
        taskId,
        executionId: `held-integration-dispatch-${row.id}`,
        correlationId: `held-integration-${row.id}`,
        payload: {
          repository: String(request.repo_path),
          baseBranch: String(request.base_branch),
          expectedCommit: String(request.requested_commit),
        },
      })
      await insertOutboxMessage(this.pool, message)
      console.log(JSON.stringify({
        event: 'held_integration_wake_published', heldId: row.id, taskId, messageId: message.messageId,
      }))
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'held_integration_wake_failed', heldId: row.id, taskId,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  private defer(row: HeldRow, detail: string): void {
    console.warn(JSON.stringify({
      event: 'held_integration_deferred', heldId: row.id,
      taskId: String(row.external_id ?? row.tarefa_id),
      detail: truncateResultadoUtf8(detail, 500),
      nextCycle: 'linha permanece held (level-triggered)',
    }))
  }

  private async recordEvent(taskId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.config.taskEvents?.record(taskId, event, 'motor', payload)
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'held_integration_event_failed', taskId, eventName: event,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }
}
