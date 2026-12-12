// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  classifyFailureSignature,
  isBudgetFailureSignature,
  budgetResumeLines,
  failureSignatureLabel,
} from '../src/shared/failureSignature.js'

describe('classifyFailureSignature (subtarefa 2134, 2026-12-12)', () => {
  it('reconhece a parede de contexto pelo aviso de auto-compaction', () => {
    expect(classifyFailureSignature({
      text: '⚠️ Auto-compaction could not recover this turn. I kept this conversation mapped to the current session.',
    })).toBe('context_compaction')
    expect(classifyFailureSignature({ text: 'Context limit exceeded during compaction.' })).toBe('context_compaction')
    expect(classifyFailureSignature({ text: 'prompt is too long: 210000 tokens > 180000 maximum' })).toBe('context_compaction')
  })

  it('reconhece parede de saída por stopReason estruturado (prioridade sobre texto)', () => {
    expect(classifyFailureSignature({ finishReason: 'length', text: 'Agora tenho o mapa completo. Vou escrever a suíte funcional E2E:' })).toBe('output_limit')
    expect(classifyFailureSignature({ text: 'run terminou com stopReason=length' })).toBe('output_limit')
  })

  it('reconhece timeout de run do Gateway', () => {
    expect(classifyFailureSignature({ text: 'Run falhou: Request timed out after 3600s' })).toBe('run_timeout')
    expect(classifyFailureSignature({ text: 'agent deadline exceeded' })).toBe('run_timeout')
  })

  it('reconhece falha atribuível ao provedor (promote-able)', () => {
    expect(classifyFailureSignature({ text: 'HTTP 429 Too Many Requests' })).toBe('provider_unavailable')
    expect(classifyFailureSignature({ text: 'upstream returned 503 Service Unavailable' })).toBe('provider_unavailable')
    expect(classifyFailureSignature({ text: 'the model is overloaded, please retry' })).toBe('provider_unavailable')
    expect(classifyFailureSignature({ text: 'Console HTTP 502: connection reset by peer' })).toBe('provider_unavailable')
  })

  it('responde unknown para texto comum (preserva comportamento histórico)', () => {
    expect(classifyFailureSignature({ text: 'O programador encerrou sem o marcador ::DONE::' })).toBe('unknown')
    expect(classifyFailureSignature({})).toBe('unknown')
    expect(classifyFailureSignature({ text: '   ' })).toBe('unknown')
  })

  it('a parede precede o provedor quando ambos aparecem', () => {
    // Mensagens compostas devem apontar para a parede física (decisão de
    // continuação), não para ruído de provedor na mesma frase.
    expect(classifyFailureSignature({ text: 'request timed out; fallback deepseek unavailable' })).toBe('run_timeout')
  })

  it('somente paredes são recuperáveis na mesma sessão', () => {
    expect(isBudgetFailureSignature('context_compaction')).toBe(true)
    expect(isBudgetFailureSignature('output_limit')).toBe(true)
    expect(isBudgetFailureSignature('run_timeout')).toBe(true)
    expect(isBudgetFailureSignature('provider_unavailable')).toBe(false)
    expect(isBudgetFailureSignature('unknown')).toBe(false)
  })

  it('cada parede tem remediação própria ensinada no nudge', () => {
    expect(budgetResumeLines('context_compaction').join('\n')).toContain('NÃO releia arquivos inteiros')
    expect(budgetResumeLines('output_limit').join('\n')).toContain('cortada no limite de tokens de saída')
    expect(budgetResumeLines('run_timeout').join('\n')).toContain('limite de tempo do Gateway')
    expect(budgetResumeLines('unknown')).toEqual([])
    expect(failureSignatureLabel('context_compaction')).toContain('contexto')
  })
})
