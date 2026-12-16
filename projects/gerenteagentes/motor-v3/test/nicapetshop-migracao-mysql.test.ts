// @vitest-environment node
// ---------------------------------------------------------------------------
// tarefa roteador-macro-executor-projeto-20261215 (subtarefa 4) — migração
// auditada NicaPetShop (incidente 2026-12-16 02:04-02:38 UTC, geração #12).
//
// Metade estática (sem MySQL): o plano é a fonte única de verdade —
// 10 macros (macro-nicapetshop-1..10) movem projeto 1 → 18 + origem 18;
// o setup (setup-nicapetshop) PERMANECE no executor 1 e recebe só origem 18;
// os external_id seguem o padrão canônico do materializador
// (externalIdMacroTarefa / setup-<slug> em projects/gerenteagentes/api/macro-plan.ts).
//
// Metade MySQL real (suíte de ambiente, padrão mysql-regression-support):
// dry-run lista exatamente as 10 candidatas e reporta 1299 só para gravação
// de origem; apply move as 10 macros, grava origem nas 11 e registra
// tarefa_eventos por linha; segunda aplicação = 0 linhas (idempotência);
// execução ativa (motor_active_executions / subtarefas running) ABORTA sem
// escrever; nenhuma outra tarefa/projeto é tocada; chats são só reportados.
// ---------------------------------------------------------------------------
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import {
  buildNicaPetShopPlano,
  externalIdsMacros,
  externalIdSetup,
  NICAPETSHOP_MIGRATION_DEFAULTS,
  runNicaPetShopMigration,
  type NicaPetShopMigrationOptions,
  type RelatorioNicaPetShop,
} from '../src/shared/nicaPetShopMigration.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
let database = ''
let admin: import('mysql2/promise').Connection | null = null
let pool: Pool | null = null

const OPTS: NicaPetShopMigrationOptions = {
  projetoExecutorId: 1,
  projetoExecutorSlug: 'biblioteca-global',
  projetoOrigemId: 18,
  projetoOrigemSlug: 'nicapetshop',
  geracaoId: 12,
  projetoOrigemSlugParaExternalId: 'nicapetshop',
}

