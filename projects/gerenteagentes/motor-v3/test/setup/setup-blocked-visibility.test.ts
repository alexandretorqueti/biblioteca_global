// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { SetupCompletionSweeper } from '../../src/setup/SetupCompletionSweeper.js'
import {
  SETUP_BLOCKED_VISIBILITY_SELECT,
  buildBlockedSetupError,
  mergeBlockedEvidence,
  reconcileSetupBlockedVisibility,
} from '../../src/setup/SetupBlockedVisibility.js'
import type { TaskEventSink } from '../../src/coordinator/TaskEventRecorder.js'

/**
 * Tarefa 1202 (subtarefa 1) — regressão da visibilidade de setup bloqueado
 * (incidente 2026-12-03: marketingglobal / tarefa 1181 / bloqueio 3631
 * passou horas com setup_status='queued' enquanto a missão esperava
 * intervenção humana, e o projeto nunca mostrou 'running' com execução ativa).
 *
 * Cenários (pool fake no estilo setup-completion-consumer.test.ts):
 * 1. bloqueio em aberto → 'blocked' com motivo, ids e tarefa vinculada no
 *    setup_error; merge preserva a evidência de verificação; statusSince e
 *    bloqueado registrados;
 * 2. bloqueio resolvido → restauração automática (live → 'queued', execução
 *    ativa → 'running', completed → reconcileSetupCompletion → 'verified'),
 *    com setup_error limpo e 'bloqueado' removido da evidência;
 * 3. falha terminal pendente (sem bloqueio aberto) → 'blocked';
 * 4. 'queued' com execução dev ativa → 'running' (regra c);
 * 5. idempotência: rodar 2x = mesmo resultado (segunda passada não emite
 *    UPDATE);
 * 6. isolamento (padrão GF8): SELECT ou UPDATE que lançam não derrubam a
 *    passada nem o loop do sweeper;
 * 7. teto de ~2000 chars no setup_error (padrão gerenteagentes.service.ts).
 */

const SLUG = 'marketingglobal'
const EXTERNAL_ID = `setup-${SLUG}`
const DB_TASK_ID = 1181
const BLOCK_ID = 3631
const NOW = new Date('2026-12-04T12:00:00.000Z')

const verificationEvidence = {
  smoke_test: { url: 'http://localhost:3000/api/demo/', method: 'GET', status: 200, response_body: '{}', timestamp: '2026-12-01T00:00:00.000Z' },
  checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true },
  artifacts: ['docs/CONTEXTO-ANALISTA.md'],
  origin: 'development_flow',
}

interface VisibilityRowFixture {
  slug?: string
  setup_status: string
  setup_evidence?: unknown
  task_id?: number
  task_external_id?: string
  terminal_status?: string | null
  blocker_id?: number | null
  block_reason?: string | null
  block_excerpt?: string | null
  blocker_created_at?: Date | string | null
  has_active_execution?: number
}

interface Recorded {
  sql: string
  params: unknown[]
}

interface FakePoolState {
  rows: VisibilityRowFixture[]
  /** estado retornado para reconcileSetupCompletion (path completed). */
  projectStatus?: string
  repoPath?: string | null
  resultados?: Array<string | null>
  /** lança no SELECT de candidatos */
  failSelect?: boolean
  /** lança em UPDATEs de visibilidade (não em queries do reconcile) */
  failUpdate?: boolean
}

/**
 * Pool fake com mutação de estado: cada UPDATE aprovado altera a linha
 * candidata (status/evidence), permitindo provar idempotência na segunda
 * passada (mesma função, mesmo resultado, zero novos UPDATEs).
 */
