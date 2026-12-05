/**
 * GF7 (D12) + GF14 (§8.1.4) — suíte de `planFeatureSync` (função pura).
 *
 * Além dos casos originais de §9 GF7, cobre o retry level-triggered da GF14:
 * funcionalidades `sync_state='conflict'` re-entram no plano a cada passagem
 * (a feat pode ter recebido a resolução por fora), enquanto `concluida`
 * permanece ignorada e `ok` já sincronizada (sha == baseHead) não é
 * replanejada.
 */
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

  it('GF14 §8.1.4: conflict → re-entra no plano (retry level-triggered)', () => {
    const result = planFeatureSync(
      [feature({ sync_state: 'conflict', last_synced_base_sha: OTHER })],
      BASE,
    )
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ status: 'em_andamento', sync_state: 'conflict', last_synced_base_sha: OTHER })
  })

  it('GF14 §8.1.4: conflict com sha IGUAL ao baseHead também re-entra (resolução pode ter chegado na feat sem a base andar)', () => {
    const result = planFeatureSync(
      [feature({ sync_state: 'conflict', last_synced_base_sha: BASE })],
      BASE,
    )
    expect(result).toHaveLength(1)
  })

  it('GF14 §8.1.4: conflict com sha NULL re-entra', () => {
    const result = planFeatureSync(
      [feature({ sync_state: 'conflict', last_synced_base_sha: null })],
      BASE,
    )
    expect(result).toHaveLength(1)
  })

  it('GF14 §8.1.4: conflict nunca é filtrado pelo "já sincronizada" — só ok é', () => {
    const result = planFeatureSync(
      [
        feature({ sync_state: 'ok', last_synced_base_sha: BASE }),
        feature({ sync_state: 'conflict', last_synced_base_sha: BASE }),
      ],
      BASE,
    )
    expect(result).toHaveLength(1)
    expect(result[0].sync_state).toBe('conflict')
  })

  it('regra inalterada: concluida permanece ignorada mesmo com sync_state conflict/ok', () => {
    expect(planFeatureSync([feature({ status: 'concluida', sync_state: 'conflict', last_synced_base_sha: OTHER })], BASE)).toEqual([])
    expect(planFeatureSync([feature({ status: 'concluida', last_synced_base_sha: OTHER })], BASE)).toEqual([])
  })

  it('estado de sync desconhecido (nem ok nem conflict) não é planejado', () => {
    expect(planFeatureSync([feature({ sync_state: 'pendente' })], BASE)).toEqual([])
    expect(planFeatureSync([feature({ sync_state: '' })], BASE)).toEqual([])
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

  it('mista: pendentes + conflito em retry sobrevivem, na ordem de entrada; concluida e ok-sincronizada não', () => {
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
    expect(result).toHaveLength(3)
    expect(result.map((f) => [f.sync_state, f.last_synced_base_sha])).toEqual([
      ['conflict', OTHER],
      ['ok', OTHER],
      ['ok', null],
    ])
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

  it('baseHead null: nenhuma feature ok é "já sincronizada"; conflict re-entra por retry, concluida não', () => {
    const result = planFeatureSync(
      [
        feature({ status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: BASE }),
        feature({ status: 'em_andamento', sync_state: 'ok', last_synced_base_sha: null }),
        feature({ status: 'concluida', sync_state: 'ok', last_synced_base_sha: BASE }),
        feature({ status: 'em_andamento', sync_state: 'conflict', last_synced_base_sha: BASE }),
      ],
      null,
    )
    expect(result).toHaveLength(3)
    expect(result.some((f) => f.status === 'concluida')).toBe(false)
  })
})
