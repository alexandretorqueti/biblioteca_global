// @vitest-environment node
// Subtarefa 2 da tarefa task-p2-1441 (Desvio 5c, 2026-12-30): testes unitários
// de `src/shared/sessionTakeover.ts` — fonte única da assinatura de parede
// auto-infligida (takeover do Console + marcas canônicas de laneBusy).
//
// Positivos exigidos pelo escopo: takeover aninhada em "Run falhou:" (formato
// do describe do Console), marcas laneBusy (marker e erro canônico), variante
// "session file changed". Negativos: erros comuns de capacidade/provider/tempo
// não podem casar (promoção legítima da cadeia continua possível).
import { describe, it, expect } from 'vitest'
import {
  TAKEOVER_PATTERN,
  isSessionTakeoverError,
} from '../src/shared/sessionTakeover.js'
import {
  DEFERRED_LANE_BUSY_ERROR,
  LANE_BUSY_DEFERRED_MARKER,
} from '../src/primitives/session-lane-busy-guard.js'

describe('shared/sessionTakeover — TAKEOVER_PATTERN / isSessionTakeoverError (subtarefa 2 / 1441)', () => {
  it('exporta TAKEOVER_PATTERN como RegExp global case-insensitive', () => {
    expect(TAKEOVER_PATTERN).toBeInstanceOf(RegExp)
    expect(TAKEOVER_PATTERN.flags).toContain('i')
  })

  describe('positivos — takeover do Console', () => {
    it('casa takeover aninhada no formato "Run falhou: ..." do describe', () => {
      const error = new Error('Run falhou: EmbeddedAttemptSessionTakeoverError session busy after injection')
      expect(isSessionTakeoverError(error)).toBe(true)
    })

    it('casa takeover isolada e com variação de caixa', () => {
      expect(isSessionTakeoverError('EmbeddedAttemptSessionTakeoverError')).toBe(true)
      expect(isSessionTakeoverError('erro: embeddedattemptsessiontakeovererror')).toBe(true)
    })

    it('casa a marca canônica complementar "session file changed while embedded prompt lock was released"', () => {
      // Mesma assinatura já usada em ConsoleAnalystRunner.ts (SESSION_TAKEOVER_PATTERN)
      // e start.ts (classifyAnalysisWallSignature) — o shared é superconjunto delas.
      const message = 'session file changed while embedded prompt lock was released'
      expect(isSessionTakeoverError(new Error(message))).toBe(true)
      expect(TAKEOVER_PATTERN.test(message)).toBe(true)
    })
  })

  describe('positivos — marcas canônicas de laneBusy (WorkerLauncher L60-70)', () => {
    it('casa o marker do guard anexado ao erro', () => {
      const message = `Briefing adiado ${LANE_BUSY_DEFERRED_MARKER} sessionId=rt-1`
      expect(isSessionTakeoverError(message)).toBe(true)
    })

    it('casa o erro canônico DEFERRED_LANE_BUSY_ERROR (texto integral e recortado)', () => {
      expect(isSessionTakeoverError(new Error(DEFERRED_LANE_BUSY_ERROR))).toBe(true)
      const wrapped = `Envio falhou: ${DEFERRED_LANE_BUSY_ERROR} [LANE_BUSY_DEFERRED] sessionId=x`
      expect(isSessionTakeoverError(wrapped)).toBe(true)
    })

    it('a regex não quebra com os colchetes do marker (escapamento de literal)', () => {
      // Sem escape, "[LANE_BUSY_DEFERRED]" viraria classe de caracteres e
      // casaria falsos positivos como um único caractere dessas letras.
      expect(TAKEOVER_PATTERN.test('L')).toBe(false)
      expect(TAKEOVER_PATTERN.test('[LANE_BUSY_DEFERRED]')).toBe(true)
    })
  })

  describe('negativos — erros comuns não são parede auto-infligida', () => {
    it.each([
      'Run falhou: SESSION_FAILED agent run failed before producing output',
      'provider 429 too many requests: quota exceeded',
      'connect ECONNREFUSED 127.0.0.1:18789',
      'timeout of 30000ms exceeded waiting for run completion',
      'no response from model',
      'modelo indisponível, tente novamente',
      '',
    ])('não casa: %s', (message) => {
      expect(isSessionTakeoverError(message)).toBe(false)
      expect(isSessionTakeoverError(new Error(message))).toBe(false)
    })

    it('tolera valores não-string sem explodir', () => {
      expect(isSessionTakeoverError(undefined)).toBe(false)
      expect(isSessionTakeoverError(null)).toBe(false)
      expect(isSessionTakeoverError({})).toBe(false)
      expect(isSessionTakeoverError(42)).toBe(false)
    })
  })

  describe('re-export via src/shared/index.ts (contrato do escopo)', () => {
    it('index compartilha exatamente as mesmas referências do módulo', async () => {
      const index = await import('../src/shared/index.js')
      expect(index.TAKEOVER_PATTERN).toBe(TAKEOVER_PATTERN)
      expect(index.isSessionTakeoverError).toBe(isSessionTakeoverError)
    })
  })
})
