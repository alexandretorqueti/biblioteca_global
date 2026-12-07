/**
 * Testes do prompt builder da revisão (T6 · subtarefa 1, task-p2-1211).
 * Cobrem os critérios de aceite: as 4 faixas da régua V5 com descritores canônicos;
 * JUSTIFICATIVA_DA_CONFIANCA exigida abaixo de 70; teste redondo com o parser V1
 * (marcadores do prompt idênticos aos reconhecidos por `parseReviewVerdict`);
 * PONTOS_DE_INCERTEZA apenas quando fornecidos (D8 nunca é gate); 2ª opinião com
 * veredito/ressalvas da 1ª, citações fantasmas nominais e material original;
 * pureza de imports do módulo (zero banco/rede/node APIs).
 */
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { parseReviewVerdict } from '../src/review/verdictParser'
import {
  REVIEW_CONFIDENCE_SCALE_LINES,
  REVIEW_CONTRACT_MARKERS,
  REVIEW_CRITERION_BLOCK_FIELDS,
  ReviewSecondOpinionPromptContext,
  buildReviewPrompt,
  buildSecondOpinionPrompt,
} from '../src/review/reviewPrompt'

const BASE_INPUT = {
  criterios: [
    'Migration 0113 aplica e reverte em base local',
    'Testes unitários verdes para o parser',
  ],
  material: [
    'diff --git a/src/db/migrate.ts b/src/db/migrate.ts',
    '@@ -40,6 +40,8 @@',
    '+await rollback(conn)',
  ].join('\n'),
}

/** Extrai os tokens de marcador (`^TOKEN:`) do bloco de contrato do prompt. */
function extrairTokensDoContrato(prompt: string): string[] {
  const tokens: string[] = []
  for (const linha of prompt.split(/\r?\n/)) {
    const match = linha.match(/^([A-ZÁÀÂÃÉÊÍÓÔÕÚÜÇ_]+):\s?(.*)$/)
    if (match && match[1]) tokens.push(match[1])
  }
  return tokens
}

describe('buildReviewPrompt — régua semântica V5 (faixas e descritores canônicos)', () => {
  const prompt = buildReviewPrompt(BASE_INPUT)

  it('contém as 4 faixas com os descritores do desenho §4 V5', () => {
    expect(REVIEW_CONFIDENCE_SCALE_LINES).toHaveLength(4)
    for (const linha of REVIEW_CONFIDENCE_SCALE_LINES) {
      expect(prompt).toContain(linha)
    }
    // Descritores canônicos isolados (90–100 / 70–89 / 40–69 / <40).
    expect(prompt).toContain('90–100: diff pequeno e legível, critérios verificáveis no código, testes cobrem.')
    expect(prompt).toContain('70–89: entendi, mas algum critério depende de comportamento não verificável no diff.')
    expect(prompt).toContain('40–69: diff grande/complexo demais ou escopo ambíguo — veredito é palpite informado.')
    expect(prompt).toContain('<40: sem base para julgar.')
  })

  it('exige JUSTIFICATIVA_DA_CONFIANCA abaixo de 70', () => {
    expect(prompt).toContain('JUSTIFICATIVA_DA_CONFIANCA')
    expect(prompt).toContain('Abaixo de 70 o contrato exige JUSTIFICATIVA_DA_CONFIANCA preenchida.')
    expect(prompt).toContain('obrigatória quando a confiança declarada for abaixo de 70')
    expect(prompt).toContain('JUSTIFICATIVA_DA_CONFIANCA: <obrigatório quando CONFIANÇA < 70>')
  })
})

