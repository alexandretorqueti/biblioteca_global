// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  REVIEW_ROUND_DEFAULT_THRESHOLD,
  REVIEW_ROUND_PENALTIES,
  REVIEW_ROUND_WARNINGS,
  resolveReviewRound,
  type ReviewOpinion,
  type ReviewRoundChainModel,
} from '../src/review/resolveReviewRound.js'
import type { ReviewCitationCheckResult, ReviewCitationInvalid } from '../src/review/citationCheck.js'
import type { CriterionCoverageResult, CriterionCoverageMissing, EffortSizeResult } from '../src/review/structuralChecks.js'
import type { ParsedVerdict } from '../src/review/verdictParser.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function parsed(overrides: Partial<ParsedVerdict> = {}): ParsedVerdict {
  return {
    verdict: 'aprovado',
    confidence: 80,
    summary: 'resumo da revisao',
    reasons: ['motivo 1'],
    guidance: '',
    criteria: [],
    raw: 'VEREDITO: aprovado',
    confidenceJustification: '',
    ...overrides,
  }
}

function ghosts(n: number): ReviewCitationCheckResult {
  const invalid: ReviewCitationInvalid[] = Array.from({ length: n }, (_, i) => ({
    arquivo: `src/arquivo${i}.ts`,
    linha: i + 1,
    trecho: `trecho fantasma ${i}`,
    motivo: 'trecho_nao_encontrado',
  }))
  return { citations_total: n, citations_valid: 0, invalid }
}

function missingCriteria(n: number): CriterionCoverageResult {
  const missing: CriterionCoverageMissing[] = Array.from({ length: n }, (_, i) => ({
    criterio: `CRIT-${i}`,
    status: 'nao_verificavel' as const,
  }))
  return { criteria_total: n + 1, criteria_answered: 1, missing, revisao_fraca: true }
}

function effort(implausible: boolean): EffortSizeResult {
  return {
    aplicavel: true,
    taxa_por_segundo: implausible ? 500 : 1,
    limite_aplicado: 40,
    esforco_implausivel: implausible,
    motivo: implausible ? null : 'dentro_do_limite',
  }
}

const CHAIN_PADRAO: ReviewRoundChainModel[] = [
  { model: 'm1', enabled: true },
  { model: 'm2', enabled: true },
]

// ---------------------------------------------------------------------------
// Tabela de rebaixamentos (constantes exportadas)
// ---------------------------------------------------------------------------

describe('REVIEW_ROUND_PENALTIES / REVIEW_ROUND_WARNINGS', () => {
  it('tabela exportada com os valores canônicos (30/10/15)', () => {
    expect(REVIEW_ROUND_PENALTIES).toEqual({
      porCitacaoFantasma: 30,
      porCriterioFaltante: 10,
      esforcoImplausivel: 15,
    })
  })

  it('warnings são strings literais exatas', () => {
    expect(REVIEW_ROUND_WARNINGS.baixa_confianca_ambas).toBe('baixa_confianca_ambas')
    expect(REVIEW_ROUND_WARNINGS.single_model_chain).toBe('single_model_chain')
    expect(REVIEW_ROUND_WARNINGS.second_opinion_unavailable).toBe('second_opinion_unavailable')
  })

  it('limiar default é 60', () => {
    expect(REVIEW_ROUND_DEFAULT_THRESHOLD).toBe(60)
  })
})

// ---------------------------------------------------------------------------
// (a) Rebaixamentos aritméticos
// ---------------------------------------------------------------------------

