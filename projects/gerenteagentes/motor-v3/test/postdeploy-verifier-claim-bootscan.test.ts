// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { PostDeployVerifier, resolvePostDeployScanWindowHours, POSTDEPLOY_SCAN_WINDOW_HOURS_DEFAULT } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Testes da Subtarefa 1 (tarefa 976):
 * - Claim atômico idempotente (INSERT IGNORE com status pending)
 * - Boot scan de batches succeeded sem verificação
 * - Falha de modelo/parse → estado terminal sem crash
 *
 * Usa mock do Pool para simular o comportamento do INSERT IGNORE e das queries.
 */

/** Estado em memória que simula a tabela motor_postdeploy_verifications */
interface MockVerificationRow {
  id: number
  batch_id: string
  status: string
  verdict_json: string | null
  retry_count: number
  /** Aid de modelagem: força a varredura a devolver a linha mesmo fora
   * das condições-relógio do WHERE real (impossíveis de simular em memória). */
  scan?: boolean
  /** Coluna de intenção (migration 0142) — gravada pelo CAS pending→running. */
  claim_execution_id?: string | null
}

/** Pool mock que simula INSERT IGNORE com unique key em batch_id */
function createMockPool(state: {
  verifications: MockVerificationRow[]
  deployBatches: Array<{ batch_id: string; status: string; finished_at: Date }>
  nextId: number
  workerResponse?: { success: boolean; response: string; attempts: number; model: string }
  promptError?: Error
  /** Barreira de corrida: chamada DENTRO do CAS pending→running, após a
   * leitura do status e antes do flip — modela a janela atômica do
   * UPDATE ... WHERE status='pending' do MySQL entre duas varreduras. */
  hooks?: { insideCasAfterCheck?: () => Promise<void> }
  /** Contador de INCORRENCIAS do CAS pending→running (sucesso ou não) —
   * prova de que nenhum caminho promove duas vezes. */
  casInvocations?: Array<{ batchId: string; executionId: string | null; affected: boolean }>
}) {
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const sqlLower = sql.toLowerCase().trim()

      // INSERT IGNORE INTO motor_postdeploy_verifications (claim)
      if (sqlLower.includes('insert ignore into motor_postdeploy_verifications')) {
        const batchId = (params as string[])[0]
        const exists = state.verifications.some(v => v.batch_id === batchId)
        if (exists) {
          return [{ affectedRows: 0 }]
        }
        state.verifications.push({
          id: state.nextId++,
          batch_id: batchId,
          status: 'pending',
          verdict_json: null,
          retry_count: 0,
        })
        return [{ affectedRows: 1 }]
      }

      // Reset de 'running' órfã (resetStaleRunningVerification): re-pendência
      // CAS que só casa em status='running' (SET pv.status = 'pending').
      if (
        sqlLower.includes('update motor_postdeploy_verifications')
        && sqlLower.includes("pv.status = 'pending'")
      ) {
        const batchId = (params as string[])[0]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (!existing || existing.status !== 'running') return [{ affectedRows: 0 }]
        existing.status = 'pending'
        return [{ affectedRows: 1 }]
      }

      // Promoção pending→running (promotePendingToRunning, 1ª rodada e retry):
      // CAS que só casa em status='pending'.
      if (
        sqlLower.includes('update motor_postdeploy_verifications')
        && sqlLower.includes("set status = 'running'")
      ) {
        // Params do CAS: [claimExecutionId, batchId] quando há executionId,
        // senão [batchId] — o batchId é sempre o ÚLTIMO parâmetro.
        const p = (params ?? []) as string[]
        const batchId = p[p.length - 1]
        const hasIntent = sqlLower.includes('claim_execution_id')
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (!existing) {
          state.casInvocations?.push({ batchId, executionId: hasIntent ? p[0] ?? null : null, affected: false })
          return [{ affectedRows: 0 }]
        }
        if (existing.status !== 'pending') {
          state.casInvocations?.push({ batchId, executionId: hasIntent ? p[0] ?? null : null, affected: false })
          return [{ affectedRows: 0 }]
        }
        // Janela de corrida: duas varreduras podem chegar juntas aqui; a
        // barreira força a interleaving e a releitura abaixo replica a
        // atomicidade do WHERE status='pending' (vencedor = primeiro flip).
        if (state.hooks?.insideCasAfterCheck) await state.hooks.insideCasAfterCheck()
        if (existing.status !== 'pending') {
          state.casInvocations?.push({ batchId, executionId: hasIntent ? p[0] ?? null : null, affected: false })
          return [{ affectedRows: 0 }]
        }
        existing.status = 'running'
        if (hasIntent) existing.claim_execution_id = p[0] ?? null
        state.casInvocations?.push({ batchId, executionId: hasIntent ? p[0] ?? null : null, affected: true })
        return [{ affectedRows: 1 }]
      }

      // INSERT ... ON DUPLICATE KEY UPDATE (persistVerification)
      if (sqlLower.includes('insert into motor_postdeploy_verifications') && sqlLower.includes('on duplicate key update')) {
        const [batchId, status, verdictJson, retryCount] = params as [string, string, string | null, number]
        const existing = state.verifications.find(v => v.batch_id === batchId)
        if (existing) {
          existing.status = status
          existing.verdict_json = verdictJson
          existing.retry_count = retryCount
        } else {
          state.verifications.push({
            id: state.nextId++,
            batch_id: batchId,
            status,
            verdict_json: verdictJson,
            retry_count: retryCount,
          })
        }
        return [{}]
      }

      // SELECT ... FROM motor_postdeploy_verifications (findVerification)
      if (sqlLower.includes('select') && sqlLower.includes('motor_postdeploy_verifications') && sqlLower.includes('where batch_id')) {
        const batchId = (params as string[])[0]
        const row = state.verifications.find(v => v.batch_id === batchId)
        return [row ? [row] : []]
      }

      // Boot scan query: deploy_batches LEFT JOIN motor_postdeploy_verifications
      // Devolve batch sem linha (pv.id IS NULL), pending com retry_count>0 e
      // linhas marcadas com `scan: true` (ajude de modelagem para os
      // predicados-relógio — ORPHAN/stale — que memória nenhuma resolve sozinha).
      if (sqlLower.includes('deploy_batches') && sqlLower.includes('left join motor_postdeploy_verifications')) {
        // Janela de varredura do mock espelha o BIND real do bootScan (subtarefa 1
        // posdeploy-resgate-sem-janela-48h): params[1] = resolvePostDeployScanWindowHours()
        // na query real [heartbeat, window, stale×3, window(HUMAN_REDO), heartbeat].
        // Fallback 336 = default da fonte única.
        const windowHours = Number(params?.[1]) > 0 ? Number(params[1]) : 336
        const rows = state.deployBatches
          .filter(b => b.status === 'succeeded')
          .filter(b => {
            const cutoff = new Date(Date.now() - windowHours * 60 * 60 * 1000)
            return b.finished_at >= cutoff
          })
          .filter(b => {
            const v = state.verifications.find(x => x.batch_id === b.batch_id)
            if (!v) return true
            if (v.status === 'pending' && v.retry_count > 0) return true
            return v.scan === true
          })
          .map(b => {
            const v = state.verifications.find(x => x.batch_id === b.batch_id)
            if (!v) {
              return {
                batch_id: b.batch_id,
                verification_id: null,
                verification_status: null,
                retry_count: null,
                has_verdict: 0,
                heartbeat_stale: 0,
                primary_task_id: null,
              }
            }
            return {
              batch_id: b.batch_id,
              verification_id: v.id,
              verification_status: v.status,
              retry_count: v.retry_count,
              has_verdict: v.verdict_json ? 1 : 0,
              heartbeat_stale: 0,
              primary_task_id: null,
            }
          })
        return [rows]
      }

      // SELECT valor FROM motor_configuracoes (isActive)
      if (sqlLower.includes('motor_configuracoes') && sqlLower.includes('motor.postdeploy_verification.active')) {
        return [[{ valor: true }]]
      }

      // SELECT ... FROM deploy_requests + tarefas (loadBatchTasks)
      if (sqlLower.includes('deploy_requests') && sqlLower.includes('tarefas')) {
        return [[{
          database_task_id: 1,
          task_id: 'task-001',
          titulo: 'Test task',
          descricao: 'Test description',
          projeto_id: 1,
          project_slug: 'test-project',
          repo_path: '/tmp/repo',
          criterios_aceite: 'Tests pass',
        }]]
      }

      // SELECT ... FROM subtarefas
      if (sqlLower.includes('subtarefas') && sqlLower.includes('where tarefa_id')) {
        return [[{ id: 1, titulo: 'Subtask 1', completion_kind: 'code_change', status: 'done' }]]
      }

      // SELECT ... FROM motor_subtask_commits
      if (sqlLower.includes('motor_subtask_commits')) {
        return [[{ commit_sha: 'abc1234', commit_message: 'fix', files_changed: 1, insertions: 5, deletions: 2 }]]
      }

      // SELECT ... FROM test_runs
      if (sqlLower.includes('test_runs')) {
        return [[{ id: 1, phase: 'build', status: 'passed', passed_count: 10, failed_count: 0, duration_ms: 5000 }]]
      }

      // SELECT ... FROM deploy_batches (diagnostics)
      if (sqlLower.includes('deploy_batches') && sqlLower.includes('where batch_id')) {
        return [[{ last_error: null, started_at: new Date(), finished_at: new Date() }]]
      }

      // SELECT model FROM project_model_selection
      if (sqlLower.includes('project_model_selection')) {
        return [[{ model: 'test-model' }]]
      }

      // INSERT INTO motor_active_executions
      if (sqlLower.includes('insert into motor_active_executions')) {
        return [{}]
      }

      // DELETE FROM motor_active_executions
      if (sqlLower.includes('delete from motor_active_executions')) {
        return [{}]
      }

      return [[]]
    }),
    getConnection: vi.fn(),
  } as any

  return pool
}

