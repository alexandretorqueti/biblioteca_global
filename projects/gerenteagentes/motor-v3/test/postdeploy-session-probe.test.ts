// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createPostDeploySessionProbe, probePostDeploySessionStatus, type PostDeploySessionProbeConsoleApi } from '../src/shared/postDeploySessionProbe.js'

/**
 * Subtarefa R1 da tarefa posdeploy-lane-morte-lease-heartbeat-1 (26/12): a
 * lane pós-deploy ficou presa por leases órfãs enquanto a sessão seguia viva no
 * Gateway (deploy-877ea479: linha deletada ~20:32Z com a sessão rodando até
 * 21:54Z; veredito nunca coletado). Regra derivada: NENHUMA decisão de zumbi
 * sem antes sondar a sessão — heartbeat de linha é sinal FRACO; o describe do
 * Gateway decide. Esta suíte cobre os critérios de aceite da sonda canônica:
 *   - describe 404 ou terminal sem veredito → 'dead';
 *   - run em andamento → 'alive';
 *   - run done → 'done' com texto da última resposta disponível;
 *   - erro transitório/timeout de rede → 'unknown', jamais 'dead' — incluindo
 *     retry único e contagem de falhas consecutivas confirmadas.
 */

const target = { sessionId: '', sessionKey: 'analysis-monitor-modelo-task-b1', agentId: 'biblioteca-global' }

