// @vitest-environment node
/**
 * GF17 (subtarefa 3) — E2E do `projects/gerenteagentes/scripts/ambiente-teste.sh`.
 *
 * Padrão de harness: git REAL (bare origin + clone com `feat/<slug>`, como no
 * e2e da GF11) + stubs de `docker`/`ss`/`curl`/`npm` no PATH. Prova os
 * critérios de aceite da subtarefa:
 *
 * 1. `bash -n` limpo do script e da lib de wait;
 * 2. todo `docker compose` EXECUTADO (log do stub) carrega
 *    `-p biblioteca-test-<slug>` — nenhum literal de projeto azul/verde/legado
 *    é alvo de up/down (grep estático + asserção dinâmica);
 * 3. slug inválido sai !=0 ANTES de qualquer docker (log de stub inexistente);
 * 4. porta ocupada falha com "porta ocupada" sem chamar compose e sem matar
 *    processo (script não contém stop/restart/kill/fuser/pkill);
 * 5. up: worktree destacado FORA do checkout, npm ci do worktree, compose
 *    dedicado gerado (name/portas/volumes prefixados, sem migrations — o
 *    entrypoint da imagem é substituído; ApplyProjectMigrationsCli nunca é
 *    invocado), saída `OK` com URLs;
 * 6. fetch degradado (origin inacessível) usa a ref rastreada — padrão GF11;
 * 7. down: idempotente com projeto ausente; com compose file presente usa
 *    `down -v --remove-orphans`; falha de down sem containers = sucesso;
 *    resquício com nome fora do prefixo `biblioteca-test-` fica intocável (R5).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', '..', 'scripts', 'ambiente-teste.sh')
const LIB_HTTP_WAIT = join(HERE, '..', '..', 'scripts', 'lib', 'http-wait.sh')

const SLUG = 'gf17-demo'
const PORTA_API = '3298'
const PORTA_FRONT = '3299'

// Stubs: `\${...}` mantém o literal `${...}` para expansão pelo bash.
const DOCKER_STUB = `#!/usr/bin/env bash
echo "docker $*" >> "\${STUB_LOG:?stub sem STUB_LOG}"
if [ "\${1:-}" = "compose" ]; then
  for a in "$@"; do
    if [ "$a" = "down" ] && [ -n "\${STUB_COMPOSE_DOWN_FAIL:-}" ]; then exit 1; fi
  done
  exit 0
fi
if [ "\${1:-}" = "ps" ]; then
  if [ -n "\${STUB_PS_OUT:-}" ]; then printf '%s\\n' "$STUB_PS_OUT"; fi
  exit 0
fi
if [ "\${1:-}" = "inspect" ]; then
  printf '/%s\\n' "\${STUB_INSPECT_NAME:-biblioteca-test-gf17-demo-web-1}"
  exit 0
fi
exit 0
`

const SS_STUB = `#!/usr/bin/env bash
echo "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port"
if [ -n "\${STUB_SS_BUSY:-}" ]; then
  echo "LISTEN 0      4096   0.0.0.0:\${STUB_SS_BUSY}        0.0.0.0:*"
fi
`

const CURL_STUB = `#!/usr/bin/env bash
echo 200
`

const NPM_STUB = `#!/usr/bin/env bash
echo "npm $*" >> "\${STUB_LOG:?stub sem STUB_LOG}"
exit 0
`

interface Fixture {
  base: string
  repo: string
  bin: string
  ambient: string
  log: string
}

const fixtures: string[] = []

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/** bare origin + clone com base e `feat/gf17-demo` pushed (topologia do e2e GF11). */
function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'amb-teste-'))
  fixtures.push(base)
  const bin = join(base, 'bin')
  const repo = join(base, 'repo')
  mkdirSync(bin)
  for (const [name, body] of [
    ['docker', DOCKER_STUB],
    ['ss', SS_STUB],
    ['curl', CURL_STUB],
    ['npm', NPM_STUB],
  ] as const) {
    const p = join(bin, name)
    writeFileSync(p, body)
    chmodSync(p, 0o755)
  }
  const origin = join(base, 'origin.git')
  git(['init', '--bare', origin], base)
  git(['init', '-b', 'base-desenvolvimento', repo], base)
  git(['config', 'user.email', 'motor@test.local'], repo)
  git(['config', 'user.name', 'Motor Test'], repo)
  git(['config', 'commit.gpgsign', 'false'], repo)
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fixture-amb', version: '1.0.0' }, null, 2) + '\n')
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2) + '\n')
  git(['add', '-A'], repo)
  git(['commit', '-m', 'base'], repo)
  git(['remote', 'add', 'origin', origin], repo)
  git(['push', '-u', 'origin', 'base-desenvolvimento'], repo)
  git(['checkout', '-b', `feat/${SLUG}`], repo)
  writeFileSync(join(repo, 'marcador.txt'), `feat ${SLUG}\n`)
  git(['add', '-A'], repo)
  git(['commit', '-m', `feat: ${SLUG}`], repo)
  git(['push', '-u', 'origin', `feat/${SLUG}`], repo)
  return { base, repo, bin, ambient: join(base, 'ambientede'), log: join(base, 'calls.log') }
}

