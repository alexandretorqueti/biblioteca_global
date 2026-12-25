/**
 * T10/2 — `ReviewOutcomeReconciler` (§4 V7, §5 de
 * `projects/gerenteagentes/docs/REVISAO-ANALISTA-SUBTAREFAS.md`).
 *
 * Reconciliador de boot + ciclo (default 5 min) que materializa `merged_at` e grava
 * `outcome='survived'|'regressed'` + `outcome_evidence` em `motor_subtask_reviews`
 * (migration 0119, idx_outcome_pending). A decisão dos 5 sinais é delegada às
 * funções PURAS de `./outcomeSignals.ts` (T10/1); este módulo é a única peça com
 * I/O (SQL direto + git), no padrão dos reconciliadores existentes
 * (`FeatureSyncReconciler` GF9 / `AmbienteTesteReconciler` GF17):
 *
 * - flag `MOTOR_REVIEW_OUTCOMES_ENABLED` resolvida ANTES de qualquer SELECT/lease
 *   (desligada = no-op estruturado, zero queries de entidade/claim);
 * - claim NÃO-bloqueante por projeto (`project:<slug>:review-outcome-reconciler`,
 *   TTL 30s, uma tentativa sem retry, release SEMPRE no `finally`);
 * - guarda `inFlight` (ciclo sobreposto = skip estruturado);
 * - barreira de erro: `reconcile()` nunca lança; falha de I/O de qualquer fato
 *   exigido pula a revisão no ciclo (linha intacta para o próximo);
 * - escrita exclusivamente por CAS (`WHERE id=? AND outcome IS NULL` /
 *   `WHERE id=? AND merged_at IS NULL`) — idempotência por construção: linhas já
 *   avaliadas não saem na seleção e não re-emitem o evento;
 * - `outcome_evidence` sempre ≤ 400 BYTES via `renderOutcomeEvidence`
 *   (`utf8Truncate` — regra 2026-12-07: limites de coluna em bytes, nunca slice);
 * - em `regressed`, emite `review_outcome_regressed` (T9, ação calibration_record)
 *   APÓS o CAS vitorioso, best-effort (nunca propaga).
 *
 * Materialização de `merged_at` (nenhum writer existe ainda — T6/T8 pendentes):
 * para linhas 'aprovado' com `merged_at IS NULL`, verifica mecanicamente na branch
 * de integração (repoPath via `deploy_requests.repo_path`/`projeto_motor_config`;
 * branch via `deploy_batches.base_branch` do deploy da tarefa, fallback
 * `branch_trabalho`) se o commit de entrega da subtarefa
 * (`subtarefas.workspace_commit_sha`, ou commit `motor-v3:` achado por
 * `git log <branch> --grep` — padrão `WorkerLauncher.isDeliveredCommittedBase`) é
 * ancestral do tip; sendo, grava o timestamp do committer com CAS
 * `WHERE id=? AND merged_at IS NULL` (nunca sobrescreve).
 */
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import { releaseIntegrationLease, tryAcquireIntegrationLease } from '../features/integration-lease.js'
import {
  DEPLOY_ROLLBACK_WINDOW_HOURS_DEFAULT,
  REWORK_WINDOW_DAYS_DEFAULT,
  evaluateOutcomeSignals,
  renderOutcomeEvidence,
  type BlockerCandidate,
  type DeployRollbackCandidate,
  type GateRegressionJob,
  type GitRevertCommit,
  type OutcomeSignalsResult,
  type ReviewSignalFacts,
  type ReviewSignalKind,
  type ReworkTaskCandidate,
} from './outcomeSignals.js'
import type { ReviewEventInput } from './review-event-emitter.js'

/**
 * task reversao-formalizada-tarefas-deployadas-1, subtarefa 2375/3: reavaliação
 * IMEDIATA dos outcomes quando uma reversão é registrada (`reversoes_registradas`,
 * migration 0144). O caminho de entrada (evento/log estruturado consumido pelo wiring
 * existente OU chamada direta do service após o insert — ver
 * `projects/gerenteagentes/api/reversoes-registrada.service.ts`) entrega apenas os ids;
 * este módulo faz todo o resto: localiza as revisões aprovadas vinculadas à tarefa/
 * subtarefa revertida, roda os sinais IGNORANDO o cutoff de maturidade e grava por CAS.
 */

const execFileAsync = promisify(execFile)

/** Nome da flag governante (§6/seed 0120). */
export const MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG = 'MOTOR_REVIEW_OUTCOMES_ENABLED'
/** Código canônico do evento de regressão (catálogo §6, ação calibration_record). */
export const REVIEW_OUTCOME_REGRESSED_EVENT_CODE = 'review_outcome_regressed'

/** Chave de lease do reconciliador para um projeto (claim não-bloqueante). */
export function reviewOutcomeReconcilerResourceKey(projectSlug: string): string {
  return `project:${projectSlug}:review-outcome-reconciler`
}

const MS_POR_DIA = 86_400_000
const MATURITY_DAYS_DEFAULT = 7
const BATCH_SIZE_DEFAULT = 20
/** Teto de commits `Revert` inspecionados por revisão/ciclo (custo de git limitado). */
const REVERT_SCAN_MAX_COMMITS = 50

function envInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

/** timestamp (Date/string/number do driver) → epoch ms; null = ausente/ilegível. */
function toMs(value: unknown): number | null {
  if (value == null) return null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const t = Date.parse(value)
    return Number.isNaN(t) ? null : t
  }
  return null
}

