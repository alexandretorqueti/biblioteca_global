import type { Pool, RowDataPacket } from 'mysql2/promise'
import { DEPLOY_BATCH_LEASE_HOLDER_PREFIX, DEPLOY_SWAP_LEASE_KEY } from './BatchIntegrationWindow.js'
import { evaluateDeployDrain, isDrainIntegrationQueueEnabled } from './DeployDrainPolicy.js'
import type { DeployDrainDecision } from './DeployDrainPolicy.js'

/**
 * Nome canônico do evento de chat que registra o motivo de dreno/adiamento do
 * batch (task-p2-1272/2122). Emitido pelo DeployConsumer nos pontos de defer
 * (`action: 'batch_deferred'`) e pelos claims segurados pelo portão de swap
 * (`action: 'claim_held'`). Irmão canônico: `TASK_INTEGRATION_HELD`
 * (subtarefa 1, retenção de integração verified durante a janela do batch).
 */
export const DEPLOY_DRAIN_MODE_EVENT = 'DEPLOY_DRAIN_MODE'

/**
 * Modo de dreno vigente derivado do estado PERSISTIDO (nunca re-derivado do
 * código, padrão da casa):
 * - `swap-window`: lease `global:deploy-swap` vivo nas mãos de um batch
 *   (subtarefa 4) — claims e novos lotes aguardam o finalize;
 * - `integration-queue`: flag `motor.deploy.drain.integrationQueue` ativa com
 *   pedidos pendentes — o lote usa o snapshot da base; verifieds da janela
 *   viram `held`; execuções DEV em voo NÃO seguram o dispatch;
 * - `legacy-drain`: flag desligada/ilegível com pedidos pendentes — espera
 *   histórica de dreno (threshold `deploy_drain_threshold_minutes`);
 * - `off`: nada pendente e nenhuma janela ativa.
 */
export type DeployDrainMode = 'off' | 'legacy-drain' | 'integration-queue' | 'swap-window'

export interface DeploySwapWindowInfo {
  active: boolean
  holder: string | null
  batchId: string | null
  ageSeconds: number | null
  remainingSeconds: number | null
}

export interface DeployDrainInfo {
  mode: DeployDrainMode
  /** Motivo legível do que está segurando/retendo cada coisa AGORA (por modo). */
  reasons: string[]
  integrationQueueFlag: boolean
  pipelineDrainRequired: boolean
  pending: { total: number; blockedByOpenBlock: number; eligible: number }
  legacyDrain: {
    active: boolean
    thresholdMinutes: number
    oldestPendingAgeMinutes: number | null
    oldestRequestId: number | null
    /** false quando a leitura do predicado legado falhou (tratado como inativo). */
    readable: boolean
  }
  swapWindow: DeploySwapWindowInfo
  heldIntegrations: { count: number; oldestAgeSeconds: number | null }
  pipeline: { waitingQueue: number; pendingDev: number; monitorActive: number; blocksUnderCorrection: number }
  deployLock: { readable: boolean; locked: boolean; lockedBy: string | null; ageSeconds: number | null }
}

export interface DeployDiagnostics {
  canStart: boolean
  pendingRequests: number
  reasons: string[]
  drainMode: DeployDrainMode
  /** Integral para reaplicar (fila `motor_held_integrations`, migration 0126). */
  heldIntegrations: number
  drain: DeployDrainInfo
}

interface DeployCountRow extends RowDataPacket {
  pending: number | string
  running: number | string
}

interface ActiveTaskRow extends RowDataPacket {
  task_id: string | null
}

interface FailingTestRow extends RowDataPacket { total: number | string }

interface SwapLeaseRow extends RowDataPacket {
  holder_id: string
  age_seconds: number | string | null
  remaining_seconds: number | string | null
}

interface SnapshotRow extends RowDataPacket {
  held_count: number | string | null
  held_oldest_seconds: number | string | null
  pending_blocked: number | string | null
  waiting_queue: number | string | null
  pending_dev: number | string | null
  monitor_active: number | string | null
  blocks_under_correction: number | string | null
}

interface DeployLockRow extends RowDataPacket {
  locked: number | string
  locked_by: string | null
  age_seconds: number | string | null
}

interface DrainConfigRow extends RowDataPacket { valor: unknown }

const num = (value: unknown): number => Number(value ?? 0)
const numOrNull = (value: unknown): number | null =>
  value == null ? null : Number(value)

