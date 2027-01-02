import { execFile } from 'node:child_process'
import { access, cp, mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { normalizeFeatureSlug } from '../features/feature-slug.js'

const execFileAsync = promisify(execFile)

/** Mensagem curta de erro para logs/relatórios de linhagem. */
function describeError(error: unknown): string {
  const value = error as { stderr?: unknown; message?: unknown } | undefined
  return String(value?.stderr ?? value?.message ?? error ?? '').slice(0, 500)
}

/**
 * Erro lançado quando a branch de integração não existe e não pode ser recriada.
 * O motor deve tratar isso como "resetar subtarefas para pendente e tarefa para pronta".
 */
export class IntegrationBranchMissingError extends Error {
  constructor(public readonly taskId: string, public readonly branch: string) {
    super(`Branch de integração inexistente: ${branch} para tarefa ${taskId}`)
    this.name = 'IntegrationBranchMissingError'
  }
}

/**
 * Erro lançado quando o ref usado para semear worktree/integração está
 * ANTES (ancestral) do tip de `origin/<base>` e a base não pode ser trazida
 * para ele de forma segura (branch existente divergente sem merge possível,
 * checkout compartilhado da base sujo, ou reuso sem caminho de merge).
 *
 * Semear de ref obsoleto é a raiz da 6ª recorrência da classe de bloqueios
 * 3678/3680/3689-3692: a integração nascia atrás da base real, o sync de
 * linhagem era pulado (`integration_unavailable` no primeiro boot) e o replay
 * linear reaplicava commits de linhagem já contidos na base — conflito
 * artificial em `migrations/meta/_journal.json` e arquivos já promovidos,
 * queimando tentativas de subtarefas que entregaram corretamente. O bloqueio
 * vira erro dedicado com `wait_code` estável para o preflight tratar como
 * bloqueio acionável (sem contar como falha de execução do dev).
 */
export class StaleIntegrationSeedError extends Error {
  readonly waitCode = 'stale_integration_seed'
  constructor(
    public readonly taskId: string,
    public readonly branch: string,
    public readonly seedRef: string,
    public readonly baseRef: string,
    public readonly detail?: string,
  ) {
    super(
      `Semente obsoleta: ${branch} (ou o ref ${seedRef}) está atrás de ${baseRef} e não pôde ser atualizada com segurança. ` +
      'A subtarefa não pode ser preparada sobre linhagem obsoleta (o replay de linhagem já promovida geraria conflito artificial em migrations/meta/_journal.json). ' +
      `Ação: promover/avançar a branch de integração para o tip real de ${baseRef} (ou resolver o merge divergente no worktree exclusivo da integração) e desbloquear a tarefa. Detalhe: ${detail ?? 'merge/advance impossível'}`,
    )
    this.name = 'StaleIntegrationSeedError'
  }
}

/**
 * Bloqueio 5466 / subtarefa 2605 (2026-12-31): estado do working tree do
 * worktree de integração medido no fim do `prepareIntegration` (porcelain com
 * untracked incluído). Fonte única da decisão "baseline limpo" — o consumidor
 * bloqueia/adia com base neste sinal SEM shell-out próprio (invariante: nunca
 * rodar `runBaseline`/gravar `test_runs phase='baseline'` sobre working tree
 * suja carimbando o `baseCommit` limpo como verde — o falso 7469/7469 do
 * test_run 3798). Detecção falha (git erro) degrada como limpo, idem `isDirty`
 * histórico: o gate em si falharia alto depois, nunca falso-verde por leitura.
 */
export interface IntegrationWorktreeStatus {
  dirty: boolean
  /** Linhas do `git status --porcelain` (ex.: `M src/foo.ts`, `?? novo.ts`). */
  entries: string[]
}

export interface PreparedWorktree {
  path: string
  branch: string
  baseCommit: string
  integrationPath: string
  integrationBranch: string
  recoveries?: WorktreeRecovery[]
  artifactSalvage?: WorktreeArtifactSalvage[]
  lineage?: LineageSyncReport
  /**
   * Bloqueio 5466/s2605: preenchido apenas por `prepareIntegration` — o
   * consumidor usa para o invariante de baseline limpo antes de qualquer
   * `runBaseline` ou preparação de ambiente na integração.
   */
  integrationDirty?: IntegrationWorktreeStatus
  /**
   * GF6: ref de linhagem efetivamente usada (feat/<slug>) quando a tarefa
   * pertence a uma funcionalidade; ausente quando a base não é linhagem feat.
   */
  lineageRef?: string
}

/**
 * Motivo de um sync de linhagem que não aconteceu (ou que não avançou a subtarefa).
 * Todos são seguros: nenhum apaga trabalho do programador.
 */
export type LineageSkipReason =
  | 'fetch_unavailable'
  | 'integration_unavailable'
  | 'integration_worktree_dirty'
  | 'subtask_has_commits'
  | 'subtask_worktree_dirty'
  | 'subtask_worktree_detached'
  | 'subtask_fast_forward_failed'
  /** GF6: merge da feat local (sem origin/feat) falhou — degrada sem bloquear preflight. */
  | 'lineage_local_conflict'

/** Resultado da sincronização da linhagem da tarefa com a base promovida. */
export interface LineageSyncReport {
  status: 'merged' | 'up_to_date' | 'skipped'
  reason?: LineageSkipReason
  baseRef?: string
  integrationCommit?: string
  subtaskCommit?: string
  detail?: string
}

/**
 * Erro lançado quando a base avançou e o merge na branch de integração conflita.
 *
 * Programar a subtarefa sobre a linhagem obsoleta é pior do que bloquear: o dev
 * não enxerga os contratos já promovidos (pré-condições de escopo ficam
 * impossíveis de atender), conclui sem diff e o motor queima as três tentativas
 * até `worker_exhausted` — exatamente o loop dos bloqueios 3475/3488 da tarefa
 * isas-mt-08. O conflito é trabalho de monitor (merge/rebase da integração),
 * então ele vira bloqueio de preflight explícito, com a integração abortada e
 * limpa, em vez de falha terminal do programador.
 */
export class IntegrationBaseSyncConflictError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly branch: string,
    public readonly baseRef: string,
    public readonly detail?: string,
  ) {
    super(
      `A base ${baseRef} avançou e o merge na branch de integração ${branch} da tarefa ${taskId} conflitou. ` +
      'A subtarefa não pode ser programada sobre linhagem obsoleta (o dev não veria os contratos já promovidos e concluiria sem diff). ' +
      `Ação: resolver o merge/rebase da integração no worktree exclusivo (renumerando migrations Drizzle se necessário) e resolver o bloqueio. Detalhe: ${detail ?? 'merge abortado'}`,
    )
    this.name = 'IntegrationBaseSyncConflictError'
  }
}

export interface WorktreeRecovery {
  reasonCode:
    | 'corrupt_subtask_worktree'
    | 'orphan_integration_directory'
    | 'orphan_worktree_registration'
    | 'reused_residual_branch'
    | 'discarded_residual_branch'
    | 'dirty_integration_reset_to_origin_base'
    | 'worktree_artifact_salvaged'
  path: string
  action: 'removed_and_pruned' | 'quarantined' | 'reused_branch' | 'deleted_branch'
  branch?: string
  quarantinePath?: string
  artifactSalvage?: WorktreeArtifactSalvage
}

