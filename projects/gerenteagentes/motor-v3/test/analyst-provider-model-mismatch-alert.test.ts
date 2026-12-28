// @vitest-environment node
/**
 * task-p2-1239 (subtarefa 5): observabilidade da propagação reserved→runner no
 * caminho ANALYSIS. Ao criar a sessão de análise, modelo cujo provider difere
 * do provider reservado em `task_runtime_facts.provider` deve emitir alerta
 * estruturado `provider_model_mismatch` (console.warn JSON, precedente de
 * `provider_config_unresolved`). Sessões coerentes não emitem; falha do alerta
 * nunca bloqueia a sessão (fail-open).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  createAnalystProviderModelMismatchAlert,
  type ProviderModelMismatchEvent,
} from '../src/analysis/ProviderModelMismatchAlert.js'

/** Fake pool com mysql2 tuple [rows, fields]; `null` = fato inexistente. */
function fakePool(provider: string | null | undefined): Pool {
  return {
    query: vi.fn(async () => [provider === null ? [] : [{ provider }], []]),
  } as unknown as Pool
}

const INPUT = {
  taskId: 'task-p2-1239',
  executionId: 'exec-analysis-1',
  tarefaId: 1239,
  effectiveModel: 'vllm/qwen4-35b-a3b',
}

afterEach(() => vi.restoreAllMocks())

describe('createAnalystProviderModelMismatchAlert — divergência emite alerta', () => {
  it('provider reservado ≠ provider do modelo efetivo → evento estruturado completo', async () => {
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(fakePool('alibaba'), e => events.push(e))
    const event = await alert(INPUT)
    expect(event).not.toBeNull()
    expect(event).toEqual({
      event: 'provider_model_mismatch',
      phase: 'analysis',
      taskId: 'task-p2-1239',
      executionId: 'exec-analysis-1',
      reservedProvider: 'alibaba',
      effectiveModel: 'vllm/qwen4-35b-a3b',
      effectiveProvider: 'vllm',
    })
    expect(events).toHaveLength(1)
  })

  it('canal padrão é console.warn com JSON (precedente provider_config_unresolved)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const alert = createAnalystProviderModelMismatchAlert(fakePool('alibaba'))
    await alert(INPUT)
    expect(warn).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(warn.mock.calls[0][0] as string)
    expect(payload.event).toBe('provider_model_mismatch')
    expect(payload.phase).toBe('analysis')
    expect(payload.reservedProvider).toBe('alibaba')
    expect(payload.effectiveProvider).toBe('vllm')
  })

  it('consulta é leve e por tarefa (task_runtime_facts.provider)', async () => {
    const pool = fakePool('vllm-4090')
    await createAnalystProviderModelMismatchAlert(pool)(INPUT)
    const [sql, params] = vi.mocked(pool.query).mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('task_runtime_facts')
    expect(params).toEqual([1239])
  })

  it('comparação tolerante a casing/espaços: ALIBAba vs alibaba não é incidente', async () => {
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(fakePool(' Alibaba '), e => events.push(e))
    expect(await alert({ ...INPUT, effectiveModel: 'alibaba/qwen4-max' })).toBeNull()
    expect(events).toHaveLength(0)
  })
})

describe('createAnalystProviderModelMismatchAlert — coerência e casos silenciosos', () => {
  it('sessão coerente (provider reservado == provider do modelo) NÃO emite alerta', async () => {
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(fakePool('vllm'), e => events.push(e))
    expect(await alert(INPUT)).toBeNull()
    expect(events).toHaveLength(0)
  })

  it('sem provider reservado (fato ausente, NULL ou vazio) não emite alerta', async () => {
    for (const provider of [null, undefined, '']) {
      const events: ProviderModelMismatchEvent[] = []
      const alert = createAnalystProviderModelMismatchAlert(fakePool(provider), e => events.push(e))
      expect(await alert(INPUT)).toBeNull()
      expect(events).toHaveLength(0)
    }
  })

  it('modelo sem prefixo org/model (ex.: console-default) é indecidível → sem alerta e sem query', async () => {
    const pool = fakePool('alibaba')
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(pool, e => events.push(e))
    expect(await alert({ ...INPUT, effectiveModel: 'console-default' })).toBeNull()
    expect(await alert({ ...INPUT, effectiveModel: null })).toBeNull()
    expect(events).toHaveLength(0)
    expect(vi.mocked(pool.query)).not.toHaveBeenCalled()
  })
})

describe('createAnalystProviderModelMismatchAlert — fail-open nunca bloqueia a sessão', () => {
  it('falha da consulta ao banco não rejeita o alerta (retorna null, sem emitir)', async () => {
    const pool = { query: vi.fn(async () => { throw new Error('MySQL indisponível') }) } as unknown as Pool
    const events: ProviderModelMismatchEvent[] = []
    await expect(createAnalystProviderModelMismatchAlert(pool, e => events.push(e))(INPUT)).resolves.toBeNull()
    expect(events).toHaveLength(0)
  })

  it('falha no emissor (console) não rejeita o alerta', async () => {
    const emit = vi.fn(() => { throw new Error('sink quebrado') })
    await expect(createAnalystProviderModelMismatchAlert(fakePool('alibaba'), emit)(INPUT)).resolves.toBeNull()
    expect(emit).toHaveBeenCalledTimes(1)
  })
})

describe('createAnalystProviderModelMismatchAlert — reserva × par efetivo persistido (task-p2-1381 subtarefa 2)', () => {
  it('reservedProvider explícito divergente → alerta mesmo com o fato já atualizado (sem reler o banco)', async () => {
    // Pós-persistência o fato carrega o provider EFETIVO; relê-lo mascararia a
    // divergência. O parâmetro capturado antes da persistência prevalece e nem
    // chega ao pool.
    const pool = fakePool('vllm') // fato já persistido com o par efetivo
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(pool, e => events.push(e))
    const event = await alert({ ...INPUT, reservedProvider: 'alibaba' })
    expect(event).toMatchObject({ reservedProvider: 'alibaba', effectiveProvider: 'vllm' })
    expect(events).toHaveLength(1)
    expect(vi.mocked(pool.query)).not.toHaveBeenCalled()
  })

  it('reservedProvider explícito coerente → sem alerta e sem query', async () => {
    const pool = fakePool('vllm')
    const alert = createAnalystProviderModelMismatchAlert(pool, () => {})
    expect(await alert({ ...INPUT, reservedProvider: ' vllm ' })).toBeNull()
    expect(vi.mocked(pool.query)).not.toHaveBeenCalled()
  })

  it('reservedProvider null (sem reserva anterior) → sem alerta, mesmo com modelo derivável', async () => {
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(fakePool('vllm'), e => events.push(e))
    expect(await alert({ ...INPUT, reservedProvider: null })).toBeNull()
    expect(events).toHaveLength(0)
  })

  it('reservedProvider omitido (undefined) → comportamento legado: lê o fato', async () => {
    const events: ProviderModelMismatchEvent[] = []
    const alert = createAnalystProviderModelMismatchAlert(fakePool('alibaba'), e => events.push(e))
    const event = await alert({ ...INPUT, reservedProvider: undefined })
    expect(event?.reservedProvider).toBe('alibaba')
    expect(events).toHaveLength(1)
  })
})
