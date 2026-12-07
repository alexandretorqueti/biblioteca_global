// @vitest-environment node
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { describe, expect, it } from 'vitest'
import { loadFeatureContextData } from '../src/analysis/FeatureContextData.js'

/**
 * GF16 — loader do contexto da funcionalidade (unidade, pool fake).
 *
 * Regressão do incidente task-p2-1208 (bloqueio 3664, analysis_failed):
 * a query de irmãs selecionava `t.status`, coluna que NÃO existe em `tarefas`
 * (status de negócio é derivado — DerivedTaskStatusResolver). O SQL real
 * quebrava com `Unknown column 't.status' in 'field list'` para QUALQUER
 * tarefa com funcionalidade_id. A prova contra MySQL real está em
 * feature-context-data-mysql-regression.test.ts.
 */

interface CapturedQuery { sql: string; params: unknown[] }

function fakePool(responses: RowDataPacket[][]): { pool: Pool; captured: CapturedQuery[] } {
  const captured: CapturedQuery[] = []
  const queue = [...responses]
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

const featureRow = {
  nome: 'Revisão', slug: 'revisao', descricao: null, status: 'em_andamento',
  sync_state: 'ok', last_synced_base_sha: null, base_branch: 'base-desenvolvimento',
} as unknown as RowDataPacket

describe('loadFeatureContextData', () => {
  it('tarefa inexistente → null com UMA única query (lookup)', async () => {
    const { pool, captured } = fakePool([[]])
    expect(await loadFeatureContextData(pool, 'task-p2-9999')).toBeNull()
    expect(captured).toHaveLength(1)
  })

  it('tarefa sem funcionalidade_id → null sem queries adicionais (prompt inalterado)', async () => {
    const { pool, captured } = fakePool([[{ id: 1208, funcionalidade_id: null } as unknown as RowDataPacket]])
    expect(await loadFeatureContextData(pool, 'task-p2-1208')).toBeNull()
    expect(captured).toHaveLength(1)
  })

  it('funcionalidade órfã (linha não existe) → null', async () => {
    const { pool } = fakePool([
      [{ id: 1208, funcionalidade_id: 7 } as unknown as RowDataPacket],
      [],
    ])
    expect(await loadFeatureContextData(pool, 'task-p2-1208')).toBeNull()
  })

  it('query de irmãs NÃO referencia t.status (coluna inexistente em tarefas)', async () => {
    const { pool, captured } = fakePool([
      [{ id: 1208, funcionalidade_id: 1 } as unknown as RowDataPacket],
      [featureRow],
      [],
    ])
    await loadFeatureContextData(pool, 'task-p2-1208')
    expect(captured).toHaveLength(3)
    const sibling = captured[2]!
    expect(sibling.sql).toMatch(/FROM tarefas t/)
    expect(sibling.sql).not.toMatch(/\bt\.status\b/)
    expect(sibling.sql).toMatch(/t\.paused_at/)
    expect(sibling.sql).toMatch(/f\.terminal_status/)
    // Parâmetros: statuses finais primeiro, depois funcionalidadeId e id da própria tarefa.
    expect(sibling.params).toEqual(['verified', 'superseded', 'failed', 'cancelled', 1, 1208])
  })

  it('status aproximado das irmãs: terminal > pausada > progresso > desconhecido', async () => {
    const siblings = [
      { id: 2, external_id: 'task-p2-0002', titulo: 'Terminal', paused_at: null, terminal_status: 'completed', subtask_total: 0, subtask_final: 0 },
      { id: 3, external_id: 'task-p2-0003', titulo: 'Pausada', paused_at: new Date(), terminal_status: null, subtask_total: 1, subtask_final: 0 },
      { id: 4, external_id: 'task-p2-0004', titulo: 'Em andamento', paused_at: null, terminal_status: null, subtask_total: 2, subtask_final: 1 },
      { id: 5, external_id: 'task-p2-0005', titulo: 'Finalizadas', paused_at: null, terminal_status: null, subtask_total: 2, subtask_final: 2 },
      { id: 6, external_id: null, titulo: 'Sem fatos', paused_at: null, terminal_status: null, subtask_total: 0, subtask_final: 0 },
    ] as unknown as RowDataPacket[]
    const { pool } = fakePool([
      [{ id: 1208, funcionalidade_id: 1 } as unknown as RowDataPacket],
      [featureRow],
      siblings,
    ])
    const data = await loadFeatureContextData(pool, 'task-p2-1208')
    expect(data?.funcionalidadeId).toBe(1)
    expect(data?.feature.nome).toBe('Revisão')
    expect(data?.irmas).toEqual([
      { externalId: 'task-p2-0002', titulo: 'Terminal', status: 'completed' },
      { externalId: 'task-p2-0003', titulo: 'Pausada', status: 'pausada' },
      { externalId: 'task-p2-0004', titulo: 'Em andamento', status: 'em andamento (1/2 subtarefas finalizadas)' },
      { externalId: 'task-p2-0005', titulo: 'Finalizadas', status: 'subtarefas finalizadas (2/2)' },
      // Sem coluna `status` em tarefas, o fallback bruto não existe mais:
      // sem fatos e sem subtarefas o status aproximado é `desconhecido`.
      { externalId: '6', titulo: 'Sem fatos', status: 'desconhecido' },
    ])
  })
})
