// @vitest-environment node
/**
 * task-p2-1400 (funcionalidade revisao-de-plano-analista), subtarefa 2487 —
 * MATERIALIZAÇÃO CONDICIONADA AO PARECER (entregável 4). SUÍTE DE AMBIENTE:
 * MySQL real (database scratch isolada; falha alto sem MySQL — sem skip
 * silencioso), mesmo padrão de persist-analysis-plan-draft-mysql.test.ts.
 *
 * O que esta suíte trava (critérios de aceite da subtarefa):
 *  1. fluxo feliz completo: análise ⇒ draft ⇒ parecer 'identico' ⇒ materializa
 *     MESMOS seqs/depends do analista ⇒ tarefa 'ready' ⇒ subtarefa 1 vai para
 *     claim DEV normal (reserveNextSubtask REAL com o gate de capacidade — sem
 *     atalho de dispatch);
 *  2. fusão (2→1) e divisão (1→2) pelo parecer 'alterado': n final, seqs 1..n
 *     contíguos, depends_on remapeados para os ids materializados, coverage
 *     coerente com o plano revisado;
 *  3. veredito 'skip' (todas as reasons do runner) e 'rejeitado' materializam
 *     EXATAMENTE o plano do analista (fail-open);
 *  4. atomicidade: falha simulada no meio do INSERT não deixa meia lista de
 *     subtarefas nem draft com materializado_em (rollback verificado);
 *  5. log estruturado 'plan_materialized' com tarefaId, draftId, veredito, n.
 * Extras de contrato: replay é no-op (already_materialized, sem duplicar);
 * draft sem parecer fica 'no_verdict' e a tarefa NÃO vira 'ready'.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, PoolConnection, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AnalysisOutcome } from '../src/analysis/AnalystReply.js'
import { DerivedTaskStatusResolver } from '../src/status/DerivedTaskStatus.js'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import { registerPlanReviewOutcome, type ConsumedPlanReviewOutcome } from '../src/review/index.js'
import type { QueueMessage } from '../src/queue/QueueMessage.js'
import {
  applyCatalogScratchSchema,
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  REALTIME_PROJECTION_SCRATCH_DDL,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
const MIGRATION_0153 = fileURLToPath(new URL('../../migrations/0155_task_plan_reviews.sql', import.meta.url))
const MIGRATION_0154 = fileURLToPath(new URL('../../migrations/0156_subtarefas_task_plan_review_id.sql', import.meta.url))
// task-p2-1402/2498 — colunas de auditoria gravadas/lidas pela materialização.
const MIGRATION_0155 = fileURLToPath(new URL('../../migrations/0157_task_plan_reviews_auditoria_diff.sql', import.meta.url))

/**
 * DDL mínimo fiel das tabelas que o claim DEV canônico lê (SHOW CREATE TABLE na
 * base real do motor, 2026-12-29; FKs/índices secundários removidos — o scratch
 * nunca os exerce). `applyScratchDdlIdempotent` tolera 'table already exists'.
 */
