// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  RunLoopGuard,
  ReadLoopGuardRegistry,
  normalizeReadPath,
  extractReadPath,
  type ConsoleSseSink,
} from '../src/execution/ReadLoopGuard.js'
import type { AnalystSession } from '../src/analysis/ConsoleAnalystRunner.js'

// ---------------------------------------------------------------------------
// task-p2-1151 — guardrail anti-releitura/anti-loop.
// Critérios cobertos aqui: normalização de path (absoluto, sem query), contador
// por path com abort no 6º read, merge idempotente SSE×polling (max por path),
// 5 chamadas idênticas → tool_loop, alerta de chars no limiar exato,
// estimated_prompt_tokens_max best-effort, thinking repetido = alerta sem abort,
// e o registry (abort emitido uma vez, consume única vez, orçamento por run).
// ---------------------------------------------------------------------------

const session = (sessionKey: string): AnalystSession =>
  ({ sessionId: `s-${sessionKey}`, sessionKey, agentId: 'programador' }) as AnalystSession

const readArgs = (path: string) => JSON.stringify({ path })

function makeLogger() {
  return { log: vi.fn(), warn: vi.fn() }
}

describe('normalizeReadPath', () => {
  it('resolve paths relativos contra o workspace e ignora query/âncora', () => {
    const base = '/worktrees/1151/1646/a1'
    expect(normalizeReadPath('src/start.ts', base)).toBe('/worktrees/1151/1646/a1/src/start.ts')
    expect(normalizeReadPath('./src/start.ts', base)).toBe(normalizeReadPath('src/start.ts', base))
    expect(normalizeReadPath('/worktrees/1151/1646/a1/src/start.ts?plain=1#L40', base))
      .toBe('/worktrees/1151/1646/a1/src/start.ts')
    // mesmo arquivo por caminhos diferentes → mesma chave (paths diferentes não se confundem)
    expect(normalizeReadPath('src//start.ts', base)).toBe(normalizeReadPath('src/start.ts', base))
  })

  it('preserva paths absolutos fora do workspace e aspas residuais', () => {
    expect(normalizeReadPath('  "/opt/outro/arquivo.md" ')).toBe('/opt/outro/arquivo.md')
    expect(normalizeReadPath('/tmp/x/', '/base')).toBe('/tmp/x')
  })
})

describe('extractReadPath', () => {
  it('lê path/file_path de JSON e path em texto livre', () => {
    expect(extractReadPath('{"path":"src/a.ts","offset":10}')).toBe('src/a.ts')
    expect(extractReadPath('{"file_path":"/abs/b.ts"}')).toBe('/abs/b.ts')
    expect(extractReadPath('read /home/user/proj/c.ts lines 1-40')).toBe('/home/user/proj/c.ts')
    expect(extractReadPath('sem caminho aqui')).toBeNull()
    expect(extractReadPath('')).toBeNull()
  })
})

describe('RunLoopGuard — reads por path (abort no 6º)', () => {
  it('não aborta com 5 reads do mesmo path; aborta no 6º com contagem e path', () => {
    const logger = makeLogger()
    const guard = new RunLoopGuard({ logger })
    for (let index = 0; index < 5; index++) guard.observeToolCall('read', readArgs('/ws/src/start.ts'))
    expect(guard.abortSignal).toBeNull()
    // alerta no log a partir do 3º (sem abort, sem injeção na sessão)
    expect(logger.warn.mock.calls.some(call => String(call[0]).includes('3ª leitura'))).toBe(true)
    guard.observeToolCall('read', readArgs('/ws/src/start.ts'))
    expect(guard.abortSignal).toMatchObject({ reason: 're_read_loop', count: 6, path: '/ws/src/start.ts' })
    expect(guard.abortSignal!.message).toContain('/ws/src/start.ts')
  })

  it('paths diferentes não se confundem (3+3 sem abort; normalização unifica)', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    for (let index = 0; index < 3; index++) {
      guard.observeToolCall('read', readArgs('/ws/a.ts'))
      guard.observeToolCall('read', readArgs('/ws/b.ts'))
    }
    expect(guard.abortSignal).toBeNull()
    expect(guard.readCountsSnapshot()).toEqual({ '/ws/a.ts': 3, '/ws/b.ts': 3 })
  })

  it('tool não-read nunca incrementa contador de path', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    for (let index = 0; index < 10; index++) guard.observeToolCall('grep', `{"pattern":"x${index}"}`)
    expect(guard.abortSignal?.reason ?? null).toBeNull()
    expect(Object.keys(guard.readCountsSnapshot())).toHaveLength(0)
  })
})

