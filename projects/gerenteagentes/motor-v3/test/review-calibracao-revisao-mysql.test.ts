// @vitest-environment node
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL,
  CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL,
  REVIEW_PENALIDADES,
  SEM_FUNCIONALIDADE,
  montarDistribuicaoRodadasRevisao,
  montarItensCalibracaoRevisao,
  type CalibracaoRevisaoRow,
  type DistribuicaoRodadasRow,
} from '../../api/calibracao-revisao'
import {
  applyFeatureContextScratchSchema,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

/**
 * task-p2-1237 / subtarefa 4 — regressão da agregação de calibração da
 * REVISÃO (funcionalidade) contra MySQL REAL.
 *
 * Prova a SEMÂNTICA das SQL canônicas de `api/calibracao-revisao.ts`
 * (§2 e §3 de `docs/CALIBRACAO-REVISAO-METRICAS.md`) que os fixtures
 * unitários dos specs não cobrem porque dependem do avaliador do MySQL:
 *  - `COALESCE(effective_verdict, verdict)` — a OPINIÃO final conta pelo
 *    veredito efetivo (r4: verdict 'reprovado' + effective 'aprovado' →
 *    aprovado); opinião não-final cai no próprio `verdict` (r5/r9);
 *  - `COUNT(DISTINCT subtarefa_id, round)` — duas opiniões na MESMA rodada
 *    contam UMA rodada (r1+r2); rodadas distintas da mesma subtarefa contam
 *    separadas (r5+r9 em 8003);
 *  - `JOIN subtarefas/tarefas` (INNER) descarta opinião órfã — a referência
 *    `subtarefa_id` é LÓGICA (decisão 2 da migration 0119, sem FK): linha
 *    apontando para subtarefa inexistente (r8) NÃO entra em nenhum grupo;
 *  - `LEFT JOIN funcionalidades` + `COALESCE(f.nome, 'sem funcionalidade')`
 *    — tarefa sem vínculo agrupa no rótulo canônico;
 *  - `JSON_LENGTH(citations_invalid)` com NULL é ignorada pelo SUM (r3) e o
 *    `COALESCE(SUM(...),0)` externo não deixa o grupo virar NULL;
 *  - `GREATEST(criteria_total − criteria_answered, 0)` — NULLs viram 0 via
 *    COALESCE (r3) e critério NEGATIVO (r9: respondeu 5 de 2) trava no piso
 *    0 (piso é do SQL, não da normalização);
 *  - `AVG(CASE WHEN outcome=… THEN confidence_effective END)` devolve NULL
 *    quando o grupo não tem o outcome (B: `score_medio_survived` NULL, não
 *    0) e `AVG` ignora `confidence_effective` NULL (r3/r7 não diluem a média);
 *  - `JSON_CONTAINS(warnings, '"…"' )` — warnings NULL conta 0 via COALESCE
 *    interno e `review_capacity_wait` é somado quando persistido no JSON
 *    (r3), exatamente o contrato "reservado" do módulo.
 *
 * Ambiente: database scratch isolada (`motor_v3_scratch<char>`), nunca a base
 * de produção do motor; falha ALTO (sem skip silencioso) quando o MySQL não
 * está disponível — mesmo padrão de `review-calibration-v8-mysql.test.ts`.
 * `tarefas`/`subtarefas` vêm de `applyScratchSchema`,
 * `tarefas.funcionalidade_id`/`funcionalidades` de
 * `applyFeatureContextScratchSchema` (mesmo pairing de
 * `feature-context-data-mysql-regression.test.ts`); `motor_subtask_reviews` é
 * a réplica LITERAL de `migrations/0119_motor_subtask_reviews.sql` (a mesma do
 * teste V8 — sem SHOW CREATE da produção).
 *
 * Fixture (contagens conferidas à mão; 9 linhas, 8 agregáveis + 1 órfã):
 *
 *  A = 'Revisão de código' (func. 1; tarefas 9001/9002; subtarefas 8001–8003)
 *    opinioes 6 | rodadas 5 | tarefas 2 | subtarefas 3
 *    aprovados 4 (r2,r4*,r5,r9) reprovados 1 (r1) indisponiveis 1 (r3)   (*via effective)
 *    citações inválidas 3 (r1=2,r4=1; r3 NULL ignorada)                  → 90 pts
 *    critérios faltantes 3 (r1=2,r4=1; r9 GREATEST(-3,0)=0)              → 30 pts
 *    esforço implausível 1 (r4)                                          → 15 pts
 *    score_medio (70+85+60+90+75)/5 = 76 | survived (85+90+75)/3 = 83⅓ | regressed 60
 *    survived 3 | regressed 1 | pendentes 2
 *    avisos: second 0, baixa 1, single 1, justificativa 1, capacity_wait 1
 *
 *  B = 'sem funcionalidade' (tarefa 9003 sem vínculo; subtarefa 8004)
 *    opinioes 2 | rodadas 2 | tarefas 1 | subtarefas 1
 *    aprovados 0 reprovados 1 (r6) indisponiveis 1 (r7 via verdict)
 *    citações 0 | critérios 3 (r6=3; r7=0) | esforço 0
 *    score_medio 55 | survived NULL (sem linha survived) | regressed 55
 *    avisos: second 1, demais 0
 *
 *  Órfã r8: subtarefa 8999 inexistente → fora de A e B.
 *  Tarefa 9004 (subtarefa 8005, SEM revisões) → ausente do histograma.
 *
 *  Histograma de rodadas por tarefa (§3): (A,2,1)←9002 | (A,3,1)←9001 |
 *  (sem funcionalidade,2,1)←9003.
 */

const env = resolveMotorMySqlEnv()

/** Réplica literal de migrations/0119_motor_subtask_reviews.sql (mesma do teste V8). */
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

type FixtureRow = {
  subtarefa: number
  round: number
  op: number
  model: string | null
  verdict: string
  effective: string | null
  confEf: number | null
  critTotal: number | null
  critAnswered: number | null
  citacoesInvalidas: string | null
  effort: 0 | 1
  warnings: string | null
  outcome: string | null
}

/** Ver tabela do cabeçalho — cada linha existe para provar um avaliador do SQL. */
const FIXTURE: readonly FixtureRow[] = [
  // r1 — 8001 rodada 1 opinião 1 (não-final): veredito cru conta; 2 citações fantasmas; 2 critérios.
  { subtarefa: 8001, round: 1, op: 1, model: 'testes/alfa', verdict: 'reprovado', effective: null, confEf: 70, critTotal: 5, critAnswered: 3, citacoesInvalidas: '["p1","p2"]', effort: 0, warnings: null, outcome: null },
  // r2 — 8001 rodada 1 opinião 2 (final): MESMA rodada → rodadas não duplica; effective aprovado.
  { subtarefa: 8001, round: 1, op: 2, model: 'testes/alfa', verdict: 'aprovado', effective: 'aprovado', confEf: 85, critTotal: 4, critAnswered: 4, citacoesInvalidas: '[]', effort: 0, warnings: '["baixa_confianca_ambas"]', outcome: 'survived' },
  // r3 — 8002 rodada 1: unavailable + JSON/numéricos NULL (SUM ignora; COALESCE não zera grupo); único review_capacity_wait.
  { subtarefa: 8002, round: 1, op: 1, model: null, verdict: 'unavailable', effective: 'unavailable', confEf: null, critTotal: null, critAnswered: null, citacoesInvalidas: null, effort: 0, warnings: '["review_capacity_wait","single_model_chain"]', outcome: null },
  // r4 — 8002 rodada 2: verdict reprovado SUPERADO por effective aprovado; único effort_flag; regressed.
  { subtarefa: 8002, round: 2, op: 1, model: 'testes/bravo', verdict: 'reprovado', effective: 'aprovado', confEf: 60, critTotal: 3, critAnswered: 2, citacoesInvalidas: '["x"]', effort: 1, warnings: '["justificativa_ausente"]', outcome: 'regressed' },
  // r5 — 8003 rodada 1: não-final aprovado pelo próprio verdict; survived; sem penalidade.
  { subtarefa: 8003, round: 1, op: 1, model: 'testes/bravo', verdict: 'aprovado', effective: null, confEf: 90, critTotal: 2, critAnswered: 2, citacoesInvalidas: '[]', effort: 0, warnings: null, outcome: 'survived' },
  // r9 — 8003 rodada 2: criteria_answered > criteria_total → GREATEST trava em 0 (piso no SQL).
  { subtarefa: 8003, round: 2, op: 1, model: 'testes/alfa', verdict: 'aprovado', effective: null, confEf: 75, critTotal: 2, critAnswered: 5, citacoesInvalidas: '[]', effort: 0, warnings: null, outcome: 'survived' },
  // r6 — 8004 (tarefa 9003 sem funcionalidade) rodada 1: grupo B; 3 critérios faltantes; único second_opinion_unavailable.
  { subtarefa: 8004, round: 1, op: 1, model: 'testes/carlos', verdict: 'reprovado', effective: 'reprovado', confEf: 55, critTotal: 4, critAnswered: 1, citacoesInvalidas: null, effort: 0, warnings: '["second_opinion_unavailable"]', outcome: 'regressed' },
  // r7 — 8004 rodada 2: unavailable SEM effective → cai no verdict; confidence NULL não dilui AVG.
  { subtarefa: 8004, round: 2, op: 1, model: 'testes/carlos', verdict: 'unavailable', effective: null, confEf: null, critTotal: 3, critAnswered: 3, citacoesInvalidas: '[]', effort: 0, warnings: null, outcome: null },
  // r8 — ÓRFÃ: subtarefa 8999 não existe (referência lógica sem FK) → INNER JOIN descarta.
  { subtarefa: 8999, round: 1, op: 1, model: 'testes/orfa', verdict: 'aprovado', effective: null, confEf: 99, critTotal: 9, critAnswered: 0, citacoesInvalidas: '["z","z","z","z","z","z","z","z","z"]', effort: 1, warnings: '["review_capacity_wait"]', outcome: 'survived' },
]

/** DECIMAL/BIGINT do driver chega como string (ou number) — normaliza para as asserção. */
function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v)
}

