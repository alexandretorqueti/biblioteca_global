// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  SCRATCH_PREFIX,
  SCRATCH_STALE_DEFAULT_S,
  planScratchReclaim,
  scratchCandidates,
} from './mysql-regression-support.js'

/**
 * Incidente 2026-12-16 (task-p2-1298, bloqueio 5320): um run de gate morto no
 * meio por reboot de deploy vazou 19 das 36 databases scratch do padrão
 * `motor_v3_scratch<1 char>`; o helper antigo tentava 12 nomes ALEATÓRIOS COM
 * reposição e falhava "database exists" mesmo havendo nomes livres. O GC
 * self-healing (reclaim por idade de tabela) e a varredura completa dos 36
 * nomes eliminam a classe.
 */

describe('scratchCandidates — varredura completa do namespace', () => {
  it('devolve os 36 nomes possíveis, únicos e dentro do padrão', () => {
    const names = scratchCandidates()
    expect(names).toHaveLength(36)
    expect(new Set(names).size).toBe(36)
    for (const name of names) {
      expect(name.startsWith(SCRATCH_PREFIX)).toBe(true)
      expect(name.length).toBe(SCRATCH_PREFIX.length + 1)
    }
  })

  it('cobre exatamente o espaço a-z0-9 (sem duplicatas nem lacunas)', () => {
    const suffixos = new Set(scratchCandidates().map(n => n.slice(SCRATCH_PREFIX.length)))
    expect([...suffixos].sort().join('')).toBe('0123456789abcdefghijklmnopqrstuvwxyz')
  })
})

describe('planScratchReclaim — decisão de abandono', () => {
  it('reclama databases sem tabelas (crash entre CREATE e DDL)', () => {
    const ages = new Map<string, number | null>([
      [`${SCRATCH_PREFIX}a`, null],
      [`${SCRATCH_PREFIX}b`, 10],
    ])
    expect(planScratchReclaim(ages, SCRATCH_STALE_DEFAULT_S)).toEqual([`${SCRATCH_PREFIX}a`])
  })

  it('reclama apenas as idade ≥ staleSeconds; viva fica intacta', () => {
    const ages = new Map<string, number | null>([
      [`${SCRATCH_PREFIX}a`, 5],                       // viva (5s < 15min)
      [`${SCRATCH_PREFIX}b`, 900],                     // no limiar → reclaimável
      [`${SCRATCH_PREFIX}c`, 4000],                    // abandonada
    ])
    expect(planScratchReclaim(ages, SCRATCH_STALE_DEFAULT_S)).toEqual([
      `${SCRATCH_PREFIX}c`, `${SCRATCH_PREFIX}b`,
    ])
  })

  it('ordena da mais antiga para a mais nova (dreno determinístico)', () => {
    const ages = new Map<string, number | null>([
      [`${SCRATCH_PREFIX}x`, 7000],
      [`${SCRATCH_PREFIX}y`, 3600],
      [`${SCRATCH_PREFIX}z`, 99999],
    ])
    expect(planScratchReclaim(ages, 60)).toEqual([
      `${SCRATCH_PREFIX}z`, `${SCRATCH_PREFIX}x`, `${SCRATCH_PREFIX}y`,
    ])
  })

  it('ignora nomes fora do padrão scratch (defesa)', () => {
    const ages = new Map<string, number | null>([
      ['projeto_640', 999999],
      [`${SCRATCH_PREFIX}k`, 999999],
    ])
    expect(planScratchReclaim(ages, 60)).toEqual([`${SCRATCH_PREFIX}k`])
  })

  it('staleSeconds=0 reclama tudo com tabelas e sem tabelas', () => {
    const ages = new Map<string, number | null>([
      [`${SCRATCH_PREFIX}a`, 1],
      [`${SCRATCH_PREFIX}b`, null],
    ])
    const plan = planScratchReclaim(ages, 0)
    expect(plan).toHaveLength(2)
    expect(plan).toContain(`${SCRATCH_PREFIX}a`)
    expect(plan).toContain(`${SCRATCH_PREFIX}b`)
  })
})
