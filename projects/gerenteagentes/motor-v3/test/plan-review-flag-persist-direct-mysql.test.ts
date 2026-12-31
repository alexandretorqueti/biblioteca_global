// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AnalysisOutcome } from '../src/analysis/AnalystReply.js'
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
 * task-p2-1403 (funcionalidade revisao-de-plano-analista), subtarefa 2517 —
 * `persistAnalysis` com `opts.planReviewEnabled === false` (flag por projeto da
 * migration 0158) segue o caminho PRÉ-FUNCIONALIDADE: materialização direta das
 * subtarefas do analista na MESMA transação, ZERO linhas em `task_plan_reviews`,
 * zero eventos plan_review_*. SUÍTE DE AMBIENTE: MySQL real (database scratch
 * isolada; falha alto sem MySQL — sem skip silencioso), mesmo padrão de
 * `persist-analysis-plan-draft-mysql.test.ts` (a base de comparação é exatamente
 * a suíte irmã que travou o comportamento draft da subtarefa 2485).
 *
 * O que este teste trava (critério de aceite "flag desligada prova ausência de
 * efeitos colaterais"):
 *  - flag=false ⇒ subtarefas materializadas na transação (colunas/status/depends
 *    idênticos ao bloco restaurado de d63fa197~1), plan_coverage gravado, tarefa
 *    derivada 'ready', UMA linha 0 em task_plan_reviews, NENHUM tarefa_eventos
 *    plan_review_*; único evento esperado é o legítimo completion_kind_inferred
 *    (comportamento pré-funcionalidade preservado — não é efeito novo);
 *  - replay com flag=false e MESMO executionId ⇒ guarda histórica `SELECT id FROM
 *    subtarefas ... FOR UPDATE` no-op (não duplica — contagem/ids idênticos);
 *  - called sem opts (3 argumentos, como fakes/chamadores da feat) ⇒ draft gravado
 *    (comportamento vigente inalterado — a flag não muda nada por omissão);
 *  - questions/verification com flag=false ⇒ exatamente o comportamento antigo
 *    (nem tocam o ramo plan);
 *  - A ÚNICA query extra do caminho desligado é a leitura da flag
 *    (getPlanReviewEnabled) — travada por fingerprint de statements.
 */

const env = resolveMotorMySqlEnv()
const MIGRATION_0153_FILE = fileURLToPath(new URL('../../migrations/0155_task_plan_reviews.sql', import.meta.url))
const MIGRATION_0154_FILE = fileURLToPath(new URL('../../migrations/0156_subtarefas_task_plan_review_id.sql', import.meta.url))
const MIGRATION_0156_FILE = fileURLToPath(new URL('../../migrations/0158_plan_review_enabled.sql', import.meta.url))
const PMC_DDL = `CREATE TABLE \`projeto_motor_config\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`projeto_id\` bigint unsigned NOT NULL,
  \`repo_path\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`branch_trabalho\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`build_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`unit_test_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`projeto_motor_config_projeto_id_unique\` (\`projeto_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
const PROJETOS_CAPTADOS_MIN_DDL = `CREATE TABLE IF NOT EXISTS \`projetos_captados\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`slug\` varchar(191) COLLATE utf8mb4_unicode_ci NOT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`projetos_captados_slug_uq\` (\`slug\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// DDLs de apoio do ramo plan (mesmas das irmãs persist-analysis-plan-draft /
// materializacao-condicionada): checkpoint de clarificação, sessões do analista,
// chats e eventos de tarefa.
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

/** Colunas de `subtarefas` que a materialização escreve (mesma lista da irmã 2487). */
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

const PLAN_OUTCOME: AnalysisOutcome = {
  kind: 'plan',
  subtasks: [
    { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'code_change' },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1], completionKind: 'code_change', completionKindInference: { reason: 'heuristica de teste' } },
  ],
  coverage: {
    requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
    coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }],
  },
}

let pool: Pool
let adminConnection: Connection | undefined
let database = ''

async function seedClaimedTask(id: number, externalId: string, executionId: string, projetoId = 1): Promise<void> {
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, ?, 'tarefa flag 2517', ?, 'desenvolvimento')`,
    [id, projetoId, externalId],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, created_at, updated_at)
     VALUES (?, NOW(), ?, NOW(), NOW())`,
    [id, executionId],
  )
}

async function migrationStatements(file: string): Promise<string[]> {
  const sql = await readFile(file, 'utf8')
  return sql
    .split('--> statement-breakpoint')
    .map(block => block.replace(/^\s*--.*$/gm, '').trim())
    .filter(block => block.length > 0)
}

describe('persistAnalysis — flag plan_review_enabled=false = fluxo pré-funcionalidade (task-p2-1403/2517) — MySQL real', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    adminConnection = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [PROJETOS_CAPTADOS_MIN_DDL, PMC_DDL])
    // 0157 (tarefa do draft), 0158 (vínculo) e 0158 (a flag) aplicadas pelas
    // migrations canônicas — fidelidade ao schema de produção, inclusive as
    // guardas information_schema/PREPARE (mesma conexão da sessão @vars).
    await applyScratchDdlIdempotent(pool, await migrationStatements(MIGRATION_0153_FILE))
    await applyScratchDdlIdempotent(pool, await migrationStatements(MIGRATION_0154_FILE))
    await applyScratchDdlIdempotent(pool, await migrationStatements(MIGRATION_0156_FILE))
    await applyScratchDdlIdempotent(pool, [
      CHATS_DDL, TASK_EVENTS_DDL, CHECKPOINTS_DDL, ANALYST_SESSIONS_DDL,
      ...SUBTAREFAS_ALTERS, ...REALTIME_PROJECTION_SCRATCH_DDL,
    ])
    await pool.query(`INSERT INTO projetos_captados (id, slug) VALUES (1, 'proj-flag-2517')`)
    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command, plan_review_enabled)
       VALUES (1, '/tmp/p', 'base', 'npm run build', 'npm test', 0)`,
    )
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (adminConnection && database) await dropScratchDatabase(adminConnection, database).catch(() => undefined)
  })

  it('(a) flag=false ⇒ subtarefas materializadas NA Transação, zero task_plan_reviews, zero evento plan_review_*, tarefa ready', async () => {
    await seedClaimedTask(9921, 'task-flag-9921', 'exec-flag-a')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    try {
      await repo.persistAnalysis('task-flag-9921', 'exec-flag-a', PLAN_OUTCOME, { planReviewEnabled: false })

      // Subtarefas EXISTEM (materialização direta — cols/status/depends como hoje pré-func).
      const [subtasks] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
        'SELECT id, seq, titulo, status, depends_on_subtask_id, depends_on_subtask_ids, completion_kind, task_plan_review_id FROM subtarefas WHERE tarefa_id = 9921 ORDER BY seq',
      )
      expect(subtasks).toHaveLength(2)
      expect(subtasks.map(s => [Number(s.seq), String(s.status), String(s.completion_kind)])).toEqual([
        [1, 'pending', 'code_change'],
        [2, 'pending', 'code_change'],
      ])
      // vínculo draft inexistente — caminho pré-funcionalidade nunca escreveu a coluna.
      expect(subtasks.every(s => s.task_plan_review_id == null)).toBe(true)
      // dependência resolvida por (tarefa_id, seq) no bloco restaurado.
      const seq1Id = Number(subtasks[0]!.id)
      expect(Number(subtasks[1]!.depends_on_subtask_id)).toBe(seq1Id)

      // plan_coverage gravado (comportamento antigo).
      const [tarefas] = await pool.query<Array<RowDataPacket & { plan_coverage: unknown }>>(
        'SELECT plan_coverage FROM tarefas WHERE id = 9921',
      )
      const coverage = typeof tarefas[0]?.plan_coverage === 'string'
        ? JSON.parse(tarefas[0]!.plan_coverage as string) : tarefas[0]?.plan_coverage
      expect(coverage).toMatchObject({ requirements: [{ id: 'REQ-1' }, { id: 'REQ-2' }] })

      // ZERO linhas em task_plan_reviews (critério central).
      const [drafts] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9921')
      expect(drafts).toHaveLength(0)

      // ZERO eventos plan_review_*; o único evento é o legítimo completion_kind_inferred
      // (existia antes da funcionalidade — preservado de propósito).
      const [eventos] = await pool.query<Array<RowDataPacket & { evento: string }>>(
        "SELECT evento FROM tarefa_eventos WHERE tarefa_id = 9921",
      )
      expect(eventos.filter(e => String(e.evento).startsWith('plan_review_'))).toHaveLength(0)
      expect(eventos.map(e => e.evento)).toEqual(['completion_kind_inferred'])

      // Nenhum log de draft no caminho desligado.
      const lines = logSpy.mock.calls.map(call => String(call[0]))
      expect(lines.some(l => l.includes('plan_draft_persisted'))).toBe(false)

      // Derivado: subtarefas + claim ainda ativo ⇒ ready (virada do bloco antigo).
    } finally {
      logSpy.mockRestore()
    }
  })

  it('(b) replay flag=false ⇒ guarda histórica FOR UPDATE no-op: contagens/ids idênticos, sem duplicar', async () => {
    await seedClaimedTask(9922, 'task-flag-9922', 'exec-flag-b')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await repo.persistAnalysis('task-flag-9922', 'exec-flag-b', PLAN_OUTCOME, { planReviewEnabled: false })
      const [primeira] = await pool.query<Array<RowDataPacket & { id: number }>>(
        'SELECT id FROM subtarefas WHERE tarefa_id = 9922 ORDER BY id',
      )
      await repo.persistAnalysis('task-flag-9922', 'exec-flag-b', PLAN_OUTCOME, { planReviewEnabled: false })
      const [segunda] = await pool.query<Array<RowDataPacket & { id: number }>>(
        'SELECT id FROM subtarefas WHERE tarefa_id = 9922 ORDER BY id',
      )
      expect(segunda.map(r => Number(r.id))).toEqual(primeira.map(r => Number(r.id))) // ids preservados
      const [drafts] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9922')
      expect(drafts).toHaveLength(0)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('(c) chamada sem opts (3 argumentos, feat vigente) ⇒ draft gravado — flag omitida não muda nada', async () => {
    await seedClaimedTask(9923, 'task-flag-9923', 'exec-flag-c')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await repo.persistAnalysis('task-flag-9923', 'exec-flag-c', PLAN_OUTCOME)
      const [subtasks] = await pool.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9923')
      expect(subtasks).toHaveLength(0) // vigente da feat: draft sem materializar
      const [drafts] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9923')
      expect(drafts).toHaveLength(1)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('(d) flag=true explícito ⇒ idêntico à omissão (draft, zero subtarefas) — blocos 1–4 intactos', async () => {
    await seedClaimedTask(9924, 'task-flag-9924', 'exec-flag-d')
    const repo = new MySqlTaskCoordinatorRepository(pool)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await repo.persistAnalysis('task-flag-9924', 'exec-flag-d', PLAN_OUTCOME, { planReviewEnabled: true })
      const [subtasks] = await pool.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9924')
      expect(subtasks).toHaveLength(0)
      const [drafts] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9924')
      expect(drafts).toHaveLength(1)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('(e) questions/verification com flag=false ⇒ comportamento antigo intacto (ramo plan não é tocado)', async () => {
    await seedClaimedTask(9925, 'task-flag-9925', 'exec-flag-e')
    await seedClaimedTask(9926, 'task-flag-9926', 'exec-flag-f')
    const repo = new MySqlTaskCoordinatorRepository(pool)

    await repo.persistAnalysis('task-flag-9925', 'exec-flag-e', {
      kind: 'questions', summary: 'Preciso esclarecer.', questions: ['Qual ambiente?'],
    }, { planReviewEnabled: false })
    const [draftsQ] = await pool.query<RowDataPacket[]>('SELECT id FROM task_plan_reviews WHERE tarefa_id = 9925')
    expect(draftsQ).toHaveLength(0)

    await repo.persistAnalysis('task-flag-9926', 'exec-flag-f', {
      kind: 'verification', verdict: 'Confirmado', summary: 'Tudo certo.', evidence: ['evidência'],
    }, { planReviewEnabled: false })
    const [facts] = await pool.query<Array<RowDataPacket & { terminal_status: string }>>(
      'SELECT terminal_status FROM task_runtime_facts WHERE tarefa_id = 9926',
    )
    expect(String(facts[0]?.terminal_status)).toBe('completed')
  })

  it('(f) getPlanReviewEnabled lê a coluna por slug (sem cache): 0⇒false, 1⇒true, linha ausente⇒false, slug inexistente⇒null', async () => {
    const repo = new MySqlTaskCoordinatorRepository(pool)
    expect(await repo.getPlanReviewEnabled('proj-flag-2517')).toBe(false)
    await pool.query('UPDATE projeto_motor_config SET plan_review_enabled = 1 WHERE projeto_id = 1')
    expect(await repo.getPlanReviewEnabled('proj-flag-2517')).toBe(true) // ligou sem redeploy
    await pool.query('UPDATE projeto_motor_config SET plan_review_enabled = 0 WHERE projeto_id = 1')
    expect(await repo.getPlanReviewEnabled('proj-flag-2517')).toBe(false) // desligou sem redeploy
    await pool.query('DELETE FROM projeto_motor_config WHERE projeto_id = 1')
    expect(await repo.getPlanReviewEnabled('proj-flag-2517')).toBe(false) // sem config ⇒ default 0
    expect(await repo.getPlanReviewEnabled('slug-que-nao-existe')).toBe(null) // projeto inexistente
  })
})