function runScript(
  fx: Fixture,
  args: string[],
  extraEnv: Record<string, string> = {},
  logPath?: string,
) {
  return spawnSync('bash', [SCRIPT, ...args], {
    cwd: fx.base,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fx.bin}:${process.env.PATH}`,
      AMBIENTE_TESTE_ROOT: fx.ambient,
      STUB_LOG: logPath ?? fx.log,
      ...extraEnv,
    },
  })
}

function logLines(fx: Fixture, logPath?: string): string[] {
  const log = logPath ?? fx.log
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8').split('\n').filter(line => line.trim().length > 0)
}

function composeLines(lines: string[]): string[] {
  return lines.filter(line => line.startsWith('docker compose'))
}

afterAll(() => {
  for (const dir of fixtures) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
})

describe('ambiente-teste.sh — guardas estáticas (R5)', () => {
  it('bash -n limpo no script e na lib http-wait', () => {
    for (const file of [SCRIPT, LIB_HTTP_WAIT]) {
      const r = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
      expect(r.stderr, `bash -n falhou em ${file}`).toBe('')
      expect(r.status, `bash -n falhou em ${file}`).toBe(0)
    }
  })

  it('toda linha executável de `docker compose` carrega -p "biblioteca-test-${SLUG}" literal', () => {
    const src = readFileSync(SCRIPT, 'utf8')
    const commandLines = src
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.includes('docker compose') && !line.startsWith('#'))
    expect(commandLines.length).toBeGreaterThan(0)
    for (const line of commandLines) {
      expect(line).toContain('-p "biblioteca-test-${SLUG}"')
    }
  })

  it('nenhum literal de projeto azul/verde/legado aparece no script', () => {
    const src = readFileSync(SCRIPT, 'utf8')
    expect(src).not.toMatch(/biblioteca-(blue|green|global|azul|verde)/)
    // proíbe -p de compose com qualquer prefixo que não seja biblioteca-test-
    expect(src).not.toMatch(/compose\s+[^|\n]*-p\s+["']?biblioteca-(?!test-)/)
  })

  it('script não mata processo nem para/restart/kill container; resquício é removido só com prefixo biblioteca-test-', () => {
    const src = readFileSync(SCRIPT, 'utf8')
    const code = src
      .split('\n')
      .map(line => line.trim())
      .filter(line => !line.startsWith('#'))
      .join('\n')
    expect(code).not.toMatch(/\bdocker\s+(stop|restart|kill)\b/)
    expect(code).not.toMatch(/\b(fuser|pkill)\b/)
    expect(code).not.toMatch(/\bkill\s+-9\b/)
    expect(code).toMatch(/biblioteca-test-\*\)\s+docker rm -f/)
    expect(code).toContain('intocável (R5)')
  })

  it('subcomando desconhecido sai !=0 sem chamar docker', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['status', SLUG])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('uso: ambiente-teste.sh')
    expect(logLines(fx)).toHaveLength(0)
  })
})

describe('ambiente-teste.sh — up', () => {
  it('sobe ambiente dedicado: compose SOMENTE com -p biblioteca-test-<slug>, worktree fora do repo, npm ci e OK com URLs', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['up', SLUG, fx.repo, PORTA_API, PORTA_FRONT, 'host.docker.internal', '3308'])
    expect(r.stderr).toBe('') // avisos são toleráveis? não: up limpo não deve alertar
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`URL_FRONT=http://host.docker.internal:${PORTA_FRONT}/`)
    expect(r.stdout).toContain(`URL_API=http://host.docker.internal:${PORTA_API}/`)
    expect(r.stdout).toMatch(new RegExp(`^OK front=http://127\\.0\\.0\\.1:${PORTA_FRONT}/ api=http://127\\.0\\.0\\.1:${PORTA_API}/ compose=biblioteca-test-${SLUG} sha=[a-f0-9]+$`, 'm'))

    const lines = logLines(fx)
    const composed = composeLines(lines)
    expect(composed.length).toBeGreaterThanOrEqual(2) // build + up
    for (const line of composed) {
      expect(line).toContain(`-p biblioteca-test-${SLUG}`)
    }
    expect(composed.some(line => /\bbuild\b/.test(line))).toBe(true)
    expect(composed.some(line => line.includes(' up -d'))).toBe(true)
    expect(lines).toContain('npm ci')

    // worktree destacado FORA do checkout, com o conteúdo da feat
    const worktree = join(fx.ambient, SLUG, 'src')
    expect(existsSync(join(worktree, 'marcador.txt'))).toBe(true)
    expect(worktree.startsWith(fx.repo + '/')).toBe(false)
    expect(git(['worktree', 'list', '--porcelain'], fx.repo)).toContain(worktree)

    // compose dedicado gerado: name, portas publicadas, volumes prefixados,
    // MySQL compartilhado por parâmetro e SEM entrypoint de migrations
    const composePath = join(fx.ambient, SLUG, 'compose.yml')
    const compose = readFileSync(composePath, 'utf8')
    expect(compose).toContain(`name: biblioteca-test-${SLUG}`)
    expect(compose).toContain(`- "${PORTA_API}:3001"`)
    expect(compose).toContain(`- "${PORTA_FRONT}:80"`)
    expect(compose).toContain(`biblioteca-test-${SLUG}_anexos:`)
    expect(compose).toContain('MYSQL_HOST: host.docker.internal')
    expect(compose).toContain('MYSQL_PORT: "3308"')
    expect(compose).toContain('entrypoint: ["sh", "-c", "cd /app/apps/api && exec node -r @swc-node/register src/main.ts"]')
    expect(compose).not.toContain('db:migrate')
    expect(compose).not.toContain('ApplyProjectMigrationsCli')
    // nenhuma rede/volume compartilhado com produção
    expect(compose).not.toMatch(/external:\s*true/)
    expect(compose).not.toContain('biblioteca-shared')
  })

  it('fetch inacessível degrada para a ref local rastreada (padrão GF11) e sobe', () => {
    const fx = makeFixture()
    git(['remote', 'set-url', 'origin', join(fx.base, 'origin-inexistente.git')], fx.repo)
    const r = runScript(fx, ['up', SLUG, fx.repo, PORTA_API, PORTA_FRONT, 'host.docker.internal', '3308'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain("degradando para refs locais")
    expect(r.stdout).toMatch(/^OK /m)
    for (const line of composeLines(logLines(fx))) {
      expect(line).toContain(`-p biblioteca-test-${SLUG}`)
    }
  })

  it.each([
    ['slug vazio', ''],
    ['slug com barra', '../evil'],
    ['slug com espaço', 'mau slug'],
    ['slug maiúsculo', 'GF17-Demo'],
  ])('recusa %s antes de qualquer docker (exit !=0, nenhum stub chamado)', (_label, slug) => {
    const fx = makeFixture()
    const r = runScript(fx, ['up', slug, fx.repo, PORTA_API, PORTA_FRONT, 'host.docker.internal', '3308'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('slug')
    expect(logLines(fx)).toHaveLength(0)
  })

  it('porta ocupada: falha "porta ocupada" sem chamar compose e sem matar ocupante', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['up', SLUG, fx.repo, PORTA_API, PORTA_FRONT, 'host.docker.internal', '3308'], {
      STUB_SS_BUSY: PORTA_FRONT,
    })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain(`porta ocupada: ${PORTA_FRONT}`)
    expect(composeLines(logLines(fx))).toHaveLength(0)
  })

  it('portaApi == portaFront é recusada antes do docker', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['up', SLUG, fx.repo, PORTA_API, PORTA_API, 'host.docker.internal', '3308'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('não podem ser iguais')
    expect(logLines(fx)).toHaveLength(0)
  })

  it('porta não numérica é recusada antes do docker', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['up', SLUG, fx.repo, '32a8', PORTA_FRONT, 'host.docker.internal', '3308'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('porta inválida')
    expect(logLines(fx)).toHaveLength(0)
  })
})

