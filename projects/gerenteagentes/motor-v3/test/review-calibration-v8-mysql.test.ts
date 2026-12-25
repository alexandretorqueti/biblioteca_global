// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CALIBRACAO_V8_SQL,
  montarItensCalibracao,
  type CalibracaoRow,
} from '../../api/calibracao-modelos'
import {
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * T11/V8 — regressão da query de calibração por modelo contra MySQL REAL.
 *
 * Prova a SEMÂNTICA do SQL canônico do §4
 * (docs/REVISAO-ANALISTA-SUBTAREFAS.md) que o fixture unitário do spec não
 * cobre, porque depende do avaliador do MySQL:
 *  - `SUM(outcome='survived')/COUNT(*)` — comparação booleana agregada
 *    (expr true/false vira 1/0), nada de "COUNT WHERE";
 *  - `SUM(citations_valid)/SUM(citations_total)` com `SUM(citations_total)=0`
 *    → divisão por zero no SQL → NULL (não erro, não 0);
 *  - `WHERE outcome IS NOT NULL` filtra reviews ainda sem outcome (a faixa
 *    90 do modelo `testes/bravo` NÃO aparece embora exista linha confidence 95
 *    com outcome NULL);
 *  - `FLOOR(confidence/10)*10` com confidence NULL → grupo `faixa` NULL
 *    (a linha NÃO cai na faixa 90).
 *
 * A tabela `motor_subtask_reviews` ainda NÃO existe na base real do motor
 * (wiring de escrita é outra subtarefa), então o DDL é a réplica LITERAL de
 * `migrations/0119_motor_subtask_reviews.sql` — NÃO se usa SHOW CREATE da
 * produção. Database scratch isolada (`motor_v3_scratch<char>`), mesma base
 * do incidente; falha alto se o MySQL estiver indisponível (sem skip
 * silencioso) — mesmo padrão de feature-context-data-mysql-regression.test.ts.
 *
 * O teste roda a query EXATA de `CALIBRACAO_V8_SQL` (importada do módulo puro
 * que o service usa) e confere os números pré-calculados à mão do fixture:
 *
 *  modelo        faixa  total  sobreviv.  citações válidas
 *  testes/alfa   NULL     1    1/1 = 1     1/1 = 1
 *  testes/alfa    80      1    1/1 = 1     0/0 = NULL
 *  testes/alfa    90      3    2/3 ≈ .6667 (4+2+2)/(4+4+2) = 8/10 = 0.8
 *  testes/bravo   70      3    2/3 ≈ .6667 (3+2+0)/(5+5+0) = 5/10 = 0.5
 *  testes/carlos  80      1    1/1 = 1     2/2 = 1
 *  testes/carlos  90      1    0/1 = 0     0/3 = 0
 */

const env = resolveMotorMySqlEnv()

/** Réplica literal de migrations/0119_motor_subtask_reviews.sql (sem SHOW CREATE da produção). */
const DDL_MOTOR_SUBTASK_REVIEWS = `CREATE TABLE \`motor_subtask_reviews\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`subtarefa_id\` bigint unsigned NOT NULL,
  \`execution_id\` varchar(100) NOT NULL,
  \`round\` int NOT NULL,
  \`opinion_index\` tinyint NOT NULL,
  \`model\` varchar(200),
  \`session_key\` varchar(300),
  \`verdict\` varchar(20) NOT NULL,
  \`confidence\` int,
  \`confidence_effective\` int,
  \`summary\` text,
  \`reasons\` json,
  \`guidance\` text,
  \`dev_justification\` text,
  \`criteria_total\` int,
  \`criteria_answered\` int,
  \`citations_total\` int,
  \`citations_valid\` int,
  \`citations_invalid\` json,
  \`effort_flag\` tinyint(1) NOT NULL DEFAULT 0,
  \`effective_verdict\` varchar(20),
  \`divergent\` tinyint(1) NOT NULL DEFAULT 0,
  \`warnings\` json,
  \`files_changed\` json,
  \`merged_at\` timestamp NULL,
  \`outcome\` varchar(20),
  \`outcome_evidence\` varchar(400),
  \`created_at\` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY (\`id\`),
  KEY \`idx_subtarefa_round\` (\`subtarefa_id\`, \`round\`),
  KEY \`idx_outcome_pending\` (\`effective_verdict\`, \`merged_at\`, \`outcome\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/**
 * Fixture com valores pré-calculados (ver tabela do cabeçalho).
 * Colunas obrigatórias do DDL (subtarefa_id, execution_id, round,
 * opinion_index, verdict) usam valores sintéticos estáveis.
 */
const FIXTURE = [
  // testes/alfa faixa 90 — 2 survived / 3, citações (4+2+2)/(4+4+2) = 8/10.
  { model: 'testes/alfa', confidence: 95, outcome: 'survived', citations_total: 4, citations_valid: 4 },
  { model: 'testes/alfa', confidence: 92, outcome: 'regressed', citations_total: 4, citations_valid: 2 },
  { model: 'testes/alfa', confidence: 91, outcome: 'survived', citations_total: 2, citations_valid: 2 },
  // testes/alfa faixa 80 — survived sem nenhuma citação: 0/0 → NULL no SQL.
  { model: 'testes/alfa', confidence: 80, outcome: 'survived', citations_total: 0, citations_valid: 0 },
  // testes/alfa confidence NULL — deve formar o grupo faixa NULL, NUNCA a 90.
  { model: 'testes/alfa', confidence: null, outcome: 'survived', citations_total: 1, citations_valid: 1 },
  // testes/bravo faixa 70 — 2 survived / 3, citações agregadas do grupo 5/10.
  { model: 'testes/bravo', confidence: 75, outcome: 'survived', citations_total: 5, citations_valid: 3 },
  { model: 'testes/bravo', confidence: 78, outcome: 'survived', citations_total: 5, citations_valid: 2 },
  { model: 'testes/bravo', confidence: 71, outcome: 'regressed', citations_total: 0, citations_valid: 0 },
  // testes/bravo outcome NULL — filtrada pelo WHERE; sem o filtro criaria a
  // faixa 90 de bravo (confidence 95) com distorção enorme de citações.
  { model: 'testes/bravo', confidence: 95, outcome: null, citations_total: 10, citations_valid: 1 },
  // testes/carlos — uma linha em cada banda, taxas 0 e 1 nos extremos.
  { model: 'testes/carlos', confidence: 88, outcome: 'survived', citations_total: 2, citations_valid: 2 },
  { model: 'testes/carlos', confidence: 94, outcome: 'regressed', citations_total: 3, citations_valid: 0 },
] as const

describe('CALIBRACAO_V8_SQL — regressão MySQL real (tarefa 11, V8)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await pool.query(DDL_MOTOR_SUBTASK_REVIEWS)

    let seq = 1
    for (const row of FIXTURE) {
      await pool.query(
        `INSERT INTO motor_subtask_reviews
           (subtarefa_id, execution_id, round, opinion_index, model, verdict,
            confidence, citations_total, citations_valid, outcome)
         VALUES (?, ?, 1, 1, ?, 'approve', ?, ?, ?, ?)`,
        [seq, `fix-${seq}`, row.model, row.confidence, row.citations_total, row.citations_valid, row.outcome],
      )
      seq += 1
    }
  }, 180_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (database) await dropScratchDatabase(admin, database)
  })

  async function executarCalibracao(): Promise<CalibracaoRow[]> {
    const [rows] = await pool.query(CALIBRACAO_V8_SQL)
    return rows as CalibracaoRow[]
  }

  it('agrupa por (model, faixa) na ordem do ORDER BY com o fixture completo', async () => {
    const rows = await executarCalibracao()
    const grupos = rows.map((r) => `${String(r.model)}|${r.faixa === null ? 'NULL' : String(Number(r.faixa))}`)
    expect(grupos).toEqual([
      'testes/alfa|NULL',
      'testes/alfa|80',
      'testes/alfa|90',
      'testes/bravo|70',
      'testes/carlos|80',
      'testes/carlos|90',
    ])
  })

  it('prova SUM(outcome=\'survived\')/COUNT(*) e divisão por NULL no MySQL', async () => {
    const rows = await executarCalibracao()
    // DECIMAL do MySQL chega como string pelo driver — Number() só na asserção.
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))

    const alfa90 = rows.find((r) => r.model === 'testes/alfa' && Number(r.faixa) === 90)!
    expect(Number(alfa90.total)).toBe(3)
    // 2/3: o avaliador do MySQL devolve 0.6667 (escala 4) — NÃO 0.666...
    expect(num(alfa90.taxa_sobrevivencia)).toBeCloseTo(2 / 3, 3)
    // citações agregadas do grupo: 8/10 = 0.8 (não média de taxas por linha)
    expect(num(alfa90.taxa_citacoes_validas)).toBe(0.8)

    // SUM(citations_total) = 0 → 0/0 no SQL → NULL (não erro, não zero).
    const alfa80 = rows.find((r) => r.model === 'testes/alfa' && Number(r.faixa) === 80)!
    expect(Number(alfa80.total)).toBe(1)
    expect(num(alfa80.taxa_sobrevivencia)).toBe(1)
    expect(alfa80.taxa_citacoes_validas).toBeNull()

    // bravo faixa 70: 2/3 survived e 5/10 citações.
    const bravo70 = rows.find((r) => r.model === 'testes/bravo')!
    expect(Number(bravo70.faixa)).toBe(70)
    expect(Number(bravo70.total)).toBe(3)
    expect(num(bravo70.taxa_sobrevivencia)).toBeCloseTo(2 / 3, 3)
    expect(num(bravo70.taxa_citacoes_validas)).toBe(0.5)

    // carlos extremos: 80 → tudo 1; 90 → tudo 0.
    const carlos80 = rows.find((r) => r.model === 'testes/carlos' && Number(r.faixa) === 80)!
    expect(num(carlos80.taxa_sobrevivencia)).toBe(1)
    expect(num(carlos80.taxa_citacoes_validas)).toBe(1)
    const carlos90 = rows.find((r) => r.model === 'testes/carlos' && Number(r.faixa) === 90)!
    expect(num(carlos90.taxa_sobrevivencia)).toBe(0)
    expect(num(carlos90.taxa_citacoes_validas)).toBe(0)
  })

  it('filtra outcome NULL (WHERE) e não joga confidence NULL na faixa 90', async () => {
    const rows = await executarCalibracao()
    // A linha bravo confidence 95 tem outcome NULL → nenhuma faixa 90 de bravo.
    expect(rows.find((r) => r.model === 'testes/bravo' && Number(r.faixa) === 90)).toBeUndefined()
    // total agregado = 10 das 11 linhas do fixture (1 filtrada pelo WHERE).
    const totalSomado = rows.reduce((s, r) => s + Number(r.total), 0)
    expect(totalSomado).toBe(FIXTURE.length - 1)
    // A linha confidence NULL existe, mas no grupo faixa NULL de alfa (não no 90).
    const alfaNull = rows.find((r) => r.model === 'testes/alfa' && r.faixa === null)!
    expect(Number(alfaNull.total)).toBe(1)
    const alfa90 = rows.find((r) => r.model === 'testes/alfa' && Number(r.faixa) === 90)!
    expect(Number(alfa90.total)).toBe(3) // 4 linhas confidence 9x existiriam sem FLOOR NULL
  })

  it('montarItensCalibracao converte as linhas reais no contrato do painel', async () => {
    const rows = await executarCalibracao()
    const itens = montarItensCalibracao(rows)
    expect(itens).toHaveLength(6)
    const alfa80 = itens.find((i) => i.modelo === 'testes/alfa' && i.faixa === 80)!
    expect(alfa80.faixaLabel).toBe('80–90')
    expect(alfa80.taxaCitacoesValidas).toBeNull()
    const alfaNull = itens.find((i) => i.faixa === null)!
    expect(alfaNull.faixaLabel).toBe('—')
    const alfa90 = itens.find((i) => i.faixa === 90)!
    expect(alfa90.taxaSobrevivencia).toBeCloseTo(2 / 3, 3)
    // todos os números saem como number|null (decimais string do driver sumiram)
    for (const item of itens) {
      expect(typeof item.total).toBe('number')
      expect(item.taxaSobrevivencia === null || typeof item.taxaSobrevivencia === 'number').toBe(true)
      expect(item.taxaCitacoesValidas === null || typeof item.taxaCitacoesValidas === 'number').toBe(true)
    }
  })

  it('tabela vazia responde conjunto vazio (pré-wiring: itens: [])', async () => {
    await pool.query('DELETE FROM motor_subtask_reviews')
    const rows = await executarCalibracao()
    expect(rows).toEqual([])
    expect(montarItensCalibracao(rows)).toEqual([])
  })
})
