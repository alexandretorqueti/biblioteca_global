// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  classifyFailureSignature,
  isBudgetFailureSignature,
  budgetResumeLines,
  failureSignatureLabel,
  isDatabaseFailureError,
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

  // Bloqueio 5374 (subtarefa 2370 / tarefa cockpit-v2-migracao-1): o texto
  // exato que o WorkerLauncher produz ao estourar o teto GLOBAL precisa ser
  // reconhecido como parede física — é a evidência persistida em
  // subtarefas.resultado e motor_agent_sessions.last_failure_signature.
  it('reconhece o esgotamento por timeout global do worker como parede física', () => {
    const exhausted = 'Esgotado número máximo de tentativas (3): Timeout global do worker atingido após 5042s (limite: 5037s)'
    expect(classifyFailureSignature({ text: exhausted })).toBe('run_timeout')
    expect(isBudgetFailureSignature(classifyFailureSignature({ text: exhausted }))).toBe(true)
    expect(budgetResumeLines('run_timeout').join('\n')).toContain('limite de tempo do Gateway')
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

describe('isDatabaseFailureError (subtarefa 3, tarefa cadastro-banco-projeto-canonical-1)', () => {
  it('reconhece código estrutural mysql2 ER_*/PROTOCOL_*', () => {
    expect(isDatabaseFailureError(Object.assign(new Error("Table 'core.x' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' }))).toBe(true)
    expect(isDatabaseFailureError(Object.assign(new Error('lost'), { code: 'PROTOCOL_CONNECTION_LOST' }))).toBe(true)
  })

  it('reconhece o par errno+sqlState mesmo sem código', () => {
    expect(isDatabaseFailureError(Object.assign(new Error('shutdown'), { errno: 1053, sqlState: '08S01' }))).toBe(true)
  })

  it('reconhece pela mensagem a digital do incidente 1146 (sem código estrutural)', () => {
    expect(isDatabaseFailureError(new Error("Table 'bdportalemp.jobs' doesn't exist"))).toBe(true)
    expect(isDatabaseFailureError(new Error('Access denied for user motor@10.0.0.5'))).toBe(true)
  })

  it('percorre a cadeia de cause (erro embrulhado)', () => {
    const wrapped = new Error('claim falhou', { cause: Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }) })
    expect(isDatabaseFailureError(wrapped)).toBe(true)
  })

  it('não confunde falha de programação nem erro de rede puro com falha de banco', () => {
    expect(isDatabaseFailureError(new TypeError("Cannot read properties of undefined (reading 'lane')"))).toBe(false)
    expect(isDatabaseFailureError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3308'), { errno: 'ECONNREFUSED', syscall: 'connect' }))).toBe(false)
    expect(isDatabaseFailureError(null)).toBe(false)
    expect(isDatabaseFailureError('boom aleatório')).toBe(false)
  })
})
