// @vitest-environment node
/**
 * task-p2-1278 subtarefa 4 — REGRESSÃO CONTRA MySQL REAL da vaga única de
 * urgência retida até o DEPLOY (criarTarefa). Os fakes de unidade não exercitam
 * o predicado `terminal_status IS NULL OR (completed AND NOT EXISTS deploy
 * 'succeeded')` nem o lock `FOR UPDATE` contra o schema real — este arquivo
 * prova:
 *  (a) 2ª urgente recusada (409) enquanto a 1ª está completed-sem-deploy
 *      (o furo da janela task-p2-1277: ~100min de slot indevidamente livre);
 *  (a2) urgente não-terminal (análise/desenvolvimento) também recusa;
 *  (a3) completed + deploy_request 'failed' continua recusando (só
 *      'succeeded' libera);
 *  (b) após deploy_request 'succeeded' a criação é aceita;
 *  (c) após cancel/fail (terminal_status != completed) a criação é aceita;
 *  (d) dois creates concorrentes NUNCA furam a vaga (lock FOR UPDATE na linha
 *      do projeto — exatamente uma urgente criada);
 *  (e) tarefa NÃO-urgente não é afetada pela vaga ocupada.
 *
 * Convenção `*.functional.spec.ts`: excluída da suíte padrão (vitest.config.ts)
 * e executada separadamente no ambiente de integração (MySQL do compose — mesma
 * precedência de env do motor: MOTOR_MYSQL_* -> MYSQL_* -> host.docker.internal:3308).
 * Banco scratch `motor_v3_scratch<char>` (GRANT do usuário de teste); falha
 * alto se o MySQL estiver indisponível — nenhum skip silencioso.
 * DDL mínimo fiel às colunas tocadas por criarTarefa/seed (FKs omitidas —
 * mesmo padrão de motor-v3/test/mysql-regression-support.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConnection, createPool } from 'mysql2/promise';
import type { Connection, Pool } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { ConflictException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import { GerenteAgentesService } from '../gerenteagentes.service';

interface MySqlEnv { host: string; port: number; user: string; password: string }

/** Mesma precedência do pool do motor (start.ts). */
function resolveEnv(): MySqlEnv {
  return {
    host: process.env.MOTOR_MYSQL_HOST || process.env.MYSQL_HOST || 'host.docker.internal',
    port: Number(process.env.MOTOR_MYSQL_PORT || process.env.MYSQL_PORT || 3308),
    user: process.env.MOTOR_MYSQL_USER || process.env.MYSQL_USER || 'biblioteca',
    password: process.env.MOTOR_MYSQL_PASSWORD || process.env.MYSQL_PASSWORD || '',
  };
}

const SCRATCH_PREFIX = 'motor_v3_scratch';
const SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

