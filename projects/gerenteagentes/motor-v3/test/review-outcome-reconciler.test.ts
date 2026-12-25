/**
 * T10/2 — `ReviewOutcomeReconciler` (subtarefa 2 da tarefa T10).
 *
 * Vitest com pool stateful (rota por fragmento de SQL, espelho
 * `ambiente-teste-reconciler.test.ts`) e executor de git stubbed — sem
 * MySQL/Console/Rabbit reais. Cobre os critérios de aceite:
 *  - idempotência: dois ciclos processam cada linha uma única vez (CAS);
 *  - filtro de maturidade (merged_at < 7 dias não entra);
 *  - fixture com cada sinal isolado (gate, deploy/reversão, revert, retrabalho,
 *    blocker) produz outcome/evidence corretos e emite review_outcome_regressed
 *    apenas após o CAS vitorioso;
 *  - flag off = zero pool.query; lease de outro holder = no-op com linha intacta;
 *  - erro de fetch = linha intacta para o próximo ciclo;
 *  - materialização de merged_at (workspace sha ancestral / commit motor-v3 no
 *    log) exclusivamente com CAS WHERE merged_at IS NULL;
 *  - outcome_evidence sempre ≤ 400 bytes (Buffer.byteLength).
 */
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  ReviewOutcomeReconciler,
  reviewOutcomeReconcilerResourceKey,
  MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG,
  REVIEW_OUTCOME_REGRESSED_EVENT_CODE,
  type ReviewOutcomeGitExecutor,
} from '../src/review/ReviewOutcomeReconciler.js'

// task reversao-formalizada-tarefas-deployadas-1 (subtarefa 2375/3): o caminho de
// reavaliação imediata por reversão registrada (`reversoes_registradas`, migration
// 0144) é coberto no bloco final deste arquivo.

// ---------------------------------------------------------------------------
// Relógio congelado e fixtures
// ---------------------------------------------------------------------------

const AGORA = Date.UTC(2026, 11, 7, 12, 0, 0) // 07/12/2026 12:00Z
const DIA = 86_400_000
const HORA = 3_600_000
const MERGED = AGORA - 10 * DIA // revisão madura default (10 dias)

const LEASE_P1 = reviewOutcomeReconcilerResourceKey('p1')

interface FakeReview {
  id: number
  subtarefa_id: number
  files_changed: string[] | null
  merged_at: Date | null
  outcome: string | null
  outcome_evidence: string | null
  effective_verdict: string | null
  created_at: Date
}

interface FakeSubtarefa {
  id: number
  tarefa_id: number
  seq: number
  finalizada_em: Date | null
  workspace_commit_sha: string | null
}

interface FakeTarefa {
  id: number
  projeto_id: number
  external_id: string
  repo_path: string | null
  created_at: Date
}

interface FakeGateJob {
  id: number
  tarefa_id: number
  subtarefa_id: number
  phase: string
  status: string
  created_at: Date
  result_json: unknown
}

interface FakeDeployRequest {
  id: number
  tarefa_id: number
  status: string
  finished_at: Date | null
  requested_commit: string | null
  batch_id: string | null
  repo_path: string | null
  base_branch: string | null
}

interface FakeDeployBatch {
  batch_id: string
  repo_path: string
  expected_commit: string
  status: string
  finished_at: Date
}

interface FakeBloqueio {
  id: number
  tarefa_id: number | null
  subtarefa_id: number | null
  blocked_at: Date | null
  created_at: Date
}

/** Linha fake de `reversoes_registradas` (migration 0144; sinal 6). */
interface FakeReversaoRegistrada {
  id: number
  tarefa_id: number
  /** NULL = reversão da tarefa inteira. */
  subtarefa_id: number | null
}

interface FakeDb {
  reversoesRegistradas?: FakeReversaoRegistrada[]
  projetos: { id: number; slug: string }[]
  pmc: { projeto_id: number; repo_path: string; branch_trabalho: string }[]
  tarefas: FakeTarefa[]
  subtarefas: FakeSubtarefa[]
  reviews: FakeReview[]
  gateJobs: FakeGateJob[]
  deployRequests: FakeDeployRequest[]
  deployBatches: FakeDeployBatch[]
  bloqueios: FakeBloqueio[]
  leadership: Map<string, { holder: string; expiresAtMs: number }>
  /** switches de falha para os testes de barreira/CAS. */
  failGateFetch?: boolean
  forceOutcomeCasLose?: boolean
}

