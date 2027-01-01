import { describe, expect, it, vi } from 'vitest'
import { MessageBus } from '../src/bus/MessageBus.js'
import { TaskCoordinator, type TaskCoordinatorConfig, type TaskCoordinatorRepository, type TaskSnapshot } from '../src/coordinator/index.js'
import type { CommandPolicyRepository, OperationLogEntry, OperationLogger } from '../src/commands/index.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-1', title: 'Tarefa', description: 'Descrição', taskType: 'desenvolvimento', agentId: 'agent-1',
    projectSlug: 'projeto', repoPath: '/tmp/projeto', status: 'planned', paused: false,
    terminal: false, analysisStartedAt: null, subtaskCount: 0, ...overrides,
  }
}

function command(type = 'TASK_RESUME_REQUESTED'): QueueMessage {
  return createQueueMessage({ type, taskId: 'task-1', executionId: 'source-exec', payload: {} })
}

function setup(snapshot: TaskSnapshot | null = task(), config: TaskCoordinatorConfig = {}) {
  const bus = new MessageBus()
  const repository: TaskCoordinatorRepository = {
    getTask: vi.fn(async () => snapshot),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
  }
  const runner = { start: vi.fn(async () => ({ kind: 'plan' as const, subtasks: [{ seq: 1, titulo: 'Subtarefa', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }], coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] } })) }
  const coordinator = new TaskCoordinator(repository, runner, bus, config)
  return { bus, repository, runner, coordinator }
}

/** Setup com gate de políticas governado (espelho da produção: C03/P03/A21). */
function setupGoverned(snapshot: TaskSnapshot | null = task(), extraConfig: TaskCoordinatorConfig = {}) {
  const bus = new MessageBus()
  const entries: OperationLogEntry[] = []
  const logger: OperationLogger = { append: vi.fn(async entry => { entries.push(entry) }) }
  const policies: CommandPolicyRepository = {
    findByMessageType: vi.fn(async () => ({
      command: { code: 'C03_TASK_RESUME_REQUESTED', active: true, version: 1 },
      policies: [{ code: 'P03_RESUME_IF_ELIGIBLE', priority: 100, conditions: ['task_not_paused', 'task_not_terminal', 'task_not_blocked', 'task_has_no_subtasks', 'analysis_not_claimed'], actionCode: 'A21_RESUME_TASK_ANALYSIS', active: true, version: 1 }],
    })),
  }
  const repository: TaskCoordinatorRepository = {
    getTask: vi.fn(async () => snapshot),
    claimAnalysis: vi.fn(async () => true),
    releaseAnalysisClaim: vi.fn(async () => {}),
    persistAnalysis: vi.fn(async () => {}),
  }
  const runner = { start: vi.fn(async () => ({ kind: 'plan' as const, subtasks: [{ seq: 1, titulo: 'Subtarefa', scope: 'Escopo', acceptanceCriteria: ['OK'], deliverables: ['Entrega'], requirementsCovered: ['REQ-1'], dependsOn: [] }], coverage: { requirements: [{ id: 'REQ-1', description: 'Requisito' }], coverage: [{ requirement: 'REQ-1', coveredBy: [1] }] } })) }
  const coordinator = new TaskCoordinator(repository, runner, bus, { commandPolicies: policies, operationLogger: logger, ...extraConfig })
  return { bus, repository, runner, coordinator, entries }
}

