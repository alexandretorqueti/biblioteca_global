// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrphanWorkWakeReconciler } from '../src/execution/OrphanWorkWakeReconciler.js'

/**
 * Regressão do incidente 2026-12-04 (tarde): tarefa 1185 com subtarefas
 * 1794/1795 `pending`, sem lease em `motor_active_executions`, sem linha
 * `waiting` em `motor_execution_wait_queue` e `reason` NULL — invisível a
 * todos os reconciliadores (que varrem somente a wait queue). A única saída
 * era `POST /api/motor/task/1185/enqueue` manual; o batch de deploy 277
 * falhou `pipeline_not_drained`.
 *
 * `OrphanWorkWakeReconciler` fecha essa lacuna com varredura periódica
 * level-triggered. Este arquivo usa o harness de pool mock com roteamento de
 * SQL por padrão (mesmo estilo `capacity-wake-level-triggered-1204.test.ts`),
 * sem exigir MySQL: o espelho JS da consulta de candidatas reproduz cada
 * cláusula do WHERE real, e os asserts sobre o texto SQL capturado garantem
 * que a remoção de qualquer cláusula quebra o teste.
 *
 * Casos: (a) publicação do wake + evento durável; (b) lease vivo exclui;
 * (c) damping por (tarefa, fase); (d) raiz própria de correlação, causação
 * para a mensagem antiga (regra 1070); (e) reprodução fim-a-fim da 1185 sem
 * POST /enqueue; (f) alerta único `wake_orphan_reissue_loop` na 3ª
 * repostagem do dia; (g) pausa/bloqueio/terminal fora da varredura;
 * (h) guarda anti-reentrância.
 */

// ---------------------------------------------------------------------------
// Dataset do harness
// ---------------------------------------------------------------------------

interface SubtaskFixture {
  id: number
  seq: number
  status: string
  generation?: number
  updatedAt?: Date
  dependsOn?: number[]
  titulo?: string
  scope?: string
}

interface FactFixture {
  updatedAt: Date | null
  terminalStatus?: string | null
  analysisStartedAt?: string | null
  clarificationPendingAt?: string | null
}

interface TaskFixture {
  id: number
  externalId: string
  /** t.updated_at da tarefa (sempre preenchido no INSERT; fallback de ociosidade). */
  updatedAt?: Date | null
  pausedAt?: Date | null
  fact?: FactFixture | null
  subtasks?: SubtaskFixture[]
  openBlock?: boolean
  waitingInQueue?: boolean
  lease?: { phase: string; expiresAt: Date } | null
  analystSessionActive?: boolean
}

interface OutboxRow {
  id: number
  message_id: string
  type: string
  task_id: string
  status: string
  payload_json: string
  correlation_id: string | null
  causation_id: string | null
}

interface EventRow {
  tarefa_id: number
  task_key: string
  evento: string
  created_at: Date
  payload: Record<string, unknown>
}

const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000)
const minutesAhead = (min: number) => new Date(Date.now() + min * 60_000)
const isSameLocalDay = (d: Date, ref: Date) => d.toDateString() === ref.toDateString()

const COMMAND_WAKE_TYPES = ['TASK_READY_FOR_PROGRAMMING', 'TASK_RESUME_REQUESTED', 'TASK_ENQUEUED']

