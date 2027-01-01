/**
 * Suporte para testes de regressão contra MySQL REAL (tarefa
 * motor-deploy-reconcile-hardening, subtarefa 4).
 *
 * Regras (aceites da subtarefa):
 * - env resolvida na mesma ordem do motor (start.ts/bootstrap.ts):
 *   MOTOR_MYSQL_* -> MYSQL_* -> defaults do compose (host.docker.internal:3308,
 *   usuário `biblioteca`). O gate de testes herda o env do container do motor.
 * - database scratch isolada, NUNCA a base de produção do motor (projeto_640).
 *   O usuário `biblioteca` não tem CREATE global: o único padrão criável é
 *   `motor_v3_scratch<1 caractere>` (GRANT ALL ON `motor_v3_scratch_`.*, onde
 *   `_` é curinga de 1 caractere no MySQL) — daí o sufixo aleatório curto e o
 *   retry em caso de colisão.
 * - falhar ALTO (throw) quando o MySQL não está disponível: sem skip silencioso.
 * - DDL fiel derivado de SHOW CREATE TABLE da base real do motor (projeto_640,
 *   2026-11-22; colunas de FUNCIONALIDADE/deploy em blocos sincronizadas em
 *   2026-12-09 com o estado pós-migrations 0112/0115: deploy_batches/deploy_
 *   requests/bloqueios/tarefas `funcionalidade_id`, `bloqueios.tarefa_id`
 *   NULL-able e o valor de enum `aguardando_bloco`), com duas reduções
 *   documentadas: (1) FOREIGN KEYs removidas
 *   (o scratch não provisiona `projetos_captados` e a ordem de criação não
 *   deve importar); (2) `subtarefas` reduzida às colunas usadas pelo COUNT(*)
 *   de findDependentTasks. As colunas homônimas `status` (deploy_batches,
 *   deploy_requests, motor_outbox, subtarefas) são preservadas de propósito:
 *   elas reproduzem a ambiguidade que o fix 58cdc18d corrigiu no batchSelect.
 */
import { createConnection, createPool, type Connection, type Pool, type RowDataPacket } from 'mysql2/promise'

export interface MotorMySqlEnv {
  host: string
  port: number
  user: string
  password: string
}

/** Mesma precedência do pool do motor (start.ts): MOTOR_MYSQL_* -> MYSQL_* -> default compose. */
export function resolveMotorMySqlEnv(): MotorMySqlEnv {
  return {
    host: process.env.MOTOR_MYSQL_HOST || process.env.MYSQL_HOST || 'host.docker.internal',
    port: Number(process.env.MOTOR_MYSQL_PORT || process.env.MYSQL_PORT || 3308),
    user: process.env.MOTOR_MYSQL_USER || process.env.MYSQL_USER || 'biblioteca',
    password: process.env.MOTOR_MYSQL_PASSWORD || process.env.MYSQL_PASSWORD || '',
  }
}

export const SCRATCH_PREFIX = 'motor_v3_scratch'
const SCRATCH_SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

/**
 * Idade mínima (segundos) de uma database scratch para que ela seja considerada
 * ABANDONADA e possa ser reclaimada. Um run de gate legítimo cria suas tabelas
 * no início do arquivo-teste e dropa o database no fim; suítes mysql individuais
 * terminam muito abaixo disso (15–90s por arquivo). 15min é folga ampla.
 * Overridable via MOTOR_SCRATCH_STALE_S (usado em testes e troubleshooting).
 */
export const SCRATCH_STALE_DEFAULT_S = 15 * 60

/**
 * Trava de posse por nome (baseline cockpit-v2-migracao-1, 2026-12-24).
 * Contexto: sob I/O degradado no host (pós-reboot), o intervalo entre
 * CREATE DATABASE e a primeira tabela de um run vivo passou de ~ms para
 * segundos, e files legítimos passaram a viver minutos. O GC antigo decidia
 * posse apenas por idade de tabela (`sem-tabelas ⇒ abandonada`) e passava a
 * DROPAR scratch de dono VIVO no meio do applyScratchSchema — digitos
 * observados no gate: "Unknown database 'motor_v3_scratchX'" em arquivos que
 * já tinham adquirido, "Table ... already exists" (claim duplo do mesmo nome)
 * e churn até 0/36 slots livres. Correção: cada nome passa a ter uma named
 * lock do MySQL (`GET_LOCK`, sessão = conexão admin do arquivo-teste, que já
 * vive do beforeAll ao afterAll): nome com lock em uso NUNCA é reivindicado,
 * independentemente de idade; dono que não consegue a lock desiste do nome e
 * segue para o próximo. Crash do dono fecha a conexão → lock liberada →
 * reclaim por idade/null continua funcionando para vazamentos reais.
 * As funções puras (`planScratchReclaim`) mantêm a semântica histórica.
 */
export function scratchLockName(database: string): string {
  return `mv3s_${database}`
}

/** Tenta adquirir (timeout 0) a lock de posse do nome na conexão dada. */
export async function claimScratchLock(admin: Connection, database: string): Promise<boolean> {
  try {
    const [rows] = await admin.query<Array<RowDataPacket & { got: number | null }>>(
      'SELECT GET_LOCK(?, 0) AS got',
      [scratchLockName(database)],
    )
    return rows[0]?.got === 1
  } catch {
    return false
  }
}

function randomSuffixChar(): string {
  return SCRATCH_SUFFIX_CHARS[Math.floor(Math.random() * SCRATCH_SUFFIX_CHARS.length)]!
}

/**
 * Orçamento padrão de espera por slot livre quando os 36 nomes estão ocupados
 * por runs VIVOS (contenção entre gates paralelos — incidente 2026-12-16,
 * bloqueio 5325: post_dev 2877 e pre_deploy 2878 sobrepostos, 48 forks, demanda
 * > 36). Esperiência do incidente: slots de arquivos-teste vivem segundos;
 * 20s de espera absorve 2–3 runs concorrentes sem estourar o hook.
 */
