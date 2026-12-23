import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Teste do preflight de slots (M2) em scripts/deploy-blue-green.sh — incidente
// 2026-12-22 (deploy_requests 666/1336 e 667/1335): uma stack legada fora do
// par biblioteca-blue/biblioteca-green sentada nas vagas do slot-alvo fazia o
// 'compose up' morrer ~20min depois com 'Bind for 0.0.0.0:3003 already
// allocated'. O preflight falha em segundos com diagnóstico nomeado
// (container, projeto, porta, criado_em) e a flag opt-in --reclaim para/remove
// os intrusos. Segue o padrão de deploy-blue-green-node-modules-materialize:
// extrai a função do script por marcador e executa com stub `docker` no PATH,
// sem daemon e sem rede. Dependência de sistema ausente (bash) → skip
// explícito via hasTool, nunca falha espúria.

const hasTool = (name: string, args: string[]): boolean => {
  try {
    execFileSync(name, args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
// O stub cobre apenas o docker; bash é o real do sistema.
const hasShellTools = hasTool('bash', ['--version'])
// Caminho absoluto do bash: necessário para o cenário 'docker ausente', em que
// o PATH do filho aponta só para um diretório vazio (sem ele, nem o próprio
// bash resolveria pelo PATH e o erro seria ENOENT do spawn, não o do script).
const BASH_ABS = hasShellTools
  ? execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()
  : 'bash'

// Resolve a partir da localização deste teste (motor-v3/test) — não do cwd.
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT_PATH = resolve(PKG_ROOT, '..', 'scripts', 'deploy-blue-green.sh')

const FLAGS_START_MARKER = '# >>> preflight-flags (M2) >>>'
const FLAGS_END_MARKER = '# <<< preflight-flags (M2) <<<'

/** Extrai o bloco de parsing de flags + atribuição dos posicionais. */
function extractFlagsBlock(): string {
  const lines = readFileSync(SCRIPT_PATH, 'utf8').split('\n')
  const start = lines.findIndex(line => line.trim() === FLAGS_START_MARKER)
  const end = lines.findIndex(line => line.trim() === FLAGS_END_MARKER)
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`marcadores do bloco preflight-flags não encontrados em ${SCRIPT_PATH}`)
  }
  return lines.slice(start + 1, end).join('\n')
}

/** Extrai a função do cabeçalho até o fechamento `^}` (padrão do harness). */
function extractPreflightFunction(): string {
  const lines = readFileSync(SCRIPT_PATH, 'utf8').split('\n')
  const start = lines.findIndex(line => /^preflight_target_slots\(\)\s*\{/.test(line))
  if (start === -1) {
    throw new Error(`funcao preflight_target_slots() nao encontrada em ${SCRIPT_PATH}`)
  }
  const end = lines.findIndex((line, i) => i > start && line === '}')
  if (end === -1) {
    throw new Error('fechamento "^}" da funcao preflight_target_slots nao encontrado')
  }
  return lines.slice(start, end + 1).join('\n')
}

// Stub de docker sem daemon: `ps -q --filter publish=<porta>` consulta um TSV
// de holders (porta\tid\tprojeto\tnome\tstartedAt; projeto vazio = sem label);
// `inspect -f FMT ID` responde `/nome|startedAt|projeto` do mesmo registro;
// `stop` remove o registro (equivale a liberar as bindings da porta); `rm` é
// no-op. DOCKER_STUB_DOWN=1 faz o `ps` falhar (daemon inacessível) e
// DOCKER_STUB_STOP_FAIL=1 faz o `stop` falhar. Toda invocação é registrada em
// $DOCKER_STUB_LOG para asserções de (não) chamada.
const DOCKER_STUB = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'echo "docker $*" >> "$DOCKER_STUB_LOG"',
  'case "$1" in',
  '  ps)',
  '    if [ -n "${DOCKER_STUB_DOWN:-}" ]; then',
  '      echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock." >&2',
  '      exit 1',
  '    fi',
  '    port=""',
  '    for a in "$@"; do case "$a" in publish=*) port="${a#publish=}";; esac; done',
  '    awk -F"\\t" -v p="$port" "\\$1==p" "$DOCKER_STUB_HOLDERS" 2>/dev/null | cut -f2 || true',
  '    exit 0 ;;',
  '  inspect)',
  '    id="$4"',
  '    line="$(awk -F"\\t" -v i="$id" "\\$2==i {print; exit}" "$DOCKER_STUB_HOLDERS" 2>/dev/null || true)"',
  '    if [ -z "$line" ]; then echo "docker-stub: inspect inesperado para $id" >&2; exit 1; fi',
  '    printf "/%s|%s|%s\\n" "$(echo "$line" | cut -f4)" "$(echo "$line" | cut -f5)" "$(echo "$line" | cut -f3)"',
  '    exit 0 ;;',
  '  stop)',
  '    if [ -n "${DOCKER_STUB_STOP_FAIL:-}" ]; then exit 1; fi',
  '    id="$2"',
  '    tmp="$DOCKER_STUB_HOLDERS.tmp.$$"',
  '    awk -F"\\t" -v i="$id" "\\$2!=i" "$DOCKER_STUB_HOLDERS" > "$tmp" && mv "$tmp" "$DOCKER_STUB_HOLDERS"',
  '    exit 0 ;;',
  '  rm) exit 0 ;;',
  '  *) exit 0 ;;',
  'esac',
].join('\n')

interface Harness {
  root: string
  bin: string
  emptyBin: string
  log: string
  funcFile: string
  flagsFile: string
}

let harness: Harness | null = null

function H(): Harness {
  if (!harness) throw new Error('harness nao inicializado (bash indisponivel?)')
  return harness
}

function holdersFile(): string {
  return join(H().root, 'holders.tsv')
}

/** Registro de holder no TSV do stub (projeto vazio = sem label compose). */
function holder(port: string, id: string, project: string, name: string, started = '2026-12-22T15:00:00Z'): string {
  return [port, id, project, name, started].join('\t')
}

function seedHolders(lines: string[]): void {
  writeFileSync(holdersFile(), lines.length ? lines.join('\n') + '\n' : '')
  writeFileSync(H().log, '')
}

beforeAll(() => {
  if (!hasShellTools) return
  const root = mkdtempSync(join(tmpdir(), 'deploy-preflight-slots-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const dockerPath = join(bin, 'docker')
  writeFileSync(dockerPath, DOCKER_STUB)
  chmodSync(dockerPath, 0o755)
  // PATH sem nenhum executável (cenário 'docker ausente').
  const emptyBin = join(root, 'empty-bin')
  mkdirSync(emptyBin)
  writeFileSync(join(root, 'preflight-func.sh'), extractPreflightFunction())
  writeFileSync(join(root, 'flags-block.sh'), extractFlagsBlock())
  harness = {
    root,
    bin,
    emptyBin,
    log: join(root, 'docker-calls.log'),
    funcFile: join(root, 'preflight-func.sh'),
    flagsFile: join(root, 'flags-block.sh'),
  }
})

afterAll(() => {
  if (harness) rmSync(harness.root, { recursive: true, force: true })
})

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

async function runBash(driver: string, env: NodeJS.ProcessEnv, bashCmd = 'bash'): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(bashCmd, ['-c', driver], { env })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string }
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

/** Executa preflight_target_slots com o slot-alvo pedido (blue=3003/3010/5174). */
async function runPreflight(opts: {
  reclaim?: boolean
  target?: 'blue' | 'green'
  dockerAbsent?: boolean
  daemonDown?: boolean
  stopFail?: boolean
} = {}): Promise<RunResult> {
  const h = H()
  const target = opts.target ?? 'blue'
  const ports = target === 'blue'
    ? { project: 'biblioteca-blue', api: 3003, motor: 3010, web: 5174 }
    : { project: 'biblioteca-green', api: 3004, motor: 3011, web: 5175 }
  const driver = [
    'set -euo pipefail',
    'source "$PREFLIGHT_FUNC_FILE"',
    `target="${target}"`,
    `NEW_PROJECT="${ports.project}"`,
    `NEW_API_PORT=${ports.api}`,
    `NEW_MOTOR_PORT=${ports.motor}`,
    `NEW_WEB_PORT=${ports.web}`,
    `RECLAIM_SLOTS=${opts.reclaim ? 1 : 0}`,
    'preflight_target_slots',
  ].join('\n')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Docker ausente: PATH só com diretório vazio (nenhum binário resolvível);
    // o bash é invocado por caminho absoluto nesse caso.
    PATH: opts.dockerAbsent ? h.emptyBin : `${h.bin}:${process.env.PATH ?? ''}`,
    PREFLIGHT_FUNC_FILE: h.funcFile,
    DOCKER_STUB_LOG: h.log,
    DOCKER_STUB_HOLDERS: holdersFile(),
  }
  if (opts.daemonDown) env.DOCKER_STUB_DOWN = '1'
  if (opts.stopFail) env.DOCKER_STUB_STOP_FAIL = '1'
  return runBash(driver, env, opts.dockerAbsent ? BASH_ABS : 'bash')
}

function stubCalls(): string {
  return readFileSync(H().log, 'utf8')
}

describe.skipIf(!hasShellTools)('preflight_target_slots (deploy-blue-green.sh, M2)', () => {
  it('a funcao existe no script e consulta as portas via socket docker (ps --filter publish + inspect)', () => {
    const fn = extractPreflightFunction()
    expect(fn).toContain('docker ps -q --filter "publish=$port"')
    expect(fn).toContain('com.docker.compose.project')
    expect(fn).toContain('.State.StartedAt')
  })

  it('a chamada existe depois de slot_values "$target" e ANTES do compose build (ordem dos marcadores)', () => {
    const lines = readFileSync(SCRIPT_PATH, 'utf8').split('\n')
    const slotIdx = lines.findIndex(line => /^\s*slot_values "\$target"\s*$/.test(line))
    expect(slotIdx, 'slot_values "$target" ausente').toBeGreaterThan(-1)
    const callIdx = lines.findIndex((line, i) => i > slotIdx && /^if ! preflight_target_slots; then$/.test(line))
    expect(callIdx, 'chamada de preflight_target_slots ausente apos slot_values').toBeGreaterThan(slotIdx)
    const buildIdx = lines.findIndex((line, i) => i > callIdx && /docker compose .*build api web/.test(line))
    expect(buildIdx, 'compose build deve vir depois do preflight').toBeGreaterThan(callIdx)
    const trapIdx = lines.findIndex((line, i) => i < callIdx && /trap notify_deploy_on_exit EXIT/.test(line))
    expect(trapIdx, 'preflight deve rodar com o trap de notificacao ativo').toBeGreaterThan(-1)
  })

  it('portas-alvo livres → ok, sem inspect de container', async () => {
    seedHolders([])
    const result = await runPreflight()
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green][preflight] portas-alvo do slot blue livres para biblioteca-blue')
    expect(stubCalls()).not.toContain('docker inspect')
  })

  it('holder = residual do proprio NEW_PROJECT → tolerado (down --remove-orphans cuida)', async () => {
    seedHolders([holder('3003', 'cid-blue-api', 'biblioteca-blue', 'biblioteca-blue-api-1')])
    const result = await runPreflight()
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('residual de biblioteca-blue na porta 3003')
    expect(result.stdout).toContain('livres para biblioteca-blue')
    expect(result.stderr).not.toContain('FALHA')
    expect(stubCalls()).not.toContain('docker stop')
  })

  it('REPRO do incidente 22/12: stack legada (projeto biblioteca-global) em 3003/3010/5174 → falha imediata com diagnostico nomeado', async () => {
    seedHolders([
      holder('3003', 'cid-legacy-api', 'biblioteca-global', 'biblioteca-global-api-1', '2026-12-22T18:00:00Z'),
      holder('3010', 'cid-legacy-motor', 'biblioteca-global', 'biblioteca-global-motor-1', '2026-12-22T18:00:05Z'),
      holder('5174', 'cid-legacy-web', 'biblioteca-global', 'biblioteca-global-web-1', '2026-12-22T18:00:10Z'),
    ])
    const result = await runPreflight()
    expect(result.code).not.toBe(0)
    // As 4 informacoes nomeadas por intruso, no log do lote.
    expect(result.stderr).toContain('intruso: container biblioteca-global-api-1 (id cid-legacy-api) projeto=biblioteca-global porta 3003 criado_em 2026-12-22T18:00:00Z')
    expect(result.stderr).toContain('intruso: container biblioteca-global-motor-1 (id cid-legacy-motor) projeto=biblioteca-global porta 3010 criado_em 2026-12-22T18:00:05Z')
    expect(result.stderr).toContain('intruso: container biblioteca-global-web-1 (id cid-legacy-web) projeto=biblioteca-global porta 5174 criado_em 2026-12-22T18:00:10Z')
    expect(result.stderr).toContain('[deploy-blue-green][preflight] FALHA: portas-alvo do slot blue')
    expect(result.stderr).toContain('--reclaim')
    // Sem a flag: so-falha, nunca para nada.
    expect(stubCalls()).not.toContain('docker stop')
    expect(stubCalls()).not.toContain('docker rm')
  })

  it('holder do outro slot (biblioteca-green) e servicos base em portas alheias → ok, sem falso positivo', async () => {
    seedHolders([
      holder('3004', 'cid-green-api', 'biblioteca-green', 'biblioteca-green-api-1'),
      holder('3011', 'cid-green-motor', 'biblioteca-green', 'biblioteca-green-motor-1'),
      holder('5175', 'cid-green-web', 'biblioteca-green', 'biblioteca-green-web-1'),
      holder('3308', 'cid-mysql', 'biblioteca-global', 'biblioteca-global-mysql-1'),
      holder('9000', 'cid-minio', 'biblioteca-global', 'biblioteca-global-minio-1'),
      holder('8084', 'cid-chat', 'biblioteca-global', 'chat-universal-1'),
    ])
    const result = await runPreflight()
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('livres para biblioteca-blue')
    expect(result.stderr).not.toContain('FALHA')
    // So as portas-alvo (3003/3010/5174) sao consultadas; nada de inspect.
    expect(stubCalls()).toContain('publish=3003')
    expect(stubCalls()).not.toContain('docker inspect')
  })

  it('projeto externo sem label compose tambem e intruso (detem porta-alvo)', async () => {
    seedHolders([holder('3010', 'cid-solto', '', 'motor-solto', '2026-12-20T00:00:00Z')])
    const result = await runPreflight()
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('intruso: container motor-solto (id cid-solto) projeto=<nenhum> porta 3010 criado_em 2026-12-20T00:00:00Z')
  })

  it('--reclaim: para/remove intrusa com log nominal e prossegue; stop unico por container', async () => {
    seedHolders([
      holder('3003', 'cid-legacy-api', 'biblioteca-global', 'biblioteca-global-api-1', '2026-12-22T18:00:00Z'),
      holder('3010', 'cid-legacy-api', 'biblioteca-global', 'biblioteca-global-api-1', '2026-12-22T18:00:00Z'),
      holder('5174', 'cid-legacy-web', 'biblioteca-global', 'biblioteca-global-web-1', '2026-12-22T18:00:10Z'),
    ])
    const result = await runPreflight({ reclaim: true })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[deploy-blue-green][preflight] reclaim: parando biblioteca-global-api-1 (projeto biblioteca-global, porta 3003, criado_em 2026-12-22T18:00:00Z)')
    expect(result.stdout).toContain('[deploy-blue-green][preflight] reclaim: parando biblioteca-global-web-1 (projeto biblioteca-global, porta 5174, criado_em 2026-12-22T18:00:10Z)')
    expect(result.stdout).toContain('livres para biblioteca-blue')
    // O container parado some das consultas das portas seguintes (nao para 2x).
    expect(stubCalls().split('\n').filter(l => l.trim() === 'docker stop cid-legacy-api')).toHaveLength(1)
    expect(stubCalls()).toContain('docker rm cid-legacy-api')
    expect(stubCalls()).toContain('docker stop cid-legacy-web')
  })

  it('--reclaim com stop falho → mantem a falha nomeada (nao prossegue cego)', async () => {
    seedHolders([holder('3003', 'cid-teimoso', 'biblioteca-global', 'biblioteca-global-api-1')])
    const result = await runPreflight({ reclaim: true, stopFail: true })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('reclaim falhou ao parar biblioteca-global-api-1 (porta 3003)')
    expect(result.stderr).toContain('intruso: container biblioteca-global-api-1')
    expect(result.stderr).toContain('[deploy-blue-green][preflight] FALHA: portas-alvo do slot blue')
  })

  it('docker ausente do PATH → falha clara de pre-requisito (nao silenciosa)', async () => {
    seedHolders([])
    const result = await runPreflight({ dockerAbsent: true })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('[deploy-blue-green][preflight] FALHA: docker ausente do PATH')
  })

  it('daemon inacessivel (docker ps falha) → falha clara, nunca ok silencioso', async () => {
    seedHolders([])
    const result = await runPreflight({ daemonDown: true })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('[deploy-blue-green][preflight] FALHA: docker ps indisponível')
  })

  it('script inteiro passa em bash -n (sintaxe)', () => {
    execFileSync('bash', ['-n', SCRIPT_PATH], { stdio: 'ignore' })
  })
})

