/**
 * Lookup determinístico de sessão pós-deploy existente por commit + matriz de
 * decisão pura (tarefa task-p2-1463, subtarefa 1).
 *
 * Antes de abrir uma nova sessão de verificação pós-deploy para um commit, o
 * motor deve consultar se já existe outra verificação (outro `batch_id`) para
 * o mesmo `deploy_batches.expected_commit` com chave de sessão conhecida e
 * decidir, de forma pura e auditável, se:
 * - `attach_and_wait`: sessão viva (`alive`) — apenas pluga e aguarda;
 * - `send_redo_verdict_message`: sessão parada (`done`) — pede para reenviar o veredicto;
 * - `send_retry_analysis_message`: sessão parada (`done`) com status anterior `'inconclusive'` — pede nova tentativa de análise;
 * - `create_new`: sem candidato, sessão morta (`dead`/404) ou incerta (`unknown`) — jamais envia mensagem para 404/unknown.
 *
 * Sem nova migration: usa somente colunas já existentes de
 * `motor_postdeploy_verifications` e `deploy_batches`.
 */

import type { PostDeploySessionProbeStatus } from './postDeploySessionProbe.js'
import { resolveAgentIdFromSessionKey } from '../monitor/PostDeployVerifier.js'

/** Status válidos registrados em `motor_postdeploy_verifications.status`. */
export type PostDeployVerificationStatus =
  | 'pending'
  | 'running'
  | 'consistent'
  | 'incongruent'
  | 'inconclusive'
  | 'failed'

/** Linha candidata retornada pelo lookup cross-batch por commit. */
export interface PostDeployCommitSessionCandidate {
  batchId: string
  expectedCommit: string
  sessionKey: string
  /** Agente REAL derivado da sessionKey (regra R4). */
  agentId: string
  status: PostDeployVerificationStatus | string
  /** Indica se `verdict_json` está presente (não-NULL) na verificação anterior. */
  hasVerdict: boolean
  updatedAt: Date | string | null
}

/** Ação determinística da matriz de decisão. */
export type PostDeployCommitSessionAction =
  | 'attach_and_wait'
  | 'send_redo_verdict_message'
  | 'send_retry_analysis_message'
  | 'create_new'

/** Registro de auditoria devolvido junto com a decisão. */
export interface PostDeployCommitSessionAudit {
  candidateBatchId: string | null
  sessionKey: string | null
  agentId: string | null
  probeStatus: PostDeploySessionProbeStatus | null
  previousStatus: string | null
  fallbackToCreateNew: boolean
}

export interface PostDeployCommitSessionDecision {
  action: PostDeployCommitSessionAction
  reason: string
  audit: PostDeployCommitSessionAudit
  candidate: PostDeployCommitSessionCandidate | null
}

export interface PostDeployCommitSessionQueryExecutor {
  query(sql: string, params?: unknown[]): Promise<[unknown, unknown]>
}

export interface FindPostDeploySessionsByCommitInput {
  pool: PostDeployCommitSessionQueryExecutor
  expectedCommit: string
  excludeBatchId: string
  fallbackAgentId?: string | null
}

/**
 * Consulta SQL explícita (sem `SELECT *`) para localizar sessões pós-deploy
 * anteriores do mesmo `expected_commit`, excluindo o `batch_id` corrente e
 * ordenando por recência.
 *
 * Guarda canônica (mesma disciplina de `CREMATION_NO_LIVE_OWNER_SQL` e dos
 * scans de retomada — subtarefa 4/R3, teste (c.3)): linhas com **lease de
 * intenção viva** (`intent_lease_expires_at > NOW()`, migration 0142) estão em
 * CLAIM EM ANDAMENTO — outro processo está exatamente agora criando/registrando
 * a sessão delas. Adotá-las como candidato abriria uma segunda sessão em
 * paralelo à claimed ou re-pendenciaria linha de dono vivo; quem decide a
 * corrida claim×gate é SEMPRE o próprio CAS. Por isso o lookup as exclui:
 * candidato só existe quando não há intenção vigente.
 */
export const POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL = `SELECT
  pv.batch_id AS batch_id,
  db.expected_commit AS expected_commit,
  COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
  pv.status AS status,
  (pv.verdict_json IS NOT NULL) AS has_verdict,
  pv.updated_at AS updated_at
FROM motor_postdeploy_verifications pv
INNER JOIN deploy_batches db ON db.batch_id = pv.batch_id
WHERE db.expected_commit = ?
  AND pv.batch_id <> ?
  AND COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) IS NOT NULL
  AND (pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW())
ORDER BY pv.updated_at DESC, pv.batch_id DESC`

interface RawLookupRow {
  batch_id?: unknown
  expected_commit?: unknown
  session_key?: unknown
  status?: unknown
  has_verdict?: unknown
  updated_at?: unknown
}

/**
 * Executa o lookup cross-batch por commit e normaliza os candidatos derivando
 * `agentId` a partir de `sessionKey` via `resolveAgentIdFromSessionKey` (R4).
 */
