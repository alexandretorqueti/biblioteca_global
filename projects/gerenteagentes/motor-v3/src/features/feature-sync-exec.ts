/**
 * GF8 (parte executor) — varredura pós-deploy base→feat com git real sob lease.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §6.2 (D12, sincronização dirigida a evento) e §9 GF8; gestão de conflito §8.1.
 *
 * `runFeatureSyncSweep(pool, input, deps)` percorre, para um `projectSlug`:
 * 1. FLAG — `MOTOR_FEATURES_ENABLED` via `createGovernanceFlagResolver(pool)`
 *    (mesmo contrato de `feature-provision.ts`): desligada/ausente retorna
 *    skip imediato, SEM nenhum SELECT de entidade, SEM lease e SEM git;
 * 2. carrega `funcionalidades` do projeto (`status='em_andamento'`);
 * 3. resolve `baseHead` por `base_branch` distinto: fetch best-effort +
 *    `rev-parse origin/<base_branch>` com fallback na ref local (padrão
 *    `IntegrateOnVerify`/`syncBaseBranchWithOrigin`); nenhuma ref local da
 *    base é movida e o working tree da base nunca é tocado;
 * 4. filtra SEMPRE via `planFeatureSync` (GF7) — o filtro não é
 *    reimplementado aqui;
 * 5. para cada feature do plano, sequencial e isolada (erro de uma não
 *    interrompe as demais): adquire `withIntegrationLease` na chave
 *    `featureIntegrationResourceKey({ projectSlug, funcionalidadeSlug })`,
 *    cria worktree scratch destacada no ponto atual de `feat/<slug>`, executa
 *    `git merge --no-ff --no-commit <baseHead>`; sucesso → `commit --no-edit`,
 *    `push HEAD:refs/heads/feat/<slug>` e UPDATE
 *    `last_synced_base_sha=<baseHead>, sync_state='ok'`; conflito → captura dos
 *    arquivos (`diff --name-only --diff-filter=U`) e SHAs dos dois lados,
 *    `merge --abort` IMEDIATO, UPDATE `sync_state='conflict'` (sha intacto) e
 *    callback de alerta injetado (`onConflict`);
 * 6. `finally` por feature: rm da worktree scratch + `git worktree prune`; a
 *    liberação do lease é garantida pelo `withIntegrationLease`.
 *
 * Invariantes (§6.2/§9 GF8, fechamento GF14 §8.1.4):
 * - a varredura NUNCA afeta o deploy disparador — o hook (subtarefa seguinte)
 *   chama esta função depois do deploy confirmado e ignora seus erros;
 * - falha em qualquer ponto após o merge aborta limpo e NÃO grava nada
 *   parcial (nenhum UPDATE de sha/conflict em erro operacional);
 * - crash-safe/idempotente: só mergeia quando o plano pede; se a base já é
 *   ancestral do ponto atual da feat (ex.: push bem-sucedido com UPDATE
 *   perdido, OU resolução do conflito mergeada na feat por fora — tarefa de
 *   correção da GF14), apenas reconcilia o registro no banco
 *   (`last_synced_base_sha=baseHead`, `sync_state='ok'`, `reconciled:true`)
 *   sem recriar merge commit (zero duplicação). Desde a GF14 §8.1.4 este ramo
 *   é também o FECHAMENTO level-triggered do ciclo de conflito: o plano
 *   (GF7) re-entra features `conflict` a cada passagem e o ancestor-check
 *   decide entre reconciliar (resolvido) e re-detectar (persistente) —
 *   nenhum comando git novo é necessário para fechar o ciclo;
 * - conflito recorrente com o MESMO baseSha é idempotente: o caminho de
 *   conflito grava apenas `sync_state='conflict'` (re-grava o mesmo valor),
 *   nunca toca `last_synced_base_sha`, aborta a feat de volta ao pré-merge e
 *   re-dispara efeitos apenas deduplicados a jusante (âncora de chat
 *   func+baseSha, tarefa de correção max-1-aberta);
 * - nenhuma migration nova; nenhuma escrita em `deploy_requests`/`tarefas`;
 *   em `funcionalidades` grava apenas `sync_state`/`last_synced_base_sha`.
 */