const CAPACITY_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS \`projetos_captados\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`nome\` varchar(200) NOT NULL,
    \`slug\` varchar(100) NOT NULL,
    \`ativo\` tinyint(1) NOT NULL DEFAULT '1',
    \`setup_status\` enum('pending','queued','running','verified','failed','blocked') NOT NULL DEFAULT 'verified',
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`projetos_captados_slug_unique\` (\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`project_model_selection\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`project_slug\` varchar(128) NOT NULL,
    \`tipo\` enum('DEV','ANALYST','MONITOR','POSTDEPLOY') NOT NULL,
    \`ordem\` int NOT NULL,
    \`provider\` varchar(200) NOT NULL,
    \`model\` varchar(200) NOT NULL,
    \`enabled\` tinyint(1) NOT NULL DEFAULT '1',
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`motor_model_cooldown\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`model\` varchar(200) NOT NULL,
    \`reason\` varchar(100) NOT NULL,
    \`until\` timestamp NOT NULL,
    \`occurrences\` int NOT NULL DEFAULT '1',
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`motor_provider_limits\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`provider\` varchar(100) NOT NULL,
    \`limite_execucao_total\` int unsigned DEFAULT NULL,
    \`limite_analises\` int unsigned DEFAULT NULL,
    \`limite_desenvolvimento\` int unsigned DEFAULT NULL,
    \`limite_revisoes\` int unsigned DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_provider_limits_provider_unique\` (\`provider\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Fiel à migration 0056 (mesma DDL do irmão urgent-in-flight-gate-2155-mysql).
  `CREATE TABLE IF NOT EXISTS \`motor_execution_wait_queue\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`source_message_id\` varchar(100) NOT NULL,
    \`requested_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`last_woken_at\` timestamp NULL DEFAULT NULL,
    \`wake_count\` int unsigned NOT NULL DEFAULT '0',
    \`status\` enum('waiting','cancelled') NOT NULL DEFAULT 'waiting',
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_execution_wait_queue_tarefa_unique\` (\`tarefa_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // persistAnalysis (caminho plan) supersede checkpoints pendentes — mesma DDL da irmã persist-analysis-plan-draft-mysql.
  `CREATE TABLE IF NOT EXISTS \`analysis_clarification_checkpoints\` (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`analyst_task_sessions\` (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

/** Colunas de `subtarefas` que a materialização e o claim canônico escrevem/lêem. */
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

// task-p2-1402/2498 — a materialização passou a gravar o fato canônico da
// revisão em `tarefa_eventos` e o chat da tarefa em `tarefa_chats` (projeção
// history.entry.created/task.chat.message.created). Estas DDLs são as mesmas
// das irmãs (ret omada-2488-mysql / block-wait-cancel-realtime-mysql).
const CHATS_DDL = `CREATE TABLE IF NOT EXISTS \`tarefa_chats\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned NULL,
  \`role\` varchar(20) NOT NULL,
  \`texto\` mediumtext NOT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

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

/** Candidato no contrato snake_case do revisor (migration 0152). */
type Candidato = { subtarefas: Array<Record<string, unknown>>; requirements: Array<{ id: string; description: string }>; coverage: Array<Record<string, unknown>>; estrategia: string; resumo_alteracoes: string }

function candidato(mutar?: (plan: Candidato) => void): Candidato {
  const plan: Candidato = {
    subtarefas: PLANO_ANALISTA.subtasks.map(s => ({
      seq: s.seq, titulo: s.titulo, scope: s.scope, acceptance_criteria: [...s.acceptanceCriteria],
      deliverables: [...s.deliverables], requirements_covered: [...s.requirementsCovered],
      depends_on: [...(s.dependsOn ?? [])], completion_kind: 'code_change',
    })),
    requirements: PLANO_ANALISTA.coverage.requirements.map(r => ({ ...r })),
    coverage: PLANO_ANALISTA.coverage.coverage.map(c => ({ requirement: c.requirement, covered_by: [...c.coveredBy] })),
    estrategia: 'preservar a estrutura original do analista',
    resumo_alteracoes: 'nenhuma alteracao material',
  }
  if (mutar) mutar(plan)
  return plan
}

function revised(consumido: Candidato): ConsumedPlanReviewOutcome {
  return { status: 'revised', plan: consumido as unknown as Record<string, unknown>, model: 'm-rev', provider: 'p-rev', sessionKey: 'sess-rev' }
}

/** Colunas JSON do mysql2 podem voltar objeto OU string — normaliza para parse. */
function jsonVal(value: unknown): unknown {
  if (typeof value === 'string') { try { return JSON.parse(value) } catch { return value } }
  return value
}

let pool: Pool
let admin: Connection | undefined
let database = ''

/**
 * Aplica uma migration no scratch respeitando os breakpoints do drizzle-kit:
 * cada bloco vira UMA query na MESMA conexão (sessão @vars da 0154) — mesmo
 * contrato do executor real e do gate migration-dry-run.
 */
async function applyMigrationFile(file: string): Promise<void> {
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

let taskSeq = 9800
async function seedClaimedTask(prefix: string, executionId: string): Promise<{ databaseId: number; externalId: string }> {
  const id = ++taskSeq
  const externalId = `task-mat-${prefix}-${id}`
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, 1, 'tarefa materializacao condicionada', ?, 'desenvolvimento')`,
    [id, externalId],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, created_at, updated_at)
     VALUES (?, NOW(), ?, NOW(), NOW())`,
    [id, executionId],
  )
  return { databaseId: id, externalId }
}

async function subtaskRows(tarefaId: number): Promise<Array<RowDataPacket & Record<string, unknown>>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    `SELECT s.* FROM subtarefas s WHERE s.tarefa_id = ? ORDER BY s.seq ASC`, [tarefaId],
  )
  return rows
}

async function draftRow(draftId: number): Promise<RowDataPacket & Record<string, unknown>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    `SELECT r.* FROM task_plan_reviews r WHERE r.id = ?`, [draftId],
  )
  return rows[0] as RowDataPacket & Record<string, unknown>
}

async function draftIdOf(tarefaId: number): Promise<number> {
  const [rows] = await pool.query<Array<RowDataPacket & { id: number }>>(
    'SELECT id FROM task_plan_reviews WHERE tarefa_id = ? LIMIT 1', [tarefaId],
  )
  return Number(rows[0]!.id)
}

/**
 * Simulação determinística de "falha no meio do INSERT": empacota o pool e faz
 * a SEGUNDA query `INSERT INTO subtarefas` da transação lançar — independente
 * de sql_mode/FKs. Tudo o mais delega ao pool real.
 */
function poolFailingAtNthSubtaskInsert(real: Pool, failAtNth: number): { pool: Pool; calls: () => number } {
  let inserts = 0
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proxy: any = new Proxy(real, {
    get(target, prop) {
      if (prop === 'getConnection') {
        return async (): Promise<PoolConnection> => {
          const conn = await target.getConnection()
          const original = conn.query.bind(conn)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ;(conn as any).query = async (...args: unknown[]) => {
            const first = args[0]
            const sql = typeof first === 'string' ? first : String((first as { sql?: string })?.sql ?? '')
            if (/INSERT INTO `?subtarefas\b/i.test(sql)) {
              inserts += 1
              if (inserts === failAtNth) {
                throw Object.assign(new Error('falha simulada no meio do lote de INSERT (teste de atomicidade 2487)'), { code: 'ER_SIMULATED_2487_FAILURE' })
              }
            }
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return (original as any)(...args)
          }
          return conn
        }
      }
      return Reflect.get(target, prop)
    },
  })
  return { pool: proxy as Pool, calls: () => inserts }
}

