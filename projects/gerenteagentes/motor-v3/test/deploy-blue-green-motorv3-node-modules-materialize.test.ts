import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Teste da materialização de projects/gerenteagentes/motor-v3/node_modules do
// host (incidente deploy-651691b3, 2026-12-03) em scripts/deploy-blue-green.sh.
// Espelha deploy-blue-green-node-modules-materialize.test.ts: child_process +
// stubs no PATH, sem daemon docker e sem rede. Dependência de sistema ausente
// (bash/tar) → skip explícito, nunca falha espúria.

const hasTool = (name: string, args: string[]): boolean => {
  try {
    execFileSync(name, args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const hasShellTools = hasTool('bash', ['--version']) && hasTool('tar', ['--version'])

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT_PATH = resolve(PKG_ROOT, '..', 'scripts', 'deploy-blue-green.sh')

const MOTOR_NM_SRC = '/app/projects/gerenteagentes/motor-v3/node_modules'
const MOTOR_NM_TARGET = 'projects/gerenteagentes/motor-v3/node_modules'

/** Extrai a função do marcador até o fechamento `^}`. */
function extractMotorMaterializeFunction(): string {
  const lines = readFileSync(SCRIPT_PATH, 'utf8').split('\n')
  const start = lines.findIndex(line => /^materialize_motor_v3_node_modules\(\)\s*\{/.test(line))
  if (start === -1) {
    throw new Error(`funcao materialize_motor_v3_node_modules() nao encontrada em ${SCRIPT_PATH}`)
  }
  const end = lines.findIndex((line, i) => i > start && line === '}')
  if (end === -1) {
    throw new Error('fechamento "^}" da funcao materialize_motor_v3_node_modules nao encontrado')
  }
  return lines.slice(start, end + 1).join('\n')
}

// Stub de docker: create/rm no-op; `docker cp <c>:/app/.../motor-v3/node_modules/. -`
// gera um tar REAL do fixture. Toda invocação é registrada no log do stub.
const DOCKER_STUB = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'echo "docker $*" >> "$DOCKER_STUB_LOG"',
  'case "$1" in',
  '  create|rm) exit 0 ;;',
  '  cp)',
  `    if [[ "$2" == *":${MOTOR_NM_SRC}/."* ]]; then`,
  '      tar -cf - -C "$DOCKER_STUB_FIXTURE" .',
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
  const root = mkdtempSync(join(tmpdir(), 'deploy-motorv3-nm-materialize-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const dockerPath = join(bin, 'docker')
  writeFileSync(dockerPath, DOCKER_STUB)
  chmodSync(dockerPath, 0o755)

  // Fixture simulando /app/projects/gerenteagentes/motor-v3/node_modules da imagem.
  const fixture = join(root, 'fixture')
  mkdirSync(join(fixture, 'amqplib', 'lib'), { recursive: true })
  writeFileSync(join(fixture, 'marker.txt'), 'materializado-da-imagem\n')
  writeFileSync(join(fixture, '.package-lock.json'), '{"name":"motor-v3"}\n')
  writeFileSync(join(fixture, 'amqplib', 'package.json'), '{"name":"amqplib"}\n')
  writeFileSync(join(fixture, 'amqplib', 'lib', 'connection.js'), 'module.exports = {}\n')

  writeFileSync(join(root, 'func.sh'), extractMotorMaterializeFunction())

  harness = { root, bin, fixture, log: join(root, 'docker-calls.log'), funcFile: join(root, 'func.sh') }
})

afterAll(() => {
  if (harness) rmSync(harness.root, { recursive: true, force: true })
})

/** Prepara workspace novo (repositório fake) com o estado pedido no node_modules do motor-v3. */
function makeWorkspace(name: string, seed: 'absent' | 'empty' | 'healthy' | 'residue-no-marker' | 'foreign-residue' | 'lock-stale' | 'lock-fingerprint-ok'): string {
  const h = H()
  writeFileSync(h.log, '')
  const work = join(h.root, name)
  mkdirSync(work, { recursive: true })
  if (seed !== 'absent') {
    const nm = join(work, MOTOR_NM_TARGET)
    mkdirSync(nm, { recursive: true })
    if (seed === 'healthy') {
      // Saudável = instalado pelo npm de verdade: marcador .package-lock.json presente.
      writeFileSync(join(nm, '.package-lock.json'), '{"name":"motor-v3"}\n')
      writeFileSync(join(nm, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
    }
    if (seed === 'lock-stale' || seed === 'lock-fingerprint-ok') {
      // Regressão deploy-4db941e7 (2026-12-06): marcador npm presente, mas o
      // package-lock.json do checkout mudou (dependência nova) e o
      // node_modules preservado não a contém. O fingerprint detecta.
      writeFileSync(join(nm, '.package-lock.json'), '{"name":"motor-v3"}\n')
      writeFileSync(join(nm, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
      const lock = join(work, 'projects', 'gerenteagentes', 'motor-v3', 'package-lock.json')
      writeFileSync(lock, '{"name":"motor-v3","lockfileVersion":3,"packages":{"node_modules/amqplib":{"version":"0.10.9"}}}\n')
      if (seed === 'lock-fingerprint-ok') {
        const sha = createHash('sha256').update(readFileSync(lock)).digest('hex')
        writeFileSync(join(nm, '.deploy-lock.sha256'), sha + '\n')
      }
    }
    if (seed === 'residue-no-marker') {
      // Regressão 651691b3: restos de build sem nenhum pacote nem marcador.
      mkdirSync(join(nm, '.vite-temp'), { recursive: true })
      writeFileSync(join(nm, '.vite-temp', 'resto.txt'), 'resto de build\n')
    }
    if (seed === 'foreign-residue') {
      // Batch 83092a9a: resíduo de OUTRO dono — conteúdo que rm -rf não
      // remove. chmod 555 barra usuários não-root; como root exige chattr +i
      // (se indisponível, o cenário é pulado — nunca falha espúria).
      mkdirSync(join(nm, 'residuo-externo'), { recursive: true })
      writeFileSync(join(nm, 'residuo-externo', 'arquivo.txt'), 'raiz\n')
      chmodSync(join(nm, 'residuo-externo'), 0o555)
    }
  }
  return work
}

async function runMaterialize(workdir: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const h = H()
  const driver = [
    'set -euo pipefail',
    `cd "${workdir}"`,
    'source "$MATERIALIZE_FUNC_FILE"',
    'materialize_motor_v3_node_modules "test-api-image:latest" "blue"',
  ].join('\n')
  try {
    const { stdout, stderr } = await execFileAsync('bash', ['-c', driver], {
      env: {
        ...process.env,
        PATH: `${h.bin}:${process.env.PATH ?? ''}`,
        MATERIALIZE_FUNC_FILE: h.funcFile,
        DOCKER_STUB_LOG: h.log,
        DOCKER_STUB_FIXTURE: h.fixture,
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

describe.skipIf(!hasShellTools)('materialize_motor_v3_node_modules (deploy-blue-green.sh)', () => {
  it('a funcao existe no script e usa o padrao canônico create + cp | tar --no-same-owner', () => {
    const fn = extractMotorMaterializeFunction()
    expect(fn).toContain('docker create --name')
    expect(fn).toContain('docker cp')
    expect(fn).toContain(`:${MOTOR_NM_SRC}/.`)
    expect(fn).toContain('tar --no-same-owner -xf -')
  })

  it('a chamada existe no script depois de materialize_host_node_modules (ordem dos marcadores)', () => {
    const lines = readFileSync(SCRIPT_PATH, 'utf8').split('\n')
    const rootCallIdx = lines.findIndex(
      line => /^\s*materialize_host_node_modules\s+"\$NEW_API_IMAGE"/.test(line),
    )
    expect(rootCallIdx, 'chamada de materialize_host_node_modules ausente no script').toBeGreaterThan(-1)
    const motorCallIdx = lines.findIndex(
      (line, i) => i > rootCallIdx && /^\s*materialize_motor_v3_node_modules\s+"\$NEW_API_IMAGE"/.test(line),
    )
    expect(motorCallIdx, 'chamada de materialize_motor_v3_node_modules ausente apos a da raiz').toBeGreaterThan(rootCallIdx)
  })

  it('cenario 1: motor-v3 node_modules ausente → materializa da imagem com log dedicado', async () => {
    const work = makeWorkspace('ausente', 'absent')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green] motor-v3 node_modules do host materializado a partir da imagem blue')
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'marker.txt'))).toBe(true)
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'amqplib', 'lib', 'connection.js'))).toBe(true)
    expect(stubCalls()).toMatch(/docker cp .*\/app\/projects\/gerenteagentes\/motor-v3\/node_modules\/\./)
    expect(stubCalls()).toContain('docker create')
    expect(stubCalls()).toContain('docker rm')
  })

  it('cenario 2: motor-v3 node_modules presente mas vazio (incidente 651691b3) → materializa', async () => {
    const work = makeWorkspace('vazio', 'empty')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green] motor-v3 node_modules do host materializado a partir da imagem blue')
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'amqplib', 'package.json'))).toBe(true)
    expect(stubCalls()).toMatch(/docker cp /)
  })

  it('cenario 3: motor-v3 node_modules saudavel (com marcador npm) → preserva conteudo e NAO invoca docker', async () => {
    const work = makeWorkspace('saudavel', 'healthy')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('motor-v3 node_modules do host ja presente')
    expect(result.stdout).toContain('preservando')
    expect(result.stdout).not.toContain('motor-v3 node_modules do host materializado')
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'sentinela.json'))).toBe(true)
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'marker.txt'))).toBe(false)
    expect(stubCalls()).not.toContain('docker cp')
    expect(stubCalls()).not.toContain('docker create')
  })

  it('regressao deploy-4db941e7: marcador npm presente mas lock do checkout sem fingerprint correspondente → materializa', async () => {
    const work = makeWorkspace('lock-divergente', 'lock-stale')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stderr).toContain('motor-v3 node_modules nao corresponde ao package-lock.json atual')
    expect(result.stdout).toContain('motor-v3 node_modules do host materializado a partir da imagem blue')
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'amqplib', 'package.json'))).toBe(true)
    const fp = readFileSync(join(work, MOTOR_NM_TARGET, '.deploy-lock.sha256'), 'utf8').trim()
    const sha = createHash('sha256').update(readFileSync(join(work, 'projects', 'gerenteagentes', 'motor-v3', 'package-lock.json'))).digest('hex')
    expect(fp).toBe(sha)
    expect(stubCalls()).toMatch(/docker cp /)
  })

  it('lock do checkout com fingerprint correspondente → preserva sem invocar docker', async () => {
    const work = makeWorkspace('lock-correspondente', 'lock-fingerprint-ok')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('motor-v3 node_modules do host ja presente')
    expect(result.stdout).toContain('preservando')
    expect(result.stderr).not.toContain('nao corresponde ao package-lock.json atual')
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'sentinela.json'))).toBe(true)
    expect(stubCalls()).not.toContain('docker cp')
  })

  it('cenario 4 (regressao 651691b3): restos de build SEM marcador npm → materializa', async () => {
    const work = makeWorkspace('sem-marcador', 'residue-no-marker')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green] motor-v3 node_modules do host materializado a partir da imagem blue')
    expect(existsSync(join(work, MOTOR_NM_TARGET, 'amqplib', 'package.json'))).toBe(true)
    expect(existsSync(join(work, MOTOR_NM_TARGET, '.package-lock.json'))).toBe(true)
    expect(existsSync(join(work, MOTOR_NM_TARGET, '.vite-temp', 'resto.txt'))).toBe(false)
    expect(stubCalls()).toMatch(/docker cp .*\/app\/projects\/gerenteagentes\/motor-v3\/node_modules\/\./)
  })

  it('cenario 5 (batch 83092a9a): destino inamovivel → troca atomica por staging promove imagem', async () => {
    // como root, chmod não barra rm; exige chattr +i. não-root: chmod 555 basta.
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
    const work0 = join(H().root, 'chattr-probe')
    let chattrOk = false
    if (isRoot) {
      mkdirSync(work0, { recursive: true })
      const probe = join(work0, 'p.txt')
      writeFileSync(probe, '')
      try {
        execFileSync('chattr', ['+i', probe], { stdio: 'ignore' })
        execFileSync('chattr', ['-i', probe], { stdio: 'ignore' })
        chattrOk = true
      } catch {
        chattrOk = false
      }
      rmSync(work0, { recursive: true, force: true })
      if (!chattrOk) return // root sem CAP_LINUX_IMMUTABLE — pulado explicitamente
    }

    const work = makeWorkspace('estrangeiro', 'foreign-residue')
    const residuoDir = join(work, MOTOR_NM_TARGET, 'residuo-externo')
    if (chattrOk) execFileSync('chattr', ['+i', join(residuoDir, 'arquivo.txt')])
    try {
      const result = await runMaterialize(work)

      expect(result.stderr).not.toContain('FATAL')
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('motor-v3 node_modules do host materializado a partir da imagem blue')
      expect(existsSync(join(work, MOTOR_NM_TARGET, 'amqplib', 'package.json'))).toBe(true)
      expect(existsSync(join(work, MOTOR_NM_TARGET, '.package-lock.json'))).toBe(true)
      // resíduo antigo saiu do caminho promovido (foi para .nm-motor-old.*)
      expect(existsSync(join(work, MOTOR_NM_TARGET, 'residuo-externo', 'arquivo.txt'))).toBe(false)
    } finally {
      if (chattrOk) {
        try {
          execFileSync('chattr', ['-R', '-i', work], { stdio: 'ignore' })
        } catch {
          /* melhor esforço */
        }
      }
      try {
        chmodSync(residuoDir, 0o755)
        chmodSync(join(work, MOTOR_NM_TARGET), 0o755)
      } catch {
        /* melhor esforço */
      }
      rmSync(work, { recursive: true, force: true })
    }
  })
})