/**
 * `motor.deploy.require_pipeline_drained` — default true (mesmo parsing do
 * predicado real em DeployRepository.pipelineDrainRequired; diagnóstico lê a
 * mesma fonte, nunca re-deriva de cache).
 */
async function readPipelineDrainRequired(pool: Pool): Promise<boolean> {
  try {
    const [rows] = await pool.query<DrainConfigRow[]>(
      `SELECT valor FROM motor_configuracoes WHERE chave = 'motor.deploy.require_pipeline_drained' LIMIT 1`,
    )
    const raw = rows[0]?.valor
    if (raw == null) return true
    const text = String(typeof raw === 'object' ? JSON.stringify(raw) : raw).trim().toLowerCase().replace(/^"|"$/g, '')
    return !['false', '0', 'off', 'no'].includes(text)
  } catch {
    return true
  }
}

/**
 * Diagnóstico somente de leitura da fila de deploy.
 *
 * O diagnóstico não executa efeitos. `canStart` indica apenas que não há
 * impedimento persistido para a próxima mensagem de dispatch.
 *
 * task-p2-1272/2122 (observabilidade do dreno com fila de integração): além do
 * shape histórico `{canStart, pendingRequests, reasons}`, reporta `drainMode`
 * (o que está segurando o quê: `off`/`legacy-drain`/`integration-queue`/
 * `swap-window`), contagem de integrações `held` e o detalhamento do "porque"
 * (`drain.reasons`): pedidos pendentes com bloqueio em aberto, locks que ainda
 * se aplicam e janela de swap com dono/idade. Ajuste do motivo `tarefas
 * ativas`: no modo fila de integração execuções DEV em voo NÃO são bloqueio
 * (era o falsos-positivos do cenário 600/601 — canStart:false perpetuado por
 * execuções-monstro em modelos locais); só bloqueiam no `legacy-drain`.
 *
 * Toda consulta nova é fail-safe (tabela ilegível = campo zerado + nota no
 * `drain.reasons`), nunca quebra a rota `/api/motor/deploy-diagnostics`.
 */
