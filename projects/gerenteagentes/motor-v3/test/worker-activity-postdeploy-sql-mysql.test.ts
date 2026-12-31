// @vitest-environment node
/**
 * Regressão MySQL REAL das duas queries do bloco postDeploy de WorkerActivity
 * (task-p2-1397, subtarefa 1 / bloqueio pós-deploy).
 *
 * Causa raiz corrigida em src/status/WorkerActivity.ts: as queries
 * readPostDeployWorking e readPendingPostDeployVerifications traziam parêntese
 * desbalanceado em CAST(COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR))) AS CHAR)
 * → errno 1064 no MySQL; o catch silencioso degradava para []/null e travava o
 * card 'Pós Deploy' em idle/pendingCount:0. Correção alinhada ao padrão canônico:
 * COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR)).
 *
 * Este teste extrai a SQL LITERAL da fonte (não reimplementa), executa contra um
 * scratch isolado e prova: (a) ausência de errno 1064 nas duas queries; (b) retorno
 * das linhas esperadas; (c) controle negativo — a sintaxe ANTIGA falha com errno 1064
 * no mesmo servidor (prova que o harness detectaria a regressão); (d) estados do
 * bloco postDeploy via getActivity() ('working' com lease viva; 'waiting_motor' com
 * verificação pendente + motor trabalhando).
 *
 * Convenção da casa: sem MySQL alcançável o teste FALHA alto (sem skip silencioso),
 * usando envs MOTOR_MYSQL_* / MYSQL_* via resolveMotorMySqlEnv().
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'

import { WorkerActivityService } from '../src/status/WorkerActivity.js'
import {
  applyScratchDdlIdempotent,
  applyScratchSchema,
  REALTIME_PROJECTION_SCRATCH_DDL,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  WORKER_ACTIVITY_POSTDEPLOY_SCRATCH_DDL,
} from './mysql-regression-support.js'

type Scratch = Awaited<ReturnType<typeof createScratchDatabase>>

/** Extrai as SQL literais das duas queries do pós-deploy direto da fonte. */
function extrairSqlsPosDeploy(): { working: string; pending: string } {
  const fonte = readFileSync(
    fileURLToPath(new URL('../src/status/WorkerActivity.ts', import.meta.url)),
    'utf8',
  )
  const matches = [...fonte.matchAll(/this\.pool\.query<[^>]+>\(`([\s\S]+?)`\)/g)].map(m => m[1]!)
  // Marcadores EXCLUSIVOS de cada query (o marcador da tabela
  // `motor_postdeploy_verifications` colide com o LEFT JOIN da query working).
  const workingMatches = matches.filter(sql => sql.includes("e.phase = 'postdeploy_monitor'"))
  const pendingMatches = matches.filter(sql => sql.includes("pv.status IN ('pending', 'running')"))
  if (workingMatches.length !== 1 || pendingMatches.length !== 1) {
    throw new Error(
      `Esperava exatamente uma SQL para cada leitura; obtive working=${workingMatches.length}, pending=${pendingMatches.length} — marcadores colidindo ou ausente`,
    )
  }
  const [working] = workingMatches
  const [pending] = pendingMatches
  if (!working || !pending) {
    throw new Error('SQL do pós-deploy não encontrada na fonte (esperava as duas queries de WorkerActivity)')
  }
  return { working, pending }
}