/** `files_changed` (coluna json): mysql2 devolve array ou string JSON. */
function parseFilesChanged(raw: unknown): string[] {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

// ---------------------------------------------------------------------------
// SQL canônico (shapes verificados nas migrations: 0000/0010/0011/0023/0059/0061/0119)
// ---------------------------------------------------------------------------

/** Candidatos a materialização: aprovados sem merged_at e sem outcome (idx_outcome_pending). */
const SELECT_MATERIALIZACAO_CANDIDATOS =
  `SELECT r.id AS review_id, r.subtarefa_id, r.files_changed, r.created_at AS review_created_at, ` +
  `s.seq, s.tarefa_id, s.finalizada_em, s.workspace_commit_sha, ` +
  `t.projeto_id, COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS task_ref, ` +
  `pc.slug AS project_slug ` +
  `FROM motor_subtask_reviews r ` +
  `JOIN subtarefas s ON s.id = r.subtarefa_id ` +
  `JOIN tarefas t ON t.id = s.tarefa_id ` +
  `JOIN projetos_captados pc ON pc.id = t.projeto_id ` +
  `WHERE r.effective_verdict = 'aprovado' AND r.outcome IS NULL AND r.merged_at IS NULL ` +
  `ORDER BY r.id LIMIT ?`

/** Candidatos maduros: aprovados, sem outcome, com merged_at maduro (param: cutoff). */
const SELECT_OUTCOME_CANDIDATOS =
  `SELECT r.id AS review_id, r.subtarefa_id, r.files_changed, r.merged_at, r.created_at AS review_created_at, ` +
  `s.seq, s.tarefa_id, s.finalizada_em, s.workspace_commit_sha, ` +
  `t.projeto_id, COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS task_ref, ` +
  `pc.slug AS project_slug ` +
  `FROM motor_subtask_reviews r ` +
  `JOIN subtarefas s ON s.id = r.subtarefa_id ` +
  `JOIN tarefas t ON t.id = s.tarefa_id ` +
  `JOIN projetos_captados pc ON pc.id = t.projeto_id ` +
  `WHERE r.effective_verdict = 'aprovado' AND r.outcome IS NULL ` +
  `AND r.merged_at IS NOT NULL AND r.merged_at <= ? ` +
  `ORDER BY r.id LIMIT ?`

/** CAS: materializa merged_at; nunca sobrescreve. */
const UPDATE_MERGED_AT_CAS =
  `UPDATE motor_subtask_reviews SET merged_at = ? WHERE id = ? AND merged_at IS NULL`

/** CAS: grava o outcome; idempotência do reconciliador (linha avaliada não re-escreve/re-emite). */
const UPDATE_OUTCOME_CAS =
  `UPDATE motor_subtask_reviews SET outcome = ?, outcome_evidence = ? WHERE id = ? AND outcome IS NULL`

/** Jobs post_dev falhos de subtarefa SEGUINTE da mesma tarefa (sinal 1; filtros finais são puros). */
const SELECT_GATE_JOBS_SEGUINTES =
  `SELECT j.id, j.phase, j.status, j.created_at, j.result_json, s2.seq AS subtarefa_seq, ` +
  `r2.files_changed AS subsequent_files_changed ` +
  `FROM test_gate_jobs j ` +
  `JOIN subtarefas s2 ON s2.id = j.subtarefa_id ` +
  `LEFT JOIN motor_subtask_reviews r2 ON r2.id = (` +
  `SELECT MAX(r3.id) FROM motor_subtask_reviews r3 WHERE r3.subtarefa_id = s2.id) ` +
  `WHERE j.tarefa_id = ? AND j.phase = 'post_dev' AND j.status = 'failed' AND s2.seq > ? ` +
  `ORDER BY j.id`

/** Deploy azul-verde da tarefa + commit/branch do lote (fonte canônica de repoPath/branch). */
const SELECT_DEPLOY_DA_TAREFA =
  `SELECT dr.id, dr.status, dr.finished_at, dr.requested_commit, dr.batch_id, dr.repo_path, ` +
  `COALESCE(NULLIF(dr.base_branch, ''), b.base_branch) AS base_branch, ` +
  `b.expected_commit AS batch_expected_commit ` +
  `FROM deploy_requests dr ` +
  `LEFT JOIN deploy_batches b ON b.batch_id = dr.batch_id ` +
  `WHERE dr.tarefa_id = ? LIMIT 1`

/** Fallback de repo/branch do projeto (mesmo join de PostDeployVerifier/BATCH_TASKS_SQL). */
const SELECT_REPO_DO_TAREFA =
  `SELECT pmc.repo_path, pmc.branch_trabalho, t.repo_path AS task_repo_path ` +
  `FROM tarefas t ` +
  `LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id ` +
  `WHERE t.id = ? LIMIT 1`

/** Lotes succeeded na MESMA branch/repo entre o anchor e o fim da janela de reversão (sinal 2). */
const SELECT_LOTES_REVERSAO =
  `SELECT rb.batch_id, rb.status, rb.finished_at, rb.expected_commit ` +
  `FROM deploy_batches rb ` +
  `WHERE rb.repo_path = ? AND rb.status = 'succeeded' AND rb.finished_at > ? AND rb.finished_at <= ? ` +
  `AND (? = '' OR rb.batch_id <> ?) ` +
  `ORDER BY rb.finished_at LIMIT 20`

/** Tarefas do mesmo projeto na janela de retrabalho, com files_changed agregado (sinal 4). */
const SELECT_TAREFAS_RETRABALHO =
  `SELECT t2.id AS task_id, t2.created_at, r4.files_changed ` +
  `FROM tarefas t2 ` +
  `LEFT JOIN subtarefas s4 ON s4.tarefa_id = t2.id ` +
  `LEFT JOIN motor_subtask_reviews r4 ON r4.id = (` +
  `SELECT MAX(r5.id) FROM motor_subtask_reviews r5 ` +
  `WHERE r5.subtarefa_id = s4.id AND r5.files_changed IS NOT NULL) ` +
  `WHERE t2.projeto_id = ? AND t2.id <> ? AND t2.created_at > ? AND t2.created_at <= ? ` +
  `ORDER BY t2.id LIMIT 100`

/** Bloqueios da tarefa/subtarefa revisada (sinal 5; filtro temporal é puro). */
const SELECT_BLOQUEIOS =
  `SELECT b.id, b.blocked_at, b.created_at FROM bloqueios b ` +
  `WHERE (b.tarefa_id = ? OR b.subtarefa_id = ?)`

/** Reversões registradas da tarefa (sinal 6; casa a revisão quando subtarefa_id é NULL ou igual ao da linha). */
const SELECT_REVERSOES_DA_TAREFA =
  `SELECT id, subtarefa_id FROM reversoes_registradas WHERE tarefa_id = ? ORDER BY id`

/** Candidatos IMEDIATOS à reavaliação por reversão registrada: aprovados sem outcome,
 * vinculados à tarefa revertida — SEM cutoff de maturidade (o registro formal dispensa
 * amadurecer merged_at; o próprio CAS exclui linhas já avaliadas). Mesma projeção do
 * SELECT_OUTCOME_CANDIDATOS para reaproveitar evaluateOutcome. */
/** Marcador estável para roteamento em testes (mesma convenção dos demais selects). */
const SELECT_REVIEWS_POR_REVERSAO_MARKER = '/* motor:reviews-por-reversao */'

const SELECT_REVIEWS_POR_REVERSAO = `${SELECT_REVIEWS_POR_REVERSAO_MARKER}
  SELECT r.id AS review_id, r.subtarefa_id, r.files_changed, r.merged_at, r.created_at AS review_created_at, ` +
  `s.seq, s.tarefa_id, s.finalizada_em, s.workspace_commit_sha, ` +
  `t.projeto_id, COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)) AS task_ref, ` +
  `pc.slug AS project_slug ` +
  `FROM motor_subtask_reviews r ` +
  `JOIN subtarefas s ON s.id = r.subtarefa_id ` +
  `JOIN tarefas t ON t.id = s.tarefa_id ` +
  `JOIN projetos_captados pc ON pc.id = t.projeto_id ` +
  `WHERE r.effective_verdict = 'aprovado' AND r.outcome IS NULL AND r.merged_at IS NOT NULL ` +
  `AND (s.tarefa_id IN (?) OR s.id IN (?)) ORDER BY r.id LIMIT ?`

// ---------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------

interface CandidateRow extends RowDataPacket {
  review_id: number
  subtarefa_id: number
  files_changed: unknown
  merged_at?: Date | string | number | null
  review_created_at: Date | string | number
  seq: number
  tarefa_id: number
  finalizada_em?: Date | string | number | null
  workspace_commit_sha?: string | null
  projeto_id: number
  task_ref: string
  project_slug: string | null
}

interface GateJobRow extends RowDataPacket {
  id: number
  phase: string
  status: string
  created_at: Date | string
  result_json: unknown
  subtarefa_seq: number
  subsequent_files_changed: unknown
}

interface DeployRow extends RowDataPacket {
  id: number
  status: string
  finished_at: Date | string | null
  requested_commit: string | null
  batch_id: string | null
  repo_path: string | null
  base_branch: string | null
  batch_expected_commit: string | null
}

interface RepoConfigRow extends RowDataPacket {
  repo_path: string | null
  branch_trabalho: string | null
  task_repo_path: string | null
}

interface RollbackBatchRow extends RowDataPacket {
  batch_id: string
  status: string
  finished_at: Date | string
  expected_commit: string
}

interface ReworkRow extends RowDataPacket {
  task_id: number
  created_at: Date | string
  files_changed: unknown
}

interface BlockerRow extends RowDataPacket {
  id: number
  blocked_at: Date | string | null
  created_at: Date | string
}

/** Linha de reversão registrada da tarefa (sinal 6; migration 0144). */
interface ReversaoRegistradaRow extends RowDataPacket {
  id: number
  subtarefa_id: number | null
}

/** Resultado do executor de git: stdout do comando (rejeita em saída não-zero). */
export interface ReviewOutcomeGitResult {
  stdout: string
}

/** Executor de git injetável (stub em testes; default execFile('git', args, {cwd})). */
export type ReviewOutcomeGitExecutor = (args: readonly string[], cwd: string) => Promise<ReviewOutcomeGitResult>

export type ReviewOutcomeEntryStatus =
  | 'merged_at_materializado'
  | 'survived'
  | 'regressed'
  | 'cas_perdido'
  | 'skipped'
  | 'falha'

/** Resultado estruturado da reavaliação imediata por reversão registrada. */
export interface ReviewOutcomeReversalResult {
  enabled: boolean
  /** Motivo canônico do no-op estruturado (zero avaliação de linhas). */
  skipped?: 'flag_desativada' | 'sem_tarefa_resolvida' | 'sem_reversoes_registradas' | 'nenhuma_review_pendente'
  reviews: ReviewOutcomeEntry[]
}

/** Evento de reversão registrada consumido pelo caminho imediato. */
export interface ReversaoRegistradaEvento {
  tarefaId: number
  subtarefaId?: number | null
}

export interface ReviewOutcomeEntry {
  projectSlug: string
  reviewId?: number
  status: ReviewOutcomeEntryStatus
  /** motivo canônico do skip/falha (lease_ativo, repo_indisponivel, fetch_falhou, ...). */
  motivo?: string
  detalhe?: string
  outcome?: 'survived' | 'regressed'
  regressedSignals?: ReviewSignalKind[]
}

export type ReviewOutcomeReconcileResult = {
  enabled: false
  skipped: 'flag_desativada'
  reviews: []
  startedAt: number
  finishedAt: number
} | {
  enabled: true
  reviews: ReviewOutcomeEntry[]
  startedAt: number
  finishedAt: number
}

export interface ReviewOutcomeLogger {
  info?: (msg: string) => void
  warn: (msg: string) => void
}

export interface ReviewOutcomeReconcilerConfig {
  /** Intervalo do ciclo em ms (default: 300_000, como os demais reconciliadores). */
  intervalMs?: number
  /** Dias de maturação do merged_at (default: MOTOR_REVIEW_OUTCOME_MATURITY_DAYS || 7). */
  maturityDays?: number
  /** N dias da janela de retrabalho (default: MOTOR_REVIEW_REWORK_WINDOW_DAYS || 7). */
  reworkWindowDays?: number
  /** X horas da janela de reversão de deploy (default: MOTOR_REVIEW_ROLLBACK_WINDOW_HOURS || 24). */
  rollbackWindowHours?: number
  /** Teto de linhas por seleção/ciclo (default: 20). */
  batchSize?: number
  /** TTL do claim por projeto em ms (default: 30_000, piso do QueueLeadership). */
  claimLeaseTtlMs?: number
  /** Identificador do holder do claim (default: uuid@hostname). */
  instanceId?: string
  /** Resolver de flags (default: createGovernanceFlagResolver(pool); injetável em teste). */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** Relógio (default: Date.now; injetável para testes). */
  now?: () => number
  /** Logger (default: console). */
  logger?: ReviewOutcomeLogger
  /** Executor de git (default: execFile; stub em testes). */
  git?: ReviewOutcomeGitExecutor
  /** Emissor de eventos (default: lazy `emitReviewEvent` de review-event-emitter.js). */
  emit?: (input: ReviewEventInput) => Promise<unknown>
  /** FS alvo case-insensitive para comparação de paths (default: false). */
  caseInsensitive?: boolean
}

const defaultLogger: ReviewOutcomeLogger = {
  warn: (msg: string) => console.warn(msg),
  info: (msg: string) => console.log(msg),
}

function logEvent(logger: ReviewOutcomeLogger, event: Record<string, unknown>): void {
  const line = JSON.stringify(event)
  if (logger.info) logger.info(line)
  else logger.warn(line)
}

const defaultGitExecutor: ReviewOutcomeGitExecutor = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', [...args], { cwd, maxBuffer: 4 * 1024 * 1024 })
  return { stdout }
}

