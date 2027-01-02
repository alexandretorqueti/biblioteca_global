/**
 * Lookup determinístico de sessão pós-deploy existente por commit + matriz de
 * decisão pura (tarefa task-p2-1463, subtarefa 1; estendido pela corretiva
 * postdeploy-3ad93856 / sub 2 — independência do slug do modelo na cadeia de
 * capacidade).
 *
 * Antes de abrir uma nova sessão de verificação pós-deploy para um commit, o
 * motor deve consultar se já existe outra verificação para o mesmo
 * `deploy_batches.expected_commit` com chave de sessão conhecida — em OUTRO
 * batch OU no PRÓPRIO batch corrente (`includeCurrentBatch`) — e decidir, de
 * forma pura e auditável, se:
 * - `attach_and_wait`: sessão viva (`alive`) — apenas pluga e aguarda;
 * - `send_redo_verdict_message`: sessão parada (`done`) — pede para reenviar o veredicto;
 * - `send_retry_analysis_message`: sessão parada (`done`) com status anterior `'inconclusive'` — pede nova tentativa de análise;
 * - `create_new`: sem candidato, sessão morta (`dead`/404) ou incerta (`unknown`) — jamais envia mensagem para 404/unknown.
 *
 * A independência da troca de modelo (slug embutido na sessionKey) vive AQUI,
 * no lookup por COMMIT — nunca no formato da chave (critério 5): a key gerada
 * com o modelo corrente pode diferir da persistida, mas enquanto houver linha
 * do mesmo commit com lease de intenção vencida ela é candidata, e a sonda +
 * matriz decidem plugar/reaproveitar/criar. O resgate de veredito órfão segue
 * reconstruindo a key via buildMonitorSessionKey (formato inalterado).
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

/** Linha candidata retornada pelo lookup por commit (cross-batch ou mesmo batch). */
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
  /**
   * task-p2-1463 correção sub 1: NUNCA produzido pela matriz canônica
   * (`decidePostDeployCommitSessionAction` — contratos unknown→create_new
   * preservados); exclusivo de `decidePostDeployGuardedSessionAction` quando a
   * sonda devolve `unknown` PARA A LINHA DO BATCH CORRENTE com indicador de
   * vida (lease viva da lane OU heartbeat dentro da janela). Sem prova de
   * morte não se cria segunda sessão — o caller aplica hold/re-pendência com
   * histerese (level-triggered: o próximo ciclo re-sonda).
   */
  | 'hold_for_probe_unknown'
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
  /** Quando true NÃO exclui o batch corrente — sessões anteriores do PRÓPRIO lote (lease vencida) também são candidatas (corretiva postdeploy-3ad93856 / sub 2). Default false = comportamento histórico cross-batch idêntico. */
  includeCurrentBatch?: boolean
  fallbackAgentId?: string | null
}

/** Guarda canônica de lease de intenção viva (migration 0142) — sempre presente. */
export const POST_DEPLOY_COMMIT_INTENT_LEASE_GUARD_SQL = '(pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW())'

/** Cláusula de escopo por batch vazia no modo mesmo-batch; `<> ?` no modo cross-batch. */
function buildScopeClause(includeCurrentBatch: boolean): string {
  return includeCurrentBatch ? '' : '\n  AND pv.batch_id <> ?'
}

/** Monta a SQL completa conforme o modo (cross-batch histórico vs mesmo-batch incluído). */
export function buildPostDeployCommitSessionLookupSql(input: { includeCurrentBatch?: boolean } = {}): string {
  const scope = buildScopeClause(input.includeCurrentBatch === true)
  return `SELECT
  pv.batch_id AS batch_id,
  db.expected_commit AS expected_commit,
  COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
  pv.status AS status,
  (pv.verdict_json IS NOT NULL) AS has_verdict,
  pv.updated_at AS updated_at
FROM motor_postdeploy_verifications pv
INNER JOIN deploy_batches db ON db.batch_id = pv.batch_id
WHERE db.expected_commit = ?${scope}
  AND COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) IS NOT NULL
  AND ${POST_DEPLOY_COMMIT_INTENT_LEASE_GUARD_SQL}
ORDER BY pv.updated_at DESC, pv.batch_id DESC`
}

/** SQL canônico do caminho cross-batch histórico (mesmo-batch NÃO incluído). */
export const POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL = buildPostDeployCommitSessionLookupSql({})

