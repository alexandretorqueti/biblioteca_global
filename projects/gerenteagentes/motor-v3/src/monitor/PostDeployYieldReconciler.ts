/**
 * Reconciliador do yield da verificação pós-deploy por reativação do pipeline
 * (tarefa task-p2-1385, subtarefa 4). Requisito do usuário: "Caso uma verificação
 * pós deploy esteja rodando e uma tarefa for para análise ou em andamento, ela deve
 * ser pausada, e reiniciada quando o motor estiver novamente em repouso."
 *
 * Dois gates independentes controlam esta lane (task-p2-1401 subtarefa estendeu
 * o gate de INÍCIO à PAUSA): ambos leem a MESMA flag reversível SEM deploy
 * (chave canônica `POST_DEPLOY_REQUIRE_IDLE_FLAG_KEY` em motor_configuracoes),
 * via fonte ÚNICA compartilhada `postDeployRequiresIdleQuery`
 * (src/shared/motorIdlePredicate.ts — o SQL literal da chave vive ONLY lá):
 *   - Gate de INÍCIO (PostDeployVerifier.pipelineIsIdleForPostDeploy / handle()):
 *     decide se uma verificação NOVA só inicia com o motor em repouso.
 *   - Gate de PAUSA/YIELD (este reconciler): decide se uma verificação EM ANDAR é
 *     pausada quando o pipeline reativa. Flag DESLIGADA ⇒ short-circuit ANTES da
 *     consulta de ociosidade: nada é pausado e nenhum log de pausa é emitido
 *     (a configuração vale na prática, não só no papel). Flag LIGADA/ausente ou
 *     erro de leitura (fail-safe ligado) ⇒ fluxo atual intacto.
 *
 * Papel: ciclo periódico que OBSERVA os fatos persistidos e delega a decisão ao
 * PostDeployVerifier.yieldRunningForPipeline — nenhuma lógica de pausa/reemissão
 * vive aqui (o método público do verifier é a fonte única; este reconciler só orquestra):
 *   1. existe verificação 'running' COM lease viva de postdeploy_monitor? (SELECT)
 *      Sem candidatas ⇒ short-circuit antes mesmo das consultas seguintes.
 *   2. flag de repouso desligada? (`postDeployRequiresIdleQuery(this.pool)`
 *      === false ⇒ retorna sem yield/log; ligada ou falha de leitura ⇒ segue);
 *   3. o motor está OCUPADO? (`isMotorIdleQuery(pool)` === false — mesma fonte da
 *      subtarefa 3/gate pipeline_idle: quem conta e quem usa compartilham a decisão);
 *   4. grace de idade > MOTOR_POSTDEPLOY_YIELD_GRACE_MS (default 5min) medido pela
 *      lease mais RECENTE do batch (motor_active_executions.started_at) — corrida
 *      iniciada há menos tempo nunca é abortada;
 * ⇒ chama yieldRunningForPipeline('pipeline_busy'). A retomada no repouso acontece
 * pelo fluxo canônico já existente (mensagem re-enfileirada com delay → handle() →
 * gate idle da subtarefa 3 → claim retry CAS pending→running → NOVA sessão).
 *
 * Idempotência/segurança (padrão FeatureSyncReconciler): claim não-bloqueante por
 * projeto na chave `project:<slug>:postdeploy-yield-reconciler` via integration-lease,
 * guarda inFlight intra-processo, ciclo configurável por env
 * (MOTOR_POSTDEPLOY_YIELD_INTERVAL_MS, default 60s), reconcile()/tick() NUNCA lançam
 * (erro de banco vira log estruturado e o próximo ciclo tenta de novo). Sem projetos:
 * zero SQL além do scan mínimo; sem verificação running candidata: short-circuit antes
 * mesmo de consultar a ociosidade.
 */

import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { isMotorIdleQuery, postDeployRequiresIdleQuery } from '../shared/motorIdlePredicate.js'
import { releaseIntegrationLease, tryAcquireIntegrationLease } from '../features/integration-lease.js'
// Fonte ÚNICA da janela de varredura pós-deploy (subtarefa 1
// posdeploy-resgate-sem-janela-48h): o verifier é o dono da resolução
// (env MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS, default 336h); este reconciler
// apenas a consome — sem segundo literal para a janela jamais divergir.
import { resolvePostDeployScanWindowHours } from './PostDeployVerifier.js'

