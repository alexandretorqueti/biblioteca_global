/**
 * GF4 (b/c/d) — `provisionFeatureBranch`: flag MOTOR_FEATURES_ENABLED, lease de
 * integração (`project:<slug>:integration` em motor_queue_leadership), idempotência
 * dupla git+DB e gravação de `funcionalidades.last_synced_base_sha`.
 *
 * Pool mockado no mesmo padrão de queue-leadership.test.ts; um cenário E2E usa
 * repositório git temporário real com o `ensureFeatureBranch` canônico.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MOTOR_FEATURES_ENABLED_FLAG,
  provisionFeatureBranch,
} from '../src/features/feature-provision.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

interface FuncionalidadeState {
  id: number
  project_slug: string
  slug: string
  base_branch: string
  last_synced_base_sha: string | null
  status: string
}

interface FakeDbOptions {
  flag?: string | null
  funcionalidade?: FuncionalidadeState | null
  /** holder inicial por chave de lease (simula lease ocupado por outra instância). */
  holders?: Record<string, string>
  seq?: string[]
}

/** Pool fake que interpreta os SQL canônicos de lease/flag/funcionalidades. */
function createFakeDb(options: FakeDbOptions = {}) {
  const holders: Record<string, string> = { ...(options.holders ?? {}) }
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const funcionalidade = options.funcionalidade ?? null
  const seq = options.seq
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).trim()
    calls.push({ sql: s, params })
    if (s.startsWith('SELECT valor FROM motor_configuracoes')) {
      seq?.push('flag')
      return [options.flag == null ? [] : [{ valor: options.flag }], []]
    }
    if (s.startsWith('INSERT INTO motor_queue_leadership')) {
      seq?.push('lease-acquire')
      const key = String(params[0]); const holder = String(params[1])
      if (!holders[key] || holders[key] === holder) holders[key] = holder
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT holder_id FROM motor_queue_leadership')) {
      const holder = holders[String(params[0])]
      return [holder ? [{ holder_id: holder }] : [], []]
    }
    if (s.startsWith('UPDATE motor_queue_leadership')) {
      seq?.push('lease-release')
      const key = String(params[0]); const holder = String(params[1])
      if (holders[key] === holder) delete holders[key]
      return [{ affectedRows: 1 }, []]
    }
    if (s.startsWith('SELECT id, project_slug') && s.includes('FROM funcionalidades')) {
      seq?.push('entity-read')
      return [funcionalidade ? [funcionalidade] : [], []]
    }
    if (s.startsWith('UPDATE funcionalidades')) {
      seq?.push('entity-update')
      if (funcionalidade) funcionalidade.last_synced_base_sha = String(params[0])
      return [{ affectedRows: 1 }, []]
    }
    throw new Error(`SQL inesperado no mock: ${s.slice(0, 80)}`)
  })
  return { query, calls, holders }
}

type FakeDb = ReturnType<typeof createFakeDb>

function makeFuncionalidade(overrides: Partial<FuncionalidadeState> = {}): FuncionalidadeState {
  return {
    id: 7,
    project_slug: 'meu-projeto',
    slug: 'login-sso',
    base_branch: 'base-desenvolvimento',
    last_synced_base_sha: null,
    status: 'em_andamento',
    ...overrides,
  }
}

const LEASE_ARGS = {
  funcionalidadeId: 7,
  repoPath: '/repo/qualquer',
}