describe('ambiente-teste.sh — down', () => {
  it('projeto inexistente = sucesso idempotente (sem nenhum docker compose)', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['down', SLUG])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('OK')
    const lines = logLines(fx)
    expect(composeLines(lines)).toHaveLength(0)
    // a checagem de resquícios usa label do projeto dedicado, nunca lista geral
    expect(lines.some(line => line.startsWith('docker ps') && line.includes(`label=com.docker.compose.project=biblioteca-test-${SLUG}`))).toBe(true)
  })

  it('slug inválido no down sai !=0 antes de qualquer docker', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['down', 'BAD SLUG'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('slug')
    expect(logLines(fx)).toHaveLength(0)
  })

  it('ambiente ativo: down com -v --remove-orphans no projeto dedicado e worktree apagado', () => {
    const fx = makeFixture()
    const upLog = join(fx.base, 'up.log')
    const up = runScript(fx, ['up', SLUG, fx.repo, PORTA_API, PORTA_FRONT, 'host.docker.internal', '3308'], {}, upLog)
    expect(up.status).toBe(0)
    const worktree = join(fx.ambient, SLUG, 'src')
    expect(existsSync(worktree)).toBe(true)

    const downLog = join(fx.base, 'down.log')
    const r = runScript(fx, ['down', SLUG], {}, downLog)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`OK ambiente biblioteca-test-${SLUG} derrubado`)
    const composed = composeLines(logLines(fx, downLog))
    expect(composed).toHaveLength(1)
    expect(composed[0]).toContain(`-p biblioteca-test-${SLUG}`)
    expect(composed[0]).toContain('down -v --remove-orphans')
    expect(existsSync(worktree)).toBe(false)
    expect(existsSync(join(fx.ambient, SLUG))).toBe(false)
    expect(git(['worktree', 'list', '--porcelain'], fx.repo)).not.toContain(worktree)
  })

  it('compose down falhando sem containers do projeto = sucesso (idempotente)', () => {
    const fx = makeFixture()
    const dir = join(fx.ambient, SLUG)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'compose.yml'), `name: biblioteca-test-${SLUG}\nservices: {}\n`)
    const r = runScript(fx, ['down', SLUG], { STUB_COMPOSE_DOWN_FAIL: '1' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('idempotente')
    expect(existsSync(dir)).toBe(false)
  })

  it('resquício com nome fora do prefixo biblioteca-test- fica intocável (R5)', () => {
    const fx = makeFixture()
    const r = runScript(fx, ['down', SLUG], {
      STUB_PS_OUT: 'cafe01',
      STUB_INSPECT_NAME: 'container-de-producao-qualquer',
    })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('intocável (R5)')
    const lines = logLines(fx)
    expect(lines.some(line => line.startsWith('docker rm'))).toBe(false)
    // e jamais um compose sem o projeto dedicado
    for (const line of composeLines(lines)) {
      expect(line).toContain(`-p biblioteca-test-${SLUG}`)
    }
  })

  it('re-up substitui o ambiente anterior sem tocar em outro projeto', () => {
    const fx = makeFixture()
    const first = runScript(fx, ['up', SLUG, fx.repo, PORTA_API, PORTA_FRONT, 'host.docker.internal', '3308'])
    expect(first.status).toBe(0)
    const secondLog = join(fx.base, 'second.log')
    const second = runScript(fx, ['up', SLUG, fx.repo, PORTA_API, PORTA_FRONT, 'host.docker.internal', '3308'], {}, secondLog)
    expect(second.status).toBe(0)
    expect(second.stdout).toMatch(/^OK /m)
    for (const line of composeLines(logLines(fx, secondLog))) {
      expect(line).toContain(`-p biblioteca-test-${SLUG}`)
    }
    expect(existsSync(join(fx.ambient, SLUG, 'src', 'marcador.txt'))).toBe(true)
  })
})
