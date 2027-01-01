import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConsoleHttpApi } from '../src/analysis/ConsoleHttpApi.js'
import {
  classifyFailureSignature,
  RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
} from '../src/shared/failureSignature.js'

const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})

describe('ConsoleHttpApi', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  // Fantasma A / desvio 1+2 da tarefa task-p2-1439 (sessões 914/915, Cooldown
  // #142): `stopReason='error'` SEM erro explícito de provedor NÃO pode mais
  // gerar o fallback sintético `SESSION_FAILED:` — o resgate é avaliado antes e
  // devolve parada recuperável com lastRunError estruturado que classifica como
  // parede ('run_interrupted_with_partial_output'), nunca promoção de modelo.
  it('falha genérica sem erro de provedor vira parada recuperável com lastRunError estruturado (não SESSION_FAILED)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({
        messages: [{ role: 'assistant', stopReason: 'error', content: 'The agent run failed before producing a reply.' }],
      })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's1', sessionKey: 'agent:a:k', agentId: 'a' })

    expect(status).toEqual({ isComplete: true, lastRunError: `${RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT}: The agent run failed before producing a reply.` })
    expect(status.isFailed).toBeUndefined()
    // Quem rotula precisa conhecer o mesmo valor emitido (critério da tarefa).
    expect(classifyFailureSignature({ text: status.lastRunError })).toBe(RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT)
  })

  it('prioriza o detalhe estruturado da falha remota', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', error: { code: 'RATE_LIMIT', message: '429 quota exhausted' } }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's2', sessionKey: 'agent:a:k2', agentId: 'a' })

    expect(status.error).toBe('429 quota exhausted')
  })

  it('trata timeout como parada recuperável sem resposta final (protocolo de continuação)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'timeout', endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    // Não é falha terminal: a sessão sobrevive e o chamador pede conclusão nela.
    await expect(api.getSessionStatus({ sessionId: 's3', sessionKey: 'agent:a:k3', agentId: 'a' }))
      .resolves.toEqual({ isComplete: true })
  })

  it('recupera resposta final utilizável de sessão com timeout', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'timeout', endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({
        messages: [{ id: 'm9', role: 'assistant', stopReason: 'stop', content: 'Implementação concluída com testes passando. ::DONE::' }],
      })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's3b', sessionKey: 'agent:a:k3b', agentId: 'a' }))
      .resolves.toEqual({ isComplete: true, lastResponse: 'Implementação concluída com testes passando. ::DONE::' })
  })

  it('não declara conclusão de timeout enquanto há run ativo', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'timeout', hasActiveRun: true }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's3c', sessionKey: 'agent:a:k3c', agentId: 'a' })

    expect(status.isComplete).toBe(false)
    expect(status.isFailed).toBeUndefined()
  })

  it('expõe sessão done sem resposta final para o protocolo de continuação', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false }))
      .mockResolvedValueOnce(jsonResponse({
        messages: [{ id: 'm1', role: 'assistant', stopReason: 'toolUse', content: 'vou consultar arquivos' }],
      })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's4', sessionKey: 'agent:a:k4', agentId: 'a' }))
      .resolves.toEqual({ isComplete: true })
  })

  it('mantém idle sem resposta final como estado não concluído', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'idle', hasActiveRun: false }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: 'm1', role: 'assistant', stopReason: 'toolUse', content: 'vou consultar arquivos' }] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's4b', sessionKey: 'agent:a:k4b', agentId: 'a' }))
      .resolves.toEqual({ isComplete: false })
  })

  it('ignora done obsoleto até a nova execução produzir atividade', async () => {
    const session = { sessionId: 's-race', sessionKey: 'agent:a:race', agentId: 'a' }
    vi.stubGlobal('fetch', vi.fn()
      // sendMessage: histórico anterior + envio aceito
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: 'old-response', role: 'assistant', content: 'CONTEXTO_RECEBIDO', createdAt: 1 }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      // Primeira consulta: describe ainda mostra o done anterior e o histórico
      // só contém a mensagem antiga e o novo prompt do usuário.
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false, endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'old-response', role: 'assistant', content: 'CONTEXTO_RECEBIDO', createdAt: 1 },
        { id: 'new-prompt', role: 'user', content: 'Analise agora', createdAt: Date.now() },
      ] }))
      // Depois a execução nova aparece como running.
      .mockResolvedValueOnce(jsonResponse({ status: 'running', hasActiveRun: true }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'old-response', role: 'assistant', content: 'CONTEXTO_RECEBIDO', createdAt: 1 },
        { id: 'new-prompt', role: 'user', content: 'Analise agora', createdAt: Date.now() },
        { id: 'new-tool', role: 'assistant', stopReason: 'toolUse', content: 'consultando arquivos', createdAt: Date.now() },
      ] }))
      // E somente a resposta final nova conclui a espera.
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false, endedAt: 2 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'old-response', role: 'assistant', content: 'CONTEXTO_RECEBIDO', createdAt: 1 },
        { id: 'new-final', role: 'assistant', stopReason: 'stop', content: '{"subtarefas":[]}', createdAt: Date.now() },
      ] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Analise agora' })

    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: false })
    await expect(api.getSessionStatus(session)).resolves.toEqual({
      isComplete: false,
      activity: { repeatedToolCalls: 1, fingerprint: expect.stringMatching(/^[a-f0-9]{24}$/) },
      laneBusy: true,
    })
    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: true, lastResponse: '{"subtarefas":[]}' })
  })

  it('ignora failed obsoleto entre o envio e o início do novo run (incidente 1336)', async () => {
    const session = { sessionId: 's-failed-race', sessionKey: 'agent:a:failed-race', agentId: 'a' }
    const oldError = { id: 'old-error', role: 'assistant', stopReason: 'error', content: 'falha anterior', errorMessage: '400 data_inspection_failed', createdAt: 1 }
    vi.stubGlobal('fetch', vi.fn()
      // sendMessage: histórico anterior (com o erro do run antigo) + envio aceito
      .mockResolvedValueOnce(jsonResponse({ messages: [oldError] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      // Primeira consulta: describe ainda expõe o failed do run ANTERIOR e o
      // histórico não tem atividade do agente depois do marcador.
      .mockResolvedValueOnce(jsonResponse({ status: 'failed' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        oldError,
        { id: 'new-prompt', role: 'user', content: 'Continue o trabalho', createdAt: Date.now() },
      ] }))
      // Segunda consulta: enquanto há atividade nova após o marcador, o
      // describe ainda pode refletir o failed terminal do run anterior.
      .mockResolvedValueOnce(jsonResponse({ status: 'failed' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        oldError,
        { id: 'new-prompt', role: 'user', content: 'Continue o trabalho', createdAt: Date.now() },
        { id: 'new-error', role: 'assistant', stopReason: 'error', content: 'falha nova', errorMessage: '500 provider_error', createdAt: Date.now() },
      ] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Continue o trabalho' })

    // Failed obsoleto não pode consumir a tentativa: segue aguardando.
    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: false })
    // Atividade nova mantém a proteção contra o failed obsoleto.
    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: false })
  })

  it('consome failed além da tolerância sem atividade nova e remove o marker', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    vi.stubEnv('MOTOR_CONSOLE_STALE_FAILED_GRACE_MS', '1000')
    const session = { sessionId: 's-failed-expired', sessionKey: 'agent:a:failed-expired', agentId: 'a' }
    const oldError = { id: 'old-error', role: 'assistant', stopReason: 'error', content: 'falha anterior', createdAt: 1 }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [oldError] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', errorMessage: 'falha terminal' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [oldError, { id: 'new-prompt', role: 'user', content: 'continue' }] }))
      // Se o marker não fosse removido, a consulta seguinte ainda seria
      // tratada como uma corrida dentro da tolerância.
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', errorMessage: 'falha terminal' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [oldError, { id: 'new-prompt', role: 'user', content: 'continue' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'continue' })
    vi.setSystemTime(102_000)

    await expect(api.getSessionStatus(session)).resolves.toEqual({
      isComplete: false,
      isFailed: true,
      error: 'falha terminal',
    })
    await expect(api.getSessionStatus(session)).resolves.toEqual({
      isComplete: false,
      isFailed: true,
      error: 'falha terminal',
    })
  })

  it('preserva failed dentro da tolerância sem atividade nova', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    vi.stubEnv('MOTOR_CONSOLE_STALE_FAILED_GRACE_MS', '1000')
    const session = { sessionId: 's-failed-grace', sessionKey: 'agent:a:failed-grace', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', endedAt: 99_000 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: 'new-prompt', role: 'user', content: 'continue' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'continue' })
    vi.setSystemTime(100_500)

    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: false })
  })

  it('preserva failed antigo quando houve atividade nova após o marker', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    vi.stubEnv('MOTOR_CONSOLE_STALE_FAILED_GRACE_MS', '0')
    const session = { sessionId: 's-failed-activity', sessionKey: 'agent:a:failed-activity', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', endedAt: 99_000 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'new-prompt', role: 'user', content: 'continue' },
        { id: 'new-tool', role: 'assistant', stopReason: 'toolUse', content: 'consultando arquivos' },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'continue' })
    vi.setSystemTime(100_500)

    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: false })
  })

  it('expõe done do envio atual quando houve ferramenta nova mas faltou resposta final', async () => {
    const session = { sessionId: 's-tool-end', sessionKey: 'agent:a:tool-end', agentId: 'a' }
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: 'old', role: 'assistant', content: 'CONTEXTO_RECEBIDO' }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false, endedAt: 2 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'old', role: 'assistant', content: 'CONTEXTO_RECEBIDO' },
        { id: 'new-tool', role: 'assistant', stopReason: 'toolUse', content: 'consultando arquivos' },
      ] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Analise agora' })

    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: true })
  })

  it('expõe repetição consecutiva de ferramenta enquanto a sessão está ativa', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'running', hasActiveRun: true }))
      .mockResolvedValueOnce(jsonResponse({
        messages: Array.from({ length: 5 }, (_, index) => [
          { role: 'assistant', stopReason: 'toolUse', content: 'npm test -- --runInBand' },
          { role: 'tool', content: `saída variável ${index}` },
        ]).flat(),
      })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's5', sessionKey: 'agent:a:k5', agentId: 'a' }))
      .resolves.toEqual({ isComplete: false, activity: { fingerprint: expect.stringMatching(/^[a-f0-9]{24}$/), repeatedToolCalls: 5 }, laneBusy: true })
  })

  it('ignora narrações variáveis e detecta chamadas tool reais repetidas como no incidente 815', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'running', hasActiveRun: true }))
      .mockResolvedValueOnce(jsonResponse({
        messages: Array.from({ length: 6 }, (_, index) => [
          { role: 'assistant', stopReason: 'toolUse', content: `Vou conferir novamente ${index}` },
          { role: 'tool', toolName: 'process', stopReason: 'toolUse', content: 'process\n{\n  "action": "list"\n}' },
          { role: 'tool', content: 'mild-trail completed 19s' },
        ]).flat(),
      })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's-loop-815', sessionKey: 'agent:a:loop-815', agentId: 'a' }))
      .resolves.toEqual({ isComplete: false, activity: { fingerprint: expect.stringMatching(/^[a-f0-9]{24}$/), repeatedToolCalls: 6 }, laneBusy: true })
  })

  // Incidente 1137 (2026-11-27): a retomada de análise precisa saber quando a
  // lane da sessão está ocupada para adiar o retry em vez de injetar mensagem
  // no meio do run ativo (EmbeddedAttemptSessionTakeoverError). O sinal já era
  // detectado internamente via hasActiveRun e descartado.
  it('propaga laneBusy quando o describe expõe run ativo (lane ocupada)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'running', hasActiveRun: true }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's-lane-busy', sessionKey: 'agent:a:lane-busy', agentId: 'a' }))
      .resolves.toEqual({ isComplete: false, activity: { repeatedToolCalls: 0 }, laneBusy: true })
  })

  it('não expõe laneBusy quando não há run ativo (contrato opcional preservado)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'idle', hasActiveRun: false }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-lane-free', sessionKey: 'agent:a:lane-free', agentId: 'a' })
    expect(status.laneBusy).toBeUndefined()
  })

  it('interrompe o run ativo pelo endpoint de abort do Console', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ ok: true, aborted: true }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.abortSession({ sessionId: 's6', sessionKey: 'agent:a:k6', agentId: 'a' }))
      .resolves.toEqual({ aborted: true })
  })

  it('busca a resposta final integral via /api/chat/message quando o histórico vem truncado (incidente task-p2-984)', async () => {
    const truncated = `{"subtarefas":[{"seq":1,${'"x":"y",'.repeat(2000)}`.padEnd(8000, 'z') + '\n...(truncated)...'
    const full = `{"subtarefas":[{"seq":1,"titulo":"t"}]}`
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false, endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'msg-final', role: 'assistant', stopReason: 'stop', content: truncated },
      ] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, message: { id: 'msg-final', role: 'assistant', content: full } }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's7', sessionKey: 'agent:a:k7', agentId: 'a' })

    expect(status).toEqual({ isComplete: true, lastResponse: full })
    const messageCall = new URL(fetchMock.mock.calls[2]![0] as string)
    expect(messageCall.pathname).toBe('/api/chat/message')
    expect(messageCall.searchParams.get('messageId')).toBe('msg-final')
    expect(Number(messageCall.searchParams.get('maxChars'))).toBeGreaterThan(8_000)
  })

  it('mantém o conteúdo truncado quando a mensagem integral não está disponível', async () => {
    const truncated = 'resposta longa '.repeat(700) + '\n...(truncated)...'
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false, endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'msg-final', role: 'assistant', stopReason: 'stop', content: truncated },
      ] }))
      .mockResolvedValueOnce(jsonResponse({ ok: false, unavailableReason: 'not_found' }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's8', sessionKey: 'agent:a:k8', agentId: 'a' }))
      .resolves.toEqual({ isComplete: true, lastResponse: truncated })
  })

  it('não chama /api/chat/message quando a resposta final não está truncada', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false, endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'msg-ok', role: 'assistant', stopReason: 'stop', content: '{"subtarefas":[]}' },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's9', sessionKey: 'agent:a:k9', agentId: 'a' }))
      .resolves.toEqual({ isComplete: true, lastResponse: '{"subtarefas":[]}' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('recupera resposta final produzida pelo run failed do envio atual (incidente task-p2-1060)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const session = { sessionId: 's-failed-length', sessionKey: 'agent:a:failed-length', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: 'old', role: 'assistant', content: 'CONTEXTO_RECEBIDO', createdAt: 1 }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      // describe: o run atual falhou DEPOIS do envio (endedAt >= sentAt), sem run ativo
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: false, endedAt: 105_000 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'old', role: 'assistant', content: 'CONTEXTO_RECEBIDO', createdAt: 1 },
        { id: 'new-prompt', role: 'user', content: 'Analise agora', createdAt: 100_000 },
        { id: 'new-final', role: 'assistant', stopReason: 'length', content: '{"subtarefas":[{"seq":1', createdAt: 104_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Analise agora' })
    vi.setSystemTime(106_000)

    // A resposta truncada é recuperada e entregue ao parser; o fluxo de
    // correção do runner cuida de pedir o reenvio se o JSON estiver inválido.
    // A parede de saída agora é um fato exposto no status (subtarefa 2134):
    // consumidores de continuação distinguem 'length' de violação de protocolo.
    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: true, lastResponse: '{"subtarefas":[{"seq":1', finishReason: 'length' })
  })

  it('consome falha terminal do run atual sem resposta final mesmo dentro da tolerância', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    vi.stubEnv('MOTOR_CONSOLE_STALE_FAILED_GRACE_MS', '60000')
    const session = { sessionId: 's-failed-current', sessionKey: 'agent:a:failed-current', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: false, endedAt: 100_200, errorMessage: 'run aborted' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'new-prompt', role: 'user', content: 'Analise agora', createdAt: 100_000 },
        { id: 'new-tool', role: 'assistant', stopReason: 'toolUse', content: 'consultando arquivos', createdAt: 100_100 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Analise agora' })
    vi.setSystemTime(100_500)

    // endedAt >= sentAt prova que a falha é do run atual: não pode ser
    // suprimida até o timeout completo do waitForResult.
    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: false, isFailed: true, error: 'run aborted' })
  })

  it('não trata como terminal o failed enquanto há run ativo', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: true, endedAt: 1 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: 'p', role: 'user', content: 'Analise agora' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's-active', sessionKey: 'agent:a:active', agentId: 'a' }))
      .resolves.toEqual({ isComplete: false, activity: { repeatedToolCalls: 0 }, laneBusy: true })
  })

  it('não recupera mensagem de erro do run atual como resposta utilizável', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const session = { sessionId: 's-failed-error', sessionKey: 'agent:a:failed-error', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: false, endedAt: 105_000 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'new-prompt', role: 'user', content: 'Analise agora', createdAt: 100_000 },
        { id: 'new-error', role: 'assistant', stopReason: 'error', content: 'falha nova', errorMessage: '500 provider_error', createdAt: 104_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Analise agora' })
    vi.setSystemTime(106_000)

    await expect(api.getSessionStatus(session)).resolves.toEqual({ isComplete: false, isFailed: true, error: '500 provider_error' })
  })

  // Incidente s1635/tarefa 1138 (2026-11-28): restart forçado do Gateway
  // abortou o run DEV no meio do trabalho (`OPENCLAW_RESTART_ABORT`); o motor
  // recebeu só a falha genérica, queimou a 3ª tentativa e bloqueou a tarefa
  // (worker_exhausted) em vez de pedir continuação na mesma sessão.
  it('trata run abortado por restart do Gateway como parada recuperável (abortedLastRun)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const session = { sessionId: 's-restart-abort', sessionKey: 'agent:a:restart-abort', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      // describe: run atual falhou DEPOIS do envio e o último run foi abortado
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: false, endedAt: 105_000, abortedLastRun: true }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'new-prompt', role: 'user', content: 'Execute a subtarefa', createdAt: 100_000 },
        { id: 'new-tool', role: 'tool', content: 'Successfully wrote 3385 bytes', createdAt: 104_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Execute a subtarefa' })
    vi.setSystemTime(106_000)

    // Sem resposta final → o chamador pede continuação na MESMA sessão sem
    // consumir tentativa (protocolo do timeout recuperável, task-p2-1067).
    // Task task-p2-1439 (desvios 1+2): a parada recuperável passa
    // a carregar também a assinatura de parede canônica em lastRunError — quem
    // classifica e conta conhecem o mesmo valor emitido.
    await expect(api.getSessionStatus(session)).resolves.toEqual({
      isComplete: true,
      lastRunError: RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
    })
  })

  it('trata abort sinalizado sem marcador como recuperável (sessão anexada por reconciliador)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: false, endedAt: 1, abortedLastRun: true }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'tool', role: 'tool', content: 'Saída de ferramenta', createdAt: 1 },
      ] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's-reattach', sessionKey: 'agent:a:reattach', agentId: 'a' }))
      .resolves.toEqual({ isComplete: true, lastRunError: RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT })
  })

  it('trata falha genérica do run atual com atividade e sem resposta final como parada recuperável (budget de saída estourado)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const session = { sessionId: 's-length-empty', sessionKey: 'agent:a:length-empty', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      // Turno estourou o budget de saída (stopReason=length, reasoning comeu
      // todos os tokens): sem abortedLastRun, sem erro específico em lugar
      // nenhum; só atividade do agente antes do corte.
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: false, endedAt: 105_000 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'new-prompt', role: 'user', content: 'Execute a subtarefa', createdAt: 100_000 },
        { id: 'new-tool', role: 'tool', content: 'Successfully replaced 2 block(s)', createdAt: 104_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Execute a subtarefa' })
    vi.setSystemTime(106_000)

    // Mesmo contrato dos desvios 1+2 da task-p2-1439: parada recuperável com a
    // assinatura de parede canônica estruturada em lastRunError.
    await expect(api.getSessionStatus(session)).resolves.toEqual({
      isComplete: true,
      lastRunError: RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
    })
  })

  it('não declara recuperação de abort enquanto há run ativo na lane', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: true, endedAt: 1, abortedLastRun: true }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await expect(api.getSessionStatus({ sessionId: 's-abort-active', sessionKey: 'agent:a:abort-active', agentId: 'a' }))
      .resolves.toEqual({ isComplete: false, activity: { repeatedToolCalls: 0 }, laneBusy: true })
  })

  it('não trata falha obsoleta com abortedLastRun antigo como recuperação do run atual', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    vi.stubEnv('MOTOR_CONSOLE_STALE_FAILED_GRACE_MS', '0')
    const session = { sessionId: 's-abort-stale', sessionKey: 'agent:a:abort-stale', agentId: 'a' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      // endedAt ANTERIOR ao envio: a falha (mesmo com abortedLastRun) é do run
      // antigo; sem atividade nova e fora da tolerância, precisa ser consumida.
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', hasActiveRun: false, endedAt: 99_000, abortedLastRun: true }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'new-prompt', role: 'user', content: 'Continue', createdAt: 100_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Continue' })
    vi.setSystemTime(100_500)

    const status = await api.getSessionStatus(session)
    expect(status.isFailed).toBe(true)
    expect(status.isComplete).toBe(false)
  })

  describe('archiveSession (b3587: DELETE /api/sessions — rota real do Console)', () => {
    it('envia DELETE com {key} e reporta archived quando deletado', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ ok: true, key: 'agent:a:dev-x', deleted: true, archived: ['/s/x.jsonl.deleted.1'] }))
      vi.stubGlobal('fetch', fetchMock)
      const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

      const result = await api.archiveSession('agent:a:dev-x')

      expect(result.archived).toBe(true)
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(String(url)).toBe('http://console.local/api/sessions')
      expect(init.method).toBe('DELETE')
      expect(JSON.parse(String(init.body))).toEqual({ key: 'agent:a:dev-x' })
      expect((init.headers as Record<string, string>).authorization).toBe('Bearer token-de-teste')
    })

    it('404 do Console vira archived:false com erro, sem lancar', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('{"error":{"code":"NOT_FOUND","message":"Session not found"}}', { status: 404, headers: { 'content-type': 'application/json' } })))
      const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

      const result = await api.archiveSession('agent:a:nao-existe')

      expect(result.archived).toBe(false)
      expect(result.error).toContain('404')
    })

    it('falha de rede vira archived:false com erro, sem lancar', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')))
      const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

      const result = await api.archiveSession('agent:a:dev-y')

      expect(result.archived).toBe(false)
      expect(result.error).toContain('ECONNREFUSED')
    })
  })
})

