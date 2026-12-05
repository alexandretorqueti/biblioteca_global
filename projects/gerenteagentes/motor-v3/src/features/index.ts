/**
 * Índice do surface de features (GF1–GF13) — re-exporta os módulos de
 * `src/features/` para consumidores do motor (deploy/monitor/execution).
 *
 * Cada módulo mantém sua documentação própria; este índice existe para que a
 * costura da varredura pós-deploy (GF8) e futuros hooks importem do mesmo
 * lugar, sem depender de caminhos internos.
 */
export * from './feature-branch.js'
export * from './feature-provision.js'
export * from './feature-slug.js'
export * from './feature-sync-alert.js'
export * from './feature-sync-exec.js'
export * from './feature-sync-plan.js'
export * from './ambiente-teste-plan.js'
export * from './ambiente-teste-exec.js'
export * from './ambiente-teste-reconciler.js'
export * from './feature-sync-reconciler.js'
export * from './integration-lease.js'
export * from './lineage-base.js'
export * from './promotion-target.js'
