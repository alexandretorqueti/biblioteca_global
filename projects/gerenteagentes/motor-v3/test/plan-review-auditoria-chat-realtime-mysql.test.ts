// @vitest-environment node
/**
 * task-p2-1402 (funcionalidade revisao-de-plano-analista), subtarefa 2498 —
 * AUDITORIA + CHAT + REALTIME da materialização condicionada (entregáveis 1-3).
 * SUÍTE DE AMBIENTE: MySQL real (database scratch isolada; falha alto sem
 * MySQL — sem skip silencioso), mesmo padrão das irmãs
 * plan-review-materialization-condicionada-2487-mysql / retomada-2488-mysql.
 *
 * O que esta suíte trava (critérios de aceite da subtarefa):
 *  1. `materializeDraftForExecution` persiste TODAS as colunas de auditoria da
 *     migration 0160 (diff_json, subtarefas_antes/depois, skip_assinatura,
 *     duracao_ms, prompt_execucao_id) junto aos campos 0158, com o guard
 *     `veredito IS NULL` (nunca reabre parecer gravado);
 *  2. chat da tarefa: 1 mensagem `role='assistant'` em `alterado`, 0 em
 *     `identico`, 1 aviso em `skip` e em `rejeitado` — cada mensagem com o
 *     correspondente `task.chat.message.created` no outbox;
 *  3. fato canônico em `tarefa_eventos` (`plan_review_applied` para
 *     identico/alterado, `plan_review_skipped` para skip/rejeitado, ator/origem
 *     'motor') projetado pós-commit como `history.entry.created` com
 *     `event_id = hist:<id>` — nenhum canal realtime novo;
 *  4. replay (materializeDraftForExecution 2× com o mesmo executionId) ⇒
 *     `already_materialized` sem duplicar `tarefa_chats` nem `tarefa_eventos`;
 *  5. retomada SEM registration em memória (parecer já gravado na linha,
 *     crash entre registro e materialização) também publica chat/evento a
 *     partir das colunas persistidas.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AnalysisOutcome } from '../src/analysis/AnalystReply.js'
import { MySqlTaskCoordinatorRepository } from '../src/coordinator/index.js'
import { registerPlanReviewOutcome, type ConsumedPlanReviewOutcome } from '../src/review/index.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  REALTIME_PROJECTION_SCRATCH_DDL,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
const MIGRATION_0155 = fileURLToPath(new URL('../../migrations/0158_task_plan_reviews.sql', import.meta.url))
const MIGRATION_0156 = fileURLToPath(new URL('../../migrations/0159_subtarefas_task_plan_review_id.sql', import.meta.url))
const MIGRATION_0157 = fileURLToPath(new URL('../../migrations/0160_task_plan_reviews_auditoria_diff.sql', import.meta.url))

// DDLs fiéis às irmãs (persistAnalysis grava chat do analista; o fato canônico
// da revisão vive em tarefa_eventos — mesma forma de block-wait-cancel-realtime).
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

// Colunas de subtarefas que a materialização escreve (mesma lista das irmãs).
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

/** Candidato no contrato snake_case do revisor (migration 0155). */
type Candidato = { subtarefas: Array<Record<string, unknown>>; requirements: Array<{ id: string; description: string }>; coverage: Array<Record<string, unknown>>; estrategia: string; resumo_alteracoes: string }

function candidato(mutar?: (plan: Candidato) => void): Candidato {
  const plan: Candidato = {
    subtarefas: PLANO_ANALISTA.subtasks.map(s => ({
      seq: s.seq, titulo: s.titulo, scope: s.scope, acceptance_criteria: [...s.acceptanceCriteria],
      deliverables: [...s.deliverables], requirements_covered: [...s.requirementsCovered],
      depends_on: [...(s as { dependsOn?: number[] }).dependsOn ?? []], completion_kind: 'code_change',
    })),
    requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
    coverage: [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [2] }],
    estrategia: 'preservar a estrutura original do analista',
    resumo_alteracoes: 'nenhuma alteracao material',
  }
  if (mutar) mutar(plan)
  return plan
}