// Regressão do incidente zumbi DEV (2026-12-19): run morto no precheck de
// contexto do Gateway sem mensagem terminal — describe fica "running" e o
// caminho !complete&&!failed precisa expor lastRunError classificável para o
// reconciliador rotear budget-resume em vez de loop cego.
describe('ConsoleHttpApi — parede física não-terminal (zumbi 2026-12-19)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('expoe lastRunError quando describe traz nota de estouro de contexto', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'running', message: '[context-overflow-midturn-precheck] route=compact_only' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-zumbi', sessionKey: 'agent:a:k-zumbi', agentId: 'a' })

    expect(status.isComplete).toBe(false)
    expect(status.lastRunError).toContain('route=compact_only')
  })

  it('mantém caminho limpo quando nao ha evidencia de parede', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'running' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ role: 'assistant', content: 'trabalhando...' }] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-ok', sessionKey: 'agent:a:k-ok', agentId: 'a' })

    expect(status.isComplete).toBe(false)
    expect(status.lastRunError).toBeUndefined()
  })

  it('expoe parede pelo checkpoint de overflow do Gateway quando sessao esta em silencio (caso 2286)', async () => {
    const stale = Date.now() - 30 * 60_000
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        status: 'running',
        updatedAt: stale,
        compactionCheckpointCount: 1,
        latestCompactionCheckpoint: { checkpointId: 'a546348f', reason: 'overflow-retry', createdAt: stale },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-2286', sessionKey: 'agent:a:k-2286', agentId: 'a' })

    expect(status.isComplete).toBe(false)
    expect(status.lastRunError).toContain('context overflow')
    expect(status.lastRunError).toContain('overflow-retry')
  })

  it('nao marca parede por checkpoint antigo quando a sessao segue ativa (sem falso positivo)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        status: 'running',
        updatedAt: Date.now(),
        compactionCheckpointCount: 1,
        latestCompactionCheckpoint: { checkpointId: 'cp-velho', reason: 'overflow-retry', createdAt: Date.now() - 60 * 60_000 },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ role: 'assistant', content: 'continuando o trabalho...' }] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-viva', sessionKey: 'agent:a:k-viva', agentId: 'a' })

    expect(status.lastRunError).toBeUndefined()
  })
})
// @vitest-environment node

