/**
 * ReadLoopGuard — guardrail anti-releitura do runner de tarefas (Motor v3).
 *
 * Conta, por run de execução DEV, as chamadas de ferramenta `read` por path
 * normalizado e as chamadas IDÊNTICAS consecutivas (mesma ferramenta + args
 * normalizados, incluindo `bash`). Ao cruzar os limiares:
 *
 * - 6ª leitura do mesmo path  → abort com reason='re_read_loop'
 * - 5 chamadas idênticas seguidas → abort com reason='tool_loop'
 *
 * O abort é feito via Console (`/api/chat/abort`) e NÃO conta como falha de
 * modelo: o WorkerLauncher devolve o sinal ao SubtaskExecutionConsumer, que
 * requeue a subtarefa sem consumir tentativa (cap de 2 requeues consecutivos
 * por path — depois disso bloqueio com diagnóstico).
 *
 * ⚠️ NUNCA injeta mensagens na sessão com run ativo (decisão explícita do
 * Alexandre — incidente 1137: lane ocupada causa
 * EmbeddedAttemptSessionTakeoverError). Repetição de thinking gera apenas
 * alerta no log.
 *
 * Fontes de contagem:
 * 1. SSE do Console (`GET /api/events`, eventos `activity` com phase start/
 *    result) — fonte primária em tempo real (ConsoleActivityStream).
 * 2. Polling existente de `/api/chat/history` em ConsoleHttpApi (observer) —
 *    rede de proteção caso o SSE caia. As duas fontes são mescladas por
 *    `max(sse, poll)` por (path, fingerprint), o que torna a contagem
 *    idempotente entre as fontes (sem dupla contagem do mesmo evento).
 */
import { createHash } from 'node:crypto'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import type { AnalystSession } from '../analysis/ConsoleAnalystRunner.js'

export type LoopAbortReason = 're_read_loop' | 'tool_loop'

export interface LoopAbortSignal {
  reason: LoopAbortReason
  /** Nº de ocorrências que disparou o limiar. */
  count: number
  /** re_read_loop: path normalizado (absoluto, sem query). */
  path?: string
  /** tool_loop: ferramenta e fingerprint da chamada repetida. */
  toolName?: string
  fingerprint?: string
  /** Nota de diagnóstico (path + contagem) para o requeue/bloqueio. */
  message: string
}

export interface RunMetricsSnapshot {
  toolResultCharsTotal: number
  estimatedPromptTokensMax: number | null
}

export interface ReadLoopGuardOptions {
  /** Limiar de alerta no log para o N-ésimo read do mesmo path. */
  readWarnThreshold?: number
  /** Limiar de abort do re-read do mesmo path. */
  readAbortThreshold?: number
  /** Limiar de abort para N chamadas idênticas consecutivas (qualquer tool). */
  identicalToolAbortThreshold?: number
  /** Limiar de alerta no log para soma de chars dos toolResults. */
  toolResultCharsAlertThreshold?: number
  /** Limiar de alerta no log para thinking idêntico consecutivo. */
  thinkingRepeatAlertThreshold?: number
  logger?: Pick<Console, 'log' | 'warn'>
}

const DEFAULTS: Required<Omit<ReadLoopGuardOptions, 'logger'>> = {
  readWarnThreshold: 3,
  readAbortThreshold: 6,
  identicalToolAbortThreshold: 5,
  toolResultCharsAlertThreshold: 150_000,
  thinkingRepeatAlertThreshold: 5,
}

