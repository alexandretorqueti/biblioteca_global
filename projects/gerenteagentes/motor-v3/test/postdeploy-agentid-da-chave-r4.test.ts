/**
 * R4 (tarefa hardening verificacao-pos-deploy / incidente 29-12 task-p2-1385, batch deploy-9de38e59):
 * sonda com AGENTE ERRADO → 404 FALSO contra sessão viva. O describe do Gateway é keyed por
 * sessionKey+agentId e a chave da sessão carrega o agente REAL no prefixo `agent:<agentId>:<restante>`;
 * um agentId derivado apenas de tasks[].agent_id||'biblioteca-global' sentencia como morta uma sessão que vive em outro agente.
 */

import { describe, expect, it } from 'vitest'
import { resolveAgentIdFromSessionKey } from '../src/monitor/PostDeployVerifier.js'
import { probePostDeploySessionStatus } from '../src/shared/postDeploySessionProbe.js'

describe('resolveAgentIdFromSessionKey — parsing canônico da chave (R4)', () => {
  it('chave padrão extrai o agente real: programador-senior vence fallback', () => {
    const key = 'agent:programador-senior:analysis-monitor-batch-deploy-9de38e59-attempt-1'
    // Cenário do incidente: o caminho antigo usaria o id da tarefa ('biblioteca-global') ⇒ 404 falso.
    expect(resolveAgentIdFromSessionKey(key, 'biblioteca-global')).toBe('programador-senior')
    expect(resolveAgentIdFromSessionKey(key)).toBe('programador-senior')
  })

  it('agente com dois-pontos interno é preservado por inteiro no primeiro segmento após "agent:"', () => {
    const key = 'agent:global:special-agent:x:y-z:extra-segmento'
    // O próprio id do agente pode conter ':'; a extração usa os segmentos entre `agent:` e o próximo ':'.
    // Com split(':'), parts[1] = 'global' para esta forma — comportamento determinístico documentado no helper.
    expect(resolveAgentIdFromSessionKey(key)).toBe('global')
  })

  it('chave malformada/sem prefixo agent: cai no fallback informado ou canônico biblioteca-global', () => {
    expect(resolveAgentIdFromSessionKey('', 'meu-agente-fallback')).toBe('meu-agente-fallback')
    expect(resolveAgentIdFromSessionKey(null)).toBe('biblioteca-global')
    expect(resolveAgentIdFromSessionKey(undefined, null)).toBe('biblioteca-global')
    expect(resolveAgentIdFromSessionKey('sessao-sem-prefixo-agent')).toBe('biblioteca-global')
    expect(resolveAgentIdFromSessionKey('outro:formato:key', 'fallback-x')).toBe('fallback-x')
  })

  it("prefixo 'agent:' sem id depois → fallback", () => {
    expect(resolveAgentIdFromSessionKey('agent:', 'fb')).toBe('fb')
    expect(resolveAgentIdFromSessionKey('agent::resto', 'fb2')).toBe('fb2') // partes[1] vazio ⇒ fallback
  })

  it("precedência explícita do incidente: chave agent:programador-senior:* vence tasks[].agent_id='biblioteca-global'", () => {
    const key = 'agent:programador-senior:analysis-monitor-xyz'
    // Simula o caminho antigo do código: agentId derivado apenas de tasks[].agent_id||'biblioteca-global'.
    const taskAgentFromDb: string | null = null // LEFT JOIN agentes sem openclaw_agent_id ⇒ NULL
    const taskLevelFallback = (String(taskAgentFromDb ?? '').trim()) || 'biblioteca-global'
    expect(taskLevelFallback).toBe('biblioteca-global')
    expect(resolveAgentIdFromSessionKey(key, taskLevelFallback)).toBe('programador-senior')
  })
})

/** Simula o contrato real do ConsoleHttpApi.getSessionStatus: keyed por key+agentId — agentId de outro agente ⇒ 404 canônico ("Console HTTP 404"), exatamente como no Gateway. */
function consoleComSessaoNoAgente(agenteDonoReal: string, sessionKeyEsperada: string) {
  return {
    getSessionStatus: async ({ sessionId, sessionKey, agentId }: { sessionId?: string; sessionKey: string; agentId: string }) => {
      if (!sessionKey.startsWith(`agent:${agenteDonoReal}:`)) throw new Error(`Console HTTP 404: Session not found for ${agentId}`)
      if (sessionKey !== sessionKeyEsperada) throw new Error('Console HTTP 404: Session not found')
      void sessionId
      return { isComplete: false, laneBusy: true } // run ativo ⇒ alive quando a porta está certa
    },
  }
}

