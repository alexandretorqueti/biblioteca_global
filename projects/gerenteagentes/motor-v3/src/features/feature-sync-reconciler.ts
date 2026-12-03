/**
 * GF9 — `FeatureSyncReconciler`: reconciliador de boot + ciclo da varredura
 * base→feat (D12).
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §3 D12 item 4 ("Reconciliador de boot refaz varredura interrompida (motor morre
 * no meio → recupera sem duplicar)") e §9 GF9.
 *
 * Cenário coberto: crash entre o deploy confirmado (gatilho do hook GF8) e o fim
 * da varredura — ficam funcionalidades `em_andamento` com `last_synced_base_sha`
 * divergente do HEAD da base e nenhuma varredura ativa. No boot e a cada ciclo,
 * o reconciliador reexecuta o executor GF8 por projeto; a idempotência é do
 * executor (`planFeatureSync` só planeja sha divergente; base já ancestral →
 * apenas reconcilia o registro, sem recriar merge commit), portanto reexecutar
 * nunca duplica merge.
 *
 * Padrão de código: `TestGateJobReconciler` (constructor(pool, config),
 * `reconcile()` com barreira de erro — NUNCA lança —, `start()` com `setInterval`
 * idempotente e `stop()` que limpa o timer).
 *
 * Contrato de `reconcile()`:
 * 1. FLAG — `MOTOR_FEATURES_ENABLED` via `createGovernanceFlagResolver(pool)`
 *    (mesmo contrato de `feature-sync-exec.ts`/`feature-provision.ts`):
 *    desligada/ausente = zero SELECT de entidade, zero git, zero lease,
 *    retorno `{enabled:false, skipped:'flag_desativada', projects:[]}`;
 * 2. candidatos — projetos com `funcionalidades.status='em_andamento'`
 *    (agregado por `project_slug`) + mapeamento container↔host de
 *    `projeto_motor_config`. O filtro de divergência de sha/conflict/concluida
 *    pertence a `planFeatureSync` (GF7) dentro do executor — NÃO é
 *    reimplementado aqui. Projeto sem `projeto_motor_config` (ou sem
 *    `repo_path` aproveitável) = skip estruturado `reason=sem_config`;
 * 3. claim por projeto — `tryAcquireIntegrationLease` na chave
 *    `project:<slug>:feature-sync-reconciler`, aquisição NÃO-bloqueante (uma
 *    tentativa, sem retry): lease vivo de outro ciclo/instância → projeto pulado
 *    neste ciclo (`reason=lease_ativo`); liberação SEMPRE em `finally`
 *    (apenas do próprio hold, como `withIntegrationLease`);
 * 4. execução — `runFeatureSyncSweep(pool, input, deps)` (executor GF8) por
 *    projeto claimado, com `leaseWaitTimeoutMs` configurável (default 60_000:
 *    cobre leases órfãos de processo crashado cujo TTL de 30s expira pouco
 *    depois do início do ciclo) e `onConflict` injetável (default: eco
 *    estruturado `feature_sync_conflict` sem alerta de chat — dedup/âncora são
 *    do hook GF8, e a reexecução do mesmo conflito não grava nada novo porque
 *    `planFeatureSync` ignora `sync_state='conflict'`);
 * 5. reclassificação — failures do executor cujo `erro` começa com
 *    `lease_indisponivel` viram `skipped_active_sweep` (varredura do hook GF8 em
 *    progresso: o reconciliador não compete e não duplica trabalho);
 * 6. isolamento — throw de UM projeto (repo inacessível etc.) vira failure
 *    estruturada daquele projeto; os demais seguem no mesmo ciclo.
 *
 * Resultado (shape estável, serializável em log JSON):
 * `{enabled, projects:[{projectSlug, status:'swept'|'skipped'|'failed',
 * reason?, planned?, synced?, conflicts?, failures?}], startedAt, finishedAt}`.
 *
 * Invariantes: nenhuma migration nova; nenhuma escrita em
 * `deploy_requests`/`tarefas`; nenhum git direto (toda mecânica git via
 * executor); em `motor_queue_leadership` apenas acquire/release do próprio
 * claim; assinatura/comportamento de `runFeatureSyncSweep`/`planFeatureSync`
 * intactos.
 */
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { ProjectLayout } from '../execution/GitWorktreePreparer.js'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import { MOTOR_FEATURES_ENABLED_FLAG } from './feature-provision.js'
import {
  runFeatureSyncSweep,
  type FeatureSyncConflictAlert,
  type FeatureSyncLogger,
  type FeatureSyncSweepDeps,
  type FeatureSyncSweepInput,
  type FeatureSyncSweepResult,
} from './feature-sync-exec.js'
import { releaseIntegrationLease, tryAcquireIntegrationLease } from './integration-lease.js'

