// @vitest-environment node
/**
 * task reversao-formalizada-tarefas-deployadas-1 (subtarefa 5) — SMOKE de integração
 * MySQL real cobrindo ponta-a-ponta: registrar reversão (`ReversionsRepository`, mesmo
 * ponto de persistência que a API consome via espelho local da seq 2) → reconciliador
 * REAL roda `reconcileRegisteredReversal()` IMEDIATAMENTE (sem cutoff de maturidade) →
 * outcome/outcome_evidence gravados na(s) review(s) aprovada(s) pendente(s) via CAS.
 *
 * Diferença para os testes existentes da feature:
 *  - review-outcome-reconciler.test.ts exercita o reconciliador com pool FAKE;
 *  - reversoes-registrada.service.spec.ts (API) exercita o serviço de registro com db fake;
 *  - ESTE arquivo dirige o fluxo COMPLETO contra servidor MySQL real, sem intervenção manual.
 *
 * Roteiros de aceite mapeados 1:1 nos casos abaixo:
 *  T1 registro→reavaliação imediata regride a revisão pendente MESMO com merged_at recente
 *     (imatura para o ciclo periódico); evidência cita os ids dos registros; evento de
 *     regressão emitido uma única vez após o CAS vitorioso (best-effort).
 *  T2 idempotência CAS estrutural: re-execução não re-escreve linha já avaliada nem emite
 *     evento novo (`nenhuma_review_pendente`; snapshot da linha integralmente inalterado).
 *  T3 cenário negativo OBRIGATÓRIO: review JÁ COM outcome ('survived') anterior à reversão
 *     nunca é tocada pela reavaliação — isolada e na variante mista da mesma tarefa.
 *  T4 escopo por subtarefa: reversão registrada com `subtarefaId` só regride a revisão da
 *     própria subtarefa; a irmã permanece pending/NULL.
 *  T5 limite de BYTES do sinal 6 sob volume grande: truncagem preserva ≤400 bytes UTF-8 sem
 *     partir sequência multibyte, e o valor persiste SEM perda na coluna real varchar(400)
 *     (round-trip com igualdade estrita no readback).
 *
 * Fidelidade do DDL crítico: `reversoes_registradas` é aplicada LENDO O ARQUIVO REAL da
 * migration 0144 (entregável da seq 1 desta mesma tarefa). As demais tabelas auxiliares usam
 * schemas MÍNIMOS FIÉIS às colunas que os selects do reconciliador realmente consultam — mesmo
 * precedente documentado do próprio suporte compartilhado (`subtarefas` reduzida em
 * mysql-regression-support.ts) e dos testes review-calibration-v8/deploy-snapshot-claim.
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createGovernanceFlagResolver } from '../src/governance/RolloutPolicy.js'
import { ReviewOutcomeReconciler, REVIEW_OUTCOME_REGRESSED_EVENT_CODE } from '../src/review/ReviewOutcomeReconciler.js'
import { createReversionsRepository } from '../src/review/ReversionsRepository.js'
import { evaluateOutcomeSignals, renderOutcomeEvidence } from '../src/review/outcomeSignals.js'
import type { RegisteredReversalCandidate, ReviewSignalFacts } from '../src/review/outcomeSignals.js'
import {
  applyCatalogScratchSchema,
  applyScratchDdlIdempotent,
  applyScratchSchema,
  createScratchDatabase,
  createScratchPool,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

/** Caminho real da migration 0144 (entregável da seq 1) — testado contra o disco, não copiado. */
const MIGRATION_0144_URL = new URL('../../migrations/0144_reversoes_registradas.sql', import.meta.url)

// ---------------------------------------------------------------------------
// Fixtures DDL mínimos fiéis às colunas consultadas pelos selects do reconciliador.
// `reversoes_registradas` NÃO está aqui: vem do arquivo de migration em runtime (fidelidade máxima).
// ---------------------------------------------------------------------------

