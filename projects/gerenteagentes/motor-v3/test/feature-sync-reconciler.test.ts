/**
 * GF9 — `FeatureSyncReconciler` (reconciliador de boot/ciclo da varredura).
 *
 * Pool fake nos SQL canônicos no padrão `feature-provision.test.ts` + spy
 * `runSweep`. Cobre: gate de flag (zero SELECT/lease/git), candidatos com
 * config, skip `sem_config`, claim não-bloqueante (ocupado → skip), liberação
 * em finally (inclusive em throw), reclassificação `lease_indisponivel` →
 * `skipped_active_sweep`, isolamento por projeto, barreira de erro do
 * `reconcile()` e idempotência de `start()`/`stop()`.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §3 D12 item 4, §9 GF9.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  FeatureSyncReconciler,
  featureSyncReconcilerResourceKey,
  type FeatureSyncReconcilerConfig,
} from '../src/features/feature-sync-reconciler.js'
import type {
  FeatureSyncConflictAlert,
  FeatureSyncSweepInput,
  FeatureSyncSweepResult,
  FeatureSyncSyncedRecord,
} from '../src/features/feature-sync-exec.js'

interface CandidateRowFixture {
  project_slug: string | null
  repo_path: string | null
  repo_path_host: string | null
  project_layout: string | null
}

interface FakeDbOptions {
  /** Rows do SELECT de candidatos (GF9). */
  candidates?: CandidateRowFixture[]
  /** flag lida pelo createGovernanceFlagResolver (null = sem linha). */
  flag?: string | null
  /** holder inicial por chave de lease (simula claim vivo de outra instância). */
  holders?: Record<string, string>
  /** Lança erro em queries cujo SQL contenha o padrão (simula SQL/infra quebrado). */
  failOn?: string
  /** Lança erro na liberação do claim. */
  releaseFails?: boolean
}