import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { ProjectLayout } from '../execution/GitWorktreePreparer.js'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import { resolveAccessibleRepo } from './feature-branch.js'
import { MOTOR_FEATURES_ENABLED_FLAG } from './feature-provision.js'
import { normalizeFeatureSlug } from './feature-slug.js'
import { planFeatureSync, type FeatureSyncInput } from './feature-sync-plan.js'
import { withIntegrationLease, type IntegrationLeaseDeps } from './integration-lease.js'
import { featureIntegrationResourceKey } from './promotion-target.js'

const execFileAsync = promisify(execFile)

const SHA_RE = /^[a-f0-9]{7,64}$/i

/** Executor git injetável: roda `git <args>` em `cwd` e resolve com stdout. */
export type FeatureSyncGitRunner = (args: string[], cwd: string) => Promise<string>

export interface FeatureSyncLogger {
  info?: (message: string) => void
  warn: (message: string) => void
}

export interface FeatureSyncSweepInput {
  /** `funcionalidades.project_slug` a varrer (obrigatório). */
  projectSlug: string
  /** Caminho do repo no namespace da API (container), como em ensureFeatureBranch. */
  repoPath: string
  /** Caminho persistido no namespace do host (opcional). */
  repoPathHost?: string | null
  /** Layout do projeto (mesma semântica do GitWorktreePreparer). */
  projectLayout?: ProjectLayout | null
  /** Remote do push (default: 'origin'). */
  remote?: string
  /** Raiz onde a worktree scratch é criada (default: dentro do próprio repo). */
  scratchRoot?: string
}

export interface FeatureSyncConflictAlert {
  funcionalidadeId: number
  /** Slug validado da funcionalidade (branch `feat/<slug>`). */
  slug: string
  projectSlug: string
  /** Ref afetada (`feat/<slug>`). */
  branch: string
  /** Arquivos em conflito (`diff --name-only --diff-filter=U`). */
  arquivos: string[]
  /** SHA da base que se tentou integrar. */
  baseSha: string
  /** SHA da feat antes do merge (merge abortado, ref intacta). */
  featSha: string
}

export interface FeatureSyncSyncedRecord {
  funcionalidadeId: number
  slug: string
  branch: string
  baseSha: string
  /** SHA da feat antes desta sincronização. */
  featShaAnterior: string
  /** SHA integrado (merge commit novo; = ponto atual quando já continha a base). */
  mergeSha: string
  /** true quando a base já era ancestral e apenas o registro foi reconciliado. */
  reconciled: boolean
}

export interface FeatureSyncFailureRecord {
  funcionalidadeId: number
  slug: string
  erro: string
}

export type FeatureSyncSweepResult = {
  enabled: false
  skipped: 'flag_desativada'
  planned: 0
  synced: []
  conflicts: []
  failures: []
} | {
  enabled: true
  /** base_branch → SHA resolvido (null = não resolvível; grupo pulado com falha). */
  baseHeads: Record<string, string | null>
  planned: number
  synced: FeatureSyncSyncedRecord[]
  conflicts: FeatureSyncConflictAlert[]
  failures: FeatureSyncFailureRecord[]
  startedAt: number
  finishedAt: number
}

export interface FeatureSyncSweepDeps extends IntegrationLeaseDeps {
  /** Resolver de flags (default: createGovernanceFlagResolver(pool)). */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** Executor git (default: execFile('git', ...); injetável para testes). */
  runGit?: FeatureSyncGitRunner
  /** Relógio (default: Date.now; injetável para testes). */
  now?: () => number
  /** Logger (default: console). */
  logger?: FeatureSyncLogger
  /** Callback de alerta de conflito (GF8 → chat; erros do callback não quebram a varredura). */
  onConflict?: (alert: FeatureSyncConflictAlert) => void | Promise<void>
}

interface FuncionalidadeSyncRow extends RowDataPacket, FeatureSyncInput {
  id: number
  slug: string
  base_branch: string
}

