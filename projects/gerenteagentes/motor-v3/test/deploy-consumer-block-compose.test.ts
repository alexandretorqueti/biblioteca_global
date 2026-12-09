// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DeployConsumer } from '../src/deploy/DeployConsumer.js'
import { createQueueMessage } from '../src/queue/index.js'

/**
 * GF11 (subtarefa 3) — `composeBlockBatch`: lote de bloco (funcionalidade +
 * flag) compõe pelo merge ÚNICO `feat/<slug> → base` (`--no-ff`), fail-closed.
 *
 * Cobre os critérios de aceite com GIT REAL:
 * (1) feat com 2 merges --no-ff de tarefas irmãs → compose produz exatamente
 *     1 merge commit M sobre a base contendo todo o código do bloco;
 * (2) requested_commit de membro ausente da feat → batch recusado, base
 *     intacta, evento estruturado `block_batch_missing_commit` emitido;
 * (3) conflito injetado feat×base → `merge --abort`, sem worktree sujo nem
 *     base alterada, evento `block_batch_merge_conflict` (nunca isola membro);
 * (4) roteamento no dispatch: sem funcionalidade / flag off → composeBatch
 *     legado intacto; com vínculo+flag → composeBlockBatch; e degradação
 *     GF6/GF8 para a ref local quando não há origin.
 */

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  return dir
}

const FIXTURE_PACKAGES = `${JSON.stringify({
  name: 'fixture-bloco',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: { '': { name: 'fixture-bloco', version: '1.0.0' } },
}, null, 2)}\n`

interface BlockFixture {
  repo: string
  origin: string
  baseBranch: string
  featSlug: string
  /** Tip da tarefa-A irmã (merge --no-ff na feat). */
  taskASha: string
  /** Tip da tarefa-B irmã (merge --no-ff na feat). */
  taskBSha: string
  /** Tip da feat como CONHECIDO POR ORIGIN (último push). */
  featOriginTip: string
  /** HEAD da base antes do compose. */
  baseHeadBefore: string
}

/**
 * Reproduz a topologia GF5–GF8: base → feat/<slug> com DUAS tarefas irmãs
 * mescladas `--no-ff` na feat; base avança um commit não relacionado depois.
 * `origin` é um bare repo real — a feat empurrada lá é a fonte preferida do
 * merge (o compose nunca deve fundir um commit local-only da feat).
 */
