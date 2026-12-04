/**
 * GF17 (subtarefa 5) — `AmbienteTesteReconciler` (reconciliador de boot/ciclo
 * do ambiente de testes: carência pós-conclusão, prazo máximo, órfãos).
 *
 * Pool stateful + adaptador remoto stubbed (espelho `feature-sync-reconciler.test.ts`
 * no padrão de ciclo e `ambiente-teste-exec.test.ts` no fake do GF17 — as
 * transições reais são executadas pelo próprio `AmbienteTesteService`, sem
 * docker/ssh). Cobre os critérios de aceite:
 *  - flag off = no-op byte a byte (zero pool.query/lease/serviço);
 *  - 'concluida' define teardown_apos UMA única vez (reconcile repetido não
 *    empurra prazo; default 2 dias);
 *  - prazo vencido → derrubada com motivo ('concluida_carencia' / 'prazo_maximo');
 *  - 'subindo' órfão com status file success → 'ativo'+url; failed → 'erro';
 *    sem file e processo ausente → 'erro'; 'derrubando' órfão com success →
 *    limpeza total;
 *  - throw em um projeto não impede os demais; reconcile() nunca lança com SQL
 *    quebrado; start()/stop() idempotentes (default 300_000 ms).
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §7, §9 GF17.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  AmbienteTesteReconciler,
  ambienteTesteReconcilerResourceKey,
  type AmbienteTesteReconcilerConfig,
} from '../src/features/ambiente-teste-reconciler.js'
import {
  AmbienteTesteService,
  type AmbienteTesteRemoteStatus,
  type IAmbienteTesteRemote,
} from '../src/features/ambiente-teste-exec.js'

// ---------------------------------------------------------------------------
// Relógio e pool stateful
// ---------------------------------------------------------------------------

const AGORA = Date.UTC(2026, 11, 4, 12, 0, 0) // 04/12/2026 12:00Z (congelado)
const DIA = 86_400_000

function data(ms: number): Date {
  return new Date(ms)
}

interface FakeFunc {
  id: number
  slug: string
  project_slug: string
  status: string
  ambiente_teste_url: string | null
  ambiente_teste_status: string | null
  ambiente_teste_porta_api: number | null
  ambiente_teste_porta_front: number | null
  ambiente_teste_compose_project: string | null
  ambiente_teste_commit: string | null
  ambiente_teste_teardown_apos: Date | null
  ambiente_teste_updated_at: Date | null
}

function novaFunc(overrides: Partial<FakeFunc> = {}): FakeFunc {
  return {
    id: 9,
    slug: 'gf17-exemplo',
    project_slug: 'gestao-de-tarefas-global',
    status: 'em_andamento',
    ambiente_teste_url: null,
    ambiente_teste_status: null,
    ambiente_teste_porta_api: null,
    ambiente_teste_porta_front: null,
    ambiente_teste_compose_project: null,
    ambiente_teste_commit: null,
    ambiente_teste_teardown_apos: null,
    ambiente_teste_updated_at: null,
    ...overrides,
  }
}

/** Transição 'subindo' típica de teste: portas + projeto + commit preenchidos. */
function ambienteSubindo(overrides: Partial<FakeFunc> = {}): FakeFunc {
  return novaFunc({
    ambiente_teste_status: 'subindo',
    ambiente_teste_porta_api: 3210,
    ambiente_teste_porta_front: 3211,
    ambiente_teste_compose_project: 'biblioteca-test-gf17-exemplo',
    ambiente_teste_commit: 'a'.repeat(40),
    ambiente_teste_updated_at: data(AGORA - 21 * 60_000), // > timeout de operação
    ...overrides,
  })
}

interface FakeDbOptions {
  funcs?: FakeFunc[]
  flag?: string | null
  holders?: Record<string, string>
  /** Lança erro em queries cujo SQL normalizado contenha o padrão. */
  failOn?: string
  releaseFails?: boolean
  /** Latência artificial (guarda inFlight). */
  delayMs?: number
}

/**
 * Pool fake que interpreta os SQL canônicos do GF17 (flag, candidatos,
 * carencia/prazo máximo e os UPDATEs do `AmbienteTesteService`), com os GUARDS
 * do WHERE real (affectedRows 0 em corrida) e lease no padrão GF9.
 */
