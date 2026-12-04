import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import type { FsLike } from './ProjectSetupGate.js'
import { reconcileSetupCompletion, SETUP_TASK_PREFIX, type SetupReconciliationResult } from './SetupCompletionConsumer.js'

/**
 * Tarefa 1202 (subtarefa 1) — Visibilidade de setup BLOQUEADO (incidente
 * 2026-12-03, projeto marketingglobal / tarefa 1181 / bloqueio 3631).
 *
 * A missão de setup (`tarefas.external_id = 'setup-' + slug`) pode ficar
 * horas bloqueada aguardando intervenção humana (`bloqueios.resolved_at IS
 * NULL`, ex.: `subtask_terminal_failure`) enquanto `projetos_captados.
 * setup_status` permanece 'queued'/'running' — a tela Projetos não mostra o
 * motivo nem a tarefa vinculada, e o projeto parece "andando" para sempre.
 *
 * Este reconciliador espelha a realidade do fluxo em `projetos_captados`:
 * - (a) missão com bloqueio em aberto OU falha terminal pendente (facts
 *   `terminal_status='failed'` sem resolução humana — resolution/enqueue
 *   limpam/reescrevem o fato) → `setup_status='blocked'` (valor já aceito
 *   pelo enum da migration 0093) com `setup_error` resumindo motivo, id do
 *   bloqueio e referência da tarefa vinculada (`setup-<slug>` + id numérico),
 *   e merge em `setup_evidence.bloqueado` = {blockId, tarefaId,
 *   tarefaExternalId, motivo, desde} SEM perder a evidência de verificação;
 * - (b) projeto 'blocked' sem bloqueio aberto nem falha pendente → restaura
 *   automaticamente ao estado real da missão: completed →
 *   `reconcileSetupCompletion` (verified/failed, MESMA função canônica);
 *   execução dev ativa → 'running'; missão viva sem execução → 'queued';
 *   missão cancelada → 'failed' com razão explícita; `setup_error` limpo na
 *   restauração;
 * - (c) projeto 'queued' com execução dev ativa da missão → 'running'
 *   (visibilidade de progresso — hoje o projeto fica 'queued' eternamente).
 *
 * Todo UPDATE é condicional pelo estado lido (`WHERE slug = ? AND
 * setup_status = <lido>`): redelivery/reexecução é no-op (idempotente).
 * `setup_evidence.statusSince` é atualizado em TODA transição (base do
 * alerta de estagnação — subtarefa 3).
 *
 * Isolamento (padrão GF8): `reconcileSetupBlockedVisibility` nunca lança —
 * falhas são logadas e a próxima passagem do sweeper tenta de novo; falha de
 * um projeto não interrompe os demais.
 */

/** Teto do `setup_error` (mesmo padrão de `gerenteagentes.service.ts`). */
const SETUP_ERROR_MAX_CHARS = 2000
/** Teto do excerpt do bloqueio dentro do resumo (o restante é fixo). */
const BLOCK_EXCERPT_MAX_CHARS = 400
/** Teto do block_reason dentro do resumo. */
const BLOCK_REASON_MAX_CHARS = 200

export interface SetupBlockedVisibilityOptions {
  /** Quem disparou a passagem (auditoria/logs): boot sweep, timer, teste. */
  origin?: string
  taskEvents?: TaskEventSink
  /** fs injetável para testes (padrão: node:fs/promises via ProjectSetupGate). */
  fs?: FsLike
  /** relógio injetável (statusSince/`desde` determinísticos em testes). */
  now?: () => Date
}

export interface SetupBlockedVisibilitySummary {
  /** slugs que passaram para 'blocked' nesta passagem */
  blocked: string[]
  /** restaurações de 'blocked' para o estado real da missão */
  restored: Array<{ slug: string; to: 'queued' | 'running' | 'verified' | 'failed' | 'skipped' }>
  /** projetos 'queued' que ganharam visibilidade de progresso ('running') */
  progress: string[]
  /** falhas isoladas (log + segue — padrão GF8); nunca propagam */
  errors: string[]
}