describe('rebaixamentos aritméticos da confiança efetiva', () => {
  it('fator isolado: 1 citação fantasma ⇒ −30', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }), citations: ghosts(1) }],
      chain: CHAIN_PADRAO,
      threshold: 95, // força < limiar sem alterar a aritmética devolvida
    })
    expect(r.opinions[0].declared_confidence).toBe(90)
    expect(r.opinions[0].effective_confidence).toBe(60)
    expect(r.opinions[0].penalties_applied.citacoes_fantasmas).toBe(30)
  })

  it('fator isolado: 2 citações fantasmas ⇒ −60 (30 × contagem)', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }), citations: ghosts(2) }],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(r.opinions[0].effective_confidence).toBe(30)
    expect(r.opinions[0].penalties_applied.citacoes_fantasmas).toBe(60)
  })

  it('fator isolado: critérios faltantes ⇒ −10 cada', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }), coverage: missingCriteria(3) }],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(r.opinions[0].effective_confidence).toBe(60)
    expect(r.opinions[0].penalties_applied.criterios_faltantes).toBe(30)
  })

  it('fator isolado: esforço implausível ⇒ −15, aplicado uma única vez', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }), effort: effort(true) }],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(r.opinions[0].effective_confidence).toBe(75)
    expect(r.opinions[0].penalties_applied.esforco_implausivel).toBe(15)
  })

  it('esforço plausível não penaliza', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }), effort: effort(false) }],
      chain: CHAIN_PADRAO,
    })
    expect(r.opinions[0].effective_confidence).toBe(90)
    expect(r.opinions[0].penalties_applied.esforco_implausivel).toBe(0)
  })

  it('combinação dos três fatores: 95 − 30 − 10 − 15 = 40', () => {
    const r = resolveReviewRound({
      opinions: [
        {
          model: 'm1',
          parsed: parsed({ confidence: 95 }),
          citations: ghosts(1),
          coverage: missingCriteria(1),
          effort: effort(true),
        },
      ],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(r.opinions[0].penalties_applied).toEqual({
      citacoes_fantasmas: 30,
      criterios_faltantes: 10,
      esforco_implausivel: 15,
    })
    expect(r.opinions[0].effective_confidence).toBe(40)
  })

  it('piso 0: penalidade maior que a declarada nunca gera negativo', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 10 }), citations: ghosts(2) }],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(r.opinions[0].effective_confidence).toBe(0)
  })

  it('confiança null tratada como 0', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: null }) }],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(r.opinions[0].declared_confidence).toBe(0)
    expect(r.opinions[0].effective_confidence).toBe(0)
  })

  it('clamp da declarada: cap 100 e piso 0 (antes dos rebaixamentos)', () => {
    const alta = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 150 }), citations: ghosts(1) }],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(alta.opinions[0].declared_confidence).toBe(100)
    expect(alta.opinions[0].effective_confidence).toBe(70)

    const negativa = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: -5 }) }],
      chain: CHAIN_PADRAO,
      threshold: 95,
    })
    expect(negativa.opinions[0].declared_confidence).toBe(0)
    expect(negativa.opinions[0].effective_confidence).toBe(0)
  })

  it('checks ausentes (undefined/null) não penalizam', () => {
    const r = resolveReviewRound({
      opinions: [
        { model: 'm1', parsed: parsed({ confidence: 70 }), citations: null, coverage: undefined, effort: null },
      ],
      chain: CHAIN_PADRAO,
    })
    expect(r.opinions[0].effective_confidence).toBe(70)
    expect(r.opinions[0].penalties_applied).toEqual({
      citacoes_fantasmas: 0,
      criterios_faltantes: 0,
      esforco_implausivel: 0,
    })
  })
})

// ---------------------------------------------------------------------------
// (b) Efetiva ≥ limiar → veredito da 1ª vale, sem 2ª opinião
// ---------------------------------------------------------------------------

describe('1ª opinião acima do limiar', () => {
  it('efetiva ≥ limiar (default 60): veredito da 1ª vale; second_opinion.required=false', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ verdict: 'reprovado', confidence: 70 }) }],
      chain: CHAIN_PADRAO,
    })
    expect(r.effective_verdict).toBe('reprovado')
    expect(r.effective_confidence).toBe(70)
    expect(r.second_opinion).not.toBeNull()
    expect(r.second_opinion?.required).toBe(false)
    expect(r.second_opinion?.next_model).toBeNull()
    expect(r.warnings).toEqual([])
    expect(r.divergent).toBe(false)
  })

  it('fronteira exata do limiar (efetiva == 60) é aceita sem 2ª opinião', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }), citations: ghosts(1) }],
      chain: CHAIN_PADRAO,
    })
    expect(r.effective_confidence).toBe(60)
    expect(r.second_opinion?.required).toBe(false)
  })

  it('rebaixamentos podem derrubar declarada alta abaixo do limiar (90 − 30 = 60 ≥ 60; 90 − 60 = 30 < 60)', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }), citations: ghosts(2) }],
      chain: CHAIN_PADRAO,
    })
    expect(r.effective_confidence).toBe(30)
    expect(r.second_opinion?.required).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// (c) Efetiva < limiar → requisição de 2ª opinião com o próximo enabled
// ---------------------------------------------------------------------------