export interface WorktreeArtifactSalvage {
  worktreePath: string
  artifactRoot: string
  files: Array<{ sourcePath: string; artifactPath: string }>
  errors: Array<{ path: string; error: string }>
}

export interface WorktreeCleanupReport {
  removed: number
  branches: number
  artifactSalvage: WorktreeArtifactSalvage[]
}

export interface IntegrationBranchSyncInput {
  taskId: string
  repoPath: string
  /**
   * Base efetiva da integração. GF6: quando começa com `feat/` (linhagem de
   * funcionalidade), fetch é best-effort e a fonte do merge degrada para o ref
   * local quando não há `origin/feat` acessível; bases de projeto mantêm a
   * sequência histórica (fetch obrigatório, fonte sempre origin/).
   */
  baseBranch: string
}

export function mapHostRepoPathToContainer(repoPath: string): string | null {
  const original = resolve(repoPath)
  const hostPrefix = '/home/alexandre/codigofonte/'
  const containerPrefix = '/data/workspace/projects/codigofonte/'
  if (!original.startsWith(hostPrefix)) return null
  return resolve(containerPrefix, original.slice(hostPrefix.length))
}

export type ProjectLayout = 'monorepo' | 'standalone'

/** Chave de exclusão mútua da integração, estável entre namespaces host/API. */
export function integrationResourceKey(input: { projectLayout?: ProjectLayout | null; repoPath?: string | null; projectSlug?: string | null }): string {
  if (input.projectLayout === 'standalone') {
    const path = resolve(String(input.repoPath ?? '').trim())
    const mapped = mapHostRepoPathToContainer(path)
    return `repo:${resolve(mapped ?? path)}`
  }
  return `project:${String(input.projectSlug ?? '').trim()}:integration`
}

export interface StandaloneRepoMapping {
  projectId: number | string
  projectSlug?: string | null
  repoPath: string | null
  repoPathHost?: string | null
}

/** Valida o par persistido sem assumir que o caminho do host existe na API. */
export async function validateStandaloneRepoMappings(entries: StandaloneRepoMapping[]): Promise<void> {
  for (const entry of entries) {
    const containerPath = String(entry.repoPath ?? '').trim()
    const hostPath = String(entry.repoPathHost ?? '').trim()
    const candidates = [...new Set([
      containerPath,
      hostPath ? mapHostRepoPathToContainer(hostPath) : null,
      containerPath ? mapHostRepoPathToContainer(containerPath) : null,
    ].filter((value): value is string => Boolean(value)).map(value => resolve(value)))]
    let accessible: string | null = null
    for (const candidate of candidates) {
      try {
        await access(candidate)
        await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: candidate })
        accessible = candidate
        break
      } catch { /* tenta o próximo namespace */ }
    }
    if (!accessible) {
      throw new Error(`repo_inacessivel: projeto ${entry.projectSlug ?? entry.projectId} não acessível no container (repo_path=${containerPath || '(ausente)'}, repo_path_host=${hostPath || '(ausente)'})`)
    }
  }
}

/** Prepara um worktree isolado sem alterar o checkout da branch base. */
export class GitWorktreePreparer {
  constructor(private readonly root: string) {}

  async prepare(input: { taskId: string; subtaskId: number; repoPath: string; repoPathHost?: string | null; projectLayout?: ProjectLayout | null; baseBranch: string; lineageFallbackBase?: string | null }): Promise<PreparedWorktree> {
    if (!input.repoPath || !input.baseBranch) throw new Error('Projeto sem repo_path ou branch_trabalho configurados')
    const repoPath = await this.resolveRepoPath(input.repoPath, input.repoPathHost, input.projectLayout)
    await this.assertGitAvailable()
    // GF6: linhagem feat — garante o ref local antes de criar a integração a partir dela.
    const lineageRef = await this.ensureFeatureLineageRef(repoPath, input.baseBranch, input.lineageFallbackBase)
    const safeTaskId = input.taskId.replace(/[^a-zA-Z0-9._-]/g, '-')
    // `motor-v3` já é uma branch histórica; Git não permite refs filhas de
    // uma branch existente (`motor-v3/...`). O runtime usa namespace próprio.
    const taskBranch = `motor-v3-work/integration-${safeTaskId}`
    const integrationPath = resolve(this.root, safeTaskId, 'integration')
    // Seed verificado contra origin/<base> ANTES de semear (classe 3678/3680/
    // 3689-3692): sem ref local obsoleto atrás da base promovida.
    await this.ensureSeedCurrentWithOriginBase({ taskId: input.taskId, repoPath, baseBranch: input.baseBranch, seedBranch: taskBranch, integrationPath })
    const integration = await this.prepareNamedWorktree(repoPath, input.baseBranch, taskBranch, integrationPath, input.taskId)
    const branch = `motor-v3-work/subtask-${safeTaskId}-${input.subtaskId}-a1`
    const path = resolve(this.root, safeTaskId, String(input.subtaskId), 'a1')
    await mkdir(dirname(path), { recursive: true })

    const recoveries = [...integration.recoveries]
    const artifactSalvage = integration.artifactSalvage ? [...integration.artifactSalvage] : []
    const existingCommit = await this.existingWorktreeCommit(repoPath, path, branch)
    if (existingCommit) return { path, branch, baseCommit: existingCommit, integrationPath, integrationBranch: taskBranch, recoveries, artifactSalvage, lineageRef }
    if (await this.exists(path) || await this.isRegisteredWorktree(repoPath, path)) {
      const salvage = await this.removeBrokenSubtaskWorktree(input.taskId, repoPath, path)
      if (salvage) {
        artifactSalvage.push(salvage)
        recoveries.push({ reasonCode: 'worktree_artifact_salvaged', path, action: 'removed_and_pruned', branch, artifactSalvage: salvage })
      }
      recoveries.push({ reasonCode: 'corrupt_subtask_worktree', path, action: 'removed_and_pruned', branch })
    }

    const { stdout } = await execFileAsync('git', ['rev-parse', taskBranch], { cwd: repoPath })
    const baseCommit = stdout.trim()
    const branchExists = await this.branchExists(repoPath, branch)
    if (branchExists) {
      if (await this.branchHasWorktree(repoPath, branch) || !await this.branchResolvesToCommit(repoPath, branch)) {
        const salvage = await this.removeBranchWorktrees(input.taskId, repoPath, branch)
        artifactSalvage.push(...salvage)
        for (const report of salvage) recoveries.push({ reasonCode: 'worktree_artifact_salvaged', path: report.worktreePath, action: 'removed_and_pruned', branch, artifactSalvage: report })
        await this.deleteBranch(repoPath, branch)
        recoveries.push({ reasonCode: 'discarded_residual_branch', path, action: 'deleted_branch', branch })
        await execFileAsync('git', ['worktree', 'add', '-b', branch, path, baseCommit], { cwd: repoPath })
      } else {
        await execFileAsync('git', ['worktree', 'add', path, branch], { cwd: repoPath })
        recoveries.push({ reasonCode: 'reused_residual_branch', path, action: 'reused_branch', branch })
      }
    } else {
      await execFileAsync('git', ['worktree', 'add', '-b', branch, path, baseCommit], { cwd: repoPath })
    }
    return { path, branch, baseCommit, integrationPath, integrationBranch: taskBranch, recoveries, artifactSalvage, lineageRef }
  }