/** Chave de lease do reconciliador para um projeto (claim não-bloqueante). */
export function featureSyncReconcilerResourceKey(projectSlug: string): string {
  return `project:${projectSlug}:feature-sync-reconciler`
}

/**
 * Candidatos por projeto (GF9): funcionalidades `em_andamento` agregadas por
 * `project_slug` + `projeto_motor_config` (repo_path/repo_path_host/
 * project_layout).
 *
 * Nota de implementação: o SQL de referência da especificação usa
 * `INNER JOIN projeto_motor_config`; aqui o join de config é `LEFT` com
 * agregação (`MIN`) para que projetos EM candidatos mas SEM config sejam
 * detectáveis e recebam o skip estruturado `reason=sem_config` (§3 D12 item 4
 * exige o skip, que seria invisível com INNER JOIN). O conjunto de projetos com
 * config resolvida é idêntico ao do INNER JOIN; `MIN()`/`GROUP BY` mantêm o
 * resultado determinístico e compatível com `ONLY_FULL_GROUP_BY`.
 */
const SELECT_CANDIDATOS =
  `SELECT f.project_slug,
          MIN(pmc.repo_path) AS repo_path,
          MIN(pmc.repo_path_host) AS repo_path_host,
          MIN(pmc.project_layout) AS project_layout
     FROM funcionalidades f
     INNER JOIN projetos_captados pc ON pc.slug = f.project_slug
     LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = pc.id
    WHERE f.status = 'em_andamento'
    GROUP BY f.project_slug
    ORDER BY f.project_slug`

interface CandidatoRow extends RowDataPacket {
  project_slug: string | null
  repo_path: string | null
  repo_path_host: string | null
  project_layout: string | null
}

export interface FeatureSyncReconciledProject {
  projectSlug: string
  status: 'swept' | 'skipped' | 'failed'
  /** Motivo estruturado do skip/failure (sem_config, lease_ativo, skipped_active_sweep, flag_desativada, detalhe do erro). */
  reason?: string
  planned?: number
  synced?: number
  conflicts?: number
  /** Failures reais do executor (lease_indisponivel já reclassificado para skipped_active_sweep). */
  failures?: Array<{ funcionalidadeId: number; slug: string; erro: string }>
}

export type FeatureSyncReconcileResult = {
  enabled: false
  skipped: 'flag_desativada'
  projects: []
  startedAt: number
  finishedAt: number
} | {
  enabled: true
  projects: FeatureSyncReconciledProject[]
  startedAt: number
  finishedAt: number
}

/** Executor de varredura injetável (default: `runFeatureSyncSweep`). */
export type FeatureSyncSweepRunner = (
  pool: Pool,
  input: FeatureSyncSweepInput,
  deps: FeatureSyncSweepDeps,
) => Promise<FeatureSyncSweepResult>

