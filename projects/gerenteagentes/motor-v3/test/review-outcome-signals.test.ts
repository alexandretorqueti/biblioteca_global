// @vitest-environment node
/**
 * T10/V7 — testes dos 5 sinais de outcome pós-merge (`src/review/outcomeSignals.ts`).
 * Suíte PURA: sem banco, sem Console, sem Rabbit, sem git — todo fato entra por
 * parâmetro (mesmo contrato dos módulos T2–T5 de review).
 */
import { describe, expect, it } from 'vitest'
// task reversao-formalizada-tarefas-deployadas-1 (subtarefa 2375/3):
// `detectRegisteredReversal` adicionado aos imports do módulo puro abaixo.
import {
  DEPLOY_ROLLBACK_WINDOW_HOURS_DEFAULT,
  OUTCOME_EVIDENCE_MAX_BYTES,
  REWORK_WINDOW_DAYS_DEFAULT,
  detectDeployFailure,
  detectGateRegression,
  detectGitRevert,
  detectRegisteredReversal,
  detectLaterBlocker,
  detectReworkTask,
  evaluateOutcomeSignals,
  normalizeChangedPath,
  renderOutcomeEvidence,
  type DeployRollbackCandidate,
  type GateRegressionJob,
  type ReviewSignalFacts,
  type SignalEvidence,
} from '../src/review/outcomeSignals.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const MERGED_AT = new Date('2026-11-25T12:00:00Z')
const daysAfter = (days: number, base: Date = MERGED_AT) =>
  new Date(base.getTime() + days * 24 * 60 * 60 * 1000)
const hoursAfter = (hours: number, base: Date = MERGED_AT) =>
  new Date(base.getTime() + hours * 60 * 60 * 1000)

function gateJob(overrides: Partial<GateRegressionJob> = {}): GateRegressionJob {
  return {
    id: 501,
    subtarefaSeq: 3,
    phase: 'post_dev',
    status: 'completed',
    createdAt: daysAfter(1),
    resultJson: {
      status: 'failed',
      phase: 'post_dev',
      comparisonStatus: 'regression',
      newFailures: [{ sourceFile: 'motor-v3/src/review/verdictParser.ts' }],
    },
    subsequentFilesChanged: ['src/outro/arquivo.ts'],
    ...overrides,
  }
}

const REVIEWED_FILES = [
  'motor-v3/src/review/verdictParser.ts',
  'motor-v3/src/review/citationCheck.ts',
]

// ---------------------------------------------------------------------------
// Normalização de paths
// ---------------------------------------------------------------------------

describe('normalizeChangedPath', () => {
  it('faz trim e converte separadores para posix', () => {
    expect(normalizeChangedPath('  src\\review\\a.ts  ')).toBe('src/review/a.ts')
    expect(normalizeChangedPath('src//review/b.ts')).toBe('src//review/b.ts') // só trim/posix, sem limpeza extra
  })

  it('preserva caixa por default e aplica lowercase com caseInsensitive', () => {
    expect(normalizeChangedPath('src/Review/A.ts')).toBe('src/Review/A.ts')
    expect(normalizeChangedPath('src/Review/A.ts', { caseInsensitive: true })).toBe('src/review/a.ts')
  })
})

// ---------------------------------------------------------------------------
// Sinal 1 — regressão no gate
// ---------------------------------------------------------------------------

