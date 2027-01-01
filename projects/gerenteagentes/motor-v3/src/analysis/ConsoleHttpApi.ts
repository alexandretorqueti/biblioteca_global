import { createHash } from 'node:crypto'
import type { AnalystConsole, AnalystSession } from './ConsoleAnalystRunner.js'
import {
  COMPACTION_PATTERN,
  RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT,
} from '../shared/failureSignature.js'

const DEFAULT_STALE_FAILED_GRACE_MS = 60_000

/** Silêncio mínimo do session row para tratar checkpoint de overflow como
 * parede física (zumbi 2026-12-19). Abaixo disso a sessão pode estar apenas
 * entre eventos de persistência de um run vivo. */
const STALE_WALL_SILENCE_MS = 10 * 60_000

/**
 * Observador de atividade usado pelo guardrail anti-releitura (ReadLoopGuard).
 * Estrutural de propósito: este arquivo não importa o módulo de execução para
 * evitar ciclo analysis↔execution; quem adapta é o start.ts.
 */
export interface ConsoleHistoryActivityObserver {
  onHistory(session: AnalystSession, messages: readonly unknown[]): void
}

// `timeout` do Console é parada recuperável do run (timeout de execução do
// Gateway), não falha terminal: a sessão preserva histórico, worktree e
// contexto, e o caminho correto é o protocolo de continuação na MESMA sessão.
// Como falha terminal, cada timeout queimava uma tentativa e abria sessão nova
// descartando o progresso (incidente task-p2-1067/subtarefa 1603, 2026-11-25).
const stoppedWithoutAnswer = new Set(['timeout'])

// Status não-terminais emitidos pelo passthrough de `sessions.describe` do
// Gateway (bloqueio 5499 / tarefa 1501): nesse endpoint o run ativo vem como
// `status: 'running'` sem `hasActiveRun` e sem `endedAt` (somente o list injeta
// `hasActiveRun`). Sem inferir `laneBusy`, o reconciliador injeta [RECOVERY]
// em cima do run vivo e provoca EmbeddedAttemptSessionTakeoverError.
const ACTIVE_RUN_STATUSES = new Set(['running', 'active', 'processing', 'in_progress'])