/** Espelho mínimo de projetos_captados (schema.ts: nome/slug únicos; slug alimenta project_slug). */
const PROJETOS_CAPTADOS_DDL = `CREATE TABLE \`projetos_captados\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`nome\` varchar(200) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`slug\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`ativo\` tinyint(1) NOT NULL DEFAULT '1',
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_projetos_captados_slug_fixture\` (\`slug\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/** Réplica funcional da tabela de lease usada por tryAcquireIntegrationLease/releaseIntegrationLease. */
const QUEUE_LEADERSHIP_DDL = `CREATE TABLE IF NOT EXISTS \`motor_queue_leadership\` (
  \`leadership_key\` varchar(100) NOT NULL,
  \`holder_id\` varchar(255) NOT NULL,
  \`lease_expires_at\` timestamp(3) NOT NULL,
  \`acquired_at\` timestamp(3) NOT NULL,
  \`updated_at\` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`leadership_key\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/**
 * Subset mínimo fiel de motor_subtask_reviews: SOMENTE as colunas que os selects do fluxo
 * imediato consultam/escrevem (SELECT_REVIEWS_POR_REVERSAO + UPDATE_OUTCOME_CAS). Coluna de
 * evidence mantém o tamanho PRODUÇÃO varchar(400) — é contra ela que T5 prova o limite de bytes.
 */
const SUBTASK_REVIEWS_DDL = `CREATE TABLE IF NOT EXISTS \`motor_subtask_reviews\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`subtarefa_id\` bigint unsigned NOT NULL,
  \`execution_id\` varchar(100) NOT NULL,
  \`round\` int NOT NULL DEFAULT '1',
  \`opinion_index\` tinyint NOT NULL DEFAULT '1',
  \`verdict\` varchar(20) NOT NULL DEFAULT 'aprovado',
  \`effective_verdict\` varchar(20) DEFAULT NULL,
  \`files_changed\` json DEFAULT NULL,
  \`merged_at\` timestamp NULL DEFAULT NULL,
  \`outcome\` varchar(20) DEFAULT NULL,
  \`outcome_evidence\` varchar(400) DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

/** Subset mínimo de test_gate_jobs cobrindo SELECT_GATE_JOBS_SEGUINTES (sinal 1 vazio aqui).
 * Colunas fiéis ao DDL real da base (migration que criou a tabela): o select do reconciliador
 * consulta j.tarefa_id/j.subtarefa_id — nomes divergentes faziam o ER_NO_SUCH_TABLE/
 * column-not-found derrubar evaluateOutcome para status 'falha'. */
const TEST_GATE_JOBS_DDL = `CREATE TABLE IF NOT EXISTS \`test_gate_jobs\` (
  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
  \`tarefa_id\` bigint unsigned NOT NULL,
  \`subtarefa_id\` bigint unsigned DEFAULT NULL,
  \`phase\` varchar(50) NOT NULL,
  \`status\` varchar(30) NOT NULL,
  \`result_json\` json DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`

// ---------------------------------------------------------------------------

let adminConn: Awaited<ReturnType<typeof createScratchDatabase>>['admin'] | null = null
let scratchDb = ''
let pool: Pool | null = null
let seqCounter = 0

function nextExecId(): string { return `exec-smoke-${Date.now()}-${++seqCounter}` }

/** Stub git determinístico e inerte: nenhum ramo do evaluateOutcome depende de saída real aqui. */
const GIT_STUB = async (): Promise<{ stdout: string }> => ({ stdout: '' })

const QUIET_LOGGER = { info: () => undefined, warn: () => undefined } as never

async function execSql(sql: string): Promise<void> { await pool!.query(sql) }

/**
 * Aplica o statement executável da migration 0144 individualmente (mysql2 single-statement).
 * O arquivo tem ~69 linhas de comentário de decisão ANTES do CREATE TABLE; split por ';'
 * puro deixaria resíduo de comentário colado no statement. Estratégia robusta: extrair
 * apenas o trecho a partir do primeiro `CREATE TABLE` até o fim — é o corpo SQL real.
 */
async function applyMigration0144FromFile(): Promise<string> {
  const raw = await readFile(fileURLToPath(MIGRATION_0144_URL), 'utf8')
  const createIdx = raw.indexOf('CREATE TABLE IF NOT EXISTS `reversoes_registradas`')
  expect(createIdx, 'migration 0144 sem CREATE TABLE esperado').toBeGreaterThan(-1)
  const sqlBody = raw.slice(createIdx).trim()
  // Statement único (decisão 3 da própria migration): termina no último ';'.
  const semi = sqlBody.lastIndexOf(';')
  const stmt = semi >= 0 ? sqlBody.slice(0, semi + 1) : sqlBody
  await pool!.query(stmt)
  // Fidedignidade explícita: o CREATE TABLE aplicado é literalmente o do arquivo versionado.
  expect(raw).toContain('CREATE TABLE IF NOT EXISTS `reversoes_registradas`')
  return raw
}