describe('detectGateRegression', () => {
  it('POSitivo: job post_dev de subtarefa seguinte falha em arquivo revisado e não tocado por ela', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob()],
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.gateJobIds).toEqual([501])
  })

  it('POSitivo: result_json vindo como string JSON (mysql2) é parseado', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob({ resultJson: JSON.stringify({ status: 'failed', newFailures: [{ sourceFile: REVIEWED_FILES[1] }] }) })],
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.gateJobIds).toEqual([501])
  })

  it('NEgativo: sourceFile foi tocado pela própria subtarefa seguinte (não é regressão da revisão)', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob({ subsequentFilesChanged: [' motor-v3/src/review/verdictParser.ts '] })],
    })
    expect(out.hit).toBe(false)
    expect(out.evidence).toEqual({})
  })

  it('NEgativo: job de subtarefa anterior/igual (seq <= revisada) não conta', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 3,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob()],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: job criado antes/do merged_at não conta (base ainda sem o merge)', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob({ createdAt: new Date(MERGED_AT.getTime() - 60_000) })],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: fase diferente de post_dev (baseline/pre_deploy) não conta', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob({ phase: 'baseline' }), gateJob({ id: 502, phase: 'pre_deploy' })],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: job sem falha (status passed / sem newFailures) não conta', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [
        gateJob({ resultJson: { status: 'passed', newFailures: [] } }),
        gateJob({ id: 503, resultJson: null, status: 'completed' }),
        gateJob({ id: 504, resultJson: '{json quebrado', status: 'completed' }),
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('job com status failed (infra) e result_json ausente não gera evidência sem sourceFile', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob({ status: 'failed', resultJson: null })],
    })
    expect(out.hit).toBe(false)
  })

  it('agrega múltiplos jobs com hit, ids ordenados e deduplicados', () => {
    const out = detectGateRegression({
      reviewedFilesChanged: REVIEWED_FILES,
      reviewedSubtaskSeq: 2,
      mergedAt: MERGED_AT,
      gateJobs: [gateJob({ id: 9 }), gateJob({ id: 3 }), gateJob({ id: 3 })],
    })
    expect(out.evidence.gateJobIds).toEqual([3, 9])
  })
})

// ---------------------------------------------------------------------------
// Sinal 2 — deploy falhou / rollback em até X h
// ---------------------------------------------------------------------------