function createFakePool(state: FakePoolState) {
  const rows = state.rows.map(row => ({ ...row }))
  const updates: Recorded[] = []
  const events: Array<{ taskId: string; evento: string }> = []
  const taskEvents: TaskEventSink = {
    record: vi.fn(async (taskId: string, evento: string) => { events.push({ taskId, evento }) }),
  }

  const findRowIndexBySlug = (slug: string) => rows.findIndex(r => String(r.slug ?? SLUG) === String(slug))

  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (state.failSelect && sql.includes('FROM projetos_captados pc')) throw new Error('db offline')
      // Candidatos da visibilidade (mesmo SQL do módulo — contrato testado).
      if (sql.includes('FROM projetos_captados pc') && sql.includes('CONCAT(')) {
        return [rows.map(r => ({ slug: SLUG, task_id: DB_TASK_ID, task_external_id: EXTERNAL_ID, setup_evidence: null, terminal_status: null, blocker_id: null, block_reason: null, block_excerpt: null, blocker_created_at: null, ...r })), []]
      }
      // UPDATEs de transição de visibilidade.
      if (sql.includes("SET setup_status='blocked'")) {
        if (state.failUpdate) throw new Error('write locked')
        const [setupError, evidence, slug, expectedStatus] = params as [string, string, string, string]
        const idx = findRowIndexBySlug(slug)
        updates.push({ sql, params })
        if (idx >= 0 && rows[idx].setup_status === expectedStatus) {
          rows[idx] = { ...rows[idx], setup_status: 'blocked', setup_evidence: evidence, setup_error: setupError }
          return [{ affectedRows: 1 }, []]
        }
        return [{ affectedRows: 0 }, []]
      }
      if (sql.includes("SET setup_status='failed'")) {
        if (state.failUpdate) throw new Error('write locked')
        const [setupError, slug] = params as [string, string]
        const idx = findRowIndexBySlug(slug)
        updates.push({ sql, params })
        if (idx >= 0) rows[idx] = { ...rows[idx], setup_status: 'failed', setup_error: setupError }
        return [{ affectedRows: 1 }, []]
      }
      if (sql.includes("SET setup_status='verified'")) {
        if (state.failUpdate) throw new Error('write locked')
        const [evidence, slug] = params as [string, string]
        const idx = findRowIndexBySlug(slug)
        updates.push({ sql, params })
        if (idx >= 0) rows[idx] = { ...rows[idx], setup_status: 'verified', setup_evidence: evidence, setup_error: null }
        return [{ affectedRows: 1 }, []]
      }
      if (sql.includes("SET setup_status='running'")) {
        if (state.failUpdate) throw new Error('write locked')
        const [evidence, slug] = params as [string, string]
        const idx = findRowIndexBySlug(slug)
        updates.push({ sql, params })
        if (idx >= 0 && rows[idx].setup_status === 'queued') rows[idx] = { ...rows[idx], setup_status: 'running', setup_evidence: evidence }
        return [{ affectedRows: 1 }, []]
      }
      if (sql.includes('SET setup_status=?, setup_error=NULL')) {
        if (state.failUpdate) throw new Error('write locked')
        const [to, evidence, slug] = params as [string, string, string]
        const idx = findRowIndexBySlug(slug)
        updates.push({ sql, params })
        if (idx >= 0 && rows[idx].setup_status === 'blocked') {
          rows[idx] = { ...rows[idx], setup_status: to, setup_evidence: evidence, setup_error: null }
          return [{ affectedRows: 1 }, []]
        }
        return [{ affectedRows: 0 }, []]
      }
      // ── Queries auxiliares do reconcileSetupCompletion (path completed) ──
      if (sql.includes('FROM projetos_captados WHERE slug')) {
        const idx = findRowIndexBySlug(String(params[0] ?? SLUG))
        return [[{ id: 6, setup_status: rows[idx]?.setup_status ?? state.projectStatus ?? 'blocked' }], []]
      }
      if (sql.includes('LEFT JOIN projeto_motor_config') && sql.includes('FROM tarefas t')) {
        return [[{ id: DB_TASK_ID, external_id: EXTERNAL_ID, repo_path: state.repoPath ?? null, project_layout: 'monorepo' }], []]
      }
      if (sql.includes('FROM subtarefas s')) {
        return [(state.resultados ?? []).map(resultado => ({ resultado })), []]
      }
      if (sql.includes('INSERT INTO tarefa_chats')) {
        return [{ affectedRows: 1, insertId: 99 }, []]
      }
      return [[], []]
    }),
  }
  return { pool: pool as never, rows, updates, events, taskEvents }
}

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Repo temporário `projects/<slug>` com ou sem o artefato obrigatório. */
async function makeRepo(withArtifact: boolean): Promise<string> {
  const repoRoot = await mkdtemp(join(tmpdir(), 'setup-blocked-visibility-repo-'))
  tempDirs.push(repoRoot)
  const projectDir = join(repoRoot, 'projects', SLUG)
  await mkdir(join(projectDir, 'docs'), { recursive: true })
  if (withArtifact) {
    await writeFile(join(projectDir, 'docs', 'CONTEXTO-ANALISTA.md'), '# Contexto do Analista\n')
  }
  return repoRoot
}