const SELECT_FUNCIONALIDADES =
  `SELECT id, slug, base_branch, status, sync_state, last_synced_base_sha
     FROM funcionalidades
    WHERE project_slug = ? AND status = 'em_andamento'
    ORDER BY id`

async function defaultRunGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 })
  return stdout
}

function asSha(raw: unknown): string | null {
  const value = String(raw ?? '').trim()
  return SHA_RE.test(value) ? value : null
}

/** `git merge-base --is-ancestor a b` como booleano (comando falha = não ancestral). */
async function isAncestor(ancestor: string, descendant: string, cwd: string, runGit: FeatureSyncGitRunner): Promise<boolean> {
  return runGit(['merge-base', '--is-ancestor', ancestor, descendant], cwd).then(() => true, () => false)
}

/**
 * Resolve o HEAD atual da base como visto de `remote` (fetch best-effort +
 * `origin/<branch>`, fallback ref local) sem mover nenhuma ref local e sem
 * tocar no working tree da base.
 */
async function resolveBaseHead(
  repoPath: string,
  baseBranch: string,
  remote: string,
  runGit: FeatureSyncGitRunner,
  logger: FeatureSyncLogger,
): Promise<string | null> {
  try {
    await runGit(['fetch', '--quiet', remote, baseBranch], repoPath)
  } catch (error) {
    // Fetch é melhor esforço (sem rede/remote degradado): cai na ref local.
    logger.warn(JSON.stringify({
      event: 'feature_sync_fetch_skipped', baseBranch,
      detail: error instanceof Error ? error.message : String(error),
    }))
  }
  const viaRemote = asSha(await runGit(['rev-parse', '--verify', `${remote}/${baseBranch}`], repoPath).catch(() => ''))
  if (viaRemote) return viaRemote
  return asSha(await runGit(['rev-parse', '--verify', baseBranch], repoPath).catch(() => ''))
}

/**
 * GF10: resolve o HEAD da base para a decisão de drenagem do deploy
 * (`evaluateBlockDrain` na retenção `aguardando_bloco`). Reaproveita
 * exatamente os helpers da varredura GF8: `resolveAccessibleRepo` (namespace
 * container↔host) e `resolveBaseHead` (fetch best-effort → `origin/<base>`,
 * fallback ref local). Qualquer falha de I/O retorna `null` — a política
 * trata base desconhecida como `base_dessincronizada` (retém, nunca libera
 * às cegas).
 */
export async function resolveBaseHeadForDeploy(
  repoPath: string,
  baseBranch: string,
  deps: { runGit?: FeatureSyncGitRunner } = {},
): Promise<string | null> {
  const runGit = deps.runGit ?? defaultRunGit
  const logger: FeatureSyncLogger = {
    warn: (message: string) => console.warn(message),
    info: (message: string) => console.log(message),
  }
  try {
    const accessible = await resolveAccessibleRepo(
      { repoPath, repoPathHost: null, projectLayout: null },
      runGit,
    )
    return await resolveBaseHead(accessible, baseBranch, 'origin', runGit, logger)
  } catch (error) {
    logger.warn(JSON.stringify({
      event: 'block_retention_base_head_unavailable', repoPath, baseBranch,
      detail: error instanceof Error ? error.message : String(error),
    }))
    return null
  }
}

/**
 * Ponto atual de `feat/<slug>` para iniciar o merge: ref local, com avanço
 * best-effort para o remoto quando há lag puro (mesma semântica de
 * `syncBaseBranchWithOrigin`: só ancestralidade direta; divergência real é
 * decidida adiante pelo push, que falha limpo sem escrever nada).
 */
