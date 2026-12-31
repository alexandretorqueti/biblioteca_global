/**
 * Subtarefa do task-p2-1428 ("Botao Confirmar Deploy"): cobertura unitaria dos criterios de aceite.
 * Pool stateful roteado por fragmento unico de SQL + executor git stubbed — sem MySQL/git reais.
 */

import { describe, expect, it } from 'vitest'
import type { Pool } from 'mysql2/promise'
import {
  runTaskDeployVerification,
  TaskNotFoundError,
  DeployVerificationUnavailableError,
  parseFilesChanged,
  divergentPathsFromDiff,
  gitIsAncestor,
  objectExists,
} from '../src/deploy/TaskDeployVerification.js'

// ---------------------------------------------------------------------------
// Fake pool roteado por fragmento unico de SQL (espeho review-outcome-reconciler.test.ts)
// ---------------------------------------------------------------------------

interface FakePoolSpec {
  /** [] => tarefa nao encontrada; omitido => [{id:42,...}] presente. */
  task?: unknown[] | null
  config?: unknown[] | null // repo_path vazio ou lista vazia => config_repo_ausente. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
  reviews?: Array<{ files_changed: unknown }> | null
  facts?: Record<string, string | null> | null // {} => nenhuma entrega persistida nos fatos.
  requests?: Array<{ requested_commit: string; base_branch?: string | null }> | null
  linkedBatch?: Array<{ batch_id: string; expected_commit: string }> | null // evidencia A quando nao-vazia.
  lastSucceededRepoBranch?: Array<{ expected_commit: string }> | null // ref preferencial via lote succeeded do repo/branch.
  workspaceShas?: Array<{ workspace_commit_sha: string | null; workspace_base_commit: string | null }> | null
}

function makeFakePool(spec: FakePoolSpec): Pool & { calls: Array<[string, readonly unknown[]]> } {
  const calls: Array<[string, readonly unknown[]]> = []
  const query = async (sql: string, params?: readonly unknown[]) => {
    const s = String(sql)
    calls.push([s, params ?? []])
    let rows: unknown[] = []
    if (/FROM tarefas t WHERE/.test(s)) {
      rows = spec.task === undefined ? [{ id: 42, projeto_id: 7 }] : spec.task ?? []
    } else if (/projeto_motor_config pmc WHERE/.test(s)) {
      rows = spec.config === undefined ? [{ repo_path: '/repo/proj', branch_trabalho: 'main' }] : spec.config ?? []
    } else if (/motor_subtask_reviews r INNER JOIN subtarefas/.test(s)) {
      rows = spec.reviews ?? []
    } else if (/SELECT f\.integration_commit_sha/.test(s)) {
      rows = spec.facts == null ? [{}] : [spec.facts]
    } else if (/deploy_requests dr WHERE dr\.tarefa_id/.test(s)) {
      rows = spec.requests ?? []
    } else if (/dr\.status = 'succeeded' AND b\.status = 'succeeded'/.test(s)) {
      rows = spec.linkedBatch ?? []
    } else if (/deploy_batches WHERE .*repo_path/.test(s)) {
      rows = spec.lastSucceededRepoBranch ?? []
    } else if (/SELECT s\.workspace_commit_sha/.test(s)) {
      rows = spec.workspaceShas ?? []
    }
    return [rows] // mysql2 devolve [rows, fields]; o modulo so consome a primeira posicao. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
  }
  const pool = { query } as unknown as Pool & { calls: Array<[string, readonly unknown[]]> }
  ;(pool as unknown as { calls: Array<[string, readonly unknown[]]> }).calls = calls
  return pool
}

// ---------------------------------------------------------------------------
// Fake git roteado por args (convencao code===1 de ReviewOutcomeReconciler.gitIsAncestor)
// ---------------------------------------------------------------------------