/** Normaliza path de `read`: absoluto contra o workspace base, sem query/âncora. */
export function normalizeReadPath(raw: string, baseWorkspace?: string | null): string {
  let value = String(raw ?? '').trim().replace(/^["'`]|["'`]$/g, '')
  const queryIndex = value.search(/[?]/)
  if (queryIndex >= 0) value = value.slice(0, queryIndex)
  if (!value) return ''
  // Remove redundâncias ./ e collapses de slashes sem resolver '..' contra
  // algo desconhecido (o guard só precisa de estabilidade, não de realpath).
  const absolute = isAbsolute(value)
  const base = baseWorkspace && isAbsolute(baseWorkspace) ? baseWorkspace : process.cwd()
  const resolved = absolute ? resolvePath(value) : resolvePath(base, value)
  return resolved.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/'
}

/** Extrai o path do argumento do tool `read` (JSON ou texto livre). */
export function extractReadPath(argsText: string): string | null {
  const raw = String(argsText ?? '').trim()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | unknown
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      for (const key of ['path', 'file_path', 'filePath', 'file', 'target']) {
        const value = record[key]
        if (typeof value === 'string' && value.trim()) return value.trim()
      }
    }
  } catch {
    // args em texto livre — cai para o regex abaixo.
  }
  const match = raw.match(/(?:^|\s)(~?\/\S+|\.{1,2}\/\S+|[A-Za-z]:\\\S+)/)
  return match?.[1] ?? null
}

function fingerprintCall(toolName: string, args: string): string {
  const raw = String(args ?? '').trim()
  // Args JSON canônicos independem de espaçamento/key-order de formatação.
  let canonical = raw.replace(/\s+/g, ' ')
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      canonical = stableStringify(parsed) ?? canonical
    } catch { /* texto livre — segue o colapsado */ }
  }
  const normalized = `${toolName}|${canonical}`.slice(0, 2000)
  return createHash('sha256').update(normalized).digest('hex').slice(0, 24)
}

function stableStringify(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? null
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item) ?? 'null').join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const parts: string[] = []
  for (const key of keys) {
    const encoded = stableStringify(record[key])
    if (encoded !== null) parts.push(`${JSON.stringify(key)}:${encoded}`)
  }
  return `{${parts.join(',')}}`
}