describe('materialização condicionada ao parecer (task-p2-1400/2487) — MySQL real', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyCatalogScratchSchema(pool) // motor_configuracoes do gate de capacidade
    await applyScratchDdlIdempotent(pool, [CHATS_DDL, TASK_EVENTS_DDL, ...REALTIME_PROJECTION_SCRATCH_DDL, ...CAPACITY_DDL, ...SUBTAREFAS_ALTERS])
    await applyMigrationFile(MIGRATION_0153)
    await applyMigrationFile(MIGRATION_0154)
    await applyMigrationFile(MIGRATION_0155)
    // Projeto com cadeia DEV habilitada — o claim canônico precisa dela para
    // reservar sem esperar cota (provider com folga, sem cooldown).
    await pool.query(
      `INSERT INTO projetos_captados (id, nome, slug, setup_status) VALUES (1, 'Projeto Scratch 2487', 'proj-scratch-2487', 'verified')`,
    )
    await pool.query(
      `INSERT INTO project_model_selection (project_slug, tipo, ordem, provider, model, enabled)
       VALUES ('proj-scratch-2487', 'DEV', 1, 'prov-scratch', 'model-scratch', 1)`,
    )
    await pool.query(
      `INSERT INTO motor_provider_limits (provider, limite_execucao_total, limite_analises, limite_desenvolvimento, limite_revisoes)
       VALUES ('prov-scratch', 10, 10, 10, 10)`,
    )
    await pool.query(
      `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
       VALUES ('motor.max_workers', 'number', CAST('4' AS JSON), CAST('4' AS JSON), 'numbero>=1', 'scratch 2487'),
              ('motor.max_workers_per_project', 'number', CAST('4' AS JSON), CAST('4' AS JSON), 'numbero>=1', 'scratch 2487')
       ON DUPLICATE KEY UPDATE valor = CAST('4' AS JSON)`,
    )
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(1) fluxo feliz: draft ⇒ parecer idêntico ⇒ materializa MESMOS seqs/depends ⇒ ready ⇒ claim DEV canônico pega a subtarefa 1', async () => {
    const { databaseId, externalId } = await seedClaimedTask('happy', 'exec-mat-happy')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await repo.persistAnalysis(externalId, 'exec-mat-happy', PLANO_ANALISTA)
      const draftId = await draftIdOf(databaseId)
      const registration = registerPlanReviewOutcome(revised(candidato()), PLANO_ANALISTA)
      expect(registration.line.veredito).toBe('identico')

      const result = await repo.materializeDraftForExecution!(externalId, 'exec-mat-happy', registration)
      expect(result).toMatchObject({ status: 'materialized', draftId, veredito: 'identico', subtaskCount: 2 })

      // Critério 5 — log estruturado com tarefaId, draftId, veredito, n.
      const logLine = logSpy.mock.calls.map(c => String(c[0])).find(l => l.includes('[materializeDraft] plan_materialized'))
      expect(logLine).toBeDefined()
      const parsed = JSON.parse(logLine!.slice(logLine!.indexOf('{')))
      expect(parsed).toMatchObject({ taskId: externalId, executionId: 'exec-mat-happy', draftId, veredito: 'identico', nSubtasks: 2 })

      // MESMOS seqs/títulos/depends do analista + vínculo draft⇄subtarefas (0154) + pending.
      const rows = await subtaskRows(databaseId)
      expect(rows).toHaveLength(2)
      expect(rows.map(r => r.seq)).toEqual([1, 2])
      expect(rows.map(r => r.titulo)).toEqual(['Sub A', 'Sub B'])
      expect(rows.every(r => r.status === 'pending')).toBe(true)
      expect(rows.every(r => Number(r.task_plan_review_id) === draftId)).toBe(true)
      expect(jsonVal(rows[0]!.acceptance_criteria)).toEqual(['OK-A'])
      expect(jsonVal(rows[1]!.acceptance_criteria)).toEqual(['OK-B'])
      expect(Number(rows[1]!.depends_on_subtask_id)).toBe(Number(rows[0]!.id))
      expect(jsonVal(rows[1]!.depends_on_subtask_ids)).toEqual([Number(rows[0]!.id)])

      // plan_coverage espelhado e draft marcado no mesmo commit.
      const [tarefas] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>('SELECT plan_coverage FROM tarefas WHERE id = ?', [databaseId])
      const coverage = jsonVal(tarefas[0]!.plan_coverage) as { requirements: Array<{ id: string }> }
      expect(coverage.requirements.map(r => r.id)).toEqual(['REQ-1', 'REQ-2'])
      const draft = await draftRow(draftId)
      expect(draft.materializado_em).not.toBeNull()
      expect(draft.consumido_em).not.toBeNull()
      expect(draft.veredito).toBe('identico')

      // Tarefa 'ready' — derivado + evento realtime (task.status.changed) na MESMA transação.
      expect(await new DerivedTaskStatusResolver(pool).resolve(externalId)).toBe('ready')
      const [outbox] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
        `SELECT type, status, payload FROM realtime_event_outbox WHERE task_id = ?`, [databaseId],
      )
      const virada = outbox.find(e => e.type === 'task.status.changed' && e.status === 'ready')
      expect(virada).toBeDefined()

      // Critério 1 (parte final): a subtarefa 1 vai para claim DEV NORMAL — o
      // reserveNextSubtask canônico (gate de capacidade real) acha a seq 1 e a
      // leva a running com provider reservado; a seq 2 segue pending.
      const devRepo = new MySqlDevelopmentExecutionRepository(pool)
      const source: QueueMessage = {
        messageId: 'ready-2487', type: 'TASK_READY_FOR_PROGRAMMING', taskId: externalId,
        executionId: 'exec-ready-2487', payload: {}, timestamp: new Date().toISOString(), attempt: 1,
      }
      const reserved = await devRepo.reserveNextSubtask(externalId, source)
      expect(reserved).not.toBeNull()
      expect(Number(reserved!.subtaskId)).toBe(Number(rows[0]!.id))
      expect(reserved!.message.type).toBe('SUBTASK_EXECUTION_REQUESTED')
      const afterClaim = await subtaskRows(databaseId)
      expect(afterClaim[0]!.status).toBe('running')
      expect(String(afterClaim[0]!.provider)).toBe('prov-scratch')
      expect(Number(afterClaim[0]!.tentativas)).toBe(1)
      expect(afterClaim[1]!.status).toBe('pending')
    } finally {
      logSpy.mockRestore()
    }
  })

  it('(2a) fusão 2→1 pelo parecer "alterado": n final 1, seq contíguo, coverage do revisado', async () => {
    const { databaseId, externalId } = await seedClaimedTask('merge', 'exec-mat-merge')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    await repo.persistAnalysis(externalId, 'exec-mat-merge', PLANO_ANALISTA)
    const draftId = await draftIdOf(databaseId)
    const registration = registerPlanReviewOutcome(revised(candidato(plan => {
      plan.subtarefas = [{
        seq: 1, titulo: 'Sub A+B (fundidas)', scope: 'Escopo único', acceptance_criteria: ['OK-A', 'OK-B'],
        deliverables: ['Entrega única'], requirements_covered: ['REQ-1', 'REQ-2'], depends_on: [], completion_kind: 'code_change',
        justificativa: 'as duas subtarefas cobriam o mesmo artefato',
      }]
      plan.coverage = [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [1] }]
      plan.resumo_alteracoes = 'fusao 2→1'
    })), PLANO_ANALISTA)
    expect(registration.line.veredito).toBe('alterado')

    const result = await repo.materializeDraftForExecution!(externalId, 'exec-mat-merge', registration)
    expect(result).toMatchObject({ status: 'materialized', veredito: 'alterado', subtaskCount: 1 })
    const rows = await subtaskRows(databaseId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.seq).toBe(1)
    expect(String(rows[0]!.titulo)).toBe('Sub A+B (fundidas)')
    expect(Number(rows[0]!.task_plan_review_id)).toBe(draftId)
    expect(rows[0]!.depends_on_subtask_id ?? null).toBeNull()
    const draft = await draftRow(draftId)
    expect(draft.veredito).toBe('alterado')
    expect(draft.plano_revisado).not.toBeNull() // revisado é o plano materializado aqui.
    const [tarefas] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>('SELECT plan_coverage FROM tarefas WHERE id = ?', [databaseId])
    const coverage = JSON.stringify(jsonVal(tarefas[0]!.plan_coverage))
    expect(coverage).toContain('REQ-2') // coverage do plano revisado, não o rascunho original.
  })

  it('(2b) divisão 1→2 pelo parecer "alterado": seqs 1..2 contíguos e depends_on remapeado para os ids materializados', async () => {
    const planoUnico = {
      kind: 'plan',
      subtasks: [PLANO_ANALISTA.subtasks[0]],
      coverage: {
        requirements: [PLANO_ANALISTA.coverage.requirements[0]],
        coverage: [{ requirement: 'REQ-1', coveredBy: [1] }],
      },
    } as unknown as Extract<AnalysisOutcome, { kind: 'plan' }>
    const { databaseId, externalId } = await seedClaimedTask('split', 'exec-mat-split')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    await repo.persistAnalysis(externalId, 'exec-mat-split', planoUnico)
    const draftId = await draftIdOf(databaseId)
    const registration = registerPlanReviewOutcome(revised(candidato(plan => {
      plan.subtarefas = [
        { seq: 1, titulo: 'Sub A1', scope: 'Parte 1', acceptance_criteria: ['OK-A1'], deliverables: ['E1'], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change', justificativa: 'entrega grande demais' },
        { seq: 2, titulo: 'Sub A2', scope: 'Parte 2', acceptance_criteria: ['OK-A2'], deliverables: ['E2'], requirements_covered: ['REQ-1'], depends_on: [1], completion_kind: 'code_change', justificativa: 'entrega grande demais' },
      ]
      plan.coverage = [{ requirement: 'REQ-1', covered_by: [1, 2] }]
      plan.resumo_alteracoes = 'divisao 1→2'
    })), planoUnico)
    expect(registration.line.veredito).toBe('alterado')

    const result = await repo.materializeDraftForExecution!(externalId, 'exec-mat-split', registration)
    expect(result).toMatchObject({ status: 'materialized', subtaskCount: 2 })
    const rows = await subtaskRows(databaseId)
    expect(rows.map(r => r.seq)).toEqual([1, 2])
    expect(Number(rows[1]!.depends_on_subtask_id)).toBe(Number(rows[0]!.id))
    expect(jsonVal(rows[1]!.depends_on_subtask_ids)).toEqual([Number(rows[0]!.id)])
    expect(rows.every(r => Number(r.task_plan_review_id) === draftId)).toBe(true)
  })

  it('(3) skip (todas as reasons) e rejeitado materializam EXATAMENTE o plano do analista', async () => {
    const reasons = ['capacity_wait', 'technical_failure', 'invalid_response', 'configuration'] as const
    for (const reason of reasons) {
      const { databaseId, externalId } = await seedClaimedTask(`skip-${reason}`, `exec-mat-skip-${reason}`)
      const repo = new MySqlTaskCoordinatorRepository(pool)
      await repo.persistAnalysis(externalId, `exec-mat-skip-${reason}`, PLANO_ANALISTA)
      const draftId = await draftIdOf(databaseId)
      const registration = registerPlanReviewOutcome(
        { status: 'skipped', reason, signature: 'plan_review_skipped', error: null } as unknown as ConsumedPlanReviewOutcome,
        PLANO_ANALISTA,
      )
      expect(registration.line.veredito).toBe('skip')
      expect(registration.line.motivoRejeicao).toBe(`plan_review_skipped:${reason}`)

      const result = await repo.materializeDraftForExecution!(externalId, `exec-mat-skip-${reason}`, registration)
      expect(result).toMatchObject({ status: 'materialized', veredito: 'skip', subtaskCount: 2 })
      const rows = await subtaskRows(databaseId)
      expect(rows.map(r => [r.seq, r.titulo])).toEqual([[1, 'Sub A'], [2, 'Sub B']])
      const draft = await draftRow(draftId)
      expect(draft.plano_revisado ?? null).toBeNull() // skip nunca grava plano revisado.
      expect(draft.materializado_em).not.toBeNull()
    }

    // 'rejeitado': candidato viola o contrato (depends_on para frente) ⇒ fail-open com o analista.
    const { databaseId, externalId } = await seedClaimedTask('rej', 'exec-mat-rej')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    await repo.persistAnalysis(externalId, 'exec-mat-rej', PLANO_ANALISTA)
    const draftId = await draftIdOf(databaseId)
    const registration = registerPlanReviewOutcome(revised(candidato(plan => {
      ;(plan.subtarefas[0] as Record<string, unknown>).depends_on = [2] // inválida: dep >= seq
      plan.resumo_alteracoes = 'inverte ordem das dependencias (invalido)'
    })), PLANO_ANALISTA)
    expect(registration.line.veredito).toBe('rejeitado')
    const result = await repo.materializeDraftForExecution!(externalId, 'exec-mat-rej', registration)
    expect(result).toMatchObject({ status: 'materialized', veredito: 'rejeitado', subtaskCount: 2 })
    const rows = await subtaskRows(databaseId)
    expect(rows.map(r => [r.seq, r.titulo])).toEqual([[1, 'Sub A'], [2, 'Sub B']])
    const draft = await draftRow(draftId)
    expect(draft.plano_revisado ?? null).toBeNull() // rejeitado não persiste candidato inválido.
    expect(String(draft.motivo_rejeicao)).toContain('depends_on')
  })

  it('(4) falha no meio do INSERT ⇒ rollback total: zero subtarefas, draft intacto, tarefa não vira ready; replay funciona', async () => {
    const { databaseId, externalId } = await seedClaimedTask('atomic', 'exec-mat-atomic')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    await repo.persistAnalysis(externalId, 'exec-mat-atomic', PLANO_ANALISTA)
    const draftId = await draftIdOf(databaseId)
    const registration = registerPlanReviewOutcome(revised(candidato(plan => {
      plan.subtarefas = [
        { seq: 1, titulo: 'Valida 1', scope: 'ok', acceptance_criteria: ['ok'], deliverables: ['d'], requirements_covered: ['REQ-1'], depends_on: [], completion_kind: 'code_change' },
        { seq: 2, titulo: 'Valida 2', scope: 'ok', acceptance_criteria: ['ok'], deliverables: ['d'], requirements_covered: ['REQ-2'], depends_on: [1], completion_kind: 'code_change' },
      ]
      plan.coverage = [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [2] }]
      plan.resumo_alteracoes = 'reescrita validada que vai falhar no INSERT 2'
    })), PLANO_ANALISTA)

    const failing = poolFailingAtNthSubtaskInsert(pool, 2)
    const repoFailing = new MySqlTaskCoordinatorRepository(failing.pool)
    await expect(repoFailing.materializeDraftForExecution!(externalId, 'exec-mat-atomic', registration)).rejects.toThrow(/falha simulada no meio do lote/)
    expect(failing.calls()).toBe(2)

    // Nenhuma meia lista: o INSERT 1 (são) foi desfeito junto com o 2.
    expect(await subtaskRows(databaseId)).toHaveLength(0)
    const draft = await draftRow(draftId)
    expect(draft.materializado_em).toBeNull()
    expect(draft.consumido_em).toBeNull()
    expect(draft.veredito).toBeNull() // UPDATE do vereditó também caiu no rollback.
    expect(await new DerivedTaskStatusResolver(pool).resolve(externalId)).not.toBe('ready')

    // Replay pelo caminho canônico (pool real): materializa os 2 seqs.
    const result = await repo.materializeDraftForExecution!(externalId, 'exec-mat-atomic', registration)
    expect(result.status).toBe('materialized')
    expect((await subtaskRows(databaseId)).map(r => r.seq)).toEqual([1, 2])
  })

  it('(extras) replay é no-op (already_materialized, sem duplicar) e draft sem parecer fica no_verdict sem virar ready', async () => {
    const { databaseId, externalId } = await seedClaimedTask('replay', 'exec-mat-replay')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    await repo.persistAnalysis(externalId, 'exec-mat-replay', PLANO_ANALISTA)
    const draftId = await draftIdOf(databaseId)
    const registration = registerPlanReviewOutcome(revised(candidato()), PLANO_ANALISTA)

    const first = await repo.materializeDraftForExecution!(externalId, 'exec-mat-replay', registration)
    expect(first.status).toBe('materialized')
    const second = await repo.materializeDraftForExecution!(externalId, 'exec-mat-replay', registration)
    expect(second).toMatchObject({ status: 'already_materialized', draftId })
    expect(await subtaskRows(databaseId)).toHaveLength(2) // zero duplicação

    // Draft sem parecer algum (reexecução sem registration, veredito NULL) NÃO
    // materializa e a tarefa não vira ready.
    const t2 = await seedClaimedTask('novert', 'exec-mat-novert')
    await repo.persistAnalysis(t2.externalId, 'exec-mat-novert', PLANO_ANALISTA)
    const r = await repo.materializeDraftForExecution!(t2.externalId, 'exec-mat-novert', null)
    expect(r.status).toBe('no_verdict')
    expect(r.draftId).toBe(await draftIdOf(t2.databaseId))
    expect(await subtaskRows(t2.databaseId)).toHaveLength(0)
    expect(await new DerivedTaskStatusResolver(pool).resolve(t2.externalId)).toBe('analyzing')
  })
})
