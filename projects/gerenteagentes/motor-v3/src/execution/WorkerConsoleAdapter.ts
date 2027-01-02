import type { AnalystConsole, AnalystSession } from '../analysis/ConsoleAnalystRunner.js'
export { DEFERRED_LANE_BUSY_ERROR, LANE_BUSY_DEFERRED_MARKER, isDeferredByLaneError } from '../primitives/session-lane-busy-guard.js'
import { DEFERRED_LANE_BUSY_ERROR, isLaneBusySignal, LANE_BUSY_DEFERRED_MARKER } from '../primitives/session-lane-busy-guard.js'

export interface WorkerSessionMetadata {
  taskId?: string
  databaseTaskId?: number
  subtaskId?: number
  executionId?: string
  generation?: number
  baselineRunId?: number
  worktreePath?: string
  branchName?: string
  sessionKind?: 'dev' | 'monitor' | 'baseline_fix'
}

export interface WorkerConsoleAdapterHooks {
  onSessionCreated?: (session: AnalystSession, input: { model?: string; metadata: WorkerSessionMetadata }) => Promise<void>
}

/** Hook opcional de auditoria (mesma classe do evento `deferred_lane_busy` do
 * AnalysisSessionRecoveryReconciler): chamado melhor esforço quando um envio é
 * ADIADO por lane ocupada — sem fechar a sessão e sem registrar falha; quem
 * retomou reavalia level-triggered no próximo ciclo/wake.
 */
export interface WorkerLaneBusyDeferHookInput {
  sessionId: string | undefined
  sessionKey: string | undefined
  databaseTaskId?: number
  subtaskId?: number
  executionId?: string
  messageLength: number
}

export interface WorkerLaneBusyDeferHook {
  onDeferredInjection?: (input: WorkerLaneBusyDeferHookInput) => Promise<void> | void
}

/** Adapta o contrato tipado do analista ao contrato legado das primitivas do worker. */
export class WorkerConsoleAdapter {
  private readonly sessions = new Map<string, AnalystSession>()
  private readonly locallyOwned = new Set<string>()
  /** Metadados duráveis por sessão (vínculo task/subtask/exec) para auditoria
   * do adiamento por lane ocupada — alimentam `onDeferredInjection`. */
  private readonly sessionMetadata = new Map<string, WorkerSessionMetadata>()

  constructor(
    private readonly consoleApi: AnalystConsole,
    private readonly hooks: WorkerConsoleAdapterHooks & Partial<WorkerLaneBusyDeferHook> = {},
  ) {}

  async createSession(input: { key: string; agentId: string; model?: string; metadata?: WorkerSessionMetadata }): Promise<{ sessionId: string }> {
    const session = await this.consoleApi.createSession({
      key: input.key,
      agentId: input.agentId,
      ...(input.model ? { model: input.model } : {}),
      metadata: { ...(input.metadata ?? {}) },
    })
    this.sessions.set(session.sessionId, session)
    this.locallyOwned.add(session.sessionId)
    if (input.metadata) this.sessionMetadata.set(session.sessionId, input.metadata)
    await this.hooks.onSessionCreated?.(session, {
      ...(input.model ? { model: input.model } : {}),
      metadata: input.metadata ?? {},
    })
    return { sessionId: session.sessionId }
  }

  attachSession(session: AnalystSession): void {
    this.sessions.set(session.sessionId, session)
  }

  isLocallyOwned(sessionId: string): boolean {
    return this.locallyOwned.has(sessionId)
  }

  /** Entrega uma sessão longa ao reconciliador sem encerrá-la no Console. */
  releaseLocalOwnership(sessionId: string | undefined): void {
    if (sessionId) this.locallyOwned.delete(sessionId)
  }

  /**
   * Envia mensagem à sessão. Guard de lane ocupada (tarefa baseline-fix-sessao-
   * por-execucao-1, subtarefa 2; precedente 'deferred_lane_busy' do incidente
   * 1137): injetar no meio de um run ativo provoca EmbeddedAttemptSessionTakeoverError
   * e aborta o trabalho sadio (bloqueio 5373 mediu isso na correção de baseline).
   * Com `laneBusy === true` o envio é ADIADO — lança erro estruturado com marca
   * `[LANE_BUSY_DEFERRED]`, sem fechar a sessão e sem registrar falha; quem
   * retomou reavalia level-triggered no próximo ciclo/wake. Consulta de status
   * indisponível NÃO bloqueia o envio (fail-open histórico); só o sinal positivo
   * de lane ocupada adia.
   */
  /** Sessões já observadas em run ativo na última consulta bem-sucedida. */
  private readonly busySessions = new Set<string>()

