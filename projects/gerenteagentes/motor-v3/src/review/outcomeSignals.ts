/**
 * V7 — Sinais determinísticos de outcome pós-merge (`REVISAO-ANALISTA-SUBTAREFAS.md` §4 V7).
 *
 * Contrato: módulo PURO (zero I/O — sem mysql2/pool, sem child_process/git, sem rede,
 * sem `Date.now`/`new Date()` sem argumento). Todo dado de fato (linhas de
 * `test_gate_jobs`, fatos de deploy, commits de revert varridos na branch de integração,
 * tarefas candidatas a retrabalho, bloqueios) e todo timestamp de referência entram por
 * parâmetro. O `ReviewOutcomeReconciler` (T10/2) é a única peça com I/O: ele coleta os
 * fatos, chama os 5 detectores e grava `outcome`/`outcome_evidence` em
 * `motor_subtask_reviews` (§5, migration 0119).
 *
 * Os 5 sinais (todos determinísticos, join de banco/metadado git — zero IA):
 * 1. `detectGateRegression` — job `test_gate_jobs` fase `post_dev` de subtarefa SEGUINTE
 *    da mesma tarefa (seq > revisada, `created_at > merged_at`) falhando em código não
 *    tocado por ela: `newFailures[].sourceFile` ∈ files_changed revisado ∉ files_changed
 *    da subtarefa seguinte (`result_json` no formato `TestRunResult` de
 *    `src/testing/TestGateService.ts`).
 * 2. `detectDeployFailure` — `deploy_requests` da tarefa com status `failed`, OU deploy de
 *    reversão (`deploy_batches` `succeeded` posterior ao deploy da tarefa cujo
 *    `expected_commit` é ancestral do commit integrado — fato do git resolvido pelo
 *    reconciliador e entregue pronto; aqui só se comparam timestamps/booleanos) em até
 *    `rollbackWindowHours` horas.
 * 3. `detectGitRevert` — commits `Revert…` da branch de integração tocando arquivo do
 *    `files_changed` salvo na revisão.
 * 4. `detectReworkTask` — tarefa do mesmo projeto criada em até `reworkWindowDays` dias
 *    (default 7) após o merge, cuja lista de arquivos alterados INTERSECTA o
 *    `files_changed` revisado.
 * 5. `detectLaterBlocker` — bloqueio da tarefa/subtarefa com
 *    `COALESCE(blocked_at, created_at) > baseVerifiedAt` (= `merged_at ?? finalizada_em ??
 *    review.created_at`, resolvido pelo reconciliador e passado por parâmetro).
 *
 * Normalização de paths (comparação dos conjuntos): trim + separador posix `/`;
 * caixa preservada exatamente como no diff — só há lowercase quando o FS alvo é
 * case-insensitive (`caseInsensitive: true`).
 *
 * Evidências: `SignalEvidence` com ids estruturados por tipo de sinal; a serialização
 * para a coluna `outcome_evidence` varchar(400) usa `truncateResultadoUtf8`
 * (`src/shared/utf8Truncate.ts` — limite em BYTES, nunca `slice`).
 */

import { truncateResultadoUtf8 } from '../shared/utf8Truncate.js'

// ---------------------------------------------------------------------------
// Tipos compartilhados com o ReviewOutcomeReconciler
// ---------------------------------------------------------------------------

/** Timestamp aceito pelos sinais: o driver MySQL devolve `Date` ou string; testes usam `Date`. */
export type SignalTime = Date | string | number

/** Um dos 5 sinais de §4 V7. */
export type ReviewSignalKind = 'gate' | 'deploy' | 'revert' | 'rework' | 'blocker'