function options(extra: Record<string, unknown> = {}) {
  return { origin: 'test', now: () => NOW, ...extra } as never
}

describe('reconcileSetupBlockedVisibility — bloqueio em aberto → blocked (critério 1)', () => {
  it('missão com bloqueio aberto → setup_status=blocked com motivo e tarefa vinculada; evidencia de verificacao preservada', async () => {
    const fake = createFakePool({
      rows: [{
        setup_status: 'queued',
        setup_evidence: verificationEvidence,
        terminal_status: null,
        blocker_id: BLOCK_ID,
        block_reason: 'subtask_terminal_failure',
        block_excerpt: 'O programador declarou conclusão, mas não alterou o worktree autorizado.',
        blocker_created_at: new Date('2026-12-04T03:17:00.000Z'),
        has_active_execution: 0,
      }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options())

    expect(summary.blocked).toEqual([SLUG])
    expect(summary.errors).toEqual([])
    expect(fake.updates).toHaveLength(1)
    const [setupError, evidenceJson, slug, expectedStatus] = fake.updates[0].params as [string, string, string, string]
    expect(slug).toBe(SLUG)
    expect(expectedStatus).toBe('queued')
    // Motivo + ids + referência da tarefa vinculada (external_id e id numérico).
    expect(setupError).toContain(EXTERNAL_ID)
    expect(setupError).toContain(String(DB_TASK_ID))
    expect(setupError).toContain(`bloqueio #${BLOCK_ID}`)
    expect(setupError).toContain('subtask_terminal_failure')
    expect(setupError).toContain('O programador declarou conclusão')
    expect(setupError.length).toBeLessThanOrEqual(2000)

    const evidence = JSON.parse(evidenceJson)
    // Merge sem perder a evidência de verificação.
    expect(evidence.smoke_test).toEqual(verificationEvidence.smoke_test)
    expect(evidence.checklist).toEqual(verificationEvidence.checklist)
    expect(evidence.artifacts).toEqual(verificationEvidence.artifacts)
    expect(evidence.origin).toBe('development_flow')
    expect(evidence.statusSince).toBe(NOW.toISOString())
    expect(evidence.bloqueado).toEqual({
      blockId: BLOCK_ID,
      tarefaId: DB_TASK_ID,
      tarefaExternalId: EXTERNAL_ID,
      motivo: 'subtask_terminal_failure',
      desde: '2026-12-04T03:17:00.000Z',
    })
  })

  it('falha terminal pendente sem bloqueio aberto → blocked com motivo terminal_failure', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'running', terminal_status: 'failed', blocker_id: null, has_active_execution: 0 }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options())

    expect(summary.blocked).toEqual([SLUG])
    const [setupError, evidenceJson] = fake.updates[0].params as [string, string]
    expect(setupError).toContain(EXTERNAL_ID)
    expect(setupError).toContain(String(DB_TASK_ID))
    expect(setupError).toContain('falha terminal')
    const evidence = JSON.parse(evidenceJson)
    expect(evidence.bloqueado.blockId).toBeNull()
    expect(evidence.bloqueado.motivo).toBe('terminal_failure')
    expect(evidence.bloqueado.tarefaId).toBe(DB_TASK_ID)
  })

  it('UPDATE condicional pelo estado lido (redelivery-safe):WHERE carrega o status atual', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'pending', terminal_status: null, blocker_id: BLOCK_ID, block_reason: 'gate_failed', has_active_execution: 0 }],
    })
    await reconcileSetupBlockedVisibility(fake.pool, options())
    expect(fake.updates[0].sql).toContain("AND setup_status=?")
    expect(fake.updates[0].params[3]).toBe('pending')
  })
})

