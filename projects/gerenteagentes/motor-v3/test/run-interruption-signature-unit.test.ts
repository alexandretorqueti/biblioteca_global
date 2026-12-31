// @vitest-environment node
// Subtarefa 1 da tarefa task-p2-1439 ("Fantasmas A — Desvios 2+3"): a cadeia
// promovia modelo/queimava cooldown porque classifyFailureSignature respondia
// 'unknown' para takeover auto-infligido e SESSION_FAILED com texto parcial.
// Correções validadas aqui (fonte única = src/shared/failureSignature.ts):
// - nova assinatura de PAREDE 'run_interrupted_with_partial_output';
// - TAKEOVER_PATTERN + isSessionTakeoverError() extraídos (desvio 3);
// - matcher ampliado isLaneBusySelfInflictedText (desvios 3+4);
// - isRecoverableRunInterruptionError() com whitelist INVERTIDA via
//   PROVIDER_PATTERN (desvio 5 — PROIBIDO lista fechada de códigos).
// FIXTURE ÚNICO (exigência da tarefa): os textos CRUS dos incidentes reais —
// sessões 914/915 (task-p2-1428), syncfix-9 (bloqueios 5456/5384) e
// Cooldown #142 (subs 2515/2524) — sem paráfrase.
import { describe, it, expect } from 'vitest'
import {
  classifyFailureSignature,
  failureSignatureLabel,
  budgetResumeLines,
  isBudgetFailureSignature,
  BUDGET_SIGNATURES,
  PROVIDER_PATTERN,
  TAKEOVER_PATTERN,
  isSessionTakeoverError,
  isLaneBusySelfInflictedText,
  isRecoverableRunInterruptionError,
} from '../src/shared/failureSignature.js'

// ---------------------------------------------------------------------------
// Fixture único — textos crus coletados nas investigações/memória do projeto
// ---------------------------------------------------------------------------
export const INCIDENTES_FANTASMA_A = {
  // Sessão 914 (task-p2-1428, 30/12 20:00:51Z): takeover reportado pelo motor
  // dentro de "Run falhou:" (worker-launcher-lane-busy-self-inflicted.test.ts;
  // avaliação do Jarbas §2.1). A 915 abriu 1s depois com outro modelo.
  SESSAO_914_RUN_FALHOU: 'Run falhou: EmbeddedAttemptSessionTakeoverError session busy after injection',
  // Sessão 914 — digital crua do log do Gateway (memory/investigacao-bloqueio-5384.md L16-18):
  GATEWAY_TAKEOVER_LOG: 'embedded attempt cleanup detected session takeover after prompt failure ... promptError=session file changed while embedded prompt lock was released',
  GATEWAY_LANE_ERROR_LOG: 'lane task error ... EmbeddedAttemptSessionTakeoverError (session file 30050bd1-1a2b-4c3d-9e8f-0a1b2c3d4e5f.jsonl)',
  // syncfix-9 (subtarefa 2531 / bloqueio 5456): reentrega em dobro esgotou os
  // 40 adiamentos — a marca canônica do guard produzida pela primitiva
  // (src/primitives/session-lane-busy-guard.ts, texto literal).
  SYNC9_DEFERRED: 'Briefing/mensagem adiados: sessão com run ativo (laneBusy); reavaliar level-triggered [LANE_BUSY_DEFERRED] sessionId=rt-9',
  // Cooldown #142 (subs 2515/2524, 30/12): motivo gravado em
  // motor_model_cooldown.id=142 — texto parcial do agente truncado em
  // SESSION_FAILED pelo ConsoleHttpApi (avaliação Jarbas §2.2, código real).
  COOLDOWN_142: 'Run falhou: SESSION_FAILED: Fix aplicado nas duas ocorrências. Agora validação — diff do escopo + `t',
  // Incidente 1137/2026-12-26 (família syncfix): status terminal sem evidência
  // de provedor (memory/2026-10-11.md, 2026-11-28.md — texto literal).
  CONSOLE_STATUS_FAILED: 'Run falhou: Sessão do Console terminou com status failed',
} as const

const I = INCIDENTES_FANTASMA_A