/**
 * `git merge-base --is-ancestor`: saída não-zero CODE 1 é resposta válida
 * ("não é ancestral"), outros erros propagam (fato exigido ilegível → revisão
 * pulada no ciclo, reavaliada no próximo).
 */
async function gitIsAncestor(
  git: ReviewOutcomeGitExecutor, repoPath: string, maybeAncestor: string, ref: string,
): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', maybeAncestor, ref], repoPath)
    return true
  } catch (error) {
    if ((error as { code?: unknown })?.code === 1) return false
    throw error
  }
}

interface TaskFacts {
  repoPath: string | null
  branch: string | null
  deploy: DeployRow | null
}

/**
 * T10/2 — reconciliador de outcomes pós-merge.
 *
 * `reconcile()` nunca lança: erros de SQL, lease, git ou do próprio ciclo viram
 * eventos estruturados (`review_outcome_reconcile_failed`) e entries
 * `falha`/`skipped`. Um ciclo em andamento bloqueia outro na mesma instância
 * (guarda `inFlight`); o claim por projeto serializa entre instâncias.
 */
export class ReviewOutcomeReconciler {
  private timer: NodeJS.Timeout | null = null
  private inFlight = false
  private readonly intervalMs: number
  private readonly maturityDays: number
  private readonly reworkWindowDays: number
  private readonly rollbackWindowHours: number
  private readonly batchSize: number
  private readonly claimLeaseTtlMs: number
  private readonly instanceId: string
  private readonly flagResolver: (key: string) => boolean | Promise<boolean>
  private readonly now: () => number
  private readonly logger: ReviewOutcomeLogger
  private readonly git: ReviewOutcomeGitExecutor
  private readonly emit: ((input: ReviewEventInput) => Promise<unknown>) | null
  private readonly caseInsensitive: boolean

