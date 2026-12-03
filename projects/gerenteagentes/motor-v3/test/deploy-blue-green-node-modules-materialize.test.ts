import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Teste do trecho de materialização de node_modules do host (incidente 2026-12-03)
// em scripts/deploy-blue-green.sh. Segue o padrão de deploy-callback-script.test.ts:
// child_process + stubs no PATH, sem daemon docker e sem rede. Dependência de
// sistema ausente (bash/tar) → skip explícito, nunca falha espúria.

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

// Stub de docker: create/rm no-op; `docker cp <c>:/app/node_modules/. -` gera um
// tar REAL do fixture para stdout (mesmo contrato consumido pelo `tar -xf -` do
// script). Toda invocação é registrada em $DOCKER_STUB_LOG para asserções de
// (não) chamada.
const DOCKER_STUB = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'echo "docker $*" >> "$DOCKER_STUB_LOG"',
  'case "$1" in',
  '  create|rm) exit 0 ;;',
  '  cp)',
  '    if [[ "$2" == *":/app/node_modules/."* ]]; then',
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
  const root = mkdtempSync(join(tmpdir(), 'deploy-nm-materialize-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const dockerPath = join(bin, 'docker')
  writeFileSync(dockerPath, DOCKER_STUB)
  chmodSync(dockerPath, 0o755)

  // Fixture simulando /app/node_modules da imagem.
  const fixture = join(root, 'fixture')
  mkdirSync(join(fixture, 'some-pkg'), { recursive: true })
  writeFileSync(join(fixture, 'marker.txt'), 'materializado-da-imagem\n')
  writeFileSync(join(fixture, 'some-pkg', 'index.js'), 'module.exports = 1\n')

  writeFileSync(join(root, 'func.sh'), extractMaterializeFunction())

  harness = { root, bin, fixture, log: join(root, 'docker-calls.log'), funcFile: join(root, 'func.sh') }
})

afterAll(() => {
  if (harness) rmSync(harness.root, { recursive: true, force: true })
})

/** Prepara um workspace novo (com o estado pedido em node_modules) e zera o log do stub. */
function makeWorkspace(name: string, seed: 'absent' | 'empty' | 'healthy'): string {
  const h = H()
  writeFileSync(h.log, '')
  const work = join(h.root, name)
  mkdirSync(work, { recursive: true })
  if (seed !== 'absent') {
    const nm = join(work, 'node_modules')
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

  it('cenario 1: node_modules ausente → materializa da imagem com log dedicado', async () => {
    const work = makeWorkspace('ausente', 'absent')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green] node_modules do host materializado a partir da imagem blue')
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(true)
    expect(existsSync(join(work, 'node_modules', 'some-pkg', 'index.js'))).toBe(true)
    expect(stubCalls()).toMatch(/docker cp .*:/)
    expect(stubCalls()).toContain('docker create')
    expect(stubCalls()).toContain('docker rm')
  })

  it('cenario 2: node_modules presente mas vazio → materializa da imagem', async () => {
    const work = makeWorkspace('vazio', 'empty')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green] node_modules do host materializado a partir da imagem blue')
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(true)
    expect(stubCalls()).toMatch(/docker cp /)
  })

  it('cenario 3: node_modules saudavel → preserva conteudo e NAO invoca docker', async () => {
    const work = makeWorkspace('saudavel', 'healthy')
    const result = await runMaterialize(work)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('preservando')
    expect(result.stdout).not.toContain('node_modules do host materializado')
    // Conteúdo existente preservado (não sobrescreve) e nada da imagem foi injetado.
    expect(existsSync(join(work, 'node_modules', 'sentinela.json'))).toBe(true)
    expect(existsSync(join(work, 'node_modules', 'marker.txt'))).toBe(false)
    // Stub registra zero chamadas de docker — o caminho saudável não toca o docker.
    expect(stubCalls()).not.toContain('docker cp')
    expect(stubCalls()).not.toContain('docker create')
  })
})