describe('TaskCoordinator', () => {
  it('reenfileira análise quando o limite de capacidade está ocupado', async () => {
    const { coordinator, repository, runner } = setup()
    vi.mocked(repository.claimAnalysis).mockResolvedValue('capacity_waiting')
    const requeue = vi.fn(async () => {})
    const limited = new TaskCoordinator(repository, runner, new MessageBus(), {
      analysisCapacity: { requeueForDeployRetry: requeue },
    })

    await limited.handle(command())

    expect(requeue).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }), 'analysis_capacity_waiting')
    expect(runner.start).not.toHaveBeenCalled()
    expect(repository.releaseAnalysisClaim).not.toHaveBeenCalled()
  })

  it('registra capacity_waiting sem emitir dependency_not_met e preserva o requeue', async () => {
    const entries: OperationLogEntry[] = []
    const eventos: Array<{ evento: string; payload?: Record<string, unknown> | null }> = []
    const logger: OperationLogger = { append: vi.fn(async entry => { entries.push(entry) }) }
    const taskEvents = {
      record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => {
        eventos.push({ evento, payload })
      }),
    }
    const { repository, runner } = setup()
    vi.mocked(repository.claimAnalysis).mockResolvedValue('capacity_waiting')
    const requeue = vi.fn(async () => {})
    const coordinator = new TaskCoordinator(repository, runner, new MessageBus(), {
      operationLogger: logger,
      taskEvents,
      analysisCapacity: { requeueForDeployRetry: requeue },
    })

    await coordinator.handle(createQueueMessage({
      type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'source-exec',
      payload: { deferCount: 3 },
    }))

    expect(eventos).toContainEqual({
      evento: 'capacity_waiting',
      payload: { reasonCode: 'capacity_waiting', deferredReason: 'analysis_capacity_waiting', deferCount: 3 },
    })
    expect(eventos.some(event => event.evento === 'dependency_not_met')).toBe(false)
    expect(entries.find(entry => entry.phase === 'rejected')?.reasonCode).toBe('capacity_waiting')
    expect(entries.find(entry => entry.reasonCode === 'dependency_not_met')).toBeUndefined()
    expect(requeue).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }), 'analysis_capacity_waiting')
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('seleciona e inicia uma análise para tarefa planejada', async () => {
    const { coordinator, repository, runner, bus } = setup()
    const events: string[] = []
    bus.on('EVENT_ANALYSIS_SELECTED', message => events.push(message.type))
    bus.on('EVENT_ANALYSIS_STARTED', message => events.push(message.type))

    await coordinator.handle(command())

    // postdeploy-30836170 (plano-review-3/2651, subtarefa 1): a fábrica padrão
    // honra message.executionId quando presente; sem ele mantém o formato
    // histórico exec-analyze-<taskId>-<messageId>-attempt-<n> (regressão abaixo).
    expect(repository.claimAnalysis).toHaveBeenCalledWith('task-1', 'source-exec')
    expect(runner.start).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }), 'source-exec')
    expect(events).toEqual(['EVENT_ANALYSIS_SELECTED', 'EVENT_ANALYSIS_STARTED'])
  })

  it('mantém lease durável durante a análise e o remove ao terminar', async () => {
    const { bus, repository, runner } = setup()
    const lease = {
      acquireAnalysisLease: vi.fn(async () => undefined),
      heartbeatAnalysisLease: vi.fn(async () => undefined),
      releaseAnalysisLease: vi.fn(async () => undefined),
    }
    Object.assign(repository, lease)
    const coordinator = new TaskCoordinator(repository, runner, bus, { analysisLeaseTtlMs: 90_000 })

    await coordinator.handle(command())

    // postdeploy-30836170: lease e claim seguem o executionId da mensagem.
    expect(lease.acquireAnalysisLease).toHaveBeenCalledWith('task-1', 'source-exec', 90_000)
    expect(vi.mocked(runner.start).mock.invocationCallOrder[0]).toBeGreaterThan(lease.acquireAnalysisLease.mock.invocationCallOrder[0])
    expect(lease.releaseAnalysisLease).toHaveBeenCalledWith('source-exec')
  })

  it('libera lease e claim quando não consegue adquirir a presença durável', async () => {
    const { bus, repository, runner } = setup()
    const lease = {
      acquireAnalysisLease: vi.fn(async () => { throw new Error('lease indisponível') }),
      heartbeatAnalysisLease: vi.fn(async () => undefined),
      releaseAnalysisLease: vi.fn(async () => undefined),
    }
    Object.assign(repository, lease)
    const coordinator = new TaskCoordinator(repository, runner, bus)

    await expect(coordinator.handle(command())).rejects.toThrow('lease indisponível')

    expect(runner.start).not.toHaveBeenCalled()
    expect(repository.releaseAnalysisClaim).toHaveBeenCalledWith('task-1', expect.any(String))
    expect(lease.releaseAnalysisLease).toHaveBeenCalledWith(expect.any(String))
  })

  it('usa o prompt de retomada quando a resposta de clarificação chega por mensagem', async () => {
    const { coordinator, runner } = setup(task({ status: 'planned' }))
    const resume = createQueueMessage({
      type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'clarification-1',
      payload: { reason: 'clarification_response', chatMessageId: 42 },
    })

    await coordinator.handle(resume)

    expect(runner.start).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'awaiting_clarification' }),
      expect.any(String),
    )
  })

  it('não inicia tarefa pausada', async () => {
    const { coordinator, repository, runner, bus } = setup(task({ paused: true, status: 'paused' }))
    const ignored = vi.fn()
    bus.on('EVENT_TASK_IGNORED', ignored)

    await coordinator.handle(command())

    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
    expect(ignored).toHaveBeenCalled()
  })

  it.each(['TASK_CREATED', 'TASK_ENQUEUED'])('não inicia análise com %s', async (type) => {
    const { coordinator, repository, runner } = setup()

    await coordinator.handle(command(type))

    expect(repository.getTask).not.toHaveBeenCalled()
    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('não repete análise quando o plano já existe', async () => {
    const { coordinator, repository, runner, bus } = setup(task({ subtaskCount: 2 }))
    const ready = vi.fn()
    bus.on('EVENT_TASK_READY_FOR_PROGRAMMING', ready)

    await coordinator.handle(command())

    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
    expect(ready).toHaveBeenCalled()
  })

  it('preserva claim recuperável quando a mesma mensagem volta após queda', async () => {
    const resume = command()
    const { coordinator, repository, runner } = setup(task({
      status: 'running', analysisStartedAt: new Date().toISOString(), analysisExecutionId: resume.executionId,
    }))

    await coordinator.handle(resume)

    expect(repository.releaseAnalysisClaim).not.toHaveBeenCalled()
    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('não reabre análise no consumidor quando a recuperação de sessão está pendente', async () => {
    const resume = command()
    const { coordinator, repository, runner } = setupGoverned(task({
      status: 'analyzing', analysisStartedAt: new Date().toISOString(), analysisExecutionId: resume.executionId,
    }))

    await coordinator.handle(resume)

    expect(repository.releaseAnalysisClaim).not.toHaveBeenCalled()
    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
  })

  it('registra a análise recuperável como rejeição sem liberar o claim', async () => {
    const resume = command()
    const { coordinator, entries } = setupGoverned(task({
      status: 'analyzing', analysisStartedAt: new Date().toISOString(), analysisExecutionId: resume.executionId,
    }))

    await coordinator.handle(resume)

    expect(entries.some(entry => entry.reasonCode === 'analysis_already_claimed')).toBe(true)
    expect(entries.some(entry => entry.primitiveCode === 'release_orphan_analysis_claim')).toBe(false)
    const sequences = entries.map(entry => entry.sequence)
    expect(new Set(sequences).size).toBe(sequences.length)
  })

  it('mantém a rejeição da política para claim de outra execução (executionId da mensagem diferente do claim persistido)', async () => {
    // postdeploy-30836170: o executionId derivado agora é o da mensagem
    // ('source-exec'); uma tarefa com claim de OUTRA execução continua rejeitada.
    const { coordinator, repository, runner, entries } = setupGoverned(task({
      status: 'analyzing', analysisStartedAt: new Date().toISOString(),
      analysisExecutionId: 'outra-execucao-de-claim',
    }))

    await coordinator.handle(command())

    expect(repository.releaseAnalysisClaim).not.toHaveBeenCalled()
    expect(repository.claimAnalysis).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
    expect(entries.some(entry => entry.reasonCode === 'analysis_already_claimed')).toBe(true)
  })

  it('não inicia quando o claim atômico falha', async () => {
    const setupResult = setup()
    vi.mocked(setupResult.repository.claimAnalysis).mockResolvedValue(false)
    const ignored = vi.fn()
    setupResult.bus.on('EVENT_TASK_IGNORED', ignored)

    await setupResult.coordinator.handle(command())

    expect(setupResult.runner.start).not.toHaveBeenCalled()
    expect(ignored).toHaveBeenCalled()
  })

  it('libera o claim e propaga falha do runner', async () => {
    const { coordinator, repository, runner, bus } = setup()
    vi.mocked(runner.start).mockRejectedValue(new Error('Console indisponível'))
    const failed = vi.fn()
    bus.on('EVENT_ANALYSIS_FAILED', failed)

    await expect(coordinator.handle(command())).rejects.toThrow('Console indisponível')

    expect(repository.releaseAnalysisClaim).toHaveBeenCalledWith('task-1', expect.any(String))
    expect(failed).toHaveBeenCalled()
  })

  it('propaga falha ao persistir TASK_READY_FOR_PROGRAMMING para permitir retry da fila', async () => {
    const { bus, repository, runner } = setup()
    const publishTaskReady = vi.fn().mockRejectedValue(new Error('outbox indisponível'))
    const coordinator = new TaskCoordinator(repository, runner, bus, { publishTaskReady })

    await expect(coordinator.handle(command())).rejects.toThrow('outbox indisponível')

    expect(publishTaskReady).toHaveBeenCalledWith(expect.objectContaining({ type: 'TASK_RESUME_REQUESTED' }), expect.objectContaining({ subtaskCount: 1 }))
  })

  describe('falha de análise e auditoria (incidente 862, itens 2 e 6)', () => {
    it('na tentativa final persiste bloqueio, registra eventos e propaga o erro', async () => {
      const analysisFailure = { blockForAnalysisFailure: vi.fn(async () => {}) }
      const eventos: { evento: string; payload?: Record<string, unknown> | null }[] = []
      const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
      const { coordinator, runner } = setup(task(), { analysisFailure, taskEvents, maxAnalysisAttempts: 3 })
      // Erro do TRABALHO (não infra/capacidade): único tipo que pode bloquear
      // na tentativa final (block 3650 — ErrorTaxonomy "bloqueio é exceção").
      vi.mocked(runner.start).mockRejectedValue(new Error('Analista não produziu um plano válido após a correção'))

      await expect(coordinator.handle({ ...command(), attempt: 3 })).rejects.toThrow('Analista não produziu um plano válido após a correção')

      // Terceiro argumento (blockReason) undefined preserva o default
      // 'analysis_failed' — a razão dedicada 'setup_faltando' só entra quando
      // o erro marca config do motor ausente (task-p2-1149 subtarefa 2).
      expect(analysisFailure.blockForAnalysisFailure).toHaveBeenCalledWith('task-1', expect.objectContaining({ attempt: 3, error: 'Analista não produziu um plano válido após a correção' }), undefined)
      expect(eventos.map(e => e.evento)).toEqual(['analysis_started', 'analysis_failed'])
      expect(eventos[1].payload).toMatchObject({ final: true, attempt: 3, errorKind: 'work' })
    })

    it('tentativa final com erro de CAPACIDADE do Console NÃO bloqueia (block 3650) — adiamento é do QueueConsumer', async () => {
      const analysisFailure = { blockForAnalysisFailure: vi.fn(async () => {}) }
      const eventos: { evento: string; payload?: Record<string, unknown> | null }[] = []
      const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: Record<string, unknown> | null) => { eventos.push({ evento, payload }) }) }
      const { coordinator, runner } = setup(task(), { analysisFailure, taskEvents, maxAnalysisAttempts: 3 })
      // Assinatura exata do incidente (reboot do host em 04/12): Console 503
      // "Gateway connection closed" no create_session — capacidade, não trabalho.
      vi.mocked(runner.start).mockRejectedValue(new Error('[analysis task=task-1 execution=exec-analyze-task-1-6b8af44f-attempt-3 model=qwen3.8-max phase=create_session] Console HTTP 503: {"error":{"code":"UNAVAILABLE","message":"Gateway connection closed"}}'))

      await expect(coordinator.handle({ ...command(), attempt: 3 })).rejects.toThrow(/Console HTTP 503/)

      expect(analysisFailure.blockForAnalysisFailure).not.toHaveBeenCalled()
      expect(eventos.map(e => e.evento)).toEqual(['analysis_started', 'analysis_failed'])
      expect(eventos[1].payload).toMatchObject({ final: true, attempt: 3, errorKind: 'capacity' })
    })

    it('tentativa final com erro de INFRA do Console (ECONNREFUSED) NÃO bloqueia', async () => {
      const analysisFailure = { blockForAnalysisFailure: vi.fn(async () => {}) }
      const { coordinator, runner } = setup(task(), { analysisFailure, maxAnalysisAttempts: 3 })
      vi.mocked(runner.start).mockRejectedValue(new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:6280'))

      await expect(coordinator.handle({ ...command(), attempt: 3 })).rejects.toThrow(/ECONNREFUSED/)

      expect(analysisFailure.blockForAnalysisFailure).not.toHaveBeenCalled()
    })

    it('tentativa transitória não bloqueia: segue para o retry do broker', async () => {
      const analysisFailure = { blockForAnalysisFailure: vi.fn(async () => {}) }
      const { coordinator, runner } = setup(task(), { analysisFailure, maxAnalysisAttempts: 3 })
      vi.mocked(runner.start).mockRejectedValue(new Error('timeout'))

      await expect(coordinator.handle(command())).rejects.toThrow('timeout')

      expect(analysisFailure.blockForAnalysisFailure).not.toHaveBeenCalled()
    })

    it('falha ao persistir o bloqueio não esconde o erro original da análise', async () => {
      const analysisFailure = { blockForAnalysisFailure: vi.fn(async () => { throw new Error('db indisponível') }) }
      const { coordinator, runner } = setup(task(), { analysisFailure, maxAnalysisAttempts: 1 })
      vi.mocked(runner.start).mockRejectedValue(new Error('Contrato do analista violado: subtasks ausentes'))

      await expect(coordinator.handle(command())).rejects.toThrow('Contrato do analista violado: subtasks ausentes')

      expect(analysisFailure.blockForAnalysisFailure).toHaveBeenCalled()
    })

    it('registra analysis_started e analysis_completed no caminho feliz', async () => {
      const eventos: { evento: string; ator?: string }[] = []
      const taskEvents = { record: vi.fn(async (_taskId: string, evento: string, ator?: string) => { eventos.push({ evento, ator }) }) }
      const { coordinator } = setup(task(), { taskEvents })

      await coordinator.handle(command())

      expect(eventos.map(e => e.evento)).toEqual(['analysis_started', 'analysis_completed'])
      expect(eventos.every(e => e.ator === 'motor')).toBe(true)
    })

    it('registra analysis_clarification quando o analista devolve perguntas', async () => {
      const eventos: string[] = []
      const taskEvents = { record: vi.fn(async (_taskId: string, evento: string) => { eventos.push(evento) }) }
      const { coordinator, runner } = setup(task(), { taskEvents })
      vi.mocked(runner.start).mockResolvedValue({ kind: 'questions', summary: 'preciso confirmar', questions: ['ok?'] })

      await coordinator.handle(command())

      expect(eventos).toEqual(['analysis_started', 'analysis_clarification'])
    })

    it('falha de auditoria não derruba o fluxo principal', async () => {
      const taskEvents = { record: vi.fn(async () => { throw new Error('db fora') }) }
      const { coordinator, runner } = setup(task(), { taskEvents })

      await coordinator.handle(command())

      expect(runner.start).toHaveBeenCalled()
    })
  })

  it('ignora tipos de mensagem que não são comandos de análise', async () => {
    const { coordinator, repository, runner } = setup()

    await coordinator.handle(command('PROGRAMMING_COMPLETED'))

    expect(repository.getTask).not.toHaveBeenCalled()
    expect(runner.start).not.toHaveBeenCalled()
  })

  // task-p2-1047, subtarefa 3: resume de tarefa terminal (caso real task-p6-1029:
  // completed + 0 subtarefas = closed) nunca pode ser no-op silencioso —
  // rejeição explícita com evento em tarefa_eventos + notificação no chat.
  describe('rejeição explícita de resume em tarefa terminal', () => {
    function rejectionSinks() {
      const eventos: Array<{ evento: string; payload: unknown }> = []
      const taskEvents = {
        record: vi.fn(async (_taskId: string, evento: string, _ator?: string, payload?: unknown) => {
          eventos.push({ evento, payload })
        }),
      }
      const resumeRejectionNotifier = { notifyResumeRejected: vi.fn(async () => {}) }
      return { eventos, taskEvents, resumeRejectionNotifier }
    }

    it('tarefa closed (completed + 0 subtarefas): evento resume_rejected_terminal + chat, sem iniciar análise', async () => {
      const { eventos, taskEvents, resumeRejectionNotifier } = rejectionSinks()
      const { coordinator, repository, runner, bus } = setup(
        task({ terminal: true, status: 'completed', subtaskCount: 0 }),
        { taskEvents, resumeRejectionNotifier },
      )
      const ignored = vi.fn()
      bus.on('EVENT_TASK_IGNORED', ignored)

      await coordinator.handle(command())

      expect(repository.claimAnalysis).not.toHaveBeenCalled()
      expect(runner.start).not.toHaveBeenCalled()
      expect(ignored).toHaveBeenCalled()
      const rejection = eventos.find(e => e.evento === 'resume_rejected_terminal')
      expect(rejection).toBeDefined()
      expect(rejection?.payload).toMatchObject({
        terminalStatus: 'completed', subtaskCount: 0, derivedStatus: 'closed',
      })
      expect(String((rejection?.payload as Record<string, unknown>).reason)).toContain('veredito')
      expect(resumeRejectionNotifier.notifyResumeRejected).toHaveBeenCalledWith('task-1', 'completed', 0)
    })

    it('caminho governado (política task_terminal) também gera rejeição explícita', async () => {
      const { eventos, taskEvents, resumeRejectionNotifier } = rejectionSinks()
      const { coordinator, runner, entries } = setupGoverned(
        task({ terminal: true, status: 'cancelled', subtaskCount: 0 }),
        { taskEvents, resumeRejectionNotifier },
      )

      await coordinator.handle(command())

      expect(runner.start).not.toHaveBeenCalled()
      expect(entries.some(entry => entry.reasonCode === 'task_terminal')).toBe(true)
      expect(eventos.some(e => e.evento === 'resume_rejected_terminal')).toBe(true)
      expect(resumeRejectionNotifier.notifyResumeRejected).toHaveBeenCalledWith('task-1', 'cancelled', 0)
    })

    it('falha do notificador não derruba o consumo (evento de auditoria permanece)', async () => {
      const { eventos, taskEvents } = rejectionSinks()
      const resumeRejectionNotifier = { notifyResumeRejected: vi.fn(async () => { throw new Error('chat indisponível') }) }
      const { coordinator } = setup(
        task({ terminal: true, status: 'failed', subtaskCount: 2 }),
        { taskEvents, resumeRejectionNotifier },
      )

      await expect(coordinator.handle(command())).resolves.toBeUndefined()

      expect(eventos.some(e => e.evento === 'resume_rejected_terminal')).toBe(true)
    })

    it('tarefa NÃO terminal não gera rejeição (fluxo normal preservado)', async () => {
      const { eventos, taskEvents, resumeRejectionNotifier } = rejectionSinks()
      const { coordinator, runner } = setup(task(), { taskEvents, resumeRejectionNotifier })

      await coordinator.handle(command())

      expect(runner.start).toHaveBeenCalled()
      expect(eventos.some(e => e.evento === 'resume_rejected_terminal')).toBe(false)
      expect(resumeRejectionNotifier.notifyResumeRejected).not.toHaveBeenCalled()
    })
  })

  // postdeploy-30836170 (plano-review-3/2651, subtarefa 1) — regressão do formato
  // histórico: mensagem SEM executionId mantém exatamente o id derivado anterior.
  describe('fábrica padrão de executionId', () => {
    it('mensagem sem executionId mantém o formato histórico exec-analyze-<taskId>-<messageId>-attempt-<n>', async () => {
      const { coordinator, repository, runner } = setup()
      const resume = createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', payload: {} })

      await coordinator.handle(resume)

      const esperado = `exec-analyze-task-1-${resume.messageId}-attempt-${resume.attempt || 1}`
      expect(repository.claimAnalysis).toHaveBeenCalledWith('task-1', esperado)
      expect(runner.start).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1' }), esperado)
    })

    it('executionId vazio ou em branco também cai no formato histórico', async () => {
      const { coordinator, repository, runner } = setup()
      const resumeVazia = createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: '', payload: {} })
      const resumeBranca = createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: '   ', payload: {} })

      await coordinator.handle(resumeVazia)

      const esperadoVazia = `exec-analyze-task-1-${resumeVazia.messageId}-attempt-${resumeVazia.attempt || 1}`
      expect(repository.claimAnalysis).toHaveBeenCalledWith('task-1', esperadoVazia)

      vi.mocked(repository.claimAnalysis).mockClear()
      await coordinator.handle(resumeBranca)

      const esperadoBranca = `exec-analyze-task-1-${resumeBranca.messageId}-attempt-${resumeBranca.attempt || 1}`
      expect(repository.claimAnalysis).toHaveBeenCalledWith('task-1', esperadoBranca)
    })

    it('mensagem com executionId presente é honrada (sem re-derivar formato histórico)', async () => {
      const { coordinator, repository } = setup()
      // Espelho do contrato do replay pós-recuperação (reconciliador → fila):
      // o mesmo executionId da análise recuperada chega na mensagem.
      const resume = createQueueMessage({ type: 'TASK_RESUME_REQUESTED', taskId: 'task-1', executionId: 'exec-recovery-868', payload: {} })

      await coordinator.handle(resume)

      expect(repository.claimAnalysis).toHaveBeenCalledWith('task-1', 'exec-recovery-868')
    })
  })
})
// @vitest-environment node