function revised(consumido: Candidato, extras: Partial<ConsumedPlanReviewOutcome> = {}): ConsumedPlanReviewOutcome {
  return {
    status: 'revised', plan: consumido as unknown as Record<string, unknown>,
    model: 'm-rev', provider: 'p-rev', sessionKey: 'sess-rev',
    durationMs: 4321, promptExecutionId: 777, ...extras,
  }
}

function jsonVal(value: unknown): unknown {
  if (typeof value === 'string') { try { return JSON.parse(value) } catch { return value } }
  return value
}

let pool: Pool
let admin: Connection | undefined
let database = ''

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

let taskSeq = 9700
async function seedClaimedTask(prefix: string, executionId: string): Promise<{ databaseId: number; externalId: string }> {
  const id = ++taskSeq
  const externalId = `task-aud-${prefix}-${id}`
  await pool.query(
    `INSERT INTO tarefas (id, projeto_id, titulo, external_id, tipo) VALUES (?, 1, 'tarefa auditoria chat realtime', ?, 'desenvolvimento')`,
    [id, externalId],
  )
  await pool.query(
    `INSERT INTO task_runtime_facts (tarefa_id, analysis_started_at, analysis_execution_id, created_at, updated_at)
     VALUES (?, NOW(), ?, NOW(), NOW())`,
    [id, executionId],
  )
  return { databaseId: id, externalId }
}

async function draftRowOf(tarefaId: number): Promise<RowDataPacket & Record<string, unknown>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    'SELECT * FROM task_plan_reviews WHERE tarefa_id = ? LIMIT 1', [tarefaId],
  )
  return rows[0] as RowDataPacket & Record<string, unknown>
}

async function chatRows(tarefaId: number): Promise<Array<RowDataPacket & Record<string, unknown>>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    'SELECT * FROM tarefa_chats WHERE tarefa_id = ? ORDER BY id ASC', [tarefaId],
  )
  return rows
}

async function planReviewEvents(tarefaId: number): Promise<Array<RowDataPacket & Record<string, unknown>>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    `SELECT * FROM tarefa_eventos WHERE tarefa_id = ? AND evento IN ('plan_review_applied','plan_review_skipped') ORDER BY id ASC`, [tarefaId],
  )
  return rows
}

async function outboxRows(tarefaId: number): Promise<Array<RowDataPacket & Record<string, unknown>>> {
  const [rows] = await pool.query<Array<RowDataPacket & Record<string, unknown>>>(
    'SELECT event_id, type, payload FROM realtime_event_outbox WHERE task_id = ?', [tarefaId],
  )
  return rows
}

/**
 * Runner de um cenário completo: draft + parecer (via registration) +
 * materialização. Retorna os artefatos para as asserções por veredito.
 */
async function runScenario(prefix: string, registration: ReturnType<typeof registerPlanReviewOutcome>) {
  const executionId = `exec-aud-${prefix}`
  const { databaseId, externalId } = await seedClaimedTask(prefix, executionId)
  const repo = new MySqlTaskCoordinatorRepository(pool)
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await repo.persistAnalysis(externalId, executionId, PLANO_ANALISTA)
    const result = await repo.materializeDraftForExecution(externalId, executionId, registration)
    return { databaseId, externalId, executionId, result }
  } finally {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  }
}