interface GitStubSpec {
  /** rev-parse --show-toplevel: raiz Git canônica retornada pelo stub; default cwd sem barra final. */
  repoRoot?: string
  showToplevelFails?: boolean
  /** rev-parse --verify <rev>^{commit}: quais objetos existem no repo; default todos existem. */
  existingObjects?: (rev: string) => boolean
  /** merge-base --is-ancestor A B -> true/false/erro; default "nao e ancestral" (code 1). */
  ancestors?: Array<{ ancestor: string; ref: string; result: boolean | Error }>
  /** diff (--name-only base..sha e content sha prodRef -- files): resolver por argv ou vazio. */
  diffs?: ((args: readonly string[]) => string | undefined) | Record<string, string>
  fetchFails?: boolean // rede indisponivel no fetch origin (best-effort). (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
}

function makeGitStub(spec: GitStubSpec = {}) {
  const calls: Array<{ args: readonly string[]; cwd: string; timeoutMs?: number }> = []
  const executor = async (args: readonly string[], cwd: string, timeoutMs?: number): Promise<{ stdout: string }> => {
    calls.push({ args, cwd, timeoutMs })
    const joined = args.join(' ')

    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
      if (spec.showToplevelFails) throw Object.assign(new Error('not a git repository'), { code: 128 })
      const root = spec.repoRoot ?? cwd.replace(/\/+$/, '')
      return { stdout: `${root}\n` }
    }

    if (args[0] === 'fetch') {
      if (spec.fetchFails) throw Object.assign(new Error('rede indisponivel'), { code: 'network' })
      return { stdout: '' }
    }

    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const rev = String(args[2]).replace(/\^\{commit\}$/, '')
      let exists: boolean
      if (typeof spec.existingObjects === 'function') exists = spec.existingObjects(rev)
      else exists = true
      if (!exists) throw Object.assign(new Error(`not a valid object name ${rev}`), { code: 128 })
      return { stdout: `${rev}\n` } // O modulo usa apenas para validar existencia/obter sha textual do ref consultado; nos testes B/C/D o prodRef vem de lastSucceededRepoBranch (sha real) ou, no fallback origin, o stub devolve um SHA dedicado por convencao abaixo. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
    }

    if (joined.startsWith('merge-base --is-ancestor')) {
      const [, , ancestor, ref] = args.map(String) as [string, string, string, string]
      const hit = spec.ancestors?.find(a => a.ancestor === ancestor && a.ref === ref)
      if (hit) {
        if (hit.result instanceof Error) throw hit.result
        return hit.result ? { stdout: '' } : (() => { throw Object.assign(new Error('not an ancestor'), { code: 1 }) })()
      }
      // Default honesto do git real: nao e ancestral -> exit code 1. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      throw Object.assign(new Error('not an ancestor'), { code: 1 })
    }

    if (args[0] === 'merge-base' && !joined.includes('--is-ancestor')) {
      // merge-base <anchor> <sha>: sha derivado deterministico da chamada. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      const anchor = String(args[2])
      const sha = String(args[3])
      return { stdout: `mb-${anchor.slice(0, 6)}-${sha.slice(0, 6)}\n` }
    }

    if (args[0] === 'diff') {
      const resolver = spec.diffs as ((a: readonly string[]) => string | undefined) | Record<string, string> | undefined
      if (!resolver) return { stdout: '' } // default git: sem divergencia de conteudo; name-only vazio tambem. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      if (typeof resolver === 'function') {
        const out = resolver(args)
        if (out !== undefined) return { stdout: out.endsWith('\n') ? out : `${out}\n` }
        return { stdout: '' }
      }
      for (const [pattern, value] of Object.entries(resolver)) {
        if (joined.includes(pattern)) return { stdout: value.endsWith('\n') ? value : `${value}\n` }
      }
      return { stdout: '' }
    }

    throw new Error(`comando git inesperado no stub: ${joined}`)
  }
  ;(executor as unknown as { calls: Array<{ args: readonly string[]; cwd: string; timeoutMs?: number }> }).calls = calls
  return executor as typeof executor & { calls: Array<{ args: readonly string[]; cwd: string; timeoutMs?: number }> }
}

// ---------------------------------------------------------------------------
// Fixtures base de uma tarefa com entrega registrada (integration sha + reviews files_changed)
// ---------------------------------------------------------------------------

const TASK_ID = 'task-p2-1428'
const INTEGRATION_SHA = 'a'.repeat(40)
const MERGE_BASE_SHA = 'b'.repeat(40)
/** Sha do ref canonico usado nos testes B/C/D/E/F/G/H/I/J quando o fallback origin nao e exercitado diretamente. */
const PROD_REF_SHA = 'd'.repeat(40)

