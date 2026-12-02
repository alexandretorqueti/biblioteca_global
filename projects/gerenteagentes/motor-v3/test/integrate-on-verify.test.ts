/**
 * Provas da integração-imediata-na-base (fase 1).
 *
 * B) Camada pura: leitura da flag (fail-safe) e selo de decisão do afterGate.
 * A) Camada real: mecânica de git sobre repositório temporário com remote
 *    bare — happy path, idempotência, conflito genérico e o cenário-regressão
 *    do incidente 1160/1161 (duas tarefas adicionando a MESMA entrada no
 *    journal de migrations: a colisão passa a ser detectada na verificação,
 *    com a base intacta, e não horas depois no compose do lote).
 */
import { execFile } from 'node:child_process'
import { mkdir, rm, writeFile, access } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  INTEGRATE_ON_VERIFY_FLAG,
  integrateCommitIntoBase,
  isIntegrateOnVerifyEnabled,
  shouldAttemptIntegration,
} from '../src/deploy/IntegrateOnVerify.js'

const exec = (args: string[], cwd: string) =>
  new Promise<{ stdout: string }>((resolve, reject) => {
    execFile('git', [
      '-c', 'user.name=Teste Motor', '-c', 'user.email=motor@teste.local', ...args,
    ], { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${stderr || error.message}`))
      else resolve({ stdout })
    })
  })

// O módulo executa `git commit` herdando a identidade do container (mesmo
// comportamento do `promote()` legado — autor atual da base: m <m@t.com>).
// No ambiente de teste não há user.name global configurado; injetamos via env
// exatamente como o container do motor faz.
process.env.GIT_AUTHOR_NAME ??= 'Motor Teste'
process.env.GIT_AUTHOR_EMAIL ??= 'motor@teste.local'
process.env.GIT_COMMITTER_NAME ??= 'Motor Teste'
process.env.GIT_COMMITTER_EMAIL ??= 'motor@teste.local'

describe('B1 — flag motor.integration.onVerified (fail-safe)', () => {
  const poolReturning = (rows: unknown[]) => ({
    async query() { return [rows, []] },
  })
  const poolTuple = (rows: unknown[]) => ({
    async query() { return [rows, []] as unknown },
  })

  it('sem linha na tabela → desligado', async () => {
    expect(await isIntegrateOnVerifyEnabled(poolReturning([]))).toBe(false)
  })
  it.each(['1', 'true', 1, true])('valor %j → ligado', async (valor) => {
    expect(await isIntegrateOnVerifyEnabled(poolReturning([{ chave: INTEGRATE_ON_VERIFY_FLAG, valor }]))).toBe(true)
  })
  it.each(['0', 'false', 0, false, null])('valor %j → desligado', async (valor) => {
    expect(await isIntegrateOnVerifyEnabled(poolTuple([{ chave: INTEGRATE_ON_VERIFY_FLAG, valor }]))).toBe(false)
  })
  it('erro de leitura → desligado (legado assume)', async () => {
    const pool = { async query() { throw new Error('mysql down') } }
    expect(await isIntegrateOnVerifyEnabled(pool)).toBe(false)
  })
})

describe('B2 — selo de decisão do afterGate', () => {
  it('só integra com flag ligada, gate passado e sem lote composto', () => {
    expect(shouldAttemptIntegration({ flagEnabled: true, gateStatus: 'passed', hasPendingBatch: false })).toBe(true)
    expect(shouldAttemptIntegration({ flagEnabled: false, gateStatus: 'passed', hasPendingBatch: false })).toBe(false)
    expect(shouldAttemptIntegration({ flagEnabled: true, gateStatus: 'failed', hasPendingBatch: false })).toBe(false)
    expect(shouldAttemptIntegration({ flagEnabled: true, gateStatus: 'passed', hasPendingBatch: true })).toBe(false)
  })
})

describe('A — mecânica de merge na base (git real, remote bare)', () => {
  let sandbox = ''
  let repo = ''
  let remote = ''

  const commitFile = async (cwd: string, fileName: string, content: string, message: string) => {
    await mkdir(join(cwd, 'migrations', 'meta'), { recursive: true }).catch(() => undefined)
    await writeFile(join(cwd, fileName), content)
    await exec(['add', '-A'], cwd)
    await exec(['commit', '-m', message], cwd)
  }

  beforeAll(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'integrar-ao-verificar-'))
    remote = join(sandbox, 'origin.git')
    await exec(['init', '--bare', '-b', 'main', remote], sandbox)
    repo = join(sandbox, 'work')
    await exec(['clone', remote, repo], sandbox)
    await writeFile(join(repo, 'README.md'), '# repo\n')
    await exec(['add', '-A'], repo)
    await exec(['commit', '-m', 'init'], repo)
    await exec(['push', 'origin', 'main'], repo)
  })

  afterAll(async () => {
    await rm(sandbox, { recursive: true, force: true })
  })

  const remoteMainSha = async () =>
    (await exec(['ls-remote', 'origin', 'refs/heads/main'], repo)).stdout.trim().split(/\s+/)[0]!

  // Espelha `syncBaseBranchWithOrigin` do DeployConsumer: adianta a base local
  // ao origin antes do merge (fetch + ff-only/update-ref conforme checkout).
  const syncLocalBase = async () => {
    await exec(['fetch', 'origin', 'main', '--quiet'], repo)
    const { stdout: head } = await exec(['symbolic-ref', '-q', '--short', 'HEAD'], repo).catch(() => ({ stdout: '' }))
    const { stdout: remoteSha } = await exec(['rev-parse', 'origin/main'], repo)
    if (head.trim() === 'main') {
      await exec(['merge', '--ff-only', remoteSha.trim()], repo).catch(() => undefined)
    } else {
      await exec(['update-ref', 'refs/heads/main', remoteSha.trim()], repo)
    }
  }

  it('A1 — integra branch de tarefa na base com merge --no-ff e push', async () => {
    await exec(['checkout', '-b', 'task-a'], repo)
    await commitFile(repo, 'feature-a.txt', 'feat A\n', 'feat A')
    await exec(['push', 'origin', 'task-a'], repo)
    const featureSha = (await exec(['rev-parse', 'HEAD'], repo)).stdout.trim()

    const outcome = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', integrationCommit: featureSha,
      worktreePath: join(sandbox, 'wt-a1'), remote: 'origin', syncBase: syncLocalBase,
    })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.alreadyContained).toBe(false)

    await exec(['fetch', 'origin', 'main', '--quiet'], repo)
    const pushed = (await exec(['ls-remote', 'origin', 'refs/heads/main'], repo)).stdout.trim().split(/\s+/)[0]
    expect(pushed).toBe(outcome.baseCommit)
    const parents = (await exec(['rev-list', '--parents', '-n', '1', pushed!], repo)).stdout.trim().split(/\s+/)
    expect(parents.length).toBe(3) // merge commit com dois pais
    const content = (await exec(['show', `${pushed}:feature-a.txt`], repo)).stdout
    expect(content.trim()).toBe('feat A')
  })

  it('A2 — idempotência: commit já ancestral não gera novo push', async () => {
    await syncLocalBase()
    const before = await remoteMainSha()
    const contained = (await exec(['rev-parse', `${before}^2`], repo)).stdout.trim()
    const outcome = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', integrationCommit: contained,
      worktreePath: join(sandbox, 'wt-a2'), remote: 'origin', syncBase: syncLocalBase,
    })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.alreadyContained).toBe(true)
    expect(outcome.baseCommit).toBe(before)
    expect(await remoteMainSha()).toBe(before)
  })

  it('A3 — conflito genérico: nada é empurrado e o desfecho é estruturado', async () => {
    await exec(['checkout', '-b', 'task-lado-base', 'main'], repo)
    await writeFile(join(repo, 'shared.txt'), 'linha da base\n')
    await exec(['add', '-A'], repo); await exec(['commit', '-m', 'base edita shared'], repo)
    await exec(['push', 'origin', 'HEAD:main'], repo)
    await exec(['checkout', '-b', 'task-conflito', 'HEAD^'], repo)
    await writeFile(join(repo, 'shared.txt'), 'linha da tarefa\n')
    await exec(['add', '-A'], repo); await exec(['commit', '-m', 'tarefa edita shared'], repo)
    const conflictSha = (await exec(['rev-parse', 'HEAD'], repo)).stdout.trim()
    const before = await remoteMainSha()

    const outcome = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', integrationCommit: conflictSha,
      worktreePath: join(sandbox, 'wt-a3'), remote: 'origin', syncBase: syncLocalBase,
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.isMergeConflict).toBe(true)
    if (outcome.ok || !outcome.isMergeConflict) return
    expect(outcome.conflicts).toContain('shared.txt')
    expect(outcome.baseCommit).toBeTruthy()
    expect(outcome.mergeBaseCommit).toBeTruthy()
    expect(await remoteMainSha()).toBe(before) // base intacta
  })

  it('A4 — regressão do incidente 1160/1161: journal com MESMO idx e conteúdos diferentes colide CEDO (não horas depois)', async () => {
    // Tarefa GF1 (já integrada): journal idx 112 = "0112_funcionalidades_gf1"
    await exec(['checkout', '-B', 'gf1', 'origin/main'], repo)
    await writeFile(join(repo, 'migrations', 'meta', '_journal.json'),
      JSON.stringify({ version: '5', entries: [{ idx: 112, tag: '0112_funcionalidades_gf1' }] }))
    await writeFile(join(repo, 'migrations', '0112_funcionalidades_gf1.sql'), 'CREATE TABLE funcionalidades (id INT);')
    await exec(['add', '-A'], repo); await exec(['commit', '-m', 'gf1: 0112 funcionalidades'], repo)
    const gf1Sha = (await exec(['rev-parse', 'HEAD'], repo)).stdout.trim()
    const ok1 = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', integrationCommit: gf1Sha,
      worktreePath: join(sandbox, 'wt-a4-1'), remote: 'origin', syncBase: syncLocalBase,
    })
    expect(ok1.ok).toBe(true)

    // Tarefa GF2 abriu workspace a partir da base ANTIGA (raiz do incidente):
    // duplicou idx 112 com tag diferente.
    await exec(['checkout', '-B', 'gf2', `${gf1Sha}^`], repo)
    await mkdir(join(repo, 'migrations', 'meta'), { recursive: true })
    await writeFile(join(repo, 'migrations', 'meta', '_journal.json'),
      JSON.stringify({ version: '5', entries: [{ idx: 112, tag: '0112_colaboradores_gf2' }] }))
    await writeFile(join(repo, 'migrations', '0112_colaboradores_gf2.sql'), 'CREATE TABLE colaboradores (id INT);')
    await exec(['add', '-A'], repo); await exec(['commit', '-m', 'gf2: 0112 colaboradores'], repo)
    const gf2Sha = (await exec(['rev-parse', 'HEAD'], repo)).stdout.trim()
    const before = await remoteMainSha()

    const outcome = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', integrationCommit: gf2Sha,
      worktreePath: join(sandbox, 'wt-a4-2'), remote: 'origin', syncBase: syncLocalBase,
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.isMergeConflict).toBe(true)
    if (outcome.ok || !outcome.isMergeConflict) return
    expect(outcome.conflicts).toContain('migrations/meta/_journal.json')
    expect(await remoteMainSha()).toBe(before) // base não foi corrompida
  })

  it('A5 — falha operacional (commit inválido / sem remote) não é conflito', async () => {
    const invalido = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', integrationCommit: 'not-a-sha',
      worktreePath: join(sandbox, 'wt-a5'), remote: 'origin',
    })
    expect(invalido.ok).toBe(false)
    expect(invalido.isMergeConflict).toBe(false)

    const semRemote = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', integrationCommit: 'abc1234567890',
      worktreePath: join(sandbox, 'wt-a5b'), remote: '',
    })
    expect(semRemote.ok).toBe(false)
    expect(semRemote.isMergeConflict).toBe(false)
  })

  // GF5 (subtarefa 2): branch-alvo opcional. Sem `targetBranch` os casos acima
  // permanecem inalterados; com alvo, o merge vai para a branch indicada e a
  // base nunca é tocada.
  const remoteBranchSha = async (branch: string) =>
    (await exec(['ls-remote', 'origin', `refs/heads/${branch}`], repo)).stdout.trim().split(/\s+/)[0]!

  it('A6 — targetBranch=feat/x: merge na feat, base intocada, aliases de saída consistentes', async () => {
    await exec(['checkout', '-B', 'feat/x', 'origin/main'], repo)
    await exec(['push', 'origin', 'feat/x'], repo)
    const baseBefore = await remoteBranchSha('main')

    await exec(['checkout', '-b', 'task-para-feat', 'feat/x'], repo)
    await commitFile(repo, 'destaque.txt', 'versao feat\n', 'feat: destaque v1')
    const featCommit = (await exec(['rev-parse', 'HEAD'], repo)).stdout.trim()

    const outcome = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', targetBranch: 'feat/x',
      integrationCommit: featCommit, worktreePath: join(sandbox, 'wt-a6'), remote: 'origin',
    })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.alreadyContained).toBe(false)
    // alias compatível: baseCommit === targetCommit
    expect(outcome.baseCommit).toBe(outcome.targetCommit)
    // o push foi para a feat, não para a base
    expect(await remoteBranchSha('feat/x')).toBe(outcome.targetCommit)
    expect(await remoteBranchSha('main')).toBe(baseBefore)
    // merge --no-ff no alvo: commit de merge com dois pais, conteúdo presente na feat
    const parents = (await exec(['rev-list', '--parents', '-n', '1', outcome.targetCommit], repo)).stdout.trim().split(/\s+/)
    expect(parents.length).toBe(3)
    const content = (await exec(['show', `${outcome.targetCommit}:destaque.txt`], repo)).stdout
    expect(content.trim()).toBe('versao feat')
  })

  it('A7 — conflito no alvo: isMergeConflict com targetBranch/baseCommit/mergeBaseCommit, worktree limpa, feat e base intactas', async () => {
    // Sincroniza o alvo local com o origin (mesma semântica do syncBase do fluxo real),
    // senão o merge partira de um feat/x obsoleto sem A6.
    await exec(['fetch', 'origin', 'feat/x', '--quiet'], repo)
    await exec(['update-ref', 'refs/heads/feat/x', (await exec(['rev-parse', 'origin/feat/x'], repo)).stdout.trim()], repo)
    const featBefore = await remoteBranchSha('feat/x')
    const baseBefore = await remoteBranchSha('main')

    // Tarefa concorrente parte da base, editando o MESMO arquivo (add/add vs feat).
    await exec(['checkout', '-B', 'task-conflito-feat', 'origin/main'], repo)
    await commitFile(repo, 'destaque.txt', 'versao concorrente\n', 'feat: destaque conflito')
    const conflictSha = (await exec(['rev-parse', 'HEAD'], repo)).stdout.trim()

    const wt = join(sandbox, 'wt-a7')
    const outcome = await integrateCommitIntoBase({
      repoPath: repo, baseBranch: 'main', targetBranch: 'feat/x',
      integrationCommit: conflictSha, worktreePath: wt, remote: 'origin',
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.isMergeConflict).toBe(true)
    if (outcome.ok || !outcome.isMergeConflict) return
    expect(outcome.conflicts).toContain('destaque.txt')
    expect(outcome.targetBranch).toBe('feat/x')
    expect(outcome.baseCommit).toBeTruthy()
    expect(outcome.targetCommit).toBe(outcome.baseCommit)
    expect(outcome.mergeBaseCommit).toBeTruthy()
    // merge --abort + cleanup: worktree não existe mais
    const wtExists = await access(wt).then(() => true, () => false)
    expect(wtExists).toBe(false)
    // nada foi empurrado: nem feat, nem base mudaram
    expect(await remoteBranchSha('feat/x')).toBe(featBefore)
    expect(await remoteBranchSha('main')).toBe(baseBefore)
  })
})