function createFakeDb(options: FakeDbOptions = {}) {
  const holders: Record<string, string> = { ...(options.holders ?? {}) }
  const funcs = options.funcs ?? []
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const seq: string[] = []
  let funcionalidadeQueries = 0
  let connections = 0

  const responder = async (sql: string, params: unknown[] = []): Promise<unknown> => {
    if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs))
    const norm = sql.replace(/\s+/g, ' ').trim()
    calls.push({ sql: norm, params })
    if (options.failOn && norm.includes(options.failOn)) {
      throw new Error(`sql_injetado_falhou: ${norm.slice(0, 60)}`)
    }
    // Flag de governança.
    if (norm.includes('FROM motor_configuracoes')) {
      seq.push('flag')
      return [[{ valor: options.flag === undefined ? '1' : options.flag }], []]
    }
    // Leases (claim do reconciliador).
    if (norm.startsWith('INSERT INTO motor_queue_leadership')) {
      seq.push('claim-acquire')
      const key = String(params[0]); const holder = String(params[1])
      if (!holders[key] || holders[key] === holder) holders[key] = holder
      return [{ affectedRows: 1 }, []]
    }
    if (norm.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const holder = holders[String(params[0])]
      return [holder ? [{ holder_id: holder }] : [], []]
    }
    if (norm.startsWith('UPDATE motor_queue_leadership')) {
      seq.push('claim-release')
      if (options.releaseFails) throw new Error('release_sql_quebrado')
      const key = String(params[0]); const holder = String(params[1])
      if (holders[key] === holder) delete holders[key]
      return [{ affectedRows: 1 }, []]
    }

    funcionalidadeQueries += 1
    // Candidatos do reconciliador (GF17 subtarefa 5).
    if (norm.startsWith('SELECT f.id, f.slug, f.project_slug')) {
      seq.push('candidates')
      const linhas = funcs
        .filter((f) => ['subindo', 'ativo', 'derrubando', 'erro'].includes(f.ambiente_teste_status ?? ''))
        .sort((a, b) => (a.project_slug < b.project_slug ? -1 : a.project_slug > b.project_slug ? 1 : a.id - b.id))
        .map((f) => ({ ...f, funcionalidade_status: f.status }))
    return [linhas, []]
    }
    // SELECT do serviço (id, slug, status, ambiente_teste_url, ...).
    if (norm.startsWith('SELECT id, slug, status, ambiente_teste_url')) {
      const id = Number(params[0])
      return [funcs.filter((f) => f.id === id).map((f) => ({ ...f })), []]
    }
    if (norm.startsWith('SELECT ambiente_teste_porta_api')) {
      const exceto = Number(params[0])
      return [
        funcs
          .filter((f) => f.id !== exceto && ['subindo', 'ativo', 'derrubando'].includes(f.ambiente_teste_status ?? ''))
          .map((f) => ({ ambiente_teste_porta_api: f.ambiente_teste_porta_api, ambiente_teste_porta_front: f.ambiente_teste_porta_front })),
        [],
      ]
    }
    // (a) carência: só grava com prazo NULL e ambiente vivo.
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_teardown_apos = ? WHERE id = ? AND ambiente_teste_teardown_apos IS NULL AND ambiente_teste_status')) {
      seq.push('carencia')
      const [prazo, id] = params
      const f = funcs.find((x) => x.id === Number(id))
      if (!f || f.ambiente_teste_teardown_apos !== null || !['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')) {
        return [{ affectedRows: 0 }, []]
      }
      f.ambiente_teste_teardown_apos = prazo as Date
      return [{ affectedRows: 1 }, []]
    }
    // (b) prazo máximo: CAS em updated_at observado.
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_teardown_apos = ? WHERE id = ? AND ambiente_teste_teardown_apos IS NULL AND ambiente_teste_updated_at = ?')) {
      seq.push('prazo-maximo')
      const [prazo, id, updated] = params
      const f = funcs.find((x) => x.id === Number(id))
      if (
        !f || f.ambiente_teste_teardown_apos !== null
        || !['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')
        || f.ambiente_teste_updated_at === null
        || f.ambiente_teste_updated_at.getTime() !== (updated as Date).getTime()
      ) {
        return [{ affectedRows: 0 }, []]
      }
      f.ambiente_teste_teardown_apos = prazo as Date
      return [{ affectedRows: 1 }, []]
    }
    // Transições do serviço (subtarefa 4) — idênticas ao fake de exec.
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'subindo'")) {
      const [portaApi, portaFront, compose, commit, id] = params
      const f = funcs.find((x) => x.id === Number(id))
      if (!f || (f.ambiente_teste_status !== null && f.ambiente_teste_status !== 'erro')) return [{ affectedRows: 0 }, []]
      f.ambiente_teste_status = 'subindo'
      f.ambiente_teste_porta_api = Number(portaApi)
      f.ambiente_teste_porta_front = Number(portaFront)
      f.ambiente_teste_compose_project = String(compose)
      f.ambiente_teste_commit = String(commit)
      f.ambiente_teste_updated_at = data(AGORA)
      return [{ affectedRows: 1 }, []]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'ativo'")) {
      const [url, id] = params
      const f = funcs.find((x) => x.id === Number(id))
      if (!f || f.ambiente_teste_status !== 'subindo') return [{ affectedRows: 0 }, []]
      f.ambiente_teste_status = 'ativo'
      f.ambiente_teste_url = url === null ? null : String(url)
      f.ambiente_teste_updated_at = data(AGORA)
      seq.push('confirmar-ativo')
      return [{ affectedRows: 1 }, []]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'erro'")) {
      const [id, esperado] = params
      const f = funcs.find((x) => x.id === Number(id))
      if (!f || f.ambiente_teste_status !== String(esperado)) return [{ affectedRows: 0 }, []]
      f.ambiente_teste_status = 'erro'
      f.ambiente_teste_updated_at = data(AGORA)
      seq.push('marcar-erro')
      return [{ affectedRows: 1 }, []]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'derrubando'")) {
      const [id] = params
      const f = funcs.find((x) => x.id === Number(id))
      if (!f || !['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')) return [{ affectedRows: 0 }, []]
      f.ambiente_teste_status = 'derrubando'
      f.ambiente_teste_updated_at = data(AGORA)
      seq.push('claim-down')
      return [{ affectedRows: 1 }, []]
    }
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_url = NULL')) {
      const [id] = params
      const f = funcs.find((x) => x.id === Number(id))
      if (!f || f.ambiente_teste_status !== 'derrubando') return [{ affectedRows: 0 }, []]
      f.ambiente_teste_url = null
      f.ambiente_teste_status = null
      f.ambiente_teste_porta_api = null
      f.ambiente_teste_porta_front = null
      f.ambiente_teste_compose_project = null
      f.ambiente_teste_commit = null
      f.ambiente_teste_teardown_apos = null
      f.ambiente_teste_updated_at = null
      seq.push('limpar-ambiente')
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL não coberto pelo fake: ${norm.slice(0, 90)}`)
  }

  const pool = {
    funcs,
    holders,
    calls,
    seq,
    get funcionalidadeQueries() {
      return funcionalidadeQueries
    },
    get connections() {
      return connections
    },
    query: async (sql: string, params: unknown[] = []) => responder(sql, params),
    getConnection: async () => {
      connections += 1
      return {
        beginTransaction: async () => undefined,
        commit: async () => undefined,
        rollback: async () => undefined,
        release: () => undefined,
        query: async (sql: string, params: unknown[] = []) => responder(sql, params),
      }
    },
    asPool(): Pool {
      return this as unknown as Pool
    },
  }
  return pool
}

// ---------------------------------------------------------------------------
// Adaptador remoto stubbed (mesmo shape do teste da subtarefa 4)
// ---------------------------------------------------------------------------

interface RemoteStubState extends Partial<IAmbienteTesteRemote> {
  statusUp?: AmbienteTesteRemoteStatus | Error
  statusDown?: AmbienteTesteRemoteStatus | Error
  throwOnDown?: boolean
}

function criarRemoteStub(state: RemoteStubState = {}) {
  const chamadas = { up: [] as string[], down: [] as string[], read: [] as Array<[string, 'up' | 'down']> }
  const remote: IAmbienteTesteRemote = {
    resolveBranchSha: async () => 'a'.repeat(40),
    startUp: async (input) => {
      chamadas.up.push(input.slug)
      return { pid: '4242', statusPath: '', logPath: '' }
    },
    startDown: async (input) => {
      chamadas.down.push(input.slug)
      if (state.throwOnDown) throw new Error('ssh: connection reset')
      return { pid: '4343', statusPath: '', logPath: '' }
    },
    readStatus: async (slug, action) => {
      chamadas.read.push([slug, action])
      const alvo = action === 'up' ? state.statusUp : state.statusDown
      if (alvo instanceof Error) throw alvo
      return alvo ?? { state: 'active', status: null, diagnostic: null }
    },
  }
  return { remote, chamadas }
}

const SUCESSO: AmbienteTesteRemoteStatus = { state: 'success', status: 'success', diagnostic: null }
const FALHA: AmbienteTesteRemoteStatus = { state: 'failed', status: 'failed:1', diagnostic: 'ERRO: compose falhou' }
const AUSENTE: AmbienteTesteRemoteStatus = { state: 'absent', status: null, diagnostic: 'processo remoto ausente sem status terminal' }

const LOG_SILENCIOSO = {
  info: () => undefined,
  warn: () => undefined,
}

function criarServico(db: ReturnType<typeof createFakeDb>, remote: IAmbienteTesteRemote) {
  return new AmbienteTesteService(db.asPool(), { remote, logger: LOG_SILENCIOSO })
}

function criarReconciliador(
  db: ReturnType<typeof createFakeDb>,
  overrides: Partial<AmbienteTesteReconcilerConfig> = {},
) {
  return new AmbienteTesteReconciler(db.asPool(), {
    flagResolver: () => true,
    now: () => AGORA,
    logger: LOG_SILENCIOSO,
    ...overrides,
  })
}

afterEach(() => {
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// Gate de flag
// ---------------------------------------------------------------------------

describe('AmbienteTesteReconciler — gate de flag (GF17)', () => {
  it('flag desligada via resolver injetado: zero pool.query, zero lease, zero serviço; skip estruturado', async () => {
    const db = createFakeDb({ funcs: [ambienteSubindo()], flag: '0' })
    const service = { derrubarAmbiente: vi.fn(), statusAmbiente: vi.fn() }
    const rec = criarReconciliador(db, { flagResolver: () => false, service })

    const result = await rec.reconcile()

    expect(result).toMatchObject({ enabled: false, skipped: 'flag_desativada', environments: [] })
    expect(db.calls).toHaveLength(0)
    expect(db.funcionalidadeQueries).toBe(0)
    expect(db.connections).toBe(0)
    expect(service.derrubarAmbiente).not.toHaveBeenCalled()
    expect(service.statusAmbiente).not.toHaveBeenCalled()
  })

  it('flag ausente no banco (resolver default): só o SELECT de flag roda; zero candidatos/lease', async () => {
    const db = createFakeDb({ funcs: [ambienteSubindo()], flag: null })
    const rec = new AmbienteTesteReconciler(db.asPool(), { now: () => AGORA, logger: LOG_SILENCIOSO })

    const result = await rec.reconcile()

    expect(result).toMatchObject({ enabled: false, skipped: 'flag_desativada', environments: [] })
    expect(db.funcionalidadeQueries).toBe(0)
    expect(db.seq).toEqual(['flag'])
  })

  it('flag "0" no banco: mesmo contrato de desligada (zero SQL de entidade)', async () => {
    const db = createFakeDb({ funcs: [ambienteSubindo()], flag: '0' })
    const rec = new AmbienteTesteReconciler(db.asPool(), { now: () => AGORA, logger: LOG_SILENCIOSO })

    const result = await rec.reconcile()

    expect(result.enabled).toBe(false)
    expect(db.funcionalidadeQueries).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Candidatos e claim
// ---------------------------------------------------------------------------

describe('AmbienteTesteReconciler — candidatos e claim (GF17)', () => {
  it('nenhum ambiente registrado: resultado vazio, zero lease', async () => {
    const db = createFakeDb({ funcs: [novaFunc()] })
    const rec = criarReconciliador(db)

    const result = await rec.reconcile()

    expect(result).toMatchObject({ enabled: true, environments: [] })
    expect(db.seq).toEqual(['candidates'])
    expect(db.holders[ambienteTesteReconcilerResourceKey('gestao-de-tarefas-global')]).toBeUndefined()
  })

  it('claim ocupado por outra instância: skip lease_ativo do projeto, serviço não é chamado', async () => {
    const key = ambienteTesteReconcilerResourceKey('gestao-de-tarefas-global')
    const db = createFakeDb({ funcs: [ambienteSubindo()], holders: { [key]: 'outra@host' } })
    const service = { derrubarAmbiente: vi.fn(), statusAmbiente: vi.fn() }
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments).toEqual([
      { projectSlug: 'gestao-de-tarefas-global', status: 'skipped', motivo: 'lease_ativo' },
    ])
    expect(service.derrubarAmbiente).not.toHaveBeenCalled()
    expect(service.statusAmbiente).not.toHaveBeenCalled()
    // O claim alheio permanece intacto (libera apenas o próprio hold).
    expect(db.holders[key]).toBe('outra@host')
  })

  it('claim liberado no finally mesmo quando o serviço lança; entrada falha da linha', async () => {
    const db = createFakeDb({ funcs: [ambienteSubindo()] })
    const service = {
      derrubarAmbiente: vi.fn(),
      statusAmbiente: vi.fn(async () => {
        throw new Error('ssh quebrado no meio')
      }),
    }
    const rec = criarReconciliador(db, { service, instanceId: 'eu@host' })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'falha', detalhe: 'ssh quebrado no meio' })
    expect(db.holders[ambienteTesteReconcilerResourceKey('gestao-de-tarefas-global')]).toBeUndefined()
  })

  it('erro na liberação do claim não vira falha do projeto nem propaga', async () => {
    const db = createFakeDb({ funcs: [novaFunc({ ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - DIA), ambiente_teste_teardown_apos: data(AGORA - 1) })], releaseFails: true })
    const service = { derrubarAmbiente: vi.fn(async () => ({ ok: true as const, status: 'derrubando' as const })), statusAmbiente: vi.fn() }
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'teardown_solicitado', motivo: 'prazo_maximo' })
  })
})

// ---------------------------------------------------------------------------
// (a) carência pós-conclusão
// ---------------------------------------------------------------------------

describe('AmbienteTesteReconciler — carência pós-conclusão (regra a)', () => {
  it('concluida+ativo sem prazo: define teardown_apos = now + 2 dias (default) uma única vez; reconcile repetido não empurra', async () => {
    const f = novaFunc({ status: 'concluida', ambiente_teste_status: 'ativo', ambiente_teste_url: 'http://host.docker.internal:3211/', ambiente_teste_updated_at: data(AGORA - DIA) })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub()
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const primeiro = await rec.reconcile()
    expect(primeiro.environments[0]).toMatchObject({ status: 'carencia_definida', motivo: 'grace_2d' })
    expect(f.ambiente_teste_teardown_apos?.getTime()).toBe(AGORA + 2 * DIA)

    const segundo = await rec.reconcile()
    expect(segundo.environments[0]).toMatchObject({ status: 'nenhuma_acao' })
    expect(f.ambiente_teste_teardown_apos?.getTime()).toBe(AGORA + 2 * DIA)
    expect(chamadas.down).toHaveLength(0)
  })

  it('prazo de carência vencido → derrubada com motivo concluida_carencia (status vira derrubando)', async () => {
    const f = novaFunc({
      status: 'concluida',
      ambiente_teste_status: 'ativo',
      ambiente_teste_updated_at: data(AGORA - DIA),
      ambiente_teste_teardown_apos: data(AGORA - 1),
    })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub()
    const service = criarServico(db, remote)
    const spy = vi.spyOn(service, 'derrubarAmbiente')
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'teardown_solicitado', motivo: 'concluida_carencia' })
    expect(spy).toHaveBeenCalledWith(f.id, { motivo: 'concluida_carencia' })
    expect(chamadas.down).toEqual([f.slug])
    expect(f.ambiente_teste_status).toBe('derrubando')
  })

  it('concluida com ambiente já em derrubando e prazo vencido: nenhuma_acao teardown_em_curso (sem re-disparo)', async () => {
    const f = novaFunc({
      status: 'concluida',
      ambiente_teste_status: 'derrubando',
      ambiente_teste_updated_at: data(AGORA - 60_000), // dentro do timeout: (c) não dispara
      ambiente_teste_teardown_apos: data(AGORA - 1),
    })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub({ statusDown: { state: 'active', status: null, diagnostic: null } })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'nenhuma_acao', motivo: 'teardown_em_curso' })
    expect(chamadas.down).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// (b) prazo máximo de vida
// ---------------------------------------------------------------------------

describe('AmbienteTesteReconciler — prazo máximo (regra b)', () => {
  it('em_andamento+ativo+updated_at mais velho que 7 dias sem prazo: materializa updated+7d e derruba no mesmo ciclo com motivo prazo_maximo', async () => {
    const f = novaFunc({
      ambiente_teste_status: 'ativo',
      ambiente_teste_url: 'http://host.docker.internal:3211/',
      ambiente_teste_updated_at: data(AGORA - 8 * DIA),
    })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub()
    const service = criarServico(db, remote)
    const spy = vi.spyOn(service, 'derrubarAmbiente')
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'teardown_solicitado', motivo: 'prazo_maximo' })
    expect(spy).toHaveBeenCalledWith(f.id, { motivo: 'prazo_maximo' })
    expect(chamadas.down).toEqual([f.slug])
    expect(f.ambiente_teste_status).toBe('derrubando')
  })

  it('em_andamento+ativo+updated_at recente: prazo_maximo_definido = updated_at + 7 dias, sem derrubada nem SSH', async () => {
    const f = novaFunc({ ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - 3 * DIA) })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub()
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'prazo_maximo_definido', motivo: 'max_age_7d' })
    expect(f.ambiente_teste_teardown_apos?.getTime()).toBe(AGORA - 3 * DIA + 7 * DIA)
    expect(chamadas.down).toHaveLength(0)
    expect(chamadas.read).toHaveLength(0)
  })

  it('prazo não-vencido registrado: nenhuma_acao e zero writes (ciclo leve)', async () => {
    const f = novaFunc({ ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - DIA), ambiente_teste_teardown_apos: data(AGORA + DIA) })
    const db = createFakeDb({ funcs: [f] })
    const service = { derrubarAmbiente: vi.fn(), statusAmbiente: vi.fn() }
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'nenhuma_acao' })
    expect(service.derrubarAmbiente).not.toHaveBeenCalled()
    expect(db.seq).toEqual(expect.arrayContaining(['candidates']))
    expect(db.seq).not.toContain('carencia')
    expect(db.seq).not.toContain('prazo-maximo')
    expect(f.ambiente_teste_teardown_apos?.getTime()).toBe(AGORA + DIA)
  })
})

// ---------------------------------------------------------------------------
// (c) órfãos de 'subindo'/'derrubando'
// ---------------------------------------------------------------------------

describe('AmbienteTesteReconciler — órfãos de operação (regra c)', () => {
  it("'subindo' órfão com status file success → 'ativo' + url; entry orfao_reconciliado", async () => {
    const f = ambienteSubindo()
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub({ statusUp: SUCESSO })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'orfao_reconciliado', motivo: 'orfao_subindo:ativo' })
    expect(f.ambiente_teste_status).toBe('ativo')
    expect(f.ambiente_teste_url).toBe('http://host.docker.internal:3211/')
    expect(chamadas.read).toEqual([[f.slug, 'up']])
  })

  it("'subindo' órfão com status file failed → 'erro' sem url", async () => {
    const f = ambienteSubindo()
    const db = createFakeDb({ funcs: [f] })
    const { remote } = criarRemoteStub({ statusUp: FALHA })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'orfao_reconciliado', motivo: 'orfao_subindo:erro' })
    expect(f.ambiente_teste_status).toBe('erro')
    expect(f.ambiente_teste_url).toBeNull()
  })

  it("'subindo' órfão sem status file e processo ausente → 'erro' (timeout de operação)", async () => {
    const f = ambienteSubindo()
    const db = createFakeDb({ funcs: [f] })
    const { remote } = criarRemoteStub({ statusUp: AUSENTE })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'orfao_reconciliado', motivo: 'orfao_subindo:erro' })
    expect(f.ambiente_teste_status).toBe('erro')
  })

  it("'derrubando' órfão com down success → limpeza total de todas as colunas do ambiente", async () => {
    const f = ambienteSubindo({
      ambiente_teste_status: 'derrubando',
      ambiente_teste_url: 'http://host.docker.internal:3211/',
      ambiente_teste_teardown_apos: data(AGORA + DIA),
    })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub({ statusDown: SUCESSO })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'orfao_reconciliado', motivo: 'orfao_derrubando:sem_ambiente' })
    expect(f.ambiente_teste_status).toBeNull()
    expect(f.ambiente_teste_url).toBeNull()
    expect(f.ambiente_teste_porta_api).toBeNull()
    expect(f.ambiente_teste_porta_front).toBeNull()
    expect(f.ambiente_teste_compose_project).toBeNull()
    expect(f.ambiente_teste_commit).toBeNull()
    expect(f.ambiente_teste_teardown_apos).toBeNull()
    expect(chamadas.read).toEqual([[f.slug, 'down']])
  })

  it("'subindo' dentro do timeout (processo vivo): zero leitura remota; só materializa o prazo máximo", async () => {
    const f = ambienteSubindo({ ambiente_teste_updated_at: data(AGORA - 5 * 60_000) })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub({ statusUp: { state: 'active', status: null, diagnostic: null } })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'prazo_maximo_definido' })
    expect(chamadas.read).toHaveLength(0)
    expect(f.ambiente_teste_status).toBe('subindo')
  })

  it("'subindo' órfão com processo ainda ativo no host: permanece 'subindo' (nenhuma_acao, leitura feita)", async () => {
    const f = ambienteSubindo({ ambiente_teste_teardown_apos: data(AGORA + DIA) })
    const db = createFakeDb({ funcs: [f] })
    const { remote, chamadas } = criarRemoteStub({ statusUp: { state: 'active', status: null, diagnostic: 'up em andamento' } })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'nenhuma_acao', motivo: 'orfao_subindo:subindo' })
    expect(f.ambiente_teste_status).toBe('subindo')
    expect(chamadas.read).toHaveLength(1)
  })

  it('leitura remota com falha transitória (ssh lança) NÃO transiciona: entry falha, estado preservado', async () => {
    const f = ambienteSubindo()
    const db = createFakeDb({ funcs: [f] })
    const { remote } = criarRemoteStub({ statusUp: new Error('ssh: timeout') })
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    // statusAmbiente trata ssh quebrado como transitório: devolve o estado atual
    // sem reconciliar — o ciclo seguinte tenta de novo (nunca estado terminal falso).
    expect(result.environments[0]).toMatchObject({ status: 'nenhuma_acao', motivo: 'orfao_subindo:subindo' })
    expect(f.ambiente_teste_status).toBe('subindo')
  })
})

// ---------------------------------------------------------------------------
// Isolamento e barreiras
// ---------------------------------------------------------------------------

describe('AmbienteTesteReconciler — isolamento por projeto e barreira de erro (GF17)', () => {
  it('SQL quebrado em UM projeto não impede os demais (falha isolada + claims liberados)', async () => {
    const a = novaFunc({ id: 1, slug: 'feat-a', project_slug: 'projeto-a', status: 'concluida', ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - DIA) })
    const b = novaFunc({ id: 2, slug: 'feat-b', project_slug: 'projeto-b', ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - 9 * DIA) })
    const db = createFakeDb({ funcs: [a, b] })
    const { remote } = criarRemoteStub()
    const service = criarServico(db, remote)
    const rec = criarReconciliador(db, { service })
    // Deadlock simulado apenas na escrita de carência da funcionalidade 1
    // (projeto-a); o projeto-b segue o caminho normal do serviço.
    const original = db.query
    db.query = async (sql: string, params: unknown[] = []) => {
      if (/SET ambiente_teste_teardown_apos/.test(sql) && Number(params[1]) === 1) {
        throw new Error('deadlock simulado')
      }
      return original(sql, params)
    }

    const result = await rec.reconcile()

    const porProjeto = Object.fromEntries(result.environments.map((e) => [e.projectSlug, e]))
    expect(porProjeto['projeto-a']).toMatchObject({ status: 'falha', detalhe: 'deadlock simulado' })
    expect(porProjeto['projeto-b']).toMatchObject({ status: 'teardown_solicitado', motivo: 'prazo_maximo' })
    expect(db.holders[ambienteTesteReconcilerResourceKey('projeto-a')]).toBeUndefined()
    expect(db.holders[ambienteTesteReconcilerResourceKey('projeto-b')]).toBeUndefined()
    expect(b.ambiente_teste_status).toBe('derrubando')
  })

  it('reconcile() nunca lança: SELECT de candidatos quebrado retorna ciclo sem environments', async () => {
    const db = createFakeDb({ failOn: 'SELECT f.id, f.slug, f.project_slug' })
    const rec = criarReconciliador(db)

    await expect(rec.reconcile()).resolves.toMatchObject({ enabled: true, environments: [] })
  })

  it('SQL de claim quebrado vira falha estruturada do projeto; demais projetos seguem', async () => {
    const a = novaFunc({ id: 1, project_slug: 'projeto-a', ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - DIA), ambiente_teste_teardown_apos: data(AGORA - 1) })
    const db = createFakeDb({ funcs: [a], failOn: 'motor_queue_leadership' })
    const service = { derrubarAmbiente: vi.fn(), statusAmbiente: vi.fn() }
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments).toEqual([
      { projectSlug: 'projeto-a', status: 'falha', motivo: 'claim_falhou', detalhe: expect.stringContaining('sql_injetado_falhou') },
    ])
    expect(service.derrubarAmbiente).not.toHaveBeenCalled()
  })

  it('linha sem project_slug: skip estruturado projeto_invalido, sem lease', async () => {
    const f = novaFunc({ project_slug: '' as unknown as string, ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - DIA) })
    const db = createFakeDb({ funcs: [f] })
    const service = { derrubarAmbiente: vi.fn(), statusAmbiente: vi.fn() }
    const rec = criarReconciliador(db, { service })

    const result = await rec.reconcile()

    expect(result.environments[0]).toMatchObject({ status: 'skipped', motivo: 'projeto_invalido' })
    expect(db.seq).toEqual(['candidates'])
    expect(service.derrubarAmbiente).not.toHaveBeenCalled()
  })

  it('ciclo em andamento não se sobrepõe na mesma instância (guarda inFlight)', async () => {
    const f = novaFunc({ ambiente_teste_status: 'ativo', ambiente_teste_updated_at: data(AGORA - DIA), ambiente_teste_teardown_apos: data(AGORA - 1) })
    const db = createFakeDb({ funcs: [f], delayMs: 25 })
    const service = { derrubarAmbiente: vi.fn(async () => ({ ok: true as const, status: 'derrubando' as const })), statusAmbiente: vi.fn() }
    const rec = criarReconciliador(db, { service })

    const primeiro = rec.reconcile()
    const segundo = await rec.reconcile()
    expect(segundo).toMatchObject({ enabled: true, environments: [] })

    const primeiroResult = await primeiro
    expect(primeiroResult.environments[0]).toMatchObject({ status: 'teardown_solicitado' })
    expect(service.derrubarAmbiente).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// start/stop
// ---------------------------------------------------------------------------

describe('AmbienteTesteReconciler — start/stop (GF17)', () => {
  it('default do interval é 300_000ms; start() não duplica timer; tick chama reconcile; stop() limpa; restart retoma', async () => {
    vi.useFakeTimers()
    const db = createFakeDb()
    const rec = criarReconciliador(db)
    const spy = vi.spyOn(rec, 'reconcile')

    rec.start()
    rec.start() // idempotente: não duplica timer

    vi.advanceTimersByTime(299_999)
    expect(spy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(spy).toHaveBeenCalledTimes(1)

    rec.stop()
    rec.stop() // idempotente
    vi.advanceTimersByTime(600_000)
    expect(spy).toHaveBeenCalledTimes(1)

    rec.start()
    vi.advanceTimersByTime(300_000)
    expect(spy).toHaveBeenCalledTimes(2)
    rec.stop()
  })

  it('intervalMs configurável é respeitado pelo timer', async () => {
    vi.useFakeTimers()
    const db = createFakeDb()
    const rec = criarReconciliador(db, { intervalMs: 5_000 })
    const spy = vi.spyOn(rec, 'reconcile')

    rec.start()
    vi.advanceTimersByTime(5_000)
    expect(spy).toHaveBeenCalledTimes(1)
    rec.stop()
  })

  it('tick periódico com pool quebrado: barreira interna segura o loop (sem rejeição não tratada)', async () => {
    vi.useFakeTimers()
    const db = createFakeDb({ failOn: 'SELECT f.id, f.slug, f.project_slug' })
    const rec = criarReconciliador(db, { intervalMs: 1_000 })
    const naoTratadas: unknown[] = []
    const captura = (reason: unknown) => naoTratadas.push(reason)
    process.on('unhandledRejection', captura)
    try {
      rec.start()
      vi.advanceTimersByTime(3_000)
      await Promise.resolve()
      expect(naoTratadas).toHaveLength(0)
    } finally {
      rec.stop()
      process.off('unhandledRejection', captura)
    }
  })
})