describe('requisição de 2ª opinião', () => {
  it('next_model = próximo ENABLED após o emissor, pulando desabilitados', () => {
    const chain: ReviewRoundChainModel[] = [
      { model: 'm1', enabled: true },
      { model: 'off', enabled: false },
      { model: 'm3', enabled: true },
      { model: 'm4', enabled: true },
    ]
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 40 }) }],
      chain,
    })
    expect(r.second_opinion).toEqual({
      required: true,
      next_model: 'm3',
      prompt_context: expect.objectContaining({
        material_original: '',
        pontos_de_incerteza: [],
      }),
    })
    // Veredito provisório = o da 1ª opinião.
    expect(r.effective_verdict).toBe('aprovado')
    expect(r.effective_confidence).toBe(40)
  })

  it('emissor ausente da cadeia: primeiro enabled ≠ emissor', () => {
    const chain: ReviewRoundChainModel[] = [
      { model: 'x', enabled: false },
      { model: 'y', enabled: true },
    ]
    const r = resolveReviewRound({
      opinions: [{ model: 'emissor-fora-da-chain', parsed: parsed({ confidence: 10 }) }],
      chain,
    })
    expect(r.second_opinion?.required).toBe(true)
    expect(r.second_opinion?.next_model).toBe('y')
  })

  it('emissor não conta como candidato (primeiro enabled após ele é outro modelo)', () => {
    const chain: ReviewRoundChainModel[] = [
      { model: 'm1', enabled: true },
      { model: 'm1', enabled: true },
      { model: 'm2', enabled: true },
    ]
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 10 }) }],
      chain,
    })
    expect(r.second_opinion?.next_model).toBe('m2')
  })
})

// ---------------------------------------------------------------------------
// (d) Desempate com 2 opiniões
// ---------------------------------------------------------------------------

describe('desempate', () => {
  it('maior confiança efetiva prevalece mesmo com menor confiança declarada', () => {
    const r = resolveReviewRound({
      opinions: [
        { model: 'm1', parsed: parsed({ verdict: 'aprovado', confidence: 90 }), citations: ghosts(2) }, // efetiva 30
        { model: 'm2', parsed: parsed({ verdict: 'reprovado', confidence: 70 }) }, // efetiva 70
      ],
      chain: CHAIN_PADRAO,
    })
    expect(r.effective_verdict).toBe('reprovado')
    expect(r.effective_confidence).toBe(70)
    expect(r.opinions[0].declared_confidence).toBe(90)
    expect(r.opinions[1].declared_confidence).toBe(70)
    expect(r.divergent).toBe(true)
    expect(r.warnings).toEqual([]) // 2ª está acima do limiar → sem baixa_confianca_ambas
  })

  it('empate exato → 1ª opinião vence (determinismo)', () => {
    const r = resolveReviewRound({
      opinions: [
        { model: 'm1', parsed: parsed({ verdict: 'reprovado', confidence: 80 }), citations: ghosts(1) }, // 50
        { model: 'm2', parsed: parsed({ verdict: 'aprovado', confidence: 50 }) }, // 50
      ],
      chain: CHAIN_PADRAO,
    })
    expect(r.effective_verdict).toBe('reprovado')
    expect(r.effective_confidence).toBe(50)
    expect(r.divergent).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// (e) Teto de 2 opiniões + fail-open
// ---------------------------------------------------------------------------

describe('teto de 2 opiniões e baixa_confianca_ambas', () => {
  it('2ª também abaixo do limiar → maior efetiva + warning exata, sem bloqueio (fail-open, D1)', () => {
    const r = resolveReviewRound({
      opinions: [
        { model: 'm1', parsed: parsed({ verdict: 'aprovado', confidence: 80 }), citations: ghosts(1) }, // 50
        { model: 'm2', parsed: parsed({ verdict: 'reprovado', confidence: 55 }) }, // 55
      ],
      chain: CHAIN_PADRAO,
    })
    expect(r.effective_verdict).toBe('reprovado')
    expect(r.effective_confidence).toBe(55)
    expect(r.warnings).toEqual([REVIEW_ROUND_WARNINGS.baixa_confianca_ambas])
    expect(r.second_opinion).toBeNull() // teto: nada a requisitar
  })

  it('terceira opinião excedente é ignorada (teto de 2 por rodada)', () => {
    const r = resolveReviewRound({
      opinions: [
        { model: 'm1', parsed: parsed({ verdict: 'aprovado', confidence: 85 }) }, // 85 ≥ limiar
        { model: 'm2', parsed: parsed({ verdict: 'reprovado', confidence: 90 }) }, // 90
        { model: 'm3', parsed: parsed({ verdict: 'reprovado', confidence: 100 }) }, // ignorada
      ],
      chain: [
        { model: 'm1', enabled: true },
        { model: 'm2', enabled: true },
        { model: 'm3', enabled: true },
      ],
    })
    expect(r.opinions).toHaveLength(2)
    expect(r.effective_verdict).toBe('reprovado') // desempate entre as duas primeiras
    expect(r.effective_confidence).toBe(90)
  })
})

// ---------------------------------------------------------------------------
// (f) Cadeia com 1 modelo → single_model_chain
// ---------------------------------------------------------------------------

describe('degradação por cadeia', () => {
  it('só 1 modelo enabled na cadeia → sem 2ª opinião + warning single_model_chain, veredito da 1ª vale', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ verdict: 'reprovado', confidence: 20 }) }],
      chain: [{ model: 'm1', enabled: true }],
    })
    expect(r.effective_verdict).toBe('reprovado')
    expect(r.effective_confidence).toBe(20)
    expect(r.warnings).toEqual([REVIEW_ROUND_WARNINGS.single_model_chain])
    expect(r.second_opinion?.required).toBe(false)
    expect(r.second_opinion?.next_model).toBeNull()
  })

  it('nenhum outro enabled APÓS o emissor (demais desabilitados) → single_model_chain', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 20 }) }],
      chain: [
        { model: 'm1', enabled: true },
        { model: 'm2', enabled: false },
      ],
    })
    expect(r.warnings).toEqual([REVIEW_ROUND_WARNINGS.single_model_chain])
  })

  it('cadeia vazia → single_model_chain', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 20 }) }],
      chain: [],
    })
    expect(r.warnings).toEqual([REVIEW_ROUND_WARNINGS.single_model_chain])
  })
})

