// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool, PoolConnection } from 'mysql2/promise'
import { PostDeployVerifier, buildCorrectionExternalId } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { PostDeployFinding, PostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'

/**
 * Tarefa 1523 (subtarefa 2) — testes de contrato do NOVO nascimento da tarefa
 * corretiva do pós-deploy (despausada + auto_start=1) e da idempotência por
 * external_id já vigente.
 *
 * Complementa (não duplica) `postdeploy-correction-autostart.test.ts`
 * (subtarefa 1) com as asserções que falham CONTRA o código antigo
 * (paused_at=NOW(), auto_start omitido):
 * (a) SQL do INSERT: coluna `auto_start` presente com literal 1 e `paused_at`
 *     com NULL — e a prova negativa de que NÃO existe mais `paused_at`
 *     recebendo NOW() no VALUES;
 * (b) os dois eventos do outbox (TASK_CREATED → TASK_RESUME_REQUESTED)
 *     publicado DENTRO da mesma transação que o INSERT, com commit único e
 *     sem rollback (ordem begin → tarefas → outbox×2 → commit);
 * (c) idempotência por external_id já vigente: formato canônico determinístico
 *     `postdeploy-{hash8(batch)}-{taskId}-{sev}-{ms}` (≤64 bytes) preservado, e
 *     redelivery com external_id duplicado (ER_DUP_ENTRY) faz a transação
 *     INTEIRA rollback — nenhum outbox do lote duplicado sobrevive;
 * (d) regressão anti-loop/yield/propagação é coberta pela execução das suítes
 *     postdeploy-* relacionadas (relatório da subtarefa) — aqui entra a
 *     asserção de que o vínculo `correcao_origem_tarefa_id` (fonte do
 *     countCorrections anti-loop) continua no INSERT com o param da origem.
 */

const BATCH_ID = 'batch-contrato-s2-1523'
const ORIGEM_DATABASE_ID = 42
const ORIGEM_TASK_ID = 'task-p9-4321'

interface CapturedQuery {
  sql: string
  params: unknown[]
  order: number
}

function createCaptureConnection(captured: CapturedQuery[], opts?: { duplicateExternalIds?: Set<string> }) {
  let order = 0
  const seenExternalIds = new Set<string>(opts?.duplicateExternalIds ?? [])
  const conn = {
    beginTransaction: vi.fn(async () => {
      captured.push({ sql: 'BEGIN', params: [], order: order++ })
    }),
    commit: vi.fn(async () => {
      captured.push({ sql: 'COMMIT', params: [], order: order++ })
    }),
    rollback: vi.fn(async () => {
      captured.push({ sql: 'ROLLBACK', params: [], order: order++ })
    }),
    release: vi.fn(() => {}),
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const p = (params as unknown[]) ?? []
      captured.push({ sql: String(sql), params: p, order: order++ })
      if (String(sql).toLowerCase().includes('insert into tarefas')) {
        const externalId = String(p[0])
        if (seenExternalIds.has(externalId)) {
          const err = new Error(`Duplicate entry '${externalId}' for key 'tarefas.external_id'`) as Error & { code: string }
          err.code = 'ER_DUP_ENTRY'
          throw err
        }
        seenExternalIds.add(externalId)
        return [{ insertId: 987, affectedRows: 1 }] as never
      }
      return [{ affectedRows: 1 }] as never
    }),
  }
  const pool = {
    getConnection: vi.fn(async () => conn),
  } as unknown as Pool
  return { conn: conn as unknown as PoolConnection, pool }
}

interface OriginCtx {
  database_task_id: number
  task_id: string
  titulo: string
  descricao: string
  projeto_id: number
  plataforma_projeto_id: number | null
  project_slug: string
  repo_path: string
  agent_id: string
  criterios_aceite: string | null
}

function originCtx(): OriginCtx {
  return {
    database_task_id: ORIGEM_DATABASE_ID,
    task_id: ORIGEM_TASK_ID,
    titulo: 'Tarefa origem contrato',
    descricao: 'Descrição da origem',
    projeto_id: 7,
    plataforma_projeto_id: null,
    project_slug: 'proj-x',
    repo_path: '/tmp/repo',
    agent_id: 'marketing-global',
    criterios_aceite: null,
  }
}