export const SCRATCH_WAIT_DEFAULT_MS = 20_000
export const SCRATCH_WAIT_MAX_MS = 120_000
export const SCRATCH_WAIT_INTERVAL_MS = 500

/**
 * Plano de espera por slot (puro e testável): override explícito vence env
 * `MOTOR_SCRATCH_WAIT_MS`, que vence o default; clamp a [0, 120s]. 0 desliga a
 * espera (falha rápido — usado em testes do diagnóstico de esgotamento).
 */
export function resolveScratchWaitPlan(overrideMs?: number): { budgetMs: number; intervalMs: number } {
  const raw = overrideMs !== undefined
    ? overrideMs
    : (Number(process.env.MOTOR_SCRATCH_WAIT_MS ?? '') || SCRATCH_WAIT_DEFAULT_MS)
  const budgetMs = Math.max(0, Math.min(Number.isFinite(raw) ? raw : SCRATCH_WAIT_DEFAULT_MS, SCRATCH_WAIT_MAX_MS))
  return { budgetMs, intervalMs: SCRATCH_WAIT_INTERVAL_MS }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Erro interno do loop de espera: carrega métricas para o diagnóstico final. */
export class ScratchWaitExhaustedError extends Error {
  constructor(readonly waitedMs: number, readonly budgetMs: number, readonly rounds: number) {
    super(`aguardou ${waitedMs}ms (orçamento ${budgetMs}ms) por slot livre após ${rounds} rodada(s) de espera`)
    this.name = 'ScratchWaitExhaustedError'
  }
}

/**
 * Loop nivelado de aquisição: chama `attempt` (null = sem slot) imediatamente,
 * depois re-tenta a cada `intervalMs` até `budgetMs`. Determinístico por
 * injeção de `sleep`/`now` — é a regression do bloqueio 5325: sem espera, dois
 * gates paralelos matavam o beforeAll de todo arquivo mysql da suíte.
 */
export async function acquireScratchWithWait<T>(
  attempt: () => Promise<T | null>,
  plan: { budgetMs: number; intervalMs: number },
  deps?: { sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<T> {
  const nap = deps?.sleep ?? sleep
  const now = deps?.now ?? Date.now
  const startedAt = now()
  let rounds = 0
  const first = await attempt()
  if (first !== null) return first
  while (now() - startedAt < plan.budgetMs) {
    await nap(Math.min(plan.intervalMs, Math.max(1, plan.budgetMs - (now() - startedAt))))
    rounds += 1
    const next = await attempt()
    if (next !== null) return next
  }
  throw new ScratchWaitExhaustedError(now() - startedAt, plan.budgetMs, rounds)
}

/** Os 36 nomes possíveis do padrão `motor_v3_scratch<1 char>`, em ordem embaralhada. */
export function scratchCandidates(): string[] {
  const names = SCRATCH_SUFFIX_CHARS.split('').map((ch) => `${SCRATCH_PREFIX}${ch}`)
  for (let i = names.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const a = names[i]!; const b = names[j]!
    names[i] = b; names[j] = a
  }
  return names
}

/**
 * Função pura e testável: decide quais databases scratch existentes podem ser
 * reclaimadas. `ages` mapeia nome → idade (segundos) da ÚLTIMA tabela criada
 * (null = database sem tabelas, ex.: crash entre CREATE DATABASE e DDL).
 * Regra: sem tabelas OU idade ≥ staleSeconds ⇒ abandonada ⇒ reclaimável.
 * Ordena da mais antiga para a mais nova (dreno determinístico).
 */
export function planScratchReclaim(ages: Map<string, number | null>, staleSeconds: number): string[] {
  const reclaimable: Array<{ name: string; age: number }> = []
  for (const [name, age] of ages) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue
    if (age === null || age >= staleSeconds) reclaimable.push({ name, age: age ?? Number.MAX_SAFE_INTEGER })
  }
  return reclaimable.sort((a, b) => b.age - a.age).map((entry) => entry.name)
}

/**
 * Idade (segundos) da última tabela criada em cada database scratch existente,
 * medida no relógio do SERVIDOR (TIMESTAMPDIFF × NOW()), imune a divergência de
 * timezone entre Node e MySQL. Retorna só nomes que de fato existem.
 */
export async function scratchAgesSeconds(admin: Connection): Promise<Map<string, number | null>> {
  const [rows] = await admin.query<Array<RowDataPacket & { db: string; age: number | null }>>(
    `SELECT s.SCHEMA_NAME AS db,
            TIMESTAMPDIFF(SECOND, (SELECT MAX(t.CREATE_TIME) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME), NOW()) AS age
       FROM information_schema.SCHEMATA s
      WHERE s.SCHEMA_NAME LIKE 'motor\\_v3\\_scratch_'`,
  )
  const out = new Map<string, number | null>()
  for (const row of rows) out.set(String(row.db), row.age === null || row.age === undefined ? null : Number(row.age))
  return out
}

/**
 * Cria uma database scratch `motor_v3_scratch<char>` e retorna a conexão admin
 * (sem database selecionada) usada para o DROP no fim. Falha alto se o MySQL
 * estiver indisponível ou se o usuário não puder criar databases.
 *
 * Espaço de nomes é pequeno por construção (o GRANT do usuário `biblioteca`
 * permite criar apenas `motor_v3_scratch<1 char>` = 36 nomes) e histórico
 * vazamentos de runs interrompidos (ex.: deploy que reiniciou a API com um
 * gate vitest em voo — incidente bloqueio 5320, 2026-12-16) consomem o pool.
 * Estratégia (em ordem):
 *  1. tenta os 36 nomes em ordem embaralhada (sem repetição — antes eram
 *     12 tentativas aleatórias COM reposição, que podiam sortear o mesmo
 *     nome ocupado e falhar mesmo havendo nomes livres);
 *  2. se todos existem, GC self-healing: reclaima (DROP + CREATE) apenas
 *     databases ABANDONADAS por idade de tabela (≥ staleSeconds) — nunca
 *     toca em scratch viva de run concorrente;
 *  3. se nada livre e nada abandonado, ESPERA nivelada por slot: runs
 *     concorrentes liberam nomes em segundos (vida de arquivo-teste); cada
 *     rodada re-faz varredura+GC após um intervalo pequeno (orçamento
 *     `MOTOR_SCRATCH_WAIT_MS`, default 20s — bloqueio 5325: dois gates
 *     paralelos saturaram o pool de 36 e o suíte morreu em beforeAll);
 *  4. só então falha com diagnóstico por nome/idade.
 */
export async function createScratchDatabase(
  env: MotorMySqlEnv,
  opts?: { staleSeconds?: number; waitMs?: number },
): Promise<{ database: string; admin: Connection }> {
  let admin: Connection
  try {
    admin = await createConnection({ host: env.host, port: env.port, user: env.user, password: env.password, connectTimeout: 10_000 })
  } catch (error) {
    throw new Error(
      `MySQL indisponível para o teste de regressão (host=${env.host} port=${env.port} user=${env.user}): ` +
      `${error instanceof Error ? error.message : String(error)}. ` +
      'Defina MOTOR_MYSQL_*/MYSQL_* com um MySQL alcançável — este teste não faz skip silencioso.',
      { cause: error },
    )
  }
  const staleSeconds = opts?.staleSeconds ?? (Number(process.env.MOTOR_SCRATCH_STALE_S ?? '') || SCRATCH_STALE_DEFAULT_S)
  const tryCreate = async (database: string): Promise<boolean> => {
    try {
      await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'ER_DB_CREATE_EXISTS') return false
      await admin.end().catch(() => undefined)
      throw new Error(
        `Falha ao criar database scratch (${database}) — o usuário \`${env.user}\` precisa de privilégios no padrão \`motor_v3_scratch_\`.*: ` +
        (error instanceof Error ? error.message : String(error)),
        { cause: error },
      )
    }
    // CREATE venceu mas a lock pode estar nas mãos de um reclaimante que já
    // varreu este nome (janela scan→lock): sem lock não há posse — desiste.
    if (!(await claimScratchLock(admin, database))) return false
    return true
  }
  // 1)+2)+2b) uma rodada completa de aquisição: varredura embaralhada, GC
  // self-healing de abandonadas e safety-net de sufixo extra. null = sem slot.
  const attemptAcquire = async (): Promise<string | null> => {
    for (const database of scratchCandidates()) {
      if (await tryCreate(database)) return database
    }
    const ages = await scratchAgesSeconds(admin)
    const reclaimPlan = planScratchReclaim(ages, staleSeconds)
    for (const database of reclaimPlan) {
      // Posse primeiro: nome com lock em uso pertence a um run VIVO (lento é
      // diferente de abandonado) — nunca DROPAR por cima.
      if (!(await claimScratchLock(admin, database))) continue
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``).catch(() => undefined)
      if (await tryCreate(database)) return database
    }
    for (let extra = 0; extra < 3; extra += 1) {
      const database = `${SCRATCH_PREFIX}${randomSuffixChar()}`
      if (await tryCreate(database)) return database
    }
    return null
  }

  let acquired: string | null
  try {
    acquired = await acquireScratchWithWait(attemptAcquire, resolveScratchWaitPlan(opts?.waitMs))
  } catch (err) {
    if (!(err instanceof ScratchWaitExhaustedError)) throw err
    // 4) esgotado o orçamento: diagnóstico honesto por nome/idade.
    const ages = await scratchAgesSeconds(admin).catch(() => new Map<string, number | null>())
    const diag = [...ages.entries()].map(([db, age]) => `${db}=${age === null ? 'sem-tabelas' : `${age}s`}`).join(', ')
    await admin.end().catch(() => undefined)
    throw new Error(
      `Não foi possível criar uma database scratch: os 36 nomes do padrão estão ocupados por runs vivos e nenhuma database ` +
      `parece abandonada (idade das tabelas < ${staleSeconds}s); ${err.message}. ` +
      `Estado: ${diag || 'nenhuma database visível'}`,
    )
  }
  return { database: acquired, admin }
}