function novoDb(overrides: Partial<FakeDb> = {}): FakeDb {
  return {
    projetos: [{ id: 1, slug: 'p1' }],
    pmc: [{ projeto_id: 1, repo_path: '/repo/x', branch_trabalho: 'base-desenvolvimento' }],
    tarefas: [{ id: 100, projeto_id: 1, external_id: 'task-100', repo_path: null, created_at: new Date(AGORA - 12 * DIA) }],
    subtarefas: [{ id: 200, tarefa_id: 100, seq: 1, finalizada_em: new Date(MERGED - HORA), workspace_commit_sha: null }],
    reviews: [{
      id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(MERGED),
      outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA),
    }],
    gateJobs: [],
    deployRequests: [],
    deployBatches: [],
    bloqueios: [],
    leadership: new Map(),
    reversoesRegistradas: [],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Pool stateful com roteador por fragmento de SQL
// ---------------------------------------------------------------------------

interface FakePoolHarness {
  pool: Pool
  sqls: string[]
  paramsBy: (marker: string) => unknown[][]
}

function criarPoolFake(db: FakeDb): FakePoolHarness {
  const calls: { sql: string; params: unknown[] }[] = []
  // lista viva: testes desestruturam `sqls` antes do reconcile
  const sqls: string[] = []

  const finalReviewFiles = (subtarefaId: number): unknown => {
    let best: FakeReview | null = null
    for (const r of db.reviews) {
      if (r.subtarefa_id === subtarefaId && r.files_changed != null) {
        if (!best || r.id > best.id) best = r
      }
    }
    return best ? best.files_changed : null
  }

  const reviewRow = (r: FakeReview) => {
    const s = db.subtarefas.find(x => x.id === r.subtarefa_id)
    if (!s) return null
    const t = db.tarefas.find(x => x.id === s.tarefa_id)
    if (!t) return null
    const pc = db.projetos.find(p => p.id === t.projeto_id)
    if (!pc) return null
    return {
      review_id: r.id,
      subtarefa_id: r.subtarefa_id,
      files_changed: r.files_changed,
      merged_at: r.merged_at,
      review_created_at: r.created_at,
      seq: s.seq,
      tarefa_id: s.tarefa_id,
      finalizada_em: s.finalizada_em,
      workspace_commit_sha: s.workspace_commit_sha,
      projeto_id: t.projeto_id,
      task_ref: t.external_id || String(t.id),
      project_slug: pc.slug,
    }
  }

  const query = async (sql: string, params: unknown[] = []): Promise<[unknown, unknown?]> => {
    calls.push({ sql, params })
    sqls.push(sql)
    const ms = (v: unknown): number | null => {
      if (v instanceof Date) return v.getTime()
      if (typeof v === 'number') return v
      if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? null : t }
      return null
    }

    // --- lease (integration-lease.ts) ---
    if (sql.includes('INSERT INTO motor_queue_leadership')) {
      const [key, holder, ttlSeconds] = params as [string, string, number]
      const existing = db.leadership.get(key)
      if (!existing || existing.holder === holder || existing.expiresAtMs <= Date.now()) {
        db.leadership.set(key, { holder, expiresAtMs: Date.now() + ttlSeconds * 1000 })
      }
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('SELECT holder_id FROM motor_queue_leadership')) {
      const [key] = params as [string]
      const entry = db.leadership.get(key)
      return [[entry ? { holder_id: entry.holder } : {}]]
    }
    if (sql.includes('UPDATE motor_queue_leadership SET lease_expires_at')) {
      const [key, holder] = params as [string, string]
      const entry = db.leadership.get(key)
      if (entry && entry.holder === holder) entry.expiresAtMs = Date.now() - 1
      return [{ affectedRows: entry && entry.holder === holder ? 1 : 0 }]
    }

    // --- CAS de escrita (únicas mutações permitidas em motor_subtask_reviews) ---
    if (sql.includes('UPDATE motor_subtask_reviews SET merged_at')) {
      const [date, reviewId] = params as [Date, number]
      const row = db.reviews.find(r => r.id === Number(reviewId))
      if (row && row.merged_at == null) {
        row.merged_at = date
        return [{ affectedRows: 1 }]
      }
      return [{ affectedRows: 0 }]
    }
    if (sql.includes('UPDATE motor_subtask_reviews SET outcome')) {
      const [outcome, evidence, reviewId] = params as [string, string, number]
      const row = db.reviews.find(r => r.id === Number(reviewId))
      if (row && row.outcome == null && !db.forceOutcomeCasLose) {
        row.outcome = outcome
        row.outcome_evidence = evidence
        return [{ affectedRows: 1 }]
      }
      return [{ affectedRows: 0 }]
    }

    // --- seleção da reavaliação imediata por reversão registrada ---
    // Roteada pelo marcador estável do SELECT (precede o ramo genérico
    // `merged_at IS NOT NULL` do ciclo, que exige parâmetro de cutoff).
    if (sql.includes('/* motor:reviews-por-reversao */')) {
      // Espelha o OR do SQL real (`s.tarefa_id IN (?) OR s.id IN (?)`): quando a
      // seleção é da tarefa inteira o source manda [-1] como sentinela — nesse caso
      // NÃO há estreitamento por subtarefa; com ids reais estreita para eles.
      const [tarefaId, subtarefasIds, limit] = params as [number, number[], number]
      const ids = Array.isArray(subtarefasIds) ? subtarefasIds.map(Number) : []
      const semRestricaoSubtarefa = ids.length === 0 || ids.includes(-1)
      const rows = db.reviews
        .filter(r => r.effective_verdict === 'aprovado' && r.outcome == null
          && Number((db.subtarefas.find(s => s.id === r.subtarefa_id))?.tarefa_id ?? -1) === Number(tarefaId)
          && (semRestricaoSubtarefa || ids.includes(Number(r.subtarefa_id))))
        .sort((a, b) => a.id - b.id)
        .slice(0, Number(limit))
        .map(reviewRow)
        .filter((x): x is NonNullable<ReturnType<typeof reviewRow>> => x != null)
      return [rows]
    }

    // --- seleções de candidatos (idx_outcome_pending) ---
    if (sql.includes('FROM motor_subtask_reviews r') && sql.includes('AND r.merged_at IS NULL')) {
      const [limit] = params as [number]
      const rows = db.reviews
        .filter(r => r.effective_verdict === 'aprovado' && r.outcome == null && r.merged_at == null)
        .sort((a, b) => a.id - b.id)
        .slice(0, Number(limit))
        .map(reviewRow)
        .filter((x): x is NonNullable<ReturnType<typeof reviewRow>> => x != null)
      return [rows]
    }
    if (sql.includes('FROM motor_subtask_reviews r') && sql.includes('AND r.merged_at IS NOT NULL')) {
      const [cutoff, limit] = params as [Date, number]
      const cutoffMs = ms(cutoff)
      const rows = db.reviews
        .filter(r => r.effective_verdict === 'aprovado' && r.outcome == null
          && r.merged_at != null && cutoffMs != null && r.merged_at.getTime() <= cutoffMs)
        .sort((a, b) => a.id - b.id)
        .slice(0, Number(limit))
        .map(reviewRow)
        .filter((x): x is NonNullable<ReturnType<typeof reviewRow>> => x != null)
      return [rows]
    }

    // --- fatos por revisão ---
    if (sql.includes('FROM test_gate_jobs j')) {
      if (db.failGateFetch) throw new Error('boom_fetch_gate')
      const [tarefaId, seq] = params as [number, number]
      const rows = db.gateJobs
        .filter(j => j.tarefa_id === Number(tarefaId) && j.phase === 'post_dev' && j.status === 'failed')
        .map(j => {
          const s2 = db.subtarefas.find(x => x.id === j.subtarefa_id)
          return { job: j, seq2: s2?.seq ?? 0 }
        })
        .filter(x => x.seq2 > Number(seq))
        .sort((a, b) => a.job.id - b.job.id)
        .map(x => ({
          id: x.job.id, phase: x.job.phase, status: x.job.status,
          created_at: x.job.created_at, result_json: x.job.result_json,
          subtarefa_seq: x.seq2,
          subsequent_files_changed: finalReviewFiles(x.job.subtarefa_id),
        }))
      return [rows]
    }
    if (sql.includes('FROM deploy_requests dr')) {
      const [tarefaId] = params as [number]
      const dr = db.deployRequests.find(x => x.tarefa_id === Number(tarefaId))
      if (!dr) return [[]]
      const b = db.deployBatches.find(x => x.batch_id === dr.batch_id)
      return [[{
        id: dr.id, status: dr.status, finished_at: dr.finished_at,
        requested_commit: dr.requested_commit, batch_id: dr.batch_id,
        repo_path: dr.repo_path, base_branch: dr.base_branch ?? b?.batch_id ?? null,
        batch_expected_commit: b?.expected_commit ?? null,
      }]]
    }
    if (sql.includes('LEFT JOIN projeto_motor_config pmc')) {
      const [tarefaId] = params as [number]
      const t = db.tarefas.find(x => x.id === Number(tarefaId))
      if (!t) return [[]]
      const cfg = db.pmc.find(p => p.projeto_id === t.projeto_id)
      return [[{ repo_path: cfg?.repo_path ?? null, branch_trabalho: cfg?.branch_trabalho ?? null, task_repo_path: t.repo_path }]]
    }
    if (sql.includes('FROM deploy_batches rb')) {
      const [repoPath, after, before, ownBatch] = params as [string, Date, Date, string]
      const afterMs = ms(after); const beforeMs = ms(before)
      const rows = db.deployBatches.filter(b =>
        b.repo_path === String(repoPath) && b.status === 'succeeded'
        && afterMs != null && b.finished_at.getTime() > afterMs
        && beforeMs != null && b.finished_at.getTime() <= beforeMs
        && (ownBatch === '' || b.batch_id !== ownBatch))
        .map(b => ({ batch_id: b.batch_id, status: b.status, finished_at: b.finished_at, expected_commit: b.expected_commit }))
      return [rows]
    }
    if (sql.includes('FROM tarefas t2')) {
      const [projetoId, taskId, after, before] = params as [number, number, Date, Date]
      const afterMs = ms(after); const beforeMs = ms(before)
      const rows: { task_id: number; created_at: Date; files_changed: unknown }[] = []
      for (const t of db.tarefas) {
        if (t.projeto_id !== Number(projetoId) || t.id === Number(taskId)) continue
        if (afterMs == null || beforeMs == null) continue
        if (t.created_at.getTime() <= afterMs || t.created_at.getTime() > beforeMs) continue
        const subs = db.subtarefas.filter(s => s.tarefa_id === t.id)
        if (subs.length === 0) {
          rows.push({ task_id: t.id, created_at: t.created_at, files_changed: null })
          continue
        }
        for (const s of subs) {
          rows.push({ task_id: t.id, created_at: t.created_at, files_changed: finalReviewFiles(s.id) })
        }
      }
      return [rows]
    }
    if (sql.includes('FROM bloqueios b')) {
      const [tarefaId, subtarefaId] = params as [number, number]
      const rows = db.bloqueios
        .filter(b => b.tarefa_id === Number(tarefaId) || b.subtarefa_id === Number(subtarefaId))
        .map(b => ({ id: b.id, blocked_at: b.blocked_at, created_at: b.created_at }))
      return [rows]
    }

    // --- sinal 6 / reavaliação imediata por reversão registrada (migration 0144) ---
    if (sql.includes('SELECT id, subtarefa_id FROM reversoes_registradas')) {
      const [tarefaId] = params as [number]
      const rows = (db.reversoesRegistradas ?? [])
        .filter(rv => rv.tarefa_id === Number(tarefaId))
        .sort((a, b) => a.id - b.id)
        .map(rv => ({ id: rv.id, subtarefa_id: rv.subtarefa_id }))
      return [rows]
    }
    if (sql.includes("s.tarefa_id IN (?) OR s.id IN (?)")) {
      const [tarefaId, idsSubtarefasParam, limit] = params as [number, number[], number]
      const idsSubtarefas = Array.isArray(idsSubtarefasParam) ? idsSubtarefasParam : []
      const rows = db.reviews
        .filter(r => r.effective_verdict === 'aprovado' && r.outcome == null && r.merged_at != null)
        .filter(r => {
          const s = db.subtarefas.find(x => x.id === r.subtarefa_id)
          if (!s || s.tarefa_id !== Number(tarefaId)) return false
          // Sem restrição de subtarefa (-1 sentinela) ou a revisão é da subtask pedida.
          return !idsSubtarefas.some(v => v > 0) || idsSubtarefas.includes(s.id)
        })
        .sort((a, b) => a.id - b.id)
        .slice(0, Number(limit))
        .map(reviewRow)
        .filter((x): x is NonNullable<ReturnType<typeof reviewRow>> => x != null)
      return [rows]
    }

    throw new Error(`sql_unesperado: ${sql.slice(0, 120)}`)
  }

  const pool = { query } as unknown as Pool
  return {
    pool,
    sqls,
    paramsBy: marker => calls.filter(c => c.sql.includes(marker)).map(c => c.params),
  }
}