describe('detectDeployFailure', () => {
  it('POSitivo: deploy_requests.status = failed', () => {
    const out = detectDeployFailure({
      deployRequestId: 77,
      deployStatus: 'failed',
      mergedAt: MERGED_AT,
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.deployIds).toEqual(['77'])
  })

  it('POSitivo: rollback (batch succeeded, ancestral) dentro da janela de X h', () => {
    const candidates: DeployRollbackCandidate[] = [
      { batchId: 'batch-rollback-1', status: 'succeeded', finishedAt: hoursAfter(5), integratedCommitAncestor: true },
    ]
    const out = detectDeployFailure({
      deployRequestId: 77,
      deployStatus: 'succeeded',
      deployFinishedAt: MERGED_AT,
      mergedAt: MERGED_AT,
      rollbackCandidates: candidates,
      rollbackWindowHours: 6,
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.deployIds).toEqual(['batch-rollback-1'])
  })

  it('NEgativo: rollback FORA da janela de X h não conta', () => {
    const out = detectDeployFailure({
      deployStatus: 'succeeded',
      deployFinishedAt: MERGED_AT,
      mergedAt: MERGED_AT,
      rollbackCandidates: [
        { batchId: 'batch-late', finishedAt: hoursAfter(30), integratedCommitAncestor: true },
      ],
      rollbackWindowHours: 24,
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: batch posterior sem ancestralidade do expected_commit não é reversão do deploy da tarefa', () => {
    const out = detectDeployFailure({
      deployStatus: 'succeeded',
      deployFinishedAt: MERGED_AT,
      mergedAt: MERGED_AT,
      rollbackCandidates: [
        { batchId: 'batch-unrelated', finishedAt: hoursAfter(2), integratedCommitAncestor: false },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: batch anterior ao deploy da tarefa não é reversão', () => {
    const out = detectDeployFailure({
      deployStatus: 'succeeded',
      deployFinishedAt: MERGED_AT,
      mergedAt: MERGED_AT,
      rollbackCandidates: [
        { batchId: 'batch-before', finishedAt: hoursAfter(-1), integratedCommitAncestor: true },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: batch de reversão que não concluiu (status != succeeded) não conta', () => {
    const out = detectDeployFailure({
      deployStatus: 'succeeded',
      deployFinishedAt: MERGED_AT,
      mergedAt: MERGED_AT,
      rollbackCandidates: [
        { batchId: 'batch-running', status: 'failed', finishedAt: hoursAfter(2), integratedCommitAncestor: true },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('usa merged_at como âncora quando deploy_finished_at é null e respeita a janela default de 24h', () => {
    const outDefault = detectDeployFailure({
      deployStatus: 'running',
      mergedAt: MERGED_AT,
      rollbackCandidates: [
        { batchId: 'b1', finishedAt: hoursAfter(DEPLOY_ROLLBACK_WINDOW_HOURS_DEFAULT - 1), integratedCommitAncestor: true },
      ],
    })
    expect(outDefault.hit).toBe(true)
    const outLate = detectDeployFailure({
      deployStatus: null,
      mergedAt: MERGED_AT,
      rollbackCandidates: [
        { batchId: 'b2', finishedAt: hoursAfter(DEPLOY_ROLLBACK_WINDOW_HOURS_DEFAULT + 1), integratedCommitAncestor: true },
      ],
    })
    expect(outLate.hit).toBe(false)
  })

  it('combina request falho + rollback em deployIds únicos e ordenados', () => {
    const out = detectDeployFailure({
      deployRequestId: 12,
      deployStatus: 'failed',
      deployFinishedAt: MERGED_AT,
      mergedAt: MERGED_AT,
      rollbackCandidates: [
        { batchId: 'aa-rollback', finishedAt: hoursAfter(3), integratedCommitAncestor: true },
      ],
    })
    expect(out.evidence.deployIds).toEqual(['12', 'aa-rollback'])
  })
})

// ---------------------------------------------------------------------------
// Sinal 3 — revert no git
// ---------------------------------------------------------------------------

describe('detectGitRevert', () => {
  it('POSitivo: commit Revert toca arquivo do files_changed', () => {
    const out = detectGitRevert({
      reviewedFilesChanged: REVIEWED_FILES,
      revertCommits: [
        { sha: 'abc123', subject: 'Revert "feat(review): parser"', files: ['motor-v3/src/review/citationCheck.ts'] },
      ],
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.revertCommits).toEqual(['abc123'])
  })

  it('NEgativo: commit Revert não toca nenhum arquivo do files_changed', () => {
    const out = detectGitRevert({
      reviewedFilesChanged: REVIEWED_FILES,
      revertCommits: [
        { sha: 'def456', subject: 'Revert "fix(outro)"', files: ['src/unrelated.ts', 'docs/README.md'] },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: subject que não começa com "Revert" mesmo tocando o diff não conta', () => {
    const out = detectGitRevert({
      reviewedFilesChanged: REVIEWED_FILES,
      revertCommits: [
        { sha: 'ghi789', subject: 'fix: undo parser change', files: [REVIEWED_FILES[0]] },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('normaliza paths dos dois lados (trim/posix) antes de comparar', () => {
    const out = detectGitRevert({
      reviewedFilesChanged: [' motor-v3\\src\\review\\verdictParser.ts '],
      revertCommits: [
        { sha: 'n1', subject: 'Revert x', files: ['motor-v3/src/review/verdictParser.ts'] },
      ],
    })
    expect(out.hit).toBe(true)
  })

  it('case-sensitive por default; caseInsensitive iguala caixa diferente', () => {
    const commits = [{ sha: 'c1', subject: 'Revert y', files: ['motor-v3/src/Review/VerdictParser.ts'] }]
    expect(detectGitRevert({ reviewedFilesChanged: REVIEWED_FILES.map(f => f), revertCommits: commits }).hit).toBe(false)
    const reviewedMixedCase = [
      'motor-v3/src/review/verdictparser.ts'.replace('verdictparser', 'VerdictParser'),
    ]
    const out = detectGitRevert({
      reviewedFilesChanged: reviewedMixedCase,
      revertCommits: commits,
      caseInsensitive: true,
    })
    expect(out.hit).toBe(true)
  })

  it('acumula múltiplos shas com hit, ordenados e deduplicados', () => {
    const out = detectGitRevert({
      reviewedFilesChanged: REVIEWED_FILES,
      revertCommits: [
        { sha: 'zz', subject: 'Revert a', files: [REVIEWED_FILES[0]] },
        { sha: 'aa', subject: 'Revert b', files: [REVIEWED_FILES[1]] },
        { sha: 'aa', subject: 'Revert c', files: [REVIEWED_FILES[1]] },
        { sha: 'mm', subject: 'Revert d', files: ['fora.ts'] },
      ],
    })
    expect(out.evidence.revertCommits).toEqual(['aa', 'zz'])
  })
})

// ---------------------------------------------------------------------------
// Sinal 4 — tarefa de retrabalho
// ---------------------------------------------------------------------------

describe('detectReworkTask', () => {
  it('POSitivo: interseção parcial de arquivos dentro da janela de N dias', () => {
    const out = detectReworkTask({
      reviewedFilesChanged: REVIEWED_FILES,
      mergedAt: MERGED_AT,
      candidateTasks: [
        { taskId: 1210, createdAt: daysAfter(3), filesChanged: ['src/novo.ts', REVIEWED_FILES[1]] },
      ],
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.reworkTaskIds).toEqual([1210])
  })

  it('NEgativo: interseção VAZIA (mesmo dentro da janela) não é retrabalho', () => {
    const out = detectReworkTask({
      reviewedFilesChanged: REVIEWED_FILES,
      mergedAt: MERGED_AT,
      candidateTasks: [
        { taskId: 1211, createdAt: daysAfter(1), filesChanged: ['src/totalmente/outro.ts'] },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: interseção presente mas FORA da janela de N dias (default 7)', () => {
    const out = detectReworkTask({
      reviewedFilesChanged: REVIEWED_FILES,
      mergedAt: MERGED_AT,
      candidateTasks: [
        { taskId: 1212, createdAt: daysAfter(REWORK_WINDOW_DAYS_DEFAULT + 1), filesChanged: REVIEWED_FILES },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('POSitivo: exatamente no limite de N dias conta; 1ms além não conta', () => {
    const boundary = new Date(MERGED_AT.getTime() + REWORK_WINDOW_DAYS_DEFAULT * 24 * 60 * 60 * 1000)
    const inside = detectReworkTask({
      reviewedFilesChanged: REVIEWED_FILES,
      mergedAt: MERGED_AT,
      candidateTasks: [{ taskId: 1, createdAt: boundary, filesChanged: [REVIEWED_FILES[0]] }],
    })
    const outside = detectReworkTask({
      reviewedFilesChanged: REVIEWED_FILES,
      mergedAt: MERGED_AT,
      candidateTasks: [{ taskId: 2, createdAt: new Date(boundary.getTime() + 1), filesChanged: [REVIEWED_FILES[0]] }],
    })
    expect(inside.hit).toBe(true)
    expect(outside.hit).toBe(false)
  })

  it('NEgativo: tarefa criada antes/do merge não é retrabalho posterior', () => {
    const out = detectReworkTask({
      reviewedFilesChanged: REVIEWED_FILES,
      mergedAt: MERGED_AT,
      candidateTasks: [
        { taskId: 5, createdAt: new Date(MERGED_AT.getTime() - 1000), filesChanged: REVIEWED_FILES },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('respeita N dias customizado e ordena taskIds', () => {
    const out = detectReworkTask({
      reviewedFilesChanged: REVIEWED_FILES,
      mergedAt: MERGED_AT,
      reworkWindowDays: 2,
      candidateTasks: [
        { taskId: 30, createdAt: daysAfter(1), filesChanged: [REVIEWED_FILES[0]] },
        { taskId: 20, createdAt: daysAfter(1.5), filesChanged: [REVIEWED_FILES[1]] },
        { taskId: 40, createdAt: daysAfter(3), filesChanged: [REVIEWED_FILES[0]] }, // fora de 2 dias
      ],
    })
    expect(out.evidence.reworkTaskIds).toEqual([20, 30])
  })
})

// ---------------------------------------------------------------------------
// Sinal 5 — blocker posterior ao verified
// ---------------------------------------------------------------------------

describe('detectLaterBlocker', () => {
  it('POSitivo: blocked_at posterior à base verified', () => {
    const out = detectLaterBlocker({
      baseVerifiedAt: MERGED_AT,
      blockers: [{ id: 900, blockedAt: hoursAfter(2), createdAt: hoursAfter(2) }],
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.blockerIds).toEqual([900])
  })

  it('POSitivo: blocked_at NULL cai no COALESCE para created_at posterior', () => {
    const out = detectLaterBlocker({
      baseVerifiedAt: MERGED_AT,
      blockers: [{ id: 901, blockedAt: null, createdAt: hoursAfter(1) }],
    })
    expect(out.hit).toBe(true)
    expect(out.evidence.blockerIds).toEqual([901])
  })

  it('NEgativo: blocker anterior ao verified (já considerado na revisão) não conta', () => {
    const out = detectLaterBlocker({
      baseVerifiedAt: MERGED_AT,
      blockers: [
        { id: 902, blockedAt: hoursAfter(-3), createdAt: hoursAfter(-3) },
        { id: 903, blockedAt: null, createdAt: hoursAfter(-1) },
      ],
    })
    expect(out.hit).toBe(false)
  })

  it('NEgativo: exatamente na base verified não é "posterior" (>)', () => {
    const out = detectLaterBlocker({
      baseVerifiedAt: MERGED_AT,
      blockers: [{ id: 904, blockedAt: new Date(MERGED_AT), createdAt: new Date(MERGED_AT) }],
    })
    expect(out.hit).toBe(false)
  })

  it('aceita datas como string ISO (colunas datetime do MySQL)', () => {
    const out = detectLaterBlocker({
      baseVerifiedAt: '2026-11-25 12:00:00',
      blockers: [{ id: 905, blockedAt: '2026-11-25T15:00:00Z', createdAt: '2026-11-25T15:00:00Z' }],
    })
    expect(out.hit).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Agregação + evidência serializada
// ---------------------------------------------------------------------------

function factsBase(overrides: Partial<ReviewSignalFacts> = {}): ReviewSignalFacts {
  return {
    reviewedFilesChanged: REVIEWED_FILES,
    reviewedSubtaskSeq: 2,
    mergedAt: MERGED_AT,
    baseVerifiedAt: MERGED_AT,
    ...overrides,
  }
}

describe('evaluateOutcomeSignals', () => {
  it('sem nenhum sinal → survived, evidence vazio', () => {
    const res = evaluateOutcomeSignals(factsBase())
    expect(res.outcome).toBe('survived')
    expect(res.regressedSignals).toEqual([])
    expect(res.evidence).toEqual({})
  })

  it('merge dos 5 sinais → regressed com evidências unidas por tipo', () => {
    const res = evaluateOutcomeSignals(
      factsBase({
        gateJobs: [gateJob()],
        deployStatus: 'failed',
        deployRequestId: 42,
        revertCommits: [{ sha: 'r1', subject: 'Revert "x"', files: [REVIEWED_FILES[0]] }],
        reworkCandidates: [{ taskId: 70, createdAt: daysAfter(2), filesChanged: [REVIEWED_FILES[1]] }],
        blockers: [{ id: 80, blockedAt: hoursAfter(4), createdAt: hoursAfter(4) }],
      }),
    )
    expect(res.outcome).toBe('regressed')
    expect(res.regressedSignals.sort()).toEqual(['blocker', 'deploy', 'gate', 'revert', 'rework'])
    expect(res.evidence).toEqual({
      gateJobIds: [501],
      deployIds: ['42'],
      revertCommits: ['r1'],
      reworkTaskIds: [70],
      blockerIds: [80],
    })
  })

  it('determinismo/idempotência: mesma entrada → mesma string de evidência', () => {
    const facts = factsBase({
      blockers: [{ id: 3, blockedAt: hoursAfter(1), createdAt: hoursAfter(1) }, { id: 1, blockedAt: hoursAfter(2), createdAt: hoursAfter(2) }],
      revertCommits: [
        { sha: 'bbb', subject: 'Revert 1', files: [REVIEWED_FILES[0]] },
        { sha: 'aaa', subject: 'Revert 2', files: [REVIEWED_FILES[1]] },
      ],
    })
    const a = renderOutcomeEvidence(evaluateOutcomeSignals(facts).evidence)
    const b = renderOutcomeEvidence(evaluateOutcomeSignals(facts).evidence)
    expect(a).toBe(b)
    expect(JSON.parse(a)).toEqual({ revertCommits: ['aaa', 'bbb'], blockerIds: [1, 3] })
  })

  it('renderOutcomeEvidence limita a 400 BYTES (varchar(400) do §5) sem nunca estourar', () => {
    const big: SignalEvidence = {
      revertCommits: Array.from({ length: 60 }, (_, i) => `commit-${'çãé😀'.repeat(3)}-${i}`),
      blockerIds: Array.from({ length: 60 }, (_, i) => i),
    }
    const rendered = renderOutcomeEvidence(big)
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(OUTCOME_EVIDENCE_MAX_BYTES)
    expect(rendered.length).toBeGreaterThan(0)
  })

  // task reversao-formalizada-tarefas-deployadas-1 (subtarefa 2375/3): sinal 6.
  it('sinal 6 — registro de reversão da tarefa OU da subtarefa casa; outro não', () => {
    const hitTarefa = detectRegisteredReversal({ reviewedSubtaskId: 200, candidates: [{ id: 9, subtarefaId: null }] })
    expect(hitTarefa.hit).toBe(true)
    expect(hitTarefa.evidence.reversalRecordIds).toEqual([9])

    const hitSubtask = detectRegisteredReversal({ reviewedSubtaskId: 200, candidates: [{ id: 11, subtarefaId: 200 }] })
    expect(hitSubtask.hit).toBe(true)

    const missOutra = detectRegisteredReversal({ reviewedSubtaskId: 200, candidates: [{ id: 12, subtarefaId: 201 }] })
    expect(missOutra.hit).toBe(false)

    // Ordenação determinística dos ids quando há múltiplos registros casados.
    const multi = detectRegisteredReversal({
      reviewedSubtaskId: 5,
      candidates: [
        { id: 30, subtarefaId: null },
        { id: 7, subtarefaId: 5 },
        { id: 18, subtarefaId: null },
        { id: 44, subtarefaId: 6 }, // não casa (outra subtarefa)
      ],
    })
    expect(multi.hit).toBe(true)
    expect(multi.evidence.reversalRecordIds).toEqual([7, 18, 30])

    // Via agregação (evaluateOutcomeSignals) o sinal entra em regressedSignals/evidence.
    const agg = evaluateOutcomeSignals(factsBase({ registeredReversals: [{ id: 90, subtarefaId: null }], reviewedSubtaskId: 2 }))
    expect(agg.outcome).toBe('regressed')
    expect(agg.regressedSignals).toContain('registered_reversal')
    expect(JSON.parse(renderOutcomeEvidence(agg.evidence))).toEqual({ reversalRecordIds: [90] })
  })

  it('evidência pequena não é truncada', () => {
    const small: SignalEvidence = { gateJobIds: [1, 2], deployIds: ['b1'] }
    expect(renderOutcomeEvidence(small)).toBe(JSON.stringify(small))
  })
})
