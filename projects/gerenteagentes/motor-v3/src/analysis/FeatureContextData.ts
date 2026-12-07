/**
 * GF16 — loader do contexto da funcionalidade para o prompt do analista.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §6.1 e §9 GF16. Camada de I/O que alimenta o bloco puro de
 * `FeatureContextPrompt.ts` (sem lógica de apresentação aqui).
 *
 * Contrato de queries (máximo 3, mínimo 1):
 * 1. lookup do `funcionalidade_id` da tarefa por `external_id`/`id` — se NULL,
 *    NENHUMA query adicional é feita e o retorno é `null` (prompt inalterado);
 * 2. linha de `funcionalidades` (nome, slug, descricao, status, sync_state,
 *    last_synced_base_sha, base_branch);
 * 3. irmãs: tarefas do mesmo bloco excluindo a própria, com status aproximado
 *    projetado em SQL único via `task_runtime_facts.terminal_status`,
 *    `paused_at` e contagem de subtarefas finais (NÃO usa
 *    `DerivedTaskStatusResolver` por tarefa — evitaria N queries).
 */
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { FeaturePromptContext, FeatureSiblingTask } from './FeatureContextPrompt.js'

/** Dados carregados do bloco para composição/auditoria do prompt. */
export interface FeatureContextData {
  funcionalidadeId: number
  feature: FeaturePromptContext
  irmas: FeatureSiblingTask[]
}

/** Status de subtarefa considerados finais para a contagem aproximada. */
const FINAL_SUBTASK_STATUSES = ['verified', 'superseded', 'failed', 'cancelled'] as const

/**
 * Carrega o contexto da funcionalidade vinculada à tarefa.
 *
 * @returns dados do bloco + irmãs, ou `null` quando a tarefa não tem
 * funcionalidade (fluxo atual) ou a linha do bloco não existe.
 */
export async function loadFeatureContextData(pool: Pool, taskId: string): Promise<FeatureContextData | null> {
  const [taskRows] = await pool.query<RowDataPacket[]>(
    `SELECT t.id, t.funcionalidade_id
       FROM tarefas t
      WHERE t.external_id = ? OR CAST(t.id AS CHAR) = ?
      LIMIT 1`,
    [taskId, taskId],
  )
  const taskRow = taskRows[0]
  const funcionalidadeId = taskRow?.funcionalidade_id == null ? null : Number(taskRow.funcionalidade_id)
  // Sem funcionalidade: nenhuma query adicional, nenhum efeito no prompt.
  if (taskRow == null || funcionalidadeId == null || !Number.isInteger(funcionalidadeId) || funcionalidadeId <= 0) return null

  const [featureRows] = await pool.query<RowDataPacket[]>(
    `SELECT nome, slug, descricao, status, sync_state, last_synced_base_sha, base_branch
       FROM funcionalidades
      WHERE id = ?
      LIMIT 1`,
    [funcionalidadeId],
  )
  const featureRow = featureRows[0]
  if (!featureRow) return null

  const [siblingRows] = await pool.query<RowDataPacket[]>(
    `SELECT t.id, t.external_id, t.titulo, t.paused_at, f.terminal_status,
            (SELECT COUNT(*) FROM subtarefas s WHERE s.tarefa_id = t.id) AS subtask_total,
            (SELECT COUNT(*) FROM subtarefas s
              WHERE s.tarefa_id = t.id
                AND s.status IN (${FINAL_SUBTASK_STATUSES.map(() => '?').join(',')})) AS subtask_final
       FROM tarefas t
       LEFT JOIN task_runtime_facts f ON f.tarefa_id = t.id
      WHERE t.funcionalidade_id = ? AND t.id <> ?
      ORDER BY t.id ASC`,
    [...FINAL_SUBTASK_STATUSES, funcionalidadeId, Number(taskRow.id)],
  )

  const feature: FeaturePromptContext = {
    nome: String(featureRow.nome),
    slug: String(featureRow.slug),
    descricao: featureRow.descricao == null ? null : String(featureRow.descricao),
    status: String(featureRow.status),
    syncState: String(featureRow.sync_state),
    lastSyncedBaseSha: featureRow.last_synced_base_sha == null ? null : String(featureRow.last_synced_base_sha),
    baseBranch: String(featureRow.base_branch),
  }
  const irmas: FeatureSiblingTask[] = siblingRows.map(row => ({
    externalId: String(row.external_id ?? row.id),
    titulo: String(row.titulo ?? ''),
    status: approximateSiblingStatus(row),
  }))
  return { funcionalidadeId, feature, irmas }
}

/**
 * Status aproximado da irmã em SQL único (substituto barato do
 * `DerivedTaskStatusResolver` por tarefa):
 * 1. `task_runtime_facts.terminal_status` vence (completed/cancelled/failed);
 * 2. `paused_at` → pausada;
 * 3. contagem de subtarefas finais vs. total → progresso aproximado;
 * 4. fallback: `desconhecido`.
 *
 * ATENÇÃO: `tarefas` NÃO tem coluna `status` (o status de negócio é derivado —
 * ver `DerivedTaskStatusResolver`). Selecionar `t.status` aqui causa
 * `ER_BAD_FIELD_ERROR: Unknown column 't.status' in 'field list'` e derruba a
 * análise de QUALQUER tarefa com `funcionalidade_id` (incidente task-p2-1208,
 * bloqueio 3664). Regressão: test/feature-context-data-mysql-regression.test.ts.
 */
function approximateSiblingStatus(row: RowDataPacket): string {
  const terminal = row.terminal_status == null ? null : String(row.terminal_status).trim()
  if (terminal !== null && terminal !== '') return terminal
  if (row.paused_at != null) return 'pausada'
  const total = Number(row.subtask_total ?? 0)
  const final = Number(row.subtask_final ?? 0)
  if (total > 0 && final >= total) return `subtarefas finalizadas (${final}/${total})`
  if (total > 0) return `em andamento (${final}/${total} subtarefas finalizadas)`
  return 'desconhecido'
}