function hashText(value: string): string {
  return createHash('sha256').update(String(value ?? '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 24)
}

/** Varredura defensiva por um campo numérico `estimatedPromptTokens` em eventos. */
function findEstimatedPromptTokens(value: unknown, depth = 0): number | null {
  if (value == null || depth > 6) return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEstimatedPromptTokens(item, depth + 1)
      if (found !== null) return found
    }
    return null
  }
  if (typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const direct = record.estimatedPromptTokens
  if (typeof direct === 'number' && Number.isFinite(direct) && direct >= 0) return direct
  for (const key of Object.keys(record)) {
    const found = findEstimatedPromptTokens(record[key], depth + 1)
    if (found !== null) return found
  }
  return null
}

/**
 * Estado de um único run (sessão de execução DEV). Não conhece HTTP: quem
 * decide abortar é o registry (que chama o Console).
 */
export class RunLoopGuard {
  private readonly opts: Required<Omit<ReadLoopGuardOptions, 'logger'>>
  private readonly logger: Pick<Console, 'log' | 'warn'>
  private readonly readCounts = new Map<string, number>()
  private readonly seenPaths = new Set<string>()
  private lastCallFingerprint: string | null = null
  private identicalStreak = 0
  private lastThinkingHash: string | null = null
  private thinkingStreak = 0
  private sseToolResultChars = 0
  private pollToolResultChars = 0
  private estimatedPromptTokensMax: number | null = null
  private toolLoopCandidate: { fingerprint: string; toolName: string } | null = null
  private abort: LoopAbortSignal | null = null
  private abortIssued = false
  private charsAlerted = false
  private thinkingAlerted = false
  private readonly warnedPaths = new Set<string>()

  constructor(options: ReadLoopGuardOptions = {}) {
    const { logger, ...thresholds } = options
    // `??` explícito: undefined de um chamador parcial (ex.: registry repassando
    // opts sem defaults) NÃO pode sobrescrever os defaults via spread.
    this.opts = {
      readWarnThreshold: thresholds.readWarnThreshold ?? DEFAULTS.readWarnThreshold,
      readAbortThreshold: thresholds.readAbortThreshold ?? DEFAULTS.readAbortThreshold,
      identicalToolAbortThreshold: thresholds.identicalToolAbortThreshold ?? DEFAULTS.identicalToolAbortThreshold,
      toolResultCharsAlertThreshold: thresholds.toolResultCharsAlertThreshold ?? DEFAULTS.toolResultCharsAlertThreshold,
      thinkingRepeatAlertThreshold: thresholds.thinkingRepeatAlertThreshold ?? DEFAULTS.thinkingRepeatAlertThreshold,
    }
    this.logger = logger ?? console
  }

  get abortSignal(): LoopAbortSignal | null { return this.abort }
  get abortIssuedAlready(): boolean { return this.abortIssued }
  markAbortIssued(): void { this.abortIssued = true }

  snapshot(): RunMetricsSnapshot {
    return {
      toolResultCharsTotal: Math.max(this.sseToolResultChars, this.pollToolResultChars),
      estimatedPromptTokensMax: this.estimatedPromptTokensMax,
    }
  }

  readCountsSnapshot(): Record<string, number> {
    return Object.fromEntries(this.readCounts)
  }

  /** Chamada de ferramenta vista ao vivo (SSE) — incrementa +1. */
  observeToolCall(toolName: string, argsText: string): void {
    // `read` é governado pelo contador de path (re_read_loop no 6º); no streak
    // de chamadas idênticas ele APENAS quebra a sequência — assim 5 leituras
    // idênticas do mesmo arquivo não rouba a classificação do motivo.
    if (toolName === 'read') {
      const next = this.pathCountIncrement(extractReadPath(argsText))
      this.lastCallFingerprint = null
      this.identicalStreak = 0
      this.applyCounts(next, 0)
      return
    }
    this.applyCounts(0, this.nextStreakFromLive(fingerprintCall(toolName, argsText), toolName))
  }

  /**
   * Snapshot do polling de /api/chat/history: contagens RECOMPUTADAS a partir
   * da janela visível. Mescladas por max com o que o SSE já viu (idempotente
   * entre fontes — sem dupla contagem).
   */
  applyPollSnapshot(input: {
    readsByPath: ReadonlyMap<string, number>
    tailStreakCount: number
    tailStreakFingerprint?: string
    tailStreakToolName?: string
    toolResultChars: number
    estimatedPromptTokens?: number | null
  }): void {
    let pollMax = 0
    for (const [path, count] of input.readsByPath) {
      const merged = Math.max(this.readCounts.get(path) ?? 0, count)
      pollMax = Math.max(pollMax, merged)
      this.readCounts.set(path, merged)
    }
    if (input.toolResultChars > 0) this.pollToolResultChars = Math.max(this.pollToolResultChars, input.toolResultChars)
    if (typeof input.estimatedPromptTokens === 'number') this.observeEstimatedTokens(input.estimatedPromptTokens)
    const streak = Math.max(this.identicalStreak, input.tailStreakCount)
    if (input.tailStreakFingerprint && input.tailStreakCount >= this.identicalStreak) {
      this.lastCallFingerprint = input.tailStreakFingerprint
      this.toolLoopCandidate = { fingerprint: input.tailStreakFingerprint, toolName: input.tailStreakToolName ?? 'ferramenta' }
    }
    this.identicalStreak = streak
    this.applyCounts(pollMax, streak)
  }

  /** Resultado de ferramenta (SSE): acumula chars e checa alerta. */
  observeToolResultChars(chars: number): void {
    if (!Number.isFinite(chars) || chars <= 0) return
    this.sseToolResultChars += Math.floor(chars)
    this.checkCharsAlert()
  }

  observeEstimatedTokens(value: unknown): void {
    const tokens = typeof value === 'number' ? value : findEstimatedPromptTokens(value)
    if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens < 0) return
    this.estimatedPromptTokensMax = Math.max(this.estimatedPromptTokensMax ?? 0, Math.floor(tokens))
  }

  /**
   * Thinking repetido idêntico: gera APENAS alerta no log (sem abort, sem
   * injeção na sessão — decisão explícita do Alexandre, incidente 1137).
   */
  observeThinking(text: string): void {
    const hash = hashText(text)
    if (!hash) return
    this.thinkingStreak = hash === this.lastThinkingHash ? this.thinkingStreak + 1 : 1
    this.lastThinkingHash = hash
    if (this.thinkingStreak >= this.opts.thinkingRepeatAlertThreshold && !this.thinkingAlerted) {
      this.thinkingAlerted = true
      this.logger.warn(
        `[ReadLoopGuard] ${this.thinkingStreak} blocos de thinking idênticos consecutivos (run pode estar girando em loop de raciocínio). Ação: nenhuma — apenas alerta.`,
      )
    }
  }

  private pathCountIncrement(path: string | null): number {
    if (!path) return 0
    const next = (this.readCounts.get(path) ?? 0) + 1
    this.readCounts.set(path, next)
    return next
  }

  private nextStreakFromLive(fingerprint: string, toolName: string): number {
    if (fingerprint === this.lastCallFingerprint) {
      this.identicalStreak += 1
    } else {
      this.lastCallFingerprint = fingerprint
      this.toolLoopCandidate = { fingerprint, toolName }
      this.identicalStreak = 1
    }
    return this.identicalStreak
  }

  private applyCounts(maxPathCount: number, streak: number): void {
    for (const [path, count] of this.readCounts) {
      if (count >= this.opts.readWarnThreshold && !this.warnedPaths.has(path)) {
        this.warnedPaths.add(path)
        this.logger.warn(
          `[ReadLoopGuard] ${count}ª leitura do path '${path}' neste run. Recomendado: rg -n para localizar o trecho e read com offset/limit; não reler o arquivo inteiro. (Nenhum alerta injeta mensagem na sessão.)`,
        )
      }
    }
    if (this.abort) return
    if (maxPathCount >= this.opts.readAbortThreshold) {
      const hottest = [...this.readCounts.entries()].sort((a, b) => b[1] - a[1])[0]
      if (hottest) {
        this.abort = {
          reason: 're_read_loop',
          count: maxPathCount,
          path: hottest[0],
          message: `Guardrail anti-releitura: ${maxPathCount}ª leitura do mesmo arquivo '${hottest[0]}' neste run. Use grep (rg -n) para localizar o trecho e read com offset/limit para ler apenas o intervalo necessário; não releia o arquivo inteiro.`,
        }
      }
      return
    }
    if (streak >= this.opts.identicalToolAbortThreshold && this.toolLoopCandidate) {
      this.abort = {
        reason: 'tool_loop',
        count: streak,
        toolName: this.toolLoopCandidate.toolName,
        fingerprint: this.toolLoopCandidate.fingerprint,
        message: `Guardrail anti-loop: ${streak} chamadas idênticas consecutivas de '${this.toolLoopCandidate.toolName}' (args normalizados iguais). Altere a abordagem (grep/targets diferentes) em vez de repetir o mesmo comando.`,
      }
    }
  }

  private checkCharsAlert(): void {
    if (this.charsAlerted) return
    const total = this.snapshot().toolResultCharsTotal
    if (total > this.opts.toolResultCharsAlertThreshold) {
      this.charsAlerted = true
      this.logger.warn(
        `[ReadLoopGuard] tool_result_chars_total=${total} excedeu o limiar de ${this.opts.toolResultCharsAlertThreshold} chars neste run — risco de estouro de contexto por relitura de arquivos inteiros.`,
      )
    }
  }
}

