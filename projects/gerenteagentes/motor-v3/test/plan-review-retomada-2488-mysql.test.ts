// @vitest-environment node
/**
 * task-p2-1400 (funcionalidade revisao-de-plano-analista), subtarefa 2488 —
 * IDEMPOTÊNCIA E RETOMADA no repositório MySQL real (entregável 5a).
 * SUÍTE DE AMBIENTE: MySQL real (database scratch isolada; falha alto sem
 * MySQL — sem skip silencioso), mesmo padrão das irmãs 2485/2487.
 *
 * O que esta suíte trava (critérios de aceite da subtarefa):
 *  (a) RETOMADA — draft com parecer já PERSISTIDO (veredito NOT NULL, ex.:
 *      crash entre a gravação do parecer e a conclusão da materialização, ou
 *      reparo manual) reaproveita o outcome persistido: materializeDraftForExecution
 *      SEM registration materializa sem segunda revisão e fecha o ciclo
 *      (materializado_em/consumido_em, subtarefas, 'ready');
 *  (b) DRAFT CONSUMIDO NÃO REABRE — replay do persistAnalysis e da
 *      materialização com o MESMO analysis_execution_id: 1 draft, 0 subtarefas
 *      duplicadas, veredito/materialização intactos (no-op 'already_materialized');
 *  (c) getPlanReviewDraftState — leitura do estado do draft que o
 *      TaskCoordinator usa para PULAR segunda revisão (2488): null sem draft,
 *      flags corretos por fase do ciclo de vida;
 *  (d) replay do persistAnalysis sobre draft COM parecer não sobrescreve o
 *      veredito nem cria segunda linha (a guarda do branch plan é a mesma
 *      idempotência de 2485, agora com parecer persistido).
 */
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

const env = resolveMotorMySqlEnv()
const MIGRATION_0153 = fileURLToPath(new URL('../../migrations/0153_task_plan_reviews.sql', import.meta.url))
const MIGRATION_0154 = fileURLToPath(new URL('../../migrations/0154_subtarefas_task_plan_review_id.sql', import.meta.url))
// task-p2-1402/2498 — a materialização grava agora as colunas de auditoria e o
// fato canônico (tarefa_eventos); 0155 + DDL de eventos entram no scratch.
const MIGRATION_0155 = fileURLToPath(new URL('../../migrations/0155_task_plan_reviews_auditoria_diff.sql', import.meta.url))

