// ---------------------------------------------------------------------------
// reviewFlags — gate global da revisão de subtarefas pelo analista
// (T6/ST5 — docs/REVISAO-ANALISTA-SUBTAREFAS.md D3/§7).
//
// `isSubtaskReviewEnabled(db)` resolve `MOTOR_SUBTASK_REVIEW_ENABLED` em
// `motor_configuracoes` pelo MESMO contrato dos pontos H1–H5 de governance
// (`createGovernanceFlagResolver`, `src/governance/RolloutPolicy.ts`):
// - leitura sem cache (permite rollback/ligar sem restart do Motor);
// - `true` apenas com valor habilitado (`1`/`true`/`on`/`yes`/`sim`, a
//   semântica canônica do resolver);
// - flag ausente, valor ilegível ou erro de leitura → `false` (fail-safe:
//   nunca se abre revisão de confiança com o gate indecifrável).
//
// Deliberadamente NÃO há call-site de produção aqui: a T6 entrega o módulo e
// este helper; o wiring do pipeline (T7/T8) consulta o gate antes de abrir
// sessão revisora. O deploy da T6 isolada não muda comportamento algum.
// ---------------------------------------------------------------------------

import type { Pool } from 'mysql2/promise'
import { createGovernanceFlagResolver } from '../governance/RolloutPolicy.js'

/** Chave da flag global da revisão (D3; seed no catálogo §6 pela T9). */
export const REVIEW_ENABLED_FLAG_KEY = 'MOTOR_SUBTASK_REVIEW_ENABLED'

/**
 * Porta mínima de leitura para o resolver de flags — compatível tanto com o
 * `Pool` do mysql2 quanto com a porta `ReviewDb` do runner (e com pools fake
 * de teste, que devolvem o par mysql2 `[rows, fields]`).
 */
export interface ReviewFlagReader {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>
}

/**
 * Resolve o gate global `MOTOR_SUBTASK_REVIEW_ENABLED` com a semântica de
 * `createGovernanceFlagResolver` (H1–H5): true somente com flag habilitada;
 * ausência/valor ilegível/erro de query = `false` (o resolver converte erro
 * em `false` e loga warning — nunca propaga falha de leitura para cima).
 */
export async function isSubtaskReviewEnabled(db: ReviewFlagReader | Pool): Promise<boolean> {
  const resolveFlag = createGovernanceFlagResolver(db as unknown as Pool)
  return resolveFlag(REVIEW_ENABLED_FLAG_KEY)
}
