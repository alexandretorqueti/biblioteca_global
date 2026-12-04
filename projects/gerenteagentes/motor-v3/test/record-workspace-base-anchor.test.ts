// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { MySqlDevelopmentExecutionRepository } from '../src/execution/DevelopmentExecutionRepository.js'

/**
 * b3649: o reuso de worktree (attempt 2+ depois de requeue) fazia `prepare`
 * devolver o HEAD atual da branch da entrega como baseCommit, e recordWorkspace
 * sobrescrevia `workspace_base_commit` — excluindo os commits anteriores da
 * faixa base..tip e reproduzindo o conflito modify/delete do b3633 no
 * cherry-pick da verificação. A base do primeiro registro é o marco da faixa e
 * nunca pode ser avançada por um reuso.
 */
describe('MySqlDevelopmentExecutionRepository.recordWorkspace — âncora de base (b3649)', () => {
  it('grava a base com COALESCE para não sobrescrever o primeiro valor no reuso', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params: params ?? [] })
        return [{ affectedRows: 1 }, []]
      }),
    } as never
    const repository = new MySqlDevelopmentExecutionRepository(pool)

    await repository.recordWorkspace(1794, '/w/1794/a1', 'motor-v3-work/subtask-x-1794-a1', '4d1dd0ed3313f8b9d9836924803dc66f0286d4a9')
    await repository.recordWorkspace(1794, '/w/1794/a1', 'motor-v3-work/subtask-x-1794-a1', '3c2430880191fd240434c8dfb9d955852c6d72e1')

    expect(queries).toHaveLength(2)
    for (const entry of queries) {
      expect(entry.sql).toMatch(/UPDATE subtarefas/i)
      expect(entry.sql).toMatch(/workspace_base_commit = COALESCE\(workspace_base_commit, \?\)/)
      expect(entry.sql).toMatch(/WHERE id = \? AND status = 'running'/)
    }
    // O parâmetro continua sendo enviado (primeiro registro grava; reuso é
    // ignorado pelo COALESCE no SQL — sem leitura extra nem race).
    expect(queries[0]?.params).toEqual(['/w/1794/a1', 'motor-v3-work/subtask-x-1794-a1', '4d1dd0ed3313f8b9d9836924803dc66f0286d4a9', 1794])
    expect(queries[1]?.params).toEqual(['/w/1794/a1', 'motor-v3-work/subtask-x-1794-a1', '3c2430880191fd240434c8dfb9d955852c6d72e1', 1794])
  })
})