// ---------------------------------------------------------------------------
// (g) 2ª opinião indisponível por infraestrutura
// ---------------------------------------------------------------------------

describe('secondOpinionBlocked', () => {
  it('rodada exige 2ª mas infra bloqueada → 1ª vale + literal second_opinion_unavailable', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ verdict: 'aprovado', confidence: 30 }) }],
      chain: CHAIN_PADRAO,
      secondOpinionBlocked: true,
    })
    expect(r.effective_verdict).toBe('aprovado')
    expect(r.effective_confidence).toBe(30)
    expect(r.warnings).toEqual([REVIEW_ROUND_WARNINGS.second_opinion_unavailable])
    expect(r.second_opinion?.required).toBe(false)
    expect(r.second_opinion?.next_model).toBeNull()
  })

  it('bloqueio de infra não interfere quando a 1ª está acima do limiar', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 90 }) }],
      chain: CHAIN_PADRAO,
      secondOpinionBlocked: true,
    })
    expect(r.warnings).toEqual([])
    expect(r.second_opinion?.required).toBe(false)
  })

  it('sem candidato na cadeia, o warning estrutural (single_model_chain) tem prioridade', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 30 }) }],
      chain: [{ model: 'm1', enabled: true }],
      secondOpinionBlocked: true,
    })
    expect(r.warnings).toEqual([REVIEW_ROUND_WARNINGS.single_model_chain])
  })
})

// ---------------------------------------------------------------------------
// (h) divergent
// ---------------------------------------------------------------------------

describe('flag divergent', () => {
  it('2 opiniões com vereditos iguais → false', () => {
    const r = resolveReviewRound({
      opinions: [
        { model: 'm1', parsed: parsed({ verdict: 'aprovado', confidence: 40 }) },
        { model: 'm2', parsed: parsed({ verdict: 'aprovado', confidence: 45 }) },
      ],
      chain: CHAIN_PADRAO,
    })
    expect(r.divergent).toBe(false)
  })

  it('2 opiniões com vereditos diferentes → true', () => {
    const r = resolveReviewRound({
      opinions: [
        { model: 'm1', parsed: parsed({ verdict: 'aprovado', confidence: 40 }) },
        { model: 'm2', parsed: parsed({ verdict: 'unavailable', confidence: 45 }) },
      ],
      chain: CHAIN_PADRAO,
    })
    expect(r.divergent).toBe(true)
  })

  it('1 opinião apenas → false (mesmo com 2ª requisitada)', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 10 }) }],
      chain: CHAIN_PADRAO,
    })
    expect(r.divergent).toBe(false)
    expect(r.second_opinion?.required).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// (i) prompt_context (D8)
// ---------------------------------------------------------------------------

