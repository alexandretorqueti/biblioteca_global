// @vitest-environment node
// ---------------------------------------------------------------------------
// T8 — reviewWiring: callback de revisão consumido pelo WorkerLauncher.
// Runner 100% stubado; pool fake para flags por ponto; git diff injetável.
// Cobre os critérios de aceite da subtarefa 2:
// aprovado→verdict+confidence/warnings; reprovado→reasons/guidance;
// unavailable→error; exceção do runner→unavailable sem throw;
// reprovado + MOTOR_REVIEW_REJECTION_ENABLED desligada→unavailable com
// warning 'rejeicao_desativada' e persistRound recebendo o outcome REAL;
// materialKind diff/relatorio; args de persistRound; falha de git diff.
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import {
  collectGitDiffMaterial,
  createReviewWiringCallback,
  mapOutcomeToReviewResult,
  REVIEW_DEFAULT_CRITERION,
  REVIEW_DIFF_MAX_CHARS,
  REVIEW_REJECTION_DISABLED_ERROR,
  REVIEW_REJECTION_DISABLED_WARNING,
  type ReviewRunnerPort,
} from '../src/review/reviewWiring.js'
import type { ReviewRoundOutcome } from '../src/review/SubtaskReviewRunner.js'
import type { PrimitiveContext } from '../src/primitives/types.js'
import type { AnalystReviewRequest } from '../src/worker-launcher/WorkerLauncher.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const context: PrimitiveContext & { acceptanceCriteria?: readonly string[]; analystAgentId?: string | null } = {
  taskId: 'task-t8-1213',
  databaseTaskId: 1213,
  projectId: 1,
  subtaskId: 1952,
  executionId: 'exec-t8-1',
  generation: 2,
  projectSlug: 'biblioteca-global',
  repoPath: '/repo',
  worktreePath: '/worktree',
  branchName: 'motor-v3/task-t8-1213/sub-1952/a1',
  agentId: 'dev-agent',
  db: {},
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  acceptanceCriteria: ['Critério A', 'Critério B'],
  analystAgentId: 'analyst-agent',
}

const diffRequest: AnalystReviewRequest = {
  round: 1,
  devResponse: 'Implementei e validei ::DONE::',
  hasChanges: true,
  materialKind: 'diff',
}

const relatorioRequest: AnalystReviewRequest = {
  round: 1,
  devResponse: 'npx vitest run: 34 passed — validação executada ::DONE:: ::NO_CHANGES::',
  hasChanges: false,
  materialKind: 'relatorio',
  noChangesDeclared: true,
}

function makeOutcome(params: {
  verdict?: 'aprovado' | 'reprovado' | 'unavailable'
  confidence?: number
  summary?: string
  reasons?: string[]
  guidance?: string
  warnings?: string[]
  error?: string
} = {}): ReviewRoundOutcome {
  const verdict = params.verdict ?? 'aprovado'
  const parsed = verdict === 'unavailable'
    ? null
    : {
        verdict,
        confidence: params.confidence ?? 85,
        summary: params.summary ?? `Resumo da rodada (${verdict}).`,
        reasons: params.reasons ?? [],
        guidance: params.guidance ?? '',
        criteria: [],
        raw: 'raw',
        confidenceJustification: '',
      }
  return {
    resolution: {
      effective_verdict: verdict,
      effective_confidence: params.confidence ?? 85,
      opinions: [],
      divergent: false,
      warnings: params.warnings ?? [],
      second_opinion: null,
    },
    firstOpinion: {
      available: verdict !== 'unavailable',
      verdict,
      confidence: parsed?.confidence ?? null,
      model: verdict === 'unavailable' ? null : 'modelo-a',
      parsed,
      attemptsMade: verdict === 'unavailable' ? 3 : 1,
      modelsTried: ['modelo-a', 'modelo-b', 'modelo-c'],
      ...(params.error ? { error: params.error } : {}),
    },
    secondOpinion: null,
    runnerWarnings: [],
    warnings: params.warnings ?? [],
    remindersSent: 0,
  }
}

interface RunnerStub extends ReviewRunnerPort {
  runReviewRound: ReturnType<typeof vi.fn>
  persistRound: ReturnType<typeof vi.fn>
}