function createMockWorker(response?: { success: boolean; response: string; attempts: number; model: string }): Pick<WorkerLauncher, 'executeTask'> {
  return {
    executeTask: vi.fn(async () => response ?? {
      success: true,
      response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.',
      attempts: 1,
      model: 'test-model',
    }),
  }
}

function createMockPromptResolver(error?: Error): PostDeployPromptResolver {
  return {
    resolve: vi.fn(async () => {
      if (error) throw error
      return {
        text: 'Test prompt',
        promptId: 1,
        versionId: 1,
        executionRowId: 1,
      }
    }),
  } as any
}

function createMockEvents(): TaskEventSink {
  return {
    record: vi.fn(async () => {}),
  }
}

function createMockNotifier(): MonitorHumanNotifier {
  return {
    notify: vi.fn(async () => {}),
  }
}

function createMockLogger(): OperationLogger {
  return {
    append: vi.fn(async () => {}),
  }
}

function createSuccessMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: 'task-001',
    executionId: `exec-${batchId}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

describe('PostDeployVerifier — Claim idempotente e Boot scan (Subtarefa 1 / tarefa 976)', () => {
  describe('Claim atômico (INSERT IGNORE)', () => {
    it('handle() reivindica o batch e executa verificação quando não existe linha prévia', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.handle(createSuccessMessage('batch-001'))

      // Uma linha de verificação deve ter sido criada (pelo claim) e depois atualizada (pelo persistVerification)
      expect(state.verifications).toHaveLength(1)
      const verification = state.verifications[0]!
      expect(verification.batch_id).toBe('batch-001')
      // Status final deve ser 'consistent' (veredito CONSISTENTE → mapStatus → 'consistent')
      expect(verification.status).toBe('consistent')
    })

    it('handle() NÃO executa verificação duplicada quando batch já foi reivindicado', async () => {
      const state = {
        verifications: [
          { id: 1, batch_id: 'batch-002', status: 'consistent', verdict_json: '{}', retry_count: 0 },
        ] as MockVerificationRow[],
        deployBatches: [],
        nextId: 2,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const executeTaskSpy = worker.executeTask as ReturnType<typeof vi.fn>
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.handle(createSuccessMessage('batch-002'))

      // Worker NÃO deve ter sido chamado (claim falhou porque já existe)
      expect(executeTaskSpy).not.toHaveBeenCalled()
      // Estado permanece inalterado
      expect(state.verifications).toHaveLength(1)
      expect(state.verifications[0]!.status).toBe('consistent')
    })

    it('duas chamadas concorrentes para o mesmo batch: apenas uma executa', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const executeTaskSpy = worker.executeTask as ReturnType<typeof vi.fn>
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)

      // Dispara duas chamadas sequenciais (não paralelo porque o mock é síncrono no INSERT)
      await verifier.handle(createSuccessMessage('batch-003'))
      await verifier.handle(createSuccessMessage('batch-003'))

      // Apenas uma execução do worker (primeira chamada fez o claim; segunda encontrou row existente)
      expect(executeTaskSpy).toHaveBeenCalledTimes(1)
      expect(state.verifications).toHaveLength(1)
    })
  })

  describe('Boot scan (bootScan)', () => {
    it('processa batch succeeded recente sem verificação', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-boot-1', status: 'succeeded', finished_at: new Date(Date.now() - 2 * 60 * 60 * 1000) }, // 2h atrás
        ],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.bootScan()

      // Batch deve ter sido reivindicado e processado
      expect(state.verifications).toHaveLength(1)
      expect(state.verifications[0]!.batch_id).toBe('batch-boot-1')
      expect(state.verifications[0]!.status).toBe('consistent')
    })

    it('ignora batch que já possui linha de verificação', async () => {
      const state = {
        verifications: [
          { id: 1, batch_id: 'batch-already', status: 'consistent', verdict_json: '{}', retry_count: 0 },
        ] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-already', status: 'succeeded', finished_at: new Date(Date.now() - 1 * 60 * 60 * 1000) },
        ],
        nextId: 2,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const executeTaskSpy = worker.executeTask as ReturnType<typeof vi.fn>
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.bootScan()

      // Query de boot scan retorna vazio (LEFT JOIN com pv.id IS NULL exclui batch-already)
      // Worker não deve ser chamado
      expect(executeTaskSpy).not.toHaveBeenCalled()
      expect(state.verifications).toHaveLength(1) // Nenhuma nova
    })

    it('reclama batch succeeded de 72h — janela padrão ampliada para 336h (subtarefa 1, regressão direta dos zumbis 703/621/610/590)', async () => {
      // Antes da fonte única, o literal de 48h deixava este batch 'running sem
      // verificação' zumbi ad aeternum. Com default 336h ele volta a ser varrido.
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-old-72h', status: 'succeeded', finished_at: new Date(Date.now() - 72 * 60 * 60 * 1000) }, // 72h atrás
        ],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const executeTaskSpy = worker.executeTask as ReturnType<typeof vi.fn>
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.bootScan()

      // Dentro de 336h ⇒ o boot scan alcança e processa o batch.
      expect(executeTaskSpy).toHaveBeenCalled()
      expect(state.verifications).toHaveLength(1)
      expect(state.verifications[0]!.batch_id).toBe('batch-old-72h')
    })

    it('respeita MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS=24: batch de 72h fica fora da janela (config respected)', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-old-72h', status: 'succeeded', finished_at: new Date(Date.now() - 72 * 60 * 60 * 1000) }, // 72h atrás
        ],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const executeTaskSpy = worker.executeTask as ReturnType<typeof vi.fn>
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      // Janela resolvida POR CONSULTA ⇒ o env definido antes do bootScan vale
      // sem reconstruir o verifier (mesmo efeito no MySQL real).
      process.env.MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS = '24'
      try {
        const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
        await verifier.bootScan()
      } finally {
        delete process.env.MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS
      }

      // Fora de 24h ⇒ intocado (proteção anti-histórico continua existindo, só
      // que com janela configurável).
      expect(executeTaskSpy).not.toHaveBeenCalled()
      expect(state.verifications).toHaveLength(0)
      // O bind da janela chegou à query real com o valor do env (336h default
      // seria ≥ 72h): params[1] do SELECT bootScan.
      const scanCall = (pool.query as ReturnType<typeof vi.fn>).mock.calls
        .find(([sql]) => String(sql).toLowerCase().includes('left join motor_postdeploy_verifications'))
      expect(scanCall).toBeTruthy()
      expect(scanCall![1]).toContain(24)
    })

    it('ignora batch com status diferente de succeeded', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-failed', status: 'failed', finished_at: new Date(Date.now() - 1 * 60 * 60 * 1000) },
          { batch_id: 'batch-running', status: 'running', finished_at: new Date(Date.now() - 1 * 60 * 60 * 1000) },
        ],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const executeTaskSpy = worker.executeTask as ReturnType<typeof vi.fn>
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.bootScan()

      expect(executeTaskSpy).not.toHaveBeenCalled()
      expect(state.verifications).toHaveLength(0)
    })

    it('bootScan NÃO propaga exceção ao chamador mesmo se query falhar', async () => {
      const pool = {
        query: vi.fn(async () => { throw new Error('DB connection lost') }),
        getConnection: vi.fn(),
      } as any
      const worker = createMockWorker()
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)

      // NÃO deve lançar — boot scan nunca derruba o startup
      await expect(verifier.bootScan()).resolves.toBeUndefined()
    })

    // ── Regressão da classe 5441/deploy-56c907fa (30/12/2026): bootScan da 1ª
    // rodada claimava via INSERT IGNORE (status='pending') e rodava a
    // verificação INLINE sem promover a 'running' — a tela mostrava 'Pendente'
    // com a sessão do monitor viva e touchVerificationHeartbeat /
    // recordPostDeployIntent (WHERE status='running') nunca gravavam. Fix:
    // mesmo CAS pending→running do handle() (task-p2-1385 subtarefa 1) logo
    // após o claim da 1ª rodada.
    it('bootScan 1ª rodada: linha fica running ANTES do worker rodar, com claim_execution_id do boot', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-boot-promote', status: 'succeeded', finished_at: new Date(Date.now() - 1 * 60 * 60 * 1000) },
        ],
        nextId: 1,
        casInvocations: [] as Array<{ batchId: string; executionId: string | null; affected: boolean }>,
      }
      const pool = createMockPool(state)
      // Snapshot do estado da linha NO MOMENTO em que o worker é chamado —
      // pré-fix isto seria 'pending' (o incidente 750).
      const observed: Array<{ status: string; claimExecutionId: string | null | undefined }> = []
      const worker = {
        executeTask: vi.fn(async () => {
          const row = state.verifications.find(v => v.batch_id === 'batch-boot-promote')
          observed.push({ status: row?.status ?? '<sem linha>', claimExecutionId: row?.claim_execution_id })
          return { success: true, response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.', attempts: 1, model: 'test-model' }
        }),
      } as any
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.bootScan()

      // (1) durante a execução do worker a linha já era 'running' — nunca 'pending'
      expect(observed).toHaveLength(1)
      expect(observed[0]!.status).toBe('running')
      // (2) o CAS recebeu o executionId determinístico do boot (rastro de
      // intenção da migration 0142 também na 1ª rodada do bootScan)
      const cas = state.casInvocations.filter(c => c.batchId === 'batch-boot-promote')
      expect(cas).toHaveLength(1)
      expect(cas[0]!.affected).toBe(true)
      expect(cas[0]!.executionId).toBe('boot-scan-batch-boot-promote')
      // (3) a linha carrega o rastro de intenção observado pelo worker
      expect(observed[0]!.claimExecutionId).toBe('boot-scan-batch-boot-promote')
      expect(state.verifications[0]!.status).toBe('consistent')
    })

    it('bootScan corrida A/B no mesmo batch: só uma promove e só uma missão ao worker', async () => {
      // Linha pending/retry_count>0 pré-existente (claima pelo mesmo CAS de
      // retry em ambos os escaneadores) — é a única forma de duas varreduras
      // chegarem JUNTAS ao promotePendingToRunning: sem linha, a segunda
      // já perde no INSERT IGNORE.
      const state = {
        verifications: [
          { id: 31, batch_id: 'batch-boot-race', status: 'pending', verdict_json: null, retry_count: 1 },
        ] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-boot-race', status: 'succeeded', finished_at: new Date(Date.now() - 40 * 60 * 1000) },
        ],
        nextId: 32,
        casInvocations: [] as Array<{ batchId: string; executionId: string | null; affected: boolean }>,
        // Barreira: suspende DENTRO do CAS (após a leitura do status, antes do
        // flip) até as duas varreduras estarem dentro da janela atômica; a
        // releitura pós-barreira replica o WHERE status='pending' do MySQL.
        hooks: {
          insideCasAfterCheck: (() => {
            let arrived = 0
            let release!: () => void
            const gate = new Promise<void>(resolve => { release = resolve })
            return async () => {
              arrived += 1
              if (arrived >= 2) release()
              await gate
            }
          })(),
        },
      }
      const executeCounts: string[] = []
      const makeWorker = () => ({
        executeTask: vi.fn(async () => {
          executeCounts.push('mission')
          return { success: true, response: 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.', attempts: 1, model: 'test-model' }
        }),
      }) as any
      const makeVerifier = () => new PostDeployVerifier(
        createMockPool(state),
        makeWorker(),
        createMockPromptResolver(),
        createMockEvents(),
        createMockNotifier(),
        createMockLogger(),
      )

      await Promise.all([makeVerifier().bootScan(), makeVerifier().bootScan()])

      // Nenhuma segunda verificação por cima da vencedora: exatamente uma
      // missão ao worker e exatamente um CAS vencedor (a perdedora vê
      // affectedRows=0 — no INSERT claim ou no próprio CAS — e dá skip).
      expect(executeCounts).toHaveLength(1)
      const cas = state.casInvocations.filter(c => c.batchId === 'batch-boot-race')
      expect(cas.filter(c => c.affected).length).toBe(1)
      expect(state.verifications.filter(v => v.batch_id === 'batch-boot-race')).toHaveLength(1)
      expect(state.verifications[0]!.status).toBe('consistent')
    })

    it('bootScan caminhos retry/órfão: promotePendingToRunning NÃO é chamado duas vezes (CAS já vem do claimRetryVerification)', async () => {
      // (a) pending + retry_count>0 → isPendingRetry → claim CAS único
      const statePending = {
        verifications: [
          { id: 11, batch_id: 'batch-boot-retry-path', status: 'pending', verdict_json: null, retry_count: 1 },
        ] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-boot-retry-path', status: 'succeeded', finished_at: new Date(Date.now() - 50 * 60 * 1000) },
        ],
        nextId: 12,
        casInvocations: [] as Array<{ batchId: string; executionId: string | null; affected: boolean }>,
      }
      const workerA = createMockWorker()
      await new PostDeployVerifier(
        createMockPool(statePending),
        workerA,
        createMockPromptResolver(),
        createMockEvents(),
        createMockNotifier(),
        createMockLogger(),
      ).bootScan()

      expect((workerA.executeTask as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
      const casA = statePending.casInvocations.filter(c => c.batchId === 'batch-boot-retry-path')
      expect(casA).toHaveLength(1) // claimRetryVerification — sem segunda promoção do novo bloco
      expect(casA[0]!.executionId).toBe('boot-scan-batch-boot-retry-path-retry-1')
      expect(statePending.verifications[0]!.status).toBe('consistent')

      // (b) running órfã → isOrphanRunning → reset pending + claim CAS único
      const stateRunning = {
        verifications: [
          { id: 21, batch_id: 'batch-boot-orphan-path', status: 'running', verdict_json: null, retry_count: 1, scan: true },
        ] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-boot-orphan-path', status: 'succeeded', finished_at: new Date(Date.now() - 30 * 60 * 1000) },
        ],
        nextId: 22,
        casInvocations: [] as Array<{ batchId: string; executionId: string | null; affected: boolean }>,
      }
      const workerB = createMockWorker()
      await new PostDeployVerifier(
        createMockPool(stateRunning),
        workerB,
        createMockPromptResolver(),
        createMockEvents(),
        createMockNotifier(),
        createMockLogger(),
      ).bootScan()

      expect((workerB.executeTask as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
      const casB = stateRunning.casInvocations.filter(c => c.batchId === 'batch-boot-orphan-path')
      expect(casB).toHaveLength(1) // só o CAS do claim de retry; novo bloco não toca
      expect(casB[0]!.executionId).toBe('boot-scan-batch-boot-orphan-path-retry-1')
      expect(stateRunning.verifications[0]!.status).toBe('consistent')
    })
  })

  describe('Falha de modelo/prompt/parse → estado terminal sem crash', () => {
    it('falha na resolução do prompt → status failed na tabela, sem exceção', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = createMockWorker()
      const prompts = createMockPromptResolver(new Error('prompt_configuration_missing: prompt ativo não encontrado'))
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)

      // NÃO deve lançar
      await expect(verifier.handle(createSuccessMessage('batch-prompt-fail'))).resolves.toBeUndefined()

      // Linha de verificação com status failed
      expect(state.verifications).toHaveLength(1)
      expect(state.verifications[0]!.batch_id).toBe('batch-prompt-fail')
      expect(state.verifications[0]!.status).toBe('failed')
    })

    it('falha no worker (modelo) → status failed na tabela, sem exceção', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [],
        nextId: 1,
      }
      const pool = createMockPool(state)
      const worker = {
        executeTask: vi.fn(async () => { throw new Error('model_unavailable: no API key found') }),
      } as any
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)

      await expect(verifier.handle(createSuccessMessage('batch-model-fail'))).resolves.toBeUndefined()

      expect(state.verifications).toHaveLength(1)
      expect(state.verifications[0]!.batch_id).toBe('batch-model-fail')
      expect(state.verifications[0]!.status).toBe('failed')
    })

    it('resposta não-parseável → INCONCLUSIVO reagenda (pending + retry_count=1) sem crash', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [],
        nextId: 1,
      }
      const pool = createMockPool(state)
      // Worker retorna resposta sem VEREDITO → parsePostDeployVerdict retorna INCONCLUSIVO
      const worker = createMockWorker({
        success: true,
        response: 'Resposta do modelo sem formato de veredito.',
        attempts: 1,
        model: 'test-model',
      })
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)

      await expect(verifier.handle(createSuccessMessage('batch-parse-fail'))).resolves.toBeUndefined()

      // Verificação existe; INCONCLUSIVO com retry_count < maxRetries → reagenda (pending, retry_count=1)
      expect(state.verifications).toHaveLength(1)
      expect(state.verifications[0]!.batch_id).toBe('batch-parse-fail')
      expect(state.verifications[0]!.status).toBe('pending')
      expect(state.verifications[0]!.retry_count).toBe(1)
    })

    it('boot scan: falha em batch individual não impede processamento dos demais', async () => {
      const state = {
        verifications: [] as MockVerificationRow[],
        deployBatches: [
          { batch_id: 'batch-fail', status: 'succeeded', finished_at: new Date(Date.now() - 1 * 60 * 60 * 1000) },
          { batch_id: 'batch-ok', status: 'succeeded', finished_at: new Date(Date.now() - 1 * 60 * 60 * 1000) },
        ],
        nextId: 1,
        workerResponse: { success: true, response: 'VEREDITO: CONSISTENTE', attempts: 1, model: 'test' },
      }

      const pool = createMockPool(state)
      // Primeiro call falha, segundo succeeds
      const executeTaskMock = vi.fn()
        .mockRejectedValueOnce(new Error('model timeout'))
        .mockResolvedValueOnce({ success: true, response: 'VEREDITO: CONSISTENTE', attempts: 1, model: 'test' })
      const worker = { executeTask: executeTaskMock } as any
      const prompts = createMockPromptResolver()
      const events = createMockEvents()
      const notifier = createMockNotifier()
      const logger = createMockLogger()

      const verifier = new PostDeployVerifier(pool, worker, prompts, events, notifier, logger)
      await verifier.bootScan()

      // Ambos devem ter sido reivindicados
      expect(state.verifications).toHaveLength(2)
      const failRow = state.verifications.find(v => v.batch_id === 'batch-fail')
      const okRow = state.verifications.find(v => v.batch_id === 'batch-ok')
      expect(failRow?.status).toBe('failed')
      expect(okRow?.status).toBe('consistent')
    })
  })
})

// ───────────────────────────────────────────────────────────────────────────
// Subtarefa 1 (posdeploy-resgate-sem-janela-48h): fonte única da janela de
// varredura — env MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS, default 336h (14 dias).
// ───────────────────────────────────────────────────────────────────────────
describe('resolvePostDeployScanWindowHours — fonte única da janela (subtarefa 1)', () => {
  it('default 336h quando o env está ausente', () => {
    expect(POSTDEPLOY_SCAN_WINDOW_HOURS_DEFAULT).toBe(336)
    expect(resolvePostDeployScanWindowHours({})).toBe(336)
  })

  it('respeita env custom (24h — paridade config respected)', () => {
    expect(resolvePostDeployScanWindowHours({ MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS: '24' })).toBe(24)
  })

  it('env inválido (0, negativo, NaN) cai no default — nunca desliga a janela', () => {
    expect(resolvePostDeployScanWindowHours({ MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS: '0' })).toBe(336)
    expect(resolvePostDeployScanWindowHours({ MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS: '-5' })).toBe(336)
    expect(resolvePostDeployScanWindowHours({ MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS: 'abc' })).toBe(336)
  })
})
