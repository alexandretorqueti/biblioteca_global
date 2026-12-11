// @vitest-environment node
// task-p2-1272 / subtarefa 5 — ambiente REAL: os dois predicates novos do gate
// de claim (`isDrainIntegrationQueueEnabled`, `isDeploySwapWindowActive`) e a
// exclusão anti-circular do motivo `'deploy_swap'` em `pipelineDrainBlockers`.
//
// Por que ambiente: os fakes de roteamento não exercitam a representação real
// do MySQL — coluna `json` em `motor_configuracoes` (boolean vs string),
// `timestamp(3)` com `NOW(3)` no lease e `LIKE 'deploy-batch:%'` no holder.
// Uma divergência de tipo aqui inverteria o gate na produção (claim segurado
// para sempre ou janela de swap invisível).
//
// Ambiente: database scratch (`motor_v3_scratch*`), nunca a base do motor;
// falha alto quando o MySQL não está disponível (padrão das suítes irmãs).
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeployRepository } from '../src/deploy/DeployRepository.js'
import { DEPLOY_SWAP_LEASE_KEY } from '../src/deploy/BatchIntegrationWindow.js'
import {
  isDeploySwapWindowActive,
  isDrainIntegrationQueueEnabled,
  DRAIN_INTEGRATION_QUEUE_CONFIG_KEY,
} from '../src/deploy/DeployDrainPolicy.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

// Fiel à migration 0103 (mesma DDL do teste irmão de janela crítica).
const LEADERSHIP_DDL = `CREATE TABLE IF NOT EXISTS \`motor_queue_leadership\` (
  \`leadership_key\` varchar(100) NOT NULL,
  \`holder_id\` varchar(255) NOT NULL,
  \`lease_expires_at\` timestamp(3) NOT NULL,
  \`acquired_at\` timestamp(3) NOT NULL,
  \`updated_at\` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`leadership_key\`),
  KEY \`motor_queue_leadership_expiry_idx\` (\`lease_expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel a SHOW CREATE da base real (mesma DDL do teste irmão de snapshot).
const MOTOR_ACTIVE_EXECUTIONS_DDL = `CREATE TABLE \`motor_active_executions\` (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0056 (fila de esperas; FKs removidas — padrão do scratch).
const WAIT_QUEUE_DDL = `CREATE TABLE \`motor_execution_wait_queue\` (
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
  UNIQUE KEY \`motor_execution_wait_queue_tarefa_unique\` (\`tarefa_id\`),
  KEY \`idx_motor_execution_wait_queue_status_requested\` (\`status\`,\`requested_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// Fiel à migration 0027 (flag booleana em coluna json; chave única).
const MOTOR_CONFIGURACOES_DDL = `CREATE TABLE \`motor_configuracoes\` (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

async function setFlag(pool: Pool, valueJson: string): Promise<void> {
  await pool.query(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
     VALUES (?, 'boolean', CAST(? AS JSON), CAST('false' AS JSON), 'booleano', 'teste swap-window 2121')
     ON DUPLICATE KEY UPDATE valor = CAST(? AS JSON)`,
    [DRAIN_INTEGRATION_QUEUE_CONFIG_KEY, valueJson, valueJson],
  )
}

async function clearFlag(pool: Pool): Promise<void> {
  await pool.query(`DELETE FROM motor_configuracoes WHERE chave = ?`, [DRAIN_INTEGRATION_QUEUE_CONFIG_KEY])
}

async function seedSwapLease(pool: Pool, holder: string, ttlSeconds: number): Promise<void> {
  await pool.query(
    `INSERT INTO motor_queue_leadership (leadership_key, holder_id, lease_expires_at, acquired_at, updated_at)
     VALUES (?, ?, DATE_ADD(NOW(3), INTERVAL ? SECOND), NOW(3), NOW(3))
     ON DUPLICATE KEY UPDATE holder_id = VALUES(holder_id), lease_expires_at = VALUES(lease_expires_at)`,
    [DEPLOY_SWAP_LEASE_KEY, holder, ttlSeconds],
  )
}

