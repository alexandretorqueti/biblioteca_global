// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { MonitorResolutionConsumer, TASK_BLOCKED_EVENT_TYPE } from '../src/monitor/index.js'
// Subtarefa 1 da tarefa monitor-solucoes-contagem-reuso-1 (2026-12-23): a assinatura
// determinística por classe vive no FailureSignature compartilhado; os cenários de
// dedupe dos testes mockados reproduzem esse mesmo material estável.
import { computeStableErrorSignature } from '../src/shared/failureSignature.js'
import { parseMonitorVerdict } from '../src/monitor/MonitorVerdictParser.js'
import { createQueueMessage, type QueueMessage } from '../src/queue/index.js'

/**
 * Regressão da subtarefa 3 (task-p2-1180 — documentação de soluções):
 * integração do catálogo no fluxo Monitor-Resolvedor.
 *
 * - missão recebe as soluções conhecidas (marcador `{solucoes_conhecidas}` ou
 *   apêndice "SOLUÇÕES CONHECIDAS");
 * - veredito RESOLVIDO → registerResolution (upsert por assinatura) +
 *   recordApplication vinculando solution_id → task/subtask + evento
 *   `monitor_solution_recorded` em tarefa_eventos;
 * - idempotência: redelivery do mesmo bloqueio não duplica application nem
 *   resolved_count (guarda de blockId + checagem de resolved_at);
 * - falha forçada no catálogo não impede TASK_UNBLOCKED/resolved_at
 *   (registro é best-effort, mesma política do safeRecord).
 */

const BLOCKER_ROW = {
  id: 45, tarefa_id: 886, subtarefa_id: 900,
  block_reason: 'deploy_failed', block_command: 'motor-v3:deploy:batch-1',
  block_excerpt: 'script blue-green informou falha',
}

const CONTEXT_ROW = {
  database_task_id: 886, task_id: 'task-p1-886', titulo: 'Documentação de soluções',
  projeto_id: 1, project_slug: 'biblioteca-global', repo_path: '/repo/biblioteca-global',
  branch_trabalho: 'base-desenvolvimento', build_command: 'npm run build',
  unit_test_command: 'npm test', agent_id: 'bibliotecaglobal', paused_at: null,
  funcionalidade_id: null, funcionalidade_slug: null,
}

interface CatalogRow {
  id: number
  error_signature: string
  error_summary: string
  solution_summary: string
  cause_detail: string | null
  correction_detail: string | null
  category: string | null
  resolved_by_agent: string | null
  resolved_by_model: string | null
  source_task_id: string | null
  source_subtask_id: number | null
  block_reason: string | null
  resolved_count: number
  block_event_id?: number | null
  first_seen_at: Date
  last_resolved_at: Date
}

function catalogRow(overrides: Partial<CatalogRow> = {}): CatalogRow {
  return {
    id: 7, error_signature: 's'.repeat(40), error_summary: 'erro conhecido',
    solution_summary: 'solucao conhecida', cause_detail: null, correction_detail: null,
    category: 'deploy_failed', resolved_by_agent: 'bibliotecaglobal', resolved_by_model: 'gpt-5.6-sol',
    source_task_id: 'task-antiga', source_subtask_id: null, block_reason: 'deploy_failed',
    block_event_id: null,
    resolved_count: 3, first_seen_at: new Date(), last_resolved_at: new Date(),
    ...overrides,
  }
}

interface EnvOptions {
  catalogRows?: CatalogRow[]
  /** true → `{solucoes_conhecidas}` fica de fora do template (apêndice é testado). */
  promptTemplate?: string
  unblockAffectedRows?: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  solutionsOverride?: any
}