/** Evidências estruturadas por tipo de sinal (ids que provam o hit). */
export interface SignalEvidence {
  /** ids de `test_gate_jobs` (sinal 1). */
  gateJobIds?: number[]
  /** ids de `deploy_requests` e/os `batch_id` de `deploy_batches` de reversão (sinal 2), normalizados em string. */
  deployIds?: string[]
  /** shas de commits de revert na branch de integração (sinal 3). */
  revertCommits?: string[]
  /** ids de tarefas de retrabalho (sinal 4). */
  reworkTaskIds?: number[]
  /** ids de `bloqueios` posteriores ao verified (sinal 5). */
  blockerIds?: number[]
}

/** Resultado de um sinal individual. */
export interface SignalOutcome {
  hit: boolean
  evidence: SignalEvidence
}

/** Opção de comparação case-insensitive (FS alvo que não diferencia maiúsculas). */
export interface PathMatchOptions {
  caseInsensitive?: boolean
}

/**
 * Normaliza um path para comparação entre conjuntos de arquivos: trim + posix `/`.
 * Caixa preservada como no diff, salvo `caseInsensitive` — o git reporta o path exato;
 * lowercase só quando o FS alvo não diferencia caixa (§4 V7).
 */
export function normalizeChangedPath(raw: string, opts: PathMatchOptions = {}): string {
  const p = raw.trim().replace(/\\/g, '/')
  return opts.caseInsensitive ? p.toLowerCase() : p
}

/** Conjunto normalizado de paths (ignora não-strings e vazios após trim). */
function toFileSet(files: readonly string[] | null | undefined, opts: PathMatchOptions): Set<string> {
  const set = new Set<string>()
  for (const f of files ?? []) {
    if (typeof f !== 'string') continue
    const n = normalizeChangedPath(f, opts)
    if (n) set.add(n)
  }
  return set
}

/** Converte `SignalTime` em epoch-ms; null/inválido → null (sinais ancorados não disparam). */
function toTime(value: SignalTime | null | undefined): number | null {
  if (value == null) return null
  if (value instanceof Date) {
    const t = value.getTime()
    return Number.isFinite(t) ? t : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const t = Date.parse(value)
  return Number.isNaN(t) ? null : t
}

function miss(): SignalOutcome {
  return { hit: false, evidence: {} }
}

// ---------------------------------------------------------------------------
// Sinal 1 — regressão no gate (test_gate_jobs post_dev de subtarefa seguinte)
// ---------------------------------------------------------------------------

/** Subconjunto de `TestRunResult` (`src/testing/TestGateService.ts`) guardado em `result_json`. */
export interface GateResultJson {
  status?: string
  phase?: string
  comparisonStatus?: string
  newFailures?: ReadonlyArray<{ sourceFile?: string | null } | null> | null
}

/** Linha de `test_gate_jobs` de subtarefa seguinte, com o files_changed da própria subtarefa. */
export interface GateRegressionJob {
  /** `test_gate_jobs.id`. */
  id: number
  /** `subtarefas.seq` da subtarefa dona do job. */
  subtarefaSeq: number
  /** `test_gate_jobs.phase` — o sinal usa exclusivamente `post_dev` (base já contém o merge). */
  phase: string
  /** `test_gate_jobs.status` (`failed` = job falhou antes/depois do run). */
  status: string
  /** `test_gate_jobs.created_at`. */
  createdAt: SignalTime
  /** `result_json` cru: objeto já parseado ou string JSON (como devolve o mysql2). */
  resultJson?: GateResultJson | string | null
  /** Arquivos alterados pela subtarefa seguinte — falha neles é código "tocado por ela". */
  subsequentFilesChanged?: readonly string[] | null
}

export interface GateRegressionInput {
  /** `files_changed` da revisão (json da migration 0119). */
  reviewedFilesChanged: readonly string[]
  /** `subtarefas.seq` da subtarefa revisada. */
  reviewedSubtaskSeq: number
  /** `motor_subtask_reviews.merged_at` — jobs criados até o merge não valem. */
  mergedAt: SignalTime
  gateJobs: readonly GateRegressionJob[]
  caseInsensitive?: boolean
}

/** Aceita `result_json` como objeto ou string JSON; inválido/ausente → null. */
function parseGateResult(resultJson: GateResultJson | string | null | undefined): GateResultJson | null {
  if (resultJson == null) return null
  if (typeof resultJson === 'string') {
    try {
      const parsed = JSON.parse(resultJson) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as GateResultJson) : null
    } catch {
      return null
    }
  }
  return typeof resultJson === 'object' ? resultJson : null
}