describe('SQL do pós-deploy em MySQL real — regressão parênteses (task-p2-1397/2522)', () => {
  let scratch: Scratch | undefined
  let pool: Pool | undefined

  beforeAll(async () => {
    const env = resolveMotorMySqlEnv()
    scratch = await createScratchDatabase(env)
    pool = createScratchPool(env, scratch.database)
    // Schema base do motor (tarefas/deploy_batches/deploy_requests/subtarefas/…) +
    // projeção realtime (motor_active_executions) + DDL reduzido do bloco
    // postDeploy (verificações + test_gate_jobs).
    await applyScratchSchema(pool)
    await applyScratchDdlIdempotent(pool, [...REALTIME_PROJECTION_SCRATCH_DDL])
    await applyScratchDdlIdempotent(pool, WORKER_ACTIVITY_POSTDEPLOY_SCRATCH_DDL)

    // Cenário estável compartilhado: tarefa com external_id, batch succeeded e a
    // request que liga os dois (espelha o alvo do finding: linha de verificação + batch).
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, descricao, external_id) VALUES (1, 1, 'Tarefa sete', 'Desc', 'task-7')`,
    )
    await pool.query(
      `INSERT INTO deploy_batches (batch_id, repo_path, base_branch, expected_commit, status, finished_at)
       VALUES ('deploy-b1', '/tmp/repo', 'main', 'abc1234', 'succeeded', DATE_SUB(NOW(), INTERVAL 3 HOUR))`,
    )
    await pool.query(
      `INSERT INTO deploy_requests (tarefa_id, repo_path, requested_commit, base_branch, status, batch_id)
       VALUES (1, '/tmp/repo', 'abc1234', 'main', 'succeeded', 'deploy-b1')`,
    )
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (scratch) await dropScratchDatabase(scratch.admin, scratch.database).catch(() => undefined)
  })

  /** Limpa apenas as tabelas mutáveis entre cenários. */
  async function limparMutaveis(): Promise<void> {
    for (const table of ['motor_postdeploy_verifications', 'motor_active_executions', 'test_gate_jobs']) {
      await pool!.query(`DELETE FROM \`${table}\``)
    }
  }

  it('as duas SQL extraídas da fonte executam sem errno 1064 e retornam as linhas esperadas', async () => {
    const { working: sqlWorking, pending: sqlPending } = extrairSqlsPosDeploy()
    // Guarda estática complementar à regressão unitária: a sintaxe antiga sumiu da fonte.
    expect(sqlWorking).not.toContain('CHAR))) AS CHAR')
    expect(sqlPending).not.toContain('CHAR))) AS CHAR')

    await limparMutaveis()
    // Lease viva de pós-deploy + verificação claimada pela mesma execução.
    await pool!.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, phase, started_at, heartbeat_at, expires_at)
       VALUES ('exec-pd-x', 1, 'postdeploy_monitor', DATE_SUB(NOW(), INTERVAL 10 SECOND), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
    )
    await pool!.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, retry_count, claim_execution_id)
       VALUES ('deploy-b1', 'running', 0, 'exec-pd-x')`,
    )

    // Execução REAL das duas queries literais — com a sintaxe antiga isto lançaria
    // ER_PARSE_ERROR errno 1064 e o teste falharia aqui. Ordem espelha o serviço:
    // pending primeiro, working depois (a execução claimada também aparece como pendente).
    const [rowsPending] = await pool!.query<Array<{ batch_id: string; status: string; task_id: string | null; titulo: string | null }>>(sqlPending)
    expect(rowsPending).toHaveLength(1)
    expect(rowsPending[0]).toMatchObject({ batch_id: 'deploy-b1', status: 'running', task_id: 'task-7', titulo: 'Tarefa sete' })

    const [rowsWorking] = await pool!.query<Array<{ execution_id: string; task_id: string | null; titulo: string | null; batch_id: string | null }>>(sqlWorking)
    expect(rowsWorking).toHaveLength(1)
    expect(rowsWorking[0]).toMatchObject({ execution_id: 'exec-pd-x', task_id: 'task-7', titulo: 'Tarefa sete', batch_id: 'deploy-b1' })
  })

  it('controle negativo no MESMO servidor: a sintaxe ANTIGA (parêntese desbalanceado) falha com errno 1064', async () => {
    const sqlAntiga = `SELECT CAST(COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR))) AS CHAR AS task_id FROM tarefas t WHERE t.id = 1`
    let errno = 0
    try {
      await pool!.query(sqlAntiga)
    } catch (error) {
      errno = Number((error as { errno?: unknown }).errno ?? 0)
    }
    // Prova que o harness/servidor detectaria a regressão — sem isto, um MySQL por
    // tolerância de parser mascararia a sintaxe quebrada.
    expect(errno).toBe(1064)
  })

  it("getActivity() expõe state='working' quando há lease viva de pós-deploy", async () => {
    await limparMutaveis()
    await pool!.query(
      `INSERT INTO motor_active_executions (execution_id, tarefa_id, phase, started_at, heartbeat_at, expires_at)
       VALUES ('exec-pd-y', 1, 'postdeploy_monitor', DATE_SUB(NOW(), INTERVAL 5 SECOND), NOW(), DATE_ADD(NOW(), INTERVAL 20 MINUTE))`,
    )
    await pool!.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, retry_count, claim_execution_id)
       VALUES ('deploy-b1', 'running', 0, 'exec-pd-y')`,
    )

    const activity = new WorkerActivityService(pool!, () => [])
    const result = await activity.getActivity()

    expect(result.postDeploy).toEqual({ state: 'working', taskId: 'task-7', batchId: 'deploy-b1', titulo: 'Tarefa sete', pendingCount: 0 })
  })

  it("getActivity() expõe state='waiting_motor' com verificação pendente e motor trabalhando (FIFO)", async () => {
    await limparMutaveis()
    // Sem lease de pós-deploy ⇒ working=null; verificação pendente + predicado canônico
    // de repouso ativo (test_gate_jobs processing) ⇒ próxima tarefa exibida.
    await pool!.query(
      `INSERT INTO motor_postdeploy_verifications (batch_id, status, retry_count) VALUES ('deploy-b1', 'pending', 0)`,
    )
    await pool!.query(
      `INSERT INTO test_gate_jobs (request_message_id, tarefa_id, phase, status) VALUES ('msg-waiting-1', 1, 'pre_deploy', 'processing')`,
    )

    const activity = new WorkerActivityService(pool!, () => [])
    const result = await activity.getActivity()

    expect(result.postDeploy).toEqual({ state: 'waiting_motor', taskId: 'task-7', batchId: 'deploy-b1', titulo: 'Tarefa sete', pendingCount: 1 })
  })
})
