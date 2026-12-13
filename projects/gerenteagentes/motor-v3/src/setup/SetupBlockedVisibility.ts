import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { insertDeduplicatedChatMessage } from '../execution/blockerChatAlert.js'
import { chatAlertExists, getSetupAlertHandler, routeSetupAlert } from './setupAlertRouting.js'
import type { FsLike } from './ProjectSetupGate.js'
import { reconcileSetupCompletion, SETUP_TASK_PREFIX, type SetupReconciliationResult } from './SetupCompletionConsumer.js'

/**
 * Tarefa 1202 (subtarefa 1) — Visibilidade de setup BLOQUEADO (incidente
 * 2026-12-03, projeto marketingglobal / tarefa 1181 / bloqueio 3631).
 *
 * A missão de setup (`tarefas.external_id = 'setup-' + slug`) pode ficar
 * horas bloqueada aguardando intervenção humana (`bloqueios.resolved_at IS
 * NULL`, ex.: `subtask_terminal_failure`) enquanto `projetos_captados.
 * setup_status` permanece 'queued'/'running' — a tela Projetos não mostra o
 * motivo nem a tarefa vinculada, e o projeto parece "andando" para sempre.
 *
 * Este reconciliador espelha a realidade do fluxo em `projetos_captados`:
 * - (a) missão com bloqueio em aberto OU falha terminal pendente (facts
 *   `terminal_status='failed'` sem resolução humana — resolution/enqueue
 *   limpam/reescrevem o fato) → `setup_status='blocked'` (valor já aceito
 *   pelo enum da migration 0093) com `setup_error` resumindo motivo, id do
 *   bloqueio e referência da tarefa vinculada (`setup-<slug>` + id numérico),
 *   e merge em `setup_evidence.bloqueado` = {blockId, tarefaId,
 *   tarefaExternalId, motivo, desde} SEM perder a evidência de verificação;
 * - (b) projeto 'blocked' sem bloqueio aberto nem falha pendente → restaura
 *   automaticamente ao estado real da missão: completed →
 *   `reconcileSetupCompletion` (verified/failed, MESMA função canônica);
 *   execução dev ativa → 'running'; missão viva sem execução → 'queued';
 *   missão cancelada → 'failed' com razão explícita; `setup_error` limpo na
 *   restauração;
 * - (c) projeto 'queued' com execução dev ativa da missão → 'running'
 *   (visibilidade de progresso — hoje o projeto fica 'queued' eternamente).
 *
 * Todo UPDATE é condicional pelo estado lido (`WHERE slug = ? AND
 * setup_status = <lido>`): redelivery/reexecução é no-op (idempotente).
 * `setup_evidence.statusSince` é atualizado em TODA transição (base do
 * alerta de estagnação — subtarefa 3).
 *
 * (d) ALERTA DE ESTAGNAÇÃO (subtarefa 3, critério 4 da tarefa): projetos com
 * `setup_status IN ('queued','running','blocked')` cuja permanência no estado
 * atual excede o limiar (`MOTOR_SETUP_STAGNATION_HOURS`, default
 * {@link SETUP_STAGNATION_DEFAULT_HOURS}=6h) recebem alerta idempotente no
 * chat da missão de setup via `insertDeduplicatedChatMessage` (mesmo padrão
 * de marcadores/dedup de SetupGateRecovery/DeployRepository) + evento
 * estruturado `setup_stagnation_alerted` no `TaskEventSink`. A âncora de
 * permanência é `setup_evidence.statusSince` (fallback:
 * `setup_last_attempt_at`, depois `created_at`). O marcador carrega a janela
 * de dedup (`[motor-v3:setup-stagnation:<projectId>:<windowStartIso>]`), com
 * duração igual ao limiar: redelivery dentro da janela é no-op; crossing da
 * janela com estagnação persistente re-alerta; transição de status nesta
 * mesma passagem (statusSince=now) nunca dispara falso positivo. Falha do
 * alerta é isolada (logada, nunca lança, nunca interrompe a reconciliação).
 *
 * Isolamento (padrão GF8): `reconcileSetupBlockedVisibility` nunca lança —
 * falhas são logadas e a próxima passagem do sweeper tenta de novo; falha de
 * um projeto não interrompe os demais.
 */

