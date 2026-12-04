// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { AnalysisOutcome } from '../../src/analysis/AnalystReply.js'
import { MySqlTaskCoordinatorRepository } from '../../src/coordinator/index.js'

/**
 * setup-hardening (revisão de código 2026-12-03, incidente marketingglobal) —
 * regressão do caminho de análise que grava `projetos_captados.setup_status`
 * em `persistAnalysis` (ramo 'verification' com external_id 'setup-*'):
 *
 * (a) BUG DE SLUG: com taskId numérico (claim por CAST(t.id AS CHAR)) o slug
 *     era derivado de String(taskId) → UPDATE verified no slug errado.
 *     Agora o slug vem SEMPRE de external_id (prefixo 'setup-' removido).
 * (b) GUARDA DE IDEMPOTÊNCIA: setup_status já 'verified' → re-avaliação
 *     ignorada (nem gate, nem UPDATE failed/verified, nem release), com log
 *     do skip; a transação conclui normalmente (chat + terminal facts + commit).
 * (c) EVIDÊNCIA ROBUSTA: seleção via parseJsonObjectCandidates +
 *     hasValidSmokeTest — JSON embutido em prosa é aceito e o PRIMEIRO
 *     candidato com smoke_test válido é promovido mesmo havendo blocos
 *     inválidos/sem smoke_test antes.
 *
 * Padrão de mock STATEFUL de test/setup/setup-verification-artifact-gate.test.ts.
 */

const SLUG = 'marketingglobal'
const EXTERNAL_ID = `setup-${SLUG}`
const DB_TASK_ID = 1500
const PROJECT_ID = 42
const EXECUTION_ID = 'exec-1500'

const validEvidence = {
  checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true },
  smoke_test: { url: 'http://localhost:3000/api/health/', method: 'GET', status: 200, response_body: '{}', timestamp: '2026-12-03T00:00:00.000Z' },
}

function verificationOutcome(evidence: string[]): AnalysisOutcome {
  return { kind: 'verification', verdict: 'Confirmado', summary: 'Setup concluído.', evidence }
}

interface RecordedQuery {
  sql: string
  params: unknown[]
}

function createSetupConnection(options: {
  repoPath: string | null
  currentSetupStatus?: string | null
  externalId?: string | null
}) {
  const queries: RecordedQuery[] = []
  const state = { commits: 0, rollbacks: 0 }
  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => { state.commits += 1 }),
    rollback: vi.fn(async () => { state.rollbacks += 1 }),
    release: vi.fn(),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      // Claim da análise (persistAnalysis): tarefa setup com lease ativo.
      if (sql.includes('INNER JOIN task_runtime_facts') && sql.includes('FOR UPDATE')) {
        return [[{
          id: DB_TASK_ID,
          tipo: 'verificacao',
          external_id: options.externalId === undefined ? EXTERNAL_ID : options.externalId,
          projeto_id: PROJECT_ID,
          repo_path: options.repoPath,
        }], []]
      }
      // Guarda de idempotência (setup-hardening): leitura do estado atual.
      if (sql.includes('SELECT setup_status FROM projetos_captados WHERE id = ? FOR UPDATE')) {
        if (options.currentSetupStatus === undefined) return [[], []]
        return [[{ setup_status: options.currentSetupStatus }], []]
      }
      if (sql.includes('UPDATE analysis_clarification_checkpoints')) return [{ affectedRows: 0 }, []]
      if (sql.includes('UPDATE projetos_captados SET setup_status')) {
        return [{ affectedRows: 1 }, []]
      }
      // releaseProjectTasksAfterSetup: nenhuma tarefa retida legacy.
      if (sql.includes('FROM tarefas t') && sql.includes('setup_not_verified')) return [[], []]
      // Chat de verificação: deduplicado (affectedRows=0 → sem realtime de chat).
      if (sql.includes('INSERT INTO tarefa_chats')) return [{ affectedRows: 0 }, []]
      // Fato terminal completed.
      if (sql.includes('INSERT INTO task_runtime_facts')) return [{ affectedRows: 1 }, []]
      // RealtimeMutationBoundary.append (task.status.changed → closed).
      if (sql.includes('FROM tarefas WHERE id = ?')) {
        return [[{ id: DB_TASK_ID, external_id: EXTERNAL_ID, projeto_id: PROJECT_ID }], []]
      }
      if (sql.includes('realtime_event_outbox') && sql.includes('MAX(per_task_seq)')) return [[{ next_seq: 1 }], []]
      if (sql.includes('INSERT INTO realtime_event_outbox')) return [{ affectedRows: 1 }, []]
      return [[], []]
    }),
  }
  return { connection, queries, state }
}

function createRepository(connection: unknown): MySqlTaskCoordinatorRepository {
  return new MySqlTaskCoordinatorRepository({ getConnection: vi.fn(async () => connection) } as never)
}

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Repo temporário `projects/<slug>` com o artefato obrigatório do gate. */
async function makeRepo(withArtifact: boolean): Promise<string> {
  const repoRoot = await mkdtemp(join(tmpdir(), 'setup-hardening-repo-'))
  tempDirs.push(repoRoot)
  const projectDir = join(repoRoot, 'projects', SLUG)
  await mkdir(join(projectDir, 'docs'), { recursive: true })
  if (withArtifact) {
    await writeFile(join(projectDir, 'docs', 'CONTEXTO-ANALISTA.md'), '# Contexto do Analista\n')
  }
  return repoRoot
}