  constructor(
    private readonly pool: Pool,
    private readonly config: ReviewOutcomeReconcilerConfig = {},
  ) {
    this.intervalMs = Math.max(1_000, config.intervalMs ?? 300_000)
    this.maturityDays = Math.max(1, config.maturityDays ?? envInt(process.env.MOTOR_REVIEW_OUTCOME_MATURITY_DAYS, MATURITY_DAYS_DEFAULT))
    this.reworkWindowDays = Math.max(1, config.reworkWindowDays ?? envInt(process.env.MOTOR_REVIEW_REWORK_WINDOW_DAYS, REWORK_WINDOW_DAYS_DEFAULT))
    this.rollbackWindowHours = Math.max(1, config.rollbackWindowHours ?? envInt(process.env.MOTOR_REVIEW_ROLLBACK_WINDOW_HOURS, DEPLOY_ROLLBACK_WINDOW_HOURS_DEFAULT))
    this.batchSize = Math.max(1, config.batchSize ?? BATCH_SIZE_DEFAULT)
    this.claimLeaseTtlMs = Math.max(3_000, config.claimLeaseTtlMs ?? 30_000)
    this.instanceId = config.instanceId ?? `${randomUUID()}@${hostname()}`
    this.flagResolver = config.flagResolver ?? createGovernanceFlagResolver(pool)
    this.now = config.now ?? Date.now
    this.logger = config.logger ?? defaultLogger
    this.git = config.git ?? defaultGitExecutor
    this.emit = config.emit ?? null
    this.caseInsensitive = config.caseInsensitive === true
  }

  /**
   * Uma passagem completa. Nunca lança; retorna o resultado estruturado do
   * ciclo. Chamadas sobrepostas na mesma instância são serializadas pela guarda
   * `inFlight` (skip estruturado).
   */
  async reconcile(): Promise<ReviewOutcomeReconcileResult> {
    const startedAt = this.now()
    if (this.inFlight) {
      logEvent(this.logger, { event: 'review_outcome_reconcile_skipped', reason: 'ciclo_em_andamento' })
      return { enabled: true, reviews: [], startedAt, finishedAt: this.now() }
    }
    this.inFlight = true
    try {
      return await this.reconcileOnce(startedAt)
    } catch (error) {
      // Barreira final: SQL de candidatos ou bug do ciclo não derruba o motor.
      logEvent(this.logger, {
        event: 'review_outcome_reconcile_failed',
        detail: error instanceof Error ? error.message : String(error),
      })
      return { enabled: true, reviews: [], startedAt, finishedAt: this.now() }
    } finally {
      this.inFlight = false
    }
  }