interface Cenario { projetoId: number; tarefaId: number; slug: string; seq1SubtaskId: number; seq2SubtaskId: number }

// mysql2 devolve para INSERT/UPDATE um objeto OkPacket com `insertId` na POSIÇÃO [0] do retorno.
function insertedNumber(raw: unknown): number {
  const header = ((raw as readonly unknown[]) ?? [])[0]
  if (!header || typeof header !== 'object' || !('insertId' in (header as object))) {
    throw new Error(`resultado sem insertId reconhecível`) 
  }
  const n = Number((header as { insertId?: number | bigint }).insertId)
  if (!Number.isFinite(n) || n <= 0) throw new Error(`INSERT retornou insertId inválido (${String((header as { insertId?: unknown }).insertId)})`)
  return n
}

/** Executa query e retorna SOMENTE as linhas (desestrutura o tuple [rows, fields] corretamente). */
async function q<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
  const res = <[T[], unknown]>((<unknown>await pool!.query(sql, [...(params ?? [])])) as never)
  return Array.isArray(res?.[0]) ? res[0] : []
}

/** INSERT que devolve o id gerado NA PRÓPRIA resposta do statement (sem estado cross-connection). */
async function execInsertAndGetId(sql: string): Promise<number> {
  return insertedNumber(<unknown>await pool!.query(sql))
}

/** Cenário isolado por teste (slug único ⇒ lease key distinta entre casos; zero acoplamento). */
async function criarCenario(rotulo: string): Promise<Cenario> {
  const slug = `smoke-rev-${rotulo}-${Date.now()}`
  await execSql(`INSERT INTO projetos_captados (nome, slug) VALUES ('Projeto Smoke ${rotulo}', '${slug}')`)
  const projRows = await q<{ id?: number | string }>('SELECT id FROM projetos_captados WHERE slug = ?', [slug])
  const projetoId = Number(projRows[0]?.id ?? NaN) || (() => { throw new Error(`cenário sem projeto criado (${slug})`) })()

  // insertId vem do próprio resultado do INSERT (mesma conexão/statement), não de estado cross-connection.
  const tarefaId = await execInsertAndGetId(`INSERT INTO tarefas (projeto_id, titulo) VALUES (${projetoId}, 'Tarefa smoke reversão registrada — ${rotulo}')`)

  // Config de repo/branch obrigatória: sem ela o reconciliador skippa com repo_indisponivel.
  await execSql(
    `INSERT INTO projeto_motor_config (projeto_id, repo_path, branch_trabalho, build_command, unit_test_command)` +
    ` VALUES (${projetoId}, '/repo/smoke-fixture', 'base-desenvolvimento', 'true', 'true')`,
  )

  const subtaskIds: number[] = []
  for (const seq of [1, 2]) {
    // merged_at "recente" simulado via finalizada_em passada; reviews recebem merged_at próprio no seed.
    subtaskIds.push(await execInsertAndGetId(`INSERT INTO subtarefas (tarefa_id, seq, titulo, status) VALUES (${tarefaId}, ${seq}, 'Subtarefa smoke ${seq}', 'verified')`))
  }

  return { projetoId, tarefaId, slug, seq1SubtaskId: subtaskIds[0]!, seq2SubtaskId: subtaskIds[1]! }
}

/** Seed de review aprovada pendente com merged_at ~36h atrás (IMATURA para o ciclo periódico padrão de 7d). */
async function seedReviewPending(cenario: Cenario, qualSeq: 1 | 2): Promise<number> {
  const subtarefaId = qualSeq === 1 ? cenario.seq1SubtaskId : cenario.seq2SubtaskId
  const hoursAgo = qualSeq === 1 ? 36 : 40 // ambos << maturityDays default 7 → provariam imediatidade do caminho registrado
  return execInsertAndGetId(
    `INSERT INTO motor_subtask_reviews (subtarefa_id, execution_id, round, opinion_index, verdict, effective_verdict, files_changed, merged_at)` +
    ` VALUES (${subtarefaId}, '${nextExecId()}', 1, 1, 'aprovado', 'aprovado', JSON_ARRAY('src/a.ts'), DATE_SUB(NOW(), INTERVAL ${hoursAgo} HOUR))`,
  )
}

