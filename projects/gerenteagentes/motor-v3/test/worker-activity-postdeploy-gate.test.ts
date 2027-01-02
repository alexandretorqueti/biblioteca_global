// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { WorkerActivityService } from '../src/status/WorkerActivity.js'
import { PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { WorkerLauncher } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'
import type { OperationLogger } from '../src/commands/index.js'

/**
 * Subtarefa 3 da correção pós-deploy de 1469 — regressões dos DOIS consumidores do
 * gate `resolvePostDeployGate` COM O RESOLVER REAL (`src/shared/motorIdlePredicate`)
 * e pool fake roteado por SQL (sem banco real):
 *  - WorkerActivity.readPostDeployActivity → card Pós Deploy ('waiting_motor'|'idle');
 *  - PostDeployVerifier.pipelineIsIdleForPostDeploy → gate de início da auditoria.
 * Cenários: (C) require_idle=false ⇒ flag_off em ambos MESMO com o SQL isMotorIdle
 * mostrando pipeline ATIVO; (D) erro na consulta canônica ⇒ fail-open nos dois lados;
 * (E) flag ligada + pipeline ativo ⇒ 'waiting_motor'/gate fecha (caminho normal intacto).
 */

const PENDING_ROW = { batch_id: 'batch-pd-1', status: 'pending', task_id: 'task-001', titulo: 'Verificação pendente' }

interface FakePoolOptions {
  /** Valor da flag motor.postdeploy.require_idle devolvido pela query de leitura. */
  requireIdleFlag?: string | null
  /** Coluna `active` do SQL canônico isMotorIdleSql (1 = pipeline ATIVO, 0 = repouso). */
  motorActive?: number
  /** Simula falha da consulta canônica isMotorIdleQuery (flag lê OK, predicado quebra). */
  failMotorIdleQuery?: boolean
}

interface FakePoolResult { pool: Pool; sqls: string[] }

function createFakePool(opts?: FakePoolOptions): FakePoolResult {
  const sqls: string[] = []
  const pool = {
    query: vi.fn(async (sql: string) => {
      sqls.push(sql)
      const s = String(sql).toLowerCase()

      // Lease postdeploy_monitor vivo (readPostDeployWorking): SEMPRE vazio — os
      // cenários deste arquivo tratam do estado não-working do card.
      if (s.includes("e.phase = 'postdeploy_monitor'")) return [[]]

      // Flag reversível (postDeployRequiresIdleQuery / POST_DEPLOY_REQUIRE_IDLE_FLAG_KEY).
      if (s.includes("chave = 'motor.postdeploy.require_idle'")) {
        const valor = opts?.requireIdleFlag === undefined ? 'true' : opts.requireIdleFlag
        return [[{ valor }]] // null ⇒ ausente ⇒ default LIGADO (fail-safe do predicate).
      }

      // SQL canônico de ociosidade (isMotorIdleSql): EXISTS em subtarefas/task_runtime_facts/test_gate_jobs.
      if (s.includes('from subtarefas where status in') && s.includes('as active')) {
        if (opts?.failMotorIdleQuery) throw new Error('ER_NO_DB_ERROR simulado na consulta isMotorIdle')
        return [[{ active: opts?.motorActive ?? 0 }]]
      }

      // Verificações pending/yieldadas com batch succeeded (readPendingPostDeployVerifications):
      // precisa casar o JOIN canônico (batch succeeded) para não colidir com findVerification.
      if (s.includes('from motor_postdeploy_verifications') && s.includes('join deploy_batches')) return [[PENDING_ROW]]

      // Qualquer outra leitura (execuções persistidas, deploy em voo...) ⇒ sem dados.
      return [[]]
    }),
    getConnection: vi.fn(() => undefined),
  } as unknown as Pool
  return { pool, sqls }
}

async function readPostDeployState(pool: Pool) {
  const snapshot = await new WorkerActivityService(pool, () => []).getActivity()
  return snapshot.postDeploy
}

describe('(C) require_idle=false — flag DESLIGADA nos DOIS consumidores', () => {
  it("com o SQL isMotorIdle mostrando pipeline ATIVO e a flag 'false', os dois lados seguem liberados (decisão veio da FLAG)", async () => {
    const { pool, sqls } = createFakePool({ requireIdleFlag: 'false', motorActive: 1 })

    // Consumidor 1 — PostDeployVerifier.pipelineIsIdleForPostDeploy consome o resolver real.
    const verifier = new PostDeployVerifier(
      pool,
      {} as Pick<WorkerLauncher, 'executeTask'>,
      {} as PostDeployPromptResolver,
      {} as TaskEventSink,
      {} as MonitorHumanNotifier,
      {} as OperationLogger,
    )
    const internals = verifier as unknown as { pipelineIsIdleForPostDeploy(): Promise<boolean> }
    expect(await internals.pipelineIsIdleForPostDeploy()).toBe(true) // gate de início LIBERADO.

    // Consumidor 2 — WorkerActivity NÃO pinta 'waiting_motor' apesar do pipeline ativo na evidência.
    const postDeploy = await readPostDeployState(pool)
    expect(postDeploy.state).toBe('idle')

    // Prova de que a decisão veio da flag: com ela desligada o resolver CURTO-CIRCUITA —
    // a consulta canônica isMotorIdle nem chega a executar (nenhum SQL 'as active').
    expect(sqls.some(s => s.toLowerCase().includes('as active'))).toBe(false)
  })

  it("flag off + verificação pendente ⇒ card 'idle' com pendingCount preservado", async () => {
    const { pool } = createFakePool({ requireIdleFlag: 'false', motorActive: 1 })
    const postDeploy = await readPostDeployState(pool)

    expect(postDeploy.state).toBe('idle')
    expect(postDeploy.pendingCount).toBe(1) // a pendência continua contada; só não vira 'aguardando'.
  })
})

describe('(D) erro na consulta do gate — fail-open nos DOIS consumidores', () => {
  it("WorkerActivity retorna 'idle' (não 'waiting_motor') quando resolvePostDeployGate lança", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Flag LIGADA (default) + predicado canônico quebrado ⇒ o resolver LANÇA para os consumidores.
      const { pool } = createFakePool({ requireIdleFlag: 'true', failMotorIdleQuery: true })
      const postDeploy = await readPostDeployState(pool)
      expect(postDeploy.state).not.toBe('waiting_motor') // o catch corrigido NÃO inverte a semântica.
      expect(postDeploy.state).toBe('idle')              // degrada para repouso (fail-open).
    } finally {
      vi.restoreAllMocks()
    }
  })

  it("pipelineIsIdleForPostDeploy retorna true (gate liberado) quando a consulta canônica falha", async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { pool } = createFakePool({ requireIdleFlag: 'true', failMotorIdleQuery: true })
      const verifier = new PostDeployVerifier(
        pool,
        {} as Pick<WorkerLauncher, 'executeTask'>,
        {} as PostDeployPromptResolver,
        {} as TaskEventSink,
        {} as MonitorHumanNotifier,
        {} as OperationLogger,
      )
      const internals = verifier as unknown as { pipelineIsIdleForPostDeploy(): Promise<boolean> }
      expect(await internals.pipelineIsIdleForPostDeploy()).toBe(true) // NUNCA trava o claim.
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('o catch corrigido NÃO inverte: sem working e com pendência + consulta quebrada ⇒ idle', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Forma exata do bug original: `postDeployPipelineActive=false` no catch pintava waiting_motor.
      const { pool } = createFakePool({ requireIdleFlag: 'true', failMotorIdleQuery: true })
      const snapshot = await readPostDeployState(pool)
      expect(snapshot.state).not.toBe('waiting_motor')
      expect(snapshot.state).toBe('idle')
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('(E) regressão complementar — flag ligada + pipeline ativo (caminho normal intacto)', () => {
  it("flag ligada + pipeline ATIVO (isMotorIdle active=1) ⇒ card 'waiting_motor' e gate fecha", async () => {
    const { pool, sqls } = createFakePool({ requireIdleFlag: 'true', motorActive: 1 })

    const postDeploy = await readPostDeployState(pool)
    expect(postDeploy.state).toBe('waiting_motor') // correção do catch NÃO inverteu o caminho normal.
    expect(postDeploy.taskId).toBe(PENDING_ROW.task_id)
    expect(postDeploy.batchId).toBe(PENDING_ROW.batch_id)
    expect(postDeploy.pendingCount).toBe(1)
    // A decisão passou pelo predicado canônico (não foi short-circuit da flag).
    expect(sqls.some(s => s.toLowerCase().includes('as active'))).toBe(true)

    const verifier = new PostDeployVerifier(
      pool,
      {} as Pick<WorkerLauncher, 'executeTask'>,
      {} as PostDeployPromptResolver,
      {} as TaskEventSink,
      {} as MonitorHumanNotifier,
      {} as OperationLogger,
    )
    const internals = verifier as unknown as { pipelineIsIdleForPostDeploy(): Promise<boolean> }
    expect(await internals.pipelineIsIdleForPostDeploy()).toBe(false) // NÃO inicia com motor ocupado.
  })

  it("flag ligada + repouso (isMotorIdle active=0) ⇒ card 'idle' e gate liberado", async () => {
    const { pool } = createFakePool({ requireIdleFlag: 'true', motorActive: 0 })

    expect((await readPostDeployState(pool)).state).toBe('idle')

    const verifier = new PostDeployVerifier(
      pool,
      {} as Pick<WorkerLauncher, 'executeTask'>,
      {} as PostDeployPromptResolver,
      {} as TaskEventSink,
      {} as MonitorHumanNotifier,
      {} as OperationLogger,
    )
    const internals = verifier as unknown as { pipelineIsIdleForPostDeploy(): Promise<boolean> }
    expect(await internals.pipelineIsIdleForPostDeploy()).toBe(true)
  })

  it('flag AUSENTE na config ⇒ default LIGADO (fail-safe): ativo ⇒ waiting_motor', async () => {
    const { pool } = createFakePool({ requireIdleFlag: null, motorActive: 1 }) // ausente/null ⇒ predicate assume ligado.
    expect((await readPostDeployState(pool)).state).toBe('waiting_motor')
  })
})
