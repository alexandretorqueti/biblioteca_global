/**
 * Testes unitários do parser de veredito do analista (V1) — tarefa task-p2-1207.
 * Cobre: formatos tolerantes, clamp de confiança, ausente→unavailable e
 * confiança null (critérios de aceite da subtarefa).
 */
import { describe, expect, it } from 'vitest'

import {
  ParsedVerdict,
  REVIEW_VERDICT_UNPARSEABLE_EVENT,
  parseReviewVerdict,
} from '../src/review/verdictParser'

describe('parseReviewVerdict — contrato completo (formato canônico)', () => {
  const resposta = [
    'VEREDITO: reprovado',
    'CONFIANÇA: 40%',
    'RESUMO: O diff não cobre o critério de retry.',
    'MOTIVOS:',
    '- Falta teste de retry',
    '- Handler não trata timeout',
    'ORIENTACOES_PARA_O_DEV: Adicione o teste e trate o timeout.',
    'JUSTIFICATIVA_DA_CONFIANCA: Baseei no diff, mas o critério depende de runtime.',
  ].join('\n')

  it('parseia veredito, confiança, resumo, motivos e orientações', () => {
    const v = parseReviewVerdict(resposta)
    expect(v.verdict).toBe('reprovado')
    expect(v.confidence).toBe(40)
    expect(v.summary).toBe('O diff não cobre o critério de retry.')
    expect(v.reasons).toEqual(['Falta teste de retry', 'Handler não trata timeout'])
    expect(v.guidance).toBe('Adicione o teste e trate o timeout.')
    expect(v.confidenceJustification).toContain('Baseei no diff')
    expect(v.raw).toBe(resposta)
  })
})

describe('parseReviewVerdict — variações tolerantes', () => {
  it('aceita CONFIANCA sem acento, sem % e em minúsculas', () => {
    const v = parseReviewVerdict('VEREDITO: aprovado\nCONFIDENCE: 90\nRESUMO: ok')
    expect(v.verdict).toBe('aprovado')
    expect(v.confidence).toBe(90)
  })

  it('aceita CONFIANÇA com acento e %', () => {
    const v = parseReviewVerdict('VEREDITO: APROVADO\nCONFIANÇA: 85%')
    expect(v.verdict).toBe('aprovado')
    expect(v.confidence).toBe(85)
  })

  it('aceita markdown bold nas chaves e valores', () => {
    const v = parseReviewVerdict('**VEREDITO**: **aprovado**\n**CONFIANÇA**: 75%')
    expect(v.verdict).toBe('aprovado')
    expect(v.confidence).toBe(75)
  })

  it('aceita cercas de código e indentação', () => {
    const v = parseReviewVerdict(['```', '  VEREDITO: reprovado', '  CONFIANCA: 10%', '```'].join('\n'))
    expect(v.verdict).toBe('reprovado')
    expect(v.confidence).toBe(10)
  })

  it('aceita texto extra antes e depois do contrato', () => {
    const v = parseReviewVerdict([
      'Analisei o diff da subtarefa 1903.',
      '',
      'VEREDITO: aprovado',
      'CONFIANÇA: 92%',
      'RESUMO: tudo conforme.',
      '',
      'Obs.: nenhuma ressalva.',
    ].join('\n'))
    expect(v.verdict).toBe('aprovado')
    expect(v.summary).toBe('tudo conforme.')
  })

  it('aceita MOTIVOS como lista numerada', () => {
    const v = parseReviewVerdict([
      'VEREDITO: reprovado',
      'MOTIVOS:',
      '1. Cobertura insuficiente',
      '2. Sem teste de regressão',
    ].join('\n'))
    expect(v.reasons).toEqual(['Cobertura insuficiente', 'Sem teste de regressão'])
  })

  it('aceita RESUMO com continuação em múltiplas linhas', () => {
    const v = parseReviewVerdict('VEREDITO: aprovado\nRESUMO:\nLinha um\nLinha dois\nCONFIANÇA: 80%')
    expect(v.summary).toBe('Linha um\nLinha dois')
  })

  it('captura blocos PERGUNTA_POR_CRITERIO', () => {
    const v = parseReviewVerdict([
      'VEREDITO: reprovado',
      'CONFIANCA: 30%',
      'PERGUNTA_POR_CRITERIO:',
      'CRITERIO: retry exponencial',
      'PERGUNTA: o handler respeita o backoff?',
      'EVIDENCIA: src/x.ts:42 — "setTimeout(retry)"',
      'PERGUNTA_POR_CRITERIO: idempotência',
      'PERGUNTA: a operação é idempotente?',
    ].join('\n'))
    expect(v.criteria).toHaveLength(2)
    expect(v.criteria[0].criterio).toBe('retry exponencial')
    expect(v.criteria[0].pergunta).toBe('o handler respeita o backoff?')
    expect(v.criteria[0].evidencia).toBe('src/x.ts:42 — "setTimeout(retry)"')
    expect(v.criteria[1].criterio).toBe('idempotência')
  })
})