export class ConsoleHttpApi implements AnalystConsole {
  private readonly pendingResponses = new Map<string, { messageIds: Set<string>; sentAt: number }>()

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly activityObserver?: ConsoleHistoryActivityObserver,
  ) {}

  async createSession(input: { key: string; agentId: string; model?: string; metadata: Record<string, unknown> }): Promise<AnalystSession> {
    const response = await this.request<{ sessionId?: string; id?: string; key?: string }>('/api/sessions', {
      // O contrato público do Console é estrito e não aceita metadados livres.
      // O contexto de correlação permanece no session key estável e no prompt.
      method: 'POST', body: { agentId: input.agentId, key: input.key, label: input.key, ...(input.model ? { model: input.model } : {}) },
    })
    const sessionId = response.sessionId ?? response.id
    if (!sessionId) throw new Error('Console não retornou sessionId')
    return { sessionId, sessionKey: response.key ?? input.key, agentId: input.agentId }
  }

  async sendMessage(input: { session: AnalystSession; message: string }): Promise<void> {
    // O endpoint de status pode continuar como `idle`/`hasActiveRun=false`
    // entre duas mensagens. Capture o histórico anterior para que a próxima
    // consulta não devolva a resposta antiga (por exemplo, o ACK do contexto)
    // como se fosse a resposta deste envio.
    const before = await this.history(input.session)
    const sentAt = Date.now()
    await this.request('/api/chat/send', { method: 'POST', body: { sessionKey: input.session.sessionKey, agentId: input.session.agentId, sessionId: input.session.sessionId, message: input.message } })
    this.pendingResponses.set(this.sessionKey(input.session), {
      messageIds: new Set((before.messages ?? []).filter(message => message.id).map(message => String(message.id))),
      sentAt,
    })
  }

  async getSessionStatus(session: AnalystSession): Promise<import('./ConsoleAnalystRunner.js').ConsoleSessionStatus> {
    const status = await this.request<{ status?: string; state?: string; hasActiveRun?: boolean; endedAt?: unknown; abortedLastRun?: unknown; errorMessage?: string; message?: string; errorCode?: string; error?: unknown; failure?: unknown; details?: unknown }>('/api/sessions/describe', {
      method: 'GET', query: { key: session.sessionKey, agentId: session.agentId },
    })
    const terminalFailure = new Set(['failed', 'error', 'cancelled', 'canceled'])
    const lowerStatus = String(status.status ?? '').toLowerCase()
    const lowerState = String(status.state ?? '').toLowerCase()
    const stopped = stoppedWithoutAnswer.has(lowerStatus) || stoppedWithoutAnswer.has(lowerState)
    const failed = terminalFailure.has(lowerStatus) || terminalFailure.has(lowerState)
    // Sinal de lane ocupada (incidente 1137): o describe já expõe `hasActiveRun`
    // e a informação era descartada. Consumidores de retomada usam `laneBusy`
    // para adiar o retry em vez de injetar mensagem no meio do run ativo — o
    // que provocava EmbeddedAttemptSessionTakeoverError em agente congestionado.
    const laneSignal = status.hasActiveRun === true ? { laneBusy: true } : {}
    const describeShowsActiveRun = status.hasActiveRun !== false
      && status.endedAt === undefined
      && (ACTIVE_RUN_STATUSES.has(lowerStatus) || ACTIVE_RUN_STATUSES.has(lowerState))
    const raw = status as unknown as Record<string, unknown>
    const complete = !failed && (stopped || status.status === 'done' || status.status === 'idle' || status.state === 'done' || status.state === 'idle' || status.hasActiveRun === false || status.endedAt !== undefined)
    if (!complete && !failed) {
      const history = await this.history(session)
      // Run ativo vence qualquer nota/checkpoint obsoleto: enquanto o Gateway
      // confirma execução em andamento (`hasActiveRun === true`), não expor
      // `lastRunError` velho que faria o reconciliador retomar/matar sessão viva
      // (bloqueio 5441, 2026-12-30).
      if (status.hasActiveRun === true) {
        return {
          isComplete: false,
          activity: this.activity(history.messages ?? []),
          laneBusy: true,
        }
      }
      // Incidente zumbi DEV 2026-12-19: o run pode morrer no precheck de
      // contexto do Gateway (route=compact_only / source=promptError) sem
      // persistir mensagem terminal — describe fica "running" e este caminho
      // retornava apenas `activity`, fazendo o reconciliador tratar como
      // progresso a cada ciclo (resetNoProgress eterno). Classifica as notas
      // de erro disponíveis com o padrão canônico e expõe como `lastRunError`
      // para o consumidor rotear budget-resume em vez de loop cego.
      // O describe do Gateway não traz errorMessage para esse caso: a
      // evidência vive em `latestCompactionCheckpoint.reason='overflow-retry'`
      // combinado com silêncio do session row (sessão que seguiu trabalhando
      // atualiza `updatedAt`; zumbi congelou na hora da parede).
      const checkpointWall = this.overflowCheckpointWallEvidence(raw, this.pendingResponses.get(this.sessionKey(session)))
      const wallEvidence = [status.errorMessage, status.message, checkpointWall].filter(Boolean).map(String).join(' ')
      if (COMPACTION_PATTERN.test(wallEvidence)) {
        return {
          isComplete: false,
          activity: this.activity(history.messages ?? []),
          lastRunError: wallEvidence.slice(0, 500),
          ...laneSignal,
        }
      }
      // Passthrough de `sessions.describe` do Gateway (bloqueio 5499 / tarefa
      // 1501) expõe `status: 'running'` sem `hasActiveRun` e sem `endedAt`.
      // Inferimos `laneBusy: true` somente aqui (após o detector de zumbi de
      // overflow acima, preservando o caso 2286 / 2026-12-19).
      return {
        isComplete: false,
        activity: this.activity(history.messages ?? []),
        ...(describeShowsActiveRun ? { laneBusy: true } : laneSignal),
      }
    }
    const history = await this.history(session)
    const marker = this.pendingResponses.get(this.sessionKey(session))
    const messages = history.messages ?? []
    const assistant = [...messages].reverse().find(message =>
      message.role === 'assistant' && this.isResponseAfter(message, marker) && this.isFinalAssistant(message),
    ) as
      | { id?: unknown; role: string; content: unknown; errorCode?: unknown; errorType?: unknown; errorMessage?: unknown; stopReason?: unknown }
      | undefined
    if (failed) {
      // Run ativo vence o flag terminal: o describe pode expor `failed`
      // obsoleto enquanto a nova execução já está em andamento.
      if (status.hasActiveRun === true) return { isComplete: false, activity: this.activity(messages), laneBusy: true }
      // Procedência da falha (incidente task-p2-1060): `endedAt` do run failed
      // posterior ao envio prova que quem falhou foi o run ATUAL — a supressão
      // de falha obsoleta não se aplica e o motor não pode esperar até o
      // timeout completo. Sem `endedAt`, mantém-se a heurística de atividade/
      // tolerância abaixo.
      const failedRunEndedAtMs = this.timestampMs(status.endedAt)
      const failureFromCurrentRun = marker !== undefined && failedRunEndedAtMs !== undefined && failedRunEndedAtMs >= marker.sentAt
      // Corrida de status obsoleto (incidente task-p2-981/subtarefa 1336):
      // entre o envio da nova mensagem e o início do novo run, o describe pode
      // continuar expondo o `failed` terminal do run ANTERIOR. Sem atividade do
      // agente depois do marcador, a falha é obsoleta e não pode consumir a
      // tentativa — o mesmo tratamento já dado a `done`/`idle` obsoletos. O
      // timeout do waitForCompletion continua sendo a rede de proteção para o
      // caso de o novo run nunca começar.
      if (marker && !failureFromCurrentRun) {
        const hasAgentActivityAfterSend = messages.some(message =>
          message.role !== 'user' && this.isResponseAfter(message, marker),
        )
        const withinStaleFailedGrace = Date.now() - marker.sentAt <= this.staleFailedGraceMs()
        // O describe pode continuar expondo a falha do run anterior durante
        // uma janela curta após o envio. Depois dela, sem atividade nova do
        // agente, a falha terminal é real e precisa ser consumida; caso
        // contrário o marker ficaria retido indefinidamente.
        if (hasAgentActivityAfterSend || withinStaleFailedGrace) return { isComplete: false, ...laneSignal }
      }
      // Falha terminal do run atual que AINDA produziu resposta final utilizável
      // (incidente task-p2-1060: stopReason=length — JSON do analista truncado
      // no limite de saída): recupera o conteúdo e deixa o parser decidir. Se
      // estiver inutilizável, o fluxo de correção pede o reenvio na mesma
      // sessão, em vez de queimar todo o tempo até o timeout do waitForResult.
      if (failureFromCurrentRun && assistant && !this.isErrorAssistant(assistant)) {
        this.pendingResponses.delete(this.sessionKey(session))
        return {
          isComplete: true,
          lastResponse: await this.resolveFullContent(session, assistant),
          // Paredes anômalas de saída são fato estruturado do provedor; 'stop'/
          // 'toolUse' são normativos e não interessam ao consumidor (subtarefa 2134).
          ...(assistant.stopReason === 'length' ? { finishReason: 'length' as const } : {}),
        }
      }
      // O Console por vezes expõe apenas status=failed. O histórico pode trazer
      // o detalhe do provedor ou apenas uma falha genérica com stopReason=error.
      const detail = this.failureText(status.error) ?? this.failureText(status.failure) ?? this.failureText(status.details)
      // Fantasma A / desvio 1+2 da tarefa task-p2-1439: a evidência EXPLÍCITA de
      // erro é calculada ANTES de qualquer fallback sintético — e sem ele, nunca.
      // Antes deste reordenamento o bloco caía em `SESSION_FAILED:${content}`
      // sempre que `stopReason='error'`, tornando specificError truthy por
      // construção e matando o resgate isInterruptedWithoutAnswer abaixo (não
      // era edge case). Ordem agora: primeiro a evidência real do provedor;
      // só na ausência dela um run terminado com saída parcial vira parede
      // nomeada (`run_interrupted_with_partial_output`), preservada no estado
      // completo para quem rotula/classifica conhecer o mesmo valor
      // (precedente c6e66bd7/subtarefa 2134; token já reconhecido pelo
      // RUN_TERMINATION_EVIDENCE/BUDGET_SIGNATURES em failureSignature.ts).
      const providerEvidence = this.stringValue(assistant?.errorMessage)
        ?? this.stringValue(assistant?.errorCode)
        ?? this.stringValue(assistant?.errorType)
        ?? this.stringValue(status.errorCode)
        ?? this.stringValue(status.errorMessage)
        ?? this.stringValue(status.message)
        ?? detail
      // Parada recuperável por interrupção do run (incidente s1635/tarefa 1138,
      // 2026-11-28): restart forçado do Gateway aborta o run ativo no meio do
      // trabalho — o describe expõe `abortedLastRun` — e turno que estoura o
      // budget de saída (stopReason=length com reasoning consumindo todos os
      // tokens) não deixa erro específico em lugar nenhum: a mensagem vazia não
      // aparece no histórico e o describe não expõe stopReason. Nos dois casos
      // a sessão preserva histórico, worktree e contexto; o caminho correto é o
      // protocolo de continuação na MESMA sessão (mesmo tratamento do `timeout`
      // recuperável, incidente task-p2-1067), sem consumir tentativa da cadeia.
      // O teto de nudges do chamador (maxNoAnswerNudges) limita o ciclo.
      if (!providerEvidence && this.isInterruptedWithoutAnswer(status.abortedLastRun, marker, failureFromCurrentRun, messages)) {
        this.pendingResponses.delete(this.sessionKey(session))
        // Saída parcial preservada como evidência estruturada do próprio run:
        // o consumidor classifica via classifyFailureSignature e roteia a
        // continuação na MESMA sessão (o teto de nudges maxNoAnswerNudges do
        // chamador limita o ciclo; sem este token o caso viraria 'unknown').
        return { isComplete: true, lastRunError: RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT }
      }
      // Sem erro explícito de provedor E stopReason='error': falha genérica com
      // texto parcial — devolve como parada recuperável com a assinatura de
      // parede canônica em vez de sintetizar `SESSION_FAILED:`. O conteúdo é
      // preservado no estado completo para auditoria/classificação.
      if (!providerEvidence && assistant?.stopReason === 'error') {
        this.pendingResponses.delete(this.sessionKey(session))
        return { isComplete: true, lastRunError: `${RUN_INTERRUPTED_WITH_PARTIAL_OUTPUT}: ${this.stringValue(assistant.content) ?? 'falha antes de produzir resposta'}` }
      }
      const error = providerEvidence
        ?? `Sessão do Console terminou com status ${String(status.status ?? status.state ?? 'failed')}`
      this.pendingResponses.delete(this.sessionKey(session))
      return { isComplete: false, isFailed: true, error: error.slice(0, 800) }
    }
    // `timeout` com run ativo é flag de ciclo anterior: enquanto uma execução
    // nova está em andamento, não se declara conclusão (mesma regra de `failed`).
    if (stopped && status.hasActiveRun === true) return { isComplete: false, activity: this.activity(messages), laneBusy: true }
    // Em idle o Console pode estar entre o envio e a criação da resposta. Já
    // um estado terminal (`done`/`endedAt`) sem assistente final significa que
    // o agente parou após ferramenta: o reconciliador precisa vê-lo como
    // concluído para solicitar ::DONE:: na mesma sessão.
    if (!assistant) {
      // Logo após /api/chat/send, /sessions/describe ainda pode refletir o
      // `done` da execução anterior. Enquanto não houver nenhuma atividade
      // nova do agente depois do marcador, esse estado é obsoleto e não pode
      // disparar fallback para outro modelo.
      const hasAgentActivityAfterSend = messages.some(message =>
        message.role !== 'user' && this.isResponseAfter(message, marker),
      )
      if (marker && !hasAgentActivityAfterSend) return { isComplete: false, ...laneSignal }
      const terminalCompleted = stopped || status.status === 'done' || status.state === 'done' || status.endedAt !== undefined
      // Ramo irmão do detector de parede (task 1328 / subtarefa 2292): o
      // Gateway esgota o context-overflow-recovery e o describe passa a expor
      // o terminal (done/endedAt) do run morto SEM assistant final. Sem esta
      // evidência o WorkerLauncher esperava ::DONE:: até o timeout de 80min da
      // tentativa, renovando o lease (painel "em desenvolvimento" fantasma).
      // Mesmo formato canônico do ramo não-terminal para o reconciliador
      // rotear budget-resume na MESMA sessão em ~10min.
      if (terminalCompleted && status.hasActiveRun !== true) {
        const checkpointWall = this.overflowCheckpointWallEvidence(raw, marker)
        const wallEvidence = [status.errorMessage, status.message, status.errorCode, checkpointWall].filter(Boolean).map(String).join(' ')
        if (checkpointWall && COMPACTION_PATTERN.test(wallEvidence)) {
          return {
            isComplete: false,
            activity: this.activity(messages),
            lastRunError: wallEvidence.slice(0, 500),
            ...laneSignal,
          }
        }
      }
      // Parede de tempo com sessão viva (subtarefa 2134, 2026-12-12): o
      // describe expõe `errorMessage`/`message` do run abortado (ex.:
      // 'request timed out') e o caminho completo sem assistente descartava
      // essa evidência, forçando o reconciliador a tratar tudo como
      // violação de protocolo.
      const runNote = this.stringValue(status.errorMessage) ?? this.stringValue(status.message) ?? this.stringValue(status.errorCode)
      return terminalCompleted
        ? { isComplete: true, ...(runNote ? { lastRunError: runNote.slice(0, 400) } : {}) }
        : { isComplete: false, ...laneSignal }
    }
    this.pendingResponses.delete(this.sessionKey(session))
    return {
      isComplete: true,
      lastResponse: await this.resolveFullContent(session, assistant),
      ...(assistant.stopReason === 'length' ? { finishReason: 'length' as const } : {}),
    }
  }

  /**
   * O Gateway trunca o texto do histórico em 8.000 caracteres (sufixo
   * `...(truncated)...`) e o endpoint de histórico do Console não encaminha
   * `maxChars`. Respostas finais longas (ex.: JSON do analista) chegariam
   * cortadas e falhariam no parser (incidente task-p2-984). O endpoint
   * `/api/chat/message` aceita `maxChars` e devolve a mensagem integral pelo
   * id canônico persistido no histórico.
   */
  private async resolveFullContent(session: AnalystSession, assistant: { id?: unknown; content: unknown }): Promise<string> {
    let lastResponse = String(assistant.content)
    if (this.isHistoryTruncated(lastResponse)) {
      const messageId = typeof assistant.id === 'string' || typeof assistant.id === 'number' ? String(assistant.id) : undefined
      const full = messageId ? await this.fetchFullMessageContent(session, messageId) : undefined
      if (full !== undefined) lastResponse = full
    }
    return lastResponse
  }

  /**
   * Falha terminal SEM erro específico em que há evidência de interrupção do
   * run (não de falha do modelo):
   * - `abortedLastRun === true`: o ÚLTIMO run foi abortado (restart do Gateway
   *   ou abort manual). Sinal direto do describe; vale mesmo sem marcador
   *   (sessão anexada por reconciliador pós-restart).
   * - Houve atividade do agente depois do envio, mas nenhuma resposta final:
   *   o turno foi cortado no meio (ex.: budget de saída estourado pelo
   *   reasoning — `stopReason=length` com conteúdo vazio, invisível no
   *   histórico público). Exige procedência do run atual (`endedAt >= sentAt`)
   *   para não mascarar falha obsoleta.
   * A recuperação (continuação na mesma sessão) é limitada pelo teto de nudges
   * do chamador, então mesmo uma classificação equivocada tem custo limitado.
   */
  private isInterruptedWithoutAnswer(
    abortedLastRun: unknown,
    marker: { messageIds: Set<string>; sentAt: number } | undefined,
    failureFromCurrentRun: boolean,
    messages: ConsoleHistoryMessage[],
  ): boolean {
    if (abortedLastRun === true) return marker === undefined || failureFromCurrentRun
    if (!marker || !failureFromCurrentRun) return false
    return messages.some(message => message.role !== 'user' && this.isResponseAfter(message, marker))
  }

  /** Mensagens de erro do provedor não são respostas utilizáveis para recuperação. */
  private isErrorAssistant(message: { errorCode?: unknown; errorType?: unknown; errorMessage?: unknown; stopReason?: unknown }): boolean {
    return String(message.stopReason ?? '') === 'error'
      || this.stringValue(message.errorMessage) !== undefined
      || this.stringValue(message.errorCode) !== undefined
      || this.stringValue(message.errorType) !== undefined
  }

  /** Converte `endedAt` numérico (ms) ou ISO em epoch-ms; ausência vira undefined. */
  private timestampMs(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
    return undefined
  }

  /** Detecta o sufixo de truncamento aplicado pelo Gateway no histórico. */
  private isHistoryTruncated(content: string): boolean {
    return content.includes('...(truncated)...')
  }

  /**
   * Evidência de parede de contexto do Gateway, compartilhada entre o ramo
   * não-terminal (zumbi 2026-12-19) e o ramo terminal-sem-resposta
   * (task 1328 / subtarefa 2292): `latestCompactionCheckpoint` com reason de
   * overflow combinado com silêncio do session row (`updatedAt`). O checkpoint
   * precisa pertencer ao run atual — `createdAt` anterior ao envio do marcador
   * é parede de execução anterior e não pode classificar sessão viva.
   */
  private overflowCheckpointWallEvidence(
    status: Record<string, unknown>,
    marker: { messageIds: Set<string>; sentAt: number } | undefined,
  ): string {
    const checkpoint = status.latestCompactionCheckpoint as { reason?: string; createdAt?: number } | undefined
    if (!checkpoint || !/overflow/i.test(String(checkpoint.reason ?? ''))) return ''
    const checkpointAt = Number(checkpoint.createdAt ?? 0)
    if (marker && Number.isFinite(checkpointAt) && checkpointAt > 0 && checkpointAt < marker.sentAt) return ''
    const lastTouched = Number(status.updatedAt ?? status.startedAt ?? 0)
    const silentMs = lastTouched > 0 ? Date.now() - lastTouched : Number.POSITIVE_INFINITY
    if (silentMs <= STALE_WALL_SILENCE_MS) return ''
    return `context overflow: compaction checkpoint reason=${checkpoint.reason} silencio=${Math.round(silentMs / 60_000)}min`
  }

  /**
   * Recupera o conteúdo integral de uma mensagem pelo id canônico do Gateway.
   * Falhas são degradadas para `undefined`: o chamador mantém o texto truncado
   * e o fluxo existente de correção/fallback continua responsável por tratar.
   */
  private async fetchFullMessageContent(session: AnalystSession, messageId: string): Promise<string | undefined> {
    try {
      const result = await this.request<{ ok?: boolean; message?: { content?: unknown }; unavailableReason?: unknown }>('/api/chat/message', {
        method: 'GET',
        query: { sessionKey: session.sessionKey, agentId: session.agentId, messageId, maxChars: 500_000 },
      })
      const content = result.message?.content
      if (result.ok !== true || typeof content !== 'string' || content.trim().length === 0) return undefined
      // Se nem o message.get devolver o texto completo (>500k), mantém o original.
      return this.isHistoryTruncated(content) ? undefined : content
    } catch {
      return undefined
    }
  }

  private async history(session: AnalystSession): Promise<{ messages?: ConsoleHistoryMessage[] }> {
    const response = await this.request<{ messages?: ConsoleHistoryMessage[] }>('/api/chat/history', {
      method: 'GET', query: { sessionKey: session.sessionKey, agentId: session.agentId, limit: 100 },
    })
    // Rede de proteção do guardrail anti-releitura: se o SSE caiu, a contagem
    // continua via polling. Falha do observador jamais pode derrubar o poll.
    if (this.activityObserver) {
      try { this.activityObserver.onHistory(session, response.messages ?? []) } catch { /* observador é best-effort */ }
    }
    return response
  }

  private sessionKey(session: AnalystSession): string {
    return `${session.agentId}:${session.sessionKey}:${session.sessionId}`
  }

  private staleFailedGraceMs(): number {
    const configured = Number(process.env.MOTOR_CONSOLE_STALE_FAILED_GRACE_MS)
    return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_STALE_FAILED_GRACE_MS
  }

  private isResponseAfter(message: ConsoleHistoryMessage, marker?: { messageIds: Set<string>; sentAt: number }): boolean {
    if (!marker) return true
    if (message.id && marker.messageIds.has(String(message.id))) return false
    if (message.id) return true
    if (message.createdAt == null) return false
    const occurredAt = typeof message.createdAt === 'number' ? message.createdAt : Date.parse(String(message.createdAt))
    return Number.isFinite(occurredAt) && occurredAt >= marker.sentAt
  }

  private isFinalAssistant(message: ConsoleHistoryMessage): boolean {
    if (/^(?:toolUse|tool_use)$/i.test(String(message.stopReason ?? ''))) return false
    return typeof message.content === 'string' && message.content.trim().length > 0
  }

  /** Indício conservador de loop: a mesma chamada de ferramenta repetida no fim do histórico. */
  private activity(messages: ConsoleHistoryMessage[]): { fingerprint?: string; repeatedToolCalls: number } {
    // O Console persiste a chamada efetiva como role=tool/toolName. Mensagens
    // assistant com stopReason=toolUse contêm apenas a narração do modelo e
    // variam entre iterações, portanto não representam a ação a comparar.
    const explicitToolCalls = messages.filter(message => message.role === 'tool' && message.toolName)
    const candidates = explicitToolCalls.length > 0
      ? explicitToolCalls
      : messages.filter(message => /tool(?:use|_use)?/i.test(String(message.stopReason ?? '')))
    const actions = candidates
      .map(message => this.actionFingerprint(message))
      .filter((value): value is string => Boolean(value))
    const fingerprint = actions.at(-1)
    if (!fingerprint) return { repeatedToolCalls: 0 }
    let repeatedToolCalls = 0
    for (let index = actions.length - 1; index >= 0 && actions[index] === fingerprint; index--) repeatedToolCalls++
    return { fingerprint, repeatedToolCalls }
  }

  private actionFingerprint(message: ConsoleHistoryMessage): string | undefined {
    const raw = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
    if (!raw) return undefined
    const normalized = raw.replace(/\b\d{3,}\b/g, '#').replace(/[a-f0-9]{16,}/gi, '#').replace(/\s+/g, ' ').trim()
    return createHash('sha256').update(normalized).digest('hex').slice(0, 24)
  }

  private stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }

  private failureText(value: unknown): string | undefined {
    if (!value || typeof value !== 'object') return undefined
    const detail = value as { message?: unknown; error?: unknown; code?: unknown }
    return this.stringValue(detail.message) ?? this.stringValue(detail.error) ?? this.stringValue(detail.code)
  }

  /**
   * Arquiva e apaga o transcript da sessão no Console (best-effort). Falha não
   * derruba o chamador — o sanitize-session prossegue mesmo sem arquivamento
   * remoto.
   *
   * 2026-11-29 (bloqueio 3587): o Console NÃO expõe POST /api/sessions/archive
   * — a rota inexistente devolvia 404 engolido pelo catch e o sanitize nunca
   * arquivava sessão alguma; sessões DEV contaminadas (auto-compaction
   * irrecuperável) eram reutilizadas no re-dispatch e morriam em segundos
   * (família b3581/b3582/b3586/b3587). A rota real é DELETE /api/sessions
   * com body `{key}` (DeleteSessionRequestSchema), que arquiva a linha,
   * move o transcript para `.deleted.<ts>` e libera a key para sessão nova.
   */
  async archiveSession(sessionKey: string): Promise<{ archived: boolean; error?: string }> {
    try {
      const response = await this.request<{ ok?: boolean; deleted?: boolean }>('/api/sessions', {
        method: 'DELETE',
        body: { key: sessionKey },
      })
      return { archived: response.deleted === true || response.ok === true }
    } catch (error) {
      return { archived: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Interrompe o run ativo antes de permitir nova execução da subtarefa.
   * `options.reason` fica registrada no motor (diagnóstico de requeue/bloqueio):
   * o schema do Console para /api/chat/abort é strict (sessionKey/agentId/runId)
   * e rejeitaria um campo extra no corpo. */
  async abortSession(session: AnalystSession, options?: { reason?: string }): Promise<{ aborted: boolean; error?: string }> {
    if (options?.reason) {
      console.log(`[ConsoleHttpApi] Abort solicitado (motivo no motor: ${options.reason}) para ${session.sessionKey}`)
    }
    try {
      const result = await this.request<{ aborted?: boolean; ok?: boolean }>('/api/chat/abort', {
        method: 'POST', body: { sessionKey: session.sessionKey, agentId: session.agentId },
      })
      return { aborted: result.aborted === true }
    } catch (error) {
      return { aborted: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Lista todos os agentes configurados no OpenClaw, incluindo seus workspaces. */
  async listAgents(): Promise<Array<{ id: string; workspace?: string }>> {
    try {
      const result = await this.request<{ agents?: Array<{ id: string; workspace?: string }> }>('/api/agents', {
        method: 'GET',
      })
      return result.agents ?? []
    } catch (error) {
      console.warn('[ConsoleHttpApi] Erro ao listar agentes:', error)
      return []
    }
  }

  private async request<T = unknown>(path: string, options: { method: 'GET' | 'POST' | 'DELETE'; body?: Record<string, unknown>; query?: Record<string, string | number> }): Promise<T> {
    const url = new URL(path, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`)
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value))
    const response = await fetch(url, {
      method: options.method,
      headers: { accept: 'application/json', authorization: `Bearer ${this.token}`, ...(options.body ? { 'content-type': 'application/json' } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    })
    const body = await response.text()
    if (!response.ok) throw new Error(`Console HTTP ${response.status}: ${body.slice(0, 300)}`)
    return body ? JSON.parse(body) as T : {} as T
  }
}

type ConsoleHistoryMessage = {
  id?: string
  role: string
  content: unknown
  createdAt?: number | string
  errorCode?: unknown
  errorType?: unknown
  errorMessage?: unknown
  stopReason?: unknown
  toolName?: unknown
}