interface VisibilityRow extends RowDataPacket {
  slug: string
  setup_status: string
  setup_evidence: unknown
  task_id: number | string
  task_external_id: string
  terminal_status: string | null
  blocker_id: number | string | null
  block_reason: string | null
  block_excerpt: string | null
  blocker_created_at: Date | string | null
  has_active_execution: number | string | boolean
}

/** Seleção canônica de candidatos (uma passada; sem JOIN multiplicador). */
export const SETUP_BLOCKED_VISIBILITY_SELECT = `
  SELECT pc.slug, pc.setup_status, pc.setup_evidence,
         t.id AS task_id, t.external_id AS task_external_id,
         f.terminal_status,
         b.id AS blocker_id, b.block_reason, b.block_excerpt, b.created_at AS blocker_created_at,
         (EXISTS(SELECT 1 FROM subtarefas act
                  WHERE act.tarefa_id = t.id AND act.status IN ('running', 'delivered', 'verifying'))
           OR EXISTS(SELECT 1 FROM motor_active_executions mae
                  WHERE mae.tarefa_id = t.id AND mae.expires_at > NOW())) AS has_active_execution
    FROM projetos_captados pc
   INNER JOIN tarefas t ON t.external_id = CONCAT('${SETUP_TASK_PREFIX}', pc.slug)
    LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
    LEFT JOIN bloqueios b ON b.id = (SELECT MAX(b2.id) FROM bloqueios b2
                                      WHERE b2.tarefa_id = t.id AND b2.resolved_at IS NULL)
   WHERE pc.setup_status IN ('pending', 'queued', 'running', 'blocked')
   ORDER BY t.id
`

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** Converte o valor lido da coluna JSON em objeto plain (ou null). */
function parseEvidenceObject(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
    } catch {
      return null
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
}

/**
 * Monta o `setup_error` do bloqueio: tipo/block_reason, id do bloqueio,
 * excerpt truncado e referência da tarefa vinculada (external_id + id
 * numérico). Teto {@link SETUP_ERROR_MAX_CHARS} (padrão do API).
 */
export function buildBlockedSetupError(row: {
  taskExternalId: string
  taskId: number
  blockerId: number | null
  blockReason: string | null
  blockExcerpt: string | null
}): string {
  const taskRef = `missao de setup '${row.taskExternalId}' (tarefa ${row.taskId})`
  if (row.blockerId != null) {
    const reason = row.blockReason ? truncate(String(row.blockReason), BLOCK_REASON_MAX_CHARS) : 'bloqueio sem motivo registrado'
    const excerpt = row.blockExcerpt ? ` — ${truncate(String(row.blockExcerpt).trim(), BLOCK_EXCERPT_MAX_CHARS)}` : ''
    return truncate(
      `Setup bloqueado: ${taskRef} aguardando intervencao humana — bloqueio #${row.blockerId} (${reason})${excerpt}`,
      SETUP_ERROR_MAX_CHARS,
    )
  }
  return truncate(
    `Setup bloqueado: ${taskRef} com falha terminal da missao pendente de resolucao humana (terminal_status=failed)`,
    SETUP_ERROR_MAX_CHARS,
  )
}

/**
 * Read-modify-write de `setup_evidence`: adiciona/substitui apenas a chave
 * `bloqueado` e atualiza `statusSince`; NUNCA descarta a evidência de
 * verificação já presente (smoke_test/checklist/artifacts).
 */
export function mergeBlockedEvidence(
  existing: unknown,
  bloqueado: Record<string, unknown> | null,
  statusSince: string,
): string {
  const base = parseEvidenceObject(existing) ?? {}
  const next: Record<string, unknown> = { ...base, statusSince }
  if (bloqueado === null) {
    delete next.bloqueado
  } else {
    next.bloqueado = bloqueado
  }
  return JSON.stringify(next)
}

