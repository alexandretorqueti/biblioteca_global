// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createPostDeploySessionProbe, type PostDeploySessionDescribeStatus } from '../src/shared/postDeploySessionProbe.js'

/**
 * R1 (tarefa hardening verificacao-pos-deploy: "parede física não é morte —
 * esperar sessão ativa e evoluindo"): a sonda canônica passa a reportar
 * COMPARAÇÃO DE PROGRESSO entre sondagens sucessivas da MESMA sessão
 * (chave sessionKey+agentId). Quem decide por `progressedSinceLastProbe`
 * (extensão de deadline em parede de timeout no PostDeployVerifier) só pode
 * tratar a sessão como "viva E evoluindo" quando há sinal de run ativo AGORA e
 * o sinal difere da última observação (ou não há baseline — a própria vivência
 * observada no ponto de decisão é a evidência nova).
 */

const target = { sessionId: '', sessionKey: 'agent:programador-senior:analysis-monitor-b1', agentId: 'programador-senior' }

function consoleWith(statuses: PostDeploySessionDescribeStatus[]) {
  let i = 0
  return {
    getSessionStatus: async () => {
      const s = statuses[Math.min(i, statuses.length - 1)]
      i += 1
      return s
    },
  }
}

const alive1 = { isComplete: false, laneBusy: true, activity: { fingerprint: 'fp-1', repeatedToolCalls: 0 } } as PostDeploySessionDescribeStatus
const alive1Again = { isComplete: false, laneBusy: true, activity: { fingerprint: 'fp-1', repeatedToolCalls: 0 } } as PostDeploySessionDescribeStatus
const alive2 = { isComplete: false, laneBusy: true, activity: { fingerprint: 'fp-2', repeatedToolCalls: 0 } } as PostDeploySessionDescribeStatus
const aliveToolCalls = { isComplete: false, laneBusy: true, activity: { fingerprint: 'fp-1', repeatedToolCalls: 5 } } as PostDeploySessionDescribeStatus

describe('sonda pós-deploy — sinal de progresso vs última sondagem (R1)', () => {
  it('primeira sondagem alive (sem baseline) ⇒ progressedSinceLastProbe=true + progressSignal exposto', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([alive1]) })
    const result = await probe.probe(target)
    expect(result.status).toBe('alive')
    expect(result.progressSignal).toBe('fp-1|r0')
    expect(result.progressedSinceLastProbe).toBe(true)
  })

  it('mesmo fingerprint na sondagem seguinte ⇒ alive MAS progressedSinceLastProbe=false (viva sem progresso observável)', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([alive1, alive1Again]) })
    await probe.probe(target)
    const second = await probe.probe(target)
    expect(second.status).toBe('alive')
    expect(second.progressedSinceLastProbe).toBe(false)
  })

  it('fingerprint NOVO ⇒ progressedSinceLastProbe=true (progresso observado)', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([alive1, alive2]) })
    await probe.probe(target)
    const second = await probe.probe(target)
    expect(second.status).toBe('alive')
    expect(second.progressSignal).toBe('fp-2|r0')
    expect(second.progressedSinceLastProbe).toBe(true)
  })

  it('repeatedToolCalls mudou (mesmo fingerprint) ⇒ progresso também', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([alive1, aliveToolCalls]) })
    await probe.probe(target)
    const second = await probe.probe(target)
    expect(second.progressSignal).toBe('fp-1|r5')
    expect(second.progressedSinceLastProbe).toBe(true)
  })

  it('baseline é atualizada em TODA sondagem bem-sucedida (não só alive): done zera o sinal e alive seguinte volta a ser progresso', async () => {
    const done = { isComplete: true, lastResponse: 'VEREDITO: CONSISTENTE' } as PostDeploySessionDescribeStatus
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([alive1, done, alive1Again]) })
    await probe.probe(target)
    const second = await probe.probe(target)
    expect(second.status).toBe('done')
    expect(second.progressSignal).toBe(null)
    expect(second.progressedSinceLastProbe).toBe(false)
    // terceira sondagem: alive de novo — a baseline passou por 'done' (sinal
    // null), logo o run ativo atual é progresso vs a última observação.
    const third = await probe.probe(target)
    expect(third.status).toBe('alive')
    expect(third.progressedSinceLastProbe).toBe(true)
  })

  it('laneBusy SEM activity comparável ⇒ sinal null; primeira vez progresso, repetição idêntica não é progresso', async () => {
    const laneOnly = { isComplete: false, laneBusy: true } as PostDeploySessionDescribeStatus
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([laneOnly]) })
    const first = await probe.probe(target)
    expect(first.status).toBe('alive')
    expect(first.progressSignal).toBe(null)
    expect(first.progressedSinceLastProbe).toBe(true) // sem baseline: vivência é a evidência
    const second = await probe.probe(target)
    expect(second.progressedSinceLastProbe).toBe(false) // mesmo estado, nada novo
  })

  it('estados por sessão são independentes (chave sessionKey+agentId) — outra sessão não herda baseline', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([alive1, alive1Again]) })
    await probe.probe(target)
    const other = await probe.probe({ sessionId: '', sessionKey: 'agent:outro:analysis-monitor-x', agentId: 'outro' })
    expect(other.progressedSinceLastProbe).toBe(true) // primeira observação DAQUELA sessão
  })

  it('forget() apaga a baseline — próxima sondagem volta a ser "sem baseline" (progresso=true)', async () => {
    const probe = createPostDeploySessionProbe({ consoleApi: consoleWith([alive1, alive1Again]) })
    await probe.probe(target)
    probe.forget(target.sessionKey, target.agentId)
    const after = await probe.probe(target)
    expect(after.progressedSinceLastProbe).toBe(true)
  })

  it('erro transitório/404 não expõem progresso (campos ausentes) — caller não pode ler progresso de quem não sondou', async () => {
    const dead = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { throw new Error('Console HTTP 404: Session not found') } } })
    const deadResult = await dead.probe(target)
    expect(deadResult.status).toBe('dead')
    expect(deadResult.progressedSinceLastProbe).toBeUndefined()
    const transient = createPostDeploySessionProbe({ consoleApi: { getSessionStatus: async () => { throw new Error('ECONNRESET socket hang up') } } })
    const transientResult = await transient.probe(target)
    expect(transientResult.status).toBe('unknown')
    expect(transientResult.progressedSinceLastProbe).toBeUndefined()
  })
})