/**
 * Sinal 1: falha de gate `post_dev` em subtarefa seguinte (seq > revisada, criada após o
 * merge) cujo `newFailures[].sourceFile` pertence ao código revisado e NÃO foi tocado
 * pela própria subtarefa seguinte.
 */
export function detectGateRegression(input: GateRegressionInput): SignalOutcome {
  const mergedTime = toTime(input.mergedAt)
  if (mergedTime == null || !Array.isArray(input.gateJobs) || input.gateJobs.length === 0) return miss()

  const opts: PathMatchOptions = { caseInsensitive: input.caseInsensitive === true }
  const reviewedSet = toFileSet(input.reviewedFilesChanged, opts)
  if (reviewedSet.size === 0) return miss()

  const gateJobIds: number[] = []
  for (const job of input.gateJobs) {
    if (job == null) continue
    if (job.phase !== 'post_dev') continue
    if (!(job.subtarefaSeq > input.reviewedSubtaskSeq)) continue
    const created = toTime(job.createdAt)
    if (created == null || created <= mergedTime) continue

    const jobFailed = job.status === 'failed'
    const result = parseGateResult(job.resultJson)
    const runFailed = result?.status === 'failed'
    if (!jobFailed && !runFailed) continue
    const failures = Array.isArray(result?.newFailures) ? result!.newFailures! : []
    if (failures.length === 0) continue

    const ownSet = toFileSet(job.subsequentFilesChanged, opts)
    let hitHere = false
    for (const failure of failures) {
      const sourceFile = failure?.sourceFile
      if (typeof sourceFile !== 'string') continue
      const normalized = normalizeChangedPath(sourceFile, opts)
      if (!normalized) continue
      if (ownSet.has(normalized)) continue
      if (reviewedSet.has(normalized)) {
        hitHere = true
        break
      }
    }
    if (hitHere && !gateJobIds.includes(job.id)) gateJobIds.push(job.id)
  }

  if (gateJobIds.length === 0) return miss()
  gateJobIds.sort((a, b) => a - b)
  return { hit: true, evidence: { gateJobIds } }
}

// ---------------------------------------------------------------------------
// Sinal 2 — deploy falhou / rollback em até X h
// ---------------------------------------------------------------------------

/** Janela default de reversão azul-verde (horas após o deploy da tarefa). */
export const DEPLOY_ROLLBACK_WINDOW_HOURS_DEFAULT = 24

/**
 * Candidato a deploy de reversão: `deploy_batches` `succeeded` posterior ao deploy da
 * tarefa. O fato do git (`expected_commit` ancestral do commit integrado da tarefa) é
 * resolvido fora daqui pelo reconciliador e entra como booleano.
 */
export interface DeployRollbackCandidate {
  /** `deploy_batches.batch_id` (varchar 100). */
  batchId: string
  /** `deploy_batches.status` — só `succeeded` conta; ausente assume `succeeded` (pré-filtrado pelo reconciliador). */
  status?: string | null
  /** `deploy_batches.finished_at`. */
  finishedAt: SignalTime
  /** true quando o `expected_commit` do lote é ancestral do commit integrado da tarefa. */
  integratedCommitAncestor: boolean
}