function toNumberOrNull(value: unknown): number | null {
  if (value == null) return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/**
 * Uma passada de reconciliação de visibilidade. Nunca lança (barreira GF8):
 * erros de consulta viram `summary.errors` com log; erros por projeto são
 * logados e o loop segue para o próximo candidato.
 */
export async function reconcileSetupBlockedVisibility(
  pool: Pool,
  options: SetupBlockedVisibilityOptions = {},
): Promise<SetupBlockedVisibilitySummary> {
  const origin = options.origin ?? 'setup_blocked_visibility'
  const nowIso = (options.now ?? (() => new Date()))().toISOString()
  const summary: SetupBlockedVisibilitySummary = { blocked: [], restored: [], progress: [], errors: [] }

  let rows: VisibilityRow[]
  try {
    ;[rows] = await pool.query<VisibilityRow[]>(SETUP_BLOCKED_VISIBILITY_SELECT)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[SetupBlockedVisibility] falha na varredura (origin=${origin}):`, message)
    summary.errors.push(message)
    return summary
  }

  for (const row of rows) {
    const slug = String(row.slug ?? '')
    if (!slug) continue
    try {
      await reconcileProjectVisibility(pool, row, slug, origin, nowIso, summary, options)
    } catch (error) {
      // Isolamento por projeto (padrão GF8): um candidato problemático não
      // interrompe a passada nem derruba o loop do sweeper.
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[SetupBlockedVisibility] falha isolada slug=${slug}:`, message)
      summary.errors.push(`${slug}: ${message}`)
    }
  }

  if (summary.blocked.length > 0 || summary.restored.length > 0 || summary.progress.length > 0) {
    console.warn(
      `[SetupBlockedVisibility] origin=${origin} blocked=[${summary.blocked.join(',')}] ` +
      `restored=[${summary.restored.map(r => `${r.slug}->${r.to}`).join(',')}] ` +
      `progress=[${summary.progress.join(',')}]`,
    )
  }
  return summary
}