/** deps rápidos para não esperar retry real de 2s nos testes. */
const fastLeaseDeps = {
  flagResolver: async () => true,
  instanceId: 'test@host',
  leaseRetryDelayMs: 0,
  leaseWaitTimeoutMs: 5,
  sleep: () => new Promise<void>(resolve => setTimeout(resolve, 1)),
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

describe('provisionFeatureBranch (GF4 b/c/d)', () => {
  it('flag desligada = zero efeito: só lê a flag, sem lease, sem entidade, sem git', async () => {
    const db = createFakeDb({ flag: '0' })
    const ensure = vi.fn()

    const result = await provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps,
      flagResolver: undefined,
      ensure,
    })

    expect(result).toEqual({ enabled: false, skipped: 'flag_desativada' })
    expect(ensure).not.toHaveBeenCalled()
    expect(db.calls).toHaveLength(1)
    expect(db.calls[0].sql).toContain('motor_configuracoes')
    expect(db.calls[0].params).toEqual([MOTOR_FEATURES_ENABLED_FLAG])
    expect(db.calls.some(call => call.sql.includes('motor_queue_leadership'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('funcionalidades'))).toBe(false)
  })

  it('flag ausente (tabela sem chave) também é desligado por default', async () => {
    const db = createFakeDb({ flag: null })
    const ensure = vi.fn()

    const result = await provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps,
      flagResolver: undefined,
      ensure,
    })

    expect(result.enabled).toBe(false)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('primeira provisão: lease certo, ordem acquire→ensure→grava→release, sha na entidade', async () => {
    const seq: string[] = []
    const db = createFakeDb({ funcionalidade: makeFuncionalidade(), seq })
    const ensure = vi.fn(async () => ({ branch: 'feat/login-sso', sha: 'SHA1', created: true }))

    const result = await provisionFeatureBranch(db as unknown as never, {
      funcionalidadeId: 7,
      repoPath: '/repo/x',
      repoPathHost: '/host/x',
      projectLayout: 'monorepo',
    }, { ...fastLeaseDeps, ensure: async (input) => { seq.push('ensure'); return ensure(input) } })

    expect(result).toEqual({
      enabled: true, funcionalidadeId: 7, branch: 'feat/login-sso', sha: 'SHA1',
      created: true, recorded: true,
    })
    // lease pela chave canônica do motor (integrationResourceKey → project:<slug>:integration)
    const acquire = db.calls.find(call => call.sql.startsWith('INSERT INTO motor_queue_leadership'))
    expect(acquire?.params[0]).toBe('project:meu-projeto:integration')
    const release = db.calls.find(call => call.sql.startsWith('UPDATE motor_queue_leadership'))
    expect(release?.params).toEqual(['project:meu-projeto:integration', 'test@host'])
    // git recebe slug/base_branch da ENTIDADE (fonte de verdade)
    expect(ensure).toHaveBeenCalledWith({
      repoPath: '/repo/x',
      repoPathHost: '/host/x',
      projectLayout: 'monorepo',
      baseBranch: 'base-desenvolvimento',
      slug: 'login-sso',
    })
    // gravação do sha retornado na coluna existente
    const update = db.calls.find(call => call.sql.startsWith('UPDATE funcionalidades'))
    expect(update?.params).toEqual(['SHA1', 7])
    // ordem: git só depois de adquirir o lease; liberação sempre no fim
    expect(seq).toEqual(['entity-read', 'lease-acquire', 'entity-read', 'ensure', 'entity-update', 'lease-release'])
    expect(ensure).toHaveBeenCalledTimes(1)
  })

  it('re-execução com sha gravado e branch existente não regrava a entidade', async () => {
    const funcionalidade = makeFuncionalidade({ last_synced_base_sha: 'SHA1' })
    const db = createFakeDb({ funcionalidade })
    const ensure = vi.fn(async () => ({ branch: 'feat/login-sso', sha: 'SHA1', created: false }))

    const result = await provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps, ensure,
    })

    expect(result).toMatchObject({ enabled: true, created: false, recorded: false, sha: 'SHA1' })
    expect(db.calls.some(call => call.sql.startsWith('UPDATE funcionalidades'))).toBe(false)
    expect(funcionalidade.last_synced_base_sha).toBe('SHA1')
    expect(db.calls.some(call => call.sql.startsWith('UPDATE motor_queue_leadership'))).toBe(true)
  })

  it('recovery: sha gravado mas branch recriada (created=true) regrava o novo sha', async () => {
    const funcionalidade = makeFuncionalidade({ last_synced_base_sha: 'SHA1' })
    const db = createFakeDb({ funcionalidade })
    const ensure = vi.fn(async () => ({ branch: 'feat/login-sso', sha: 'SHA2', created: true }))

    const result = await provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps, ensure,
    })

    expect(result).toMatchObject({ created: true, recorded: true, sha: 'SHA2' })
    expect(funcionalidade.last_synced_base_sha).toBe('SHA2')
  })

  it('branch órfã pré-existente sem sha na entidade é adotada e o sha é gravado', async () => {
    const db = createFakeDb({ funcionalidade: makeFuncionalidade() })
    const ensure = vi.fn(async () => ({ branch: 'feat/login-sso', sha: 'ORFA', created: false }))

    const result = await provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps, ensure,
    })

    expect(result).toMatchObject({ created: false, recorded: true, sha: 'ORFA' })
  })

  it('lease ocupado → falha limpa lease_indisponivel sem tocar no git e sem liberar o lease alheio', async () => {
    const db = createFakeDb({
      funcionalidade: makeFuncionalidade(),
      holders: { 'project:meu-projeto:integration': 'outra-instancia@host' },
    })
    const ensure = vi.fn()

    await expect(provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps, ensure,
    })).rejects.toThrow(/lease_indisponivel/)

    expect(ensure).not.toHaveBeenCalled()
    expect(db.holders['project:meu-projeto:integration']).toBe('outra-instancia@host')
    expect(db.calls.some(call => call.sql.startsWith('UPDATE motor_queue_leadership'))).toBe(false)
    expect(db.calls.some(call => call.sql.startsWith('UPDATE funcionalidades'))).toBe(false)
  })

  it('erro do git propaga e o lease é SEMPRE liberado no finally', async () => {
    const db = createFakeDb({ funcionalidade: makeFuncionalidade() })
    const ensure = vi.fn(async () => { throw new Error('repo_inacessivel: boom') })

    await expect(provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps, ensure,
    })).rejects.toThrow(/repo_inacessivel/)

    const release = db.calls.find(call => call.sql.startsWith('UPDATE motor_queue_leadership'))
    expect(release?.params).toEqual(['project:meu-projeto:integration', 'test@host'])
    expect(db.holders['project:meu-projeto:integration']).toBeUndefined()
    expect(db.calls.some(call => call.sql.startsWith('UPDATE funcionalidades'))).toBe(false)
  })

  it('entidade inexistente → funcionalidade_nao_encontrada antes de disputar lease', async () => {
    const db = createFakeDb({ funcionalidade: null })
    const ensure = vi.fn()

    await expect(provisionFeatureBranch(db as unknown as never, LEASE_ARGS, {
      ...fastLeaseDeps, ensure,
    })).rejects.toThrow(/funcionalidade_nao_encontrada/)

    expect(ensure).not.toHaveBeenCalled()
    expect(db.calls.some(call => call.sql.includes('motor_queue_leadership'))).toBe(false)
  })

  it('funcionalidadeId inválido falha sem I/O de lease/git', async () => {
    const db = createFakeDb({ funcionalidade: makeFuncionalidade() })
    const ensure = vi.fn()

    await expect(provisionFeatureBranch(db as unknown as never, {
      ...LEASE_ARGS, funcionalidadeId: 0,
    }, { ...fastLeaseDeps, ensure })).rejects.toThrow(/funcionalidade_invalida/)
    expect(ensure).not.toHaveBeenCalled()
    expect(db.calls.every(call => !call.sql.includes('motor_queue_leadership'))).toBe(true)
  })

  it('E2E com repo git real: cria 1x com sha gravado; re-execução não recria, não reseta, não regrava (mesmo com base avançada)', async () => {
    // repo temporário real com 1 commit na base
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-feature-provision-'))
    temporaryPaths.push(root)
    const repo = join(root, 'repo')
    await git(['init', '-b', 'main', repo], root)
    await git(['config', 'user.email', 'test@example.invalid'], repo)
    await git(['config', 'user.name', 'Motor v3 test'], repo)
    await writeFile(join(repo, 'a.txt'), 'a\n')
    await git(['add', '.'], repo)
    await git(['commit', '-m', 'commit 1'], repo)
    const baseHead = await git(['rev-parse', 'main'], repo)

    const funcionalidade = makeFuncionalidade({
      project_slug: 'projeto-e2e', slug: 'bloco-x', base_branch: 'main',
    })
    const db = createFakeDb({ funcionalidade })

    // 1ª provisão: cria feat/bloco-x no HEAD da base e grava o sha na entidade
    const primeira = await provisionFeatureBranch(db as unknown as never, {
      funcionalidadeId: 7, repoPath: repo,
    }, { ...fastLeaseDeps, ensure: undefined })

    expect(primeira).toMatchObject({
      enabled: true, branch: 'feat/bloco-x', sha: baseHead, created: true, recorded: true,
    })
    expect(await git(['rev-parse', 'feat/bloco-x'], repo)).toBe(baseHead)
    expect(funcionalidade.last_synced_base_sha).toBe(baseHead)
    expect(db.holders['project:projeto-e2e:integration']).toBeUndefined()

    // avança a base: re-execução NÃO deve mover/resetar a feat nem regrava sha
    await writeFile(join(repo, 'b.txt'), 'b\n')
    await git(['add', '.'], repo)
    await git(['commit', '-m', 'commit 2'], repo)
    const novaBaseHead = await git(['rev-parse', 'main'], repo)
    expect(novaBaseHead).not.toBe(baseHead)
    const showRefAntes = await git(['show-ref'], repo)

    const segunda = await provisionFeatureBranch(db as unknown as never, {
      funcionalidadeId: 7, repoPath: repo,
    }, { ...fastLeaseDeps, ensure: undefined })

    expect(segunda).toMatchObject({ created: false, recorded: false, sha: baseHead })
    expect(await git(['show-ref'], repo)).toBe(showRefAntes)
    expect(await git(['rev-parse', 'feat/bloco-x'], repo)).toBe(baseHead)
    expect(funcionalidade.last_synced_base_sha).toBe(baseHead)
    expect(db.calls.filter(call => call.sql.startsWith('UPDATE funcionalidades'))).toHaveLength(1)
  })
})