describe('prompt_context da 2ª opinião', () => {
  it('carrega material original, veredito/ressalvas da 1ª, citações fantasmas e PONTOS_DE_INCERTEZA', () => {
    const fantasma: ReviewCitationInvalid = {
      arquivo: 'src/foo.ts',
      linha: 42,
      trecho: 'código que não existe',
      motivo: 'arquivo_fora_do_diff',
    }
    const r = resolveReviewRound({
      opinions: [
        {
          model: 'm1',
          parsed: parsed({
            verdict: 'reprovado',
            confidence: 50,
            summary: 'faltou cobertura de critérios',
            reasons: ['r1', 'r2'],
            guidance: 'corrigir X antes do merge',
          }),
          citations: { citations_total: 3, citations_valid: 1, invalid: [fantasma] },
        },
      ],
      chain: CHAIN_PADRAO,
      materialOriginal: 'DIFF COMPLETO AQUI',
      pontosDeIncerteza: ['escolha do índice', 'limite de retrocompatibilidade'],
    })
    expect(r.second_opinion?.required).toBe(true)
    expect(r.second_opinion?.prompt_context).toEqual({
      material_original: 'DIFF COMPLETO AQUI',
      primeira_opiniao: {
        model: 'm1',
        verdict: 'reprovado',
        summary: 'faltou cobertura de critérios',
        reasons: ['r1', 'r2'],
        guidance: 'corrigir X antes do merge',
      },
      citacoes_fantasmas: [fantasma],
      pontos_de_incerteza: ['escolha do índice', 'limite de retrocompatibilidade'],
    })
  })

  it('não inclui citacoes_fantasmas válidas nem dados de outras opiniões', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 10 }), citations: ghosts(2) }],
      chain: CHAIN_PADRAO,
    })
    const ctx = r.second_opinion?.prompt_context
    expect(ctx?.citacoes_fantasmas).toHaveLength(2)
    expect(ctx?.citacoes_fantasmas[0].arquivo).toBe('src/arquivo0.ts')
  })

  it('material/incertezas ausentes viram vazio determinístico (string vazia e [])', () => {
    const r = resolveReviewRound({
      opinions: [{ model: 'm1', parsed: parsed({ confidence: 10 }) }],
      chain: CHAIN_PADRAO,
    })
    expect(r.second_opinion?.prompt_context?.material_original).toBe('')
    expect(r.second_opinion?.prompt_context?.pontos_de_incerteza).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Casos extremos e pureza
// ---------------------------------------------------------------------------

describe('caso extremo: rodada sem opiniões', () => {
  it('retorna unavailable sem lançar exceção', () => {
    const r = resolveReviewRound({ opinions: [], chain: CHAIN_PADRAO })
    expect(r.effective_verdict).toBe('unavailable')
    expect(r.effective_confidence).toBe(0)
    expect(r.opinions).toEqual([])
    expect(r.second_opinion).toBeNull()
    expect(r.divergent).toBe(false)
    expect(r.warnings).toEqual([])
  })
})

describe('pureza e determinismo', () => {
  const SOURCE_PATH = fileURLToPath(new URL('../src/review/resolveReviewRound.ts', import.meta.url))

  it('módulo importa apenas tipos de ./verdictParser, ./citationCheck, ./structuralChecks', () => {
    const src = readFileSync(SOURCE_PATH, 'utf8')
    const importLines = src
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^import\b/.test(l) || /^\s*from\s+['"]/.test(l))
    const modules = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(importLines.length).toBeGreaterThan(0)
    expect(new Set(modules)).toEqual(new Set(['./citationCheck.js', './structuralChecks.js', './verdictParser.js']))
    expect(src).toMatch(/^import type \{/m) // apenas imports de tipo
    expect(src).not.toMatch(/^import \{/m)
  })

  it('código sem I/O, sem node APIs, sem console/fetch, sem Date.now/Math.random', () => {
    const src = readFileSync(SOURCE_PATH, 'utf8')
    for (const banned of [
      'node:',
      'require(',
      'fetch(',
      'console.',
      'Date.now',
      'Math.random',
      'process.',
      'readFile',
      'mysql',
      'amqplib',
      'redis',
    ]) {
      expect(src, `padrão proibido presente no fonte: ${banned}`).not.toContain(banned)
    }
  })

  it('determinístico: mesma entrada produz saída deep-equal; entrada não é mutada', () => {
    const input: ReviewOpinion = {
      model: 'm1',
      parsed: parsed({ confidence: 45, reasons: ['a', 'b'] }),
      citations: ghosts(1),
      coverage: missingCriteria(2),
      effort: effort(true),
    }
    const makeArgs = () => ({
      opinions: [input],
      chain: CHAIN_PADRAO,
      materialOriginal: 'M',
      pontosDeIncerteza: ['p1'],
    })
    const before = JSON.stringify(makeArgs())
    const r1 = resolveReviewRound(makeArgs())
    const r2 = resolveReviewRound(makeArgs())
    expect(r1).toEqual(r2)
    expect(JSON.stringify(makeArgs())).toBe(before)
  })
})
