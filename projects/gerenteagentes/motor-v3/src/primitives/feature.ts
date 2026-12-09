/**
 * GF13 (task-p2-1172, subtarefa 2) — primitivas de feature do catálogo §8.3.
 *
 * Envelopa POR DELEGAÇÃO a lógica já entregue pela GF12 (`DeployRepository.
 * failBlockBatchAtomically`) e pela GF8 (`feature-sync-alert`), preservando a
 * semântica e a idempotência canônicas — nenhuma decisão nova de negócio e
 * NENHUM comando git aqui (fix-forward da GF12, §8.2.4). Os códigos são os
 * canônicos do catálogo (seed 0117, domain 'db'):
 *
 * - `feature_revoke_authorization`: §8.2 item 2 — UPDATE condicionado
 *   `funcionalidades.deploy_autorizado=0 ... AND deploy_autorizado=1`
 *   (reentrega → 0 rows, nada mais da entidade tocado — §4).
 * - `feature_create_fix_task`: §8.2 item 3 / §8.1 — criação idempotente por
 *   `external_id=deployfix-<batchId>` (`externalIdTarefaCorrecaoDeploy`),
 *   briefing igual ao da GF12 (diagnóstico + merge commit M + fix-forward);
 *   só classe 'codigo' (infraestrutura nunca gera tarefa).
 *   GF14 (task-p2-1173, subtarefa 2): quando o contexto/metadata traz
 *   `eventCode='feature_sync_conflict'` (injeção do emitter), o MESMO código
 *   atende §8.1 — ramo `syncfix-<func>-<baseSha>` com portão "máximo 1
 *   aberta por funcionalidade" e briefing de conflito
 *   (`features/sync-fix-task.ts`); sem o eventCode, caminho GF12 byte a byte.
 *   GF15 (task-p2-1174, subtarefa 1): `eventCode='feature_deploy_failed_code'`
 *   ganha ramo próprio §8.2 (`runFeatureDeployFixTask`) — mesma mecânica da
 *   GF14 para o autofix de deploy por código: portão "máximo 1 deployfix
 *   ABERTA por funcionalidade" antes de qualquer escrita, classe não-código
 *   nunca gera tarefa, `projeto_id` com fallback por slug e briefing canônico
 *   (diagnóstico + merge M + fix-forward). Sem o eventCode, o caminho GF12
 *   default permanece byte a byte.
 * - `feature_block`: §8.2 item 2 — UM bloqueio da funcionalidade
 *   (tarefa_id/subtarefa_id NULL, migration 0115), dedup por `block_command`
 *   ativo ainda não resolvido.
 * - `chat_notify`: §8.1/§8.2 — `insertDeduplicatedChatMessage` com as âncoras
 *   existentes (`feature-sync-conflict:<func>:<sha>` /
 *   `[motor-v3:feature-deploy-failed:<func>:<batch>]`).
 *
 * Invariante de falha (gate do executor): handler NUNCA lança — erro vira
 * `{ success:false, message }` estruturado e o executor segue o
 * `on_partial_failure` da ação. Pool/logger são injetáveis (deps da fábrica ou
 * contexto) para testabilidade sem motor vivo.
 */

import { externalIdTarefaCorrecaoDeploy, markerAlertaFalhaDeployBloco } from '../deploy/block-failure.js'
import { featureSyncConflictMarker } from '../features/feature-sync-alert.js'
import {
  CLAUSULA_SQL_TAREFA_ABERTA,
  PREFIXO_EXTERNAL_ID_DEPLOY_FIX,
  PREFIXO_EXTERNAL_ID_SYNC_FIX,
  buildFeatureSyncFixBriefing,
  externalIdTarefaCorrecaoSync,
} from '../features/sync-fix-task.js'
import { insertDeduplicatedChatMessage, type ChatAlertConnection } from '../execution/blockerChatAlert.js'
import { createQueueMessage } from '../queue/QueueMessage.js'
import { insertOutboxMessage } from '../queue/outboxInsert.js'
import type { PrimitiveContext, PrimitiveDefinition, PrimitiveResult } from './types.js'

/** Resultado estendido: `message` além de `error` (contrato do ActionExecutor). */
interface FeaturePrimitiveResult extends PrimitiveResult {
  message?: string
}

/** Contrato mínimo de consulta SQL (mysql2: Pool, PoolConnection ou mock de teste). */
export interface FeatureQueryable {
  query: (sql: string, params?: readonly unknown[]) => Promise<unknown>
}

/** Alvo do outbox compartilhado (Pool/PoolConnection reais satisfazem via .query). */
type OutboxTarget = Parameters<typeof insertOutboxMessage>[0]

export interface FeaturePrimitiveLogger {
  info?: (message: string, meta?: Record<string, unknown>) => unknown
  warn?: (message: string, meta?: Record<string, unknown>) => unknown
  error?: (message: string, meta?: Record<string, unknown>) => unknown
}

/** Dependências injetáveis (testabilidade). Ausentes, caem no contexto. */
export interface FeaturePrimitiveDeps {
  pool?: FeatureQueryable | null
  logger?: FeaturePrimitiveLogger | null
}

type ContextWithExtras = PrimitiveContext & {
  pool?: unknown
  metadata?: Record<string, unknown>
  correlationId?: string
  causationId?: string
  eventCode?: string
}

/**
 * Resolve o queryable na ordem: deps injetados → contexto (`pool`,
 * espelho do padrão de injeção dos reconciliadores GF8/GF9) → `context.db`.
 */
function resolvePool(context: ContextWithExtras, deps: FeaturePrimitiveDeps): FeatureQueryable | null {
  const candidates = [deps.pool, (context as { pool?: unknown }).pool, context.db]
  for (const candidate of candidates) {
    if (candidate && typeof (candidate as FeatureQueryable).query === 'function') {
      return candidate as FeatureQueryable
    }
  }
  return null
}

function resolveLogger(context: ContextWithExtras, deps: FeaturePrimitiveDeps): FeaturePrimitiveLogger | undefined {
  return deps.logger ?? (context.logger as FeaturePrimitiveLogger | undefined) ?? undefined
}