describe('fixture único dos incidentes reais → parede via fonte compartilhada', () => {
  // Takeover/lane-busy (914/915, syncfix-9): parede IMEDIATA do classificador —
  // é o que corta a promoção de modelo na cadeia (critério 1 da subtarefa 1).
  const PAREDES_CLASSIFIER = [
    I.SESSAO_914_RUN_FALHOU,
    I.GATEWAY_TAKEOVER_LOG,
    I.GATEWAY_LANE_ERROR_LOG,
    I.SYNC9_DEFERRED,
  ]
  for (const texto of PAREDES_CLASSIFIER) {
    it(`classify retorna parede (nunca unknown/provider) para: ${texto.slice(0, 52)}…`, () => {
      const sig = classifyFailureSignature({ text: texto })
      expect(sig).toBe('run_interrupted_with_partial_output')
      expect(isBudgetFailureSignature(sig)).toBe(true)
    })
  }

  // SESSION_FAILED genérico (Cooldown #142) e status failed sem evidência:
  // a causa raiz é o fallback sintético do ConsoleHttpApi (desvio 1, subtarefa 2).
  // A fundação NÃO reclassifica esses textos no classifier hoje — quem os trata
  // é o detector do desvio 5 (recuperável) e, no caminho corrigido, o token
  // literal 'run_interrupted_with_partial_output' que o resgate passará a emitir
  // (coberto no teste do token abaixo). Reconhecer SESSION_FAILED como parede
  // aqui mudaria os reconciliadores irmãos antes da fonte estar corrigida.
  const DETECTADORES_SO = [I.COOLDOWN_142, I.CONSOLE_STATUS_FAILED]
  for (const texto of DETECTADORES_SO) {
    it(`detector de interrupção recuperável trata sem prova de provider: ${texto.slice(0, 52)}…`, () => {
      expect(isRecoverableRunInterruptionError(texto)).toBe(true)
      expect(isLaneBusySelfInflictedText(texto)).toBe(false) // não é takeover
      expect(classifyFailureSignature({ text: texto })).toBe('unknown') // postura documentada pré-desvio 1
    })
  }

  it('a nova parede tem label humano, remediação própria e cabe no vocabulário de paredes', () => {
    expect(failureSignatureLabel('run_interrupted_with_partial_output')).toContain('sem erro explícito de provedor')
    expect(budgetResumeLines('run_interrupted_with_partial_output').join('\n')).toContain('git status/diff')
    expect(budgetResumeLines('run_interrupted_with_partial_output').join('\n')).toContain('laneBusy')
    expect(BUDGET_SIGNATURES.has('run_interrupted_with_partial_output')).toBe(true)
  })

  it('token literal emitted pelo desvio 1 (ConsoleHttpApi lastRunError) classifica como parede', () => {
    // Quem rotula (ConsoleHttpApi, subtarefa 2) e quem conta (classificador)
    // precisam conhecer o MESMO valor — precedente c6e66bd7.
    expect(classifyFailureSignature({ text: 'run_interrupted_with_partial_output' })).toBe('run_interrupted_with_partial_output')
  })
})

describe('TAKEOVER_PATTERN / isSessionTakeoverError (fonte única, desvio 3)', () => {
  it('casa EmbeddedAttemptSessionTakeoverError e a frase de lock-release', () => {
    expect(TAKEOVER_PATTERN.test('EmbeddedAttemptSessionTakeoverError')).toBe(true)
    expect(TAKEOVER_PATTERN.test('session file changed while embedded prompt lock was released')).toBe(true)
    expect(isSessionTakeoverError(new Error(I.SESSAO_914_RUN_FALHOU))).toBe(true)
    expect(isSessionTakeoverError(new Error(I.GATEWAY_TAKEOVER_LOG))).toBe(true)
  })

  it('normaliza valores não-Error defensivamente e não casa texto alheio', () => {
    expect(isSessionTakeoverError(null)).toBe(false)
    expect(isSessionTakeoverError(undefined)).toBe(false)
    expect(isSessionTakeoverError(42)).toBe(false)
    expect(isSessionTakeoverError('lane ocupada, nada mais')).toBe(false)
  })
})

describe('isLaneBusySelfInflictedText (matcher ampliado, desvios 3+4)', () => {
  it('detecta a marca canônica do guard (syncfix-9) e os dois formatos de takeover', () => {
    expect(isLaneBusySelfInflictedText(I.SYNC9_DEFERRED)).toBe(true)
    expect(isLaneBusySelfInflictedText('[LANE_BUSY_DEFERRED] isolado')).toBe(true)
    expect(isLaneBusySelfInflictedText(I.SESSAO_914_RUN_FALHOU)).toBe(true)
    expect(isLaneBusySelfInflictedText(I.GATEWAY_TAKEOVER_LOG)).toBe(true)
  })

  it('não confunde falha real de provedor com parede auto-infligida', () => {
    expect(isLaneBusySelfInflictedText(null)).toBe(false)
    expect(isLaneBusySelfInflictedText(undefined)).toBe(false)
    expect(isLaneBusySelfInflictedText('')).toBe(false)
    expect(isLaneBusySelfInflictedText(I.COOLDOWN_142)).toBe(false) // SESSION_FAILED ≠ takeover
    expect(isLaneBusySelfInflictedText('Console HTTP 502: connection reset by peer')).toBe(false)
  })
})

