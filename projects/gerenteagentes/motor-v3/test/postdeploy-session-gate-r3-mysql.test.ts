// @vitest-environment node
/**
 * Tarefa posdeploy-lease-morte-heartbeat-1, subtarefa 4 (R3) — gate da lane
 * pós-deploy por SESSÕES vivas no modelo (concorrência 1 real, não só linhas
 * em motor_active_executions).
 *
 * Evidência 26/12: entre 20:36–21:54Z duas sessões simultâneas no
 * llama-cpu-125b (overlap) depois de DELETE manual da linha de lease — a
 * contagem canônica (`countLivePostDeployLeases`) só enxerga linhas vivas em
 * `motor_active_executions`; perdido o registro com sessão viva no Gateway, o
 * claim abria uma SEGUNDA sessão sobre o mesmo trabalho. O gate
 * (`postDeploySessionGateCheck`, chamado por `postDeployLaneHasCapacity` antes
 * de qualquer contagem) sonda as verificações pending/running SEM dono vivo
 * (predicado canônico `CREMATION_NO_LIVE_OWNER_SQL`) pela sonda da subtarefa 1
 * e recusa o claim quando a sessão está `alive`, guardando a evidência da
 * sessão descoberta (evento `postdeploy_lane_full_live_session`) e mantendo o
 * dedupe/backoff lane-cheia existentes (`reemitLaneFull`).
 *
 * Cobertura (MySQL real em scratch — falha alto sem MySQL):
 * (c.1) sessão viva no modelo SEM linha de lease → claim de OUTRO batch
 *       recusa: nenhuma segunda sessão aberta, nenhum claim persistido,
 *       backoff lane-cheia gravado no outbox e evidência com a sessão
 *       detectada registrada no evento de recusa;
 * (c.1b) mensagem do MESMO batch dono da sessão viva → recusa também
 *        (nunca reabrir sessão por cima de trabalho vivo; verificação e
 *        nenhum estado alterado);
 * (c.2) sem sessão viva e sem linha ativa → claim funciona como hoje
 *       (nenhuma regressão de retomada: batch revendica, registra lease e
 *       executa);
 * (c.3) intent-lease fresca (claim em andamento) NÃO é bloqueada pelo gate —
 *       conservador por construção: quem decide é o próprio CAS;
 * (c.4) nenhum default de maxConcurrent alterado (resolver=1; override
 *       explícito preservado).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
  type MotorMySqlEnv,
} from './mysql-regression-support.js'
import {
  PostDeployVerifier,
  POSTDEPLOY_VERIFIER_TEST_DDL,
  resolvePostDeployMaxConcurrent,
} from '../src/monitor/PostDeployVerifier.js'
import { MySqlOperationLogger } from '../src/commands/OperationLogger.js'
import type { PostDeployPromptResolver } from '../src/monitor/PostDeployPromptResolver.js'
import type { QueueMessage } from '../src/queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../src/worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../src/coordinator/TaskEventRecorder.js'
import type { MonitorHumanNotifier } from '../src/monitor/HumanNotifier.js'

const CONSISTENT = 'VEREDITO: CONSISTENTE\n\n## Findings\n\nNenhum finding.'

function createMessage(batchId: string): QueueMessage {
  return {
    messageId: `msg-${batchId}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'DEPLOY_BATCH_SUCCEEDED',
    taskId: '',
    executionId: `exec-${batchId}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    payload: { batchId },
    attempt: 1,
  }
}

describe('subtarefa 4 (R3): gate da lane por sessões vivas no modelo pós-deploy', () => {
  let env: MotorMySqlEnv
  let scratch: { database: string; admin: import('mysql2/promise').Connection } | null = null
  let pool: Pool

  beforeAll(async () => {
    env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    await applyScratchSchema(pool)
    for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
      for (const statement of ddl.split(';').map(s => s.trim()).filter(Boolean)) {
        await pool.query(statement)
      }
    }
    // motor_operation_log (migration 0054) — log de recusa/adiamento.
    await pool.query(`CREATE TABLE IF NOT EXISTS \`motor_operation_log\` (
      \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
      \`operation_id\` char(36) NOT NULL,
      \`sequence\` int unsigned NOT NULL,
      \`phase\` enum('received','decision','action','primitive','completed','failed','rejected') NOT NULL,
      \`outcome\` enum('pending','executed','skipped','rejected','succeeded','failed') NOT NULL,
      \`message_id\` varchar(200) NOT NULL,
      \`message_type\` varchar(200) NOT NULL,
      \`correlation_id\` varchar(200) NULL,
      \`causation_id\` varchar(200) NULL,
      \`tarefa_id\` varchar(100) NULL,
      \`subtarefa_id\` int NULL,
      \`command_code\` varchar(100) NULL,
      \`policy_code\` varchar(100) NULL,
      \`policy_version\` int unsigned NULL,
      \`action_code\` varchar(100) NULL,
      \`action_snapshot_json\` json NULL,
      \`primitive_code\` varchar(100) NULL,
      \`input_json\` json NULL,
      \`result_json\` json NULL,
      \`reason_code\` varchar(100) NULL,
      \`duration_ms\` int unsigned NULL,
      \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`motor_operation_log_sequence_unique\` (\`operation_id\`,\`sequence\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
    await pool.query(`INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Teste', 'test-agent')`)
    await pool.query(`INSERT INTO projetos_captados (id, nome, slug, agente_id) VALUES (1, 'Projeto Teste', 'test-project', 1)`)
    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (1, '/tmp/repo', 'main', 'npm run build', 'npm test')`,
    )
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id)
       VALUES (1, 1, 'Tarefa origem', 'Descrição', 'task-001')`,
    )
    await pool.query(
      `INSERT INTO project_model_selection (project_slug, tipo, ordem, provider, model, enabled)
       VALUES ('test-project', 'MONITOR', 1, 'vllm', 'test-model', true)`,
    )
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  // O gate enxerga QUALQUER verificação do scratch (varredura level-triggered
  // — lição s2319): estado variável limpo a cada teste.
  afterEach(async () => {
    for (const table of [
      'motor_postdeploy_verifications',
      'motor_active_executions',
      'motor_outbox',
      'motor_operation_log',
      'deploy_requests',
      'deploy_batches',
    ]) {
      await pool?.query(`DELETE FROM \`${table}\``).catch(() => undefined)
    }
  })

  let gen = 0
  async function seedBatch(batchId: string): Promise<void> {
    gen += 1
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, ?)`,
      [batchId, gen],
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL 3 HOUR))`,
      [batchId],
    )
  }

  /** pv 'running' SEM linha de lease (a forma do incidente 877ea479 pós-DELETE
   *  manual) com key de sessão para a sonda. `intentFreshSeconds` > 0 simula um
   *  claim em andamento (intent-lease viva exclui a linha do gate). */
  async function seedOrphanVerification(
    batchId: string,
    sessionKey: string,
    opts: { intentFreshSeconds?: number } = {},
  ): Promise<void> {
    await pool.query(
      `INSERT INTO motor_postdeploy_verifications
         (batch_id, status, verdict_json, retry_count, heartbeat_at, monitor_session_key,
          intent_lease_expires_at, created_at, updated_at)
       VALUES (?, 'running', NULL, 0, NOW(), ?,
         ${opts.intentFreshSeconds ? `DATE_ADD(NOW(), INTERVAL ${opts.intentFreshSeconds} SECOND)` : 'NULL'},
         DATE_SUB(NOW(), INTERVAL 30 MINUTE), DATE_SUB(NOW(), INTERVAL 1 MINUTE))`,
      [batchId, sessionKey],
    )
  }

  async function getVerification(batchId: string) {
    const [rows] = await pool.query<Array<{ id: number; status: string; verdict_json: unknown }>>(
      'SELECT id, status, verdict_json FROM motor_postdeploy_verifications WHERE batch_id = ?',
      [batchId],
    )
    return rows[0] ?? null
  }

  async function countLiveLeases(): Promise<number> {
    const [rows] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_active_executions
        WHERE phase = 'postdeploy_monitor' AND expires_at > NOW()`,
    )
    return Number(rows[0]?.total ?? 0)
  }

  async function countLaneFullDeferrals(batchId: string): Promise<number> {
    const [rows] = await pool.query<Array<{ total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_outbox
        WHERE execution_id LIKE 'lane-full-%' AND CAST(payload_json AS CHAR) LIKE ?`,
      [`%${batchId}%`],
    )
    return Number(rows[0]?.total ?? 0)
  }

  type ProbeMode = 'alive' | 'dead' | 'done' | 'unknown' | 'error' | 'none'
  function buildConsoleMock(modes: Record<string, ProbeMode>) {
    return {
      getSessionStatus: vi.fn(async ({ sessionKey }: { sessionKey: string }) => {
        const mode = modes[sessionKey] ?? 'none'
        if (mode === 'alive') return { laneBusy: true }
        if (mode === 'done') return { isComplete: true, lastResponse: CONSISTENT }
        if (mode === 'dead') return { isComplete: true, lastResponse: null }
        if (mode === 'unknown') return { isComplete: false }
        // 'error'/'none': Gateway inacessível ou sem key — NUNCA evidência de
        // morte nem de vida (gate conservador: fail-open para o histórico).
        throw new Error('fetch failed: gateway timeout')
      }),
    }
  }

  function buildVerifier(opts: {
    maxConcurrent?: number
    consoleModes?: Record<string, ProbeMode>
    onExecute?: () => void | Promise<void>
    onEvent?: (key: string, evento: string, payload: Record<string, unknown>) => void
  } = {}): PostDeployVerifier {
    const worker = {
      executeTask: async () => {
        await opts.onExecute?.()
        return {
          success: true,
          response: CONSISTENT,
          attempts: 1,
          model: 'test-model',
          error: null,
        } satisfies WorkerResult
      },
    } as unknown as Pick<WorkerLauncher, 'executeTask'>
    const prompts = {
      resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }),
    } as unknown as PostDeployPromptResolver
    const events = {
      record: async (key: string, evento: string, _actor: string, payload: Record<string, unknown>) => {
        opts.onEvent?.(key, evento, payload ?? {})
      },
    } as unknown as TaskEventSink
    const notifier = { notify: async () => undefined } as unknown as MonitorHumanNotifier
    // Assinatura posicional canônica (mesma do irmão da subtarefa 2): pool,
    // worker, prompts, events, notifier, logger, timeoutMs, maxRetries,
    // maxCorrections, consoleApi, queueName, maxConcurrent, laneRetryDelayMs,
    // transport, ceiling, rescueConsole, heartbeatStale, leaseHeartbeatStale.
    return new PostDeployVerifier(
      pool,
      worker,
      prompts,
      events,
      notifier,
      new MySqlOperationLogger(pool),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.maxConcurrent ?? 1,
      undefined,
      undefined,
      undefined,
      buildConsoleMock(opts.consoleModes ?? {}) as never,
    )
  }

  it('(c.1) sessão viva sem linha de lease: claim de outro batch recusa, sem segunda sessão, com backoff e evidência da sessão detectada', async () => {
    const ownerBatch = 'deploy-r3-owner-c1'
    const blockedBatch = 'deploy-r3-blocked-c1'
    await seedBatch(ownerBatch)
    await seedOrphanVerification(ownerBatch, 'session-key-viva-c1')
    await seedBatch(blockedBatch)

    let executed = 0
    const refusedEvents: Array<{ key: string; evento: string; payload: Record<string, unknown> }> = []
    const verifier = buildVerifier({
      consoleModes: { 'session-key-viva-c1': 'alive' },
      onExecute: () => { executed += 1 },
      onEvent: (key, evento, payload) => refusedEvents.push({ key, evento, payload }),
    })
    await verifier.handle(createMessage(blockedBatch))

    // (aceite c) NENHUMA segunda sessão aberta no modelo pós-deploy…
    expect(executed).toBe(0)
    // …nenhuma linha de lease criada (claim barrado ANTES do registro)…
    expect(await countLiveLeases()).toBe(0)
    // …e o batch bloqueado nem chegou a ser revendicado (guarda pré-claim).
    expect(await getVerification(blockedBatch)).toBeNull()

    // Backoff lane-cheia registrado (reemissão adiada no outbox — dedupe/
    // semântica existentes de postdeploy_lane_full intactos).
    expect(await countLaneFullDeferrals(blockedBatch)).toBeGreaterThanOrEqual(1)

    // Evidência da sessão descoberta persistida na operação de recusa.
    const evidence = refusedEvents.find(e => e.evento === 'postdeploy_lane_full_live_session')
    expect(evidence).toBeDefined()
    expect(evidence?.key).toBe(`batch:${ownerBatch}`)
    expect(evidence?.payload.sessionKey).toBe('session-key-viva-c1')
    expect(evidence?.payload.reasonCode).toBe('postdeploy_lane_full_live_session')
    expect(evidence?.payload.batchId).toBe(ownerBatch)

    // Verificação do dono viva intocada (a recusa não fecha nada).
    const pv = await getVerification(ownerBatch)
    expect(pv?.status).toBe('running')
    expect(pv?.verdict_json).toBeNull()
  })

  it('(c.1b) mensagem do MESMO batch com sessão viva sem lease: recusa — nunca reabre sessão por cima de trabalho vivo', async () => {
    const ownerBatch = 'deploy-r3-owner-c1b'
    await seedBatch(ownerBatch)
    await seedOrphanVerification(ownerBatch, 'session-key-viva-c1b')

    let executed = 0
    const verifier = buildVerifier({
      consoleModes: { 'session-key-viva-c1b': 'alive' },
      onExecute: () => { executed += 1 },
    })
    await verifier.handle(createMessage(ownerBatch))

    expect(executed).toBe(0)
    expect(await countLiveLeases()).toBe(0)
    const pv = await getVerification(ownerBatch)
    expect(pv?.status).toBe('running')
    expect(pv?.verdict_json).toBeNull()
    expect(await countLaneFullDeferrals(ownerBatch)).toBeGreaterThanOrEqual(1)
  })

  it('(c.2) sem sessão viva e sem linha ativa: claim funciona como hoje (nenhuma regressão de retomada)', async () => {
    const freshBatch = 'deploy-r3-clear-c2'
    await seedBatch(freshBatch)

    let executed = 0
    // Nenhum modo conhecido → todo describe falha ('error'): gate conservador
    // NÃO pode recusar nada com sondas não-classificáveis.
    const verifier = buildVerifier({
      consoleModes: {},
      onExecute: () => { executed += 1 },
    })
    await verifier.handle(createMessage(freshBatch))

    // Fluxo histórico preservado: revendicou e executou (a lease pode ser
    // liberada pelo próprio fechamento da verificação — não se assena aqui).
    expect(executed).toBe(1)
    const pv = await getVerification(freshBatch)
    expect(pv).not.toBeNull()
    // Nenhuma reemissão lane-cheia gravada para o batch.
    expect(await countLaneFullDeferrals(freshBatch)).toBe(0)
  })

  it('(c.2b) sessão classificada como dead (sem lease): gate NÃO bloqueia — retomada segue o curso', async () => {
    const deadOwner = 'deploy-r3-dead-c2b'
    const nextBatch = 'deploy-r3-next-c2b'
    await seedBatch(deadOwner)
    await seedOrphanVerification(deadOwner, 'session-key-morta-c2b')
    await seedBatch(nextBatch)

    let executed = 0
    const verifier = buildVerifier({
      consoleModes: { 'session-key-morta-c2b': 'dead' },
      onExecute: () => { executed += 1 },
    })
    await verifier.handle(createMessage(nextBatch))

    // Sem sessão VIVA na lane, o gate deixa passar (comportamento histórico da
    // contagem; a cremação/retomada da linha morta pertence a outros guards).
    expect(executed).toBe(1)
  })

  it('(c.3) intent-lease fresca (claim em andamento) nunca é bloqueada pelo gate — conservador: quem decide é o CAS', async () => {
    const inflight = 'deploy-r3-inflight-c3'
    const blocked = 'deploy-r3-after-c3'
    await seedBatch(inflight)
    // Linha 'running' com sessão viva, mas claim EM ANDAMENTO (intent-lease
    // fresca) e sem lease — o gate deve PULAR (predicado canônico), senão o
    // próprio fluxo de claim se autocancelaria em corrida.
    await seedOrphanVerification(inflight, 'session-key-viva-c3', { intentFreshSeconds: 120 })
    await seedBatch(blocked)

    let executed = 0
    const verifier = buildVerifier({
      consoleModes: { 'session-key-viva-c3': 'alive' },
      onExecute: () => { executed += 1 },
    })
    await verifier.handle(createMessage(blocked))

    expect(executed).toBe(1)
  })

  it('(c.4) nenhum default de maxConcurrent alterado; override explícito preservado', async () => {
    expect(resolvePostDeployMaxConcurrent({} as NodeJS.ProcessEnv)).toBe(1)
    const withDefault = buildVerifier({ maxConcurrent: undefined })
    expect(withDefault.maxConcurrent).toBe(resolvePostDeployMaxConcurrent())
    const withOverride = buildVerifier({ maxConcurrent: 5 })
    expect(withOverride.maxConcurrent).toBe(5)
  })
})