  private async reconcileOnce(startedAt: number): Promise<ReviewOutcomeReconcileResult> {
    // (1) flag ANTES de qualquer SELECT de entidade/lease — desligada = no-op
    // estruturado com zero queries (padrão AmbienteTesteReconciler).
    const enabled = Boolean(await this.flagResolver(MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG))
    if (!enabled) {
      logEvent(this.logger, { event: 'review_outcome_reconcile_skipped', reason: 'flag_desativada' })
      return { enabled: false, skipped: 'flag_desativada', reviews: [], startedAt, finishedAt: this.now() }
    }

    const nowMs = this.now()
    const cutoff = new Date(nowMs - this.maturityDays * MS_POR_DIA)

    // (2) candidatos: materialização (merged_at NULL) e avaliação (merged_at maduro).
    const [materializar] = await this.pool.query<CandidateRow[]>(SELECT_MATERIALIZACAO_CANDIDATOS, [this.batchSize])
    const [maduras] = await this.pool.query<CandidateRow[]>(SELECT_OUTCOME_CANDIDATOS, [cutoff, this.batchSize])

    const factsCache = new Map<number, TaskFacts>()
    const porProjeto = new Map<string, { materializar: CandidateRow[]; maduras: CandidateRow[] }>()
    const reviews: ReviewOutcomeEntry[] = []
    const agrupar = (row: CandidateRow, bucket: 'materializar' | 'maduras') => {
      const projectSlug = String(row.project_slug ?? '').trim()
      if (!projectSlug) {
        logEvent(this.logger, {
          event: 'review_outcome_reconcile_skipped',
          reviewId: Number(row.review_id), reason: 'projeto_invalido',
        })
        reviews.push({ projectSlug: String(row.project_slug ?? ''), reviewId: Number(row.review_id), status: 'skipped', motivo: 'projeto_invalido' })
        return
      }
      let grupo = porProjeto.get(projectSlug)
      if (!grupo) {
        grupo = { materializar: [], maduras: [] }
        porProjeto.set(projectSlug, grupo)
      }
      grupo[bucket].push(row)
    }
    for (const row of materializar) agrupar(row, 'materializar')
    for (const row of maduras) agrupar(row, 'maduras')

    // (3) isolamento por projeto: um projeto nunca impede os demais.
    for (const [projectSlug, grupo] of porProjeto) {
      reviews.push(...(await this.reconcileProject(projectSlug, grupo.materializar, grupo.maduras, factsCache)))
    }

    logEvent(this.logger, {
      event: 'review_outcome_reconcile_completed',
      instanceId: this.instanceId,
      projetos: porProjeto.size,
      materializados: reviews.filter(e => e.status === 'merged_at_materializado').length,
      survived: reviews.filter(e => e.outcome === 'survived').length,
      regressed: reviews.filter(e => e.outcome === 'regressed').length,
      falhas: reviews.filter(e => e.status === 'falha').length,
      durationMs: this.now() - startedAt,
    })
    return { enabled: true, reviews, startedAt, finishedAt: this.now() }
  }

  /** Resolve um projeto: claim não-bloqueante; processa linhas sob claim com release em finally. */
  private async reconcileProject(
    projectSlug: string,
    materializar: CandidateRow[],
    maduras: CandidateRow[],
    factsCache: Map<number, TaskFacts>,
  ): Promise<ReviewOutcomeEntry[]> {
    const leaseKey = reviewOutcomeReconcilerResourceKey(projectSlug)
    let acquired: boolean
    try {
      // Uma tentativa, sem retry: lease vivo de outro ciclo/instância → projeto
      // pulado neste ciclo.
      acquired = await tryAcquireIntegrationLease(this.pool, leaseKey, this.instanceId, this.claimLeaseTtlMs)
    } catch (error) {
      logEvent(this.logger, {
        event: 'review_outcome_reconcile_failed', projectSlug, fase: 'claim',
        detail: error instanceof Error ? error.message : String(error),
      })
      return [{ projectSlug, status: 'falha', motivo: 'claim_falhou', detalhe: error instanceof Error ? error.message : String(error) }]
    }
    if (!acquired) {
      logEvent(this.logger, { event: 'review_outcome_reconcile_skipped', projectSlug, reason: 'lease_ativo' })
      return [{ projectSlug, status: 'skipped', motivo: 'lease_ativo' }]
    }

    const entries: ReviewOutcomeEntry[] = []
    try {
      for (const row of materializar) {
        // Isolamento por linha: throw vira entry `falha`; as demais seguem.
        try {
          entries.push(await this.materializeMergedAt(projectSlug, row, factsCache))
        } catch (error) {
          this.entryFalha(entries, projectSlug, row, 'materializacao', error)
        }
      }
      for (const row of maduras) {
        try {
          entries.push(await this.evaluateOutcome(projectSlug, row, factsCache))
        } catch (error) {
          this.entryFalha(entries, projectSlug, row, 'fetch', error)
        }
      }
      return entries
    } finally {
      // Claim SEMPRE liberado (sucesso, falha ou throw), apenas o próprio hold.
      try {
        await releaseIntegrationLease(this.pool, leaseKey, this.instanceId)
      } catch (error) {
        this.logger.warn(JSON.stringify({
          event: 'review_outcome_reconcile_release_failed', projectSlug,
          detail: error instanceof Error ? error.message : String(error),
        }))
      }
    }
  }

  private entryFalha(
    entries: ReviewOutcomeEntry[], projectSlug: string, row: CandidateRow, fase: string, error: unknown,
  ): void {
    const detail = error instanceof Error ? error.message : String(error)
    logEvent(this.logger, {
      event: 'review_outcome_reconcile_failed', projectSlug,
      reviewId: Number(row.review_id), fase, detail,
    })
    // Fato exigido ilegível → NÃO escreve; linha intacta reavaliada no próximo ciclo.
    entries.push({ projectSlug, reviewId: Number(row.review_id), status: 'falha', motivo: `${fase}_falhou`, detalhe: detail })
  }

  /** Facts do repo/branch/deploy da tarefa (cache por ciclo; falha de SQL propaga → linha pulada). */
  private async loadTaskFacts(taskId: number, factsCache: Map<number, TaskFacts>): Promise<TaskFacts> {
    const cached = factsCache.get(taskId)
    if (cached) return cached
    const [deployRows] = await this.pool.query<DeployRow[]>(SELECT_DEPLOY_DA_TAREFA, [taskId])
    const [repoRows] = await this.pool.query<RepoConfigRow[]>(SELECT_REPO_DO_TAREFA, [taskId])
    const deploy = deployRows[0] ?? null
    const repoCfg = repoRows[0] ?? null
    const facts: TaskFacts = {
      repoPath: (deploy?.repo_path ?? repoCfg?.repo_path ?? repoCfg?.task_repo_path ?? '')?.toString().trim() || null,
      branch: (deploy?.base_branch ?? repoCfg?.branch_trabalho ?? '')?.toString().trim() || null,
      deploy,
    }
    factsCache.set(taskId, facts)
    return facts
  }