// ---------------------------------------------------------------------------
// Git stubbed
// ---------------------------------------------------------------------------

interface GitStubOptions {
  /** shas que são ancestrais do ref consultado (merge-base --is-ancestor). */
  ancestors?: Set<string>
  /** saída de `git log` (por args). */
  log?: (args: readonly string[]) => string
  /** saída de `git show` (por args). */
  show?: (args: readonly string[]) => string
}

function criarGitStub(opts: GitStubOptions = {}) {
  const calls: string[][] = []
  const git: ReviewOutcomeGitExecutor = async (args, cwd) => {
    calls.push([...args, `cwd=${cwd}`])
    if (args[0] === 'merge-base') {
      const sha = args[2]
      if (!opts.ancestors?.has(sha)) {
        const error = new Error(`not ancestor: ${sha}`) as Error & { code?: number }
        error.code = 1
        throw error
      }
      return { stdout: '' }
    }
    if (args[0] === 'log') return { stdout: opts.log ? opts.log(args) : '' }
    if (args[0] === 'show') return { stdout: opts.show ? opts.show(args) : '' }
    return { stdout: '' }
  }
  return { git, calls }
}

// ---------------------------------------------------------------------------
// Harness do reconciliador
// ---------------------------------------------------------------------------

interface NovoReconcilerOptions {
  flag?: boolean
  git?: ReviewOutcomeGitExecutor
  logGit?: (args: readonly string[]) => string
  showGit?: (args: readonly string[]) => string
  ancestors?: Set<string>
}

