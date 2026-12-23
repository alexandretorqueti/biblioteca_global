// @vitest-environment node
import type { Pool } from 'mysql2/promise'

/**
 * Tarefa posdeploy-claim-lease-resiliencia-1 (subtarefa 2): protocolo de claim à prova de morte. Regressão do PostDeployVerifier contra MySQL REAL — o bootScan alcança órfã 'running' cuja lease de INTENÇÃO venceu em minutos, SEM esperar os ~20min da janela stale (`updated_at` recente), e a retomada re-pendenciona/resgata via caminho normal (retry_count=0 ⇒ ORPHAN_FIRST_RUN_SQL exige updated_at vencido). Linhas pré-migration (intent_lease_expires_at NULL) permanecem fora deste predicate novo: comportamento histórico preservado por construção.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { vi } from 'vitest'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
} from './mysql-regression-support.js'
import type { MotorMySqlEnv } from './mysql-regression-support.js'
import { POSTDEPLOY_VERIFIER_TEST_DDL, PostDeployVerifier } from '../src/monitor/PostDeployVerifier.js'

describe('boot scan — lease de intenção expirada (tarefa posdeploy-claim-lease-resiliencia-1)', () => {
  let env: MotorMySqlEnv | undefined = undefined;
  let scratch: Awaited<ReturnType<typeof createScratchDatabase>> | undefined = undefined;
  let pool: Pool | undefined = undefined;

  beforeAll(async () => {
    try {
      env = resolveMotorMySqlEnv();
      scratch = await createScratchDatabase(env);
      pool = createScratchPool(env, scratch.database);

      // Aplica schema base + DDL complementar (incluindo 0142 via TEST_DDL).
      await applyScratchSchema(pool);
      for (const ddl of POSTDEPLOY_VERIFIER_TEST_DDL) {
        const statements = ddl.split(';').map(s => s.trim()).filter(Boolean);
        for (const stmt of statements) {
          await pool.query(stmt);
        }
      }

      // Seed mínimo para loadBatchTasks (BATCH_TASKS_SQL), mesmo padrão do spec de lane capacity.
      await pool!.query(`INSERT INTO agentes (id, nome, openclaw_agent_id) VALUES (1, 'Projeto Teste', 'test-agent')`)
      await pool!.query(`INSERT INTO projetos_captados (id, nome, slug, agente_id) VALUES (1, 'Projeto Teste', 'test-project', 1)`)
      await pool!.query(
        `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)
         VALUES (1, '/tmp/repo', 'main', 'npm run build', 'npm test')`,
      )
      await pool!.query(
        `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id)
         VALUES (1, 1, 'Tarefa origem', 'Descrição', 'task-001')`,
      )
    } catch (error) {
      console.error('[test] Falha ao preparar MySQL para spec:', (error instanceof Error ? error.message : String(error)).slice(0, 300));
      throw error; // Alto-falante explícito se MySQL não está disponível.
    }
  });

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined);
    if (scratch && scratch.admin && scratch.database) {
      await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined);
    }
  });

  it('bootScan alcança órfã running com lease de intenção vencida e re-pendenciona/resgata em minutos', async () => {
    const batchId = 'batch-intent-expired'

    // Limpa resíduo de runs anteriores no scratch.
    await pool!.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId])
    await pool!.query(`DELETE FROM deploy_requests WHERE batch_id = ?`, [batchId])
    await pool!.query(`DELETE FROM deploy_batches WHERE batch_id = ?`, [batchId])

    // Batch succeeded recente + verificação 'running' ÓRFÃ: updated_at AGORA
    // (dentro da janela stale — o predicate clássico NÃO a alcançaria), sem
    // veredito, retry_count=0 e lease de INTENÇÃO já VENCIDA há um minuto.
    await pool!.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id, generation)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', ?, 1)`,
      [batchId],
    )
    await pool!.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES (?, '/tmp/repo', 'main', 'abc1234', 'succeeded', NOW())`,
      [batchId],
    )
    await pool!.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, verdict_json, retry_count, intent_lease_expires_at)
       VALUES (?, 'running', NULL, 0, DATE_SUB(NOW(), INTERVAL 60 SECOND))`,
      [batchId],
    )

    const worker = { executeTask: vi.fn(async () => ({ success: true, response: '', attempts: 1, model: 'test-model' })) } as never
    const prompts = { resolve: async () => ({ text: 'prompt', promptId: 1, versionId: 1, executionRowId: 1 }) } as never

    // staleRunningMinutes padrão (~20min): updated_at da órfã está DENTRO da
    // janela — o único caminho que pode alcançá-la é a lease de intenção.
    const verifier = new PostDeployVerifier(pool!, worker as never, prompts as never, {} as never, {} as never)

    try {
      await verifier.bootScan()

      // A retomada claimou a linha (CAS pending→running ou re-pendência + claim).
      const [rows] = await pool!.query<Array<{ status: string; retry_count: number | null }>>(
        `SELECT status, retry_count FROM motor_postdeploy_verifications WHERE batch_id = ?`,
        [batchId],
      )
      expect(rows.length).toBeGreaterThan(0)
      // Não ficou mais 'running' com lease vencida sem dono vivo.
      for (const row of rows) {
        if (row.status === 'running') {
          // Se voltou para running é porque o scan claimou e está executando agora.
          continue
        }
        expect(['pending', 'consistent', 'failed']).toContain(row.status)
      }

      // Verificação final: a linha não pode mais estar em estado de órfã intocada.
      const [finalRow] = await pool!.query<Array<{ status: string; lease_ok: number | null; claim_execution_id: string | null }>>(
        `SELECT status, claim_execution_id,
                (intent_lease_expires_at IS NULL OR intent_lease_expires_at > NOW()) AS lease_ok
         FROM motor_postdeploy_verifications WHERE batch_id = ?`,
        [batchId],
      );

      if (finalRow && finalRow[0]) {
        // Se ainda estiver 'running', o scan a reivindicou de fato: a lease de
        // intenção deve estar viva (renovada no CAS do claim, migration 0142) e
        // nunca vencida sem dono; o dono do claim fica registrado.
        expect(finalRow[0].status !== 'running' || Number(finalRow[0].lease_ok) === 1).toBe(true);
        if (finalRow[0].status === 'running') {
          expect(String(finalRow[0].claim_execution_id ?? '').startsWith('boot-scan-')).toBe(true);
        }
      } else {
        throw new Error('Linha de verificação desapareceu inesperadamente');
      }

    } finally {
      // Cleanup explícito mesmo se o teste falhar.
      await pool!.query(`DELETE FROM motor_postdeploy_verifications WHERE batch_id = ?`, [batchId]).catch(() => {})
      await pool!.query(`DELETE FROM deploy_requests WHERE batch_id = ?`, [batchId]).catch(() => {})
      await pool!.query(`DELETE FROM deploy_batches WHERE batch_id = ?`, [batchId]).catch(() => {})
    }
  })

})
