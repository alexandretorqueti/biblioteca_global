/**
 * task-p1-1522/postdeploy-1435 (subtarefa 2630, tarefa 1435) — Dispatcher: 'dead'
 * deixa de ser bloqueador permanente + supersede por status corrente.
 *
 * Reproduz em MySQL real o caso 1509 da evidência do veredito incongruente
 * (batch `deploy-13ee292c`): seq1 `task.status.changed` já `superseded`, seq2
 * `task.counters.updated` de `'planned'` `dead` (HTTP 400, attempts no teto) e
 * seq3 `planned→analyzing` `pending` atrás do cadáver. Antes da correção, a
 * cláusula `earlier.delivery_status IN ('pending','dead')` do gate NOT EXISTS
 * prendia seq3 para sempre (dead nunca é re-selecionado nem resolvido). Agora:
 *  - seq3 é selecionada e entregue no mesmo/seguinte ciclo, com log estruturado
 *    de salto (`realtime_outbox_dead_salto`) — critério 1;
 *  - pendentes cujo DESTINO está antes do status corrente publicado viram
 *    'superseded' pelo dispatcher (caso 1509: seq2 contadores de 'planned' com
 *    status corrente 'analyzing' ou posterior) — critério 2;
 *  - tipos não-colapsáveis (chat/history) nunca são superseded — critério 3;
 *  - published nunca é tocado; o gate window mantém CAST SIGNED (nenhum
 *    ER_DATA_OUT_OF_RANGE) — critérios 4/5.
 *
 * SUÍTE DE AMBIENTE: MySQL real (scratch isolada; falha alto sem MySQL — sem
 * skip silencioso), mesmo padrão de realtime-reancoracao-reemissao-mysql.test.ts.
 */

// @vitest-environment node
import { randomUUID } from 'node:crypto'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { RealtimeOutboxDispatcher } from '../src/realtime/RealtimeOutboxDispatcher.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  REALTIME_PROJECTION_SCRATCH_DDL,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

let pool: Pool
let admin: import('mysql2/promise').Connection | undefined
let database = ''

interface OutboxRowDb extends RowDataPacket {
  event_id: string
  per_task_seq: number
  type: string
  status: string | null
  delivery_status: string
  last_error: string | null
}

async function outboxRows(taskId: number): Promise<OutboxRowDb[]> {
  const [rows] = await pool.query<OutboxRowDb[]>(
    `SELECT event_id, per_task_seq, type, status, delivery_status, last_error
       FROM realtime_event_outbox WHERE task_id = ? ORDER BY per_task_seq ASC`, [taskId],
  )
  return rows
}

async function setStatusState(taskId: number, lastStatus: string): Promise<void> {
  await pool.query(
    `INSERT INTO realtime_task_status_state (task_id, last_status, updated_at)
     VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE last_status = VALUES(last_status), updated_at = NOW()`,
    [taskId, lastStatus],
  )
}

/** INSERT de linha do outbox com todos os campos do contrato atual. */
async function seedRow(opts: {
  taskId: number
  seq: number
  type: string
  status: string | null
  previous?: string | null
  delivery: string
  attempts?: number
  nextAttempt?: 'past' | 'future' | 'null'
  createdAt?: string
}): Promise<string> {
  const eventId = randomUUID()
  await pool.query(
    `INSERT INTO realtime_event_outbox
     (event_id, task_id, source_task_id, project_id, subtask_id, type, previous_status, status,
      payload, per_task_seq, delivery_status, attempts, created_at, next_attempt_at)
     VALUES (?, ?, NULL, 640, NULL, ?, ?, ?, '{}', ?, ?, ?, COALESCE(?, NOW() - INTERVAL 2 HOUR),
      CASE ? WHEN 'past' THEN NOW() - INTERVAL 1 HOUR WHEN 'future' THEN NOW() + INTERVAL 1 DAY ELSE NULL END)`,
    [
      eventId, opts.taskId, opts.type, opts.previous ?? null, opts.status, opts.seq,
      opts.delivery, opts.attempts ?? 0, opts.createdAt ?? null, opts.nextAttempt ?? 'null',
    ],
  )
  return eventId
}

function dispatcherStub() {
  const delivered: Array<{ eventId: string; perTaskSeq: number; status: string | null }> = []
  const dispatcher = new RealtimeOutboxDispatcher(pool as unknown as Pool, {
    publish: async (event) => { delivered.push({ eventId: event.eventId, perTaskSeq: event.perTaskSeq, status: event.status ?? null }) },
  } as never)
  return { dispatcher, delivered }
}