async function resolveFeatureStartPoint(
  repoPath: string,
  branchRef: string,
  remote: string,
  runGit: FeatureSyncGitRunner,
  logger: FeatureSyncLogger,
): Promise<string | null> {
  const local = asSha(await runGit(['rev-parse', '--verify', branchRef], repoPath).catch(() => ''))
  let origin: string | null = null
  try {
    await runGit(['fetch', '--quiet', remote, branchRef], repoPath)
    // Ref rastreada por-branch (mesmo padrão de resolveBaseHead): FETCH_HEAD é
    // global do repositório e um fetch concorrente de outra branch o sobrescreve
    // entre o fetch e o rev-parse (incidente 0e989d68, 2026-12-07).
    origin = asSha(await runGit(['rev-parse', '--verify', `${remote}/${branchRef}`], repoPath).catch(() => ''))
  } catch (error) {
    logger.warn(JSON.stringify({
      event: 'feature_sync_feat_fetch_skipped', branchRef,
      detail: error instanceof Error ? error.message : String(error),
    }))
  }
  if (!origin) return local
  if (!local) return origin
  if (local === origin) return local
  return await isAncestor(local, origin, repoPath, runGit) ? origin : local
}

interface SweepFeatureContext {
  repoPath: string
  projectSlug: string
  remote: string
  scratchRoot: string
  runGit: FeatureSyncGitRunner
  logger: FeatureSyncLogger
  onConflict?: (alert: FeatureSyncConflictAlert) => void | Promise<void>
}

/**
 * Sincroniza UMA funcionalidade sob o lease escopado. Retorna desfecho
 * estruturado; lança apenas em falha operacional (sem nenhum UPDATE), que o
 * loop da varredura registra como `failure` da própria feature.
 */
