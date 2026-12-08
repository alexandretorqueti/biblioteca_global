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