interface RawLookupRow {
  batch_id?: unknown
  expected_commit?: unknown
  session_key?: unknown
  status?: unknown
  has_verdict?: unknown
  updated_at?: unknown
}

/**
 * Normaliza uma linha crua em candidato derivando `agentId` da própria chave via
 * `resolveAgentIdFromSessionKey` (regra R4). A mesma resolução vale para os dois
 * caminhos de escopo — a sonda da candidata usa sempre o agente DERIVADO DA KEY,
 * nunca um agente fixo do registro da tarefa.
 */
function normalizeCandidate(raw: RawLookupRow, fallbackAgentId: string | null | undefined): PostDeployCommitSessionCandidate | null {
  const batchId = String(raw.batch_id ?? '').trim()
  const sessionKey = String(raw.session_key ?? '').trim()
  if (!batchId || !sessionKey) return null
  return {
    batchId,
    expectedCommit: String(raw.expected_commit ?? '').trim(),
    sessionKey,
    agentId: resolveAgentIdFromSessionKey(sessionKey, fallbackAgentId),
    status: String(raw.status ?? '').trim().toLowerCase(),
    hasVerdict: Boolean(raw.has_verdict),
    updatedAt: (raw.updated_at as Date | string | null | undefined) ?? null,
  }
}

/** Guarda canônica de lease de intenção viva (migration 0142): linhas com lease VIVA estão em CLAIM EM ANDAMENTO — outro processo está exatamente agora criando/registrando a sessão delas. Adotá-las abriria segunda sessão paralela à claimed ou re-pendenciaria linha de dono vivo; quem decide a corrida claim×gate é SEMPRE o próprio CAS. A intenção VIVA da execução corrente nunca é candidata dela mesma por esta mesma guarda (recordPostDeployIntent renova `intent_lease_expires_at` enquanto o dono aguarda). */

/** Executa o lookup por commit e normaliza os candidatos derivando `agentId` via `resolveAgentIdFromSessionKey` (R4). */
export async function findPostDeploySessionsByCommit(
  input: FindPostDeploySessionsByCommitInput,
): Promise<PostDeployCommitSessionCandidate[]> {
  const expectedCommit = String(input.expectedCommit ?? '').trim()
  if (!expectedCommit) return []

  const includeCurrentBatch = input.includeCurrentBatch === true
  const params: unknown[] = [expectedCommit]
  if (!includeCurrentBatch) params.push(String(input.excludeBatchId ?? '').trim())

  const sql = buildPostDeployCommitSessionLookupSql({ includeCurrentBatch })
  const [rawRows] = await input.pool.query(sql, params)
  if (!Array.isArray(rawRows)) return []

  const candidates: PostDeployCommitSessionCandidate[] = []
  for (const raw of rawRows as RawLookupRow[]) {
    const candidate = normalizeCandidate(raw, input.fallbackAgentId)
    if (candidate) candidates.push(candidate)
  }
  return candidates
}

export interface DecidePostDeployCommitSessionInput {
  candidate: PostDeployCommitSessionCandidate | null | undefined
  probeStatus: PostDeploySessionProbeStatus | null | undefined
}

/**
 * Guarda do batch corrente (task-p2-1463 correção, batch deploy-e547d365):
 * localiza a sessão do PRÓPRIO lote (key persistida/intenção) quando o probe da
 * preservedKey no fluxo retry não rodou (veredito terminal não-parede, key
 * gravada só na coluna de intenção, ou retomada por outro caminho). Sem isso, o
 * único caminho que enxergava a sessão do próprio batch era o probe da
 * preservedKey, cujo fallback unknown/dead era fail-open para create_new — duas
 * sessões concorrentes no mesmo commit.
 *
 * Diferenças deliberadas vs. `POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL` (que
 * permanece intacta — contrato pinado em post-deploy-commit-session-lookup):
 *  - INCLUI o batch corrente (o histórico permanece só com lease morta, mesma
 *    guarda canônica de claim em andamento);
 *  - exige `verdict_json IS NULL` na linha corrente: lote com veredito final já
 *    fechou rodada (o retry legítimo reexecuta — contrato do resgate órfão (h));
 *  - calcula `live_owner`: existe lease `postdeploy_monitor` VIVA de OUTRA
 *    execução do mesmo batch (heartbeat da lane fresco) — indicador de que a
 *    sessão candidata pode estar viva mesmo com probe unknown/transitório; o
 *    caller aplica hold/re-pendência com histerese em vez de create_new.
 */
