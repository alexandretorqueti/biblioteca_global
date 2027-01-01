// ---------------------------------------------------------------------------
// AgentSessionRegistry — registro durável de sessões de agente em
// `motor_agent_sessions` (task-p2-1273, subtarefa 1 — incidente 2109/1268).
//
// Quando o runner escala para o próximo modelo da cadeia, a chave da sessão DEV
// muda (`dev-<modelo>-<taskId>-s<subtaskId>`, primitives/session.ts) e uma
// NOVA linha era inserida sem encerrar a anterior: a subtarefa ficava com
// várias sessões `status='active'` simultâneas (vazamento). Efeitos observados:
//  - o currentModel do Mapa de agentes dependia da ordenação
//    `last_activity_at DESC` para distinguir a sessão corrente da zumbi;
//  - contagens de sessões ativas/durações infladas;
//  - a UI de modelos anteriores exibia `active` para sessões substituídas.
//
// Contrato: em TODO registro de nova sessão DEV/baseline_fix, a(s) sessão(ões)
// `active` ANTERIOR(es) da MESMA (subtarefa_id, purpose) — com chave distinta
// da nova — é(são) encerrada(s) na MESMA transação do chamador, antes do
// upsert: status='closed', closed_at=NOW(), close_reason auditável
// ('superseded_by:<session_key da sucessora>', limitada a 100 chars da
// coluna). Retry/re-brief na MESMA chave (upsert `session_key`) NÃO fecha a
// linha reativada — o filtro `session_key <> ?` garante.
//
// Padrão de porta `query` (compatível com mysql2 Pool/PoolConnection e fakes
// de teste no formato `[rows, fields]`), o mesmo de `ReviewExecutionLease.ts`.
// O lease de execução (`motor_active_executions`) pertence à execução, não à
// sessão substituída — este módulo NÃO toca nele.
// ---------------------------------------------------------------------------

import { SUPERSEDED_NEUTRAL_SIGNATURE } from '../shared/failureSignature.js'

export { SUPERSEDED_NEUTRAL_SIGNATURE }

/** Propósitos de sessão geridos pelo registro (mesmos valores da coluna). */
export type AgentSessionPurpose = 'development' | 'baseline_fix'

/** Porta mínima de query (compatível com mysql2 PoolConnection e fakes). */
export interface AgentSessionDb {
  query(sql: string, params?: unknown[]): Promise<unknown>
}

/** Prefixo canônico do marcador de substituição em `close_reason`. */
export const SUPERSEDED_BY_PREFIX = 'superseded_by:'

/** Limite da coluna `motor_agent_sessions.close_reason` (varchar(100)). */
export const CLOSE_REASON_MAX_CHARS = 100

export interface RegisterAgentSessionInput {
  subtaskId: number
  agentId: string
  /** Nome canônico do modelo (já normalizado pelo chamador). */
  model: string
  sessionKey: string
  runtimeSessionId: string | null | undefined
  purpose: AgentSessionPurpose
}

export interface CloseSupersededAgentSessionsResult {
  affectedRows: number
}

/**
 * `close_reason` auditável identificando a sessão sucessora, truncado em
 * fronteiras de code point para caber em varchar(100) (limite da coluna é em
 * caracteres; session keys são ASCII, mas o truncamento é defensivo).
 */
export function buildSupersededCloseReason(successorSessionKey: string): string {
  const reason = `${SUPERSEDED_BY_PREFIX}${successorSessionKey}`
  if (reason.length <= CLOSE_REASON_MAX_CHARS) return reason
  return Array.from(reason).slice(0, CLOSE_REASON_MAX_CHARS).join('')
}

/** Extrai `affectedRows` de um resultado no formato mysql2 (`[result, fields]`). */
function affectedRowsOf(result: unknown): number {
  const first = Array.isArray(result) ? result[0] : result
  const value = (first as { affectedRows?: unknown } | null | undefined)?.affectedRows
  return typeof value === 'number' ? value : 0
}

/**
 * Encerra as sessões `active` anteriores da MESMA (subtarefa, purpose) cuja
 * chave seja diferente da nova (a sucessora). Rodar ANTES do upsert na MESMA
 * conexão/transação do chamador mantém o invariant "no máximo 1 sessão
 * active por (subtarefa_id, purpose)" para development/baseline_fix, sem
 * fechar a linha que o próprio upsert vai reativar no caso de retry na
 * mesma chave.
 */