describe.skipIf(!hasShellTools)('parsing --reclaim antes dos posicionais (deploy-blue-green.sh)', () => {
  async function runFlags(args: string[]): Promise<RunResult> {
    const h = H()
    const driver = [
      'set -euo pipefail',
      `source "${h.flagsFile}"`,
      'printf "%s|%s|%s|%s|%s\\n" "$REPO_ROOT" "$EXPECTED_DEPLOY_COMMIT" "$DEPLOY_BATCH_ID" "$BASE_BRANCH" "$RECLAIM_SLOTS"',
    ].join('\n')
    try {
      const { stdout } = await execFileAsync('bash', ['-c', driver, 'test.sh', ...args])
      return { code: 0, stdout, stderr: '' }
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string }
      return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
    }
  }

  it('invocacao canonica do motor (4 posicionais, sem flag) é retrocompativel', async () => {
    const result = await runFlags(['/repo/root', 'abc1234', 'batch-42', 'base-desenvolvimento'])
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('/repo/root|abc1234|batch-42|base-desenvolvimento|0')
  })

  it('base_branch continua com default historico quando omitida', async () => {
    const result = await runFlags(['/repo/root', 'abc1234', 'batch-42'])
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('/repo/root|abc1234|batch-42|base-desenvolvimento|0')
  })

  it('--reclaim antes dos posicionais nao desloca os posicionais', async () => {
    const result = await runFlags(['--reclaim', '/repo/root', 'abc1234', 'batch-42', 'base-desenvolvimento'])
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('/repo/root|abc1234|batch-42|base-desenvolvimento|1')
  })

  it('--reclaim depois dos posicionais tambem e reconhecido', async () => {
    const result = await runFlags(['/repo/root', 'abc1234', 'batch-42', 'base-desenvolvimento', '--reclaim'])
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('/repo/root|abc1234|batch-42|base-desenvolvimento|1')
  })
})
