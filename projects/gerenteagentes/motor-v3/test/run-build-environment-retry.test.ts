// @vitest-environment node
// ---------------------------------------------------------------------------
// Regressão do bloqueio 5489 / subtarefa 2760 (tarefa fix-nocode-worktree-env-5489):
// a primitiva run_build deve detectar falha com assinatura AMBIENTAL sobre
// message+stdout+stderr (helper único hasEnvironmentFailureSignature), preparar
// o worktree sob demanda via context.prepareEnvironment e re-tentar UMA vez o
// comando que falhou. Persistindo, retorna success:false com marcador
// estruturado (data.environmentFailure) + recomendação específica. SEM
// prepareEnvironment (contextos legados/urgente) o comportamento é o histórico.
// Espelha a estrutura de test/worktree-guard.test.ts (diretórios reais).
// ---------------------------------------------------------------------------
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runBuild } from '../src/primitives/git.js'
import { hasEnvironmentFailureSignature } from '../src/shared/failureSignature.js'
import type { PrimitiveContext } from '../src/primitives/types.js'

describe('run_build — falha ambiental: preparo sob demanda + re-tentativa única (bloqueio 5489)', () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  async function scenario() {
    const base = await mkdtemp(resolve(tmpdir(), 'env5489-base-'))
    const worktree = await mkdtemp(resolve(tmpdir(), 'env5489-wt-'))
    roots.push(base, worktree)
    await mkdir(join(base, '.git'), { recursive: true })
    const context = {
      taskId: 'task-env-5489',
      executionId: 'exec-env-5489',
      generation: 1,
      projectSlug: 'gerenteagentes',
      repoPath: base,
      worktreePath: worktree,
      branchName: 'motor-v3-work/subtask-env-5489-a1',
      agentId: 'test-agent',
      db: null,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as PrimitiveContext
    return { base, worktree, context }
  }

  /** Comando que falha com assinatura ambiental enquanto o marcador não existe; registra cada execução. */
  function gatedCommand(tag: string): string {
    return `node -e "const fs=require('fs');fs.appendFileSync('runs.log','${tag}');if(!fs.existsSync('deps-ok')){console.error('Cannot find package vitest');process.exit(1)}"`
  }

  async function runs(worktree: string): Promise<string> {
    return readFile(join(worktree, 'runs.log'), 'utf8').catch(() => '')
  }

  it('build falha com assinatura ambiental: prepara UMA vez e re-tenta UMA vez → sucesso', async () => {
    const { worktree, context } = await scenario()
    const prepareEnvironment = vi.fn(async () => { await writeFile(join(worktree, 'deps-ok'), '1') })
    context.prepareEnvironment = prepareEnvironment

    const result = await runBuild.handler!(context, { buildCommand: gatedCommand('b'), testCommand: 'node -e "process.exit(0)"' })

    expect(result.success).toBe(true)
    expect(prepareEnvironment).toHaveBeenCalledTimes(1)
    expect(await runs(worktree)).toBe('bb') // exatamente 2 execuções do build
  })

  it('falha ambiental PERSISTENTE após preparo: marcador estruturado + recomendação, no máx. 1 re-tentativa', async () => {
    const { worktree, context } = await scenario()
    const prepareEnvironment = vi.fn(async () => { /* preparo não resolve a causa */ })
    context.prepareEnvironment = prepareEnvironment

    const result = await runBuild.handler!(context, { buildCommand: gatedCommand('b'), testCommand: 'node -e "process.exit(0)"' })

    expect(result.success).toBe(false)
    expect(result.data?.environmentFailure).toBe(true)
    expect(result.data?.stage).toBe('build')
    expect(result.data?.preparedOnDemand).toBe(true)
    expect(result.message).toContain('Recomendação')
    expect(prepareEnvironment).toHaveBeenCalledTimes(1)
    expect(await runs(worktree)).toBe('bb') // nunca mais de UMA re-tentativa
  })

  it('teste (não o build) falha com assinatura ambiental: mesmo tratamento, stage=test', async () => {
    const { worktree, context } = await scenario()
    const prepareEnvironment = vi.fn(async () => { /* persistente */ })
    context.prepareEnvironment = prepareEnvironment

    const result = await runBuild.handler!(context, { buildCommand: 'node -e "process.exit(0)"', testCommand: gatedCommand('t') })

    expect(result.success).toBe(false)
    expect(result.data?.environmentFailure).toBe(true)
    expect(result.data?.stage).toBe('test')
    expect(prepareEnvironment).toHaveBeenCalledTimes(1)
    expect(await runs(worktree)).toBe('tt')
  })

  it('assinatura apenas no STDOUT (message genérica) também é detectada', async () => {
    const { worktree, context } = await scenario()
    const prepareEnvironment = vi.fn(async () => { await writeFile(join(worktree, 'deps-ok'), '1') })
    context.prepareEnvironment = prepareEnvironment
    // stderr vazio; a assinatura vive só no stdout — error.message não a contém.
    const buildCommand = `node -e "const fs=require('fs');fs.appendFileSync('runs.log','b');if(!fs.existsSync('deps-ok')){console.log('Cannot find package vitest');process.exit(1)}"`

    const result = await runBuild.handler!(context, { buildCommand, testCommand: 'node -e "process.exit(0)"' })

    expect(result.success).toBe(true)
    expect(prepareEnvironment).toHaveBeenCalledTimes(1)
    expect(await runs(worktree)).toBe('bb')
  })

  it('falha SEM assinatura ambiental: preparo NÃO é chamado, erro histórico preservado', async () => {
    const { context } = await scenario()
    const prepareEnvironment = vi.fn(async () => undefined)
    context.prepareEnvironment = prepareEnvironment

    const result = await runBuild.handler!(context, {
      buildCommand: 'node -e "console.error(\'erro de compilacao: tipo incompativel\');process.exit(1)"',
      testCommand: 'node -e "process.exit(0)"',
    })

    expect(result.success).toBe(false)
    expect(prepareEnvironment).not.toHaveBeenCalled()
    expect(result.data?.environmentFailure).toBeUndefined()
    expect(result.error).toContain('Build/testes falharam (build)')
  })

  it('SEM prepareEnvironment (legado/urgente): assinatura ambiental NÃO muda o comportamento histórico', async () => {
    const { context } = await scenario()
    // context.prepareEnvironment ausente de propósito

    const result = await runBuild.handler!(context, { buildCommand: gatedCommand('b'), testCommand: 'node -e "process.exit(0)"' })

    expect(result.success).toBe(false)
    expect(result.data?.environmentFailure).toBeUndefined()
    expect(result.error).toContain('Build/testes falharam (build)')
    expect(result.message ?? '').not.toContain('Recomendação')
  })

  it('preparo sob demanda que FALHA: falha original classificada como ambiental com nota do preparador', async () => {
    const { context } = await scenario()
    context.prepareEnvironment = vi.fn(async () => { throw new Error('npm ci indisponível') })

    const result = await runBuild.handler!(context, { buildCommand: gatedCommand('b'), testCommand: 'node -e "process.exit(0)"' })

    expect(result.success).toBe(false)
    expect(result.data?.environmentFailure).toBe(true)
    expect(result.error).toContain('npm ci indisponível')
  })

  it('helper único: hasEnvironmentFailureSignature cobre a regex histórica do consumer', () => {
    expect(hasEnvironmentFailureSignature("Cannot find package '@nestjs/common'")).toBe(true)
    expect(hasEnvironmentFailureSignature('Cannot find module x/y')).toBe(true)
    expect(hasEnvironmentFailureSignature('Failed to resolve import "z"')).toBe(true)
    expect(hasEnvironmentFailureSignature('sh: vitest: command not found')).toBe(true)
    expect(hasEnvironmentFailureSignature('ENOENT: no such file or directory')).toBe(true)
    expect(hasEnvironmentFailureSignature('npm error code E401')).toBe(true)
    expect(hasEnvironmentFailureSignature('erro de compilacao: tipo incompativel')).toBe(false)
    expect(hasEnvironmentFailureSignature(null)).toBe(false)
    expect(hasEnvironmentFailureSignature(undefined)).toBe(false)
  })
})
