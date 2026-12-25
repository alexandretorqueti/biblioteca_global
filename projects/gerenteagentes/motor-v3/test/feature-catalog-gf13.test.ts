// @vitest-environment node
/**
 * GF13 (task-p2-1172, subtarefa 5) — TESTE DE ACEITE do catálogo §8.3.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §8.3 e §9 (GF13). Aceite da tarefa: "cada evento classifica e dispara as ações
 * na ordem" — com o catálogo REAL vindo do arquivo de seed.
 *
 * Nota de numeração: a análise reservou "migration 0116", mas
 * `0116_funcionalidades_ambiente_teste.sql` (GF17/task-p2-1176) já estava
 * publicado na base; a seed do catálogo §8.3 ocupa o `0117_...` (decisão
 * registrada no cabeçalho do próprio arquivo). Este teste aplica o arquivo
 * real publicado — é ele que vai ao MySQL em produção.
 *
 * Provas:
 * 1. A migration 0117 é SEED PURO: todo statement é SET/INSERT (nenhum DDL), e
 *    o arquivo aplica no MySQL sem erro (padrão das suítes de migration do
 *    projeto: `mysql-regression-support`, database scratch, falha alto sem skip);
 * 2. Catálogo carregado pelo `CatalogLoader` REAL (drizzle sobre o pool de
 *    scratch): os 4 eventos §8.3, 1 padrão exact/code por evento (classificação
 *    pelo code canônico), 4 ações compostas (primitiva canônica + eco `log`,
 *    on_partial_failure 'continue', não-terminal) e as 10 reações na ordem
 *    EXATA do §8.3 (occurrence 1→2→3 por evento);
 * 3. Flags `MOTOR_FEATURES_ENABLED`/`MOTOR_FEATURES_AUTOFIX_ENABLED` nascem
 *    desligadas ('0') no seed (inércia provada em feature-flags-inert-gf13);
 * 4. Reexecução da migration é idempotente (NOT EXISTS/INSERT IGNORE): nenhuma
 *    linha duplicada;
 * 5. Para CADA um dos 4 eventos, com a flag que o governa LIGADA no banco
 *    (resolver real lendo `motor_configuracoes`), `emitFeatureEvent` classifica
 *    o evento pelo catálogo real e dispara as ações na ordem §8.3 — provado com
 *    spies no executor (primitivas não executam efeitos; a ordem/identidade das
 *    ações é o que se aceita aqui) e no loader (cada reação passa por
 *    getEventByCode/getReactionsForEvent/getActionById);
 * 6. O gate é por flag correta do §8.3: AUTOFIX governa sync_conflict/
 *    deploy_failed_code; ENABLED governa deploy_failed_infra/fix_exhausted —
 *    evento com a outra flag ligada permanece `flag_desativada`.
 *
 * Ambiente: database scratch isolada (`motor_v3_scratch<char>`), nunca a base
 * do motor; sem rede externa; sem config do OpenClaw.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/mysql2'
import type { Pool, RowDataPacket } from 'mysql2/promise'
import { CatalogLoader } from '../src/catalog/CatalogLoader.js'
import * as schema from '../src/db/schema.js'
import {
  emitFeatureEvent,
  FEATURE_EVENT_FLAG_KEYS,
  type FeatureEventExecutorLike,
  type FeatureEventQueryable,
} from '../src/features/feature-event-emitter.js'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const MIGRATION_FILE = fileURLToPath(new URL('../../migrations/0117_gf13_catalogo_eventos_feature.sql', import.meta.url))
const env = resolveMotorMySqlEnv()

const AUTOFIX_FLAG = 'MOTOR_FEATURES_AUTOFIX_ENABLED'
const ENABLED_FLAG = 'MOTOR_FEATURES_ENABLED'

/** Ordem canônica do §8.3 (doc) — o contrato que este teste aceita. */
const EXPECTED_REACTIONS: Record<string, string[]> = {
  feature_sync_conflict: ['feature_create_fix_task', 'chat_notify'],
  feature_deploy_failed_code: ['feature_revoke_authorization', 'feature_create_fix_task', 'chat_notify'],
  feature_deploy_failed_infra: ['feature_revoke_authorization', 'feature_block', 'chat_notify'],
  feature_fix_exhausted: ['feature_block', 'chat_notify'],
}
const EXPECTED_PRIORITIES: Record<string, number> = {
  feature_sync_conflict: 62,
  feature_deploy_failed_code: 63,
  feature_deploy_failed_infra: 64,
  feature_fix_exhausted: 65,
}
/** Eco `log` da seed 0117 por ação (level canônico). */
const EXPECTED_ECHO_LEVEL: Record<string, string> = {
  feature_revoke_authorization: 'warn',
  feature_create_fix_task: 'warn',
  feature_block: 'error',
  chat_notify: 'info',
}
const EVENT_CODES = Object.keys(EXPECTED_REACTIONS)
const ACTION_CODES = ['feature_revoke_authorization', 'feature_create_fix_task', 'feature_block', 'chat_notify']

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: Pool | null = null