function makeRunner(outcome: ReviewRoundOutcome | Error): RunnerStub {
  const runReviewRound = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome
    return outcome
  })
  const persistRound = vi.fn(async () => ({ closeReason: 'review_approved', sessionStatus: 'completed', rowsInserted: 1, sessionKeys: [], events: [] }))
  return { runReviewRound, persistRound }
}

function makeFlagDb(rejectionEnabled: boolean | Error): { query: ReturnType<typeof vi.fn> } {
  const query = vi.fn(async () => {
    if (rejectionEnabled instanceof Error) throw rejectionEnabled
    return [[{ valor: rejectionEnabled ? '1' : '0' }], []]
  })
  return { query: query as unknown as ReturnType<typeof vi.fn> }
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe('createReviewWiringCallback — mapeamento de veredito', () => {
  it('aprovado → verdict aprovado com confidenceEffective e warnings mapeados', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado', confidence: 78, warnings: ['segunda_opinião_pulada'] }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff --git a/x b/x\n+x', filesChanged: ['x'] }),
    })

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('aprovado')
    expect(result.confidenceEffective).toBe(78)
    expect(result.warnings).toEqual(['segunda_opinião_pulada'])
    expect(runner.runReviewRound).toHaveBeenCalledOnce()
  })

  it('reprovado → reprovado com reasons e guidance', async () => {
    const runner = makeRunner(makeOutcome({
      verdict: 'reprovado',
      confidence: 55,
      reasons: ['Critério B não coberto', 'Citação fantasma em src/a.ts:10'],
      guidance: 'Corrigir a cobertura do critério B',
    }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('reprovado')
    expect(result.reasons).toEqual(['Critério B não coberto', 'Citação fantasma em src/a.ts:10'])
    expect(result.guidance).toEqual(['Corrigir a cobertura do critério B'])
    expect(result.confidenceEffective).toBe(55)
  })

  it('unavailable (cadeia esgotada) → unavailable com error', async () => {
    const runner = makeRunner(makeOutcome({
      verdict: 'unavailable',
      error: 'Cadeia ANALYST vazia ou integralmente em cooldown',
    }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('unavailable')
    expect(result.error).toContain('cooldown')
    // persistRound rodou com o outcome REAL (unavailable) — auditoria íntegra.
    expect(runner.persistRound).toHaveBeenCalledOnce()
    expect(runner.persistRound.mock.calls[0]![1].resolution.effective_verdict).toBe('unavailable')
  })

  it('exceção do runner → unavailable sem propagar throw (D2)', async () => {
    const runner = makeRunner(new Error('Console fora do ar'))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    await expect(callback(diffRequest, context)).resolves.toEqual({
      verdict: 'unavailable',
      error: 'Console fora do ar',
    })
    expect(runner.persistRound).not.toHaveBeenCalled()
  })
})

describe('createReviewWiringCallback — flag por ponto MOTOR_REVIEW_REJECTION_ENABLED', () => {
  it('reprovado + flag desligada → unavailable com warning rejeicao_desativada; persistRound recebe o outcome REAL (reprovado)', async () => {
    const realOutcome = makeOutcome({ verdict: 'reprovado', confidence: 40, reasons: ['R1'] })
    const runner = makeRunner(realOutcome)
    const flagDb = makeFlagDb(false)
    const callback = createReviewWiringCallback({
      runner,
      pool: flagDb as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: ['a.ts'] }),
    })

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('unavailable')
    expect(result.error).toBe(REVIEW_REJECTION_DISABLED_ERROR)
    expect(result.warnings).toContain(REVIEW_REJECTION_DISABLED_WARNING)
    // A tabela guarda o veredito REAL já persistido (rollback sem deploy).
    expect(runner.persistRound).toHaveBeenCalledOnce()
    const persistedInput = runner.persistRound.mock.calls[0]![0]
    const persistedOutcome = runner.persistRound.mock.calls[0]![1]
    expect(persistedOutcome.resolution.effective_verdict).toBe('reprovado')
    expect(persistedOutcome.resolution.effective_confidence).toBe(40)
    // Flag resolvida pela chave canônica do catálogo (§6).
    expect(flagDb.query.mock.calls.some(call => String(call[0]).includes('motor_configuracoes') && call[1]?.includes('MOTOR_REVIEW_REJECTION_ENABLED'))).toBe(true)
    // Persistência usa o runner com o input REAL.
    expect(persistedInput.subtaskId).toBe(1952)
    expect(persistedInput.round).toBe(1)
  })

  it('reprovado + flag habilitada → reprovado permanece para o launcher', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'reprovado', reasons: ['R1'] }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)
    expect(result.verdict).toBe('reprovado')
  })

  it('erro de leitura da flag → treated as desligada (H1–H5: ausente/erro = false)', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'reprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(new Error('MySQL indisponível')) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)
    expect(result.verdict).toBe('unavailable')
    expect(result.warnings).toContain(REVIEW_REJECTION_DISABLED_WARNING)
  })

  it('aprovado com flag desligada não é afetado (flag só vale para rejeição)', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(false) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)
    expect(result.verdict).toBe('aprovado')
  })
})

