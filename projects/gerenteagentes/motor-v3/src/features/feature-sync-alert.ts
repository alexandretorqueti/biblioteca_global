/**
 * GF8 (subtarefa 3) — alerta de conflito da varredura pós-deploy no chat da
 * tarefa (`tarefa_chats`, role 'assistant').
 *
 * Contrato (§6.2 item 3 / §8.1): conflito `base→feat` marca
 * `sync_state='conflict'` (executor) e NOTIFICA o operador no chat da tarefa com
 * contexto suficiente para resolução manual: funcionalidade/slug, arquivos em
 * conflito e os SHAs dos dois lados (base × feat). O autofix (tarefa de
 * correção automática) é GF14 — este módulo NÃO cria tarefas e NÃO emite
 * eventos de catálogo (GF13); apenas grava a mensagem e faz o eco realtime em
 * melhor-esforço.
 *
 * Padrão de deduplicação: `insertDeduplicatedChatMessage`
 * (`execution/blockerChatAlert.ts`, tarefa 1043) — âncora estável embutida no
 * texto da mensagem. A âncora é `feature-sync-conflict:<funcionalidade_id>:<baseSha>`:
 * - reexecução da varredura com o MESMO conflito (mesmo sha da base) → dedup,
 *   nenhuma mensagem nova;
 * - conflito que persiste após NOVO deploy (sha da base muda) → âncora nova,
 *   mensagem nova (o operador precisa saber que há um conflito mais recente).
 *
 * Isolamento absoluto (invariante GF8): falha do alerta (DB indisponível,
 * tarefa não encontrada, INSERT quebrado) é capturada e logada — nunca propaga
 * à varredura nem altera o estado do deploy. A função jamais lança.
 */
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { insertDeduplicatedChatMessage } from '../execution/blockerChatAlert.js'
import { RealtimeMutationBoundary } from '../realtime/RealtimeMutationBoundary.js'
import type { FeatureSyncConflictAlert, FeatureSyncLogger } from './feature-sync-exec.js'

/** Pool mínimo do alerta: SELECT de tarefa + INSERT deduplicado; getConnection opcional (realtime). */
export type FeatureSyncAlertPool = Pick<Pool, 'query'> & Partial<Pick<Pool, 'getConnection'>>

export interface FeatureSyncConflictAlertInput extends FeatureSyncConflictAlert {
  /**
   * Contexto de tarefa para o chat: `external_id` (ex.: task-p2-1167) ou id
   * numérico de `tarefas`. Sem contexto resolvível o alerta é pulado com evento
   * estruturado (nunca lança).
   */
  taskIdContext: string
}

export type FeatureSyncAlertOutcome =
  | { status: 'created'; messageId: number; databaseTaskId: number }
  | { status: 'deduplicated'; databaseTaskId: number }
  | { status: 'skipped'; reason: 'sem_contexto_tarefa' | 'tarefa_nao_encontrada' | 'entrada_invalida' }
  | { status: 'failed'; error: string }

export interface FeatureSyncAlertDeps {
  /** Logger (default: console). */
  logger?: FeatureSyncLogger
}

/** Âncora de dedup: mesma funcionalidade + mesmo sha da base = mesmo conflito. */
export function featureSyncConflictMarker(funcionalidadeId: number, baseSha: string): string {
  return `[motor-v3:feature-sync-conflict:${funcionalidadeId}:${baseSha}]`
}

/** Máximo de arquivos listados no texto (conflitos gigantes viram reticências honestas). */
const MAX_ARQUIVOS_LISTADOS = 30

/** Texto pt-BR do alerta: o quê, onde, quais arquivos, SHAs dos dois lados e o que fazer. */
export function buildFeatureSyncConflictText(input: FeatureSyncConflictAlertInput): string {
  const arquivos = input.arquivos.slice(0, MAX_ARQUIVOS_LISTADOS)
  const lista = arquivos.map(file => `- ${file}`)
  if (input.arquivos.length > arquivos.length) {
    lista.push(`- … e mais ${input.arquivos.length - arquivos.length} arquivo(s)`)
  }
  return [
    '⚠️ **Conflito na sincronização base→feat após deploy confirmado**',
    '',
    `**Funcionalidade:** ${input.slug} (id ${input.funcionalidadeId}) — projeto ${input.projectSlug}`,
    `**Branch:** ${input.branch}`,
    '**Arquivos em conflito:**',
    ...(lista.length > 0 ? lista : ['- (lista indisponível — confira o diff local)']),
    `**SHA da base (deploy):** ${input.baseSha}`,
    `**SHA da feat:** ${input.featSha}`,
    '',
    'A varredura abortou o merge (`merge --abort`) e marcou a funcionalidade como `conflict`: ' +
      'a feat está intacta no ponto anterior e o deploy que disparou a varredura não foi afetado. ' +
      'A correção automática (tarefa de correção na funcionalidade) só chega na GF14 — por ora, ' +
      'resolva o merge manualmente em `feat/<slug>` contra a base; a próxima varredura sincroniza sozinha.',
    '',
    featureSyncConflictMarker(input.funcionalidadeId, input.baseSha),
  ].join('\n')
}