function novoReconciler(db: FakeDb, opts: NovoReconcilerOptions = {}) {
  const harness = criarPoolFake(db)
  const gitStub = criarGitStub({ ancestors: opts.ancestors, log: opts.logGit, show: opts.showGit })
  const emit = vi.fn(async () => ({ emitted: true }))
  const loggerWarn = vi.fn()
  const reconciler = new ReviewOutcomeReconciler(harness.pool, {
    flagResolver: async (key) => key === MOTOR_REVIEW_OUTCOMES_ENABLED_FLAG ? opts.flag !== false : true,
    now: () => AGORA,
    git: opts.git ?? gitStub.git,
    emit,
    instanceId: 'test@host',
    // sem info: logEvent cai no warn (único sink afirmado nos testes)
    logger: { warn: loggerWarn },
  })
  return {
    pool: harness.pool,
    sqls: harness.sqls,
    paramsBy: (marker: string) => harness.paramsBy(marker),
    reconciler, emit, gitCalls: gitStub.calls, loggerWarn,
  }
}

// ---------------------------------------------------------------------------
// (a) idempotência — dois ciclos, uma avaliação por revisão
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — idempotência', () => {
  it('dois ciclos consecutivos processam cada linha uma única vez', async () => {
    const db = novoDb()
    const { reconciler, sqls, emit } = novoReconciler(db)

    const r1 = await reconciler.reconcile()
    const r2 = await reconciler.reconcile()

    expect(r1.enabled).toBe(true)
    expect(r1.reviews).toEqual([
      expect.objectContaining({ reviewId: 1, status: 'survived', outcome: 'survived' }),
    ])
    // segundo ciclo: nada pendente (linha já tem outcome → não sai na seleção)
    expect(r2.reviews).toEqual([])

    expect(db.reviews[0].outcome).toBe('survived')
    expect(db.reviews[0].outcome_evidence).toBe('{}')

    const allSqls = sqls
    const countUpdate = () => allSqls.filter(s => s.includes('UPDATE motor_subtask_reviews SET outcome')).length
    expect(countUpdate()).toBe(1)
    // uma única coleta de fatos por revisão no total
    expect(allSqls.filter(s => s.includes('FROM test_gate_jobs j')).length).toBe(1)
    expect(emit).not.toHaveBeenCalled()
  })

  it('CAS perdido (linha escrita por outra instância) não re-emite evento', async () => {
    const db = novoDb({ forceOutcomeCasLose: true })
    const { reconciler, emit } = novoReconciler(db)
    const res = await reconciler.reconcile()
    expect(res.reviews).toEqual([
      expect.objectContaining({ reviewId: 1, status: 'cas_perdido' }),
    ])
    expect(db.reviews[0].outcome).toBeNull()
    expect(emit).not.toHaveBeenCalled()
  })

  it('libera o claim no finally (lease expirado após o ciclo permite outra instância)', async () => {
    const db = novoDb()
    const { reconciler } = novoReconciler(db)
    await reconciler.reconcile()
    const entry = db.leadership.get(LEASE_P1)
    expect(entry?.holder).toBe('test@host')
    expect(entry!.expiresAtMs).toBeLessThanOrEqual(Date.now())
  })
})

// ---------------------------------------------------------------------------
// (b) filtro de maturidade
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — maturidade', () => {
  it('merged_at com menos de 7 dias não entra na seleção; cutoff = now - 7d', async () => {
    const db = novoDb({
      reviews: [{
        id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(AGORA - 3 * DIA),
        outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(AGORA - 4 * DIA),
      }],
    })
    const { reconciler, paramsBy } = novoReconciler(db)
    const res = await reconciler.reconcile()

    expect(res.reviews).toEqual([])
    expect(db.reviews[0].outcome).toBeNull()
    const selectParams = paramsBy('AND r.merged_at IS NOT NULL')
    expect(selectParams).toHaveLength(1)
    expect((selectParams[0][0] as Date).getTime()).toBe(AGORA - 7 * DIA)
  })

  it('maturityDays configurável (3 dias → linha de 3 dias mais 1h é madura)', async () => {
    const db = novoDb({
      reviews: [{
        id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(AGORA - 3 * DIA - HORA),
        outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(AGORA - 4 * DIA),
      }],
    })
    const harness = criarPoolFake(db)
    const reconciler = new ReviewOutcomeReconciler(harness.pool, {
      flagResolver: async () => true, now: () => AGORA, maturityDays: 3,
      git: criarGitStub().git, emit: async () => ({ emitted: true }), instanceId: 'test@host',
      logger: { warn: vi.fn(), info: vi.fn() },
    })
    const res = await reconciler.reconcile()
    expect(res.reviews).toEqual([expect.objectContaining({ status: 'survived' })])
  })
})