async function buildBlockFixture(options: { conflict?: boolean; additiveConflict?: boolean; advanceLocalFeat?: boolean } = {}): Promise<BlockFixture> {
  const origin = await makeTempDir('motor-block-origin-')
  git(['init', '--bare', origin], origin)
  const repo = await makeTempDir('motor-block-repo-')
  const baseBranch = 'base-desenvolvimento'
  const featSlug = 'revisao-analista'
  git(['init', '-b', baseBranch, repo], repo)
  git(['config', 'user.email', 'motor@test.local'], repo)
  git(['config', 'user.name', 'Motor Test'], repo)
  git(['config', 'commit.gpgsign', 'false'], repo)
  git(['remote', 'add', 'origin', origin], repo)

  const write = async (relPath: string, content: string) => {
    const abs = join(repo, relPath)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content)
  }

  await write('README.md', '# fixture bloco\n')
  await write('package.json', `${JSON.stringify({ name: 'fixture-bloco', version: '1.0.0' }, null, 2)}\n`)
  await write('package-lock.json', FIXTURE_PACKAGES)
  await write('.gitignore', 'node_modules/\n')
  await write('shared.ts', "export const value = 'original'\n")
  git(['add', '-A'], repo)
  git(['commit', '-m', 'merge-base'], repo)
  const mergeBase = git(['rev-parse', 'HEAD'], repo)

  // feat/<slug> sai da base no merge-base.
  git(['checkout', '-b', `feat/${featSlug}`, mergeBase], repo)

  // Tarefa irmã A: deriva da feat e mescla --no-ff na feat (promote GF5/6).
  git(['checkout', '-b', 'task-a', mergeBase], repo)
  await write('task-a.ts', 'export const a = 1\n')
  git(['add', '-A'], repo)
  git(['commit', '-m', 'tarefa A: código do bloco'], repo)
  const taskASha = git(['rev-parse', 'HEAD'], repo)
  git(['checkout', `feat/${featSlug}`], repo)
  git(['merge', '--no-ff', '-m', 'merge tarefa A → feat', taskASha], repo)

  // Tarefa irmã B: mesmo merge-base, arquivo próprio (feat 2 merges --no-ff).
  git(['checkout', '-b', 'task-b', mergeBase], repo)
  await write('task-b.ts', 'export const b = 2\n')
  if (options.conflict) await write('shared.ts', "export const value = 'feat-mudou'\n")
  // Conflito PURAMENTE ADITIVO: feat só INSERE uma linha no EOF (nenhuma linha
  // da base editada/deletada) — passível da regra determinística testada.
  if (options.additiveConflict) await write('shared.ts', "export const value = 'original'\nexport const featLine = 2\n")
  git(['add', '-A'], repo)
  git(['commit', '-m', 'tarefa B: código do bloco'], repo)
  const taskBSha = git(['rev-parse', 'HEAD'], repo)
  git(['checkout', `feat/${featSlug}`], repo)
  git(['merge', '--no-ff', '-m', 'merge tarefa B → feat', taskBSha], repo)

  git(['push', 'origin', `feat/${featSlug}`], repo)
  const featOriginTip = git(['rev-parse', `origin/feat/${featSlug}`], repo)

  // Base avança um commit não relacionado (o merge do bloco acontece SOBRE ele).
  git(['checkout', baseBranch], repo)
  await write('base-note.ts', 'export const base = true\n')
  if (options.conflict) await write('shared.ts', "export const value = 'base-mudou'\n")
  // Base insere OUTRA linha no mesmo âncora (EOF): merge conflita na mesma
  // posição, mas ambos os lados são puramente aditivos.
  if (options.additiveConflict) await write('shared.ts', "export const value = 'original'\nexport const baseLine = 1\n")
  git(['add', '-A'], repo)
  git(['commit', '-m', 'base: commit posterior ao merge-base'], repo)
  git(['push', 'origin', baseBranch], repo)

  if (options.advanceLocalFeat) {
    // Commit LOCAL-ONLY na feat: nunca pode entrar no merge (a origem é
    // origin/feat/<slug> quando origin resolve — padrão GF6/GF8).
    git(['checkout', `feat/${featSlug}`], repo)
    await write('local-only.ts', 'export const naoDeploys = true\n')
    git(['add', '-A'], repo)
    git(['commit', '-m', 'feat: commit local não empurrado'], repo)
    git(['checkout', baseBranch], repo)
  }

  const baseHeadBefore = git(['rev-parse', baseBranch], repo)
  return { repo, origin, baseBranch, featSlug, taskASha, taskBSha, featOriginTip, baseHeadBefore }
}

/** Captura console.log/warn/error estruturados (eventos JSON) do compose. */
function captureConsole() {
  const events: Array<Record<string, unknown>> = []
  const push = (arg: unknown) => {
    if (typeof arg !== 'string') return
    try {
      const parsed = JSON.parse(arg)
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') events.push(parsed)
    } catch { /* log não-JSON: ignora */ }
  }
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => args.forEach(push)),
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => args.forEach(push)),
  ]
  return {
    events,
    has: (event: string) => events.some(entry => entry.event === event),
    find: (event: string) => events.find(entry => entry.event === event),
    restore: () => spies.forEach(spy => spy.mockRestore()),
  }
}

function composeBlockBatch(consumer: DeployConsumer, fixture: BlockFixture, extraMembers: Array<{ requestedCommit: string; taskId: string }> = []) {
  return (consumer as any).composeBlockBatch(
    fixture.repo,
    fixture.baseBranch,
    'batch-bloco-1',
    fixture.featSlug,
    [
      { requestedCommit: fixture.taskASha, taskId: 'task-101' },
      { requestedCommit: fixture.taskBSha, taskId: 'task-102' },
      ...extraMembers,
    ],
  ) as Promise<{ path: string; commit: string; conflicts: unknown[] }>
}