  /** Marca/desmarca manualmente o sinal local de lane ocupada da sessão. */
  markLaneBusy(sessionId: string, busy: boolean): void {
    if (busy) this.busySessions.add(sessionId)
    else this.busySessions.delete(sessionId)
  }

  async sendMessage(input: { sessionId: string; message: string }): Promise<void> {
    const session = this.requireSession(input.sessionId)
    if (!(await this.isLaneBusy(session))) {
      await this.consoleApi.sendMessage({ session, message: input.message })
      return
    }
    try {
      const metadata = this.sessionMetadata.get(input.sessionId)
      await this.hooks.onDeferredInjection?.({
        sessionId: input.sessionId,
        sessionKey: session.sessionKey,
        ...(metadata ? {
          databaseTaskId: metadata.databaseTaskId,
          subtaskId: metadata.subtaskId,
          executionId: metadata.executionId,
        } : {}),
        messageLength: input.message.length,
      })
    } catch {
      // Auditoria best-effort — nunca derruba o caminho do adiamento.
    }
    throw new Error(`${DEFERRED_LANE_BUSY_ERROR} ${LANE_BUSY_DEFERRED_MARKER} sessionId=${input.sessionId}`)
  }

  /** true somente quando o Console confirma run ativo (`laneBusy === true`);
   * a última consulta bem-sucedida vale entre envios e a indisponibilidade de
   * status NÃO bloqueia o envio (fail-open histórico). */
  private async isLaneBusy(session: AnalystSession): Promise<boolean> {
    if (!this.consoleApi || typeof this.consoleApi.getSessionStatus !== 'function') return false
    try {
      const busy = isLaneBusySignal(await this.consoleApi.getSessionStatus(session))
      this.markLaneBusy(session.sessionId, busy)
      return busy
    } catch {
      // Status não consultável não prova lane ocupada — preserva o fluxo atual.
      return false
    }
  }

  async getSessionStatus(sessionId: string): Promise<{ isComplete: boolean; isFailed?: boolean; lastResponse?: string; error?: string }> {
    return this.consoleApi.getSessionStatus(this.requireSession(sessionId))
  }

  /**
   * Abort preventivo de uma sessão (tarefa task-p2-1440, subtarefa 1 — Desvio 4,
   * "Fantasmas B"): delega ao `consoleApi.abortSession` já declarado opcional no
   * contrato `AnalystConsole` e usado pelo DevelopmentSessionRecoveryReconciler.
   * Quando o console injetado NÃO implementa o método (ou a chamada falha),
   * devolve `{ aborted:false, error:'abort_unavailable' }` sem lançar — nunca
   * quebrar o fluxo do chamador por método ausente/indisponível. A busca da
   * sessão é tolerante (lookup local soft + stub mínimo) porque o chamador pode
   * portar um id fora deste adaptador (precedente PostDeployVerifier:
   * `abortSession?.({ sessionId:'', sessionKey, agentId })`).
   */
  abortSession = async (sessionId: string): Promise<{ aborted: boolean; error?: string }> => {
    if (!this.consoleApi || typeof this.consoleApi.abortSession !== 'function') {
      return { aborted: false, error: 'abort_unavailable' }
    }
    const known = this.sessions.get(sessionId)
    const target: AnalystSession = known ?? { sessionId, sessionKey: '', agentId: '' }
    try {
      const result = await this.consoleApi.abortSession(target)
      return {
        aborted: Boolean(result?.aborted),
        ...(result && typeof result.error === 'string' ? { error: result.error } : {}),
      }
    } catch (error) {
      // Abort não confirmado NUNCA derruba o caminho de supersede/handoff —
      // o consumidor decide handoff quando `aborted !== true`.
      return { aborted: false, error: error instanceof Error ? error.message : String(error ?? '') }
    }
  }

  private requireSession(sessionId: string): AnalystSession {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`Sessão ${sessionId} não encontrada no adaptador do worker`)
    return session
  }
}