  /** Materialização de merged_at para linha aprovada com merged_at NULL (CAS, nunca sobrescreve). */
  private async materializeMergedAt(
    projectSlug: string, row: CandidateRow, factsCache: Map<number, TaskFacts>,
  ): Promise<ReviewOutcomeEntry> {
    const base = { projectSlug, reviewId: Number(row.review_id) }
    const facts = await this.loadTaskFacts(Number(row.tarefa_id), factsCache)
    if (!facts.repoPath || !facts.branch) {
      logEvent(this.logger, { event: 'review_outcome_reconcile_skipped', ...base, reason: 'repo_indisponivel' })
      return { ...base, status: 'skipped', motivo: 'repo_indisponivel' }
    }
    const { repoPath, branch } = facts

    let mergedMs: number | null = null
    const workspaceSha = String(row.workspace_commit_sha ?? '').trim()
    if (workspaceSha) {
      // Commit de entrega da subtarefa é ancestral do tip da branch de integração?
      if (await gitIsAncestor(this.git, repoPath, workspaceSha, branch)) {
        const { stdout } = await this.git(['show', '-s', '--format=%cI', workspaceSha], repoPath)
        mergedMs = toMs(stdout.trim())
      }
    }
    if (mergedMs == null) {
      // Fallback: commit `motor-v3: tarefa …, subtarefa <id>` no histórico da branch
      // (padrão WorkerLauncher.isDeliveredCommittedBase — o log do branch é, por
      // definição, ancestral do tip).
      const { stdout } = await this.git(
        ['log', branch, '--grep', `motor-v3:.*subtarefa ${row.subtarefa_id}`, '--format=%H%x1f%cI%x1f%s', '-n', '20'],
        repoPath,
      )
      const alvo = new RegExp(`^motor-v3:.*subtarefa ${row.subtarefa_id}(?!\\d)`)
      for (const line of stdout.split('\n')) {
        const [sha, comitterDate, subject] = line.split('\x1f')
        if (!sha || !subject) continue
        if (alvo.test(subject.trim())) {
          mergedMs = toMs(comitterDate)
          break
        }
      }
    }

    if (mergedMs == null) {
      logEvent(this.logger, { event: 'review_outcome_reconcile_skipped', ...base, reason: 'entrega_nao_integrada' })
      return { ...base, status: 'skipped', motivo: 'entrega_nao_integrada' }
    }

    const [res] = await this.pool.query<ResultSetHeader>(UPDATE_MERGED_AT_CAS, [new Date(mergedMs), row.review_id])
    if (!res || res.affectedRows !== 1) {
      return { ...base, status: 'cas_perdido', motivo: 'merged_at_ja_escrito' }
    }
    logEvent(this.logger, { event: 'review_outcome_merged_at_materializado', ...base, mergedAt: new Date(mergedMs).toISOString() })
    return { ...base, status: 'merged_at_materializado' }
  }

  /** Coleta dos fatos e avaliação dos 5 sinais para UMA revisão madura. */
  private async evaluateOutcome(
    projectSlug: string, row: CandidateRow, factsCache: Map<number, TaskFacts>,
  ): Promise<ReviewOutcomeEntry> {
    const base = { projectSlug, reviewId: Number(row.review_id) }
    const mergedMs = toMs(row.merged_at)
    if (mergedMs == null) return { ...base, status: 'skipped', motivo: 'merged_at_ilegivel' }

    const facts = await this.loadTaskFacts(Number(row.tarefa_id), factsCache)
    if (!facts.repoPath || !facts.branch) {
      logEvent(this.logger, { event: 'review_outcome_reconcile_skipped', ...base, reason: 'repo_indisponivel' })
      return { ...base, status: 'skipped', motivo: 'repo_indisponivel' }
    }
    const { repoPath, branch, deploy } = facts

    const filesChanged = parseFilesChanged(row.files_changed)
    const baseVerifiedMs = mergedMs ?? toMs(row.finalizada_em) ?? toMs(row.review_created_at)

    // Sinal 1 — gate jobs post_dev de subtarefa seguinte.
    const [gateRows] = await this.pool.query<GateJobRow[]>(SELECT_GATE_JOBS_SEGUINTES, [row.tarefa_id, row.seq])
    const gateJobs: GateRegressionJob[] = gateRows.map(job => ({
      id: Number(job.id),
      subtarefaSeq: Number(job.subtarefa_seq),
      phase: String(job.phase),
      status: String(job.status),
      createdAt: job.created_at,
      resultJson: (job.result_json ?? null) as GateRegressionJob['resultJson'],
      subsequentFilesChanged: parseFilesChanged(job.subsequent_files_changed),
    }))

    // Sinal 2 — deploy da tarefa + lotes de reversão na mesma branch/repo.
    const rollbackCandidates: DeployRollbackCandidate[] = []
    if (deploy) {
      const anchorMs = toMs(deploy.finished_at) ?? mergedMs
      const windowEndMs = anchorMs + this.rollbackWindowHours * 60 * 60 * 1000
      const [batchRows] = await this.pool.query<RollbackBatchRow[]>(SELECT_LOTES_REVERSAO, [
        repoPath, new Date(anchorMs), new Date(windowEndMs), deploy.batch_id ?? '', deploy.batch_id ?? '',
      ])
      const integratedCommit = String(deploy.requested_commit ?? deploy.batch_expected_commit ?? '').trim()
      for (const batch of batchRows) {
        const expected = String(batch.expected_commit ?? '').trim()
        let ancestor = false
        if (integratedCommit && expected && integratedCommit !== expected) {
          // Fato do git resolvido aqui; o detector compara apenas timestamps/booleano.
          ancestor = await gitIsAncestor(this.git, repoPath, expected, integratedCommit)
        }
        rollbackCandidates.push({
          batchId: String(batch.batch_id),
          status: String(batch.status),
          finishedAt: batch.finished_at,
          integratedCommitAncestor: ancestor,
        })
      }
    }

    // Sinal 3 — commits `Revert` da branch de integração tocando files_changed.
    const revertCommits: GitRevertCommit[] = []
    if (filesChanged.length > 0) {
      const { stdout } = await this.git(
        ['log', branch, '--since', new Date(mergedMs).toISOString(), '--grep', 'Revert',
          '--format=%H%x1f%s', '-n', String(REVERT_SCAN_MAX_COMMITS)],
        repoPath,
      )
      for (const line of stdout.split('\n')) {
        const [sha, subject] = line.split('\x1f')
        if (!sha || !subject) continue
        const { stdout: filesOut } = await this.git(
          ['show', '--name-only', '--format=', sha, '--', ...filesChanged],
          repoPath,
        )
        const files = filesOut.split('\n').map(f => f.trim()).filter(f => f !== '')
        revertCommits.push({ sha, subject, files })
      }
    }

    // Sinal 4 — tarefas do mesmo projeto na janela de retrabalho.
    const windowEndMs = mergedMs + this.reworkWindowDays * MS_POR_DIA
    const [reworkRows] = await this.pool.query<ReworkRow[]>(SELECT_TAREFAS_RETRABALHO, [
      row.projeto_id, row.tarefa_id, new Date(mergedMs), new Date(windowEndMs),
    ])
    const reworkByTask = new Map<number, { createdAt: Date | string; files: string[] }>()
    for (const t of reworkRows) {
      const taskId = Number(t.task_id)
      const acc = reworkByTask.get(taskId) ?? { createdAt: t.created_at, files: [] }
      acc.files.push(...parseFilesChanged(t.files_changed))
      reworkByTask.set(taskId, acc)
    }
    const reworkCandidates: ReworkTaskCandidate[] = [...reworkByTask.entries()]
      .map(([taskId, acc]) => ({ taskId, createdAt: acc.createdAt, filesChanged: acc.files }))

    // Sinal 6 — reversões registradas da tarefa (migration 0144; fato formalizado na app).
    const [reversaoRows] = await this.pool.query<ReversaoRegistradaRow[]>(SELECT_REVERSOES_DA_TAREFA, [row.tarefa_id])
    const registeredReversals = reversaoRows.map(rv => ({
      id: Number(rv.id),
      subtarefaId: rv.subtarefa_id === null || rv.subtarefa_id === undefined ? null : Number(rv.subtarefa_id),
    }))

    // Sinal 5 — bloqueios da tarefa/subtarefa.
    const [blockerRows] = await this.pool.query<BlockerRow[]>(SELECT_BLOQUEIOS, [row.tarefa_id, row.subtarefa_id])
    const blockers: BlockerCandidate[] = blockerRows.map(b => ({
      id: Number(b.id),
      blockedAt: b.blocked_at ?? null,
      createdAt: b.created_at,
    }))

    const signalFacts: ReviewSignalFacts = {
      reviewedFilesChanged: filesChanged,
      reviewedSubtaskSeq: Number(row.seq),
      mergedAt: row.merged_at as Date | string,
      baseVerifiedAt: (baseVerifiedMs ?? mergedMs) as number,
      gateJobs,
      deployRequestId: deploy?.id ?? null,
      deployStatus: deploy?.status ?? null,
      deployFinishedAt: deploy?.finished_at ?? null,
      rollbackCandidates,
      revertCommits,
      reworkCandidates,
      blockers,
      reviewedSubtaskId: Number(row.subtarefa_id),
      registeredReversals,
      rollbackWindowHours: this.rollbackWindowHours,
      reworkWindowDays: this.reworkWindowDays,
      caseInsensitive: this.caseInsensitive,
    }
    const result = evaluateOutcomeSignals(signalFacts)
    const evidence = renderOutcomeEvidence(result.evidence)

    // CAS = idempotência: linha já avaliada não re-escreve e não re-emite.
    const [res] = await this.pool.query<ResultSetHeader>(UPDATE_OUTCOME_CAS, [result.outcome, evidence, row.review_id])
    if (!res || res.affectedRows !== 1) {
      return { ...base, status: 'cas_perdido', motivo: 'outcome_ja_escrito' }
    }

    if (result.outcome === 'regressed') {
      await this.emitRegressedBestEffort(row, result, evidence)
    }
    logEvent(this.logger, {
      event: 'review_outcome_registrado', ...base,
      outcome: result.outcome, sinais: result.regressedSignals,
    })
    return {
      ...base,
      status: result.outcome,
      outcome: result.outcome,
      regressedSignals: result.regressedSignals,
    }
  }