export const POST_DEPLOY_BATCH_SESSION_GUARD_SQL = `SELECT
  pv.batch_id AS batch_id,
  db.expected_commit AS expected_commit,
  COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
  pv.status AS status,
  (pv.verdict_json IS NOT NULL) AS has_verdict,
  pv.updated_at AS updated_at,
  EXISTS (
    SELECT 1 FROM motor_active_executions mae
     WHERE mae.phase = 'postdeploy_monitor'
       AND mae.expires_at > NOW()
       AND mae.execution_id <> ?
       AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
  ) AS live_owner,
  (pv.heartbeat_at IS NOT NULL AND pv.heartbeat_at > DATE_SUB(NOW(), INTERVAL ? SECOND)) AS heartbeat_fresh
FROM motor_postdeploy_verifications pv
INNER JOIN deploy_batches db ON db.batch_id = pv.batch_id
WHERE db.expected_commit = ?
  AND COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) IS NOT NULL
  AND (
    -- Batch corrente: só entra com HEARTBEAT FRESCO da lane (indicador canônico
    -- de vida — critério 2), sem veredito (lote com veredito fechou rodada: o
    -- retry legítimo reexecuta — contrato do resgate órfão (h)/(d)) e SEM ser a
    -- intenção da EXECUÇÃO ATUAL (claim_execution_id <> ?): quem escreveu o
    -- heartbeat pode ser a própria rodada em curso — auto-candidatar-se travaria
    -- a execução (rejeição no CAS de (d)). Dono vivo de OUTRA execução é o caso
    -- do incidente: lane viva (heartbeat 14:08:47Z) + key persistida irmã.
    (pv.batch_id = ? AND pv.verdict_json IS NULL
       AND pv.heartbeat_at IS NOT NULL AND pv.heartbeat_at > DATE_SUB(NOW(), INTERVAL ? SECOND)
       AND (pv.claim_execution_id IS NULL OR pv.claim_execution_id <> ?))
    OR (pv.batch_id <> ? AND (pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW()))
  )
ORDER BY (pv.batch_id = ?) DESC, pv.updated_at DESC, pv.batch_id DESC`

export interface FindPostDeployBatchOrCommitSessionsInput {
  pool: PostDeployCommitSessionQueryExecutor
  expectedCommit: string
  /** Batch corrente — entra como candidato prioritário (sem exclusão). */
  batchId: string
  /** executionId da missão atual — excluído da contagem de dono vivo (não é dono irmã). */
  currentExecutionId?: string | null
  /** Janela de frescor do heartbeat da linha (this.heartbeatStaleSeconds do verifier). */
  heartbeatStaleSeconds?: number
  fallbackAgentId?: string | null
}

export interface PostDeployBatchSessionCandidate extends PostDeployCommitSessionCandidate {
  /** true quando é a linha do batch corrente. */
  isCurrentBatch: boolean
  /** true quando há lease 'postdeploy_monitor' viva de OUTRA execução do lote. */
  liveOwner: boolean
  /** true quando `heartbeat_at` da linha está dentro da janela de frescor. */
  heartbeatFresh: boolean
}

/**
 * Lookup da guarda do batch corrente + candidatos históricos do mesmo commit.
 * Mesma derivação de agentId (R4) e normalização do irmão cross-batch.
 */
