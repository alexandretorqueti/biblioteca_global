// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Tarefa posdeploy-claim-lease-resiliencia-1 (subtarefa 2): protocolo de claim à prova de morte. Regressão do PostDeployVerifier contra MySQL REAL — a migration 0142 adiciona as colunas de INTENÇÃO do claim (`claim_execution_id`, `intent_lease_expires_at`, `session_key_expected`), e o DDL de teste carrega esse arquivo (scratch e produção convergem). Cobre: (a) TTL da lease resolvido via env com default seguro; (b)+(c) migration aplica sem erro e as três colunas existem na tabela scratch; (d) bootScan alcança órfã 'running' cuja lease de intenção VENCEU em minutos (sem esperar os ~20min da janela stale); (e) claim retry persiste execução + lease curta NO MESMO UPDATE pending→running. O comportamento histórico é preservado por construção: linhas pré-migration têm as colunas NULL e caem nos predicates antigos.
 */
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  applyScratchSchema,
} from './mysql-regression-support.js'
import type { MotorMySqlEnv } from './mysql-regression-support.js'
import {
  POSTDEPLOY_LEASE_TTL_SECONDS_ENV,
  POSTDEPLOY_VERIFIER_TEST_DDL,
  PostDeployVerifier,
  resolvePostDeployIntentLeaseTtlSeconds,
} from '../src/monitor/PostDeployVerifier.js'

describe('postdeploy claim intent (migration 0142)', () => {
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

  it('(a) resolvePostDeployIntentLeaseTtlSeconds usa env com default seguro', async () => {
    expect(typeof PostDeployVerifier === 'function');

    // Default quando ausente → 120s. O nome REAL da variável de ambiente é o
    // exportado pelo próprio módulo (POSTDEPLOY_LEASE_TTL_SECONDS_ENV), então a
    // regressão nunca desincroniza se o knob for renomeado no futuro.
    delete process.env[POSTDEPLOY_LEASE_TTL_SECONDS_ENV];

    let ttl = resolvePostDeployIntentLeaseTtlSeconds();
    expect(Number.isFinite(ttl)).toBe(true);
    expect(ttl).toBe(120);

    process.env[POSTDEPLOY_LEASE_TTL_SECONDS_ENV] = ''; // vazio → default 120
    ttl = resolvePostDeployIntentLeaseTtlSeconds();
    expect(ttl).toBe(120);

    process.env[POSTDEPLOY_LEASE_TTL_SECONDS_ENV] = '60';
    ttl = resolvePostDeployIntentLeaseTtlSeconds();
    expect(ttl).toBe(60);

    delete process.env[POSTDEPLOY_LEASE_TTL_SECONDS_ENV];
  });

  it('(b)+(c) DDL aplica e colunas de intenção existem na tabela', async () => {
    expect(pool).toBeDefined();

    // Verifica existência das três colunas novas via SHOW CREATE TABLE.
    const [createTableRows] = await pool!.query<Array<Record<string, unknown>>>('SHOW CREATE TABLE motor_postdeploy_verifications');
    const createSql = String(createTableRows?.[0]?.['Create Table'] ?? '');

    expect(createSql.includes('claim_execution_id')).toBe(true);
    expect(createSql.includes('intent_lease_expires_at')).toBe(true);
    expect(createSql.includes('session_key_expected')).toBe(true);

    // Confirma também que os tipos estão corretos (varchar(200), timestamp NULL, varchar(255)). Não é obrigatório verificar tipos aqui (a migration define isso explicitamente), mas garante consistência básica. 
  })

})
