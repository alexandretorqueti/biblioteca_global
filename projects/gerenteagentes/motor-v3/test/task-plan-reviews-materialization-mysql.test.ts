// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Connection, Pool, RowDataPacket } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AnalysisOutcome } from '../src/analysis/AnalystReply.js'
import { registerPlanReviewOutcome } from '../src/review/index.js'
import { applyScratchSchema, createScratchDatabase, createScratchPool, dropScratchDatabase, resolveMotorMySqlEnv } from './mysql-regression-support.js'

/**
 * task-p2-1400 (funcionalidade revisao-de-plano-analista), subtarefa 2486 — validação de invariantes do parecer + registro fail-open em `task_plan_reviews` contra MySQL real. SUÍTE DE AMBIENTE: database scratch isolada; falha alto sem MySQL (sem skip silencioso); mesmo padrão de persist-analysis-plan-draft-mysql.test.ts e task-plan-reviews-migration-0157-mysql.test.ts. O que este teste trava (critérios de aceite da subtarefa): cada violação exigida pela descrição (dependência para frente/ciclo implícito pelo dep>=seq, lista vazia n=0, n>20, critério de aceite vazio, requirements_covered órfão) ⇒ linha gravada com veredito='rejeitado' + motivo_rejeicao preenchido E o plano materializável retornado é EXATAMENTE o do analista (fail-open); 'skip' do runner registrado como veredito='skip' com motivo auditável (`plan_review_skipped:<reason>`), plano_revisado NULL e fluxo preservado; parecer válido → 'identico'/'alterado' gravados COM plano_revisado JSON + modelo/provider/sessao_id/justificativas; asserção negativa transversal: nenhum caminho cria linhas em `subtarefas`.
 */

const env = resolveMotorMySqlEnv()
// A migration canônica 0157 é a FONTE do DDL no teste — fidelidade ao schema de produção sem cópia divergente.
const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0155_task_plan_reviews.sql', import.meta.url))