/** Primeiro valor definido entre params do catálogo, metadata do contexto e o próprio contexto. */
function pick(context: ContextWithExtras, params: Record<string, any> | undefined, ...keys: string[]): unknown {
  const metadata = (context.metadata ?? {}) as Record<string, unknown>
  const contextFields = context as unknown as Record<string, unknown>
  for (const key of keys) {
    if (params && params[key] !== undefined && params[key] !== null) return params[key]
    if (metadata[key] !== undefined && metadata[key] !== null) return metadata[key]
    if (contextFields[key] !== undefined && contextFields[key] !== null) return contextFields[key]
  }
  return undefined
}

function positiveIdOf(value: unknown): number | null {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

function headerOf(result: unknown): { affectedRows: number; insertId: number } {
  const row = Array.isArray(result) ? result[0] : result
  const record = (row ?? {}) as { affectedRows?: number | string; insertId?: number | string }
  return {
    affectedRows: Number(record.affectedRows ?? 0) || 0,
    insertId: Number(record.insertId ?? 0) || 0,
  }
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = Array.isArray(result) ? result[0] : result
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : []
}

/** Falha estruturada: nunca lança para fora do handler. */
function failure(message: string): FeaturePrimitiveResult {
  return { success: false, error: message, message }
}

/**
 * Briefing da tarefa de correção — MESMO texto canônico entregue pela GF12
 * (`DeployRepository.failBlockBatchAtomically`, §8.2 item 3 / fix-forward
 * §8.2.4). Puro para permitir teste de paridade.
 */
export function buildFeatureFixBriefing(input: {
  funcionalidadeId: number
  slug: string
  baseBranch: string
  batchId: string | number
  diagnostico: string
  mergeCommitSha: string | null
}): { titulo: string; descricao: string } {
  const resumo = input.diagnostico.split('\n')[0]!.slice(0, 120)
  const descricao = [
    `## Correção do deploy do bloco (falha definitiva — GF12, §8.2)`,
    ``,
    `**Funcionalidade:** \`${input.slug}\` (id ${input.funcionalidadeId}) · **Base:** ${input.baseBranch || '—'}`,
    `**Batch:** ${input.batchId}`,
    `**Classe da causa:** código (gate/build) — autorização de deploy revogada automaticamente; a base mantém o merge (fix-forward, §8.2.4).`,
    input.mergeCommitSha ? `**Merge commit (M):** ${input.mergeCommitSha}` : `**Merge commit (M):** não registrado neste lote`,
    ``,
    `### Diagnóstico da falha`,
    input.diagnostico,
    ``,
    `### Instruções`,
    `1. Corrija a causa na branch \`feat/${input.slug}\` (a tarefa herda a linhagem da funcionalidade — GF6).`,
    `2. NÃO faça revert do merge na base: a correção segue fix-forward pela própria feature; revert do merge-commit é só por comando humano explícito.`,
    `3. Após a correção, o re-deploy do bloco exige RE-AUTORIZAÇÃO humana (§8.2.5).`,
  ].join('\n')
  return { titulo: `Correção do deploy do bloco: ${resumo}`.slice(0, 200), descricao }
}

/**
 * GF14 (§8.1, task-p2-1173, subtarefa 2) — ramo de origem `feature_sync_conflict`
 * do `feature_create_fix_task`. Executado DENTRO do try/catch do handler: qualquer
 * erro de SQL vira falha estruturada (invariante de falha do gate do executor).
 *
 * Ordem canônica §8.1 item 2:
 * 1. Dedup primário "máximo 1 tarefa syncfix ABERTA por funcionalidade" —
 *    predicado `CLAUSULA_SQL_TAREFA_ABERTA` da subtarefa 1 (LEFT JOIN
 *    `task_runtime_facts`); existente → sucesso estruturado
 *    `{ created:false, skipped:'open_fix_task_exists', existingTaskId }` sem
 *    INSERT e sem eventos. O prefixo `syncfix-` limita o portão à família do
 *    conflito §8.1: tarefas `deployfix-` (§8.2) nunca bloqueiam a criação de
 *    correção de conflito, nem o inverso.
 * 2. `projeto_id`: params → fallback `projetos_captados` via `project_slug`
 *    da funcionalidade (mesmo join da varredura GF8); sem projeto, skip
 *    estruturado `sem_projeto_id` como na GF12 (zero INSERT, zero outbox).
 * 3. Inputs do briefing vindos do envelope do emitter
 *    (`metadata.arquivos/baseSha/featSha/slug/branch`, propagados pelo
 *    DeployConsumer da GF13) + `slug/base_branch` do banco (fonte canônica
 *    quando o metadata não traz); briefing
 *    `buildFeatureSyncFixBriefing` (arquivos, lado base@SHA, lado feat@SHA).
 * 4. `external_id = externalIdTarefaCorrecaoSync(funcId, baseSha)` com INSERT
 *    `WHERE NOT EXISTS` por external_id (reentrega do MESMO conflito →
 *    `duplicate:true`, zero efeito).
 * 5. TASK_CREATED + TASK_RESUME_REQUESTED no outbox SOMENTE no INSERT real
 *    (padrão canônico GF12: `taskId=externalId`, payload com
 *    databaseTaskId/funcionalidadeId/falhaClasse='conflito_sync').
 */
async function runFeatureSyncFixTask(
  ctx: ContextWithExtras,
  params: Record<string, any> | undefined,
  pool: FeatureQueryable,
  logger: FeaturePrimitiveLogger | undefined,
  funcionalidadeId: number,
): Promise<FeaturePrimitiveResult> {
  // (1) Portão "máximo 1 aberta" ANTES de qualquer escrita.
  const openRows = rowsOf(await pool.query(
    `SELECT t.id,t.external_id FROM tarefas t
       LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id
      WHERE t.funcionalidade_id=? AND t.external_id LIKE ?
        AND ${CLAUSULA_SQL_TAREFA_ABERTA}
      ORDER BY t.id LIMIT 1`,
    [funcionalidadeId, `${PREFIXO_EXTERNAL_ID_SYNC_FIX}%`],
  ))
  if (openRows.length > 0) {
    const existingExternalId = String(openRows[0]?.external_id ?? '').trim() || null
    const existingTaskId = positiveIdOf(openRows[0]?.id) ?? existingExternalId
    logger?.info?.('gf14_feature_primitive:feature_create_fix_task sync dedup', {
      funcionalidadeId, skipped: 'open_fix_task_exists', existingTaskId, existingExternalId,
    })
    return {
      success: true,
      data: { created: false, skipped: 'open_fix_task_exists', existingTaskId, existingExternalId, funcionalidadeId },
    }
  }

  // (2) projeto_id — params → fallback por slug (tarefas.projeto_id NOT NULL;
  // sem projeto a entidade fica sem tarefa, decisão humana via alerta/bloqueio).
  let projetoId = positiveIdOf(pick(ctx, params, 'projetoId', 'projectId'))
  if (!projetoId) {
    const pcRows = rowsOf(await pool.query(
      `SELECT pc.id FROM funcionalidades f JOIN projetos_captados pc ON pc.slug=f.project_slug WHERE f.id=?`,
      [funcionalidadeId],
    ))
    projetoId = positiveIdOf(pcRows[0]?.id)
  }
  if (!projetoId) {
    logger?.warn?.('gf14_feature_primitive:feature_create_fix_task sem projeto_id', { funcionalidadeId })
    return { success: true, data: { created: false, skipped: 'sem_projeto_id', funcionalidadeId } }
  }

  // (3) Inputs do briefing: envelope do emitter + banco (fallback canônico).
  const baseSha = String(pick(ctx, params, 'baseSha') ?? '').trim()
  const featSha = String(pick(ctx, params, 'featSha') ?? '').trim()
  const arquivosRaw = pick(ctx, params, 'arquivos')
  const arquivos = Array.isArray(arquivosRaw) ? arquivosRaw.map((file) => String(file ?? '')) : []
  const fnRows = rowsOf(await pool.query(`SELECT slug,base_branch FROM funcionalidades WHERE id=?`, [funcionalidadeId]))
  const slug = String(pick(ctx, params, 'slug') ?? fnRows[0]?.slug ?? '').trim()
  const baseBranch = String(fnRows[0]?.base_branch ?? '').trim()
  const branch = String(pick(ctx, params, 'branch') ?? '').trim()
  const briefing = buildFeatureSyncFixBriefing({ funcionalidadeId, slug, baseBranch, branch, baseSha, featSha, arquivos })

  // (4) external_id canônico + INSERT idempotente (mesma forma SQL da GF12).
  const externalId = externalIdTarefaCorrecaoSync(funcionalidadeId, baseSha)
  // `tarefas` NÃO tem coluna `status` física — status é derivado
  // (DerivedTaskStatusResolver); tarefa nova sem subtarefas/facts ⇒ 'planned'.
  // intake automático da autofix (syncfix-): nasce NÃO pausada (paused_at NULL)
  // e auto_start=1. O TASK_RESUME_REQUESTED publicado junto é o disparo canônico
  // da análise; nascendo pausada, o coordenador rejeitava o resume (task_paused)
  // e a tarefa de correção morria em silêncio (incidente 1247, 2026-12-09).
  const insertResult = await pool.query(
    `INSERT INTO tarefas (external_id,projeto_id,titulo,descricao,tipo,funcionalidade_id,auto_start,paused_at,created_at,updated_at)
     SELECT ?,?,?,?, 'desenvolvimento',?,1,NULL,NOW(),NOW()
       WHERE NOT EXISTS (SELECT 1 FROM tarefas existing WHERE existing.external_id=?)`,
    [externalId, projetoId, briefing.titulo, briefing.descricao, funcionalidadeId, externalId],
  )
  const { affectedRows, insertId } = headerOf(insertResult)
  if (affectedRows === 0) {
    // Reentrega do MESMO conflito: tarefa já inserida; nenhum evento adicional.
    logger?.info?.('gf14_feature_primitive:feature_create_fix_task external_id dedup', { funcionalidadeId, externalId })
    return { success: true, data: { created: false, duplicate: true, externalId, funcionalidadeId } }
  }

  // (5) Eventos SOMENTE no INSERT real (padrão GF12; taskId=externalId).
  const databaseTaskId = insertId || null
  const batchIdRaw = pick(ctx, params, 'batchId')
  const batchId = batchIdRaw === undefined || batchIdRaw === null || batchIdRaw === '' ? null : String(batchIdRaw)
  const correlationId = String(pick(ctx, params, 'correlationId') ?? ctx.correlationId ?? ctx.executionId ?? externalId)
  const causationId = String(pick(ctx, params, 'causationId') ?? ctx.causationId ?? ctx.executionId ?? correlationId)
  const createdEvent = createQueueMessage({
    type: 'TASK_CREATED', taskId: externalId,
    executionId: `syncfix-${funcionalidadeId}`,
    correlationId, causationId,
    payload: {
      databaseTaskId, funcionalidadeId, baseSha: baseSha || null,
      ...(batchId !== null ? { batchId } : {}),
      actor: 'motor-v3-feature-sync-conflict', falhaClasse: 'conflito_sync',
    },
  })
  await insertOutboxMessage(pool as unknown as OutboxTarget, createdEvent, 'motor.commands')
  const resumeEvent = createQueueMessage({
    type: 'TASK_RESUME_REQUESTED', taskId: externalId,
    executionId: `syncfix-resume-${funcionalidadeId}`,
    correlationId, causationId: createdEvent.messageId,
    payload: { databaseTaskId, funcionalidadeId, baseSha: baseSha || null, resumedBy: 'motor-v3-feature-sync-conflict' },
  })
  await insertOutboxMessage(pool as unknown as OutboxTarget, resumeEvent, 'motor.commands')

  logger?.info?.('gf14_feature_primitive:feature_create_fix_task sync', { funcionalidadeId, externalId, databaseTaskId, baseSha })
  return { success: true, data: { created: true, externalId, databaseTaskId, funcionalidadeId, origin: 'sync_conflict' } }
}

/**
 * GF15 (§8.2 em catálogo, task-p2-1174, subtarefa 1) — ramo de origem
 * `feature_deploy_failed_code` do `feature_create_fix_task`. Mesma mecânica da
 * GF14 aplicada ao autofix de deploy por código: o diagnóstico do lote entra no
 * briefing canônico da GF12 (`buildFeatureFixBriefing` — fix-forward §8.2.4 e
 * re-autorização humana §8.2.5 nas instruções) e a tarefa criada herda a
 * linhagem da funcionalidade (GF6) para corrigir na `feat/<slug>`.
 * Executado DENTRO do try/catch do handler: qualquer erro de SQL vira falha
 * estruturada (invariante de falha do gate do executor).
 *
 * Ordem canônica (espelhando `runFeatureSyncFixTask`):
 * 1. Portão "máximo 1 tarefa deployfix ABERTA por funcionalidade" ANTES de
 *    qualquer escrita — `CLAUSULA_SQL_TAREFA_ABERTA` + LIKE `deployfix-%`
 *    (família §8.2; `syncfix-` nunca trava o deployfix, nem o inverso);
 *    existente → `{created:false, skipped:'open_fix_task_exists',
 *    existingTaskId, existingExternalId}` com zero INSERT e zero outbox.
 * 2. Classe não-`codigo` → skip estruturado `classe_infraestrutura` (paridade
 *    GF12/GF13: infraestrutura é decisão humana, nunca gera tarefa).
 * 3. `batchId` obrigatório → falha estruturada se ausente; external_id
 *    canônico `deployfix-<batchId>` (`externalIdTarefaCorrecaoDeploy`).
 * 4. `projeto_id`: params/metadata → fallback `projetos_captados` pelo slug da
 *    funcionalidade (mesmo join do ramo sync); sem projeto → skip
 *    `sem_projeto_id` (zero INSERT, zero outbox).
 * 5. Briefing `buildFeatureFixBriefing` com diagnóstico do envelope
 *    (`diagnostico`/`reason`), `slug`/`base_branch` do banco e merge commit M
 *    (params → fallback facts do lote).
 * 6. INSERT `WHERE NOT EXISTS` por external_id (reentrega do MESMO batch →
 *    `duplicate:true`, zero efeito).
 * 7. TASK_CREATED + TASK_RESUME_REQUESTED no outbox SOMENTE no INSERT real,
 *    com executionId `deployfix-<batchId>`/`deployfix-resume-<batchId>` e actor
 *    `motor-v3-deploy-failure` — dedup de logical key do outbox preservado com
 *    a chamada direta da GF12/GF13.
 */
async function runFeatureDeployFixTask(
  ctx: ContextWithExtras,
  params: Record<string, any> | undefined,
  pool: FeatureQueryable,
  logger: FeaturePrimitiveLogger | undefined,
  funcionalidadeId: number,
): Promise<FeaturePrimitiveResult> {
  // (1) Portão "máximo 1 aberta" ANTES de qualquer escrita (família deployfix).
  const openRows = rowsOf(await pool.query(
    `SELECT t.id,t.external_id FROM tarefas t
       LEFT JOIN task_runtime_facts f ON f.tarefa_id=t.id
      WHERE t.funcionalidade_id=? AND t.external_id LIKE ?
        AND ${CLAUSULA_SQL_TAREFA_ABERTA}
      ORDER BY t.id LIMIT 1`,
    [funcionalidadeId, `${PREFIXO_EXTERNAL_ID_DEPLOY_FIX}%`],
  ))
  if (openRows.length > 0) {
    const existingExternalId = String(openRows[0]?.external_id ?? '').trim() || null
    const existingTaskId = positiveIdOf(openRows[0]?.id) ?? existingExternalId
    logger?.info?.('gf15_feature_primitive:feature_create_fix_task deploy dedup', {
      funcionalidadeId, skipped: 'open_fix_task_exists', existingTaskId, existingExternalId,
    })
    return {
      success: true,
      data: { created: false, skipped: 'open_fix_task_exists', existingTaskId, existingExternalId, funcionalidadeId },
    }
  }

  // (2) Classe da causa — infraestrutura nunca gera tarefa (paridade GF12/GF13;
  // o bloqueio/alerta canônicos ficam com as demais reações do catálogo).
  const classe = String(pick(ctx, params, 'classe') ?? 'codigo')
  if (classe !== 'codigo') {
    const batchIdInfra = String(pick(ctx, params, 'batchId') ?? '').trim()
    logger?.info?.('gf15_feature_primitive:feature_create_fix_task', { funcionalidadeId, classe, skipped: 'classe_infraestrutura' })
    return {
      success: true,
      data: {
        created: false, skipped: 'classe_infraestrutura', funcionalidadeId,
        ...(batchIdInfra ? { externalId: externalIdTarefaCorrecaoDeploy(batchIdInfra) } : {}),
      },
    }
  }

  // (3) batchId obrigatório — external_id canônico `deployfix-<batchId>`.
  const batchIdRaw = pick(ctx, params, 'batchId')
  const batchId = batchIdRaw === undefined || batchIdRaw === null || batchIdRaw === '' ? null : String(batchIdRaw)
  if (!batchId) return failure('feature_create_fix_task: parâmetro "batchId" é obrigatório (external_id canônico deployfix-<batchId>)')
  const externalId = externalIdTarefaCorrecaoDeploy(batchId)

  // (4) projeto_id — params/metadata → fallback por slug (mesmo join do ramo
  // sync; tarefas.projeto_id NOT NULL; sem projeto legível, skip estruturado —
  // bloqueio/alerta canônicos permanecem para decisão humana).
  let projetoId = positiveIdOf(pick(ctx, params, 'projetoId', 'projectId'))
  if (!projetoId) {
    const pcRows = rowsOf(await pool.query(
      `SELECT pc.id FROM funcionalidades f JOIN projetos_captados pc ON pc.slug=f.project_slug WHERE f.id=?`,
      [funcionalidadeId],
    ))
    projetoId = positiveIdOf(pcRows[0]?.id)
  }
  if (!projetoId) {
    logger?.warn?.('gf15_feature_primitive:feature_create_fix_task sem projeto_id', { funcionalidadeId, batchId })
    return { success: true, data: { created: false, skipped: 'sem_projeto_id', funcionalidadeId, externalId } }
  }

  // (5) Briefing canônico GF12: diagnóstico do envelope, slug/base do banco e
  // merge commit M (params → fallback facts do lote — mesma evidência GF11).
  const diagnostico = String(pick(ctx, params, 'diagnostico', 'reason') ?? 'Falha no deploy')
  const fnRows = rowsOf(await pool.query(`SELECT slug,base_branch FROM funcionalidades WHERE id=?`, [funcionalidadeId]))
  const slug = String(fnRows[0]?.slug ?? '').trim() || `#${funcionalidadeId}`
  const baseBranch = String(fnRows[0]?.base_branch ?? '').trim()
  let mergeCommitSha = String(pick(ctx, params, 'mergeCommitSha') ?? '').trim() || null
  if (!mergeCommitSha) {
    const factRows = rowsOf(await pool.query(
      `SELECT f.merge_commit_sha FROM task_runtime_facts f
         INNER JOIN deploy_requests dr ON dr.tarefa_id = f.tarefa_id
        WHERE dr.batch_id=? AND f.merge_commit_sha IS NOT NULL
        ORDER BY dr.id LIMIT 1`, [batchId]))
    mergeCommitSha = String(factRows[0]?.merge_commit_sha ?? '').trim() || null
  }
  const briefing = buildFeatureFixBriefing({ funcionalidadeId, slug, baseBranch, batchId, diagnostico, mergeCommitSha })

  // (6) INSERT idempotente por external_id — mesma forma SQL da GF12.
  // Sem coluna `status` (inexistente em `tarefas`; status é derivado).
  // intake automático da autofix (deployfix-): nasce NÃO pausada (paused_at NULL)
  // e auto_start=1 — o TASK_RESUME_REQUESTED publicado junto é o disparo canônico
  // da análise; nascendo pausada, o resume era rejeitado (task_paused) e a tarefa
  // de correção morria em silêncio (incidente 1247, 2026-12-09).
  const insertResult = await pool.query(
    `INSERT INTO tarefas (external_id,projeto_id,titulo,descricao,tipo,funcionalidade_id,auto_start,paused_at,created_at,updated_at)
     SELECT ?,?,?,?, 'desenvolvimento',?,1,NULL,NOW(),NOW()
       WHERE NOT EXISTS (SELECT 1 FROM tarefas existing WHERE existing.external_id=?)`,
    [externalId, projetoId, briefing.titulo, briefing.descricao, funcionalidadeId, externalId],
  )
  const { affectedRows, insertId } = headerOf(insertResult)
  if (affectedRows === 0) {
    // Reentrega do MESMO batch: tarefa já inserida; nenhum evento adicional.
    logger?.info?.('gf15_feature_primitive:feature_create_fix_task external_id dedup', { funcionalidadeId, batchId, externalId })
    return { success: true, data: { created: false, duplicate: true, externalId, funcionalidadeId } }
  }

  // (7) Eventos SOMENTE no INSERT real — shape idêntico à chamada direta da
  // GF12 (taskId=externalId, executionIds `deployfix-*`): dedup de logical key
  // do outbox preservado entre chamada direta e reação do catálogo.
  const databaseTaskId = insertId || null
  const correlationId = String(pick(ctx, params, 'correlationId') ?? ctx.correlationId ?? ctx.executionId ?? externalId)
  const causationId = String(pick(ctx, params, 'causationId') ?? ctx.causationId ?? ctx.executionId ?? correlationId)
  const createdEvent = createQueueMessage({
    type: 'TASK_CREATED', taskId: externalId,
    executionId: `deployfix-${batchId}`,
    correlationId, causationId,
    payload: { databaseTaskId, funcionalidadeId, batchId, actor: 'motor-v3-deploy-failure', falhaClasse: 'codigo' },
  })
  await insertOutboxMessage(pool as unknown as OutboxTarget, createdEvent, 'motor.commands')
  const resumeEvent = createQueueMessage({
    type: 'TASK_RESUME_REQUESTED', taskId: externalId,
    executionId: `deployfix-resume-${batchId}`,
    correlationId, causationId: createdEvent.messageId,
    payload: { databaseTaskId, funcionalidadeId, batchId, resumedBy: 'motor-v3-deploy-failure' },
  })
  await insertOutboxMessage(pool as unknown as OutboxTarget, resumeEvent, 'motor.commands')

  logger?.info?.('gf15_feature_primitive:feature_create_fix_task deploy', { funcionalidadeId, batchId, externalId, databaseTaskId })
  return { success: true, data: { created: true, externalId, databaseTaskId, funcionalidadeId, batchId, origin: 'deploy_failure_code' } }
}

/**
 * Fábrica das 4 primitivas de feature com dependências injetadas.
 * A instância padrão exportada resolve pool/logger do contexto em tempo de
 * execução (wiring da GF13 injeta via `context.pool` / `context.logger`).
 */
export function createFeaturePrimitives(deps: FeaturePrimitiveDeps = {}) {
  /* ──────────────────────────────────────────────────────────────────────
   * feature_revoke_authorization — §8.2 item 2 / §8.3 (occurrence 1 das
   * falhas de deploy). Só a flag `deploy_autorizado`; reentrega → 0 rows.
   * ────────────────────────────────────────────────────────────────────── */
  const featureRevokeAuthorization: PrimitiveDefinition = {
    code: 'feature_revoke_authorization',
    name: 'Revogar autorização de deploy da funcionalidade',
    domain: 'db',
    handler: async (context, params): Promise<FeaturePrimitiveResult> => {
      try {
        const ctx = context as ContextWithExtras
        const logger = resolveLogger(ctx, deps)
        const funcionalidadeId = positiveIdOf(pick(ctx, params, 'funcionalidadeId'))
        if (!funcionalidadeId) return failure('feature_revoke_authorization: parâmetro "funcionalidadeId" (positivo) é obrigatório')
        const pool = resolvePool(ctx, deps)
        if (!pool) return failure('feature_revoke_authorization: pool não disponível no contexto (injeção ausente)')

        // Espelho byte a byte da revogação condicionada da GF12: reentrega do
        // mesmo evento encontra a flag já desligada → 0 rows, nada mais tocado.
        const result = await pool.query(
          `UPDATE funcionalidades SET deploy_autorizado=0,updated_at=NOW() WHERE id=? AND deploy_autorizado=1`,
          [funcionalidadeId],
        )
        const { affectedRows } = headerOf(result)
        logger?.info?.('gf13_feature_primitive:feature_revoke_authorization', { funcionalidadeId, revoked: affectedRows > 0, affectedRows })
        return {
          success: true,
          data: { funcionalidadeId, affectedRows, revoked: affectedRows > 0, alreadyRevoked: affectedRows === 0 },
        }
      } catch (error) {
        return failure(`feature_revoke_authorization: ${(error as Error)?.message ?? String(error)}`)
      }
    },
  }

  /* ──────────────────────────────────────────────────────────────────────
   * feature_create_fix_task — três origens, uma primitiva.
   * Fronteiras §8.1 × §8.2 (GF14, task-p2-1173, subtarefa 2; GF15,
   * task-p2-1174, subtarefa 1):
   * - §8.2 chamada direta (falha de deploy do bloco, classe código —
   *   GF12/GF13): origem SEM `eventCode`. `batchId` é obrigatório SOMENTE
   *   aqui; external_id `deployfix-<batchId>`; briefing GF12; caminho
   *   inalterado byte a byte abaixo.
   * - §8.1 (conflito da varredura base→feat — GF14): origem com
   *   `eventCode='feature_sync_conflict'` no contexto/metadata (injetado pelo
   *   emitter `feature-event-emitter.ts`). Ramo próprio ANTES das validações
   *   §8.2: portão "máximo 1 syncfix aberta por funcionalidade", external_id
   *   `syncfix-<func>-<baseSha>`, briefing de conflito (arquivos, lados,
   *   SHAs), batchId opcional. Ver `runFeatureSyncFixTask`.
   * - §8.2 em catálogo (autofix de deploy por código — GF15): origem com
   *   `eventCode='feature_deploy_failed_code'`. Ramo próprio antes das
   *   validações do caminho default, espelhando a mecânica GF14: portão
   *   "máximo 1 deployfix aberta por funcionalidade" (syncfix nunca colide),
   *   classe não-código → skip, batchId obrigatório, projeto_id com fallback
   *   por slug, briefing canônico GF12 e external_id `deployfix-<batchId>`.
   *   Ver `runFeatureDeployFixTask`.
   * Compartilham apenas o envelope: idempotência por external_id e
   * TASK_CREATED + TASK_RESUME_REQUESTED no outbox SOMENTE no INSERT real.
   * ────────────────────────────────────────────────────────────────────── */
  const featureCreateFixTask: PrimitiveDefinition = {
    code: 'feature_create_fix_task',
    name: 'Criar tarefa de correção da funcionalidade',
    domain: 'db',
    handler: async (context, params): Promise<FeaturePrimitiveResult> => {
      try {
        const ctx = context as ContextWithExtras
        const logger = resolveLogger(ctx, deps)
        const funcionalidadeId = positiveIdOf(pick(ctx, params, 'funcionalidadeId'))
        if (!funcionalidadeId) return failure('feature_create_fix_task: parâmetro "funcionalidadeId" (positivo) é obrigatório')

        // Ramificação por origem (§8.1 sync / §8.2 deploy em catálogo) ANTES
        // das validações do deployfix: o emitter injeta metadata.eventCode; sem
        // os códigos de ramo, o comportamento abaixo permanece byte a byte
        // (GF12/GF13).
        const eventCode = String(pick(ctx, params, 'eventCode') ?? '').trim()
        if (eventCode === 'feature_sync_conflict') {
          const syncPool = resolvePool(ctx, deps)
          if (!syncPool) return failure('feature_create_fix_task: pool não disponível no contexto (injeção ausente)')
          return await runFeatureSyncFixTask(ctx, params, syncPool, logger, funcionalidadeId)
        }
        // GF15 (§8.2 em catálogo, task-p2-1174): mesma mecânica da GF14 para o
        // autofix de deploy por código, com o diagnóstico do lote no briefing.
        if (eventCode === 'feature_deploy_failed_code') {
          const deployPool = resolvePool(ctx, deps)
          if (!deployPool) return failure('feature_create_fix_task: pool não disponível no contexto (injeção ausente)')
          return await runFeatureDeployFixTask(ctx, params, deployPool, logger, funcionalidadeId)
        }

        const batchIdRaw = pick(ctx, params, 'batchId')
        const batchId = batchIdRaw === undefined || batchIdRaw === null || batchIdRaw === '' ? null : String(batchIdRaw)
        if (!batchId) return failure('feature_create_fix_task: parâmetro "batchId" é obrigatório (external_id canônico deployfix-<batchId>)')
        const pool = resolvePool(ctx, deps)
        if (!pool) return failure('feature_create_fix_task: pool não disponível no contexto (injeção ausente)')

        // Semântica GF12: apenas a classe 'codigo' gera tarefa; infraestrutura
        // é decisão humana (alerta + bloqueio), nunca tarefa automática.
        const classe = String(pick(ctx, params, 'classe') ?? 'codigo')
        if (classe !== 'codigo') {
          logger?.info?.('gf13_feature_primitive:feature_create_fix_task', { funcionalidadeId, batchId, skipped: 'classe_infraestrutura' })
          return { success: true, data: { created: false, skipped: 'classe_infraestrutura', externalId: externalIdTarefaCorrecaoDeploy(batchId) } }
        }

        const projetoId = positiveIdOf(pick(ctx, params, 'projetoId', 'projectId'))
        const externalId = externalIdTarefaCorrecaoDeploy(batchId)
        if (!projetoId) {
          // Espelho GF12: sem projeto legível o bloqueio/alerta canônicos
          // permanecem; a ausência da tarefa fica explícita para decisão humana.
          logger?.warn?.('gf13_feature_primitive:feature_create_fix_task sem projeto_id', { funcionalidadeId, batchId })
          return { success: true, data: { created: false, skipped: 'sem_projeto_id', externalId } }
        }

        const diagnostico = String(pick(ctx, params, 'diagnostico', 'reason') ?? 'Falha no deploy')
        const fnRows = rowsOf(await pool.query(`SELECT slug,base_branch FROM funcionalidades WHERE id=?`, [funcionalidadeId]))
        const slug = String(fnRows[0]?.slug ?? '').trim() || `#${funcionalidadeId}`
        const baseBranch = String(fnRows[0]?.base_branch ?? '').trim()

        // Merge commit M: mesma evidência do encerramento GF11 (facts do
        // promote; fallback ao mergeCommitSha informado pelo emissor).
        let mergeCommitSha = String(pick(ctx, params, 'mergeCommitSha') ?? '').trim() || null
        if (!mergeCommitSha) {
          const factRows = rowsOf(await pool.query(
            `SELECT f.merge_commit_sha FROM task_runtime_facts f
               INNER JOIN deploy_requests dr ON dr.tarefa_id = f.tarefa_id
              WHERE dr.batch_id=? AND f.merge_commit_sha IS NOT NULL
              ORDER BY dr.id LIMIT 1`, [batchId]))
          mergeCommitSha = String(factRows[0]?.merge_commit_sha ?? '').trim() || null
        }

        const briefing = buildFeatureFixBriefing({ funcionalidadeId, slug, baseBranch, batchId, diagnostico, mergeCommitSha })

        // INSERT idempotente por external_id — SQL canônico da GF12.
        // Sem coluna `status` (inexistente em `tarefas`; status é derivado).
        // intake automático da autofix (deployfix-): nasce NÃO pausada
        // (paused_at NULL) e auto_start=1; nascendo pausada, o resume publicado
        // junto era rejeitado (task_paused) e a correção morria em silêncio
        // (incidente 1247, 2026-12-09).
        const insertResult = await pool.query(
          `INSERT INTO tarefas (external_id,projeto_id,titulo,descricao,tipo,funcionalidade_id,auto_start,paused_at,created_at,updated_at)
           SELECT ?,?,?,?, 'desenvolvimento',?,1,NULL,NOW(),NOW()
             WHERE NOT EXISTS (SELECT 1 FROM tarefas existing WHERE existing.external_id=?)`,
          [externalId, projetoId, briefing.titulo, briefing.descricao, funcionalidadeId, externalId],
        )
        const { affectedRows, insertId } = headerOf(insertResult)
        if (affectedRows === 0) {
          // Reentrega: tarefa já existe; nenhum outbox/evento adicional.
          logger?.info?.('gf13_feature_primitive:feature_create_fix_task dedup', { funcionalidadeId, batchId, externalId })
          return { success: true, data: { created: false, duplicate: true, externalId } }
        }

        const databaseTaskId = insertId || null
        const correlationId = String(pick(ctx, params, 'correlationId') ?? ctx.correlationId ?? ctx.executionId ?? externalId)
        const causationId = String(pick(ctx, params, 'causationId') ?? ctx.causationId ?? ctx.executionId ?? correlationId)
        const createdEvent = createQueueMessage({
          type: 'TASK_CREATED', taskId: externalId,
          executionId: `deployfix-${batchId}`,
          correlationId, causationId,
          payload: { databaseTaskId, funcionalidadeId, batchId, actor: 'motor-v3-deploy-failure', falhaClasse: 'codigo' },
        })
        await insertOutboxMessage(pool as unknown as OutboxTarget, createdEvent, 'motor.commands')
        const resumeEvent = createQueueMessage({
          type: 'TASK_RESUME_REQUESTED', taskId: externalId,
          executionId: `deployfix-resume-${batchId}`,
          correlationId, causationId: createdEvent.messageId,
          payload: { databaseTaskId, funcionalidadeId, batchId, resumedBy: 'motor-v3-deploy-failure' },
        })
        await insertOutboxMessage(pool as unknown as OutboxTarget, resumeEvent, 'motor.commands')

        logger?.info?.('gf13_feature_primitive:feature_create_fix_task', { funcionalidadeId, batchId, externalId, databaseTaskId })
        return { success: true, data: { created: true, externalId, databaseTaskId, funcionalidadeId, batchId } }
      } catch (error) {
        return failure(`feature_create_fix_task: ${(error as Error)?.message ?? String(error)}`)
      }
    },
  }

  /* ──────────────────────────────────────────────────────────────────────
   * feature_block — §8.2 item 2 / §8.3 (deploy_failed_infra occ 2,
   * fix_exhausted occ 1). UM bloqueio da FUNCIONALIDADE (tarefa/subtarefa
   * NULL, migration 0115), dedup por block_command ativo não resolvido.
   * ────────────────────────────────────────────────────────────────────── */
  const featureBlock: PrimitiveDefinition = {
    code: 'feature_block',
    name: 'Bloquear a funcionalidade (bloqueios com funcionalidade_id)',
    domain: 'db',
    handler: async (context, params): Promise<FeaturePrimitiveResult> => {
      try {
        const ctx = context as ContextWithExtras
        const logger = resolveLogger(ctx, deps)
        const funcionalidadeId = positiveIdOf(pick(ctx, params, 'funcionalidadeId'))
        if (!funcionalidadeId) return failure('feature_block: parâmetro "funcionalidadeId" (positivo) é obrigatório')
        const pool = resolvePool(ctx, deps)
        if (!pool) return failure('feature_block: pool não disponível no contexto (injeção ausente)')

        const batchIdRaw = pick(ctx, params, 'batchId')
        const batchId = batchIdRaw === undefined || batchIdRaw === null || batchIdRaw === '' ? null : String(batchIdRaw)
        // block_command canônico: GF12 usa `motor-v3:deploy:<batchId>`; sem
        // lote (fix_exhausted) o vínculo estável é por funcionalidade.
        const blockCommand = String(pick(ctx, params, 'blockCommand')
          ?? (batchId ? `motor-v3:deploy:${batchId}` : `motor-v3:feature:${funcionalidadeId}`))
        const blockReason = String(pick(ctx, params, 'blockReason')
          ?? (batchId ? 'feature_deploy_failed_infra' : 'feature_fix_exhausted'))
        const excerpt = String(pick(ctx, params, 'excerpt', 'diagnostico')
          ?? `Bloqueio da funcionalidade ${funcionalidadeId} para decisão humana (§8.2/§8.3)`).slice(0, 500)

        // Dedup: reentrega do mesmo evento com bloqueio ainda ativo não
        // duplica — um único registro canônico por block_command resolvido=0.
        const activeRows = rowsOf(await pool.query(
          `SELECT id FROM bloqueios WHERE funcionalidade_id=? AND block_command=? AND resolved_at IS NULL ORDER BY id DESC LIMIT 1`,
          [funcionalidadeId, blockCommand],
        ))
        const existingBlockId = positiveIdOf(activeRows[0]?.id)
        if (existingBlockId) {
          logger?.info?.('gf13_feature_primitive:feature_block dedup', { funcionalidadeId, blockCommand, existingBlockId })
          return { success: true, data: { blocked: false, duplicate: true, existingBlockId, funcionalidadeId, blockCommand } }
        }

        // Espelho GF12: tarefa_id/subtarefa_id NULL — o bloqueio é da entidade.
        const insertResult = await pool.query(
          `INSERT INTO bloqueios (tarefa_id,subtarefa_id,funcionalidade_id,block_reason,block_command,block_excerpt,blocked_at)
           VALUES (NULL,NULL,?,?,?,?,NOW())`,
          [funcionalidadeId, blockReason, blockCommand, excerpt],
        )
        const { insertId } = headerOf(insertResult)
        logger?.info?.('gf13_feature_primitive:feature_block', { funcionalidadeId, blockId: insertId, blockReason, blockCommand })
        return { success: true, data: { blocked: true, blockId: insertId || null, funcionalidadeId, blockReason, blockCommand } }
      } catch (error) {
        return failure(`feature_block: ${(error as Error)?.message ?? String(error)}`)
      }
    },
  }

  /* ──────────────────────────────────────────────────────────────────────
   * chat_notify — §8.1/§8.2 (occurrence final de todas as reações §8.3).
   * Delega a `insertDeduplicatedChatMessage` com as âncoras existentes.
   * ────────────────────────────────────────────────────────────────────── */
  const chatNotify: PrimitiveDefinition = {
    code: 'chat_notify',
    name: 'Notificar no chat da tarefa com dedup por âncora',
    domain: 'db',
    handler: async (context, params): Promise<FeaturePrimitiveResult> => {
      try {
        const ctx = context as ContextWithExtras
        const logger = resolveLogger(ctx, deps)
        const pool = resolvePool(ctx, deps)
        if (!pool) return failure('chat_notify: pool não disponível no contexto (injeção ausente)')
        const texto = pick(ctx, params, 'mensagem', 'texto')
        if (typeof texto !== 'string' || !texto.trim()) return failure('chat_notify: parâmetro "mensagem" é obrigatório')

        const funcionalidadeId = positiveIdOf(pick(ctx, params, 'funcionalidadeId'))
        const batchIdRaw = pick(ctx, params, 'batchId')
        const batchId = batchIdRaw === undefined || batchIdRaw === null || batchIdRaw === '' ? null : String(batchIdRaw)
        const baseSha = String(pick(ctx, params, 'baseSha') ?? '').trim()

        // Âncora de dedup: explícita ou derivada das âncoras canônicas já
        // entregues (GF8 sync-conflict; GF12 deploy-failed).
        const markerParam = pick(ctx, params, 'marker')
        let marker = typeof markerParam === 'string' ? markerParam.trim() : ''
        if (!marker && funcionalidadeId && baseSha) marker = featureSyncConflictMarker(funcionalidadeId, baseSha)
        else if (!marker && funcionalidadeId && batchId) marker = markerAlertaFalhaDeployBloco(funcionalidadeId, batchId)
        if (!marker) return failure('chat_notify: âncora de dedup indisponível — informe "marker" ou "funcionalidadeId" + "baseSha"/"batchId"')

        // Alvos: lista explícita (alerta por tarefa membro, padrão GF12) ou o
        // contexto único da tarefa (databaseTaskId).
        const explicitIds = Array.isArray(params?.tarefaIds) ? params!.tarefaIds
          : Array.isArray(ctx.metadata?.tarefaIds) ? (ctx.metadata!.tarefaIds as unknown[])
          : []
        const targets = [...new Set(
          (explicitIds.length ? explicitIds : [pick(ctx, params, 'databaseTaskId', 'tarefaId')])
            .map(id => positiveIdOf(id))
            .filter((id): id is number => id !== null),
        )]
        if (targets.length === 0) return failure('chat_notify: nenhum databaseTaskId válido para notificar')

        const created: Array<{ databaseTaskId: number; messageId: number }> = []
        let deduplicated = 0
        for (const databaseTaskId of targets) {
          const inserted = await insertDeduplicatedChatMessage(pool as unknown as ChatAlertConnection, databaseTaskId, marker, texto)
          if (inserted) created.push({ databaseTaskId, messageId: inserted.id })
          else deduplicated += 1
        }
        logger?.info?.('gf13_feature_primitive:chat_notify', { marker, targets: targets.length, created: created.length, deduplicated })
        return { success: true, data: { marker, targets, created, deduplicated } }
      } catch (error) {
        return failure(`chat_notify: ${(error as Error)?.message ?? String(error)}`)
      }
    },
  }

  return { featureRevokeAuthorization, featureCreateFixTask, featureBlock, chatNotify }
}

// Instâncias canônicas registradas no índice (pool/logger resolvidos do contexto).
const defaultPrimitives = createFeaturePrimitives()
export const featureRevokeAuthorization = defaultPrimitives.featureRevokeAuthorization
export const featureCreateFixTask = defaultPrimitives.featureCreateFixTask
export const featureBlock = defaultPrimitives.featureBlock
export const chatNotify = defaultPrimitives.chatNotify

/** As 4 primitivas de feature na ordem das reações §8.3. */
export const FEATURE_PRIMITIVES: PrimitiveDefinition[] = [
  featureRevokeAuthorization,
  featureCreateFixTask,
  featureBlock,
  chatNotify,
]