const DDL = [
  `CREATE TABLE projetos_captados (
     id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
     nome VARCHAR(200) NOT NULL,
     slug VARCHAR(100) NOT NULL UNIQUE,
     ativo TINYINT(1) NOT NULL DEFAULT 1,
     agente_id BIGINT UNSIGNED NULL,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
   )`,
  `CREATE TABLE tarefas (
     id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
     external_id VARCHAR(64) UNIQUE,
     projeto_id BIGINT UNSIGNED NOT NULL,
     titulo VARCHAR(200) NOT NULL,
     descricao TEXT,
     tipo ENUM('desenvolvimento','automacao','verificacao') NOT NULL DEFAULT 'desenvolvimento',
     ultima_mensagem_erro TEXT,
     max_rework INT NOT NULL DEFAULT 3,
     hard_timeout_ms BIGINT NULL,
     depends_on_task_id BIGINT UNSIGNED NULL,
     auto_start TINYINT(1) NOT NULL DEFAULT 0,
     urgente TINYINT(1) NOT NULL DEFAULT 0,
     plan_coverage JSON NULL,
     paused_at TIMESTAMP NULL,
     boot_retry_count INT NOT NULL DEFAULT 0,
     funcionalidade_id BIGINT UNSIGNED NULL,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
   )`,
  `CREATE TABLE task_runtime_facts (
     tarefa_id BIGINT UNSIGNED PRIMARY KEY,
     provider VARCHAR(100) NULL,
     terminal_status VARCHAR(30) NULL,
     terminal_at TIMESTAMP NULL,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
   )`,
  `CREATE TABLE deploy_requests (
     id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
     tarefa_id BIGINT UNSIGNED NOT NULL,
     repo_path VARCHAR(1000) NOT NULL,
     status ENUM('pending','running','succeeded','failed','cancelled','aguardando_bloco') NOT NULL DEFAULT 'pending',
     batch_id VARCHAR(100) NULL,
     funcionalidade_id BIGINT UNSIGNED NULL,
     last_error TEXT,
     requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     started_at TIMESTAMP NULL,
     finished_at TIMESTAMP NULL,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
     UNIQUE KEY deploy_requests_tarefa_unique (tarefa_id)
   )`,
  `CREATE TABLE tarefa_eventos (
     id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
     tarefa_id BIGINT UNSIGNED NULL,
     tarefa_external_id VARCHAR(64) NULL,
     evento VARCHAR(40) NOT NULL,
     ator VARCHAR(255) NOT NULL,
     origem VARCHAR(40) NOT NULL,
     payload JSON NULL,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
   )`,
  `CREATE TABLE motor_outbox (
     id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
     message_id VARCHAR(200) NOT NULL UNIQUE,
     type VARCHAR(200) NOT NULL,
     task_id VARCHAR(100) NOT NULL,
     execution_id VARCHAR(200) NOT NULL,
     payload_json JSON NOT NULL,
     \`timestamp\` TIMESTAMP NOT NULL,
     correlation_id VARCHAR(200) NULL,
     causation_id VARCHAR(200) NULL,
     status ENUM('pending','published') NOT NULL DEFAULT 'pending',
     attempt INT NOT NULL DEFAULT 0,
     defer_count INT NOT NULL DEFAULT 0,
     last_error TEXT,
     published_at TIMESTAMP NULL,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
     UNIQUE KEY motor_outbox_logical_key_unique (type, task_id, correlation_id)
   )`,
  `CREATE TABLE realtime_event_outbox (
     id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
     event_id VARCHAR(36) NOT NULL UNIQUE,
     task_id BIGINT UNSIGNED NOT NULL,
     source_task_id VARCHAR(64) NULL,
     project_id BIGINT UNSIGNED NOT NULL,
     subtask_id BIGINT UNSIGNED NULL,
     type VARCHAR(100) NOT NULL,
     previous_status VARCHAR(40) NULL,
     status VARCHAR(40) NULL,
     payload JSON NOT NULL,
     per_task_seq BIGINT UNSIGNED NOT NULL,
     delivery_status ENUM('pending','published','failed','dead','superseded') NOT NULL DEFAULT 'pending',
     attempts INT NOT NULL DEFAULT 0,
     last_error TEXT,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     published_at TIMESTAMP NULL
   )`,
];

let admin: Connection;
let pool: Pool;
let database = '';
let db: any;
let service: GerenteAgentesService;

const projeto = { id: 640, slug: 'gerenteagentes' } as never;

async function q<T = any>(sqlText: string, params?: unknown[]): Promise<T> {
  const [rows] = await pool.query(sqlText, params as any);
  return rows as T;
}

/** Semear uma urgente no projeto 2 com o terminal_status dado (undefined = sem fato). */
async function semearUrgente(terminalStatus: string | undefined): Promise<number> {
  const r: any = await q(
    `INSERT INTO tarefas (external_id, projeto_id, titulo, tipo, urgente)
     VALUES ('task-p2-10', 2, 'Urgente em janela', 'desenvolvimento', 1)`,
  );
  const tarefaId = Number(r.insertId);
  if (terminalStatus !== undefined) {
    await q(
      `INSERT INTO task_runtime_facts (tarefa_id, terminal_status, terminal_at) VALUES (?, ?, NOW())`,
      [tarefaId, terminalStatus],
    );
  }
  return tarefaId;
}

async function semearDeploy(tarefaId: number, status: string): Promise<void> {
  await q(
    `INSERT INTO deploy_requests (tarefa_id, repo_path, status) VALUES (?, '/repo/teste', ?)`,
    [tarefaId, status],
  );
}

async function limparTarefas(): Promise<void> {
  await q('DELETE FROM realtime_event_outbox');
  await q('DELETE FROM motor_outbox');
  await q('DELETE FROM tarefa_eventos');
  await q('DELETE FROM deploy_requests');
  await q('DELETE FROM task_runtime_facts');
  await q('DELETE FROM tarefas');
}

async function contarUrgentes(): Promise<number> {
  const rows: any[] = await q('SELECT COUNT(*) AS n FROM tarefas WHERE urgente = 1');
  return Number(rows[0].n);
}

function criarUrgente(titulo: string) {
  return service.criarTarefa(projeto, {
    managedProjectId: 2,
    titulo,
    tipo: 'desenvolvimento',
    urgente: true,
  });
}

