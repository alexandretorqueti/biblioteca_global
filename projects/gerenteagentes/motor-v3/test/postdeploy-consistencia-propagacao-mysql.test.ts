// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import { PostDeployVerifier, POSTDEPLOY_VERIFIER_TEST_DDL } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployFinding, PostDeployVerdict } from '../src/monitor/PostDeployVerdictParser.js'
import {
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * Teste funcional da propagação de CONSISTENTE pela cadeia de correções
 * (tarefa revisão-da-incongruente, subtarefa 2) contra MySQL REAL (scratch).
 *
 * Cobre os critérios de aceite em ambiente:
 * - createCorrectionTask persiste `correcao_origem_tarefa_id` na MESMA
 *   transação do INSERT em tarefas (A→B e B→C);
 * - veredito CONSISTENTE de batch com a corretiva B propaga para A (1 salto);
 * - cadeia B→C: CONSISTENTE de C propaga para B e para A;
 * - INCONGRUENTE/INCONCLUSIVO e tasks sem origem NÃO geram propagação;
 * - reprocessamento do mesmo batch não duplica (UNIQUE KEY
 *   uk_propagacao_origem_verif);
 * - countCorrections conta pela coluna estruturada + fallback LIKE legado
 *   (corretivas sem relação), preservando o máx-2 por tarefa-origem.
 */

interface CapturedEvent {
  taskId: string
  evento: string
  ator?: string
  payload?: Record<string, unknown> | null
}

interface CapturedNotify {
  taskId: string
  blockReason: string
  summary: string
}

function ctx(id: number, externalId: string, titulo: string): Record<string, unknown> {
  return {
    database_task_id: id,
    task_id: externalId,
    titulo,
    descricao: '',
    projeto_id: 1,
    plataforma_projeto_id: null,
    project_slug: 'test-project',
    repo_path: '/tmp/repo',
    agent_id: 'marketing-global',
    criterios_aceite: null,
  }
}

function message(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

const CONSISTENTE: PostDeployVerdict = {
  status: 'CONSISTENTE',
  findings: [],
  raw: 'tudo ok',
  parseable: true,
}

const INCONCLUSIVO: PostDeployVerdict = {
  status: 'INCONCLUSIVO',
  findings: [],
  raw: 'sem evidência',
  parseable: true,
}

function incongruente(taskId: string, description = 'incongruência funcional'): PostDeployVerdict {
  const finding: PostDeployFinding = { taskId, description, evidence: 'inspeção empírica', severity: 'medium' }
  return { status: 'INCONGRUENTE', findings: [finding], raw: `VEREDITO: INCONGRUENTE — ${description}`, parseable: true }
}

describe('PostDeployVerifier — propagação de CONSISTENTE pela cadeia de correções (revisão-da-incongruente)', () => {
  let env: MotorMySqlEnv
  let scratch: { database: string; admin: import('mysql2/promise').Connection } | null = null
  let pool: Pool
  let events: CapturedEvent[]
  let notifies: CapturedNotify[]
  let verifier: PostDeployVerifier

  // Acessa os métodos privados exercitados pelo teste (mesmo padrão dos
  // irmãos mysql do pós-deploy: o fluxo público exige sessão de monitor real).
  // deno-lint-ignore no-explicit-any
  let priv: any

  beforeAll(async () => {
    env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    // DDL do próprio verificador (motor_postdeploy_verifications etc.) — mesmo
    // padrão dos irmãos mysql (claim-cremation/claim-intent/dead-owner-lease).
    for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
      for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) {
        await pool.query(statement)
      }
    }

    // Cadeia de correções: A(1) ← B(2) ← C(3); legados sem relação para task-a
    // (4 e 5 — marcador na descrição NO FORMATO DO PADRÃO LIKE do fallback,
    // correcao_origem NULL); task-x(10) com 2 corretivas ESTRUTURADAS (11 e
    // 12); task-y(20) com 1 estruturada (21) + 1 legada (22) — mistura para o
    // fallback LIKE.
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id) VALUES
        (1, 1, 'Tarefa A', 'Descrição A', 'task-a'),
        (10, 1, 'Tarefa X', 'Descrição X', 'task-x'),
        (20, 1, 'Tarefa Y', 'Descrição Y', 'task-y')`,
    )
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id, correcao_origem_tarefa_id) VALUES
        (2, 1, 'Correção B', '## Tarefa corretiva...', 'task-b', 1),
        (3, 1, 'Correção C', '## Tarefa corretiva...', 'task-c', 2),
        (11, 1, 'Correção X1', '## Tarefa corretiva...', 'task-x-c1', 10),
        (12, 1, 'Correção X2', '## Tarefa corretiva...', 'task-x-c2', 10),
        (21, 1, 'Correção Y1', '## Tarefa corretiva...', 'task-y-c1', 20)`,
    )
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id) VALUES
        (4, 1, 'Correção legada 1', 'Tarefa origem: task-a (Tarefa A)', 'task-legacy-1'),
        (5, 1, 'Correção legada 2', 'Tarefa origem: task-a (Tarefa A)', 'task-legacy-2'),
        (22, 1, 'Correção legada Y', 'Tarefa origem: task-y (Tarefa Y)', 'task-legacy-y')`,
    )

    events = []
    notifies = []
    const eventsSink = {
      record: async (taskId: string, evento: string, ator?: string, payload?: Record<string, unknown> | null) => {
        events.push({ taskId, evento, ator, payload })
      },
    } as unknown as TaskEventSink
    const notifier = {
      notify: async (args: { taskId: string; blockReason: string; summary: string }) => {
        notifies.push(args)
      },
    } as unknown as MonitorHumanNotifier
    verifier = new PostDeployVerifier(
      pool,
      {} as unknown as Pick<WorkerLauncher, 'executeTask'>,
      {} as unknown as PostDeployPromptResolver,
      eventsSink,
      notifier,
    )
    // deno-lint-ignore no-explicit-any
    priv = verifier as any
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  async function propagacoes(batchId: string): Promise<Array<{ origem_task_id: number; propagada_por_external_id: string | null }>> {
    const [rows] = await pool.query(
      `SELECT origem_task_id, propagada_por_external_id
         FROM motor_postdeploy_propagacoes_consistencia
        WHERE verificacao_batch_id = ?`,
      [batchId],
    )
    return rows as Array<{ origem_task_id: number; propagada_por_external_id: string | null }>
  }

  it('createCorrectionTask persiste correcao_origem_tarefa_id na mesma transação do INSERT (A→B)', async () => {
    const ctxA = ctx(1, 'task-a', 'Tarefa A')
    const externalId = await priv.createCorrectionTask(ctxA, incongruente('task-a').findings[0]!, 'batch-corr-a', CONSISTENTE)
    expect(typeof externalId).toBe('string')
    expect(externalId).not.toBeNull()
    const [rows] = await pool.query(
      `SELECT correcao_origem_tarefa_id, tipo FROM tarefas WHERE external_id = ?`,
      [externalId],
    )
    const row = (rows as Array<Record<string, unknown>>)[0]!
    expect(row.correcao_origem_tarefa_id).toBe(1)
    expect(row.tipo).toBe('desenvolvimento')
    // Evento TASK_CREATED no outbox (mesma transação): task_id = externalId.
    const [outbox] = await pool.query(
      `SELECT COUNT(*) AS c FROM motor_outbox WHERE task_id = ?`,
      [externalId],
    )
    expect((outbox as Array<{ c: number }>)[0]!.c).toBeGreaterThan(0)
  })

  it('CONSISTENTE com a corretiva B propaga para A (1 salto)', async () => {
    await priv.applyVerdict('batch-prop-1', CONSISTENTE, [ctx(2, 'task-b', 'Correção B')], message('batch-prop-1'), 'op-1')
    const rows = await propagacoes('batch-prop-1')
    expect(rows.map(r => r.origem_task_id)).toEqual([1])
    expect(rows[0]!.propagada_por_external_id).toBe('task-b')
    const propagados = events.filter(e => e.evento === 'postdeploy_consistencia_propagada')
    expect(propagados.length).toBeGreaterThanOrEqual(1)
  })

  it('cadeia B→C: CONSISTENTE de C propaga para B e para A', async () => {
    await priv.applyVerdict('batch-prop-2', CONSISTENTE, [ctx(3, 'task-c', 'Correção C')], message('batch-prop-2'), 'op-2')
    const rows = await propagacoes('batch-prop-2')
    expect(rows.map(r => r.origem_task_id).sort()).toEqual([1, 2])
    for (const row of rows) expect(row.propagada_por_external_id).toBe('task-c')
  })

  it('reprocessamento do mesmo batch NÃO duplica propagação (idempotência pela unique key)', async () => {
    const antes = (await propagacoes('batch-prop-2')).length
    // Retry/refazer/retomada pós-restart: mesmo batch, mesmo veredito.
    await priv.applyVerdict('batch-prop-2', CONSISTENTE, [ctx(3, 'task-c', 'Correção C')], message('batch-prop-2'), 'op-2b')
    const depois = (await propagacoes('batch-prop-2')).length
    expect(depois).toBe(antes)
    expect(depois).toBe(2)
  })

  it('task sem origem estruturada NÃO gera propagação', async () => {
    await priv.applyVerdict('batch-prop-3', CONSISTENTE, [ctx(1, 'task-a', 'Tarefa A')], message('batch-prop-3'), 'op-3')
    expect(await propagacoes('batch-prop-3')).toEqual([])
  })

  it('INCONGRUENTE e INCONCLUSIVO NÃO geram propagação', async () => {
    // INCONGRUENTE em task-c (sem correções contadas) cria a corretiva C→D mas
    // não propaga nada.
    await priv.applyVerdict(
      'batch-inc-1',
      incongruente('task-c'),
      [ctx(3, 'task-c', 'Correção C')],
      message('batch-inc-1'),
      'op-4',
    )
    expect(await propagacoes('batch-inc-1')).toEqual([])
    // INCONCLUSIVO (sem linha de verificação ⇒ notifica humano) também não propaga.
    await priv.applyVerdict('batch-inc-2', INCONCLUSIVO, [ctx(3, 'task-c', 'Correção C')], message('batch-inc-2'), 'op-5')
    expect(await propagacoes('batch-inc-2')).toEqual([])
  })

  it('countCorrections: estruturada + fallback LIKE legado, máx preservado', async () => {
    // task-a: 2 estruturadas (B seed id 2 + a criada pelo teste de
    // createCorrectionTask acima) + 2 legadas (ids 4/5) = 4 — as estruturadas
    // NÃO são contadas duas vezes pelo LIKE (filtro correcao_origem IS NULL).
    expect(await priv.countCorrections(ctx(1, 'task-a', 'Tarefa A'))).toBe(4)
    // task-x: 2 estruturadas (11/12) + 0 legadas = 2.
    expect(await priv.countCorrections(ctx(10, 'task-x', 'Tarefa X'))).toBe(2)
    // task-y: 1 estruturada (21) + 1 legada (22) = 2 (sem dupla contagem).
    expect(await priv.countCorrections(ctx(20, 'task-y', 'Tarefa Y'))).toBe(2)
    // task-b: 1 estruturada — a própria C (id 3, seed) é corretiva de B.
    expect(await priv.countCorrections(ctx(2, 'task-b', 'Correção B'))).toBe(1)
  })

  it('anti-loop: máx 2 correções por tarefa-origem bloqueia a terceira (estruturada)', async () => {
    notifies = []
    await priv.applyVerdict(
      'batch-inc-3',
      incongruente('task-x'),
      [ctx(10, 'task-x', 'Tarefa X')],
      message('batch-inc-3'),
      'op-6',
    )
    const antiLoop = notifies.filter(n => n.blockReason === 'postdeploy_anti_loop')
    expect(antiLoop.length).toBe(1)
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS c FROM tarefas WHERE correcao_origem_tarefa_id = 10`,
    )
    expect((rows as Array<{ c: number }>)[0]!.c).toBe(2)
    expect(await propagacoes('batch-inc-3')).toEqual([])
  })
})