export interface FeatureSyncReconcilerConfig {
  /** Intervalo do ciclo em ms (default: 300_000, como os demais reconciliadores). */
  intervalMs?: number
  /**
   * Teto de espera pelos leases ESCOPADOS de feature dentro do executor
   * (default: 60_000). Cobre leases órfãos de processo crashado: o TTL de 30s
   * expira pouco depois do início do ciclo, e a espera cobre a sobrevida.
   */
  leaseWaitTimeoutMs?: number
  /** TTL do claim do reconciliador em ms (default: 30_000, piso do QueueLeadership). */
  claimLeaseTtlMs?: number
  /** Identificador do holder do claim (default: uuid@hostname). */
  instanceId?: string
  /** Resolver de flags (default: createGovernanceFlagResolver(pool); injetável em teste). */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** Relógio (default: Date.now; injetável para testes). */
  now?: () => number
  /** Logger (default: console). */
  logger?: FeatureSyncLogger
  /** Callback de conflito (default: eco estruturado feature_sync_conflict, sem chat). */
  onConflict?: (alert: FeatureSyncConflictAlert) => void | Promise<void>
  /** Executor da varredura (default: runFeatureSyncSweep; injetável para testes). */
  runSweep?: FeatureSyncSweepRunner
}

const defaultLogger: FeatureSyncLogger = {
  warn: (message: string) => console.warn(message),
  info: (message: string) => console.log(message),
}

function logEvent(logger: FeatureSyncLogger, event: Record<string, unknown>): void {
  const line = JSON.stringify(event)
  // `info` é opcional no contrato de FeatureSyncLogger (exec GF8); sem ele, o
  // eco estruturado sai como warn — nunca se perde o evento.
  if (logger.info) logger.info(line)
  else logger.warn(line)
}

/**
 * GF9 — reconciliador de boot/ciclo da varredura base→feat.
 *
 * `reconcile()` nunca lança: erros de SQL, lease, git ou do próprio executor
 * viram eventos estruturados (`feature_sync_reconcile_failed`) e entries
 * `failed`/`skipped` no resultado. Um ciclo em andamento bloqueia o início de
 * outro na mesma instância (o claim por lease tem holder_id próprio e seria
 * re-adquirido por si mesmo; a guarda impõe serialização intra-processo).
 */
export class FeatureSyncReconciler {
  private timer: NodeJS.Timeout | null = null
  private inFlight = false
  private readonly intervalMs: number
  private readonly leaseWaitTimeoutMs: number
  private readonly claimLeaseTtlMs: number
  private readonly instanceId: string
  private readonly flagResolver: (key: string) => boolean | Promise<boolean>
  private readonly now: () => number
  private readonly logger: FeatureSyncLogger
  private readonly onConflict: (alert: FeatureSyncConflictAlert) => void | Promise<void>
  private readonly runSweep: FeatureSyncSweepRunner

  constructor(
    private readonly pool: Pool,
    private readonly config: FeatureSyncReconcilerConfig = {},
  ) {
    this.intervalMs = Math.max(1_000, config.intervalMs ?? 300_000)
    this.leaseWaitTimeoutMs = Math.max(0, config.leaseWaitTimeoutMs ?? 60_000)
    this.claimLeaseTtlMs = Math.max(3_000, config.claimLeaseTtlMs ?? 30_000)
    this.instanceId = config.instanceId ?? `${randomUUID()}@${hostname()}`
    this.flagResolver = config.flagResolver ?? createGovernanceFlagResolver(pool)
    this.now = config.now ?? Date.now
    this.logger = config.logger ?? defaultLogger
    this.onConflict = config.onConflict ?? ((alert) => {
      // Eco estruturado apenas: deduplicação/âncora de alerta são do hook GF8
      // (feature-sync-alert). A reexecução do mesmo conflito não grava nada
      // novo — planFeatureSync ignora sync_state='conflict'.
      logEvent(this.logger, {
        event: 'feature_sync_conflict',
        projectSlug: alert.projectSlug,
        funcionalidadeId: alert.funcionalidadeId,
        slug: alert.slug,
        branch: alert.branch,
        arquivos: alert.arquivos,
        baseSha: alert.baseSha,
        featSha: alert.featSha,
        origin: 'feature_sync_reconciler',
      })
    })
    this.runSweep = config.runSweep ?? runFeatureSyncSweep
  }