/** Teto do `setup_error` (mesmo padrão de `gerenteagentes.service.ts`). */
const SETUP_ERROR_MAX_CHARS = 2000
/** Teto do excerpt do bloqueio dentro do resumo (o restante é fixo). */
const BLOCK_EXCERPT_MAX_CHARS = 400
/** Teto do block_reason dentro do resumo. */
const BLOCK_REASON_MAX_CHARS = 200
/** Teto do setup_error reproduzido no texto do alerta de estagnação. */
const STAGNATION_ERROR_MAX_CHARS = 600

/**
 * Limiar default de estagnação do setup, em horas
 * (`MOTOR_SETUP_STAGNATION_HOURS` em start.ts; injetável via
 * `SetupBlockedVisibilityOptions.stagnationHours`).
 */
export const SETUP_STAGNATION_DEFAULT_HOURS = 6

/** Status sujeitos à detecção de estagnação ('verified'/'failed'/'pending' nunca alertam). */
const SETUP_STAGNATION_STATUSES: readonly string[] = ['queued', 'running', 'blocked']

export interface SetupBlockedVisibilityOptions {
  /** Quem disparou a passagem (auditoria/logs): boot sweep, timer, teste. */
  origin?: string
  taskEvents?: TaskEventSink
  /** fs injetável para testes (padrão: node:fs/promises via ProjectSetupGate). */
  fs?: FsLike
  /** relógio injetável (statusSince/`desde` determinísticos em testes). */
  now?: () => Date
  /**
   * Limiar de estagnação em horas (janela de dedup = limiar).
   * Default: {@link SETUP_STAGNATION_DEFAULT_HOURS} (6h; env
   * `MOTOR_SETUP_STAGNATION_HOURS` lido em start.ts).
   */
  stagnationHours?: number
}

export interface SetupBlockedVisibilitySummary {
  /** slugs que passaram para 'blocked' nesta passagem */
  blocked: string[]
  /** restaurações de 'blocked' para o estado real da missão */
  restored: Array<{ slug: string; to: 'queued' | 'running' | 'verified' | 'failed' | 'skipped' }>
  /** projetos 'queued' que ganharam visibilidade de progresso ('running') */
  progress: string[]
  /** falhas isoladas (log + segue — padrão GF8); nunca propagam */
  errors: string[]
}

interface VisibilityRow extends RowDataPacket {
  slug: string
  setup_status: string
  setup_evidence: unknown
  /** `projetos_captados.id` — ancora o marcador do alerta de estagnação. */
  project_id: number | string | null
  /** Motivo do bloqueio/falha (reproduzido no alerta quando status='blocked'). */
  setup_error: string | null
  /** Fallback 1 da âncora de permanência (quando evidence.statusSince ausente). */
  setup_last_attempt_at: Date | string | null
  /** Fallback 2 da âncora de permanência. */
  project_created_at: Date | string | null
  task_id: number | string
  task_external_id: string
  terminal_status: string | null
  blocker_id: number | string | null
  block_reason: string | null
  block_excerpt: string | null
  blocker_created_at: Date | string | null
  has_active_execution: number | string | boolean
}

/** Seleção canônica de candidatos (uma passada; sem JOIN multiplicador). */
export const SETUP_BLOCKED_VISIBILITY_SELECT = `
  SELECT pc.slug, pc.setup_status, pc.setup_evidence,
         pc.id AS project_id, pc.setup_error, pc.setup_last_attempt_at,
         pc.created_at AS project_created_at,
         t.id AS task_id, t.external_id AS task_external_id,
         f.terminal_status,
         b.id AS blocker_id, b.block_reason, b.block_excerpt, b.created_at AS blocker_created_at,
         (EXISTS(SELECT 1 FROM subtarefas act
                  WHERE act.tarefa_id = t.id AND act.status IN ('running', 'delivered', 'verifying'))
           OR EXISTS(SELECT 1 FROM motor_active_executions mae
                  WHERE mae.tarefa_id = t.id AND mae.expires_at > NOW())) AS has_active_execution
    FROM projetos_captados pc
   INNER JOIN tarefas t ON t.external_id = CONCAT('${SETUP_TASK_PREFIX}', pc.slug)
    LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
    LEFT JOIN bloqueios b ON b.id = (SELECT MAX(b2.id) FROM bloqueios b2
                                      WHERE b2.tarefa_id = t.id AND b2.resolved_at IS NULL)
   WHERE pc.setup_status IN ('pending', 'queued', 'running', 'blocked')
   ORDER BY t.id
`

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** Converte o valor lido da coluna JSON em objeto plain (ou null). */
function parseEvidenceObject(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
    } catch {
      return null
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
}

