/**
 * GF14 (task-p2-1173, subtarefa 4) — §8.1.5: emissor de `feature_fix_exhausted`
 * quando o worker de uma TAREFA DE CORREÇÃO da funcionalidade esgota o orçamento
 * de tentativas (`worker_exhausted`).
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §8.1 item 5 e §8.3 (seed 0117 — reações `feature_block` → `chat_notify`, gate
 * `MOTOR_FEATURES_ENABLED` dentro do emissor).
 *
 * Contrato (decidido pela análise, confirmado pelo aceite):
 * 1. **Fábrica de hook injetável** (`createFeatureFixExhaustedHook`): o
 *    `WorkerLauncher` conhece apenas a assinatura `(input) => Promise<unknown>`;
 *    a implementação real (pool/emit fakeáveis) vive AQUI e é injetada no
 *    launcher pelo `start.ts`. Sem injeção, o launcher nunca chama nada
 *    (default no-op — comportamento byte a byte com o atual).
 * 2. **Gate barato antes de qualquer I/O**: `isTarefaCorrecaoExternalId`
 *    (módulo puro da seq 1, `sync-fix-task.ts`) sobre `context.taskId` — tarefa
 *    comum não dispara NEM a query de checagem.
 * 3. **Checagem canônica**: `SELECT funcionalidade_id, external_id FROM tarefas
 *    WHERE external_id = ?` — só prossegue com `funcionalidade_id NOT NULL` e
 *    external_id canônico de correção. Zero efeito em tarefa comum, tarefa
 *    inexistente ou tarefa sem funcionalidade.
 * 4. **Emissão governada**: `emitFeatureEvent({ eventCode:
 *    'feature_fix_exhausted', ... })` — o gate de flag `MOTOR_FEATURES_ENABLED`,
 *    o bloqueio da funcionalidade (`motor-v3:feature:<id>` /
 *    `feature_fix_exhausted`) e o alerta ancorado
 *    (`featureFixExhaustedMarker`) já são semeados (0117) e executados pelo
 *    envelope GF13; este módulo NÃO implementa efeito próprio.
 * 5. **batchId derivado do external_id**: `deployfix-<batchId>` → batchId;
 *    `syncfix-*` → null (o evento não veio de lote).
 *
 * Nunca lança: falha de query propaga como exceção para o hook do launcher,
 * que a converte no eco `feature_fix_exhausted_hook_failed` sem alterar o
 * resultado de falha do worker. `emitFeatureEvent` por contrato nunca lança.
 */

import type { Pool } from 'mysql2/promise'
import type { PrimitiveContext } from '../primitives/types.js'
import {
  emitFeatureEvent,
  type FeatureEventDeps,
  type FeatureEventEmissionResult,
  type FeatureEventQueryable,
} from './feature-event-emitter.js'
import { isTarefaCorrecaoExternalId, PREFIXO_EXTERNAL_ID_DEPLOY_FIX } from './sync-fix-task.js'

/** Entrada do hook §8.1.5: contexto da execução esgotada + diagnóstico canônico. */
export interface FeatureFixExhaustedHookInput {
  /** Contexto da execução do worker (taskId = external_id da tarefa). */
  context: PrimitiveContext
  /** Mensagem terminal do worker (`errorMessage` do esgotamento) → diagnóstico do evento. */
  errorMessage: string
}

/** Motivos de não-emitência estruturados (nenhum efeito colateral). */
export type FeatureFixExhaustedSkipReason =
  | 'not_fix_task'
  | 'task_not_found'
  | 'no_funcionalidade'

export type FeatureFixExhaustedHookResult =
  | { ran: false; skipped: FeatureFixExhaustedSkipReason }
  | { ran: true; emission: FeatureEventEmissionResult }

/** Assinatura do hook injetável no `WorkerLauncherConfig`. */
export type FeatureFixExhaustedHook = (
  input: FeatureFixExhaustedHookInput,
) => Promise<FeatureFixExhaustedHookResult | void> | FeatureFixExhaustedHookResult | void

