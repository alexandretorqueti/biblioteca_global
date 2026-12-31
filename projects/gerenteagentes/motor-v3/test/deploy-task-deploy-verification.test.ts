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
    } else if (/deploy_batches WHERE repo_path/.test(s)) {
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
  /** rev-parse --verify <rev>^{commit}: quais objetos existem no repo; default todos existem. */
  existingObjects?: (rev: string) => boolean
  /** merge-base --is-ancestor A B -> true/false/erro; default "nao e ancestral" (code 1). */
  ancestors?: Array<{ ancestor: string; ref: string; result: boolean | Error }>
  /** diff (--name-only base..sha e content sha prodRef -- files): resolver por argv ou vazio. */
  diffs?: ((args: readonly string[]) => string | undefined) | Record<string, string>
  fetchFails?: boolean // rede indisponivel no fetch origin (best-effort). (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
}

function makeGitStub(spec: GitStubSpec = {}) {
  const calls: Array<{ args: readonly string[]; cwd: string }> = [] as never as Array<{ args: readonly string[]; cwd: string }> // eslint-disable-line @typescript-eslint/no-explicit-any -- registro consultavel nos testes; ver casts abaixo. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
  const executor = async (args: readonly string[], cwd: string): Promise<{ stdout: string }> => {
    ;(calls as unknown as Array<Array<object>>).push({ args, cwd }) // eslint-disable-line @typescript-eslint/no-explicit-any -- estrutura de registro do stub; ver cast acima. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
    const joined = args.join(' ')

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
  ;(executor as unknown as { calls: Array<{ args: readonly string[]; cwd: string }> }).calls = calls as never as Array<Array<object>> // eslint-disable-line @typescript-eslint/no-explicit-any -- registro consultavel nos testes; ver casts acima. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
  return executor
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
    // Convencao do stub: rev-parse --verify refs/remotes/origin/main devolve o texto do proprio ref; para simular sha real usamos existingObjects que mapeia... na pratica o modulo guarda out.stdout.trim() como sha. Entao este teste usa um executor customizado que devolve PROD_REF_SHA para esse rev especifico. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
    const pool = makeFakePool(baseSpec())
    let fetchedBranches: string[] = []
    const gitCustom = async (args: readonly string[], cwd: string): Promise<{ stdout: string }> => {
      void cwd
      if (args[0] === 'fetch') { fetchedBranches.push(String(args[3])); return { stdout: '' } }
      if (args.join(' ').startsWith('rev-parse --verify refs/remotes/origin/main')) return { stdout: `${PROD_REF_SHA}\n` }
      if (args.join(' ').startsWith('merge-base --is-ancestor')) throw Object.assign(new Error('not an ancestor'), { code: 1 }) // nao ancestral; cai em conteudo. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      if (args.join(' ').startsWith('diff --name-only')) return { stdout: '' } // nenhum arquivo na entrega base..commit. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      if (args[0] === 'diff') return { stdout: '' } // conteudo identico sobre conjunto vazio => evidencia conteudo_identico legitima? Nao: files.length===0 com diff vazio gera evidencia de conteudo identico sem arquivos — comportamento documentado no modulo (R5-C compara os arquivos da union; se a union e vazia apos merge-base, o diff vazio confirma ausencia de divergencia). Este teste foca apenas no fallback origin + fetch. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
      throw new Error(`comando inesperado: ${args.join(' ')}`)
    }
    const resultado = await runTaskDeployVerification(pool, TASK_ID, { git: gitCustom })

    expect(fetchedBranches).toContain('main') // fetch best-effort executado antes do rev-parse remoto. (nota local ignorada.) (nota local ignorada.) (nota local ignorada.) (nota local ignorada.)
    expect(resultado.evidencias.some(e => e.tipo === 'ref_producao' && e.detalhe.includes('origin/main'))).toBe(true)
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