function buildEnvironment(options: EnvOptions = {}) {
  const solutions: CatalogRow[] = options.catalogRows ?? []
  const applications: Array<Record<string, unknown>> = []
  const queries: Array<{ sql: string; params: unknown[]; via: 'pool' | 'connection' }> = []
  const state = { blockerResolved: false, inFlightBlockId: null as number | null }

  const answer = (normalized: string, params: unknown[], via: 'pool' | 'connection') => {
    queries.push({ sql: normalized, params, via })
    if (normalized.includes('FROM bloqueios b')) {
      return [state.blockerResolved ? [] : [BLOCKER_ROW], []]
    }
    if (normalized.includes('FROM tarefas t') && normalized.includes('projetos_captados')) {
      return [[CONTEXT_ROW], []]
    }
    if (normalized.includes('project_model_selection')) return [[{ model: 'gpt-5.6-sol', provider: 'openai' }], []]
    if (normalized.includes('FROM subtarefas')) return [[{ workspace_branch: 'motor-v3-work/sub-1184' }], []]
    if (normalized.includes('UPDATE bloqueios SET resolved_at')) {
      const hit = options.unblockAffectedRows ?? (state.blockerResolved ? 0 : 1)
      if (hit > 0) state.blockerResolved = true
      return [{ affectedRows: hit }, []]
    }
    if (normalized.includes('INSERT INTO motor_outbox')) return [{ affectedRows: 1, insertId: 1 }, []]
    if (normalized.includes('motor_active_executions')) return [{ affectedRows: 1 }, []]
    if (normalized.includes('block_event_id = ?') && normalized.includes('motor_error_solutions')) {
      // Idempotência por block_event_id (subtarefa 1): linha já registrada para o MESMO bloqueio.
      const targetBlockId = Number(params[0])
      const found = solutions.filter(row => row.block_event_id != null && Number(row.block_event_id) === targetBlockId)
      return [found.map(row => ({ id: row.id, resolved_count: row.resolved_count })), []]
    }
    if (normalized.includes('motor_error_solutions') && normalized.startsWith('SELECT id, resolved_count')) {
      const found = solutions.filter(row => row.error_signature === params[0])
      return [found.map(row => ({ id: row.id, resolved_count: row.resolved_count })), []]
    }
    if (normalized.includes('motor_error_solutions') && normalized.startsWith('SELECT id FROM')) {
      const found = solutions.filter(row => row.id === Number(params[0]))
      return [found, []]
    }
    if (normalized.includes('motor_error_solutions') && normalized.startsWith('SELECT')) {
      // lookupSimilar: assinatura exata primeiro, depois o restante do catálogo.
      const bySignature = solutions.filter(row => row.error_signature === params[0])
      return [bySignature.length > 0 ? bySignature : solutions, []]
    }
    if (normalized.includes('UPDATE motor_error_solutions')) {
      const row = solutions.find(item => item.id === Number(params[params.length - 1]))
      if (row) { row.resolved_count += 1; row.last_resolved_at = new Date() }
      return [{ affectedRows: row ? 1 : 0 }, []]
    }
    if (normalized.includes('INSERT INTO motor_error_solutions')) {
      const nextId = solutions.reduce((max, row) => Math.max(max, row.id), 0) + 1
      solutions.push(catalogRow({
        id: nextId,
        error_signature: String(params[0]),
        error_summary: String(params[1]),
        solution_summary: String(params[2]),
        category: (params[5] as string | null) ?? null,
        resolved_by_agent: (params[6] as string | null) ?? null,
        resolved_by_model: (params[7] as string | null) ?? null,
        source_task_id: (params[8] as string | null) ?? null,
        source_subtask_id: params[9] == null ? null : Number(params[9]),
        block_reason: (params[11] as string | null) ?? null,
        block_event_id: params[12] == null ? null : Number(params[12]),
        resolved_count: 1,
      }))
      return [{ affectedRows: 1, insertId: nextId }, []]
    }
    if (normalized.includes('FROM motor_solution_applications') && normalized.includes('applied_block_event_id')) {
      const targetSolutionId = Number(params[0])
      const targetBlockEventId = Number(params[1])
      const total = applications.filter(
        app => Number(app.solution_id) === targetSolutionId && Number(app.applied_block_event_id) === targetBlockEventId,
      ).length
      return [[{ total }], []]
    }
    if (normalized.includes('INSERT INTO motor_solution_applications')) {
      // Subtarefa 2 (monitor-solucoes-contagem-reuso-1): applied_block_event_id é a 5a coluna do INSERT.
      applications.push({
        solution_id: Number(params[0]), task_id: params[1], subtask_id: params[2],
        used_existing: Number(params[3]), applied_block_event_id: params[4] == null ? null : Number(params[4]),
        agent_name: params[5], model: params[6], note: params[7],
      })
      return [{ affectedRows: 1, insertId: applications.length }, []]
    }
    return [{ affectedRows: 1 }, []]
  }

  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(),
    query: vi.fn(async (sql: string, params?: unknown[]) => answer(String(sql).replace(/\s+/g, ' ').trim(), params ?? [], 'connection')),
  }
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => answer(String(sql).replace(/\s+/g, ' ').trim(), params ?? [], 'pool')),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const worktrees = { prepareIntegration: vi.fn(async () => ({ path: '/wt/integration', branch: 'motor-v3-work/int', baseCommit: 'abc' })) } as any
  const executeTask = vi.fn(async () => ({ success: true, attempts: 1, model: 'gpt-5.6-sol', response: VEREDITO_RESOLVIDO }))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const worker = { executeTask } as any
  const resolve = vi.fn(async () => ({
    text: options.promptTemplate ?? 'missao do monitor\nSOLUCOES:\n{solucoes_conhecidas}',
    promptId: 11, versionId: 50, executionRowId: 99,
  }))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prompts = { resolve } as any
  const events: Array<{ taskId: string; evento: string; payload: unknown }> = []
  const eventsSink = { record: vi.fn(async (taskId: string, evento: string, _ator?: string, payload?: unknown) => { events.push({ taskId, evento, payload }) }) }
  const notifier = { notify: vi.fn(async () => {}), notifyResolution: vi.fn(async () => {}) }

  const consumer = new MonitorResolutionConsumer(
    pool, worktrees, worker, prompts, eventsSink, undefined, undefined, notifier,
    options.solutionsOverride,
  )
  const outbox = (type: string) => queries.filter(q => q.sql.includes('INSERT INTO motor_outbox') && q.params[1] === type)
  return { consumer, pool, connection, queries, solutions, applications, events, executeTask, outbox, state, resolve, notifier }
}