// Regressão do fantasma "1 em desenvolvimento" (task 1328 / subtarefa 2292,
// 2026-12-21): o Gateway esgota o context-overflow-recovery, o describe passa
// a expor o terminal (done/endedAt) do run morto SEM assistant final e o ramo
// terminal-sem-resposta devolvia isComplete=true — o WorkerLauncher esperava
// ::DONE:: até o timeout de 80min da tentativa. O detector precisa expor a
// parede também neste ramo (budget-resume na MESMA sessão em ~10min).
describe('ConsoleHttpApi — parede de overflow no ramo terminal-sem-resposta (task 1328)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const session = { sessionId: 's-2292', sessionKey: 'agent:a:wall-terminal', agentId: 'a' }

  it('expoe lastRunError e isComplete=false quando run terminal morreu sem resposta final com checkpoint de overflow em silêncio', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      // describe terminal do run morto: done + endedAt, sem assistant final
      .mockResolvedValueOnce(jsonResponse({
        status: 'done',
        hasActiveRun: false,
        endedAt: 600_000,
        updatedAt: 600_000,
        compactionCheckpointCount: 1,
        latestCompactionCheckpoint: { checkpointId: 'cp-2292', reason: 'overflow-retry', createdAt: 300_000 },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'prompt-2292', role: 'user', content: 'Execute a subtarefa', createdAt: 100_000 },
        { id: 'tool-2292', role: 'tool', content: 'Successfully wrote 2048 bytes', createdAt: 300_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Execute a subtarefa' })
    vi.setSystemTime(1_300_000) // 20min depois do envio; silencio do row = 11min40s

    const status = await api.getSessionStatus(session)

    expect(status.isComplete).toBe(false)
    expect(status.lastRunError).toContain('context overflow')
    expect(status.lastRunError).toContain('overflow-retry')
  })

  it('nao altera o retorno quando ha resposta final legitima depois do marcador', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({
        status: 'done',
        hasActiveRun: false,
        endedAt: 600_000,
        updatedAt: 600_000,
        latestCompactionCheckpoint: { checkpointId: 'cp-2292b', reason: 'overflow-retry', createdAt: 300_000 },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'prompt-2292b', role: 'user', content: 'Execute a subtarefa', createdAt: 100_000 },
        { id: 'final-2292b', role: 'assistant', stopReason: 'stop', content: 'Concluído. ::DONE::', createdAt: 600_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Execute a subtarefa' })
    vi.setSystemTime(1_300_000)

    const status = await api.getSessionStatus(session)

    expect(status.isComplete).toBe(true)
    expect(status.lastResponse).toContain('::DONE::')
    expect(status.lastRunError).toBeUndefined()
  })

  it('checkpoint overflow antigo com sessao viva (updatedAt recente) nao dispara parede', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({
        status: 'done',
        hasActiveRun: false,
        endedAt: 1_290_000,
        updatedAt: 1_290_000,
        // Checkpoint do run ATUAL (createdAt >= sentAt=100_000): a variante
        // negativa precisa exercitar a guarda de silêncio do session row,
        // não o filtro de checkpoint de execução anterior.
        latestCompactionCheckpoint: { checkpointId: 'cp-antigo', reason: 'overflow-retry', createdAt: 600_000 },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'prompt-viva', role: 'user', content: 'Execute a subtarefa', createdAt: 100_000 },
        { id: 'tool-viva', role: 'tool', content: 'Successfully wrote 10 bytes', createdAt: 1_200_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Execute a subtarefa' })
    vi.setSystemTime(1_300_000)

    const status = await api.getSessionStatus(session)

    expect(status.isComplete).toBe(true)
    expect(status.lastRunError).toBeUndefined()
  })

  it('checkpoint de overflow de run anterior (createdAt < sentAt) nao revive parede no run atual', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({
        status: 'done',
        hasActiveRun: false,
        endedAt: 600_000,
        updatedAt: 600_000,
        latestCompactionCheckpoint: { checkpointId: 'cp-run-anterior', reason: 'overflow-retry', createdAt: 90_000 },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'prompt-atual', role: 'user', content: 'Execute a subtarefa', createdAt: 100_000 },
        { id: 'tool-atual', role: 'tool', content: 'Successfully wrote 100 bytes', createdAt: 200_000 },
      ] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Execute a subtarefa' })
    vi.setSystemTime(1_300_000)

    const status = await api.getSessionStatus(session)

    expect(status.lastRunError).toBeUndefined()
    expect(status.isComplete).toBe(true)
  })

  it('nao deleta o marcador de envio ao classificar a parede', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({
        status: 'done',
        hasActiveRun: false,
        endedAt: 600_000,
        updatedAt: 600_000,
        latestCompactionCheckpoint: { checkpointId: 'cp-marker', reason: 'overflow-retry', createdAt: 300_000 },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [
        { id: 'prompt-marker', role: 'user', content: 'Execute a subtarefa', createdAt: 100_000 },
        { id: 'tool-marker', role: 'tool', content: 'Successfully wrote 1 byte', createdAt: 300_000 },
      ] }))
      // Segunda consulta: describe terminal sem atividade nova após o marcador.
      // Com o marcador retido, o estado é obsoleto (isComplete=false); se o
      // ramo de parede o tivesse deletado, o describe terminal retornaria true.
      .mockResolvedValueOnce(jsonResponse({ status: 'done', hasActiveRun: false, endedAt: 600_000, updatedAt: 600_000 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    await api.sendMessage({ session, message: 'Execute a subtarefa' })
    vi.setSystemTime(1_300_000)

    const wall = await api.getSessionStatus(session)
    expect(wall.lastRunError).toContain('context overflow')

    await expect(api.getSessionStatus(session)).resolves.toMatchObject({ isComplete: false })
  })
})

// Regressão do bloqueio 5499 (tarefa 1501, 2027-01-01): o passthrough de
// `/api/sessions/describe` do Console devolve `status: 'running'` sem
// `hasActiveRun` e sem `endedAt` para runs ativos no Gateway. Sem inferir
// `laneBusy: true`, o AnalysisSessionRecoveryReconciler injetava [RECOVERY]
// em cima do run vivo (EmbeddedAttemptSessionTakeoverError).
describe('ConsoleHttpApi — laneBusy inferido de status running do describe (bloqueio 5499)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('infere laneBusy=true quando describe retorna status=running sem hasActiveRun e sem endedAt', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        status: 'running',
        startedAt: 1798786347864,
        updatedAt: 1798786347921,
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-5499', sessionKey: 'agent:programador-senior:analysis-qwen4-35b-a3b-cpu-1501', agentId: 'programador-senior' })

    expect(status.isComplete).toBe(false)
    expect(status.laneBusy).toBe(true)
  })

  it('infere laneBusy=true para state=active ou status=processing sem hasActiveRun e sem endedAt', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ state: 'active' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 'processing' }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const active = await api.getSessionStatus({ sessionId: 's-active', sessionKey: 'agent:a:k-active', agentId: 'a' })
    const processing = await api.getSessionStatus({ sessionId: 's-proc', sessionKey: 'agent:a:k-proc', agentId: 'a' })

    expect(active.laneBusy).toBe(true)
    expect(processing.laneBusy).toBe(true)
  })

  it('nao infere laneBusy quando hasActiveRun=false (respeita guardStaleRuns)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'running', hasActiveRun: false }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-stale', sessionKey: 'agent:a:k-stale', agentId: 'a' })

    expect(status.laneBusy).toBeUndefined()
  })

  it('nao infere laneBusy quando endedAt esta presente', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'running', endedAt: 1798785690817 }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-ended', sessionKey: 'agent:a:k-ended', agentId: 'a' })

    expect(status.laneBusy).toBeUndefined()
  })

  it('preserva detector de zumbi de overflow sem emitir laneBusy quando hasActiveRun esta ausente', async () => {
    const stale = Date.now() - 30 * 60_000
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        status: 'running',
        updatedAt: stale,
        latestCompactionCheckpoint: { checkpointId: 'cp-zumbi', reason: 'overflow-retry', createdAt: stale },
      }))
      .mockResolvedValueOnce(jsonResponse({ messages: [] })))
    const api = new ConsoleHttpApi('http://console.local', 'token-de-teste')

    const status = await api.getSessionStatus({ sessionId: 's-zumbi-5499', sessionKey: 'agent:a:k-zumbi-5499', agentId: 'a' })

    expect(status.lastRunError).toContain('context overflow')
    expect(status.laneBusy).toBeUndefined()
  })
})
