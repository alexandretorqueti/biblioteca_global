/**
 * PostDeploySessionWatchdog — watchdog de estagnação da sessão pós-deploy.
 * task-p2-1385 subtarefa 2 (portado do commit órfão ad13f97c à arquitetura atual da base).
 * Requisito do usuário (Alexandre): a verificação pós-deploy olha a sessão a cada ~15 minutos;
 * sem avanço/mudança de contexto no período, interrompe a sessão estagnada no Console, limpa o
 * estado e reinicia pelo caminho canônico de resgate.
 *
 * Problema coberto: uma verificação pós-deploy pode ficar `running` com lease vivo e a sessão do
 * monitor parada há horas (modelo travado, Gateway sem sinal de run). O gateway NÃO expõe reset/extensão
 * de timeout de sessão (`ConsoleHttpApi`: createSession / sendMessage / describe / abort / archive / history) —
 * o único equivalente operacional é ABORTAR e re-pendear. Este watchdog faz exatamente isso, guiado pela sonda
 * canônica (`postDeploySessionProbe`) e por `progressSignal`/`activity.fingerprint` como evidência de progresso:
 *   - fingerprint mudou desde o último ciclo ⇒ progresso: renova heartbeat da verificação;
 *   - fingerprint inalterada por >= N ciclos consecutivos (default 2 ⇒ ~30min no ciclo de 15min) ⇒ restart por
 *     estagnação: abort best-effort + purga de leases órfãs + CAS re-pend com retry_count+1 via primitiva canônica
 *     do verifier (`cremateOrTerminalizeClaim`) + reemissão DEPLOY_BATCH_SUCCEEDED {retry:true} ancorada em
 *     correlation_id determinístico + evento postdeploy_watchdog_stagnant_restart.
 * Regras herdadas da classe R1 (anti-incidente-1137): ambiguidade jamais mata — dead/done/unknown/no-console são
 * no-op (outros mecanismos cuidam); tick nunca lança; guard inFlight coalesce passadas sobrepostas; o watchdog age
 * apenas em estagnação CONFIRMADA por fingerprint — nunca cria segunda sessão sobre uma viva sem prova.
 */

import type { Pool } from 'mysql2/promise'

/**
 * Contrato estrutural mínimo exigido do PostDeployVerifier (inversão de dependência:
 * o watchdog não importa o verifier — evita ciclo e mantém os dois testáveis isolados).
 * Implementado por PostDeployVerifier.evaluateWatchdogStagnation / .restartStagnatedPostDeployBatch.
 */
export interface StagnationRestartTarget {
  /** Decide progresso/estagnação para um batch candidato; retorna a ação recomendada. */
  evaluateWatchdogStagnation(batchId: string, nowMs: number): Promise<WatchdogDecision>
  /** Executa o restart por estagnação já com todas as primitivas canônicas do verifier. */
  restartStagnatedPostDeployBatch(
    batchId: string,
    decision: WatchdogDecision,
  ): Promise<'restarted' | 'skipped'>
}

export type WatchdogAction = 'progress' | 'stagnant_restart' | 'noop'

export interface WatchdogDecision {
  action: WatchdogAction
  /** Motivo humano-legível (auditoria/evento). */
  reason?: string | undefined
  /** Ciclos consecutivos sem mudança de fingerprint quando action='stagnant_restart'. */
  consecutiveCyclesWithoutChange?: number | undefined
}

export interface PostDeploySessionWatchdogOptions {
  /** Intervalo entre ciclos; default 900_000 ms (15 min), piso de segurança 60 s. */
  intervalMs?: number | undefined
}

/** Âncora determinística usada em correlation_id/outbox e eventos deste watchdog (testável). */
export function postdeployWatchdogCorrelationAnchor(batchId: string): string {
  return `postdeploy-watchdog-${batchId}`
}

function positiveOr(raw: unknown, fallback: number, floor: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < floor) return Math.max(floor, fallback)
  return Math.trunc(parsed)
}

export class PostDeploySessionWatchdog {
  private readonly pool: Pool
  private readonly verifier: StagnationRestartTarget | null
  private readonly intervalMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight = false