export interface DeployFailureInput {
  /** `deploy_requests.id` da tarefa (evidência quando o próprio pedido falhou). */
  deployRequestId?: number | string | null
  /** `deploy_requests.status` (`failed` = sinal imediato). */
  deployStatus?: string | null
  /** `deploy_requests.finished_at`; fallback de ancoragem: `mergedAt`. */
  deployFinishedAt?: SignalTime | null
  /** `motor_subtask_reviews.merged_at`. */
  mergedAt: SignalTime
  rollbackCandidates?: readonly DeployRollbackCandidate[]
  /** X horas (§4 V7) — janela em que um lote posterior é considerado reversão do deploy da tarefa. */
  rollbackWindowHours?: number
}

/**
 * Sinal 2: o deploy azul-verde da tarefa falhou, OU um lote bem-sucedido cujo
 * `expected_commit` reescreve o commit integrado (ancestral) rodou em até X h do deploy.
 */
export function detectDeployFailure(input: DeployFailureInput): SignalOutcome {
  const deployIds: string[] = []

  if (input.deployStatus === 'failed') {
    if (input.deployRequestId != null) deployIds.push(String(input.deployRequestId))
  }

  const candidates = Array.isArray(input.rollbackCandidates) ? input.rollbackCandidates : []
  const windowHours =
    typeof input.rollbackWindowHours === 'number' && Number.isFinite(input.rollbackWindowHours)
      ? input.rollbackWindowHours
      : DEPLOY_ROLLBACK_WINDOW_HOURS_DEFAULT
  const windowMs = windowHours * 60 * 60 * 1000

  if (candidates.length > 0 && windowMs > 0) {
    const anchor = toTime(input.deployFinishedAt) ?? toTime(input.mergedAt)
    if (anchor != null) {
      for (const candidate of candidates) {
        if (candidate == null) continue
        if ((candidate.status ?? 'succeeded') !== 'succeeded') continue
        if (!candidate.integratedCommitAncestor) continue
        const finished = toTime(candidate.finishedAt)
        if (finished == null || finished <= anchor) continue
        if (finished - anchor > windowMs) continue
        const id = String(candidate.batchId ?? '').trim()
        if (id && !deployIds.includes(id)) deployIds.push(id)
      }
    }
  }

  if (deployIds.length === 0) return miss()
  deployIds.sort()
  return { hit: true, evidence: { deployIds } }
}

// ---------------------------------------------------------------------------
// Sinal 3 — revert no git
// ---------------------------------------------------------------------------

/** Commit de revert coletado do histórico da branch de integração (scan feito fora daqui). */
export interface GitRevertCommit {
  sha: string
  /** Assunto do commit; o sinal só considera commits iniciando com `Revert` (template do git). */
  subject: string
  /** Arquivos tocados pelo commit (paths como no diff). */
  files: readonly string[]
}

export interface GitRevertInput {
  reviewedFilesChanged: readonly string[]
  revertCommits: readonly GitRevertCommit[]
  caseInsensitive?: boolean
}

/**
 * Sinal 3: algum commit `Revert …` da branch de integração toca arquivo do `files_changed`
 * salvo na revisão.
 */
export function detectGitRevert(input: GitRevertInput): SignalOutcome {
  const opts: PathMatchOptions = { caseInsensitive: input.caseInsensitive === true }
  const reviewedSet = toFileSet(input.reviewedFilesChanged, opts)
  if (reviewedSet.size === 0 || !Array.isArray(input.revertCommits) || input.revertCommits.length === 0) {
    return miss()
  }

  const revertCommits: string[] = []
  for (const commit of input.revertCommits) {
    if (commit == null) continue
    if (typeof commit.subject !== 'string' || !commit.subject.trim().startsWith('Revert')) continue
    const files = Array.isArray(commit.files) ? commit.files : []
    let touches = false
    for (const file of files) {
      if (typeof file !== 'string') continue
      const normalized = normalizeChangedPath(file, opts)
      if (normalized && reviewedSet.has(normalized)) {
        touches = true
        break
      }
    }
    if (!touches) continue
    const sha = String(commit.sha ?? '').trim()
    if (sha && !revertCommits.includes(sha)) revertCommits.push(sha)
  }

  if (revertCommits.length === 0) return miss()
  revertCommits.sort()
  return { hit: true, evidence: { revertCommits } }
}

