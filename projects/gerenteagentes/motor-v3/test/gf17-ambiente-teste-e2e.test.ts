/**
 * GF17 (subtarefa 7) — e2e ponta a ponta do ambiente de testes por
 * funcionalidade: git REAL (repo temporário + branches `feat/*`), script REAL
 * `scripts/ambiente-teste.sh` executado via wrapper canônico do adaptador
 * (status/log/pid), docker/ss/curl/npm stubados de forma STATEFUL (o stub
 * registra "containers" e "listeners" por compose project, então o
 * `ss -ltn` do script vê as portas do ambiente enquanto ele está de pé) e
 * pool fake stateful cobrindo também o SQL do reconciliador (carencia,
 * prazo maximo, lease de integração).
 *
 * Cobre os três critérios de aceite da subtarefa:
 *   1) criar funcionalidade em_andamento com feat → subir ambiente
 *      (plan→script up→ativo+url) → derrubar sob demanda → tudo limpo;
 *   2) cenário concluída → carência → reconciliador derruba (regras (a)/(b)
 *      do AmbienteTesteReconciler com relógio injetado);
 *   3) snapshot "produção intocada": a lista de comandos docker emitidos no
 *      stub contém EXCLUSIVAMENTE o compose project dedicado
 *      (`biblioteca-test-*`) e nenhuma porta/estado dos slots azul/verde
 *      (3010/3011/3003/5174/5175/6280, blue-green) foi referenciada em
 *      comando algum do fluxo (host incluído).
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { AmbienteTesteService, RemoteAmbienteTesteDeployer } from '../src/features/ambiente-teste-exec.js'
import { AmbienteTesteReconciler, ambienteTesteReconcilerResourceKey } from '../src/features/ambiente-teste-reconciler.js'
import { RESERVADAS_PROD } from '../src/features/ambiente-teste-plan.js'

const execFileAsync = promisify(execFile)

const SCRIPT_REAL = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../../scripts/ambiente-teste.sh',
)

const MS_POR_DIA = 86_400_000

/** Portas/estado dos slots de produção que NUNCA podem aparecer em comando. */
const PRODUCAO_PROIBIDA = [
  'biblioteca-blue', 'biblioteca-green', 'blue-green', 'deploy-blue-green',
  ':3010', ':3011', ':3003', ':5174', ':5175', ':6280',
  'STATE_FILE', 'active=blue', 'active=green',
] as const

// ---------------------------------------------------------------------------
// Pool stateful: serviço GF17 + reconciliador (carencia/prazo) + lease
// ---------------------------------------------------------------------------

interface Row {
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

interface Lease { holder: string; expiresAt: number }

class FakePool {
  funcs: Row[] = []
  leases = new Map<string, Lease>()
  query = async (sql: string, params: unknown[] = []): Promise<unknown> => this.dispatch(sql, params)
  getConnection = async (): Promise<unknown> => ({
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
    query: async (sql: string, params: unknown[] = []) => this.dispatch(sql, params),
  })
  asPool(): Pool { return this as unknown as Pool }

