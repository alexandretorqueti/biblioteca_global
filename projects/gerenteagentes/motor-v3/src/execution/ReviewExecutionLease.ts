// ---------------------------------------------------------------------------
// ReviewExecutionLease — lease de capacidade das sessões de revisão do analista
// (tarefa task-p2-1234, subtarefa 1 — gate de capacidade de provider para
// revisão).
//
// Mesma semântica de upsert/heartbeat/release de `motor_active_executions` do
// repositório DEV (`DevelopmentExecutionRepository.registerDevelopmentLease /
// heartbeatDevelopmentLease / releaseDevelopmentLease`), SEM acoplar o
// repositório DEV: funções puras sobre uma porta `query` (compatível com
// `Pool`, `PoolConnection` e fakes de teste no formato mysql2 `[rows, fields]`).
//
// Regra de ouro (2026-12-07): quem conta a cota tem que ser quem executa — a
// revisão passa a gravar lease com phase='review' e o provider/model do par
// SELECIONADO por `selectProviderChainPair`, para que `providerCapacityDecision`
// conte a sessão revisora exatamente como conta as demais.
// ---------------------------------------------------------------------------

/** Porta mínima de query (compatível com mysql2 Pool/Connection e fakes). */
export interface ReviewLeaseDb {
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

/**
 * Registra (ou renova) o lease de revisão em `motor_active_executions` com
 * phase='review'. `INSERT ... ON DUPLICATE KEY UPDATE` no padrão do lease DEV:
 * re-execução na mesma `executionId` renova heartbeat/expires e atualiza
 * model/provider quando informados (COALESCE preserva o registrado).
 *
 * `tarefa_id` é NOT NULL (FK para `tarefas`): quando não informado, é resolvido
 * a partir de `subtarefas.tarefa_id`. Subtarefa inexistente → erro (o chamador
 * decide o fail-open; a sessão nunca roda com lease fantasma).
 */
export async function registerReviewLease(
  db: ReviewLeaseDb,
  input: {
    executionId: string
    subtaskId: string | number
    ttlMs: number
    /** Modelo do par selecionado pela cadeia; NULL preserva o registrado. */
    model?: string | null
    /** Provider efetivo do par selecionado; NULL preserva o registrado. */
    provider?: string | null
    /** `tarefas.id` já conhecido (opcional — senão resolvido via `subtarefas`). */
    tarefaId?: number | null
  },
): Promise<void> {
  const ttlSeconds = Math.max(1, Math.ceil(input.ttlMs / 1000))
  let tarefaId = input.tarefaId != null ? Number(input.tarefaId) : null
  if (tarefaId == null || !Number.isFinite(tarefaId)) {
    const [taskRows] = await db.query(
      'SELECT tarefa_id FROM subtarefas WHERE id = ? LIMIT 1',
      [input.subtaskId],
    ) as [unknown, unknown]
    tarefaId = Number(rowsOf(taskRows)[0]?.tarefa_id ?? Number.NaN)
    if (!Number.isFinite(tarefaId)) {
      throw new Error(`registerReviewLease: subtarefa ${input.subtaskId} sem tarefa_id resolvível`)
    }
  }
  await db.query(
    `INSERT INTO motor_active_executions
      (execution_id, tarefa_id, subtarefa_id, phase, model, provider, started_at, heartbeat_at, expires_at)
     VALUES (?, ?, ?, 'review', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))
     ON DUPLICATE KEY UPDATE heartbeat_at=NOW(), expires_at=VALUES(expires_at), phase='review',
       model=COALESCE(VALUES(model), model), provider=COALESCE(VALUES(provider), provider)`,
    [input.executionId, tarefaId, input.subtaskId, input.model ?? null, input.provider ?? null, ttlSeconds],
  )
}

/**
 * Renova o TTL do lease de revisão (heartbeat) — chamado durante o polling da
 * sessão para que rodadas longas não expirem no meio. Mesma semântica do
 * heartbeat DEV: `model`/`provider` informados acompanham via COALESCE.
 */
export async function heartbeatReviewLease(
  db: ReviewLeaseDb,
  executionId: string,
  ttlMs: number,
  model?: string | null,
  provider?: string | null,
): Promise<void> {
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000))
  await db.query(
    `UPDATE motor_active_executions
        SET heartbeat_at=NOW(), expires_at=DATE_ADD(NOW(), INTERVAL ? SECOND),
            model=COALESCE(?, model), provider=COALESCE(?, provider)
      WHERE execution_id=? AND phase='review'`,
    [ttlSeconds, model ?? null, provider ?? null, executionId],
  )
}

/** Libera o lease de revisão (sucesso, falha, timeout ou indisponibilidade). */
export async function releaseReviewLease(db: ReviewLeaseDb, executionId: string): Promise<void> {
  await db.query(
    `DELETE FROM motor_active_executions WHERE execution_id=? AND phase='review'`,
    [executionId],
  )
}