export async function getDeployDiagnostics(pool: Pool): Promise<DeployDiagnostics> {
  const [deployRows] = await pool.query<DeployCountRow[]>(
    `SELECT
       SUM(status = 'pending') AS pending,
       SUM(status = 'running') AS running
     FROM deploy_requests`,
  )
  const pendingRequests = Number(deployRows[0]?.pending ?? 0)
  const runningRequests = Number(deployRows[0]?.running ?? 0)

  const [activeRows] = await pool.query<ActiveTaskRow[]>(
    `SELECT DISTINCT COALESCE(t.external_id, CAST(t.id AS CHAR)) AS task_id
       FROM tarefas t
       LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
      WHERE (t.paused_at IS NULL AND f.terminal_status IS NULL AND f.analysis_started_at IS NOT NULL)
         OR EXISTS (
              SELECT 1 FROM subtarefas s
               WHERE s.tarefa_id = t.id
                 AND s.status IN ('running', 'delivered', 'verifying')
            )
      ORDER BY task_id
      LIMIT 10`,
  )

  const reasons: string[] = []
  const [testRows] = await pool.query<FailingTestRow[]>(
    `SELECT COUNT(*) AS total
       FROM test_runs tr
      WHERE tr.id IN (SELECT MAX(latest.id) FROM test_runs latest GROUP BY latest.projeto_id)
        AND tr.status != 'passed'`,
  )
  const failingProjects = Number(testRows[0]?.total ?? 0)

  // ── Estado persistido do dreno (subtarefa 6) ────────────────────────────
  const integrationQueueFlag = await isDrainIntegrationQueueEnabled(pool)
  const pipelineDrainRequired = await readPipelineDrainRequired(pool)
  let legacyDrain: DeployDrainDecision = { active: false, thresholdMinutes: 0, oldestPendingAgeMinutes: null, oldestRequestId: null }
  let legacyDrainReadable = true
  try {
    legacyDrain = await evaluateDeployDrain(pool)
  } catch {
    legacyDrainReadable = false
  }

  let swapWindow: DeploySwapWindowInfo = { active: false, holder: null, batchId: null, ageSeconds: null, remainingSeconds: null }
  let swapReadable = true
  try {
    const [swapRows] = await pool.query<SwapLeaseRow[]>(
      `SELECT holder_id,
              TIMESTAMPDIFF(SECOND, acquired_at, NOW()) AS age_seconds,
              TIMESTAMPDIFF(SECOND, NOW(3), lease_expires_at) AS remaining_seconds
         FROM motor_queue_leadership
        WHERE leadership_key = ?
          AND holder_id LIKE 'deploy-batch:%'
          AND lease_expires_at > NOW(3)
        LIMIT 1`,
      [DEPLOY_SWAP_LEASE_KEY],
    )
    const swap = swapRows[0]
    if (swap) {
      const holder = String(swap.holder_id ?? '')
      swapWindow = {
        active: true,
        holder,
        batchId: holder.startsWith(DEPLOY_BATCH_LEASE_HOLDER_PREFIX)
          ? holder.slice(DEPLOY_BATCH_LEASE_HOLDER_PREFIX.length)
          : holder,
        ageSeconds: numOrNull(swap.age_seconds),
        remainingSeconds: numOrNull(swap.remaining_seconds),
      }
    }
  } catch {
    swapReadable = false
  }

  let snapshot: SnapshotRow | null = null
  let snapshotReadable = true
  try {
    const [snapRows] = await pool.query<SnapshotRow[]>(
      `SELECT
         (SELECT COUNT(*) FROM motor_held_integrations WHERE status = 'held') AS held_count,
         (SELECT TIMESTAMPDIFF(SECOND, MIN(created_at), NOW())
            FROM motor_held_integrations WHERE status = 'held') AS held_oldest_seconds,
         (SELECT COUNT(*) FROM deploy_requests dr
           WHERE dr.status = 'pending'
             AND EXISTS (SELECT 1 FROM bloqueios b
                          WHERE b.tarefa_id = dr.tarefa_id AND b.resolved_at IS NULL)) AS pending_blocked,
         (SELECT COUNT(*) FROM motor_execution_wait_queue q
            LEFT JOIN task_runtime_facts fw ON fw.tarefa_id = q.tarefa_id
           WHERE q.status = 'waiting'
             AND COALESCE(fw.capacity_wait_reason_code, '') NOT IN ('deploy_drain', 'deploy_swap')) AS waiting_queue,
         (SELECT COUNT(*) FROM subtarefas s
            JOIN tarefas t ON t.id = s.tarefa_id
            LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
           WHERE s.status = 'pending' AND t.paused_at IS NULL AND f.terminal_status IS NULL
             AND COALESCE(f.capacity_wait_reason_code, '') NOT IN ('deploy_drain', 'deploy_swap')
             AND NOT EXISTS (SELECT 1 FROM bloqueios b
                              WHERE b.tarefa_id = t.id AND b.resolved_at IS NULL)) AS pending_dev,
         (SELECT COUNT(*) FROM motor_active_executions WHERE phase = 'monitor') AS monitor_active,
         (SELECT COUNT(*) FROM bloqueios b
           WHERE b.resolved_at IS NULL
             AND EXISTS (SELECT 1 FROM motor_active_executions ae
                          WHERE ae.tarefa_id = b.tarefa_id AND ae.phase = 'monitor')) AS blocks_under_correction`,
    )
    snapshot = snapRows[0] ?? null
  } catch {
    snapshotReadable = false
  }

  let deployLock: DeployDrainInfo['deployLock'] = { readable: true, locked: false, lockedBy: null, ageSeconds: null }
  try {
    const [lockRows] = await pool.query<DeployLockRow[]>(
      `SELECT locked, locked_by, TIMESTAMPDIFF(SECOND, locked_at, NOW()) AS age_seconds
         FROM motor_deploy_lock WHERE id = 1 LIMIT 1`,
    )
    const lock = lockRows[0]
    deployLock = {
      readable: true,
      locked: num(lock?.locked ?? 0) === 1,
      lockedBy: lock?.locked_by != null ? String(lock.locked_by) : null,
      ageSeconds: numOrNull(lock?.age_seconds),
    }
  } catch {
    deployLock = { readable: false, locked: false, lockedBy: null, ageSeconds: null }
  }

  const heldCount = snapshotReadable ? num(snapshot?.held_count) : 0
  const heldOldestSeconds = snapshotReadable ? numOrNull(snapshot?.held_oldest_seconds) : null
  const pendingBlocked = snapshotReadable ? num(snapshot?.pending_blocked) : 0
  const waitingQueue = snapshotReadable ? num(snapshot?.waiting_queue) : 0
  const pendingDev = snapshotReadable ? num(snapshot?.pending_dev) : 0
  const monitorActive = snapshotReadable ? num(snapshot?.monitor_active) : 0
  const blocksUnderCorrection = snapshotReadable ? num(snapshot?.blocks_under_correction) : 0
  const pipelineGatesApply = pipelineDrainRequired && pendingRequests > 0

  // Modo derivado exclusivamente do estado persistido (fato, não HEAD).
  let drainMode: DeployDrainMode
  if (swapWindow.active) drainMode = 'swap-window'
  else if (pendingRequests > 0 && integrationQueueFlag) drainMode = 'integration-queue'
  else if (pendingRequests > 0) drainMode = 'legacy-drain'
  else drainMode = 'off'

  // ── Bloqueios reais do dispatch (podem definir canStart) ───────────────
  const blockers: string[] = []
  if (failingProjects > 0) blockers.push(`${failingProjects} projeto(s) com gate de testes vermelho; deploy bloqueado`)
  if (runningRequests > 0) blockers.push(`${runningRequests} deploy(s) em andamento`)
  if (swapWindow.active && pendingRequests > 0) {
    blockers.push(
      `janela de swap ativa (batch ${swapWindow.batchId ?? '?'}; holder ${swapWindow.holder ?? '?'}, ` +
      `${swapWindow.ageSeconds ?? 0}s desde a aquisição, resta ${swapWindow.remainingSeconds ?? 0}s de lease) ` +
      `— dispatch do lote aguarda o finalize`,
    )
  }
  if (pipelineGatesApply && blocksUnderCorrection > 0) {
    blockers.push(`${blocksUnderCorrection} bloqueio(s) em correção pelo monitor — lote adia até a janela livre`)
  }
  if (pipelineGatesApply && monitorActive > 0) {
    blockers.push(`${monitorActive} missão(ões) do monitor ativa(s) — lote adia até a janela livre`)
  }
  const activeTaskIds = activeRows.map(row => String(row.task_id ?? '')).filter(Boolean)
  // Ajuste do motivo 'tarefas ativas' (task-p2-1272/2122): no modo fila de
  // integração execuções em voo são INFORMATIVAS — o batch usa o snapshot da
  // base e workers cortados são retomados pelos reconcilers. Bloqueiam apenas
  // no dreno legado (comportamento histórico preservado como fallback).
  const activeTasksBlock = pendingRequests > 0 && !integrationQueueFlag
  if (activeTaskIds.length > 0 && activeTasksBlock) {
    blockers.push(`tarefas ativas: ${activeTaskIds.join(', ')}`)
  }

  // ── Notas informativas (visíveis, nunca contam como bloqueio) ──────────
  const notes: string[] = []
  if (activeTaskIds.length > 0 && !activeTasksBlock) {
    notes.push(
      pendingRequests > 0 && integrationQueueFlag
        ? `execuções DEV em voo não seguram o lote no modo fila de integração: ${activeTaskIds.join(', ')}`
        : `tarefas ativas: ${activeTaskIds.join(', ')}`,
    )
  }
  if (deployLock.readable && deployLock.locked) {
    notes.push(
      `motor_deploy_lock tomado por ${deployLock.lockedBy ?? '?'} há ${deployLock.ageSeconds ?? 0}s ` +
      `(claims DEV retidos em 'deploy_in_progress' durante a janela do batch)`,
    )
  }
  if (!swapReadable) notes.push('lease de swap ilegível (motor_queue_leadership) — janela tratada como inativa')
  if (!snapshotReadable) notes.push('snapshot de fila/held ilegível — contagens zeradas no diagnóstico')
  if (!deployLock.readable) notes.push('motor_deploy_lock ilegível — lock tratado como livre')

  // ── "Porquê" legível por modo (drain.reasons) ──────────────────────────
  const drainReasons: string[] = []
  switch (drainMode) {
    case 'swap-window':
      drainReasons.push(
        `swap-window: lease ${DEPLOY_SWAP_LEASE_KEY} vivo com ${swapWindow.holder ?? '?'} ` +
        `(idade ${swapWindow.ageSeconds ?? 0}s, resta ${swapWindow.remainingSeconds ?? 0}s) — ` +
        `claims novos e dispatch aguardam o finalize do batch`,
      )
      break
    case 'integration-queue':
      drainReasons.push(
        `integration-queue: ${pendingRequests} pedido(s) pendente(s); claims não são mais segurados ` +
        `pelo dreno — o lote compõe pelo snapshot atual da base e verifieds da janela viram held`,
      )
      break
    case 'legacy-drain':
      if (!legacyDrainReadable) {
        drainReasons.push('predicado de dreno legado ilegível (motor_configuracoes/deploy_requests) — tratado como inativo')
      } else if (legacyDrain.active) {
        drainReasons.push(
          `legacy-drain: pedido ${legacyDrain.oldestRequestId ?? '?'} aguarda ${legacyDrain.oldestPendingAgeMinutes ?? 0}min ` +
          `(threshold ${legacyDrain.thresholdMinutes}min) — dispatch espera o pipeline drenar`,
        )
      } else {
        drainReasons.push(
          `legacy-drain: ${pendingRequests} pedido(s) pendente(s) sem threshold atingido ` +
          `(deploy_drain_threshold_minutes=${legacyDrain.thresholdMinutes})`,
        )
      }
      if (waitingQueue > 0) drainReasons.push(`${waitingQueue} tarefa(s) na fila de execução aguardando dispatch`)
      if (pendingDev > 0) drainReasons.push(`${pendingDev} subtarefa(s) pendente(s) de desenvolvimento no pipeline`)
      break
    case 'off':
      drainReasons.push('off: nenhum pedido pendente e nenhuma janela de swap ativa')
      break
  }
  if (drainMode !== 'off' && pendingBlocked > 0) {
    drainReasons.push(
      `${pendingBlocked} pedido(s) pendente(s) retido(s) por bloqueio em aberto na tarefa ` +
      `(elegíveis para o lote: ${Math.max(0, pendingRequests - pendingBlocked)})`,
    )
  }
  if (heldCount > 0) {
    drainReasons.push(
      `${heldCount} integração(ões) held na fila (mais antiga ${heldOldestSeconds ?? 0}s) — ` +
      `o reconciler aplica na primeira janela livre, já sobre a base nova`,
    )
  }
  if (snapshotReadable && integrationQueueFlag && heldCount === 0 && pendingRequests > 0) {
    drainReasons.push('fila de held vazia — nenhuma integração retida até agora')
  }
  if (blocksUnderCorrection > 0 && drainMode !== 'legacy-drain') {
    drainReasons.push(`${blocksUnderCorrection} bloqueio(s) sob correção do monitor em voo`)
  }
  if (monitorActive > 0 && drainMode !== 'legacy-drain') {
    drainReasons.push(`${monitorActive} missão(ões) do monitor ativa(s) — portão de dreno do lote`)
  }
  if (!pipelineDrainRequired) {
    drainReasons.push('motor.deploy.require_pipeline_drained desligado — gates de pipeline não se aplicam ao lote')
  }
  if (!swapReadable) drainReasons.push('janela de swap ilegível via motor_queue_leadership (fallback: inativa)')
  if (!snapshotReadable) drainReasons.push('contagens de held/pipeline ilegíveis nesta leitura (fallback: zero)')

  reasons.push(...blockers, ...notes)
  if (pendingRequests === 0 && reasons.length === 0) {
    reasons.push('nenhuma solicitação de deploy pendente')
  }

  return {
    canStart: pendingRequests > 0 && blockers.length === 0,
    pendingRequests,
    reasons: reasons.length ? reasons : ['deploy pronto para iniciar'],
    drainMode,
    heldIntegrations: heldCount,
    drain: {
      mode: drainMode,
      reasons: drainReasons,
      integrationQueueFlag,
      pipelineDrainRequired,
      pending: { total: pendingRequests, blockedByOpenBlock: pendingBlocked, eligible: Math.max(0, pendingRequests - pendingBlocked) },
      legacyDrain: {
        active: legacyDrain.active,
        readable: legacyDrainReadable,
        thresholdMinutes: legacyDrain.thresholdMinutes,
        oldestPendingAgeMinutes: legacyDrain.oldestPendingAgeMinutes,
        oldestRequestId: legacyDrain.oldestRequestId,
      },
      swapWindow,
      heldIntegrations: { count: heldCount, oldestAgeSeconds: heldOldestSeconds },
      pipeline: { waitingQueue, pendingDev, monitorActive, blocksUnderCorrection },
      deployLock,
    },
  }
}