async function syncFeatureUnderLease(
  pool: Pool,
  row: FuncionalidadeSyncRow,
  baseHead: string,
  ctx: SweepFeatureContext,
  leaseDeps: IntegrationLeaseDeps,
): Promise<{ kind: 'synced'; record: FeatureSyncSyncedRecord } | { kind: 'conflict'; alert: FeatureSyncConflictAlert }> {
  const slug = normalizeFeatureSlug(row.slug, 'slug')
  const branchRef = `feat/${slug}`
  const leaseKey = featureIntegrationResourceKey({ projectSlug: ctx.projectSlug, funcionalidadeSlug: slug })
  const { runGit, logger, remote, repoPath } = ctx

  return withIntegrationLease(pool, leaseKey, async () => {
    const featSha = await resolveFeatureStartPoint(repoPath, branchRef, remote, runGit, logger)
    if (!featSha) {
      throw new Error(`feat_inexistente: ${branchRef} não resolve em ${repoPath} (nem local nem ${remote})`)
    }

    // Crash-safe: base já integrada na feat → apenas reconcilia o registro,
    // sem recriar merge commit. Casos: (a) push ok com UPDATE perdido (GF8);
    // (b) FECHAMENTO GF14 §8.1.4 — a tarefa de correção (ou humano) mergeou a
    // resolução em `feat/<slug>` por fora e a varredura, ao re-planejar o
    // `sync_state='conflict'` (retry level-triggered do plano GF7/GF14),
    // detecta a base ancestral e flipa conflict→ok + sha aqui, sem nenhum
    // comando git novo.
    if (await isAncestor(baseHead, featSha, repoPath, runGit)) {
      await pool.query('UPDATE funcionalidades SET last_synced_base_sha = ?, sync_state = ? WHERE id = ?', [baseHead, 'ok', row.id])
      return {
        kind: 'synced' as const,
        record: {
          funcionalidadeId: row.id, slug, branch: branchRef, baseSha: baseHead,
          featShaAnterior: featSha, mergeSha: featSha, reconciled: true,
        },
      }
    }

    const worktreePath = join(ctx.scratchRoot, `.motor-feature-sync-${row.id}`)
    try {
      // Resíduo de tentativa anterior é limpo antes (padrão IntegrateOnVerify).
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
      await runGit(['worktree', 'prune'], repoPath).catch(() => undefined)
      await runGit(['worktree', 'add', '--quiet', '--detach', worktreePath, featSha], repoPath)

      try {
        await runGit(['merge', '--no-ff', '--no-commit', baseHead], worktreePath)
        await runGit(['commit', '--no-edit'], worktreePath)
        const mergeSha = asSha(await runGit(['rev-parse', 'HEAD'], worktreePath))
        if (!mergeSha) throw new Error(`merge_sha_invalido: rev-parse HEAD em ${worktreePath}`)
        await runGit(['push', remote, `HEAD:refs/heads/${branchRef}`], worktreePath)
        await pool.query('UPDATE funcionalidades SET last_synced_base_sha = ?, sync_state = ? WHERE id = ?', [baseHead, 'ok', row.id])
        return {
          kind: 'synced' as const,
          record: {
            funcionalidadeId: row.id, slug, branch: branchRef, baseSha: baseHead,
            featShaAnterior: featSha, mergeSha, reconciled: false,
          },
        }
      } catch (mergeError) {
        // (5) conflito: captura arquivos + SHAs dos dois lados ANTES do abort.
        const conflictsOut = await runGit(['diff', '--name-only', '--diff-filter=U'], worktreePath).catch(() => '')
        const arquivos = String(conflictsOut).trim().split('\n').filter(Boolean)
        // Abort imediato em QUALQUER falha após iniciar o merge — a feat nunca
        // fica meio-mergeada (sem MERGE_HEAD na worktree, abort é no-op).
        await runGit(['merge', '--abort'], worktreePath).catch(() => undefined)
        if (arquivos.length === 0) throw mergeError // erro operacional: zero UPDATE
        const featSide = asSha(await runGit(['rev-parse', 'HEAD'], worktreePath).catch(() => '')) ?? featSha
        // Idempotente (§8.1.4): único write do caminho de conflito — re-detecção
        // do mesmo baseSha re-grava o mesmo valor, não toca o sha sincronizado e
        // não avança a feat; efeitos (chat/autofix) deduplicam a jusante.
        await pool.query('UPDATE funcionalidades SET sync_state = ? WHERE id = ?', ['conflict', row.id])
        const alert: FeatureSyncConflictAlert = {
          funcionalidadeId: row.id, slug, projectSlug: ctx.projectSlug, branch: branchRef,
          arquivos, baseSha: baseHead, featSha: featSide,
        }
        try {
          await ctx.onConflict?.(alert)
        } catch (error) {
          // Falha do canal de alerta não converte conflito em erro da varredura.
          logger.warn(JSON.stringify({
            event: 'feature_sync_conflict_alert_failed', funcionalidadeId: row.id,
            detail: error instanceof Error ? error.message : String(error),
          }))
        }
        return { kind: 'conflict' as const, alert }
      }
    } finally {
      // (6) scratch nunca sobrevive à feature; prune não afeta worktrees vivas.
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined)
      await runGit(['worktree', 'prune'], repoPath).catch(() => undefined)
    }
  }, leaseDeps)
}

/**
 * Varredura pós-deploy base→feat de um projeto (executor GF8).
 *
 * Sequencial por design: cada feature adquire e libera seu lease próprio
 * antes da próxima; nenhuma feature em erro interrompe as demais. A função
 * nunca altera refs locais da base nem o working tree do repo; escreve apenas
 * `funcionalidades.sync_state`/`funcionalidades.last_synced_base_sha`.
 */