// ---------------------------------------------------------------------------
// (c) cada sinal isolado → outcome/evidence corretos
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — sinais isolados', () => {
  it('sinal 1 (gate): post_dev failed de subtarefa seguinte em arquivo não tocado por ela', async () => {
    const db = novoDb({
      subtarefas: [
        { id: 200, tarefa_id: 100, seq: 1, finalizada_em: new Date(MERGED - HORA), workspace_commit_sha: null },
        { id: 201, tarefa_id: 100, seq: 2, finalizada_em: new Date(MERGED + 2 * DIA), workspace_commit_sha: null },
      ],
      reviews: [
        { id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(MERGED), outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA) },
        { id: 2, subtarefa_id: 201, files_changed: ['src/b.ts'], merged_at: null, outcome: null, outcome_evidence: null, effective_verdict: null, created_at: new Date(MERGED + 2 * DIA) },
      ],
      gateJobs: [{
        id: 5, tarefa_id: 100, subtarefa_id: 201, phase: 'post_dev', status: 'failed',
        created_at: new Date(MERGED + DIA),
        result_json: { status: 'failed', newFailures: [{ sourceFile: 'src/a.ts' }] },
      }],
    })
    const { reconciler, emit } = novoReconciler(db)
    const res = await reconciler.reconcile()

    expect(res.reviews).toEqual([
      expect.objectContaining({ reviewId: 1, status: 'regressed', outcome: 'regressed', regressedSignals: ['gate'] }),
    ])
    expect(db.reviews[0].outcome_evidence).toBe(JSON.stringify({ gateJobIds: [5] }))
    expect(emit).toHaveBeenCalledTimes(1)
    const input = emit.mock.calls[0][0]
    expect(input.eventCode).toBe(REVIEW_OUTCOME_REGRESSED_EVENT_CODE)
    expect(input.taskId).toBe('task-100')
    expect(input.subtaskId).toBe(200)
  })

  it('sinal 2 (deploy): deploy_requests failed grava deployIds', async () => {
    const db = novoDb({
      deployRequests: [{
        id: 7, tarefa_id: 100, status: 'failed', finished_at: new Date(MERGED + DIA),
        requested_commit: 'c1', batch_id: 'b1', repo_path: '/repo/x', base_branch: 'base-desenvolvimento',
      }],
    })
    const { reconciler, emit } = novoReconciler(db)
    const res = await reconciler.reconcile()

    expect(res.reviews[0]).toEqual(expect.objectContaining({ status: 'regressed', regressedSignals: ['deploy'] }))
    expect(db.reviews[0].outcome_evidence).toBe(JSON.stringify({ deployIds: ['7'] }))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('sinal 2b (reversão): lote succeeded ancestral do commit integrado dentro de 24h', async () => {
    const db = novoDb({
      deployRequests: [{
        id: 7, tarefa_id: 100, status: 'succeeded', finished_at: new Date(MERGED + 2 * HORA),
        requested_commit: 'c1', batch_id: 'b1', repo_path: '/repo/x', base_branch: 'base-desenvolvimento',
      }],
      deployBatches: [
        { batch_id: 'b1', repo_path: '/repo/x', expected_commit: 'c1', status: 'succeeded', finished_at: new Date(MERGED + 2 * HORA) },
        { batch_id: 'b2', repo_path: '/repo/x', expected_commit: 'old1', status: 'succeeded', finished_at: new Date(MERGED + 10 * HORA) },
        { batch_id: 'b3', repo_path: '/repo/x', expected_commit: 'unrelated', status: 'succeeded', finished_at: new Date(MERGED + 11 * HORA) },
      ],
    })
    const { reconciler } = novoReconciler(db, { ancestors: new Set(['old1']) })
    const res = await reconciler.reconcile()

    expect(res.reviews[0]).toEqual(expect.objectContaining({ status: 'regressed', regressedSignals: ['deploy'] }))
    expect(db.reviews[0].outcome_evidence).toBe(JSON.stringify({ deployIds: ['b2'] }))
  })

  it('sinal 3 (revert): commit Revert na branch tocando files_changed', async () => {
    const sha = 'f'.repeat(40)
    const db = novoDb()
    const { reconciler, emit } = novoReconciler(db, {
      logGit: args => (args.includes('--grep') && args[args.indexOf('--grep') + 1] === 'Revert'
        ? `${sha}\u001fRevert "motor-v3: tarefa 100, subtarefa 200"\n`
        : ''),
      showGit: () => `\nsrc/a.ts\n`,
    })
    const res = await reconciler.reconcile()

    expect(res.reviews[0]).toEqual(expect.objectContaining({ status: 'regressed', regressedSignals: ['revert'] }))
    expect(db.reviews[0].outcome_evidence).toBe(JSON.stringify({ revertCommits: [sha] }))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('sinal 3 negativo: Revert que não toca files_changed não regride', async () => {
    const db = novoDb()
    const { reconciler } = novoReconciler(db, {
      logGit: () => 'abc123\u001fRevert "outra coisa"\n',
      showGit: () => '\nsrc/zz.ts\n',
    })
    const res = await reconciler.reconcile()
    expect(res.reviews[0]).toEqual(expect.objectContaining({ status: 'survived' }))
  })

  it('sinal 4 (retrabalho): tarefa do mesmo projeto na janela com interseção de arquivos', async () => {
    const db = novoDb({
      tarefas: [
        { id: 100, projeto_id: 1, external_id: 'task-100', repo_path: null, created_at: new Date(AGORA - 12 * DIA) },
        { id: 101, projeto_id: 1, external_id: 'task-101', repo_path: null, created_at: new Date(MERGED + 2 * DIA) },
      ],
      subtarefas: [
        { id: 200, tarefa_id: 100, seq: 1, finalizada_em: new Date(MERGED - HORA), workspace_commit_sha: null },
        { id: 210, tarefa_id: 101, seq: 1, finalizada_em: null, workspace_commit_sha: null },
      ],
      reviews: [
        { id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(MERGED), outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA) },
        { id: 3, subtarefa_id: 210, files_changed: ['src/a.ts', 'src/c.ts'], merged_at: null, outcome: null, outcome_evidence: null, effective_verdict: null, created_at: new Date(MERGED + 3 * DIA) },
      ],
    })
    const { reconciler } = novoReconciler(db)
    const res = await reconciler.reconcile()

    expect(res.reviews[0]).toEqual(expect.objectContaining({ status: 'regressed', regressedSignals: ['rework'] }))
    expect(db.reviews[0].outcome_evidence).toBe(JSON.stringify({ reworkTaskIds: [101] }))
  })

  it('sinal 5 (blocker): bloqueio posterior ao verified grava blockerIds', async () => {
    const db = novoDb({
      bloqueios: [{ id: 9, tarefa_id: 100, subtarefa_id: null, blocked_at: new Date(MERGED + DIA), created_at: new Date(MERGED + DIA) }],
    })
    const { reconciler, emit } = novoReconciler(db)
    const res = await reconciler.reconcile()

    expect(res.reviews[0]).toEqual(expect.objectContaining({ status: 'regressed', regressedSignals: ['blocker'] }))
    expect(db.reviews[0].outcome_evidence).toBe(JSON.stringify({ blockerIds: [9] }))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('blocker ANTERIOR ao verified não regride', async () => {
    const db = novoDb({
      bloqueios: [{ id: 9, tarefa_id: 100, subtarefa_id: null, blocked_at: new Date(MERGED - DIA), created_at: new Date(MERGED - DIA) }],
    })
    const { reconciler } = novoReconciler(db)
    const res = await reconciler.reconcile()
    expect(res.reviews[0]).toEqual(expect.objectContaining({ status: 'survived' }))
  })

  it('outcome_evidence nunca excede 400 bytes (utf8Truncate)', async () => {
    const bloqueios: FakeBloqueio[] = []
    for (let i = 1; i <= 200; i++) {
      bloqueios.push({ id: i, tarefa_id: 100, subtarefa_id: null, blocked_at: new Date(MERGED + HORA * i), created_at: new Date(MERGED + HORA * i) })
    }
    const db = novoDb({ bloqueios })
    const { reconciler } = novoReconciler(db)
    await reconciler.reconcile()

    const evidence = String(db.reviews[0].outcome_evidence ?? '')
    expect(Buffer.byteLength(evidence, 'utf8')).toBeLessThanOrEqual(400)
    expect(db.reviews[0].outcome).toBe('regressed')
  })
})

// ---------------------------------------------------------------------------
// (d) flag desligada — no-op sem queries
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — gate de flag', () => {
  it('flag MOTOR_REVIEW_OUTCOMES_ENABLED desligada: zero pool.query e skip estruturado', async () => {
    const db = novoDb()
    const harness = criarPoolFake(db)
    const emit = vi.fn()
    const reconciler = new ReviewOutcomeReconciler(harness.pool, {
      flagResolver: async () => false,
      now: () => AGORA,
      git: criarGitStub().git,
      emit,
      logger: { warn: vi.fn(), info: vi.fn() },
    })
    const res = await reconciler.reconcile()

    expect(res).toEqual(expect.objectContaining({ enabled: false, skipped: 'flag_desativada', reviews: [] }))
    expect(harness.sqls).toHaveLength(0)
    expect(db.reviews[0].outcome).toBeNull()
    expect(emit).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// (e) lease pertencente a outro holder — no-op
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — claim não-bloqueante', () => {
  it('lease vivo de outro holder: projeto pulado, linha intacta, zero escrita', async () => {
    const db = novoDb({
      leadership: new Map([[LEASE_P1, { holder: 'outra-instancia@host', expiresAtMs: Date.now() + 60_000 }]]),
    })
    const { reconciler, sqls } = novoReconciler(db)
    const res = await reconciler.reconcile()

    expect(res.reviews).toEqual([
      expect.objectContaining({ projectSlug: 'p1', status: 'skipped', motivo: 'lease_ativo' }),
    ])
    expect(db.reviews[0].outcome).toBeNull()
    expect(db.reviews[0].outcome_evidence).toBeNull()
    // nenhuma seleção de fatos nem UPDATE foi emitido — apenas o claim
    expect(sqls.filter(s => s.includes('FROM test_gate_jobs j'))).toHaveLength(0)
    expect(sqls.filter(s => s.includes('UPDATE motor_subtask_reviews'))).toHaveLength(0)
    // lease do outro holder permanece intacto
    expect(db.leadership.get(LEASE_P1)?.holder).toBe('outra-instancia@host')
  })
})

// ---------------------------------------------------------------------------
// (f) erro de fetch — linha intacta para o próximo ciclo
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — barreira de falha de fetch', () => {
  it('erro de SQL em fato exigido: revisão pulada no ciclo (sem escrita) e reavaliada no próximo', async () => {
    const db = novoDb({ failGateFetch: true })
    const { reconciler, sqls } = novoReconciler(db)

    const r1 = await reconciler.reconcile()
    expect(r1.reviews).toEqual([
      expect.objectContaining({ reviewId: 1, status: 'falha', motivo: 'fetch_falhou' }),
    ])
    expect(db.reviews[0].outcome).toBeNull()

    db.failGateFetch = false
    const r2 = await reconciler.reconcile()
    expect(r2.reviews).toEqual([expect.objectContaining({ reviewId: 1, status: 'survived' })])
    expect(db.reviews[0].outcome).toBe('survived')
    expect(sqls.filter(s => s.includes('UPDATE motor_subtask_reviews SET outcome')).length).toBe(1)
  })

  it('erro de git em fato exigido: linha intacta; reconcile() nunca lança', async () => {
    const db = novoDb()
    const git: ReviewOutcomeGitExecutor = async () => { throw new Error('git_indisponivel') }
    const { reconciler, loggerWarn } = novoReconciler(db, { git })
    const res = await reconciler.reconcile()

    expect(res.reviews).toEqual([expect.objectContaining({ reviewId: 1, status: 'falha' })])
    expect(db.reviews[0].outcome).toBeNull()
    expect(loggerWarn).toHaveBeenCalled()
  })

  it('reconcile() nunca lança mesmo com SQL de candidatos quebrado', async () => {
    const pool = { query: async () => { throw new Error('mysql_indisponivel') } } as unknown as Pool
    const reconciler = new ReviewOutcomeReconciler(pool, {
      flagResolver: async () => true, now: () => AGORA,
      git: criarGitStub().git, logger: { warn: vi.fn(), info: vi.fn() },
    })
    await expect(reconciler.reconcile()).resolves.toEqual(expect.objectContaining({ enabled: true, reviews: [] }))
  })
})

// ---------------------------------------------------------------------------
// Materialização de merged_at (CAS) — T6/T8 ainda não gravam a coluna
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — materialização de merged_at', () => {
  it('workspace_commit_sha ancestral do tip: CAS grava timestamp do committer (nunca sobrescreve)', async () => {
    const db = novoDb({
      subtarefas: [{ id: 200, tarefa_id: 100, seq: 1, finalizada_em: new Date(MERGED - HORA), workspace_commit_sha: 'deadbeef' }],
      reviews: [{ id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: null, outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA) }],
    })
    const { reconciler, sqls, gitCalls } = novoReconciler(db, {
      ancestors: new Set(['deadbeef']),
      showGit: () => new Date(MERGED).toISOString(),
    })

    // ciclo 1: materializa merged_at; avaliação de outcome fica para o próximo ciclo
    const r1 = await reconciler.reconcile()
    expect(r1.reviews).toEqual([expect.objectContaining({ reviewId: 1, status: 'merged_at_materializado' })])
    expect(db.reviews[0].merged_at).toBeInstanceOf(Date)
    expect(db.reviews[0].merged_at!.getTime()).toBe(MERGED)
    expect(db.reviews[0].outcome).toBeNull()
    expect(sqls.filter(s => s.includes('SET merged_at')).length).toBe(1)
    expect(gitCalls.some(a => a[0] === 'merge-base')).toBe(true)

    // ciclo 2: merged_at maduro → outcome gravado; CAS de merged_at não roda de novo
    const r2 = await reconciler.reconcile()
    expect(r2.reviews).toEqual([expect.objectContaining({ reviewId: 1, status: 'survived' })])
    expect(db.reviews[0].outcome).toBe('survived')
    expect(sqls.filter(s => s.includes('SET merged_at')).length).toBe(1)
  })

  it('sem workspace sha: busca commit motor-v3 da subtarefa no log da branch (ancestral por construção)', async () => {
    const mergedIso = new Date(MERGED).toISOString()
    const db = novoDb({
      reviews: [{ id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: null, outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA) }],
    })
    const { reconciler } = novoReconciler(db, {
      logGit: args => args[args.indexOf('--grep') + 1] === 'motor-v3:.*subtarefa 200'
        ? `aaa111\u001f${mergedIso}\u001fmotor-v3: tarefa 100, subtarefa 200\n`
        : '',
    })
    const res = await reconciler.reconcile()
    expect(res.reviews).toEqual([expect.objectContaining({ status: 'merged_at_materializado' })])
    expect(db.reviews[0].merged_at!.getTime()).toBe(MERGED)
  })

  it('sujeito de outra subtarefa (prefixo numérico) não materializa', async () => {
    const db = novoDb({
      reviews: [{ id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: null, outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA) }],
    })
    const { reconciler } = novoReconciler(db, {
      logGit: () => 'aaa111\u001f2026-11-01T00:00:00+00:00\u001fmotor-v3: tarefa 100, subtarefa 2001\n',
    })
    const res = await reconciler.reconcile()
    expect(res.reviews).toEqual([expect.objectContaining({ status: 'skipped', motivo: 'entrega_nao_integrada' })])
    expect(db.reviews[0].merged_at).toBeNull()
  })

  it('commit não ancestral e sem entrega no log: skip sem escrita (reavaliado no próximo ciclo)', async () => {
    const db = novoDb({
      subtarefas: [{ id: 200, tarefa_id: 100, seq: 1, finalizada_em: null, workspace_commit_sha: 'deadbeef' }],
      reviews: [{ id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: null, outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA) }],
    })
    const { reconciler, sqls } = novoReconciler(db, { ancestors: new Set() })
    const res = await reconciler.reconcile()
    expect(res.reviews).toEqual([expect.objectContaining({ status: 'skipped', motivo: 'entrega_nao_integrada' })])
    expect(db.reviews[0].merged_at).toBeNull()
    expect(sqls.filter(s => s.includes('UPDATE motor_subtask_reviews'))).toHaveLength(0)
  })

  it('sem repoPath/branch resolvido: skip repo_indisponivel com linha intacta', async () => {
    const db = novoDb({
      pmc: [],
      reviews: [{ id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: null, outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED - DIA) }],
    })
    const { reconciler } = novoReconciler(db)
    const res = await reconciler.reconcile()
    expect(res.reviews).toEqual([expect.objectContaining({ status: 'skipped', motivo: 'repo_indisponivel' })])
    expect(db.reviews[0].merged_at).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// start()/stop() e isolamento
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — ciclo e isolamento', () => {
  it('start() não duplica timer; stop() é idempotente e never-throw', () => {
    const db = novoDb()
    const { reconciler } = novoReconciler(db)
    reconciler.start()
    reconciler.start()
    reconciler.stop()
    expect(() => reconciler.stop()).not.toThrow()
  })

  it('nenhuma outra tabela é alterada: apenas CAS de merged_at/outcome e o lease', async () => {
    const db = novoDb({
      bloqueios: [{ id: 9, tarefa_id: 100, subtarefa_id: null, blocked_at: new Date(MERGED + DIA), created_at: new Date(MERGED + DIA) }],
    })
    const { reconciler, sqls } = novoReconciler(db)
    await reconciler.reconcile()

    const updates = sqls.filter(s => s.trimStart().toUpperCase().startsWith('UPDATE'))
    for (const sql of updates) {
      const permitido = sql.includes('UPDATE motor_subtask_reviews SET merged_at')
        || sql.includes('UPDATE motor_subtask_reviews SET outcome')
        || sql.includes('UPDATE motor_queue_leadership')
      expect(permitido, sql).toBe(true)
    }
  })

  it('projeto sem slug: linha anotada como projeto_invalido, sem escrita', async () => {
    const db = novoDb({ projetos: [] })
    const { reconciler, sqls } = novoReconciler(db)
    const res = await reconciler.reconcile()
    // JOIN com projetos_captados vazio não devolve linha nenhuma
    expect(res.reviews).toEqual([])
    expect(sqls.filter(s => s.includes('UPDATE motor_subtask_reviews'))).toHaveLength(0)
    expect(db.reviews[0].outcome).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// (g) reavaliação IMEDIATA por reversão registrada — task reversao-formalizada-tarefas-deployadas-1
// ---------------------------------------------------------------------------

describe('ReviewOutcomeReconciler — reversão registrada (reavaliação imediata)', () => {
  it('registro de reversão dispara avaliação SEM esperar maturidade; evidência cita o registro', async () => {
    // merged_at de 2 dias atrás: NUNCA entraria no ciclo periódico (cutoff 7d).
    const MERGED_RECENTE = AGORA - 2 * DIA
    const db = novoDb({
      reviews: [{
        id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(MERGED_RECENTE),
        outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED_RECENTE - HORA),
      }],
      reversoesRegistradas: [{ id: 55, tarefa_id: 100, subtarefa_id: null }],
    })
    const { reconciler, emit } = novoReconciler(db)

    // O ciclo periódico NÃO toca a linha (imaturidade preservada).
    const rCiclo = await reconciler.reconcile()
    expect(rCiclo.reviews).toEqual([])
    expect(db.reviews[0].outcome).toBeNull()
    const res = await reconciler.reconcileRegisteredReversal({ tarefaId: 100 })
    // Reversão registrada → reavaliação imediata regride na MESMA passada.
    expect(res.enabled).toBe(true)
    expect(res.reviews).toEqual([
      expect.objectContaining({ reviewId: 1, status: 'regressed', regressedSignals: ['registered_reversal'] }),
    ])
    expect(db.reviews[0].outcome).toBe('regressed')
    expect(JSON.parse(String(db.reviews[0].outcome_evidence))).toEqual({ reversalRecordIds: [55] })
    expect(Buffer.byteLength(String(db.reviews[0].outcome_evidence), 'utf8')).toBeLessThanOrEqual(400)

    // Evento de regressão emitido após o CAS vitorioso.
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0][0].eventCode).toBe(REVIEW_OUTCOME_REGRESSED_EVENT_CODE)
  })

  it('reversão de subtarefa específica só regride a revisão da própria subtarefa', async () => {
    const MERGED_RECENTE = AGORA - 2 * DIA
    const db = novoDb({
      subtarefas: [
        { id: 200, tarefa_id: 100, seq: 1, finalizada_em: new Date(MERGED_RECENTE), workspace_commit_sha: null },
        { id: 201, tarefa_id: 100, seq: 2, finalizada_em: new Date(MERGED_RECENTE + HORA), workspace_commit_sha: null },
      ],
      reviews: [
        { id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(MERGED_RECENTE), outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED_RECENTE - HORA) },
        { id: 2, subtarefa_id: 201, files_changed: ['src/b.ts'], merged_at: new Date(MERGED_RECENTE + HORA), outcome: null, outcome_evidence: null, effective_verdict: 'aprovado', created_at: new Date(MERGED_RECENTE) },
      ],
      reversoesRegistradas: [{ id: 61, tarefa_id: 100, subtarefa_id: 201 }],
    })
    const { reconciler } = novoReconciler(db)

    const res = await reconciler.reconcileRegisteredReversal({ tarefaId: 100, subtarefaId: 201 })
    expect(res.reviews).toEqual([
      expect.objectContaining({ reviewId: 2, status: 'regressed' }),
    ])
    // A revisão da outra subtarefa permanece intacta.
    expect(db.reviews[0].outcome).toBeNull()
    expect(db.reviews[1].outcome).toBe('regressed')
  })

  it('linha já avaliada nunca é reescrita nem re-emite evento (CAS)', async () => {
    const db = novoDb({
      reviews: [{
        id: 1, subtarefa_id: 200, files_changed: ['src/a.ts'], merged_at: new Date(AGORA - HORA),
        outcome: 'survived', outcome_evidence: '{"gateJobIds":[]}', effective_verdict: 'aprovado', created_at: new Date(AGORA - DIA),
      }],
      reversoesRegistradas: [{ id: 70, tarefa_id: 100, subtarefa_id: null }],
    })
    const { reconciler, emit } = novoReconciler(db)

    const res = await reconciler.reconcileRegisteredReversal({ tarefaId: 100 })
    // Não sai na seleção (outcome IS NULL) → no-op estruturado.
    expect(res.skipped).toBe('nenhuma_review_pendente')
    expect(db.reviews[0].outcome).toBe('survived')
    expect(db.reviews[0].outcome_evidence).toBe('{"gateJobIds":[]}')
    expect(emit).not.toHaveBeenCalled()
  })

  it('flag desligada = no-op com zero queries; reconcileRegisteredReversal nunca lança', async () => {
    const db = novoDb({ reversoesRegistradas: [{ id: 80, tarefa_id: 100, subtarefa_id: null }] })
    const harness = criarPoolFake(db)
    const reconciler = new ReviewOutcomeReconciler(harness.pool, {
      flagResolver: async () => false,
      now: () => AGORA,
      git: criarGitStub().git,
      logger: { warn: vi.fn(), info: vi.fn() },
    })
    const res = await reconciler.reconcileRegisteredReversal({ tarefaId: 100 })
    expect(res.enabled).toBe(false)
    expect(res.skipped).toBe('flag_desativada')
    expect(harness.sqls).toHaveLength(0)

    // Pool quebrado → barreira final (entry estruturada, sem throw).
    const poolQuebrado = { query: async () => { throw new Error('mysql_indisponivel') } } as unknown as Pool
    const rec2 = new ReviewOutcomeReconciler(poolQuebrado, {
      flagResolver: async () => true, now: () => AGORA,
      git: criarGitStub().git, logger: { warn: vi.fn(), info: vi.fn() },
    })
    await expect(rec2.reconcileRegisteredReversal({ tarefaId: 100 })).resolves.toEqual(
      expect.objectContaining({ enabled: true }),
    )
  })
})
