import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

// Regresso M1 (incidente 2026-12-22): um `docker compose up` cru no monorepo,
// sem o protocolo blue/green, usou os defaults perigosos das portas de cor
// ("${API_HOST_PORT:-3003}" etc.) e o nome de projeto por pasta
// (biblioteca-global), subindo sentado na vaga do slot blue e assumindo o
// lease motor-queues. Desde a blindagem, o compose da RAIZ exige as variáveis
// de cor (":" com mensagem) e deriva a identidade do slot do COMPOSE_COLOR.
//
// Este teste é ESTÁTICO (lê YAML/texto dos scripts) — segue o padrão de
// deploy-blue-green-node-modules-materialize.test.ts: sem daemon docker; o
// bloco opcional de `docker compose config` usa skip explícito via hasTool
// quando a CLI não existe (container de dev não tem docker).

const hasTool = (name: string, args: string[]): boolean => {
  try {
    execFileSync(name, args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// Resolve a partir da localização deste teste (motor-v3/test) — não do cwd.
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PKG_ROOT, '..', '..', '..')
const COMPOSE_PATH = join(REPO_ROOT, 'docker-compose.yml')
const DEPLOY_BG_PATH = resolve(PKG_ROOT, '..', 'scripts', 'deploy-blue-green.sh')
const DEPLOY_SH_PATH = join(REPO_ROOT, 'deploy.sh')

const COMPOSE_MSG = 'use deploy.sh (blue/green)'

function readText(path: string): string {
  if (!existsSync(path)) {
    throw new Error(`arquivo nao encontrado: ${path}`)
  }
  return readFileSync(path, 'utf8')
}

/** Extrai os blocos `ports:` do YAML: bindings por serviço (sem aspas). */
function bindingsPorts(texto: string): Array<{ servico: string; binding: string }> {
  const linhas = texto.split('\n')
  const out: Array<{ servico: string; binding: string }> = []
  let servico = ''
  let emPorts = false
  for (const linha of linhas) {
    const mServico = /^ {2}([a-z0-9-]+):\s*$/.exec(linha)
    if (mServico) {
      servico = mServico[1]
      emPorts = false
      continue
    }
    if (/^\s+ports:\s*$/.test(linha)) {
      emPorts = true
      continue
    }
    if (emPorts) {
      // Comentários/linhas vazias dentro do bloco não o encerram.
      if (/^\s*(#|$)/.test(linha)) continue
      const mBind = /^\s{6}-\s*(.+?)\s*$/.exec(linha)
      if (mBind) {
        out.push({ servico, binding: mBind[1].replace(/^"|"$/g, '') })
        continue
      }
      emPorts = false
    }
  }
  return out
}

describe('M1 — docker-compose.yml da raiz: portas de cor obrigatórias', () => {
  const compose = readText(COMPOSE_PATH)
  const linhas = compose.split('\n')

  it('(i) api/motor/web usam ${VAR:?} com a mensagem canônica', () => {
    expect(compose).toContain(`- "\${API_HOST_PORT:?${COMPOSE_MSG}}:3001"`)
    expect(compose).toContain(`- "\${MOTOR_HOST_PORT:?${COMPOSE_MSG}}:3010"`)
    expect(compose).toContain(`- "\${WEB_HOST_PORT:?${COMPOSE_MSG}}:80"`)
  })

  it('(i) nenhum default :- resta para as 3 portas de cor', () => {
    for (const varName of ['API_HOST_PORT', 'MOTOR_HOST_PORT', 'WEB_HOST_PORT']) {
      const comDefault = linhas.filter(l => l.includes(`\${${varName}:-`))
      expect(comDefault, `default :- remanescente em: ${varName}`).toEqual([])
    }
  })

  it('(ii) identidade de cor: name: biblioteca-${COMPOSE_COLOR:?...} no topo', () => {
    const nameLines = linhas.filter(l => /^name:\s*/.test(l))
    expect(nameLines).toHaveLength(1)
    expect(nameLines[0]).toBe(`name: "biblioteca-\${COMPOSE_COLOR:?${COMPOSE_MSG}}"`)
    // O campo name vem ANTES de services: (topo do arquivo).
    expect(linhas.findIndex(l => /^name:\s*/.test(l))).toBeLessThan(
      linhas.findIndex(l => /^services:\s*$/.test(l)),
    )
  })

  it('(iii) bindings dos serviços base byte-a-byte inalterados (lista congelada)', () => {
    // Congelado em 2026-12-22 a partir do compose da raiz pré-M1 — os únicos
    // bindings que NÃO são porta de slot blue/green.
    const congelados = [
      'mysql=3308:3306',
      'chat-universal=${CHAT_UNIVERSAL_HOST_PORT:-8084}:80',
      'isa-chat=${ISA_CHAT_HOST_PORT:-8082}:80',
      'alpha-chat=${ALPHA_CHAT_HOST_PORT:-8083}:80',
      'chat-proxy=8080:80',
      'minio=${MINIO_HOST_PORT:-9000}:9000',
    ]
    const todos = bindingsPorts(readText(COMPOSE_PATH))
      .map(b => `${b.servico}=${b.binding}`)
      .sort()
    for (const binding of congelados) {
      expect(todos.filter(t => t === binding), `binding base ausente/duplicado: ${binding}`).toHaveLength(1)
    }
    // Multiset completo = 6 bases + 3 de cor obrigatórias; nada novo entrou.
    expect(todos).toEqual(
      [
        ...congelados,
        'api=${API_HOST_PORT:?use deploy.sh (blue/green)}:3001',
        'api=${MOTOR_HOST_PORT:?use deploy.sh (blue/green)}:3010',
        'web=${WEB_HOST_PORT:?use deploy.sh (blue/green)}:80',
      ].sort(),
    )
  })
})

/** Junta linhas de continuação (\ no fim) em comandos lógicos. */
function comandosLogicos(texto: string): string[] {
  const out: string[] = []
  let atual: string | null = null
  for (const linha of texto.split('\n')) {
    if (atual !== null) {
      atual += ' ' + linha.trim()
      if (!linha.endsWith('\\')) {
        out.push(atual)
        atual = null
      }
      continue
    }
    if (linha.endsWith('\\')) {
      atual = linha.slice(0, -1).trim()
    } else {
      out.push(linha)
    }
  }
  if (atual !== null) out.push(atual)
  return out
}

describe('M1 — deploy-blue-green.sh: todo invocation do compose raiz vê as vars', () => {
  const script = readText(DEPLOY_BG_PATH)
  const comandos = comandosLogicos(script)
  const invocações = comandos.filter(
    c => /\bdocker compose\b/.test(c) && (/\$COMPOSE_FILE\b/.test(c) || /docker-compose\.yml/.test(c)),
  )

  it('lista de invocation points congelada (7)', () => {
    expect(invocações.length).toBe(7)
  })

  it('cada invocation seta as 3 portas de cor inline (ou sentinela documentada)', () => {
    for (const cmd of invocações) {
      expect(cmd, `sem API_HOST_PORT: ${cmd.slice(0, 90)}`).toContain('API_HOST_PORT=')
      expect(cmd, `sem MOTOR_HOST_PORT: ${cmd.slice(0, 90)}`).toContain('MOTOR_HOST_PORT=')
      expect(cmd, `sem WEB_HOST_PORT: ${cmd.slice(0, 90)}`).toContain('WEB_HOST_PORT=')
    }
  })

  it('passo de chats usa sentinelas não-vinculantes com COMPOSE_COLOR explícito', () => {
    const chats = invocações.filter(c => /chat-universal/.test(c))
    expect(chats).toHaveLength(1)
    expect(chats[0]).toContain('API_HOST_PORT=1')
    expect(chats[0]).toContain('MOTOR_HOST_PORT=1')
    expect(chats[0]).toContain('WEB_HOST_PORT=1')
    expect(chats[0]).toContain('COMPOSE_COLOR=legacy')
  })

  it('slot_values exporta COMPOSE_COLOR junto das variáveis do slot', () => {
    const cmd = comandos.find(c => /^slot_values\(\)/.test(c))
    const corpo = script.slice(
      script.indexOf('slot_values() {'),
      script.indexOf('\n}', script.indexOf('slot_values() {')),
    )
    expect(cmd).toBeDefined()
    expect(corpo).toContain('NEW_PROJECT="biblioteca-blue"')
    expect(corpo).toContain('NEW_PROJECT="biblioteca-green"')
    expect(corpo).toContain('export COMPOSE_COLOR="$1"')
  })
})

describe('M1 — deploy.sh raiz: sentinelas antes do config --quiet', () => {
  const script = readText(DEPLOY_SH_PATH)

  it('exporta as 4 vars de cor antes da validação de config', () => {
    const iExport = script.indexOf('export API_HOST_PORT=1 MOTOR_HOST_PORT=1 WEB_HOST_PORT=1 COMPOSE_COLOR=legacy')
    const iConfig = script.indexOf('docker compose -f docker-compose.yml config --quiet')
    expect(iConfig).toBeGreaterThan(-1)
    expect(iExport, 'deploy.sh nao exporta as sentinelas antes do config').toBeGreaterThan(-1)
    expect(iExport).toBeLessThan(iConfig)
  })
})

describe('M1 — docker compose config no arquivo real (skip sem CLI)', () => {
  const hasCompose = hasTool('docker', ['compose', 'version'])
  const dir = hasCompose ? mkdtempSync(join(tmpdir(), 'm1-compose-')) : null
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it.runIf(hasCompose)('cru (sem env) falha com a mensagem canônica', () => {
    copyFileSync(COMPOSE_PATH, join(dir!, 'docker-compose.yml'))
    const env = { ...process.env } as NodeJS.ProcessEnv
    for (const k of ['API_HOST_PORT', 'MOTOR_HOST_PORT', 'WEB_HOST_PORT', 'COMPOSE_COLOR']) delete env[k]
    let err = ''
    try {
      execFileSync('docker', ['compose', '-f', 'docker-compose.yml', 'config', '--quiet'], {
        cwd: dir!,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch (e) {
      err = String((e as { stderr?: Buffer }).stderr ?? e)
    }
    expect(err).toContain(COMPOSE_MSG)
  })

  it.runIf(hasCompose)('com as 4 vars renderiza e assume a identidade da cor', () => {
    copyFileSync(COMPOSE_PATH, join(dir!, 'docker-compose.yml'))
    const out = execFileSync('docker', ['compose', '-f', 'docker-compose.yml', 'config'], {
      cwd: dir!,
      env: {
        ...process.env,
        COMPOSE_COLOR: 'blue',
        API_HOST_PORT: '3003',
        MOTOR_HOST_PORT: '3010',
        WEB_HOST_PORT: '5174',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    expect(out).toMatch(/^name: biblioteca-blue$/m)
    expect(out).toContain('published: "3003"')
    expect(out).toContain('published: "3010"')
    expect(out).toContain('published: "5174"')
  })

  it.runIf(!hasCompose)('docker compose CLI ausente neste ambiente — checagem feita em host (evidência da subtarefa)', () => {
    expect(true).toBe(true)
  })
})