/** DDL fiel às colunas do `src/db/schema.ts` (fonte do select() do CatalogLoader),
 *  nas mesmas reduções documentadas do scratch do projeto: FKs omitidas (a ordem
 *  de criação e os INSERTs da seed não dependem delas). */
const CATALOG_DDL = [
  `CREATE TABLE \`motor_events\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) NOT NULL,
    \`name\` varchar(255) NOT NULL,
    \`category\` enum('erro','verificacao','conclusao','estado','humano','infra') NOT NULL,
    \`scope\` enum('global','projeto','tarefa','subtarefa') NOT NULL DEFAULT 'subtarefa',
    \`priority\` int NOT NULL DEFAULT 100,
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_events_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_patterns\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`pattern\` text NOT NULL,
    \`match_type\` enum('regex','contains','exact') NOT NULL DEFAULT 'contains',
    \`match_target\` enum('code','message','stack','action_result') NOT NULL DEFAULT 'message',
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_patterns_event_idx\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_primitives\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) NOT NULL,
    \`name\` varchar(255) NOT NULL,
    \`domain\` enum('session','model','git','db','queue','control') NOT NULL,
    \`description\` text,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_primitives_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_actions\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`code\` varchar(100) NOT NULL,
    \`name\` varchar(255) NOT NULL,
    \`description\` text,
    \`primitives_json\` json NOT NULL,
    \`on_partial_failure\` enum('continue','compensate','mark_dirty') NOT NULL DEFAULT 'continue',
    \`compensation_action_id\` int DEFAULT NULL,
    \`is_terminal\` tinyint NOT NULL DEFAULT 0,
    \`version\` int NOT NULL DEFAULT 1,
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_actions_code_unique\` (\`code\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`motor_reactions\` (
    \`id\` int NOT NULL AUTO_INCREMENT,
    \`event_id\` int NOT NULL,
    \`occurrence\` int NOT NULL,
    \`action_id\` int NOT NULL,
    \`params_json\` json DEFAULT NULL,
    \`condition_json\` json DEFAULT NULL,
    \`version\` int NOT NULL DEFAULT 1,
    \`active\` tinyint NOT NULL DEFAULT 1,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    KEY \`motor_reactions_event_idx\` (\`event_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Espelho fiel de migrations/0027_motor_configuracoes.sql (chave UNIQUE é o
  // que dá a idempotência do INSERT IGNORE da seed).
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
]

/** Remove comentários de linha e normaliza um statement para inspeção. */
function stripSqlComments(statement: string): string {
  return statement
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .trim()
}

async function migrationStatements(): Promise<string[]> {
  const raw = await readFile(MIGRATION_FILE, 'utf8')
  const statements = raw
    .split('--> statement-breakpoint')
    .map(s => s.trim())
    .filter(s => stripSqlComments(s).length > 0)
  return statements
}

async function applyMigration(): Promise<void> {
  for (const statement of await migrationStatements()) {
    await pool!.query(statement)
  }
}

async function countRows(table: string, where = ''): Promise<number> {
  const [rows] = await pool!.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM \`${table}\`${where ? ` WHERE ${where}` : ''}`,
  )
  return Number(rows[0]?.n ?? -1)
}

async function setFlag(chave: string, valor: '0' | '1'): Promise<void> {
  await pool!.query(
    `UPDATE motor_configuracoes SET valor = CAST(? AS JSON) WHERE chave = ?`,
    [valor, chave],
  )
}

/** Loader real envolvido com spies (prova que a emissão passou pelo catálogo). */
function instrumentLoader(real: CatalogLoader) {
  return {
    load: vi.fn(() => real.load()),
    getEventByCode: vi.fn((code: string) => real.getEventByCode(code)),
    getReactionsForEvent: vi.fn((eventId: number) => real.getReactionsForEvent(eventId)),
    getActionById: vi.fn((id: number) => real.getActionById(id)),
  }
}

function silentLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

