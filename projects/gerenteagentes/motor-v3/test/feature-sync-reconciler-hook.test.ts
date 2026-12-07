// @vitest-environment node
// Regressão 2026-12-07 (bloco Revisão do Analista): o reconciler periódico
// detectava feature_sync_conflict mas NUNCA emitia o evento de catálogo —
// a reação feature_create_fix_task (GF14) só disparava na origem pós-deploy.
import { describe, expect, it, vi } from 'vitest'
import { createReconcilerSyncConflictHook } from '../src/features/feature-sync-reconciler-hook.js'
import type { FeatureSyncConflictAlert } from '../src/features/feature-sync-exec.js'

const alert: FeatureSyncConflictAlert = {
  funcionalidadeId: 1,
  slug: 'revisao-do-analista',
  projectSlug: 'gerenteagentes',
  branch: 'feat/revisao-do-analista',
  arquivos: ['projects/gerenteagentes/migrations/meta/_journal.json'],
  baseSha: 'base-sha-1',
  featSha: 'feat-sha-1',
}

describe('hook de conflito do reconciler periódico — emissão GF14 (gap 2026-12-07)', () => {
  it('emite feature_sync_conflict com o envelope canônico (baseSha, arquivos, branch, contexto)', async () => {
    const emit = vi.fn().mockResolvedValue({ emitted: true, eventCode: 'feature_sync_conflict', funcionalidadeId: 1, batchId: null, reactions: [] })
    const hook = createReconcilerSyncConflictHook({ pool: {}, emit, warn: vi.fn(), log: vi.fn(), error: vi.fn() })
    await hook(alert)

    expect(emit).toHaveBeenCalledTimes(1)
    const input = emit.mock.calls[0][0]
    expect(input.eventCode).toBe('feature_sync_conflict')
    expect(input.funcionalidadeId).toBe(1)
    expect(input.baseSha).toBe('base-sha-1')
    expect(input.metadata).toMatchObject({
      slug: 'revisao-do-analista',
      featSha: 'feat-sha-1',
      branch: 'feat/revisao-do-analista',
      arquivos: ['projects/gerenteagentes/migrations/meta/_journal.json'],
      projectSlug: 'gerenteagentes',
      contexto: 'gf14-periodic-reconciler',
    })
    expect(input.diagnostico).toContain('feat/revisao-do-analista')
    expect(input.diagnostico).toContain('base-sha-1')
    // Sem batch/tarefa de contexto: a varredura periódica não tem lote.
    expect(input.batchId).toBeUndefined()
    expect(input.databaseTaskId).toBeUndefined()
  })

  it('mantém o eco estruturado feature_sync_conflict (origin=feature_sync_reconciler)', async () => {
    const warn = vi.fn()
    const hook = createReconcilerSyncConflictHook({
      pool: {}, emit: vi.fn().mockResolvedValue({ emitted: false, skipped: 'flag_desativada' }),
      warn, log: vi.fn(), error: vi.fn(),
    })
    await hook(alert)
    const echo = JSON.parse(warn.mock.calls[0][0])
    expect(echo).toMatchObject({ event: 'feature_sync_conflict', origin: 'feature_sync_reconciler', funcionalidadeId: 1, baseSha: 'base-sha-1' })
  })

  it('falha do emitter NUNCA propaga (varredura periódica não quebra)', async () => {
    const error = vi.fn()
    const hook = createReconcilerSyncConflictHook({
      pool: {}, emit: vi.fn().mockRejectedValue(new Error('catalogo indisponivel')),
      warn: vi.fn(), log: vi.fn(), error,
    })
    await expect(hook(alert)).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({ event: 'feature_event_emit_failed', origin: 'feature_sync_reconciler' })
  })

  it('skip governado (flag desligada) é logado sem erro', async () => {
    const log = vi.fn()
    const error = vi.fn()
    const hook = createReconcilerSyncConflictHook({
      pool: {}, emit: vi.fn().mockResolvedValue({ emitted: false, skipped: 'flag_desativada' }),
      warn: vi.fn(), log, error,
    })
    await hook(alert)
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'feature_event_not_emitted', skipped: 'flag_desativada' })
    expect(error).not.toHaveBeenCalled()
  })
})