  constructor(pool: Pool, verifier: StagnationRestartTarget | null, options?: PostDeploySessionWatchdogOptions) {
    this.pool = pool
    this.verifier = verifier ?? null
    this.intervalMs = positiveOr(
      process.env.MOTOR_POSTDEPLOY_WATCHDOG_INTERVAL_MS,
      options?.intervalMs ?? 900_000, // ciclo de 15 minutos (requisito da subtarefa)
      60_000, // piso defensivo — nunca mais denso que o resume-pending existente.
    )
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.intervalMs)
    ;(this.timer as unknown as { unref?: () => void })?.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  getIntervalMs(): number { return this.intervalMs }

  /** Um ciclo completo; NUNCA lança (erros viram log best-effort). */
  async tick(nowMs: number = Date.now()): Promise<void> {
    if (this.inFlight) return // coalescing: passada sobreposta não empilha sondas/abort.
    this.inFlight = true
    try {
      await this.runCycle(nowMs)
    } catch (error) {
      console.error('[PostDeploySessionWatchdog] tick falhou:', error instanceof Error ? error.message : String(error))
    } finally {
      this.inFlight = false
    }
  }

  private async runCycle(nowMs: number): Promise<void> {
    if (!this.verifier) return
    const candidates = await this.listRunningMonitorCandidates()
    for (const candidate of candidates) {
      try {
        const decision = await this.verifier.evaluateWatchdogStagnation(candidate.batchId, nowMs)
        if (decision.action === 'noop') continue
        if (decision.action === 'progress') {
          // Progresso observado ⇒ renova a janela de heartbeat da verificação running.
          await this.touchHeartbeatBestEffort(candidate.batchId, candidate.claimExecutionId)
          continue
        }
        const outcome = await this.verifier.restartStagnatedPostDeployBatch(candidate.batchId, decision)
        if (outcome !== 'restarted') continue // CAS perdido/terminal ⇒ outro dono já resolveu; nada a fazer.
      } catch (error) {
        console.error(`[PostDeploySessionWatchdog] candidato ${candidate.batchId} falhou:`, error instanceof Error ? error.message : String(error))
      }
    }
  }

  /** Batches com verificação `running` + lease postdeploy_monitor VIVO no motor_active_executions. */
  private async listRunningMonitorCandidates(): Promise<Array<{ batchId: string; claimExecutionId: string | null }>> {
    const [rows] = await this.pool.query(
      // Lease postdeploy_monitor VIVA (mesmo predicado prefixo-exato do verifier:
      // LEFT(execution_id, len(batch)+12) = CONCAT('postdeploy-', batch, '-')).
      `SELECT pv.batch_id AS batch_id, MAX(mae.execution_id) AS execution_id
         FROM motor_postdeploy_verifications pv
         JOIN motor_active_executions mae
           ON mae.phase = 'postdeploy_monitor'
          AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
        WHERE pv.status = 'running'
          AND COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) IS NOT NULL
        GROUP BY pv.batch_id`,
    ) as unknown as [Array<Record<string, unknown>>, unknown]
    if (!Array.isArray(rows)) return []
    return rows.map(row => ({ batchId: String((row as any).batch_id ?? ''), claimExecutionId: ((row as any).execution_id == null) ? null : String((row as any).execution_id) })).filter(c => c.batchId.length > 0)
  }

  private async touchHeartbeatBestEffort(batchId: string, _monitorExecutionId: string | null): Promise<void> {
    try {
      // Renova a janela clássica de frescor da verificação running (mesma coluna que o
      // verifier usa em touchVerificationHeartbeat); fire-and-forget — falha nunca derruba o ciclo.
      await this.pool.query(`UPDATE motor_postdeploy_verifications SET heartbeat_at = NOW(), updated_at = NOW() WHERE batch_id = ? AND status = 'running'`, [batchId])
    } catch (error) {
      console.warn(`[PostDeploySessionWatchdog] toque de heartbeat falhou p/ ${batchId} (no-op):`, error instanceof Error ? error.message : String(error))
    }
  }
}