describe('gate do claim — predicates reais (MySQL, task-p2-1272/2121)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [LEADERSHIP_DDL, WAIT_QUEUE_DDL, MOTOR_CONFIGURACOES_DDL, MOTOR_ACTIVE_EXECUTIONS_DDL])
  })

  afterAll(async () => {
    await pool?.end().catch(() => {})
    await dropScratchDatabase(admin, database).catch(() => {})
  })

  describe('isDrainIntegrationQueueEnabled (coluna json real)', () => {
    it('flag ausente = legado (false)', async () => {
      await clearFlag(pool)
      expect(await isDrainIntegrationQueueEnabled(pool)).toBe(false)
    })

    it('JSON boolean true → on; false → off', async () => {
      await setFlag(pool, 'true')
      expect(await isDrainIntegrationQueueEnabled(pool)).toBe(true)
      await setFlag(pool, 'false')
      expect(await isDrainIntegrationQueueEnabled(pool)).toBe(false)
    })

    it('JSON string "1"/"true" → on; "0" → off', async () => {
      await setFlag(pool, '"1"')
      expect(await isDrainIntegrationQueueEnabled(pool)).toBe(true)
      await setFlag(pool, '"0"')
      expect(await isDrainIntegrationQueueEnabled(pool)).toBe(false)
    })
  })

  describe('isDeploySwapWindowActive (lease timestamp(3) real)', () => {
    it('sem lease = janela inativa (claim segue com requests pendentes)', async () => {
      await pool.query(`DELETE FROM motor_queue_leadership`)
      expect(await isDeploySwapWindowActive(pool)).toBe(false)
    })

    it('lease vivo de batch → janela ativa', async () => {
      await seedSwapLease(pool, 'deploy-batch:snapshot-abc', 300)
      expect(await isDeploySwapWindowActive(pool)).toBe(true)
    })

    it('lease expirado → janela inativa (sem intervenção humana)', async () => {
      await seedSwapLease(pool, 'deploy-batch:snapshot-expirado', -60)
      expect(await isDeploySwapWindowActive(pool)).toBe(false)
    })

    it('holder que não é batch (líder do motor) não abre a janela', async () => {
      await seedSwapLease(pool, 'motor:cycle:leader-1', 300)
      expect(await isDeploySwapWindowActive(pool)).toBe(false)
      // Leader comum em chave diferente também não conta.
      await pool.query(
        `INSERT INTO motor_queue_leadership (leadership_key, holder_id, lease_expires_at, acquired_at, updated_at)
         VALUES ('motor:leader', 'motor:cycle:x', DATE_ADD(NOW(3), INTERVAL 60 SECOND), NOW(3), NOW(3))
         ON DUPLICATE KEY UPDATE lease_expires_at = DATE_ADD(NOW(3), INTERVAL 60 SECOND)`,
      )
      expect(await isDeploySwapWindowActive(pool)).toBe(false)
    })
  })

  describe('anti-espera-circular: waiters deploy_swap nunca bloqueiam o próprio deploy', () => {
    const REPO = '/srv/scratch/gerenteagentes'
    let repo: DeployRepository

    beforeAll(async () => {
      repo = new DeployRepository(pool, '/tmp/scratch-worktrees')
      // Tarefa com espera de swap + tarefa com subtarefa pendente segurada por swap,
      // e uma tarefa-controle com espera comum (global_limit).
      await pool.query(
        `INSERT INTO tarefas (id, projeto_id, titulo, external_id) VALUES
          (9711, 1, 'swap-waiter', 'task-swap-waiter'),
          (9712, 1, 'swap-pending-sub', 'task-swap-pending-sub'),
          (9713, 1, 'control-limit-waiter', 'task-control-waiter')`,
      )
      await pool.query(
        `INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES
          (97121, 9712, 1, 'dev pendente segurada por swap', 'pending'),
          (97131, 9713, 1, 'dev pendente comum', 'pending')`,
      )
      await pool.query(
        `INSERT INTO task_runtime_facts (tarefa_id, capacity_wait_reason_code, capacity_wait_since) VALUES
          (9711, 'deploy_swap', NOW()),
          (9712, 'deploy_swap', NOW()),
          (9713, 'global_limit', NOW())`,
      )
      await pool.query(
        `INSERT INTO motor_execution_wait_queue (tarefa_id, projeto_id, source_message_id, status) VALUES
          (9711, 1, 'msg-swap-1', 'waiting'),
          (9713, 1, 'msg-limit-1', 'waiting')`,
      )
    })

    it('modo legado: fila só com waiters de swap não adi; waiters comuns adi', async () => {
      // 9712 tem subtarefa 'pending' segurada por swap → fora da contagem.
      // 9713 é a espera comum: ela SIM adia (o controle prova que o predicado
      // não ficou cego para os demais motivos).
      await pool.query(`UPDATE motor_execution_wait_queue SET status='cancelled' WHERE tarefa_id=9713`)
      await pool.query(`UPDATE task_runtime_facts SET capacity_wait_reason_code=NULL WHERE tarefa_id=9713`)
      await pool.query(`UPDATE subtarefas SET status='verified' WHERE id=97131`)

      expect(await repo.pipelineDrainBlockers(false)).toEqual([])

      // Reverte o controle para espera comum → bloqueio volta.
      await pool.query(
        `UPDATE motor_execution_wait_queue SET status='waiting' WHERE tarefa_id=9713`,
      )
      await pool.query(
        `UPDATE task_runtime_facts SET capacity_wait_reason_code='global_limit' WHERE tarefa_id=9713`,
      )
      const blockers = await repo.pipelineDrainBlockers(false)
      expect(blockers).toContain('tarefas_aguardando_execucao')
    })

    it('dev_pendente: subtarefa pendente da própria tarefa em swap não bloqueia o dreno', async () => {
      // Sem a fila: só o facts 'deploy_swap' na tarefa 9712 (subtarefa pendente).
      await pool.query(`UPDATE motor_execution_wait_queue SET status='cancelled'`)
      await pool.query(`UPDATE task_runtime_facts SET capacity_wait_reason_code=NULL WHERE tarefa_id=9711`)
      await pool.query(`UPDATE subtarefas SET status='verified' WHERE id=97131`)
      await pool.query(`UPDATE task_runtime_facts SET capacity_wait_reason_code=NULL WHERE tarefa_id=9713`)

      // 9712: pending + facts deploy_swap → excluída; nada mais bloqueia.
      expect(await repo.pipelineDrainBlockers(false)).toEqual([])

      // Troca do motivo para null (espera encerrada) → volta a contar (invariante
      // de que pendências reais ainda adiam o dreno no legado).
      await pool.query(`UPDATE task_runtime_facts SET capacity_wait_reason_code=NULL WHERE tarefa_id=9712`)
      const blockers = await repo.pipelineDrainBlockers(false)
      expect(blockers).toContain('subtarefas_pendentes_desenvolvimento')
    })
  })
})
