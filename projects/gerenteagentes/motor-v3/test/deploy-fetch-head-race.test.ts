// @vitest-environment node
import { afterAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Regressão do incidente 0e989d68 (2026-12-07, tarefas 1220/1221):
 * `FETCH_HEAD` é um arquivo GLOBAL do repositório. Um fetch concorrente de
 * OUTRA branch (integração GF5 de `feat/<slug>`) o sobrescreve entre o
 * `git fetch origin <base>` do deploy e o `rev-parse FETCH_HEAD` seguinte.
 * O sync adiantava a base local para o tip da feat (M); o compose/promote
 * enxergava os commits esperados como "já na base", pulava o push, e o script
 * blue-green remoto falhava no check de ancestralidade contra o origin REAL
 * (expected não-ancestral de current) → deploy_failed.
 *
 * Correção: ler a ref remota rastreada por-branch
 * (`refs/remotes/origin/<branch>`), imune à corrida, e gatear o promote
 * contra o REMOTO (não contra o ref local, que pode estar contaminado).
 *
 * Ambiente git REAL (origin bare + clones), sem mocks: a corrida é entre
 * processos git compartilhando o mesmo repositório — só se reproduz de verdade.
 */

const execFileAsync = promisify(execFile)
const BASE = 'base-desenvolvimento'
const FEAT = 'feat/revisao-do-analista'
const temporaryPaths: string[] = []

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' })
  return stdout.trim()
}

interface RaceEnv {
  root: string
  origin: string
  repo: string
  clone2: string
  baseTip: string // c1: ponto de divisão
  originTip: string // c2: base REAL no origin (avançada por fora)
  featTip: string // M: tip da feat (contém c1 + trabalho da feat)
}

async function createRaceEnv(): Promise<RaceEnv> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-fetch-head-race-'))
  temporaryPaths.push(root)
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  const clone2 = join(root, 'clone2')
  await execFileAsync('git', ['init', '--bare', '-b', BASE, origin])
  await execFileAsync('git', ['clone', '--quiet', origin, repo])
  await git(['config', 'user.email', 'test@example.invalid'], repo)
  await git(['config', 'user.name', 'Motor v3 race test'], repo)
  await writeFile(join(repo, 'base.txt'), 'c1\n')
  await git(['add', '.'], repo)
  await git(['commit', '-m', 'base c1'], repo)
  await git(['push', '--quiet', '-u', 'origin', BASE], repo)
  const baseTip = await git(['rev-parse', 'HEAD'], repo)

  // feat/<slug> com trabalho próprio, publicada no origin (tip M).
  const wt = join(root, 'wt-feat')
  await git(['worktree', 'add', '--quiet', '-b', FEAT, wt, BASE], repo)
  await git(['config', 'user.email', 'test@example.invalid'], wt)
  await git(['config', 'user.name', 'Motor v3 race test'], wt)
  await writeFile(join(wt, 'feat.txt'), 'feat work\n')
  await git(['add', '.'], wt)
  await git(['commit', '-m', 'feat work'], wt)
  await git(['push', '--quiet', 'origin', FEAT], wt)
  const featTip = await git(['rev-parse', 'HEAD'], wt)
  await git(['worktree', 'remove', '--force', wt], repo)

  // A base REAL avança no origin por outro caminho (clone2 = outro deploy/fluxo).
  await execFileAsync('git', ['clone', '--quiet', origin, clone2])
  await git(['config', 'user.email', 'test@example.invalid'], clone2)
  await git(['config', 'user.name', 'Motor v3 race test'], clone2)
  await writeFile(join(clone2, 'base2.txt'), 'c2\n')
  await git(['add', '.'], clone2)
  await git(['commit', '-m', 'base c2'], clone2)
  await git(['push', '--quiet', 'origin', BASE], clone2)
  const originTip = await git(['rev-parse', 'HEAD'], clone2)

  return { root, origin, repo, clone2, baseTip, originTip, featTip }
}

// Fachada tipada para os métodos privados (sem `any`, padrão do monorepo).
interface Internals {
  syncBaseBranchWithOrigin(repo: string, baseBranch: string): Promise<void>
  promote(repoPath: string, baseBranch: string, expectedCommit: string, options?: { projectLayout?: 'monorepo' | 'standalone'; gitRemote?: string | null }): Promise<void>
}

afterAll(async () => {
  for (const path of temporaryPaths) await rm(path, { recursive: true, force: true }).catch(() => undefined)
})

describe('corrida do FETCH_HEAD global (incidente 0e989d68)', () => {
  it('syncBaseBranchWithOrigin ignora FETCH_HEAD contaminado por fetch concorrente da feat e adianta a base ao origin REAL', async () => {
    const env = await createRaceEnv()
    const { DeployConsumer } = await import('../src/deploy/DeployConsumer.js')
    const consumer = new DeployConsumer({} as never, {} as never, {} as never) as unknown as Internals

    // Pré-condição do incidente: local em lag puro (c1 ancestral de M) e
    // FETCH_HEAD sobrescrito pelo fetch da feat (como o fluxo GF5 concorrente).
    expect(await git(['merge-base', '--is-ancestor', env.baseTip, env.featTip], env.repo).then(() => true, () => false)).toBe(true)
    await git(['fetch', '--quiet', 'origin', FEAT], env.repo)
    expect(await git(['rev-parse', 'FETCH_HEAD'], env.repo)).toBe(env.featTip)

    await consumer.syncBaseBranchWithOrigin(env.repo, BASE)

    // A base local foi ao origin REAL (c2), NUNCA ao tip da feat (M).
    expect(await git(['rev-parse', BASE], env.repo)).toBe(env.originTip)
    expect(await git(['merge-base', '--is-ancestor', env.featTip, BASE], env.repo).then(() => true, () => false)).toBe(false)
  }, 30_000)

  it('promote publica no origin mesmo com a base LOCAL contaminada (gate contra o remoto, não contra o ref local)', async () => {
    const env = await createRaceEnv()
    const { DeployConsumer } = await import('../src/deploy/DeployConsumer.js')
    const consumer = new DeployConsumer({} as never, {} as never, {} as never) as unknown as Internals

    // Reproduz o estado pós-contaminação do incidente: base local = M (contém
    // o expectedCommit). O gate antigo (contra o ref local) pulava o push e o
    // script remoto falhava: expected não-ancestral do origin REAL.
    await git(['merge', '--ff-only', env.featTip], env.repo)
    expect(await git(['rev-parse', BASE], env.repo)).toBe(env.featTip)

    await consumer.promote(env.repo, BASE, env.featTip)

    // O push ACONTECEU: origin/base agora contém M, composto sobre o origin
    // REAL (c2 como primeiro pai) — não sobre a base local contaminada.
    await git(['fetch', '--quiet', 'origin', BASE], env.clone2)
    expect(await git(['merge-base', '--is-ancestor', env.featTip, `origin/${BASE}`], env.clone2).then(() => true, () => false)).toBe(true)
    expect(await git(['rev-parse', `origin/${BASE}^1`], env.clone2)).toBe(env.originTip)
    expect(await git(['rev-parse', `origin/${BASE}`], env.clone2)).not.toBe(env.featTip)
  }, 30_000)
})