describe('buildReviewPrompt — teste redondo com o parser V1 (marcadores idênticos)', () => {
  const prompt = buildReviewPrompt(BASE_INPUT)
  const tokens = extrairTokensDoContrato(prompt)

  it('todos os marcadores do contrato aparecem como linhas `MARCADOR:` no prompt', () => {
    for (const marker of [...REVIEW_CONTRACT_MARKERS, ...REVIEW_CRITERION_BLOCK_FIELDS]) {
      expect(tokens).toContain(marker)
    }
  })

  it('resposta-modelo gerada a partir dos marcadores do prompt é parseada (verdict != unavailable)', () => {
    // A resposta é montada EXATAMENTE com os tokens extraídos do prompt — se o
    // parser V1 os reconhece, nome e acentuação são os mesmos do prompt.
    const valores: Record<string, string> = {
      VEREDITO: 'aprovado',
      'CONFIANÇA': '92%',
      RESUMO: 'Diff pequeno e legível; critérios atendidos no material.',
      MOTIVOS: '',
      ORIENTACOES_PARA_O_DEV: 'Nada a corrigir.',
      PERGUNTA_POR_CRITERIO: '',
      CRITERIO: 'Migration 0113 aplica e reverte em base local',
      PERGUNTA: 'O rollback está de fato coberto?',
      EVIDENCIA: 'src/db/migrate.ts:42 — "await rollback(conn)"',
      JUSTIFICATIVA_DA_CONFIANCA: 'Confiante pelo diff, mas não executei os testes.',
    }

    const resposta: string[] = []
    for (const token of tokens) {
      resposta.push(valores[token] === '' ? `${token}:` : `${token}: ${valores[token] ?? ''}`)
      if (token === 'MOTIVOS') resposta.push('- nenhum — veredito aprovado')
    }

    const veredito = parseReviewVerdict(resposta.join('\n'))
    expect(veredito.verdict).not.toBe('unavailable')
    expect(veredito.verdict).toBe('aprovado')
    // O marker acentuado do prompt (CONFIANÇA) é reconhecido pelo parser:
    expect(veredito.confidence).toBe(92)
    expect(veredito.summary).toContain('Diff pequeno e legível')
    expect(veredito.guidance).toContain('Nada a corrigir')
    expect(veredito.criteria.length).toBeGreaterThan(0)
    expect(veredito.criteria[0]?.evidencia ?? '').toContain('await rollback(conn)')
    expect(veredito.confidenceJustification).toContain('não executei os testes')
  })
})

describe('buildReviewPrompt — PONTOS_DE_INCERTEZA (D8) apenas quando fornecidos', () => {
  const base = buildReviewPrompt(BASE_INPUT)

  it('sem o campo, com undefined e com lista vazia o texto é idêntico ao comportamento-base', () => {
    expect(base).not.toContain('PONTOS_DE_INCERTEZA')
    expect(buildReviewPrompt({ ...BASE_INPUT, pontosDeIncerteza: undefined })).toBe(base)
    expect(buildReviewPrompt({ ...BASE_INPUT, pontosDeIncerteza: [] })).toBe(base)
    expect(buildReviewPrompt({ ...BASE_INPUT, pontosDeIncerteza: ['   '] })).toBe(base)
  })

  it('quando fornecidos, a seção aparece com os itens e a instrução de nunca ser gate', () => {
    const prompt = buildReviewPrompt({
      ...BASE_INPUT,
      pontosDeIncerteza: ['Timeout do gate não reproduzido localmente', 'Uso de en dash no schema'],
    })
    expect(prompt).not.toBe(base)
    expect(prompt).toContain('PONTOS_DE_INCERTEZA_DECLARADOS_PELO_DEV:')
    expect(prompt).toContain('- Timeout do gate não reproduzido localmente')
    expect(prompt).toContain('- Uso de en dash no schema')
    // D8 nunca é gate:
    expect(prompt).toContain('NÃO reprove nem bloqueie automaticamente por um ponto de incerteza')
  })

  it('é determinístico: mesmas entradas → mesmo texto (zero relógio/aleatoriedade)', () => {
    expect(buildReviewPrompt(BASE_INPUT)).toBe(base)
  })
})