  /**
   * Uma passagem completa (ver doc-comment do módulo). Nunca lança; retorna o
   * resultado estruturado do ciclo. Chamadas sobrepostas na mesma instância são
   * serializadas pela guarda `inFlight` (skip estruturado).
   */
  async reconcile(): Promise<FeatureSyncReconcileResult> {
    const startedAt = this.now()
    if (this.inFlight) {
      logEvent(this.logger, { event: 'feature_sync_reconcile_skipped', reason: 'ciclo_em_andamento' })
      return { enabled: true, projects: [], startedAt, finishedAt: this.now() }
    }
    this.inFlight = true
    try {
      return await this.reconcileOnce(startedAt)
    } catch (error) {
      // Barreira final: SQL de candidatos ou bug do ciclo não derruba o motor.
      logEvent(this.logger, {
        event: 'feature_sync_reconcile_failed',
        detail: error instanceof Error ? error.message : String(error),
      })
      return { enabled: true, projects: [], startedAt, finishedAt: this.now() }
    } finally {
      this.inFlight = false
    }
  }

  private async reconcileOnce(startedAt: number): Promise<FeatureSyncReconcileResult> {
    // (1) flag antes de qualquer SELECT de entidade/lease/git.
    const enabled = Boolean(await this.flagResolver(MOTOR_FEATURES_ENABLED_FLAG))
    if (!enabled) {
      logEvent(this.logger, { event: 'feature_sync_reconcile_skipped', reason: 'flag_desativada' })
      return { enabled: false, skipped: 'flag_desativada', projects: [], startedAt, finishedAt: this.now() }
    }

    // (2) candidatos por projeto (filtro de sha/conflict/concluida é do executor via planFeatureSync).
    const [rows] = await this.pool.query<CandidatoRow[]>(SELECT_CANDIDATOS)
    const projects: FeatureSyncReconciledProject[] = []
    for (const row of rows) {
      // (6) isolamento: reconcileProject nunca lança para este projeto.
      projects.push(await this.reconcileProject(row))
    }

    logEvent(this.logger, {
      event: 'feature_sync_reconcile_completed',
      instanceId: this.instanceId,
      projects: projects.map(p => ({ projectSlug: p.projectSlug, status: p.status, reason: p.reason })),
      durationMs: this.now() - startedAt,
    })
    return { enabled: true, projects, startedAt, finishedAt: this.now() }
  }