// ---------------------------------------------------------------------------
// Sinal 4 — tarefa de retrabalho (interseção de arquivos)
// ---------------------------------------------------------------------------

/** Janela default de retrabalho (dias após o merge da revisão). */
export const REWORK_WINDOW_DAYS_DEFAULT = 7

/** Tarefa do mesmo projeto criada após o merge, com sua lista de arquivos alterados. */
export interface ReworkTaskCandidate {
  taskId: number
  /** `tarefas.created_at` (ou `criada_em`). */
  createdAt: SignalTime
  filesChanged: readonly string[]
}

export interface ReworkTaskInput {
  reviewedFilesChanged: readonly string[]
  /** `motor_subtask_reviews.merged_at` — âncora da janela. */
  mergedAt: SignalTime
  candidateTasks: readonly ReworkTaskCandidate[]
  /** N dias (default 7). */
  reworkWindowDays?: number
  caseInsensitive?: boolean
}

/**
 * Sinal 4: nova tarefa do mesmo projeto, criada em até N dias após o merge, cuja lista de
 * arquivos alterados tem interseção não-vazia com o `files_changed` revisado.
 */
export function detectReworkTask(input: ReworkTaskInput): SignalOutcome {
  const mergedTime = toTime(input.mergedAt)
  if (mergedTime == null || !Array.isArray(input.candidateTasks) || input.candidateTasks.length === 0) {
    return miss()
  }
  const opts: PathMatchOptions = { caseInsensitive: input.caseInsensitive === true }
  const reviewedSet = toFileSet(input.reviewedFilesChanged, opts)
  if (reviewedSet.size === 0) return miss()

  const days =
    typeof input.reworkWindowDays === 'number' && Number.isFinite(input.reworkWindowDays)
      ? input.reworkWindowDays
      : REWORK_WINDOW_DAYS_DEFAULT
  const windowEnd = mergedTime + days * 24 * 60 * 60 * 1000

  const reworkTaskIds: number[] = []
  for (const candidate of input.candidateTasks) {
    if (candidate == null) continue
    const created = toTime(candidate.createdAt)
    if (created == null || created <= mergedTime || created > windowEnd) continue
    const files = Array.isArray(candidate.filesChanged) ? candidate.filesChanged : []
    let intersects = false
    for (const file of files) {
      if (typeof file !== 'string') continue
      const normalized = normalizeChangedPath(file, opts)
      if (normalized && reviewedSet.has(normalized)) {
        intersects = true
        break
      }
    }
    if (intersects && !reworkTaskIds.includes(candidate.taskId)) reworkTaskIds.push(candidate.taskId)
  }

  if (reworkTaskIds.length === 0) return miss()
  reworkTaskIds.sort((a, b) => a - b)
  return { hit: true, evidence: { reworkTaskIds } }
}

// ---------------------------------------------------------------------------
// Sinal 5 — blocker posterior ao verified
// ---------------------------------------------------------------------------

/** Linha de `bloqueios` da tarefa/subtarefa revisada. */
export interface BlockerCandidate {
  /** `bloqueios.id`. */
  id: number
  /** `bloqueios.blocked_at` (pode ser NULL — cai em `created_at`, como o COALESCE do SQL). */
  blockedAt?: SignalTime | null
  /** `bloqueios.created_at`. */
  createdAt: SignalTime
}

export interface LaterBlockerInput {
  /** Instante do verified: `merged_at ?? finalizada_em ?? review.created_at` (resolvido pelo reconciliador). */
  baseVerifiedAt: SignalTime
  blockers: readonly BlockerCandidate[]
}

/**
 * Sinal 5: bloqueio criado na tarefa/subtarefa APÓS o verified
 * (`COALESCE(blocked_at, created_at) > baseVerifiedAt`).
 */