// DDL fiel das tabelas tocadas pelo runner (SHOW CREATE TABLE da base real
// projeto_640, 2026-12-16; FKs removidas — padrão do scratch). `tarefas`
// inclui `origem_projeto_id` (migration 0140) e `tarefa_eventos` é a trilha
// imutável (schema.ts). `subtarefas` reduzida às colunas usadas pelas guardas.
const NICAPETSHOP_DDL: readonly string[] = [
  `CREATE TABLE \`tarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`external_id\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`origem_projeto_id\` bigint unsigned DEFAULT NULL,
    \`titulo\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`tarefas_external_id_unique\` (\`external_id\`),
    KEY \`tarefas_projeto_id_projetos_captados_id_fk\` (\`projeto_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`subtarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`status\` varchar(50) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
    PRIMARY KEY (\`id\`),
    KEY \`subtarefas_tarefa_id_tarefas_id_fk\` (\`tarefa_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_active_executions\` (
    \`execution_id\` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`phase\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`expires_at\` timestamp NOT NULL,
    PRIMARY KEY (\`execution_id\`),
    KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`, \`expires_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`tarefa_eventos\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned DEFAULT NULL,
    \`tarefa_external_id\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL,
    \`evento\` varchar(40) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`ator\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`origem\` varchar(40) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`payload\` json DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`tarefa_chats\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`role\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`texto\` text COLLATE utf8mb4_unicode_ci NOT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`projeto_chats\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`role\` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
    \`texto\` text COLLATE utf8mb4_unicode_ci NOT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

async function seedCenarioNicaPetShop(): Promise<void> {
  // 10 macros + setup no projeto executor 1 (estado pós-incidente, geração #12).
  for (const externalId of externalIdsMacros('nicapetshop')) {
    await pool!.query(
      'INSERT INTO `tarefas` (`external_id`, `projeto_id`, `titulo`) VALUES (?, ?, ?)',
      [externalId, 1, `Macro ${externalId}`],
    )
  }
  await pool!.query(
    'INSERT INTO `tarefas` (`external_id`, `projeto_id`, `titulo`) VALUES (?, ?, ?)',
    ['setup-nicapetshop', 1, 'Setup NicaPetShop'],
  )
  // Tarefa de outro projeto que NUNCA pode ser tocada (garantia de escopo).
  await pool!.query(
    'INSERT INTO `tarefas` (`external_id`, `projeto_id`, `titulo`) VALUES (?, ?, ?)',
    ['outra-tarefa-intocavel', 2, 'Tarefa de outro projeto'],
  )
  // Chats para reporte (não reapontados).
  await pool!.query(
    'INSERT INTO `tarefa_chats` (`tarefa_id`, `role`, `texto`) SELECT id, \'user\', \'olá\' FROM `tarefas` WHERE `external_id` = ?',
    ['macro-nicapetshop-1'],
  )
  await pool!.query(
    'INSERT INTO `projeto_chats` (`projeto_id`, `role`, `texto`) VALUES (?, ?, ?)',
    [1, 'user', 'chat do projeto executor'],
  )
}

async function linhasTarefas(externalId: string): Promise<RowDataPacket[]> {
  const [rows] = await pool!.query<RowDataPacket[]>(
    'SELECT `id`, `external_id`, `projeto_id`, `origem_projeto_id` FROM `tarefas` WHERE `external_id` = ?',
    [externalId],
  )
  return rows
}

describe('Migração NicaPetShop — plano (estático)', () => {
  it('plano: 10 macros movem projeto 1→18 com origem 18; setup permanece no 1 com origem 18', () => {
    const plano = buildNicaPetShopPlano(OPTS)
    expect(plano.macros).toHaveLength(10)
    expect(plano.macros.every((m) => m.moveProjeto && m.projetoDepois === 18 && m.origemDepois === 18)).toBe(true)
    expect(plano.macros.map((m) => m.externalId)).toEqual(externalIdsMacros('nicapetshop'))
    expect(plano.setup.externalId).toBe('setup-nicapetshop')
    expect(plano.setup.moveProjeto).toBe(false)
    expect(plano.setup.projetoDepois).toBe(1)
    expect(plano.setup.origemDepois).toBe(18)
    expect(plano.todosExternalIds).toHaveLength(11)
    expect(plano.justificativa).toContain('12')
  })

  it('external_id canônico coincide com o gerado pelo materializador (macro-<slug>-<n>)', () => {
    expect(externalIdsMacros('nicapetshop')).toEqual(
      Array.from({ length: 10 }, (_, i) => `macro-nicapetshop-${i + 1}`),
    )
    expect(externalIdSetup('nicapetshop')).toBe('setup-nicapetshop')
  })

  it('defaults do plano são o caso NicaPetShop (projeto 18, geração 12)', () => {
    expect(NICAPETSHOP_MIGRATION_DEFAULTS).toMatchObject({
      projetoExecutorId: 1,
      projetoExecutorSlug: 'biblioteca-global',
      projetoOrigemId: 18,
      projetoOrigemSlug: 'nicapetshop',
      geracaoId: 12,
    })
  })
})

describe('Migração NicaPetShop — MySQL real (scratch)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of NICAPETSHOP_DDL) await pool.query(ddl)
    await seedCenarioNicaPetShop()
  })

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  it('1. dry-run: lista exatamente as 10 macros como candidatas; 1299 (setup) só para gravação de origem; nenhuma escrita', async () => {
    const rel: RelatorioNicaPetShop = await runNicaPetShopMigration({ pool: pool! }, OPTS, true)

    expect(rel.abortado).toBe(false)
    expect(rel.dryRun).toBe(true)
    expect(rel.candidatas).toEqual(externalIdsMacros('nicapetshop'))
    expect(rel.candidatas).toHaveLength(10)
    expect(rel.gravacaoOrigem).toEqual(['setup-nicapetshop'])
    // Nada foi escrito: setup ainda sem origem, macros ainda no projeto 1.
    const setup = await linhasTarefas('setup-nicapetshop')
    expect(setup[0]!.origem_projeto_id).toBeNull()
    expect(setup[0]!.projeto_id).toBe(1)
    const macro1 = await linhasTarefas('macro-nicapetshop-1')
    expect(macro1[0]!.projeto_id).toBe(1)
    expect(macro1[0]!.origem_projeto_id).toBeNull()
    // Contagens antes/depois coerentes (11 tarefas no projeto 1).
    expect(rel.contagensAntes['1']).toBe(11)
    expect(rel.totalAlterado).toBe(11)
    // Chats reportados, não reapontados.
    const chatMacro1 = rel.chats.find((c) => c.tarefaExternalId === 'macro-nicapetshop-1')
    expect(chatMacro1?.tarefaChats).toBe(1)
    // Evento algum foi inserido no dry-run.
    const [ev] = await pool!.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM `tarefa_eventos`')
    expect(Number(ev[0]!.n)).toBe(0)
  })

  it('2. apply: move 1300-1309 para o projeto 18, grava origem nas 11 e registra tarefa_eventos por linha', async () => {
    const rel: RelatorioNicaPetShop = await runNicaPetShopMigration({ pool: pool! }, OPTS, false)

    expect(rel.abortado).toBe(false)
    expect(rel.totalAlterado).toBe(11)

    // As 10 macros: projeto 18 + origem 18.
    for (const externalId of externalIdsMacros('nicapetshop')) {
      const [row] = await linhasTarefas(externalId)
      expect(row!.projeto_id).toBe(18)
      expect(row!.origem_projeto_id).toBe(18)
    }
    // Setup: permanece no projeto 1, origem 18.
    const [setupRow] = await linhasTarefas('setup-nicapetshop')
    expect(setupRow!.projeto_id).toBe(1)
    expect(setupRow!.origem_projeto_id).toBe(18)
    // Tarefa de outro projeto intocada.
    const [outra] = await linhasTarefas('outra-tarefa-intocavel')
    expect(outra!.projeto_id).toBe(2)
    expect(outra!.origem_projeto_id).toBeNull()

    // 11 eventos auditáveis (um por linha alterada) com justificativa + geração.
    const [evs] = await pool!.query<RowDataPacket[]>(
      'SELECT `tarefa_external_id`, `evento`, `ator`, `origem`, `payload` FROM `tarefa_eventos` ORDER BY `id`',
    )
    expect(evs).toHaveLength(11)
    for (const ev of evs) {
      expect(ev.evento).toBe('migracao_origem_projeto')
      expect(ev.ator).toBe('script:migrar-nicapetshop-projeto18')
      expect(ev.origem).toBe('motor')
      const payload = typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload
      expect(payload.geracao_id).toBe(12)
      expect(payload.origem_projeto_id).toBe(18)
      expect(payload.justificativa).toContain('NicaPetShop')
    }
    const externalIdsEventos = new Set(evs.map((e) => String(e.tarefa_external_id)))
    expect(externalIdsEventos.size).toBe(11)

    // Chats das tarefas movidas permanecem (não reapontados).
    const [tc] = await pool!.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM `tarefa_chats` tc JOIN `tarefas` t ON t.`id` = tc.`tarefa_id` WHERE t.`external_id` = ?',
      ['macro-nicapetshop-1'],
    )
    expect(Number(tc[0]!.n)).toBe(1)
  })

  it('3. idempotência: segunda aplicação não altera nada (0 linhas, 0 eventos novos)', async () => {
    const antes = await pool!.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM `tarefa_eventos`')
    const rel: RelatorioNicaPetShop = await runNicaPetShopMigration({ pool: pool! }, OPTS, false)

    expect(rel.abortado).toBe(false)
    expect(rel.totalAlterado).toBe(0)
    expect(rel.candidatas).toEqual([])
    expect(rel.gravacaoOrigem).toEqual([])
    // Estado inalterado: macros no 18, setup no 1.
    const [m1] = await linhasTarefas('macro-nicapetshop-1')
    expect(m1!.projeto_id).toBe(18)
    const [setup] = await linhasTarefas('setup-nicapetshop')
    expect(setup!.projeto_id).toBe(1)
    // Nenhum evento novo.
    const depois = await pool!.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM `tarefa_eventos`')
    expect(Number(depois[0]!.n)).toBe(Number(antes[0]!.n))
  })

  it('4. guardas: execução ativa (motor_active_executions) ABORTA sem escrever', async () => {
    // Re-seed de uma macro em execução ativa.
    await pool!.query(
      'INSERT INTO `motor_active_executions` (`execution_id`, `tarefa_id`, `phase`, `expires_at`) SELECT ?, id, \'development\', DATE_ADD(NOW(), INTERVAL 1 HOUR) FROM `tarefas` WHERE `external_id` = ?',
      ['exec-teste-1', 'macro-nicapetshop-2'],
    )
    const rel: RelatorioNicaPetShop = await runNicaPetShopMigration({ pool: pool! }, OPTS, false)
    expect(rel.abortado).toBe(true)
    expect(rel.motivoAborto).toContain('motor_active_executions=1')
    // Nada escrito além do que já existia (evento count permanece).
    const [ev] = await pool!.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM `tarefa_eventos`')
    expect(Number(ev[0]!.n)).toBe(11)
    await pool!.query('DELETE FROM `motor_active_executions` WHERE `execution_id` = ?', ['exec-teste-1'])
  })

  it('5. guardas: subtarefa running ABORTA sem escrever', async () => {
    await pool!.query(
      'INSERT INTO `subtarefas` (`tarefa_id`, `status`) SELECT id, \'running\' FROM `tarefas` WHERE `external_id` = ?',
      ['macro-nicapetshop-3'],
    )
    const rel: RelatorioNicaPetShop = await runNicaPetShopMigration({ pool: pool! }, OPTS, false)
    expect(rel.abortado).toBe(true)
    expect(rel.motivoAborto).toContain('subtarefas running=1')
    await pool!.query(
      'DELETE s FROM `subtarefas` s JOIN `tarefas` t ON t.`id` = s.`tarefa_id` WHERE t.`external_id` = ?',
      ['macro-nicapetshop-3'],
    )
  })
})