/**
 * Monta o `setup_error` do bloqueio: tipo/block_reason, id do bloqueio,
 * excerpt truncado e referência da tarefa vinculada (external_id + id
 * numérico). Teto {@link SETUP_ERROR_MAX_CHARS} (padrão do API).
 */
export function buildBlockedSetupError(row: {
  taskExternalId: string
  taskId: number
  blockerId: number | null
  blockReason: string | null
  blockExcerpt: string | null
}): string {
  const taskRef = `missao de setup '${row.taskExternalId}' (tarefa ${row.taskId})`
  if (row.blockerId != null) {
    const reason = row.blockReason ? truncate(String(row.blockReason), BLOCK_REASON_MAX_CHARS) : 'bloqueio sem motivo registrado'
    const excerpt = row.blockExcerpt ? ` — ${truncate(String(row.blockExcerpt).trim(), BLOCK_EXCERPT_MAX_CHARS)}` : ''
    return truncate(
      `Setup bloqueado: ${taskRef} aguardando intervencao humana — bloqueio #${row.blockerId} (${reason})${excerpt}`,
      SETUP_ERROR_MAX_CHARS,
    )
  }
  return truncate(
    `Setup bloqueado: ${taskRef} com falha terminal da missao pendente de resolucao humana (terminal_status=failed)`,
    SETUP_ERROR_MAX_CHARS,
  )
}

/**
 * Read-modify-write de `setup_evidence`: adiciona/substitui apenas a chave
 * `bloqueado` e atualiza `statusSince`; NUNCA descarta a evidência de
 * verificação já presente (smoke_test/checklist/artifacts).
 */
export function mergeBlockedEvidence(
  existing: unknown,
  bloqueado: Record<string, unknown> | null,
  statusSince: string,
): string {
  const base = parseEvidenceObject(existing) ?? {}
  const next: Record<string, unknown> = { ...base, statusSince }
  if (bloqueado === null) {
    delete next.bloqueado
  } else {
    next.bloqueado = bloqueado
  }
  return JSON.stringify(next)
}

