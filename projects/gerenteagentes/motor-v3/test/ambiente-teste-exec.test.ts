// GF17 (subtarefa 4) — AmbienteTesteService com pool stateful e adaptador SSH
// stubbed. Cobre os critérios de aceite:
//  - flag off = zero SQL em funcionalidades e zero ssh;
//  - subida exige status='em_andamento' (e funcionalidade existente);
//  - claim atômico impede dup-up concorrente (um único startUp remoto);
//  - url só é gravada após sucesso confirmado do processo remoto;
//  - falha de script → status 'erro' sem url;
//  - delete limpa TODAS as colunas do ambiente na confirmação;
//  - limites da subtarefa 1 (planejarAmbienteTeste) viram recusa com motivo
//    (limite_ambientes, sem_porta_livre) sem gravar nada.
import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  AmbienteTesteService,
  MOTOR_AMBIENTE_TESTE_ENABLED_FLAG,
  type AmbienteTesteRemoteStatus,
  type AmbienteTesteServicoConfig,
  type AmbienteTesteUpInput,
  type IAmbienteTesteRemote,
} from '../src/features/ambiente-teste-exec.js'

// ---------------------------------------------------------------------------
// Pool stateful — emula `motor_configuracoes` e `funcionalidades` com os
// GUARDS do WHERE real (affectedRows 0 em corrida), como um MySQL miniatura.
// ---------------------------------------------------------------------------

interface FakeFunc {
  id: number
  slug: string
  status: string
  ambiente_teste_url: string | null
  ambiente_teste_status: string | null
  ambiente_teste_porta_api: number | null
  ambiente_teste_porta_front: number | null
  ambiente_teste_compose_project: string | null
  ambiente_teste_commit: string | null
  ambiente_teste_teardown_apos: string | null
  ambiente_teste_updated_at: string | null
}

