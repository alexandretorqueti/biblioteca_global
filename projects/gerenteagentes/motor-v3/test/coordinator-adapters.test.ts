import { describe, expect, it, vi } from 'vitest'
import { MySqlTaskCoordinatorRepository, WorkerAnalysisRunner } from '../src/coordinator/index.js'
import type { TaskSnapshot } from '../src/coordinator/index.js'

function task(): TaskSnapshot {
  return {
    taskId: 'task-1', title: 'Corrigir charset', description: 'Corrigir acentuação', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'biblioteca', repoPath: '/repo', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0,
  }
}

describe('coordinator adapters', () => {
  it('plano vira DRAFT em task_plan_reviews preservando a classificação — sem materializar subtarefas (task-p2-1400/2485)', async () => {
    // O branch `plan` do persistAnalysis não insere mais subtarefas nem eventos de
    // auditoria aqui (isso pertence à materialização pós-parecer); grava UMA linha
    // draft com o JSON canônico do outcome. Dispatch por SQL evita fragilidade de ordem.
    const calls: Array<[string, unknown[]]> = []
    const queryImpl = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, (params ?? []) as unknown[]])
      if (/FROM tarefas t/i.test(sql)) return [[{ id: 42, tipo: 'desenvolvimento' }], []]
      if (/INSERT INTO task_plan_reviews/i.test(sql)) return [{ insertId: 100 }, []]
      if (/SELECT .* FROM task_plan_reviews|FOR UPDATE/i.test(sql) && /task_plan_reviews/i.test(sql)) return [[], []]
      return [[], []]
    })
    const connection = { beginTransaction: vi.fn(async () => {}), rollback: vi.fn(async () => {}), commit: vi.fn(async () => {}), release: vi.fn(), query: queryImpl }
    const repository = new MySqlTaskCoordinatorRepository({ getConnection: vi.fn(async () => connection) } as any)
    await repository.persistAnalysis('task-1', 'exec-1', {
      kind: 'plan',
      subtasks: [
        { seq: 1, titulo: 'Implementar', scope: 'Alterar código', acceptanceCriteria: ['OK'], deliverables: ['Código'], requirementsCovered: ['REQ-1'], dependsOn: [], completionKind: 'external_operation' },
        { seq: 2, titulo: 'Validar', scope: 'Testar fluxo', acceptanceCriteria: ['OK'], deliverables: ['Evidência'], requirementsCovered: ['REQ-1'], dependsOn: [1], completionKind: 'analysis', completionKindInference: { reason: 'completion_kind ausente; título ou scope contém verbo de validação' } },
      ],
      coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1, 2] }] },
    })

    // ZERO materializações no caminho do draft.
    expect(calls.filter(([sql]) => /INSERT INTO subtarefas/i.test(sql))).toHaveLength(0)
    expect(calls.filter(([sql]) => /tarefa_eventos/.test(sql) && /completion_kind_inferred/.test(sql))).toHaveLength(0)
    // UMA linha draft com o plano completo (classificação explícita E fallback inferido preservados no JSON).
    const drafts = calls.filter(([sql]) => /INSERT INTO task_plan_reviews/i.test(sql))
    expect(drafts).toHaveLength(1)
    const plano = JSON.parse(String(drafts[0][1][2])) as {
      subtasks: Array<{ seq: number; completionKind?: string; completionKindInference?: { reason: string } }>
      coverage: unknown
    }
    expect(plano.subtasks.map(s => s.seq)).toEqual([1, 2])
    expect(plano.subtasks.map(s => s.completionKind)).toEqual(['external_operation', 'analysis'])
    expect(plano.subtasks[1]?.completionKindInference?.reason).toContain('verbo de validação')
    expect(plano.coverage).toBeDefined()
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it('faz claim e libera somente o executionId correspondente', async () => {
    const locked = {
      id: 42, external_id: 'task-1', status: 'planned', paused_at: null,
      analysis_started_at: null, analysis_execution_id: null, terminal_status: null,
      subtask_count: 0, blocked_count: 0,
    }
    const connection = {
      beginTransaction: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      release: vi.fn(),
      query: vi.fn()
        .mockResolvedValueOnce([[locked], []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([[{ total: 0 }], []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([{ affectedRows: 1 }, []])
        // task-p2-1359/2395 (c): release transacional na MESMA conexão —
        // lock da tarefa, resolver (pré-escrita), UPDATE do claim e a
        // identidade consultada pelo append da fronteira realtime.
        .mockResolvedValueOnce([[{ id: 42 }], []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([{ affectedRows: 1 }, []])
        .mockResolvedValueOnce([[], []])
        .mockResolvedValue([[], []]),
    }
    const pool = {
      getConnection: vi.fn(async () => connection),
      query: vi.fn(async () => [[], []]),
    } as any
    const repository = new MySqlTaskCoordinatorRepository(pool)

    await expect(repository.claimAnalysis('task-1', 'exec-1')).resolves.toEqual({ provider: null, reservedModel: null })
    await repository.releaseAnalysisClaim('task-1', 'exec-1')

    expect(connection.commit).toHaveBeenCalledTimes(2)
    expect(connection.release).toHaveBeenCalledTimes(2)
    // O UPDATE do release saiu do pool.query cru para a transação (fato + diff
    // no mesmo commit); clausula WHERE e params permanecem os mesmos.
    const release = connection.query.mock.calls.find(
      ([sql]: [string]) => sql.includes('UPDATE task_runtime_facts') && sql.includes('f.analysis_execution_id = ?'),
    )
    expect(release).toBeDefined()
    expect(release![1]).toEqual(['task-1', 'task-1', 'exec-1'])
  })

  it('não faz claim quando a tarefa já tem análise', async () => {
    const connection = {
      beginTransaction: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      release: vi.fn(),
      query: vi.fn(async () => [[{
        id: 42, status: 'running', paused_at: null,
        analysis_started_at: new Date(), analysis_execution_id: 'other-exec',
        terminal_status: null, subtask_count: 0, blocked_count: 0,
      }], []]),
    }
    const pool = { getConnection: vi.fn(async () => connection) } as any
    const repository = new MySqlTaskCoordinatorRepository(pool)

    await expect(repository.claimAnalysis('task-1', 'exec-2')).resolves.toBe(false)
    expect(connection.rollback).toHaveBeenCalledOnce()
    expect(connection.commit).not.toHaveBeenCalled()
  })

  it('adia o claim quando o limite global de análise está ocupado', async () => {
    const connection = {
      beginTransaction: vi.fn(async () => {}), rollback: vi.fn(async () => {}), commit: vi.fn(async () => {}), release: vi.fn(),
      query: vi.fn()
        .mockResolvedValueOnce([[{
          // setup_status 'verified': isola o limite global do gate de setup
          // (task-p2-1056 subtarefa 6 — o gate agora antecede os limites).
          id: 42, external_id: 'task-1', projeto_id: 7, setup_status: 'verified', paused_at: null,
          analysis_started_at: null, analysis_execution_id: null, terminal_status: null,
          subtask_count: 0, blocked_count: 0,
        }], []])
        .mockResolvedValueOnce([[{ chave: 'motor.max_workers', limite: 1 }, { chave: 'motor.max_workers_per_project', limite: 1 }], []])
        .mockResolvedValueOnce([[{ total: 1 }], []]),
    }
    const repository = new MySqlTaskCoordinatorRepository({ getConnection: vi.fn(async () => connection) } as any)

    await expect(repository.claimAnalysis('task-1', 'exec-2')).resolves.toBe('capacity_waiting')
    expect(connection.query.mock.calls[1][0]).toContain('FOR UPDATE')
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
  })

  it('adapta o WorkerLauncher e propaga falha da análise', async () => {
    const consoleApi = {
      createSession: vi.fn(async () => ({ sessionId: 'session-1', sessionKey: 'motor-v3:analysis:task-1', agentId: 'agent-1' })),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn()
        .mockResolvedValueOnce({ isComplete: false })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: JSON.stringify({
          subtarefas: [{ seq: 1, titulo: 'Corrigir texto', scope: 'Ajustar texto', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
          requirements: [{ id: 'REQ-1', description: 'Texto correto' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
        }) }),
    }
    const { ConsoleAnalystRunner } = await import('../src/analysis/index.js')
    const runner = new ConsoleAnalystRunner(consoleApi, { workspacePreflight: false,
      pollIntervalMs: 0,
      modelResolver: async () => 'openai/gpt-5.6-luna',
    })

    const result = await runner.start(task(), 'exec-1')
    expect(result.kind).toBe('plan')
    expect(consoleApi.createSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'openai/gpt-5.6-luna' }))
    expect(consoleApi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ session: expect.objectContaining({ sessionId: 'session-1' }) }))
  })

  it('retoma na mesma sessão quando o Console termina sem resposta final', async () => {
    const consoleApi = {
      createSession: vi.fn(async () => ({ sessionId: 'session-1', sessionKey: 'motor-v3:analysis:task-1', agentId: 'agent-1' })),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn()
        .mockResolvedValueOnce({ isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' })
        .mockResolvedValueOnce({ isComplete: true })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: JSON.stringify({
          subtarefas: [{ seq: 1, titulo: 'Corrigir texto', scope: 'Ajustar texto', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
          requirements: [{ id: 'REQ-1', description: 'Texto correto' }], coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
        }) }),
    }
    const { ConsoleAnalystRunner } = await import('../src/analysis/index.js')
    const runner = new ConsoleAnalystRunner(consoleApi, { workspacePreflight: false, pollIntervalMs: 0 })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(consoleApi.sendMessage).toHaveBeenCalledTimes(3)
    expect(consoleApi.sendMessage.mock.calls[2][0].message).toContain('CONTINUAÇÃO OBRIGATÓRIA')
  })

  it('corrige uma resposta inválida antes de escalar o modelo', async () => {
    const consoleApi = {
      createSession: vi.fn(async () => ({ sessionId: 'session-1', sessionKey: 'key', agentId: 'agent-1' })),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn()
        .mockResolvedValueOnce({ isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: '{"subtarefas":[]}' })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: JSON.stringify({
          subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
          requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
        }) }),
    }
    const { ConsoleAnalystRunner } = await import('../src/analysis/index.js')
    const runner = new ConsoleAnalystRunner(consoleApi, { workspacePreflight: false,
      pollIntervalMs: 0,
      modelChainResolver: async () => ['openai/model-a', 'openai/model-b'],
      promptResolver: { resolve: async () => ({ text: 'prompt', contractText: 'JSON', contractSchema: undefined }) },
    })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(consoleApi.createSession).toHaveBeenCalledTimes(1)
    expect(consoleApi.sendMessage).toHaveBeenCalledTimes(3)
    expect(consoleApi.sendMessage.mock.calls[2][0].message).toContain('Erro de validação')
  })

  it('coloca modelo não permitido em cooldown e tenta o próximo da cadeia', async () => {
    const consoleApi = {
      createSession: vi.fn()
        .mockRejectedValueOnce(new Error('Console HTTP 500: {"error":{"code":"INVALID_REQUEST","message":"model not allowed: deepseek/deepseek-v4-flash"}}'))
        .mockResolvedValueOnce({ sessionId: 'session-2', sessionKey: 'key-2', agentId: 'agent-1' }),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn()
        .mockResolvedValueOnce({ isComplete: true, lastResponse: 'CONTEXTO_RECEBIDO' })
        .mockResolvedValueOnce({ isComplete: true, lastResponse: JSON.stringify({
          subtarefas: [{ seq: 1, titulo: 'Corrigir', scope: 'Escopo', acceptance_criteria: ['OK'], deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [] }],
          requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement_id: 'REQ-1', subtasks: [1] }],
        }) }),
    }
    const recordFailure = vi.fn(async () => {})
    const { ConsoleAnalystRunner } = await import('../src/analysis/index.js')
    const runner = new ConsoleAnalystRunner(consoleApi, { workspacePreflight: false,
      pollIntervalMs: 0,
      modelChainResolver: async () => ['deepseek/deepseek-v4-flash', 'openai/model-b'],
      modelFailureRecorder: recordFailure,
    })

    await expect(runner.start(task(), 'exec-1')).resolves.toMatchObject({ kind: 'plan' })
    expect(recordFailure).toHaveBeenCalledWith('deepseek/deepseek-v4-flash', expect.objectContaining({ message: expect.stringContaining('INVALID_REQUEST') }))
    expect(consoleApi.createSession).toHaveBeenCalledTimes(2)
    expect(consoleApi.createSession.mock.calls[1][0]).toEqual(expect.objectContaining({ model: 'openai/model-b' }))
  })
})
// @vitest-environment node
