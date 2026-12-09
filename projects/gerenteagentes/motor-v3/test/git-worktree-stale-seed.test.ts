import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { GitWorktreePreparer } from '../src/execution/GitWorktreePreparer.js'

const execFileAsync = promisify(execFile)
const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

interface StaleSeedEnvironment {
  root: string
  origin: string
  repo: string
  worktrees: string
  preparer: GitWorktreePreparer
}

/**
 * Ambiente com remote real: o tip da base só avança via push no `origin`.
 * O cenário de prova (bloqueio 3692 / task 1241) tem um checkout compartilhado
 * da base com ref LOCAL atrás do tip promovido (`origin/base`), exatamente
 * como ficava `feat/vitrine-ia-checkout-e-provisionamento` em 2026-12-09.
 */
async function createEnvironment(): Promise<StaleSeedEnvironment> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-stale-seed-'))
  temporaryPaths.push(root)
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  const worktrees = join(root, 'worktrees')
  await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', origin])
  await execFileAsync('git', ['clone', origin, repo])
  for (const cwd of [repo]) {
    await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd })
    await execFileAsync('git', ['config', 'user.name', 'Motor v3 test'], { cwd })
  }
  await mkdir(join(repo, 'migrations/meta'), { recursive: true })
  await writeFile(join(repo, 'migrations/meta/_journal.json'), '{"version":"7","entries":[]}\n')
  await execFileAsync('git', ['add', 'migrations/meta/_journal.json'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'base inicial'], { cwd: repo })
  await execFileAsync('git', ['push', '-u', 'origin', 'base-desenvolvimento'], { cwd: repo })
  return { root, origin, repo, worktrees, preparer: new GitWorktreePreparer(worktrees) }
}

async function head(path: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: path })
  return stdout.trim()
}

async function revParse(path: string, ref: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', ref], { cwd: path })
  return stdout.trim()
}

/**
 * Faz o checkout compartilhado da base ficar ATRÁS do tip de origin/<base>:
 * a base é promovida via worktree destacado (padrão do motor) + push, sem
 * movimentar a ref local — o ref local `base-desenvolvimento` fica obsoleto.
 */
async function makeLocalBaseBehindOrigin(env: StaleSeedEnvironment, file: string, content: string, message: string): Promise<string> {
  const promote = join(env.root, 'promote')
  await execFileAsync('git', ['worktree', 'add', '--detach', promote, 'origin/base-desenvolvimento'], { cwd: env.repo })
  await mkdir(join(promote, dirname(file)), { recursive: true })
  await writeFile(join(promote, file), content)
  await execFileAsync('git', ['add', file], { cwd: promote })
  await execFileAsync('git', ['commit', '-m', message], { cwd: promote })
  await execFileAsync('git', ['push', 'origin', 'HEAD:base-desenvolvimento'], { cwd: promote })
  const tip = await revParse(promote, 'HEAD')
  await execFileAsync('git', ['worktree', 'remove', '--force', promote], { cwd: env.repo })
  return tip
}