describe('createReviewWiringCallback — material e prompt', () => {
  it("materialKind='diff' usa diff unificado do worktree (git diff --no-color)", async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const gitDiff = vi.fn(async () => ({ material: 'diff --git a/src/a.ts b/src/a.ts\n+linha', filesChanged: ['src/a.ts'] }))
    const callback = createReviewWiringCallback({ runner, pool: makeFlagDb(true) as never, gitDiff })

    await callback(diffRequest, context)

    expect(gitDiff).toHaveBeenCalledWith('/worktree')
    const input = runner.runReviewRound.mock.calls[0]![0]
    expect(input.material).toContain('diff --git')
    expect(input.materialKind).toBe('diff')
  })

  it("materialKind='relatorio' usa devResponse (D3 — sem diff, sem git)", async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const gitDiff = vi.fn(async () => ({ material: 'NÃO DEVE SER USADO', filesChanged: [] }))
    const callback = createReviewWiringCallback({ runner, pool: makeFlagDb(true) as never, gitDiff })

    await callback(relatorioRequest, context)

    expect(gitDiff).not.toHaveBeenCalled()
    const input = runner.runReviewRound.mock.calls[0]![0]
    expect(input.material).toBe(relatorioRequest.devResponse)
    expect(input.materialKind).toBe('relatorio')
  })

  it('prompt monta com critérios de aceite e sem PONTOS_DE_INCERTEZA (T12)', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    await callback(diffRequest, context)

    const input = runner.runReviewRound.mock.calls[0]![0]
    expect(input.prompt).toContain('Critério A')
    expect(input.prompt).toContain('Critério B')
    expect(input.pontosDeIncerteza).toBeUndefined()
    expect(input.criterios).toEqual(['Critério A', 'Critério B'])
  })

  it('critérios ausentes no execution → fallback canônico', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    await callback(diffRequest, { ...context, acceptanceCriteria: undefined })

    const input = runner.runReviewRound.mock.calls[0]![0]
    expect(input.criterios).toEqual([REVIEW_DEFAULT_CRITERION])
    expect(input.prompt).toContain(REVIEW_DEFAULT_CRITERION)
  })

  it('agentId do runner = analista da tarefa (não o agente DEV)', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    await callback(diffRequest, context)

    const input = runner.runReviewRound.mock.calls[0]![0]
    expect(input.agentId).toBe('analyst-agent')
    expect(input.projectSlug).toBe('biblioteca-global')
  })
})