function baseSpec(overrides: Partial<FakePoolSpec> = {}): FakePoolSpec {
  return {
    task: [{ id: 42, projeto_id: 7 }],
    config: [{ repo_path: '/repo/proj', branch_trabalho: 'main' }],
    facts: { integration_commit_sha: INTEGRATION_SHA, merge_commit_sha: null, base_commit_sha: MERGE_BASE_SHA },
    requests: [],
    workspaceShas: [],
    ...overrides,
  }
}

describe('runTaskDeployVerification — criterios de aceite da subtarefa', () => {
  it('(A) batch succeeded vinculado -> emProducao=true sem tocar git/repo', async () => {
    const pool = makeFakePool(baseSpec({ linkedBatch: [{ batch_id: 'deploy-x1', expected_commit: PROD_REF_SHA }] }))
    let gitCalls = 0
    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git: async () => { gitCalls++; return { stdout: '' } } })

    expect(resultado.emProducao).toBe(true)
    expect(gitCalls).toBe(0) // prova canonica persistida dispensa git. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
    const tipos = resultado.evidencias.map(e => e.tipo)
    expect(tipos).toContain('batch_succeeded_vinculado')
  })

  it('(B) commit ancestral ao ref de producao -> emProducao=true com evidencia ancestralidade', async () => {
    const pool = makeFakePool(baseSpec({ lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }] }))
    const git = makeGitStub({ ancestors: [{ ancestor: INTEGRATION_SHA, ref: PROD_REF_SHA, result: true }] })
    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(true)
    expect(resultado.evidencias.some(e => e.tipo === 'ancestralidade')).toBe(true)
  })

  it('(C) conteudo identico dos arquivos alterados -> emProducao=true com evidencia conteudo_identico', async () => {
    const pool = makeFakePool(baseSpec({ reviews: [{ files_changed: ['src/a.ts'] }], lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }] }))
    const diffs = (args: readonly string[]): string | undefined => {
      if (args.join(' ').startsWith('diff --name-only')) return 'src/a.ts\n' // merge-base..commit lista o arquivo. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      if (args[0] === 'diff') return '' // diff task-commit vs prodRef vazio => conteudo identico. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      return undefined
    }
    const git = makeGitStub({ ancestors: [], diffs })
    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(true)
    expect(resultado.evidencias.some(e => e.tipo === 'conteudo_identico')).toBe(true)
  })

  it('(D) conteudo divergente -> emProducao=false com faltante por arquivo', async () => {
    const pool = makeFakePool(baseSpec({ reviews: [{ files_changed: ['src/a.ts'] }], lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }] }))
    const diffs = (args: readonly string[]): string | undefined => {
      if (args.join(' ').startsWith('diff --name-only')) return 'src/a.ts\n'
      if (args[0] === 'diff') return `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n` // conteudo diverge apenas de src/a.ts. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      return undefined
    }
    const git = makeGitStub({ ancestors: [], diffs })
    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(false)
    expect(resultado.faltantes.some(f => f.arquivo === 'src/a.ts')).toBe(true)
  })

  it('(E) tarefa sem entregas nem reviews -> emProducao=false com motivo explicito e SEM exigir git/repo', async () => {
    const pool = makeFakePool(baseSpec({ facts: {}, requests: [], workspaceShas: [], reviews: [] }))
    let gitCalls = 0
    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git: async () => { gitCalls++; return { stdout: '' } } })

    expect(gitCalls).toBe(0) // caminho de ausencia de entrega e resolvido so pelo banco. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
    expect(resultado.emProducao).toBe(false)
    expect(resultado.faltantes[0].motivo).toContain('tarefa_sem_entregas_registradas')
  })

  it('(F) motor sem config de repo -> DeployVerificationUnavailableError(config_repo_ausente), nunca true por omissao', async () => {
    const pool = makeFakePool(baseSpec({ config: [{ repo_path: '', branch_trabalho: null }] }))
    await expect(runTaskDeployVerification(pool, TASK_ID, { git: makeGitStub() })).rejects.toMatchObject({ name: 'DeployVerificationUnavailableError', code: 'config_repo_ausente' })
  })

  it('(G) ref de producao inatingivel (sem lote succeeded E sem origin/<branch>) -> erro explicito ref_producao_inacessivel', async () => {
    // lastSucceededRepoBranch vazio + rev-parse do remote falhando (objeto inexistente) => bloqueio honesto. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
    const pool = makeFakePool(baseSpec())
    const git = makeGitStub({ existingObjects: rev => !rev.startsWith('refs/remotes/origin') })
    await expect(runTaskDeployVerification(pool, TASK_ID, { git })).rejects.toBeInstanceOf(DeployVerificationUnavailableError)
  })

  it('(H) tarefa inexistente -> TaskNotFoundError', async () => {
    const pool = makeFakePool(baseSpec({ task: [] }))
    await expect(runTaskDeployVerification(pool, 'task-inexistente')).rejects.toBeInstanceOf(TaskNotFoundError)
  })

  it('(I) ancestralidade com erro nao-code-1 propaga como git_indisponivel (bloqueio honesto)', async () => {
    const pool = makeFakePool(baseSpec({ lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }] }))
    const boom = Object.assign(new Error('repo corrompido'), { code: 'corrupt' })
    const git = makeGitStub({ ancestors: [{ ancestor: INTEGRATION_SHA, ref: PROD_REF_SHA, result: boom }] })
    await expect(runTaskDeployVerification(pool, TASK_ID, { git })).rejects.toMatchObject({ name: 'DeployVerificationUnavailableError', code: 'git_indisponivel' })
  })

  it('(J) fallback origin/<branch>: fetch best-effort + rev-parse remoto resolve ref quando nao ha lote succeeded do repo/branch', async () => {
    const pool = makeFakePool(baseSpec())
    const fetchedBranches: string[] = []
    const fetchTimeouts: Array<number | undefined> = []
    const gitCustom = async (args: readonly string[], cwd: string, timeoutMs?: number): Promise<{ stdout: string }> => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { stdout: `${cwd}\n` }
      if (args[0] === 'fetch') { fetchedBranches.push(String(args[3])); fetchTimeouts.push(timeoutMs); return { stdout: '' } }
      if (args.join(' ').startsWith('rev-parse --verify refs/remotes/origin/main')) return { stdout: `${PROD_REF_SHA}\n` }
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: `${String(args[2]).replace(/\^\{commit\}$/, '')}\n` }
      if (args.join(' ').startsWith('merge-base --is-ancestor')) throw Object.assign(new Error('not an ancestor'), { code: 1 })
      if (args.join(' ').startsWith('diff --name-only')) return { stdout: 'src/a.ts\n' }
      if (args[0] === 'diff') return { stdout: '' }
      throw new Error(`comando inesperado: ${args.join(' ')}`)
    }
    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git: gitCustom })

    expect(fetchedBranches).toContain('main')
    expect(fetchTimeouts[0]).toBe(120_000)
    expect(resultado.emProducao).toBe(true)
    expect(resultado.evidencias.some(e => e.tipo === 'ref_producao' && e.detalhe.includes('origin/main'))).toBe(true)
  })

  it('normaliza repo_path de subdiretorio do monorepo para raiz Git em deploy_batches e nos comandos git', async () => {
    const pool = makeFakePool(baseSpec({
      config: [{ repo_path: '/repo/monorepo/projects/gerenteagentes', branch_trabalho: 'base-desenvolvimento' }],
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      repoRoot: '/repo/monorepo',
      ancestors: [{ ancestor: INTEGRATION_SHA, ref: PROD_REF_SHA, result: true }],
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(true)
    const batchCall = pool.calls.find(([sql]) => /deploy_batches WHERE/.test(sql))
    expect(batchCall?.[1]?.[0]).toBe('/repo/monorepo')
    const afterRoot = git.calls.filter(c => !(c.args[0] === 'rev-parse' && c.args[1] === '--show-toplevel'))
    expect(afterRoot.length).toBeGreaterThan(0)
    expect(afterRoot.every(c => c.cwd === '/repo/monorepo')).toBe(true)
  })

  it('normaliza repo_path com barra final ao consultar deploy_batches', async () => {
    const pool = makeFakePool(baseSpec({
      config: [{ repo_path: '/repo/painel/', branch_trabalho: 'painel' }],
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      ancestors: [{ ancestor: INTEGRATION_SHA, ref: PROD_REF_SHA, result: true }],
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(true)
    const batchCall = pool.calls.find(([sql]) => /deploy_batches WHERE/.test(sql))
    expect(batchCall?.[1]?.[0]).toBe('/repo/painel')
    expect(batchCall?.[0]).toContain("TRIM(TRAILING '/' FROM repo_path) = ?")
  })

  it('SHA unico ausente no repositorio retorna emProducao=false sem lancar 503', async () => {
    const pool = makeFakePool(baseSpec({
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      existingObjects: rev => rev === PROD_REF_SHA,
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(false)
    expect(resultado.faltantes).toEqual([
      { commit: INTEGRATION_SHA.slice(0, 12), motivo: 'sha de entrega não encontrado no repositório' },
    ])
  })

  it('workspace_commit_sha podado nao derruba verificacao quando integration_commit_sha e ancestral', async () => {
    const prunedSubtaskSha = 'e'.repeat(40)
    const pool = makeFakePool(baseSpec({
      workspaceShas: [{ workspace_commit_sha: prunedSubtaskSha, workspace_base_commit: MERGE_BASE_SHA }],
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      existingObjects: rev => rev !== prunedSubtaskSha,
      ancestors: [{ ancestor: INTEGRATION_SHA, ref: PROD_REF_SHA, result: true }],
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(true)
    expect(resultado.faltantes).toEqual([])
    expect(resultado.evidencias.some(e => e.tipo === 'ancestralidade')).toBe(true)
  })

  it('nao aprova conteudo_identico quando nenhum arquivo alterado foi computado (files.length === 0)', async () => {
    const pool = makeFakePool(baseSpec({
      reviews: [],
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      ancestors: [],
      diffs: () => '',
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(false)
    expect(resultado.faltantes.some(f => f.motivo.includes('nenhum arquivo alterado computável'))).toBe(true)
  })

  it('deduplica faltantes quando multiplos SHAs divergem no mesmo arquivo', async () => {
    const mergeSha = 'c'.repeat(40)
    const pool = makeFakePool(baseSpec({
      facts: { integration_commit_sha: INTEGRATION_SHA, merge_commit_sha: mergeSha, base_commit_sha: MERGE_BASE_SHA },
      reviews: [{ files_changed: ['src/a.ts'] }],
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      ancestors: [],
      diffs: args => {
        if (args.join(' ').startsWith('diff --name-only')) return 'src/a.ts\n'
        if (args[0] === 'diff') return `diff --git a/src/a.ts b/src/a.ts\n-x\n+y\n`
        return ''
      },
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(false)
    expect(resultado.faltantes.filter(f => f.arquivo === 'src/a.ts')).toHaveLength(1)
  })

  it('commit agregado nao deployado prevalece sobre workspace_commit_sha no-code/ancestral da subtarefa', async () => {
    const baseSubtaskSha = 'f'.repeat(40)
    const ancSubtaskSha = '1'.repeat(40)
    const pool = makeFakePool(baseSpec({
      facts: { integration_commit_sha: INTEGRATION_SHA, merge_commit_sha: null, base_commit_sha: MERGE_BASE_SHA },
      workspaceShas: [
        { workspace_commit_sha: baseSubtaskSha, workspace_base_commit: baseSubtaskSha },
        { workspace_commit_sha: ancSubtaskSha, workspace_base_commit: MERGE_BASE_SHA },
      ],
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      ancestors: [
        { ancestor: baseSubtaskSha, ref: PROD_REF_SHA, result: true },
        { ancestor: ancSubtaskSha, ref: PROD_REF_SHA, result: true },
      ],
      diffs: args => {
        if (args.join(' ').startsWith('diff --name-only')) return 'src/a.ts\n'
        if (args[0] === 'diff') return `diff --git a/src/a.ts b/src/a.ts\n-x\n+y\n`
        return ''
      },
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(false)
    expect(resultado.faltantes.some(f => f.arquivo === 'src/a.ts')).toBe(true)
  })

  it('multiplas subtarefas sem commit agregado exigem todas presentes em producao', async () => {
    const sub1 = '1'.repeat(40)
    const sub2 = '2'.repeat(40)
    const pool = makeFakePool(baseSpec({
      facts: { integration_commit_sha: null, merge_commit_sha: null, base_commit_sha: null },
      workspaceShas: [
        { workspace_commit_sha: sub1, workspace_base_commit: MERGE_BASE_SHA },
        { workspace_commit_sha: sub2, workspace_base_commit: MERGE_BASE_SHA },
      ],
      lastSucceededRepoBranch: [{ expected_commit: PROD_REF_SHA }],
    }))
    const git = makeGitStub({
      ancestors: [
        { ancestor: sub1, ref: PROD_REF_SHA, result: true },
      ],
      diffs: args => {
        if (args.join(' ').startsWith('diff --name-only')) {
          return String(args[2]).includes(sub1) ? 'src/s1.ts\n' : 'src/s2.ts\n'
        }
        if (args[0] === 'diff' && args[1] === sub2) return `diff --git a/src/s2.ts b/src/s2.ts\n-x\n+y\n`
        return ''
      },
    })

    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git })

    expect(resultado.emProducao).toBe(false)
    expect(resultado.faltantes.some(f => f.arquivo === 'src/s2.ts')).toBe(true)
  })

  it('consulta de batch succeeded vinculado exige ausencia de geracao posterior nao succeeded', async () => {
    const pool = makeFakePool(baseSpec({ linkedBatch: [{ batch_id: 'deploy-x2', expected_commit: PROD_REF_SHA }] }))
    await runTaskDeployVerification(pool, TASK_ID, { git: makeGitStub() })

    const linkedCall = pool.calls.find(([sql]) => /dr\.status = 'succeeded' AND b\.status = 'succeeded'/.test(sql))
    expect(linkedCall?.[0]).toContain('NOT EXISTS')
    expect(linkedCall?.[0]).toContain("dr2.status <> 'succeeded'")
  })
})

describe('helpers exportados', () => {
  it('parseFilesChanged tolera array JSON nativo e string JSON; ignora junk', () => {
    expect(parseFilesChanged(['a.ts', '', null as never])).toEqual(['a.ts'])
    expect(parseFilesChanged('["b.ts"]')).toEqual(['b.ts'])
    expect(parseFilesChanged('{nao e json')).toEqual([])
    expect(parseFilesChanged(undefined)).toEqual([])
  })

  it('divergentPathsFromDiff extrai paths do header diff --git', () => {
    const out = divergentPathsFromDiff('diff --git a/x/y.ts b/x/y.ts\nindex 1..2\ndiff --git a/z.ts b/z.ts\n')
    expect(out.sort()).toEqual(['x/y.ts', 'z.ts'])
  })

  it('gitIsAncestor: code===1 -> false; outros erros propagam; sucesso -> true', async () => {
    const okGit = async (): Promise<{ stdout: string }> => ({ stdout: '' })
    await expect(gitIsAncestor(okGit, '/r', 'A', 'B')).resolves.toBe(true)

    const notAnc = async (): Promise<never> => { throw Object.assign(new Error('no'), { code: 1 }) }
    await expect(gitIsAncestor(notAnc as never, '/r', 'A', 'B')).resolves.toBe(false)

    const boom = async (): Promise<never> => { throw new Error('boom') }
    await expect(gitIsAncestor(boom as never, '/r', 'A', 'B')).rejects.toThrow('boom')
  })

  it('objectExists distingue objeto inexistente (code!=0 silencioso)', async () => {
    const ok = async (): Promise<{ stdout: string }> => ({ stdout: 'sha' })
    await expect(objectExists(ok, '/r', 'abc')).resolves.toBe(true)
    const missing = async (): Promise<never> => { throw Object.assign(new Error('missing'), { code: 128 }) }
    await expect(objectExists(missing as never, '/r', 'xyz')).resolves.toBe(false)
  })
})

export {} // garante modulo ESM isolado para o type-checker local. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) As linhas adiante atribuem......