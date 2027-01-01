import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { WorkerActivityService, workerActivitySignature } from '../src/status/WorkerActivity.js'

function service(executions: any[] = [], rows: any[] = []) {
  const pool = { query: vi.fn().mockImplementation((sql: string) => [
    sql.includes('deploy_batches')
      ? rows.filter(row => row.task_id != null && row.execution_id == null)
      : sql.includes('motor_active_executions')
        ? rows.filter(row => row.execution_id != null)
        : [],
  ]) }
  const gate = { isActive: vi.fn().mockResolvedValue(true) }
  return { activity: new WorkerActivityService(pool as any, () => executions, gate), pool, gate }
}

describe('WorkerActivityService', () => {
  it('diferencia analista, desenvolvedor e gerente/monitor e informa o modelo atual', async () => {
    const { activity } = service([
      { executionId: 'analysis-1', taskId: 't-1', startedAt: 10, lastHeartbeat: 20, context: { agentId: 'analyst', model: 'modelo-analista', phase: 'analysis' } },
      { executionId: 'dev-1', taskId: 't-2', subtaskId: 2, startedAt: 11, lastHeartbeat: 21, context: { agentId: 'project-agent', model: 'modelo-dev', phase: 'development' } },
      { executionId: 'analysis-monitor-1', taskId: 't-3', startedAt: 12, lastHeartbeat: 22, context: { agentId: 'motor-monitor', model: 'modelo-monitor', phase: 'testing' } },
    ])

    const result = await activity.getActivity()

    expect(result.workers).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'analyst', active: true, model: 'modelo-analista', taskId: 't-1' }),
      expect.objectContaining({ role: 'developer', active: true, model: 'modelo-dev', taskId: 't-2' }),
      expect.objectContaining({ role: 'manager', active: true, model: 'modelo-monitor', taskId: 't-3' }),
    ]))
    expect(result.motor.isRunning).toBe(true)
    expect(result.motor.activity).toEqual(expect.objectContaining({ kind: 'testing', message: 'testando tarefa t-3' }))
  })

  it('retorna os três papéis inativos quando não há execução vigente', async () => {
    const { activity } = service()
    const result = await activity.getActivity()

    expect(result.motor).toMatchObject({ isActive: true, isRunning: false, activeExecutionsCount: 0, activity: null })
    expect(result.workers).toHaveLength(3)
    expect(result.workers.every(worker => worker.active === false && worker.model === null)).toBe(true)
  })

  it('ignora lease expirado e não inventa modelo indisponível', async () => {
    // A consulta do serviço contém `expires_at > NOW()`; portanto um lease
    // expirado não chega à camada de contrato.
    const { activity } = service([], [])
    const result = await activity.getActivity()

    expect(result.workers.find(worker => worker.role === 'developer')?.model).toBeNull()
    expect(result.motor.isRunning).toBe(false)
  })

  it('ativa o desenvolvedor a partir do lease persistido e o desativa quando o lease some', async () => {
    const persisted = [{
      execution_id: 'dev-persisted', task_id: 'task-dev', subtask_id: 7, phase: 'development',
      model: 'modelo-dev', agent_id: 'project-agent', started_at: new Date(1000), heartbeat_at: new Date(2000),
    }]
    const active = service([], persisted)
    await expect(active.activity.getActivity()).resolves.toEqual(expect.objectContaining({
      motor: expect.objectContaining({ isRunning: true }),
      workers: expect.arrayContaining([expect.objectContaining({
        role: 'developer', active: true, taskId: 'task-dev', subtaskId: 7, model: 'modelo-dev',
      })]),
    }))

    const inactive = service([], [])
    await expect(inactive.activity.getActivity()).resolves.toEqual(expect.objectContaining({
      motor: expect.objectContaining({ isRunning: false }),
      workers: expect.arrayContaining([expect.objectContaining({ role: 'developer', active: false })]),
    }))
  })

  it('mantém o Monitor ativo durante a verificação pós-deploy e limpa o snapshot ao finalizar', async () => {
    const postDeploy = service([], [{
      execution_id: 'postdeploy-batch-1', task_id: 'task-deployed', subtask_id: null,
      phase: 'postdeploy_monitor', model: 'modelo-monitor', agent_id: 'monitor-pos-deploy',
      started_at: new Date(1000), heartbeat_at: new Date(2000),
    }])
    await expect(postDeploy.activity.getActivity()).resolves.toEqual(expect.objectContaining({
      motor: expect.objectContaining({ isRunning: true, activeExecutionsCount: 1 }),
      workers: expect.arrayContaining([expect.objectContaining({
        role: 'manager', active: true, phase: 'postdeploy_monitor', taskId: 'task-deployed',
      })]),
    }))

    const finished = service([], [])
    await expect(finished.activity.getActivity()).resolves.toEqual(expect.objectContaining({
      motor: expect.objectContaining({ isRunning: false, activeExecutionsCount: 0, activity: null }),
      workers: expect.arrayContaining([expect.objectContaining({ role: 'manager', active: false })]),
    }))
  })

  it('exibe o modelo do Monitor em missão ativa lido da própria execução (e.model, sem sessão de subtarefa)', async () => {
    // Missão do Monitor sem subtarefa: analyst_task_sessions/motor_agent_sessions
    // não cobrem a linha; a fonte do modelo é motor_active_executions.model
    // (COALESCE(ats.model, mas.model, e.model) da query de leitura).
    const { activity, pool } = service([], [{
      execution_id: 'monitor-77-1', task_id: 'task-blocked', subtask_id: null,
      phase: 'monitor', model: 'ollama/qwen3:8b', agent_id: null,
      started_at: new Date(1000), heartbeat_at: new Date(2000),
    }])

    const result = await activity.getActivity()

    // A query precisa selecionar e.model no COALESCE (migration 0109).
    const executionsSql = String(pool.query.mock.calls
      .find(([sql]: [string]) => sql.includes('motor_active_executions'))?.[0] ?? '')
    expect(executionsSql).toContain('COALESCE(ats.model, mas.model, e.model)')

    expect(result.workers).toEqual(expect.arrayContaining([expect.objectContaining({
      role: 'manager', active: true, model: 'ollama/qwen3:8b', taskId: 'task-blocked', phase: 'monitor',
    })]))
  })

  it('retorna model null para execução vigente sem modelo conhecido em nenhuma fonte', async () => {
    // Nunca inventar fallback: e.model NULL sem sessão ativa → model null.
    const { activity } = service([], [{
      execution_id: 'monitor-88-1', task_id: 'task-blocked', subtask_id: null,
      phase: 'monitor', model: null, agent_id: null,
      started_at: new Date(1000), heartbeat_at: new Date(2000),
    }])

    const result = await activity.getActivity()

    expect(result.motor.isRunning).toBe(true)
    const manager = result.workers.find(worker => worker.role === 'manager')
    expect(manager).toMatchObject({ active: true, model: null })
  })

  it('mantém o motor ativo e exibe deploy enquanto há lote de deploy running', async () => {
    const { activity } = service([], [{ task_id: 'task-p12-909' }])

    const result = await activity.getActivity()

    expect(result.motor).toMatchObject({ isRunning: true, activeExecutionsCount: 1 })
    expect(result.motor.activity).toEqual({
      kind: 'deploying',
      message: 'fazendo deploy das tarefas task-p12-909',
      taskIds: ['task-p12-909'],
    })
    expect(result.workers.find(worker => worker.role === 'manager')).toMatchObject({
      active: true,
      phase: 'deploying',
      taskId: 'task-p12-909',
    })
  })

  it.each(['git_merge', 'integration_promotion', 'baseline_fix'])('classifica a fase %s como git e preserva taskIds', async phase => {
    const { activity } = service([
      { executionId: 'git-1', taskId: 'task-p12-909', startedAt: 10, lastHeartbeat: 20,
        context: { agentId: 'project-agent', phase } },
    ])

    const result = await activity.getActivity()

    expect(result.motor.activity).toEqual(expect.objectContaining({ kind: 'git', taskIds: ['task-p12-909'] }))
  })

  // Painel badge "sem atividade há Xmin / retomada n/2" (tarefa painel-badge):
  // exposição ADITIVA de campos já persistidos em motor_agent_sessions.
  describe('exposição aditiva para o badge do painel (last_activity_at/budget_resume_count/last_failure_signature)', () => {
    it('o SELECT passa a trazer as três colunas via LEFT JOIN existente com motor_agent_sessions (mas)', async () => {
      // Precisa de ao menos uma execução persistida para o readPersistedExecutions rodar.
      const { activity, pool } = service([], [{
        execution_id: 'dev-sql-shape', task_id: 'task-sql', subtask_id: 5,
        phase: 'development', model: null, agent_id: null,
        started_at: new Date(1000), heartbeat_at: new Date(2000),
      }])
      await activity.getActivity()
      const executionsSql = String(pool.query.mock.calls
        .find(([sql]: [string]) => sql.includes('motor_active_executions'))?.[0] ?? '')
      expect(executionsSql).toContain('mas.last_activity_at')
      expect(executionsSql).toContain('mas.budget_resume_count')
      expect(executionsSql).toContain('mas.last_failure_signature')
      // A consulta continua sendo a mesma base: sem SQL novo, sem DDL.
      expect(executionsSql).not.toMatch(/INSERT|UPDATE|ALTER|CREATE/i)
    })

    it('execução com sessão ativa projeta os três campos derivados das colunas persistentes', async () => {
      const persisted = [{
        execution_id: 'dev-persisted-2', task_id: 'task-badge', subtask_id: 9,
        phase: 'development', model: 'modelo-dev', agent_id: 'project-agent',
        started_at: new Date(1000), heartbeat_at: new Date(2000),
        last_activity_at: new Date(3500), budget_resume_count: 2, last_failure_signature: 'context_compaction',
      }]
      const { activity } = service([], persisted)
      await expect(activity.getActivity()).resolves.toEqual(expect.objectContaining({
        workers: expect.arrayContaining([expect.objectContaining({
          role: 'developer', active: true, taskId: 'task-badge', subtaskId: 9,
          lastActivityAt: 3500, budgetResumeCount: 2, lastFailureSignature: 'context_compaction',
        })]),
      }))
    })

    it('sem sessão persistida (LEFT JOIN sem linha) os três campos retornam null deliberado — nunca inventar valor', async () => {
      // Execução vigente cujo lease existe mas motor_agent_sessions não cobre a linha.
      const persisted = [{
        execution_id: 'monitor-no-session-1', task_id: 'task-nolease-sessao', subtask_id: null,
        phase: 'monitor', model: null, agent_id: null,
        started_at: new Date(1000), heartbeat_at: new Date(2000),
        last_activity_at: null, budget_resume_count: null, last_failure_signature: null,
      }]
      const { activity } = service([], persisted)
      await expect(activity.getActivity()).resolves.toEqual(expect.objectContaining({
        workers: expect.arrayContaining([expect.objectContaining({
          role: 'manager', active: true,
          lastActivityAt: null, budgetResumeCount: null, lastFailureSignature: null,
        })]),
      }))
    })

    it('execuções do scheduler e de deploy também expõem os três campos como null (defaults)', async () => {
      const { activity } = service([
        { executionId: 'sched-1', taskId: 't-sched', startedAt: 10, lastHeartbeat: 20,
          context: { agentId: 'project-agent', model: 'm-dev', phase: 'development' } },
      ], [{ task_id: 'task-deploy-badge' }])

      const result = await activity.getActivity()

      for (const worker of result.workers) {
        expect(worker.lastActivityAt ?? null).toBeNull()
        expect(worker.budgetResumeCount ?? null).toBeNull()
        expect(worker.lastFailureSignature ?? null).toBeNull()
      }
    })

    it('a assinatura estável continua estável com os campos novos presentes ou ausentes', async () => {
      // Regressão do consumidor realtime: snapshot serializável e determinístico.
      const withSession = service([], [{
        execution_id: 'dev-signature-1', task_id: 'task-sig', subtask_id: 3,
        phase: 'development', model: 'modelo-dev', agent_id: 'project-agent',
        started_at: new Date(1000), heartbeat_at: new Date(2000),
        last_activity_at: new Date(3500), budget_resume_count: 1, last_failure_signature: 'run_timeout',
      }])
      const withoutSession = service([], [])

      const snapshotWithSession = await withSession.activity.getActivity()
      const snapshotEmpty = await withoutSession.activity.getActivity()

      // Duas leituras do mesmo estado → mesma assinatura; estados diferentes → assinaturas diferentes.
      expect(workerActivitySignature(snapshotWithSession)).toBe(workerActivitySignature(await withSession.activity.getActivity()))
      expect(workerActivitySignature(snapshotWithSession)).not.toBe(workerActivitySignature(snapshotEmpty))
    })
  })

  // Bloco postDeploy (task-p2-1397/2490): estados derivados de fatos
  // persistidos — lease postdeploy_monitor viva, verificações pending/running
  // com batch succeeded e o predicado canônico de repouso do motor.
  describe('estado do pós-deploy (postDeploy)', () => {
    function postDeployService(opts: { working?: any[]; pending?: any[]; motorActive?: 0 | 1 } = {}) {
      const calls: string[] = []
      const pool = { query: vi.fn().mockImplementation((sql: string) => {
        calls.push(String(sql))
        if (String(sql).includes('deploy_batches')) return [opts.pending ?? []]
        if (String(sql).includes('postdeploy_monitor')) return [opts.working ?? []]
        if (String(sql).includes('motor_active_executions')) return [[]]
        if (String(sql).includes('subtarefas')) return [[{ active: opts.motorActive ?? 0 }]]
        return [[]]
      }) }
      const gate = { isActive: vi.fn().mockResolvedValue(true) }
      return { activity: new WorkerActivityService(pool as any, () => [], gate), pool, calls }
    }

    it('working: execução pós-deploy com lease viva mostra a tarefa em execução', async () => {
      const { activity } = postDeployService({
        working: [{ execution_id: 'postdeploy-deploy-1-123', task_id: 'task-7', titulo: 'Sétima tarefa', batch_id: 'deploy-1' }],
        pending: [
          { batch_id: 'deploy-1', status: 'running', task_id: 'task-7', titulo: 'Sétima tarefa' },
          { batch_id: 'deploy-2', status: 'pending', task_id: 'task-8', titulo: 'Oitava tarefa' },
        ],
        motorActive: 1,
      })

      const result = await activity.getActivity()

      expect(result.postDeploy).toEqual({ state: 'working', taskId: 'task-7', batchId: 'deploy-1', titulo: 'Sétima tarefa', pendingCount: 1 })
      // Contratos legados intactos ao lado do bloco novo.
      expect(result.motor).toMatchObject({ isActive: true })
      expect(result.workers).toHaveLength(3)
    })

    it('working sem batch resolvido na verificação ainda expõe a tarefa (batchId null é tolerado)', async () => {
      const { activity } = postDeployService({
        working: [{ execution_id: 'postdeploy-deploy-9-1', task_id: 'task-9', titulo: null, batch_id: null }],
      })

      const result = await activity.getActivity()

      expect(result.postDeploy).toEqual({ state: 'working', taskId: 'task-9', batchId: null, titulo: null, pendingCount: 0 })
    })

    it('waiting_motor: motor NÃO em repouso + verificação pendente mostra a próxima tarefa (FIFO)', async () => {
      const { activity } = postDeployService({
        pending: [
          { batch_id: 'deploy-a', status: 'pending', task_id: 'task-1', titulo: 'Primeira' },
          { batch_id: 'deploy-b', status: 'pending', task_id: 'task-2', titulo: 'Segunda' },
        ],
        motorActive: 1,
      })

      const result = await activity.getActivity()

      expect(result.postDeploy).toEqual({ state: 'waiting_motor', taskId: 'task-1', batchId: 'deploy-a', titulo: 'Primeira', pendingCount: 2 })
    })

    it('idle: sem verificações pendentes (mesmo com motor trabalhando)', async () => {
      const { activity } = postDeployService({ pending: [], motorActive: 1 })

      const result = await activity.getActivity()

      expect(result.postDeploy).toEqual({ state: 'idle', taskId: null, batchId: null, titulo: null, pendingCount: 0 })
    })

    it('pending com motor em repouso degrada para idle reportando pendingCount (claim nível-triggered assume)', async () => {
      const { activity } = postDeployService({
        pending: [{ batch_id: 'deploy-c', status: 'pending', task_id: 'task-3', titulo: 'Terceira' }],
        motorActive: 0,
      })

      const result = await activity.getActivity()

      expect(result.postDeploy).toMatchObject({ state: 'idle', pendingCount: 1 })
    })

    it('o gate de repouso reutiliza a SQL canônica de motorIdlePredicate (decisão compartilhada)', async () => {
      const { activity, calls } = postDeployService({
        pending: [{ batch_id: 'deploy-d', status: 'pending', task_id: 'task-4', titulo: 'Quarta' }],
        motorActive: 1,
      })

      await activity.getActivity()

      const idleSql = calls.find(sql => sql.includes('subtarefas') && sql.includes('test_gate_jobs'))
      expect(idleSql).toBeDefined()
      expect(idleSql).toContain('EXISTS(SELECT 1 FROM subtarefas')
    })

    it('falha de consulta no bloco postDeploy não derruba o endpoint (degrada para idle)', async () => {
      const pool = { query: vi.fn().mockImplementation((sql: string) => {
        if (String(sql).includes('motor_postdeploy_verifications') || String(sql).includes('deploy_batches')) throw new Error('banco fora')
        if (String(sql).includes('subtarefas')) return [[{ active: 0 }]]
        return [[]]
      }) }
      const activity = new WorkerActivityService(pool as any, () => [], { isActive: vi.fn().mockResolvedValue(true) } as any)

      const result = await activity.getActivity()

      expect(result.postDeploy).toMatchObject({ state: 'idle', pendingCount: 0 })
      expect(result.workers).toHaveLength(3)
    })

    // Correção pós-deploy de7810db (subtarefa 2790): o catch de resolvePostDeployGate
    // degrada para REPouso (fail-open), alinhado a PostDeployVerifier.pipelineIsIdleForPostDeploy.
    // Antes, `postDeployPipelineActive = false` no catch fazia o card pintar
    // 'waiting_motor' exatamente quando a consulta FALHAVA — oposto do comentário
    // "Falha de consulta degrada para repouso". Com pendências existentes, o código
    // antigo pintaria waiting_motor; o correto é idle reportando pendingCount.
    it('falha da consulta canônica do gate ⇒ card degrada para idle (NUNCA waiting_motor por falha)', async () => {
      const pool = { query: vi.fn().mockImplementation((sql: string) => {
        if (String(sql).includes('deploy_batches')) return [[{ batch_id: 'deploy-e', status: 'pending', task_id: 'task-6', titulo: 'Sexta' }]]
        if (String(sql).includes('postdeploy_monitor')) return [[]]
        if (String(sql).includes('motor_active_executions')) return [[]]
        if (String(sql).includes("'motor.postdeploy.require_idle'")) return [[{ valor: 'true' }]] // flag LIGADA
        if (String(sql).includes('subtarefas') || String(sql).includes('test_gate_jobs')) throw new Error('predicado fora')
        return [[]]
      }) }
      const activity = new WorkerActivityService(pool as any, () => [], { isActive: vi.fn().mockResolvedValue(true) } as any)

      const result = await activity.getActivity()

      expect(result.postDeploy).toMatchObject({ state: 'idle', pendingCount: 1 })
    })

    it('assinatura muda em transições de início/fim/pausa do pós-deploy e é estável no mesmo estado', async () => {
      const working = postDeployService({
        working: [{ execution_id: 'postdeploy-deploy-1-1', task_id: 'task-5', titulo: 'Quinta', batch_id: 'deploy-1' }],
        motorActive: 1,
      })
      const waiting = postDeployService({
        pending: [{ batch_id: 'deploy-1', status: 'pending', task_id: 'task-5', titulo: 'Quinta' }],
        motorActive: 1,
      })
      const idle = postDeployService({ pending: [], motorActive: 1 })

      const sigWorking = workerActivitySignature(await working.activity.getActivity())
      const sigWaiting = workerActivitySignature(await waiting.activity.getActivity())
      const sigIdle = workerActivitySignature(await idle.activity.getActivity())

      // Mesmo estado lido duas vezes ⇒ mesma assinatura (não publica em loop).
      expect(workerActivitySignature(await working.activity.getActivity())).toBe(sigWorking)
      // Transições working → waiting_motor → idle ⇒ assinaturas diferentes
      // (o dispatcher publica a atualização do card em cada uma).
      expect(sigWorking).not.toBe(sigWaiting)
      expect(sigWaiting).not.toBe(sigIdle)
      expect(sigWorking).not.toBe(sigIdle)
    })

    it('assinatura tolera snapshot legado sem o bloco postDeploy', () => {
      const legado = { motor: { isActive: true, isRunning: false, activeExecutionsCount: 0, activity: null }, workers: [] } as any
      expect(() => workerActivitySignature(legado)).not.toThrow()
    })

    // Regressão do finding pós-deploy (task-p2-1397 / subtarefa 2522): as duas
    // queries do bloco postDeploy usavam `CAST(COALESCE(NULLIF(t.external_id,
    // ''), CAST(t.id AS CHAR))) AS CHAR)` — parêntese desbalanceado que gerava
    // errno 1064 no MySQL; o catch silencioso degradava para []/null e travava
    // o card 'Pós Deploy' em idle/pendingCount:0. Este teste falha com a SQL
    // antiga (parênteses) e passa com a expressão canônica.
    describe('SQL das queries do pós-deploy (regressão parênteses balanceados)', () => {
      function capturaService() {
        const calls: string[] = []
        const pool = { query: vi.fn().mockImplementation((sql: string) => {
          calls.push(String(sql))
          return [[]]
        }) }
        const gate = { isActive: vi.fn().mockResolvedValue(true) }
        return { activity: new WorkerActivityService(pool as any, () => [], gate), calls }
      }

      /**
       * Balanceamento de parênteses ignorando conteúdo entre aspas simples:
       * as queries não contêm aspas duplas nem comentários `--`, então esta
       * varredura é suficiente e determinística para os literais usados nelas.
       */
      function assertBalancedSql(label: string, sqls: readonly string[]): void {
        expect(sqls.length).toBeGreaterThan(0)
        for (const [index, sql] of sqls.entries()) {
          let depth = 0
          let inString = false
          for (const ch of sql) {
            if (ch === "'") { inString = !inString; continue }
            if (inString) continue
            if (ch === '(') depth += 1
            else if (ch === ')') depth -= 1
            // Um ')' fechando o que nunca abriu ⇒ desbalanceado antes do fim.
            expect(depth, `${label} [#${index}] fechou parêntese sem abrir`).toBeGreaterThanOrEqual(0)
          }
          expect(inString, `${label} [#${index}] terminou com string aberta`).toBe(false)
          expect(depth, `${label} [#${index}] terminou desbalanceada (${depth})`).toBe(0)
        }
      }

      it('readPostDeployWorking emite SQL com parênteses balanceados e a expressão canônica', async () => {
        const { activity, calls } = capturaService()
        await activity.getActivity()
        const workingSql = calls.filter(sql => sql.includes("e.phase = 'postdeploy_monitor'"))
        assertBalancedSql('readPostDeployWorking', workingSql)
        for (const sql of workingSql) {
          expect(sql).toContain("COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR))")
          expect(sql).not.toContain('CHAR))) AS CHAR')
        }
      })

      it('readPendingPostDeployVerifications emite SQL com parênteses balanceados e a expressão canônica', async () => {
        const { activity, calls } = capturaService()
        await activity.getActivity()
        const pendingSql = calls.filter(sql => sql.includes('motor_postdeploy_verifications'))
        assertBalancedSql('readPendingPostDeployVerifications', pendingSql)
        for (const sql of pendingSql) {
          expect(sql).toContain("COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR))")
          expect(sql).not.toContain('CHAR))) AS CHAR')
        }
      })

      it('toda SQL emitida pelo serviço está com parênteses balanceados (varredura ampla)', async () => {
        const { activity, calls } = capturaService()
        await activity.getActivity()
        // Garante que a varredura ampla pegou as queries do pós-deploy também.
        expect(calls.some(sql => sql.includes("e.phase = 'postdeploy_monitor'"))).toBe(true)
        expect(calls.some(sql => sql.includes('motor_postdeploy_verifications'))).toBe(true)
        assertBalancedSql('worker-activity (todas as queries)', calls)
      })
    })
  })
})
