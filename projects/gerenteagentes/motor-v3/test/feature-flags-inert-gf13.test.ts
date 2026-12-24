// @vitest-environment node
/**
 * GF13 (task-p2-1172, subtarefa 5) — INÉRCIA DAS FLAGS do catálogo §8.3.
 *
 * Aceite: "com flags desligadas nada acontece (zero efeito comprovado por
 * teste)". Com o default do seed da migration 0117 (flags '0'), nenhum caminho
 * do `emitFeatureEvent` executa query de catálogo, ação ou efeito colateral —
 * o comportamento dos fluxos GF8/GF12 permanece o entregue (byte a byte), e as
 * suítes de regressão listadas no plano da subtarefa provam essa paridade:
 * feature-sync-exec, feature-sync-alert, deploy-consumer-feature-sweep,
 * deploy-repository-block-failure-gf12, deploy-consumer-block-failure-gf12,
 * gf12-block-deploy-failure-e2e, gf11-block-deploy-e2e, rollout-policy,
 * governed-failure-handler e a suíte de migrations. Os HOOKS do wiring (GF8 em
 * `DeployConsumer`, GF12 em `DeployRepository.completeBatch`) são no-op com a
 * flag desligada porque chamam exatamente este emitter com o resolver default
 * — invariante já provada no caso 4 de `gf13-feature-event-wiring-e2e.test.ts`
 * (subtarefa 4); aqui fecha a ponta do catálogo real + resolver default.
 *
 * Provas deste arquivo:
 * A. MySQL real com a seed 0117 aplicada (default desligado, `motor_configuracoes`):
 *    para CADA um dos 4 eventos §8.3, a emissão com `createGovernanceFlagResolver`
 *    default retorna `flag_desativada` e a ÚNICA query vista no pool é o SELECT
 *    da flag — zero query de catálogo (events/patterns/actions/reactions), zero
 *    chamada de loader/executor, zero efeito colateral (nenhum INSERT/UPDATE/
 *    DELETE além do próprio teste); evento sem flag mapeada → zero queries;
 *    flag ausente da tabela ou valor ilegível → inerte (contrato do resolver);
 *    CONTRASTE: ligar a flag governante no MESMO banco solta o evento — prova
 *    de que a inércia vem da flag, não de pipeline quebrado.
 * B. Sem banco (fakes puros): validações baratas antes de qualquer I/O
 *    (evento vazio/inválido, evento sem flag mapeada), resolver que lança é
 *    tratado como desligado, e nenhuma dessas rotas toca pool/loader/executor.
 *
 * Ambiente: mesma regra das suítes de migration do projeto — scratch
 * `motor_v3_scratch<char>`, falha alto sem MySQL (sem skip silencioso); sem
 * rede externa; sem config do OpenClaw.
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
const EVENT_CODES = Object.keys(FEATURE_EVENT_FLAG_KEYS)
expect(EVENT_CODES).toHaveLength(4)

let database = ''
let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let pool: Pool | null = null

/** DDL do catálogo — mesmas colunas/convenções de `feature-catalog-gf13.test.ts`
 *  (schema.ts + 0027 para `motor_configuracoes`; FKs omitidas no scratch). */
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

async function applySeed(): Promise<void> {
  const raw = await readFile(MIGRATION_FILE, 'utf8')
  for (const statement of raw.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)) {
    await pool!.query(statement)
  }
}

/** Pool gravador: registra toda SQL vista, delega ao pool real. */
function recordingPool(real: Pool) {
  const calls: Array<{ sql: string; params: readonly unknown[] }> = []
  const wrapped = {
    query: async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params: params ?? [] })
      return real.query(sql as string, params as never)
    },
  }
  return { wrapped: wrapped as unknown as FeatureEventQueryable, calls }
}