describe('parseReviewVerdict — clamp e invalidação de confiança', () => {
  it('clamp confiança acima de 100 para 100', () => {
    const v = parseReviewVerdict('VEREDITO: aprovado\nCONFIANCA: 150%')
    expect(v.confidence).toBe(100)
  })

  it('clamp confiança negativa para 0', () => {
    const v = parseReviewVerdict('VEREDITO: aprovado\nCONFIANCA: -20')
    expect(v.confidence).toBe(0)
  })

  it('confiança não numérica vira null sem alterar o veredito', () => {
    const v = parseReviewVerdict('VEREDITO: aprovado\nCONFIANCA: alta')
    expect(v.verdict).toBe('aprovado')
    expect(v.confidence).toBeNull()
  })

  it('confiança ausente vira null e não invalida o veredito', () => {
    const v = parseReviewVerdict('VEREDITO: reprovado\nRESUMO: faltou cobertura')
    expect(v.verdict).toBe('reprovado')
    expect(v.confidence).toBeNull()
  })

  it('aceita vírgula como separador decimal', () => {
    const v = parseReviewVerdict('VEREDITO: aprovado\nCONFIANCA: 87,5%')
    expect(v.confidence).toBe(88) // arredondado para o inteiro mais próximo
  })
})

describe('parseReviewVerdict — veredito ausente/ambíguo → unavailable', () => {
  it('veredito ausente vira unavailable (nunca aprovação silenciosa)', () => {
    const v = parseReviewVerdict('CONFIANCA: 90%\nRESUMO: tudo ok, mas sem veredito')
    expect(v.verdict).toBe('unavailable')
  })

  it('texto sem nenhuma chave do contrato vira unavailable', () => {
    const v = parseReviewVerdict('Não consegui revisar o diff.')
    expect(v.verdict).toBe('unavailable')
    expect(v.raw).toBe('Não consegui revisar o diff.')
  })

  it('valor fora do domínio vira unavailable', () => {
    const v = parseReviewVerdict('VEREDITO: talvez\nCONFIANCA: 50%')
    expect(v.verdict).toBe('unavailable')
  })

  it('vereditos conflitantes (aprovado e reprovado) viram unavailable', () => {
    const v = parseReviewVerdict('VEREDITO: aprovado\nVEREDITO: reprovado')
    expect(v.verdict).toBe('unavailable')
  })

  it('texto vazio vira unavailable sem lançar', () => {
    const v = parseReviewVerdict('')
    expect(v.verdict).toBe('unavailable')
    expect(v.confidence).toBeNull()
    expect(v.reasons).toEqual([])
    expect(v.criteria).toEqual([])
  })

  it('não lança para texto malformado (parser puro)', () => {
    expect(() => parseReviewVerdict('***\nVEREDITO ???\n%%%')).not.toThrow()
    expect(() => parseReviewVerdict(undefined as unknown as string)).not.toThrow()
  })
})

describe('parseReviewVerdict — estrutura de saída', () => {
  it('sempre contém os campos do contrato ParsedVerdict', () => {
    const v: ParsedVerdict = parseReviewVerdict('VEREDITO: aprovado')
    expect(Object.keys(v).sort()).toEqual(
      ['confidence', 'confidenceJustification', 'criteria', 'guidance', 'raw', 'reasons', 'summary', 'verdict'].sort(),
    )
    expect(v.verdict).toBe('aprovado')
    expect(v.confidence).toBeNull()
    expect(v.summary).toBe('')
    expect(v.reasons).toEqual([])
    expect(v.guidance).toBe('')
    expect(v.criteria).toEqual([])
    expect(v.raw).toBe('VEREDITO: aprovado')
  })
})

describe('REVIEW_VERDICT_UNPARSEABLE_EVENT', () => {
  it('expõe o código do evento de catálogo (§6)', () => {
    expect(REVIEW_VERDICT_UNPARSEABLE_EVENT).toBe('review_verdict_unparseable')
  })
})
