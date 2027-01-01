// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

/** Captura da decisão MANUAL via events.record injetado nos mocks. */
const recordedEvents: Array<{ key: string; evento: string; payload: Record<string, unknown> }> = []

import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { Pool } from 'mysql2/promise'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Subtarefa 3 da correção pós-deploy de 1469 (finding do monitor): fallback de
 * deploy_kind no PostDeployVerifier. Payload SEM deployKind não pode mais ser a
 * única fonte da decisão MANUAL vs auditoria automática — o resolver interno
 * (`resolveDeployKindForBatch`, via DEPLOY_KIND_BY_BATCH_SQL batch→tarefa→projeto)
 * consulta projeto_motor_config.deploy_kind em reentradas/retries/bootScan/resume.
 * Pool fake com query() roteada por SQL (padrão dos suites postdeploy-*, sem banco real).
 */

interface MockState {
  /** Valor de projeto_motor_config.deploy_kind devolvido pela query do fallback (undefined = linha ausente). */
  configDeployKind: string | null | undefined
  /** Simula falha da query de fallback (fail-open ⇒ automático, nunca trava). */
  failConfigQuery?: boolean
  sqls: string[]
}

function createState(overrides?: Partial<MockState>): MockState {
  return { configDeployKind: undefined, ...overrides, sqls: [] }
}