export async function runFeatureSyncSweep(
  pool: Pool,
  input: FeatureSyncSweepInput,
  deps: FeatureSyncSweepDeps = {},
): Promise<FeatureSyncSweepResult> {
  const now = deps.now ?? Date.now
  const startedAt = now()
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m), info: (m: string) => console.log(m) }

  // (1) flag primeiro: desligada/ausente = zero SELECT de entidade, zero lease,
  // zero git — mesmo contrato de feature-provision.ts.
  const flagResolver = deps.flagResolver ?? createGovernanceFlagResolver(pool)
  const enabled = Boolean(await flagResolver(MOTOR_FEATURES_ENABLED_FLAG))
  if (!enabled) {
    return { enabled: false, skipped: 'flag_desativada', planned: 0, synced: [], conflicts: [], failures: [] }
  }

  const projectSlug = normalizeFeatureSlug(input.projectSlug, 'project_slug')
  const runGit = deps.runGit ?? defaultRunGit
  const remote = String(input.remote ?? 'origin').trim() || 'origin'
  const repoPath = await resolveAccessibleRepo(
    { repoPath: input.repoPath, repoPathHost: input.repoPathHost ?? null, projectLayout: input.projectLayout ?? null },
    runGit,
  )
  const scratchRoot = resolve(input.scratchRoot ?? repoPath)

  // (2) funcionalidades em andamento do projeto (fonte: entidade).
  const [rows] = await pool.query<FuncionalidadeSyncRow[]>(SELECT_FUNCIONALIDADES, [projectSlug])
  const features = rows.filter(row => Number.isSafeInteger(Number(row.id)) && Number(row.id) > 0)
  if (features.length === 0) {
    return { enabled: true, baseHeads: {}, planned: 0, synced: [], conflicts: [], failures: [], startedAt, finishedAt: now() }
  }

  // (3) baseHead por base_branch distinto (fetch best-effort + origin, fallback local).
  const branches = [...new Set(features.map(row => normalizeFeatureSlug(row.base_branch, 'base_branch')))]
  const baseHeads: Record<string, string | null> = {}
  for (const branch of branches) {
    baseHeads[branch] = await resolveBaseHead(repoPath, branch, remote, runGit, logger)
  }

  // (4) filtro SEMPRE via planFeatureSync (GF7) — grupo a grupo (cada base_branch
  // tem o próprio HEAD). Base não resolvida = nada é mergeado nesse grupo.
  const planned: Array<{ row: FuncionalidadeSyncRow; baseHead: string; baseBranch: string }> = []
  const failures: FeatureSyncFailureRecord[] = []
  for (const branch of branches) {
    const baseHead = baseHeads[branch] ?? null
    const group = features.filter(row => normalizeFeatureSlug(row.base_branch, 'base_branch') === branch)
    if (baseHead === null) {
      for (const row of group) {
        if (row.status === 'em_andamento' && row.sync_state === 'ok') {
          failures.push({ funcionalidadeId: row.id, slug: row.slug, erro: `base_inacessivel: HEAD de ${branch} não pôde ser resolvido em ${repoPath}` })
        }
      }
      continue
    }
    for (const pending of planFeatureSync(group, baseHead)) {
      const row = group.find(candidate => candidate === pending)
      if (row) planned.push({ row, baseHead, baseBranch: branch })
    }
  }

  // (5) merge sequencial e isolado por feature, cada uma sob seu lease escopado.
  const synced: FeatureSyncSyncedRecord[] = []
  const conflicts: FeatureSyncConflictAlert[] = []
  const leaseDeps: IntegrationLeaseDeps = {
    instanceId: deps.instanceId,
    leaseTtlMs: deps.leaseTtlMs,
    leaseRetryDelayMs: deps.leaseRetryDelayMs,
    leaseWaitTimeoutMs: deps.leaseWaitTimeoutMs,
    sleep: deps.sleep,
  }
  const ctx: SweepFeatureContext = {
    repoPath, projectSlug, remote, scratchRoot, runGit, logger,
    onConflict: deps.onConflict,
  }
  for (const item of planned) {
    try {
      const outcome = await syncFeatureUnderLease(pool, item.row, item.baseHead, ctx, leaseDeps)
      if (outcome.kind === 'synced') synced.push(outcome.record)
      else conflicts.push(outcome.alert)
    } catch (error) {
      // Falha operacional de UMA feature: sem UPDATE algum (sha e sync_state
      // permanecem o que eram) e as demais seguem processadas.
      failures.push({
        funcionalidadeId: item.row.id,
        slug: item.row.slug,
        erro: error instanceof Error ? error.message : String(error),
      })
      logger.warn(JSON.stringify({
        event: 'feature_sync_failure', projectSlug, funcionalidadeId: item.row.id,
        baseBranch: item.baseBranch, detail: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  return {
    enabled: true,
    baseHeads,
    planned: planned.length,
    synced,
    conflicts,
    failures,
    startedAt,
    finishedAt: now(),
  }
}