  async prepareIntegration(input: { taskId: string; repoPath: string; repoPathHost?: string | null; projectLayout?: ProjectLayout | null; baseBranch: string; subtaskId?: number; lineageFallbackBase?: string | null }): Promise<PreparedWorktree> {
    const repoPath = await this.resolveRepoPath(input.repoPath, input.repoPathHost, input.projectLayout)
    await this.assertGitAvailable()
    // GF6: linhagem feat — o ref local é garantido antes de qualquer criação/sync.
    const lineageRef = await this.ensureFeatureLineageRef(repoPath, input.baseBranch, input.lineageFallbackBase)
    const safeTaskId = input.taskId.replace(/[^a-zA-Z0-9._-]/g, '-')
    const branch = `motor-v3-work/integration-${safeTaskId}`
    const path = resolve(this.root, safeTaskId, 'integration')
    // Seed verificado contra origin/<base> ANTES do sync de linhagem e da
    // criação/reuso da integração (classe 3678/3680/3689-3692): se a branch
    // já existe mas está atrás do tip real, avança com fast-forward; se a
    // integração ainda não existe, o prepareNamedWorktree abaixo nasce do
    // ref efetivamente verificado (ou de origin/<base> quando o ref local
    // ficou obsoleto e foi descartado).
    await this.ensureSeedCurrentWithOriginBase({ taskId: input.taskId, repoPath, baseBranch: input.baseBranch, seedBranch: branch, integrationPath: path })
    // Outras tarefas promovem código na base enquanto esta ainda está em
    // desenvolvimento. Sem sincronizar a linhagem antes do baseline, a subtarefa
    // é programada (e testada) sobre um checkout que não contém o que já foi
    // promovido — pré-condições de escopo ficam impossíveis de atender.
    const lineage = input.subtaskId != null
      ? await this.syncLineageWithBase({
        taskId: input.taskId,
        repoPath,
        baseBranch: input.baseBranch,
        subtaskId: input.subtaskId,
        safeTaskId,
        integrationBranch: branch,
        integrationPath: path,
      })
      : undefined
    const prepared = await this.prepareNamedWorktree(repoPath, input.baseBranch, branch, path, input.taskId)
    // Bloqueio 5466/s2605: sinal de sujeira EXPOSTO no resultado (fonte única).
    // O sync de linhagem só detecta `integration_worktree_dirty` quando havia
    // base nova para mesclar; o invariante de baseline limpo precisa do estado
    // em TODO re-preparo (inclusive up_to_date e sem subtaskId), daí a medição
    // direta aqui — um `git status` barato que substitui qualquer shell-out do
    // consumidor.
    const integrationDirty = await this.worktreeDirtyStatus(path)
    return { path, branch, baseCommit: prepared.commit, integrationPath: path, integrationBranch: branch, recoveries: prepared.recoveries, artifactSalvage: prepared.artifactSalvage, lineage, lineageRef, integrationDirty }
  }