function createMocks(state: MockState) {
  recordedEvents.length = 0
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      state.sqls.push(sql)
      const s = sql.toLowerCase().trim()

      // isActive() — flag independente do pós-deploy.
      if (s.includes('motor.postdeploy_verification.active')) return [[{ valor: true }]]

      // Gate pipeline_idle → resolvePostDeployGate/postDeployRequiresIdleQuery.
      if (s.includes("chave = 'motor.postdeploy.require_idle'")) return [[{ valor: 'false' }]]

      // Fallback DEPLOY_KIND_BY_BATCH_SQL (batch→tarefa→projeto). O SQL contém o alias `pmc.deploy_kind`.
      if (s.includes('pmc.deploy_kind')) {
        if (state.failConfigQuery) throw new Error('ER_NO_DB_ERROR simulado')
        if (state.configDeployKind === undefined) return [[]] // linha ausente ⇒ NÃO-manual por default.
        return [[{ deploy_kind: state.configDeployKind }]]
      }

      // Lane capacity — sessões vivas sem lease (gate R3): vazio ⇒ tem capacidade.
      if (s.includes('monitor_session_key')) return [[]]

      // Claim atômico INSERT IGNORE.
      if (s.includes('insert ignore into motor_postdeploy_verifications')) return [{ affectedRows: 1 }]

      // findVerification / promoções pending↔running / persistência terminal.
      if (s.includes('motor_postdeploy_verifications') && s.startsWith('select')) return [[]]
      if (s.includes('update motor_postdeploy_verifications')) return [{ affectedRows: 1 }]
      if (s.includes('insert into motor_postdeploy_verifications')) return [{}]

      // Cadeia de modelos do worker (não exercida nos cenários manuais; genérico seguro).
      if (s.includes('project_model_selection')) return [[{ model: 'test-model' }]]

      // loadBatchTasks e afins: linhas mínimas para o caminho automático seguir vivo.
      if (s.includes('deploy_requests') && s.includes('tarefas')) {
        return [[{ database_task_id: 1, task_id: 'task-001', titulo: 'Teste', descricao: 'd', projeto_id: 1, project_slug: 'p', repo_path: '/tmp/r', criterios_aceite: null }]]
      }
      if (s.includes('subtarefas') && s.includes('where tarefa_id')) {
        return [[{ id: 1, titulo: 'Sub', completion_kind: 'analysis', status: 'done' }]]
      }
      if (s.includes('motor_subtask_commits')) {
        return [[{ commit_sha: 'abc1234', commit_message: 'fix', files_changed: 1, insertions: 5, deletions: 2 }]]
      }

      return [[]]
    }),
    getConnection: vi.fn(() => undefined),
  } as unknown as Pool

  const prompts = { resolve: vi.fn(async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 })) } as unknown as PostDeployPromptResolver
  const events = { record: vi.fn(async (key: string, evento: string, _actor: string, payload: Record<string, unknown>) => { recordedEvents.push({ key, evento, payload }) }) } as unknown as TaskEventSink
  const notifier = { notify: vi.fn(async () => {}) } as unknown as MonitorHumanNotifier
  const logger = { append: vi.fn(async () => {}) } as unknown as OperationLogger
  // Worker mínimo realista para o caminho automático não explodir no resultado:
  // os cenários deste arquivo assertam a DECISÃO manual-vs-automática e que nada trava,
  // não o conteúdo do veredito da sessão.
  const worker = {
    executeTask: vi.fn(async () => ({ success: true, response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.', attempts: 1, model: 'test-model', error: null })),
  } as unknown as Pick<WorkerLauncher, 'executeTask'>

  // Ordens posicionais do construtor (mesma convenção dos suites irmãos): pool primeiro.
  const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
  return { verifier, pool }
}

function successMessage(batchId: string, opts?: { deployKind?: string; retry?: boolean }): QueueMessage {
  return {
    messageId: `msg-${batchId}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: `exec-${batchId}`,
    timestamp: new Date().toISOString(),
    payload: { batchId, ...(opts?.deployKind ? { deployKind: opts.deployKind } : {}), ...(opts?.retry ? { retry: true } : {}) },
    attempt: 1,
  }
}

const internalsOf = (verifier: PostDeployVerifier) => verifier as unknown as {
  resolveDeployKindForBatch(batchId: string, message: QueueMessage): Promise<string | null>
}

describe('PostDeployVerifier — fallback de deploy_kind (resolveDeployKindForBatch)', () => {
  it('payload SEM deployKind + config manual ⇒ caminho MANUAL (evento postdeploy_manual_verification_required e verificação terminal consistente/MANUAL)', async () => {
    const state = createState({ configDeployKind: 'manual' })
    const { verifier } = createMocks(state)

    await verifier.handle(successMessage('batch-fallback-manual'))

    // Evidência da decisão MANUAL via resolver interno.
    expect(recordedEvents.some(e => e.evento === 'postdeploy_manual_verification_required')).toBe(true)
    // Consulta ao fallback foi executada (a decisão NÃO veio só do payload).
    expect(state.sqls.some(s => s.toLowerCase().includes('pmc.deploy_kind'))).toBe(true)
  })

  it("payload SEM deployKind + config 'script' ⇒ auditoria automática (sem evento manual)", async () => {
    const state = createState({ configDeployKind: 'script' })
    const { verifier } = createMocks(state)

    await internalsOf(verifier).resolveDeployKindForBatch('batch-cfg-script', successMessage('batch-cfg-script'))
      .then(kind => expect(kind).not.toBe('manual'))

    // Caminho handle() completo também não decide MANUAL.
    recordedEvents.length = 0
    await verifier.handle(successMessage('batch-cfg-script-2'))
    expect(recordedEvents.some(e => e.evento === 'postdeploy_manual_verification_required')).toBe(false)
  })

  it("payload SEM deployKind + config 'blue-green-api' ⇒ automático; linha ausente/NULL ⇒ NÃO-manual por default", async () => {
    const stateBlue = createState({ configDeployKind: 'blue-green-api' })
    const kindBlue = await internalsOf(createMocks(stateBlue).verifier).resolveDeployKindForBatch('b1', successMessage('b1'))
    expect(['blue-green-api']).toContain(kindBlue ?? '')

    const stateNull = createState({ configDeployKind: null })
    expect(await internalsOf(createMocks(stateNull).verifier).resolveDeployKindForBatch('b2', successMessage('b2'))).toBe(null)

    const stateAbsent = createState({}) // sem linha na config.
    expect(await internalsOf(createMocks(stateAbsent).verifier).resolveDeployKindForBatch('b3', successMessage('b3'))).toBe(null)
  })

  it("payload com deployKind explícito PREVALECE sobre a config ('manual' no payload mesmo com config script)", async () => {
    const state = createState({ configDeployKind: 'script' })
    const verifier = createMocks(state).verifier

    recordedEvents.length = 0
    await verifier.handle(successMessage('batch-payload-wins', { deployKind: 'manual' }))
    expect(recordedEvents.some(e => e.evento === 'postdeploy_manual_verification_required')).toBe(true)
    // Precedência do payload: nem chega a consultar o fallback (fromPayload==='manual').
    expect(state.sqls.some(s => s.toLowerCase().includes('pmc.deploy_kind'))).toBe(false)
  })

  it('erro na query de fallback ⇒ automático + NÃO trava (fail-open)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const state = createState({ failConfigQuery: true })
      const verifier = createMocks(state).verifier

      // Resolver direto: falha vira null (não-manual), sem lançar.
      await expect(internalsOf(verifier).resolveDeployKindForBatch('b-fail', successMessage('b-fail')))
        .resolves.toBe(null)

      // handle() completo não explode nem decide MANUAL pela consulta quebrada.
      recordedEvents.length = 0
      await verifier.handle(successMessage('batch-fallback-error'))
      expect(recordedEvents.some(e => e.evento === 'postdeploy_manual_verification_required')).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("valor fora do ENUM ('desconhecido') é tratado como ausente — nunca inventa decisão humana", async () => {
    const state = createState({ configDeployKind: 'banana' })
    expect(await internalsOf(createMocks(state).verifier).resolveDeployKindForBatch('b4', successMessage('b4'))).toBe(null)
  })
})