async function reconcileProjectVisibility(
  pool: Pool,
  row: VisibilityRow,
  slug: string,
  origin: string,
  nowIso: string,
  summary: SetupBlockedVisibilitySummary,
  options: SetupBlockedVisibilityOptions,
): Promise<void> {
  const status = String(row.setup_status ?? '')
  const taskId = Number(row.task_id)
  const taskExternalId = String(row.task_external_id ?? `${SETUP_TASK_PREFIX}${slug}`)
  const terminal = row.terminal_status == null ? null : String(row.terminal_status).toLowerCase()
  const blockerId = toNumberOrNull(row.blocker_id)
  const hasActiveExecution = Boolean(Number(row.has_active_execution) || row.has_active_execution === true)
  const evidence = parseEvidenceObject(row.setup_evidence)
  const bloqueado = evidence?.bloqueado as Record<string, unknown> | undefined

  // (a) Bloqueio em aberto OU falha terminal pendente → 'blocked' com motivo.
  const blockedByBlocker = blockerId != null
  const blockedByTerminalFailure = terminal === 'failed'
  if (blockedByBlocker || blockedByTerminalFailure) {
    if (status === 'blocked') {
      // Já refletido: no-op quando o registro de bloqueio é o mesmo
      // (idempotência — rodar 2x = mesmo resultado).
      const recordedBlockId = bloqueado?.blockId == null ? null : Number(bloqueado.blockId)
      const recordedMotivo = String(bloqueado?.motivo ?? '')
      const sameBlocker = blockedByBlocker
        ? recordedBlockId === blockerId
        : recordedMotivo === 'terminal_failure'
      if (sameBlocker) return
    }
    if (!['pending', 'queued', 'running', 'blocked'].includes(status)) return
    const motivo = blockedByBlocker
      ? truncate(String(row.block_reason ?? 'bloqueio sem motivo registrado'), BLOCK_REASON_MAX_CHARS)
      : 'terminal_failure'
    const desde = bloqueado?.desde ?? (row.blocker_created_at
      ? new Date(row.blocker_created_at).toISOString()
      : nowIso)
    const setupError = buildBlockedSetupError({
      taskExternalId,
      taskId,
      blockerId: blockedByBlocker ? blockerId : null,
      blockReason: blockedByBlocker ? row.block_reason ?? null : null,
      blockExcerpt: blockedByBlocker ? row.block_excerpt ?? null : null,
    })
    const evidenceJson = mergeBlockedEvidence(
      row.setup_evidence,
      {
        blockId: blockedByBlocker ? blockerId : null,
        tarefaId: taskId,
        tarefaExternalId: taskExternalId,
        motivo,
        desde,
      },
      nowIso,
    )
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE projetos_captados
          SET setup_status='blocked', setup_error=?, setup_evidence=?, updated_at=NOW()
        WHERE slug=? AND setup_status=?`,
      [setupError, evidenceJson, slug, status],
    )
    if (Number(res?.affectedRows ?? 0) === 1) {
      summary.blocked.push(slug)
      console.warn(
        `[SetupBlockedVisibility] slug=${slug} → blocked (${motivo}) tarefa=${taskExternalId}#${taskId} origin=${origin}`,
      )
    }
    return
  }

  // (b) Projeto 'blocked' sem bloqueio aberto nem falha pendente → restaurar
  // automaticamente ao estado real da missão, sem SQL direto em tabelas de
  // estado do motor.
  if (status === 'blocked') {
    if (terminal === 'completed') {
      // Mesma função canônica do consumidor/sweeper — converge para
      // verified/failed conforme evidência + artefatos.
      const result: SetupReconciliationResult = await reconcileSetupCompletion(pool, slug, {
        origin: `${origin}:restore_completed`,
        taskEvents: options.taskEvents,
        fs: options.fs,
      })
      summary.restored.push({
        slug,
        to: result.outcome === 'verified' || result.outcome === 'failed' ? result.outcome : 'skipped',
      })
      return
    }
    if (terminal === 'cancelled') {
      const [res] = await pool.query<ResultSetHeader>(
        `UPDATE projetos_captados
            SET setup_status='failed', setup_error=?, setup_evidence=?, updated_at=NOW()
          WHERE slug=? AND setup_status='blocked'`,
        [
          truncate(`Setup bloqueado revertido para 'failed': missao de setup '${taskExternalId}' (tarefa ${taskId}) foi cancelada`, SETUP_ERROR_MAX_CHARS),
          mergeBlockedEvidence(row.setup_evidence, null, nowIso),
          slug,
        ],
      )
      if (Number(res?.affectedRows ?? 0) === 1) summary.restored.push({ slug, to: 'failed' })
      return
    }
    const to = hasActiveExecution ? 'running' : 'queued'
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE projetos_captados
          SET setup_status=?, setup_error=NULL, setup_evidence=?, updated_at=NOW()
        WHERE slug=? AND setup_status='blocked'`,
      [to, mergeBlockedEvidence(row.setup_evidence, null, nowIso), slug],
    )
    if (Number(res?.affectedRows ?? 0) === 1) summary.restored.push({ slug, to })
    return
  }

  // (c) 'queued' com execução dev ativa da missão → 'running'.
  if (status === 'queued' && hasActiveExecution) {
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE projetos_captados
          SET setup_status='running', setup_evidence=?, updated_at=NOW()
        WHERE slug=? AND setup_status='queued'`,
      [mergeBlockedEvidence(row.setup_evidence, null, nowIso), slug],
    )
    if (Number(res?.affectedRows ?? 0) === 1) {
      summary.progress.push(slug)
      console.warn(`[SetupBlockedVisibility] slug=${slug} queued → running (execucao dev ativa) origin=${origin}`)
    }
  }
}