/** Porta mínima do verifier que este reconciler consome (yieldRunningForPipeline público). */
export interface PostDeployYieldTarget {
  yieldRunningForPipeline(reason: string, options?: { batchIds?: readonly string[] }): Promise<unknown>
}

export interface PostDeployYieldReconcilerOptions {
  /** Intervalo do ciclo em ms (default env MOTOR_POSTDEPLOY_YIELD_INTERVAL_MS → 60_000). */
  intervalMs?: number
  /** Grace de idade da execução antes de abortar (default env MOTOR_POSTDEPLOY_YIELD_GRACE_MS → 300_000 = 5min). */
  graceMs?: number
  /** TTL do claim por projeto em ms (default 30_000, piso do QueueLeadership). */
  claimLeaseTtlMs?: number
  instanceIdOverride?: string | null
}

/** Chave de lease do reconciliador para um projeto. */
export function postDeployYieldReconcilerResourceKey(projectSlug: string): string {
  return `project:${projectSlug}:postdeploy-yield-reconciler`
}

const RUNNING_WITH_LIVE_LEASE_SQL = `SELECT pv.batch_id, pc.slug AS project_slug, MAX(mae.started_at) AS started_at
   FROM motor_postdeploy_verifications pv
   JOIN deploy_batches db ON db.batch_id = pv.batch_id
   JOIN deploy_requests dr ON dr.batch_id = pv.batch_id
   JOIN tarefas t ON t.id = dr.tarefa_id
   JOIN projetos_captados pc ON pc.id = t.projeto_id
   JOIN motor_active_executions mae ON mae.phase = 'postdeploy_monitor'
     AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
    AND mae.expires_at > NOW()
  WHERE db.status = 'succeeded'
    AND db.finished_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
    AND pv.status = 'running'
  GROUP BY pv.batch_id, pc.slug`

/**
 * Idade (ms) de uma linha do scan — null quando o banco não devolveu timestamp
 * legível. mysql2 sem `dateStrings` devolve Date (pools internos) mas driver
 * diverso/config pode entregar string ISO — aceitar ambos evita que o grace
 * vire no-op permanente (candidata nunca amadurece e nada é pausado).
 */
function leaseAgeMs(startedAt: unknown): number | null {
  const ms = startedAt instanceof Date
    ? startedAt.getTime()
    : typeof startedAt === 'string' || typeof startedAt === 'number'
      ? new Date(startedAt).getTime()
      : NaN
  if (!Number.isFinite(ms)) return null
  return Math.max(0, Date.now() - ms)
}

