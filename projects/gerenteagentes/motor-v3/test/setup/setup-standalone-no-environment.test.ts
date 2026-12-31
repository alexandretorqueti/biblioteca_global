// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  SETUP_STANDALONE_EVIDENCE_ORIGIN,
  resolveSetupProjectDir,
  setupSmokeTestWaived,
  validateProjectSetupEvidence,
  validateSetupCompletion,
} from '../../src/setup/ProjectSetupGate.js'
import {
  isValidSetupEvidenceCandidate,
  reconcileSetupCompletion,
} from '../../src/setup/SetupCompletionConsumer.js'
import type { TaskEventSink } from '../../src/coordinator/TaskEventRecorder.js'

/**
 * task-p2-1429 (subtarefa 1) — gate de setup para projetos STANDALONE sem
 * ambiente da biblioteca.
 *
 * Contexto: projetos criados manualmente fora do monorepo (ex.: painel) nunca
 * passam pelo fluxo de setup da ISA e não têm ambiente blue-green para
 * smoke-testar. Com project_layout='standalone' + deploy_kind='manual', o gate
 * dispensa o smoke_test (mantido obrigatório para standalone COM deploy próprio
 * e para todo monorepo), promove a evidência com checklist standalone válido,
 * injeta origem='setup_standalone_sem_ambiente' na evidência aprovada e, quando
 * o repo_path não resolve no container, produz a mensagem canônica com
 * 'bind ausente no compose' + referência a INFRA.md.
 */

const SLUG = 'painel'
const EXTERNAL_ID = `setup-${SLUG}`
const DB_TASK_ID = 1500

const smokeEvidence = {
  url: 'http://localhost:3000/api/demo/', method: 'GET', status: 200,
  response_body: '{}', timestamp: '2026-12-30T00:00:00.000Z',
}

const standaloneChecklist = { repoInspected: true, analystContext: true, commitPush: true }

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'setup-standalone-'))
  tempDirs.push(dir)
  return dir
}

/** Repo standalone temporário com ou sem docs/CONTEXTO-ANALISTA.md na raiz. */
async function makeStandaloneRepo(withArtifact: boolean): Promise<string> {
  const repoRoot = await makeTempDir()
  await mkdir(join(repoRoot, 'docs'), { recursive: true })
  if (withArtifact) {
    await writeFile(join(repoRoot, 'docs', 'CONTEXTO-ANALISTA.md'), '# Contexto do Analista\n')
  }
  return repoRoot
}

interface FakePoolState {
  projectStatus: string
  repoPath: string | null
  projectLayout: 'monorepo' | 'standalone' | null
  deployKind: string | null
  resultados: Array<string | null>
}

function createFakePool(state: FakePoolState) {
  const updates: Array<{ sql: string; params: unknown[] }> = []
  const taskEvents: TaskEventSink = { record: vi.fn(async () => {}) }
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM projetos_captados WHERE slug')) {
        return [[{ id: 19, setup_status: state.projectStatus }], []]
      }
      if (sql.includes('LEFT JOIN projeto_motor_config') && sql.includes('FROM tarefas t')) {
        return [[{
          id: DB_TASK_ID, external_id: EXTERNAL_ID, repo_path: state.repoPath,
          project_layout: state.projectLayout, deploy_kind: state.deployKind,
        }], []]
      }
      if (sql.includes('FROM subtarefas s')) {
        return [state.resultados.map(resultado => ({ resultado })), []]
      }
      if (sql.includes("SET setup_status='verified'")) {
        updates.push({ sql, params })
        state.projectStatus = 'verified'
        return [{ affectedRows: 1 }, []]
      }
      if (sql.includes("SET setup_status='failed'")) {
        updates.push({ sql, params })
        state.projectStatus = 'failed'
        return [{ affectedRows: 1 }, []]
      }
      return [[], []]
    }),
  }
  return { pool: pool as never, updates, taskEvents }
}

describe('setupSmokeTestWaived', () => {
  it('dispensa smoke apenas para standalone com deploy_kind=manual', () => {
    expect(setupSmokeTestWaived('standalone', 'manual')).toBe(true)
    expect(setupSmokeTestWaived('standalone', 'script')).toBe(false)
    expect(setupSmokeTestWaived('standalone', 'blue-green-api')).toBe(false)
    expect(setupSmokeTestWaived('standalone', null)).toBe(false)
    expect(setupSmokeTestWaived('standalone', undefined)).toBe(false)
    expect(setupSmokeTestWaived('monorepo', 'manual')).toBe(false)
    expect(setupSmokeTestWaived('monorepo', null)).toBe(false)
  })
})