describe('isRecoverableRunInterruptionError — whitelist INVERTIDA (desvio 5)', () => {
  it('recuperável por padrão: stream sem código numérico e textos dos incidentes', () => {
    expect(isRecoverableRunInterruptionError(null)).toBe(true)
    expect(isRecoverableRunInterruptionError('')).toBe(true)
    expect(isRecoverableRunInterruptionError('stream encerrado abruptamente')).toBe(true)
    expect(isRecoverableRunInterruptionError(I.COOLDOWN_142)).toBe(true)
    expect(isRecoverableRunInterruptionError(I.SESSAO_914_RUN_FALHOU)).toBe(true)
    // PROIBIDO lista fechada: 401/403/404 puros NÃO são critério de exclusão.
    expect(isRecoverableRunInterruptionError('HTTP 401 unauthorized')).toBe(true)
    expect(isRecoverableRunInterruptionError('HTTP 403 forbidden')).toBe(true)
    expect(isRecoverableRunInterruptionError('HTTP 404 route not found')).toBe(true)
  })

  it('não-recuperável SOMENTE com evidência comprovada de provedor (overloaded/5xx/quota)', () => {
    expect(isRecoverableRunInterruptionError('overloaded_error: high demand')).toBe(false)
    expect(isRecoverableRunInterruptionError('HTTP 503 service unavailable')).toBe(false)
    expect(isRecoverableRunInterruptionError('HTTP 429 rate limit exceeded')).toBe(false)
    expect(isRecoverableRunInterruptionError('insufficient quota for project')).toBe(false)
    expect(isRecoverableRunInterruptionError('quota exceeded for this billing account')).toBe(false)
    expect(isRecoverableRunInterruptionError('model qwen4-max not found on provider')).toBe(false)
  })

  it('a decisão vem exclusivamente da fonte única PROVIDER_PATTERN (sem regex paralela)', () => {
    // Ressalva 2 do Motor: "só é recuperável se NÃO casar o padrão
    // provider_unavailable já existente em failureSignature.ts".
    const textos = [I.COOLDOWN_142, 'stream closed', 'overloaded_error', 'Console HTTP 502: connection reset by peer']
    for (const t of textos) {
      expect(isRecoverableRunInterruptionError(t)).toBe(!PROVIDER_PATTERN.test(t) && !/quota|billing|credit[s]?\b|insufficient|model[^.\n]{0,24}not found/i.test(t))
    }
    expect(PROVIDER_PATTERN.test('overloaded_error')).toBe(true)
  })
})

describe('não-regressão das assinaturas históricas com o novo fallback de parede', () => {
  it('provider continua provider (avaliado ANTES do fallback)', () => {
    expect(classifyFailureSignature({ text: 'HTTP 429 Too Many Requests' })).toBe('provider_unavailable')
    expect(classifyFailureSignature({ text: 'Console HTTP 502: connection reset by peer' })).toBe('provider_unavailable')
    expect(classifyFailureSignature({ text: 'the model is overloaded, please retry' })).toBe('provider_unavailable')
  })

  it('paredes/timeout/compaction mantêm precedência sobre o fallback', () => {
    expect(classifyFailureSignature({ text: 'auto-compaction could not recover this turn' })).toBe('context_compaction')
    expect(classifyFailureSignature({ finishReason: 'length' })).toBe('output_limit')
    expect(classifyFailureSignature({ text: 'request timeout after 30s' })).toBe('run_timeout')
  })

  it('prosa comum sem característica de run terminado permanece unknown', () => {
    expect(classifyFailureSignature({ text: 'tudo certo, nada anormal aqui' })).toBe('unknown')
    expect(classifyFailureSignature({ text: 'O programador encerrou sem o marcador ::DONE::' })).toBe('unknown')
    expect(classifyFailureSignature({ text: 'sessão DEV esgotou o contexto, sem ::DONE:: (tentativa 3)' })).toBe('unknown')
    expect(classifyFailureSignature({})).toBe('unknown')
  })
})
