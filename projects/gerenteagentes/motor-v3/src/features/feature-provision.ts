/**
 * GF4 (parte b/c/d) — `provisionFeatureBranch`: hook de criação/início de
 * funcionalidade sob o lease de integração, com gravação do SHA na entidade.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §3 (branch `feat/<slug>` a partir do HEAD da base), §3.6 (pré-condição
 * `sync_state='ok' && last_synced_base_sha == HEAD da base`), §9 GF4/GF13
 * (flag `MOTOR_FEATURES_ENABLED`, default desligado).
 *
 * O que esta função garante:
 * 1. FLAG: nada acontece (nenhum SELECT de entidade, nenhum lease, nenhum git)
 *    enquanto `MOTOR_FEATURES_ENABLED` estiver desligada/ausente em
 *    `motor_configuracoes` — resolvida via `createGovernanceFlagResolver(pool)`,
 *    o mesmo padrão de RolloutPolicy (ausência/erro = desligado).
 * 2. LEASE: toda operação git ocorre sob o lease de integração
 *    `integrationResourceKey({ projectSlug })` (= `project:<slug>:integration`
 *    na tabela `motor_queue_leadership`), com o MESMO SQL upsert/TTL/release
 *    de queue/QueueLeadership.ts. Lease ocupado → espera com retry
 *    (2s/~5min, padrão do lock de integração) e falha limpa
 *    (`lease_indisponivel`) sem tocar no git; lease sempre liberado no finally,
 *    inclusive em erro, e nunca libera hold de outro instance.
 * 3. IDEMPOTÊNCIA DUPLA (git + DB):
 *    - git: `ensureFeatureBranch` (feature-branch.ts) não recria, não reseta
 *      e não move branch existente;
 *    - DB: regrava `funcionalidades.last_synced_base_sha` apenas quando há
 *      fato novo — entidade sem sha registrado, ou branch (re)criada nesta
 *      chamada. Re-execução com sha gravado e branch existente deixa a
 *      entidade inalterada (nenhum UPDATE).
 *    No instante da criação `feat/<slug>` == HEAD da base, o que já satisfaz
 *    a pré-condição §3.6 sem coluna nova (usa a existente do schema GF2).
 *
 * PONTO EXATO DE INTEGRAÇÃO (costura contratual — ligação de 1 linha):
 * `projects/gerenteagentes/api/gerenteagentes.service.ts` →
 * `criarFuncionalidade()` (GF2), logo após o INSERT bem-sucedido (`criado`),
 * e em qualquer futuro fluxo de "início" da funcionalidade:
 *
 *   await provisionFeatureBranch(motorPool, {
 *     funcionalidadeId: criado.id,
 *     repoPath, repoPathHost, projectLayout, // do projeto/resolverRepo do chamador
 *   });
 *
 * A ligação direta ainda NÃO foi feita porque a API da Biblioteca não importa
 * motor-v3 (build/moduleResolution distintos — CJS via @swc-node/register vs
 * pacote ESM autocontido; ver a política registrada em api/macro-plan.ts:5-6 e
 * api/generation-telegram-notifier.ts:6-8). O acoplamento deve entrar pelo
 * surface do próprio motor (rota/worker GF5+) ou quando houver precedente de
 * import API→motor-v3, sempre mantendo esta função como único guard da flag
 * (chamada desligada = no-op barato, sem I/O).
 */
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { integrationResourceKey, type ProjectLayout } from '../execution/GitWorktreePreparer.js'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'
import {
  ensureFeatureBranch,
  type EnsureFeatureBranchInput,
  type EnsureFeatureBranchResult,
} from './feature-branch.js'

/** Chave da flag de features em `motor_configuracoes` (§9 GF13; default desligado). */
export const MOTOR_FEATURES_ENABLED_FLAG = 'MOTOR_FEATURES_ENABLED'

export interface ProvisionFeatureBranchInput {
  /** `funcionalidades.id` recém-criada/iniciada (entidade é a fonte de verdade). */
  funcionalidadeId: number
  /** Caminho do repo no namespace da API (container), como em ensureFeatureBranch. */
  repoPath: string
  /** Caminho persistido no namespace do host (opcional). */
  repoPathHost?: string | null
  /** Layout do projeto (mesma semântica do GitWorktreePreparer). */
  projectLayout?: ProjectLayout | null
}