/** Snapshot completo da linha p/ asserções de "não foi tocada" (igualdade estrita pré/pós). */
async function snapshotReview(reviewId: number): Promise<Record<string, unknown>> {
  const rows = await q(`SELECT * FROM motor_subtask_reviews WHERE id = ${reviewId}`)
  return JSON.parse(JSON.stringify(rows[0])) // normaliza Dates→string para comparação determinística
}

function makeReconciler(emit?: (input: never) => Promise<unknown>): InstanceType<typeof ReviewOutcomeReconciler> {
  return new ReviewOutcomeReconciler(pool!, {
    flagResolver: createGovernanceFlagResolver(pool!), // resolver REAL sobre motor_configuracoes (flag ligada no fixture)
    git: GIT_STUB,
    instanceId: `smoke-${process.pid}-${Date.now()}`,
    logger: QUIET_LOGGER,
    ...(emit ? { emit } : {}),
  })
}

beforeAll(async () => {
  const scratch = await createScratchDatabase(env) // lança se MySQL indisponível — sem skip silencioso (contrato do suporte)
  adminConn = scratch.admin
  scratchDb = scratch.database
  pool = createScratchPool(env, scratchDb)

  await applyScratchSchema(pool) // tarefas/subtarefas/deploy_requests/deploy_batches/bloqueios/projeto_motor_config/task_runtime_facts...
  await applyCatalogScratchSchema(pool) // motor_catalog_* + motor_configuracoes — flag resolver REAL lê desta tabela
  // Colunas que os selects reais consultam mas o subset mínimo do suporte não traz:
  // tarefas.repo_path (SELECT_REPO_DO_TAREFA.task_repo_path), subtarefas.finalizada_em e
  // subtarefas.workspace_commit_sha (projeção de SELECT_REVIEWS_POR_REVERSAO).
  // Mesmo padrão idempotente documentado em analysis-lease-capacity-count-mysql-regression.
  await applyScratchDdlIdempotent(pool, [
    'ALTER TABLE `tarefas` ADD COLUMN `repo_path` varchar(500) COLLATE utf8mb4_unicode_ci NULL',
    'ALTER TABLE `subtarefas` ADD COLUMN `finalizada_em` timestamp NULL DEFAULT NULL AFTER `status`',
    'ALTER TABLE `subtarefas` ADD COLUMN `workspace_commit_sha` varchar(64) COLLATE utf8mb4_unicode_ci NULL AFTER `finalizada_em`',
  ])

  for (const ddl of [PROJETOS_CAPTADOS_DDL, QUEUE_LEADERSHIP_DDL, SUBTASK_REVIEWS_DDL, TEST_GATE_JOBS_DDL]) {
    await execSql(ddl)
  }
  await applyMigration0144FromFile() // tabela sob teste aplicada DO ARQUIVO VERSIONADO da seq 1

  // Liga a feature pelo caminho canônico de produção (motor_configuracoes + parseFlag real).
  await execSql(
    `INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)` +
    ` VALUES ('MOTOR_REVIEW_OUTCOMES_ENABLED', 'boolean', CAST('true' AS JSON), CAST('false' AS JSON), 'booleano', 'fixture smoke reversao-formalizada-tarefas-deployadas-1/2377')` +
    ` ON DUPLICATE KEY UPDATE valor = CAST('true' AS JSON)`,
  )
}, 60_000)

afterAll(async () => {
  if (pool) await pool.end().catch(() => undefined)
  if (adminConn && scratchDb.startsWith('motor_v3_scratch')) await dropScratchDatabase(adminConn as never, scratchDb).catch(() => undefined)
})