describe('DeployConsumer.composeBlockBatch — merge único feat→base (git real)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('feat com 2 merges --no-ff → exatamente 1 merge commit M sobre a base com todo o código do bloco', async () => {
    const fixture = await buildBlockFixture()
    const console_ = captureConsole()
    try {
      const consumer = new DeployConsumer({} as never, {} as never, {} as never)
      const composed = await composeBlockBatch(consumer, fixture)

      // M é UM commit novo sobre a base (HEAD da base local não se moveu).
      expect(git(['rev-parse', fixture.baseBranch], fixture.repo)).toBe(fixture.baseHeadBefore)
      expect(composed.commit).toMatch(/^[a-f0-9]{40}$/)

      // M é merge commit com exatamente 2 pais: base-HEAD e tip da feat em origin.
      const parents = git(['rev-list', '--parents', '-n', '1', composed.commit], fixture.repo).split(/\s+/).slice(1)
      expect(parents).toEqual([fixture.baseHeadBefore, fixture.featOriginTip])

      // Todo o código do bloco está no worktree M (duas tarefas irmãs + base nova).
      expect(existsSync(join(composed.path, 'task-a.ts'))).toBe(true)
      expect(existsSync(join(composed.path, 'task-b.ts'))).toBe(true)
      expect(existsSync(join(composed.path, 'base-note.ts'))).toBe(true)
      expect(existsSync(join(composed.path, 'shared.ts'))).toBe(true)

      // A composição criou exatamente 1 commit NOVO sobre a base (first-parent):
      // o merge M. Os demais commits alcançáveis são o histórico da feat, que
      // chega junto pelo merge — nenhum cherry-pick foi criado.
      expect(git(['rev-list', '--first-parent', '--count', `${fixture.baseHeadBefore}..${composed.commit}`], fixture.repo)).toBe('1')

      // Zero cherry-picks na composição do bloco: o histórico fundido é o da feat.
      expect(git(['merge-base', '--is-ancestor', fixture.taskASha, composed.commit], fixture.repo) || 'ok').toBeTruthy()
      expect(git(['merge-base', '--is-ancestor', fixture.taskBSha, composed.commit], fixture.repo) || 'ok').toBeTruthy()

      // Evento estruturado de sucesso com a fonte da feat.
      expect(console_.has('block_batch_composed')).toBe(true)
      expect(console_.find('block_batch_composed')).toMatchObject({ batchId: 'batch-bloco-1', featSource: 'origin', mergeCommit: composed.commit })

      // Revert único remove todo o código do bloco (critério §9 GF11: revert -m 1).
      const worktree = composed.path
      git(['revert', '-m', '1', '--no-edit', composed.commit], worktree)
      expect(existsSync(join(worktree, 'task-a.ts'))).toBe(false)
      expect(existsSync(join(worktree, 'task-b.ts'))).toBe(false)
      // Conteúdo da base (não relacionado ao bloco) sobrevive.
      expect(existsSync(join(worktree, 'base-note.ts'))).toBe(true)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })

  it('origem do merge é origin/feat: commit local-only da feat NÃO entra em M', async () => {
    const fixture = await buildBlockFixture({ advanceLocalFeat: true })
    const console_ = captureConsole()
    try {
      const consumer = new DeployConsumer({} as never, {} as never, {} as never)
      const composed = await composeBlockBatch(consumer, fixture)
      const parents = git(['rev-list', '--parents', '-n', '1', composed.commit], fixture.repo).split(/\s+/).slice(1)
      expect(parents).toEqual([fixture.baseHeadBefore, fixture.featOriginTip])
      expect(existsSync(join(composed.path, 'local-only.ts'))).toBe(false)
      expect(console_.find('block_batch_composed')).toMatchObject({ featSource: 'origin' })
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })

  it('degradação GF6/GF8: sem origin acessível, a ref local feat/<slug> é usada (nenhuma exceção)', async () => {
    const fixture = await buildBlockFixture()
    git(['remote', 'remove', 'origin'], fixture.repo)
    const console_ = captureConsole()
    try {
      const consumer = new DeployConsumer({} as never, {} as never, {} as never)
      const composed = await composeBlockBatch(consumer, fixture)
      expect(composed.commit).toMatch(/^[a-f0-9]{40}$/)
      expect(existsSync(join(composed.path, 'task-a.ts'))).toBe(true)
      expect(console_.has('block_batch_feat_fetch_skipped')).toBe(true)
      expect(console_.find('block_batch_composed')).toMatchObject({ featSource: 'local' })
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })

  it('requested_commit de membro ausente da feat → recusa fail-closed, base intacta, evento block_batch_missing_commit', async () => {
    const fixture = await buildBlockFixture()
    // Task-C existe localmente mas NUNCA foi mesclada na feat.
    git(['checkout', '-b', 'task-c', fixture.baseHeadBefore], fixture.repo)
    await writeFile(join(fixture.repo, 'task-c.ts'), 'export const c = 3\n')
    git(['add', '-A'], fixture.repo)
    git(['commit', '-m', 'tarefa C: fora do bloco (nunca mesclada na feat)'], fixture.repo)
    const taskCSha = git(['rev-parse', 'HEAD'], fixture.repo)
    git(['checkout', fixture.baseBranch], fixture.repo)

    const console_ = captureConsole()
    const recorded: Array<{ taskId: string; event: string; payload: Record<string, unknown> }> = []
    try {
      const repository = {
        recordEvent: undefined,
      }
      const consumer = new DeployConsumer(repository as never, {} as never, {} as never,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { record: async (taskId: string, event: string, _source: string, payload: Record<string, unknown>) => { recorded.push({ taskId, event, payload }) } } as never)
      await expect(composeBlockBatch(consumer, fixture, [{ requestedCommit: taskCSha, taskId: 'task-103' }]))
        .rejects.toThrow(/block_batch_missing_commit/)

      // Evento estruturado emitido nomeando o membro ausente.
      expect(console_.has('block_batch_missing_commit')).toBe(true)
      const missingEvent = console_.find('block_batch_missing_commit') as { missing: Array<{ taskId: string }> }
      expect(missingEvent.missing.map(entry => entry.taskId)).toEqual(['task-103'])

      // Auditoria por tarefa (recordEvent) do membro ausente.
      expect(recorded.some(entry => entry.event === 'block_batch_missing_commit' && entry.taskId === 'task-103')).toBe(true)

      // Fail-closed ANTES de tocar a base: nenhum worktree criado, base intacta,
      // feat intacta, nenhum commit de merge em lugar nenhum.
      expect(existsSync(join(fixture.repo, `.motor-v3-deploy-batch-bloco-1`))).toBe(false)
      expect(git(['rev-parse', fixture.baseBranch], fixture.repo)).toBe(fixture.baseHeadBefore)
      expect(git(['rev-parse', `feat/${fixture.featSlug}`], fixture.repo)).toBe(fixture.featOriginTip)
      expect(git(['worktree', 'list', '--porcelain'], fixture.repo).split('worktree ').length - 1).toBe(1)

      // Os membros bons (A e B) NÃO foram mesclados — o bloco inteiro foi recusado.
      expect(git(['branch', '--contains', fixture.taskASha], fixture.repo).split('\n').map(line => line.trim()).filter(line => line === fixture.baseBranch).length).toBe(0)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })

  it('conflito injetado feat×base → merge --abort + block_batch_merge_conflict, sem worktree sujo nem base alterada; membro NUNCA isolado', async () => {
    const fixture = await buildBlockFixture({ conflict: true })
    const console_ = captureConsole()
    const recorded: Array<{ taskId: string; event: string; payload: Record<string, unknown> }> = []
    try {
      const consumer = new DeployConsumer({} as never, {} as never, {} as never,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { record: async (taskId: string, event: string, _source: string, payload: Record<string, unknown>) => { recorded.push({ taskId, event, payload }) } } as never)
      // Subtarefa 2: o diagnóstico carregado na falha traz a EVIDÊNCIA COMPLETA
      // (branch, feat_sha, base_sha, arquivos, próximo passo) — é esse texto que
      // vira bloqueio, last_error, descrição da tarefa deployfix e alerta de chat.
      const failure = await composeBlockBatch(consumer, fixture).then(() => null, (error: Error) => error)
      expect(failure).not.toBeNull()
      expect(failure!.message).toMatch(/block_batch_merge_conflict/)
      expect(failure!.message).toContain(`feat_sha=${fixture.featOriginTip}`)
      expect(failure!.message).toContain(`base_sha=${fixture.baseHeadBefore}`)
      expect(failure!.message).toContain('merge_conflito: branch=feat/revisao-analista')
      expect(failure!.message).toContain('arquivos_em_conflito: shared.ts')
      expect(failure!.message).toContain('resolucao:')
      expect(failure!.message.slice(0, 500)).toContain(`feat_sha=${fixture.featOriginTip}`)

      // Evento estruturado com os arquivos em conflito + SHAs (auditoria).
      const conflictEvent = console_.find('block_batch_merge_conflict') as { conflictFiles: string[]; featSha: string; baseSha: string }
      expect(console_.has('block_batch_merge_conflict')).toBe(true)
      expect(conflictEvent.conflictFiles).toContain('shared.ts')
      expect(conflictEvent.featSha).toBe(fixture.featOriginTip)
      expect(conflictEvent.baseSha).toBe(fixture.baseHeadBefore)

      // TODOS os membros recebem o evento (integridade do bloco: nunca isolar),
      // com feat_sha/base_sha também no payload persistido do evento.
      const conflictEvents = recorded.filter(entry => entry.event === 'block_batch_merge_conflict')
      expect(conflictEvents.map(entry => entry.taskId).sort()).toEqual(['task-101', 'task-102'])
      expect(conflictEvents.every(entry =>
        entry.payload.featSha === fixture.featOriginTip && entry.payload.baseSha === fixture.baseHeadBefore)).toBe(true)

      // Sem worktree sujo: o caminho de composição foi removido e só o repo
      // principal permanece registrado; nada em merge state no repo principal.
      expect(existsSync(join(fixture.repo, `.motor-v3-deploy-batch-bloco-1`))).toBe(false)
      expect(git(['worktree', 'list', '--porcelain'], fixture.repo).split('worktree ').length - 1).toBe(1)
      expect(existsSync(join(fixture.repo, '.git', 'MERGE_HEAD'))).toBe(false)
      expect(git(['status', '--porcelain'], fixture.repo)).toBe('')

      // Base e feat intactas (o abort não deixou rastros).
      expect(git(['rev-parse', fixture.baseBranch], fixture.repo)).toBe(fixture.baseHeadBefore)
      expect(git(['rev-parse', `feat/${fixture.featSlug}`], fixture.repo)).toBe(fixture.featOriginTip)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })

  it('hotspot puramente aditivo com gate ligado → fusão determinística do merge do bloco (sem bloqueio), ambas as linhas sobrevivem', async () => {
    // Subtarefa 2: auto-resolução SÓ pela regra determinística testada do
    // composeBatch (AdditiveHotspotMerge + gate deterministic_hotspot_merge +
    // lista deploy_additive_hotspots). Conflito aqui é inserção não sobreposta
    // no mesmo âncora (EOF de shared.ts) — nada é descartado.
    const fixture = await buildBlockFixture({ additiveConflict: true })
    const console_ = captureConsole()
    const recorded: Array<{ taskId: string; event: string; payload: Record<string, unknown> }> = []
    try {
      const repository = {
        isDeterministicHotspotMergeEnabled: async () => true,
        additiveHotspotPaths: async () => ['shared.ts'],
      }
      const consumer = new DeployConsumer(repository as never, {} as never, {} as never,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { record: async (taskId: string, event: string, _source: string, payload: Record<string, unknown>) => { recorded.push({ taskId, event, payload }) } } as never)
      const composed = await composeBlockBatch(consumer, fixture)

      // Merge resolvido deterministicamente: um commit M com os DOIS pais originais
      // (base e feat) e as duas linhas presentes — nenhuma semântica perdida.
      const parents = git(['rev-list', '--parents', '-n', '1', composed.commit], fixture.repo).split(/\s+/).slice(1)
      expect(parents).toEqual([fixture.baseHeadBefore, fixture.featOriginTip])
      const merged = await readFile(join(composed.path, 'shared.ts'), 'utf8')
      expect(merged).toContain("export const value = 'original'")
      expect(merged).toContain('export const baseLine = 1')
      expect(merged).toContain('export const featLine = 2')

      // Auditoria: evento estruturado de fusão + evento por membro; NUNCA o
      // bloqueio de conflito (o lote seguiu, não foi reencolher).
      expect(console_.has('block_hotspot_merged_deterministic')).toBe(true)
      expect(console_.find('block_hotspot_merged_deterministic')).toMatchObject({
        batchId: 'batch-bloco-1', branchRef: 'feat/revisao-analista',
        featSha: fixture.featOriginTip, baseSha: fixture.baseHeadBefore, files: ['shared.ts'],
      })
      expect(console_.has('block_batch_merge_conflict')).toBe(false)
      expect(recorded.filter(entry => entry.event === 'block_hotspot_merged_deterministic').map(entry => entry.taskId).sort())
        .toEqual(['task-101', 'task-102'])

      // Base e feat intactas: a resolução vive só no worktree de composição.
      expect(git(['rev-parse', fixture.baseBranch], fixture.repo)).toBe(fixture.baseHeadBefore)
      expect(git(['rev-parse', `feat/${fixture.featSlug}`], fixture.repo)).toBe(fixture.featOriginTip)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })

  it('gate ligado mas conflito NÃO-aditivo em hotspot → tudo-ou-nada: bloqueio canônico com evidência, nenhuma linha fundida às cegas', async () => {
    // Os dois lados EDITAM a mesma linha de shared.ts (merge semântico
    // inconclusivo): a regra determinística recusa, e o caminho canônico é o
    // bloqueio explícito com feat_sha/base_sha/arquivos/próximo passo.
    const fixture = await buildBlockFixture({ conflict: true })
    const console_ = captureConsole()
    try {
      const repository = {
        isDeterministicHotspotMergeEnabled: async () => true,
        additiveHotspotPaths: async () => ['shared.ts'],
      }
      const consumer = new DeployConsumer(repository as never, {} as never, {} as never,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined as never)
      const failure = await composeBlockBatch(consumer, fixture).then(() => null, (error: Error) => error)
      expect(failure).not.toBeNull()
      expect(failure!.message).toMatch(/block_batch_merge_conflict/)
      expect(failure!.message).toContain(`feat_sha=${fixture.featOriginTip}`)
      expect(failure!.message).toContain(`base_sha=${fixture.baseHeadBefore}`)
      expect(console_.has('block_hotspot_merged_deterministic')).toBe(false)
      expect(console_.has('block_batch_merge_conflict')).toBe(true)
      // Abort limpo: sem worktree sujo, base e feat intactas.
      expect(existsSync(join(fixture.repo, '.motor-v3-deploy-batch-bloco-1'))).toBe(false)
      expect(git(['rev-parse', fixture.baseBranch], fixture.repo)).toBe(fixture.baseHeadBefore)
      expect(git(['rev-parse', `feat/${fixture.featSlug}`], fixture.repo)).toBe(fixture.featOriginTip)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })

  it('slug inválido nunca toca o git (whitelist GF4): recusa explícita sem worktree', async () => {
    const fixture = await buildBlockFixture()
    const console_ = captureConsole()
    try {
      const consumer = new DeployConsumer({} as never, {} as never, {} as never)
      await expect(
        (consumer as any).composeBlockBatch(fixture.repo, fixture.baseBranch, 'batch-bloco-1', '../../evil', [
          { requestedCommit: fixture.taskASha, taskId: 'task-101' },
        ]),
      ).rejects.toThrow(/slug_invalido/)
      expect(existsSync(join(fixture.repo, `.motor-v3-deploy-batch-bloco-1`))).toBe(false)
      expect(git(['rev-parse', fixture.baseBranch], fixture.repo)).toBe(fixture.baseHeadBefore)
    } finally {
      console_.restore()
      await rm(fixture.repo, { recursive: true, force: true })
      await rm(fixture.origin, { recursive: true, force: true })
    }
  })
})

describe('DeployConsumer.dispatch — roteamento bloco × composeBatch legado', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const M = 'b'.repeat(40)
  const LEGACY = 'a'.repeat(40)

  function makeDispatchMocks(batchOverride: Record<string, unknown> = {}) {
    const batch = {
      batchId: 'deploy-b1', repoPath: '/repo', baseBranch: 'base-desenvolvimento',
      expectedCommit: null, status: 'pending', remotePid: null, remoteStatusPath: null,
      startedAt: null, workspacePath: null, gateJobId: null, funcionalidadeId: null,
      projectLayout: 'monorepo', repoPathHost: null, gitRemote: null, deployKind: 'blue-green-api', deployScript: null,
      ...batchOverride,
    }
    const members = [
      { databaseTaskId: 1, taskId: 'task-1', requestedCommit: 'a'.repeat(40), projectId: 7, buildCommand: 'npm run build', testCommand: 'npm test' },
      { databaseTaskId: 2, taskId: 'task-2', requestedCommit: 'b'.repeat(40), projectId: 7, buildCommand: 'npm run build', testCommand: 'npm test && npm run e2e' },
      { databaseTaskId: 3, taskId: 'task-3', requestedCommit: 'c'.repeat(40), projectId: 7, buildCommand: 'npm run build-web', testCommand: 'npm test' },
    ]
    const repository = {
      claimBatch: vi.fn(async () => ({ batch, members })),
      setBatchPrepared: vi.fn(async () => undefined),
      completeBatch: vi.fn(async () => [] as string[]),
      blockComposeFeatureSlug: vi.fn(async () => 'revisao-analista'),
    }
    const gate = { enqueue: vi.fn(async () => 99) }
    return { repository, gate }
  }

  const dispatchMessage = createQueueMessage({
    type: 'DEPLOY_BATCH_DISPATCH_REQUESTED', taskId: 'task-1',
    executionId: 'deploy-dispatch-bloco-test', payload: {},
  })

  it('batch com funcionalidade_id + flag on → composeBlockBatch (merge único), NUNCA composeBatch', async () => {
    const legacySpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBatch')
    const blockSpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBlockBatch')
      .mockResolvedValue({ path: '/repo/.motor-v3-deploy-deploy-b1', commit: M, conflicts: [] })
    const { repository, gate } = makeDispatchMocks({ funcionalidadeId: 42 })
    const consumer = new DeployConsumer(repository as never, gate as never, {} as never)

    await consumer.handle(dispatchMessage)

    expect(blockSpy).toHaveBeenCalledTimes(1)
    expect(legacySpy).not.toHaveBeenCalled()
    expect(repository.blockComposeFeatureSlug).toHaveBeenCalledWith(42)
    expect(blockSpy.mock.calls[0]?.slice(0, 4)).toEqual(['/repo', 'base-desenvolvimento', 'deploy-b1', 'revisao-analista'])
    // Membros chegam como pares {requestedCommit, taskId} — sem cherry-pick por índice.
    expect(blockSpy.mock.calls[0]![4]).toEqual([
      { requestedCommit: 'a'.repeat(40), taskId: 'task-1' },
      { requestedCommit: 'b'.repeat(40), taskId: 'task-2' },
      { requestedCommit: 'c'.repeat(40), taskId: 'task-3' },
    ])

    // Gate do conjunto: união deduplicada de comandos (mecânica existente).
    const gateArgs = gate.enqueue.mock.calls[0]![0]
    expect(gateArgs.buildCommand).toBe('npm run build && npm run build-web')
    // União DEDUPLICADA dos comandos (mecânica existente do dispatch):
    // 'npm test' aparece 2× e entra 1×; a junção é literal com ' && '.
    expect(gateArgs.testCommand).toBe('npm test && npm test && npm run e2e')
    expect(gateArgs.commitSha).toBe(M)

    // setBatchPrepared(expected_commit=M, workspace=worktree do M).
    expect(repository.setBatchPrepared).toHaveBeenCalledWith('deploy-b1', M, '/repo/.motor-v3-deploy-deploy-b1', 99)
    expect(repository.completeBatch).not.toHaveBeenCalled()
  })

  it('batch sem funcionalidade → composeBatch legado chamado byte a byte; composeBlockBatch nunca', async () => {
    const legacySpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBatch')
      .mockResolvedValue({ path: '/repo/.motor-v3-deploy-deploy-b1', commit: LEGACY, conflicts: [] })
    const blockSpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBlockBatch')
    const { repository, gate } = makeDispatchMocks({ funcionalidadeId: null })
    const consumer = new DeployConsumer(repository as never, gate as never, {} as never)

    await consumer.handle(dispatchMessage)

    expect(blockSpy).not.toHaveBeenCalled()
    expect(repository.blockComposeFeatureSlug).not.toHaveBeenCalled()
    expect(legacySpy).toHaveBeenCalledTimes(1)
    // Assinatura legada intacta (repoPath, baseBranch, batchId, membros): membros
    // com index/databaseTaskId (isolamento por membro).
    expect(legacySpy.mock.calls[0]![3]).toEqual([
      { requestedCommit: 'a'.repeat(40), taskId: 'task-1', databaseTaskId: 1, index: 0 },
      { requestedCommit: 'b'.repeat(40), taskId: 'task-2', databaseTaskId: 2, index: 1 },
      { requestedCommit: 'c'.repeat(40), taskId: 'task-3', databaseTaskId: 3, index: 2 },
    ])
    expect(repository.setBatchPrepared).toHaveBeenCalledWith('deploy-b1', LEGACY, '/repo/.motor-v3-deploy-deploy-b1', 99)
  })

  it('flag off (resolver devolve null) com vínculo → fluxo legado inalterado (criterio 4)', async () => {
    const legacySpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBatch')
      .mockResolvedValue({ path: '/repo/.motor-v3-deploy-deploy-b1', commit: LEGACY, conflicts: [] })
    const blockSpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBlockBatch')
    const { repository } = makeDispatchMocks({ funcionalidadeId: 42 })
    repository.blockComposeFeatureSlug = vi.fn(async () => null)
    const consumer = new DeployConsumer(repository as never, { enqueue: async () => 99 } as never, {} as never)

    await consumer.handle(dispatchMessage)

    expect(blockSpy).not.toHaveBeenCalled()
    expect(legacySpy).toHaveBeenCalledTimes(1)
  })

  it('repositório legado sem o resolvedor (mocks existentes) → vínculo presente degrada para composeBatch', async () => {
    const legacySpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBatch')
      .mockResolvedValue({ path: '/repo/.motor-v3-deploy-deploy-b1', commit: LEGACY, conflicts: [] })
    const blockSpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBlockBatch')
    const { repository } = makeDispatchMocks({ funcionalidadeId: 42 })
    delete (repository as Record<string, unknown>).blockComposeFeatureSlug
    const consumer = new DeployConsumer(repository as never, { enqueue: async () => 99 } as never, {} as never)

    await consumer.handle(dispatchMessage)

    expect(blockSpy).not.toHaveBeenCalled()
    expect(legacySpy).toHaveBeenCalledTimes(1)
  })

  it('flag on mas funcionalidade inexistente (fail-closed) → lote recusado por block_batch_feature_missing sem compor nada', async () => {
    const legacySpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBatch')
    const blockSpy = vi.spyOn(DeployConsumer.prototype as any, 'composeBlockBatch')
    const { repository } = makeDispatchMocks({ funcionalidadeId: 99 })
    repository.blockComposeFeatureSlug = vi.fn(async () => {
      throw new Error('block_batch_feature_missing: funcionalidade 99 vinculada ao lote sem registro em funcionalidades')
    })
    const consumer = new DeployConsumer(repository as never, { enqueue: async () => 99 } as never, {} as never)

    await expect(consumer.handle(dispatchMessage)).rejects.toThrow(/block_batch_feature_missing/)
    expect(legacySpy).not.toHaveBeenCalled()
    expect(blockSpy).not.toHaveBeenCalled()
    expect(repository.setBatchPrepared).not.toHaveBeenCalled()
    // O caminho genérico de falha do dispatch permanece o vigente: lote fechado
    // como falha (sem toque na base — nada foi composto).
    expect(repository.completeBatch).toHaveBeenCalledWith(
      'deploy-b1', false, expect.stringContaining('block_batch_feature_missing'), expect.objectContaining({ type: 'DEPLOY_BATCH_DISPATCH_REQUESTED' }),
    )
  })
})

describe('DeployRepository.blockComposeFeatureSlug — decisão bloco × flag × slug', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function makeRepository(flagEnabled: boolean, rows: Array<{ slug: string | null }>) {
    const { DeployRepository } = await import('../src/deploy/DeployRepository.js')
    const query = vi.fn(async () => [rows] as never)
    const pool = { query } as never
    const repo = new DeployRepository(pool, '/worktrees', {
      flagResolver: async (key: string) => key === 'MOTOR_FEATURES_ENABLED' && flagEnabled,
    })
    return { repo, query }
  }

  it('sem vínculo → null sem tocar flag nem SQL (fluxo atual byte a byte)', async () => {
    const { repo, query } = await makeRepository(true, [])
    await expect(repo.blockComposeFeatureSlug(null)).resolves.toBeNull()
    await expect(repo.blockComposeFeatureSlug(undefined)).resolves.toBeNull()
    expect(query).not.toHaveBeenCalled()
  })

  it('flag off → null (lote com vínculo degrada para o compose legado)', async () => {
    const { repo, query } = await makeRepository(false, [{ slug: 'revisao-analista' }])
    await expect(repo.blockComposeFeatureSlug(42)).resolves.toBeNull()
    expect(query).not.toHaveBeenCalled()
  })

  it('flag on → slug validado pela whitelist GF4', async () => {
    const { repo } = await makeRepository(true, [{ slug: 'revisao-analista' }])
    await expect(repo.blockComposeFeatureSlug(42)).resolves.toBe('revisao-analista')
  })

  it('flag on + vínculo órfão (linha ausente) → lança fail-closed (nunca degrada para cherry-pick)', async () => {
    const { repo } = await makeRepository(true, [])
    await expect(repo.blockComposeFeatureSlug(42)).rejects.toThrow(/block_batch_feature_missing/)
  })
})