function buildHarness(opts: {
  tasks: TaskFixture[]
  outboxSeed?: Array<Partial<OutboxRow> & { message_id: string; type: string; task_id: string }>
  dampingMs?: number
  idleMs?: number
  candidatesGate?: Promise<void>
}) {
  const queries: Array<{ sql: string; params: unknown[]; scope: string }> = []
  const outboxInserts: unknown[][] = []
  const events: EventRow[] = []
  const outboxRows: OutboxRow[] = []
  let nextOutboxId = 1
  for (const seed of opts.outboxSeed ?? []) {
    outboxRows.push({
      id: nextOutboxId++,
      message_id: seed.message_id,
      type: seed.type,
      task_id: seed.task_id,
      status: seed.status ?? 'consumed',
      payload_json: seed.payload_json ?? '{}',
      correlation_id: seed.correlation_id ?? seed.message_id,
      causation_id: seed.causation_id ?? null,
    })
  }

  const taskByKey = (key: string): TaskFixture | undefined =>
    opts.tasks.find(t => t.externalId === key || String(t.id) === key)

  // --- Espelho JS da consulta de candidatas (findCandidates) ----------------
  const computeCandidates = (idleMinutes: number, limit: number): Array<Record<string, unknown>> => {
    const now = Date.now()
    const cutoff = now - idleMinutes * 60_000
    const rows: Array<Record<string, unknown> & { _lastActivity: number }> = []
    for (const t of opts.tasks) {
      if (t.pausedAt) continue // t.paused_at IS NULL
      const fact = t.fact ?? null
      if (fact?.terminalStatus) continue // f.terminal_status IS NULL
      if (t.openBlock) continue // NOT EXISTS bloqueios resolvidos
      if (t.waitingInQueue) continue // NOT EXISTS wait_queue status='waiting'
      if (t.lease && t.lease.expiresAt.getTime() > now && ['analysis', 'development'].includes(t.lease.phase)) continue
      const subtasks = t.subtasks ?? []
      const maxGen = Math.max(0, ...subtasks.map(s => s.generation ?? 1))
      const pendingCurrent = subtasks.filter(s => s.status === 'pending' && (s.generation ?? 1) === maxGen)
      let phase: 'development' | 'analysis'
      if (pendingCurrent.length > 0) {
        phase = 'development'
      } else if (
        subtasks.length === 0
        && !t.analystSessionActive
        && !fact?.analysisStartedAt
        && !fact?.clarificationPendingAt
      ) {
        phase = 'analysis'
      } else {
        continue // sem trabalho acionável
      }
      // COALESCE(GREATEST(facts, subtarefas), t.updated_at): sem linha em facts o
      // relógio cai para a própria tarefa (nunca fica invisível à varredura).
      let clockCandidates: Array<Date | undefined> = []
      if (fact && fact.updatedAt !== null) {
        const subtaskActivity = subtasks.map(s => s.updatedAt ?? fact!.updatedAt!).filter(Boolean)
        clockCandidates.push(new Date(Math.max(fact.updatedAt.getTime(), ...subtaskActivity.map(d => d.getTime()))))
      }
      if (t.updatedAt != null) clockCandidates.push(t.updatedAt)
      if (clockCandidates.length === 0) continue // sem nenhum relógio → não prova ociosidade
      const last = new Date(Math.max(...clockCandidates.map(d => d!.getTime())))
      if (last.getTime() >= cutoff) continue // precisa estar ociosa há > idle
      rows.push({
        id: t.id,
        task_key: t.externalId ?? String(t.id),
        phase,
        last_activity_at: last,
        _lastActivity: last.getTime(),
      })
    }
    return rows
      .sort((a, b) => a._lastActivity - b._lastActivity) // ORDER BY last_activity_at ASC
      .slice(0, limit)
      .map(row => ({ id: row.id, task_key: row.task_key, phase: row.phase, last_activity_at: row.last_activity_at }))
  }

  let candidatesEntered = false
  const route = async (sql: string, params: unknown[], scope: string): Promise<unknown> => {
    const s = sql.replace(/\s+/g, ' ').trim()
    queries.push({ sql: s, params: params ?? [], scope })

    // 1) Varredura de candidatas do reconciliador (pool.query)
    if (s.includes('AS task_key') && s.includes('FROM tarefas t') && s.includes('motor_execution_wait_queue')) {
      candidatesEntered = true
      if (opts.candidatesGate) await opts.candidatesGate
      const idleMinutes = Number(params?.[0] ?? 10)
      const limit = Number(s.match(/LIMIT (\d+)/)?.[1] ?? 50)
      return computeCandidates(idleMinutes, limit)
    }

    // 2) Damping por (tarefa, fase) — tarefa_eventos wake_orphan_reissued na janela
    if (s.startsWith('SELECT 1 FROM tarefa_eventos') && s.includes("evento = 'wake_orphan_reissued'")) {
      const [taskId, dampingSeconds, phase] = params as [number, number, string]
      const cutoff = Date.now() - dampingSeconds * 1000
      const hit = events.some(e =>
        e.evento === 'wake_orphan_reissued' && e.tarefa_id === taskId
        && e.created_at.getTime() > cutoff && e.payload?.phase === phase)
      return hit ? [{ one: 1 }] : []
    }

    // 3) Alerta de loop: existência de wake_orphan_reissue_loop hoje
    if (s.startsWith('SELECT 1 FROM tarefa_eventos') && s.includes("evento = 'wake_orphan_reissue_loop'")) {
      const taskId = Number(params?.[0])
      const now = new Date()
      return events.some(e => e.evento === 'wake_orphan_reissue_loop' && e.tarefa_id === taskId && isSameLocalDay(e.created_at, now))
        ? [{ one: 1 }] : []
    }

    // 4) Alerta de loop: contagem de repostagens do dia
    if (s.includes('COUNT(*) AS total') && s.includes('FROM tarefa_eventos')) {
      const taskId = Number(params?.[0])
      const now = new Date()
      const total = events.filter(e =>
        e.evento === 'wake_orphan_reissued' && e.tarefa_id === taskId && isSameLocalDay(e.created_at, now)).length
      return [{ total }]
    }

    // 5) messageId do último comando de wake no outbox (causação)
    if (s.includes('SELECT o.message_id') && s.includes('FROM motor_outbox o')) {
      const [taskKey, taskId] = params as [string, number]
      const match = outboxRows
        .filter(r => COMMAND_WAKE_TYPES.includes(r.type) && (r.task_id === taskKey || r.task_id === String(taskId)))
        .sort((a, b) => b.id - a.id)[0]
      return match ? [{ message_id: match.message_id }] : []
    }

    // 6) Deduplicação do reconcileTask: comando inacabado pendente
    if (s.includes('COUNT(*) AS total') && s.includes('FROM motor_outbox o')) {
      const [type, taskKey, taskId] = params as [string, string, string]
      const total = outboxRows.filter(r =>
        r.type === type && (r.task_id === taskKey || r.task_id === String(taskId)) && r.status === 'pending').length
      return [{ total }]
    }

    // 7) lockTask do TaskExecutionReconciler
    if (s.includes('FROM tarefas t') && s.includes('FOR UPDATE')) {
      const t = taskByKey(String(params?.[0]))
      if (!t) return []
      const openBlocks = t.openBlock ? 1 : 0
      return [{
        id: t.id,
        external_id: t.externalId,
        tipo: 'funcionalidade',
        paused_at: t.pausedAt ?? null,
        terminal_status: t.fact?.terminalStatus ?? null,
        analysis_started_at: t.fact?.analysisStartedAt ?? null,
        clarification_pending_at: t.fact?.clarificationPendingAt ?? null,
        blocked: openBlocks,
        subtask_count: (t.subtasks ?? []).length,
      }]
    }

    // 8) Subtarefa running órfã (nenhuma nos cenários deste arquivo)
    if (s.includes("s.status = 'running'") && s.includes('FROM subtarefas s')) {
      return []
    }

    // 9) Subtarefas pending elegíveis (geração atual, sem running, sem predecessor aberto)
    if (s.includes("s.status = 'pending'") && s.includes('FROM subtarefas s')) {
      const task = opts.tasks.find(x => x.id === Number(params?.[0]))
      const subtasks = task?.subtasks ?? []
      const maxGen = Math.max(0, ...subtasks.map(x => x.generation ?? 1))
      if (subtasks.some(x => ['running', 'delivered', 'verifying'].includes(x.status))) return []
      const bySeq = subtasks
        .filter(x => x.status === 'pending' && (x.generation ?? 1) === maxGen)
        .sort((a, b) => a.seq - b.seq)
      const eligible = bySeq.find(x => {
        const predecessorOpen = subtasks.some(p =>
          (p.generation ?? 1) === maxGen && p.seq < x.seq && !['verified', 'superseded'].includes(p.status))
        if (predecessorOpen) return false
        const depsUnmet = (x.dependsOn ?? []).some(depId => {
          const dep = subtasks.find(p => p.id === depId)
          return dep ? !['verified', 'superseded'].includes(dep.status) : false
        })
        return !depsUnmet
      })
      return eligible
        ? [{ id: eligible.id, seq: eligible.seq, titulo: eligible.titulo ?? 'subtarefa', scope: eligible.scope ?? null }]
        : []
    }

    // 10) INSERT no outbox — captura os params na ordem do contrato
    if (s.startsWith('INSERT INTO motor_outbox')) {
      const p = (params ?? []) as unknown[]
      outboxInserts.push(p)
      outboxRows.push({
        id: nextOutboxId++,
        message_id: String(p[0]),
        type: String(p[1]),
        task_id: String(p[3]),
        status: 'pending',
        payload_json: String(p[5]),
        correlation_id: (p[6] as string) ?? null,
        causation_id: (p[7] as string) ?? null,
      })
      return { affectedRows: 1 }
    }

    if (s.startsWith('UPDATE motor_agent_sessions')) return { affectedRows: 0 }
    return []
  }

  const connection = {
    query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
      const s = sql.replace(/\s+/g, ' ').trim()
      const res = await route(s, params ?? [], 'connection')
      // As consultas do reconcileTask esperam [rows]; UPDATE/INSERT esperam resultado bruto.
      if (s.startsWith('INSERT') || s.startsWith('UPDATE')) return res as { affectedRows: number }
      return [res as unknown[]]
    }),
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
  }
  const pool = {
    query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
      const s = sql.replace(/\s+/g, ' ').trim()
      const res = await route(s, params ?? [], 'pool')
      return [res as unknown[]]
    }),
    getConnection: vi.fn().mockResolvedValue(connection),
  } as unknown as ConstructorParameters<typeof OrphanWorkWakeReconciler>[0]

  // Sink de eventos duráveis: grava no mesmo store que as consultas de damping/loop.
  const taskEvents = {
    record: vi.fn().mockImplementation(async (taskId: string, evento: string, _ator: string | undefined, payload: Record<string, unknown> | null) => {
      const t = taskByKey(String(taskId))
      events.push({
        tarefa_id: t?.id ?? Number(taskId),
        task_key: String(taskId),
        evento,
        created_at: new Date(),
        payload: payload ?? {},
      })
    }),
  }

  const reconciler = new OrphanWorkWakeReconciler(pool, {
    dampingMs: opts.dampingMs,
    idleMs: opts.idleMs,
    taskEvents: taskEvents as never,
  })

  /** Simula o worker consumindo os comandos publicados (para ciclos seguintes). */
  const consumePendingCommands = () => {
    for (const r of outboxRows) if (r.status === 'pending') r.status = 'consumed'
  }

  return { reconciler, pool, connection, queries, outboxInserts, outboxRows, events, taskEvents, consumePendingCommands, candidatesEntered: () => candidatesEntered }
}