const TASK_EVENTS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_eventos\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NULL,
  \`tarefa_external_id\` varchar(64) NULL,
  \`evento\` varchar(40) NOT NULL,
  \`ator\` varchar(255) NOT NULL,
  \`origem\` varchar(40) NOT NULL,
  \`payload\` json NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Mesmas DDLs auxiliares das irmãs 2485/2487 (checkpoints, sessões do analista, chats).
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
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Colunas de `subtarefas` que a materialização escreve (mesma lista da irmã 2487).
const SUBTAREFAS_ALTERS: readonly string[] = [
  'ALTER TABLE `subtarefas` ADD COLUMN `scope` text NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `acceptance_criteria` json NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `deliverables` json NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `requirements_covered` json NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `depends_on_subtask_id` bigint unsigned NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `depends_on_subtask_ids` json NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `generation` int NOT NULL DEFAULT 1',
  'ALTER TABLE `subtarefas` ADD COLUMN `iniciada_em` timestamp NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `tentativas` int unsigned NOT NULL DEFAULT 0',
  'ALTER TABLE `subtarefas` ADD COLUMN `finalizada_em` timestamp NULL',
  'ALTER TABLE `subtarefas` ADD COLUMN `correction_for_subtask_id` bigint unsigned NULL',
]

const PLANO_ANALISTA = {
  kind: 'plan',
  subtasks: [
    { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'code_change' },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1], completionKind: 'code_change' },
  ],
  coverage: {
    requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
    coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }],
  },
} as unknown as Extract<AnalysisOutcome, { kind: 'plan' }>

let pool: Pool
let admin: Connection | undefined
let database = ''

async function seedClaimedTask(id: number, externalId: string, executionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, 1, 'tarefa retomada 2488', ?, 'desenvolvimento')`,
    [id, externalId],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, created_at, updated_at)
     VALUES (?, NOW(), ?, NOW(), NOW())`,
    [id, executionId],
  )
}

async function subtaskRows(tarefaId: number): Promise<Array<RowDataPacket & Record<string, unknown>>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    `SELECT s.* FROM subtarefas s WHERE s.tarefa_id = ? ORDER BY s.seq ASC`, [tarefaId],
  )
  return rows
}

async function draftRow(tarefaId: number): Promise<RowDataPacket & Record<string, unknown>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    'SELECT r.* FROM task_plan_reviews r WHERE r.tarefa_id = ? LIMIT 1', [tarefaId],
  )
  return rows[0] as RowDataPacket & Record<string, unknown>
}

describe('idempotência/retomada do ciclo draft→parecer→materialização (task-p2-1400/2488) — MySQL real', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [CHATS_DDL, TASK_EVENTS_DDL, CHECKPOINTS_DDL, ANALYST_SESSIONS_DDL, ...REALTIME_PROJECTION_SCRATCH_DDL, ...SUBTAREFAS_ALTERS])
    for (const file of [MIGRATION_0153, MIGRATION_0154, MIGRATION_0155]) {
      const sql = await readFile(file, 'utf8')
      const statements = sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)
      const connection = await pool.getConnection()
      try {
        for (const statement of statements) {
          const body = statement.split(/\r?\n/).filter(line => !line.trim().startsWith('--')).join('\n').trim()
          if (body.length === 0) continue
          await connection.query(body)
        }
      } finally {
        connection.release()
      }
    }
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(a) retomada: draft com parecer persistido materializa SEM segunda revisão e fecha o ciclo', async () => {
    await seedClaimedTask(9851, 'task-retomada-9851', 'exec-retomada-a')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await repo.persistAnalysis('task-retomada-9851', 'exec-retomada-a', PLANO_ANALISTA)
      // Estado pós-crash simulado: parecer JÁ GRAVADO na linha, materialização NÃO concluída.
      // (No fluxo atual o registro do parecer e os INSERTs são atômicos; este estado é
      // alcançável por reparo/versões que separam registro de materialização — e é o
      // contrato documentado de materializeDraftForExecution: "sem parecer em memória
      // usa-se o veredito já gravado na linha (reexecução/recuperação)".)
      await pool.query(
        `UPDATE task_plan_reviews SET veredito = 'identico', modelo = 'm-rev', provider = 'p-rev', sessao_id = 'sess-rev'
          WHERE tarefa_id = 9851 AND analysis_execution_id = 'exec-retomada-a'`,
      )

      // Retomada SEM registration em memória: reaproveita o outcome persistido.
      const result = await repo.materializeDraftForExecution('task-retomada-9851', 'exec-retomada-a', null)
      expect(result).toMatchObject({ status: 'materialized', veredito: 'identico', subtaskCount: 2 })

      const rows = await subtaskRows(9851)
      expect(rows.map(r => r.seq)).toEqual([1, 2])
      expect(rows.every(r => r.status === 'pending')).toBe(true)
      const draft = await draftRow(9851)
      expect(draft.materializado_em).not.toBeNull()
      expect(draft.consumido_em).not.toBeNull()
      expect(await new DerivedTaskStatusResolver(pool).resolve('task-retomada-9851')).toBe('ready')

      // Estado lido pelo coordinator (decisão de pular revisão) reflete o ciclo fechado.
      const state = await repo.getPlanReviewDraftState('task-retomada-9851', 'exec-retomada-a')
      expect(state).toMatchObject({ hasDraft: true, veredito: 'identico', materializadoEm: true, consumidoEm: true })
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('(b) draft consumido NÃO reabre: replay do persistAnalysis e da materialização é no-op', async () => {
    // Reaproveita a tarefa da (a) — já consumida.
    const repo = new MySqlTaskCoordinatorRepository(pool)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await repo.persistAnalysis('task-retomada-9851', 'exec-retomada-a', PLANO_ANALISTA) // replay pós-materialização
      const second = await repo.materializeDraftForExecution('task-retomada-9851', 'exec-retomada-a', null)
      expect(second).toMatchObject({ status: 'already_materialized' })

      const drafts = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9851')
      expect(drafts[0]).toHaveLength(1) // 1 draft — replay não duplica.
      const rows = await subtaskRows(9851)
      expect(rows).toHaveLength(2) // 0 subtarefas duplicadas.
      const draft = await draftRow(9851)
      expect(String(draft.veredito)).toBe('identico') // parecer consumido nunca é reaberto/sobrescrito.
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('(c) getPlanReviewDraftState: null sem draft; flags por fase do ciclo de vida', async () => {
    await seedClaimedTask(9852, 'task-retomada-9852', 'exec-retomada-c')
    const repo = new MySqlTaskCoordinatorRepository(pool)

    expect(await repo.getPlanReviewDraftState('task-retomada-9852', 'exec-retomada-c')).toBeNull() // sem draft.
    expect(await repo.getPlanReviewDraftState('task-inexistente-9852', 'exec-retomada-c')).toBeNull()

    await repo.persistAnalysis('task-retomada-9852', 'exec-retomada-c', PLANO_ANALISTA)
    expect(await repo.getPlanReviewDraftState('task-retomada-9852', 'exec-retomada-c'))
      .toMatchObject({ hasDraft: true, veredito: null, materializadoEm: false, consumidoEm: false })
    // executionId divergente não enxerga o draft (UNIQUE é por par tarefa+execução).
    expect(await repo.getPlanReviewDraftState('task-retomada-9852', 'exec-outro')).toBeNull()
  })

  it('(d) replay do persistAnalysis sobre draft COM parecer não sobrescreve o veredito nem duplica', async () => {
    await seedClaimedTask(9853, 'task-retomada-9853', 'exec-retomada-d')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await repo.persistAnalysis('task-retomada-9853', 'exec-retomada-d', PLANO_ANALISTA)
      await pool.query(
        `UPDATE task_plan_reviews SET veredito = 'skip', motivo_rejeicao = NULL WHERE tarefa_id = 9853`,
      )
      // Replay/retentativa com o MESMO executionId (ex.: mensagem reentregue após crash
      // antes da materialização): reaproveita o draft, preserva o parecer gravado.
      await repo.persistAnalysis('task-retomada-9853', 'exec-retomada-d', PLANO_ANALISTA)

      const drafts = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9853')
      expect(drafts[0]).toHaveLength(1)
      const draft = await draftRow(9853)
      expect(String(draft.veredito)).toBe('skip') // parecer persistido nunca é reaberto.
      expect(await subtaskRows(9853)).toHaveLength(0) // persistAnalysis NÃO materializa (janela draft→materialização).
      // O coordinator, ao ler este estado, pula a segunda revisão (contrato 2488).
      expect(await repo.getPlanReviewDraftState('task-retomada-9853', 'exec-retomada-d'))
        .toMatchObject({ hasDraft: true, veredito: 'skip', materializadoEm: false, consumidoEm: false })
    } finally {
      vi.restoreAllMocks()
    }
  })
})