  /** Resolve um candidato: sem_config → skip; claim ocupado → skip; senão sweep sob claim com release em finally. */
  private async reconcileProject(row: CandidatoRow): Promise<FeatureSyncReconciledProject> {
    const projectSlug = String(row.project_slug ?? '').trim()
    if (!projectSlug) {
      logEvent(this.logger, { event: 'feature_sync_reconcile_skipped', reason: 'slug_invalido' })
      return { projectSlug: String(row.project_slug ?? ''), status: 'skipped', reason: 'slug_invalido' }
    }

    const repoPath = String(row.repo_path ?? '').trim()
    if (!repoPath) {
      // Projeto tem funcionalidades em_andamento, mas não há config de motor
      // aproveitável: skip estruturado (sem git, sem lease, sem sweep).
      logEvent(this.logger, { event: 'feature_sync_reconcile_skipped', projectSlug, reason: 'sem_config' })
      return { projectSlug, status: 'skipped', reason: 'sem_config' }
    }

    const leaseKey = featureSyncReconcilerResourceKey(projectSlug)
    let acquired: boolean
    try {
      // (3) aquisição NÃO-bloqueante: uma tentativa, sem retry.
      acquired = await tryAcquireIntegrationLease(this.pool, leaseKey, this.instanceId, this.claimLeaseTtlMs)
    } catch (error) {
      logEvent(this.logger, {
        event: 'feature_sync_reconcile_failed', projectSlug, fase: 'claim',
        detail: error instanceof Error ? error.message : String(error),
      })
      return { projectSlug, status: 'failed', reason: `claim_falhou: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!acquired) {
      // Varredura ativa (hook GF8 concorrente) ou outro ciclo/instância claimou.
      logEvent(this.logger, { event: 'feature_sync_reconcile_skipped', projectSlug, reason: 'lease_ativo' })
      return { projectSlug, status: 'skipped', reason: 'lease_ativo' }
    }

    try {
      // (4) executor GF8 intacto: sha divergente, lease escopado por feature e
      // gravações são responsabilidade exclusiva de runFeatureSyncSweep.
      const sweep = await this.runSweep(this.pool, {
        projectSlug,
        repoPath,
        repoPathHost: row.repo_path_host ? String(row.repo_path_host) : null,
        projectLayout: (row.project_layout === 'standalone' ? 'standalone' : 'monorepo') satisfies ProjectLayout,
      }, {
        leaseWaitTimeoutMs: this.leaseWaitTimeoutMs,
        instanceId: this.instanceId,
        flagResolver: this.flagResolver,
        now: this.now,
        logger: this.logger,
        onConflict: this.onConflict,
      })
      return this.classifySweep(projectSlug, sweep)
    } catch (error) {
      // (6) throw de UM projeto (repo inacessível, resolveAccessibleRepo etc.):
      // failure estruturada; demais projetos seguem no ciclo.
      const detail = error instanceof Error ? error.message : String(error)
      logEvent(this.logger, { event: 'feature_sync_reconcile_failed', projectSlug, detail })
      return { projectSlug, status: 'failed', reason: detail }
    } finally {
      // Claim SEMPRE liberado (sucesso, failure ou throw), apenas o próprio
      // hold; erro de liberação é logado sem mascarar o resultado.
      try {
        await releaseIntegrationLease(this.pool, leaseKey, this.instanceId)
      } catch (error) {
        this.logger.warn(JSON.stringify({
          event: 'feature_sync_reconcile_release_failed', projectSlug,
          detail: error instanceof Error ? error.message : String(error),
        }))
      }
    }
  }

  /** (5) reclassifica failures `lease_indisponivel` do executor como skipped_active_sweep. */
  private classifySweep(projectSlug: string, sweep: FeatureSyncSweepResult): FeatureSyncReconciledProject {
    if (!sweep.enabled) {
      // Flag virou desligada entre o gate do reconciliador e o executor.
      return { projectSlug, status: 'skipped', reason: 'flag_desativada' }
    }
    const leaseBlocked = sweep.failures.filter(f => f.erro.startsWith('lease_indisponivel'))
    const realFailures = sweep.failures.filter(f => !f.erro.startsWith('lease_indisponivel'))

    if (
      leaseBlocked.length > 0 && realFailures.length === 0
      && sweep.synced.length === 0 && sweep.conflicts.length === 0
    ) {
      // Varredura do hook GF8 em progresso: nada foi feito por competição — o
      // reconciliador não registra isso como falha de ciclo.
      logEvent(this.logger, {
        event: 'feature_sync_reconcile_skipped', projectSlug, reason: 'skipped_active_sweep',
        funcionalidades: leaseBlocked.map(f => f.funcionalidadeId),
      })
      return { projectSlug, status: 'skipped', reason: 'skipped_active_sweep', planned: sweep.planned }
    }

    return {
      projectSlug,
      status: 'swept',
      planned: sweep.planned,
      synced: sweep.synced.length,
      conflicts: sweep.conflicts.length,
      ...(realFailures.length > 0 ? { failures: realFailures.map(f => ({ funcionalidadeId: f.funcionalidadeId, slug: f.slug, erro: f.erro })) } : {}),
    }
  }

  /** Agenda o ciclo periódico; idempotente (nunca duplica timer). */
  start(): void {
    if (this.timer) return
    // `reconcile` carrega a barreira de erro; o void explícito evita unhandled rejection.
    this.timer = setInterval(() => void this.reconcile(), this.intervalMs)
  }

  /** Cancela o ciclo; idempotente. */
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