export async function dropScratchDatabase(admin: Connection, database: string): Promise<void> {
  if (!database.startsWith(SCRATCH_PREFIX)) throw new Error(`Recusa a dropar database fora do padrão scratch: ${database}`)
  await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
  await admin.end().catch(() => undefined)
}

export function createScratchPool(env: MotorMySqlEnv, database: string): Pool {
  return createPool({ host: env.host, port: env.port, user: env.user, password: env.password, database, charset: 'utf8mb4', connectionLimit: 4 })
}

/**
 * DDL fiel das tabelas tocadas por batchSelect (runningBatches /
 * findPendingBatchByGateJob) e pelo ciclo de reconciliação + completeBatch.
 * FKs removidas (ver cabeçalho); colunas `status` homônimas preservadas.
 */
export const MOTOR_SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE \`tarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`titulo\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`descricao\` text COLLATE utf8mb4_unicode_ci,
    \`max_rework\` int NOT NULL DEFAULT '3',
    \`hard_timeout_ms\` bigint DEFAULT NULL,
    \`depends_on_task_id\` bigint unsigned DEFAULT NULL,
    \`auto_start\` tinyint(1) NOT NULL DEFAULT '1',
    \`urgente\` tinyint(1) NOT NULL DEFAULT '0',
    \`boot_retry_count\` int NOT NULL DEFAULT '0',
    \`created_at\` timestamp NOT NULL DEFAULT (now()),
    \`updated_at\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    \`external_id\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`chat_id\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`project_slug\` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`baseline_mode\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'full',
    \`analysis_commit\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`execution_id\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`fencing_token\` bigint DEFAULT NULL,
    \`resource_wait_key\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`resource_wait_id\` bigint DEFAULT NULL,
    \`resource_wait_position\` int DEFAULT NULL,
    \`paused_at\` datetime(6) DEFAULT NULL,
    \`ultima_mensagem_erro\` text COLLATE utf8mb4_unicode_ci,
    \`tipo\` enum('desenvolvimento','automacao','verificacao') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'desenvolvimento',
    \`plan_coverage\` json DEFAULT NULL,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_tarefas_external_id\` (\`external_id\`),
    UNIQUE KEY \`tarefas_external_id_unique\` (\`external_id\`),
    KEY \`tarefas_projeto_id_projetos_captados_id_fk\` (\`projeto_id\`),
    KEY \`tarefas_depends_on_task_id_tarefas_id_fk\` (\`depends_on_task_id\`),
    KEY \`idx_tarefas_resource_wait\` (\`resource_wait_key\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`projeto_motor_config\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`repo_path\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`branch_trabalho\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`build_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`unit_test_command\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`unit_test_exclude\` json DEFAULT NULL,
    \`default_max_rework\` int NOT NULL DEFAULT '3',
    \`default_hard_timeout_ms\` bigint NOT NULL DEFAULT '3600000',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    \`deploy_script\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`deploy_host_root\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`project_layout\` enum('monorepo','standalone') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'monorepo',
    \`repo_path_host\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`git_remote\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`deploy_kind\` enum('blue-green-api','script','container-rebuild','manual') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'blue-green-api',
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`projeto_motor_config_projeto_id_unique\` (\`projeto_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`deploy_requests\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`repo_path\` varchar(1000) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`requested_commit\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`base_branch\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`status\` enum('pending','running','succeeded','failed','cancelled','aguardando_bloco') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
    \`batch_id\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`last_error\` text COLLATE utf8mb4_unicode_ci,
    \`requested_at\` timestamp NOT NULL DEFAULT (now()),
    \`started_at\` timestamp NULL DEFAULT NULL,
    \`finished_at\` timestamp NULL DEFAULT NULL,
    \`updated_at\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    \`generation\` int NOT NULL DEFAULT '1',
    \`parent_generation\` int DEFAULT NULL,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`deploy_requests_tarefa_generation_unique\` (\`tarefa_id\`,\`generation\`),
    KEY \`deploy_requests_repository_commit_status_idx\` (\`repo_path\`(255),\`base_branch\`,\`requested_commit\`,\`status\`),
    KEY \`fk_deploy_requests_funcionalidade\` (\`funcionalidade_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`deploy_batches\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`batch_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`repo_path\` varchar(1000) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`base_branch\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`expected_commit\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`workspace_path\` varchar(1000) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`gate_job_id\` bigint unsigned DEFAULT NULL,
    \`status\` enum('pending','running','succeeded','failed') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
    \`remote_pid\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`remote_status_path\` varchar(1000) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`last_error\` text COLLATE utf8mb4_unicode_ci,
    \`started_at\` timestamp NULL DEFAULT NULL,
    \`finished_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`deploy_batches_batch_unique\` (\`batch_id\`),
    UNIQUE KEY \`deploy_batches_gate_job_unique\` (\`gate_job_id\`),
    KEY \`deploy_batches_repository_status_idx\` (\`repo_path\`(255),\`status\`),
    KEY \`deploy_batches_status_started_idx\` (\`status\`,\`started_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`motor_outbox\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`message_id\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`type\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`destination_queue\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'motor.commands',
    \`task_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`execution_id\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`payload_json\` json NOT NULL,
    \`timestamp\` timestamp NOT NULL,
    \`correlation_id\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`causation_id\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`status\` enum('pending','published') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
    \`attempt\` int NOT NULL DEFAULT '0',
    \`defer_count\` int NOT NULL DEFAULT '0',
    \`last_error\` text COLLATE utf8mb4_unicode_ci,
    \`published_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_outbox_message_id_unique\` (\`message_id\`),
    UNIQUE KEY \`motor_outbox_logical_key_unique\` (\`type\`,\`task_id\`,\`correlation_id\`),
    KEY \`motor_outbox_pending_idx\` (\`status\`,\`id\`),
    KEY \`motor_outbox_task_idx\` (\`task_id\`,\`created_at\`),
    KEY \`idx_motor_outbox_destination_status\` (\`destination_queue\`,\`status\`,\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`bloqueios\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned DEFAULT NULL,
    \`block_reason\` text COLLATE utf8mb4_unicode_ci,
    \`block_command\` text COLLATE utf8mb4_unicode_ci,
    \`block_exit_code\` int DEFAULT NULL,
    \`block_excerpt\` text COLLATE utf8mb4_unicode_ci,
    \`blocked_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT (now()),
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`resolved_at\` timestamp NULL DEFAULT NULL,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    KEY \`bloqueios_subtarefa_id_subtarefas_id_fk\` (\`subtarefa_id\`),
    KEY \`bloqueios_active_task_idx\` (\`tarefa_id\`,\`resolved_at\`),
    KEY \`bloqueios_funcionalidade_active_idx\` (\`funcionalidade_id\`,\`resolved_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`task_runtime_facts\` (
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`analysis_started_at\` timestamp NULL DEFAULT NULL,
    \`analysis_execution_id\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`provider\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`reserved_model\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`clarification_pending_at\` timestamp NULL DEFAULT NULL,
    \`integration_confirmed_at\` timestamp NULL DEFAULT NULL,
    \`terminal_status\` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`terminal_at\` timestamp NULL DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    \`integration_commit_sha\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`base_commit_sha\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`merge_commit_sha\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`capacity_wait_phase\` enum('analysis','development','review','plan_review') COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`capacity_wait_reason_code\` varchar(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`capacity_wait_limit_scope\` enum('global','project','provider','model') COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`capacity_wait_limit_value\` int unsigned DEFAULT NULL,
    \`capacity_wait_provider\` varchar(120) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`capacity_wait_since\` datetime DEFAULT NULL,
    \`capacity_wait_retry_at\` datetime DEFAULT NULL,
    \`capacity_wait_alert_at\` datetime DEFAULT NULL,
    \`capacity_wait_setup_state\` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`capacity_wait_setup_error\` text COLLATE utf8mb4_unicode_ci,
    \`capacity_wait_detail\` text COLLATE utf8mb4_unicode_ci,
    PRIMARY KEY (\`tarefa_id\`),
    KEY \`task_runtime_facts_analysis_idx\` (\`analysis_started_at\`),
    KEY \`task_runtime_facts_terminal_idx\` (\`terminal_status\`),
    KEY \`task_runtime_facts_analysis_execution_idx\` (\`analysis_execution_id\`),
    KEY \`task_runtime_facts_provider_analysis_idx\` (\`provider\`,\`analysis_started_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`tarefa_dependencias\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`depende_de_tarefa_id\` bigint unsigned NOT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`tarefa_dependencias_tarefa_depende_unica\` (\`tarefa_id\`,\`depende_de_tarefa_id\`),
    KEY \`tarefa_dependencias_tarefa_idx\` (\`tarefa_id\`),
    KEY \`tarefa_dependencias_depende_de_idx\` (\`depende_de_tarefa_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // Mínima fiel: findDependentTasks usa apenas COUNT(*) WHERE s.tarefa_id=?;
  // task-p2-1359/2394: o DerivedTaskStatusResolver (agora nos caminhos de
  // deploy) lê também completion_kind/workspace_status — tipos fiéis à base
  // real (SHOW COLUMNS em projeto_640: varchar(64)/varchar(32), ambos NULL).
  `CREATE TABLE \`subtarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`seq\` int NOT NULL,
    \`titulo\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`status\` varchar(50) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
    \`provider\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`completion_kind\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`workspace_status\` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT (now()),
    \`updated_at\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`subtarefas_tarefa_id_tarefas_id_fk\` (\`tarefa_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`motor_deploy_lock\` (
    \`id\` int NOT NULL DEFAULT '1',
    \`locked\` tinyint(1) NOT NULL DEFAULT '0',
    \`locked_at\` timestamp NULL DEFAULT NULL,
    \`locked_by\` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`reason\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // task-p2-1359/2396: registro do ltimo status publicado (migration runtime 0017).
  `CREATE TABLE IF NOT EXISTS \`realtime_task_status_state\` (
    \`task_id\` bigint unsigned NOT NULL,
    \`last_status\` varchar(40) NULL,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`task_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