export type ProvisionFeatureBranchResult =
  | { enabled: false; skipped: 'flag_desativada' }
  | {
      enabled: true
      funcionalidadeId: number
      /** Ref garantida existente (`feat/<slug>`). */
      branch: string
      /** SHA da branch lido do git (== HEAD da base na criação). */
      sha: string
      /** true apenas quando o git criou a branch nesta chamada. */
      created: boolean
      /** true apenas quando a entidade foi gravada nesta chamada. */
      recorded: boolean
    }

export interface ProvisionFeatureBranchDeps {
  /** Resolver de flags (default: createGovernanceFlagResolver(pool)). */
  flagResolver?: (key: string) => boolean | Promise<boolean>
  /** Mecanismo git (default: ensureFeatureBranch; injetável para testes). */
  ensure?: (input: EnsureFeatureBranchInput) => Promise<EnsureFeatureBranchResult>
  /** Identificador do holder do lease (default: uuid@hostname). */
  instanceId?: string
  /** TTL do lease em ms (default: 30_000, mesmo piso do QueueLeadership). */
  leaseTtlMs?: number
  /** Intervalo de retry do lease em ms (default: 2_000, padrão do lock de integração). */
  leaseRetryDelayMs?: number
  /** Tempo máximo de espera pelo lease em ms (default: 300_000). */
  leaseWaitTimeoutMs?: number
  /** Função de espera (injetável para testes). */
  sleep?: (ms: number) => Promise<void>
}

interface FuncionalidadeRow extends RowDataPacket {
  id: number
  project_slug: string
  slug: string
  base_branch: string
  last_synced_base_sha: string | null
  status: string
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Adquire o lease de integração com o MESMO contrato SQL de QueueLeadership
 * (upsert atômico que só assume lease expirado ou do próprio holder).
 */
async function tryAcquireIntegrationLease(
  pool: Pool, key: string, instanceId: string, leaseTtlMs: number,
): Promise<boolean> {
  const ttlSeconds = Math.max(1, Math.ceil(leaseTtlMs / 1000))
  await pool.query(
    `INSERT INTO motor_queue_leadership
       (leadership_key, holder_id, lease_expires_at, acquired_at, updated_at)
     VALUES (?, ?, DATE_ADD(NOW(3), INTERVAL ? SECOND), NOW(3), NOW(3))
     ON DUPLICATE KEY UPDATE
       acquired_at = IF(lease_expires_at < NOW(3) OR holder_id = VALUES(holder_id), IF(holder_id = VALUES(holder_id), acquired_at, NOW(3)), acquired_at),
       holder_id = IF(lease_expires_at < NOW(3) OR holder_id = VALUES(holder_id), VALUES(holder_id), holder_id),
       lease_expires_at = IF(lease_expires_at < NOW(3) OR holder_id = VALUES(holder_id), DATE_ADD(NOW(3), INTERVAL ? SECOND), lease_expires_at),
       updated_at = NOW(3)`,
    [key, instanceId, ttlSeconds, ttlSeconds],
  )
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT holder_id FROM motor_queue_leadership WHERE leadership_key = ?', [key],
  )
  return rows[0]?.holder_id === instanceId
}

/** Libera apenas o próprio hold (mesma semântica de QueueLeadership.release). */
async function releaseIntegrationLease(pool: Pool, key: string, instanceId: string): Promise<void> {
  await pool.query(
    'UPDATE motor_queue_leadership SET lease_expires_at = NOW(3), updated_at = NOW(3) WHERE leadership_key = ? AND holder_id = ?',
    [key, instanceId],
  )
}

/**
 * Garante `feat/<slug>` (a partir do HEAD atual da `base_branch` da entidade)
 * e grava o SHA em `funcionalidades.last_synced_base_sha`, sob o lease de
 * integração do projeto. Idempotente em git e DB (ver docblock do módulo).
 */
