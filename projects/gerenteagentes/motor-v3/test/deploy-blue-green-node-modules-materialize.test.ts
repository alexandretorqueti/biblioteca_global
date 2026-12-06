import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Teste do trecho de materialização de node_modules do host (incidente
// 2026-12-03 e regressão do batch deploy-651691b3) em
// scripts/deploy-blue-green.sh. Segue o padrão de deploy-callback-script.test.ts:
// child_process + stubs no PATH, sem daemon docker e sem rede. Dependência de
// sistema ausente (bash/tar) → skip explícito, nunca falha espúria.
//
// A regressão 651691b3: a 1ª versão checava só o node_modules da raiz;
// projects/gerenteagentes/motor-v3/node_modules ficou com restos de build sem
// nenhum pacote ('amqplib' ausente no bind-mount → crash loop da API nova).
// A função atual descobre os node_modules da imagem (raiz + workspaces) e só
// preserva diretório com o marcador de instalação completa do npm
// (.package-lock.json).

const hasTool = (name: string, args: string[]): boolean => {
  try {
    execFileSync(name, args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
// O stub cobre apenas o docker; bash e tar são os reais do sistema.
const hasShellTools = hasTool('bash', ['--version']) && hasTool('tar', ['--version'])

// Resolve a partir da localização deste teste (motor-v3/test) — não do cwd.
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT_PATH = resolve(PKG_ROOT, '..', 'scripts', 'deploy-blue-green.sh')

const MOTOR_REL = 'projects/gerenteagentes/motor-v3/node_modules'

/** Extrai a função do marcador até o fechamento `^}` (abordagem regex/sed do escopo). */
function extractMaterializeFunction(): string {
  const lines = readFileSync(SCRIPT_PATH, 'utf8').split('\n')
  const start = lines.findIndex(line => /^materialize_host_node_modules\(\)\s*\{/.test(line))
  if (start === -1) {
    throw new Error(`funcao materialize_host_node_modules() nao encontrada em ${SCRIPT_PATH}`)
  }
  const end = lines.findIndex((line, i) => i > start && line === '}')
  if (end === -1) {
    throw new Error('fechamento "^}" da funcao materialize_host_node_modules nao encontrado')
  }
  return lines.slice(start, end + 1).join('\n')
}

// Stub de docker: create/rm no-op; `run` responde a descoberta de
// node_modules da imagem (lista controlada por $DOCKER_STUB_DIRS);
// `docker cp <c>:/app/<rel>/. -` gera um tar REAL do fixture do caminho
// correspondente (mesmo contrato consumido pelo `tar -xf -` do script).
// Toda invocação é registrada em $DOCKER_STUB_LOG para asserções de
// (não) chamada.
const DOCKER_STUB = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'echo "docker $*" >> "$DOCKER_STUB_LOG"',
  'case "$1" in',
  '  create|rm) exit 0 ;;',
  '  run)',
  '    printf "%s\\n" ${DOCKER_STUB_DIRS-node_modules projects/gerenteagentes/motor-v3/node_modules}',
  '    exit 0 ;;',
  '  cp)',
  '    src="${2#*:}"; src="${src%/.}"; rel="${src#/app/}"; rel="${rel#./}"',
  '    if [ -d "$DOCKER_STUB_FIXTURE/$rel" ]; then',
  '      tar -cf - -C "$DOCKER_STUB_FIXTURE/$rel" .',
  '      exit 0',
  '    fi',
  '    echo "docker-stub: cp inesperado: $*" >&2',
  '    exit 1',
  '    ;;',
  '  *) exit 0 ;;',
  'esac',
].join('\n')

interface Harness {
  root: string
  bin: string
  fixture: string
  log: string
  funcFile: string
}

let harness: Harness | null = null

function H(): Harness {
  if (!harness) throw new Error('harness nao inicializado (bash/tar indisponiveis?)')
  return harness
}

beforeAll(() => {
  if (!hasShellTools) return
  const root = mkdtempSync(join(tmpdir(), 'deploy-nm-materialize-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const dockerPath = join(bin, 'docker')
  writeFileSync(dockerPath, DOCKER_STUB)
  chmodSync(dockerPath, 0o755)

  // Fixture simulando os node_modules da imagem (raiz + workspace do motor).
  const fixture = join(root, 'fixture')
  mkdirSync(join(fixture, 'node_modules', 'some-pkg'), { recursive: true })
  writeFileSync(join(fixture, 'node_modules', 'marker.txt'), 'materializado-da-imagem\n')
  writeFileSync(join(fixture, 'node_modules', 'some-pkg', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(fixture, 'node_modules', '.package-lock.json'), '{}\n')
  mkdirSync(join(fixture, MOTOR_REL, 'amqplib'), { recursive: true })
  writeFileSync(join(fixture, MOTOR_REL, 'amqplib', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(fixture, MOTOR_REL, '.package-lock.json'), '{}\n')
  // A imagem é construída do mesmo commit do checkout: contém o link do
  // workspace novo (regressão deploy-5a3a0df4). Link relativo resolves no
  // destino da extração (work/packages/storage).
  mkdirSync(join(fixture, 'node_modules', '@biblioteca-global'), { recursive: true })
  symlinkSync('../../packages/storage', join(fixture, 'node_modules', '@biblioteca-global', 'storage'))

  writeFileSync(join(root, 'func.sh'), extractMaterializeFunction())

  harness = { root, bin, fixture, log: join(root, 'docker-calls.log'), funcFile: join(root, 'func.sh') }
})

afterAll(() => {
  if (harness) rmSync(harness.root, { recursive: true, force: true })
})

type Seed = 'absent' | 'empty' | 'healthy' | 'root-ok-motor-dirty' | 'root-stale-newworkspace' | 'root-link-ok' | 'root-stale-newdep' | 'root-lock-fingerprint-ok'

/** Prepara um workspace novo (com o estado pedido nos node_modules) e zera o log do stub. */
function makeWorkspace(name: string, seed: Seed): string {
  const h = H()
  writeFileSync(h.log, '')
  const work = join(h.root, name)
  mkdirSync(work, { recursive: true })
  if (seed !== 'absent') {
    const nm = join(work, 'node_modules')
    mkdirSync(nm, { recursive: true })
    if (seed === 'healthy') {
      writeFileSync(join(nm, '.package-lock.json'), '{}\n')
      writeFileSync(join(nm, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
      const motor = join(work, MOTOR_REL)
      mkdirSync(motor, { recursive: true })
      writeFileSync(join(motor, '.package-lock.json'), '{}\n')
      writeFileSync(join(motor, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
    }
    if (seed === 'root-ok-motor-dirty') {
      // Cenário real do batch 651691b3: raiz saudável restaurada + workspace
      // com restos de build (sem .package-lock.json, sem pacotes).
      writeFileSync(join(nm, '.package-lock.json'), '{}\n')
      writeFileSync(join(nm, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
      mkdirSync(join(work, MOTOR_REL, '.vite-temp'), { recursive: true })
      writeFileSync(join(work, MOTOR_REL, '.vite-temp', 'resto'), 'lixo-de-build\n')
    }
    if (seed === 'root-stale-newworkspace' || seed === 'root-link-ok') {
      // Cenário real do batch deploy-5a3a0df4 (task-p2-1176, 2026-12-04): a
      // branch adicionou um workspace npm novo (packages/storage). O
      // node_modules da raiz no host tem o marcador .package-lock.json mas NÃO
      // tem o symlink do pacote novo → MODULE_NOT_FOUND na API green em crash
      // loop. 'root-link-ok' é o controle: marcador + link presentes.
      writeFileSync(join(nm, '.package-lock.json'), '{}\n')
      writeFileSync(join(nm, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
      mkdirSync(join(work, MOTOR_REL), { recursive: true })
      writeFileSync(join(work, MOTOR_REL, '.package-lock.json'), '{}\n')
      writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'biblioteca-global', workspaces: ['packages/*'] }, null, 2) + '\n')
      mkdirSync(join(work, 'packages', 'storage'), { recursive: true })
      writeFileSync(join(work, 'packages', 'storage', 'package.json'), JSON.stringify({ name: '@biblioteca-global/storage', version: '1.0.0' }, null, 2) + '\n')
      if (seed === 'root-link-ok') {
        mkdirSync(join(nm, '@biblioteca-global'), { recursive: true })
        symlinkSync(join(work, 'packages', 'storage'), join(nm, '@biblioteca-global', 'storage'))
      }
    }
    if (seed === 'root-stale-newdep' || seed === 'root-lock-fingerprint-ok') {
      // Cenário real do batch deploy-4db941e7 (2026-12-06, macro-marketingglobal-12):
      // a branch adicionou uma dependência de REGISTRY (@nestjs/swagger), não
      // um workspace. Marcador npm + links presentes, mas o node_modules do
      // host não corresponde ao package-lock.json do checkout → crash loop
      // MODULE_NOT_FOUND. O fingerprint (.deploy-lock.sha256) detecta a
      // divergência; 'root-lock-fingerprint-ok' é o controle correspondente.
      writeFileSync(join(nm, '.package-lock.json'), '{}\n')
      writeFileSync(join(nm, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
      mkdirSync(join(work, MOTOR_REL), { recursive: true })
      writeFileSync(join(work, MOTOR_REL, '.package-lock.json'), '{}\n')
      const lock = join(work, 'package-lock.json')
      writeFileSync(lock, JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@nestjs/swagger': { version: '11.4.8' } } }, null, 2) + '\n')
      if (seed === 'root-lock-fingerprint-ok') {
        const sha = createHash('sha256').update(readFileSync(lock)).digest('hex')
        writeFileSync(join(nm, '.deploy-lock.sha256'), sha + '\n')
      }
    }
  }
  return work
}

async function runMaterialize(
  workdir: string,
  dirs: string = `node_modules ${MOTOR_REL}`,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const h = H()
  const driver = [
    'set -euo pipefail',
    `cd "${workdir}"`,
    'source "$MATERIALIZE_FUNC_FILE"',
    'materialize_host_node_modules "test-api-image:latest" "blue"',
  ].join('\n')
  try {
    const { stdout, stderr } = await execFileAsync('bash', ['-c', driver], {
      env: {
        ...process.env,
        PATH: `${h.bin}:${process.env.PATH ?? ''}`,
        MATERIALIZE_FUNC_FILE: h.funcFile,
        DOCKER_STUB_LOG: h.log,
        DOCKER_STUB_FIXTURE: h.fixture,
        DOCKER_STUB_DIRS: dirs,
      },
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string }
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

function stubCalls(): string {
  return readFileSync(H().log, 'utf8')
}

describe.skipIf(!hasShellTools)('materialize_host_node_modules (deploy-blue-green.sh)', () => {
  it('a funcao existe no script e usa o padrao canônico create + cp | tar --no-same-owner', () => {
    const fn = extractMaterializeFunction()
    expect(fn).toContain('docker create --name')
    expect(fn).toContain('docker cp')
    expect(fn).toContain('tar --no-same-owner -xf -')
  })

  it('a chamada existe no script depois do log "dist do motor v3 materializado" (ordem dos marcadores)', () => {
    const lines = readFileSync(SCRIPT_PATH, 'utf8').split('\n')
    const distIdx = lines.findIndex(line => line.includes('dist do motor v3 materializado'))
    expect(distIdx, 'log de dist materializado ausente no script').toBeGreaterThan(-1)
    const callIdx = lines.findIndex(
      (line, i) => i > distIdx && /^\s*materialize_host_node_modules\s+/.test(line),
    )
    expect(callIdx, 'chamada de materialize_host_node_modules ausente apos o log do dist').toBeGreaterThan(distIdx)
  })

  it('cenario 1: node_modules ausentes → materializa raiz e workspaces com log por diretório', async () => {
    const work = makeWorkspace('ausente', 'absent')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green] node_modules do host materializado a partir da imagem blue (node_modules)')
    expect(result.stdout).toContain(`[deploy-blue-green] node_modules do host materializado a partir da imagem blue (${MOTOR_REL})`)
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(true)
    expect(existsSync(join(work, MOTOR_REL, 'amqplib', 'index.js'))).toBe(true)
    expect(stubCalls()).toMatch(/docker cp .*:\/app\/node_modules\/\./)
    expect(stubCalls()).toMatch(new RegExp(`docker cp .*:\\/app\\/${MOTOR_REL.replace('/', '\\/')}\\/.`))
    expect(stubCalls()).toContain('docker create')
    expect(stubCalls()).toContain('docker rm')
  })

  it('cenario 2: node_modules presentes mas vazios → materializa da imagem', async () => {
    const work = makeWorkspace('vazio', 'empty')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('node_modules do host materializado a partir da imagem blue')
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(true)
    expect(existsSync(join(work, MOTOR_REL, 'amqplib', 'index.js'))).toBe(true)
    expect(stubCalls()).toMatch(/docker cp /)
  })

  it('cenario 3: tudo saudavel → preserva conteudo e NAO copia nada da imagem', async () => {
    const work = makeWorkspace('saudavel', 'healthy')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`node_modules do host ja presente (node_modules: 2 itens); preservando`)
    expect(result.stdout).toContain(`node_modules do host ja presente (${MOTOR_REL}: 2 itens); preservando`)
    expect(result.stdout).not.toContain('node_modules do host materializado')
    // Conteúdo existente preservado (não sobrescreve) e nada da imagem foi injetado.
    expect(existsSync(join(work, 'node_modules', 'sentinela.json'))).toBe(true)
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(false)
    expect(existsSync(join(work, MOTOR_REL, 'amqplib'))).toBe(false)
    // O caminho saudável não injeta nada: zero docker cp (apenas sonda create/rm).
    expect(stubCalls()).not.toContain('docker cp')
    expect(stubCalls()).toContain('docker rm')
  })

  it('regressao 651691b3: raiz saudavel + workspace com restos sem marcador npm → materializa SO o workspace', async () => {
    const work = makeWorkspace('motor-sujo', 'root-ok-motor-dirty')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    // Raiz preservada (não reescrita) e logada como saudável.
    expect(result.stdout).toContain('node_modules do host ja presente (node_modules:')
    expect(result.stdout).not.toContain('materializado a partir da imagem blue (node_modules)')
    const sentinela = join(work, 'node_modules', 'sentinela.json')
    expect(existsSync(sentinela)).toBe(true)
    expect(readFileSync(sentinela, 'utf8')).toContain('nao sobrescrever')
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(false)
    // Workspace materializado: amqplib da imagem disponível no bind-mount.
    expect(result.stdout).toContain(`node_modules do host materializado a partir da imagem blue (${MOTOR_REL})`)
    expect(existsSync(join(work, MOTOR_REL, 'amqplib', 'index.js'))).toBe(true)
    expect(existsSync(join(work, MOTOR_REL, '.package-lock.json'))).toBe(true)
    // Exactly one cp, and it targeted the workspace (not the root).
    const cpLines = stubCalls().split('\n').filter(line => line.includes('docker cp'))
    expect(cpLines).toHaveLength(1)
    expect(cpLines[0]).toContain(`:/app/${MOTOR_REL}/.`)
  })

  it('descoberta vazia (imagem sem sh/find) → cai no comportamento mínimo histórico (raiz)', async () => {
    const work = makeWorkspace('sem-descoberta', 'absent')
    const result = await runMaterialize(work, '')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('node_modules do host materializado a partir da imagem blue (node_modules)')
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(true)
    // Nenhum cp para workspace: a lista descoberta vazia colapsou para raiz.
    expect(stubCalls()).not.toContain(`:/app/${MOTOR_REL}`)
  })

  it('regressao deploy-5a3a0df4 (task-p2-1176): raiz com marcador mas SEM link do workspace novo → materializa a raiz', async () => {
    const work = makeWorkspace('raiz-sem-link-workspace', 'root-stale-newworkspace')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stderr).toContain('node_modules da raiz sem link(s) de workspace (@biblioteca-global/storage)')
    // A raiz NÃO pode ser preservada: o bind-mount precisa do symlink novo.
    expect(result.stdout).not.toContain('node_modules do host ja presente (node_modules:')
    expect(result.stdout).toContain('node_modules do host materializado a partir da imagem blue (node_modules)')
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(true)
    expect(existsSync(join(work, 'node_modules', '@biblioteca-global', 'storage'))).toBe(true)
    // motor-v3 segue saudável → preservado, sem cp extra.
    expect(result.stdout).toContain(`node_modules do host ja presente (${MOTOR_REL}: 1 itens); preservando`)
    const cpLines = stubCalls().split('\n').filter(line => line.includes('docker cp'))
    expect(cpLines).toHaveLength(1)
    expect(cpLines[0]).toContain(':/app/node_modules/.')
  })

  it('raiz com marcador E link do workspace novo → preserva (sem custo de re-materialização)', async () => {
    const work = makeWorkspace('raiz-com-link-workspace', 'root-link-ok')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('node_modules do host ja presente (node_modules:')
    expect(result.stderr).not.toContain('sem link(s) de workspace')
    expect(existsSync(join(work, 'node_modules', 'sentinela.json'))).toBe(true)
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(false)
    expect(stubCalls()).not.toContain('docker cp')
  })

  it('regressao deploy-4db941e7: dependencia nova no lock sem fingerprint correspondente → materializa a raiz', async () => {
    const work = makeWorkspace('raiz-lock-divergente', 'root-stale-newdep')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stderr).toContain('node_modules nao corresponde ao package-lock.json atual')
    expect(result.stdout).not.toContain('node_modules do host ja presente (node_modules:')
    expect(result.stdout).toContain('node_modules do host materializado a partir da imagem blue (node_modules)')
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(true)
    // Fingerprint gravado após materializar, correspondente ao lock do checkout.
    const fp = readFileSync(join(work, 'node_modules', '.deploy-lock.sha256'), 'utf8').trim()
    const sha = createHash('sha256').update(readFileSync(join(work, 'package-lock.json'))).digest('hex')
    expect(fp).toBe(sha)
    // motor-v3 (sem lock próprio no cenário) segue saudável → preservado.
    expect(result.stdout).toContain(`node_modules do host ja presente (${MOTOR_REL}: 1 itens); preservando`)
    const cpLines = stubCalls().split('\n').filter(line => line.includes('docker cp'))
    expect(cpLines).toHaveLength(1)
    expect(cpLines[0]).toContain(':/app/node_modules/.')
  })

  it('lock no checkout + fingerprint correspondente → preserva a raiz', async () => {
    const work = makeWorkspace('raiz-lock-correspondente', 'root-lock-fingerprint-ok')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('node_modules do host ja presente (node_modules:')
    expect(result.stderr).not.toContain('nao corresponde ao package-lock.json atual')
    expect(existsSync(join(work, 'node_modules', 'sentinela.json'))).toBe(true)
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(false)
    expect(stubCalls()).not.toContain('docker cp')
  })
})