export interface FeatureFixExhaustedHookDeps {
  /** Conexão SQL (Pool mysql2 real ou mock `FeatureEventQueryable` — padrão dos emissores GF13). */
  pool: FeatureEventQueryable | Pool
  /** Emissor do catálogo §8.3 (default: `emitFeatureEvent` — fake em teste). */
  emit?: typeof emitFeatureEvent
  /** Extras passados ao `deps` do emissor (flagResolver/loader/executor/logger). */
  emitter?: Pick<FeatureEventDeps, 'flagResolver' | 'loader' | 'executor' | 'logger'>
}

/**
 * Extrai linhas de um resultado de `pool.query` tolerante às duas formas do
 * mysql2 (`[rows, fields]`) e de mocks de teste (array de linhas direto).
 */
function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(result)) return []
  const first = result[0]
  // mysql2 devolve `[rows, fields]`; mocks podem devolver as linhas direto.
  if (Array.isArray(first)) return first as Array<Record<string, unknown>>
  return result as Array<Record<string, unknown>>
}

/**
 * Fábrica do hook real de §8.1.5 (injetada pelo start.ts com o pool do Motor).
 * Resolvers fakeáveis (`pool`, `emit`) para a suite nova sem MySQL.
 */
export function createFeatureFixExhaustedHook(
  deps: FeatureFixExhaustedHookDeps,
): FeatureFixExhaustedHook {
  const emit = deps.emit ?? emitFeatureEvent
  const pool = deps.pool as unknown as FeatureEventQueryable
  return async (input: FeatureFixExhaustedHookInput): Promise<FeatureFixExhaustedHookResult> => {
    const externalId = typeof input?.context?.taskId === 'string' ? input.context.taskId.trim() : ''

    // (2) Gate puro por prefixo — tarefa comum: zero query, zero efeito.
    if (!isTarefaCorrecaoExternalId(externalId)) {
      return { ran: false, skipped: 'not_fix_task' }
    }

    // (3) Checagem canônica (única query do caminho de não-emitência).
    const rows = rowsOf(await pool.query(
      'SELECT funcionalidade_id, external_id FROM tarefas WHERE external_id = ? LIMIT 1',
      [externalId],
    ))
    const row = rows[0]
    if (!row) return { ran: false, skipped: 'task_not_found' }

    const rowExternalId = typeof row.external_id === 'string' ? row.external_id : externalId
    if (!isTarefaCorrecaoExternalId(rowExternalId) || row.funcionalidade_id === null || row.funcionalidade_id === undefined) {
      return { ran: false, skipped: 'no_funcionalidade' }
    }
    const funcionalidadeId = Number(row.funcionalidade_id)

    // (5) batchId: extrair de `deployfix-<batchId>`; null para `syncfix-*`.
    const batchId = externalId.startsWith(PREFIXO_EXTERNAL_ID_DEPLOY_FIX)
      ? (externalId.slice(PREFIXO_EXTERNAL_ID_DEPLOY_FIX.length) || null)
      : null

    // (4) Emissão governada — flag §8.3, bloqueio e alerta vêm do catálogo (0117).
    // GF15: identidade do bloqueio é a FUNCIONALIDADE (§8.2.5, contrato §4
    // deste módulo: `motor-v3:feature:<id>` / `feature_fix_exhausted`). Sem os
    // overrides explícitos, um evento vindo de `deployfix-<batchId>` (batchId
    // presente) cairia no default do primitivo `feature_block`
    // (`motor-v3:deploy:<batchId>` / `feature_deploy_failed_infra`) e o dedup
    // colidiria com o bloqueio do lote em vez de registrar o bloqueio por
    // esgotamento. Syncfix (batchId null) é byte a byte o default já canônico.
    const emission = await emit({
      eventCode: 'feature_fix_exhausted',
      funcionalidadeId,
      batchId,
      blockReason: 'feature_fix_exhausted',
      blockCommand: `motor-v3:feature:${funcionalidadeId}`,
      taskId: externalId,
      databaseTaskId: input.context.databaseTaskId ?? null,
      diagnostico: input.errorMessage,
      deps: { pool, ...(deps.emitter ?? {}) },
    })
    return { ran: true, emission }
  }
}