const VEREDITO_RESOLVIDO = [
  'STATUS: RESOLVIDO',
  'ORIGEM: MOTOR',
  'CAUSA: Migration 0005 com sintaxe inválida no CREATE TRIGGER.',
  'CORREÇÃO: Reescrevi a migration sem a cláusula inválida e rodei o gate de novo.',
  'ERRO_RESUMIDO: deploy falhou na migration 0005 (sintaxe)',
  'SOLUCAO_RESUMIDA: corrigir sintaxe da migration 0005 e reexecutar o deploy',
  'MENSAGEM_CHAT: O deploy falhou por erro na migration. Corrigi o motor e refiz o deploy.',
].join('\n')

function blockedMessage(): QueueMessage {
  return createQueueMessage({
    type: TASK_BLOCKED_EVENT_TYPE,
    taskId: 'task-p1-886',
    executionId: 'exec-block-1',
    payload: { blockReason: BLOCKER_ROW.block_reason, blockId: BLOCKER_ROW.id, databaseTaskId: 886 },
  })
}

describe('MonitorResolutionConsumer — integração com o catálogo de soluções (task-p2-1180)', () => {
  it('veredito RESOLVIDO com ERRO_RESUMIDO/SOLUCAO_RESUMIDA cria linha no catálogo e application vinculada à tarefa/subtarefa', async () => {
    const env = buildEnvironment()

    await env.consumer.handle(blockedMessage())

    expect(env.solutions).toHaveLength(1)
    const row = env.solutions[0]
    expect(row.error_summary).toBe('deploy falhou na migration 0005 (sintaxe)')
    expect(row.solution_summary).toBe('corrigir sintaxe da migration 0005 e reexecutar o deploy')
    expect(row.resolved_count).toBe(1)
    expect(row.resolved_by_agent).toBe('bibliotecaglobal')
    expect(row.resolved_by_model).toBe('gpt-5.6-sol')

    expect(env.applications).toHaveLength(1)
    expect(env.applications[0]).toMatchObject({
      solution_id: row.id, task_id: 'task-p1-886', subtask_id: 900, used_existing: 0,
      agent_name: 'bibliotecaglobal', model: 'gpt-5.6-sol',
    })

    const recorded = env.events.find(event => event.evento === 'monitor_solution_recorded')
    expect(recorded).toBeDefined()
    expect(recorded!.taskId).toBe('task-p1-886')
    expect(recorded!.payload).toMatchObject({ solutionId: row.id, usedExisting: false, signature: row.error_signature })
    expect(String((recorded!.payload as { signature: string }).signature)).toMatch(/^[0-9a-f]{40}$/)

    // Ordem de grandeza do fluxo: desbloqueio vem antes do registro (best-effort).
    const names = env.events.map(event => event.evento)
    expect(names).toEqual(['monitor_resolution_started', 'monitor_resolution_finished', 'monitor_resolution_unblocked', 'monitor_solution_recorded'])
    expect(env.outbox('TASK_UNBLOCKED')).toHaveLength(1)
  })

  // Subtarefa 7 (task-p2-1180): resolução efetiva notifica o chat com o resumo
  // da solução registrada e âncora para a tela Erros e Soluções.
  it('application registrada dispara notifyResolution com resumo da solução e bloqueio', async () => {
    const env = buildEnvironment()

    await env.consumer.handle(blockedMessage())

    expect(env.notifier.notifyResolution).toHaveBeenCalledOnce()
    expect(env.notifier.notifyResolution.mock.calls[0][0]).toMatchObject({
      taskId: 'task-p1-886',
      solutionId: env.solutions[0].id,
      solutionSummary: 'corrigir sintaxe da migration 0005 e reexecutar o deploy',
      errorSummary: 'deploy falhou na migration 0005 (sintaxe)',
      blockId: BLOCKER_ROW.id,
      usedExisting: false,
      agent: 'bibliotecaglobal',
      model: 'gpt-5.6-sol',
    })
  })

  it('falha no catálogo (sem application) não dispara mensagem de resolução', async () => {
    const env = buildEnvironment({
      solutionsOverride: {
        lookupSimilar: vi.fn(async () => []),
        registerResolution: vi.fn(async () => { throw new Error('catalogo fora do ar') }),
        recordApplication: vi.fn(async () => false),
        solutionExists: vi.fn(async () => false),
      },
    })

    await env.consumer.handle(blockedMessage())

    expect(env.outbox('TASK_UNBLOCKED')).toHaveLength(1)
    expect(env.notifier.notifyResolution).not.toHaveBeenCalled()
  })

  it('segunda resolução com a mesma assinatura incrementa resolved_count e registra nova application, sem segunda linha de catálogo', async () => {
    // Assinatura determinística por CLASSE (subtarefa 1): category/block_reason do
    // bloqueio + token do FailureSignature compartilhado sobre o texto disponível.
    const signature = computeStableErrorSignature({ category: BLOCKER_ROW.block_reason, blockReason: BLOCKER_ROW.block_reason, text: 'deploy falhou na migration 0005 (sintaxe)' })
    const env = buildEnvironment({
      catalogRows: [catalogRow({ id: 7, error_signature: signature, resolved_count: 1 })],
    })

    await env.consumer.handle(blockedMessage())

    expect(env.solutions).toHaveLength(1)
    expect(env.solutions[0].id).toBe(7)
    expect(env.solutions[0].resolved_count).toBe(2)
    expect(env.applications).toHaveLength(1)
    expect(env.applications[0]).toMatchObject({ solution_id: 7, used_existing: 0 })
    const recorded = env.events.find(event => event.evento === 'monitor_solution_recorded')
    expect(recorded!.payload).toMatchObject({ solutionId: 7, usedExisting: false, signature })
  })

  it('redelivery do mesmo bloqueio não duplica registro nem contador (guarda resolved_at)', async () => {
    const env = buildEnvironment()

    await env.consumer.handle(blockedMessage())
    // Segunda entrega da MESMA mensagem: bloqueio já com resolved_at → nada roda.
    await env.consumer.handle(blockedMessage())

    expect(env.executeTask).toHaveBeenCalledTimes(1)
    expect(env.solutions).toHaveLength(1)
    expect(env.solutions[0].resolved_count).toBe(1)
    expect(env.applications).toHaveLength(1)
    expect(env.outbox('TASK_UNBLOCKED')).toHaveLength(1)
    expect(env.events.filter(event => event.evento === 'monitor_solution_recorded')).toHaveLength(1)
  })

  it('corrida benigna: UPDATE resolved_at sem efeito (outro fluxo resolveu) não registra application', async () => {
    const env = buildEnvironment({ unblockAffectedRows: 0 })

    await env.consumer.handle(blockedMessage())

    expect(env.applications).toHaveLength(0)
    expect(env.solutions).toHaveLength(0)
    expect(env.events.some(event => event.evento === 'monitor_solution_recorded')).toBe(false)
  })

  it('soluções conhecidas entram na missão via marcador {solucoes_conhecidas}', async () => {
    const env = buildEnvironment({
      catalogRows: [catalogRow({ id: 7, error_summary: 'deploy falhou na migration', solution_summary: 'reescrever migration', resolved_count: 4 })],
      promptTemplate: 'missao do monitor\nSOLUCOES:\n{solucoes_conhecidas}',
    })

    await env.consumer.handle(blockedMessage())

    const [, missionText] = env.executeTask.mock.calls[0] as unknown as [unknown, string]
    expect(missionText).not.toContain('{solucoes_conhecidas}')
    expect(missionText).toContain('#7 | deploy falhou na migration | reescrever migration | resolucoes: 4')
  })

  it('sem marcador no template, o bloco é acrescentado ao final; catálogo vazio deixa a missão intacta', async () => {
    const withRows = buildEnvironment({
      catalogRows: [catalogRow({ id: 9 })],
      promptTemplate: 'missao sem marcador',
    })
    await withRows.consumer.handle(blockedMessage())
    const [, textWithRows] = withRows.executeTask.mock.calls[0] as unknown as [unknown, string]
    expect(textWithRows).toContain('SOLUÇÕES CONHECIDAS')
    expect(textWithRows.startsWith('missao sem marcador')).toBe(true)

    const empty = buildEnvironment({ catalogRows: [], promptTemplate: 'missao sem marcador' })
    await empty.consumer.handle(blockedMessage())
    const [, textEmpty] = empty.executeTask.mock.calls[0] as unknown as [unknown, string]
    expect(textEmpty).toBe('missao sem marcador')
  })

  it('SOLUCAO_UTILIZADA_ID apontando para linha existente → application com used_existing=1 no id indicado', async () => {
    const signature = computeStableErrorSignature({ category: BLOCKER_ROW.block_reason, blockReason: BLOCKER_ROW.block_reason, text: 'outro erro completamente distinto' })
    const env = buildEnvironment({
      catalogRows: [catalogRow({ id: 7, error_signature: signature })],
    })
    const beforeLastResolvedAt = env.solutions[0]!.last_resolved_at
    env.executeTask.mockResolvedValueOnce({
      success: true, attempts: 1, model: 'gpt-5.6-sol',
      response: [
        'STATUS: RESOLVIDO',
        'ORIGEM: MOTOR',
        'ERRO_RESUMIDO: deploy falhou com erro novo de permissoes',
        'SOLUCAO_RESUMIDA: aplicar chmod e repetir o gate',
        'SOLUCAO_UTILIZADA_ID: 7',
      ].join('\n'),
    } as never)

    await env.consumer.handle(blockedMessage())

    expect(env.applications).toHaveLength(1)
    expect(env.applications[0]).toMatchObject({ solution_id: 7, used_existing: 1, subtask_id: 900 })
    // Subtarefa 2 (monitor-solucoes-contagem-reuso-1): a aplicação carrega a trilha do bloqueio que motivou o reuso.
    expect(env.applications[0].applied_block_event_id).toBe(BLOCKER_ROW.id)
    const recorded = env.events.find(event => event.evento === 'monitor_solution_recorded')
    expect(recorded!.payload).toMatchObject({ solutionId: 7, usedExisting: true })
    expect(Object.keys(recorded!.payload as Record<string, unknown>).sort()).toEqual(['signature', 'solutionId', 'usedExisting'])
    // Application carrega a referência ao id indicado no veredito.
    expect(String(env.applications[0].note)).toContain('solucao_utilizada_id=7')

    // Subtarefa corretiva pós-deploy (decisão antecipada): o reuso não registra nada novo —
    // nenhuma linha espúria é criada; o único incremento de resolved_count vem do
    // recordReapplicationCount na linha reaplicada (#7: 3 → 4), exatamente +1 por bloqueio.
    expect(env.solutions).toHaveLength(1)
    expect(env.solutions[0]).toMatchObject({ id: 7, resolved_count: 4 })
    expect(env.solutions[0]!.last_resolved_at).toBeInstanceOf(Date)
    if (beforeLastResolvedAt instanceof Date) {
      expect(env.solutions[0]!.last_resolved_at!.getTime()).toBeGreaterThanOrEqual(beforeLastResolvedAt.getTime())
    }
  })

  it('reuso com assinatura DIFERENTE da linha usedSolutionId (caso real #25/#worker_exhausted): catálogo inalterado e só a reaplicada incrementa (+1)', async () => {
    // Assinatura determinística da classe do BLOQUEIO atual — deliberadamente distinta
    // da assinatura guardada na linha reaplicada. Em produção essa divergência existe:
    // ex.: bloqueio `worker_exhausted`/`subtask_terminal_failure` reusando solução #25
    // (`development_completion_protocol_exhausted`) ou `deploy_failed` reusando #3 vs #24.
    const assinaturaBloqueioAtual = computeStableErrorSignature({ category: BLOCKER_ROW.block_reason, blockReason: BLOCKER_ROW.block_reason, text: 'nenhum material reconhecível de run' })
    const env = buildEnvironment({
      catalogRows: [
        catalogRow({ id: 7, error_signature: 's'.repeat(40), resolved_count: 3 }),
        catalogRow({ id: 24, error_signature: assinaturaBloqueioAtual, resolved_count: 5 }),
      ],
    })
    env.executeTask.mockResolvedValueOnce({
      success: true, attempts: 1, model: 'gpt-5.6-sol',
      response: [
        'STATUS: RESOLVIDO',
        'ORIGEM: MOTOR',
        'ERRO_RESUMIDO: falha nova com texto não-classificável',
        'SOLUCAO_RESUMIDA: reaplicar a solução indicada no veredito',
        'SOLUCAO_UTILIZADA_ID: 7',
      ].join('\n'),
    } as never)

    await env.consumer.handle(blockedMessage())

    // Critério central do Finding (b): o catálogo NÃO ganha linha espúria — um upsert por
    // assinatura divergente criaria uma terceira linha ou incrementaria #24.
    expect(env.solutions).toHaveLength(2)
    // A linha reaplicada é quem sobe exatamente +1 (3 → 4); nenhuma outra classe se move.
    const reaplicada = env.solutions.find(row => row.id === 7)!
    const outraClasse = env.solutions.find(row => row.id === 24)!
    expect(reaplicada.resolved_count).toBe(4)
    expect(outraClasse.resolved_count).toBe(5)

    // Trilha de auditoria: nenhum INSERT/UPDATE do registro (registerResolution é pulado
    // quando usedSolutionId resolve para linha existente); o único UPDATE de resolved_count
    // toca a própria reaplicada (#7), nunca a assinatura da resolução atual (#24).
    expect(env.queries.some(q => q.sql.includes('INSERT INTO motor_error_solutions'))).toBe(false)
    const updatesContagem = env.queries.filter(q => q.sql.includes('UPDATE motor_error_solutions') && q.params.at(-1) !== undefined)
      .map(q => Number(q.params.at(-1)))
    expect(updatesContagem.every(id => id === 7)).toBe(true)

    // Aplicação íntegra no caminho de reuso, com trilha do bloqueio que motivou o reuso.
    expect(env.applications).toHaveLength(1)
    expect(env.applications[0]).toMatchObject({ solution_id: 7, used_existing: 1, applied_block_event_id: BLOCKER_ROW.id })
  })

  it('exceção forçada no catálogo não impede TASK_UNBLOCKED nem o resolved_at', async () => {
    const boom = {
      lookupSimilar: vi.fn(async () => { throw new Error('catalogo fora do ar') }),
      registerResolution: vi.fn(async () => { throw new Error('catalogo fora do ar') }),
      // Subtarefa 2 (monitor-solucoes-contagem-reuso-1): o contrato novo de reuso também falha — o fluxo segue íntegro.
      recordReapplicationCount: vi.fn(async () => { throw new Error('catalogo fora do ar') }),
      recordApplication: vi.fn(async () => { throw new Error('catalogo fora do ar') }),
    }
    const env = buildEnvironment({ solutionsOverride: boom })

    await expect(env.consumer.handle(blockedMessage())).resolves.toBeUndefined()

    const update = env.queries.find(q => q.sql.includes('UPDATE bloqueios SET resolved_at'))
    expect(update).toBeDefined()
    expect(env.outbox('TASK_UNBLOCKED')).toHaveLength(1)
    expect(env.connection.commit).toHaveBeenCalled()
    expect(env.events.some(event => event.evento === 'monitor_solution_recorded')).toBe(false)
    // A missão rodou mesmo com a consulta ao catálogo quebrada.
    expect(env.executeTask).toHaveBeenCalledOnce()
  })

  it('resumo derivado de CAUSA/CORREÇÃO quando headers opcionais ausentes (fallback com truncagem, used_existing=false)', async () => {
    const env = buildEnvironment()
    env.executeTask.mockResolvedValueOnce({
      success: true, attempts: 1, model: 'gpt-5.6-sol',
      response: [
        'STATUS: RESOLVIDO',
        'ORIGEM: DEV',
        `CAUSA: ${'x'.repeat(700)}`,
        `CORREÇÃO: ${'y'.repeat(1200)}`,
      ].join('\n'),
    } as never)

    await env.consumer.handle(blockedMessage())

    const verdict = parseMonitorVerdict([
      'STATUS: RESOLVIDO', `CAUSA: ${'x'.repeat(700)}`, `CORREÇÃO: ${'y'.repeat(1200)}`,
    ].join('\n'))
    expect(verdict.errorSummary.length).toBeLessThanOrEqual(500)
    expect(verdict.solutionSummary.length).toBeLessThanOrEqual(1000)
    expect(verdict.usedSolutionId).toBeNull()

    expect(env.solutions).toHaveLength(1)
    expect(env.solutions[0].error_summary.length).toBeLessThanOrEqual(500)
    expect(env.applications[0]).toMatchObject({ used_existing: 0 })
    const recorded = env.events.find(event => event.evento === 'monitor_solution_recorded')
    expect(recorded!.payload).toMatchObject({ usedExisting: false })
  })
})