const FINDING: PostDeployFinding = {
  taskId: ORIGEM_TASK_ID,
  description: 'Coluna nova sem migration correspondente.',
  evidence: 'SHOW COLUMNS sem a coluna do schema.',
  severity: 'high',
}

const VERDICT: PostDeployVerdict = {
  status: 'INCONGRUENTE',
  findings: [FINDING],
  raw: 'VEREDITO: INCONGRUENTE — coluna ausente',
  parseable: true,
}

type CorrectionTaskFn = (
  originTask: ReturnType<typeof originCtx>,
  finding: PostDeployFinding,
  batchId: string,
  verdict: PostDeployVerdict,
) => Promise<string | null>

function makeVerifier(pool: Pool) {
  const verifier = new PostDeployVerifier(
    pool,
    {} as unknown as Pick<WorkerLauncher, 'executeTask'>,
    {} as unknown as PostDeployPromptResolver,
    { record: vi.fn(async () => {}) } as unknown as TaskEventSink,
    { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier,
  )
  const priv = verifier as unknown as { createCorrectionTask: CorrectionTaskFn }
  return { verifier, createCorrectionTask: priv.createCorrectionTask.bind(priv) }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('1523/s2 (a) INSERT do novo nascimento: auto_start=1 e paused_at NULL', () => {
  it('colunas e literais: auto_start presente com 1, paused_at com NULL, sem NOW() em paused_at', async () => {
    const captured: CapturedQuery[] = []
    const { pool } = createCaptureConnection(captured)
    const { createCorrectionTask } = makeVerifier(pool)

    const externalId = await createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    expect(externalId).toBeTruthy()

    const insert = captured.find(q => q.sql.toLowerCase().includes('insert into tarefas'))
    expect(insert, 'INSERT em tarefas deveria ter sido emitido').toBeTruthy()
    const sql = insert!.sql

    // Lista de colunas contém auto_start ANTES de paused_at (contrato do novo nascimento).
    expect(sql).toMatch(/\bauto_start\b/)
    expect(sql).toMatch(/auto_start,\s*paused_at,/)
    // Values: os dois literais do contrato — 1 e NULL.
    expect(sql).toMatch(/,\s*1,\s*NULL,/)
    // PROVA NEGATIVA contra o código antigo: paused_at jamais recebe NOW().
    expect(sql).not.toMatch(/paused_at,\s*created_at,\s*updated_at\)?\s*\n?\s*VALUES[\s\S]*NOW\(\),\s*NOW\(\),\s*NOW\(\)/)
    expect(sql).not.toMatch(/\?\s*,\s*NOW\(\),\s*NOW\(\),\s*NOW\(\)/)
    // Params: os 5 canônicos (external_id, projeto_id, titulo, descricao, correcao_origem) —
    // auto_start/paused_at são literais, não placeholders.
    expect(insert!.params).toHaveLength(5)
    expect(insert!.params[0]).toBe(externalId)
    expect(insert!.params[1]).toBe(7)
    expect(insert!.params[4]).toBe(ORIGEM_DATABASE_ID)
  })

  it('vínculo correcao_origem_tarefa_id segue no INSERT (fonte do anti-loop countCorrections)', async () => {
    const captured: CapturedQuery[] = []
    const { pool } = createCaptureConnection(captured)
    const { createCorrectionTask } = makeVerifier(pool)

    await createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    const insert = captured.find(q => q.sql.toLowerCase().includes('insert into tarefas'))!
    expect(insert.sql).toMatch(/correcao_origem_tarefa_id/)
    expect(insert.params).toContain(ORIGEM_DATABASE_ID)
  })
})

describe('1523/s2 (b) outbox TASK_CREATED + TASK_RESUME_REQUESTED na MESMA transação com commit', () => {
  it('ordem begin → INSERT tarefas → outbox×2 → commit, sem rollback', async () => {
    const captured: CapturedQuery[] = []
    const { conn, pool } = createCaptureConnection(captured)
    const { createCorrectionTask } = makeVerifier(pool)

    const externalId = await createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    expect(externalId).toBeTruthy()

    const begin = captured.find(q => q.sql === 'BEGIN')!
    const commit = captured.find(q => q.sql === 'COMMIT')!
    const rollback = captured.find(q => q.sql === 'ROLLBACK')
    const insertIdx = captured.find(q => q.sql.toLowerCase().includes('insert into tarefas'))!.order
    const outbox = captured.filter(q => q.sql.toLowerCase().includes('insert into motor_outbox'))

    expect(rollback, 'transação de sucesso não pode fazer rollback').toBeUndefined()
    expect(begin.order).toBeLessThan(insertIdx)
    expect(outbox).toHaveLength(2)
    expect(insertIdx).toBeLessThan(outbox[0]!.order)
    expect(outbox[1]!.order).toBeLessThan(commit.order)
    expect(conn.commit).toHaveBeenCalledTimes(1)

    expect(outbox[0]!.params[1]).toBe('TASK_CREATED')
    expect(outbox[1]!.params[1]).toBe('TASK_RESUME_REQUESTED')
    // Ambos apontam para a tarefa recém-nascida (jamais uma tarefa pausada de fora).
    expect(outbox[0]!.params[3]).toBe(externalId)
    expect(outbox[1]!.params[3]).toBe(externalId)
    // Encadeamento causal preservado.
    expect(outbox[1]!.params[7]).toBe(outbox[0]!.params[0])
  })
})

describe('1523/s2 (c) idempotência por external_id já vigente', () => {
  it('formato canônico determinístico preservado: postdeploy-{hash8}-{taskId}-{sev}-{ms} ≤64 bytes', () => {
    const FIXED_TS = 1_700_000_000_000
    const a = buildCorrectionExternalId({ batchId: BATCH_ID, databaseTaskId: ORIGEM_DATABASE_ID, severity: 'high', timestampMs: FIXED_TS })
    const b = buildCorrectionExternalId({ batchId: BATCH_ID, databaseTaskId: ORIGEM_DATABASE_ID, severity: 'high', timestampMs: FIXED_TS })
    expect(a).toBe(b)
    expect(a).toMatch(/^postdeploy-[0-9a-f]{8}-42-high-\d{13}$/)
    expect(Buffer.byteLength(a, 'utf8')).toBeLessThanOrEqual(64)
  })

  it('redelivery na mesma instância de tempo repro-duz o MESMO external_id no INSERT (chave de idempotência estável)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    const captured: CapturedQuery[] = []
    const { pool } = createCaptureConnection(captured)
    const { createCorrectionTask } = makeVerifier(pool)

    const idA = await createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    expect(idA).toBeTruthy()
    // 2ª chamada com (batch, origem, severidade, ms) idênticos: a chave canônica
    // é recomposta igual — é ela que colide na unique de tarefas.external_id.
    const idB = await createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    const inserts = captured.filter(q => q.sql.toLowerCase().includes('insert into tarefas'))
    expect(inserts).toHaveLength(2)
    expect(inserts[1]!.params[0]).toBe(inserts[0]!.params[0])
    // A colisão derruba o 2º lote (retorna null) — ver caso seguinte.
    expect(idB).toBeNull()
    // O lote duplicado não acrescentou outbox (2 do 1º lote, nada do 2º).
    expect(captured.filter(q => q.sql.toLowerCase().includes('insert into motor_outbox'))).toHaveLength(2)
    expect(nowSpy).toHaveBeenCalled()
  })

  it('rollback total na colisão: transação do lote duplicado não publica evento nem comita', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    const captured: CapturedQuery[] = []
    const { conn, pool } = createCaptureConnection(captured)
    const { createCorrectionTask } = makeVerifier(pool)

    const firstPass = await createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    expect(firstPass).toBeTruthy()
    const outboxAfterFirst = captured.filter(q => q.sql.toLowerCase().includes('insert into motor_outbox')).length
    expect(outboxAfterFirst).toBe(2)

    // Redelivery do MESMO batch/finding ⇒ mesmo external_id ⇒ chave única viola.
    const resultado = await createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    expect(resultado).toBeNull()

    expect(conn.rollback).toHaveBeenCalledTimes(1)
    expect(conn.commit).toHaveBeenCalledTimes(1) // só o do primeiro lote
    // Nenhum evento novo foi publicado pelo lote duplicado.
    const outboxAfterRedelivery = captured.filter(q => q.sql.toLowerCase().includes('insert into motor_outbox')).length
    expect(outboxAfterRedelivery).toBe(2)
  })
})