/** Resolve o id numérico de `tarefas` a partir do contexto (external_id ou id). */
async function resolveDatabaseTaskId(pool: FeatureSyncAlertPool, taskIdContext: string): Promise<number | null> {
  const numeric = /^\d+$/.test(taskIdContext)
  const [rows] = await pool.query<Array<RowDataPacket & { id: number }>>(
    numeric
      ? 'SELECT id FROM tarefas WHERE external_id = ? OR CAST(id AS CHAR) = ? LIMIT 1'
      : 'SELECT id FROM tarefas WHERE external_id = ? LIMIT 1',
    numeric ? [taskIdContext, taskIdContext] : [taskIdContext],
  )
  const id = Number(rows[0]?.id)
  return Number.isInteger(id) && id > 0 ? id : null
}

/** Eco realtime do chat em melhor-esforço (falha nunca compromete o alerta persistido). */
async function enqueueRealtimeBestEffort(
  pool: FeatureSyncAlertPool,
  databaseTaskId: number,
  message: { id: number; texto: string },
): Promise<void> {
  if (typeof pool.getConnection !== 'function') return
  try {
    const realtime = new RealtimeMutationBoundary(pool as Pool)
    await realtime.enqueueChatMessage(databaseTaskId, { id: message.id, role: 'assistant', texto: message.texto })
  } catch {
    // Realtime é melhor-esforço; o alerta já está persistido no chat.
  }
}

/**
 * Grava o alerta de conflito no chat da tarefa (idempotente pela âncora).
 * Retorna o desfecho estruturado para o chamador logar; NUNCA lança —
 * qualquer erro (pool fora, tarefa inexistente, INSERT quebrado) vira
 * `{ status: 'failed' }` registrado no logger.
 */
export async function alertFeatureSyncConflict(
  pool: FeatureSyncAlertPool,
  input: FeatureSyncConflictAlertInput,
  deps: FeatureSyncAlertDeps = {},
): Promise<FeatureSyncAlertOutcome> {
  const logger: FeatureSyncLogger = deps.logger ?? { warn: (m: string) => console.warn(m) }
  const log = (event: string, extra: Record<string, unknown> = {}): void => {
    logger.warn(JSON.stringify({ event, funcionalidadeId: input?.funcionalidadeId, baseSha: input?.baseSha, ...extra }))
  }
  try {
    const funcionalidadeId = Number(input?.funcionalidadeId)
    const baseSha = String(input?.baseSha ?? '').trim()
    const featSha = String(input?.featSha ?? '').trim()
    const slug = String(input?.slug ?? '').trim()
    const taskIdContext = String(input?.taskIdContext ?? '').trim()
    if (!Number.isInteger(funcionalidadeId) || funcionalidadeId <= 0 || !baseSha || !slug) {
      log('feature_sync_conflict_alert_skipped', { reason: 'entrada_invalida' })
      return { status: 'skipped', reason: 'entrada_invalida' }
    }
    if (!taskIdContext) {
      log('feature_sync_conflict_alert_skipped', { reason: 'sem_contexto_tarefa' })
      return { status: 'skipped', reason: 'sem_contexto_tarefa' }
    }
    const databaseTaskId = await resolveDatabaseTaskId(pool, taskIdContext)
    if (databaseTaskId == null) {
      log('feature_sync_conflict_alert_skipped', { reason: 'tarefa_nao_encontrada', taskIdContext })
      return { status: 'skipped', reason: 'tarefa_nao_encontrada' }
    }
    const marker = featureSyncConflictMarker(funcionalidadeId, baseSha)
    const texto = buildFeatureSyncConflictText({ ...input, funcionalidadeId, baseSha, featSha, slug, taskIdContext })
    // D7 (auditoria Catálogo de Eventos, 13/12/2026): este é o "alerta-only" legado
    // da GF8 — por design até a flag MOTOR_FEATURES_AUTOFIX_ENABLED ligar a reação
    // governada `feature_sync_conflict` (1→criar tarefa de correção, 2→chat_notify)
    // via emitFeatureEvent. Até lá, este insert é a autoridade do alerta.
    const created = await insertDeduplicatedChatMessage(pool, databaseTaskId, marker, texto)
    if (!created) {
      log('feature_sync_conflict_alert_deduplicated', { marker, taskIdContext })
      return { status: 'deduplicated', databaseTaskId }
    }
    await enqueueRealtimeBestEffort(pool, databaseTaskId, { id: created.id, texto: created.texto })
    log('feature_sync_conflict_alert_created', { messageId: created.id, taskIdContext })
    return { status: 'created', messageId: created.id, databaseTaskId }
  } catch (error) {
    // Isolamento GF8: o alerta falhou; a varredura e o deploy seguem intocados.
    const detail = error instanceof Error ? error.message : String(error)
    log('feature_sync_conflict_alert_failed', { error: detail })
    return { status: 'failed', error: detail }
  }
}