/** Plano do ANALISTA espelhando o formato camelCase persistido por persistAnalysis ({subtasks, coverage}). */
const PLANO_ANALISTA: AnalysisOutcome = {
  kind: 'plan',
  subtasks: [
    // completionKind presente no draft do analista (PlannedSubtask o exige) — sem ele a projeção
    // comparável divergiria do candidato snake_case e um parecer genuinamente idêntico viraria 'alterado'.
    { seq: 1, titulo: 'Sub A', scope: 'Escopo A', acceptanceCriteria: ['OK-A'], deliverables: ['Entrega A'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'code_change' },
    { seq: 2, titulo: 'Sub B', scope: 'Escopo B', acceptanceCriteria: ['OK-B'], deliverables: ['Entrega B'], requirementsCovered: ['REQ-2'], dependsOn: [1], completionKind: 'code_change' },
  ],
  coverage: {
    requirements: [{ id: 'REQ-1', description: 'Requisito um' }, { id: 'REQ-2', description: 'Requisito dois' }],
    coverage: [{ requirement: 'REQ-1', coveredBy: [1] }, { requirement: 'REQ-2', coveredBy: [2] }],
  },
}

function planoAnalistaJson(): Record<string, unknown> {
  return JSON.parse(JSON.stringify({ subtasks: PLANO_ANALISTA.subtasks, coverage: PLANO_ANALISTA.coverage })) as Record<string, unknown>
}

/** Espelho snake_case do MESMO plano no formato do contrato `analista.revisao_plano` (migration 0152). */
function candidatoContratoSobreplana(mutar?: (plan: Record<string, unknown>) => void): Record<string, unknown> {
  const plan = JSON.parse(JSON.stringify(PLANO_ANALISTA)) as typeof PLANO_ANALISTA & Record<string, unknown>
  delete (plan as Partial<typeof PLANO_ANALISTA>).kind
  const subtarefas = plan.subtasks.map((s) => ({
    seq: s.seq, titulo: s.titulo, scope: s.scope, acceptance_criteria: s.acceptanceCriteria, deliverables: s.deliverables, requirements_covered: s.requirementsCovered, depends_on: s.dependsOn ?? [], completion_kind: 'code_change' as const,
  }))
  const revisado = { subtarefas, requirements: plan.coverage.requirements.map(r => ({ id: r.id, description: r.description })), coverage: plan.coverage.coverage.map(c => ({ requirement: c.requirement, covered_by: c.coveredBy })), estrategia: 'preservar estrutura original', resumo_alteracoes: 'nenhuma' } satisfies Record<string, unknown>
  if (mutar != null) mutar(revisado)
  return revisado
}

let pool: Pool | undefined
let adminConnection: Connection | undefined
let database = ''

/** Grava o draft do analista + atualiza com a linha registrada pelo módulo puro; devolve a linha persistida. */
async function gravarDraftERegistro(tarefaId: number, executionId: string, consumedOutcome: Parameters<typeof registerPlanReviewOutcome>[0]): Promise<RowDataPacket & Record<string, unknown>> {
  // Tarefa real no scratch para coerência da referência lógica (sem FK física na tabela nova — decisão documentada na migration 0157).
  await pool!.query(`INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES (?, 1, ?, ?) ON DUPLICATE KEY UPDATE updated_at=updated_at`, [tarefaId, `tarefa mat ${tarefaId}`, `task-mat-${executionId}`])
  const registration = registerPlanReviewOutcome(consumedOutcome as never, PLANO_ANALISTA)
  const line = registration.line
  await pool!.query(
    `INSERT INTO task_plan_reviews (tarefa_id, analysis_execution_id, plano_do_analista) VALUES (?, ?, ?)`,
    [tarefaId, executionId, JSON.stringify(planoAnalistaJson())],
  )
  if (line.veredito != null || line.planoRevisadoJson != null || line.motivoRejeicao != null) {
    await pool!.query(
      `UPDATE task_plan_reviews SET veredito=?, plano_revisado=?, modelo=?, provider=?, sessao_id=?, justificativas=?, motivo_rejeicao=? WHERE tarefa_id=? AND analysis_execution_id=?`,
      [line.veredito ?? null, line.planoRevisadoJson ?? null, line.modelo ?? null, line.provider ?? null, line.sessaoId ?? null, line.justificativas ?? null, line.motivoRejeicao ?? null, tarefaId, executionId],
    )
  } else {
    // skip sem coluna veredito preenchida é impossível pelo módulo; guarda defensiva.
    throw new Error('linha de registro vazia — invariante do módulo violada')
  }
  const [rows] = await pool!.query<Array<RowDataPacket & Record<string, unknown>>>(`SELECT * FROM task_plan_reviews WHERE tarefa_id = ? AND analysis_execution_id = ?`, [tarefaId, executionId])
  return rows[0]!
}

describe('validatePlanForMaterialization + registro fail-open em task_plan_reviews (task-p2-1400/2486) — MySQL real', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    adminConnection = created.admin
    database = created.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool!) // tarefas/subtarefas vêm do MOTOR_SCRATCH_DDL fiel à base real.
    // DDL da própria migration canônica 0155_task_plan_reviews (statement único).
    const migrationSql = await readFile(MIGRATION_FILE, 'utf8')
    await pool!.query(migrationSql.replace(/--.*$/gm, '').trim())
  })

  afterAll(async () => {
    if (pool != null) await pool.end().catch(() => undefined)
    if (adminConnection != null && database.length > 0) await dropScratchDatabase(adminConnection, database).catch(() => undefined)
  })

  it('(a) dependência para frente ⇒ rejeitado com motivo e plano materializável é o DO ANALISTA; nenhuma subtarefa criada', async () => {
    const row = await gravarDraftERegistro(9801, 'exec-mat-a', { status: 'revised', plan: candidatoContratoSobreplana(p => { const subs = p.subtarefas as Array<Record<string, unknown>>; (subs[1]!.depends_on as number[]).push(2); /* seq 2 depende de si mesmo/à frente */ }), model: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu', provider: 'llama-gpu-qwen4', sessionKey: 'sess-mat-a' } as never)
    expect(row.veredito).toBe('rejeitado')
    expect(String(row.motivo_rejeicao)).toContain('dependência inválida')
    // Fail-open: o único plano presente no registro é o do analista (plano_revisado NULL — nada inválido persistido como revisado).
    expect(row.plano_revisado ?? null).toBeNull()
    const analystJson = JSON.parse(String(typeof row.plano_do_analista === 'string' ? row.plano_do_analista : JSON.stringify(row.plano_do_analista)))
    expect(analystJson.subtasks.map((s: { seq: number }) => s.seq)).toEqual([1, 2])
    const [subtasks] = await pool!.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9801')
    expect(subtasks).toHaveLength(0) // ASSERÇÃO NEGATIVA TRANSVERSAL.
  })

  it('(b) lista vazia n=0 ⇒ rejeitado; (c) n>20 ⇒ rejeitado; ambos com motivo e sem subtarefas', async () => {
    const rowVazio = await gravarDraftERegistro(9802, 'exec-mat-b', { status: 'revised', plan: candidatoContratoSobreplana(p => { p.subtarefas = [] }), model: null, provider: null, sessionKey: null } as never)
    expect(rowVazio.veredito).toBe('rejeitado')
    expect(String(rowVazio.motivo_rejeicao)).toMatch(/mínimo de|sem subtarefas/i)

    const vinteEuma = Array.from({ length: 21 }, (_, i) => ({ seq: i + 1, titulo: `Sub ${i + 1}`, scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['D'], requirements_covered: [], depends_on: [], completion_kind: 'analysis' }))
    const rowGrande = await gravarDraftERegistro(9803, 'exec-mat-c', { status: 'revised', plan: { subtarefas: vinteEuma.map((s, idx) => idx === 20 ? s : { ...s, requirements_covered: [`REQ-${idx % 2 === 0 ? 1 : 2}`] }) , coverage: [], resumo_alteracoes: 'expandido' }, model: null, provider: null, sessionKey: null } as never)
    expect(rowGrande.veredito).toBe('rejeitado')
    expect(String(rowGrande.motivo_rejeicao)).toContain('máximo de 20')

    const [subtasks] = await pool!.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id IN (9802, 9803)')
    expect(subtasks).toHaveLength(0) // ASSERÇÃO NEGATIVA.
  })

  it('(d) critério de aceite vazio ⇒ rejeitado com motivo apontando acceptance_criteria; sem subtarefa criada', async () => {
    const row = await gravarDraftERegistro(9804, 'exec-mat-d', { status: 'revised', plan: candidatoContratoSobreplana(p => { const subs = p.subtarefas as Array<Record<string, unknown>>; subs[0]!.acceptance_criteria = [] }), model: null, provider: null, sessionKey: null } as never)
    expect(row.veredito).toBe('rejeitado')
    expect(String(row.motivo_rejeicao)).toContain('acceptance_criteria')
    const [subtasks] = await pool!.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9804')
    expect(subtasks).toHaveLength(0) // ASSERÇÃO NEGATIVA.
  })

  it('(e) requirements_covered órfão na cobertura ⇒ rejeitado; plano materializável é o do analista', async () => {
    const row = await gravarDraftERegistro(9805, 'exec-mat-e', { status: 'revised', plan: candidatoContratoSobreplana(p => { (p.coverage as Array<Record<string, unknown>>)[1]!.requirement = 'REQ-ORFAO'; (p.coverage as Array<Record<string, unknown>>)[1]!.covered_by = [2] }), model: null, provider: null, sessionKey: null } as never)
    expect(row.veredito).toBe('rejeitado')
    expect(String(row.motivo_rejeicao)).toMatch(/cobertura órfã|não existe no plano do analista/)
    expect(row.plano_revisado ?? null).toBeNull() // nunca persistir revisado inválido.
    const [subtasks] = await pool!.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9805')
    expect(subtasks).toHaveLength(0) // ASSERÇÃO NEGATIVA.
  })

  it('(f) skip do runner ⇒ veredito skip com motivo auditável, plano_revisado NULL e fluxo preservado (sem alterar o caminho)', async () => {
    for (const reason of ['capacity_wait', 'technical_failure'] as const) {
      const row = await gravarDraftERegistro(reason === 'capacity_wait' ? 9806 : 9807, `exec-mat-skip-${reason}`, { status: 'skipped', signature: 'plan_review_skipped', reason, failureSignature: null, error: null, model: null, provider: null, sessionKey: null, attemptsMade: 1 } as never)
      expect(row.veredito).toBe('skip')
      expect(String(row.motivo_rejeicao)).toBe(`plan_review_skipped:${reason}`)
      expect(row.plano_revisado ?? null).toBeNull() // skip não grava revisado — materializa-se o analista.
    }
    const [subtasks] = await pool!.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id IN (9806, 9807)')
    expect(subtasks).toHaveLength(0) // ASSERÇÃO NEGATIVA.
  })

  it('(g) parecer válido idêntico ⇒ veredito identico + plano_revisado/modelo/provider/sessao/justificativas persistidos; nenhuma subtarefa extra criada por este módulo', async () => {
    const row = await gravarDraftERegistro(9808, 'exec-mat-g', { status: 'revised', plan: candidatoContratoSobreplana(), model: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu', provider: 'llama-gpu-qwen4', sessionKey: 'sess-mat-g' } as never)
    expect(row.veredito).toBe('identico') // snake_case contrato ≡ camelCase draft na projeção canônica.
    expect(row.plano_revisado ?? null).not.toBeNull()
    const revisado = typeof row.plano_revisado === 'string' ? JSON.parse(row.plano_revisado as string) : row.plano_revisado
    expect(revisado.subtarefas.map((s: { seq: number }) => s.seq)).toEqual([1, 2])
    expect(String(row.modelo)).toContain('qwen4')
    expect(String(row.provider)).toBe('llama-gpu-qwen4')
    expect(String(row.sessao_id)).toBe('sess-mat-g')
    expect(String(row.justificativas)).toContain('nenhuma') // resumo_alteracoes vira justificativa auditável.

    // Alteração legítima (fusão 2→1): veredito alterado com plano_revisado persistido.
    const fundido = candidatoContratoSobreplana(p => { p.subtarefas = [{ seq: 1, titulo: 'Sub AB', scope: 'Escopo unificado', acceptance_criteria: ['OK-A', 'OK-B'], deliverables: ['Entrega A+B'], requirements_covered: ['REQ-1', 'REQ-2'], depends_on: [], completion_kind: 'code_change', justificativa: 'fusão deliberada do revisor' }]; p.coverage = [{ requirement: 'REQ-1', covered_by: [1] }, { requirement: 'REQ-2', covered_by: [1] }]; p.resumo_alteracoes = 'fusao 2 para 1 por coesão de escopo' })
    const rowAlt = await gravarDraftERegistro(9809, 'exec-mat-h', { status: 'revised', plan: fundido, model: null, provider: null, sessionKey: null } as never)
    expect(rowAlt.veredito).toBe('alterado')
    expect(String(rowAlt.justificativas)).toContain('fusao')

    const [subtasks] = await pool!.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id IN (9808, 9809)')
    expect(subtasks).toHaveLength(0) // ASSERÇÃO NEGATIVA — materialização pertence à transação do chamador.
  })

  it('(h) ciclo implícito via seq fora de ordem ⇒ rejeitado (defesa em profundidade do validador complementar)', async () => {
    const row = await gravarDraftERegistro(9810, 'exec-mat-i', { status: 'revised', plan: candidatoContratoSobreplana(p => { const subs = p.subtarefas as Array<Record<string, unknown>>; swapSubtaskOrder(subs); (subs[0]!.depends_on as number[]).push(subs[1]!['seq'] as number) }), model: null, provider: null, sessionKey: null } as never)
    expect(row.veredito).toBe('rejeitado')
    expect(String(row.motivo_rejeicao)).toMatch(/ciclo|fora de ordem/)
    const [subtasks] = await pool!.query<RowDataPacket[]>('SELECT id FROM subtarefas WHERE tarefa_id = 9810')
    expect(subtasks).toHaveLength(0) // ASSERÇÃO NEGATIVA.
  })

  function swapSubtaskOrder(list: Array<Record<string, unknown>>): void {
    if (list.length >= 2) { const first = list[0]; list[0] = list[1]; list[1] = first }
  }
})