function toNumberOrNull(value: unknown): number | null {
  if (value == null) return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/**
 * Estado efetivo do projeto após a passagem de visibilidade — insumo do
 * alerta de estagnação. `anchorMs` é o instante em que o status atual passou
 * a valer (transições nesta passagem → now; sem transição →
 * `statusSince`/`setup_last_attempt_at`/`created_at`; null = sem âncora).
 */
interface VisibilityOutcome {
  status: string
  anchorMs: number | null
}

/** Converte valor de coluna temporal (Date/ISO) em epoch ms (null quando ausente/inválido). */
function toTimeMs(value: unknown): number | null {
  if (value == null || value === '') return null
  const ms = value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * Âncora de permanência no status: `setup_evidence.statusSince` →
 * `setup_last_attempt_at` → `created_at` (ordem canônica do brief).
 */
function resolveStatusAnchorMs(
  evidence: Record<string, unknown> | null,
  row: Pick<VisibilityRow, 'setup_last_attempt_at' | 'project_created_at'>,
): number | null {
  return toTimeMs(evidence?.statusSince) ?? toTimeMs(row.setup_last_attempt_at) ?? toTimeMs(row.project_created_at)
}

export interface SetupStagnationWindow {
  /** Horas decorridas no status atual (decimal). */
  hours: number
  /** Índice da janela de dedup (>=1; cada janela tem duração do limiar). */
  windowIndex: number
  /** Âncora + windowIndex × limiar: identidade da janela no marcador. */
  windowStartMs: number
}

/**
 * Puro: decide se/qual janela de estagnação está ativa. Retorna null quando o
 * status não é candidato ('verified'/'failed'/'pending'), não há âncora, ou a
 * permanência ainda não cruzou o limiar. No limiar exato (elapsed == limiar)
 * a janela 1 abre e o alerta dispara.
 */
export function computeSetupStagnation(input: {
  status: string
  anchorMs: number | null
  nowMs: number
  thresholdHours: number
}): SetupStagnationWindow | null {
  if (!SETUP_STAGNATION_STATUSES.includes(input.status)) return null
  if (input.anchorMs == null || !Number.isFinite(input.anchorMs)) return null
  const thresholdMs = Math.max(1, input.thresholdHours) * 3_600_000
  const elapsedMs = input.nowMs - input.anchorMs
  if (elapsedMs < thresholdMs) return null
  const windowIndex = Math.floor(elapsedMs / thresholdMs)
  return {
    hours: elapsedMs / 3_600_000,
    windowIndex,
    windowStartMs: input.anchorMs + windowIndex * thresholdMs,
  }
}

/**
 * Marcador de idempotência do alerta de estagnação (contrato do brief):
 * `[motor-v3:setup-stagnation:<projectId>:<janela>]`, onde `<janela>` é o
 * início ISO da janela atual (âncora + n × limiar). A janela entra no marcador
 * para que (a) redelivery dentro da mesma janela seja deduplicado pelo LIKE de
 * `insertDeduplicatedChatMessage` e (b) janela expirada com estagnação
 * persistente re-alerte com marcador novo; o fechamento `]` evita colisão de
 * prefixo entre janelas.
 */
export function setupStagnationMarker(projectId: number | string, windowStartMs: number): string {
  return `[motor-v3:setup-stagnation:${projectId}:${new Date(windowStartMs).toISOString()}]`
}

/** Próxima ação legível por status estagnado (orientação ao operador, pt-BR). */
export function nextActionForStagnantSetup(status: string, hasBlocker: boolean): string {
  if (status === 'blocked' || hasBlocker) {
    return 'Resolva o bloqueio da missao de setup no Mapa de agentes (ou use external-resolution). Ao resolver, o motor restaura o status do projeto automaticamente.'
  }
  if (status === 'running') {
    return 'Verifique a sessao DEV da missao de setup no Mapa de agentes — possivel execucao travada, lease vencido ou modelo indisponivel.'
  }
  return 'Verifique se a missao de setup esta retida na fila (capacidade/limite de provider, tarefa pausada ou workers ociosos) e reenfileire pelo Mapa de agentes se necessario.'
}

/**
 * Texto do alerta de estagnação (pt-BR): status atual, horas paradas,
 * limiar, tarefa vinculada, bloqueio/motivo (setup_error quando 'blocked') e
 * próxima ação. O marcador fecha o texto (padrão buildBlockerChatAlertText).
 */
export function buildSetupStagnationAlertText(input: {
  slug: string
  status: string
  hours: number
  thresholdHours: number
  desdeIso: string
  taskId: number
  taskExternalId: string
  blockId: number | null
  setupError: string | null
  marker: string
}): string {
  const hoursText = input.hours.toFixed(1).replace('.', ',')
  const lines = [
    `⏰ **Setup estagnado — ${hoursText}h sem mudanca de estado (status '${input.status}')**`,
    '',
    `**Projeto:** ${input.slug}`,
    `**Status atual:** ${input.status} desde ${input.desdeIso}`,
    `**Limiar configurado:** ${input.thresholdHours}h (MOTOR_SETUP_STAGNATION_HOURS)`,
    `**Missao de setup:** '${input.taskExternalId}' (tarefa ${input.taskId}) — abra o Mapa de agentes para acompanhar`,
  ]
  if (input.blockId != null) lines.push(`**Bloqueio em aberto:** #${input.blockId}`)
  if (input.status === 'blocked' && input.setupError) {
    lines.push(`**Motivo:** ${truncate(String(input.setupError), STAGNATION_ERROR_MAX_CHARS)}`)
  }
  lines.push('', `**Proxima acao:** ${nextActionForStagnantSetup(input.status, input.blockId != null)}`)
  lines.push('', input.marker)
  return lines.join('\n')
}

/**
 * Alerta de estagnação de um candidato após a reconciliação de visibilidade.
 * NUNCA lança (isolamento pedido no brief): falha de DB/chat/evento é logada,
 * registrada em `summary.errors` e a reconciliação segue. Silencioso quando:
 * status fora dos candidatos, sem âncora, dentro do limiar, transição nesta
 * mesma passagem (âncora=now) ou alerta já existente na janela (dedup).
 */
/**
 * Exportado para regressão de paridade D6 (subtarefa 2152) — o caminho de
 * produção continua sendo `reconcileSetupBlockedVisibility`.
 */
export async function maybeAlertSetupStagnation(
  pool: Pool,
  row: VisibilityRow,
  slug: string,
  outcome: VisibilityOutcome,
  origin: string,
  nowIso: string,
  summary: SetupBlockedVisibilitySummary,
  options: SetupBlockedVisibilityOptions,
): Promise<void> {
  try {
    const taskId = Number(row.task_id)
    if (!Number.isInteger(taskId) || taskId <= 0) return
    const parsedThreshold = Number(options.stagnationHours)
    const thresholdHours = Number.isFinite(parsedThreshold) && parsedThreshold > 0
      ? parsedThreshold
      : SETUP_STAGNATION_DEFAULT_HOURS
    const stagnation = computeSetupStagnation({
      status: outcome.status,
      anchorMs: outcome.anchorMs,
      nowMs: Date.parse(nowIso),
      thresholdHours,
    })
    if (!stagnation || outcome.anchorMs == null) return
    const taskExternalId = String(row.task_external_id ?? `${SETUP_TASK_PREFIX}${slug}`)
    const projectId = toNumberOrNull(row.project_id) ?? taskId
    const blockId = toNumberOrNull(row.blocker_id)
    const marker = setupStagnationMarker(projectId, stagnation.windowStartMs)
    const texto = buildSetupStagnationAlertText({
      slug,
      status: outcome.status,
      hours: stagnation.hours,
      thresholdHours,
      desdeIso: new Date(outcome.anchorMs).toISOString(),
      taskId,
      taskExternalId,
      blockId,
      setupError: outcome.status === 'blocked' && row.setup_error ? String(row.setup_error) : null,
      marker,
    })
    // D6 (2152): alerta roteável (E71_SETUP_BLOCKED, flag governed_failure_setup_stagnation).
    // Pré-checagem espelha o no-op de dedup do INSERT legado para não reemitir
    // evento de auditoria/ocorrência a cada passagem dentro da mesma janela.
    if (getSetupAlertHandler() && (await chatAlertExists(pool, taskId, marker))) {
      return
    }
    const routed = await routeSetupAlert({
      point: 'setup_stagnation',
      code: 'SETUP_BLOCKED',
      message: `Setup estagnado (slug=${slug} status=${outcome.status} limiar=${thresholdHours}h).`,
      pool,
      databaseTaskId: taskId,
      taskId: taskExternalId,
      marker,
      texto,
    })
    if (routed) {
      // Catálogo assumiu o alerta (terminal + executado) — trilha segue abaixo.
    } else {
      const created = await insertDeduplicatedChatMessage(pool, taskId, marker, texto)
      if (!created) {
        // Redelivery/dentro da mesma janela: alerta já existe no chat — no-op.
        return
      }
    }
    console.warn(
      `[SetupBlockedVisibility] ALERTA estagnacao slug=${slug} status=${outcome.status} ` +
      `horas=${stagnation.hours.toFixed(1)} limiar=${thresholdHours}h janela=${marker} origin=${origin}`,
    )
    if (options.taskEvents) {
      try {
        await options.taskEvents.record(taskExternalId, 'setup_stagnation_alerted', 'motor', {
          projectId,
          slug,
          status: outcome.status,
          hours: Math.round(stagnation.hours * 10) / 10,
          thresholdHours,
          blockId,
          taskId,
          taskExternalId,
          windowStart: new Date(stagnation.windowStartMs).toISOString(),
          origin,
        })
      } catch (error) {
        // Evento é acréscimo de auditoria: falha não invalida o alerta emitido.
        console.warn(
          `[SetupBlockedVisibility] falha ao registrar evento de estagnacao slug=${slug}:`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[SetupBlockedVisibility] falha isolada no alerta de estagnacao slug=${slug}:`, message)
    summary.errors.push(`${slug}: alerta-estagnacao: ${message}`)
  }
}

/**
 * Uma passada de reconciliação de visibilidade. Nunca lança (barreira GF8):
 * erros de consulta viram `summary.errors` com log; erros por projeto são
 * logados e o loop segue para o próximo candidato.
 */
export async function reconcileSetupBlockedVisibility(
  pool: Pool,
  options: SetupBlockedVisibilityOptions = {},
): Promise<SetupBlockedVisibilitySummary> {
  const origin = options.origin ?? 'setup_blocked_visibility'
  const nowIso = (options.now ?? (() => new Date()))().toISOString()
  const summary: SetupBlockedVisibilitySummary = { blocked: [], restored: [], progress: [], errors: [] }

  let rows: VisibilityRow[]
  try {
    ;[rows] = await pool.query<VisibilityRow[]>(SETUP_BLOCKED_VISIBILITY_SELECT)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[SetupBlockedVisibility] falha na varredura (origin=${origin}):`, message)
    summary.errors.push(message)
    return summary
  }

  for (const row of rows) {
    const slug = String(row.slug ?? '')
    if (!slug) continue
    try {
      const outcome = await reconcileProjectVisibility(pool, row, slug, origin, nowIso, summary, options)
      // Alerta de estagnação (subtarefa 3): usa o estado EFETIVO da passagem
      // (transições aqui registradas têm âncora = now → nunca alertam na
      // mesma varredura). A função captura as próprias falhas (isolamento).
      await maybeAlertSetupStagnation(pool, row, slug, outcome, origin, nowIso, summary, options)
    } catch (error) {
      // Isolamento por projeto (padrão GF8): um candidato problemático não
      // interrompe a passada nem derruba o loop do sweeper.
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[SetupBlockedVisibility] falha isolada slug=${slug}:`, message)
      summary.errors.push(`${slug}: ${message}`)
    }
  }

  if (summary.blocked.length > 0 || summary.restored.length > 0 || summary.progress.length > 0) {
    console.warn(
      `[SetupBlockedVisibility] origin=${origin} blocked=[${summary.blocked.join(',')}] ` +
      `restored=[${summary.restored.map(r => `${r.slug}->${r.to}`).join(',')}] ` +
      `progress=[${summary.progress.join(',')}]`,
    )
  }
  return summary
}

async function reconcileProjectVisibility(
  pool: Pool,
  row: VisibilityRow,
  slug: string,
  origin: string,
  nowIso: string,
  summary: SetupBlockedVisibilitySummary,
  options: SetupBlockedVisibilityOptions,
): Promise<VisibilityOutcome> {
  const status = String(row.setup_status ?? '')
  const taskId = Number(row.task_id)
  const taskExternalId = String(row.task_external_id ?? `${SETUP_TASK_PREFIX}${slug}`)
  const terminal = row.terminal_status == null ? null : String(row.terminal_status).toLowerCase()
  const blockerId = toNumberOrNull(row.blocker_id)
  const hasActiveExecution = Boolean(Number(row.has_active_execution) || row.has_active_execution === true)
  const evidence = parseEvidenceObject(row.setup_evidence)
  const bloqueado = evidence?.bloqueado as Record<string, unknown> | undefined

  // (a) Bloqueio em aberto OU falha terminal pendente → 'blocked' com motivo.
  const blockedByBlocker = blockerId != null
  const blockedByTerminalFailure = terminal === 'failed'
  if (blockedByBlocker || blockedByTerminalFailure) {
    if (status === 'blocked') {
      // Já refletido: no-op quando o registro de bloqueio é o mesmo
      // (idempotência — rodar 2x = mesmo resultado).
      const recordedBlockId = bloqueado?.blockId == null ? null : Number(bloqueado.blockId)
      const recordedMotivo = String(bloqueado?.motivo ?? '')
      const sameBlocker = blockedByBlocker
        ? recordedBlockId === blockerId
        : recordedMotivo === 'terminal_failure'
      if (sameBlocker) {
        // Sem transição nesta passagem: âncora real é o statusSince lido
        // (estagnação pode estar correndo — candidado ao alerta).
        return { status: 'blocked', anchorMs: resolveStatusAnchorMs(evidence, row) }
      }
    }
    if (!['pending', 'queued', 'running', 'blocked'].includes(status)) {
      return { status, anchorMs: resolveStatusAnchorMs(evidence, row) }
    }
    const motivo = blockedByBlocker
      ? truncate(String(row.block_reason ?? 'bloqueio sem motivo registrado'), BLOCK_REASON_MAX_CHARS)
      : 'terminal_failure'
    const desde = bloqueado?.desde ?? (row.blocker_created_at
      ? new Date(row.blocker_created_at).toISOString()
      : nowIso)
    const setupError = buildBlockedSetupError({
      taskExternalId,
      taskId,
      blockerId: blockedByBlocker ? blockerId : null,
      blockReason: blockedByBlocker ? row.block_reason ?? null : null,
      blockExcerpt: blockedByBlocker ? row.block_excerpt ?? null : null,
    })
    const evidenceJson = mergeBlockedEvidence(
      row.setup_evidence,
      {
        blockId: blockedByBlocker ? blockerId : null,
        tarefaId: taskId,
        tarefaExternalId: taskExternalId,
        motivo,
        desde,
      },
      nowIso,
    )
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE projetos_captados
          SET setup_status='blocked', setup_error=?, setup_evidence=?, updated_at=NOW()
        WHERE slug=? AND setup_status=?`,
      [setupError, evidenceJson, slug, status],
    )
    if (Number(res?.affectedRows ?? 0) === 1) {
      summary.blocked.push(slug)
      console.warn(
        `[SetupBlockedVisibility] slug=${slug} → blocked (${motivo}) tarefa=${taskExternalId}#${taskId} origin=${origin}`,
      )
    }
    // Transição acabou de acontecer (statusSince=nowIso): contador reinicia.
    return { status: 'blocked', anchorMs: Date.parse(nowIso) }
  }

  // (b) Projeto 'blocked' sem bloqueio aberto nem falha pendente → restaurar
  // automaticamente ao estado real da missão, sem SQL direto em tabelas de
  // estado do motor.
  if (status === 'blocked') {
    if (terminal === 'completed') {
      // Mesma função canônica do consumidor/sweeper — converge para
      // verified/failed conforme evidência + artefatos.
      const result: SetupReconciliationResult = await reconcileSetupCompletion(pool, slug, {
        origin: `${origin}:restore_completed`,
        taskEvents: options.taskEvents,
        fs: options.fs,
      })
      const converged = result.outcome === 'verified' || result.outcome === 'failed'
      summary.restored.push({ slug, to: converged ? result.outcome : 'skipped' })
      // Convergiu: estado recém-transicionado (nunca estagnado agora). Se o
      // reconcile pulou, o projeto segue 'blocked' com a âncora antiga.
      return converged
        ? { status: result.outcome, anchorMs: Date.parse(nowIso) }
        : { status: 'blocked', anchorMs: resolveStatusAnchorMs(evidence, row) }
    }
    if (terminal === 'cancelled') {
      const [res] = await pool.query<ResultSetHeader>(
        `UPDATE projetos_captados
            SET setup_status='failed', setup_error=?, setup_evidence=?, updated_at=NOW()
          WHERE slug=? AND setup_status='blocked'`,
        [
          truncate(`Setup bloqueado revertido para 'failed': missao de setup '${taskExternalId}' (tarefa ${taskId}) foi cancelada`, SETUP_ERROR_MAX_CHARS),
          mergeBlockedEvidence(row.setup_evidence, null, nowIso),
          slug,
        ],
      )
      if (Number(res?.affectedRows ?? 0) === 1) summary.restored.push({ slug, to: 'failed' })
      return { status: 'failed', anchorMs: Date.parse(nowIso) }
    }
    const to = hasActiveExecution ? 'running' : 'queued'
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE projetos_captados
          SET setup_status=?, setup_error=NULL, setup_evidence=?, updated_at=NOW()
        WHERE slug=? AND setup_status='blocked'`,
      [to, mergeBlockedEvidence(row.setup_evidence, null, nowIso), slug],
    )
    if (Number(res?.affectedRows ?? 0) === 1) summary.restored.push({ slug, to })
    return { status: to, anchorMs: Date.parse(nowIso) }
  }

  // (c) 'queued' com execução dev ativa da missão → 'running'.
  if (status === 'queued' && hasActiveExecution) {
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE projetos_captados
          SET setup_status='running', setup_evidence=?, updated_at=NOW()
        WHERE slug=? AND setup_status='queued'`,
      [mergeBlockedEvidence(row.setup_evidence, null, nowIso), slug],
    )
    if (Number(res?.affectedRows ?? 0) === 1) {
      summary.progress.push(slug)
      console.warn(`[SetupBlockedVisibility] slug=${slug} queued → running (execucao dev ativa) origin=${origin}`)
    }
    return { status: 'running', anchorMs: Date.parse(nowIso) }
  }

  // Sem transição nesta passagem: permanência âncora em statusSince (com
  // fallbacks). É o caso do incidente 1181 — 'queued' parado por horas.
  return { status, anchorMs: resolveStatusAnchorMs(evidence, row) }
}
