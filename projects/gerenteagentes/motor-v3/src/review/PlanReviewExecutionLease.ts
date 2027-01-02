// ---------------------------------------------------------------------------
// PlanReviewExecutionLease — lease de capacidade da sessão do REVISOR DE PLANO
// (funcionalidade revisao-de-plano-analista, task-p2-1398 subtarefa 1).
//
// Espelho fiel de `ReviewExecutionLease.ts` (task-p2-1234), com UMA diferença de
// semântica deliberada: a fase é própria (`plan_review`) e o vínculo é a TAREFA
// PRINCIPAL — não existe subtarefa para uma revisão que ainda nem materializou as
// subtarefas (a materialização só acontece depois do plano aprovado; tarefa 3 da
// funcionalidade). Por isso NÃO há resolução via `subtarefas.tarefa_id`: o caller
// informa o `tarefaId` diretamente e `subtarefa_id` fica NULL (coluna já é nullable).
// Regra de ouro inalterada (2026-12-07): quem conta a cota tem que ser quem executa —
// a revisão registra lease phase='plan_review' com model/provider do par SELECIONADO
// pela cadeia MONITOR, para que `providerCapacityDecision` conte exatamente como conta.
// ---------------------------------------------------------------------------

/** Porta mínima de query (compatível com mysql2 Pool/Connection e fakes). */
export interface PlanReviewLeaseDb {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>
}

/** Extrai as linhas de um resultado no formato mysql2 (`[rows, fields]`) ou array direto. */
function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    const first = result[0]
    if (Array.isArray(first)) return first as Record<string, unknown>[]
    return result as Record<string, unknown>[]
  }
  return []
}

/** Fase canônica da sessão revisora de plano em motor_active_executions.phase. */
export const PLAN_REVIEW_LEASE_PHASE = 'plan_review'

/** Default histórico do teto por projeto quando `motor_configuracoes` não tem a chave. */
export const PLAN_REVIEW_PROJECT_LIMIT_DEFAULT = 1

/** Resultado da decisão de vaga do projeto para a revisão de plano. */
export interface PlanReviewProjectCapacityDecision {
  /** `true` quando há vaga para abrir a sessão sem exceder o teto do projeto. */
  available: boolean
  /** Teto efetivo (`motor.max_workers_per_project`, clamp ≥ 1; default 1). */
  limit: number
  /** Subtarefas ativas do projeto (running/delivered/verifying). */
  activeSubtasks: number
  /** Leases phase='review' vivos + leases phase='plan_review' vivos do projeto. */
  activeReviews: number
}

/**
 * Registra (ou renova) o lease da revisão de plano com phase='plan_review'.
 * `INSERT ... ON DUPLICATE KEY UPDATE` no padrão dos leases existentes: re-execução na
 * mesma `executionId` renova heartbeat/expires e atualiza model/provider quando informados
 * (COALESCE preserva o registrado). TTL configurável pelo chamador em ms. Erro se o parâmetro obrigatório `tarefaId` for inválido — nunca cria lease fantasma.
 */
export async function registerPlanReviewLease(
  db: PlanReviewLeaseDb,
  input: { executionId: string; tarefaId: number | string; ttlMs: number; model?: string | null; provider?: string | null },
): Promise<void> {
  const taskId = Number(input.tarefaId)
  if (!Number.isFinite(taskId)) throw new Error(`registerPlanReviewLease: tarefa_id ${input.tarefaId} não é numérico`)

  await db.query(
    `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, model, provider, started_at, heartbeat_at, expires_at) VALUES (?, ?, NULL, 'plan_review', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND)) ON DUPLICATE KEY UPDATE heartbeat_at=NOW(), expires_at=VALUES(expires_at), phase='plan_review', model=COALESCE(VALUES(model), model), provider=COALESCE(VALUES(provider), provider)`,
    [input.executionId, taskId, input.model ?? null, input.provider ?? null, Math.max(1, Math.ceil(input.ttlMs / 1000))],
  )
}

/** Renova o TTL do lease da revisão de plano (heartbeat). */
export async function heartbeatPlanReviewLease(db: PlanReviewLeaseDb, executionId: string, ttlMs: number): Promise<void> {
  await db.query(
    "UPDATE motor_active_executions SET heartbeat_at=NOW(), expires_at=DATE_ADD(NOW(), INTERVAL ? SECOND) WHERE execution_id=? AND phase='plan_review'",
    [Math.max(1, Math.ceil(ttlMs / 1000)), executionId],
  )
}