export function detectLaterBlocker(input: LaterBlockerInput): SignalOutcome {
  const baseTime = toTime(input.baseVerifiedAt)
  if (baseTime == null || !Array.isArray(input.blockers) || input.blockers.length === 0) return miss()

  const blockerIds: number[] = []
  for (const blocker of input.blockers) {
    if (blocker == null) continue
    const effective = toTime(blocker.blockedAt) ?? toTime(blocker.createdAt)
    if (effective == null || effective <= baseTime) continue
    if (!blockerIds.includes(blocker.id)) blockerIds.push(blocker.id)
  }

  if (blockerIds.length === 0) return miss()
  blockerIds.sort((a, b) => a - b)
  return { hit: true, evidence: { blockerIds } }
}

// ---------------------------------------------------------------------------
// Agregação — avaliação dos 5 sinais + evidência serializada
// ---------------------------------------------------------------------------

/** Fatos completos de uma revisão (montados pelo reconciliador; nenhum timestamp nasce aqui). */
export interface ReviewSignalFacts {
  /** `motor_subtask_reviews.files_changed` (json). */
  reviewedFilesChanged: readonly string[]
  /** `subtarefas.seq` da subtarefa revisada. */
  reviewedSubtaskSeq: number
  /** `motor_subtask_reviews.merged_at` (não-null — gate da seleção do reconciliador). */
  mergedAt: SignalTime
  /** `merged_at ?? subtarefas.finalizada_em ?? reviews.created_at`. */
  baseVerifiedAt: SignalTime
  /** Jobs `post_dev` de subtarefa seguinte da mesma tarefa (sinal 1). */
  gateJobs?: readonly GateRegressionJob[]
  /** Fatos de deploy da tarefa (sinal 2). */
  deployRequestId?: number | string | null
  deployStatus?: string | null
  deployFinishedAt?: SignalTime | null
  rollbackCandidates?: readonly DeployRollbackCandidate[]
  /** Commits `Revert…` da branch de integração (sinal 3). */
  revertCommits?: readonly GitRevertCommit[]
  /** Tarefas do mesmo projeto na janela de retrabalho (sinal 4). */
  reworkCandidates?: readonly ReworkTaskCandidate[]
  /** Bloqueios da tarefa/subtarefa (sinal 5). */
  blockers?: readonly BlockerCandidate[]
  /** X horas do rollback (§4 V7; default 24). */
  rollbackWindowHours?: number
  /** N dias do retrabalho (§4 V7; default 7). */
  reworkWindowDays?: number
  /** FS alvo case-insensitive (normalização de paths). */
  caseInsensitive?: boolean
}

/** Resultado agregado — o que o reconciliador converte em `outcome` + `outcome_evidence`. */
export interface OutcomeSignalsResult {
  outcome: 'survived' | 'regressed'
  regressedSignals: ReviewSignalKind[]
  signals: Record<ReviewSignalKind, SignalOutcome>
  evidence: SignalEvidence
}

/**
 * Avalia os 5 sinais de §4 V7 sobre os fatos de uma revisão: qualquer hit ⇒
 * `outcome='regressed'` com a união determinística das evidências; sem hit ⇒
 * `outcome='survived'`.
 */