describe('sonda de vivência da sessão pós-deploy (R1)', () => {
  it('describe 404 ⇒ dead imediato (sessão inexistente, fato estrutural)', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { throw new Error('Console HTTP 404: Session not found') } } })
    const result = await probe.probe(target)
    expect(result.status).toBe('dead')
    expect(result.reason).toContain('404')
    // 404 é certeza absoluta: uma única chamada já basta (sem exigir contagem).
  })

  it('terminal SEM veredito/resposta ⇒ dead', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: true, lastResponse: '' }) } })
    const result = await probe.probe(target)
    expect(result.status).toBe('dead')
    expect(result.reason).toContain('terminal_sem_veredito')
  })

  it('run em andamento (laneBusy) ⇒ alive — nunca libera a lane por cima de sessão viva', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: false, laneBusy: true }) } })
    const result = await probe.probe(target)
    expect(result.status).toBe('alive')
  })

  it('sinal de run ativo vence isComplete obsoleto ⇒ alive (R1: nunca decidir por cima de sessão viva)', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: true, laneBusy: true, lastResponse: 'resto de run anterior' }) } })
    expect((await probe.probe(target)).status).toBe('alive')
  })

  it('sessão existente sem run ativo e sem terminal ⇒ unknown (nunca dead por descrever ambíguo, nunca done por resposta obsoleta)', async () => {
    const idle = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: false }) } })
    expect((await idle.probe(target)).status).toBe('unknown')
    const stale = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: false, lastResponse: 'resposta de run anterior' }) } })
    expect((await stale.probe(target)).status).toBe('unknown')
  })

  it('isFailed terminal: sem resposta ⇒ dead; com resposta ⇒ done (veredito coletável)', async () => {
    const failedNoAnswer = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: false, isFailed: true }) } })
    expect((await failedNoAnswer.probe(target)).status).toBe('dead')
    const failedWithAnswer = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: false, isFailed: true, lastResponse: 'erro final com evidência' }) } })
    expect((await failedWithAnswer.probe(target)).status).toBe('done')
  })

  it('atividade observada sem complete ⇒ alive também', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: false, activity: { fingerprint: 'fp-123' } }) } })
    const result = await probe.probe(target)
    expect(result.status).toBe('alive')
  })

  it('run done com resposta ⇒ done + texto da última resposta disponível', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => ({ isComplete: true, lastResponse: '::DONE:: veredito coletado' }) } })
    const result = await probe.probe(target)
    expect(result.status).toBe('done')
    expect(result.lastResponse).toContain('veredito coletado')
    // Evidência para callers das subtarefas 2-4.
    expect(typeof result.observedAt).toBe('number')
    expect(result.target.sessionKey).toBe(target.sessionKey)
  })

  it('erro transitório (503/rede/timeout de gateway) ⇒ unknown e JAMAIS dead — retry único não conta como morte', async () => {
    let calls = 0
    const transientErrors = [
      'Console HTTP 503: {"error":{"code":"UNAVAILABLE","message":"Gateway connection closed"}}',
      'fetch failed',
      'ECONNRESET: socket hang up',
      'Gateway request timed out after 30000ms',
      'ETIMEDOUT',
      'EAI_AGAIN dns resolution failed',
    ]
    for (const message of transientErrors) {
      calls++
      const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { throw new Error(message) } } })
      const result = await probe.probe(target)
      expect(result.status, `mensagem transitória deveria ser unknown: ${message}`).toBe('unknown')
    }
    expect(calls).toBe(transientErrors.length) // cada mensagem transitória foi de fato sondada
    // Retry ÚNICO também não vira morte: duas chamadas consecutivas com erro transitório seguem unknown.
    let seqCalls = 0
    const shared = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { seqCalls++; if (seqCalls <= 2) throw new Error('Console HTTP 504: Gateway timeout'); return { isComplete: true, lastResponse: '::DONE::' }; } } })
    expect((await shared.probe(target)).status).toBe('unknown')
    expect((await shared.probe(target)).status).toBe('unknown') // nunca dead em 1-2 falhas transitórias
    expect((await shared.probe(target)).status).toBe('done') // evidência fresca decide depois do retry único
  })

  it('erro NÃO-classificado isolado ⇒ unknown; só a contagem de falhas consecutivas confirmadas pode escalar para dead', async () => {
    // Default deadAfterConsecutiveFailures=3: as duas primeiras são unknown, a terceira confirma.
    let calls = 0
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { calls++; throw new Error(`falha misteriosa ${calls}`) } } })
    expect((await probe.probe(target)).status).toBe('unknown')
    expect((await probe.probe(target)).status).toBe('unknown')
    const third = await probe.probe(target)
    expect(third.status).toBe('dead') // 3ª consecutiva sem certeza absoluta ⇒ morte confirmada por contagem
  })

  it('evidência bem-sucedida ZERA o contador de falhas — intercalação não acumula morte', async () => {
    let failNext = true
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { if (failNext) { failNext = false; throw new Error('boom inesperado'); } return { isComplete: true, lastResponse: '::DONE:: ok' } } } })
    expect((await probe.probe(target)).status).toBe('unknown') // falha 1/3 — contador sobe
    expect((await probe.probe(target)).status).toBe('done') // evidência fresca zera o contador
    failNext = true
    expect((await probe.probe(target)).status).toBe('unknown') // recomeça do zero — nunca dead com evidência fresca entre meio-termo
  })

  it('assinatura provider_unavailable/run_timeout em erro NÃO-classificado mantém unknown mesmo após a contagem (parede disfarçada)', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { throw new Error('Console HTTP 502 fallback deepseek overloaded') } }, deadAfterConsecutiveFailures: 1 })
    for (let i = 0; i < 4; i++) {
      const result = await probe.probe(target)
      expect(result.status, `tentativa ${i + 1}`).not.toBe('dead') // provider parele ⇒ nunca zumbifica por sonda de describe sozinha
      if (result.status === 'dead') break
    }
  })

  it('consoleApi ausente/sem método ⇒ unknown (nunca dead por ausência de Console consultável)', async () => {
    const withoutApi = createPostDeploySessionProbe({ consoleApi: null })
    expect((await withoutApi.probe(target)).status).toBe('unknown')
    const brokenApi = createPostDeploySessionProbe({ consoleApi: {} as unknown as PostDeploySessionProbeConsoleApi })
    expect((await brokenApi.probe(target)).status).toBe('unknown')
  })

  it('atalho stateless probePostDeploySessionStatus classifica os casos básicos', async () => {
    expect((await probePostDeploySessionStatus(null, target)).status).toBe('unknown')
    expect((await probePostDeploySessionStatus({ getSessionStatus: async () => ({ isComplete: false, laneBusy: true }) }, target)).status).toBe('alive')
    expect((await probePostDeploySessionStatus({ getSessionStatus: async () => ({ isComplete: true, lastResponse: '::DONE::' }) }, target)).status).toBe('done')
    expect((await probePostDeploySessionStatus({ getSessionStatus: async () => { throw new Error('Console HTTP 404: not found'); } }, target)).status).toBe('dead')
  })

  it('evidência retornada carrega sessionId/target e timestamp observado para callers das subtarefas 2-4', async () => {
    const withId = { ...target, sessionId: 'rt-session-123' }
    const result = await probePostDeploySessionStatus({ getSessionStatus: async () => ({ isComplete: true, lastResponse: 'ok' }) }, withId)
    expect(result.target.sessionKey).toBe(withId.sessionKey)
    expect(result.observedAt! > 0).toBe(true)
    // describe é keyed por sessionKey+agentId — o contrato do ConsoleHttpApi aceita sessionId '' quando só a key existe.
    const withoutId = await probePostDeploySessionStatus({ getSessionStatus: async () => ({ isComplete: false, laneBusy: true }) }, target)
    expect(withoutId.status).toBe('alive')
  })
})
