/**
 * GF14 gap (incidente 2026-12-07, bloco Revisão do Analista): hook de conflito
 * do FeatureSyncReconciler periódico COM emissão de catálogo.
 *
 * Contexto: o emitter `emitFeatureEvent` só estava ligado na varredura do
 * DeployConsumer (pós-deploy). Conflito detectado pelo reconciler periódico —
 * a origem mais comum — ficava apenas no eco estruturado default e a reação
 * `feature_sync_conflict → feature_create_fix_task` nunca disparava (zero
 * registros em motor_operation_log; nenhuma tarefa syncfix criada).
 *
 * Este hook espelha o envelope do hook pós-deploy, sem batch/tarefa de
 * contexto (a varredura periódica não tem lote). Dedup a jusante, inalterado:
 * - chat: âncora `featureSyncConflictMarker(funcionalidadeId, baseSha)`;
 * - tarefa: external_id `syncfix-<func>-<baseSha>` + portão "máximo 1 aberta".
 *
 * Contrato: NUNCA lança (o emitter por contrato não lança; o try/catch é o
 * duplo cinto — a varredura periódica jamais quebra por falha de emissão).
 * Flag MOTOR_FEATURES_AUTOFIX_ENABLED desligada = no-op governado pelo emitter.
 */
import {
  emitFeatureEvent,
  type FeatureEventDeps,
  type FeatureEventQueryable,
} from './feature-event-emitter.js'
import type { FeatureSyncConflictAlert } from './feature-sync-exec.js'

export interface ReconcilerSyncConflictHookDeps {
  /** Pool mysql2 (ou compatível) do motor. */
  pool: unknown
  /** Emissor do catálogo §8.3 (default: `emitFeatureEvent` — fake em teste). */
  emit?: typeof emitFeatureEvent
  /** Extras passados ao `deps` do emissor (flagResolver/loader/executor/logger). */
  featureEventDeps?: Omit<FeatureEventDeps, 'pool'>
  /** Eco estruturado (default: console.warn — fake em teste). */
  warn?: (message: string) => void
  /** Log de resultado da emissão (default: console.log — fake em teste). */
  log?: (message: string) => void
  /** Log de falha inesperada da emissão (default: console.error — fake em teste). */
  error?: (message: string) => void
}

export function createReconcilerSyncConflictHook(
  deps: ReconcilerSyncConflictHookDeps,
): (alert: FeatureSyncConflictAlert) => Promise<void> {
  const emit = deps.emit ?? emitFeatureEvent
  const pool = deps.pool as unknown as FeatureEventQueryable
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const log = deps.log ?? ((message: string) => console.log(message))
  const error = deps.error ?? ((message: string) => console.error(message))
  return async (alert: FeatureSyncConflictAlert): Promise<void> => {
    // Eco estruturado permanente (mesma forma do default do reconciler).
    warn(JSON.stringify({
      event: 'feature_sync_conflict', origin: 'feature_sync_reconciler',
      projectSlug: alert.projectSlug, funcionalidadeId: alert.funcionalidadeId,
      slug: alert.slug, branch: alert.branch, arquivos: alert.arquivos,
      baseSha: alert.baseSha, featSha: alert.featSha,
    }))
    try {
      const outcome = await emit({
        eventCode: 'feature_sync_conflict',
        funcionalidadeId: alert.funcionalidadeId,
        baseSha: alert.baseSha,
        diagnostico: `${alert.branch}: ${alert.arquivos.length} arquivo(s) em conflito ao integrar base ${alert.baseSha} (feat antes do merge abortado: ${alert.featSha})`,
        metadata: {
          slug: alert.slug,
          featSha: alert.featSha,
          arquivos: alert.arquivos,
          branch: alert.branch,
          projectSlug: alert.projectSlug,
          contexto: 'gf14-periodic-reconciler',
        },
        deps: { pool, ...(deps.featureEventDeps ?? {}) },
      })
      log(JSON.stringify({
        event: outcome.emitted ? 'feature_event_emitted' : 'feature_event_not_emitted',
        origin: 'feature_sync_reconciler',
        funcionalidadeId: alert.funcionalidadeId,
        ...(!outcome.emitted
          ? {
            skipped: 'skipped' in outcome ? outcome.skipped : undefined,
            failed: 'failed' in outcome ? outcome.failed : undefined,
          }
          : {}),
      }))
    } catch (emitError) {
      error(JSON.stringify({
        event: 'feature_event_emit_failed', origin: 'feature_sync_reconciler',
        funcionalidadeId: alert.funcionalidadeId,
        error: emitError instanceof Error ? emitError.message : String(emitError),
      }))
    }
  }
}