// ---------------------------------------------------------------------------
// task-p2-1234/1982 — vaga do projeto para a sessão revisora
// (spec specs/politica-capacidade-provider.md; regra de ouro 2026-12-07: quem
// conta a cota tem que ser quem executa).
//
// A revisão do analista abre uma SESSÃO a mais no projeto e, portanto, conta
// contra `motor.max_workers_per_project` — a reserva 'review' (lease
// phase='review' em `motor_active_executions`, mesma primitiva de reserva do
// claim/avanço) entra na contagem de reservas ativas do projeto. Sem vaga, a
// rodada revisora é FAIL-OPEN com motivo durável `review_capacity_wait`
// (D2: revisão nunca bloqueia entrega). Com as flags de revisão desligadas
// nada aqui roda: o gate do runner só existe quando o callback de revisão é
// construído (isSubtaskReviewEnabled), logo nenhuma reserva e nenhuma
// contagem extra.
//
// A contagem espelha os primitivos vigentes dos gates:
//  - subtarefas do projeto em ('running','delivered','verifying') — mesmo
//    domínio do gate de projeto do claim DEV
//    (`DevelopmentExecutionRepository.reserveNext`);
//  - leases phase='review' vivos (`expires_at > NOW()`) do projeto.
// A própria subtarefa em revisão é EXCLUÍDA da contagem: a sessão revisora
// ocupa a vaga da própria entrega (o DEV está pausado aguardando o veredito),
// exatamente como o claim exclui a subtarefa que está sendo reclamada. Sem
// essa exclusão, com o default `max_workers_per_project = 1` nenhuma revisão
// rodaria jamais.
// ---------------------------------------------------------------------------

/** Default histórico do teto por projeto quando `motor_configuracoes` não tem a chave. */
export const REVIEW_PROJECT_LIMIT_DEFAULT = 1

export interface ReviewProjectCapacityDecision {
  /** `true` quando há vaga para abrir a sessão revisora sem exceder o teto. */
  available: boolean
  /** Teto efetivo (`motor.max_workers_per_project`, clamp ≥ 1; default 1). */
  limit: number
  /** Subtarefas ativas do projeto (running/delivered/verifying), excluída a revisada. */
  activeSubtasks: number
  /** Leases de revisão vivos do projeto (`phase IN ('review','plan_review')` —
 * task-p2-1398 subtarefa 1: o revisor de plano ocupa slot do projeto na mesma
 * janela), excluída a própria subtarefa. */
  activeReviews: number
}

/**
 * Decide se o projeto tem vaga para mais uma sessão revisora. Leitura
 * simples (sem FOR UPDATE): a revisão é fail-open por D2 — a disputa dura de
 * capacidade é do provider (`selectProviderChainPair`); aqui o objetivo é
 * impedir que sessões revisoras empilhem além do teto do projeto, e a
 * reavaliação level-triggered do gate cobre a liberação da vaga.
 * Erro de infra NÃO é tratado como "sem vaga" — quem chama decide fail-open
 * (a contagem indecifrável nunca bloqueia a revisão nem a entrega).
 */
export async function reviewProjectCapacityDecision(
  db: ReviewLeaseDb,
  input: { projectSlug: string; subtaskId: string | number },
): Promise<ReviewProjectCapacityDecision> {
  const [limitRows] = await db.query(
    `SELECT CAST(JSON_UNQUOTE(valor) AS UNSIGNED) AS limite
       FROM motor_configuracoes
      WHERE chave = 'motor.max_workers_per_project' LIMIT 1`,
  ) as [unknown, unknown]
  const rawLimit = Number(rowsOf(limitRows)[0]?.limite)
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : REVIEW_PROJECT_LIMIT_DEFAULT
  const [countRows] = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM subtarefas s
          INNER JOIN tarefas t ON t.id = s.tarefa_id
          INNER JOIN projetos_captados p ON p.id = t.projeto_id
         WHERE p.slug = ? AND s.status IN ('running', 'delivered', 'verifying')
           AND s.id <> ?) AS active_subtasks,
       (SELECT COUNT(*) FROM motor_active_executions e
          INNER JOIN tarefas t ON t.id = e.tarefa_id
          INNER JOIN projetos_captados p ON p.id = t.projeto_id
         WHERE p.slug = ? AND e.phase IN ('review', 'plan_review') AND e.expires_at > NOW()
           AND e.subtarefa_id <> ?) AS active_reviews`,
    [input.projectSlug, input.subtaskId, input.projectSlug, input.subtaskId],
  ) as [unknown, unknown]
  const row = rowsOf(countRows)[0] ?? {}
  const activeSubtasksRaw = Number(row.active_subtasks)
  const activeReviewsRaw = Number(row.active_reviews)
  // NaN (fake/inesperado) conta 0 — conservador na direção da revisão (D2:
  // nunca bloquear); a leitura do teto acima já tem default explícito.
  const activeSubtasks = Number.isFinite(activeSubtasksRaw) && activeSubtasksRaw >= 0 ? activeSubtasksRaw : 0
  const activeReviews = Number.isFinite(activeReviewsRaw) && activeReviewsRaw >= 0 ? activeReviewsRaw : 0
  return {
    available: activeSubtasks + activeReviews < limit,
    limit,
    activeSubtasks,
    activeReviews,
  }
}