const setupUpdates = (queries: RecordedQuery[], status: 'verified' | 'failed') =>
  queries.filter(q => q.sql.includes('UPDATE projetos_captados SET setup_status') && q.sql.includes(`setup_status='${status}'`))

describe('persistAnalysis — endurecimento do ramo setup-* (slug, idempotência, evidência)', () => {
  it('(a) taskId numérico não corrompe slug: UPDATE verified usa o slug de external_id', async () => {
    const repoRoot = await makeRepo(true)
    const mock = createSetupConnection({ repoPath: repoRoot })
    const repository = createRepository(mock.connection)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Claim por id numérico (taskId = '1500'), external_id real = 'setup-<slug>'.
    await repository.persistAnalysis(String(DB_TASK_ID), EXECUTION_ID, verificationOutcome([JSON.stringify(validEvidence)]))

    expect(mock.state.commits).toBe(1)
    expect(mock.state.rollbacks).toBe(0)
    const verified = setupUpdates(mock.queries, 'verified')
    expect(verified).toHaveLength(1)
    // Slug correto (de external_id), nunca o taskId numérico.
    expect(verified[0].params[1]).toBe(SLUG)
    expect(String(verified[0].params[1])).not.toBe(String(DB_TASK_ID))
    // Release pós-setup também recebe o slug correto.
    const release = mock.queries.find(q => q.sql.includes('FROM tarefas t') && q.sql.includes('setup_not_verified'))
    expect(release).toBeDefined()
    expect((release?.params as unknown[]).map(String)).toContain(EXTERNAL_ID)
    // Nenhum fallback de slug logado (external_id presente).
    expect(warn.mock.calls.flat().join(' ')).not.toContain('fallback de slug')
    warn.mockRestore()
  })

  it('(b) setup_status já verified → skip da re-avaliação sem regredir para failed, transação conclui', async () => {
    // Artefato AUSENTE + evidência fraca: sem a guarda, o gate reprovaria e
    // gravaria failed (revertendo o verified). Com a guarda, nada é reavaliado.
    const repoRoot = await makeRepo(false)
    const mock = createSetupConnection({ repoPath: repoRoot, currentSetupStatus: 'verified' })
    const repository = createRepository(mock.connection)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await repository.persistAnalysis(EXTERNAL_ID, EXECUTION_ID, verificationOutcome(['setup ok, smoke test rodou (prosa sem JSON)']))

    // Transação conclui normalmente (sem throw).
    expect(mock.state.commits).toBe(1)
    expect(mock.state.rollbacks).toBe(0)
    // Nenhuma gravação de setup_status (nem failed, nem verified).
    expect(setupUpdates(mock.queries, 'failed')).toHaveLength(0)
    expect(setupUpdates(mock.queries, 'verified')).toHaveLength(0)
    // Nenhuma reavaliação: nem SELECT de release, nem gate de disco (repo sem
    // artefato não foi consultado).
    expect(mock.queries.some(q => q.sql.includes('setup_not_verified'))).toBe(false)
    // Skip logado com slug e external_id.
    const logged = warn.mock.calls.flat().join('\n')
    expect(logged).toContain(`setup-${SLUG} ja verified — re-avaliacao ignorada`)
    expect(logged).toContain(EXTERNAL_ID)
    // Guarda executada na MESMA transação, FOR UPDATE, pelo projeto da tarefa.
    const guard = mock.queries.find(q => q.sql.includes('SELECT setup_status FROM projetos_captados WHERE id = ? FOR UPDATE'))
    expect(guard).toBeDefined()
    expect(guard?.params).toEqual([PROJECT_ID])
    // Restante do ramo intacto: chat de verificação + terminal fact + realtime.
    expect(mock.queries.some(q => q.sql.includes('INSERT INTO tarefa_chats'))).toBe(true)
    expect(mock.queries.some(q => q.sql.includes('INSERT INTO task_runtime_facts') && q.sql.includes("'completed'"))).toBe(true)
    warn.mockRestore()
  })

  it('(c) JSON em prosa com smoke_test válido é selecionado mesmo após blocos inválidos/sem smoke_test', async () => {
    const repoRoot = await makeRepo(true)
    const mock = createSetupConnection({ repoPath: repoRoot })
    const repository = createRepository(mock.connection)

    // Ordem proposital: prosa com bloco sem smoke_test, bloco com smoke_test
    // inválido (status 500) e só então o bloco válido — o seletor antigo
    // (JSON.parse do texto integral) retornaria null aqui.
    const prose = [
      'Setup finalizado. Anotações soltas {"notas": "deploy ok"} no meio do texto.',
      'Tentei primeiro {"smoke_test":{"url":"http://localhost:3000/api/health/","method":"GET","status":500,"timestamp":"2026-12-03T00:00:00.000Z"}} mas falhou.',
      `Resultado final:\n${JSON.stringify(validEvidence)}`,
    ].join('\n')

    await repository.persistAnalysis(EXTERNAL_ID, EXECUTION_ID, verificationOutcome([prose]))

    expect(mock.state.commits).toBe(1)
    expect(setupUpdates(mock.queries, 'failed')).toHaveLength(0)
    const verified = setupUpdates(mock.queries, 'verified')
    expect(verified).toHaveLength(1)
    expect(verified[0].params[1]).toBe(SLUG)
    // A evidência gravada é o candidato com smoke_test válido (não os blocos anteriores).
    const stored = JSON.parse(String(verified[0].params[0])) as { smoke_test?: { status?: number } }
    expect(stored.smoke_test?.status).toBe(200)
  })
})