  private dispatch(sql: string, params: unknown[]): unknown {
    const norm = sql.replace(/\s+/g, ' ').trim()
    if (norm.includes('FROM motor_configuracoes')) return [[{ valor: '1' }]]

    // --- reconciliador: lease de integração (mesmo contrato do QueueLeadership)
    if (norm.startsWith('INSERT INTO motor_queue_leadership')) {
      const key = String(params[0])
      const holder = String(params[1])
      const ttlMs = Math.max(1, Number(params[2])) * 1000
      const atual = this.leases.get(key)
      if (!atual || atual.expiresAt < Date.now() || atual.holder === holder) {
        this.leases.set(key, { holder, expiresAt: Date.now() + ttlMs })
      }
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const lease = this.leases.get(String(params[0]))
      return lease && lease.expiresAt >= Date.now() ? [[{ holder_id: lease.holder }]] : [[]]
    }
    if (norm.startsWith('UPDATE motor_queue_leadership')) {
      const lease = this.leases.get(String(params[0]))
      if (lease && lease.holder === String(params[1])) lease.expiresAt = Date.now() - 1
      return [{ affectedRows: lease ? 1 : 0 }]
    }

    // --- reconciliador: candidatos com ambiente registrado
    if (norm.startsWith('SELECT f.id, f.slug, f.project_slug')) {
      return [this.funcs
        .filter((f) => ['subindo', 'ativo', 'derrubando', 'erro'].includes(f.ambiente_teste_status ?? ''))
        .map((f) => ({
          id: f.id, slug: f.slug, project_slug: f.project_slug, funcionalidade_status: f.status,
          ambiente_teste_status: f.ambiente_teste_status,
          ambiente_teste_teardown_apos: f.ambiente_teste_teardown_apos,
          ambiente_teste_updated_at: f.ambiente_teste_updated_at,
        }))
        .sort((a, b) => String(a.project_slug).localeCompare(String(b.project_slug)) || a.id - b.id)]
    }
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_teardown_apos = ? WHERE id = ? AND ambiente_teste_teardown_apos IS NULL AND ambiente_teste_status')) {
      // (a) carencia: só grava se prazo ainda NULL e estado elegível
      const f = this.funcs.find((x) => x.id === Number(params[1]))
      if (!f || f.ambiente_teste_teardown_apos !== null
        || !['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')) return [{ affectedRows: 0 }]
      f.ambiente_teste_teardown_apos = new Date(params[0] as number | string)
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_teardown_apos = ? WHERE id = ? AND ambiente_teste_teardown_apos IS NULL AND ambiente_teste_updated_at = ?')) {
      // (b) prazo maximo: CAS em updated_at (não reabre prazo registrado)
      const f = this.funcs.find((x) => x.id === Number(params[1]))
      if (!f || f.ambiente_teste_teardown_apos !== null
        || !['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')
        || f.ambiente_teste_updated_at?.getTime() !== new Date(params[2] as number | string).getTime()) return [{ affectedRows: 0 }]
      f.ambiente_teste_teardown_apos = new Date(params[0] as number | string)
      return [{ affectedRows: 1 }]
    }

    // --- serviço GF17 (mesmos guards da subtarefa 4)
    if (norm.startsWith('SELECT id, slug, status, ambiente_teste_url')) {
      return [this.funcs.filter((f) => f.id === Number(params[0])).map((f) => ({ ...f }))]
    }
    if (norm.startsWith('SELECT ambiente_teste_porta_api')) {
      return [this.funcs
        .filter((f) => f.id !== Number(params[0]) && ['subindo', 'ativo', 'derrubando'].includes(f.ambiente_teste_status ?? ''))
        .map((f) => ({ ambiente_teste_porta_api: f.ambiente_teste_porta_api, ambiente_teste_porta_front: f.ambiente_teste_porta_front }))]
    }
    const alvo = norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'subindo'")
      ? Number(params[4])
      : norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'ativo'")
        ? Number(params[1])
        : Number(params[0])
    const f = this.funcs.find((x) => x.id === alvo)
    if (!f) return [{ affectedRows: 0 }]
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'subindo'")) {
      if (f.ambiente_teste_status !== null && f.ambiente_teste_status !== 'erro') return [{ affectedRows: 0 }]
      f.ambiente_teste_porta_api = Number(params[0])
      f.ambiente_teste_porta_front = Number(params[1])
      f.ambiente_teste_compose_project = String(params[2])
      f.ambiente_teste_commit = String(params[3])
      f.ambiente_teste_status = 'subindo'
      f.ambiente_teste_updated_at = new Date()
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'ativo'")) {
      if (f.ambiente_teste_status !== 'subindo') return [{ affectedRows: 0 }]
      f.ambiente_teste_url = params[0] === null ? null : String(params[0])
      f.ambiente_teste_status = 'ativo'
      f.ambiente_teste_updated_at = new Date()
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'erro'")) {
      if (f.ambiente_teste_status !== String(params[1])) return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'erro'
      f.ambiente_teste_updated_at = new Date()
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'derrubando'")) {
      if (!['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')) return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'derrubando'
      f.ambiente_teste_updated_at = new Date()
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_url = NULL')) {
      if (f.ambiente_teste_status !== 'derrubando') return [{ affectedRows: 0 }]
      Object.assign(f, {
        ambiente_teste_url: null, ambiente_teste_status: null, ambiente_teste_porta_api: null,
        ambiente_teste_porta_front: null, ambiente_teste_compose_project: null, ambiente_teste_commit: null,
        ambiente_teste_teardown_apos: null, ambiente_teste_updated_at: null,
      })
      return [{ affectedRows: 1 }]
    }
    throw new Error(`SQL fora do fake: ${norm.slice(0, 90)}`)
  }
}