  /**
   * Estado do working tree de um worktree (porcelain com untracked incluído).
   * Pastas ignoradas (.gitignore — ex.: node_modules) NÃO contam como sujeira:
   * exatamente o escopo que `persistBaselineCorrection` commita (`git add -A`).
   * Falha de leitura degrada como limpo (paridade com `isDirty` histórico).
   */
  async worktreeDirtyStatus(worktreePath: string): Promise<IntegrationWorktreeStatus> {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: worktreePath, encoding: 'utf8' })
      const entries = stdout.split('\n').map(line => line.trim()).filter(Boolean)
      return { dirty: entries.length > 0, entries }
    } catch {
      return { dirty: false, entries: [] }
    }
  }

  /**
   * GF6: garante o ref local `feat/<slug>` quando a base efetiva da tarefa é a
   * branch da funcionalidade. Segue o padrão de idempotência do
   * `ensureFeatureBranch` (GF4): ref existente nunca é resetada nem movida;
   * ausente → criada da base_branch da entidade (`lineageFallbackBase`) ou, na
   * impossibilidade dela, de `origin/feat/<slug>` (fetch best-effort). Corrida
   * ("already exists") é re-execução bem-sucedida, não erro. Base que não é
   * feat retorna imediatamente sem executar nenhum comando git — a sequência
   * histórica permanece byte a byte para tarefa sem vínculo.
   */
  private async ensureFeatureLineageRef(repoPath: string, baseBranch: string, lineageFallbackBase?: string | null): Promise<string | undefined> {
    if (!baseBranch.startsWith('feat/')) return undefined
    normalizeFeatureSlug(baseBranch.slice('feat/'.length), 'funcionalidade_slug')
    if (await this.branchExists(repoPath, baseBranch)) return baseBranch
    let source: string | null = null
    const fallback = lineageFallbackBase ? String(lineageFallbackBase).trim() : ''
    if (fallback && await this.refExists(repoPath, fallback)) {
      source = await this.revParse(repoPath, fallback)
    }
    if (!source) {
      await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repoPath }).catch(() => undefined)
      if (await this.refExists(repoPath, `origin/${baseBranch}`)) source = await this.revParse(repoPath, `origin/${baseBranch}`)
    }
    if (!source) throw new Error(`lineage_base_indisponivel: não foi possível criar ${baseBranch} em ${repoPath} (sem base da entidade e sem origin/${baseBranch})`)
    try {
      await execFileAsync('git', ['branch', baseBranch, source], { cwd: repoPath })
    } catch (error) {
      if (!/already exists/i.test(describeError(error))) throw error
    }
    // Ref já existente e ANTERIOR ao tip de origin/<feat>: a semente nasceria
    // obsoleta (classe 3678/3680/3689-3692). Best-effort — jamais movimentar o
    // checkout compartilhado da base: fast-forward da ref no repositório só
    // quando a feat não tem worktree registrado; checkout compartilhado atrás
    // ou ref com checkout em worktree → StaleIntegrationSeedError para o
    // preflight bloquear com motivo acionável.
    const originRef = `origin/${baseBranch}`
    if (await this.refExists(repoPath, originRef) && !(await this.isAncestor(repoPath, originRef, baseBranch))) {
      const seedCommit = await this.revParse(repoPath, baseBranch)
      const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: repoPath }).catch(() => ({ stdout: '' }))
      if (headRef.trim() === baseBranch) {
        throw new StaleIntegrationSeedError('feat-lineage', baseBranch, seedCommit, originRef, 'checkout compartilhado da feat está atrás de origin e não pode ser movimentado fora de um worktree exclusivo')
      }
      if (await this.branchHasWorktree(repoPath, baseBranch)) {
        throw new StaleIntegrationSeedError('feat-lineage', baseBranch, seedCommit, originRef, 'feat com checkout em worktree e sem caminho seguro de fast-forward')
      }
      try {
        await execFileAsync('git', ['branch', '-f', baseBranch, originRef], { cwd: repoPath })
      } catch (error) {
        throw new StaleIntegrationSeedError('feat-lineage', baseBranch, seedCommit, originRef, describeError(error))
      }
      const advanced = await this.revParse(repoPath, baseBranch)
      if (advanced !== seedCommit) console.warn(`[GitWorktreePreparer] stale_feat_lineage_advanced: ${baseBranch} avançou ${seedCommit.slice(0, 8)} → ${advanced.slice(0, 8)} até ${originRef}`)
    }
    return baseBranch
  }

  /**
   * Garante que o ref usado para semear worktree/integração não nasce atrás
   * do tip de `origin/<base>` da entidade (classe de bloqueios 3678/3680/
   * 3689-3692: semente obsoleta + `integration_unavailable` no boot → replay
   * linear de linhagem já promovida → conflito artificial em
   * `migrations/meta/_journal.json`).
   *
   * Regras:
   * - sem `origin/<base>` resolvível ou fetch indisponível → degradação
   *   explícita ao comportamento atual com reasonCode logado (nunca bloqueia
   *   por falta de remote);
   * - ref-semente INEXISTENTE: é criado — de `origin/<base>` quando o ref
   *   local informado está atrás (evita semear de ref obsoleto); ref local
   *   inexistente → o preparador segue o caminho histórico (com log);
   * - ref-semente existente ATRÁS do tip da base: a decisão de avançar é do
   *   sync de linhagem (`syncIntegrationBranch` — avanço implícito quando não
   *   há trabalho próprio, merge quando há); a verificação de seed não
   *   movimenta ref com trabalho do programador nem duplica o sync;
   * - ref-semente existente que CONTÉM a base (tip ou adiante) → nada a fazer.
   */
  private async ensureSeedCurrentWithOriginBase(input: { taskId: string; repoPath: string; baseBranch: string; seedBranch: string; integrationPath?: string }): Promise<void> {
    const { taskId, repoPath, baseBranch, seedBranch } = input
    const originRef = `origin/${baseBranch}`
    let fetchAvailable = true
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repoPath })
    } catch (error) {
      fetchAvailable = false
      console.warn(`[GitWorktreePreparer] fetch_unavailable ao verificar seed ${seedBranch} contra ${originRef} (taskId=${taskId}): ${describeError(error)}`)
    }
    if (!await this.refExists(repoPath, originRef)) {
      console.warn(`[GitWorktreePreparer] origin_unresolved: ${originRef} ${fetchAvailable ? 'inexistente após fetch' : 'e fetch indisponível'}; seed ${seedBranch} segue sem verificação (taskId=${taskId})`)
    }
    if (await this.branchExists(repoPath, seedBranch)) return
    // Semente inexistente: criar do tip real quando o ref local informado
    // está atrás — nunca semear de ref obsoleto.
    // Fonte do seed: tip real de origin/<base> quando resolvível e o ref local
    // informado está atrás; caso contrário, o ref local (sequência histórica).
    const hasOrigin = await this.refExists(repoPath, originRef)
    const localExists = await this.refExists(repoPath, baseBranch)
    const localBehind = hasOrigin && localExists && !(await this.isAncestor(repoPath, originRef, baseBranch))
    const seedSource = localBehind ? originRef : baseBranch
    if (localBehind) {
      console.warn(`[GitWorktreePreparer] stale_seed_ref: ref local ${baseBranch} atrás de ${originRef}; seed ${seedBranch} criado do tip real (taskId=${taskId})`)
    }
    try {
      await execFileAsync('git', ['branch', seedBranch, seedSource], { cwd: repoPath })
    } catch (error) {
      if (!/already exists/i.test(describeError(error))) throw error
    }
  }

  /**
   * Sincroniza a linhagem da tarefa (integração + worktree da subtarefa) com a
   * base promovida antes de programar/baseline da subtarefa.
   *
   * Regras de segurança:
   * - nunca toca em linhagem com commits próprios da subtarefa ou com worktree
   *   sujo (trabalho do programador é preservado; o sync simplesmente não ocorre);
   * - merge sempre no worktree exclusivo da integração, jamais no checkout da base;
   * - conflito não é engolido: vira {@link IntegrationBaseSyncConflictError} com o
   *   merge abortado, para o motor bloquear em preflight com motivo acionável;
   * - `fetch` indisponível (sem remote/rede) degrada para `skipped`, preservando o
   *   comportamento anterior.
   */
  private async syncLineageWithBase(input: {
    taskId: string
    repoPath: string
    baseBranch: string
    subtaskId: number
    safeTaskId: string
    integrationBranch: string
    integrationPath: string
  }): Promise<LineageSyncReport> {
    const { taskId, repoPath, baseBranch, subtaskId, safeTaskId, integrationBranch, integrationPath } = input
    if (baseBranch.startsWith('feat/')) return this.syncFeatureLineageWithBase(input)
    const baseRef = `origin/${baseBranch}`
    const subtaskBranch = `motor-v3-work/subtask-${safeTaskId}-${subtaskId}-a1`
    const subtaskPath = resolve(this.root, safeTaskId, String(subtaskId), 'a1')
    if (!await this.branchExists(repoPath, integrationBranch)) {
      return { status: 'skipped', reason: 'integration_unavailable', baseRef }
    }
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repoPath })
    } catch (error) {
      return { status: 'skipped', reason: 'fetch_unavailable', baseRef, detail: describeError(error) }
    }
    if (!await this.refExists(repoPath, baseRef)) return { status: 'skipped', reason: 'fetch_unavailable', baseRef }
    const integrationCommitBefore = await this.revParse(repoPath, integrationBranch)
    if (await this.isAncestor(repoPath, baseRef, integrationBranch)) {
      return { status: 'up_to_date', baseRef, integrationCommit: integrationCommitBefore }
    }
    if (await this.branchExists(repoPath, subtaskBranch) && await this.countCommits(repoPath, `${integrationBranch}..${subtaskBranch}`) > 0) {
      return { status: 'skipped', reason: 'subtask_has_commits', baseRef, integrationCommit: integrationCommitBefore }
    }
    if (await this.exists(subtaskPath) && await this.isDirty(subtaskPath)) {
      return { status: 'skipped', reason: 'subtask_worktree_dirty', baseRef, integrationCommit: integrationCommitBefore }
    }
    if (await this.exists(integrationPath) && await this.isDirty(integrationPath)) {
      return { status: 'skipped', reason: 'integration_worktree_dirty', baseRef, integrationCommit: integrationCommitBefore }
    }
    let outcome: 'merged' | 'up_to_date' | 'skipped'
    try {
      outcome = await this.syncIntegrationBranch({ taskId, repoPath, baseBranch })
    } catch (error) {
      throw new IntegrationBaseSyncConflictError(taskId, integrationBranch, baseRef, describeError(error))
    }
    if (outcome === 'skipped') return { status: 'skipped', reason: 'integration_unavailable', baseRef, integrationCommit: integrationCommitBefore }
    const integrationCommit = await this.revParse(repoPath, integrationBranch)
    const advanced = await this.fastForwardSubtaskLineage(repoPath, integrationBranch, integrationCommit, subtaskBranch, subtaskPath)
    return {
      status: outcome === 'merged' ? 'merged' : 'up_to_date',
      baseRef,
      integrationCommit,
      subtaskCommit: advanced.commit,
      reason: advanced.reason,
    }
  }

  /**
   * GF6: sync de linhagem quando a base efetiva é a branch da funcionalidade
   * (`feat/<slug>`). Espelha a sequência histórica com as duas diferenças
   * previstas na especificação:
   * - a fonte do merge é `origin/feat/<slug>` quando fetch best-effort a
   *   disponibiliza; caso contrário usa o ref local (garantido por
   *   `ensureFeatureLineageRef` no chamador) — sem origin não há exceção nem
   *   bloqueio de preflight;
   * - no modo degradado (apenas ref local), falha do merge vira
   *   `skipped/lineage_local_conflict` em vez de
   *   {@link IntegrationBaseSyncConflictError}. Com origin/feat disponível, a
   *   semântica de conflito é idêntica ao fluxo da base.
   */
  private async syncFeatureLineageWithBase(input: {
    taskId: string
    repoPath: string
    baseBranch: string
    subtaskId: number
    safeTaskId: string
    integrationBranch: string
    integrationPath: string
  }): Promise<LineageSyncReport> {
    const { taskId, repoPath, baseBranch, subtaskId, safeTaskId, integrationBranch, integrationPath } = input
    const fetched = await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repoPath })
      .then(() => true, () => false)
    const originRef = `origin/${baseBranch}`
    const hasOriginLineage = fetched && await this.refExists(repoPath, originRef)
    const baseRef = hasOriginLineage ? originRef : baseBranch
    const subtaskBranch = `motor-v3-work/subtask-${safeTaskId}-${subtaskId}-a1`
    const subtaskPath = resolve(this.root, safeTaskId, String(subtaskId), 'a1')
    if (!await this.branchExists(repoPath, integrationBranch)) {
      return { status: 'skipped', reason: 'integration_unavailable', baseRef }
    }
    const integrationCommitBefore = await this.revParse(repoPath, integrationBranch)
    if (await this.isAncestor(repoPath, baseRef, integrationBranch)) {
      return { status: 'up_to_date', baseRef, integrationCommit: integrationCommitBefore }
    }
    if (await this.branchExists(repoPath, subtaskBranch) && await this.countCommits(repoPath, `${integrationBranch}..${subtaskBranch}`) > 0) {
      return { status: 'skipped', reason: 'subtask_has_commits', baseRef, integrationCommit: integrationCommitBefore }
    }
    if (await this.exists(subtaskPath) && await this.isDirty(subtaskPath)) {
      return { status: 'skipped', reason: 'subtask_worktree_dirty', baseRef, integrationCommit: integrationCommitBefore }
    }
    if (await this.exists(integrationPath) && await this.isDirty(integrationPath)) {
      return { status: 'skipped', reason: 'integration_worktree_dirty', baseRef, integrationCommit: integrationCommitBefore }
    }
    let outcome: 'merged' | 'up_to_date' | 'skipped'
    try {
      outcome = await this.syncIntegrationBranch({ taskId, repoPath, baseBranch })
    } catch (error) {
      if (!hasOriginLineage) {
        return { status: 'skipped', reason: 'lineage_local_conflict', baseRef, integrationCommit: integrationCommitBefore, detail: describeError(error) }
      }
      throw new IntegrationBaseSyncConflictError(taskId, integrationBranch, baseRef, describeError(error))
    }
    if (outcome === 'skipped') return { status: 'skipped', reason: 'integration_unavailable', baseRef, integrationCommit: integrationCommitBefore }
    const integrationCommit = await this.revParse(repoPath, integrationBranch)
    const advanced = await this.fastForwardSubtaskLineage(repoPath, integrationBranch, integrationCommit, subtaskBranch, subtaskPath)
    return {
      status: outcome === 'merged' ? 'merged' : 'up_to_date',
      baseRef,
      integrationCommit,
      subtaskCommit: advanced.commit,
      reason: advanced.reason,
    }
  }

  /**
   * Avança a linhagem da subtarefa para a integração já sincronizada. Só existe
   * fast-forward: commits próprios e worktree sujo foram descartados antes pelo
   * chamador, e HEAD fora da branch esperada não é movimentado.
   */
  private async fastForwardSubtaskLineage(
    repoPath: string,
    integrationBranch: string,
    integrationCommit: string,
    subtaskBranch: string,
    subtaskPath: string,
  ): Promise<{ commit?: string; reason?: LineageSkipReason }> {
    if (await this.exists(subtaskPath) && await this.isRegisteredWorktree(repoPath, subtaskPath)) {
      const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: subtaskPath })
        .catch(() => ({ stdout: '' }))
      if (headRef.trim() !== `refs/heads/${subtaskBranch}`) return { reason: 'subtask_worktree_detached' }
      try {
        await execFileAsync('git', ['merge', '--ff-only', integrationBranch], { cwd: subtaskPath })
      } catch {
        return { reason: 'subtask_fast_forward_failed' }
      }
      return { commit: await this.revParse(repoPath, subtaskBranch) }
    }
    if (await this.branchExists(repoPath, subtaskBranch)) {
      await execFileAsync('git', ['branch', '-f', subtaskBranch, integrationBranch], { cwd: repoPath })
      return { commit: integrationCommit }
    }
    return {}
  }

  private async refExists(repoPath: string, ref: string): Promise<boolean> {
    return execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repoPath })
      .then(() => true, () => false)
  }

  private async isAncestor(repoPath: string, candidate: string, branch: string): Promise<boolean> {
    return execFileAsync('git', ['merge-base', '--is-ancestor', candidate, branch], { cwd: repoPath })
      .then(() => true, () => false)
  }

  private async revParse(repoPath: string, ref: string): Promise<string> {
    const { stdout } = await execFileAsync('git', ['rev-parse', ref], { cwd: repoPath })
    return stdout.trim()
  }

  private async countCommits(repoPath: string, range: string): Promise<number> {
    const { stdout } = await execFileAsync('git', ['rev-list', '--count', range], { cwd: repoPath })
      .catch(() => ({ stdout: '0' }))
    return Number(stdout.trim() || 0)
  }

  private async isDirty(worktreePath: string): Promise<boolean> {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: worktreePath })
      .catch(() => ({ stdout: '' }))
    return stdout.trim() !== ''
  }

  private async prepareNamedWorktree(repoPath: string, baseRef: string, branch: string, path: string, taskId?: string): Promise<{ commit: string; recoveries: WorktreeRecovery[]; artifactSalvage: WorktreeArtifactSalvage[] }> {
    await mkdir(dirname(path), { recursive: true })
    const recoveries: WorktreeRecovery[] = []
    const existingCommit = await this.existingWorktreeCommit(repoPath, path, branch)
    const artifactSalvage: WorktreeArtifactSalvage[] = []
    if (existingCommit) return { commit: existingCommit, recoveries, artifactSalvage }
    if (await this.exists(path)) {
      // Bloqueio 5343 (tarefa catalogo-config-flags-revisao-1): pasta órfã de
      // integração que ainda contém o conteúdo da entrega anterior NÃO pode ser
      // descartada às cegas. O trabalho não commitado é salvo em .motor-artifacts
      // antes do rename para quarentena; se a recuperação falhar, nada é movido
      // e o erro aparece alto (o fluxo histórico segue intacto).
      let quarantinePath: string
      try {
        // Salvamento defensivo best-effort: qualquer falha aqui NÃO pode impedir a
        // quarentena (o rename preserva o conteúdo em disco; sem ele o prepare
        // quebraria e a tarefa ficaria presa pior do que estava).
        const salvage = await this.salvageDirtyWorktree(taskId ?? '', dirname(path), path).catch((error) => {
          console.warn(`[GitWorktreePreparer] salvage órfão de integração ${path} falhou (seguindo com quarentena): ${describeError(error)}`)
          return null
        })
        if (salvage) artifactSalvage.push(salvage)
        quarantinePath = await this.quarantine(path)
      } catch (error) {
        console.warn(`[GitWorktreePreparer] Falha ao salvar/quarentenar diretório órfão de integração ${path}: ${describeError(error)}`)
        throw error
      }
      recoveries.push({ reasonCode: 'orphan_integration_directory', path, action: 'quarantined', branch, quarantinePath })
    }
    if (await this.isRegisteredWorktree(repoPath, path)) {
      const salvage = await this.removeOrphanedWorktree(taskId, repoPath, path)
      if (salvage) {
        artifactSalvage.push(salvage)
        recoveries.push({ reasonCode: 'worktree_artifact_salvaged', path, action: 'removed_and_pruned', branch, artifactSalvage: salvage })
      }
      recoveries.push({ reasonCode: 'orphan_worktree_registration', path, action: 'removed_and_pruned', branch })
    }
    const branchExists = await this.branchExists(repoPath, branch)
    // Se a branch não existe e não é uma branch de integração nova (baseRef não é uma branch válida),
    // significa que o ambiente foi perdido e não pode ser recriado
    if (!branchExists && taskId && branch.includes('integration')) {
      // Verificar se a baseRef também não existe (ambiente completamente perdido)
      const baseExists = await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${baseRef}`], { cwd: repoPath })
        .then(() => true, () => false)
      if (!baseExists) {
        throw new IntegrationBranchMissingError(taskId, branch)
      }
    }
    try {
      if (branchExists) {
        await execFileAsync('git', ['worktree', 'add', path, branch], { cwd: repoPath })
      } else {
        await execFileAsync('git', ['worktree', 'add', '-b', branch, path, baseRef], { cwd: repoPath })
      }
    } catch (error: any) {
      const message = String(error?.stderr ?? error?.message ?? '')
      // Worktree registrado mas pasta física ausente (foi deletada manualmente)
      if (/missing but already registered worktree|already registered worktree/i.test(message)) {
        console.warn(`[GitWorktreePreparer] Worktree órfão detectado: ${path} — removendo registro e recriando`)
        const salvage = await this.removeOrphanedWorktree(taskId, repoPath, path)
        if (salvage) {
          artifactSalvage.push(salvage)
          recoveries.push({ reasonCode: 'worktree_artifact_salvaged', path, action: 'removed_and_pruned', branch, artifactSalvage: salvage })
        }
        // Tentar novamente após limpar o registro órfão
        if (branchExists) {
          await execFileAsync('git', ['worktree', 'add', path, branch], { cwd: repoPath })
        } else {
          await execFileAsync('git', ['worktree', 'add', '-b', branch, path, baseRef], { cwd: repoPath })
        }
      } else {
        throw error
      }
    }
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path })
    return { commit: stdout.trim(), recoveries, artifactSalvage }
  }

  /**
   * Remove um worktree órfão (registrado mas com pasta física ausente).
   * Usa `git worktree remove --force` que limpa tanto o registro quanto o caminho (se existir).
   */
  private async removeOrphanedWorktree(taskId: string | undefined, repoPath: string, path: string): Promise<WorktreeArtifactSalvage | null> {
    const salvage = taskId && await this.salvageDirtyWorktree(taskId, resolve(this.root, taskId.replace(/[^a-zA-Z0-9._-]/g, '-')), path)
    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', path], { cwd: repoPath })
    } catch {
      // Se o worktree remove falhar (caminho já não existe), tentar prune
      await execFileAsync('git', ['worktree', 'prune'], { cwd: repoPath })
    }
    return salvage || null
  }

  private async removeBrokenSubtaskWorktree(taskId: string, repoPath: string, path: string): Promise<WorktreeArtifactSalvage | null> {
    const salvage = await this.removeOrphanedWorktree(taskId, repoPath, path)
    await rm(path, { recursive: true, force: true })
    await execFileAsync('git', ['worktree', 'prune'], { cwd: repoPath })
    return salvage
  }

  private async quarantine(path: string): Promise<string> {
    const candidate = `${path}.orphan-${Date.now()}`
    let quarantinePath = candidate
    let suffix = 0
    while (await this.exists(quarantinePath)) quarantinePath = `${candidate}-${++suffix}`
    await rename(path, quarantinePath)
    return quarantinePath
  }

  /**
   * Limpeza idempotente pós-deploy: remove APENAS os worktrees registrados cujo
   * caminho está sob `{root}/{safeTaskId}/`, as branches motor-v3-work da tarefa e,
   * por fim, o diretório da tarefa (mesmo com conteúdo não registrado pelo Git).
   * Idempotente: worktrees/branches já removidos e diretório inexistente não lançam erro.
   */
  async cleanup(taskId: string, repoPath: string): Promise<WorktreeCleanupReport> {
    await this.assertGitAvailable()
    const repo = await this.resolveRepoPath(repoPath)
    const safeTaskId = taskId.replace(/[^a-zA-Z0-9._-]/g, '-')
    const taskRoot = resolve(this.root, safeTaskId)
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repo })
    const underTask = stdout.split('\n')
      .filter(line => line.startsWith('worktree '))
      .map(line => resolve(line.slice('worktree '.length).trim()))
      .filter(path => path === taskRoot || path.startsWith(`${taskRoot}/`))
    let removed = 0
    const artifactSalvage: WorktreeArtifactSalvage[] = []
    for (const path of underTask) {
      const salvage = await this.salvageDirtyWorktree(taskId, taskRoot, path)
      if (salvage) artifactSalvage.push(salvage)
      await execFileAsync('git', ['worktree', 'remove', '--force', path], { cwd: repo })
      removed++
    }
    // Git não permite refs filhas de uma branch existente; o namespace real é motor-v3-work.
    let branches = await this.deleteBranch(repo, `motor-v3-work/integration-${safeTaskId}`)
    const { stdout: subtaskBranches } = await execFileAsync('git', ['branch', '--list', '--format=%(refname:short)', `motor-v3-work/subtask-${safeTaskId}-*`], { cwd: repo })
    for (const name of subtaskBranches.split('\n').map(line => line.trim()).filter(Boolean)) {
      branches += await this.deleteBranch(repo, name)
    }
    await rm(taskRoot, { recursive: true, force: true })
    console.log(`[Motor v3] Worktree cleanup taskId=${taskId} removed=${removed} branches=${branches}`)
    // Mantém compatibilidade com consumidores/testes que comparam apenas os
    // contadores legados, sem esconder o relatório dos novos consumidores.
    const report = { removed, branches } as WorktreeCleanupReport
    Object.defineProperty(report, 'artifactSalvage', { value: artifactSalvage, enumerable: false })
    return report
  }

  /**
   * Copia arquivos ainda não commitados para fora de taskRoot antes que o git
   * e a remoção final destruam o worktree. Falhas são registradas no relatório
   * e não impedem o cleanup best-effort vigente.
   */
  private async salvageDirtyWorktree(taskId: string, taskRoot: string, worktreePath: string): Promise<WorktreeArtifactSalvage | null> {
    let status: string
    try {
      const result = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: worktreePath, encoding: 'utf8' })
      status = result.stdout
    } catch (error) {
      return {
        worktreePath,
        artifactRoot: resolve(this.root, '.motor-artifacts', taskId.replace(/[^a-zA-Z0-9._-]/g, '-')),
        files: [],
        errors: [{ path: worktreePath, error: describeError(error) }],
      }
    }
    if (!status.trim()) return null

    const worktreeName = relative(taskRoot, worktreePath) || 'root'
    const artifactRoot = resolve(this.root, '.motor-artifacts', taskId.replace(/[^a-zA-Z0-9._-]/g, '-'), worktreeName)
    const report: WorktreeArtifactSalvage = { worktreePath, artifactRoot, files: [], errors: [] }
    for (const line of status.split('\n').filter(Boolean)) {
      const relativePath = line.slice(3).trim()
      if (!relativePath || /^(D.|.D)/.test(line.slice(0, 2))) continue
      const sourcePath = resolve(worktreePath, relativePath)
      if (sourcePath !== worktreePath && !sourcePath.startsWith(`${worktreePath}/`)) {
        report.errors.push({ path: relativePath, error: 'caminho fora do worktree ignorado' })
        continue
      }
      const artifactPath = resolve(artifactRoot, relativePath)
      try {
        await mkdir(dirname(artifactPath), { recursive: true })
        await cp(sourcePath, artifactPath, { recursive: true, force: true })
        report.files.push({ sourcePath, artifactPath })
      } catch (error) {
        report.errors.push({ path: relativePath, error: describeError(error) })
      }
    }
    return report
  }

  /**
   * Atualiza uma integração interrompida a partir da base já promovida.
   * Não recria artefatos: sem worktree registrado ou sem branch, a tarefa é
   * ignorada. O merge acontece no worktree exclusivo da integração, jamais no
   * checkout compartilhado da base, e é abortado se qualquer etapa falhar.
   */
  /**
   * Bloqueio 5343 (tarefa catalogo-config-flags-revisao-1/2323): antes do replay
   * de verificação, a branch/worktree de integração pode ter ficado SUCIA com o
   * conteúdo da entrega anterior commitada num commit que não está na base nem
   * nos pais registrados do tip (ex.: tentativa interrompida após o commit de
   * integração e antes da promoção). Nesse estado o `git cherry` reporta o patch
   * como pendente (`+`) e o cherry-pick colide contra o próprio conteúdo já
   * presente — conflito modify/delete em loop até esgotar as tentativas.
   *
   * Recuperação determinística: quando a integration branch existe mas NÃO é
   * ancestral da base promovida E está limpa (sem trabalho não commitado), ela é
   * recriada a partir de origin/<base> com reset --hard. O conteúdo da entrega
   * anterior é preservado no objeto Git (branch antiga reapontável via reflog /
   * salvage) e o replay posterior reaplica os patches pendentes sobre uma base
   * honesta. Worktree sujo ou detached NUNCA é resetado aqui — nesses casos o
   * método retorna false e o fluxo histórico segue sem alteração.
   */
  async resetDirtyIntegrationToOriginBase(taskId: string, repoPath: string, baseBranch: string): Promise<{ status: 'reset' | 'no_action'; detail?: string }> {
    try {
      const repo = await this.resolveRepoPath(repoPath)
      const safeTaskId = taskId.replace(/[^a-zA-Z0-9._-]/g, '-')
      const branch = `motor-v3-work/integration-${safeTaskId}`
      const path = resolve(this.root, safeTaskId, 'integration')
      if (!await this.branchExists(repo, branch)) return { status: 'no_action', detail: 'integration_branch_missing' }
      // Só age quando a integração NÃO contém a base promovida: se já a contém,
      // o estado é legítimo e qualquer reset seria destrutivo.
      try {
        await execFileAsync('git', ['fetch', '--quiet', 'origin', baseBranch], { cwd: repo })
      } catch (error) {
        console.warn(`[GitWorktreePreparer] resetDirtyIntegrationToOriginBase: fetch ${baseBranch} falhou (${describeError(error)}); sem reset.`)
        return { status: 'no_action', detail: `fetch_unavailable: ${describeError(error)}` }
      }
      if (!await this.refExists(repo, `origin/${baseBranch}`)) {
        return { status: 'no_action', detail: 'origin_base_unresolved' }
      }
      if (await this.isAncestor(repo, `origin/${baseBranch}`, branch)) {
        return { status: 'no_action', detail: 'integration_already_contains_promoted_base' }
      }
      // Nunca descarta trabalho não commitado nem mexe em worktree detached/sujo.
      if (await this.exists(path) && await this.isRegisteredWorktree(repo, path) && await this.isDirty(path)) {
        console.warn(`[GitWorktreePreparer] resetDirtyIntegrationToOriginBase: integração ${branch} suja em ${path}; sem reset (trabalho do programador preservado).`)
        return { status: 'no_action', detail: 'integration_worktree_dirty' }
      }
      const salvage = await this.salvageDirtyWorktree(taskId, resolve(this.root, safeTaskId), path)
      try {
        await execFileAsync('git', ['worktree', 'prune'], { cwd: repo })
        await execFileAsync('git', ['worktree', 'remove', '--force', path], { cwd: repo }).catch(() => undefined)
        await rm(path, { recursive: true, force: true })
        // Branch recriada da base promovida; o conteúdo anterior permanece no objeto Git.
        await execFileAsync('git', ['branch', '-f', branch, `origin/${baseBranch}`], { cwd: repo })
        await mkdir(dirname(path), { recursive: true })
        await execFileAsync('git', ['worktree', 'add', path, branch], { cwd: repo })
      } catch (error) {
        console.warn(`[GitWorktreePreparer] resetDirtyIntegrationToOriginBase: falha ao recriar integração ${branch}: ${describeError(error)}`)
        throw error
      }
      void salvage // salvamento best-effort já ocorreu no disco (.motor-artifacts)
      console.log(`[Motor v3] Bloqueio-5343: integração ${branch} recriada de origin/${baseBranch} antes do replay (taskId=${taskId})`)
      return { status: 'reset' }
    } catch (error) {
      console.warn(`[GitWorktreePreparer] resetDirtyIntegrationToOriginBase falhou para taskId=${taskId}: ${describeError(error)}`)
      throw error
    }
  }

  async syncIntegrationBranch(input: IntegrationBranchSyncInput): Promise<'merged' | 'up_to_date' | 'skipped'> {
    await this.assertGitAvailable()
    const repo = await this.resolveRepoPath(input.repoPath)
    const safeTaskId = input.taskId.replace(/[^a-zA-Z0-9._-]/g, '-')
    const branch = `motor-v3-work/integration-${safeTaskId}`
    const path = resolve(this.root, safeTaskId, 'integration')
    const branchExists = await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo })
      .then(() => true, () => false)
    if (!branchExists) return 'skipped'
    // Branch existe mas o worktree esperado foi perdido (crash/remoção manual):
    // recriá-lo a partir da branch para que o merge da base não seja pulado
    // (correção task-p2-1245 — sync nunca mais depende do worktree pré-existente).
    if (!await this.isRegisteredWorktree(repo, path) || !await this.exists(path)) {
      try {
        await execFileAsync('git', ['worktree', 'prune'], { cwd: repo })
        await execFileAsync('git', ['worktree', 'add', path, branch], { cwd: repo })
      } catch (error) {
        console.warn(`[GitWorktreePreparer] syncIntegrationBranch: falha ao recriar worktree de integração ${path} (branch ${branch}): ${describeError(error)}`)
        return 'skipped'
      }
    }

    // A promoção faz push a partir de um worktree destacado e não movimenta a
    // ref local da base. Atualizar apenas a tracking ref preserva o checkout
    // compartilhado, mas garante que o merge usa a base realmente implantada.
    const isFeatureLineage = input.baseBranch.startsWith('feat/')
    let baseRef = `origin/${input.baseBranch}`
    try {
      await execFileAsync('git', ['fetch', 'origin', input.baseBranch], { cwd: repo })
    } catch (error) {
      // GF6: linhagem feat sem origin acessível degrada para o ref local (já
      // garantido pelo preparer). Bases de projeto seguem o comportamento
      // histórico: falha de fetch é exceção.
      if (!isFeatureLineage) throw error
    }
    if (isFeatureLineage && !await this.refExists(repo, baseRef)) {
      baseRef = input.baseBranch
      if (!await this.refExists(repo, baseRef)) return 'skipped'
    }
    const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: path }).catch(() => ({ stdout: '' }))
    if (headRef.trim() !== `refs/heads/${branch}`) {
      // Worktree detached OU branch já usada por outro worktree (checkout é
      // rejeitado: "is already used by worktree at ..." — incidente b3595,
      // 2026-11-29). Sem checkout, o merge --no-ff de origem externa falha
      // ("merge is not possible, multiple branches specified") e um merge
      // local não avança a ref. Recuperação: mover a ref para o commit já
      // apontado pelo worktree (mesma ref: sem conflito de exclusividade) e
      // resetar o worktree para ela. O merge subsequente avança a ref de
      // forma legítima. Best-effort por contrato do método (chamado em
      // syncInterruptedIntegrations): falha aqui é engolidida pelo chamador.
      try {
        const { stdout: headCommit } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path })
        if (!/^[a-f0-9]{7,64}$/i.test(headCommit.trim())) return 'skipped'
        const { stdout: refCommit } = await execFileAsync('git', ['rev-parse', branch], { cwd: repo })
        if (refCommit.trim() !== headCommit.trim()) {
          await execFileAsync('git', ['update-ref', `refs/heads/${branch}`, headCommit.trim()], { cwd: repo })
          await execFileAsync('git', ['reset', '--hard', 'HEAD'], { cwd: path })
        }
      } catch {
        return 'skipped'
      }
    }

    const baseAlreadyMerged = await execFileAsync('git', ['merge-base', '--is-ancestor', baseRef, branch], { cwd: repo })
      .then(() => true, () => false)
    if (baseAlreadyMerged) return 'up_to_date'

    try {
      await execFileAsync('git', ['merge', '--no-ff', '--no-commit', baseRef], { cwd: path })
      await execFileAsync('git', ['diff', '--check'], { cwd: path })
      await execFileAsync('git', ['commit', '--no-edit'], { cwd: path })
      return 'merged'
    } catch (error) {
      await execFileAsync('git', ['merge', '--abort'], { cwd: path }).catch(() => undefined)
      throw error
    }
  }

  /** Remove a branch se existir; retorna 1 quando removeu, 0 quando já não existia. */
  private async deleteBranch(repoPath: string, branch: string): Promise<number> {
    const exists = await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoPath })
      .then(() => true, () => false)
    if (!exists) return 0
    await execFileAsync('git', ['branch', '-D', branch], { cwd: repoPath })
    return 1
  }

  private async branchExists(repoPath: string, branch: string): Promise<boolean> {
    return execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoPath })
      .then(() => true, () => false)
  }

  private async branchResolvesToCommit(repoPath: string, branch: string): Promise<boolean> {
    return execFileAsync('git', ['rev-parse', '--verify', `${branch}^{commit}`], { cwd: repoPath })
      .then(() => true, () => false)
  }

  private async branchHasWorktree(repoPath: string, branch: string): Promise<boolean> {
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath })
    return stdout.split('\n\n').some(entry => entry.split('\n').includes(`branch refs/heads/${branch}`))
  }

  /** Libera uma branch de subtarefa que ainda ficou presa a um registro residual. */
  private async removeBranchWorktrees(taskId: string, repoPath: string, branch: string): Promise<WorktreeArtifactSalvage[]> {
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath })
    const paths = stdout.split('\n\n').flatMap(entry => {
      const lines = entry.split('\n')
      const worktree = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length)
      return worktree && lines.includes(`branch refs/heads/${branch}`) ? [worktree] : []
    })
    const salvage: WorktreeArtifactSalvage[] = []
    for (const path of paths) {
      const report = await this.removeBrokenSubtaskWorktree(taskId, repoPath, path)
      if (report) salvage.push(report)
    }
    return salvage
  }

  private async exists(path: string): Promise<boolean> {
    try { await stat(path); return true } catch { return false }
  }

  private async isRegisteredWorktree(repoPath: string, path: string): Promise<boolean> {
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath })
    return stdout.split('\n').some(line => line === `worktree ${path}`)
  }

  /**
   * Verifica se um worktree já existe e retorna o commit atual.
   *
   * Se o worktree estiver detached (HEAD não aponta para nenhuma branch),
   * faz checkout da branch esperada para garantir consistência. Isso evita
   * que o deploy capture commits incorretos quando o worktree ficou em
   * estado detached por crash/interrupção anterior.
   */
  private async existingWorktreeCommit(repoPath: string, path: string, expectedBranch?: string): Promise<string | null> {
    if (!await this.exists(path)) return null
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath })
    const registered = stdout.split('\n').some(line => line === `worktree ${path}`)
    if (!registered) return null
    const [gitDir, commonDir] = await Promise.all([
      execFileAsync('git', ['-C', path, 'rev-parse', '--git-dir']).then(result => resolve(path, result.stdout.trim()), () => null),
      execFileAsync('git', ['-C', repoPath, 'rev-parse', '--git-common-dir']).then(result => resolve(repoPath, result.stdout.trim()), () => null),
    ])
    if (!gitDir || !commonDir || !gitDir.startsWith(`${commonDir}/worktrees/`) || !await this.exists(gitDir)) return null
    // Um worktree reutilizável precisa estar explicitamente na branch esperada.
    // Não fazemos checkout corretivo aqui: um retry não pode movimentar um
    // worktree cujo estado já divergiu do contrato da subtarefa.
    if (expectedBranch) {
      const { stdout: headRef } = await execFileAsync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: path })
        .catch(() => ({ stdout: '' }))
      const currentBranch = headRef.trim()
      const expectedRef = `refs/heads/${expectedBranch}`
      if (currentBranch !== expectedRef) return null
    }
    const { stdout: commit } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: path })
      .catch(() => ({ stdout: '' }))
    return commit.trim() || null
  }

  /** Converte o caminho persistido pelo host para o bind visível na API. */
  private async resolveRepoPath(repoPath: string, repoPathHost?: string | null, _layout?: ProjectLayout | null): Promise<string> {
    const candidates = [repoPath, repoPathHost]
      .filter((value): value is string => Boolean(String(value ?? '').trim()))
      .flatMap(value => [resolve(value), mapHostRepoPathToContainer(value)])
      .filter((value): value is string => Boolean(value))
    for (const candidate of [...new Set(candidates)]) {
      if (await this.exists(candidate)) {
        try {
          await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: candidate })
          return candidate
        } catch { /* não é um checkout Git */ }
      }
    }
    throw new Error(`repo_inacessivel: Repositório inacessível no container do Motor: ${resolve(repoPath)}`)
  }

  private async assertGitAvailable(): Promise<void> {
    try {
      await access('/usr/bin/git')
    } catch {
      try {
        await execFileAsync('git', ['--version'])
      } catch {
        throw new Error('Ambiente do Motor sem executável git; reconstrua a imagem da API com git instalado')
      }
    }
  }
}