describe('reconcileSetupBlockedVisibility — restauração automática (critério 2)', () => {
  it('bloqueio resolvido (sem bloqueio aberto) e missão viva → volta para queued com setup_error limpo', async () => {
    const fake = createFakePool({
      rows: [{
        setup_status: 'blocked',
        setup_evidence: { ...verificationEvidence, bloqueado: { blockId: BLOCK_ID, tarefaId: DB_TASK_ID, tarefaExternalId: EXTERNAL_ID, motivo: 'subtask_terminal_failure', desde: '2026-12-04T03:17:00.000Z' }, statusSince: '2026-12-04T03:20:00.000Z' },
        terminal_status: null,
        blocker_id: null,
        has_active_execution: 0,
      }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options())

    expect(summary.restored).toEqual([{ slug: SLUG, to: 'queued' }])
    const [to, evidenceJson, slug] = fake.updates[0].params as [string, string, string]
    expect(to).toBe('queued')
    expect(slug).toBe(SLUG)
    expect(fake.updates[0].sql).toContain('setup_error=NULL')
    expect(fake.updates[0].sql).toContain("AND setup_status='blocked'")
    const evidence = JSON.parse(evidenceJson)
    expect(evidence.bloqueado).toBeUndefined()
    expect(evidence.statusSince).toBe(NOW.toISOString())
    expect(evidence.smoke_test).toEqual(verificationEvidence.smoke_test)
  })

  it('bloqueio resolvido com execução dev ativa → running; bloqueio ainda removido da evidência', async () => {
    const fake = createFakePool({
      rows: [{
        setup_status: 'blocked',
        setup_evidence: { ...verificationEvidence, bloqueado: { blockId: BLOCK_ID } },
        terminal_status: null,
        blocker_id: null,
        has_active_execution: 1,
      }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options())

    expect(summary.restored).toEqual([{ slug: SLUG, to: 'running' }])
    expect(JSON.parse(String(fake.updates[0].params[1])).bloqueado).toBeUndefined()
  })

  it('bloqueio resolvido e missão completed → MESMA função canônica reconcileSetupCompletion → verified (sem SQL direto de estado)', async () => {
    const repoRoot = await makeRepo(true)
    const fake = createFakePool({
      rows: [{
        setup_status: 'blocked',
        setup_evidence: { ...verificationEvidence, bloqueado: { blockId: BLOCK_ID } },
        terminal_status: 'completed',
        blocker_id: null,
        has_active_execution: 0,
      }],
      repoPath: repoRoot,
      resultados: [JSON.stringify(verificationEvidence)],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options({ taskEvents: fake.taskEvents }))

    expect(summary.restored).toEqual([{ slug: SLUG, to: 'verified' }])
    const verified = fake.updates.filter(u => u.sql.includes("setup_status='verified'"))
    expect(verified).toHaveLength(1)
    expect(JSON.parse(String(verified[0].params[0])).reconciled_by).toBe('test:restore_completed')
    // Evidência de verificação reconstruída pela função canônica.
    expect(JSON.parse(String(verified[0].params[0])).smoke_test).toEqual(verificationEvidence.smoke_test)
  })

  it('missão completed sem artefato → failed explícito via reconcileSetupCompletion (nunca blocked silencioso)', async () => {
    const repoRoot = await makeRepo(false)
    const fake = createFakePool({
      rows: [{ setup_status: 'blocked', terminal_status: 'completed', blocker_id: null, has_active_execution: 0 }],
      repoPath: repoRoot,
      resultados: [JSON.stringify(verificationEvidence)],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options({ taskEvents: fake.taskEvents }))

    expect(summary.restored).toEqual([{ slug: SLUG, to: 'failed' }])
    expect(fake.updates.some(u => u.sql.includes("SET setup_status='blocked'"))).toBe(false)
  })

  it('missão cancelada → failed com razão explícita (sem bloqueio em aberto)', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'blocked', terminal_status: 'cancelled', blocker_id: null, has_active_execution: 0 }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options())

    expect(summary.restored).toEqual([{ slug: SLUG, to: 'failed' }])
    expect(String(fake.updates[0].params[0])).toContain('cancelada')
  })
})

describe('reconcileSetupBlockedVisibility — progresso queued → running (regra c)', () => {
  it('projeto queued com execução dev ativa da missão → running (visibilidade de progresso)', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'queued', terminal_status: null, blocker_id: null, has_active_execution: 1 }],
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options())

    expect(summary.progress).toEqual([SLUG])
    expect(fake.updates[0].sql).toContain("SET setup_status='running'")
    expect(fake.updates[0].sql).toContain("AND setup_status='queued'")
    expect(JSON.parse(String(fake.updates[0].params[0])).statusSince).toBe(NOW.toISOString())
  })

  it('projeto pending sem bloqueio não é promovido (regra c é de queued)', async () => {
    const fake = createFakePool({
      rows: [{ setup_status: 'pending', terminal_status: null, blocker_id: null, has_active_execution: 1 }],
    })
    const summary = await reconcileSetupBlockedVisibility(fake.pool, options())
    expect(summary).toEqual({ blocked: [], restored: [], progress: [], errors: [] })
    expect(fake.updates).toHaveLength(0)
  })
})