/** Mensagem de histórico do Console / eventos SSE normalizados (forma defensiva). */
interface GuardMessageLike {
  id?: unknown
  role?: unknown
  content?: unknown
  status?: unknown
  toolName?: unknown
  thinking?: unknown
  [key: string]: unknown
}

/**
 * SSE client do Console BFF (`GET /api/events`). Fonte primária de contagem
 * em tempo real; reconecta com backoff e encerra com `close()`. Nunca lança
 * erros para fora — SSE indisponível é coberto pela rede de proteção do
 * polling (/api/chat/history via observer).
 */
export interface ConsoleSseSink {
  onToolCall(toolName: string, argsText: string): void
  onToolResultChars(chars: number): void
  onThinking(text: string): void
  onEventJson(value: unknown): void
  onAborted(): void
}

export class ConsoleActivityStream {
  private closed = false
  private controller: AbortController | null = null
  private attempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly sessionKey: string,
    private readonly sink: ConsoleSseSink,
    private readonly logger: Pick<Console, 'log' | 'warn'> = console,
  ) {}

  start(): void {
    void this.run()
  }

  close(): void {
    this.closed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.controller?.abort()
    this.controller = null
  }

  private async run(): Promise<void> {
    while (!this.closed) {
      const controller = new AbortController()
      this.controller = controller
      try {
        const url = new URL('/api/events', this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`)
        const response = await fetch(url, {
          headers: { accept: 'text/event-stream', authorization: `Bearer ${this.token}` },
          signal: controller.signal,
        })
        if (!response.ok || !response.body) throw new Error(`Console SSE HTTP ${response.status}`)
        this.attempt = 0
        await this.consume(response.body)
      } catch (error) {
        if (this.closed) return
        this.logger.warn('[ReadLoopGuard] SSE do Console caiu; polling de histórico mantém a contagem. Reconectando.', {
          sessionKey: this.sessionKey,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      if (this.closed) return
      const delay = Math.min(30_000, 1_000 * 2 ** this.attempt++)
      await new Promise<void>((done) => {
        this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; done() }, delay)
      })
    }
  }

  private async consume(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        // Frames SSE separados por linha em branco; comentários (keepalive) ignorados.
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          this.dispatchFrame(frame)
          boundary = buffer.indexOf('\n\n')
        }
        if (buffer.length > 1_000_000) buffer = ''
      }
    } finally {
      try { reader.releaseLock() } catch { /* já liberado */ }
    }
  }

  private dispatchFrame(frame: string): void {
    let event = 'message'
    const dataLines: string[] = []
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (!dataLines.length) return
    let payload: unknown
    try { payload = JSON.parse(dataLines.join('\n')) } catch { return }
    this.dispatch(event, payload)
  }

  private dispatch(event: string, payload: unknown): void {
    const record = (payload ?? {}) as Record<string, unknown>
    if (typeof record.sessionKey === 'string' && record.sessionKey !== this.sessionKey) return
    if (event === 'sessions') {
      // O payload lista todas as sessões — só vale a entrada da sessão do run.
      const rows = Array.isArray((record as { sessions?: unknown }).sessions)
        ? (record as { sessions: unknown[] }).sessions
        : null
      const mine = rows?.find(row => (row as Record<string, unknown>)?.key === this.sessionKey)
      this.sink.onEventJson(mine ?? null)
      return
    }
    if (event === 'chat') {
      if (record.state === 'aborted') this.sink.onAborted()
      return
    }
    if (event !== 'activity') return
    const message = record.message as GuardMessageLike | undefined
    if (!message || typeof message !== 'object') return
    if (message.role === 'assistant' && typeof message.thinking === 'string' && message.thinking) {
      this.sink.onThinking(message.thinking)
      return
    }
    if (message.role !== 'tool') return
    const status = String(message.status ?? '')
    const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')
    if (status === 'requested') {
      const toolName = String(message.toolName ?? content.split('\n')[0] ?? '')
      this.sink.onToolCall(toolName, content.includes('\n') ? content.slice(content.indexOf('\n') + 1) : '')
    } else if (status === 'completed' || status === 'error') {
      this.sink.onToolResultChars(content.length)
    }
  }
}

export interface ReadLoopRegistryOptions extends ReadLoopGuardOptions {
  console: { baseUrl: string; token: string }
  /** Aborta o run no Console (POST /api/chat/abort). O motivo fica no motor. */
  abortRun: (session: AnalystSession, signal: LoopAbortSignal) => Promise<{ aborted: boolean; error?: string }> | { aborted: boolean; error?: string }
  openStream?: (sessionKey: string, sink: ConsoleSseSink) => { close(): void }
}

interface TrackedRun {
  guard: RunLoopGuard
  session: AnalystSession
  workspacePath: string | null
  subtaskId: number | null
  stream: { close(): void } | null
  abortConsumed: boolean
}

/**
 * Registry de runs monitorados. Chaveado por sessionKey (cada attempt de
 * modelo cria sessão com chave própria — `startRun` substitui o estado
 * anterior da mesma chave: orçamento de releitura é POR RUN).
 */
export class ReadLoopGuardRegistry {
  private readonly runs = new Map<string, TrackedRun>()
  private readonly opts: ReadLoopRegistryOptions

  constructor(options: ReadLoopRegistryOptions) {
    this.opts = options
  }

  startRun(input: {
    session: AnalystSession
    workspacePath?: string | null
    subtaskId?: number | null
    generation?: number | null
  }): void {
    const sessionKey = input.session.sessionKey
    if (!sessionKey) return
    this.finalizeRun(sessionKey)
    const guard = new RunLoopGuard({
      readWarnThreshold: this.opts.readWarnThreshold,
      readAbortThreshold: this.opts.readAbortThreshold,
      identicalToolAbortThreshold: this.opts.identicalToolAbortThreshold,
      toolResultCharsAlertThreshold: this.opts.toolResultCharsAlertThreshold,
      thinkingRepeatAlertThreshold: this.opts.thinkingRepeatAlertThreshold,
      logger: this.opts.logger,
    })
    const run: TrackedRun = {
      guard,
      session: input.session,
      workspacePath: input.workspacePath ?? null,
      subtaskId: input.subtaskId ?? null,
      stream: null,
      abortConsumed: false,
    }
    this.runs.set(sessionKey, run)
    const sink: ConsoleSseSink = {
      onToolCall: (toolName, argsText) => this.handleLiveCall(run, toolName, argsText),
      onToolResultChars: (chars) => { guard.observeToolResultChars(chars); this.checkAbort(run) },
      onThinking: (text) => { guard.observeThinking(text) },
      onEventJson: (value) => { guard.observeEstimatedTokens(value); this.checkAbort(run) },
      onAborted: () => {
        if (guard.abortSignal) return
        this.opts.logger?.warn(`[ReadLoopGuard] Run da sessão ${sessionKey} abortado por fonte externa (não pelo guard).`)
      },
    }
    if (this.opts.openStream) {
      run.stream = this.opts.openStream(sessionKey, sink)
    } else {
      const stream = new ConsoleActivityStream(this.opts.console.baseUrl, this.opts.console.token, sessionKey, sink, this.opts.logger ?? console)
      run.stream = stream
      stream.start()
    }
  }

  /** Rede de proteção: contagem a partir do polling de /api/chat/history. */
  onHistory(session: AnalystSession, messages: readonly unknown[]): void {
    const run = this.runs.get(session.sessionKey)
    if (!run) return
    const parsed = this.parseHistory(messages, run.workspacePath)
    run.guard.applyPollSnapshot({
      readsByPath: parsed.readsByPath,
      tailStreakCount: parsed.tailStreakCount,
      tailStreakFingerprint: parsed.tailStreakFingerprint,
      tailStreakToolName: parsed.tailStreakToolName,
      toolResultChars: parsed.toolResultChars,
      estimatedPromptTokens: findEstimatedPromptTokens(messages) ?? undefined,
    })
    this.checkAbort(run)
  }

  snapshot(sessionKey?: string | null): (RunMetricsSnapshot & { readCounts: Record<string, number>; subtaskId: number | null }) | null {
    if (!sessionKey) return null
    const run = this.runs.get(sessionKey)
    if (!run) return null
    return { ...run.guard.snapshot(), readCounts: run.guard.readCountsSnapshot(), subtaskId: run.subtaskId }
  }

  /**
   * Consome o sinal de abort uma única vez (WorkerLauncher → Consumer).
   * Retorna o sinal apenas se o abort foi REALMENTE emitido pelo guard — o
   * run pode ter cruzado o limiar sem ainda termos chamado o Console.
   */
  consumeAbortSignal(sessionKey?: string | null): LoopAbortSignal | null {
    if (!sessionKey) return null
    const run = this.runs.get(sessionKey)
    const signal = run?.guard.abortSignal ?? null
    if (!run || !signal || run.abortConsumed || !run.guard.abortIssuedAlready) return null
    run.abortConsumed = true
    return signal
  }

  finalizeRun(sessionKey?: string | null): void {
    if (!sessionKey) return
    const run = this.runs.get(sessionKey)
    if (!run) return
    try { run.stream?.close() } catch { /* best effort */ }
    this.runs.delete(sessionKey)
  }

  closeAll(): void {
    for (const key of [...this.runs.keys()]) this.finalizeRun(key)
  }

  private handleLiveCall(run: TrackedRun, toolName: string, argsText: string): void {
    if (toolName === 'read') {
      const rawPath = extractReadPath(argsText)
      if (rawPath) {
        run.guard.observeToolCall('read', JSON.stringify({ path: normalizeReadPath(rawPath, run.workspacePath) }))
      } else {
        run.guard.observeToolCall('read', argsText)
      }
    } else {
      run.guard.observeToolCall(toolName, argsText)
    }
    this.checkAbort(run)
  }

  private async checkAbort(run: TrackedRun): Promise<void> {
    const signal = run.guard.abortSignal
    if (!signal || run.guard.abortIssuedAlready) return
    run.guard.markAbortIssued()
    this.opts.logger?.warn(`[ReadLoopGuard] Abort emitido (${signal.reason}) para a sessão ${run.session.sessionKey}: ${signal.message}`)
    try {
      const result = await this.opts.abortRun(run.session, signal)
      if (!result.aborted) {
        this.opts.logger?.warn('[ReadLoopGuard] Console não confirmou abort do run (sessão pode já ter encerrado)', {
          sessionKey: run.session.sessionKey,
          error: result.error,
        })
      }
    } catch (error) {
      this.opts.logger?.warn('[ReadLoopGuard] Falha ao solicitar abort no Console', {
        sessionKey: run.session.sessionKey,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private parseHistory(messages: readonly unknown[], baseWorkspace?: string | null): {
    readsByPath: Map<string, number>
    tailStreakCount: number
    tailStreakFingerprint?: string
    tailStreakToolName?: string
    toolResultChars: number
  } {
    const readsByPath = new Map<string, number>()
    const fingerprints: Array<{ fingerprint: string; toolName: string }> = []
    let toolResultChars = 0
    for (const value of messages) {
      const message = value as GuardMessageLike
      if (!message || typeof message !== 'object') continue
      if (typeof message.thinking === 'string' && message.thinking) continue
      if (message.role !== 'tool') continue
      const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')
      const status = String(message.status ?? '')
      if (status === 'completed' || status === 'error') {
        toolResultChars += content.length
        continue
      }
      // Chamada: content = `${name}\n${args}`; toolName pode listar várias (join ', ').
      const firstLine = content.split('\n', 1)[0] ?? ''
      const names = String(message.toolName ?? firstLine).split(',').map(part => part.trim()).filter(Boolean)
      const toolName = names[0] ?? 'ferramenta'
      const argsText = content.includes('\n') ? content.slice(content.indexOf('\n') + 1) : ''
      if (toolName === 'read') {
        const rawPath = extractReadPath(argsText)
        if (rawPath) {
          const normalized = normalizeReadPath(rawPath, baseWorkspace)
          readsByPath.set(normalized, (readsByPath.get(normalized) ?? 0) + 1)
        }
        // read não entra no streak de chamadas idênticas (mesma regra do SSE):
        // o anti-releitura por path cobre esse caso com o motivo correto.
        continue
      }
      fingerprints.push({ fingerprint: fingerprintCall(toolName, argsText), toolName })
    }
    let tailStreakCount = 0
    let tailStreakFingerprint: string | undefined
    let tailStreakToolName: string | undefined
    const last = fingerprints.at(-1)
    if (last) {
      tailStreakFingerprint = last.fingerprint
      tailStreakToolName = last.toolName
      for (let index = fingerprints.length - 1; index >= 0; index--) {
        const current = fingerprints[index]
        if (!current || current.fingerprint !== last.fingerprint) break
        tailStreakCount++
      }
    }
    return { readsByPath, tailStreakCount, tailStreakFingerprint, tailStreakToolName, toolResultChars }
  }
}