function novaFunc(overrides: Partial<FakeFunc> = {}): FakeFunc {
  return {
    id: 9,
    slug: 'gf17-exemplo',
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

class FakePool {
  funcs: FakeFunc[] = []
  flagValor: string | null = '1'
  /** queries que TOCAM a tabela funcionalidades (a flag é motor_configuracoes). */
  funcionalidadeQueries = 0
  connections = 0

  private responder(sql: string, params: unknown[]): unknown {
    const norm = sql.replace(/\s+/g, ' ').trim()
    if (norm.includes('FROM motor_configuracoes')) {
      return [[{ valor: this.flagValor }]]
    }
    this.funcionalidadeQueries += 1

    if (norm.startsWith('SELECT id, slug, status, ambiente_teste_url')) {
      const id = Number(params[0])
      return [this.funcs.filter((f) => f.id === id).map((f) => ({ ...f }))]
    }
    if (norm.startsWith('SELECT ambiente_teste_porta_api')) {
      const exceto = Number(params[0])
      return [
        this.funcs
          .filter((f) => f.id !== exceto && ['subindo', 'ativo', 'derrubando'].includes(f.ambiente_teste_status ?? ''))
          .map((f) => ({ ambiente_teste_porta_api: f.ambiente_teste_porta_api, ambiente_teste_porta_front: f.ambiente_teste_porta_front })),
      ]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'subindo'")) {
      const [portaApi, portaFront, compose, commit, id] = params.map((v) => v)
      const f = this.funcs.find((x) => x.id === Number(id))
      if (!f || (f.ambiente_teste_status !== null && f.ambiente_teste_status !== 'erro')) return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'subindo'
      f.ambiente_teste_porta_api = Number(portaApi)
      f.ambiente_teste_porta_front = Number(portaFront)
      f.ambiente_teste_compose_project = String(compose)
      f.ambiente_teste_commit = String(commit)
      f.ambiente_teste_updated_at = 'NOW'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'ativo'")) {
      const [url, id] = params
      const f = this.funcs.find((x) => x.id === Number(id))
      if (!f || f.ambiente_teste_status !== 'subindo') return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'ativo'
      f.ambiente_teste_url = url === null ? null : String(url)
      f.ambiente_teste_updated_at = 'NOW'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'erro'")) {
      const [id, esperado] = params
      const f = this.funcs.find((x) => x.id === Number(id))
      if (!f || f.ambiente_teste_status !== String(esperado)) return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'erro'
      f.ambiente_teste_updated_at = 'NOW'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'derrubando'")) {
      const [id] = params
      const f = this.funcs.find((x) => x.id === Number(id))
      if (!f || !['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')) return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'derrubando'
      f.ambiente_teste_updated_at = 'NOW'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_url = NULL')) {
      const [id] = params
      const f = this.funcs.find((x) => x.id === Number(id))
      if (!f || f.ambiente_teste_status !== 'derrubando') return [{ affectedRows: 0 }]
      f.ambiente_teste_url = null
      f.ambiente_teste_status = null
      f.ambiente_teste_porta_api = null
      f.ambiente_teste_porta_front = null
      f.ambiente_teste_compose_project = null
      f.ambiente_teste_commit = null
      f.ambiente_teste_teardown_apos = null
      f.ambiente_teste_updated_at = null
      return [{ affectedRows: 1 }]
    }
    throw new Error(`SQL não coberto pelo fake: ${norm.slice(0, 90)}`)
  }

  query = async (sql: string, params: unknown[] = []): Promise<unknown> => this.responder(sql, params)

  getConnection = async (): Promise<unknown> => {
    this.connections += 1
    const pool = this
    return {
      beginTransaction: async () => undefined,
      commit: async () => undefined,
      rollback: async () => undefined,
      release: () => undefined,
      query: async (sql: string, params: unknown[] = []) => pool.responder(sql, params),
    }
  }

  asPool(): Pool {
    return this as unknown as Pool
  }
}

// ---------------------------------------------------------------------------
// Adaptador remoto stubbed
// ---------------------------------------------------------------------------

interface RemoteStubState extends Partial<IAmbienteTesteRemote> {
  sha?: string | null
  statusUp?: AmbienteTesteRemoteStatus | Error
  statusDown?: AmbienteTesteRemoteStatus | Error
  throwOnUp?: boolean
  throwOnDown?: boolean
}

function criarRemoteStub(state: RemoteStubState = {}) {
  const chamadas = {
    resolveBranch: [] as Array<{ branch: string; hostRepoRoot: string }>,
    up: [] as AmbienteTesteUpInput[],
    down: [] as Array<{ slug: string }>,
    read: [] as Array<[string, 'up' | 'down']>,
  }
  const remote: IAmbienteTesteRemote = {
    resolveBranchSha: async (input) => {
      chamadas.resolveBranch.push(input)
      return state.sha === undefined ? 'a'.repeat(40) : state.sha
    },
    startUp: async (input) => {
      chamadas.up.push(input)
      if (state.throwOnUp) throw new Error('ssh: connection reset')
      return { pid: '4242', statusPath: `/tmp/biblioteca-global-amb-${input.slug}-up.status`, logPath: '' }
    },
    startDown: async (input) => {
      chamadas.down.push(input)
      if (state.throwOnDown) throw new Error('ssh: connection reset')
      return { pid: '4343', statusPath: `/tmp/biblioteca-global-amb-${input.slug}-down.status`, logPath: '' }
    },
    readStatus: async (slug, action) => {
      chamadas.read.push([slug, action])
      const alvo = action === 'up' ? state.statusUp : state.statusDown
      if (alvo instanceof Error) throw alvo
      return alvo ?? { state: 'active', status: null, diagnostic: null }
    },
    ...state,
  }
  return { remote, chamadas }
}

const LOG_SILENCioso = { info: () => undefined, warn: () => undefined }

function criarServico(
  pool: FakePool,
  remote: IAmbienteTesteRemote,
  config: Partial<AmbienteTesteServicoConfig> = {},
) {
  return new AmbienteTesteService(pool.asPool(), { remote, logger: LOG_SILENCioso, config })
}

const SUCESSO: AmbienteTesteRemoteStatus = { state: 'success', status: 'success', diagnostic: null }
const FALHA: AmbienteTesteRemoteStatus = { state: 'failed', status: 'failed:1', diagnostic: 'ERRO: ambiente de testes não subiu' }

describe('AmbienteTesteService — gate, claim e reconciliação (GF17 subtarefa 4)', () => {
  it('flag desligada = zero SQL em funcionalidades e zero ssh (subir/derrubar/status)', async () => {
    const pool = new FakePool()
    pool.flagValor = '0'
    pool.funcs = [novaFunc()]
    const { remote, chamadas } = criarRemoteStub()
    const svc = criarServico(pool, remote)

    expect(await svc.subirAmbiente(9)).toEqual({ ok: false, motivo: 'flag_desligada' })
    expect(await svc.statusAmbiente(9)).toEqual({ ok: false, motivo: 'flag_desligada' })
    expect(await svc.derrubarAmbiente(9)).toEqual({ ok: false, motivo: 'flag_desligada' })

    expect(pool.funcionalidadeQueries).toBe(0)
    expect(pool.connections).toBe(0)
    expect(chamadas.up).toHaveLength(0)
    expect(chamadas.down).toHaveLength(0)
    expect(chamadas.read).toHaveLength(0)
    expect(chamadas.resolveBranch).toHaveLength(0)
  })

  it('funcionalidade inexistente → funcionalidade_nao_encontrada sem tocar o remoto', async () => {
    const pool = new FakePool()
    const { remote, chamadas } = criarRemoteStub()
    const svc = criarServico(pool, remote)
    const r = await svc.subirAmbiente(404)
    expect(r).toEqual({ ok: false, motivo: 'funcionalidade_nao_encontrada' })
    expect(chamadas.up).toHaveLength(0)
  })

  it('subida exige status=em_andamento (concluida recusa antes de qualquer gravação)', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc({ status: 'concluida' })]
    const { remote, chamadas } = criarRemoteStub()
    const svc = criarServico(pool, remote)
    const r = await svc.subirAmbiente(9)
    expect(r).toMatchObject({ ok: false, motivo: 'funcionalidade_nao_em_andamento' })
    expect(pool.funcs[0].ambiente_teste_status).toBeNull()
    expect(chamadas.up).toHaveLength(0)
    expect(chamadas.resolveBranch).toHaveLength(0)
  })

  it('subida feliz: claim subindo com portas do plano, commit da branch, url NULL até confirmar', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc()]
    const { remote, chamadas } = criarRemoteStub({ sha: 'b'.repeat(40) })
    const svc = criarServico(pool, remote, { maxAtivos: undefined })

    const r = await svc.subirAmbiente(9)
    expect(r.ok).toBe(true)
    expect(r).toMatchObject({
      ok: true,
      status: 'subindo',
      ambiente: { portaApi: 3200, portaFront: 3201, composeProject: 'biblioteca-test-gf17-exemplo', commit: 'b'.repeat(40), url: null },
    })
    const f = pool.funcs[0]
    expect(f.ambiente_teste_status).toBe('subindo')
    expect(f.ambiente_teste_url).toBeNull()
    expect(f.ambiente_teste_porta_api).toBe(3200)
    expect(f.ambiente_teste_compose_project).toBe('biblioteca-test-gf17-exemplo')
    expect(chamadas.resolveBranch[0].branch).toBe('feat/gf17-exemplo')
    expect(chamadas.up).toHaveLength(1)
    expect(chamadas.up[0]).toMatchObject({ slug: 'gf17-exemplo', portaApi: 3200, portaFront: 3201, mysqlPort: '3308' })
  })

  it('claim atômico: duas subidas concorrentes disparam UM único startUp', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc()]
    const { remote, chamadas } = criarRemoteStub()
    const svc = criarServico(pool, remote)

    const [a, b] = await Promise.all([svc.subirAmbiente(9), svc.subirAmbiente(9)])
    const okCount = [a, b].filter((r) => r.ok).length
    expect(okCount).toBe(1)
    expect(chamadas.up).toHaveLength(1)
    const recusada = [a, b].find((r) => !r.ok)
    expect(recusada).toMatchObject({ ok: false, motivo: 'ambiente_ja_ativo' })
    expect(pool.funcs[0].ambiente_teste_status).toBe('subindo')
  })

  it('branch feat/<slug> ilegível → branch_nao_resolvivel sem claim', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc()]
    const { remote, chamadas } = criarRemoteStub({ sha: null })
    const svc = criarServico(pool, remote)
    const r = await svc.subirAmbiente(9)
    expect(r).toMatchObject({ ok: false, motivo: 'branch_nao_resolvivel' })
    expect(pool.funcs[0].ambiente_teste_status).toBeNull()
    expect(chamadas.up).toHaveLength(0)
  })

  it('limites do plano viram recusa motivada sem gravar (limite_ambientes / sem_porta_livre)', async () => {
    // limite: maxAtivos=2 com dois ambientes ativos no banco
    const pool = new FakePool()
    pool.funcs = [
      novaFunc(),
      novaFunc({ id: 10, slug: 'irma-1', ambiente_teste_status: 'ativo', ambiente_teste_porta_api: 3200, ambiente_teste_porta_front: 3201 }),
      novaFunc({ id: 11, slug: 'irma-2', ambiente_teste_status: 'ativo', ambiente_teste_porta_api: 3202, ambiente_teste_porta_front: 3203 }),
    ]
    const { remote, chamadas } = criarRemoteStub()
    const svc = criarServico(pool, remote, { maxAtivos: 2 })
    const r = await svc.subirAmbiente(9)
    expect(r).toMatchObject({ ok: false, motivo: 'limite_ambientes' })
    expect(pool.funcs[0].ambiente_teste_status).toBeNull()
    expect(chamadas.up).toHaveLength(0)

    // sem_porta_livre: faixa de 1 porta não comporta um par
    const pool2 = new FakePool()
    pool2.funcs = [novaFunc()]
    const stub2 = criarRemoteStub()
    const svc2 = criarServico(pool2, stub2.remote, { basePort: 3200, rangeMax: 3200, maxAtivos: undefined })
    const r2 = await svc2.subirAmbiente(9)
    expect(r2).toMatchObject({ ok: false, motivo: 'sem_porta_livre' })
    expect(pool2.funcs[0].ambiente_teste_status).toBeNull()
    expect(stub2.chamadas.up).toHaveLength(0)

    // portas ocupadas deslocam o par (3200/3201 reservadas → 3202/3203)
    const pool3 = new FakePool()
    pool3.funcs = [
      novaFunc(),
      novaFunc({ id: 12, slug: 'vizinha', ambiente_teste_status: 'ativo', ambiente_teste_porta_api: 3200, ambiente_teste_porta_front: 3201 }),
    ]
    const stub3 = criarRemoteStub()
    const svc3 = criarServico(pool3, stub3.remote, { maxAtivos: undefined })
    const r3 = await svc3.subirAmbiente(9)
    expect(r3.ok).toBe(true)
    expect(r3).toMatchObject({ ambiente: { portaApi: 3202, portaFront: 3203 } })
  })

  it('falha ao disparar o remoto → status erro, sem url', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc()]
    const { remote } = criarRemoteStub({ throwOnUp: true })
    const svc = criarServico(pool, remote)
    const r = await svc.subirAmbiente(9)
    expect(r).toMatchObject({ ok: false, motivo: 'execucao_remota_falhou' })
    const f = pool.funcs[0]
    expect(f.ambiente_teste_status).toBe('erro')
    expect(f.ambiente_teste_url).toBeNull()
  })

  it('GET reconcilia subindo→ativo gravando a url do plano SOMENTE no sucesso', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc({ ambiente_teste_status: 'subindo', ambiente_teste_porta_api: 3200, ambiente_teste_porta_front: 3201, ambiente_teste_compose_project: 'biblioteca-test-gf17-exemplo', ambiente_teste_commit: 'c'.repeat(40) })]
    const { remote, chamadas } = criarRemoteStub({ statusUp: SUCESSO })
    const svc = criarServico(pool, remote, { urlHost: 'host.docker.internal' })

    const r = await svc.statusAmbiente(9)
    expect(r.ok).toBe(true)
    expect(r).toMatchObject({ status: 'ativo', url: 'http://host.docker.internal:3201/', reconciliado: true })
    expect(pool.funcs[0].ambiente_teste_url).toBe('http://host.docker.internal:3201/')
    expect(chamadas.read).toEqual([['gf17-exemplo', 'up']])

    // novo GET em ativo não consulta o remoto
    chamadas.read.length = 0
    const r2 = await svc.statusAmbiente(9)
    expect(r2).toMatchObject({ status: 'ativo', reconciliado: false })
    expect(chamadas.read).toHaveLength(0)
  })

  it('GET reconcilia subindo→erro na falha do script (sem url); ativo não terminal não transiciona', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc({ ambiente_teste_status: 'subindo', ambiente_teste_porta_api: 3200, ambiente_teste_porta_front: 3201 })]
    const { remote } = criarRemoteStub({ statusUp: FALHA })
    const svc = criarServico(pool, remote)
    const r = await svc.statusAmbiente(9)
    expect(r).toMatchObject({ ok: true, status: 'erro', reconciliado: true, progresso: FALHA.diagnostic })
    expect(pool.funcs[0].ambiente_teste_status).toBe('erro')
    expect(pool.funcs[0].ambiente_teste_url).toBeNull()

    // em voo (active) → permanece subindo, sem escrita
    const pool2 = new FakePool()
    pool2.funcs = [novaFunc({ ambiente_teste_status: 'subindo', ambiente_teste_porta_api: 3200, ambiente_teste_porta_front: 3201 })]
    const svc2 = criarServico(pool2, criarRemoteStub({ statusUp: { state: 'active', status: null, diagnostic: 'construindo imagens' } }).remote)
    const r2 = await svc2.statusAmbiente(9)
    expect(r2).toMatchObject({ status: 'subindo', reconciliado: false, progresso: 'construindo imagens' })
    expect(pool2.funcs[0].ambiente_teste_status).toBe('subindo')

    // erro transitório de leitura (ssh fora) → NÃO transiciona
    const pool3 = new FakePool()
    pool3.funcs = [novaFunc({ ambiente_teste_status: 'subindo', ambiente_teste_porta_api: 3200, ambiente_teste_porta_front: 3201 })]
    const svc3 = criarServico(pool3, criarRemoteStub({ statusUp: new Error('ssh timeout') }).remote)
    const r3 = await svc3.statusAmbiente(9)
    expect(r3).toMatchObject({ status: 'subindo', reconciliado: false })
    expect(pool3.funcs[0].ambiente_teste_status).toBe('subindo')
  })

  it('derrubar: claim derrubando; GET confirma down → TODAS as colunas limpas', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc({
      ambiente_teste_status: 'ativo',
      ambiente_teste_url: 'http://host.docker.internal:3201/',
      ambiente_teste_porta_api: 3200,
      ambiente_teste_porta_front: 3201,
      ambiente_teste_compose_project: 'biblioteca-test-gf17-exemplo',
      ambiente_teste_commit: 'd'.repeat(40),
      ambiente_teste_teardown_apos: '2026-12-10 00:00:00',
      ambiente_teste_updated_at: '2026-12-04 12:00:00',
    })]
    const { remote, chamadas } = criarRemoteStub({ statusDown: { state: 'active', status: null, diagnostic: 'derrubando' } })
    const svc = criarServico(pool, remote)

    const d = await svc.derrubarAmbiente(9, { motivo: 'usuario' })
    expect(d).toMatchObject({ ok: true, status: 'derrubando' })
    expect(pool.funcs[0].ambiente_teste_status).toBe('derrubando')
    expect(chamadas.down).toHaveLength(1)

    // idempotência: segundo DELETE não re-dispara o down
    const d2 = await svc.derrubarAmbiente(9)
    expect(d2).toMatchObject({ ok: true, status: 'derrubando', emCurso: true })
    expect(chamadas.down).toHaveLength(1)

    // GET em derrubando com processo ativo: não transiciona
    const g1 = await svc.statusAmbiente(9)
    expect(g1).toMatchObject({ status: 'derrubando', reconciliado: false })

    // confirma sucesso → limpeza total
    const svcOk = criarServico(pool, criarRemoteStub({ statusDown: SUCESSO }).remote)
    const g2 = await svcOk.statusAmbiente(9)
    expect(g2).toMatchObject({ ok: true, status: null, url: null, reconciliado: true })
    const f = pool.funcs[0]
    expect(f).toMatchObject({
      ambiente_teste_status: null,
      ambiente_teste_url: null,
      ambiente_teste_porta_api: null,
      ambiente_teste_porta_front: null,
      ambiente_teste_compose_project: null,
      ambiente_teste_commit: null,
      ambiente_teste_teardown_apos: null,
      ambiente_teste_updated_at: null,
    })
  })

  it('derrubar sem ambiente → sem_ambiente; falha do down → erro com colunas preservadas e retry', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc()]
    const { remote } = criarRemoteStub()
    const svc = criarServico(pool, remote)
    expect(await svc.derrubarAmbiente(9)).toEqual({ ok: false, motivo: 'sem_ambiente' })

    pool.funcs[0].ambiente_teste_status = 'ativo'
    pool.funcs[0].ambiente_teste_porta_api = 3200
    const svcFail = criarServico(pool, criarRemoteStub({ statusDown: FALHA }).remote)
    const d0 = await svcFail.derrubarAmbiente(9)
    expect(d0.ok).toBe(true)
    const g = await svcFail.statusAmbiente(9)
    expect(g).toMatchObject({ status: 'erro', reconciliado: true })
    // colunas preservadas para retry (portas continuam reservadas)
    expect(pool.funcs[0].ambiente_teste_porta_api).toBe(3200)
    // retry continua possível a partir de 'erro'
    const d = await svcFail.derrubarAmbiente(9)
    expect(d.ok).toBe(true)
    expect(pool.funcs[0].ambiente_teste_status).toBe('derrubando')
  })

  it('subida a partir de erro anterior é permitida (claim WHERE NULL OR erro) e reaproveita portas livres', async () => {
    const pool = new FakePool()
    pool.funcs = [novaFunc({ ambiente_teste_status: 'erro', ambiente_teste_porta_api: null, ambiente_teste_porta_front: null })]
    const { remote, chamadas } = criarRemoteStub()
    const svc = criarServico(pool, remote)
    const r = await svc.subirAmbiente(9)
    expect(r.ok).toBe(true)
    expect(chamadas.up).toHaveLength(1)
    expect(pool.funcs[0].ambiente_teste_status).toBe('subindo')
  })

  it('flag canônica exposta', () => {
    expect(MOTOR_AMBIENTE_TESTE_ENABLED_FLAG).toBe('MOTOR_AMBIENTE_TESTE_ENABLED')
  })
})