describe('CALIBRACAO_REVISAO — regressão MySQL real (task-p2-1237, agregado por funcionalidade)', () => {
  let admin: Awaited<ReturnType<typeof createScratchDatabase>>['admin']
  let database: string
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createScratchDatabase(env)
    admin = scratch.admin
    database = scratch.database
    pool = createScratchPool(env, database)
    await applyScratchSchema(pool)
    await applyFeatureContextScratchSchema(pool)
    await pool.query(DDL_MOTOR_SUBTASK_REVIEWS)

    await pool.query(
      `INSERT INTO funcionalidades (id, project_slug, slug, nome, status, sync_state)
       VALUES (1, 'gerenteagentes', 'revisao-analista', 'Revisão de código', 'em_andamento', 'ok')`,
    )
    await pool.query(
      `INSERT INTO tarefas (id, projeto_id, titulo, external_id, funcionalidade_id) VALUES
       (9001, 1, 'Tarefa com duas subtarefas revisadas', 'task-fx-9001', 1),
       (9002, 1, 'Tarefa de uma subtarefa em duas rodadas', 'task-fx-9002', 1),
       (9003, 1, 'Tarefa sem funcionalidade',            'task-fx-9003', NULL),
       (9004, 1, 'Tarefa nunca revisada',                'task-fx-9004', 1)`,
    )
    await pool.query(
      `INSERT INTO subtarefas (id, tarefa_id, seq, titulo, status) VALUES
       (8001, 9001, 1, 'sub 1a', 'verified'),
       (8002, 9001, 2, 'sub 1b', 'verified'),
       (8003, 9002, 1, 'sub 2a', 'verified'),
       (8004, 9003, 1, 'sub 3a', 'verified'),
       (8005, 9004, 1, 'sub 4a', 'pending')`,
    )

    for (const row of FIXTURE) {
      await pool.query(
        `INSERT INTO motor_subtask_reviews
           (subtarefa_id, execution_id, round, opinion_index, model, verdict, effective_verdict,
            confidence_effective, criteria_total, criteria_answered, citations_invalid,
            effort_flag, warnings, outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.subtarefa,
          `fx-${row.subtarefa}-${row.round}-${row.op}`,
          row.round,
          row.op,
          row.model,
          row.verdict,
          row.effective,
          row.confEf,
          row.critTotal,
          row.critAnswered,
          row.citacoesInvalidas,
          row.effort,
          row.warnings,
          row.outcome,
        ],
      )
    }
  }, 180_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (database) await dropScratchDatabase(admin, database)
  })

  async function linhasFuncionalidade(): Promise<CalibracaoRevisaoRow[]> {
    const [rows] = await pool.query(CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL)
    return rows as CalibracaoRevisaoRow[]
  }

  async function linhasDistribuicao(): Promise<DistribuicaoRodadasRow[]> {
    const [rows] = await pool.query(CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL)
    return rows as DistribuicaoRodadasRow[]
  }

  it('agrupa por funcionalidade (COALESCE do LEFT JOIN) e descarta a opinião órfã', async () => {
    const rows = await linhasFuncionalidade()
    expect(rows.map((r) => r.funcionalidade)).toEqual(['Revisão de código', SEM_FUNCIONALIDADE])
    // r8 (subtarefa 8999 inexistente) não entra em A nem B: 8 das 9 linhas agregadas.
    expect(rows.reduce((s, r) => s + num(r.opinioes)!, 0)).toBe(FIXTURE.length - 1)
  })

  it('COALESCE(effective_verdict, verdict) e COUNT(DISTINCT subtarefa_id, round) no avaliador real', async () => {
    const rows = await linhasFuncionalidade()
    const a = rows.find((r) => r.funcionalidade === 'Revisão de código')!
    // r4 entra como APROVADO (effective supera verdict cru); r1 como reprovado; r3 unavailable.
    expect(num(a.aprovados)).toBe(4)
    expect(num(a.reprovados)).toBe(1)
    expect(num(a.indisponiveis)).toBe(1)
    // (8001,1) tem DUAS opiniões → 1 rodada; (8003,1)+(8003,2) são 2 rodadas: total 5.
    expect(num(a.rodadas)).toBe(5)
    expect(num(a.opinioes)).toBe(6)
    expect(num(a.tarefas)).toBe(2)
    expect(num(a.subtarefas)).toBe(3)

    // B: r6 aprovado? não — effective reprovado; r7 SEM effective cai no verdict 'unavailable'.
    const b = rows.find((r) => r.funcionalidade === SEM_FUNCIONALIDADE)!
    expect(num(b.aprovados)).toBe(0)
    expect(num(b.reprovados)).toBe(1)
    expect(num(b.indisponiveis)).toBe(1)
    expect(num(b.rodadas)).toBe(2)
  })

  it('penalidades derivadas: JSON_LENGTH ignora NULL, GREATEST trava o piso em 0 no SQL', async () => {
    const rows = await linhasFuncionalidade()
    const a = rows.find((r) => r.funcionalidade === 'Revisão de código')!
    const b = rows.find((r) => r.funcionalidade === SEM_FUNCIONALIDADE)!
    // r1(2) + r4(1); r3 é JSON NULL → ignorada pelo SUM; se contasse, a órfã r8 (9) tampouco aparece.
    expect(num(a.citacoes_invalidas)).toBe(3)
    // r1(2) + r4(1); r9 = GREATEST(2-5,0) = 0 (piso do SQL, não da normalização); r3 NULL→0.
    expect(num(a.criterios_faltantes)).toBe(3)
    expect(num(a.esforcos_implausiveis)).toBe(1)
    // B: citações NULL (r6) + '[]' (r7) → 0 sem virar NULL de grupo.
    expect(num(b.citacoes_invalidas)).toBe(0)
    expect(num(b.criterios_faltantes)).toBe(3)
    expect(num(b.esforcos_implausiveis)).toBe(0)
  })

  it('AVG ignora confidence NULL e CASE sem linhas devolve NULL (não 0)', async () => {
    const rows = await linhasFuncionalidade()
    const a = rows.find((r) => r.funcionalidade === 'Revisão de código')!
    const b = rows.find((r) => r.funcionalidade === SEM_FUNCIONALIDADE)!
    // (70+85+60+90+75)/5 — r3 (confidence NULL) não entra no denominador do AVG.
    expect(num(a.score_medio)).toBe(76)
    expect(num(a.score_medio_survived)).toBeCloseTo(250 / 3, 3)
    expect(num(a.score_medio_regressed)).toBe(60)
    expect(num(a.survived)).toBe(3)
    expect(num(a.regressed)).toBe(1)
    expect(num(a.outcome_pendentes)).toBe(2)
    // B NÃO tem nenhuma linha survived → AVG(CASE…END) = NULL no MySQL.
    expect(b.score_medio_survived).toBeNull()
    expect(num(b.score_medio)).toBe(55)
    expect(num(b.score_medio_regressed)).toBe(55)
    expect(num(b.survived)).toBe(0)
    // contagens de outcome fecham o total de opiniões agregadas (8 = 3+1+2 + 0+1+1).
    expect(num(a.survived)! + num(a.regressed)! + num(a.outcome_pendentes)!).toBe(6)
  })

  it('JSON_CONTAINS conta warnings persistidos, inclusive review_capacity_wait, e NULL conta 0', async () => {
    const rows = await linhasFuncionalidade()
    const a = rows.find((r) => r.funcionalidade === 'Revisão de código')!
    const b = rows.find((r) => r.funcionalidade === SEM_FUNCIONALIDADE)!
    expect(num(a.aviso_second_opinion_unavailable)).toBe(0)
    expect(num(a.aviso_baixa_confianca_ambas)).toBe(1)
    expect(num(a.aviso_single_model_chain)).toBe(1)
    expect(num(a.aviso_justificativa_ausente)).toBe(1)
    // O contador reservado JÁ funciona: soma o warning quando existe no JSON (r3).
    expect(num(a.aviso_review_capacity_wait)).toBe(1)
    // r8 (órfã, também com review_capacity_wait) não é contada — senão daria 2.
    expect(num(b.aviso_second_opinion_unavailable)).toBe(1)
    expect(num(b.aviso_review_capacity_wait)).toBe(0)
    // linhas com warnings NULL (r1,r5,r9,r7) não estouram JSON_CONTAINS nem viram 1 fantasma.
    const totalAvisosA = ['aviso_second_opinion_unavailable', 'aviso_baixa_confianca_ambas', 'aviso_single_model_chain', 'aviso_justificativa_ausente', 'aviso_review_capacity_wait'] as const
    expect(totalAvisosA.reduce((s, k) => s + num(a[k])!, 0)).toBe(4)
  })

  it('histograma de rodadas por tarefa: colapso por (funcionalidade, rodadas) e tarefa sem revisão ausente', async () => {
    const rows = await linhasDistribuicao()
    expect(
      rows.map((r) => `${String(r.funcionalidade)}|${num(r.rodadas)}|${num(r.tarefas)}`),
    ).toEqual([
      'Revisão de código|2|1', // 9002: rodadas (8003,1),(8003,2)
      'Revisão de código|3|1', // 9001: (8001,1),(8002,1),(8002,2)
      `${SEM_FUNCIONALIDADE}|2|1`, // 9003: (8004,1),(8004,2)
    ])
    // 9004 (subtarefa 8005 nunca revisada) não aparece: o histograma nasce das reviews.
    expect(rows.reduce((s, r) => s + num(r.tarefas)!, 0)).toBe(3)
  })

  it('montarItensCalibracaoRevisao converte as linhas reais no contrato do painel', async () => {
    const rows = await linhasFuncionalidade()
    const itens = montarItensCalibracaoRevisao(rows)
    expect(itens.map((i) => i.funcionalidade)).toEqual(['Revisão de código', SEM_FUNCIONALIDADE])

    const a = itens[0]
    expect(a.taxaAceite).toBeCloseTo(4 / 6, 6)
    expect(a.taxaReprovacao).toBeCloseTo(1 / 6, 6)
    expect(a.taxaIndisponivel).toBeCloseTo(1 / 6, 6)
    expect(a.mediaRodadasPorTarefa).toBe(2.5)
    expect(a.mediaRodadasPorSubtarefa).toBeCloseTo(5 / 3, 6)
    // pontos = ocorrências × tabela espelhada de REVIEW_ROUND_PENALTIES.
    expect(a.penalidades.citacoesFantasma).toEqual({
      ocorrencias: 3,
      pontosPorOcorrencia: REVIEW_PENALIDADES.porCitacaoFantasma,
      pontos: 90,
    })
    expect(a.penalidades.criteriosFaltantes.pontos).toBe(30)
    expect(a.penalidades.esforcoImplausivel.pontos).toBe(15)
    expect(a.penalidades.totalPontos).toBe(135)
    expect(a.scores.medio).toBe(76)
    expect(a.scores.medioSurvived).toBeCloseTo(250 / 3, 3)
    expect(a.failOpen.unavailable).toBe(1)
    expect(a.failOpen.porAviso.reviewCapacityWait).toBe(1)

    const b = itens[1]
    // NULL do SQL (sem survived no grupo) é preservado como null — não 0.
    expect(b.scores.medioSurvived).toBeNull()
    expect(b.taxaAceite).toBe(0)
    expect(b.taxaReprovacao).toBe(0.5)
    expect(b.mediaRodadasPorTarefa).toBe(2)
    expect(b.penalidades.totalPontos).toBe(30)
    expect(b.failOpen.porAviso.secondOpinionUnavailable).toBe(1)
    expect(b.failOpen.porAviso.reviewCapacityWait).toBe(0)

    // todos os números saem number|null (decimais string do driver sumiram).
    for (const item of itens) {
      expect(typeof item.opinioes).toBe('number')
      expect(item.taxaAceite === null || typeof item.taxaAceite === 'number').toBe(true)
      expect(item.scores.medio === null || typeof item.scores.medio === 'number').toBe(true)
    }
  })

  it('base sem nenhuma review agregada responde listas vazias (pré-wiring)', async () => {
    await pool.query('DELETE FROM motor_subtask_reviews')
    expect(await linhasFuncionalidade()).toEqual([])
    expect(montarItensCalibracaoRevisao(await linhasFuncionalidade())).toEqual([])
    expect(montarDistribuicaoRodadasRevisao(await linhasDistribuicao())).toEqual([])
  })
})