describe('feature-catalog-gf13 — catálogo §8.3 (migration 0117 + CatalogLoader real)', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of CATALOG_DDL) await pool.query(ddl)
    await applyMigration()
  }, 180_000)

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 1. O arquivo é seed puro e aplica sem erro (já provado no beforeAll).
   * ────────────────────────────────────────────────────────────────────── */
  it('1. statements da 0117: só SET/INSERT (nenhum DDL), na ordem do arquivo', async () => {
    const statements = await migrationStatements()
    // 1 (SET NAMES) + 4 eventos + 4 primitivas + 4 ações + 1 patterns + 1 reactions + 1 flags
    expect(statements, 'seed §8.3 deve ter exatamente 16 statements').toHaveLength(16)
    for (const statement of statements) {
      const clean = stripSqlComments(statement)
      expect(/^(SET NAMES|INSERT)/i.test(clean), `statement não-INSERT/SET no seed: ${clean.slice(0, 60)}`).toBe(true)
      expect(/\b(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(clean), `DDL proibido no seed: ${clean.slice(0, 60)}`).toBe(false)
    }
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 2-4. Conteúdo do catálogo via CatalogLoader REAL.
   * ────────────────────────────────────────────────────────────────────── */
  it('2. CatalogLoader real carrega os 4 eventos §8.3 (category erro, scope projeto, prioridades 62-65, ativos)', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    const catalog = await loader.load()
    for (const code of EVENT_CODES) {
      const event = catalog.events.find(e => e.code === code)
      expect(event, `evento ${code} ausente do catálogo`).toBeDefined()
      expect(event!.category).toBe('erro')
      expect(event!.scope).toBe('projeto')
      expect(event!.priority).toBe(EXPECTED_PRIORITIES[code])
      expect(event!.active).toBe(true)
      expect(event!.name.trim().length).toBeGreaterThan(0)
    }
    // O único pool de eventos novos do seed é exatamente o conjunto §8.3.
    expect(catalog.events.filter(e => e.code.startsWith('feature_')).map(e => e.code).sort())
      .toEqual([...EVENT_CODES].sort())
  })

  it('3. cada evento §8.3 classifica pelo code canônico (1 padrão exact/code por evento)', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    await loader.load()
    for (const code of EVENT_CODES) {
      const event = await loader.getEventByCode(code)
      expect(event, `getEventByCode(${code}) não resolve`).toBeDefined()
      const patterns = await loader.getPatternsForEvent(event!.id)
      expect(patterns, `${code} deve ter exatamente 1 padrão`).toHaveLength(1)
      expect(patterns[0]!.pattern).toBe(code)
      expect(patterns[0]!.matchType).toBe('exact')
      expect(patterns[0]!.matchTarget).toBe('code')
      expect(patterns[0]!.active).toBe(true)
    }
  })

  it('4. as 4 ações compostas: primitiva canônica + eco log, continue, não-terminal; primitivas e flags semeadas', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    const catalog = await loader.load()
    for (const code of ACTION_CODES) {
      const action = catalog.actions.find(a => a.code === code)
      expect(action, `ação ${code} ausente`).toBeDefined()
      expect(action!.active).toBe(true)
      expect(action!.isTerminal).toBe(false)
      expect(action!.onPartialFailure).toBe('continue')
      const primitives = action!.primitives as Array<{ primitive: string; params?: Record<string, unknown> }>
      expect(primitives.map(p => p.primitive), `composição de ${code}`).toEqual([code, 'log'])
      expect(primitives[1]!.params).toEqual({ level: EXPECTED_ECHO_LEVEL[code], message: `gf13_catalogo:${code}` })
    }
    // Primitivas canônicas no banco (a seed registra as 4 novas; 'log' é vigente).
    expect(await countRows('motor_primitives', "`code` IN ('feature_revoke_authorization','feature_create_fix_task','feature_block','chat_notify')")).toBe(4)

    // Flags do §8.3 existem e nascem DESLIGADAS (default do seed).
    const [flagRows] = await pool!.query<RowDataPacket[]>(
      `SELECT chave, tipo, valor, valor_padrao FROM motor_configuracoes WHERE chave IN (?, ?)`,
      [ENABLED_FLAG, AUTOFIX_FLAG],
    )
    expect(flagRows).toHaveLength(2)
    for (const row of flagRows) {
      expect(row.tipo).toBe('boolean')
      expect(String(row.valor), `flag ${row.chave} deve nascer desligada`).toBe('0')
      expect(String(row.valor_padrao)).toBe('0')
    }
  })

  it('5. as 10 reações do §8.3 na ordem exata (occurrence 1→2→3 por evento, com a flag governante em params)', async () => {
    const loader = new CatalogLoader(drizzle(pool!, { schema, mode: 'default' }))
    await loader.load()
    let total = 0
    for (const code of EVENT_CODES) {
      const event = await loader.getEventByCode(code)
      const reactions = await loader.getReactionsForEvent(event!.id)
      expect(reactions, `reações de ${code}`).toHaveLength(EXPECTED_REACTIONS[code].length)
      const observed = await Promise.all(reactions.map(async r => {
        const action = await loader.getActionById(r.actionId)
        expect(r.active).toBe(true)
        expect(r.condition ?? null, `${code} occurrence ${r.occurrence} não deve ter condição`).toBeNull()
        // params_json.flag documenta o gate §8.3 de cada evento.
        expect((r.params as Record<string, unknown> | undefined)?.flag).toBe(FEATURE_EVENT_FLAG_KEYS[code])
        return action?.code
      }))
      expect(observed, `ordem de reações de ${code}`).toEqual(EXPECTED_REACTIONS[code])
      reactions.forEach((r, i) => expect(r.occurrence).toBe(i + 1))
      total += reactions.length
    }
    expect(total, 'catálogo §8.3 tem exatamente 10 reações').toBe(10)
    expect(await countRows('motor_reactions', '`event_id` IN (SELECT id FROM motor_events WHERE code IN (\'feature_sync_conflict\',\'feature_deploy_failed_code\',\'feature_deploy_failed_infra\',\'feature_fix_exhausted\'))')).toBe(10)
  })

  it('6. reexecução da migration é idempotente (NOT EXISTS/INSERT IGNORE; nenhum duplicado)', async () => {
    const before = {
      events: await countRows('motor_events', "`code` LIKE 'feature\\_%'"),
      patterns: await countRows('motor_patterns', "`pattern` LIKE 'feature\\_%'"),
      actions: await countRows('motor_actions', "`code` IN ('feature_revoke_authorization','feature_create_fix_task','feature_block','chat_notify')"),
      reactions: await countRows('motor_reactions'),
      flags: await countRows('motor_configuracoes', "`chave` IN ('MOTOR_FEATURES_ENABLED','MOTOR_FEATURES_AUTOFIX_ENABLED')"),
    }
    expect(before.events).toBe(4)
    expect(before.patterns).toBe(4)
    expect(before.actions).toBe(4)
    expect(before.reactions).toBe(10)
    expect(before.flags).toBe(2)
    await applyMigration()
    const after = {
      events: await countRows('motor_events', "`code` LIKE 'feature\\_%'"),
      patterns: await countRows('motor_patterns', "`pattern` LIKE 'feature\\_%'"),
      actions: await countRows('motor_actions', "`code` IN ('feature_revoke_authorization','feature_create_fix_task','feature_block','chat_notify')"),
      reactions: await countRows('motor_reactions'),
      flags: await countRows('motor_configuracoes', "`chave` IN ('MOTOR_FEATURES_ENABLED','MOTOR_FEATURES_AUTOFIX_ENABLED')"),
    }
    expect(after).toEqual(before)
  })

  /* ──────────────────────────────────────────────────────────────────────
   * 5. Emissão com flags ligadas: classifica e dispara as ações na ordem.
   * ────────────────────────────────────────────────────────────────────── */
  describe('7. emitFeatureEvent com a flag governante ligada — ações do §8.3 na ordem (catálogo real, executor espiado)', () => {
    const BATCH = 'batch-gf13-aceite'

    async function emitWithCatalog(code: string) {
      // Loader novo por emissão: o cache do CatalogLoader não pode esconder o
      // estado real do banco entre os casos de flag.
      const loader = instrumentLoader(new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })))
      const actionIdToCode = new Map<number, string>()
      const base = await loader.load()
      for (const action of base.actions) actionIdToCode.set(action.id, action.code)
      const execute = vi.fn(async (actionId: number) => {
        const actionCode = actionIdToCode.get(actionId) ?? `action_${actionId}`
        return { actionCode, success: true, primitivesExecuted: [actionCode, 'log'], compensated: false }
      })
      const executor: FeatureEventExecutorLike = { execute }
      const logger = silentLogger()
      const result = await emitFeatureEvent({
        eventCode: code,
        funcionalidadeId: 77,
        batchId: BATCH,
        baseSha: code === 'feature_sync_conflict' ? 'a'.repeat(40) : undefined,
        databaseTaskId: 101,
        projetoId: 5,
        classe: code === 'feature_deploy_failed_infra' ? 'infraestrutura' : 'codigo',
        diagnostico: 'diagnóstico do aceite gf13',
        deps: {
          pool: pool as unknown as FeatureEventQueryable,
          loader,
          executor,
          logger,
        },
      })
      return { result, loader, execute, logger, actionIdToCode }
    }

    for (const code of EVENT_CODES) {
      it(`7.${EVENT_CODES.indexOf(code) + 1}. ${code}: classifica e dispara [${EXPECTED_REACTIONS[code].join(' → ')}] na ordem`, async () => {
        // Liga SOMENTE a flag que governa este evento (§8.3/seed); a outra fica desligada.
        const flag = FEATURE_EVENT_FLAG_KEYS[code]
        expect(flag, `${code} deve ter flag mapeada (§8.3)`).toBeTruthy()
        await setFlag(ENABLED_FLAG, flag === ENABLED_FLAG ? '1' : '0')
        await setFlag(AUTOFIX_FLAG, flag === AUTOFIX_FLAG ? '1' : '0')

        const { result, loader, execute, logger, actionIdToCode } = await emitWithCatalog(code)

        expect(result.emitted, `evento ${code} deveria emitir com a flag ligada`).toBe(true)
        if (!result.emitted) return
        expect(result.eventCode).toBe(code)
        expect(result.funcionalidadeId).toBe(77)
        expect(result.batchId).toBe(BATCH)

        // Classificação pelo catálogo real (code canônico → evento → reações).
        expect(loader.getEventByCode).toHaveBeenCalledWith(code)
        expect(loader.load).toHaveBeenCalled()

        // Ordem EXATA do §8.3: um executor.execute por reação, occurrence 1→N,
        // na sequência de ações canônica.
        const codesById = new Map([...actionIdToCode].map(([id, c]) => [id, c]))
        const executedActions = execute.mock.calls.map(call => codesById.get(Number(call[0])))
        expect(executedActions).toEqual(EXPECTED_REACTIONS[code])
        expect(result.reactions.map(r => r.occurrence)).toEqual(EXPECTED_REACTIONS[code].map((_, i) => i + 1))
        expect(result.reactions.map(r => r.outcome)).toEqual(EXPECTED_REACTIONS[code].map(() => 'executed'))
        expect(result.reactions.map(r => r.actionCode)).toEqual(EXPECTED_REACTIONS[code])

        // Eco estruturado do emit com a flag governante e contagem por reação.
        const emittedEcho = logger.info.mock.calls.find(call => call[0] === 'feature_event_emitted')
        expect(emittedEcho, 'eco feature_event_emitted ausente').toBeTruthy()
        expect(emittedEcho![1]).toMatchObject({
          eventCode: code,
          flag,
          executed: EXPECTED_REACTIONS[code].length,
          failed: 0,
          skipped: 0,
        })
      })
    }

    it('7.5. gate por flag correta: AUTOFIX ligada não solta os eventos de ENABLED e vice-versa', async () => {
      // Só AUTOFIX ligada: infra/fix_exhausted permanecem inertes.
      await setFlag(AUTOFIX_FLAG, '1')
      await setFlag(ENABLED_FLAG, '0')
      const infraOff = await emitWithCatalog('feature_deploy_failed_infra')
      expect(infraOff.result).toEqual({ emitted: false, skipped: 'flag_desativada' })
      expect(infraOff.execute).not.toHaveBeenCalled()
      const syncOn = await emitWithCatalog('feature_sync_conflict')
      expect(syncOn.result.emitted).toBe(true)

      // Só ENABLED ligada: os eventos de AUTOFIX permanecem inertes.
      await setFlag(AUTOFIX_FLAG, '0')
      await setFlag(ENABLED_FLAG, '1')
      const syncOff = await emitWithCatalog('feature_sync_conflict')
      expect(syncOff.result).toEqual({ emitted: false, skipped: 'flag_desativada' })
      const fixOff = await emitWithCatalog('feature_fix_exhausted')
      expect(fixOff.result.emitted).toBe(true)
      expect(fixOff.execute.mock.calls.map(call => call[0])).toHaveLength(2)

      // Repõe o default do seed para não vazar estado.
      await setFlag(AUTOFIX_FLAG, '0')
      await setFlag(ENABLED_FLAG, '0')
    })
  })
})