describe('validateProjectSetupEvidence — smoke opcional para standalone sem ambiente', () => {
  it('standalone + deploy_kind=manual: aceita evidência com checklist válido e SEM smoke_test', () => {
    const result = validateProjectSetupEvidence(
      { checklist: standaloneChecklist },
      'standalone',
      'manual',
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.evidence.origem).toBe(SETUP_STANDALONE_EVIDENCE_ORIGIN)
    }
  })

  it('preserva origem já registrada na evidência (não sobrescreve)', () => {
    const result = validateProjectSetupEvidence(
      { checklist: standaloneChecklist, origem: 'procedencia_do_dev' },
      'standalone',
      'manual',
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.evidence.origem).toBe('procedencia_do_dev')
  })

  it('standalone + deploy_kind=manual: smoke presente continua validado no formato', () => {
    const result = validateProjectSetupEvidence(
      { checklist: standaloneChecklist, smoke_test: { ...smokeEvidence, status: 500 } },
      'standalone',
      'manual',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reasons).toContain('smoke_test.status não é 2xx')
  })

  it('standalone COM deploy próprio (script): smoke continua obrigatório', () => {
    const result = validateProjectSetupEvidence({ checklist: standaloneChecklist }, 'standalone', 'script')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reasons).toContain('evidência smoke_test ausente')
  })

  it('monorepo: smoke continua obrigatório mesmo com deploy_kind=manual (default inalterado)', () => {
    expect(validateProjectSetupEvidence(
      { checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true } },
      'monorepo',
      'manual',
    ).ok).toBe(false)
    // chamada sem deployKind (assinatura legada) — comportamento byte-a-byte
    expect(validateProjectSetupEvidence(
      { checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true } },
    ).ok).toBe(false)
  })
})

