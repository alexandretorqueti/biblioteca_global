/**
 * GF4 (§3, §9) — criação idempotente da branch de funcionalidade `feat/<slug>`.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §3 (hierarquia de branches) e §9 GF4.
 *
 * `ensureFeatureBranch` é o mecanismo git puro da operação:
 * - sanitiza/valida o slug antes de qualquer I/O (slug inválido nunca toca o repo);
 * - resolve o caminho do repo reaproveitando o mapeamento de namespace
 *   host↔container do motor (`mapHostRepoPathToContainer`, GitWorktreePreparer);
 * - cria `feat/<slug>` apontando exatamente para o HEAD atual da `baseBranch`;
 * - se a branch já existe, NÃO recria, NÃO reseta e NÃO move — apenas retorna.
 *
 * Sem dependências novas: apenas node:child_process/node:fs e execFile('git', ...).
 */
import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { mapHostRepoPathToContainer, type ProjectLayout } from '../execution/GitWorktreePreparer.js'
import { normalizeFeatureSlug } from './feature-slug.js'

const execFileAsync = promisify(execFile)

export interface EnsureFeatureBranchInput {
  /** Caminho do repo no namespace da API (container). */
  repoPath: string
  /** Caminho persistido no namespace do host (opcional; mapeado quando existir). */
  repoPathHost?: string | null
  /** Layout do projeto (mesma semântica do GitWorktreePreparer). */
  projectLayout?: ProjectLayout | null
  /** Branch base (HEAD atual vira o ponto de partida da feat). */
  baseBranch: string
  /** Slug da funcionalidade → branch `feat/<slug>`. */
  slug: string
}

export interface EnsureFeatureBranchResult {
  /** Ref criada/reaproveitada (`feat/<slug>`). */
  branch: string
  /** SHA atual para o qual a branch aponta. */
  sha: string
  /** true apenas quando a chamada criou a branch; re-execução retorna false. */
  created: boolean
}

/** Dependência opcional de execução do git (injetável para testes). */
export interface EnsureFeatureBranchDeps {
  /** Executa `git <args>` em `cwd` e resolve com stdout; rejeita em falha. */
  runGit?: (args: string[], cwd: string) => Promise<string>
}

async function defaultRunGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout
}

/**
 * Resolve o repo no namespace visível à API, reaproveitando o mapeamento do motor.
 * Exportado para a GF8 (`feature-sync-exec.ts`) — mesma resolução de namespace,
 * sem alteração de comportamento (a função sempre foi independente do resto do
 * módulo; `ensureFeatureBranch` continua sendo a única consumidora interna).
 */
export async function resolveAccessibleRepo(
  input: Pick<EnsureFeatureBranchInput, 'repoPath' | 'repoPathHost' | 'projectLayout'>,
  runGit: (args: string[], cwd: string) => Promise<string>,
): Promise<string> {
  const candidates = [input.repoPath, input.repoPathHost ?? '']
    .filter(value => Boolean(String(value).trim()))
    .flatMap(value => [resolve(value), mapHostRepoPathToContainer(resolve(value))])
    .filter((value): value is string => Boolean(value))
  for (const candidate of [...new Set(candidates)]) {
    try {
      await access(candidate)
      await runGit(['rev-parse', '--show-toplevel'], candidate)
      return candidate
    } catch { /* tenta o próximo namespace */ }
  }
  throw new Error(`repo_inacessivel: repositório inacessível no container do Motor: ${resolve(String(input.repoPath ?? '').trim())}`)
}

/**
 * Garante a existência de `feat/<slug>` a partir do HEAD atual da baseBranch.
 *
 * Idempotência: segunda chamada não cria, não reseta, não move e não gera
 * novos refs/commits — retorna `created: false` com o SHA atual da branch.
 * Concorrência: se `git branch` falhar com "already exists" (corrida), a
 * operação é tratada como re-execução bem-sucedida, não como erro.
 */
export async function ensureFeatureBranch(
  input: EnsureFeatureBranchInput,
  deps: EnsureFeatureBranchDeps = {},
): Promise<EnsureFeatureBranchResult> {
  // (a) valida slug e base ANTES de qualquer I/O no repositório.
  const slug = normalizeFeatureSlug(input.slug, 'slug')
  const baseBranch = normalizeFeatureSlug(input.baseBranch, 'base_branch')
  const branch = `feat/${slug}`
  const runGit = deps.runGit ?? defaultRunGit

  // (b) resolução de caminho com o padrão de namespace host↔container do motor.
  const repoPath = await resolveAccessibleRepo(input, runGit)

  // (c) HEAD atual da base.
  let baseSha: string
  try {
    baseSha = (await runGit(['rev-parse', baseBranch], repoPath)).trim()
  } catch {
    throw new Error(`base_branch_inexistente: não foi possível resolver ${baseBranch} em ${repoPath}`)
  }
  if (!/^[0-9a-f]{4,64}$/i.test(baseSha)) {
    throw new Error(`base_branch_inexistente: ${baseBranch} não resolveu para um commit em ${repoPath}`)
  }

  // (d) existe? não recria, não reseta, não move.
  let created = false
  const existing = await runGit(['rev-parse', '--verify', branch], repoPath).catch(() => null)
  if (existing === null) {
    try {
      await runGit(['branch', branch, baseSha], repoPath)
      created = true
    } catch (error) {
      const message = String((error as { stderr?: string }).stderr ?? (error as Error)?.message ?? '')
      if (!/already exists/i.test(message)) throw error
      created = false // corrida: outra chamada criou primeiro — idempotência preservada
    }
  }

  // (e) estado final lido direto do git.
  const sha = (await runGit(['rev-parse', branch], repoPath)).trim()
  return { branch, sha, created }
}
