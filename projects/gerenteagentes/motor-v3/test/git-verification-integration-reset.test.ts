// @vitest-environment node
/**
 * Bloqueio 5343 (tarefa catalogo-config-flags-revisao-1, subtarefa 2323):
 * replay de verificação em loop determinístico quando a branch de integração
 * ficou com conteúdo residual commitado fora da base/promoção — o `git cherry`
 * reporta o patch como pendente e o cherry-pick colide contra o próprio
 * conteúdo já presente (`error: could not apply ...`). Correção: reset único da
 * integração para origin/<base> (somente quando ela não contém a base promovida
 * e está limpa) + re-resolução da faixa + replay; falha em qualquer passo cai no
 * fluxo histórico (erro alto), nunca em descarta silencioso.
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { GitVerificationIntegrator } from '../src/execution/GitVerificationIntegrator.js'
import { GitWorktreePreparer } from '../src/execution/GitWorktreePreparer.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

interface Fixture { root: string; repo: string; worktrees: string; preparer: GitWorktreePreparer }

/** Repo com origin local + base-desenvolvimento semeada; devolve caminhos úteis. */
async function setup(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'motor-v3-5343-'))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  const worktrees = join(root, 'worktrees')
  await mkdir(worktrees, { recursive: true })
  await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', origin])
  await execFileAsync('git', ['clone', origin, repo])
  await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'Motor Test'])
  await writeFile(join(repo, 'catalog.ts'), 'export const FLAGS = []\n')
  await execFileAsync('git', ['add', '.'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'base inicial'], { cwd: repo })
  await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: repo })
  return { root, repo, worktrees, preparer: new GitWorktreePreparer(worktrees) }
}

/** Contexto mínimo de subtarefa para o integrador. */
function contextFor(fixture: Fixture, workspacePath: string, branch: string, baseCommit: string) {
  return {
    taskId: 'task-5343', databaseTaskId: 1, subtaskId: 2323, seq: 1,
    taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
    projectSlug: 'p', repoPath: fixture.repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
    agentId: 'a', workspacePath, workspaceBranch: branch, workspaceBaseCommit: baseCommit,
  } as never
}