// ---------------------------------------------------------------------------
// Ambiente do e2e: repo git temporário + stubs stateful no PATH
// ---------------------------------------------------------------------------

let tmpRoot = ''
let remoteStateDirAnterior: string | undefined
let repoRoot = ''
let stubBin = ''
let stateDir = ''
let ambienteRoot = ''
let dockerLog = ''
let fakeHome = ''
const comandosHost: string[] = [] // toda string de comando enviada ao "host"

async function escreverStub(nome: string, conteudo: string): Promise<void> {
  await fs.writeFile(path.join(stubBin, nome), conteudo, { mode: 0o755 })
}

async function git(args: string[], cwd: string): Promise<void> {
  await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@local', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@local' },
  })
}

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gf17-e2e-7-'))
  // Isolamento do estado remoto (status/pid/log do wrapper): os caminhos são
  // fixos por slug em /tmp; sem isto, gates paralelos rodando este mesmo e2e
  // colidem (rm -f de um start apaga o status do outro; success alheio
  // confirma 'ativo' cedo demais). Incidente gate 4415 / tarefa 1547.
  remoteStateDirAnterior = process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR
  process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR = tmpRoot
  repoRoot = path.join(tmpRoot, 'repo')
  stubBin = path.join(tmpRoot, 'bin')
  stateDir = path.join(tmpRoot, 'state')
  ambienteRoot = path.join(tmpRoot, 'ambientede')
  dockerLog = path.join(tmpRoot, 'docker.log')
  fakeHome = path.join(tmpRoot, 'fakehome')
  await fs.mkdir(repoRoot)
  await fs.mkdir(stubBin)
  await fs.mkdir(stateDir)
  await fs.mkdir(ambienteRoot)
  await fs.mkdir(fakeHome)

  // git REAL: duas branches feat (uma por cenário) com commits próprios
  await git(['init', '-q', '-b', 'main'], repoRoot)
  await fs.writeFile(path.join(repoRoot, 'README.md'), 'base\n')
  await git(['add', '.'], repoRoot)
  await git(['commit', '-qm', 'base'], repoRoot)
  await git(['checkout', '-qb', 'feat/gf17-cadeia'], repoRoot)
  await fs.writeFile(path.join(repoRoot, 'FEATURE-A.md'), 'a\n')
  await git(['add', '.'], repoRoot)
  await git(['commit', '-qm', 'feat-a'], repoRoot)
  await git(['checkout', '-qb', 'feat/gf17-carencia', 'main'], repoRoot)
  await fs.writeFile(path.join(repoRoot, 'FEATURE-B.md'), 'b\n')
  await git(['add', '.'], repoRoot)
  await git(['commit', '-qm', 'feat-b'], repoRoot)
  await git(['checkout', '-q', 'feat/gf17-cadeia'], repoRoot)

  // docker STATEFUL: `compose up` grava "containers"/"listeners"; `down` apaga.
  // O subcomando do compose vem DEPOIS das flags (-p/-f), então é Localizado por varredura.
  const stubDocker = [
    '#!/usr/bin/env bash',
    `echo "docker $*" >> ${dockerLog}`,
    'STATE=' + stateDir,
    'proj=""; arq=""; sub=""; pending=0; lastflag=""',
    'for w in "$@"; do',
    '  if [ "$pending" = 1 ]; then',
    '    case "$lastflag" in -p|--project-name) proj="$w" ;; -f|--project-directory|--env-file) arq="$w" ;; esac',
    '    pending=0; continue',
    '  fi',
    '  case "$w" in',
    '    -p|--project-name|-f|--project-directory|--env-file|--profile) pending=1; lastflag="$w" ;;',
    '    compose) : ;;',
    '    -*) : ;;',
    '    *) [ -z "$sub" ] && sub="$w" ;;',
    '  esac',
    'done',
    'case "$1" in',
    '  compose)',
    '    case "$sub" in',
    '      build|up)',
    '        if [ -n "$arq" ] && [ -f "$arq" ]; then',
    "          grep -oE '\"[0-9]+:(3001|80)\"' \"$arq\" | tr -d '\"' | cut -d: -f1 | sort -u > \"$STATE/ports-$proj\" 2>/dev/null || true",
    '        fi',
    '        if [ "$sub" = "up" ]; then : > "$STATE/up-$proj"; cat "$STATE/ports-$proj" 2>/dev/null >> "$STATE/listeners"; fi',
    '        exit 0 ;;',
    '      down)',
    '        : > "$STATE/down-$proj"',
    '        rm -f "$STATE/up-$proj"',
    '        if [ -f "$STATE/ports-$proj" ]; then',
    '          while read -r pp; do sed -i "/^$pp$/d" "$STATE/listeners" 2>/dev/null || true; done < "$STATE/ports-$proj"',
    '          rm -f "$STATE/ports-$proj"',
    '        fi',
    '        exit 0 ;;',
    '      *) exit 0 ;;',
    '    esac ;;',
    '  ps)',
    '    filt=""; for a in "$@"; do case "$a" in *com.docker.compose.project=*) filt="${a##*=}";; esac; done',
    '    if [ -n "$filt" ] && [ -f "$STATE/up-$filt" ]; then echo "cafe00000001"; fi',
    '    exit 0 ;;',
    '  inspect) exit 1 ;;',
    '  rm) exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n')
  await escreverStub('docker', stubDocker)
  await escreverStub('ss', [
    '#!/usr/bin/env bash',
    'echo "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process"',
    `while read -r p; do [ -n "$p" ] && echo "LISTEN 0 4096 0.0.0.0:$p 0.0.0.0:* users:((\\"docker-proxy\\"))"; done < ${stateDir}/listeners 2>/dev/null || true`,
  ].join('\n'))
  await escreverStub('curl', ['#!/usr/bin/env bash', 'echo -n 200'].join('\n'))
  await escreverStub('npm', ['#!/usr/bin/env bash', 'exit 0'].join('\n'))
  await fs.writeFile(path.join(stateDir, 'listeners'), '')

  await fs.writeFile(
    path.join(fakeHome, '.bash_profile'),
    `export PATH=${stubBin}:$PATH\nexport AMBIENTE_TESTE_ROOT=${ambienteRoot}\n`,
  )
}, 120_000)