export async function provisionFeatureBranch(
  pool: Pool,
  args: ProvisionFeatureBranchInput,
  deps: ProvisionFeatureBranchDeps = {},
): Promise<ProvisionFeatureBranchResult> {
  // (d) flag primeiro: desligada/ausente = zero efeito em qualquer caminho.
  const flagResolver = deps.flagResolver ?? createGovernanceFlagResolver(pool)
  const enabled = Boolean(await flagResolver(MOTOR_FEATURES_ENABLED_FLAG))
  if (!enabled) return { enabled: false, skipped: 'flag_desativada' }

  const funcionalidadeId = Number(args.funcionalidadeId)
  if (!Number.isSafeInteger(funcionalidadeId) || funcionalidadeId <= 0) {
    throw new Error(`funcionalidade_invalida: funcionalidadeId deve ser inteiro positivo (recebido: ${String(args.funcionalidadeId)})`)
  }

  const instanceId = deps.instanceId ?? `${randomUUID()}@${hostname()}`
  const leaseTtlMs = Math.max(3_000, deps.leaseTtlMs ?? 30_000)
  const leaseRetryDelayMs = Math.max(0, deps.leaseRetryDelayMs ?? 2_000)
  const leaseWaitTimeoutMs = Math.max(0, deps.leaseWaitTimeoutMs ?? 300_000)
  const sleep = deps.sleep ?? defaultSleep
  const ensure = deps.ensure ?? ensureFeatureBranch

  // Chave do lease ANTES de qualquer leitura: só sabemos o projeto pela entidade,
  // e a entidade só é lida sob o lease (nenhuma decisão git fora da exclusão mútua).
  // Para obter project_slug do lease usamos a entidade; ela não muda de projeto
  // (slug/project imutáveis na GF2), então a leitura inicial não precisa do lease —
  // a decisão de git sim.
  const [entidades] = await pool.query<FuncionalidadeRow[]>(
    `SELECT id, project_slug, slug, base_branch, last_synced_base_sha, status
       FROM funcionalidades WHERE id = ? LIMIT 1`,
    [funcionalidadeId],
  )
  const entidade = entidades[0]
  if (!entidade) throw new Error(`funcionalidade_nao_encontrada: funcionalidades.id=${funcionalidadeId}`)

  const leaseKey = integrationResourceKey({ projectSlug: entidade.project_slug })
  const deadline = Date.now() + leaseWaitTimeoutMs
  let acquired = false
  for (;;) {
    if (await tryAcquireIntegrationLease(pool, leaseKey, instanceId, leaseTtlMs)) {
      acquired = true
      break
    }
    if (Date.now() >= deadline) {
      throw new Error(`lease_indisponivel: lease de integração ocupado (${leaseKey}) após ${leaseWaitTimeoutMs}ms de espera`)
    }
    await sleep(leaseRetryDelayMs)
  }

  try {
    // Releitura sob o lease: outro holder pode ter provisionado entre a disputa
    // e a aquisição; a idempotência de git+DB decide a partir do estado atual.
    const [atuais] = await pool.query<FuncionalidadeRow[]>(
      `SELECT id, project_slug, slug, base_branch, last_synced_base_sha, status
        FROM funcionalidades WHERE id = ? LIMIT 1`,
      [funcionalidadeId],
    )
    const atual = atuais[0] ?? entidade
    const registrado = String(atual.last_synced_base_sha ?? '').trim() || null

    const resultado = await ensure({
      repoPath: args.repoPath,
      repoPathHost: args.repoPathHost ?? null,
      projectLayout: args.projectLayout ?? null,
      baseBranch: atual.base_branch,
      slug: atual.slug,
    })

    // (b) não regrava quando a entidade já registra sha e a branch só foi
    // reaproveitada (created=false); grava na criação/adoção órfã ou recovery.
    let recorded = false
    if (!registrado || resultado.created) {
      await pool.query(
        'UPDATE funcionalidades SET last_synced_base_sha = ? WHERE id = ?',
        [resultado.sha, funcionalidadeId],
      )
      recorded = true
    }

    return {
      enabled: true,
      funcionalidadeId,
      branch: resultado.branch,
      sha: resultado.sha,
      created: resultado.created,
      recorded,
    }
  } finally {
    // (c) lease sempre liberado, inclusive em erro; erro de liberação não
    // mascara o erro original.
    if (acquired) {
      try {
        await releaseIntegrationLease(pool, leaseKey, instanceId)
      } catch (error) {
        console.warn('[feature-provision] falha ao liberar lease de integração:', error instanceof Error ? error.message : error)
      }
    }
  }
}