describe('reconcileSetupBlockedVisibility — idempotência e isolamento', () => {
  it('rodar 2x = mesmo resultado: segunda passada não emite UPDATE', async () => {
    const fake = createFakePool({
      rows: [{
        setup_status: 'queued',
        terminal_status: null,
        blocker_id: BLOCK_ID,
        block_reason: 'subtask_terminal_failure',
        block_excerpt: 'exemplo',
        blocker_created_at: new Date('2026-12-04T03:17:00.000Z'),
        has_active_execution: 0,
      }],
    })

    const first = await reconcileSetupBlockedVisibility(fake.pool, options())
    const second = await reconcileSetupBlockedVisibility(fake.pool, options())

    expect(first.blocked).toEqual([SLUG])
    expect(second.blocked).toEqual([])
    expect(second.restored).toEqual([])
    expect(second.progress).toEqual([])
    expect(fake.updates).toHaveLength(1)
    expect(fake.rows[0].setup_status).toBe('blocked')
  })

  it('falha do reconciliador não derruba o loop do sweeper (padrão GF8): SELECT que lança → summary.error, reconcile continua', async () => {
    const fake = createFakePool({ rows: [], failSelect: true })
    const sweeper = new SetupCompletionSweeper(fake.pool, { taskEvents: fake.taskEvents, intervalMs: 60_000 })

    const results = await sweeper.reconcile('boot_sweep')

    expect(results).toEqual([])
    // A passada de visibilidade foi chamada e capturou a falha sem propagar.
    const selectCalls = (fake.pool.query as ReturnType<typeof vi.fn>).mock.calls
      .filter(([sql]) => String(sql).includes('FROM projetos_captados pc'))
    expect(selectCalls.length).toBeGreaterThanOrEqual(1)
  })

  it('falha isolada por projeto não interrompe os demais candidatos', async () => {
    const fake = createFakePool({
      rows: [
        { slug: 'primeiro', setup_status: 'queued', terminal_status: null, blocker_id: BLOCK_ID, block_reason: 'x', has_active_execution: 0 },
        { slug: 'segundo', setup_status: 'queued', terminal_status: null, blocker_id: 4242, block_reason: 'y', has_active_execution: 0 },
      ],
      failUpdate: true,
    })

    const summary = await reconcileSetupBlockedVisibility(fake.pool, options({ now: () => NOW }))

    // Os dois foram tentados; cada UPDATE lançou e virou erro isolado.
    expect(summary.blocked).toEqual([])
    expect(summary.errors).toHaveLength(2)
  })
})

describe('helpers — contrato de truncamento e merge', () => {
  it('buildBlockedSetupError respeita teto de 2000 chars com excerpt gigante', () => {
    const error = buildBlockedSetupError({
      taskExternalId: EXTERNAL_ID,
      taskId: DB_TASK_ID,
      blockerId: BLOCK_ID,
      blockReason: 'z'.repeat(5000),
      blockExcerpt: 'x'.repeat(5000),
    })
    expect(error.length).toBeLessThanOrEqual(2000)
    expect(error).toContain(`bloqueio #${BLOCK_ID}`)
    expect(error).toContain(EXTERNAL_ID)
  })

  it('mergeBlockedEvidence nunca perde chaves existentes e remove bloqueado no null', () => {
    const merged = JSON.parse(mergeBlockedEvidence(verificationEvidence, { blockId: 1 }, NOW.toISOString()))
    expect(merged.smoke_test).toEqual(verificationEvidence.smoke_test)
    expect(merged.bloqueado).toEqual({ blockId: 1 })
    const cleared = JSON.parse(mergeBlockedEvidence(JSON.stringify(merged), null, NOW.toISOString()))
    expect(cleared.bloqueado).toBeUndefined()
    expect(cleared.smoke_test).toEqual(verificationEvidence.smoke_test)
    expect(cleared.statusSince).toBe(NOW.toISOString())
  })

  it('SELECT de candidatos não colide com os heurísticos do fake de conclusão (CONCAT em vez de SUBSTRING)', () => {
    expect(SETUP_BLOCKED_VISIBILITY_SELECT).toContain("CONCAT('setup-', pc.slug)")
    expect(SETUP_BLOCKED_VISIBILITY_SELECT).not.toContain('SUBSTRING(t.external_id')
    expect(SETUP_BLOCKED_VISIBILITY_SELECT).toContain("'blocked'")
  })
})
