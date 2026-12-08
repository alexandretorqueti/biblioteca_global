// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'
import type { Pool, RowDataPacket } from 'mysql2/promise'

/**
 * Regressão do incidente task-p2-1238 (bloqueio 3680, subtarefa 1969):
 * `getExecutionContext` selecionava `t.agente_id AS analyst_agent_id`, coluna
 * que NÃO existe em `tarefas` (removida pela migration
 * 0003_ambiguous_true_believers.sql). Todo `SUBTASK_EXECUTION_REQUESTED`
 * morria em `ER_BAD_FIELD_ERROR: Unknown column 't.agente_id' in 'field list'`
 * após 3 tentativas → `subtask_terminal_failure` (mesma classe dos incidentes
 * task-p2-984 `t.criterios_aceite` e task-p2-1208 `t.status`).
 *
 * O agente analista do projeto vem de `projetos_captados.agente_id` (JOIN
 * `agentes a`), a MESMA fonte do `agentId` do contexto — nunca de coluna
 * própria em `tarefas`.
 */

interface CapturedQuery { sql: string; params: unknown[] }

function fakePool(response: RowDataPacket[][]): { pool: Pool; captured: CapturedQuery[] } {
  const captured: CapturedQuery[] = []
  const queue = [...response]
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      captured.push({ sql, params })
      const rows = queue.shift()
      if (rows == null) throw new Error(`query inesperada além do roteiro: ${sql}`)
      return [rows, undefined]
    },
  } as unknown as Pool
  return { pool, captured }
}

const executionRow = {
  database_task_id: 1238,
  project_id: 2,
  external_id: 'task-p2-1238',
  task_title: 'Tarefa',
  task_description: null,
  subtask_id: 1969,
  seq: 1,
  subtask_title: 'Subtarefa',
  scope: 'motor-v3',
  acceptance_criteria: null,
  deliverables: null,
  completion_kind: 'code_change',
  generation: 1,
  project_slug: 'gerenteagentes',
  project_layout: 'monorepo',
  repo_path: '/repo',
  repo_path_host: '/repo',
  git_remote: null,
  branch_trabalho: 'base-desenvolvimento',
  funcionalidade_id: null,
  funcionalidade_slug: null,
  build_command: 'npm run build',
  unit_test_command: 'npm test',
  agent_id: 'gerenteagentes',
  analyst_agent_id: 'gerenteagentes',
  workspace_path: null,
  workspace_branch: null,
  workspace_base_commit: null,
} as unknown as RowDataPacket

describe('MySqlDevelopmentExecutionRepository.getExecutionContext — colunas reais de tarefas', () => {
  it('query NÃO referencia t.agente_id (coluna inexistente; migration 0003)', async () => {
    const { pool, captured } = fakePool([[executionRow]])
    const repository = new MySqlDevelopmentExecutionRepository(pool)

    const context = await repository.getExecutionContext('task-p2-1238', 1969, 'running')

    expect(captured).toHaveLength(1)
    expect(captured[0]!.sql).not.toMatch(/t\.agente_id/)
    expect(captured[0]!.sql).not.toMatch(/tarefas\.agente_id/)
    // O analyst_agent_id é projetado a partir do JOIN `agentes a` (agente do
    // projeto), nunca de coluna própria de tarefas.
    expect(captured[0]!.sql).toMatch(/analyst_agent_id/)
    expect(context?.analystAgentId).toBe('gerenteagentes')
    expect(context?.agentId).toBe('gerenteagentes')
  })

  it('sem agente no projeto → analystAgentId null (fallback do wiring: motor-review)', async () => {
    const { pool } = fakePool([[{ ...executionRow, agent_id: null, analyst_agent_id: null } as unknown as RowDataPacket]])
    const repository = new MySqlDevelopmentExecutionRepository(pool)

    const context = await repository.getExecutionContext('task-p2-1238', 1969, 'running')

    expect(context?.analystAgentId).toBeNull()
    expect(context?.agentId).toBe('')
  })

  it('subtarefa fora do status esperado → null (contrato preservado)', async () => {
    const { pool } = fakePool([[]])
    const repository = new MySqlDevelopmentExecutionRepository(pool)

    await expect(repository.getExecutionContext('task-p2-1238', 1969, 'running')).resolves.toBeNull()
  })
})