afterAll(async () => {
  if (remoteStateDirAnterior === undefined) delete process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR
  else process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR = remoteStateDirAnterior
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true })
})

function criarExecLocal() {
  return async (command: string): Promise<{ stdout: string }> => {
    comandosHost.push(command)
    const { stdout } = await execFileAsync(
      'bash',
      ['-c', `export PATH=${stubBin}:${process.env.PATH ?? ''}; export HOME=${fakeHome}; export AMBIENTE_TESTE_ROOT=${ambienteRoot}; ${command}`],
      { encoding: 'utf8', timeout: 60_000 },
    )
    return { stdout }
  }
}

async function esperar<T>(leitura: () => Promise<T>, pronto: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const inicio = Date.now()
  let ultimo: T
  for (;;) {
    ultimo = await leitura()
    if (pronto(ultimo as never)) return ultimo
    if (Date.now() - inicio > timeoutMs) throw new Error(`timeout aguardando estado do ambiente: ${JSON.stringify(ultimo)}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

function linha(slug: string): Row {
  return {
    id: slug === 'gf17-cadeia' ? 77 : 78, slug, project_slug: 'gerenteagentes', status: 'em_andamento',
    ambiente_teste_url: null, ambiente_teste_status: null, ambiente_teste_porta_api: null,
    ambiente_teste_porta_front: null, ambiente_teste_compose_project: null,
    ambiente_teste_commit: null, ambiente_teste_teardown_apos: null, ambiente_teste_updated_at: null,
  }
}

// ---------------------------------------------------------------------------
// Fluxo completo
// ---------------------------------------------------------------------------

describe('GF17 e2e (subtarefa 7) — subida, derrubada manual, carencia via reconciliador e produção intocada', () => {
  it('executa o ciclo de vida completo com script real + stubs stateful, sem tocar blue/green', async () => {
    const pool = new FakePool()
    pool.funcs = [linha('gf17-cadeia'), linha('gf17-carencia')]
    pool.funcs[1].id = 78

    const remote = new RemoteAmbienteTesteDeployer(undefined, undefined, 60_000, criarExecLocal())
    const svc = new AmbienteTesteService(pool.asPool(), {
      remote,
      config: { hostRepoRoot: repoRoot, scriptPath: SCRIPT_REAL, urlHost: 'host.docker.internal', maxAtivos: 3 },
      logger: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
    })
    let relogio = Date.now()
    const reconciler = new AmbienteTesteReconciler(pool.asPool(), {
      service: svc, graceDays: 2, maxAgeDays: 7, instanceId: 'e2e-s7',
      now: () => relogio,
      logger: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
    })

    // ===== 1) subida sob demanda (plan → script up → ativo + url) ==========
    const subida = await svc.subirAmbiente(77)
    expect(subida.ok).toBe(true)
    if (!subida.ok) throw new Error(subida.motivo)
    expect(subida.status).toBe('subindo')
    expect(subida.ambiente.url).toBeNull()
    const portaA = subida.ambiente.portaApi
    const frontA = subida.ambiente.portaFront
    expect(subida.ambiente.composeProject).toBe('biblioteca-test-gf17-cadeia')
    expect(subida.ambiente.commit).toMatch(/^[0-9a-f]{7,64}$/)

    const ativo = await esperar(
      () => svc.statusAmbiente(77),
      (r) => r.ok && ((r as { status?: string }).status === 'ativo' || (r as { status?: string }).status === 'erro'),
    )
    expect(ativo.ok && (ativo as { status: string }).status).toBe('ativo')
    const urlEsperada = `http://host.docker.internal:${frontA}/`
    expect((ativo as { url: string | null }).url).toBe(urlEsperada)
    expect(pool.funcs[0].ambiente_teste_url).toBe(urlEsperada)

    // stub stateful: ambiente "de pé" segura as portas próprias
    const listenersDurante = (await fs.readFile(path.join(stateDir, 'listeners'), 'utf8'))
      .split('\n').map((l) => l.trim()).filter(Boolean)
    expect(listenersDurante.sort()).toEqual([String(portaA), String(frontA)].sort())

    // ===== 2) derrubada sob demanda → tudo limpo ============================
    const derrubada = await svc.derrubarAmbiente(77, { motivo: 'usuario' })
    expect(derrubada).toMatchObject({ ok: true, status: 'derrubando' })

    const limpo = await esperar(
      () => svc.statusAmbiente(77),
      (r) => r.ok && (r as { status: string | null }).status === null,
    )
    expect(limpo.ok && (limpo as { reconciliado?: boolean }).reconciliado).toBe(true)
    expect(pool.funcs[0]).toMatchObject({
      ambiente_teste_status: null, ambiente_teste_url: null, ambiente_teste_porta_api: null,
      ambiente_teste_porta_front: null, ambiente_teste_compose_project: null,
      ambiente_teste_commit: null, ambiente_teste_teardown_apos: null, ambiente_teste_updated_at: null,
    })
    const listenersAposDown = (await fs.readFile(path.join(stateDir, 'listeners'), 'utf8')).trim()
    expect(listenersAposDown).toBe('')
    await expect(fs.stat(path.join(ambienteRoot, 'gf17-cadeia'))).rejects.toThrow()

    // ===== 3) concluída → carência → reconciliador derruba ==================
    const subidaB = await svc.subirAmbiente(78)
    expect(subidaB.ok).toBe(true)
    if (!subidaB.ok) throw new Error(subidaB.motivo)
    await esperar(
      () => svc.statusAmbiente(78),
      (r) => r.ok && (r as { status?: string }).status === 'ativo',
    )
    expect(pool.funcs[1].ambiente_teste_teardown_apos).toBeNull()

    // funcionalidade concluída → ciclo 1 marca a carência (idempotente)
    pool.funcs[1].status = 'concluida'
    relogio = Date.now()
    const ciclo1 = await reconciler.reconcile()
    const entry1 = ciclo1.environments.find((e) => e.funcionalidadeId === 78)
    expect(entry1).toMatchObject({ status: 'carencia_definida', motivo: 'grace_2d' })
    const prazo = pool.funcs[1].ambiente_teste_teardown_apos
    expect(prazo).not.toBeNull()
    expect((prazo as Date).getTime()).toBeGreaterThanOrEqual(relogio + 2 * MS_POR_DIA - 5_000)

    // ciclo repetido não empurra o prazo (idempotência da carencia)
    const ciclo1b = await reconciler.reconcile()
    // prazo no futuro → fall-through sem ação; o contrato de idempotência é o
    // prazo NÃO ter mudado (UPDATE_CARENCIA tem WHERE teardown_apos IS NULL).
    expect(ciclo1b.environments.find((e) => e.funcionalidadeId === 78)).toMatchObject({ status: 'nenhuma_acao' })
    expect(pool.funcs[1].ambiente_teste_teardown_apos).toEqual(prazo)

    // vence a carência → ciclo 2 derruba (regra b, motivo concluida_carencia)
    relogio = (prazo as Date).getTime() + 60_000
    const ciclo2 = await reconciler.reconcile()
    expect(ciclo2.environments.find((e) => e.funcionalidadeId === 78)).toMatchObject({
      status: 'teardown_solicitado', motivo: 'concluida_carencia',
    })
    expect(pool.funcs[1].ambiente_teste_status).toBe('derrubando')

    // a reconciliação do GET conclui a limpeza (estado final)
    const limpoB = await esperar(
      () => svc.statusAmbiente(78),
      (r) => r.ok && (r as { status: string | null }).status === null,
    )
    expect(limpoB.ok && (limpoB as { status: string | null }).status).toBe(null)
    expect(pool.funcs[1].ambiente_teste_url).toBeNull()
    expect(pool.funcs[1].ambiente_teste_teardown_apos).toBeNull()
    // lease do reconciliador sempre devolvido no fim do ciclo
    const lease = pool.leases.get(ambienteTesteReconcilerResourceKey('gerenteagentes'))
    expect(!lease || lease.expiresAt < Date.now()).toBe(true)

    // ===== 4) snapshot "produção intocada" ===================================
    const dockerLogTxt = (await fs.readFile(dockerLog, 'utf8')).trim().split('\n')
    expect(dockerLogTxt.length).toBeGreaterThan(0)
    const projetos = new Set<string>()
    for (const linhaCmd of dockerLogTxt) {
      if (linhaCmd.includes('compose')) {
        const m = linhaCmd.match(/-p (\S+)/)
        expect(m, `compose sem -p: ${linhaCmd}`).not.toBeNull()
        projetos.add(m![1])
        // todo compose invocado pertence a um projeto dedicado
        expect(linhaCmd).toMatch(/-p biblioteca-test-[a-z0-9][a-z0-9-]*\b/)
      }
      if (linhaCmd.includes('ps -aq')) {
        expect(linhaCmd).toMatch(/--filter label=com\.docker\.compose\.project=biblioteca-test-[a-z0-9-]+/)
      }
    }
    // exclusivamente os dois projetos do teste
    expect([...projetos].sort()).toEqual(['biblioteca-test-gf17-cadeia', 'biblioteca-test-gf17-carencia'])

    // nenhuma porta/estado de produção em COMANDO ALGUM (host incluído)
    const auditados = [...dockerLogTxt, ...comandosHost]
    for (const texto of auditados) {
      for (const proibido of PRODUCAO_PROIBIDA) {
        expect(texto, `referência a produção (${proibido}) em: ${texto.slice(0, 120)}`).not.toContain(proibido)
      }
    }
    // portas dos slots azuis/verdes nunca foram usadas pelo ambiente
    expect(RESERVADAS_PROD.has(portaA)).toBe(false)
    expect(RESERVADAS_PROD.has(frontA)).toBe(false)
    expect(portaA % 2).toBe(0)
    expect(frontA).toBe(portaA + 1)
  }, 180_000)
})