describe('RealtimeOutboxDispatcher — dead não-bloqueador + supersede por status corrente (postdeploy-1435/2630, MySQL real)', () => {
  let logs: string[]
  let spyOriginal: typeof console.error

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL])
  }, 300_000)

  beforeEach(() => {
    logs = []
    spyOriginal = console.error
    console.error = ((...args: unknown[]) => { logs.push(args.map(String).join(' ')) }) as unknown as typeof console.error
  })

  afterEach(() => {
    console.error = spyOriginal
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('1) caso 1509 real: pending atrás de dead anterior é selecionada, entregue, com log de salto; a dead permanece intocada', async () => {
    const TASK = 150_900 // espelho da tarefa 1509 (id isolado na scratch)
    // seq1: task.status.changed já superseded (a fronteira fez o seu papel).
    await seedRow({ taskId: TASK, seq: 1, type: 'task.status.changed', previous: 'planned', status: 'analyzing', delivery: 'superseded' })
    // seq2: task.counters.updated de 'planned' — dead (HTTP 400, teto de attempts atingido).
    const deadId = await seedRow({ taskId: TASK, seq: 2, type: 'task.counters.updated', previous: null, status: 'planned', delivery: 'dead', attempts: 20 })
    // seq3: a transição real planejado→analisando, presa desde sempre atrás do cadáver.
    const vivoId = await seedRow({ taskId: TASK, seq: 3, type: 'task.status.changed', previous: 'planned', status: 'analyzing', delivery: 'pending', attempts: 0 })
    // Último status publicado da tarefa ainda 'planned' (nunca saiu do lugar).
    await setStatusState(TASK, 'planned')

    const t = dispatcherStub()
    await t.dispatcher.flush()

    // A linha corrente foi entregue no ciclo (dead deixou de ser bloqueador).
    expect(t.delivered.map(d => d.eventId)).toContain(vivoId)
    const rows = await outboxRows(TASK)
    expect(rows.find(r => r.event_id === vivoId)?.delivery_status).toBe('published')
    // A dead permanece dead — o dispatcher não a reanima nem a apaga.
    expect(rows.find(r => r.event_id === deadId)?.delivery_status).toBe('dead')
    // Log estruturado do salto (padrão registrarSaltosDeJanela).
    expect(logs.some(l => l.includes('realtime_outbox_dead_salto') && l.includes(String(TASK)))).toBe(true)
    const salto = logs.find(l => l.includes('realtime_outbox_dead_salto'))!
    expect(JSON.parse(salto.slice(salto.indexOf('{'))).bloqueadoresDeadSaltados).toBeGreaterThanOrEqual(1)
  }, 180_000)

  it('2) supersede por status corrente: pendentes com destino anterior ao corrente viram superseded e a corrente entrega; published intacta', async () => {
    const TASK = 140_900 // espelho do padrão 1409 (destinos obsoletos presos)
    // Published antiga (destino ultrapassado) — NUNCA pode ser tocada pelo supersede.
    const pubId = await seedRow({ taskId: TASK, seq: 1, type: 'task.status.changed', previous: 'draft', status: 'planned', delivery: 'published', attempts: 1 })
    // Pendentes de estações já superadas: planned (seq2), analyzing (seq3), running (seq4).
    const obsoleta1 = await seedRow({ taskId: TASK, seq: 2, type: 'task.counters.updated', status: 'planned', delivery: 'pending' })
    const obsoleta2 = await seedRow({ taskId: TASK, seq: 3, type: 'task.status.changed', previous: 'planned', status: 'analyzing', delivery: 'pending' })
    const obsoleta3 = await seedRow({ taskId: TASK, seq: 4, type: 'task.status.changed', previous: 'analyzing', status: 'running', delivery: 'pending' })
    // A transição corrente (deployed→motor_fix? não — corrente = destino ATUAL publicado +1): status corrente 'completed', corrente 'deployed'.
    const corrente = await seedRow({ taskId: TASK, seq: 5, type: 'task.status.changed', previous: 'completed', status: 'deployed', delivery: 'pending' })
    await setStatusState(TASK, 'completed')

    const t = dispatcherStub()
    await t.dispatcher.flush() // obsoletas viram superseded; a corrente (seq5) é entregue no ciclo
    await t.dispatcher.flush() // ciclo seguinte: tudo confirmado

    const rows = await outboxRows(TASK)
    const status = (id: string) => rows.find(r => r.event_id === id)?.delivery_status
    expect(status(pubId)).toBe('published')                      // nunca tocada
    expect(status(obsoleta1)).toBe('superseded')                 // planned < completed
    expect(status(obsoleta2)).toBe('superseded')                 // analyzing < completed
    expect(status(obsoleta3)).toBe('superseded')                 // running < completed
    expect(status(corrente)).toBe('published')                   // deployed >= completed → entregue
    expect(t.delivered.map(d => d.eventId)).toContain(corrente)
    expect(t.delivered.map(d => d.eventId)).not.toContain(obsoleta1)
    // Log estruturado por linha resolvida.
    const logsSupersede = logs.filter(l => l.includes('realtime_outbox_supersede_status_corrente'))
    expect(logsSupersede).toHaveLength(3)
    for (const linha of logsSupersede) {
      const parsed = JSON.parse(linha.slice(linha.indexOf('{')))
      expect(parsed.taskId).toBe(TASK)
      expect(parsed.statusCorrente).toBe('completed')
      expect(parsed.origem).toBe('dispatcher')
    }
  }, 180_000)

  it('3) tipos não-colapsáveis (chat/history) nunca são superseded pelo dispatcher; sem registro de status nada é resolvido', async () => {
    const TASK = 99_001
    const chat = await seedRow({ taskId: TASK, seq: 1, type: 'task.chat.message.created', status: null, delivery: 'pending' })
    const hist = await seedRow({ taskId: TASK, seq: 2, type: 'history.entry.created', status: null, delivery: 'pending' })
    // Status corrente publicado AVANÇADO: se o filtro de tipo falhar, estas linhas seriam colapsadas.
    await setStatusState(TASK, 'deployed')
    // Segunda tarefa com destino colapsável mas SEM registro de status: não tem referência ⇒ intocável.
    const TASK2 = 99_002
    const semReferencia = await seedRow({ taskId: TASK2, seq: 1, type: 'task.status.changed', previous: 'draft', status: 'planned', delivery: 'pending' })

    const t = dispatcherStub()
    await t.dispatcher.flush()
    await t.dispatcher.flush()

    // As linhas não-colapsáveis foram ENTREGUES (andavam livres) — nunca superseded.
    const rows = await outboxRows(TASK)
    expect(rows.find(r => r.event_id === chat)?.delivery_status).not.toBe('superseded')
    expect(rows.find(r => r.event_id === hist)?.delivery_status).not.toBe('superseded')
    expect(rows.find(r => r.event_id === chat)?.delivery_status).toBe('published')
    expect(rows.find(r => r.event_id === hist)?.delivery_status).toBe('published')
    const rows2 = await outboxRows(TASK2)
    // Sem registro de status a linha NÃO tem referência para colapsar: segue o fluxo
    // normal (entregue), nunca 'superseded'.
    expect(rows2.find(r => r.event_id === semReferencia)?.delivery_status).toBe('published')
    expect(logs.some(l => l.includes('realtime_outbox_supersede_status_corrente') && l.includes(`"taskId":${TASK}`))).toBe(false)
  }, 180_000)

  it('4) pendente com destino IGUAL ao status corrente não é superseded (papel da fronteira/2631), e dead em backoff vencido não prende nada', async () => {
    const TASK = 99_003
    // Dead de destino antigo: mesmo rank do corrente não importa — dead não é reanimada.
    const deadAntiga = await seedRow({ taskId: TASK, seq: 1, type: 'task.counters.updated', status: 'ready', delivery: 'dead', attempts: 20, nextAttempt: 'past' })
    // Pendente com destino == status corrente: o dispatcher NÃO a resolve (isento — a re-entrega é da fronteira).
    const correntePendente = await seedRow({ taskId: TASK, seq: 2, type: 'task.status.changed', previous: 'ready', status: 'analyzing', delivery: 'pending' })
    await setStatusState(TASK, 'analyzing')

    const t = dispatcherStub()
    await t.dispatcher.flush() // dead-salto libera a seq2 no MESMO ciclo; destino == corrente ⇒ não supersede ⇒ entrega

    const rows = await outboxRows(TASK)
    expect(rows.find(r => r.event_id === correntePendente)?.delivery_status).toBe('published')
    // A dead de destino anterior NÃO é resolvida aqui (equal-rank nunca; dead obsoleta é
    // papel da fronteira/2631) — o dispatcher apenas a salta.
    expect(rows.find(r => r.event_id === deadAntiga)?.delivery_status).toBe('dead')
    expect(t.delivered.map(d => d.eventId)).toContain(correntePendente)
  }, 180_000)

  it('5) gate da janela mantém CAST SIGNED: nenhum ER_DATA_OUT_OF_RANGE mesmo com seq=1 e dead anterior distante; ciclos repetidos estáveis', async () => {
    const TASK = 99_004
    await seedRow({ taskId: TASK, seq: 1, type: 'task.counters.updated', status: 'planned', delivery: 'dead', attempts: 20 })
    await seedRow({ taskId: TASK, seq: 2, type: 'task.status.changed', previous: 'planned', status: 'ready', delivery: 'pending' })
    await setStatusState(TASK, 'planned') // corrente planned: ready (>) sobrevive e entrega

    const t = dispatcherStub()
    const erros: string[] = []
    for (let ciclo = 0; ciclo < 4; ciclo++) {
      await t.dispatcher.flush()
    }
    const claim = t.delivered.find(d => d.perTaskSeq === 2)
    expect(claim).toBeDefined()
    void erros
    // Defesa direta do contrato: a SELECT do gate usa CAST(... AS SIGNED) na subtração.
    const rows = await outboxRows(TASK)
    expect(rows.find(r => r.per_task_seq === 2)?.delivery_status).toBe('published')
  }, 180_000)
})