/** Pool fake que interpreta os SQL canônicos de flag/claim/candidatos do GF9. */
function createFakeDb(options: FakeDbOptions = {}) {
  const holders: Record<string, string> = { ...(options.holders ?? {}) }
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const seq: string[] = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    calls.push({ sql: s, params })
    if (options.failOn && s.includes(options.failOn)) {
      throw new Error(`sql_injetado_falhou: ${s.slice(0, 60)}`)
    }
    if (s.startsWith('SELECT valor FROM motor_configuracoes')) {
      seq.push('flag')
      return [options.flag == null ? [] : [{ valor: options.flag }], []]
    }
    if (s.startsWith('SELECT f.project_slug') && s.includes('FROM funcionalidades')) {
      seq.push('candidates')
      return [options.candidates ?? [], []]
    }
    if (s.startsWith('INSERT INTO motor_queue_leadership')) {
      seq.push('claim-acquire')
      const key = String(params[0]); const holder = String(params[1])
      if (!holders[key] || holders[key] === holder) holders[key] = holder
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const holder = holders[String(params[0])]
      return [holder ? [{ holder_id: holder }] : [], []]
    }
    if (s.startsWith('UPDATE motor_queue_leadership')) {
      seq.push('claim-release')
      if (options.releaseFails) throw new Error('release_sql_quebrado')
      const key = String(params[0]); const holder = String(params[1])
      if (holders[key] === holder) delete holders[key]
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL inesperado no mock: ${s.slice(0, 80)}`)
  })
  return { query, calls, seq, holders, pool: { query } as unknown as Pool }
}

function candidate(overrides: Partial<CandidateRowFixture> = {}): CandidateRowFixture {
  return {
    project_slug: 'meu-projeto',
    repo_path: '/home/alexandre/codigofonte/biblioteca-global',
    repo_path_host: '/run/media/alexandre/12T/codigofonte/biblioteca-global',
    project_layout: 'monorepo',
    ...overrides,
  }
}

function syncedRecord(overrides: Partial<FeatureSyncSyncedRecord> = {}): FeatureSyncSyncedRecord {
  return {
    funcionalidadeId: 7, slug: 'login-sso', branch: 'feat/login-sso',
    baseSha: 'abc1234', featShaAnterior: 'def5678', mergeSha: '999aaab', reconciled: false,
    ...overrides,
  }
}

function conflictAlert(overrides: Partial<FeatureSyncConflictAlert> = {}): FeatureSyncConflictAlert {
  return {
    funcionalidadeId: 8, slug: 'relatorios', projectSlug: 'meu-projeto',
    branch: 'feat/relatorios', arquivos: ['src/a.ts'], baseSha: 'abc1234', featSha: 'def5678',
    ...overrides,
  }
}

function sweepResult(overrides: Partial<FeatureSyncSweepResult> = {}): FeatureSyncSweepResult {
  return {
    enabled: true, baseHeads: { 'base-desenvolvimento': 'abc1234' },
    planned: 0, synced: [], conflicts: [], failures: [],
    startedAt: 1, finishedAt: 2,
    ...overrides,
  } as FeatureSyncSweepResult
}

const flagOn = async () => true
const flagOff = async () => false

function makeReconciler(
  pool: Pool,
  config: Partial<FeatureSyncReconcilerConfig> = {},
) {
  return new FeatureSyncReconciler(pool, {
    flagResolver: flagOn,
    instanceId: 'test@host',
    ...config,
  } as FeatureSyncReconcilerConfig)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('FeatureSyncReconciler — gate de flag (GF9)', () => {
  it('flag desligada via resolver injetado: zero pool.query, zero runSweep, zero lease; skip estruturado', async () => {
    const db = createFakeDb({ candidates: [candidate()] })
    const runSweep = vi.fn()
    const reconciler = makeReconciler(db.pool, { flagResolver: flagOff, runSweep })

    const result = await reconciler.reconcile()

    expect(result.enabled).toBe(false)
    expect(result).toMatchObject({ skipped: 'flag_desativada', projects: [] })
    expect(db.query).not.toHaveBeenCalled()
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('flag ausente no banco (resolver default): só o SELECT de flag roda; zero candidatos/lease/git', async () => {
    const db = createFakeDb({ flag: null, candidates: [candidate()] })
    const runSweep = vi.fn()
    const reconciler = new FeatureSyncReconciler(db.pool, { runSweep, instanceId: 'test@host' })

    const result = await reconciler.reconcile()

    expect(result).toMatchObject({ enabled: false, skipped: 'flag_desativada', projects: [] })
    expect(db.seq).toEqual(['flag'])
    expect(db.calls.every(c => c.sql.startsWith('SELECT valor FROM motor_configuracoes'))).toBe(true)
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('flag desligada com valor "0" no banco: mesmo contrato de desligada', async () => {
    const db = createFakeDb({ flag: '0' })
    const reconciler = new FeatureSyncReconciler(db.pool, { instanceId: 'test@host' })
    const result = await reconciler.reconcile()
    expect(result).toMatchObject({ enabled: false, skipped: 'flag_desativada' })
    expect(db.seq).toEqual(['flag'])
  })
})

describe('FeatureSyncReconciler — candidatos e claim (GF9)', () => {
  it('sem funcionalidades em_andamento: nenhum sweep, nenhum lease, projects vazio', async () => {
    const db = createFakeDb({ candidates: [] })
    const runSweep = vi.fn()
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result).toMatchObject({ enabled: true, projects: [] })
    expect(db.seq).toEqual(['candidates'])
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('candidato sem projeto_motor_config (repo_path null): skip estruturado sem_config, sem lease e sem sweep', async () => {
    const db = createFakeDb({ candidates: [candidate({ repo_path: null, repo_path_host: null, project_layout: null })] })
    const runSweep = vi.fn()
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects).toEqual([{ projectSlug: 'meu-projeto', status: 'skipped', reason: 'sem_config' }])
    expect(runSweep).not.toHaveBeenCalled()
    expect(db.seq).toEqual(['candidates']) // nenhum acquire/release de lease
  })

  it('claim ocupado por outra instância: skip lease_ativo do projeto, runSweep não é chamado', async () => {
    const key = featureSyncReconcilerResourceKey('meu-projeto')
    const db = createFakeDb({ candidates: [candidate()], holders: { [key]: 'outra@host' } })
    const runSweep = vi.fn()
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects).toEqual([{ projectSlug: 'meu-projeto', status: 'skipped', reason: 'lease_ativo' }])
    expect(runSweep).not.toHaveBeenCalled()
    // aquisição NÃO-bloqueante: uma única tentativa, sem retry, sem release alheio
    expect(db.seq.filter(s => s === 'claim-acquire')).toHaveLength(1)
    expect(db.seq).not.toContain('claim-release')
    expect(db.holders[key]).toBe('outra@host')
  })

  it('fluxo feliz: claim → sweep com config do projeto → release; entrada swept com contagens', async () => {
    const db = createFakeDb({ candidates: [candidate()] })
    const sweepCalls: Array<{ input: FeatureSyncSweepInput; deps: { leaseWaitTimeoutMs?: number; instanceId?: string } }> = []
    const runSweep = vi.fn(async (
      _pool: Pool, input: FeatureSyncSweepInput,
      deps: { leaseWaitTimeoutMs?: number; instanceId?: string },
    ): Promise<FeatureSyncSweepResult> => {
      sweepCalls.push({ input, deps })
      return sweepResult({ planned: 3, synced: [syncedRecord(), syncedRecord({ funcionalidadeId: 9 })], conflicts: [conflictAlert()] })
    })
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(sweepCalls).toHaveLength(1)
    expect(sweepCalls[0].input).toMatchObject({
      projectSlug: 'meu-projeto',
      repoPath: '/home/alexandre/codigofonte/biblioteca-global',
      repoPathHost: '/run/media/alexandre/12T/codigofonte/biblioteca-global',
      projectLayout: 'monorepo',
    })
    // leaseWaitTimeoutMs default de 60_000 (cobre leases órfãos de crash no boot)
    expect(sweepCalls[0].deps.leaseWaitTimeoutMs).toBe(60_000)
    expect(sweepCalls[0].deps.instanceId).toBe('test@host')
    expect(result.projects).toEqual([{
      projectSlug: 'meu-projeto', status: 'swept', planned: 3, synced: 2, conflicts: 1,
    }])
    expect(db.seq).toEqual(['candidates', 'claim-acquire', 'claim-release'])
    expect(db.holders[featureSyncReconcilerResourceKey('meu-projeto')]).toBeUndefined()
  })

  it('layout standalone propagado; sem projeto_layout = monorepo (default do padrão GF8)', async () => {
    const db = createFakeDb({
      candidates: [
        candidate({ project_slug: 'standalone-proj', project_layout: 'standalone' }),
        candidate({ project_slug: 'sem-layout', project_layout: null }),
      ],
    })
    const seen: Array<[string, unknown]> = []
    const runSweep = vi.fn(async (_pool: Pool, input: FeatureSyncSweepInput) => {
      seen.push([input.projectSlug, input.projectLayout])
      return sweepResult()
    })
    const reconciler = makeReconciler(db.pool, { runSweep })

    await reconciler.reconcile()

    expect(seen).toEqual([
      ['standalone-proj', 'standalone'],
      ['sem-layout', 'monorepo'],
    ])
  })

  it('claim liberado no finally mesmo quando o sweep lança', async () => {
    const db = createFakeDb({ candidates: [candidate()] })
    const runSweep = vi.fn(async () => { throw new Error('repo_inacessivel: /caminho/morto') })
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects).toEqual([{
      projectSlug: 'meu-projeto', status: 'failed', reason: 'repo_inacessivel: /caminho/morto',
    }])
    expect(db.seq).toEqual(['candidates', 'claim-acquire', 'claim-release'])
    expect(db.holders[featureSyncReconcilerResourceKey('meu-projeto')]).toBeUndefined()
  })

  it('erro na liberação do claim não vira falha do projeto nem propaga', async () => {
    const db = createFakeDb({ candidates: [candidate()], releaseFails: true })
    const runSweep = vi.fn(async () => sweepResult({ planned: 1, synced: [syncedRecord()] }))
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects).toEqual([{ projectSlug: 'meu-projeto', status: 'swept', planned: 1, synced: 1, conflicts: 0 }])
  })
})

describe('FeatureSyncReconciler — reclassificação e isolamento (GF9)', () => {
  it('failures lease_indisponivel do executor viram skipped_active_sweep, não falha de ciclo', async () => {
    const db = createFakeDb({ candidates: [candidate()] })
    const runSweep = vi.fn(async () => sweepResult({
      planned: 2,
      failures: [
        { funcionalidadeId: 11, slug: 'login-sso', erro: 'lease_indisponivel: lease de integração ocupado (project:meu-projeto:integration:login-sso) após 60000ms de espera' },
        { funcionalidadeId: 12, slug: 'relatorios', erro: 'lease_indisponivel: lease de integração ocupado (project:meu-projeto:integration:relatorios) após 60000ms de espera' },
      ],
    }))
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects).toEqual([
      { projectSlug: 'meu-projeto', status: 'skipped', reason: 'skipped_active_sweep', planned: 2 },
    ])
    // claim do reconciliador foi liberado normalmente (skip não é erro de ciclo)
    expect(db.seq).toEqual(['candidates', 'claim-acquire', 'claim-release'])
  })

  it('mistura lease_indisponivel + falha real: swept com apenas as falhas reais; bloqueados reclassificados fora de failures', async () => {
    const db = createFakeDb({ candidates: [candidate()] })
    const runSweep = vi.fn(async () => sweepResult({
      planned: 3,
      synced: [syncedRecord()],
      failures: [
        { funcionalidadeId: 11, slug: 'a', erro: 'lease_indisponivel: ocupado' },
        { funcionalidadeId: 12, slug: 'b', erro: 'feat_inexistente: feat/b não resolve' },
      ],
    }))
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects).toEqual([{
      projectSlug: 'meu-projeto', status: 'swept', planned: 3, synced: 1, conflicts: 0,
      failures: [{ funcionalidadeId: 12, slug: 'b', erro: 'feat_inexistente: feat/b não resolve' }],
    }])
  })

  it('throw em um projeto não impede os demais (isolamento por projeto)', async () => {
    const db = createFakeDb({
      candidates: [
        candidate({ project_slug: 'proj-quebra', repo_path: '/morto' }),
        candidate({ project_slug: 'proj-ok' }),
      ],
    })
    const runSweep = vi.fn(async (_pool: Pool, input: FeatureSyncSweepInput) => {
      if (input.projectSlug === 'proj-quebra') throw new Error('resolveAccessibleRepo: repo inacessível')
      return sweepResult({ planned: 1, synced: [syncedRecord()] })
    })
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.enabled).toBe(true)
    expect(result.projects).toHaveLength(2)
    expect(result.projects[0]).toMatchObject({ projectSlug: 'proj-quebra', status: 'failed' })
    expect(result.projects[1]).toMatchObject({ projectSlug: 'proj-ok', status: 'swept', synced: 1 })
    // ambos os claims liberados
    expect(db.seq.filter(s => s === 'claim-release')).toHaveLength(2)
  })

  it('reconcile() nunca lança: pool.query quebrado no SELECT de candidatos retorna ciclo sem projects', async () => {
    const db = createFakeDb({ failOn: 'SELECT f.project_slug' })
    const runSweep = vi.fn()
    const reconciler = makeReconciler(db.pool, { runSweep })

    await expect(reconciler.reconcile()).resolves.toMatchObject({ enabled: true, projects: [] })
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('reconcile() nunca lança: SQL de claim quebrado vira failed estruturado do projeto, ciclo continua', async () => {
    const db = createFakeDb({ candidates: [candidate()], failOn: 'INSERT INTO motor_queue_leadership' })
    const runSweep = vi.fn()
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects[0]).toMatchObject({ projectSlug: 'meu-projeto', status: 'failed' })
    expect(String(result.projects[0].reason)).toContain('claim_falhou')
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('flag virou desligada entre o gate e o executor: entrada skipped flag_desativada', async () => {
    const db = createFakeDb({ candidates: [candidate()] })
    const runSweep = vi.fn(async () => ({
      enabled: false, skipped: 'flag_desativada', planned: 0, synced: [], conflicts: [], failures: [],
    }) as FeatureSyncSweepResult)
    const reconciler = makeReconciler(db.pool, { runSweep })

    const result = await reconciler.reconcile()

    expect(result.projects).toEqual([{ projectSlug: 'meu-projeto', status: 'skipped', reason: 'flag_desativada' }])
  })

  it('ciclo em andamento não se sobrepõe na mesma instância (guarda inFlight)', async () => {
    const db = createFakeDb({ candidates: [candidate()] })
    const gate = { release: null as (() => void) | null }
    const runSweep = vi.fn(() => new Promise<FeatureSyncSweepResult>(resolve => {
      gate.release = () => resolve(sweepResult())
    }))
    const infos: string[] = []
    const reconciler = makeReconciler(db.pool, {
      runSweep,
      logger: { info: m => infos.push(m), warn: () => undefined },
    })

    const first = reconciler.reconcile()
    const second = await reconciler.reconcile()

    expect(second.projects).toEqual([])
    expect(infos.some(line => line.includes('ciclo_em_andamento'))).toBe(true)
    // dá tempo de o primeiro ciclo chegar ao sweep antes das afirmações
    await new Promise(resolve => setImmediate(resolve))
    expect(runSweep).toHaveBeenCalledTimes(1)
    gate.release?.()
    await expect(first).resolves.toMatchObject({ enabled: true })
  })
})

describe('FeatureSyncReconciler — start/stop (GF9)', () => {
  it('start() não duplica timer; dispara reconcile no intervalo; stop() limpa; restart retoma', async () => {
    vi.useFakeTimers()
    const db = createFakeDb()
    const reconciler = makeReconciler(db.pool)
    const reconcileSpy = vi.spyOn(reconciler, 'reconcile').mockResolvedValue({
      enabled: true, projects: [], startedAt: 1, finishedAt: 1,
    })

    reconciler.start()
    reconciler.start()
    reconciler.start()
    vi.advanceTimersByTime(300_000)
    expect(reconcileSpy).toHaveBeenCalledTimes(1) // um timer único, default 300_000ms

    vi.advanceTimersByTime(300_000)
    expect(reconcileSpy).toHaveBeenCalledTimes(2)

    reconciler.stop()
    reconciler.stop()
    vi.advanceTimersByTime(1_200_000)
    expect(reconcileSpy).toHaveBeenCalledTimes(2) // timer limpo, nada dispara

    reconciler.start()
    vi.advanceTimersByTime(60_000)
    expect(reconcileSpy).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(240_000)
    expect(reconcileSpy).toHaveBeenCalledTimes(3)
    reconciler.stop()
  })

  it('intervalMs configurável', async () => {
    vi.useFakeTimers()
    const db = createFakeDb()
    const reconciler = makeReconciler(db.pool, { intervalMs: 5_000 })
    const reconcileSpy = vi.spyOn(reconciler, 'reconcile').mockResolvedValue({
      enabled: true, projects: [], startedAt: 1, finishedAt: 1,
    })

    reconciler.start()
    vi.advanceTimersByTime(5_000)
    expect(reconcileSpy).toHaveBeenCalledTimes(1)
    reconciler.stop()
    vi.advanceTimersByTime(60_000)
    expect(reconcileSpy).toHaveBeenCalledTimes(1)
  })

  it('tick periódico com pool quebrado: barreira interna segura o loop (sem rejeição não tratada)', async () => {
    vi.useFakeTimers()
    const db = createFakeDb({ failOn: 'SELECT f.project_slug' })
    const reconciler = makeReconciler(db.pool, { intervalMs: 1_000 })

    reconciler.start()
    await vi.advanceTimersByTimeAsync(2_500) // dois ticks disparados, ambos com SQL quebrado
    reconciler.stop()
    await vi.advanceTimersByTimeAsync(10_000)

    const candidateCalls = db.calls.filter(c => c.sql.startsWith('SELECT f.project_slug')).length
    expect(candidateCalls).toBe(2) // o ciclo sobrevive ao erro e para após stop()
  })
})