describe('parseMonitorVerdict — headers opcionais do catálogo (task-p2-1180)', () => {
  it('aceita novos headers em qualquer caixa e sem acento, tolerando texto extra', () => {
    const verdict = parseMonitorVerdict([
      'texto solto antes',
      'status: resolvido',
      'origem: DEV',
      'erro_resumido: gate de testes reprovou',
      'solucao_resumida: ajustar fixture do gate',
      'SOLUCAO_UTILIZADA_ID: #12',
      'CAUSA: algo',
    ].join('\n'))
    expect(verdict.parseable).toBe(true)
    expect(verdict.status).toBe('RESOLVIDO')
    expect(verdict.errorSummary).toBe('gate de testes reprovou')
    expect(verdict.solutionSummary).toBe('ajustar fixture do gate')
    expect(verdict.usedSolutionId).toBe(12)
  })

  it('headers ausentes → fallback CAUSA/CORREÇÃO e usedSolutionId null', () => {
    const verdict = parseMonitorVerdict('STATUS: RESOLVIDO\nORIGEM: MOTOR\nCAUSA: causa curta\nCORREÇÃO: correção curta')
    expect(verdict.errorSummary).toBe('causa curta')
    expect(verdict.solutionSummary).toBe('correção curta')
    expect(verdict.usedSolutionId).toBeNull()
  })

  it('SOLUCAO_UTILIZADA_ID não numérico é ignorado', () => {
    const verdict = parseMonitorVerdict('STATUS: RESOLVIDO\nSOLUCAO_UTILIZADA_ID: nenhuma')
    expect(verdict.usedSolutionId).toBeNull()
  })
})