/** Loader/executor espiados — qualquer chamada fora do gate é efeito colateral. */
function inertStack() {
  const loader = instrumentLoader(new CatalogLoader(drizzle(pool!, { schema, mode: 'default' })))
  const execute = vi.fn<FeatureEventExecutorLike['execute']>(async () => ({
    actionCode: 'unreachable', success: true, primitivesExecuted: [], compensated: false,
  }))
  return { loader, executor: { execute } as FeatureEventExecutorLike, execute }
}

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

async function setFlagRaw(chave: string, jsonValue: string): Promise<void> {
  await pool!.query(`UPDATE motor_configuracoes SET valor = CAST(? AS JSON) WHERE chave = ?`, [jsonValue, chave])
}

describe('feature-flags-inert-gf13 — flags desligadas (default do seed 0117) = zero efeito', () => {
  beforeAll(async () => {
    const created = await createScratchDatabase(env)
    database = created.database
    admin = created.admin
    pool = createScratchPool(env, database)
    for (const ddl of CATALOG_DDL) await pool.query(ddl)
    await applySeed()
  }, 180_000)

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined)
    if (admin) await dropScratchDatabase(admin, database).catch(() => undefined)
  })

  /* ──────────────────────────────────────────────────────────────────────
   * A. Default do seed no banco real: inércia total do emitter.
   * ────────────────────────────────────────────────────────────────────── */
  describe('A. seed aplicado (flags "0"), resolver default sobre o catálogo real', () => {
    it('A1. nenhum caminho do emitter roda query/ação com as flags do seed desligadas (4 eventos)', async () => {
      for (const code of EVENT_CODES) {
        const recorder = recordingPool(pool!)
        const stack = inertStack()
        const logger = silentLogger()
        const result = await emitFeatureEvent({
          eventCode: code,
          funcionalidadeId: 77,
          batchId: 'batch-gf13-inercia',
          baseSha: 'a'.repeat(40),
          databaseTaskId: 101,
          projetoId: 5,
          deps: { pool: recorder.wrapped, loader: stack.loader, executor: stack.executor, logger },
        })

        expect(result, `${code} com flag do seed desligada deve ser no-op`).toEqual({ emitted: false, skipped: 'flag_desativada' })
        // Zero catálogo, zero ação: nada além do gate de flag foi consultado.
        expect(stack.loader.load, `${code}: loader.load não pode rodar`).not.toHaveBeenCalled()
        expect(stack.loader.getEventByCode).not.toHaveBeenCalled()
        expect(stack.loader.getReactionsForEvent).not.toHaveBeenCalled()
        expect(stack.loader.getActionById).not.toHaveBeenCalled()
        expect(stack.execute, `${code}: nenhuma ação pode executar`).not.toHaveBeenCalled()
        // A ÚNICA query no pool: o SELECT da flag governante em motor_configuracoes.
        expect(recorder.calls, `${code}: emissão não pode fazer outras queries`).toHaveLength(1)
        expect(recorder.calls[0]!.sql).toMatch(/SELECT valor FROM motor_configuracoes WHERE chave/i)
        expect(recorder.calls[0]!.params).toEqual([FEATURE_EVENT_FLAG_KEYS[code]])
        for (const call of recorder.calls) {
          expect(call.sql, 'emissão inerte não pode escrever no banco').not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i)
        }
        // Eco estruturado de skip com a flag — único efeito observável (log).
        const skipEcho = logger.info.mock.calls.find(call => call[0] === 'feature_event_skipped')
        expect(skipEcho![1]).toMatchObject({ eventCode: code, reason: 'flag_desativada', flag: FEATURE_EVENT_FLAG_KEYS[code] })
      }
    })

    it('A2. evento sem flag mapeada: no-op ANTES de qualquer query (zero I/O)', async () => {
      const recorder = recordingPool(pool!)
      const stack = inertStack()
      const result = await emitFeatureEvent({
        eventCode: 'feature_evento_inexistente_no_catalogo',
        funcionalidadeId: 77,
        deps: { pool: recorder.wrapped, loader: stack.loader, executor: stack.executor, logger: silentLogger() },
      })
      expect(result).toEqual({ emitted: false, skipped: 'evento_sem_flag_mapeada' })
      expect(recorder.calls).toHaveLength(0)
      expect(stack.loader.load).not.toHaveBeenCalled()
      expect(stack.execute).not.toHaveBeenCalled()
    })

    it('A3. flag ausente da tabela ou ilegível = desligada (contrato do resolver), sem efeito', async () => {
      // Remove a linha da flag: ausência é tratada como false.
      await pool!.query(`DELETE FROM motor_configuracoes WHERE chave = ?`, [AUTOFIX_FLAG])
      const missing = recordingPool(pool!)
      const stackMissing = inertStack()
      const off = await emitFeatureEvent({
        eventCode: 'feature_sync_conflict', funcionalidadeId: 77,
        deps: { pool: missing.wrapped, loader: stackMissing.loader, executor: stackMissing.executor, logger: silentLogger() },
      })
      expect(off).toEqual({ emitted: false, skipped: 'flag_desativada' })
      expect(stackMissing.execute).not.toHaveBeenCalled()

      // Valor ilegível (JSON string aleatória) também é desligado.
      await pool!.query(
        `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
         VALUES (?, 'boolean', '"lalala"', '"0"', 'booleano', 'probe de valor ilegível')`,
        [AUTOFIX_FLAG],
      )
      const junk = recordingPool(pool!)
      const stackJunk = inertStack()
      const junkResult = await emitFeatureEvent({
        eventCode: 'feature_sync_conflict', funcionalidadeId: 77,
        deps: { pool: junk.wrapped, loader: stackJunk.loader, executor: stackJunk.executor, logger: silentLogger() },
      })
      expect(junkResult).toEqual({ emitted: false, skipped: 'flag_desativada' })
      expect(stackJunk.loader.load, 'flag ilegível não pode alcançar o catálogo').not.toHaveBeenCalled()
    })

    it('A4. CONTRASTE: a MESMA base com a flag governante ligada solta o evento (inércia vem da flag)', async () => {
      await setFlagRaw(AUTOFIX_FLAG, '1')
      const stack = inertStack()
      const logger = silentLogger()
      const on = await emitFeatureEvent({
        eventCode: 'feature_sync_conflict',
        funcionalidadeId: 77,
        baseSha: 'b'.repeat(40),
        databaseTaskId: 101,
        deps: { pool: pool as unknown as FeatureEventQueryable, loader: stack.loader, executor: stack.executor, logger },
      })
      expect(on.emitted, 'com AUTOFIX=1 o evento de conflito deve emitir').toBe(true)
      expect(stack.loader.load).toHaveBeenCalled()
      expect(stack.execute).toHaveBeenCalledTimes(2) // §8.3: fix task → chat

      // O outro evento da MESMA flag continua inerte até ligá-la; e desligando,
      // volta à inércia (rollback sem restart — resolver lê a tabela a cada flag).
      const infraOff = await emitFeatureEvent({
        eventCode: 'feature_deploy_failed_infra', funcionalidadeId: 77,
        deps: { pool: pool as unknown as FeatureEventQueryable, ...inertStack(), logger: silentLogger() } as never,
      })
      expect(infraOff).toEqual({ emitted: false, skipped: 'flag_desativada' })
      await setFlagRaw(AUTOFIX_FLAG, '0')
      const backOff = await emitFeatureEvent({
        eventCode: 'feature_sync_conflict', funcionalidadeId: 77,
        deps: { pool: pool as unknown as FeatureEventQueryable, ...inertStack(), logger: silentLogger() } as never,
      })
      expect(backOff).toEqual({ emitted: false, skipped: 'flag_desativada' })
    })
  })

  /* ──────────────────────────────────────────────────────────────────────
   * B. Fallbacks sem banco: portas de entrada inertes antes de qualquer I/O.
   * ────────────────────────────────────────────────────────────────────── */
  describe('B. validações e fallbacks do gate (fakes puros, sem MySQL)', () => {
    it('B1. evento vazio / funcionalidade inválida: zero queries, zero loader/executor', async () => {
      const query = vi.fn(async () => [[]])
      const recorder = { query }
      const loader = {
        load: vi.fn(async () => null),
        getEventByCode: vi.fn(async () => undefined),
        getReactionsForEvent: vi.fn(async () => []),
        getActionById: vi.fn(async () => undefined),
      }
      const executor = { execute: vi.fn() }

      const empty = await emitFeatureEvent({ eventCode: '   ', funcionalidadeId: 1, deps: { pool: recorder, loader, executor } })
      expect(empty).toEqual({ emitted: false, skipped: 'evento_ausente' })

      const invalid = await emitFeatureEvent({ eventCode: 'feature_sync_conflict', funcionalidadeId: 0, deps: { pool: recorder, loader, executor } })
      expect(invalid).toEqual({ emitted: false, skipped: 'funcionalidade_invalida' })

      const nan = await emitFeatureEvent({ eventCode: 'feature_deploy_failed_code', funcionalidadeId: Number.NaN, deps: { pool: recorder, loader, executor } })
      expect(nan).toEqual({ emitted: false, skipped: 'funcionalidade_invalida' })

      expect(query).not.toHaveBeenCalled()
      expect(loader.load).not.toHaveBeenCalled()
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('B2. resolver que lança ou retorna valor falsy ilegível é tratado como desligado — nenhuma query de catálogo', async () => {
      const loader = {
        load: vi.fn(async () => null),
        getEventByCode: vi.fn(async () => undefined),
        getReactionsForEvent: vi.fn(async () => []),
        getActionById: vi.fn(async () => undefined),
      }
      const executor = { execute: vi.fn() }

      // Contrato: exceção do resolver = desligado (try/catch do gate).
      const throwing = await emitFeatureEvent({
        eventCode: 'feature_fix_exhausted', funcionalidadeId: 9,
        deps: { pool: { query: vi.fn(async () => [[]]) }, flagResolver: async () => { throw new Error('boom') }, loader, executor },
      })
      expect(throwing).toEqual({ emitted: false, skipped: 'flag_desativada' })

      // Falsy ilegível (0/'') também é desligado; ilegível truthy é responsabilidade
      // do CALLER (o resolver default parseia via parseFlag — provado em A3).
      const garbage = await emitFeatureEvent({
        eventCode: 'feature_fix_exhausted', funcionalidadeId: 9,
        deps: { pool: { query: vi.fn(async () => [[]]) }, flagResolver: async () => 0 as unknown as boolean, loader, executor },
      })
      expect(garbage).toEqual({ emitted: false, skipped: 'flag_desativada' })

      expect(loader.load).not.toHaveBeenCalled()
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('B3. pool com erro na leitura da flag: resolver default trata como desligado (no-op, nunca lança)', async () => {
      const brokenPool: FeatureEventQueryable = {
        query: vi.fn(async () => { throw new Error('ER_NO_SUCH_TABLE: motor_configuracoes') }),
      }
      for (const code of EVENT_CODES) {
        const result = await emitFeatureEvent({
          eventCode: code, funcionalidadeId: 5,
          deps: { pool: brokenPool, loader: null, executor: null, logger: silentLogger() },
        })
        expect(result, `${code} com flag ilegível deve ser no-op`).toEqual({ emitted: false, skipped: 'flag_desativada' })
      }
      expect(brokenPool.query).toHaveBeenCalledTimes(4) // 1 SELECT de flag por evento; nada além
    })

    it('B4. o mapeamento evento→flag é o contrato §8.3 (sync/code→AUTOFIX; infra/exhausted→ENABLED)', async () => {
      expect(FEATURE_EVENT_FLAG_KEYS).toEqual({
        feature_sync_conflict: AUTOFIX_FLAG,
        feature_deploy_failed_code: AUTOFIX_FLAG,
        feature_deploy_failed_infra: ENABLED_FLAG,
        feature_fix_exhausted: ENABLED_FLAG,
      })
    })
  })
})