// task-p2-1359/2394 — conjunto autônomo (IF NOT EXISTS) das tabelas que o
// DerivedTaskStatusResolver + RealtimeMutationBoundary tocam na projeção de
// status. Arquivos com schema scratch própria (ex: gf15 e2e) aplicam este
// array depois do seu DDL para que os caminhos de deploy (completeBatch/
// markTaskIntegrated) possam resolver o status derivado sem ER_NO_SUCH_TABLE.
// `subtarefas` entra como redução mínima (o resolver lê status/completion_kind/
// workspace_status); onde o arquivo já define a tabela, o IF NOT EXISTS é
// no-op e a definição própria prevalece.
export const REALTIME_PROJECTION_SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS \`subtarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`seq\` int NOT NULL,
    \`titulo\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`status\` varchar(50) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
    \`completion_kind\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`workspace_status\` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT (now()),
    \`updated_at\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`subtarefas_tarefa_id_tarefas_id_fk\` (\`tarefa_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`motor_active_executions\` (
    \`execution_id\` varchar(200) NOT NULL,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned NULL,
    \`phase\` varchar(20) NOT NULL,
    \`provider\` varchar(100) NULL,
    \`model\` varchar(200) NULL,
    \`owner_instance\` varchar(200) NULL,
    \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`expires_at\` timestamp NOT NULL,
    PRIMARY KEY (\`execution_id\`),
    KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`, \`expires_at\`),
    KEY \`motor_active_executions_subtask_expiry_idx\` (\`subtarefa_id\`, \`expires_at\`),
    KEY \`motor_active_executions_provider_phase_idx\` (\`provider\`, \`phase\`, \`expires_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`tarefa_contextos_execucao\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned NULL,
    \`fase\` enum('analysis','development') NOT NULL,
    \`sessao_chave\` varchar(200) NOT NULL,
    \`agent_id\` varchar(200) NOT NULL,
    \`modelo\` varchar(160) NULL,
    \`worktree_path\` varchar(1000) NULL,
    \`branch_name\` varchar(255) NULL,
    \`estado\` enum('active','checkpoint_requested','awaiting_human','ready_to_resume','closed') NOT NULL DEFAULT 'active',
    \`last_run_id\` varchar(200) NULL,
    \`last_checkpoint_at\` timestamp NULL,
    \`resumo_contexto\` text,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    \`closed_at\` timestamp NULL,
    PRIMARY KEY (\`id\`),
    KEY \`tarefa_contextos_execucao_tarefa_fase_idx\` (\`tarefa_id\`, \`fase\`, \`subtarefa_id\`),
    KEY \`tarefa_contextos_execucao_sessao_idx\` (\`sessao_chave\`, \`estado\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`realtime_event_outbox\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`event_id\` varchar(36) NOT NULL,
    \`task_id\` bigint unsigned NOT NULL,
    \`source_task_id\` varchar(64) NULL,
    \`project_id\` bigint unsigned NOT NULL,
    \`subtask_id\` bigint unsigned NULL,
    \`type\` varchar(100) NOT NULL,
    \`previous_status\` varchar(40) NULL,
    \`status\` varchar(40) NULL,
    \`payload\` json NOT NULL,
    \`per_task_seq\` bigint unsigned NOT NULL,
    \`delivery_status\` enum('pending','published','failed','dead','superseded') NOT NULL DEFAULT 'pending',
    \`attempts\` int NOT NULL DEFAULT 0,
    \`last_error\` text NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`published_at\` timestamp NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`realtime_event_outbox_event_id_uq\` (\`event_id\`),
    KEY \`realtime_event_outbox_task_order_idx\` (\`task_id\`, \`per_task_seq\`),
    KEY \`realtime_event_outbox_pending_idx\` (\`delivery_status\`, \`task_id\`, \`per_task_seq\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // task-p2-1359/2396: registro do ltimo status publicado por tarefa (fiel migration runtime 0017 do motor-v3).
  `CREATE TABLE IF NOT EXISTS \`realtime_task_status_state\` (
    \`task_id\` bigint unsigned NOT NULL,
    \`last_status\` varchar(40) NULL,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`task_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // task-p2-1359/2631 (subtarefa 3): cadência de retry persistida por linha
  // (fiel migration runtime 0019 do motor-v3). O dispatcher seleciona com
  // next_attempt_at; sem a coluna o scratch quebra em ER_BAD_FIELD_ERROR.
  `ALTER TABLE \`realtime_event_outbox\`
     ADD COLUMN \`next_attempt_at\` timestamp NULL AFTER \`last_error\``,
]