describe('auditoria + chat + realtime da materialização (task-p2-1402/2498) — MySQL real', () => {
  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [CHATS_DDL, TASK_EVENTS_DDL, CHECKPOINTS_DDL, ANALYST_SESSIONS_DDL, ...REALTIME_PROJECTION_SCRATCH_DDL, ...SUBTAREFAS_ALTERS])
    await applyMigrationFile(MIGRATION_0155)
    await applyMigrationFile(MIGRATION_0156)
    await applyMigrationFile(MIGRATION_0157)
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(1a) alterado (fusao 2→1): todas as colunas 0160 persistidas + 1 chat + evento aplicado + projeção hist:<id>', async () => {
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

    const { databaseId, result } = await runScenario('alterado', registration)
    expect(result).toMatchObject({ status: 'materialized', veredito: 'alterado', subtaskCount: 1 })

    // --- 1) persistência das colunas de auditoria (0158 + 0160) ---
    const draft = await draftRowOf(databaseId)
    expect(String(draft.veredito)).toBe('alterado')
    expect(String(draft.modelo)).toBe('m-rev')
    expect(String(draft.provider)).toBe('p-rev')
    expect(String(draft.sessao_id)).toBe('sess-rev')
    expect(Number(draft.prompt_execucao_id)).toBe(777)
    expect(Number(draft.duracao_ms)).toBe(4321)
    expect(Number(draft.subtarefas_antes)).toBe(2)
    expect(Number(draft.subtarefas_depois)).toBe(1)
    expect(draft.skip_assinatura ?? null).toBeNull() // alterado nunca tem assinatura de skip
    const diff = jsonVal(draft.diff_json) as Record<string, unknown>
    expect(diff).toMatchObject({ beforeCount: 2, afterCount: 1 })
    expect(Array.isArray(diff.removed)).toBe(true)
    // Classificação dos tipos de mudança presente (fusao/ajuste/remocao — a
    // heurística de pareamento é do módulo puro 2497; aqui importa o registro).
    const counts = diff.changeTypes as Record<string, number>
    expect(Object.keys(counts).sort()).toEqual(['adicao', 'ajuste_escopo_criterio', 'divisao', 'fusao', 'remocao'])
    const mudancas = (diff.added as unknown[]).length + (diff.removed as unknown[]).length + (diff.modified as unknown[]).length
    expect(mudancas).toBeGreaterThan(0)
    const justificativas = String(draft.justificativas ?? '')
    expect(justificativas).toContain('fusao 2→1')

    // --- 2) chat: exatamente 1 mensagem assistant legível, nunca em identico ---
    const chats = await chatRows(databaseId)
    expect(chats).toHaveLength(1)
    expect(String(chats[0]!.role)).toBe('assistant')
    const texto = String(chats[0]!.texto)
    expect(texto).toContain('Plano revisado: 2 → 1 subtarefas.')

    // --- 3) evento canônico + projeção realtime ---
    const eventos = await planReviewEvents(databaseId)
    expect(eventos).toHaveLength(1)
    expect(String(eventos[0]!.evento)).toBe('plan_review_applied')
    expect(String(eventos[0]!.ator)).toBe('motor')
    expect(String(eventos[0]!.origem)).toBe('motor')
    const payload = jsonVal(eventos[0]!.payload) as Record<string, unknown>
    expect(payload).toMatchObject({
      draftId: Number(draft.id), executionId: 'exec-aud-alterado', veredito: 'alterado',
      subtarefasAntes: 2, subtarefasDepois: 1, modelo: 'm-rev', provider: 'p-rev',
      sessaoId: 'sess-rev', promptExecucaoId: 777, duracaoMs: 4321,
    })
    expect(payload.changeTypes).toBeTruthy()

    const outbox = await outboxRows(databaseId)
    const chatEvent = outbox.find(e => e.type === 'task.chat.message.created')
    expect(chatEvent).toBeDefined()
    const histEvent = outbox.find(e => e.type === 'history.entry.created')
    expect(histEvent).toBeDefined()
    expect(String(histEvent!.event_id)).toBe(`hist:${Number(eventos[0]!.id)}`)
    const histPayload = jsonVal(histEvent!.payload) as Record<string, unknown>
    expect(histPayload).toMatchObject({
      draftId: Number(draft.id),
      executionId: 'exec-aud-alterado',
      veredito: 'alterado',
      subtarefasAntes: 2,
      subtarefasDepois: 1,
      modelo: 'm-rev',
      provider: 'p-rev',
      sessaoId: 'sess-rev',
      promptExecucaoId: 777,
      duracaoMs: 4321,
      justificativas: payload.justificativas,
    })
    expect(histPayload.changeTypes).toEqual(payload.changeTypes)
  })

  it('(1b) identico: colunas persistidas, ZERO mensagens de chat, evento aplicado projetado', async () => {
    const registration = registerPlanReviewOutcome(revised(candidato()), PLANO_ANALISTA)
    expect(registration.line.veredito).toBe('identico')

    const { databaseId, result } = await runScenario('identico', registration)
    expect(result).toMatchObject({ status: 'materialized', veredito: 'identico', subtaskCount: 2 })

    const draft = await draftRowOf(databaseId)
    expect(String(draft.veredito)).toBe('identico')
    expect(Number(draft.subtarefas_antes)).toBe(2)
    expect(Number(draft.subtarefas_depois)).toBe(2)
    expect(Number(draft.duracao_ms)).toBe(4321)
    expect(Number(draft.prompt_execucao_id)).toBe(777)

    // silêncio obrigatório no chat (nem tarefa_chats nem task.chat.message.created).
    expect(await chatRows(databaseId)).toHaveLength(0)
    const outbox = await outboxRows(databaseId)
    expect(outbox.some(e => e.type === 'task.chat.message.created')).toBe(false)

    const eventos = await planReviewEvents(databaseId)
    expect(eventos).toHaveLength(1)
    expect(String(eventos[0]!.evento)).toBe('plan_review_applied')
    const hist = outbox.find(e => e.type === 'history.entry.created')
    expect(hist).toBeDefined()
    expect(String(hist!.event_id)).toBe(`hist:${Number(eventos[0]!.id)}`)
    const histPayload = jsonVal(hist!.payload) as Record<string, unknown>
    expect(histPayload).toMatchObject({
      draftId: Number(draft.id),
      executionId: 'exec-aud-identico',
      veredito: 'identico',
      subtarefasAntes: 2,
      subtarefasDepois: 2,
    })
  })

  it('(1c) skip: aviso no chat com assinatura, skip_assinatura/duracao persistidos, evento plan_review_skipped', async () => {
    const registration = registerPlanReviewOutcome(
      {
        status: 'skipped', reason: 'technical_failure', signature: 'plan_review_skipped:technical_failure:context_compaction',
        failureSignature: 'context_compaction', error: 'parede de contexto', model: 'm-rev', provider: 'p-rev',
        sessionKey: 'sess-rev', durationMs: 900, promptExecutionId: 888,
      } as unknown as ConsumedPlanReviewOutcome,
      PLANO_ANALISTA,
    )
    expect(registration.line.veredito).toBe('skip')

    const { databaseId, result } = await runScenario('skip', registration)
    expect(result).toMatchObject({ status: 'materialized', veredito: 'skip', subtaskCount: 2 }) // fail-open: plano do analista

    const draft = await draftRowOf(databaseId)
    expect(String(draft.skip_assinatura)).toBe('plan_review_skipped:technical_failure:context_compaction')
    expect(Number(draft.duracao_ms)).toBe(900)
    expect(Number(draft.prompt_execucao_id)).toBe(888)
    expect(Number(draft.subtarefas_antes)).toBe(2)
    expect(Number(draft.subtarefas_depois)).toBe(2) // sem plano revisor: retrato "zero alterações"

    const chats = await chatRows(databaseId)
    expect(chats).toHaveLength(1)
    expect(String(chats[0]!.role)).toBe('assistant')
    expect(String(chats[0]!.texto)).toContain('Revisão de plano pulada')

    const eventos = await planReviewEvents(databaseId)
    expect(eventos).toHaveLength(1)
    expect(String(eventos[0]!.evento)).toBe('plan_review_skipped')
    const payload = jsonVal(eventos[0]!.payload) as Record<string, unknown>
    expect(payload).toMatchObject({ veredito: 'skip', skipAssinatura: 'plan_review_skipped:technical_failure:context_compaction' })

    const outbox = await outboxRows(databaseId)
    expect(outbox.some(e => e.type === 'task.chat.message.created')).toBe(true)
    const hist = outbox.find(e => e.type === 'history.entry.created')
    expect(String(hist?.event_id)).toBe(`hist:${Number(eventos[0]!.id)}`)
    const histPayload = jsonVal(hist!.payload) as Record<string, unknown>
    expect(histPayload).toMatchObject({
      draftId: Number(draft.id),
      executionId: 'exec-aud-skip',
      veredito: 'skip',
      skipAssinatura: 'plan_review_skipped:technical_failure:context_compaction',
      duracaoMs: 900,
      promptExecucaoId: 888,
      subtarefasAntes: 2,
      subtarefasDepois: 2,
    })
  })

  it('(1d) rejeitado: aviso no chat com motivo, evento plan_review_skipped, fail-open com plano do analista', async () => {
    // candidato viola depends_on para frente ⇒ rejeitado pelas invariantes (2486).
    const registration = registerPlanReviewOutcome(revised(candidato(plan => {
      plan.subtarefas[1]!.depends_on = [2] // ciclo/para frente — inválido
      plan.resumo_alteracoes = 'ajuste invalido'
    })), PLANO_ANALISTA)
    expect(registration.line.veredito).toBe('rejeitado')

    const { databaseId, result } = await runScenario('rejeitado', registration)
    expect(result).toMatchObject({ status: 'materialized', veredito: 'rejeitado', subtaskCount: 2 })

    const draft = await draftRowOf(databaseId)
    expect(draft.motivo_rejeicao).not.toBeNull()
    expect(draft.motivo_rejeicao).not.toBeNull()
    expect(String(draft.motivo_rejeicao)).toContain('plano candidato inválido')
    expect(String(draft.skip_assinatura)).toBe('plan_review_rejected')

    const chats = await chatRows(databaseId)
    expect(chats).toHaveLength(1)
    expect(String(chats[0]!.texto)).toContain('rejeitado')

    const eventos = await planReviewEvents(databaseId)
    expect(eventos).toHaveLength(1)
    expect(String(eventos[0]!.evento)).toBe('plan_review_skipped')
    const outbox = await outboxRows(databaseId)
    expect(outbox.some(e => e.type === 'task.chat.message.created')).toBe(true)
    const hist = outbox.find(e => e.type === 'history.entry.created')
    expect(String(hist?.event_id)).toBe(`hist:${Number(eventos[0]!.id)}`)
    const histPayload = jsonVal(hist!.payload) as Record<string, unknown>
    expect(histPayload).toMatchObject({
      draftId: Number(draft.id),
      executionId: 'exec-aud-rejeitado',
      veredito: 'rejeitado',
      skipAssinatura: 'plan_review_rejected',
      subtarefasAntes: 2,
      subtarefasDepois: 2,
    })
    expect(String(histPayload.motivoRejeicao)).toContain('plano candidato inválido')
  })

  it('(2) replay com o mesmo executionId: already_materialized sem duplicar chat nem eventos', async () => {
    const registration = registerPlanReviewOutcome(revised(candidato(plan => {
      plan.subtarefas = [{
        seq: 1, titulo: 'Sub A+B (fundidas)', scope: 'Escopo único', acceptance_criteria: ['OK-A', 'OK-B'],
        deliverables: ['Entrega única'], requirements_covered: ['REQ-1', 'REQ-2'], depends_on: [], completion_kind: 'code_change',
      }]
      plan.coverage = [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [1] }]
      plan.resumo_alteracoes = 'fusao 2→1'
    })), PLANO_ANALISTA)
    const { databaseId, externalId, executionId } = await runScenario('replay', registration)
    const chatsPrimeiros = await chatRows(databaseId)
    const eventosPrimeiros = await planReviewEvents(databaseId)
    expect(chatsPrimeiros).toHaveLength(1)
    expect(eventosPrimeiros).toHaveLength(1)

    // Replay com registration divergente em memória: o guard `veredito IS NULL`
    // preserva o primeiro parecer e o ramo already_materialized não escreve nada.
    const repo = new MySqlTaskCoordinatorRepository(pool)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    let second: Awaited<ReturnType<MySqlTaskCoordinatorRepository['materializeDraftForExecution']>>
    try {
      second = await repo.materializeDraftForExecution(externalId, executionId, registration)
    } finally {
      logSpy.mockRestore()
    }
    expect(second).toMatchObject({ status: 'already_materialized' })
    expect(await chatRows(databaseId)).toHaveLength(1) // sem duplicar
    expect(await planReviewEvents(databaseId)).toHaveLength(1) // sem duplicar
    const draft = await draftRowOf(databaseId)
    expect(String(draft.veredito)).toBe('alterado') // parecer original intocado
  })

  it('(3) retomada sem registration (parecer gravado na linha): chat/evento publicados das colunas persistidas', async () => {
    const executionId = 'exec-aud-retomada'
    const { databaseId, externalId } = await seedClaimedTask('retomada', executionId)
    const repo = new MySqlTaskCoordinatorRepository(pool)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await repo.persistAnalysis(externalId, executionId, PLANO_ANALISTA)
      // Estado pós-crash: parecer 'skip' JÁ gravado com as colunas de auditoria.
      await pool.query(
        `UPDATE task_plan_reviews
            SET veredito = 'skip', modelo = 'm-ret', provider = 'p-ret', sessao_id = 'sess-ret',
                skip_assinatura = 'plan_review_skipped:capacity_wait', duracao_ms = 1200,
                prompt_execucao_id = 999, subtarefas_antes = 2, subtarefas_depois = 2,
                justificativas = 'motivo_skip=capacity_wait'
          WHERE tarefa_id = ? AND analysis_execution_id = ?`,
        [databaseId, executionId],
      )
      const result = await repo.materializeDraftForExecution(externalId, executionId, null)
      expect(result).toMatchObject({ status: 'materialized', veredito: 'skip' })

      const chats = await chatRows(databaseId)
      expect(chats).toHaveLength(1)
      expect(String(chats[0]!.texto)).toContain('Revisão de plano pulada')
      expect(String(chats[0]!.texto)).toContain('plan_review_skipped:capacity_wait')

      const eventos = await planReviewEvents(databaseId)
      expect(eventos).toHaveLength(1)
      expect(String(eventos[0]!.evento)).toBe('plan_review_skipped')
      const payload = jsonVal(eventos[0]!.payload) as Record<string, unknown>
      expect(payload).toMatchObject({
        veredito: 'skip', modelo: 'm-ret', provider: 'p-ret', sessaoId: 'sess-ret',
        promptExecucaoId: 999, duracaoMs: 1200, skipAssinatura: 'plan_review_skipped:capacity_wait',
        subtarefasAntes: 2, subtarefasDepois: 2,
      })
      const outbox = await outboxRows(databaseId)
      const hist = outbox.find(e => e.type === 'history.entry.created')
      expect(String(hist?.event_id)).toBe(`hist:${Number(eventos[0]!.id)}`)
      const histPayload = jsonVal(hist!.payload) as Record<string, unknown>
      expect(histPayload).toMatchObject({
        draftId: payload.draftId,
        executionId: 'exec-aud-retomada',
        veredito: 'skip',
        subtarefasAntes: 2,
        subtarefasDepois: 2,
        skipAssinatura: 'plan_review_skipped:capacity_wait',
      })
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })
})