describe('createReviewWiringCallback — persistRound (contexto §5)', () => {
  it('recebe executionId/taskId/generation/filesChanged/devJustification corretos', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: ['src/a.ts', 'src/b.ts'] }),
    })

    const requestWithJustification: AnalystReviewRequest = {
      ...diffRequest,
      round: 2,
      devJustification: 'Mantive o diff: justificativa técnica no relatório.',
    }
    await callback(requestWithJustification, context)

    expect(runner.persistRound).toHaveBeenCalledOnce()
    const record = runner.persistRound.mock.calls[0]![2]
    expect(record.executionId).toBe('exec-t8-1')
    expect(record.taskId).toBe('task-t8-1213')
    expect(record.generation).toBe(2)
    expect(record.filesChanged).toEqual(['src/a.ts', 'src/b.ts'])
    expect(record.devJustification).toBe('Mantive o diff: justificativa técnica no relatório.')
    // runReviewRound recebeu a MESMA rodada do request.
    expect(runner.runReviewRound.mock.calls[0]![0].round).toBe(2)
  })

  it('devJustification null quando o request não traz', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    await callback(diffRequest, context)
    const record = runner.persistRound.mock.calls[0]![2]
    expect(record.devJustification).toBeNull()
  })

  it('falha do persistRound não propaga (veredito já persistido no runner real; eco no logger)', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    runner.persistRound.mockRejectedValue(new Error('deadlock'))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)
    expect(result.verdict).toBe('aprovado')
    expect(context.logger?.warn).toHaveBeenCalled()
  })
})

describe('createReviewWiringCallback — falha de git diff (D2)', () => {
  it('falha do git diff → unavailable registrado; sem runReviewRound; subtarefa não bloqueada', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: '', filesChanged: [], error: 'git: not a repository' }),
    })

    const result = await callback(diffRequest, context)

    expect(result.verdict).toBe('unavailable')
    expect(result.error).toContain('git: not a repository')
    expect(runner.runReviewRound).not.toHaveBeenCalled()
  })

  it('diff vazio → unavailable sem chamar o runner', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: '', filesChanged: [] }),
    })

    const result = await callback(diffRequest, context)
    expect(result.verdict).toBe('unavailable')
    expect(runner.runReviewRound).not.toHaveBeenCalled()
  })

  it('subtaskId inválido → unavailable defensivo', async () => {
    const runner = makeRunner(makeOutcome({ verdict: 'aprovado' }))
    const callback = createReviewWiringCallback({
      runner,
      pool: makeFlagDb(true) as never,
      gitDiff: async () => ({ material: 'diff', filesChanged: [] }),
    })

    const result = await callback(diffRequest, { ...context, subtaskId: undefined })
    expect(result.verdict).toBe('unavailable')
  })
})

describe('collectGitDiffMaterial — exec real (git no tmp)', () => {
  it('diff truncado respeita cap e name-only é best-effort', async () => {
    // exec fake que simula saída gigante + name-only.
    const bigDiff = 'x'.repeat(REVIEW_DIFF_MAX_CHARS + 1000)
    const exec = vi.fn(async (_cmd: string, args: readonly string[]) => {
      if (args[1] === '--name-only') return { stdout: 'a.ts\nb.ts\n', stderr: '' }
      return { stdout: bigDiff, stderr: '' }
    })
    const result = await collectGitDiffMaterial('/worktree', { exec: exec as never, maxChars: 1000 })
    expect(result.error).toBeUndefined()
    expect(result.material.length).toBeLessThanOrEqual(1000 + '\n[diff truncado em 1000 caracteres]'.length)
    expect(result.material).toContain('[diff truncado em 1000 caracteres]')
    expect(result.filesChanged).toEqual(['a.ts', 'b.ts'])
    expect(exec.mock.calls[0]).toEqual(['git', ['diff', '--no-color'], expect.objectContaining({ cwd: '/worktree' })])
  })

  it('erro do git → error estruturado, nunca throw', async () => {
    const exec = vi.fn(async () => { throw new Error('spawn git ENOENT') })
    const result = await collectGitDiffMaterial('/worktree', { exec: exec as never })
    expect(result.material).toBe('')
    expect(result.filesChanged).toEqual([])
    expect(result.error).toContain('spawn git ENOENT')
  })
})

describe('mapOutcomeToReviewResult — mapeamento puro', () => {
  it('unavailable sem error explícito → mensagem canônica de cadeia esgotada', () => {
    const result = mapOutcomeToReviewResult(makeOutcome({ verdict: 'unavailable' }))
    expect(result.verdict).toBe('unavailable')
    expect(result.error).toBeTruthy()
  })

  it('aprovado sem summary → summary omitido (sem string vazia)', () => {
    const outcome = makeOutcome({ verdict: 'aprovado' })
    outcome.firstOpinion.parsed!.summary = ''
    const result = mapOutcomeToReviewResult(outcome)
    expect(result.summary).toBeUndefined()
  })
})
