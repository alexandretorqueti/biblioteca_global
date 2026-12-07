// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  checkCriterionCoverage,
  checkEffortSize,
  ESFORCO_LIMIARES,
  type ReviewCriterionLike,
} from '../src/review/structuralChecks.js'

// ---------------------------------------------------------------------------
// V3 — cobertura de critérios
// ---------------------------------------------------------------------------

describe('checkCriterionCoverage (V3)', () => {
  it('nenhum critério na subtarefa: total 0, sem divisão por zero, revisao_fraca false', () => {
    expect(checkCriterionCoverage({ subtaskCriteria: [], verdictCriteria: [] })).toEqual({
      criteria_total: 0,
      criteria_answered: 0,
      missing: [],
      revisao_fraca: false,
    })
  })

  it('todos os critérios respondidos: missing vazio, revisao_fraca false', () => {
    const subtaskCriteria = [
      'Cobertura de critérios de aceite',
      'Ausência de regressões na base',
      'Testes unitários dedicados',
    ]
    const verdictCriteria: ReviewCriterionLike[] = [
      { criterio: 'Cobertura de critérios de aceite', pergunta: 'Todos os critérios foram avaliados?' },
      { criterio: 'Ausência de regressões na base', pergunta: 'A suíte da base passou?' },
      { criterio: 'Testes unitários dedicados', evidencia: 'src/review/x.ts:1 — teste dedicado criado' },
    ]
    const r = checkCriterionCoverage({ subtaskCriteria, verdictCriteria })
    expect(r.criteria_total).toBe(3)
    expect(r.criteria_answered).toBe(3)
    expect(r.missing).toEqual([])
    expect(r.revisao_fraca).toBe(false)
  })

  it('1 de 3 faltando: missing preserva ordem/texto original com nao_verificavel; revisao_fraca false', () => {
    const subtaskCriteria = ['Cobertura de critérios de aceite', 'Sem regressões', 'Validar deploy']
    const verdictCriteria: ReviewCriterionLike[] = [
      { criterio: 'Cobertura de critérios de aceite', pergunta: 'Cobriu tudo?' },
      { criterio: 'Sem regressões', pergunta: 'Passou?' },
    ]
    const r = checkCriterionCoverage({ subtaskCriteria, verdictCriteria })
    expect(r.criteria_total).toBe(3)
    expect(r.criteria_answered).toBe(2)
    expect(r.missing).toEqual([{ criterio: 'Validar deploy', status: 'nao_verificavel' }])
    expect(r.revisao_fraca).toBe(false)
  })

  it('2 de 3 faltando: revisao_fraca true (>= 50%)', () => {
    const subtaskCriteria = ['Cobertura de critérios de aceite', 'Sem regressões', 'Validar deploy']
    const verdictCriteria: ReviewCriterionLike[] = [
      { criterio: 'Cobertura de critérios de aceite', pergunta: 'Cobriu tudo?' },
    ]
    const r = checkCriterionCoverage({ subtaskCriteria, verdictCriteria })
    expect(r.missing).toHaveLength(2)
    expect(r.revisao_fraca).toBe(true)
  })

  it('1 de 1 faltando: revisao_fraca true', () => {
    const r = checkCriterionCoverage({
      subtaskCriteria: ['Único critério longuíssimo qualquer'],
      verdictCriteria: [],
    })
    expect(r.criteria_total).toBe(1)
    expect(r.criteria_answered).toBe(0)
    expect(r.missing).toEqual([{ criterio: 'Único critério longuíssimo qualquer', status: 'nao_verificavel' }])
    expect(r.revisao_fraca).toBe(true)
  })

  it('matching normalizado: acentos, caixa, whitespace e pontuação de contorno', () => {
    const r = checkCriterionCoverage({
      subtaskCriteria: ['Interface Responsável!'],
      verdictCriteria: [
        { criterio: '  interface   responsável . ', pergunta: 'Layout valida responsivo?' },
      ],
    })
    expect(r.criteria_total).toBe(1)
    expect(r.criteria_answered).toBe(1)
    expect(r.missing).toEqual([])
  })

  it('bloco PERGUNTA_POR_CRITERIO vazio (sem conteúdo substantivo) conta como não respondido', () => {
    const r = checkCriterionCoverage({
      subtaskCriteria: ['Cobertura total dos critérios de aceite'],
      verdictCriteria: [
        { criterio: 'Cobertura total dos critérios de aceite', raw: 'PERGUNTA_POR_CRITERIO:' },
      ],
    })
    expect(r.missing).toEqual([
      { criterio: 'Cobertura total dos critérios de aceite', status: 'nao_verificavel' },
    ])
  })

  it('match via raw do bloco quando campo criterio ausente', () => {
    const r = checkCriterionCoverage({
      subtaskCriteria: ['o diff aplica a migration drizzle'],
      verdictCriteria: [
        { raw: 'PERGUNTA_POR_CRITERIO — o diff aplica a migration drizzle em produção?' },
      ],
    })
    expect(r.criteria_answered).toBe(1)
    expect(r.missing).toEqual([])
  })

  it('um mesmo bloco pode responder vários critérios; duplicatas são deduplicadas', () => {
    const r = checkCriterionCoverage({
      subtaskCriteria: [
        'cobertura de criterios de aceite',
        'COBERTURA DE CRITÉRIOS DE ACEITE!', // duplicata após normalização
        'ausencia de regressoes na base',
      ],
      verdictCriteria: [
        {
          raw:
            'PERGUNTA_POR_CRITERIO: cobertura de criterios de aceite ok; ' +
            'ausencia de regressoes na base ok',
        },
      ],
    })
    expect(r.criteria_total).toBe(2)
    expect(r.criteria_answered).toBe(2)
    expect(r.revisao_fraca).toBe(false)
  })

  it('guarda anti-casualidade: contenção só vale com lado mais curto >= 12 caracteres', () => {
    const r = checkCriterionCoverage({
      subtaskCriteria: ['OK'],
      verdictCriteria: [
        { criterio: 'Tudo OK por aqui dentro do bloco', pergunta: 'Está ok?' },
      ],
    })
    // 'ok' (2 chars) não casa por contenção; sem igualdade exata → não respondido.
    expect(r.missing).toEqual([{ criterio: 'OK', status: 'nao_verificavel' }])
  })
})

