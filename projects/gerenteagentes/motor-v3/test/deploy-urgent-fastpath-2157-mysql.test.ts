// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { createQueueMessage } from '../src/queue/QueueMessage.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  REALTIME_PROJECTION_SCRATCH_DDL,
} from './mysql-regression-support.js'
import { FEATURE_CONTEXT_SCRATCH_DDL } from './mysql-regression-support.js'

/**
 * Task-p2-1278/2157 — fast-path de deploy da urgente (item 4 da tarefa) em
 * MySQL REAL com pipeline sujo de propósito:
 *
 *   - execução DEV zumbi viva (`motor_active_executions` phase development) +
 *     subtarefa 'pending' + `motor_execution_wait_queue` → os três bloqueios
 *     legados do clearance ativos; flag `integrationQueue` DESLIGADA (modo
 *     legado) — o bypass é mérito exclusivo da urgência.
 *   - urgente avulsa (funcionalidade NULL) + bloco concluído (funcionalidade
 *     'concluida' com 2 pedidos) + avulsa legítima.
 *
 * Regressões cobertas aqui:
 *  (a) `urgentPendingDeployRequest` + `claimBatch` formam o lote com o
 *      pipeline NÃO drenado;
 *  (b) o lote único inclui a urgente + todas as demais pendentes compatíveis
 *      (a dedicação GF11 não exclui a urgente avulsa nem o bloco);
 *  (c) `enqueuePendingDispatches` insere o grupo urgente PRIMEIRO no outbox
 *      (o pedido urgente é o MAIS NOVO — sem o ORDER BY novo ele sairia por
 *      último);
 *  (d) busy-check: segundo claim com batch vivo → null; motor_deploy_lock é a
 *      mesma linha única (id=1) do fluxo legado — adquirível só por um lote;
 *  (e) `completeBatch` libera o lock, e sem urgente pendente o próximo claim
 *      volta a ser barrado pelo predicado legado (fluxo normal retomado).
 */

const env = resolveMotorMySqlEnv()

const REPO = '/srv/scratch/gerenteagentes'
const BASE = 'base-desenvolvimento'

const CU = 'a'.repeat(39) + '1' // urgente (o MAIS NOVO dos pedidos)
const CB = 'b'.repeat(39) + '2' // bloco (o MAIS ANTIGO — ordem legaria primeira)
const CD = 'd'.repeat(39) + '4' // avulso não-urgente (intermediário)
const CE = 'e'.repeat(39) + '5' // pós-deploy: novo pedido não-urgente

const FN_ID = 9107