describe('GitWorktreePreparer — seed verificado contra origin/<base> (classe 3678/3680/3689-3692)', () => {
  it('(a) ref local atrás de origin/<base> + integração inexistente no boot: integração e worktree nascem no tip real e o sync não é pulado', async () => {
    const env = await createEnvironment()
    const originTip = await makeLocalBaseBehindOrigin(env, 'packages/shared/contrato.ts', 'export const contrato = true\n', 'feat: contrato promovido por outra tarefa')
    // Estado de partida do bloqueio 3692: ref local atrás do tip promovido.
    const localBaseTip = await revParse(env.repo, 'base-desenvolvimento')
    expect(originTip).not.toBe(localBaseTip)

    // Primeiro boot de tarefa nova: integração inexistente. O sync NUNCA pode
    // retornar skipped/integration_unavailable.
    const integration = await env.preparer.prepareIntegration({
      taskId: 'task-stale-seed', repoPath: env.repo, baseBranch: 'base-desenvolvimento', subtaskId: 1,
    })

    // Integração e subtarefa nascem no tip real de origin/<base>...
    expect(integration.baseCommit).toBe(originTip)
    expect(await head(integration.integrationPath)).toBe(originTip)
    expect(await head(integration.path)).toBe(originTip)
    // ...e o contrato promovido já está visível no baseline (sem replay futuro).
    await execFileAsync('git', ['cat-file', '-e', `${integration.baseCommit}:packages/shared/contrato.ts`], { cwd: env.repo })

    // Segunda passagem (idempotência): sync up_to_date, sem skipped.
    const second = await env.preparer.prepareIntegration({
      taskId: 'task-stale-seed', repoPath: env.repo, baseBranch: 'base-desenvolvimento', subtaskId: 1,
    })
    expect(second.lineage?.status).toBe('up_to_date')
    expect(second.lineage?.reason).toBeUndefined()
    expect(second.baseCommit).toBe(originTip)
  })

  it('(a) prepare() também semeia a integração no tip real quando a branch da integração ainda não existe', async () => {
    const env = await createEnvironment()
    const originTip = await makeLocalBaseBehindOrigin(env, 'docs/novo.md', 'novo\n', 'docs: promovido')

    const prepared = await env.preparer.prepare({
      taskId: 'task-stale-seed-prepare', subtaskId: 9, repoPath: env.repo, baseBranch: 'base-desenvolvimento',
    })

    expect(prepared.integrationBranch).toBe('motor-v3-work/integration-task-stale-seed-prepare')
    expect(await revParse(env.repo, prepared.integrationBranch)).toBe(originTip)
    expect(prepared.baseCommit).toBe(originTip)
    expect(await head(prepared.path)).toBe(originTip)
  })

  it('integração existente atrás da base é avançada por fast-forward (nunca merge no checkout compartilhado)', async () => {
    const env = await createEnvironment()
    const prepared = await env.preparer.prepare({
      taskId: 'task-stale-seed-ff', subtaskId: 5, repoPath: env.repo, baseBranch: 'base-desenvolvimento',
    })
    // Comita na integração (trabalho legítimo) para que a ref exista.
    await writeFile(join(prepared.integrationPath, 'trabalho.txt'), 'trabalho\n')
    await execFileAsync('git', ['add', 'trabalho.txt'], { cwd: prepared.integrationPath })
    await execFileAsync('git', ['commit', '-m', 'trabalho da integração'], { cwd: prepared.integrationPath })
    

    const originTip = await makeLocalBaseBehindOrigin(env, 'apps/api/outro.ts', 'export const outro = 1\n', 'feat: promovido')

    const integration = await env.preparer.prepareIntegration({
      taskId: 'task-stale-seed-ff', repoPath: env.repo, baseBranch: 'base-desenvolvimento', subtaskId: 5,
    })

    // O trabalho da integração é preservado e a base promovida foi trazida.
    console.log('DBG3 reason:', integration.lineage?.reason, integration.lineage?.detail)
    expect(integration.lineage).toMatchObject({ status: 'merged', baseRef: 'origin/base-desenvolvimento' })
    // checkout compartilhado da base NÃO foi movimentado pela verificação de seed
    const { stdout } = await execFileAsync('git', ['merge-base', '--is-ancestor', originTip, integration.integrationBranch], { cwd: env.repo })
    expect(stdout).toBe('')
  })

  it('branch de integração sem checkout e atrás do tip real é avançada por fast-forward (checkout compartilhado intacto)', async () => {
    const env = await createEnvironment()
    const prepared = await env.preparer.prepare({
      taskId: 'task-stale-seed-div', subtaskId: 7, repoPath: env.repo, baseBranch: 'base-desenvolvimento',
    })
    // Simula perda do ambiente de integração: branch existe SEM checkout e SEM
    // worktree registrado, e o ref local está atrás do tip promovido em
    // paralelo (padrão do motor: push a partir de worktree destacado).
    await execFileAsync('git', ['worktree', 'remove', '--force', prepared.integrationPath], { cwd: env.repo })
    await execFileAsync('git', ['worktree', 'prune'], { cwd: env.repo })
    const promote = join(env.root, 'promote')
    await execFileAsync('git', ['worktree', 'add', '--detach', promote, 'base-desenvolvimento'], { cwd: env.repo })
    await writeFile(join(promote, 'README.md'), 'base mudada em paralelo\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: promote })
    await execFileAsync('git', ['commit', '-m', 'base: mudanca paralela'], { cwd: promote })
    await execFileAsync('git', ['push', 'origin', 'HEAD:base-desenvolvimento'], { cwd: promote })
    await execFileAsync('git', ['worktree', 'remove', '--force', promote], { cwd: env.repo })
    const originTip = await revParse(env.repo, 'origin/base-desenvolvimento')
    const staleSeed = await revParse(env.repo, prepared.integrationBranch)
    expect(staleSeed).not.toBe(originTip)

    const integration = await env.preparer.prepareIntegration({
      taskId: 'task-stale-seed-div', repoPath: env.repo, baseBranch: 'base-desenvolvimento', subtaskId: 7,
    })

    // A semente atrás do tip real NÃO segue obsoleta: a integração é avançada
    // até o tip real e o checkout compartilhado da base permanece intacto.
    // (sem commits próprios da subtarefa: o sync de linhagem faz o avanço —
    // é o caminho do gate em produção.)
    expect(integration.lineage).toMatchObject({ status: 'merged', baseRef: 'origin/base-desenvolvimento' })
    expect(await revParse(env.repo, 'base-desenvolvimento')).not.toBe(originTip)
    await expect(execFileAsync('git', ['merge-base', '--is-ancestor', originTip, integration.integrationBranch], { cwd: env.repo })).resolves.toBeDefined()
    // baseCommit = HEAD do worktree de integração (merge da base promovida).
    expect(integration.baseCommit).toBe(await revParse(env.repo, integration.integrationBranch))
  })

  it('degradação explícita quando origin é irresolvível (sem remote): comportamento atual + log, sem bloqueio', async () => {
    const env = await createEnvironment()
    const prepared = await env.preparer.prepare({
      taskId: 'task-stale-seed-noremote', subtaskId: 3, repoPath: env.repo, baseBranch: 'base-desenvolvimento',
    })
    await execFileAsync('git', ['remote', 'remove', 'origin'], { cwd: env.repo })

    const integration = await env.preparer.prepareIntegration({
      taskId: 'task-stale-seed-noremote', repoPath: env.repo, baseBranch: 'base-desenvolvimento', subtaskId: 3,
    })

    // Sem origin: segue o comportamento histórico (sync pula por fetch
    // indisponível; nunca StaleIntegrationSeedError nem integração perdida).
    expect(integration.baseCommit).toBe(prepared.baseCommit)
    expect(integration.lineage?.reason).toBe('fetch_unavailable')
  })

  it('tarefa sem vínculo de funcionalidade mantém a sequência histórica byte a byte (sem origin/feat, sem verificação extra)', async () => {
    const env = await createEnvironment()
    // Base não-feat comum: nenhum comando extra de feat é esperado; a
    // verificação de seed usa origin/<base> já presente no clone.
    const prepared = await env.preparer.prepare({
      taskId: 'task-stale-seed-plain', subtaskId: 11, repoPath: env.repo, baseBranch: 'base-desenvolvimento',
    })
    expect(prepared.lineageRef).toBeUndefined()
    expect(await head(prepared.path)).toBe(prepared.baseCommit)
    const integration = await env.preparer.prepareIntegration({
      taskId: 'task-stale-seed-plain', repoPath: env.repo, baseBranch: 'base-desenvolvimento', subtaskId: 11,
    })
    expect(integration.lineage).toMatchObject({ status: 'up_to_date' })
  })
})