export async function closeSupersededAgentSessions(
  db: AgentSessionDb,
  input: { subtaskId: number; purpose: AgentSessionPurpose; sessionKey: string },
): Promise<CloseSupersededAgentSessionsResult> {
  const closeReason = buildSupersededCloseReason(input.sessionKey)
  const result = await db.query(
    `UPDATE motor_agent_sessions
        SET status='closed', close_reason=?, last_failure_signature=?, closed_at=NOW(), last_activity_at=NOW()
      WHERE subtarefa_id=? AND purpose=? AND status='active' AND session_key<>?`,
    [closeReason, SUPERSEDED_NEUTRAL_SIGNATURE, input.subtaskId, input.purpose, input.sessionKey],
  )
  return { affectedRows: affectedRowsOf(result) }
}

/**
 * Encerra a linha `active` da sessão ANTERIOR substituída pela escalada/promoção
 * (tarefa task-p2-1440, subtarefa 1 — Desvio 4 "Fantasmas B", frente C): casa por
 * `(subtarefa_id, purpose)` + runtime id OU session key da anterior (ambos opcionais,
 * pelo menos um obrigatório) e grava `close_reason='superseded_by:<token>'` com o
 * marcador canônico truncado a varchar(100), além da assinatura NEUTRA
 * `last_failure_signature='superseded_neutral'` — o motivo do supersede NÃO é falha
 * de modelo: não conta como parede (`BUDGET_SIGNATURES`), nem provider_unavailable;
 * os consumidores do failureSignature tratam-na como não-classificável.
 *
 * Idempotente por construção (`WHERE status='active'`): reexecuções sobre linhas já
 * fechadas são no-op. Erros propagam ao chamador (mesma convenção dos helpers deste
 * módulo); quem chama dentro do launcher trata melhor esforço para nunca bloquear a
 * sucessão legítima.
 */
export async function closeSupersededAgentSessionByRuntime(
  db: AgentSessionDb,
  input: {
    subtaskId: number
    purpose: AgentSessionPurpose
    /** Runtime session id da sessão substituída (coluna runtime_session_id). */
    runtimeSessionId?: string | null
    /** Session key da sessão substituída (alternativa/complemento ao runtime id). */
    sessionKey?: string | null
    /** Token auditável após 'superseded_by:' (chave/id/motivo da sucessora). */
    successorToken: string
    /** Assinatura neutra persistida; default SUPERSEDED_NEUTRAL_SIGNATURE. */
    signature?: string
  },
): Promise<CloseSupersededAgentSessionsResult> {
  if (!input.runtimeSessionId && !input.sessionKey) {
    throw new Error('closeSupersededAgentSessionByRuntime exige runtimeSessionId ou sessionKey')
  }
  const closeReason = buildSupersededCloseReason(input.successorToken)
  const signature = input.signature ?? SUPERSEDED_NEUTRAL_SIGNATURE
  const result = await db.query(
    `UPDATE motor_agent_sessions
        SET status='closed', close_reason=?, last_failure_signature=?, closed_at=NOW(), last_activity_at=NOW()
      WHERE subtarefa_id=? AND purpose=? AND status='active'
        AND ((? IS NOT NULL AND runtime_session_id=?) OR (? IS NOT NULL AND session_key=?))`,
    [
      closeReason, signature,
      input.subtaskId, input.purpose,
      input.runtimeSessionId ?? null, input.runtimeSessionId ?? null,
      input.sessionKey ?? null, input.sessionKey ?? null,
    ],
  )
  return { affectedRows: affectedRowsOf(result) }
}

/**
 * Registra (upsert por `session_key`) uma sessão de agente em
 * `motor_agent_sessions` com `purpose` explícito, fechando antes — na MESMA
 * conexão/transação — a sessão active anterior da mesma subtarefa+purpose que
 * estiver sendo substituída (incidente 2109). Chamado pelos hooks
 * `onSessionCreated` de development e baseline_fix em `start.ts`.
 */
export async function registerAgentSession(
  db: AgentSessionDb,
  input: RegisterAgentSessionInput,
): Promise<void> {
  await closeSupersededAgentSessions(db, {
    subtaskId: input.subtaskId,
    purpose: input.purpose,
    sessionKey: input.sessionKey,
  })
  await db.query(
    `INSERT INTO motor_agent_sessions
      (subtarefa_id, agent_id, model, session_key, runtime_session_id, status, purpose, opened_at, last_activity_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, NOW(), NOW())
     ON DUPLICATE KEY UPDATE runtime_session_id=VALUES(runtime_session_id), model=VALUES(model),
       agent_id=VALUES(agent_id), status='active', purpose=VALUES(purpose), opened_at=NOW(), last_activity_at=NOW(),
       closed_at=NULL, close_reason=NULL`,
    [input.subtaskId, input.agentId, input.model, input.sessionKey,
      input.runtimeSessionId ?? null, input.purpose],
  )
}
