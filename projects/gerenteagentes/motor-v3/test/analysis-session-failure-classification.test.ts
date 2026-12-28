// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { classifyAnalysisSessionFailure } from '../src/shared/analysisSessionFailureClassification.js'

describe('classifyAnalysisSessionFailure', () => {
  it('classifica como transient a mensagem real do ENOENT de rename do tmp (incidente 28/12/2026)', () => {
    const message = "ENOENT: no such file or directory, rename '/data/workspace/agentes/agente/.motor/contracts/analista/v14-cd468d736232.json.tmp-201-1798465936993' -> '/data/workspace/agentes/agente/.motor/contracts/analista/v14-cd468d736232.json'"
    expect(classifyAnalysisSessionFailure(message)).toBe('transient')
  })

  it('classifica como transient por código de erro de filesystem concorrente', () => {
    for (const code of ['ENOENT', 'EEXIST', 'EBUSY', 'EPERM', 'EXDEV']) {
      expect(classifyAnalysisSessionFailure('erro de filesystem', { code })).toBe('transient')
      expect(classifyAnalysisSessionFailure('erro de filesystem', { code: code.toLowerCase() })).toBe('transient')
    }
  })

  it('mantém como transient as mensagens legadas (timeout/429/rate/gateway/network/console/session)', () => {
    for (const message of [
      'Request timeout after 3600s',
      'HTTP 429 Too Many Requests',
      'rate limit exceeded',
      'gateway disconnected',
      'network error while reading response',
      'console request failed',
      'session closed unexpectedly',
    ]) {
      expect(classifyAnalysisSessionFailure(message)).toBe('transient')
    }
  })

  it('classifica como permanent mensagens sem assinatura de transitoriedade', () => {
    expect(classifyAnalysisSessionFailure('prompt_configuration_missing: prompt não configurado')).toBe('permanent')
    expect(classifyAnalysisSessionFailure('contract_version_not_found')).toBe('permanent')
    expect(classifyAnalysisSessionFailure('', { code: 'ERR_INVALID_ARG_TYPE' })).toBe('permanent')
    expect(classifyAnalysisSessionFailure('')).toBe('permanent')
  })
})
