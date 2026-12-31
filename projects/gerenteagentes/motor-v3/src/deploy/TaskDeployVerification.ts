/**
 * Verificação de presença em produção da tarefa (tarefa "Botão Confirmar Deploy",
 * subtarefa do task-p2-1428): endpoint GET /api/motor/task/:id/deploy-verification.
 *
 * Hierarquia de evidências R5 (contrato da subtarefa):
 *  A) batch succeeded VINCULADO à tarefa (`deploy_requests.status='succeeded'` com
 *     `deploy_batches.status='succeeded'`) — fato persistido pelo próprio pipeline de
 *     deploy após conclusão remota bem-sucedida; é prova canônica e dispensa git;
 *  B) ancestralidade: algum commit de entrega da tarefa é ancestral do ref de produção
 *     (`git merge-base --is-ancestor <commit> <prodRef>`); convenção idêntica a
 *     ReviewOutcomeReconciler.gitIsAncestor: code===1 ("não é ancestral") é resposta
 *     válida, demais erros propagam → bloqueio honesto;
 *  C) conteúdo idêntico: para cada entrega cujo diff não for vazio contra o ref, os
 *     arquivos alterados computáveis devem ter conteúdo igual ao ref
 *     (`git diff <task-commit> <prod-ref> -- <arquivos>` vazio). Qualquer arquivo
 *     divergente gera faltante e derruba emProducao=false. Ref inatingível NUNCA conta
 *     como "em produção" (DeployVerificationUnavailableError / faltantes explícitos).
 *
 * Ref de produção: expected_commit do último deploy_batches succeeded do MESMO repo/branch;
 * fallback `refs/remotes/origin/<baseBranch>` com fetch best-effort antes (precedente
 * DeployConsumer/HeldIntegrationQueueReconciler). Sem nenhum dos dois resolvível no repo →
 * erro explícito ('ref_producao_inacessivel'): nunca promover por omissão. Config/repo
 * inacessíveis também produzem erro explícito — emProducao=true jamais sai sem evidência A/B/C.
 *
 * Arquivos alterados (union): motor_subtask_reviews.files_changed da revisão MAIS RECENTE com
 * files_changed não-nulo POR subtarefa (precedente SELECT_TAREFAS_RETRABALHO de ReviewOutcomeReconciler)
 * ∪ git diff --name-only merge-base..commit das entregas (integration/merge sha de task_runtime_facts,
 * requested_commit de todos os generations de deploy_requests, workspace_commit_sha das subtarefas;
 * base explícita quando persistida — facts.base_commit_sha / subtarefas.workspace_base_commit — senão
 * merge-base contra a âncora do ref de produção). Subtarefa DEV/revisão é identificada pela existência
 * da review com files_changed ou do commit no worktree (não há coluna `tipo` em `subtarefas`).
 */

import { execFile as execFileCallback } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { Pool } from 'mysql2/promise'
import { mapHostRepoPathToContainer } from '../execution/GitWorktreePreparer.js'

// ---------------------------------------------------------------------------
// Contratos públicos (shape exigido pela spec da subtarefa)
// ---------------------------------------------------------------------------

export interface DeployVerificationEvidencia {
  tipo: string
  detalhe: string
}

export interface DeployVerificationFaltante {
  arquivo?: string
  commit?: string
  motivo: string
}

export interface DeployVerificationResultado {
  emProducao: boolean
  evidencias: DeployVerificationEvidencia[]
  faltantes: DeployVerificationFaltante[]
}