describe('buildSecondOpinionPrompt — contexto da 2ª opinião (V6)', () => {
  const ctx: ReviewSecondOpinionPromptContext = {
    ...BASE_INPUT,
    primeiraOpiniao: {
      veredito: 'reprovado',
      confianca: 55,
      resumo: 'Não vejo cobertura do revert.',
      ressalvas: ['Citação inválida detectada (V2)', 'Esforço implausível (V4)'],
      motivos: ['Falta teste de rollback'],
      orientacoes: 'Adicionar teste de rollback no migrate.',
    },
    citacoesFantasma: [
      { arquivo: 'src/db/migrate.ts', linha: 99, trecho: 'await conn.end()', motivo: 'trecho_nao_encontrado' },
      'src/outro.ts:1 — "fragmento inventado" (motivo: arquivo_fora_do_diff)',
    ],
    motivosRebaixamento: ['-30 citação fantasma', '-15 esforço implausível'],
    pontosDeIncerteza: ['Timeout do gate não reproduzido localmente'],
  }
  const prompt = buildSecondOpinionPrompt(ctx)

  it('inclui veredito e ressalvas da 1ª opinião', () => {
    expect(prompt).toContain('- Veredito: reprovado')
    expect(prompt).toContain('- Confiança declarada: 55%')
    expect(prompt).toContain('- Ressalvas registradas:')
    expect(prompt).toContain('- Citação inválida detectada (V2)')
    expect(prompt).toContain('- Motivos da 1ª opinião:')
    expect(prompt).toContain('- Falta teste de rollback')
    expect(prompt).toContain('Não vejo cobertura do revert.')
  })

  it('inclui citações fantasmas nominais (arquivo:linha — "trecho" (motivo)) e rebaixamentos', () => {
    expect(prompt).toContain('Citações fantasmas da 1ª opinião')
    expect(prompt).toContain('src/db/migrate.ts:99 — "await conn.end()" (motivo: trecho_nao_encontrado)')
    expect(prompt).toContain('src/outro.ts:1 — "fragmento inventado" (motivo: arquivo_fora_do_diff)')
    expect(prompt).toContain('-30 citação fantasma')
  })

  it('inclui o material original, os critérios, a régua V5 e o contrato', () => {
    expect(prompt).toContain('await rollback(conn)')
    expect(prompt).toContain('MATERIAL REVISADO (DIFF UNIFICADO):')
    expect(prompt).toContain('1. Migration 0113 aplica e reverte em base local')
    for (const linha of REVIEW_CONFIDENCE_SCALE_LINES) expect(prompt).toContain(linha)
    for (const marker of REVIEW_CONTRACT_MARKERS) expect(prompt).toContain(`${marker}:`)
    expect(prompt).toContain('INDEPENDENTE')
  })

  it('inclui PONTOS_DE_INCERTEZA quando fornecidos e mantém D8 nunca-gate', () => {
    expect(prompt).toContain('PONTOS_DE_INCERTEZA_DECLARADOS_PELO_DEV:')
    expect(prompt).toContain('- Timeout do gate não reproduzido localmente')
    expect(prompt).toContain('NÃO reprove nem bloqueie automaticamente por um ponto de incerteza')
  })

  it('sem incerteza e sem citações fantasma, seções não aparecem (determinístico)', () => {
    const limpo = buildSecondOpinionPrompt({
      criterios: BASE_INPUT.criterios,
      material: BASE_INPUT.material,
      primeiraOpiniao: { veredito: 'aprovado', confianca: 40 },
    })
    expect(limpo).not.toContain('PONTOS_DE_INCERTEZA')
    expect(limpo).not.toContain('Citações fantasmas')
    expect(limpo).toContain('- Veredito: aprovado')
    expect(buildSecondOpinionPrompt({
      criterios: BASE_INPUT.criterios,
      material: BASE_INPUT.material,
      primeiraOpiniao: { veredito: 'aprovado', confianca: 40 },
    })).toBe(limpo)
  })

  it('materialKind relatorio (D3) rótula o material como relatório do DEV', () => {
    const promptRelatorio = buildSecondOpinionPrompt({
      ...ctx,
      material: 'Relatório: bootstrap idempotente executado.',
      materialKind: 'relatorio',
    })
    expect(promptRelatorio).toContain('MATERIAL REVISADO (RELATÓRIO DO DEV — SUBTAREFA SEM CÓDIGO):')
    expect(buildReviewPrompt({ criterios: [], material: 'ok', materialKind: 'relatorio' })).toContain(
      'MATERIAL REVISADO (RELATÓRIO DO DEV — SUBTAREFA SEM CÓDIGO):',
    )
  })
})

describe('pureza do módulo reviewPrompt.ts (zero I/O, zero imports)', () => {
  const source = readFileSync(new URL('../src/review/reviewPrompt.ts', import.meta.url), 'utf8')

  it('não possui importação alguma (banco/rede/node/tipos de outros módulos)', () => {
    const importLines = source
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => /^import[\s{]/.test(l) || /^import\s+['"]/.test(l) || /^export\s+.*\bfrom\s+['"]/.test(l))
    expect(importLines).toEqual([])
  })

  it('não referencia APIs node/rede/banco no corpo', () => {
    expect(source).not.toMatch(/\brequire\s*\(/)
    expect(source).not.toMatch(/\bfrom\s+['"]node:/)
    expect(source).not.toMatch(/\b(fetch|axios|mysql2|amqplib|child_process|fs|net|http|Date\.now|random)\b/)
  })
})
