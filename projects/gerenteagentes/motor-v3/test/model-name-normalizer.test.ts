/**
 * Testes do normalizador canônico de nomes de modelo (task-p2-1885, subtarefa 1).
 * Cobre: idempotência, ausência de exceção (fallback seguro), grupos de alias
 * observados em produção e regras de prefixo/sufixo de quantização.
 */
import { describe, it, expect } from 'vitest'
import { normalizeModelName, normalizeModelNameOr } from '../src/shared/modelNameNormalizer.js'

describe('normalizeModelName — grupos de alias observados em produção (2026-12-06)', () => {
  it('completa prefixo de provider ausente (gpt-5.6-luna → openai/gpt-5.6-luna)', () => {
    expect(normalizeModelName('gpt-5.6-luna')).toBe('openai/gpt-5.6-luna')
  })

  it('mantém forma com provider já canônica (openai/gpt-5.6-luna)', () => {
    expect(normalizeModelName('openai/gpt-5.6-luna')).toBe('openai/gpt-5.6-luna')
  })

  it('qwen3.8-flash sem provider → alibaba/qwen3.8-flash', () => {
    expect(normalizeModelName('qwen3.8-flash')).toBe('alibaba/qwen3.8-flash')
    expect(normalizeModelName('alibaba/qwen3.8-flash')).toBe('alibaba/qwen3.8-flash')
  })

  it('unifica as 4 variantes de quantização de qwen3.8-flash-next', () => {
    const variants = [
      'qwen3.8-flash-next:125b-a6b-q8_0',
      'qwen3.8-flash-next:125b-a6b-q4_K_M',
      'qwen3.8-flash-next@q8_0',
      'qwen3.8-flash-next@q4_k_xl',
      'qwen3.8-flash-next-q8',
    ]
    for (const variant of variants) {
      expect(normalizeModelName(variant)).toBe('qwen3.8-flash-next')
    }
  })

  it('completa provider em outros modelos da cadeia observados', () => {
    expect(normalizeModelName('gpt-5.6-sol')).toBe('openai/gpt-5.6-sol')
    expect(normalizeModelName('gpt-5.6-terra')).toBe('openai/gpt-5.6-terra')
    expect(normalizeModelName('qwen3.8-max')).toBe('alibaba/qwen3.8-max')
    expect(normalizeModelName('qwen4-max')).toBe('alibaba/qwen4-max')
    expect(normalizeModelName('deepseek/deepseek-v4-flash')).toBe('deepseek/deepseek-v4-flash')
    expect(normalizeModelName('deepseek-v4-flash')).toBe('deepseek/deepseek-v4-flash')
  })

  it('aliases legados sem grupo observado são preservados verbatim', () => {
    // Sem grupo de alias confirmado em produção: normalizar "na força" apagaria
    // informação real (decisão 3 do comentário do módulo).
    for (const legacy of ['125b-turno', '27b-fixed', 'r1-70b-fixed', 'ornith-1.5:397b', 'webai/gemini']) {
      expect(normalizeModelName(legacy)).toBe(legacy)
    }
  })

  it('sufixo de quantização só é removido quando o id restante é mapeado', () => {
    // Modelo NÃO mapeado mantém o sufixo (não inventa grupo de alias):
    expect(normalizeModelName('deepseek-r1:70b')).toBe('deepseek-r1:70b')
    expect(normalizeModelName('ollama/qwen3.5:122b')).toBe('ollama/qwen3.5:122b')
  })

  it('sentinelas conhecidos são preservados', () => {
    expect(normalizeModelName('console-default')).toBe('console-default')
    expect(normalizeModelName('unknown')).toBe('unknown')
  })
})

describe('normalizeModelName — idempotência', () => {
  const inputs = [
    'gpt-5.6-luna',
    'openai/gpt-5.6-luna',
    'qwen3.8-flash',
    'alibaba/qwen3.8-flash',
    'qwen3.8-flash-next:125b-a6b-q8_0',
    'qwen3.8-flash-next@q4_k_xl',
    'qwen3.8-flash-next-q8',
    'qwen4-max',
    '125b-turno',
    'console-default',
    'unknown',
    '',
  ]

  it('normalizar(normalizar(x)) === normalizar(x) para todos os casos', () => {
    for (const input of inputs) {
      const once = normalizeModelName(input)
      const twice = normalizeModelName(once)
      expect(twice, `não idempotente para ${JSON.stringify(input)}`).toBe(once)
    }
  })

  it('forma canônica é ponto fixo', () => {
    expect(normalizeModelName('openai/gpt-5.6-luna')).toBe('openai/gpt-5.6-luna')
    expect(normalizeModelName('alibaba/qwen3.8-flash')).toBe('alibaba/qwen3.8-flash')
    expect(normalizeModelName('qwen3.8-flash-next')).toBe('qwen3.8-flash-next')
  })
})

describe('normalizeModelName — nunca lança exceção (fallback seguro)', () => {
  it('devolve a entrada para tipos não-string', () => {
    expect(normalizeModelName(null as unknown as string)).toBe(null)
    expect(normalizeModelName(undefined as unknown as string)).toBe(undefined)
    expect(normalizeModelName(42 as unknown as string)).toBe(42)
  })

  it('devolve entrada para valores degenerados', () => {
    expect(normalizeModelName('')).toBe('')
    // Whitespace puro trimado → vazio (fallback seguro: entrada sem conteúdo).
    expect(normalizeModelName('   ')).toBe('')
    expect(normalizeModelName('/')).toBe('/')
    expect(normalizeModelName('openai/')).toBe('openai/')
    expect(normalizeModelName('@')).toBe('@')
    expect(normalizeModelName('a'.repeat(1000))).toBe('a'.repeat(1000))
  })

  it('remove apenas whitespace das bordas em string válida', () => {
    expect(normalizeModelName('  gpt-5.6-luna  ')).toBe('openai/gpt-5.6-luna')
    expect(normalizeModelName('console-default\n')).toBe('console-default')
  })
})

describe('normalizeModelNameOr — fallback para string obrigatória', () => {
  it('usa o fallback para entradas não-string ou vazias', () => {
    expect(normalizeModelNameOr(undefined, 'console-default')).toBe('console-default')
    expect(normalizeModelNameOr(null, 'console-default')).toBe('console-default')
    expect(normalizeModelNameOr('', 'console-default')).toBe('console-default')
    expect(normalizeModelNameOr('   ', 'console-default')).toBe('console-default')
  })

  it('normaliza string válida', () => {
    expect(normalizeModelNameOr('qwen3.8-flash', 'console-default')).toBe('alibaba/qwen3.8-flash')
    expect(normalizeModelNameOr('qwen3.8-flash-next@q8_0', 'console-default')).toBe('qwen3.8-flash-next')
  })
})
