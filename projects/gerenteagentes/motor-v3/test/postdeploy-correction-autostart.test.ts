// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool, PoolConnection } from 'mysql2/promise'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { PostDeployFinding, PostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'

/**
 * Tarefa 1523 (subtarefa 1) — tarefa corretiva do pós-deploy nasce DESPAUSADA
 * com auto_start=1.
 *
 * Antes: o INSERT de `createCorrectionTask` gravava `paused_at=NOW()` e omitia
 * `auto_start` (default 0). O TASK_RESUME_REQUESTED publicado na mesma
 * transação era rejeitado pelo coordenador (task_paused) — o mesmo modo de
 * falha do incidente 1247, que o DeployRepository (deployfix-) já tratava com
 * `auto_start=1, paused_at=NULL`. Este teste congela o novo contrato:
 * - SQL do INSERT: coluna `auto_start` com valor 1 e `paused_at` com NULL;
 * - outbox: TASK_CREATED → TASK_RESUME_REQUESTED na mesma transação, com os
 *   executionIds `postdeploy-<batch>` / `postdeploy-resume-<batch>`;
 * - external_id/titulo/descricao (composeCorrectionTaskInsert) e
 *   correcao_origem_tarefa_id inalterados.
 */

const BATCH_ID = 'batch-autostart-1523'

interface CapturedQuery {
  sql: string
  params: unknown[]
}

function createCaptureConnection(captured: CapturedQuery[]) {
  const conn = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(() => {}),
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      captured.push({ sql: String(sql), params: (params as unknown[]) ?? [] })
      if (String(sql).toLowerCase().includes('insert into tarefas')) {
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
    database_task_id: 42,
    task_id: 'task-p9-1234',
    titulo: 'Tarefa origem',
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
  taskId: 'task-p9-1234',
  description: 'Endpoint registrado mas ausente no controller.',
  evidence: 'rg sem correspondência em apps/api.',
  severity: 'high',
}

const VERDICT: PostDeployVerdict = {
  status: 'INCONGRUENTE',
  findings: [FINDING],
  raw: 'VEREDITO: INCONGRUENTE — endpoint ausente',
  parseable: true,
}

describe('PostDeployVerifier.createCorrectionTask — nasce despausada com auto_start=1 (tarefa 1523)', () => {
  it('INSERT em tarefas contém auto_start=1 e paused_at NULL (verificável na query capturada)', async () => {
    const captured: CapturedQuery[] = []
    const { pool } = createCaptureConnection(captured)
    const verifier = new PostDeployVerifier(
      pool,
      {} as unknown as Pick<WorkerLauncher, 'executeTask'>,
      {} as unknown as PostDeployPromptResolver,
      { record: vi.fn(async () => {}) } as unknown as TaskEventSink,
      { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier,
    )
    const priv = verifier as unknown as {
      createCorrectionTask(
        originTask: ReturnType<typeof originCtx>,
        finding: PostDeployFinding,
        batchId: string,
        verdict: PostDeployVerdict,
      ): Promise<string | null>
    }

    const externalId = await priv.createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)
    expect(externalId).toBeTruthy()

    const taskInsert = captured.find(q => q.sql.toLowerCase().includes('insert into tarefas'))
    expect(taskInsert, 'INSERT em tarefas deveria ter sido emitido').toBeTruthy()
    const sql = taskInsert!.sql

    // Colunas na ordem do contrato: … correcao_origem_tarefa_id, auto_start, paused_at, …
    expect(sql).toMatch(/correcao_origem_tarefa_id,\s*auto_start,\s*paused_at/)
    // Valores: … ?, 1, NULL, NOW(), NOW()) — auto_start literal 1, paused_at NULL
    expect(sql).toMatch(/'desenvolvimento',\s*\?,\s*1,\s*NULL,\s*NOW\(\),\s*NOW\(\)/)
    // Params continuam os 5 do composeCorrectionTaskInsert + vínculo de origem
    // (auto_start/paused_at são literais no SQL, não placeholders).
    expect(taskInsert!.params).toEqual([
      externalId,
      7, // projeto_id da origem
      expect.stringContaining('Correção pós-deploy:'),
      expect.stringContaining('## Tarefa corretiva criada pelo Monitor pós-deploy'),
      42, // correcao_origem_tarefa_id = database_task_id da origem
    ])
    expect((externalId as string).length).toBeLessThanOrEqual(64)
  })

  it('transação publica TASK_CREATED seguido de TASK_RESUME_REQUESTED no outbox com os mesmos executionIds', async () => {
    const captured: CapturedQuery[] = []
    const { conn, pool } = createCaptureConnection(captured)
    const verifier = new PostDeployVerifier(
      pool,
      {} as unknown as Pick<WorkerLauncher, 'executeTask'>,
      {} as unknown as PostDeployPromptResolver,
      { record: vi.fn(async () => {}) } as unknown as TaskEventSink,
      { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier,
    )
    const priv = verifier as unknown as {
      createCorrectionTask(
        originTask: ReturnType<typeof originCtx>,
        finding: PostDeployFinding,
        batchId: string,
        verdict: PostDeployVerdict,
      ): Promise<string | null>
    }

    const externalId = await priv.createCorrectionTask(originCtx(), FINDING, BATCH_ID, VERDICT)

    const outboxInserts = captured.filter(q => q.sql.toLowerCase().includes('insert into motor_outbox'))
    expect(outboxInserts).toHaveLength(2)
    // message_id, type, destination_queue, task_id, execution_id, payload_json, correlation_id, causation_id
    const created = outboxInserts[0]!.params
    const resume = outboxInserts[1]!.params
    expect(created[1]).toBe('TASK_CREATED')
    expect(created[3]).toBe(externalId)
    expect(created[4]).toBe(`postdeploy-${BATCH_ID}`)
    expect(created[5]).toContain('"actor":"monitor-pos-deploy"')
    expect(created[5]).toContain('"databaseTaskId":987')
    expect(created[5]).toContain('"originTaskId":"task-p9-1234"')
    expect(resume[1]).toBe('TASK_RESUME_REQUESTED')
    expect(resume[3]).toBe(externalId)
    expect(resume[4]).toBe(`postdeploy-resume-${BATCH_ID}`)
    expect(resume[5]).toContain('"resumedBy":"monitor-pos-deploy"')
    expect(resume[5]).toContain('"databaseTaskId":987')
    // causation_id do resume = message_id do created (mesmo contrato anterior)
    expect(resume[7]).toBe(created[0])
    // transação única: begin → commit, sem rollback
    expect(conn.beginTransaction).toHaveBeenCalledTimes(1)
    expect(conn.commit).toHaveBeenCalledTimes(1)
    expect(conn.rollback).not.toHaveBeenCalled()
  })
})
