import { describe, expect, it, vi } from 'vitest'
import {
  POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL,
  decidePostDeployCommitSessionAction,
  findPostDeploySessionsByCommit,
  type PostDeployCommitSessionCandidate,
  type PostDeployVerificationStatus,
} from '../src/shared/postDeployCommitSessionLookup.js'
import type { PostDeploySessionProbeStatus } from '../src/shared/postDeploySessionProbe.js'

function makeCandidate(
  overrides: Partial<PostDeployCommitSessionCandidate> = {},
): PostDeployCommitSessionCandidate {
  return {
    batchId: 'batch-prev-1',
    expectedCommit: 'abc123def456',
    sessionKey: 'agent:programador-senior:analysis-monitor-prev-1',
    agentId: 'programador-senior',
    status: 'consistent',
    hasVerdict: true,
    updatedAt: '2027-01-01T08:00:00Z',
    ...overrides,
  }
}

describe('postDeployCommitSessionLookup', () => {
  describe('POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL', () => {
    it('usa colunas explícitas (sem SELECT *), faz join com deploy_batches e exclui o batch corrente', () => {
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).not.toMatch(/SELECT\s+\*/i)
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).toContain('FROM motor_postdeploy_verifications pv')
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).toContain('INNER JOIN deploy_batches db ON db.batch_id = pv.batch_id')
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).toContain('WHERE db.expected_commit = ?')
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).toContain('AND pv.batch_id <> ?')
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).toContain(
        "COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, ''))",
      )
      // Guarda canônica (subtarefa 4/R3, teste (c.3)): nunca adotar candidato em
      // claim em andamento (intent-lease viva) — quem decide a corrida é o CAS.
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).toContain(
        '(pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW())',
      )
      expect(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL).toContain('ORDER BY pv.updated_at DESC, pv.batch_id DESC')
    })
  })

  describe('findPostDeploySessionsByCommit', () => {
    it('retorna candidatos normalizados derivando agentId da sessionKey (R4)', async () => {
      const query = vi.fn().mockResolvedValueOnce([
        [
          {
            batch_id: 'batch-prev-2',
            expected_commit: 'abc123',
            session_key: 'agent:monitor-real:postdeploy-2',
            status: 'inconclusive',
            has_verdict: 1,
            updated_at: '2027-01-01T08:10:00Z',
          },
          {
            batch_id: 'batch-prev-1',
            expected_commit: 'abc123',
            session_key: 'legacy-key-sem-prefixo',
            status: 'consistent',
            has_verdict: 0,
            updated_at: '2027-01-01T08:00:00Z',
          },
        ],
        [],
      ])

      const result = await findPostDeploySessionsByCommit({
        pool: { query },
        expectedCommit: 'abc123',
        excludeBatchId: 'batch-current',
        fallbackAgentId: 'biblioteca-global',
      })

      expect(query).toHaveBeenCalledWith(POST_DEPLOY_COMMIT_SESSION_LOOKUP_SQL, [
        'abc123',
        'batch-current',
      ])
      expect(result).toEqual([
        {
          batchId: 'batch-prev-2',
          expectedCommit: 'abc123',
          sessionKey: 'agent:monitor-real:postdeploy-2',
          agentId: 'monitor-real',
          status: 'inconclusive',
          hasVerdict: true,
          updatedAt: '2027-01-01T08:10:00Z',
        },
        {
          batchId: 'batch-prev-1',
          expectedCommit: 'abc123',
          sessionKey: 'legacy-key-sem-prefixo',
          agentId: 'biblioteca-global',
          status: 'consistent',
          hasVerdict: false,
          updatedAt: '2027-01-01T08:00:00Z',
        },
      ])
    })

    it('retorna lista vazia sem consultar o banco quando expectedCommit é vazio', async () => {
      const query = vi.fn()
      const result = await findPostDeploySessionsByCommit({
        pool: { query },
        expectedCommit: '   ',
        excludeBatchId: 'batch-current',
      })
      expect(result).toEqual([])
      expect(query).not.toHaveBeenCalled()
    })
  })

  describe('decidePostDeployCommitSessionAction — matriz completa', () => {
    const rowStatuses: PostDeployVerificationStatus[] = [
      'pending',
      'running',
      'consistent',
      'incongruent',
      'inconclusive',
      'failed',
    ]

    it('sem candidato sempre cria nova sessão sem fallbackToCreateNew', () => {
      const probeStatuses: Array<PostDeploySessionProbeStatus | null> = [
        'alive',
        'done',
        'dead',
        'unknown',
        null,
      ]
      for (const probeStatus of probeStatuses) {
        const decision = decidePostDeployCommitSessionAction({
          candidate: null,
          probeStatus,
        })
        expect(decision.action).toBe('create_new')
        expect(decision.audit.fallbackToCreateNew).toBe(false)
        expect(decision.candidate).toBeNull()
      }
    })

    it.each(rowStatuses)('alive × %s → attach_and_wait', (status) => {
      const decision = decidePostDeployCommitSessionAction({
        candidate: makeCandidate({ status }),
        probeStatus: 'alive',
      })
      expect(decision.action).toBe('attach_and_wait')
      expect(decision.audit.fallbackToCreateNew).toBe(false)
      expect(decision.audit.probeStatus).toBe('alive')
      expect(decision.audit.previousStatus).toBe(status)
    })

    it.each(rowStatuses)('done × %s → ação esperada conforme inconclusive', (status) => {
      const decision = decidePostDeployCommitSessionAction({
        candidate: makeCandidate({ status }),
        probeStatus: 'done',
      })
      if (status === 'inconclusive') {
        expect(decision.action).toBe('send_retry_analysis_message')
      } else {
        expect(decision.action).toBe('send_redo_verdict_message')
      }
      expect(decision.audit.fallbackToCreateNew).toBe(false)
      expect(decision.audit.probeStatus).toBe('done')
      expect(decision.audit.previousStatus).toBe(status)
    })

    it.each(rowStatuses)('dead (404) × %s → create_new (nunca mensagem)', (status) => {
      const decision = decidePostDeployCommitSessionAction({
        candidate: makeCandidate({ status }),
        probeStatus: 'dead',
      })
      expect(decision.action).toBe('create_new')
      expect(decision.audit.fallbackToCreateNew).toBe(true)
      expect(decision.audit.probeStatus).toBe('dead')
      expect(decision.audit.previousStatus).toBe(status)
    })

    it.each(rowStatuses)('unknown × %s → create_new (nunca mensagem)', (status) => {
      const decision = decidePostDeployCommitSessionAction({
        candidate: makeCandidate({ status }),
        probeStatus: 'unknown',
      })
      expect(decision.action).toBe('create_new')
      expect(decision.audit.fallbackToCreateNew).toBe(true)
      expect(decision.audit.probeStatus).toBe('unknown')
      expect(decision.audit.previousStatus).toBe(status)
    })
  })
})