// ---------------------------------------------------------------------------
// V4 — esforço × tamanho
// ---------------------------------------------------------------------------

describe('checkEffortSize (V4)', () => {
  it('tabela de limiares exportada (calibrável): diff 200/50, relatorio 5000/1000', () => {
    expect(ESFORCO_LIMIARES).toEqual({
      diff: { tamanhoMinimo: 200, taxaMaxPorSegundo: 50 },
      relatorio: { tamanhoMinimo: 5000, taxaMaxPorSegundo: 1000 },
    })
  })

  it('diff 1000 linhas em 60s (16,7/s) → aplicavel, sem flag, dentro_do_limite', () => {
    const r = checkEffortSize({ duracaoMs: 60_000, material: { kind: 'diff', linhas: 1000 } })
    expect(r.aplicavel).toBe(true)
    expect(r.taxa_por_segundo).toBeCloseTo(1000 / 60, 5)
    expect(r.limite_aplicado).toBe(50)
    expect(r.esforco_implausivel).toBe(false)
    expect(r.motivo).toBe('dentro_do_limite')
  })

  it('diff 6000 linhas em 60s (100/s >= minimo 200) → esforco_implausivel true', () => {
    const r = checkEffortSize({ duracaoMs: 60_000, material: { kind: 'diff', linhas: 6000 } })
    expect(r.aplicavel).toBe(true)
    expect(r.taxa_por_segundo).toBe(100)
    expect(r.esforco_implausivel).toBe(true)
    expect(r.motivo).toBeNull()
  })

  it('diff com taxa exatamente no limite (3000 linhas/60s = 50/s) → não flagga (comparação estrita >)', () => {
    const r = checkEffortSize({ duracaoMs: 60_000, material: { kind: 'diff', linhas: 3000 } })
    expect(r.esforco_implausivel).toBe(false)
    expect(r.motivo).toBe('dentro_do_limite')
  })

  it('relatorio 100000 chars em 60s (1666,7/s) → esforco_implausivel true', () => {
    const r = checkEffortSize({ duracaoMs: 60_000, material: { kind: 'relatorio', caracteres: 100_000 } })
    expect(r.taxa_por_segundo).toBeCloseTo(100_000 / 60, 5)
    expect(r.limite_aplicado).toBe(1000)
    expect(r.esforco_implausivel).toBe(true)
  })

  it('relatorio 3000 chars em 1s → false por abaixo_do_tamanho_minimo', () => {
    const r = checkEffortSize({ duracaoMs: 1_000, material: { kind: 'relatorio', caracteres: 3000 } })
    expect(r.aplicavel).toBe(true)
    expect(r.esforco_implausivel).toBe(false)
    expect(r.motivo).toBe('abaixo_do_tamanho_minimo')
  })

  it('diff 0 linhas → aplicavel, abaixo do mínimo, taxa 0, sem flag', () => {
    const r = checkEffortSize({ duracaoMs: 10_000, material: { kind: 'diff', linhas: 0 } })
    expect(r.aplicavel).toBe(true)
    expect(r.taxa_por_segundo).toBe(0)
    expect(r.esforco_implausivel).toBe(false)
    expect(r.motivo).toBe('abaixo_do_tamanho_minimo')
  })

  it('duração inválida (0, negativa, null, undefined, NaN, Infinity) → aplicavel false sem flag', () => {
    const material = { kind: 'diff', linhas: 6000 } as const
    for (const duracaoMs of [0, -5, null, undefined, NaN, Infinity]) {
      const r = checkEffortSize({ duracaoMs, material })
      expect(r, `duracaoMs=${String(duracaoMs)}`).toEqual({
        aplicavel: false,
        taxa_por_segundo: null,
        limite_aplicado: null,
        esforco_implausivel: false,
        motivo: 'duracao_invalida',
      })
    }
  })

  it('material ausente ou inválido (negativo, NaN, Infinity) → aplicavel false sem flag', () => {
    const casos: Array<{ kind: 'diff'; linhas: number } | { kind: 'relatorio'; caracteres: number } | null | undefined> = [
      null,
      undefined,
      { kind: 'diff', linhas: -10 },
      { kind: 'diff', linhas: Number.NaN },
      { kind: 'diff', linhas: Number.POSITIVE_INFINITY },
      { kind: 'relatorio', caracteres: -1 },
      { kind: 'relatorio', caracteres: Number.NaN },
    ]
    for (const material of casos) {
      const r = checkEffortSize({ duracaoMs: 60_000, material })
      expect(r, `material=${JSON.stringify(material) ?? String(material)}`).toEqual({
        aplicavel: false,
        taxa_por_segundo: null,
        limite_aplicado: null,
        esforco_implausivel: false,
        motivo: 'material_informado',
      })
    }
  })

  it('override de limiares afrouxando desliga a flag; apertando liga', () => {
    const frouxo = checkEffortSize({
      duracaoMs: 60_000,
      material: { kind: 'diff', linhas: 6000 },
      limiares: { diff: { taxaMaxPorSegundo: 200 } },
    })
    expect(frouxo.esforco_implausivel).toBe(false)
    expect(frouxo.limite_aplicado).toBe(200)
    expect(frouxo.motivo).toBe('dentro_do_limite')

    const apertado = checkEffortSize({
      duracaoMs: 60_000,
      material: { kind: 'diff', linhas: 1000 },
      limiares: { diff: { taxaMaxPorSegundo: 10 } },
    })
    expect(apertado.esforco_implausivel).toBe(true)
  })

  it('Infinity-safe: duração minúscula com material gigante não lança exceção (taxa não-finita → flag)', () => {
    let r!: ReturnType<typeof checkEffortSize>
    expect(() => {
      r = checkEffortSize({ duracaoMs: 0.0001, material: { kind: 'diff', linhas: 1e308 } })
    }).not.toThrow()
    expect(r.aplicavel).toBe(true)
    expect(r.taxa_por_segundo).toBeNull()
    expect(r.esforco_implausivel).toBe(true)
  })
})
