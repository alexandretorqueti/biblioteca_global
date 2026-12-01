import { describe, it, expect } from 'vitest'
import { planFeatureSync } from '../src/features/feature-sync-plan.js'
import type { FeatureSyncInput } from '../src/features/feature-sync-plan.js'

const BASE = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'
const OTHER = 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5'

function feature(overrides: Partial<FeatureSyncInput> = {}): FeatureSyncInput {
  return {
    status: 'em_andamento',
    sync_state: 'ok',
    last_synced_base_sha: null,
    ...overrides,
  }
}

describe('planFeatureSync (GF7 — D12)', () => {
  it('aceite: nenhuma pendente (lista vazia) → []', () => {
    expect(planFeatureSync([], BASE)).toEqual([])
  })

  it('aceite: sha igual → ignorada', () => {
    const result = planFeatureSync([feature({ last_synced_base_sha: BASE })], BASE)
    expect(result).toEqual([])
  })

  it('aceite: sha diferente → incluída', () => {
    const input = [feature({ last_synced_base_sha: OTHER })]
    const result = planFeatureSync(input, BASE)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: OTHER })
  })

  it('aceite: conflict → ignorada', () => {
    const result = planFeatureSync(
      [feature({ sync_state: 'conflict', last_synced_base_sha: OTHER })],
      BASE,
    )
    expect(result).toEqual([])
  })

  it('aceite: concluida → ignorada', () => {
    const result = planFeatureSync(
      [feature({ status: 'concluida', last_synced_base_sha: OTHER })],
      BASE,
    )
    expect(result).toEqual([])
  })

  it('NULL conta como divergente quando baseHead não é nulo', () => {
    const result = planFeatureSync([feature({ last_synced_base_sha: null })], BASE)
    expect(result).toHaveLength(1)
  })

  it('mista: apenas as pendentes sobrevivem, na ordem de entrada', () => {
    const result = planFeatureSync(
      [
        feature({ status: 'concluida', last_synced_base_sha: OTHER }),
        feature({ sync_state: 'conflict', last_synced_base_sha: OTHER }),
        feature({ last_synced_base_sha: BASE }),
        feature({ status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: OTHER }),
        feature({ last_synced_base_sha: null }),
      ],
      BASE,
    )
    expect(result).toHaveLength(2)
    expect(result.map((f) => f.last_synced_base_sha)).toEqual([OTHER, null])
  })

  it('retorna novo array e não muta os inputs', () => {
    const inputs: FeatureSyncInput[] = [
      feature({ last_synced_base_sha: OTHER }),
      feature({ last_synced_base_sha: BASE }),
    ]
    const snapshot = JSON.stringify(inputs)
    const result = planFeatureSync(inputs, BASE)
    expect(result).not.toBe(inputs)
    expect(result).toHaveLength(1)
    expect(JSON.stringify(inputs)).toBe(snapshot)
  })

  it('baseHead null: nenhuma feature é "já sincronizada" (sha nunca igual a null quando é sha)', () => {
    const result = planFeatureSync(
      [
        feature({ status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE }),
        feature({ status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: null }),
        feature({ status: 'concluida', sync_state: 'ok', last_synced_base_sha: BASE }),
        feature({ status: 'em_andamento', sync_state: 'conflict', last_synced_base_sha: BASE }),
      ],
      null,
    )
    expect(result).toHaveLength(2)
  })
})