  /**
   * Emissão best-effort do `review_outcome_regressed` (T9, ação calibration_record)
   * APÓS o CAS vitorioso. `emitReviewEvent` nunca lança por contrato (D2); ainda
   * assim o try/catch protege o ciclo contra qualquer surpresa do import lazy.
   */
  private async emitRegressedBestEffort(
    row: CandidateRow, result: OutcomeSignalsResult, evidence: string,
  ): Promise<void> {
    try {
      const emit = this.emit ?? (await import('./review-event-emitter.js')).emitReviewEvent
      await emit({
        eventCode: REVIEW_OUTCOME_REGRESSED_EVENT_CODE,
        taskId: String(row.task_ref ?? '') || null,
        subtaskId: Number(row.subtarefa_id),
        generation: 1,
        payload: {
          reviewId: Number(row.review_id),
          outcome: result.outcome,
          regressedSignals: result.regressedSignals,
          evidence,
          mergedAt: row.merged_at instanceof Date ? row.merged_at.toISOString() : row.merged_at ?? null,
        },
        deps: {
          pool: this.pool as unknown as ReviewEventInput['deps']['pool'],
          flagResolver: async (key: string) => Boolean(await this.flagResolver(key)),
          logger: {
            info: (msg: string) => this.logger.info?.(`[review-outcome] ${msg}`),
            warn: (msg: string) => this.logger.warn(`[review-outcome] ${msg}`),
          },
        },
      })
    } catch (error) {
      logEvent(this.logger, {
        event: 'review_outcome_emit_failed',
        reviewId: Number(row.review_id),
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * task reversao-formalizada-tarefas-deployadas-1, subtarefa 2375/3 — caminho de
   * REAVALIAÇÃO IMEDIATA disparado quando uma reversão é registrada. Recebe os ids do
   * evento/log estruturado ou da chamada direta do service após o insert;
   * `reconcile()` nunca lança e a flag governante tem a mesma semântica do ciclo
   * periódico (desligada = no-op com zero queries).
   *
   * Diferença central vs. o ciclo: IGNORA o cutoff de maturidade — as revisões
   * aprovadas vinculadas à tarefa/subtarefa revertida saem na seleção mesmo com
   * merged_at recente e são avaliadas na MESMA passada (escrita exclusivamente por CAS
   * `WHERE outcome IS NULL`; linha já avaliada não re-escreve nem re-emite evento).
   */
  async reconcileRegisteredReversal(evento: ReversaoRegistradaEvento): Promise<ReviewOutcomeReversalResult> {
    const startedAt = this.now()
    try {
      const enabled = Boolean(await this.flagResolver(MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG))
      if (!enabled) {
        logEvent(this.logger, { event: 'review_outcome_reversal_skipped', reason: 'flag_desativada' })
        return { enabled: false, skipped: 'flag_desativada', reviews: [] }
      }
      const tarefaId = Number(evento?.tarefaId)
      if (!Number.isInteger(tarefaId) || tarefaId <= 0) {
        logEvent(this.logger, { event: 'review_outcome_reversal_skipped', reason: 'sem_tarefa_resolvida' })
        return { enabled: true, skipped: 'sem_tarefa_resolvida', reviews: [] }
      }

      // A reversão registrada é a fonte determinística do fato (sinal 6); sem linhas
      // novas na tabela não há o que reavaliar imediatamente.
      const [reversoes] = await this.pool.query<ReversaoRegistradaRow[]>(SELECT_REVERSOES_DA_TAREFA, [tarefaId])
      if (reversoes.length === 0) {
        logEvent(this.logger, { event: 'review_outcome_reversal_skipped', reason: 'sem_reversoes_registradas', tarefaId })
        return { enabled: true, skipped: 'sem_reversoes_registradas', reviews: [] }
      }

      // Revisões aprovadas pendentes da tarefa revertida — SEM cutoff de maturidade.
      const subtarefasIds = Number.isInteger(Number(evento.subtarefaId)) && Number(evento.subtarefaId)! > 0
        ? [Number(evento.subtarefaId)]
        : []
      const [rows] = await this.pool.query<CandidateRow[]>(SELECT_REVIEWS_POR_REVERSAO,
        [tarefaId, subtarefasIds.length > 0 ? subtarefasIds : [-1], this.batchSize])
      if (rows.length === 0) {
        logEvent(this.logger, { event: 'review_outcome_reversal_skipped', reason: 'nenhuma_review_pendente', tarefaId })
        return { enabled: true, skipped: 'nenhuma_review_pendente', reviews: [] }
      }

      // Mesma estrutura do ciclo periódico: agrupamento por projeto + isolamento.
      const factsCache = new Map<number, TaskFacts>()
      const porProjeto = new Map<string, CandidateRow[]>()
      const reviews: ReviewOutcomeEntry[] = []
      for (const row of rows) {
        const projectSlug = String(row.project_slug ?? '').trim()
        if (!projectSlug) {
          logEvent(this.logger, {
            event: 'review_outcome_reconcile_skipped', reviewId: Number(row.review_id), reason: 'projeto_invalido',
          })
          reviews.push({ projectSlug: '', reviewId: Number(row.review_id), status: 'skipped', motivo: 'projeto_invalido' })
          continue
        }
        let grupo = porProjeto.get(projectSlug)
        if (!grupo) {
          grupo = []
          porProjeto.set(projectSlug, grupo)
        }
        grupo.push(row)
      }

      for (const [projectSlug, candidatas] of porProjeto) {
        // Isolamento por projeto: um projeto nunca impede os demais; falha de claim é
        // entry estruturada e as demais tentam (fail-open das demais varreduras).
        reviews.push(...(await this.reconcileProjectImmediateReversal(projectSlug, candidatas, factsCache)))
      }

      logEvent(this.logger, {
        event: 'review_outcome_reversal_completed', tarefaId,
        instanceId: this.instanceId,
        projetos: porProjeto.size,
        survived: reviews.filter(e => e.outcome === 'survived').length,
        regressed: reviews.filter(e => e.outcome === 'regressed').length,
        falhas: reviews.filter(e => e.status === 'falha').length,
        durationMs: this.now() - startedAt,
      })
      return { enabled: true, reviews }
    } catch (error) {
      // Barreira final idêntica ao reconcile(): SQL/git/bug não derrubam o chamador.
      logEvent(this.logger, {
        event: 'review_outcome_reversal_failed', tarefaId: Number(evento?.tarefaId),
        detail: error instanceof Error ? error.message : String(error),
      })
      return { enabled: true, skipped: 'sem_tarefa_resolvida', reviews: [] }
    }
  }

  /** Reavaliação imediata sob claim por projeto; release SEMPRE no finally. */
  private async reconcileProjectImmediateReversal(
    projectSlug: string,
    candidatas: CandidateRow[],
    factsCache: Map<number, TaskFacts>,
  ): Promise<ReviewOutcomeEntry[]> {
    const leaseKey = reviewOutcomeReconcilerResourceKey(projectSlug)
    let acquired: boolean
    try {
      acquired = await tryAcquireIntegrationLease(this.pool, leaseKey, this.instanceId, this.claimLeaseTtlMs)
    } catch (error) {
      logEvent(this.logger, {
        event: 'review_outcome_reconcile_failed', projectSlug, fase: 'claim',
        detail: error instanceof Error ? error.message : String(error),
      })
      return [{ projectSlug, status: 'falha', motivo: 'claim_falhou', detalhe: error instanceof Error ? error.message : String(error) }]
    }
    if (!acquired) {
      // Não-bloqueante: o ciclo periódico reavalia as linhas quando o lease liberar.
      logEvent(this.logger, { event: 'review_outcome_reconcile_skipped', projectSlug, reason: 'lease_ativo' })
      return [{ projectSlug, status: 'skipped', motivo: 'lease_ativo' }]
    }

    const entries: ReviewOutcomeEntry[] = []
    try {
      for (const row of candidatas) {
        try {
          entries.push(await this.evaluateOutcome(projectSlug, row, factsCache))
        } catch (error) {
          this.entryFalha(entries, projectSlug, row, 'fetch', error)
        }
      }
      return entries
    } finally {
      try {
        await releaseIntegrationLease(this.pool, leaseKey, this.instanceId)
      } catch (error) {
        this.logger.warn(JSON.stringify({
          event: 'review_outcome_reconcile_release_failed', projectSlug,
          detail: error instanceof Error ? error.message : String(error),
        }))
      }
    }
  }

  /** Agenda o ciclo periódico; idempotente (nunca duplica timer). */
  start(): void {
    if (this.timer) return
    // `reconcile` carrega a barreira de erro; o void explícito evita unhandled rejection.
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
  }

  /** Cancela o ciclo; idempotente (stop() nunca lança). */
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