async function setFlag(pool: Pool, chave: string, on: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
     VALUES (?, 'boolean', CAST(? AS JSON), CAST(? AS JSON), 'booleano', 'teste fast-path urgente 2157')
     ON DUPLICATE KEY UPDATE valor = CAST(? AS JSON)`,
    [chave, on ? 'true' : 'false', on ? 'true' : 'false', on ? 'true' : 'false'],
  )
}

function dispatchMessage(commit: string, executionId: string, taskId = 'task-urgente-2157') {
  return createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED',
    taskId, executionId,
    payload: { repository: REPO, baseBranch: BASE, expectedCommit: commit },
  })
}

describe('Deploy fast-path urgente (MySQL real, task-p2-1278/2157)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool
  let repo: DeployRepository
  let claimedBatchId: string | null = null

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...FEATURE_CONTEXT_SCRATCH_DDL])
    await applyScratchDdlIdempotent(pool, [
      `CREATE TABLE \`motor_active_executions\` (
        \`execution_id\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`tarefa_id\` bigint unsigned NOT NULL,
        \`subtarefa_id\` bigint unsigned DEFAULT NULL,
        \`phase\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`provider\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`model\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`expires_at\` timestamp NOT NULL,
        PRIMARY KEY (\`execution_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE \`motor_execution_wait_queue\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`tarefa_id\` bigint unsigned NOT NULL,
        \`projeto_id\` bigint unsigned NOT NULL,
        \`source_message_id\` varchar(100) NOT NULL,
        \`requested_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`last_woken_at\` timestamp NULL DEFAULT NULL,
        \`wake_count\` int unsigned NOT NULL DEFAULT '0',
        \`status\` enum('waiting','cancelled') NOT NULL DEFAULT 'waiting',
        \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`motor_execution_wait_queue_tarefa_unique\` (\`tarefa_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE \`motor_configuracoes\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`chave\` varchar(150) NOT NULL,
        \`tipo\` enum('number','string','boolean') NOT NULL,
        \`valor\` json NOT NULL,
        \`valor_padrao\` json NOT NULL,
        \`regra_validacao\` varchar(500) NOT NULL,
        \`descricao\` text NOT NULL,
        \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      // isMotorIdle (deployClearance legado) lê test_gate_jobs — sem a tabela o
      // predicado legado explode em vez de bloquear (DDL fiel à migration 0059).
      `CREATE TABLE \`test_gate_jobs\` (
        \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
        \`request_message_id\` varchar(100) NOT NULL,
        \`completion_message_id\` varchar(100) DEFAULT NULL,
        \`tarefa_id\` bigint unsigned NOT NULL,
        \`subtarefa_id\` bigint unsigned DEFAULT NULL,
        \`phase\` enum('baseline','post_dev','rework','monitor_recovery','pre_deploy') NOT NULL,
        \`status\` enum('pending','processing','completed','failed') NOT NULL DEFAULT 'pending',
        \`input_json\` json NOT NULL,
        \`test_run_id\` bigint unsigned DEFAULT NULL,
        \`result_json\` json DEFAULT NULL,
        \`error_message\` text,
        \`started_at\` datetime(3) DEFAULT NULL,
        \`finished_at\` datetime(3) DEFAULT NULL,
        \`created_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updated_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_test_gate_jobs_request\` (\`request_message_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ])
    // task-p2-1359/2394: tabela de contexto lida pelo DerivedTaskStatusResolver
    // no append realtime do completeBatch (motor_active_executions/outbox já
    // definidos acima; IF NOT EXISTS não colide).
    await applyScratchDdlIdempotent(pool, REALTIME_PROJECTION_SCRATCH_DDL)
    repo = new DeployRepository(pool, '/tmp/scratch-worktrees-2157')

    // Flags: modo LEGADO de drenagem (integrationQueue OFF) + GF ligado para a
    // dedicação GF11 estar de fato ativa e poder ser suprimida pelo fast-path.
    await setFlag(pool, 'motor.deploy.drain.integrationQueue', false)
    await setFlag(pool, 'MOTOR_FEATURES_ENABLED', true)

    await pool.query(
      `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
       VALUES (1, ?, ?, 'npm run build', 'npm test')`, [REPO, BASE],
    )
    await pool.query(`INSERT INTO funcionalidades (id, project_slug, slug, nome, base_branch, status, sync_state, deploy_autorizado)
       VALUES (?, 'projeto-640', 'bloco-2157', 'Bloco do fast-path', ?, 'concluida', 'ok', 1)`, [FN_ID, BASE])
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id, urgente, funcionalidade_id) VALUES
        (9601, 1, 'urgente-2157',   'task-urgente-2157',  1, NULL),
        (9602, 1, 'bloco-1-2157',   'task-bloco-2157-a',  0, ?),
        (9603, 1, 'bloco-2-2157',   'task-bloco-2157-b',  0, ?),
        (9604, 1, 'avulsa-2157',    'task-avulsa-2157',   0, NULL),
        (9605, 1, 'zumbi-dev-2157', 'task-zumbi-2157',    0, NULL)`,
      [FN_ID, FN_ID],
    )
    // Pipeline NÃO drenado de propósito: DEV em voo + fila + subtarefa pendente.
    await pool.query(
      `INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES
        (96051, 9605, 1, 'dev em voo', 'running'),
        (96052, 9605, 2, 'dev pendente', 'pending')`,
    )
    await pool.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, started_at, heartbeat_at, expires_at)
       VALUES ('exec-zumbi-2157', 9605, 96051, 'development', 'alibaba', NOW(), NOW(), DATE_ADD(NOW(), INTERVAL 6 HOUR))`,
    )
    await pool.query(
      `INSERT INTO motor_execution_wait_queue (tarefa_id, projeto_id, source_message_id, status)
       VALUES (9604, 1, 'msg-queue-2157', 'waiting')`,
    )
    // Pedidos: a URGENTE é a mais nova — sem prioridade ela despacharia por último.
    await pool.query(
      `INSERT INTO deploy_requests (id, tarefa_id, repo_path, requested_commit, base_branch, status, funcionalidade_id, requested_at) VALUES
        (9201, 9601, ?, ?, ?, 'pending', NULL, DATE_SUB(NOW(), INTERVAL 10 MINUTE)),
        (9202, 9602, ?, ?, ?, 'pending', NULL, DATE_SUB(NOW(), INTERVAL 5 HOUR)),
        (9203, 9603, ?, ?, ?, 'pending', NULL, DATE_SUB(NOW(), INTERVAL 4 HOUR)),
        (9204, 9604, ?, ?, ?, 'pending', NULL, DATE_SUB(NOW(), INTERVAL 2 HOUR))`,
      [REPO, CU, BASE, REPO, CB, BASE, REPO, CB, BASE, REPO, CD, BASE],
    )
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (admin && database) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('(c) dispatch outbox: grupo urgente inserido primeiro, demais por requested_at', async () => {
    const count = await repo.enqueuePendingDispatches()
    expect(count).toBeGreaterThanOrEqual(3)
    const [rows] = await pool.query<Array<{ payload_json: string | object }>>(
      `SELECT payload_json FROM motor_outbox
        WHERE type='DEPLOY_BATCH_DISPATCH_REQUESTED'
        ORDER BY id ASC`,
    )
    const commits = rows.map(row => {
      const p = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json
      const inner = p as { expectedCommit?: string; payload?: { expectedCommit?: string } }
      return String(inner.expectedCommit ?? inner.payload?.expectedCommit ?? '')
    })
    // Sem o ORDER BY urgente DESC a ordem seria [CB, CD, CU] (mais antigos
    // primeiro); com ele, a urgente (mais nova) lidera e a ordem relativa dos
    // demais permanece por requested_at.
    expect(commits[0]).toBe(CU)
    expect(commits).toEqual([CU, CB, CD])
  })

  it('(a) urgente pendente → predicado do fast-path resolve true no escopo repo/branch', async () => {
    expect(await repo.urgentPendingDeployRequest(REPO, BASE)).toBe(true)
    // Escopo errado não liga o bypass.
    expect(await repo.urgentPendingDeployRequest('/repo/inexistente', BASE)).toBe(false)
    // Controle da premissa: o predicado legado continua BARRANDO (pipeline sujo).
    const legacy = await repo.deployClearance()
    expect(legacy.clear).toBe(false)
    expect(legacy.blockers).toEqual(expect.arrayContaining(['execucoes_ativas', 'tarefas_aguardando_execucao', 'subtarefas_pendentes_desenvolvimento']))
  })

  it('(a)(b) claimBatch com pipeline sujo forma UM lote com a urgente + todas as pendentes, sem vínculo GF11', async () => {
    const claimed = await repo.claimBatch(dispatchMessage(CU, 'exec-claim-2157'))
    expect(claimed).not.toBeNull()
    claimedBatchId = claimed!.batch.batchId
    // (b) urgente avulsa + bloco + avulsa no MESMO lote; a dedicação GF11
    // (lote = só funcionalidade mais antiga) foi suprimida: vínculo NULL.
    expect(claimed!.members.map(m => m.taskId).sort()).toEqual(
      ['task-avulsa-2157', 'task-bloco-2157-a', 'task-bloco-2157-b', 'task-urgente-2157'],
    )
    expect(claimed!.batch.funcionalidadeId).toBeNull()
    const [batchRows] = await pool.query<Array<{ funcionalidade_id: number | null }>>(
      `SELECT funcionalidade_id FROM deploy_batches WHERE batch_id=?`, [claimedBatchId])
    expect(batchRows[0]).toEqual({ funcionalidade_id: null })
    const [reqRows] = await pool.query<Array<{ tarefa_id: number; status: string }>>(
      `SELECT tarefa_id, status FROM deploy_requests WHERE batch_id=?`, [claimedBatchId])
    expect(reqRows).toHaveLength(4)
    expect(reqRows.every(r => r.status === 'running')).toBe(true)
    // Fato lido pelo consumidor sob lock.
    expect(await repo.batchHasUrgentMember(claimedBatchId!)).toBe(true)
  })

  it('(d) exclusão mútua: urgente pendente NÃO fura batch vivo — busy-check → null', async () => {
    expect(claimedBatchId).toBeTruthy()
    // Nova urgente pendente CF: o pré-check liga o bypass, mas o busy-check do
    // repo (batch 'pending' do lote da urgente original ainda vivo) precisa
    // barrar — o fast-path NUNCA deploya em paralelo com outro batch.
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id, urgente) VALUES (9607, 1, 'urgente-2', 'task-urgente-2157-b', 1)`,
    )
    const CF = 'f'.repeat(39) + '9'
    await pool.query(
      `INSERT INTO deploy_requests (id, tarefa_id, repo_path, requested_commit, base_branch, status, funcionalidade_id)
       VALUES (9206, 9607, ?, ?, ?, 'pending', NULL)`, [REPO, CF, BASE],
    )
    expect(await repo.urgentPendingDeployRequest(REPO, BASE)).toBe(true)
    expect(await repo.claimBatch(dispatchMessage(CF, 'exec-claim-2157-d2', 'task-urgente-2157-b'))).toBeNull()
    const [after] = await pool.query<Array<{ status: string; batch_id: string | null }>>(
      `SELECT status, batch_id FROM deploy_requests WHERE id=9206`)
    expect(after[0]).toMatchObject({ status: 'pending', batch_id: null })
    // O lock é a MESMA linha única (id=1) do fluxo legado: só um dono por vez.
    expect(await repo.acquireDeployLock(claimedBatchId!, 'lote-urgente')).toBe(true)
    expect(await repo.acquireDeployLock('outro-lote', 'invasor')).toBe(false)
    const [lockRows] = await pool.query<Array<{ locked: number; locked_by: string | null }>>(
      `SELECT locked, locked_by FROM motor_deploy_lock WHERE id=1`)
    expect(Number(lockRows[0].locked)).toBe(1)
    expect(lockRows[0].locked_by).toBe(claimedBatchId)
  })

  it('(e) completeBatch: requests succeeded, lock liberado, dispatches re-enfileirados e fluxo normal retomado', async () => {
    expect(claimedBatchId).toBeTruthy()
    // (d) deixou o lote como dono do lock; a urgente extra 9206 é removida para
    // isolar a retomada do fluxo normal pós-deploy.
    await pool.query(`DELETE FROM deploy_requests WHERE id=9206`)
    await pool.query(`DELETE FROM tarefas WHERE id=9607`)
    const done = await repo.completeBatch(claimedBatchId!, true, null, dispatchMessage(CU, 'exec-complete-2157'))
    expect(done.length).toBeGreaterThan(0)

    const [reqRows] = await pool.query<Array<{ status: string }>>(
      `SELECT status FROM deploy_requests WHERE batch_id=?`, [claimedBatchId!])
    expect(reqRows.every(r => r.status === 'succeeded')).toBe(true)

    // (e-1) lock liberado pelo próprio completeBatch no caminho urgente.
    const [lockRows] = await pool.query<Array<{ locked: number; locked_by: string | null }>>(
      `SELECT locked, locked_by FROM motor_deploy_lock WHERE id=1`)
    expect(Number(lockRows[0]?.locked ?? 1)).toBe(0)
    expect(lockRows[0]?.locked_by ?? null).toBeNull()

    // (e-2) sem urgente pendente, o fast-path se apaga sozinho: a leitura do
    // pré-check vira false e o próximo request não-urgente volta a obedecer o
    // predicado legado (pipeline sujo de propósito ainda está sujo).
    expect(await repo.urgentPendingDeployRequest(REPO, BASE)).toBe(false)
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id, urgente) VALUES (9606, 1, 'pos-urgente', 'task-pos-urgente', 0)`,
    )
    await pool.query(
      `INSERT INTO deploy_requests (id, tarefa_id, repo_path, requested_commit, base_branch, status, funcionalidade_id)
       VALUES (9205, 9606, ?, ?, ?, 'pending', NULL)`, [REPO, CE, BASE],
    )
    expect(await repo.claimBatch(dispatchMessage(CE, 'exec-claim-2157-pos'))).toBeNull()
    const [after] = await pool.query<Array<{ status: string }>>(
      `SELECT status FROM deploy_requests WHERE id=9205`)
    expect(after[0]).toMatchObject({ status: 'pending' })
  })
})