export class PostDeployYieldReconciler {
  private readonly intervalMs: number
  private readonly graceMs: number
  private readonly claimLeaseTtlMs: number
  private readonly instanceId: string
  /** Guarda inFlight intra-processo (ciclos sobrepostos viram no-op). */
  private inFlight = false
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly pool: Pool,
    private readonly verifier: PostDeployYieldTarget,
    options: PostDeployYieldReconcilerOptions = {},
  ) {
    this.intervalMs = positiveOr(options.intervalMs, Number(process.env.MOTOR_POSTDEPLOY_YIELD_INTERVAL_MS || 60_000), 5_000)
    this.graceMs = positiveOr(options.graceMs, Number(process.env.MOTOR_POSTDEPLOY_YIELD_GRACE_MS || 300_000), 1_000)
    // TTL do claim por projeto: mesmo piso/contrato do FeatureSyncReconciler (default 30s).
    const ttlRaw = options.claimLeaseTtlMs !== undefined && Number.isFinite(options.claimLeaseTtlMs) && options.claimLeaseTtlMs > 0
      ? Math.trunc(options.claimLeaseTtlMs)
      : 30_000
    this.claimLeaseTtlMs = Math.max(3_000, ttlRaw)
    this.instanceId = options.instanceIdOverride?.trim() || `${randomUUID()}@${hostname()}`
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => { void this.tick().catch(() => undefined) }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  /** Um ciclo completo. NUNCA lança — erro vira log e o próximo ciclo tenta de novo. */
  async tick(): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    try {
      await this.reconcile()
    } catch (error) {
      console.warn('[PostDeployYieldReconciler] Ciclo falhou:', error instanceof Error ? error.message : String(error))
    } finally {
      this.inFlight = false
    }
  }

  /** Passada única: scan → gate de ociosidade → grace → yield delegando ao verifier. */
  async reconcile(): Promise<{ candidates: number; yieldedProjects: string[] }> {
    const result = { candidates: 0, yieldedProjects: [] as string[] }

    let rows: Array<RowDataPacket & { batch_id: string; project_slug: string | null; started_at: unknown }>
    try {
      ;[rows] = await this.pool.query<Array<RowDataPacket & { batch_id: string; project_slug: string | null; started_at: unknown }>>(
        RUNNING_WITH_LIVE_LEASE_SQL,
        // Janela de varredura configurável (fonte única no verifier, subtarefa 1).
        [resolvePostDeployScanWindowHours()],
      )
    } catch (error) {
      console.warn('[PostDeployYieldReconciler] Scan de candidatas falhou:', error instanceof Error ? error.message : String(error))
      return result
    }
    if (!Array.isArray(rows) || rows.length === 0) return result

    // Gate de PAUSA (task-p2-1401): flag reversível SEM deploy compartilhada com o
    // gate de início do PostDeployVerifier. Desligada ⇒ NÃO pausa verificação em
    // curso e não emite nenhum log de pausa; ligada ou falha de leitura (fail-safe ligado, já
    // resolvido dentro de postDeployRequiresIdleQuery) ⇒ fluxo atual intacto.
    const requiresIdle = await postDeployRequiresIdleQuery(this.pool)
    if (!requiresIdle) return result

    // Pipeline em repouso ⇒ nada a pausar (short-circuit antes do resto).
    let idleNow: boolean
    try {
      idleNow = await isMotorIdleQuery(this.pool)
    } catch (error) {
      // Falha na consulta de ociosidade NUNCA dispara abort — fail-open.
      console.warn('[PostDeployYieldReconciler] Predicado de ociosidade indisponível (fail-open):', error instanceof Error ? error.message : String(error))
      return result
    }
    if (idleNow) return result

    const bySlug = new Map<string, Array<{ batchId: string; ageMs: number | null }>>()
    for (const row of rows) {
      const slug = String(row.project_slug ?? '').trim()
      if (!slug) continue // sem projeto identificável não há chave de lease nem alvo.
      const bucket = bySlug.get(slug) ?? []
      bucket.push({ batchId: String(row.batch_id), ageMs: leaseAgeMs(row.started_at) })
      bySlug.set(slug, bucket)
    }

    for (const [projectSlug, candidates] of bySlug) {
      result.candidates += candidates.length
      const eligible = candidates.filter(c => c.ageMs !== null && c.ageMs > this.graceMs)
      if (eligible.length === 0) continue // grace ainda não venceu para este projeto.

      let acquired: boolean
      try {
        acquired = await tryAcquireIntegrationLease(this.pool, postDeployYieldReconcilerResourceKey(projectSlug), this.instanceId, this.claimLeaseTtlMs)
      } catch (error) {
        console.warn(`[PostDeployYieldReconciler] Claim falhou p/ ${projectSlug}:`, error instanceof Error ? error.message : String(error))
        continue
      }
      if (!acquired) continue // outro ciclo/instância já está pausando este projeto.

      try {
        // Apenas as elegíveis deste projeto entram no yield: o grace é
        // decidido POR LINHA aqui, e o verifier global nunca deve abortar
        // corrida recém-iniciada de outro projeto no mesmo ciclo.
        const summary = await this.verifier.yieldRunningForPipeline('pipeline_busy', {
          batchIds: eligible.map(c => c.batchId),
        }) as { yielded?: number } | undefined
        if ((summary?.yielded ?? 0) > 0) result.yieldedProjects.push(projectSlug)
      } catch (error) {
        // yieldRunningForPipeline é documentado como nunca-lançar; defesa em profundidade.
        console.warn(`[PostDeployYieldReconciler] Yield falhou p/ ${projectSlug}:`, error instanceof Error ? error.message : String(error))
      } finally {
        try {
          await releaseIntegrationLease(this.pool, postDeployYieldReconcilerResourceKey(projectSlug), this.instanceId)
        } catch (error) {
          console.warn(`[PostDeployYieldReconciler] Release falhou p/ ${projectSlug}:`, error instanceof Error ? error.message : String(error))
        }
      }
    }

    return result
  }
}

function positiveOr(value: number | undefined, fallback: number, floor: number): number {
  const candidate = value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
  return Math.max(floor, Number.isFinite(candidate) && candidate > 0 ? candidate : floor)
}
