/**
 * GF17 (subtarefa 4) — e2e do ambiente de testes com o script REAL
 * `scripts/ambiente-teste.sh`. O adaptador remoto usa o wrapper canônico de
 * status/log/pid, mas executa LOCALMENTE (sema `exec` injetada) com docker,
 * ss, curl e npm stubados no PATH e um repositório git temporário com a
 * branch `feat/gf17-e2e`. Fluxo validado (critério de aceite):
 *   POST subir → 'subindo' → reconciliação do status file → 'ativo' +
 *   url == plano;  DELETE → 'derrubando' → confirmação → colunas limpas.
 * Segurança R5: todo docker compose invocado pertence a
 * `biblioteca-test-<slug>` — nada de blue/green.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { AmbienteTesteService, RemoteAmbienteTesteDeployer, type AmbienteTesteServicoConfig } from '../src/features/ambiente-teste-exec.js'
import { planejarAmbienteTeste } from '../src/features/ambiente-teste-plan.js'

const execFileAsync = promisify(execFile)

const SCRIPT_REAL = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../../scripts/ambiente-teste.sh',
)

// ---------------------------------------------------------------------------
// Pool stateful mínimo (mesmos guards SQL do teste unitário)
// ---------------------------------------------------------------------------

interface Row {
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

class FakePool {
  funcs: Row[] = []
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
      f.ambiente_teste_updated_at = 'NOW'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'ativo'")) {
      if (f.ambiente_teste_status !== 'subindo') return [{ affectedRows: 0 }]
      f.ambiente_teste_url = params[0] === null ? null : String(params[0])
      f.ambiente_teste_status = 'ativo'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'erro'")) {
      if (f.ambiente_teste_status !== String(params[1])) return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'erro'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith("UPDATE funcionalidades SET ambiente_teste_status = 'derrubando'")) {
      if (!['subindo', 'ativo', 'erro'].includes(f.ambiente_teste_status ?? '')) return [{ affectedRows: 0 }]
      f.ambiente_teste_status = 'derrubando'
      return [{ affectedRows: 1 }]
    }
    if (norm.startsWith('UPDATE funcionalidades SET ambiente_teste_url = NULL')) {
      if (f.ambiente_teste_status !== 'derrubando') return [{ affectedRows: 0 }]
      Object.assign(f, {
        ambiente_teste_url: null, ambiente_teste_status: null, ambiente_teste_porta_api: null,
        ambiente_teste_porta_front: null, ambiente_teste_compose_project: null,
        ambiente_teste_commit: null, ambiente_teste_teardown_apos: null, ambiente_teste_updated_at: null,
      })
      return [{ affectedRows: 1 }]
    }
    throw new Error(`SQL fora do fake: ${norm.slice(0, 80)}`)
  }
}

// ---------------------------------------------------------------------------
// Ambiente do e2e: repo git temporário + stubs no PATH
// ---------------------------------------------------------------------------

let tmpRoot = ''
let remoteStateDirAnterior: string | undefined
let repoRoot = ''
let stubBin = ''
let ambienteRoot = ''
let dockerLog = ''
let fakeHome = ''

async function escreverStub(nome: string, conteudo: string): Promise<void> {
  const p = path.join(stubBin, nome)
  await fs.writeFile(p, conteudo, { mode: 0o755 })
}

async function git(args: string[], cwd: string): Promise<void> {
  await execFileAsync('git', args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@local', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@local' } })
}

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gf17-e2e-'))
  // Isolamento do estado remoto (status/pid/log do wrapper) — mesmo padrão do
  // gf17-ambiente-teste-e2e: caminhos fixos por slug em /tmp colidem entre
  // gates paralelos. Incidente gate 4415 / tarefa 1547.
  remoteStateDirAnterior = process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR
  process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR = tmpRoot
  repoRoot = path.join(tmpRoot, 'repo')
  stubBin = path.join(tmpRoot, 'bin')
  ambienteRoot = path.join(tmpRoot, 'ambientede')
  dockerLog = path.join(tmpRoot, 'docker.log')
  await fs.mkdir(repoRoot)
  await fs.mkdir(stubBin)
  await fs.mkdir(ambienteRoot)

  await git(['init', '-q', '-b', 'main'], repoRoot)
  await fs.writeFile(path.join(repoRoot, 'README.md'), 'base\n')
  await git(['add', '.'], repoRoot)
  await git(['commit', '-qm', 'base'], repoRoot)
  await git(['checkout', '-qb', 'feat/gf17-e2e'], repoRoot)
  await fs.writeFile(path.join(repoRoot, 'FEATURE.md'), 'gf17\n')
  await git(['add', '.'], repoRoot)
  await git(['commit', '-qm', 'feat'], repoRoot)

  await escreverStub('docker', [
    '#!/usr/bin/env bash',
    `echo "docker $*" >> ${dockerLog}`,
    'case "$1" in ps) exit 0 ;; inspect) exit 0 ;; esac',
    'exit 0',
  ].join('\n'))
  await escreverStub('ss', [
    '#!/usr/bin/env bash',
    'echo "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process"',
    'exit 0',
  ].join('\n'))
  await escreverStub('curl', ['#!/usr/bin/env bash', 'echo -n 200'].join('\n'))
  await escreverStub('npm', ['#!/usr/bin/env bash', 'exit 0'].join('\n'))

  // O adaptador canônico usa `bash -lc` no host (paridade de produção). Em
  // e2e o login shell reconstrói PATH via /etc/profile e perderia os stubs —
  // HOME falso com .bash_profile reaponta os stubs e o ambiente do teste,
  // exatamente como o profile do host faria com docker instalado.
  fakeHome = path.join(tmpRoot, 'fakehome')
  await fs.mkdir(fakeHome)
  await fs.writeFile(
    path.join(fakeHome, '.bash_profile'),
    `export PATH=${stubBin}:$PATH\nexport AMBIENTE_TESTE_ROOT=${ambienteRoot}\nexport DOCKER_LOG=${dockerLog}\n`,
  )
}, 120_000)

afterAll(async () => {
  if (remoteStateDirAnterior === undefined) delete process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR
  else process.env.MOTOR_AMBIENTE_REMOTE_STATE_DIR = remoteStateDirAnterior
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true })
})

function criarExecLocal() {
  return async (command: string): Promise<{ stdout: string }> => {
    const { stdout } = await execFileAsync(
      'bash',
      ['-c', `export PATH=${stubBin}:${process.env.PATH ?? ''}; export HOME=${fakeHome}; export AMBIENTE_TESTE_ROOT=${ambienteRoot}; export DOCKER_LOG=${dockerLog}; ${command}`],
      { encoding: 'utf8', timeout: 60_000 },
    )
    return { stdout }
  }
}

async function esperar<T>(leitura: () => Promise<T>, pronto: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const inicio = Date.now()
  let ultimo: T | undefined
  for (;;) {
    ultimo = await leitura()
    if (pronto(ultimo as never)) return ultimo
    if (Date.now() - inicio > timeoutMs) throw new Error(`timeout aguardando estado do ambiente: ${JSON.stringify(ultimo)}`)
    await new Promise((r) => setTimeout(r, 250))
  }
}

describe('AmbienteTesteService — e2e com scripts/ambiente-teste.sh real (subtarefa 4)', () => {
  it('subir → subindo → reconciliação → ativo + url == plano; derrubar → colunas limpas; R5 respeitado', async () => {
    const pool = new FakePool()
    pool.funcs = [{
      id: 77, slug: 'gf17-e2e', status: 'em_andamento',
      ambiente_teste_url: null, ambiente_teste_status: null, ambiente_teste_porta_api: null,
      ambiente_teste_porta_front: null, ambiente_teste_compose_project: null,
      ambiente_teste_commit: null, ambiente_teste_teardown_apos: null, ambiente_teste_updated_at: null,
    }]

    const config: Partial<AmbienteTesteServicoConfig> = {
      hostRepoRoot: repoRoot,
      scriptPath: SCRIPT_REAL,
      maxAtivos: undefined,
      urlHost: 'host.docker.internal',
    }
    const remote = new RemoteAmbienteTesteDeployer(undefined, undefined, 60_000, criarExecLocal())
    const svc = new AmbienteTesteService(pool.asPool(), {
      remote,
      config,
      logger: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
    })

    // plano esperado (subtarefa 1) para a mesma configuração
    const plano = planejarAmbienteTeste({ slug: 'gf17-e2e', config: { maxAtivos: undefined } })
    expect(plano.ok).toBe(true)

    // 1) POST subir → 'subindo' imediato, url ainda NULL
    const subida = await svc.subirAmbiente(77)
    expect(subida).toMatchObject({ ok: true, status: 'subindo' })
    const rowSubindo = pool.funcs[0]
    expect(rowSubindo.ambiente_teste_status).toBe('subindo')
    expect(rowSubindo.ambiente_teste_url).toBeNull()
    expect(rowSubindo.ambiente_teste_porta_api).toBe(plano.portaApi)
    expect(rowSubindo.ambiente_teste_commit).toMatch(/^[0-9a-f]{7,64}$/)

    // 2) reconciliação via GET → 'ativo' + url == plano (script real termina rápido com stubs)
    const final = await esperar(
      () => svc.statusAmbiente(77),
      (r) => r.ok && ((r as { status?: string }).status === 'ativo' || (r as { status?: string }).status === 'erro'),
    )
    expect(final).toMatchObject({ ok: true, status: 'ativo', reconciliado: true })
    expect((final as { url: string }).url).toBe(plano.url)
    expect(pool.funcs[0].ambiente_teste_url).toBe(plano.url)

    // 3) R5: todo docker invocado pertence ao projeto dedicado — nunca blue/green
    const chamadasDocker = (await fs.readFile(dockerLog, 'utf8')).trim().split('\n')
    expect(chamadasDocker.length).toBeGreaterThan(0)
    for (const linha of chamadasDocker) {
      if (linha.includes('compose')) expect(linha).toContain('-p biblioteca-test-gf17-e2e')
    }
    expect(chamadasDocker.some((l) => l.includes('compose') && !l.includes('biblioteca-test-'))).toBe(false)

    // 4) DELETE derrubar → 'derrubando' → confirmação limpa TODAS as colunas
    const derrubada = await svc.derrubarAmbiente(77, { motivo: 'usuario' })
    expect(derrubada).toMatchObject({ ok: true, status: 'derrubando' })

    const limpo = await esperar(
      () => svc.statusAmbiente(77),
      (r) => r.ok && (r as { status: string | null }).status === null,
    )
    expect(limpo).toMatchObject({ ok: true, status: null, url: null, reconciliado: true })
    expect(pool.funcs[0]).toMatchObject({
      ambiente_teste_status: null, ambiente_teste_url: null, ambiente_teste_porta_api: null,
      ambiente_teste_porta_front: null, ambiente_teste_compose_project: null,
      ambiente_teste_commit: null, ambiente_teste_teardown_apos: null, ambiente_teste_updated_at: null,
    })

    // down do compose dedicado executado + pasta do ambiente removida
    const afterDown = (await fs.readFile(dockerLog, 'utf8')).trim().split('\n')
    expect(afterDown.some((l) => l.includes('down -v --remove-orphans') && l.includes('biblioteca-test-gf17-e2e'))).toBe(true)
    await expect(fs.stat(path.join(ambienteRoot, 'gf17-e2e'))).rejects.toThrow()
  }, 90_000)
})