beforeAll(async () => {
  const env = resolveEnv();
  try {
    admin = await createConnection({
      host: env.host, port: env.port, user: env.user, password: env.password,
      connectTimeout: 10_000,
    });
  } catch (error) {
    throw new Error(
      `MySQL indisponível para o teste de regressão (host=${env.host} port=${env.port} user=${env.user}): ` +
      `${error instanceof Error ? error.message : String(error)}. ` +
      'Defina MOTOR_MYSQL_*/MYSQL_* com um MySQL alcançável — este teste não faz skip silencioso.',
      { cause: error },
    );
  }
  let criado = false;
  for (let attempt = 0; attempt < 12 && !criado; attempt += 1) {
    database = `${SCRATCH_PREFIX}${SUFFIX_CHARS[Math.floor(Math.random() * SUFFIX_CHARS.length)]}`;
    try {
      await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      criado = true;
    } catch (error) {
      if ((error as { code?: string }).code !== 'ER_DB_CREATE_EXISTS') {
        throw new Error(`Falha ao criar database scratch (${database}): ${String((error as Error)?.message)}`, { cause: error });
      }
    }
  }
  if (!criado) throw new Error('Não foi possível criar uma database scratch após 12 tentativas');

  pool = createPool({
    host: env.host, port: env.port, user: env.user, password: env.password,
    database, charset: 'utf8mb4', connectionLimit: 4,
  });
  for (const stmt of DDL) await pool.query(stmt);
  await pool.query(
    `INSERT INTO projetos_captados (id, nome, slug, ativo, agente_id) VALUES (2, 'Projeto X', 'projeto-x', 1, 1)`,
  );

  db = drizzle(pool as never);
  const config = {
    get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined),
  } as unknown as ConfigService;
  service = new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    config,
  );
});

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  if (admin && database.startsWith(SCRATCH_PREFIX)) {
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
});

describe('criarTarefa — vaga única de urgência retida até o deploy (MySQL real)', () => {
  it('(a) urgente completed SEM deploy_request → 2ª urgente recusada (409), nada é inserido', async () => {
    await limparTarefas();
    await semearUrgente('completed');

    await expect(criarUrgente('Segunda urgente')).rejects.toBeInstanceOf(ConflictException);
    expect(await contarUrgentes()).toBe(1);
  });

  it('(a2) urgente não-terminal (sem terminal_status — análise/desenvolvimento) → 409', async () => {
    await limparTarefas();
    await semearUrgente(undefined); // sem fato: não-terminal

    await expect(criarUrgente('Segunda urgente')).rejects.toBeInstanceOf(ConflictException);
    expect(await contarUrgentes()).toBe(1);
  });

  it("(a3) completed + deploy_request 'failed' → ainda 409 (só 'succeeded' libera)", async () => {
    await limparTarefas();
    const tarefaId = await semearUrgente('completed');
    await semearDeploy(tarefaId, 'failed');

    await expect(criarUrgente('Segunda urgente')).rejects.toBeInstanceOf(ConflictException);
    expect(await contarUrgentes()).toBe(1);
  });

  it("(b) completed + deploy_request 'succeeded' → slot livre, criação aceita", async () => {
    await limparTarefas();
    const tarefaId = await semearUrgente('completed');
    await semearDeploy(tarefaId, 'succeeded');

    const criada: any = await criarUrgente('Nova urgente após deploy');
    expect(criada.id).toBeTruthy();
    expect(await contarUrgentes()).toBe(2);
  });

  it("(c) urgente 'cancelled' / 'failed' sem deploy → slot livre, criação aceita", async () => {
    await limparTarefas();
    await semearUrgente('cancelled');
    const criada: any = await criarUrgente('Urgente após cancelamento');
    expect(criada.id).toBeTruthy();

    await limparTarefas();
    await semearUrgente('failed');
    const criada2: any = await criarUrgente('Urgente após falha');
    expect(criada2.id).toBeTruthy();
  });

  it('(d) dois creates concorrentes → exatamente uma urgente criada (lock FOR UPDATE)', async () => {
    await limparTarefas();

    const resultados = await Promise.allSettled([
      criarUrgente('Corrida A'),
      criarUrgente('Corrida B'),
    ]);

    const fulfilled = resultados.filter((r) => r.status === 'fulfilled');
    const rejected = resultados.filter(
      (r) => r.status === 'rejected' && r.reason instanceof ConflictException,
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(await contarUrgentes()).toBe(1);
  });

  it('(e) tarefa NÃO-urgente não é bloqueada pela vaga ocupada', async () => {
    await limparTarefas();
    await semearUrgente('completed');

    const criada: any = await service.criarTarefa(projeto, {
      managedProjectId: 2,
      titulo: 'Tarefa normal na janela urgente',
      tipo: 'desenvolvimento',
    });
    expect(criada.id).toBeTruthy();
    expect(await contarUrgentes()).toBe(1); // a normal não ocupa a vaga
  });
});