/** Libera o lease da revisão de plano (sucesso ou falha — fail-open não deixa lease zumbi). */
export async function releasePlanReviewLease(db: PlanReviewLeaseDb, executionId: string): Promise<void> {
  await db.query("DELETE FROM motor_active_executions WHERE execution_id=? AND phase='plan_review'", [executionId])
}

/** Leases vivos phase='plan_review' do projeto (para diagnóstico/observabilidade). */
export async function listActivePlanReviewLeasesByProject(db: PlanReviewLeaseDb, projectSlug: string): Promise<number> {
  const rows = rowsOf(
    await db.query(
      `SELECT COUNT(*) AS c FROM motor_active_executions e
         INNER JOIN tarefas t ON t.id = e.tarefa_id
         INNER JOIN projetos_captados p ON p.id = t.projeto_id
        WHERE p.slug = ? AND e.phase = 'plan_review' AND e.expires_at > NOW()`,
      [projectSlug],
    ),
  )
  const raw = Number(rows[0]?.c)
  return Number.isFinite(raw) && raw >= 0 ? raw : 0
}

// ---------------------------------------------------------------------------
// postdeploy-28183c12 / subtarefa 2: SQL extraído como constante exportada para
// que os testes exercitem EXATAMENTE as consultas desta decisão (o harness dos
// testes faz match por fragmentos; string única = contrato auditável). Sem isso
// um refactor pudesse mover o SQL sem nenhum teste notar.
export const PLAN_REVIEW_PROJECT_LIMIT_SQL = `SELECT CAST(JSON_UNQUOTE(valor) AS UNSIGNED) AS limite FROM motor_configuracoes WHERE chave = 'motor.max_workers_per_project' LIMIT 1`

/** Contagens do domínio de vaga da revisão de plano (subtarefa 2, caso i/ii). */
export const PLAN_REVIEW_PROJECT_COUNTS_SQL = `SELECT (SELECT COUNT(*) FROM subtarefas s INNER JOIN tarefas t ON t.id = s.tarefa_id INNER JOIN projetos_captados p ON p.id = t.projeto_id WHERE p.slug = ? AND s.status IN ('running', 'delivered', 'verifying')) AS active_subtasks, (SELECT COUNT(*) FROM motor_active_executions e INNER JOIN tarefas t ON t.id = e.tarefa_id INNER JOIN projetos_captados p ON p.id = t.projeto_id WHERE p.slug = ? AND e.phase IN ('review', 'plan_review') AND e.expires_at > NOW()) AS active_reviews`

/**
 * Decide se o projeto tem vaga para mais uma sessão revisora de plano.
 * Espelho de `reviewProjectCapacityDecision` com UMA diferença deliberada:
 * não há exclusão da própria subtarefa — a revisão de plano roda ANTES da
 * materialização das subtarefas, então a tarefa dona pode nem ter subtarefas ativas;
 * as contagens são puramente do escopo do projeto. A reserva conta leases vivos
 * phase IN ('review','plan_review') + subtarefas running/delivered/verifying contra
 * `motor.max_workers_per_project`. Leitura simples (sem FOR UPDATE): a disputa dura é
 * do provider (`selectProviderChainPair`); aqui só se impede empilhamento além do teto,
 * e a retomada level-triggered cobre a liberação. Erro de infra propaga — quem chama
 * decide o fail-open (a contagem indecifrável nunca bloqueia a revisão).
 */
export async function planReviewProjectCapacityDecision(
  db: PlanReviewLeaseDb,
  input: { projectSlug: string },
): Promise<PlanReviewProjectCapacityDecision> {
  const [limitRows] = await db.query(PLAN_REVIEW_PROJECT_LIMIT_SQL) as [unknown, unknown]
  const rawLimit = Number(rowsOf(limitRows)[0]?.limite)
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : PLAN_REVIEW_PROJECT_LIMIT_DEFAULT

  const [countRows] = await db.query(
    PLAN_REVIEW_PROJECT_COUNTS_SQL,
    [input.projectSlug, input.projectSlug],
  ) as [unknown, unknown]
  const row = rowsOf(countRows)[0] ?? {}
  // NaN (fake/inesperado) conta 0 — conservador na direção da revisão: nunca bloquear.
  const activeSubtasksRaw = Number(row.active_subtasks)
  const activeReviewsRaw = Number(row.active_reviews)
  const activeSubtasks = Number.isFinite(activeSubtasksRaw) && activeSubtasksRaw >= 0 ? activeSubtasksRaw : 0
  const activeReviews = Number.isFinite(activeReviewsRaw) && activeReviewsRaw >= 0 ? activeReviewsRaw : 0
  return {
    available: activeSubtasks + activeReviews < limit,
    limit,
    activeSubtasks,
    activeReviews,
  }
}