describe('validateSetupCompletion — fluxo standalone sem ambiente', () => {
  it('standalone/manual: artefato presente + checklist sem smoke → ok=true preservando origem', async () => {
    const repoRoot = await makeStandaloneRepo(true)
    const result = await validateSetupCompletion({
      evidence: { checklist: standaloneChecklist },
      projectDir: repoRoot,
      layout: 'standalone',
      deployKind: 'manual',
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.evidence.origem).toBe(SETUP_STANDALONE_EVIDENCE_ORIGIN)
      expect(result.evidence.checklist).toEqual(standaloneChecklist)
    }
  })

  it('standalone/manual: artefato ausente → ok=false com razão explícita', async () => {
    const repoRoot = await makeStandaloneRepo(false)
    const result = await validateSetupCompletion({
      evidence: { checklist: standaloneChecklist },
      projectDir: repoRoot,
      layout: 'standalone',
      deployKind: 'manual',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reasons).toContain('artefato obrigatório ausente: docs/CONTEXTO-ANALISTA.md')
  })

  it('monorepo sem smoke → continua failed (não regride)', async () => {
    const repoRoot = await makeStandaloneRepo(true)
    const result = await validateSetupCompletion({
      evidence: { checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true } },
      projectDir: repoRoot,
      layout: 'monorepo',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reasons).toContain('evidência smoke_test ausente')
  })
})

describe('resolveSetupProjectDir — bind ausente no compose', () => {
  it('repo_path inacessível no container → mensagem canônica com bind ausente + INFRA.md', async () => {
    const missing = join(await makeTempDir(), 'repo-que-nao-existe')
    await expect(resolveSetupProjectDir(missing, SLUG, 'standalone')).rejects.toThrow(
      /repositório inacessível no container do Motor.*bind ausente no compose.*INFRA\.md/,
    )
  })

  it('repo_path ausente → erro de repo_path (inalterado)', async () => {
    await expect(resolveSetupProjectDir(null, SLUG, 'standalone')).rejects.toThrow(/repo_path do projeto ausente/)
  })
})

describe('isValidSetupEvidenceCandidate — promoção de candidato standalone', () => {
  it('smoke válido sempre promove (independente de waiver)', () => {
    expect(isValidSetupEvidenceCandidate({ smoke_test: smokeEvidence }, { smokeTestWaived: false })).toBe(true)
  })

  it('sem waiver: evidência sem smoke NÃO é promovida (monorepo-preservado)', () => {
    expect(isValidSetupEvidenceCandidate({ checklist: standaloneChecklist }, { smokeTestWaived: false })).toBe(false)
  })

  it('com waiver: checklist standalone completo promove; incompleto não', () => {
    expect(isValidSetupEvidenceCandidate({ checklist: standaloneChecklist }, { smokeTestWaived: true })).toBe(true)
    expect(isValidSetupEvidenceCandidate(
      { checklist: { ...standaloneChecklist, commitPush: false } },
      { smokeTestWaived: true },
    )).toBe(false)
    expect(isValidSetupEvidenceCandidate({ notas: 'sem nada relevante' }, { smokeTestWaived: true })).toBe(false)
  })
})

describe('reconcileSetupCompletion — integração standalone sem ambiente', () => {
  it('standalone/manual com artefato: promove evidência sem smoke → verified com origem na setup_evidence', async () => {
    const repoRoot = await makeStandaloneRepo(true)
    const prosa = `Setup standalone concluído. Gates: build ok, unit ok. ${JSON.stringify({
      checklist: standaloneChecklist,
      gates: { build_command: 'exit 0', unit_test_command: 'exit 0' },
    })} ::DONE::`
    const state: FakePoolState = {
      projectStatus: 'queued', repoPath: repoRoot, projectLayout: 'standalone',
      deployKind: 'manual', resultados: [prosa],
    }
    const { pool, updates, taskEvents } = createFakePool(state)
    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_standalone', taskEvents })
    expect(result).toEqual({ outcome: 'verified', slug: SLUG })
    const verified = updates.find(u => u.sql.includes("SET setup_status='verified'"))
    expect(verified).toBeTruthy()
    const evidence = JSON.parse(String(verified!.params[0]))
    expect(evidence.origem).toBe(SETUP_STANDALONE_EVIDENCE_ORIGIN)
    expect(evidence.checklist).toEqual(standaloneChecklist)
    expect(evidence.reconciled_by).toBe('test_standalone')
  })

  it('standalone/manual sem artefato: failed com razão clara (artefato obrigatório)', async () => {
    const repoRoot = await makeStandaloneRepo(false)
    const state: FakePoolState = {
      projectStatus: 'queued', repoPath: repoRoot, projectLayout: 'standalone',
      deployKind: 'manual', resultados: [JSON.stringify({ checklist: standaloneChecklist })],
    }
    const { pool, updates } = createFakePool(state)
    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_standalone' })
    expect(result.outcome).toBe('failed')
    if (result.outcome === 'failed') {
      expect(result.reasons).toContain('artefato obrigatório ausente: docs/CONTEXTO-ANALISTA.md')
    }
    const failed = updates.find(u => u.sql.includes("SET setup_status='failed'"))
    expect(String(failed!.params[0])).toContain('artefato obrigatório ausente: docs/CONTEXTO-ANALISTA.md')
  })

  it('standalone com deploy próprio (script) sem smoke: continua failed exigindo smoke', async () => {
    const repoRoot = await makeStandaloneRepo(true)
    const state: FakePoolState = {
      projectStatus: 'queued', repoPath: repoRoot, projectLayout: 'standalone',
      deployKind: 'script', resultados: [JSON.stringify({ checklist: standaloneChecklist })],
    }
    const { pool } = createFakePool(state)
    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_standalone' })
    expect(result.outcome).toBe('failed')
    if (result.outcome === 'failed') {
      // sem waiver o candidato sem smoke não é promovido → evidência ausente
      expect(result.reasons).toContain('evidência de setup ausente')
      expect(result.reasons.some(r => r.includes('evidência smoke_test JSON válida'))).toBe(true)
    }
  })

  it('repo_path inacessível: failed com bind ausente no compose + INFRA.md', async () => {
    const missing = join(await makeTempDir(), 'repo-inexistente')
    const state: FakePoolState = {
      projectStatus: 'queued', repoPath: missing, projectLayout: 'standalone',
      deployKind: 'manual', resultados: [JSON.stringify({ checklist: standaloneChecklist })],
    }
    const { pool, updates } = createFakePool(state)
    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_standalone' })
    expect(result.outcome).toBe('failed')
    const failed = updates.find(u => u.sql.includes("SET setup_status='failed'"))
    expect(String(failed!.params[0])).toContain('bind ausente no compose')
    expect(String(failed!.params[0])).toContain('INFRA.md')
  })
})