describe('RunLoopGuard — loop de ferramenta idêntica (abort no 5º)', () => {
  it('5 chamadas idênticas consecutivas (bash) abortam com tool_loop', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    for (let index = 0; index < 4; index++) guard.observeToolCall('bash', '{"command":"npm test"}')
    expect(guard.abortSignal).toBeNull()
    guard.observeToolCall('bash', '{"command":"npm test"}')
    expect(guard.abortSignal).toMatchObject({ reason: 'tool_loop', count: 5, toolName: 'bash' })
  })

  it('quebra de sequência zera o streak', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    guard.observeToolCall('bash', '{"command":"npm test"}')
    guard.observeToolCall('bash', '{"command":"npm test"}')
    guard.observeToolCall('bash', '{"command":"npm run build"}')
    guard.observeToolCall('bash', '{"command":"npm test"}')
    guard.observeToolCall('bash', '{"command":"npm test"}')
    expect(guard.abortSignal).toBeNull()
  })

  it('args JSON com formatação diferente (espaços/ordem de chaves) contam como idênticos', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    guard.observeToolCall('bash', '{ "command": "ls -la", "cwd": "/ws" }')
    guard.observeToolCall('bash', '{"cwd":"/ws","command":"ls -la"}')
    guard.observeToolCall('bash', '{"command":"ls -la","cwd":"/ws"}')
    guard.observeToolCall('bash', '{ "cwd": "/ws",  "command": "ls -la" }')
    expect(guard.abortSignal).toBeNull()
    guard.observeToolCall('bash', '{"command":"ls -la","cwd":"/ws"}')
    expect(guard.abortSignal?.reason).toBe('tool_loop')
  })
})

describe('RunLoopGuard — rede de proteção por polling (merge max, sem dupla contagem)', () => {
  it('aplica snapshot recomputado do histórico e mescla com SSE por max(path)', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    // 2 reads vistos ao vivo pelo SSE
    guard.observeToolCall('read', readArgs('/ws/src/big.ts'))
    guard.observeToolCall('read', readArgs('/ws/src/big.ts'))
    // polling recompute conta os MESMOS 2 + mais 1 = 3 → merged = 3 (não 5)
    guard.applyPollSnapshot({ readsByPath: new Map([['/ws/src/big.ts', 3]]), tailStreakCount: 0, toolResultChars: 1000 })
    expect(guard.readCountsSnapshot()['/ws/src/big.ts']).toBe(3)
    // polling mostra 6 → abort mesmo sem SSE ter chegado lá
    guard.applyPollSnapshot({ readsByPath: new Map([['/ws/src/big.ts', 6]]), tailStreakCount: 0, toolResultChars: 1000 })
    expect(guard.abortSignal).toMatchObject({ reason: 're_read_loop', count: 6, path: '/ws/src/big.ts' })
  })

  it('tail streak do polling também dispara tool_loop', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    guard.applyPollSnapshot({
      readsByPath: new Map(), tailStreakCount: 5,
      tailStreakFingerprint: 'fp-xyz', tailStreakToolName: 'bash', toolResultChars: 0,
    })
    expect(guard.abortSignal).toMatchObject({ reason: 'tool_loop', count: 5, toolName: 'bash' })
  })
})