export async function findPostDeployBatchOrCommitSessions(
  input: FindPostDeployBatchOrCommitSessionsInput,
): Promise<PostDeployBatchSessionCandidate[]> {
  const expectedCommit = String(input.expectedCommit ?? '').trim()
  const batchId = String(input.batchId ?? '').trim()
  if (!expectedCommit || !batchId) return []
  const currentExecutionId = String(input.currentExecutionId ?? '').trim()
  const heartbeatStaleSeconds = Number.isFinite(input.heartbeatStaleSeconds)
    && (input.heartbeatStaleSeconds as number) > 0
    ? Math.ceil(input.heartbeatStaleSeconds as number)
    : 2 * 900

  const [rawRows] = await input.pool.query(POST_DEPLOY_BATCH_SESSION_GUARD_SQL, [
    currentExecutionId,
    heartbeatStaleSeconds,
    expectedCommit,
    batchId,
    heartbeatStaleSeconds,
    currentExecutionId,
    batchId,
    batchId,
  ])
  if (!Array.isArray(rawRows)) return []

  const candidates: PostDeployBatchSessionCandidate[] = []
  for (const raw of rawRows as Array<RawLookupRow & { live_owner?: unknown; heartbeat_fresh?: unknown }>) {
    const candidateBatchId = String(raw.batch_id ?? '').trim()
    const sessionKey = String(raw.session_key ?? '').trim()
    if (!candidateBatchId || !sessionKey) continue
    candidates.push({
      batchId: candidateBatchId,
      expectedCommit: String(raw.expected_commit ?? expectedCommit).trim(),
      sessionKey,
      agentId: resolveAgentIdFromSessionKey(sessionKey, input.fallbackAgentId),
      status: String(raw.status ?? '').trim().toLowerCase(),
      hasVerdict: Boolean(raw.has_verdict),
      updatedAt: (raw.updated_at as Date | string | null | undefined) ?? null,
      isCurrentBatch: candidateBatchId === batchId,
      liveOwner: Boolean(raw.live_owner),
      heartbeatFresh: Boolean(raw.heartbeat_fresh),
    })
  }
  return candidates
}

/**
 * Decisão da guarda com hold anti-duplicação (task-p2-1463 correção):
 *  - aplica primeiro a matriz canônica (alive→attach, done→redo/retry, dead→
 *    create_new com morte comprovada);
 *  - `unknown`/erro transitório com candidata do batch corrente que tem
 *    INDICADOR DE VIDA — `heartbeat_at` da linha dentro da janela de frescor
 *    (evidência do incidente: lane viva com heartbeat 14:08:47Z enquanto a
 *    segunda sessão era criada) — NUNCA vira create_new: produz
 *    `hold_for_probe_unknown` (re-pendência com histerese; level-triggered, o
 *    próximo ciclo re-sonda; o `liveOwner` (lease de OUTRA execução) é carried
 *    no candidato para auditoria, mas não dispara hold sozinho — duas entregas
 *    concorrentes da mesma mensagem registram leases uma da outra antes do CAS,
 *    e hold sobre isso travaria as duas). Sem indicador vivo, mantém a matriz
 *    canônica (create_new com fallbackToCreateNew auditado) — contratos
 *    r3/r4/pinados preservados.
 */
export function decidePostDeployGuardedSessionAction(input: {
  candidate: PostDeployBatchSessionCandidate | null | undefined
  probeStatus: PostDeploySessionProbeStatus | null | undefined
}): PostDeployCommitSessionDecision & { holdUnknownWithLiveOwner: boolean } {
  const candidate = input.candidate ?? null
  // Indicador de vida CANÔNICO do hold: `heartbeat_at` da linha dentro da janela
  // (critério 2 — heartbeat fresco 14:08:47Z no incidente). A lease viva de
  // OUTRA execução (`liveOwner`) NÃO dispara hold sozinha: duas entregas
  // concorrentes da MESMA mensagem registram leases uma da outra ANTES do CAS
  // pending→running, e hold sobre isso mataria as duas (deadlock de fila) — a
  // serialização correta dessas corridas é o próprio CAS.
  const liveIndicator = candidate ? candidate.heartbeatFresh : false
  if (candidate && candidate.isCurrentBatch && liveIndicator && input.probeStatus === 'unknown') {
    return {
      action: 'hold_for_probe_unknown',
      reason: `sonda da sessão ${candidate.sessionKey} (batch ${candidate.batchId}) retornou unknown, mas a lane do lote tem indicador de vida (lease viva=${candidate.liveOwner} heartbeat fresco=${candidate.heartbeatFresh}) — sem prova de morte jamais se cria segunda sessão; hold com histerese`,
      audit: {
        candidateBatchId: candidate.batchId,
        sessionKey: candidate.sessionKey,
        agentId: candidate.agentId,
        probeStatus: input.probeStatus,
        previousStatus: String(candidate.status ?? '').trim().toLowerCase() || null,
        fallbackToCreateNew: false,
      },
      candidate,
      holdUnknownWithLiveOwner: true,
    }
  }
  return { ...decidePostDeployCommitSessionAction({ candidate, probeStatus: input.probeStatus }), holdUnknownWithLiveOwner: false }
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