// ---------------------------------------------------------------------------
// Tarefa canônica do cenário 1185
// ---------------------------------------------------------------------------

const task1185 = (): TaskFixture => ({
  id: 1185,
  externalId: 'task-p2-1185',
  updatedAt: minutesAgo(30),
  fact: { updatedAt: minutesAgo(25) },
  subtasks: [
    { id: 1794, seq: 1, status: 'pending', generation: 1, updatedAt: minutesAgo(25) },
    { id: 1795, seq: 2, status: 'pending', generation: 1, updatedAt: minutesAgo(25) },
  ],
})

// ---------------------------------------------------------------------------
// Console limpo + captura de telemetria
// ---------------------------------------------------------------------------

let logSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>
let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  logSpy.mockRestore()
  warnSpy.mockRestore()
  errorSpy.mockRestore()
})

const cycleTelemetry = (spy: ReturnType<typeof vi.spyOn>) => {
  const line = spy.mock.calls
    .map(c => String(c[0] ?? ''))
    .find(l => l.includes('"orphan_work_wake_cycle"'))
  return line ? JSON.parse(line) : undefined
}

// ---------------------------------------------------------------------------
// (a) candidata sem lease e sem fila → wake publicado + evento durável
// ---------------------------------------------------------------------------

describe('OrphanWorkWakeReconciler — wake nivelado de trabalho órfão', () => {
  it('(a) publica TASK_READY_FOR_PROGRAMMING e grava wake_orphan_reissued para candidata pending sem lease e sem fila', async () => {
    const h = buildHarness({ tasks: [task1185()] })

    const summary = await h.reconciler.reconcile()

    expect(summary).toMatchObject({ candidatas: 1, repostadas: 1, ignoradas: 0, suprimidasDamping: 0 })
    const wake = h.outboxInserts.find(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')
    expect(wake, 'wake deve ser publicado no outbox').toBeDefined()
    expect(wake![3]).toBe('task-p2-1185')
    expect(JSON.parse(String(wake![5]))).toMatchObject({ reason: 'orphan_work_wake', subtaskId: 1794, recovered: true })

    const reissue = h.events.find(e => e.evento === 'wake_orphan_reissued')
    expect(reissue, 'evento durável wake_orphan_reissued deve ser gravado').toBeDefined()
    expect(reissue!.task_key).toBe('task-p2-1185')
    expect(reissue!.payload).toMatchObject({
      phase: 'development',
      motivo: 'fila_vazia_trabalho_acionavel',
      commandType: 'TASK_READY_FOR_PROGRAMMING',
    })
    expect(reissue!.payload.messageId).toBe(String(wake![0]))
    expect(reissue!.payload.causationId).toBeNull() // sem comando antigo no cenário

    // Telemetria por ciclo no padrão active_execution_sweep
    expect(cycleTelemetry(logSpy)).toMatchObject({ event: 'orphan_work_wake_cycle', candidatas: 1, repostadas: 1 })
    // Nunca insere waiters fantasma na fila de capacidade (lição do incidente da manhã)
    expect(h.queries.some(q => q.sql.includes('INSERT INTO motor_execution_wait_queue'))).toBe(false)
  })

  // -------------------------------------------------------------------------
  // (b) lease ativo saudável → nenhuma publicação
  // -------------------------------------------------------------------------
  it('(b) não publica quando há lease vivo (expires_at futuro em motor_active_executions)', async () => {
    const live = task1185()
    live.lease = { phase: 'development', expiresAt: minutesAhead(5) }
    const h = buildHarness({ tasks: [live] })

    const summary = await h.reconciler.reconcile()

    expect(summary.candidatas).toBe(0)
    expect(h.outboxInserts).toHaveLength(0)
    expect(h.events).toHaveLength(0)

    // A cláusula que protege o lease vivo está na query real (o espelho JS acima
    // só é fiel enquanto a SQL contiver o predicado).
    const scan = h.queries.find(q => q.sql.includes('AS task_key'))
    expect(scan, 'varredura de candidatas deve rodar').toBeDefined()
    expect(scan!.sql).toContain('motor_active_executions')
    expect(scan!.sql).toContain("phase IN ('analysis', 'development')")
    expect(scan!.sql).toContain('expires_at > NOW()')
  })

  // -------------------------------------------------------------------------
  // (c) damping por (tarefa, fase)
  // -------------------------------------------------------------------------
  it('(c) dois ciclos dentro do damping publicam uma única vez; após a janela, republica', async () => {
    const dampingMs = 120_000
    const h = buildHarness({ tasks: [task1185()], dampingMs })

    const first = await h.reconciler.reconcile()
    expect(first.repostadas).toBe(1)

    // Ciclo 2 imediatamente: mesmo (tarefa, fase) dentro da janela → suprimido.
    const second = await h.reconciler.reconcile()
    expect(second).toMatchObject({ candidatas: 1, repostadas: 0, suprimidasDamping: 1 })
    expect(h.outboxInserts.filter(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')).toHaveLength(1)
    expect(h.events.filter(e => e.evento === 'wake_orphan_reissued')).toHaveLength(1)

    // Passada a janela de damping (comando anterior já consumido pelo worker) → republica.
    h.events[0].created_at = new Date(Date.now() - dampingMs - 5_000)
    h.consumePendingCommands()
    const third = await h.reconciler.reconcile()
    expect(third.repostadas).toBe(1)
    expect(third.suprimidasDamping).toBe(0)
    expect(h.outboxInserts.filter(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')).toHaveLength(2)
    expect(h.events.filter(e => e.evento === 'wake_orphan_reissued')).toHaveLength(2)
  })

  // -------------------------------------------------------------------------
  // (d) correlação nunca herdada (regra do incidente 1070)
  // -------------------------------------------------------------------------
  it('(d) mensagem insertada tem correlationId = próprio messageId (raiz nova) e causationId = último comando antigo', async () => {
    const h = buildHarness({
      tasks: [task1185()],
      outboxSeed: [{
        message_id: 'old-msg-1185-anterior',
        type: 'TASK_ENQUEUED',
        task_id: 'task-p2-1185',
        status: 'consumed',
        correlation_id: 'old-correlacao-da-origem-1070',
      }],
    })

    await h.reconciler.reconcile()

    const wake = h.outboxInserts.find(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')
    expect(wake, 'wake deve ser publicado').toBeDefined()
    // Contrato do INSERT: [message_id, type, destination, task_id, execution_id, payload, correlation_id, causation_id]
    const newMessageId = String(wake![0])
    const insertedCorrelation = String(wake![6])
    const insertedCausation = String(wake![7])

    expect(newMessageId).toBeTruthy()
    expect(newMessageId).not.toBe('old-msg-1185-anterior')
    // raiz própria: correlationId é o messageId da mensagem NOVA — nunca o da antiga
    expect(insertedCorrelation).toBe(newMessageId)
    expect(insertedCorrelation).not.toBe('old-correlacao-da-origem-1070')
    // causação apenas aponta para a mensagem antiga (rastreabilidade)
    expect(insertedCausation).toBe('old-msg-1185-anterior')

    // O evento durável registra a dupla messageId/causationId
    const reissue = h.events.find(e => e.evento === 'wake_orphan_reissued')
    expect(reissue!.payload).toMatchObject({
      messageId: newMessageId,
      causationId: 'old-msg-1185-anterior',
    })
  })

  // -------------------------------------------------------------------------
  // (e) reprodução fim-a-fim do cenário da tarefa 1185
  // -------------------------------------------------------------------------
  it('(e) cenário 1185 (1794/1795 pending, sem lease, sem linha na wait queue, reason NULL) se recupera no ciclo periódico, sem POST /enqueue', async () => {
    const h = buildHarness({ tasks: [task1185()] })

    // Estado prévio idêntico ao incidente: nada na wait queue, nenhum lease, nenhum comando.
    expect(h.outboxRows.filter(r => r.task_id === 'task-p2-1185' && r.status === 'pending')).toHaveLength(0)

    const summary = await h.reconciler.reconcile()

    // A varredura exclui propositalmente quem está waiting na fila (invisível = lacuna coberta).
    const waitQueueScan = h.queries.find(q => q.sql.includes('AS task_key'))
    expect(waitQueueScan?.sql).toContain("q.status = 'waiting'")

    // Recuperação pelo ciclo do reconciliador — sem chamada manual ao enqueue.
    expect(summary.candidatas).toBe(1)
    expect(summary.repostadas).toBe(1)
    const wake = h.outboxInserts.find(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')
    expect(wake, 'subtarefas 1794/1795 voltam a ser acionáveis').toBeDefined()
    expect(JSON.parse(String(wake![5]))).toMatchObject({ subtaskId: 1794, reason: 'orphan_work_wake' })
    expect(h.connection.commit).toHaveBeenCalled()
    expect(h.connection.rollback).not.toHaveBeenCalled()

    // Idade calculada a partir da última atividade (≥ idle de 10 min do incidente)
    const reissue = h.events.find(e => e.evento === 'wake_orphan_reissued')
    const ageMs = Number(reissue!.payload.ageMs)
    expect(ageMs).toBeGreaterThanOrEqual(24 * 60_000)
    expect(reissue!.payload.motivo).toBe('fila_vazia_trabalho_acionavel')

    // A varredura é do ciclo nivelado (não do boot): veio do reconciliador com idle param, não do reconcileAll.
    const scan = h.queries.find(q => q.sql.includes('AS task_key'))!
    expect(scan.sql).toContain('DATE_SUB(NOW(), INTERVAL ? MINUTE)')
    expect(scan.params[0]).toBe(10) // default MOTOR_ORPHAN_WORK_IDLE_MS=600000
  })

  // -------------------------------------------------------------------------
  // (f) 3+ repostagens no mesmo dia → exatamente um alerta durável de loop
  // -------------------------------------------------------------------------
  it('(f) três repostagens no mesmo dia emitem exatamente um wake_orphan_reissue_loop (idempotente no dia)', async () => {
    const h = buildHarness({ tasks: [task1185()], dampingMs: 0 })

    for (let cycle = 0; cycle < 4; cycle++) {
      await h.reconciler.reconcile()
      h.consumePendingCommands() // worker consome/termina e o comando some de novo (loop de rejeição)
    }

    const reissues = h.events.filter(e => e.evento === 'wake_orphan_reissued')
    const alerts = h.events.filter(e => e.evento === 'wake_orphan_reissue_loop')
    expect(reissues).toHaveLength(4)
    expect(alerts, 'alerta único durável por dia/tarefa').toHaveLength(1)
    expect(Number(alerts[0].payload.reissuesToday)).toBeGreaterThanOrEqual(3)
    expect(alerts[0].payload.motivo).toBe('reissue_loop_detectado')
    expect(warnSpy.mock.calls.filter(c => String(c[0]).includes('repostagens de wake hoje'))).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // (g) pausa / bloqueio aberto / terminal são excluídos pela query
  // -------------------------------------------------------------------------
  it('(g) tarefas pausadas, com bloqueio aberto ou terminadas nunca entram na varredura', async () => {
    const healthy = task1185()
    const paused = { ...task1185(), id: 1186, externalId: 'task-p2-1186', pausedAt: minutesAgo(60) }
    const blocked = { ...task1185(), id: 1187, externalId: 'task-p2-1187', openBlock: true }
    const terminal = { ...task1185(), id: 1188, externalId: 'task-p2-1188', fact: { updatedAt: minutesAgo(60), terminalStatus: 'completed' } }
    const h = buildHarness({ tasks: [healthy, paused, blocked, terminal] })

    const summary = await h.reconciler.reconcile()

    expect(summary.candidatas).toBe(1)
    expect(summary.repostadas).toBe(1)
    const publishedKeys = h.outboxInserts.map(p => String(p[3]))
    expect(publishedKeys).toEqual(['task-p2-1185'])
    expect(publishedKeys).not.toContain('task-p2-1186')
    expect(publishedKeys).not.toContain('task-p2-1187')
    expect(publishedKeys).not.toContain('task-p2-1188')

    // Cláusulas reais da query que garantem a exclusão (o espelho JS depende delas).
    const scan = h.queries.find(q => q.sql.includes('AS task_key'))!
    expect(scan.sql).toContain('t.paused_at IS NULL')
    expect(scan.sql).toContain('b.resolved_at IS NULL')
    expect(scan.sql).toContain('f.terminal_status IS NULL')
    expect(scan.sql).toContain('NOT EXISTS')
  })

  // -------------------------------------------------------------------------
  // (h) guarda anti-reentrância
  // -------------------------------------------------------------------------
  it('(h) reconcile() concorrente não duplica ciclos nem publicações', async () => {
    let releaseGate: () => void = () => {}
    const gate = new Promise<void>(resolve => { releaseGate = resolve })
    const h = buildHarness({ tasks: [task1185()], candidatesGate: gate })

    const firstCycle = h.reconciler.reconcile()
    // espera o ciclo 1 entrar na varredura (ainda preso no gate)
    await vi.waitFor(() => expect(h.candidatesEntered()).toBe(true), { timeout: 2_000, interval: 10 })

    const secondCycle = await h.reconciler.reconcile()
    expect(secondCycle).toMatchObject({ candidatas: 0, repostadas: 0, ignoradas: 0, suprimidasDamping: 0 })
    expect(h.outboxInserts).toHaveLength(0)

    releaseGate()
    const first = await firstCycle
    expect(first.candidatas).toBe(1)
    expect(first.repostadas).toBe(1)
    expect(h.outboxInserts.filter(p => p[1] === 'TASK_READY_FOR_PROGRAMMING')).toHaveLength(1)
    expect(h.events.filter(e => e.evento === 'wake_orphan_reissued')).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // Invariantes da consulta de candidatas (trabalho acionável + ociosidade)
  // -------------------------------------------------------------------------
  it('query de candidatas exige trabalho acionável (pending da geração atual OU análise sem sessão) e prova de ociosidade', async () => {
    const noWork = { ...task1185(), subtasks: [{ id: 9, seq: 1, status: 'verified', generation: 1 }] }
    const tooFresh = { ...task1185(), id: 1189, externalId: 'task-p2-1189', fact: { updatedAt: minutesAgo(2) } }
    const h = buildHarness({ tasks: [noWork, tooFresh] })

    const summary = await h.reconciler.reconcile()
    expect(summary.candidatas).toBe(0)

    const scan = h.queries.find(q => q.sql.includes('AS task_key'))!
    expect(scan.sql).toContain("wp.status = 'pending'")
    expect(scan.sql).toContain('wp.generation =')
    expect(scan.sql).toContain('FROM analyst_task_sessions ats')
    expect(scan.sql).toContain('f.analysis_started_at IS NULL')
    expect(scan.sql).toContain('f.clarification_pending_at IS NULL')
    // Relógio de ociosidade com fallback para t.updated_at: sem linha em
    // task_runtime_facts o GREATEST ficaria NULL e a tarefa planejada SEM
    // subtarefas seria excluída da varredura para sempre (invisível a todos os
    // reconciliadores) — COALESCE(..., t.updated_at) fecha essa última classe.
    // Comparação sem whitespace em ambos os lados: robusta à formatação da query.
    const flat = scan.sql.replace(/\s+/g, '')
    expect(flat).toContain(
      'COALESCE(GREATEST(f.updated_at,COALESCE((SELECT MAX(su2.updated_at) FROM subtarefas su2 WHERE su2.tarefa_id = t.id), f.updated_at)), t.updated_at) < DATE_SUB(NOW(), INTERVAL ? MINUTE)' .replace(/\s+/g, ''),
    )
  })

  it('(i) tarefa planejada SEM linha em task_runtime_facts e SEM subtarefas entra como candidata via fallback t.updated_at', async () => {
    const noFactsNoSubtasks = {
      id: 1380,
      externalId: 'task-p2-1380',
      updatedAt: minutesAgo(65),
      fact: null as FactFixture | null,
      subtasks: [] as SubtaskFixture[],
    }
    const h = buildHarness({ tasks: [noFactsNoSubtasks] })

    const summary = await h.reconciler.reconcile()

    expect(summary).toMatchObject({ candidatas: 1, repostadas: 1 })
    // Sem subtarefas e sem análise iniciada o reconcileTask republica
    // TASK_RESUME_REQUESTED (fila de análise), não TASK_READY_FOR_PROGRAMMING.
    const wake = h.outboxInserts.find(p => p[1] === 'TASK_RESUME_REQUESTED')
    expect(wake, 'wake deve ser publicado para a tarefa sem facts row').toBeDefined()
    expect(String(wake![3])).toBe('task-p2-1380')
    const reissue = h.events.find(e => e.evento === 'wake_orphan_reissued')
    expect(reissue!.payload).toMatchObject({ phase: 'analysis' })

    // A query real mantém o fallback do relógio (sem ele a candidata nunca entra).
    const scan = h.queries.find(q => q.sql.includes('AS task_key'))!
    expect(scan.sql).toMatch(/COALESCE\(\s*GREATEST[^]*?t\.updated_at\s*\)[^]*?last_activity_at/)
  })

  it('(j) regressão: sem linha em facts e SEM subtarefas, tarefa recente não entra antes de idleMs; guardas continuam valendo', async () => {
    const freshNoFacts = {
      id: 1381,
      externalId: 'task-p2-1381',
      updatedAt: minutesAgo(2),
      fact: null as FactFixture | null,
      subtasks: [] as SubtaskFixture[],
    }
    const pausedNoFacts = { ...freshNoFacts, id: 1390, externalId: 'task-p2-1390', pausedAt: minutesAgo(65) }
    const blockedNoFacts = { ...freshNoFacts, id: 1391, externalId: 'task-p2-1391', openBlock: true }
    const waitingQueueNoFacts = { ...freshNoFacts, id: 1392, externalId: 'task-p2-1392', waitingInQueue: true }
    const leaseAliveNoFacts = { ...freshNoFacts, id: 1393, externalId: 'task-p2-1393', lease: { phase: 'analysis' as string, expiresAt: minutesAhead(5) } }
    const activeSessionNoFacts = {
      id: 1394,
      externalId: 'task-p2-1394',
      updatedAt: minutesAgo(65),
      fact: null as FactFixture | null,
      subtasks: [] as SubtaskFixture[],
      analystSessionActive: true,
    }
    const h = buildHarness({ tasks: [freshNoFacts, pausedNoFacts, blockedNoFacts, waitingQueueNoFacts, leaseAliveNoFacts, activeSessionNoFacts] })

    const summary = await h.reconciler.reconcile()

    // Nenhuma candidata: a fresca ainda não atingiu idleMs; todas as demais caem
    // nas guardas existentes (pausada/bloqueio/wait queue/lease/sessão ativa).
    expect(summary.candidatas).toBe(0)
    expect(h.outboxInserts).toHaveLength(0)
  })
})