export async function findPostDeploySessionsByCommit(
  input: FindPostDeploySessionsByCommitInput,
): Promise<PostDeployCommitSessionCandidate[]> {
  const expectedCommit = String(input.expectedCommit ?? '').trim()
  const excludeBatchId = String(input.excludeBatchId ?? '').trim()
  if (!expectedCommit) return []

  const [rawRows] = await input.pool.query(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL, [
    expectedCommit,
    excludeBatchId,
  ])
  if (!Array.isArray(rawRows)) return []

  const candidates: PostDeployCommitSessionCandidate[] = []
  for (const raw of rawRows as RawLookupRow[]) {
    const batchId = String(raw.batch_id ?? '').trim()
    const sessionKey = String(raw.session_key ?? '').trim()
    if (!batchId || !sessionKey) continue
    candidates.push({
      batchId,
      expectedCommit: String(raw.expected_commit ?? expectedCommit).trim(),
      sessionKey,
      agentId: resolveAgentIdFromSessionKey(sessionKey, input.fallbackAgentId),
      status: String(raw.status ?? '').trim().toLowerCase(),
      hasVerdict: Boolean(raw.has_verdict),
      updatedAt: (raw.updated_at as Date | string | null | undefined) ?? null,
    })
  }
  return candidates
}

export interface DecidePostDeployCommitSessionInput {
  candidate: PostDeployCommitSessionCandidate | null | undefined
  probeStatus: PostDeploySessionProbeStatus | null | undefined
}

/**
 * Matriz pura e determinística que combina o status da sonda
 * (`alive | done | dead | unknown`) com o status da linha anterior
 * (`pending | running | consistent | incongruent | inconclusive | failed`).
 *
 * Invariantes:
 * - `dead` (404 / inexistente) e `unknown` (erro transitório / ambíguo) NUNCA
 *   produzem ação de mensagem — sempre caem em `create_new` com
 *   `audit.fallbackToCreateNew = true`.
 * - `alive` sempre produz `attach_and_wait`.
 * - `done` com status anterior `'inconclusive'` produz `send_retry_analysis_message`.
 * - `done` nos demais status produz `send_redo_verdict_message`.
 */
export function decidePostDeployCommitSessionAction(
  input: DecidePostDeployCommitSessionInput,
): PostDeployCommitSessionDecision {
  const candidate = input.candidate ?? null
  const probeStatus = input.probeStatus ?? null

  if (!candidate || !candidate.sessionKey.trim()) {
    return {
      action: 'create_new',
      reason: 'nenhuma sessão pós-deploy anterior com chave válida encontrada para o commit',
      audit: {
        candidateBatchId: candidate?.batchId ?? null,
        sessionKey: candidate?.sessionKey?.trim() || null,
        agentId: candidate?.agentId ?? null,
        probeStatus,
        previousStatus: candidate?.status ?? null,
        fallbackToCreateNew: false,
      },
      candidate: null,
    }
  }

  const normalizedStatus = String(candidate.status ?? '').trim().toLowerCase()
  const baseAudit: PostDeployCommitSessionAudit = {
    candidateBatchId: candidate.batchId,
    sessionKey: candidate.sessionKey,
    agentId: candidate.agentId,
    probeStatus,
    previousStatus: normalizedStatus || null,
    fallbackToCreateNew: false,
  }

  if (probeStatus === 'alive') {
    return {
      action: 'attach_and_wait',
      reason: `sessão ${candidate.sessionKey} (batch ${candidate.batchId}) ainda está viva no Gateway; plugar e aguardar`,
      audit: baseAudit,
      candidate,
    }
  }

  if (probeStatus === 'done') {
    if (normalizedStatus === 'inconclusive') {
      return {
        action: 'send_retry_analysis_message',
        reason: `sessão ${candidate.sessionKey} (batch ${candidate.batchId}) está parada com status anterior inconclusive; solicitar nova tentativa de análise`,
        audit: baseAudit,
        candidate,
      }
    }
    return {
      action: 'send_redo_verdict_message',
      reason: `sessão ${candidate.sessionKey} (batch ${candidate.batchId}) está parada (status=${normalizedStatus || 'desconhecido'}); solicitar reenvio do veredicto`,
      audit: baseAudit,
      candidate,
    }
  }

  if (probeStatus === 'dead') {
    return {
      action: 'create_new',
      reason: `sessão ${candidate.sessionKey} (batch ${candidate.batchId}) retornou dead/404; 404 não é messageável, criar nova sessão`,
      audit: { ...baseAudit, fallbackToCreateNew: true },
      candidate,
    }
  }

  return {
    action: 'create_new',
    reason: `sonda da sessão ${candidate.sessionKey} (batch ${candidate.batchId}) retornou ${probeStatus ?? 'null'}; status incerto não é messageável, criar nova sessão`,
    audit: { ...baseAudit, fallbackToCreateNew: true },
    candidate,
  }
}