export async function applyScratchSchema(pool: Pool): Promise<void> {
  for (const ddl of MOTOR_SCRATCH_DDL) {
    await pool.query(ddl)
  }
}

/**
 * DDL complementar para o loader de contexto da funcionalidade (GF16,
 * `loadFeatureContextData`). Aplicado DEPOIS de `applyScratchSchema`:
 * - `tarefas.funcionalidade_id` hoje já vem no MOTOR_SCRATCH_DDL (sincronizado
 *   com a base real em 2026-12-09; o ALTER provisório foi removido para não
 *   duplicar a coluna).
 * - `funcionalidades` derivado de SHOW CREATE TABLE da base real (2026-12-06),
 *   FKs removidas (mesma redução documentada do MOTOR_SCRATCH_DDL).
 *
 * FIDELIDADE CRÍTICA: `tarefas` NÃO tem coluna `status` — nem aqui nem na base
 * real. É exatamente essa ausência que o teste de regressão do incidente
 * task-p2-1208 (`Unknown column 't.status' in 'field list'`) exercita.
 */
export const FEATURE_CONTEXT_SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE \`funcionalidades\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`project_slug\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`slug\` varchar(120) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`nome\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`descricao\` text COLLATE utf8mb4_unicode_ci,
    \`base_branch\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'base-desenvolvimento',
    \`status\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'em_andamento',
    \`sync_state\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ok',
    \`last_synced_base_sha\` char(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`deploy_autorizado\` tinyint(1) NOT NULL DEFAULT '0',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uq_projeto_slug\` (\`project_slug\`,\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

export async function applyFeatureContextScratchSchema(pool: Pool): Promise<void> {
  for (const ddl of FEATURE_CONTEXT_SCRATCH_DDL) {
    await pool.query(ddl)
  }
}

/**
 * DDL fiel de `motor_agent_sessions` (SHOW CREATE TABLE na base real do motor,
 * 2026-12-11; AUTO_INCREMENT de runtime removido). Espelha a evolução das
 * migrations do projeto: 0026_motor_session_continuity (tabela, close_reason
 * varchar(100), UNIQUE session_key, índices subtask_status/activity),
 * 0074_motor_development_completion_protocol (completion_nudge_count /
 * completion_nudged_at), 0092 (no_progress_touch_count),
 * 0111_motor_read_loop_guard (tool_result_chars_total /
 * estimated_prompt_tokens_max) e motor-v3 drizzle 0007_motor_baseline_fix_
 * sessions (purpose varchar(30) NOT NULL DEFAULT 'development' + índice
 * purpose/status/subtarefa_id). A tabela não tem FK física.
 *
 * Aplicação idempotente (via `applyScratchDdlIdempotent`): se amanhã a tabela
 * entrar no MOTOR_SCRATCH_DDL, testes que chamam este helper não quebram com
 * ER_TABLE_EXISTS.
 */
export const MOTOR_AGENT_SESSIONS_SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE \`motor_agent_sessions\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`subtarefa_id\` bigint unsigned NOT NULL,
  \`agent_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`model\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`session_key\` varchar(300) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`runtime_session_id\` varchar(300) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`status\` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'active',
  \`purpose\` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'development',
  \`opened_at\` timestamp NOT NULL DEFAULT (now()),
  \`last_activity_at\` timestamp NOT NULL DEFAULT (now()),
  \`no_progress_touch_count\` int unsigned NOT NULL DEFAULT '0',
  \`completion_nudge_count\` int unsigned NOT NULL DEFAULT '0',
  \`completion_nudged_at\` timestamp NULL DEFAULT NULL,
  \`budget_resume_count\` int unsigned NOT NULL DEFAULT '0',
  \`budget_resumed_at\` timestamp NULL DEFAULT NULL,
  \`last_failure_signature\` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`approved_at\` timestamp NULL DEFAULT NULL,
  \`closed_at\` timestamp NULL DEFAULT NULL,
  \`close_reason\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`tool_result_chars_total\` bigint unsigned DEFAULT NULL,
  \`estimated_prompt_tokens_max\` bigint unsigned DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT (now()),
  \`updated_at\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`motor_agent_sessions_key_unique\` (\`session_key\`),
  KEY \`motor_agent_sessions_subtask_status_idx\` (\`subtarefa_id\`,\`status\`),
  KEY \`motor_agent_sessions_activity_idx\` (\`last_activity_at\`),
  KEY \`motor_agent_sessions_purpose_status_idx\` (\`purpose\`,\`status\`,\`subtarefa_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

/**
 * DDL reduzido do bloco pós-deploy consumido pelas queries/gates de WorkerActivity
 * (task-p2-1397, subtarefa 1): motor_postdeploy_verifications e test_gate_jobs.
 * Redução mínima documentada — só as colunas lidas pelo card/predicado canônico;
 * enum com 'running' espelha a evolução das migrations postDeploy. test_gate_jobs
 * é redução mínima da migration 0059 SEM `input_json` NOT NULL — os testes deste
 * bloco inserem linhas de job apenas para o predicado canônico de repouso ler
 * status, e exigir payload de gate aqui seria ruído fora do escopo do card.
 * Aplicação via `applyScratchDdlIdempotent` (IF NOT EXISTS já presente).
 */
export const WORKER_ACTIVITY_POSTDEPLOY_SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS \`motor_postdeploy_verifications\` (
    \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT,
    \`batch_id\` VARCHAR(255) NOT NULL,
    \`status\` ENUM('pending','running','consistent','incongruent','inconclusive','failed') NOT NULL DEFAULT 'pending',
    \`verdict_json\` LONGTEXT NULL,
    \`retry_count\` INT UNSIGNED NOT NULL DEFAULT 0,
    \`claim_execution_id\` VARCHAR(200) NULL,
    \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`uk_batch_id\` (\`batch_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Predicado canônico isMotorIdleSql() lê status/created_at desta tabela.
  `CREATE TABLE IF NOT EXISTS \`test_gate_jobs\` (
    \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    \`request_message_id\` VARCHAR(100) NOT NULL,
    \`completion_message_id\` VARCHAR(100) NULL,
    \`tarefa_id\` BIGINT UNSIGNED NOT NULL,
    \`subtarefa_id\` BIGINT UNSIGNED NULL,
    \`phase\` ENUM('baseline','post_dev','rework','monitor_recovery','pre_deploy') NOT NULL,
    \`status\` ENUM('pending','processing','completed','failed') NOT NULL DEFAULT 'pending',
    \`result_json\` JSON NULL,
    \`error_message\` TEXT NULL,
    \`started_at\` DATETIME(3) NULL,
    \`finished_at\` DATETIME(3) NULL,
    \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

export async function applyAgentSessionsScratchSchema(pool: Pool): Promise<void> {
  await applyScratchDdlIdempotent(pool, MOTOR_AGENT_SESSIONS_SCRATCH_DDL)
}

/**
 * DDL fiel das tabelas de CATÁLOGO do Motor-v3 (tarefa motor-frente-b-monitor-
 * bridge, subtarefa 2). Derivado de SHOW CREATE TABLE da base real do motor
 * (projeto_640, 2026-11-25) com a MESMA redução do MOTOR_SCRATCH_DDL: FOREIGN
 * KEYs removidas (o scratch não provisiona a ordem/dependências; as colunas de
 * referência ficam como índice comum). As uniques de código (motor_events.code,
 * motor_actions.code) são preservadas — o fluxo de escrita real do catálogo
 * depende delas.
 *
 * Fidelidade deliberada: `motor_occurrences` NÃO tem UNIQUE sobre
 * (event_id, tarefa_id, subtarefa_id, generation) na tabela real — apenas
 * PRIMARY KEY(id) + KEY(event_id). O EventClassifier.incrementOccurrence usa
 * `INSERT ... ON DUPLICATE KEY UPDATE`; sem unique, essa cláusula nunca dispara
 * sobre a tupla (cada classificação insere uma linha nova, count permanece 1 e
 * a consulta de contagem lê rows[0]). O scratch reproduz EXATAMENTE esse
 * comportamento real — adicionar um unique aqui mascararia a divergência e
 * deixaria o teste infiel à base de produção. As asserts de classificação
 * (que é o aceite) não dependem do incremento de count.
 */
export const MOTOR_CATALOG_SCRATCH_DDL: readonly string[] = [
  `CREATE TABLE \`motor_events\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`category\` enum('erro','verificacao','conclusao','estado','humano','infra') COLLATE utf8mb4_unicode_ci NOT NULL,
    \`scope\` enum('global','projeto','tarefa','subtarefa') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'subtarefa',
    \`priority\` int NOT NULL DEFAULT '100',
    \`active\` tinyint NOT NULL DEFAULT '1',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_events_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`motor_patterns\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`pattern\` text COLLATE utf8mb4_unicode_ci NOT NULL,
    \`match_type\` enum('regex','contains','exact') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'contains',
    \`match_target\` enum('code','message','stack','action_result') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'message',
    \`active\` tinyint NOT NULL DEFAULT '1',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_patterns_event_id_motor_events_id_fk\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`motor_actions\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`description\` text COLLATE utf8mb4_unicode_ci,
    \`primitives_json\` json NOT NULL,
    \`on_partial_failure\` enum('continue','compensate','mark_dirty') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'continue',
    \`compensation_action_id\` int DEFAULT NULL,
    \`is_terminal\` tinyint NOT NULL DEFAULT '0',
    \`version\` int NOT NULL DEFAULT '1',
    \`active\` tinyint NOT NULL DEFAULT '1',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_actions_code_unique\` (\`code\`),
    KEY \`motor_actions_compensation_action_id_motor_actions_id_fk\` (\`compensation_action_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`motor_reactions\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`occurrence\` int NOT NULL,
    \`action_id\` int NOT NULL,
    \`params_json\` json DEFAULT NULL,
    \`condition_json\` json DEFAULT NULL,
    \`version\` int NOT NULL DEFAULT '1',
    \`active\` tinyint NOT NULL DEFAULT '1',
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_reactions_action_id_motor_actions_id_fk\` (\`action_id\`),
    KEY \`idx_motor_reactions_event_condition\` (\`event_id\`,\`active\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`motor_occurrences\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`tarefa_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`subtarefa_id\` int DEFAULT NULL,
    \`generation\` int NOT NULL DEFAULT '1',
    \`count\` int NOT NULL DEFAULT '1',
    \`last_occurred_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_occurrences_event_id_motor_events_id_fk\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE \`motor_catalog_proposals\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`source\` enum('monitor','human') COLLATE utf8mb4_unicode_ci NOT NULL,
    \`status\` enum('auto_activated','pending_review','approved','rejected') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending_review',
    \`event_id\` int DEFAULT NULL,
    \`diagnosis\` text COLLATE utf8mb4_unicode_ci NOT NULL,
    \`proposal_json\` json NOT NULL,
    \`tarefa_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`subtarefa_id\` int DEFAULT NULL,
    \`reviewed_by\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`review_notes\` text COLLATE utf8mb4_unicode_ci,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_catalog_proposals_event_id_motor_events_id_fk\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // Tabela de configurações do motor (flags governed_failure_* — migration 0027,
  // semeada pelas seeds 0117/0130–0132/0134). DDL fiel a information_schema da
  // base real projeto_640 (2026-12-13): chave varchar(150) UNIQUE, tipo enum,
  // valor/valor_padrao JSON, regra_validacao varchar(500), descricao text.
  `CREATE TABLE \`motor_configuracoes\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`chave\` varchar(150) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`tipo\` enum('number','string','boolean') COLLATE utf8mb4_unicode_ci NOT NULL,
    \`valor\` json NOT NULL,
    \`valor_padrao\` json NOT NULL,
    \`regra_validacao\` varchar(500) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`descricao\` text COLLATE utf8mb4_unicode_ci NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

export async function applyCatalogScratchSchema(pool: Pool): Promise<void> {
  for (const ddl of MOTOR_CATALOG_SCRATCH_DDL) {
    await pool.query(ddl)
  }
}

/**
 * Aplicação IDEMPOTENTE de DDL scratch complementar (correção do gate
 * pre_deploy do batch deploy-f437788d, 2026-12-09): testes que enriquecem o
 * MOTOR_SCRATCH_DDL com `ALTER TABLE ... ADD COLUMN`/`CREATE TABLE` próprios
 * quebravam com ER_DUP_FIELDNAME/ER_TABLE_EXISTS quando o suporte sincronizava
 * essas mesmas colunas/tabelas com a base real (ex.: `tarefas.funcionalidade_id`
 * desde fe7c46fe). Regras do helper:
 * - `CREATE TABLE` sem `IF NOT EXISTS` ganha a cláusula;
 * - `ALTER TABLE` é decomposto em actions de topo (vírgula fora de parênteses)
 *   e cada action é guardada por information_schema: `ADD COLUMN` →
 *   `COLUMNS`, `ADD [UNIQUE|FULLTEXT|SPATIAL] {INDEX|KEY}` → `STATISTICS`
 *   (exists ⇒ pula só essa action, as demais continuam);
 * - actions sem guarda (MODIFY/DROP/ADD CONSTRAINT/...) e demais statements
 *   executam com tolerância CIRÚRGICA apenas a ER_DUP_FIELDNAME /
 *   ER_TABLE_EXISTS_ERROR; qualquer outro erro propaga — falha ALTA, sem skip.
 */
export async function applyScratchDdlIdempotent(
  pool: Pool,
  statements: readonly string[],
): Promise<void> {
  for (const statement of statements) {
    await applyScratchDdlStatementIdempotent(pool, statement)
  }
}

const SCRATCH_DDL_TOLERATED_CODES: ReadonlySet<string> = new Set([
  'ER_DUP_FIELDNAME',
  'ER_TABLE_EXISTS_ERROR',
])

async function runScratchDdlRaw(
  pool: Pool,
  sql: string,
  tolerate: boolean = false,
): Promise<void> {
  try {
    await pool.query(sql)
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : undefined
    if (tolerate && code && SCRATCH_DDL_TOLERATED_CODES.has(code)) return
    throw error
  }
}

async function scratchObjectExists(
  pool: Pool,
  view: 'COLUMNS' | 'STATISTICS',
  table: string,
  object: string,
): Promise<boolean> {
  const column = view === 'COLUMNS' ? 'COLUMN_NAME' : 'INDEX_NAME'
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT 1 FROM information_schema.${view}
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND ${column} = ? LIMIT 1`,
    [table, object],
  )
  return rows.length > 0
}

