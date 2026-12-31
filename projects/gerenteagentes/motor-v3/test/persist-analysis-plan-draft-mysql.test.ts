// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AnalysisOutcome } from '../src/analysis/AnalystReply.js'
import { DerivedTaskStatusResolver } from '../src/status/DerivedTaskStatus.js'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'
import {
  applyFeatureContextScratchSchema,
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  REALTIME_PROJECTION_SCRATCH_DDL,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task-p2-1400 (funcionalidade revisao-de-plano-analista), subtarefa 2485 — o branch de PLANO do
 * `persistAnalysis` passa a gravar DRAFT em `task_plan_reviews` sem materializar subtarefas nem virar `ready`.
 * SUÍTE DE AMBIENTE: MySQL real (database scratch isolada; falha alto sem MySQL — sem skip silencioso), mesmo padrão de block-wait-cancel-realtime-mysql.test.ts.
 * O que este teste trava (critérios de aceite da subtarefa):
 *  - análise com plano termina ⇒ ZERO linhas em `subtarefas`, derivado coerente ('analyzing' com claim ativo; nunca 'ready'), e UMA linha em `task_plan_reviews` com plano_do_analista completo ({subtasks, coverage}), veredito/materializado_em/consumido_em NULL;
 *  - log estruturado plan_draft_persisted emitido com contagem de subtarefas; replay com o MESMO analysis_execution_id não cria segundo draft (guarda adaptada + UNIQUE uk_task_plan_reviews_tarefa_execucao);
 *  - outcome.kind='questions' segue EXATAMENTE o comportamento antigo: nenhuma linha em task_plan_reviews, checkpoint de clarificação preservado;
 *  - outcome.kind='verification' segue o comportamento antigo: fato terminal completed escrito, nenhuma linha em task_plan_reviews criada.
 */

const env = resolveMotorMySqlEnv()
// A migration canônica é a FONTE do DDL no teste — fidelidade ao schema de produção sem cópia divergente.
const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0158_task_plan_reviews.sql', import.meta.url))

const CHATS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_chats\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned NULL,
  \`role\` varchar(20) NOT NULL,
  \`texto\` mediumtext NOT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const CHECKPOINTS_DDL = `CREATE TABLE IF NOT EXISTS \`analysis_clarification_checkpoints\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`round_number\` int NOT NULL DEFAULT 1,
  \`session_key\` varchar(300) NULL,
  \`runtime_session_id\` varchar(300) NULL,
  \`model\` varchar(200) NULL,
  \`model_attempt\` int NOT NULL DEFAULT 1,
  \`analysis_attempt_id\` varchar(100) NULL,
  \`analysis_execution_id\` varchar(200) NOT NULL,
  \`resume_execution_id\` varchar(200) NULL,
  \`analyst_session_id\` bigint unsigned NULL,
  \`questions\` json NOT NULL,
  \`summary\` text NULL,
  \`evidence\` json NULL,
  \`answer_chat_message_id\` bigint unsigned NULL,
  \`status\` varchar(30) NOT NULL DEFAULT 'awaiting_response',
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`answered_at\` timestamp NULL,
  \`updated_at\` timestamp NULL,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// insertClarificationCheckpoint lê a sessão do analista vinculada ao executionId — o scratch não provisiona esta tabela.
const ANALYST_SESSIONS_DDL = `CREATE TABLE IF NOT EXISTS \`analyst_task_sessions\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`analysis_execution_id\` varchar(200) NULL,
  \`session_key\` varchar(300) NULL,
  \`runtime_session_id\` varchar(300) NULL,
  \`model\` varchar(200) NULL,
  \`model_attempt\` int NOT NULL DEFAULT 1,
  \`analysis_attempt_id\` varchar(100) NULL,
  \`status\` varchar(40) NOT NULL,
  \`close_reason\` varchar(100) NULL,
  \`closed_at\` timestamp NULL,
  \`last_activity_at\` timestamp NULL,
  PRIMARY KEY (\`id\`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

const PLAN_OUTCOME: AnalysisOutcome = {
  kind: 'plan',
  subtasks: [
    { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [] },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1] },
  ],
  coverage: {
    requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
    coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }],
  },
}

let pool: Pool
let adminConnection: Connection | undefined
let database = ''

async function seedClaimedTask(id: number, externalId: string, executionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, 1, 'tarefa draft plano', ?, 'desenvolvimento')`,
    [id, externalId],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, created_at, updated_at)
     VALUES (?, NOW(), ?, NOW(), NOW())`,
    [id, executionId],
  )
}

describe('persistAnalysis — DRAFT do plano sem materialização (task-p2-1400/2485) — MySQL real', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    adminConnection = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)
    // DDL da própria migration canônica 0158_task_plan_reviews (statement único).
    const migrationSql = await readFile(MIGRATION_FILE, 'utf8')
    await applyScratchDdlIdempotent(pool, [migrationSql])
    await applyScratchDdlIdempotent(pool, [CHATS_DDL, CHECKPOINTS_DDL, ANALYST_SESSIONS_DDL, ...REALTIME_PROJECTION_SCRATCH_DDL])
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (adminConnection && database) await dropScratchDatabase(adminConnection, database).catch(() => undefined)
  })

  it('(a) plano ⇒ zero subtarefas, derivado coerente (analyzing, nunca ready), draft ÚNICO com plano completo + log plan_draft_persisted', async () => {
    await seedClaimedTask(9901, 'task-draft-9901', 'exec-draft-a')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    try {
      await repo.persistAnalysis('task-draft-9901', 'exec-draft-a', PLAN_OUTCOME)

      // ZERO linhas em subtarefas — a materialização pertence às subtarefas 3/4.
      const [subtasks] = await pool.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9901')
      expect(subtasks).toHaveLength(0)

      // Derivado coerente: claim ativo + zero subtarefas ⇒ 'analyzing' (status existente; nenhum novo status criado).
      const derived = await new DerivedTaskStatusResolver(pool).resolve('task-draft-9901')
      expect(derived).toBe('analyzing')

      // Linha única em task_plan_reviews com o JSON canônico do outcome.
      const [drafts] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
        `SELECT id, plano_do_analista, veredito, materializado_em, consumido_em FROM task_plan_reviews WHERE tarefa_id = 9901`,
      )
      expect(drafts).toHaveLength(1)
      const draft = drafts[0]!
      expect(draft.veredito ?? null).toBeNull()
      expect(draft.materializado_em ?? null).toBeNull()
      expect(draft.consumido_em ?? null).toBeNull()
      const plano = typeof draft.plano_do_analista === 'string' ? JSON.parse(draft.plano_do_analista as string) : draft.plano_do_analista
      expect(plano.subtasks.map((s: { seq: number }) => s.seq)).toEqual([1, 2])
      expect(plano.coverage.requirements.map((r: { id: string }) => r.id)).toEqual(['REQ-1', 'REQ-2'])

      // Log estruturado plan_draft_persisted com contagem de subtarefas.
      const persistedLog = logSpy.mock.calls.map(call => String(call[0])).find(line => line.includes('plan_draft_persisted'))
      expect(persistedLog).toBeDefined()
      expect(JSON.parse(String(persistedLog).replace(/^.*?plan_draft_persisted /, ''))).toMatchObject({ taskId: 9901, executionId: 'exec-draft-a', nSubtasks: 2 })
    } finally {
      logSpy.mockRestore()
    }
  })

  it('(b) replay do MESMO analysis_execution_id ⇒ um único draft (guarda adaptada; UNIQUE como rede)', async () => {
    await seedClaimedTask(9902, 'task-draft-9902', 'exec-draft-b')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    vi.spyOn(console, 'log').mockImplementation(() => {})

    try {
      await repo.persistAnalysis('task-draft-9902', 'exec-draft-b', PLAN_OUTCOME)
      await repo.persistAnalysis('task-draft-9902', 'exec-draft-b', PLAN_OUTCOME)

      const [drafts] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9902')
      expect(drafts).toHaveLength(1) // sem segundo draft — retomada não duplica.
      const [subtasks] = await pool.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9902')
      expect(subtasks).toHaveLength(0)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('(c) questions ⇒ comportamento antigo intacto: nenhum draft criado e checkpoint preservado', async () => {
    await seedClaimedTask(9903, 'task-draft-9903', 'exec-draft-c')
    const repo = new MySqlTaskCoordinatorRepository(pool)

    await repo.persistAnalysis('task-draft-9903', 'exec-draft-c', {
      kind: 'questions', summary: 'Preciso esclarecer.', questions: ['Qual ambiente?'],
    })

    const [drafts] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9903')
    expect(drafts).toHaveLength(0) // ramo de perguntas NÃO gera linha em task_plan_reviews.
    const [checkpoints] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
      `SELECT status, analysis_execution_id FROM analysis_clarification_checkpoints WHERE tarefa_id = 9903`,
    )
    expect(checkpoints).toHaveLength(1) // checkpoint de clarificação preservado (comportamento antigo).
    expect(String(checkpoints[0]?.status)).toBe('awaiting_response')
  })

  it('(d) verification ⇒ comportamento antigo intacto: fato terminal completed e nenhum draft criado', async () => {
    await seedClaimedTask(9904, 'task-draft-9904', 'exec-draft-d')
    const repo = new MySqlTaskCoordinatorRepository(pool)

    await repo.persistAnalysis('task-draft-9904', 'exec-draft-d', {
      kind: 'verification', verdict: 'Confirmado', summary: 'Tudo certo.', evidence: ['evidência'],
    })

    const [drafts] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9904')
    expect(drafts).toHaveLength(0) // ramo de verificação NÃO gera linha em task_plan_reviews.
    const [facts] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
      `SELECT terminal_status FROM task_runtime_facts WHERE tarefa_id = 9904`,
    )
    expect(String(facts[0]?.terminal_status ?? '')).toBe('completed') // caminho canônico preservado.
  })
})