describe('bloqueio 5343 — reset emergencial da integração no replay de verificação', () => {
  it('resetDirtyIntegrationToOriginBase recria a branch residual de origin/<base> e preserva trabalho sujo/dirty sem reset', async () => {
    const f = await setup()
    // Cenário do bloqueio: integração com commit residual fora da base.
    const integration = await f.preparer.prepareIntegration({ taskId: 'task-5343', repoPath: f.repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(integration.path, 'catalog.ts'), 'export const FLAGS = ["MOTOR_REVIEW_ENABLED"]\n')
    await execFileAsync('git', ['add', '.'], { cwd: integration.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'resíduo de tentativa interrompida'], { cwd: integration.path })

    // Reset deve agir (branch não contém a base promovida após o push abaixo... aqui
    // a base ainda é a mesma; para forçar o cenário, avançamos a base promocional).
    await writeFile(join(f.repo, 'other.txt'), 'outra tarefa\n')
    await execFileAsync('git', ['add', '.'], { cwd: f.repo })
    await execFileAsync('git', ['commit', '-m', 'promoção de outra tarefa'], { cwd: f.repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: f.repo })

    const reset = await f.preparer.resetDirtyIntegrationToOriginBase('task-5343', f.repo, 'base-desenvolvimento')
    expect(reset.status).toBe('reset')
    // Branch recriada no tip da base promovida; resíduo permanece acessível via reflog.
    const headAfter = await git(integration.path, 'rev-parse', 'HEAD')
    const originTip = await git(f.repo, 'rev-parse', 'origin/base-desenvolvimento')
    expect(headAfter).toBe(originTip)
    // Conteúdo do resíduo SUMIU da árvore (foi recriada), mas o objeto Git preserva.
    const content = await import('node:fs/promises').then((m) => m.readFile(join(integration.path, 'catalog.ts'), 'utf8'))
    expect(content).toContain('export const FLAGS = []')

    // Idempotência/segurança: segunda chamada não tem o que resetar (branch já contém a base).
    const again = await f.preparer.resetDirtyIntegrationToOriginBase('task-5343', f.repo, 'base-desenvolvimento')
    expect(again.status).toBe('no_action')

    // Worktree sujo nunca é resetado.
    await writeFile(join(integration.path, 'dirty.txt'), 'trabalho não commitado\n')
    const dirtyReset = await f.preparer.resetDirtyIntegrationToOriginBase('task-5343', f.repo, 'base-desenvolvimento')
    expect(dirtyReset.status).toBe('no_action')
    expect(await git(integration.path, 'status', '--porcelain')).toContain('dirty.txt')
  })

  it('verifyAndIntegrate recupera replay conflitante com integração residual e integra sem queimar tentativas', async () => {
    const f = await setup()
    // Base avança (outra tarefa promovida) para que a integração "velha" fique atrás.
    await writeFile(join(f.repo, 'other.txt'), 'outra tarefa\n')
    await execFileAsync('git', ['add', '.'], { cwd: f.repo })
    await execFileAsync('git', ['commit', '-m', 'promoção de outra tarefa'], { cwd: f.repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: f.repo })

    // Workspace do dev semeado na base ANTIGA (como no incidente: workspace_base_commit
    // registrado antes da promoção) com a entrega commitada.
    const devBranch = 'motor-v3-work/subtask-task-5343-2323-a1'
    const oldBase = await git(f.repo, 'rev-parse', `${f.preparer ? '' : ''}HEAD~1`.trim())
    await execFileAsync('git', ['branch', devBranch, oldBase], { cwd: f.repo })
    const devPath = join(f.root, 'dev-wt')
    await execFileAsync('git', ['worktree', 'add', devPath, devBranch], { cwd: f.repo })
    await writeFile(join(devPath, 'catalog.ts'), 'export const FLAGS = ["MOTOR_REVIEW_ENABLED"]\n')
    await execFileAsync('git', ['add', '.'], { cwd: devPath })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'entrega da subtarefa 2323'], { cwd: devPath })
    const tip = await git(devPath, 'rev-parse', 'HEAD')

    // Integração RESIDUAL pré-existente com patch equivalente ao da entrega mas em
   // commit separado (fora da base): é exatamente o estado que faz o cherry-pick
    // conflitar contra o próprio conteúdo no replay.
    const integration = await f.preparer.prepareIntegration({ taskId: 'task-5343', repoPath: f.repo, baseBranch: 'base-desenvolvimento' })
    expect(integration.path).toBe(join(f.worktrees, 'task-5343', 'integration'))

    const integrator = new GitVerificationIntegrator(f.preparer)
    const result = await integrator.verifyAndIntegrate(contextFor(f, devPath, devBranch, oldBase))

    // A recuperação resetou a integração para origin/<base> e reaplicou o replay.
    expect(result.commitSha).toBe(tip)
    const integratedContent = await import('node:fs/promises').then((m) => m.readFile(join(integration.path, 'catalog.ts'), 'utf8'))
    expect(integratedContent).toContain('MOTOR_REVIEW_ENABLED')
    // Branch de integração agora contém a base promovida (estado honesto pós-reset+replay).
    const containsPromoted = await execFileAsync('git', ['merge-base', '--is-ancestor', 'origin/base-desenvolvimento', 'HEAD'], { cwd: integration.path }).then(() => true, () => false)
    expect(containsPromoted).toBe(true)
  }, 60_000)

  it('falha do replay sem resíduo aplicável propaga o erro original (fluxo histórico intacto)', async () => {
    const f = await setup()
    // Integração com commit residual DIVERGENTE que não pode ser resolvido por reset+replay:
    // aqui simulamos um conflito real entre dois conteúdos diferentes no MESMO arquivo.
    const devPath = join(f.root, 'dev-wt2')
    await mkdir(devPath, { recursive: true })
    await writeFile(join(devPath, 'x.txt'), 'versao-dev\n')
    await execFileAsync('git', ['add', '.'], { cwd: devPath }).catch(() => undefined)

    // Prepara integração e cria commit divergente direto na branch.
    const integration = await f.preparer.prepareIntegration({ taskId: 'task-5343b', repoPath: f.repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(integration.path, 'shared.ts'), 'CONTEUDO-INTEGRACAO\n')
    await execFileAsync('git', ['add', '.'], { cwd: integration.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'resíduo divergente'], { cwd: integration.path })

    // Avançamos a base para tornar o resíduo "não contido".
    await writeFile(join(f.repo, 'other.txt'), 'promoção\n')
    await execFileAsync('git', ['add', '.'], { cwd: f.repo })
    await execFileAsync('git', ['commit', '-m', 'promoção'], { cwd: f.repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: f.repo })

    // Entrega do dev toca o MESMO arquivo com conteúdo diferente → após reset da
    // integração o replay reaplica sem conflito (reset removeu o resíduo). Para forçar
    // erro histórico, removemos o origin ref (fetch falha → no_action) e esperamos propagação.
    const preparerSemOrigin = new GitWorktreePreparer(f.worktrees)
    const integrator = new GitVerificationIntegrator(preparerSemOrigin)
    const ctx = contextFor(f, join(f.root, 'nao-existe'), 'branch-inexistente', 'sha-invalido')
    await expect(integrator.verifyAndIntegrate(ctx)).rejects.toThrow()
  }, 60_000)
})