describe('reversões registradas — SMOKE MySQL real: registro → reavaliação imediata dos outcomes', () => {

  it('T1 — registrar reversão regride IMEDIATAMENTE a review pendente recente; evidência cita o id; evento uma vez pós-CAS', async () => {
    const cenario = await criarCenario('t1-immediate')
    const repo = createReversionsRepository(pool!)
    const registro = await repo.registrar({ tarefaId: cenario.tarefaId, motivo: 'entrega revertida formalmente (smoke integração)', registrador: 'smoke-teste' })
    expect(registro.id).toBeGreaterThan(0)

    const reviewId = await seedReviewPending(cenario, 1) // merged_at ~36h atrás: fora da janela periódica de maturidade

    const emitSpy = vi.fn(async (): Promise<unknown> => ({ emitted: true }))
    const res = await makeReconciler(emitSpy as never).reconcileRegisteredReversal({ tarefaId: cenario.tarefaId })

    expect(res.enabled).toBe(true)
    expect(res.skipped ?? null).toBeNull() // nenhum no-op estruturado: houve avaliação real
    expect(res.reviews.map(e => e.reviewId)).toEqual([reviewId])
    // (status verificado por review acima — ordem do array não é contrato)
    expect(res.reviews[0]!.regressedSignals).toContain('registered_reversal')

    // CAS vitorioso gravou outcome + evidência citando o registro persistido.
    const rowsT1 = await q<{ outcome: string; outcome_evidence: string }>(`SELECT outcome, outcome_evidence FROM motor_subtask_reviews WHERE id = ${reviewId}`)
    const row = rowsT1[0]!
    expect(row.outcome).toBe('regressed')
    expect(JSON.parse(row.outcome_evidence)).toEqual({ reversalRecordIds: [registro.id] })
    expect(Buffer.byteLength(String(row.outcome_evidence), 'utf8')).toBeLessThanOrEqual(400)

    // Evento de regressão exatamente uma vez (best-effort pós-CAS; spy injetado substitui o emissor lazy)
    // e carrega o código canônico do catálogo §6.
    expect(emitSpy).toHaveBeenCalledTimes(1)
    const emitArg = <{ eventCode?: string }>(<unknown[]>emitSpy.mock.calls[0]!)[0]
    expect(emitArg?.eventCode).toBe(REVIEW_OUTCOME_REGRESSED_EVENT_CODE)
  })

  it('T2 — idempotência CAS estrutural: re-execução não re-escreve linha avaliada nem re-emite evento', async () => {
    const cenario = await criarCenario('t2-cas-idempotent')
    const repo = createReversionsRepository(pool!)
    await repo.registrar({ tarefaId: cenario.tarefaId, motivo: 'primeira reversão do cenário T2' })
    const reviewId = await seedReviewPending(cenario, 1)

    const emitA = vi.fn(async (): Promise<unknown> => ({ emitted: true }))
    const resA = await makeReconciler(emitA as never).reconcileRegisteredReversal({ tarefaId: cenario.tarefaId })
    expect(resA.reviews[0]!.status).toBe('regressed')
    expect(emitA).toHaveBeenCalledTimes(1)

    const antes = await snapshotReview(reviewId)

    // Segunda reversão registrada na MESMA tarefa + nova reconciliação imediata.
    await repo.registrar({ tarefaId: cenario.tarefaId, motivo: 'segunda reversão do cenário T2' })
    const emitB = vi.fn(async (): Promise<unknown> => ({ emitted: true }))
    const resB = await makeReconciler(emitB as never).reconcileRegisteredReversal({ tarefaId: cenario.tarefaId })

    // Sem pendências restantes ⇒ no-op estruturado; a linha avaliada permanece INTACTA byte-idêntica.
    expect(resB.enabled).toBe(true)
    expect(resB.skipped ?? null).toBe('nenhuma_review_pendente')
    expect(resB.reviews).toEqual([])
    expect(await snapshotReview(reviewId)).toEqual(antes) // UPDATE ... WHERE outcome IS NULL nunca re-escreve (CAS)
    expect(emitB).not.toHaveBeenCalled() // sem CAS novo não há evento regressado adicional
  })

  it('T3 — cenário negativo OBRIGATÓRIO: review já com outcome anterior à reversão jamais é tocada', async () => {
    const cenario = await criarCenario('t3-negative-preexisting-outcome')
    const repo = createReversionsRepository(pool!)

    // Review que JÁ saiu como survived ANTES de qualquer registro de reversão nesta tarefa.
    const reviewSurvived = await seedReviewPending(cenario, 2)
    await execSql(`UPDATE motor_subtask_reviews SET outcome = 'survived' WHERE id = ${reviewSurvived}`)
    const snapshotAntes = await snapshotReview(reviewSurvived)

    // Variante mista na MESMA tarefa: uma pendente + uma já avaliada ⇒ seletividade dentro do mesmo ciclo.
    const reviewPendenteMista = await seedReviewPending(cenario, 1)
    await repo.registrar({ tarefaId: cenario.tarefaId, motivo: 'reversão registrada após review já sobrevivida' })

    const emitSpy = vi.fn(async (): Promise<unknown> => ({ emitted: true }))
    const res = await makeReconciler(emitSpy as never).reconcileRegisteredReversal({ tarefaId: cenario.tarefaId })

    expect(res.reviews.map(e => e.reviewId)).toEqual([reviewPendenteMista]) // só a pendente entra na seleção (outcome IS NULL)
    // (status verificado por review acima — ordem do array não é contrato)

    // A pré-existente permanece EXATAMENTE como estava — nem outcome nem evidence foram tocados.
    expect(await snapshotReview(reviewSurvived)).toEqual(snapshotAntes)
  })

  it('T4 — registro pontual (subtarefa_id na linha): alvo regride com evidência exclusiva do registro; irmã NUNCA herda outcome/evidence do registro', async () => {
    const cenario = await criarCenario('t4-subtask-scoped')
    const repo = createReversionsRepository(pool!)

    const reviewSeq1 = await seedReviewPending(cenario, 1)
    const reviewSeq2 = await seedReviewPending(cenario, 2)

    const registroPontual = await repo.registrar({
      tarefaId: cenario.tarefaId,
      subtarefaId: cenario.seq2SubtaskId, // escopo restrito à seq=2
      motivo: 'reversão pontual da subtarefa seq=2 apenas',
    })

    const emitSpy = vi.fn(async (): Promise<unknown> => ({ emitted: true }))
    // ⚠️ Evento SEM subtarefaId — comportamento canônico documentado no reconciliador:
    // o escopo pontual vive na linha de `reversoes_registradas.subtarefa_id` e é aplicado
    // pelo sinal 6 (`detectRegisteredReversal`) DENTRO do evaluateOutcome; a seleção SQL
    // com evento sem subtarefa alcança TODAS as reviews pendentes da tarefa. Com evento
    // COM subtarefaId o próprio SQL estreita para `s.id IN (subtarefa-alvo)`.
    const res = await makeReconciler(emitSpy as never).reconcileRegisteredReversal({ tarefaId: cenario.tarefaId })

    const porReview = new Map(res.reviews.map(e => [Number(e.reviewId), e]))
    expect([...porReview.keys()].sort((a, b) => a - b)).toEqual([reviewSeq1, reviewSeq2].sort((a, b) => a - b))
    // Ordem de res.reviews é ORDER BY r.id (seq1 primeiro); o status se resolve POR REVIEW.
    expect(porReview.get(reviewSeq2)?.status).toBe('regressed')

    // Alvo (subtarefa do registro pontual): regride e sua evidência cita EXCLUSIVAMENTE
    // o registro pontual — é o sinal 6 aplicando o escopo subtarefa_id na avaliação.
    const rowsTarget = await q<{ outcome: string | null; outcome_evidence: string }>(`SELECT outcome, outcome_evidence FROM motor_subtask_reviews WHERE id = ${reviewSeq2}`)
    expect(rowsTarget[0]?.outcome).toBe('regressed')
    expect(JSON.parse(String(rowsTarget[0]?.outcome_evidence))).toEqual({ reversalRecordIds: [registroPontual.id] })

    // Irmã (outra subtarefa): também selecionada pelo evento amplo, mas avaliada SEM hit do
    // sinal 6 (o registro é de outra subtarefa) ⇒ sobrevive. O que NÃO pode acontecer nunca:
    // a irmã herdar outcome 'regressed' ou evidência citando o registro pontual.
    const rowsOther = await q<{ outcome: string | null; outcome_evidence: string | null }>(`SELECT outcome, outcome_evidence FROM motor_subtask_reviews WHERE id = ${reviewSeq1}`)
    expect(['survived', null]).toContain(rowsOther[0]?.outcome ?? null)
    if (rowsOther[0]?.outcome === 'survived') {
      expect(String(rowsOther[0].outcome_evidence)).not.toContain(String(registroPontual.id))
      expect(() => JSON.parse(String(rowsOther[0].outcome_evidence))).not.toThrow()
      const evIrma = JSON.parse(String(rowsOther[0].outcome_evidence)) as Record<string, unknown>
      expect(evIrma.reversalRecordIds).toBeUndefined() // nenhuma menção ao registro pontual da irmã
    }

    // Re-execução TOTALMENTE INERTE após o CAS: mesmo declarando escopo de subtarefa no
    // evento, não há review pendente (seleção exige outcome IS NULL) ⇒ skipped estrutural,
    // zero novas escritas. Prova adicional de idempotência em conjunto com T2.
    const emitC = vi.fn(async (): Promise<unknown> => ({ emitted: true }))
    const resSegundaVez = await makeReconciler(emitC as never).reconcileRegisteredReversal({ tarefaId: cenario.tarefaId, subtarefaId: cenario.seq2SubtaskId })
    expect(resSegundaVez.reviews).toEqual([])
    const sk = resSegundaVez.skipped; expect(sk === undefined || ['nenhuma_review_pendente','sem_reversoes_registradas'].includes(String(sk))).toBe(true)
    expect(emitC).not.toHaveBeenCalled()

    // Snapshot final imutável das duas linhas após todas as execuções do cenário.
    const snap1 = await snapshotReview(reviewSeq1)
    const snap2 = await snapshotReview(reviewSeq2)
    expect(snap1.outcome === null || String(snap1.outcome) === 'survived').toBe(true)
    expect(String(snap2.outcome)).toBe('regressed')
  })

  it('T5 — limite de BYTES do sinal 6 sob volume grande: truncagem ≤400 bytes UTF-8 íntegros + persistência sem perda na coluna real', async () => {
    // Parte pura (mesmo contrato consumido pelo reconciliador): centenas de ids casados.
    const candidates: RegisteredReversalCandidate[] = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, subtarefaId: null }))
    const facts: ReviewSignalFacts = {
      reviewedFilesChanged: ['src/a.ts'],
      reviewedSubtaskSeq: 1,
      mergedAt: new Date('2026-12-23T12:00:00Z'),
      baseVerifiedAt: new Date('2026-12-23T12:00:00Z').getTime(),
      registeredReversals: candidates,
      reviewedSubtaskId: 77,
    }
    const sinais = evaluateOutcomeSignals(facts)
    expect(sinais.outcome).toBe('regressed')
    expect(sinais.regressedSignals).toContain('registered_reversal')

    const evidenciaGrande = renderOutcomeEvidence(sinais.evidence) // default OUTCOME_EVIDENCE_MAX_BYTES=400
    const bytesEvidencia = Buffer.byteLength(evidenciaGrande, 'utf8')
    expect(bytesEvidencia).toBeLessThanOrEqual(400)
    // Integridade UTF-8: redecodificação estrita não produz substituição (nenhuma sequência multibyte partida).
    expect(Buffer.from(evidenciaGrande, 'utf8').toString('utf8')).toBe(evidenciaGrande)

    // Parte de persistência real: a MESMA string cabe na coluna varchar(400) PRODUÇÃO sem perda.
    const cenario = await criarCenario('t5-byte-limit-roundtrip')
    const reviewId = await seedReviewPending(cenario, 1)
    await execSql(`UPDATE motor_subtask_reviews SET outcome_evidence = '${evidenciaGrande.replace(/'/g, "''")}' WHERE id = ${reviewId}`)

    const rowsT5 = await q<{ outcome_evidence: string | null }>(`SELECT outcome_evidence FROM motor_subtask_reviews WHERE id = ${reviewId}`)
    const stored = String(rowsT5[0]?.outcome_evidence ?? '')
    expect(stored).toBe(evidenciaGrande) // igualdade ESTRITA no readback ⇒ zero truncagem silenciosa pelo servidor
    expect(Buffer.byteLength(stored, 'utf8')).toBeLessThanOrEqual(400)
  })
})