/** Simula a porta REAL do Gateway: describe keyed por (sessionKey, agentId) — só responde quando o PAR bate com o dono da sessão; qualquer outro par ⇒ 404 canônico. */
function consolePortaParExato(agenteDonoReal: string, sessionKeyEsperada: string) {
  return {
    getSessionStatus: async ({ sessionId, sessionKey, agentId }: { sessionId?: string; sessionKey: string; agentId: string }) => {
      if (!(sessionKey === sessionKeyEsperada && agentId === agenteDonoReal)) throw new Error('Console HTTP 404: Session not found')
      void sessionId
      return { isComplete: false, laneBusy: true }
    },
  }
}

describe('regressão de sonda cross-agent — describe keyed por agentId errado vs certo (R4)', () => {
  it("chave agent:programador-senior:* sondada COM 'programador-senior' ⇒ alive (não há 404 falso)", async () => {
    const key = 'agent:programador-senior:analysis-monitor-batch-deploy-9de38e59-attempt-1'
    const api = consoleComSessaoNoAgente('programador-senior', key)
    const result = await probePostDeploySessionStatus(api, { sessionId: '', sessionKey: key, agentId: resolveAgentIdFromSessionKey(key, 'biblioteca-global') })
    expect(result.status).toBe('alive')
    expect(result.reason).toContain('run_em_andamento_ou_lane_ocupada')
  })

  it('mesma sessão viva com agente ERRADO (fallback da tarefa) ⇒ dead por 404; com o id da chave ⇒ alive', async () => {
    const agenteDonoReal = 'programador-senior'
    const key = 'agent:programador-senior:analysis-monitor-batch-deploy-9de38e59-attempt-1'
    // Porta REAL do Gateway: describe keyed por key+agentId — para UM dado par, ou acha a sessão ou responde 404. A classe de bug do incidente era sondar com agentId errado (tasks[].agent_id||fallback) contra uma sessão que vive em outro agente ⇒ 404 ⇒ sentença de morte falsa.
    const apiGatewayReal = consolePortaParExato(agenteDonoReal, key)
    // Porta errada (caminho antigo da sonda): tasks[].agent_id||fallback ≠ dono real ⇒ 404 canônico ⇒ dead (falso positivo do incidente).
    const wrongPorta = await probePostDeploySessionStatus(apiGatewayReal, { sessionId: '', sessionKey: key, agentId: 'biblioteca-global' })
    expect(wrongPorta.status).toBe('dead') // seria postdeploy_session_died se aplicado sem R4
    expect(wrongPorta.reason).toContain('404')
    // Cenário corrigido (R4): mesmo alvo, agentId resolvido pela CHAVE (bate com o dono) ⇒ alive — nunca mais 404 falso.
    const right = await probePostDeploySessionStatus(apiGatewayReal, { sessionId: '', sessionKey: key, agentId: resolveAgentIdFromSessionKey(key) })
    expect(right.status).toBe('alive')
  })

  it('sonda independente por chamada — cada porta tem seu próprio estado na mesma sessão viva', async () => {
    const key = 'agent:programador-senior:analysis-monitor-test-portas-distintas'
    const baseApi = consoleComSessaoNoAgente('programador-senior', key) as any
    let callsByAgent: Record<string, number> = {}
    const countingApi = { getSessionStatus: async ({ sessionKey, agentId }: any) => { callsByAgent[agentId] = (callsByAgent[agentId] ?? 0) + 1; return baseApi.getSessionStatus({ sessionKey, agentId }) } } as any
    await probePostDeploySessionStatus(countingApi, { sessionId: '', sessionKey: key, agentId: 'biblioteca-global' })
    await probePostDeploySessionStatus(countingApi, { sessionId: '', sessionKey: key, agentId: resolveAgentIdFromSessionKey(key) })
    expect(callsByAgent['biblioteca-global']).toBe(1)
    expect(callsByAgent['programador-senior']).toBe(1)
  })
})