/** Separa as actions de um ALTER por vírgulas de topo (fora de parênteses). */
function splitAlterActions(body: string): string[] {
  const actions: string[] = []
  let depth = 0
  let current = ''
  for (const ch of body) {
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    if (ch === ',' && depth === 0) {
      actions.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  actions.push(current)
  return actions.map(a => a.trim()).filter(Boolean)
}

async function applyScratchDdlStatementIdempotent(
  pool: Pool,
  statement: string,
): Promise<void> {
  const create = statement.match(/^\s*CREATE\s+TABLE\s+/i)
  if (create && !/^\s*CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+/i.test(statement)) {
    const at = (create.index ?? 0) + create[0].length
    await runScratchDdlRaw(
      pool,
      `${statement.slice(0, at)}IF NOT EXISTS ${statement.slice(at)}`,
      true,
    )
    return
  }

  const alter = statement.match(/^\s*ALTER\s+TABLE\s+`?([A-Za-z0-9_]+)`?\s+([\s\S]+)$/i)
  if (alter) {
    const table = alter[1] as string
    for (const action of splitAlterActions(alter[2] as string)) {
      const addIndex = action.match(
        /^ADD\s+(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?(?:INDEX|KEY)\s+`?([A-Za-z0-9_]+)`?/i,
      )
      if (addIndex) {
        if (await scratchObjectExists(pool, 'STATISTICS', table, addIndex[1] as string)) continue
        await runScratchDdlRaw(pool, `ALTER TABLE \`${table}\` ${action}`)
        continue
      }
      const addColumn = action.match(/^ADD\s+(?:COLUMN\s+)?`?([A-Za-z0-9_]+)`?/i)
      if (addColumn) {
        if (await scratchObjectExists(pool, 'COLUMNS', table, addColumn[1] as string)) continue
        await runScratchDdlRaw(pool, `ALTER TABLE \`${table}\` ${action}`, true)
        continue
      }
      // MODIFY/CHANGE/DROP/ADD CONSTRAINT etc.: sem guarda estrutural —
      // toleração apenas os dois códigos cirúrgicos; demais erros falham alto.
      await runScratchDdlRaw(pool, `ALTER TABLE \`${table}\` ${action}`, true)
    }
    return
  }

  await runScratchDdlRaw(pool, statement)
}