/** Tarefa inexistente no banco do motor. */
export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Tarefa não encontrada no motor: ${taskId}`)
    this.name = 'TaskNotFoundError'
  }
}

/** Repo/ref/git inacessível — bloqueio honesto; o chamador responde erro explícito. */
export class DeployVerificationUnavailableError extends Error {
  readonly code: 'config_repo_ausente' | 'ref_producao_inacessivel' | 'git_indisponivel'

  constructor(code: DeployVerificationUnavailableError['code'], message: string) {
    super(message)
    this.name = 'DeployVerificationUnavailableError'
    this.code = code
  }
}

/** Resultado de executor de git (mesma convenção de ReviewOutcomeGitExecutor). */
export type VerificationGitResult = { stdout: string }

/** Executor injetável (stub em testes unitários; default execFile('git', args, {cwd})). */
export type VerificationGitExecutor = (args: readonly string[], cwd: string, timeoutMs?: number) => Promise<VerificationGitResult>

export interface TaskDeployVerificationOptions {
  /** Executor de git (default: execFile real com timeout por operação). */
  git?: VerificationGitExecutor
  /** Timeout padrão por operação git exceto fetch origin (ms); default 30s. */
  gitTimeoutMs?: number
}

const FETCH_TIMEOUT_MS = 120_000 // mesmo teto do `fetch origin` de DeployConsumer/HeldIntegrationQueueReconciler

// ---------------------------------------------------------------------------
// SQL (rotas distinguíveis por fragmento único — espelho dos stubs de teste)
// ---------------------------------------------------------------------------

const Q_TASK_ROW = `SELECT t.id, t.projeto_id FROM tarefas t WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ? LIMIT 1`

const Q_CONFIG_REPO = `SELECT pmc.repo_path, pmc.branch_trabalho, pmc.repo_path_host FROM projeto_motor_config pmc WHERE pmc.projeto_id = ? LIMIT 1`

/** files_changed da revisão mais recente com valor não-nulo POR subtarefa (precedente ReviewOutcomeReconciler). */
const Q_REVIEWS_FILES_CHANGED = `SELECT r.files_changed FROM motor_subtask_reviews r INNER JOIN subtarefas s ON s.id = r.subtarefa_id WHERE s.tarefa_id = ? AND r.files_changed IS NOT NULL AND r.id = (SELECT MAX(r2.id) FROM motor_subtask_reviews r2 WHERE r2.subtarefa_id = r.subtarefa_id AND r2.files_changed IS NOT NULL) ORDER BY r.id`

const Q_RUNTIME_FACTS = `SELECT f.integration_commit_sha, f.merge_commit_sha, f.base_commit_sha FROM task_runtime_facts f INNER JOIN tarefas t ON t.id = f.tarefa_id WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ? LIMIT 1`

/** Todos os generations do pedido de deploy (requested_commit + base_branch por geração). */
const Q_DEPLOY_REQUESTS_COMMITS = `SELECT dr.requested_commit, dr.base_branch FROM deploy_requests dr WHERE dr.tarefa_id = ? AND dr.requested_commit IS NOT NULL ORDER BY COALESCE(dr.generation, 1) DESC, dr.id DESC`

/** Evidência A: batch succeeded vinculado à tarefa, sem geração mais recente pendente/falha. */
const Q_LINKED_SUCCEEDED_BATCH = `SELECT b.batch_id, b.expected_commit FROM deploy_requests dr INNER JOIN deploy_batches b ON b.batch_id = dr.batch_id WHERE dr.tarefa_id = ? AND dr.status = 'succeeded' AND b.status = 'succeeded' AND NOT EXISTS (SELECT 1 FROM deploy_requests dr2 WHERE dr2.tarefa_id = dr.tarefa_id AND (COALESCE(dr2.generation, 1) > COALESCE(dr.generation, 1) OR (COALESCE(dr2.generation, 1) = COALESCE(dr.generation, 1) AND dr2.id > dr.id)) AND dr2.status <> 'succeeded') ORDER BY COALESCE(dr.generation, 1) DESC, dr.id DESC LIMIT 1`

/** Ref de produção: último lote succeeded do MESMO repo/branch (tolerando barra final histórica). */
const Q_LAST_SUCCEEDED_BATCH_REPO_BRANCH = `SELECT expected_commit FROM deploy_batches WHERE TRIM(TRAILING '/' FROM repo_path) = ? AND base_branch = ? AND status = 'succeeded' ORDER BY COALESCE(finished_at, updated_at) DESC LIMIT 1`

const Q_SUBTASK_WORKSPACE_SHAS = `SELECT s.workspace_commit_sha, s.workspace_base_commit FROM subtarefas s WHERE s.tarefa_id = ? ORDER BY s.seq`

// ---------------------------------------------------------------------------
// Helpers locais (mesmas convenções da casa)
// ---------------------------------------------------------------------------

type QueryablePool = Pick<Pool, 'query'>

async function queryRows<T>(pool: QueryablePool, sql: string, params: readonly unknown[]): Promise<T[]> {
  const [rows] = await pool.query(sql as never, params as never[])
  return rows as T[]
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** `files_changed` (coluna json): mysql2 devolve array ou string JSON; ignora não-strings/vazias. */
export function parseFilesChanged(raw: unknown): string[] {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (isNonEmptyString(item)) out.push(item.trim())
  }
  return out
}

/** Union ordenada preservando primeira ocorrência (Set mantém ordem de inserção). */
class OrderedFileUnion {
  private readonly files = new Set<string>()

  addMany(paths: readonly string[]): void {
    for (const p of paths) this.files.add(p)
  }

  has(path: string): boolean {
    return this.files.has(path)
  }

  get size(): number {
    return this.files.size
  }

  toArray(): string[] {
    return [...this.files]
  }
}

function shortSha(sha: string): string {
  return sha.slice(0, 12)
}

function stripTrailingSlashes(p: string): string {
  const trimmed = p.trim()
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '') || '/'
}

async function resolveCanonicalRepoRoot(
  git: VerificationGitExecutor,
  rawRepoPath: string,
  rawRepoPathHost?: string | null,
): Promise<string> {
  const trimmedRaw = rawRepoPath.trim()
  const hostPath = typeof rawRepoPathHost === 'string' ? rawRepoPathHost.trim() : ''
  const candidates = [
    trimmedRaw,
    trimmedRaw ? mapHostRepoPathToContainer(trimmedRaw) : null,
    hostPath || null,
    hostPath ? mapHostRepoPathToContainer(hostPath) : null,
  ].filter((value): value is string => isNonEmptyString(value))

  const accessibleRepoPath =
    candidates.find(candidate => existsSync(candidate))
    ?? stripTrailingSlashes(mapHostRepoPathToContainer(trimmedRaw) ?? trimmedRaw)

  let top = ''
  try {
    const out = await git(['rev-parse', '--show-toplevel'], accessibleRepoPath)
    top = out.stdout.trim()
  } catch (error) {
    throw new DeployVerificationUnavailableError(
      'git_indisponivel',
      `Não foi possível resolver a raiz Git de ${accessibleRepoPath}: ${(error as Error).message}`,
    )
  }
  if (!top) {
    throw new DeployVerificationUnavailableError(
      'git_indisponivel',
      `Não foi possível resolver a raiz Git de ${accessibleRepoPath}: saída vazia de git rev-parse --show-toplevel`,
    )
  }
  return stripTrailingSlashes(mapHostRepoPathToContainer(top) ?? top)
}

// ---------------------------------------------------------------------------
// Primitivas git puras (testáveis com executor stub; compartilhadas por todos os fluxos)
// ---------------------------------------------------------------------------

/** Objeto existe e é commit alcançável? (false silencioso para candidatos opcionais). */
export async function objectExists(git: VerificationGitExecutor, repoPath: string, rev: string): Promise<boolean> {
  try {
    await git(['rev-parse', '--verify', `${rev}^{commit}`], repoPath)
    return true
  } catch {
    return false
  }
}

/** Convenção ReviewOutcomeReconciler.gitIsAncestor: code===1 → false; demais erros propagam. */
export async function gitIsAncestor(
  git: VerificationGitExecutor, repoPath: string, maybeAncestor: string, ref: string,
): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', maybeAncestor, ref], repoPath)
    return true
  } catch (error) {
    if ((error as { code?: unknown })?.code === 1) return false
    throw error
  }
}

function splitLines(text: string): string[] {
  return text.split('\n').map(line => line.trim()).filter(line => line !== '')
}

/** Extrai paths de headers `diff --git a/x b/y` do diff unificado. */
export function divergentPathsFromDiff(diffStdout: string): string[] {
  const paths = new Set<string>()
  for (const line of diffStdout.split('\n')) {
    const match = /^diff --git a\/(.+) b\//.exec(line)
    if (match?.[1]) paths.add(match[1].trim())
  }
  return [...paths]
}

interface ProductionRefResolution {
  sha: string
  /** Fonte legível para a evidencia ('ultimo_lote_succeeded' | 'origin/<branch>'). */
  source: string
  /** Ref local usado como âncora de merge-base das entregas. */
  anchorRef: string
}

async function resolveProductionRef(
  pool: QueryablePool, git: VerificationGitExecutor, repoPath: string, baseBranch: string, fetchTimeoutMs: number,
): Promise<ProductionRefResolution> {
  // Fonte preferencial: expected_commit do último lote succeeded deste repo/branch.
  const lastBatch = await queryRows<{ expected_commit?: string | null }>(pool, Q_LAST_SUCCEEDED_BATCH_REPO_BRANCH, [repoPath, baseBranch])
  const candidateSha = typeof lastBatch[0]?.expected_commit === 'string' ? lastBatch[0].expected_commit.trim() : ''
  if (candidateSha && await objectExists(git, repoPath, candidateSha)) {
    return { sha: candidateSha, source: 'ultimo_lote_succeeded', anchorRef: candidateSha }
  }

  // Fallback canônico: origin/<baseBranch>. Fetch best-effort (rede indisponível não aborta).
  try {
    await runGitWithTimeout(git, ['fetch', '--quiet', 'origin', baseBranch], repoPath, fetchTimeoutMs)
  } catch { /* ref remoto pode já existir localmente; rev-parse abaixo decide */ }

  const remoteRef = `refs/remotes/origin/${baseBranch}`
  let remoteSha = ''
  try {
    const out = await git(['rev-parse', '--verify', remoteRef], repoPath)
    remoteSha = out.stdout.trim()
  } catch { /* sem ref resolvível → erro explícito abaixo */ }
  if (!remoteSha) {
    throw new DeployVerificationUnavailableError(
      'ref_producao_inacessivel',
      `Nem expected_commit de lote succeeded nem ${remoteRef} resolvíveis no repositório ${repoPath}; verificação de produção bloqueada — não promover por omissão`,
    )
  }
  return { sha: remoteSha, source: `origin/${baseBranch}`, anchorRef: remoteRef }
}

/** Executor default com timeout por operação; fetch recebe teto maior quando chamado via wrapper. */
async function runGitWithTimeout(
  git: VerificationGitExecutor, args: readonly string[], cwd: string, timeoutMs: number,
): Promise<VerificationGitResult> {
  return git(args, cwd, timeoutMs)
}

// ---------------------------------------------------------------------------
// Verificação principal (orquestração SQL + git via primitivas acima)
// ---------------------------------------------------------------------------

export async function runTaskDeployVerification(
  pool: QueryablePool,
  taskIdInput: string,
  options: TaskDeployVerificationOptions = {},
): Promise<DeployVerificationResultado> {
  const git = options.git ?? createDefaultGitExecutor(options.gitTimeoutMs ?? 30_000)
  const evidencias: DeployVerificationEvidencia[] = []
  const faltantes: DeployVerificationFaltante[] = []

  // ---- Passo 1: tarefa existe? ------------------------------------------
  const taskRows = await queryRows<{ id: number; projeto_id: number }>(pool, Q_TASK_ROW, [taskIdInput, taskIdInput])
  const taskRow = taskRows[0] as { id: number; projeto_id: number } | undefined // noUncheckedIndexedAccess pode tipar como possivelmente indefinido mesmo após o guarda abaixo. As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.)
  if (!taskRow) throw new TaskNotFoundError(taskIdInput)

  // ---- Passo 2: fatos persistidos do banco (sem git ainda) ---------------
  const reviewRows = await queryRows<{ files_changed: unknown }>(pool, Q_REVIEWS_FILES_CHANGED, [taskRow.id])
  const factRows = await queryRows<{ integration_commit_sha?: string | null; merge_commit_sha?: string | null; base_commit_sha?: string | null }>(pool, Q_RUNTIME_FACTS, [taskIdInput, taskIdInput])
  const requestRows = await queryRows<{ requested_commit: string; base_branch?: string | null }>(pool, Q_DEPLOY_REQUESTS_COMMITS, [taskRow.id])
  const workspaceRows = await queryRows<{ workspace_commit_sha?: string | null; workspace_base_commit?: string | null }>(pool, Q_SUBTASK_WORKSPACE_SHAS, [taskRow.id])

  // Evidência A — batch succeeded vinculado (prova canônica dispensa git).
  const linkedBatch = await queryRows<{ batch_id: string; expected_commit: string }>(pool, Q_LINKED_SUCCEEDED_BATCH, [taskRow.id])
  const linkedHit = linkedBatch[0] as { batch_id?: string; expected_commit?: string } | undefined // guarda explícita de indexação opcional (noUncheckedIndexedAccess). As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.) As linhas adiante atribuem via any. (nota local ignorada.)
  if (linkedHit && isNonEmptyString(linkedHit.batch_id)) {
    evidencias.push({ tipo: 'batch_succeeded_vinculado', detalhe: `deploy_requests succeeded + deploy_batches ${linkedHit.batch_id} (expected_commit=${shortSha(String(linkedHit.expected_commit ?? ''))})` })
    return { emProducao: true, evidencias, faltantes }
  }

  // Union de arquivos das revisões (fonte DB-first; a fase git complementa por entrega).
  const union = new OrderedFileUnion()
  for (const row of reviewRows) union.addMany(parseFilesChanged(row.files_changed))

  // Candidatos a commit de entrega + bases explícitas persistidas.
  // Separamos commits agregados da tarefa (merge/integration/último requested_commit)
  // dos commits intermediários de subtarefa para evitar que um commit parcial ou
  // no-code da subtarefa mascare a entrega não deployada.
  const taskLevelShas = new Set<string>()
  const subtaskShas = new Set<string>()
  const explicitBases = new Map<string, string>() // sha -> base conhecida (facts/subtarefas)
  const facts = factRows[0] ?? {}
  for (const candidate of [facts.merge_commit_sha, facts.integration_commit_sha]) {
    if (isNonEmptyString(candidate?.trim())) taskLevelShas.add(candidate.trim())
  }
  const latestRequestCommit = requestRows[0]?.requested_commit?.trim() ?? ''
  if (isNonEmptyString(latestRequestCommit)) taskLevelShas.add(latestRequestCommit)
  for (const ws of workspaceRows) {
    const wsCommit = ws.workspace_commit_sha?.trim() ?? ''
    const wsBase = ws.workspace_base_commit?.trim() ?? ''
    if (isNonEmptyString(wsCommit)) {
      if (isNonEmptyString(wsBase)) explicitBases.set(wsCommit, wsBase)
      // Subtarefa no-code/sem commit próprio pode persistir base === commit;
      // incluí-la causaria falso positivo de ancestralidade contra a base.
      if (!wsBase || wsCommit !== wsBase) subtaskShas.add(wsCommit)
    }
  }
  if (isNonEmptyString(facts.base_commit_sha?.trim()) && isNonEmptyString(facts.integration_commit_sha?.trim())) {
    explicitBases.set(facts.integration_commit_sha!.trim(), facts.base_commit_sha!.trim())
  }
  const allCandidateShas = new Set<string>([...taskLevelShas, ...subtaskShas])

  const seenFaltantes = new Set<string>()
  const pushFaltante = (target: DeployVerificationFaltante[], item: DeployVerificationFaltante): void => {
    const key = `${item.arquivo ?? ''}\0${item.commit ?? ''}\0${item.motivo}`
    if (!seenFaltantes.has(key)) {
      seenFaltantes.add(key)
      target.push(item)
    }
  }

  // ---- Passo 3: tarefa sem nenhuma entrega registrada --------------------
  // Nada foi entregue segundo o banco → não há o que verificar; resposta honesta é false com motivo explícito. Não exige git/repo.
  if (allCandidateShas.size === 0 && union.size === 0) {
    pushFaltante(faltantes, { motivo: 'tarefa_sem_entregas_registradas: nenhum commit de integração/merge/worktree nem files_changed de revisão' })
    return { emProducao: false, evidencias, faltantes }
  }

  // ---- Passo 4: config do repo do projeto ---------------------------------
  const configRows = await queryRows<{ repo_path?: string | null; branch_trabalho?: string | null; repo_path_host?: string | null }>(pool, Q_CONFIG_REPO, [taskRow.projeto_id])
  const config = configRows[0] ?? {}
  const repoPath = typeof config.repo_path === 'string' ? config.repo_path.trim() : ''
  let baseBranch = typeof config.branch_trabalho === 'string' ? config.branch_trabalho.trim() : ''
  if (!baseBranch) {
    for (const req of requestRows) {
      if (isNonEmptyString(req.base_branch)) { baseBranch = req.base_branch.trim(); break }
    }
  }
  if (!repoPath || !baseBranch) {
    throw new DeployVerificationUnavailableError(
      'config_repo_ausente',
      `projeto_motor_config ausente/incompleto para projeto_id=${taskRow.projeto_id} (repo_path/branch_trabalho vazios); verificação de produção bloqueada — não promover por omissão`,
    )
  }

  // Normaliza para a raiz Git canônica (mesma convenção do DeployConsumer) para
  // casar deploy_batches no monorepo/trailing slash e executar git diff na raiz.
  const canonicalRepoRoot = await resolveCanonicalRepoRoot(git, repoPath, config.repo_path_host)

  // ---- Passo 5: ref de produção -------------------------------------------
  const prodRefResolution = await resolveProductionRef(pool, git, canonicalRepoRoot, baseBranch, FETCH_TIMEOUT_MS)
  evidencias.push({ tipo: 'ref_producao', detalhe: `${prodRefResolution.source}:${shortSha(prodRefResolution.sha)}` })

  // ---- Passo 6: arquivos por entrega (git diff merge-base..commit) --------
  const existingTaskLevelShas: string[] = []
  const existingSubtaskShas: string[] = []
  const perShaFiles = new Map<string, string[]>()
  const missingCommitFaltantes: DeployVerificationFaltante[] = []

  for (const sha of allCandidateShas) {
    try {
      await git(['rev-parse', '--verify', `${sha}^{commit}`], canonicalRepoRoot)
    } catch {
      missingCommitFaltantes.push({ commit: shortSha(sha), motivo: 'sha de entrega não encontrado no repositório' })
      continue
    }
    if (taskLevelShas.has(sha)) existingTaskLevelShas.push(sha)
    if (subtaskShas.has(sha)) existingSubtaskShas.push(sha)

    let base = explicitBases.get(sha) ?? ''
    if (!base || !(await objectExists(git, canonicalRepoRoot, base))) {
      if (!(await objectExists(git, canonicalRepoRoot, prodRefResolution.anchorRef))) {
        missingCommitFaltantes.push({ commit: shortSha(sha), motivo: `merge-base indisponível (sem âncora ${prodRefResolution.anchorRef})` })
        continue
      }
      try {
        const mb = await git(['merge-base', prodRefResolution.anchorRef, sha], canonicalRepoRoot)
        base = mb.stdout.trim()
      } catch {
        missingCommitFaltantes.push({ commit: shortSha(sha), motivo: 'falha ao calcular merge-base da entrega' })
        continue
      }
    }
    if (base === sha) continue
    try {
      const diffOut = await git(['diff', '--name-only', `${base}..${sha}`], canonicalRepoRoot)
      const changed = splitLines(diffOut.stdout)
      perShaFiles.set(sha, changed)
      union.addMany(changed)
    } catch {
      missingCommitFaltantes.push({ commit: shortSha(sha), motivo: 'falha ao listar arquivos alterados da entrega' })
    }
  }

  const authoritativeShas = existingTaskLevelShas.length > 0 ? existingTaskLevelShas : existingSubtaskShas
  const requireAllAuthoritative = existingTaskLevelShas.length === 0 && existingSubtaskShas.length > 1

  // ---- Passo 7: ancestralidade (R5-B) -------------------------------------
  if (authoritativeShas.length > 0) {
    let allAncestors = true
    const ancestorHits: string[] = []
    for (const sha of authoritativeShas) {
      let isAncestor = false
      try {
        isAncestor = await gitIsAncestor(git, canonicalRepoRoot, sha, prodRefResolution.sha)
      } catch (error) {
        throw new DeployVerificationUnavailableError('git_indisponivel', `Falha ao verificar ancestralidade de ${shortSha(sha)} contra ref de produção: ${(error as Error).message}`)
      }
      if (isAncestor) {
        ancestorHits.push(sha)
        if (!requireAllAuthoritative) {
          evidencias.push({ tipo: 'ancestralidade', detalhe: `commit ${shortSha(sha)} é ancestral do ref de produção (${prodRefResolution.source})` })
          return { emProducao: true, evidencias, faltantes: [] }
        }
      } else {
        allAncestors = false
      }
    }
    if (requireAllAuthoritative && allAncestors && missingCommitFaltantes.length === 0 && ancestorHits.length === authoritativeShas.length) {
      evidencias.push({
        tipo: 'ancestralidade',
        detalhe: `todos os commits de entrega (${ancestorHits.map(shortSha).join(', ')}) são ancestrais do ref de produção (${prodRefResolution.source})`,
      })
      return { emProducao: true, evidencias, faltantes: [] }
    }
  }

  // ---- Passo 8: conteúdo idêntico nos arquivos alterados (R5-C) -----------
  if (authoritativeShas.length === 0) {
    for (const item of missingCommitFaltantes) pushFaltante(faltantes, item)
    return { emProducao: false, evidencias, faltantes }
  }

  const files = union.toArray()
  if (files.length === 0) {
    for (const item of missingCommitFaltantes) pushFaltante(faltantes, item)
    pushFaltante(faltantes, { motivo: 'nenhum arquivo alterado computável para comparação de conteúdo' })
    return { emProducao: false, evidencias, faltantes }
  }

  if (requireAllAuthoritative) {
    let allIdentical = true
    for (const sha of authoritativeShas) {
      const shaFiles = perShaFiles.get(sha)?.length ? perShaFiles.get(sha)! : files
      let diffStdout = ''
      try {
        diffStdout = (await git(['diff', sha, prodRefResolution.sha, '--', ...shaFiles], canonicalRepoRoot)).stdout
      } catch (error) {
        throw new DeployVerificationUnavailableError('git_indisponivel', `Falha na verificação de conteúdo de ${shortSha(sha)} contra ref de produção: ${(error as Error).message}`)
      }
      if (diffStdout.trim() !== '') {
        allIdentical = false
        const divergentPaths = divergentPathsFromDiff(diffStdout).filter(p => union.has(p))
        if (divergentPaths.length > 0) {
          for (const file of divergentPaths) {
            pushFaltante(faltantes, { arquivo: file, motivo: 'conteúdo diverge do ref de produção' })
          }
        } else {
          pushFaltante(faltantes, { commit: shortSha(sha), motivo: 'diff dos arquivos alterados não é vazio contra o ref de produção' })
        }
      }
    }
    if (allIdentical && missingCommitFaltantes.length === 0) {
      evidencias.push({
        tipo: 'conteudo_identico',
        detalhe: `arquivos das entregas (${authoritativeShas.map(shortSha).join(', ')}) idênticos ao ref de produção (${prodRefResolution.source})`,
      })
      return { emProducao: true, evidencias, faltantes: [] }
    }
  } else {
    for (const sha of authoritativeShas) {
      let diffStdout = ''
      try {
        diffStdout = (await git(['diff', sha, prodRefResolution.sha, '--', ...files], canonicalRepoRoot)).stdout
      } catch (error) {
        throw new DeployVerificationUnavailableError('git_indisponivel', `Falha na verificação de conteúdo de ${shortSha(sha)} contra ref de produção: ${(error as Error).message}`)
      }
      if (diffStdout.trim() !== '') {
        const divergentPaths = divergentPathsFromDiff(diffStdout).filter(p => union.has(p))
        if (divergentPaths.length > 0) {
          for (const file of divergentPaths) {
            pushFaltante(faltantes, { arquivo: file, motivo: 'conteúdo diverge do ref de produção' })
          }
        } else {
          // Diff não-vazio sem paths parseáveis/na union (ex.: rename/binário): reporta genericamente.
          pushFaltante(faltantes, { commit: shortSha(sha), motivo: 'diff dos arquivos alterados não é vazio contra o ref de produção' })
        }
      } else {
        evidencias.push({ tipo: 'conteudo_identico', detalhe: `arquivos da entrega ${shortSha(sha)} idênticos ao ref de produção (${prodRefResolution.source})` })
        return { emProducao: true, evidencias, faltantes: [] }
      }
    }
  }

  for (const item of missingCommitFaltantes) pushFaltante(faltantes, item)
  return { emProducao: false, evidencias, faltantes }
}

/** Executor default real: execFile('git', args, {cwd}) com maxBuffer e timeout por operação. */
export function createDefaultGitExecutor(timeoutMs: number): VerificationGitExecutor {
  return async (args, cwd, callTimeoutMs) => new Promise<VerificationGitResult>((resolve, reject) => {
    execFileCallback('git', [...args], { cwd, maxBuffer: 8 * 1024 * 1024, timeout: callTimeoutMs ?? timeoutMs }, (error, stdout) => {
      if (error) reject(error)
      else resolve({ stdout: String(stdout ?? '') })
    })
  })
}