describe('RunLoopGuard — métricas e alertas', () => {
  it('tool_result_chars_total acumula e alerta apenas ACIMA do limiar (150000 exato não alerta)', () => {
    const logger = makeLogger()
    const guard = new RunLoopGuard({ logger })
    guard.observeToolResultChars(150_000)
    expect(guard.snapshot().toolResultCharsTotal).toBe(150_000)
    expect(logger.warn).not.toHaveBeenCalled()
    guard.observeToolResultChars(1)
    expect(guard.snapshot().toolResultCharsTotal).toBe(150_001)
    expect(logger.warn.mock.calls.some(call => String(call[0]).includes('tool_result_chars_total=150001'))).toBe(true)
    // alerta único (não repete a cada char extra)
    guard.observeToolResultChars(50)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('estimated_prompt_tokens_max é populated quando presente e null quando ausente', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    expect(guard.snapshot().estimatedPromptTokensMax).toBeNull()
    guard.observeEstimatedTokens({ usage: { estimatedPromptTokens: 32_000 } })
    guard.observeEstimatedTokens(41_500)
    guard.observeEstimatedTokens({ other: 1 }) // sem campo → ignorado, sem erro
    expect(guard.snapshot().estimatedPromptTokensMax).toBe(41_500)
  })

  it('thinking repetido gera apenas alerta no log (NUNCA abort, decisão incidente 1137)', () => {
    const logger = makeLogger()
    const guard = new RunLoopGuard({ logger })
    for (let index = 0; index < 5; index++) guard.observeThinking('vou ler o arquivo inteiro de novo...')
    expect(guard.abortSignal).toBeNull()
    expect(logger.warn.mock.calls.some(call => String(call[0]).includes('thinking idênticos'))).toBe(true)
  })

  it('chars do polling são mesclados por max com o SSE (sem dupla contagem)', () => {
    const guard = new RunLoopGuard({ logger: makeLogger() })
    guard.observeToolResultChars(1200)
    guard.applyPollSnapshot({ readsByPath: new Map(), tailStreakCount: 0, toolResultChars: 900 })
    expect(guard.snapshot().toolResultCharsTotal).toBe(1200)
    guard.applyPollSnapshot({ readsByPath: new Map(), tailStreakCount: 0, toolResultChars: 2000 })
    expect(guard.snapshot().toolResultCharsTotal).toBe(2000)
  })
})

describe('ReadLoopGuardRegistry — emissão e consumo do abort', () => {
  function makeRegistry() {
    const sinks = new Map<string, ConsoleSseSink>()
    const abortRun = vi.fn().mockReturnValue({ aborted: true })
    const closed: string[] = []
    const registry = new ReadLoopGuardRegistry({
      console: { baseUrl: 'http://console:6280', token: 't' },
      logger: makeLogger(),
      abortRun,
      openStream: (sessionKey, sink) => {
        sinks.set(sessionKey, sink)
        return { close: () => closed.push(sessionKey) }
      },
    })
    return { registry, sinks, abortRun, closed }
  }

  it('aborta no Console exatamente uma vez ao cruzar o limiar e entrega o sinal ao consumidor uma única vez', async () => {
    const { registry, sinks, abortRun } = makeRegistry()
    registry.startRun({ session: session('key-1'), workspacePath: '/ws', subtaskId: 42, generation: 1 })
    const sink = sinks.get('key-1')!
    for (let index = 0; index < 6; index++) sink.onToolCall('read', readArgs('src/a.ts'))
    await Promise.resolve() // checkAbort é async (abortRun awaited internamente)
    expect(abortRun).toHaveBeenCalledTimes(1)
    expect(abortRun.mock.calls[0][1]).toMatchObject({ reason: 're_read_loop', count: 6, path: '/ws/src/a.ts' })
    const signal = registry.consumeAbortSignal('key-1')
    expect(signal?.reason).toBe('re_read_loop')
    expect(registry.consumeAbortSignal('key-1')).toBeNull() // consome uma vez
    expect(registry.snapshot('key-1')).toMatchObject({ subtaskId: 42 })
    registry.finalizeRun('key-1')
    expect(registry.snapshot('key-1')).toBeNull()
  })

  it('path normalizado contra o workspace do run (SSE com path relativo)', async () => {
    const { registry, sinks, abortRun } = makeRegistry()
    registry.startRun({ session: session('key-n'), workspacePath: '/base/ws', subtaskId: 1, generation: 1 })
    const sink = sinks.get('key-n')!
    for (let index = 0; index < 6; index++) sink.onToolCall('read', readArgs('./src/x.ts?plain=1'))
    await Promise.resolve()
    expect(abortRun.mock.calls[0][1].path).toBe('/base/ws/src/x.ts')
  })

  it('startRun substitui o estado anterior da mesma chave (orçamento POR RUN)', async () => {
    const { registry, sinks } = makeRegistry()
    registry.startRun({ session: session('key-2'), workspacePath: '/ws', subtaskId: 7, generation: 1 })
    const first = sinks.get('key-2')!
    for (let index = 0; index < 5; index++) first.onToolCall('read', readArgs('/ws/z.ts'))
    // nova tentativa na mesma chave → contador reinicia
    registry.startRun({ session: session('key-2'), workspacePath: '/ws', subtaskId: 7, generation: 2 })
    expect(registry.consumeAbortSignal('key-2')).toBeNull()
    const second = sinks.get('key-2')!
    expect(second).not.toBe(first)
    second.onToolCall('read', readArgs('/ws/z.ts'))
    expect(registry.consumeAbortSignal('key-2')).toBeNull() // 1º do novo run
  })

  it('onHistory do polling alimenta runs registrados e ignora sessões desconhecidas (sem erro)', () => {
    const { registry, abortRun } = makeRegistry()
    registry.onHistory(session('desconhecida'), [{ role: 'tool', status: 'requested', content: 'read\n{"path":"/ws/a.ts"}' }])
    expect(abortRun).not.toHaveBeenCalled()
    registry.startRun({ session: session('key-3'), workspacePath: '/ws', subtaskId: 9, generation: 1 })
    const messages = Array.from({ length: 6 }, () => ({
      role: 'tool', status: 'requested' as const, content: 'read\n{"path":"/ws/big.ts"}',
    }))
    registry.onHistory(session('key-3'), messages)
    expect(registry.consumeAbortSignal('key-3')?.reason).toBe('re_read_loop')
  })

  it('closeAll encerra todos os streams', () => {
    const { registry, closed } = makeRegistry()
    registry.startRun({ session: session('c-1'), workspacePath: null, subtaskId: 1, generation: 1 })
    registry.startRun({ session: session('c-2'), workspacePath: null, subtaskId: 2, generation: 1 })
    registry.closeAll()
    expect(closed.sort()).toEqual(['c-1', 'c-2'])
    expect(registry.snapshot('c-1')).toBeNull()
  })

  it('SSE de resultado/abort externos alimenta métricas sem confundir abort do guard', async () => {
    const { registry, sinks, abortRun } = makeRegistry()
    registry.startRun({ session: session('key-m'), workspacePath: '/ws', subtaskId: 3, generation: 1 })
    const sink = sinks.get('key-m')!
    sink.onToolResultChars(5_000)
    sink.onEventJson({ usage: { estimatedPromptTokens: 12_345 } })
    expect(registry.snapshot('key-m')).toMatchObject({ toolResultCharsTotal: 5_000, estimatedPromptTokensMax: 12_345 })
    sink.onAborted() // abort por fonte externa → guard NÃO reivindica o sinal
    expect(registry.consumeAbortSignal('key-m')).toBeNull()
    expect(abortRun).not.toHaveBeenCalled()
  })
})
