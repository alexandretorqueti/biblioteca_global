import { execFile, execFileSync } from 'node:child_process'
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
  writeFileSync(join(fixture, 'amqplib', 'package.json'), '{"name":"amqplib"}\n')
  writeFileSync(join(fixture, 'amqplib', 'lib', 'connection.js'), 'module.exports = {}\n')

  writeFileSync(join(root, 'func.sh'), extractMotorMaterializeFunction())

  harness = { root, bin, fixture, log: join(root, 'docker-calls.log'), funcFile: join(root, 'func.sh') }
})

afterAll(() => {
  if (harness) rmSync(harness.root, { recursive: true, force: true })
})

/** Prepara workspace novo (repositório fake) com o estado pedido no node_modules do motor-v3. */
function makeWorkspace(name: string, seed: 'absent' | 'empty' | 'healthy'): string {
  const h = H()
  writeFileSync(h.log, '')
  const work = join(h.root, name)
  mkdirSync(work, { recursive: true })
  if (seed !== 'absent') {
    const nm = join(work, MOTOR_NM_TARGET)
    mkdirSync(nm, { recursive: true })
    if (seed === 'healthy') writeFileSync(join(nm, 'sentinela.json'), '{"importantee":"nao sobrescrever"}\n')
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

  it('cenario 3: motor-v3 node_modules saudavel → preserva conteudo e NAO invoca docker', async () => {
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
})