export function evaluateOutcomeSignals(facts: ReviewSignalFacts): OutcomeSignalsResult {
  const gate = detectGateRegression({
    reviewedFilesChanged: facts.reviewedFilesChanged,
    reviewedSubtaskSeq: facts.reviewedSubtaskSeq,
    mergedAt: facts.mergedAt,
    gateJobs: facts.gateJobs ?? [],
    caseInsensitive: facts.caseInsensitive,
  })
  const deploy = detectDeployFailure({
    deployRequestId: facts.deployRequestId,
    deployStatus: facts.deployStatus,
    deployFinishedAt: facts.deployFinishedAt,
    mergedAt: facts.mergedAt,
    rollbackCandidates: facts.rollbackCandidates ?? [],
    rollbackWindowHours: facts.rollbackWindowHours,
  })
  const revert = detectGitRevert({
    reviewedFilesChanged: facts.reviewedFilesChanged,
    revertCommits: facts.revertCommits ?? [],
    caseInsensitive: facts.caseInsensitive,
  })
  const rework = detectReworkTask({
    reviewedFilesChanged: facts.reviewedFilesChanged,
    mergedAt: facts.mergedAt,
    candidateTasks: facts.reworkCandidates ?? [],
    reworkWindowDays: facts.reworkWindowDays,
    caseInsensitive: facts.caseInsensitive,
  })
  const blocker = detectLaterBlocker({
    baseVerifiedAt: facts.baseVerifiedAt,
    blockers: facts.blockers ?? [],
  })

  const signals: Record<ReviewSignalKind, SignalOutcome> = { gate, deploy, revert, rework, blocker }
  const regressedSignals = (Object.keys(signals) as ReviewSignalKind[]).filter(k => signals[k].hit)

  const evidence: SignalEvidence = {}
  const gateJobIds: number[] = []
  const deployIds: string[] = []
  const revertCommits: string[] = []
  const reworkTaskIds: number[] = []
  const blockerIds: number[] = []
  for (const kind of regressedSignals) {
    const ev = signals[kind].evidence
    if (ev.gateJobIds) gateJobIds.push(...ev.gateJobIds)
    if (ev.deployIds) deployIds.push(...ev.deployIds)
    if (ev.revertCommits) revertCommits.push(...ev.revertCommits)
    if (ev.reworkTaskIds) reworkTaskIds.push(...ev.reworkTaskIds)
    if (ev.blockerIds) blockerIds.push(...ev.blockerIds)
  }
  if (gateJobIds.length > 0) evidence.gateJobIds = [...new Set(gateJobIds)].sort((a, b) => a - b)
  if (deployIds.length > 0) evidence.deployIds = [...new Set(deployIds)].sort()
  if (revertCommits.length > 0) evidence.revertCommits = [...new Set(revertCommits)].sort()
  if (reworkTaskIds.length > 0) evidence.reworkTaskIds = [...new Set(reworkTaskIds)].sort((a, b) => a - b)
  if (blockerIds.length > 0) evidence.blockerIds = [...new Set(blockerIds)].sort((a, b) => a - b)

  return {
    outcome: regressedSignals.length > 0 ? 'regressed' : 'survived',
    regressedSignals,
    signals,
    evidence,
  }
}

/** Limite da coluna `motor_subtask_reviews.outcome_evidence` — varchar(400), medido em BYTES. */
export const OUTCOME_EVIDENCE_MAX_BYTES = 400

/**
 * Serializa a evidência para a coluna `outcome_evidence`: JSON determinístico
 * (chaves em ordem fixa, ids ordenados — base da idempotência do reconciliador), com
 * truncagem por BYTES via `truncateResultadoUtf8` (nunca `slice` — regra 2026-12-07).
 */
export function renderOutcomeEvidence(
  evidence: SignalEvidence,
  maxBytes: number = OUTCOME_EVIDENCE_MAX_BYTES,
): string {
  const ordered: SignalEvidence = {}
  if (evidence.gateJobIds && evidence.gateJobIds.length > 0) ordered.gateJobIds = evidence.gateJobIds
  if (evidence.deployIds && evidence.deployIds.length > 0) ordered.deployIds = evidence.deployIds
  if (evidence.revertCommits && evidence.revertCommits.length > 0) ordered.revertCommits = evidence.revertCommits
  if (evidence.reworkTaskIds && evidence.reworkTaskIds.length > 0) ordered.reworkTaskIds = evidence.reworkTaskIds
  if (evidence.blockerIds && evidence.blockerIds.length > 0) ordered.blockerIds = evidence.blockerIds
  return truncateResultadoUtf8(JSON.stringify(ordered), maxBytes) ?? ''
}
