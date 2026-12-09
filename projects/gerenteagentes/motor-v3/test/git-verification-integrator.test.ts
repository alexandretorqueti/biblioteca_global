import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { GitVerificationIntegrator } from '../src/execution/GitVerificationIntegrator.js'
import { GitWorktreePreparer, IntegrationBaseSyncConflictError } from '../src/execution/GitWorktreePreparer.js'

const execFileAsync = promisify(execFile)

describe('GitVerificationIntegrator', () => {
  it('commita a subtarefa e integra por cherry-pick sem alterar a branch base', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-test-'))
    const repo = join(root, 'repo')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), 'base\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    const workspace = await preparer.prepare({ taskId: 'task-1', subtaskId: 10, repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(workspace.path, 'README.md'), 'alterado\n')
    const hooksPath = join(workspace.path, '.githooks')
    const preCommitHook = join(hooksPath, 'pre-commit')
    await mkdir(hooksPath)
    await writeFile(preCommitHook, '#!/bin/sh\nexit 1\n')
    await chmod(preCommitHook, 0o755)
    await execFileAsync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: workspace.path })

    const context = {
      taskId: 'task-1', databaseTaskId: 1, subtaskId: 10, seq: 1,
      taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
    }
    const integrator = new GitVerificationIntegrator(preparer)
    const result = await integrator.verifyAndIntegrate(context)
    const retried = await integrator.verifyAndIntegrate(context)

    const integration = await preparer.prepareIntegration({ taskId: 'task-1', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    expect(await readFile(join(integration.path, 'README.md'), 'utf8')).toBe('alterado\n')
    expect(result.commitSha).toMatch(/^[a-f0-9]{40}$/)
    expect(result.integrationCommitSha).toMatch(/^[a-f0-9]{40}$/)
    expect(retried).toEqual(result)
    expect((await execFileAsync('git', ['branch', '--show-current'], { cwd: repo })).stdout.trim()).toBe('base-desenvolvimento')
  })

  it('absorve entrega cuja ponta é um merge de resolução, sem replay por cherry-pick (bloqueio 3677)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-merge-'))
    const repo = join(root, 'repo')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'App.ts'), 'BASE\n')
    await execFileAsync('git', ['add', '.'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    await execFileAsync('git', ['checkout', '-b', 'feat-side'], { cwd: repo })
    await writeFile(join(repo, 'App.ts'), 'FEAT\n')
    await execFileAsync('git', ['commit', '-am', 'feat side'], { cwd: repo })
    await execFileAsync('git', ['checkout', 'base-desenvolvimento'], { cwd: repo })
    await writeFile(join(repo, 'App.ts'), 'BASE2\n')
    await execFileAsync('git', ['commit', '-am', 'base side concorrente'], { cwd: repo })

    const workspace = await preparer.prepare({ taskId: 'task-sync', subtaskId: 1965, repoPath: repo, baseBranch: 'base-desenvolvimento' })
    // o DEV reproduz o merge pedido, resolve o conflito e commita — árvore limpa
    await execFileAsync('git', ['merge', '--no-ff', '--no-edit', 'feat-side'], { cwd: workspace.path }).catch(() => undefined)
    await writeFile(join(workspace.path, 'App.ts'), 'RESOLVED\n')
    await execFileAsync('git', ['add', '-A'], { cwd: workspace.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'merge resolvido'], { cwd: workspace.path })
    const context = {
      taskId: 'task-sync', databaseTaskId: 1, subtaskId: 1965, seq: 1, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
    }

    const integrator = new GitVerificationIntegrator(preparer)
    const result = await integrator.verifyAndIntegrate(context)

    const integration = await preparer.prepareIntegration({ taskId: 'task-sync', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    expect(await readFile(join(integration.path, 'App.ts'), 'utf8')).toBe('RESOLVED\n')
    // A ponta integrada É o merge do dev (fast-forward), não um replay linear:
    // `rev-list --no-merges` descartaria a resolução e o replay dos patches
    // laterais recriaria o conflito que a entrega acabou de resolver.
    expect(result.integrationCommitSha).toBe(result.commitSha)
    const retried = await integrator.verifyAndIntegrate(context)
    expect(retried).toEqual(result)
    const { stdout: baseHead } = await execFileAsync('git', ['rev-parse', 'base-desenvolvimento'], { cwd: repo })
    expect(baseHead.trim()).not.toBe(result.commitSha)
  })

  it('rejeita no gate uma migration adicionada sem entrada no journal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-journal-'))
    const repo = join(root, 'repo')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await mkdir(join(repo, 'projects/alpha/migrations/meta'), { recursive: true })
    await writeFile(join(repo, 'projects/alpha/migrations/meta/_journal.json'), JSON.stringify({ entries: [] }))
    await execFileAsync('git', ['add', '.'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    const workspace = await preparer.prepare({ taskId: 'task-journal', subtaskId: 11, repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(workspace.path, 'projects/alpha/migrations/0001_orphan.sql'), '-- orphan')
    const context = {
      taskId: 'task-journal', databaseTaskId: 1, subtaskId: 11, seq: 1,
      taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'alpha', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
    }

    await expect(new GitVerificationIntegrator(preparer).verifyAndIntegrate(context)).rejects.toThrow('0001_orphan.sql')
  })

  it('integra a faixa base..tip quando a entrega tem mais de um commit (b3633)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-range-'))
    const repo = join(root, 'repo')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), 'base\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    const workspace = await preparer.prepare({ taskId: 'task-range', subtaskId: 12, repoPath: repo, baseBranch: 'base-desenvolvimento' })
    // Commit 1 adiciona o arquivo; commit 2 o corrige. O tip sozinho conflita
    // modify/delete na integração (o arquivo não existe lá) — foi o b3633.
    await mkdir(join(workspace.path, 'docs'), { recursive: true })
    await writeFile(join(workspace.path, 'docs/relatorio.md'), 'v1\n')
    await execFileAsync('git', ['add', '-A'], { cwd: workspace.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'entrega'], { cwd: workspace.path })
    await writeFile(join(workspace.path, 'docs/relatorio.md'), 'v1\nv2\n')
    await execFileAsync('git', ['add', '-A'], { cwd: workspace.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'correcao do monitor'], { cwd: workspace.path })
    const context = {
      taskId: 'task-range', databaseTaskId: 1, subtaskId: 12, seq: 3, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
    }

    const result = await new GitVerificationIntegrator(preparer).verifyAndIntegrate(context)

    const integration = await preparer.prepareIntegration({ taskId: 'task-range', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    expect(await readFile(join(integration.path, 'docs/relatorio.md'), 'utf8')).toBe('v1\nv2\n')
    const { stdout: picks } = await execFileAsync('git', ['rev-list', '--count', `${workspace.baseCommit}..${result.integrationCommitSha}`], { cwd: repo })
    expect(Number(picks.trim())).toBe(2)
    // Redelivery é idempotente: nada é reaplicado.
    const retried = await new GitVerificationIntegrator(preparer).verifyAndIntegrate(context)
    expect(retried).toEqual(result)
  })

  it('pula cherry-pick vazio no meio da faixa em vez de bloquear (família b3615)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-empty-'))
    const repo = join(root, 'repo')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), 'base\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    const workspace = await preparer.prepare({ taskId: 'task-empty', subtaskId: 13, repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await mkdir(join(workspace.path, 'docs'), { recursive: true })
    await writeFile(join(workspace.path, 'docs/parcial.md'), 'parte1\n')
    await execFileAsync('git', ['add', '-A'], { cwd: workspace.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'entrega parte 1'], { cwd: workspace.path })
    const { stdout: tipA } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspace.path })
    await writeFile(join(workspace.path, 'docs/parcial.md'), 'parte1\nparte2\n')
    await execFileAsync('git', ['add', '-A'], { cwd: workspace.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'entrega parte 2'], { cwd: workspace.path })
    const context = {
      taskId: 'task-empty', databaseTaskId: 1, subtaskId: 13, seq: 4, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
    }

    // Integração já contém o primeiro commit aplicado por outro caminho: o pick
    // desse commit fica vazio no meio da faixa e deve ser pulado (b3615).
    const integration = await preparer.prepareIntegration({ taskId: 'task-empty', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await execFileAsync('git', ['cherry-pick', tipA.trim()], { cwd: integration.path })

    const result = await new GitVerificationIntegrator(preparer).verifyAndIntegrate(context)

    expect(await readFile(join(integration.path, 'docs/parcial.md'), 'utf8')).toBe('parte1\nparte2\n')
    expect(result.integrationCommitSha).toMatch(/^[a-f0-9]{40}$/)
  })

  it('reintegra a faixa quando a base registrada é um commit da própria entrega (reuso de worktree — b3649)', async () => {
    // Reproduz b3649: attempt 1 falha depois do primeiro commit; o prepare do
    // attempt 2 reusou o worktree e gravou o HEAD da própria entrega como
    // workspace_base_commit. A verificação não pode reduzir a faixa ao tip — o
    // tip sozinho conflita modify/delete porque os arquivos do commit anterior
    // nunca chegaram à integração.
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-reuse-'))
    const repo = join(root, 'repo')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), 'base\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    const workspace = await preparer.prepare({ taskId: 'task-reuse', subtaskId: 14, repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await mkdir(join(workspace.path, 'pkg'), { recursive: true })
    await writeFile(join(workspace.path, 'pkg/mod.ts'), 'export const mod = 1\n')
    await execFileAsync('git', ['add', '-A'], { cwd: workspace.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'entrega'], { cwd: workspace.path })
    const { stdout: midSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspace.path })
    await writeFile(join(workspace.path, 'pkg/mod.ts'), 'export const mod = 2\n')
    await execFileAsync('git', ['add', '-A'], { cwd: workspace.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'correcao pos-requeue'], { cwd: workspace.path })
    const context = {
      taskId: 'task-reuse', databaseTaskId: 1, subtaskId: 14, seq: 5, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: midSha.trim(),
    }

    const result = await new GitVerificationIntegrator(preparer).verifyAndIntegrate(context)

    const integration = await preparer.prepareIntegration({ taskId: 'task-reuse', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    expect(await readFile(join(integration.path, 'pkg/mod.ts'), 'utf8')).toBe('export const mod = 2\n')
    const { stdout: picks } = await execFileAsync('git', ['rev-list', '--count', `${workspace.baseCommit}..${result.integrationCommitSha}`], { cwd: repo })
    expect(Number(picks.trim())).toBe(2)
    // Redelivery continua idempotente mesmo com a base corrompida no registro.
    const retried = await new GitVerificationIntegrator(preparer).verifyAndIntegrate(context)
    expect(retried.integrationCommitSha).toBe(result.integrationCommitSha)
  })
  it('não reaplica commits de linhagem já absorvidos pela integração via merge (bloqueio 3691)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-b3691-'))
    const repo = join(root, 'repo')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'journal.json'), '{"entries":["a"]}\n')
    await writeFile(join(repo, 'Shared.ts'), 'export const v = 1\n')
    await execFileAsync('git', ['add', '-A'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'B0 base'], { cwd: repo })
    // Linhagem (feat): irmã de outra tarefa adiciona "b" ao journal e edita código compartilhado.
    await execFileAsync('git', ['checkout', '-b', 'feat-lineage'], { cwd: repo })
    await writeFile(join(repo, 'journal.json'), '{"entries":["a","b"]}\n')
    await writeFile(join(repo, 'Shared.ts'), 'export const v = 1\nexport const feat = true\n')
    await execFileAsync('git', ['commit', '-am', 'L1 linhagem (migration + código)'], { cwd: repo })
    await execFileAsync('git', ['checkout', 'base-desenvolvimento'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), 'base1\n')
    await execFileAsync('git', ['add', '-A'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'B1 base concorrente'], { cwd: repo })

    // A integração absorve a linhagem por merge e a resolução renumera a entrada
    // "b" para "b2" — é isso que faz o replay de L1 conflitar contra o próprio
    // conteúdo resolvido (equivalente ao journal 0123 da task-p2-1234 no b3691).
    const integration = await preparer.prepareIntegration({ taskId: 'task-esc', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await execFileAsync('git', ['merge', '--no-ff', '--no-edit', 'feat-lineage'], { cwd: integration.path })
    await writeFile(join(integration.path, 'journal.json'), '{"entries":["a","b2"]}\n')
    await execFileAsync('git', ['add', '-A'], { cwd: integration.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'M journal renumerado na resolução'], { cwd: integration.path })
    const { stdout: mergeSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })

    // Worktree do dev parte do tip da integração (como a1 no b3691); a base
    // registrada é o tip da branch base (ancestral da integração).
    const devPath = join(root, 'dev-a1')
    await execFileAsync('git', ['worktree', 'add', '-b', 'motor-v3-work/subtask-task-esc-1-a1', devPath, mergeSha.trim()], { cwd: repo })
    await writeFile(join(devPath, 'Escalation.ts'), 'export const gate = true\n')
    await execFileAsync('git', ['add', '-A'], { cwd: devPath })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'D1 entrega do dev'], { cwd: devPath })
    const { stdout: devBase } = await execFileAsync('git', ['rev-parse', 'base-desenvolvimento'], { cwd: repo })
    const context = {
      taskId: 'task-esc', databaseTaskId: 1, subtaskId: 1, seq: 1, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: devPath, workspaceBranch: 'motor-v3-work/subtask-task-esc-1-a1', workspaceBaseCommit: devBase.trim(),
    }

    const integrator = new GitVerificationIntegrator(preparer)
    const result = await integrator.verifyAndIntegrate(context)

    // A entrega entra sem conflito e o journal permanece resolvido ("b2", sem "b" replayed).
    expect(await readFile(join(integration.path, 'Escalation.ts'), 'utf8')).toBe('export const gate = true\n')
    expect(await readFile(join(integration.path, 'journal.json'), 'utf8')).toBe('{"entries":["a","b2"]}\n')
    // Exatamente um commit não-merge novo na integração (D1); L1 foi pulado pelo patch-equivalente.
    const { stdout: count } = await execFileAsync('git', ['rev-list', '--count', '--no-merges', `${mergeSha.trim()}..${result.integrationCommitSha}`], { cwd: repo })
    expect(Number(count.trim())).toBe(1)
    // Redelivery continua idempotente.
    const retried = await integrator.verifyAndIntegrate(context)
    expect(retried.integrationCommitSha).toBe(result.integrationCommitSha)
  })

  it('não reescreve linhagem já promovida à base quando a integração está desatualizada (bloqueio 3692)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-b3692-'))
    const repo = join(root, 'repo')
    const originRepo = join(root, 'origin.git')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', originRepo])
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'journal.json'), '{"entries":["a"]}\n')
    await writeFile(join(repo, 'Shared.ts'), 'export const v = 1\n')
    await execFileAsync('git', ['add', '-A'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'B0 base'], { cwd: repo })
    const { stdout: b0Sha } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo })
    await execFileAsync('git', ['remote', 'add', 'origin', originRepo], { cwd: repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: repo })

    // A integração nasce em B0 e recebe o patch de uma irmã (S1) — o estado
    // "desatualizada + picks de outras tarefas" do b3692. S1 toca Shared.ts
    // (arquivo distinto do journal promovido): com o pré-merge da base
    // (task-p2-1245) a divergência textual no MESMO arquivo seria bloqueio
    // acionável, e este teste quer provar exatamente o contrário — que a
    // linhagem promovida NÃO entra no replay quando o encontro é limpo.
    const integration = await preparer.prepareIntegration({ taskId: 'task-stale', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(integration.path, 'Shared.ts'), 'export const v = 1 // irmã integrada\n')
    await execFileAsync('git', ['add', '-A'], { cwd: integration.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'S1 pick de outra tarefa'], { cwd: integration.path })
    const { stdout: integrationTip } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })

    // A base oficial avança com B1 tocando o journal (outra tarefa já
    // promovida); antes do pré-merge, `git cherry` contra a integração velha
    // marcava B1 como `+` e o replay reescrevia a linhagem.
    await writeFile(join(repo, 'journal.json'), '{"entries":["a","b"]}\n')
    await execFileAsync('git', ['commit', '-am', 'B1 promovido à base'], { cwd: repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: repo })

    // O dev parte de B0 (fork antigo), absorve a base por fast-forward e só
    // então entrega D1 — como a branch 1997-a1 sobre b4dffb4b.
    const devPath = join(root, 'dev-a1')
    await execFileAsync('git', ['worktree', 'add', '-b', 'motor-v3-work/subtask-task-stale-1-a1', devPath, b0Sha.trim()], { cwd: repo })
    await execFileAsync('git', ['merge', '--ff-only', 'origin/base-desenvolvimento'], { cwd: devPath })
    await writeFile(join(devPath, 'Dev.ts'), 'export const entrega = true\n')
    await execFileAsync('git', ['add', '-A'], { cwd: devPath })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'D1 entrega do dev'], { cwd: devPath })
    const { stdout: devBase } = await execFileAsync('git', ['rev-parse', 'origin/base-desenvolvimento'], { cwd: repo })
    const context = {
      taskId: 'task-stale', databaseTaskId: 1, subtaskId: 1, seq: 1, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: devPath, workspaceBranch: 'motor-v3-work/subtask-task-stale-1-a1', workspaceBaseCommit: devBase.trim(),
    }

    const integrator = new GitVerificationIntegrator(preparer)
    const result = await integrator.verifyAndIntegrate(context)

    // Só a entrega do dev entra no replay. O pré-merge (task-p2-1245) trouxe a
    // base promovida (B1) para a integração ANTES da avaliação: o journal é o
    // conteúdo promovido, o patch de S1 permanece, e B1 jamais é reescrito como
    // cherry-pick — chega só pelo merge oficial.
    expect(await readFile(join(integration.path, 'Dev.ts'), 'utf8')).toBe('export const entrega = true\n')
    expect(await readFile(join(integration.path, 'journal.json'), 'utf8')).toBe('{"entries":["a","b"]}\n')
    expect(await readFile(join(integration.path, 'Shared.ts'), 'utf8')).toBe('export const v = 1 // irmã integrada\n')
    const { stdout: count } = await execFileAsync('git', ['rev-list', '--count', '--no-merges', `${integrationTip.trim()}..${result.integrationCommitSha}`, '--not', 'origin/base-desenvolvimento'], { cwd: repo })
    expect(Number(count.trim())).toBe(1)
    // A integração passou a conter a base promovida como ancestral.
    await execFileAsync('git', ['merge-base', '--is-ancestor', 'origin/base-desenvolvimento', result.integrationCommitSha], { cwd: repo })
    // Redelivery continua idempotente.
    const retried = await integrator.verifyAndIntegrate(context)
    expect(retried.integrationCommitSha).toBe(result.integrationCommitSha)
  })

  it('pré-merge traz origin/<base> promovido após o boot para a integração antes do replay (task-p2-1245)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-premerge-'))
    const repo = join(root, 'repo')
    const originRepo = join(root, 'origin.git')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', originRepo])
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await mkdir(join(repo, 'migrations/meta'), { recursive: true })
    await writeFile(join(repo, 'migrations/meta/_journal.json'), '{"entries":["a"]}\n')
    await writeFile(join(repo, 'App.ts'), 'BASE\n')
    await execFileAsync('git', ['add', '-A'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'B0 base'], { cwd: repo })
    await execFileAsync('git', ['remote', 'add', 'origin', originRepo], { cwd: repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: repo })

    // Boot: integração e worktree nascem em B0; a base só avança depois.
    await preparer.prepareIntegration({ taskId: 'task-premerge', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    const workspace = await preparer.prepare({ taskId: 'task-premerge', subtaskId: 21, repoPath: repo, baseBranch: 'base-desenvolvimento' })

    // Outra tarefa promove B1 à base (journal quente + arquivo novo) depois do
    // boot: na verificação a integração está obsoleta em relação a origin/<base>.
    await execFileAsync('git', ['checkout', '-b', 'promotor', 'base-desenvolvimento'], { cwd: repo })
    await writeFile(join(repo, 'migrations/meta/_journal.json'), '{"entries":["a","b"]}\n')
    await writeFile(join(repo, 'PROMOTED.ts'), 'export const promovido = true\n')
    await execFileAsync('git', ['add', '-A'], { cwd: repo })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'B1 promovido após o boot'], { cwd: repo })
    await execFileAsync('git', ['push', 'origin', 'HEAD:base-desenvolvimento'], { cwd: repo })
    await execFileAsync('git', ['checkout', 'base-desenvolvimento'], { cwd: repo })

    // O dev entrega em B0 (não vê B1); o patch toca App.ts, não o journal.
    await writeFile(join(workspace.path, 'App.ts'), 'FEATURE\n')
    const context = {
      taskId: 'task-premerge', databaseTaskId: 1, subtaskId: 21, seq: 1, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
    }

    const integrator = new GitVerificationIntegrator(preparer)
    const result = await integrator.verifyAndIntegrate(context)

    // O pré-merge trouxe a base promovida (fast-forward B0→B1) e o cherry-pick
    // da entrega aplicou SOBRE a integração que já contém a base — journal
    // íntegro (conteúdo promovido), arquivo promovido presente, entrega viva.
    const integration = await preparer.prepareIntegration({ taskId: 'task-premerge', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    expect(await readFile(join(integration.path, 'PROMOTED.ts'), 'utf8')).toBe('export const promovido = true\n')
    expect(await readFile(join(integration.path, 'App.ts'), 'utf8')).toBe('FEATURE\n')
    expect(await readFile(join(integration.path, 'migrations/meta/_journal.json'), 'utf8')).toBe('{"entries":["a","b"]}\n')
    // A base promovida é ancestral da integração resultante...
    await execFileAsync('git', ['merge-base', '--is-ancestor', 'origin/base-desenvolvimento', result.integrationCommitSha], { cwd: repo })
    // ...e o único commit não-merge além da base é o patch da entrega (B1 não
    // foi reescrito como replay).
    const { stdout: count } = await execFileAsync('git', ['rev-list', '--count', '--no-merges', `origin/base-desenvolvimento..${result.integrationCommitSha}`], { cwd: repo })
    expect(Number(count.trim())).toBe(1)
    // Redelivery continua idempotente (pré-merge vira no-op: base já contida).
    const retried = await integrator.verifyAndIntegrate(context)
    expect(retried).toEqual(result)
  })

  it('conflito do pré-merge vira IntegrationBaseSyncConflictError com merge abortado, sem queimar a entrega (task-p2-1245)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'motor-v3-integrator-premerge-conflict-'))
    const repo = join(root, 'repo')
    const originRepo = join(root, 'origin.git')
    const preparer = new GitWorktreePreparer(join(root, 'worktrees'))
    await execFileAsync('git', ['init', '--bare', '-b', 'base-desenvolvimento', originRepo])
    await execFileAsync('git', ['init', '-b', 'base-desenvolvimento', repo])
    await execFileAsync('git', ['config', 'user.email', 'motor@example.test'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Motor Test'], { cwd: repo })
    await writeFile(join(repo, 'journal.json'), '{"entries":["a"]}\n')
    await writeFile(join(repo, 'App.ts'), 'BASE\n')
    await execFileAsync('git', ['add', '-A'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'B0 base'], { cwd: repo })
    await execFileAsync('git', ['remote', 'add', 'origin', originRepo], { cwd: repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: repo })

    // A integração tem um pick próprio (S1) que reescreve a MESMA linha do
    // journal que a base promovida (B1) reescreve: o pré-merge conflita.
    const integration = await preparer.prepareIntegration({ taskId: 'task-premerge-x', repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(integration.path, 'journal.json'), '{"entries":["a","s"]}\n')
    await execFileAsync('git', ['add', '-A'], { cwd: integration.path })
    await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'S1 pick divergente'], { cwd: integration.path })
    const { stdout: integrationTip } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })

    await writeFile(join(repo, 'journal.json'), '{"entries":["a","b"]}\n')
    await execFileAsync('git', ['commit', '-am', 'B1 promovido à base'], { cwd: repo })
    await execFileAsync('git', ['push', 'origin', 'base-desenvolvimento'], { cwd: repo })

    const workspace = await preparer.prepare({ taskId: 'task-premerge-x', subtaskId: 22, repoPath: repo, baseBranch: 'base-desenvolvimento' })
    await writeFile(join(workspace.path, 'App.ts'), 'FEATURE\n')
    const context = {
      taskId: 'task-premerge-x', databaseTaskId: 1, subtaskId: 22, seq: 1, taskTitle: 'T', taskDescription: '', title: 'S', scope: '', acceptanceCriteria: [], deliverables: [],
      projectSlug: 'p', repoPath: repo, baseBranch: 'base-desenvolvimento', buildCommand: 'true', testCommand: 'true',
      agentId: 'a', workspacePath: workspace.path, workspaceBranch: workspace.branch, workspaceBaseCommit: workspace.baseCommit,
    }

    await expect(new GitVerificationIntegrator(preparer).verifyAndIntegrate(context))
      .rejects.toBeInstanceOf(IntegrationBaseSyncConflictError)

    // Bloqueio acionável, nunca retry cego: merge abortado, integração intacta
    // no tip anterior, sem marcador de operação pendente.
    const { stdout: headAfter } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integration.path })
    expect(headAfter.trim()).toBe(integrationTip.trim())
    const { stdout: integrationStatus } = await execFileAsync('git', ['status', '--porcelain'], { cwd: integration.path })
    expect(integrationStatus.trim()).toBe('')
    await expect(execFileAsync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: integration.path })).rejects.toThrow()
    // A entrega do dev não é perdida: o commit técnico aconteceu antes do
    // pré-merge e permanece no worktree autorizado.
    const { stdout: devStatus } = await execFileAsync('git', ['status', '--porcelain'], { cwd: workspace.path })
    expect(devStatus.trim()).toBe('')
    const { stdout: devHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspace.path })
    expect(devHead.trim()).not.toBe(workspace.baseCommit)
  })
})
// @vitest-environment node
