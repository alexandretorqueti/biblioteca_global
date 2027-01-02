// @vitest-environment node
// task-p2-1429 (subtarefa 4) — fluxo E2E simulado de projeto STANDALONE sem
// ambiente: da conclusão do setup (gate ok sem smoke_test → verified com
// origem 'setup_standalone_sem_ambiente') até o despacho de tarefas
// dependentes (gate de capacity wait), o preflight do Analista e o caminho
// negativo de bind ausente no compose.
//
// Complementa (sem duplicar) as suítes vizinhas:
// - test/setup/setup-standalone-no-environment.test.ts (unidades do gate);
// - test/preflight-motor-config-missing.test.ts (repositoryWith com pool fake
//   casando string SQL);
// - test/setup-gate-capacity-wait.test.ts (retenção 'setup_not_verified' como
//   UPDATE task_runtime_facts — mecanismo exato replicado aqui).
import { execSync } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  SETUP_STANDALONE_EVIDENCE_ORIGIN,
  resolveSetupProjectDir,
  validateProjectSetupArtifacts,
  validateSetupCompletion,
} from '../../src/setup/ProjectSetupGate.js'
import {
  isValidSetupEvidenceCandidate,
  reconcileSetupCompletion,
} from '../../src/setup/SetupCompletionConsumer.js'
import { MySqlTaskCoordinatorRepository } from '../../src/coordinator/MySqlTaskCoordinatorRepository.js'
import { ConsoleAnalystRunner, type AnalystConsole, type AnalystSession } from '../../src/analysis/ConsoleAnalystRunner.js'
import type { TaskSnapshot } from '../../src/coordinator/TaskCoordinator.js'
import type { TaskEventSink } from '../../src/coordinator/TaskEventRecorder.js'

/**
 * Cenário de ponta a ponta: repo standalone 'painel' criado fora do monorepo
 * (deploy_kind='manual' — sem ambiente blue-green para smoke-testar). A
 * missão de setup conclui com checklist standalone {repoInspected,
 * analystContext, commitPush} e SEM smoke_test; o gate promove a evidência com
 * procedência 'setup_standalone_sem_ambiente', o projeto vira 'verified' sem
 * nenhum scaffold/deploy/ambiente ser criado, e só então as tarefas
 * dependentes passam a ser despachadas (antes: espera de capacidade
 * 'setup_not_verified'). O preflight do Analista aceita a raiz do standalone;
 * monorepo sem <root>/projects/<slug> continua reprova. Bind ausente no
 * compose → failed com 'bind ausente no compose' e NENHUM verified gravado.
 */

const SLUG = 'painel'
const EXTERNAL_ID = `setup-${SLUG}`
const DB_TASK_ID = 1600

const standaloneChecklist = { repoInspected: true, analystContext: true, commitPush: true }

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * Repo standalone temporário simulando clone fora do monorepo. `git init` é
 * tentado (evidência de que a raiz é um repositório real como no fluxo do
 * DEV); git indisponível no ambiente não bloqueia o teste — o gate não lê
 * metadados do git, apenas docs/CONTEXTO-ANALISTA.md.
 */
async function makeStandaloneRepo(withArtifact: boolean): Promise<string> {
  const repoRoot = await mkdtemp(join(tmpdir(), 'setup-standalone-e2e-'))
  tempDirs.push(repoRoot)
  try {
    execSync('git init', { cwd: repoRoot, stdio: 'pipe' })
  } catch {
    // git indisponível: segue apenas com o diretório (artefato continua o
    // mesmo requisito verificado pelo gate).
  }
  await mkdir(join(repoRoot, 'docs'), { recursive: true })
  if (withArtifact) {
    await writeFile(join(repoRoot, 'docs', 'CONTEXTO-ANALISTA.md'), '# Contexto do Analista (repo standalone E2E)\n')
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

/**
 * Pool fake que REGISTRA TODAS as SQLs recebidas (asserts de ausência de
 * scaffold/deploy/ambiente no fluxo) além dos UPDATEs de setup_status.
 */
function createRecordingPool(state: FakePoolState) {
  const sqls: Array<{ sql: string; params: unknown[] }> = []
  const updates: Array<{ sql: string; params: unknown[] }> = []
  const taskEvents: TaskEventSink = { record: vi.fn(async () => {}) }
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const normalized = String(sql).replace(/\s+/g, ' ').trim()
      sqls.push({ sql: normalized, params })
      if (normalized.includes('FROM projetos_captados WHERE slug')) {
        return [[{ id: 21, setup_status: state.projectStatus }], []]
      }
      if (normalized.includes('LEFT JOIN projeto_motor_config') && normalized.includes('FROM tarefas t')) {
        return [[{
          id: DB_TASK_ID, external_id: EXTERNAL_ID, repo_path: state.repoPath,
          project_layout: state.projectLayout, deploy_kind: state.deployKind,
        }], []]
      }
      if (normalized.includes('FROM subtarefas s')) {
        return [state.resultados.map(resultado => ({ resultado })), []]
      }
      if (normalized.includes("SET setup_status='verified'")) {
        updates.push({ sql: normalized, params })
        state.projectStatus = 'verified'
        return [{ affectedRows: 1 }, []]
      }
      if (normalized.includes("SET setup_status='failed'")) {
        updates.push({ sql: normalized, params })
        state.projectStatus = 'failed'
        return [{ affectedRows: 1 }, []]
      }
      return [[], []]
    }),
  }
  return { pool: pool as never, sqls, updates, taskEvents }
}

// ============================================================================
// Cenário 1 — setup standalone fecha verified sem ambiente (positivo)
// ============================================================================

describe('E2E standalone: conclusão do setup sem ambiente → verified', () => {
  it('gate determinístico aceita checklist standalone SEM smoke_test e injeta a origem canônica', async () => {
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
    }
    // O checklist standalone completo promove o candidato no reconciliador.
    expect(isValidSetupEvidenceCandidate(
      { checklist: standaloneChecklist }, { smokeTestWaived: true },
    )).toBe(true)
  })

  it('reconcile completo: verified gravado com origem na evidência e NENHUM INSERT de deploy/ambiente/scaffold', async () => {
    const repoRoot = await makeStandaloneRepo(true)
    const prosa = `Setup standalone E2E concluído. ${JSON.stringify({ checklist: standaloneChecklist })} ::DONE::`
    const { pool, sqls, updates, taskEvents } = createRecordingPool({
      projectStatus: 'queued', repoPath: repoRoot, projectLayout: 'standalone',
      deployKind: 'manual', resultados: [prosa],
    })

    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_standalone_e2e', taskEvents })
    expect(result).toEqual({ outcome: 'verified', slug: SLUG })

    const verified = updates.find(u => u.sql.includes("SET setup_status='verified'"))
    expect(verified).toBeTruthy()
    // A SQL gravada carrega a procedência standalone (origem) na setup_evidence.
    const evidence = JSON.parse(String(verified!.params[0]))
    expect(evidence.origem).toBe(SETUP_STANDALONE_EVIDENCE_ORIGIN)
    expect(evidence.reconciled_by).toBe('test_standalone_e2e')

    // Fluxo sem ambiente: nenhuma SQL do pool toca tabela de deploy/ambiente
    // nem scaffold 'projects/<slug>' (standalone vive na raiz do repo).
    for (const { sql } of sqls) {
      expect(sql).not.toMatch(/projects\/painel/i)
      if (/^\s*INSERT/i.test(sql)) {
        expect(sql).not.toMatch(/\b(deploy_requests|deploy_batches|ambientes?|scaffold)\b/i)
      }
      expect(sql).not.toMatch(/\bUPDATE\b.*\bdeploy_requests\b/i)
    }
  })

  it('resolveSetupProjectDir aponta para a RAIZ do repo standalone e nenhum scaffold projects/ é criado', async () => {
    const repoRoot = await makeStandaloneRepo(true)
    const projectDir = await resolveSetupProjectDir(repoRoot, SLUG, 'standalone')
    expect(projectDir).toBe(resolve(repoRoot))
    expect(projectDir).not.toBe(join(resolve(repoRoot), 'projects', SLUG))
    // O reconcile não criou a estrutura monorepo dentro do repo standalone.
    await expect(access(join(resolve(repoRoot), 'projects'))).rejects.toThrow()
  })
})

// ============================================================================
// Cenário 2 — gate de despacho: verified libera; não-verified retém
// ============================================================================

describe('E2E standalone: gate de despacho por capacity wait (setup_not_verified)', () => {
  const claimRow = (overrides: Record<string, unknown> = {}) => ({
    id: 42, external_id: 'task-p2-1429-dep', projeto_id: 7, paused_at: null, auto_start: 1,
    setup_status: 'pending', analysis_started_at: null, analysis_execution_id: null,
    terminal_status: null, subtask_count: 0, blocked_count: 0,
    ...overrides,
  })

  /**
   * Mesma mecânica de test/setup-gate-capacity-wait.test.ts: conexão fake
   * casando string SQL; a retenção é o UPDATE task_runtime_facts com
   * capacity_wait_reason_code='setup_not_verified' (nunca INSERT em bloqueios).
   */
  function connectionFake(row: Record<string, unknown>) {
    const calls: Array<{ sql: string; params: unknown[] }> = []
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      const sqlText = String(sql)
      calls.push({ sql: sqlText.replace(/\s+/g, ' ').trim(), params })
      if (sqlText.includes('FOR UPDATE') && sqlText.includes('FROM tarefas t')) return [[row], []]
      if (sqlText.includes('FROM projetos_captados pc')) return [[], []]
      if (sqlText.includes('FROM motor_configuracoes')) {
        return [[{ chave: 'motor.max_workers', limite: 5 }, { chave: 'motor.max_workers_per_project', limite: 5 }], []]
      }
      if (sqlText.includes('COUNT(*) AS total')) return [[{ total: 0 }], []]
      if (sqlText.includes('project_model_selection')) return [[{ model: null, provider: null }], []]
      if (sqlText.includes('UPDATE task_runtime_facts') && sqlText.includes('analysis_execution_id = ?')) return [{ affectedRows: 1 }, []]
      return [[], []]
    })
    const connection = {
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(),
      query,
    }
    const pool = { getConnection: vi.fn(async () => connection), query: vi.fn(async () => [[], []]) }
    return { repository: new MySqlTaskCoordinatorRepository(pool as never), calls, connection }
  }

  /** Pool fake do getTask (padrão repositoryWith de preflight-motor-config-missing). */
  function repositoryWithTaskRow(row: Record<string, unknown> | null) {
    const sqls: string[] = []
    const query = vi.fn(async (sql: string) => {
      const normalized = String(sql).replace(/\s+/g, ' ').trim()
      sqls.push(normalized)
      if (normalized.includes('pmc.id IS NOT NULL AS motor_config_present') && normalized.includes('t.titulo')) {
        return [row ? [row] : [], []]
      }
      return [[], []]
    })
    const pool = {
      query,
      getConnection: vi.fn(async () => ({
        beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query,
      })),
    }
    return { repository: new MySqlTaskCoordinatorRepository(pool as never), sqls }
  }

  it('setup verified: claim libera o despacho sem qualquer retenção setup_not_verified', async () => {
    const { repository, calls, connection } = connectionFake(claimRow({ setup_status: 'verified' }))

    await expect(repository.claimAnalysis('task-p2-1429-dep', 'exec-e2e-1'))
      .resolves.toEqual({ provider: null, reservedModel: null })

    const setupWait = calls.find(call =>
      call.sql.includes('capacity_wait_reason_code=?') && call.params.includes('setup_not_verified'))
    expect(setupWait).toBeUndefined()
    expect(calls.some(call => call.sql.includes('SET analysis_started_at = NOW()'))).toBe(true)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it.each([
    ['pending', 'pending'],
    ['running', 'running'],
    ['nulo (sem projeto verificado)', null],
  ])('setup %s: claim retorna capacity_waiting com espera setup_not_verified registrada e sem bloqueio', async (_label, setupStatus) => {
    const { repository, calls, connection } = connectionFake(claimRow({ setup_status: setupStatus }))

    await expect(repository.claimAnalysis('task-p2-1429-dep', 'exec-e2e-1'))
      .resolves.toBe('capacity_waiting')

    // Mecanismo exato das suítes vizinhas: UPDATE task_runtime_facts com
    // reason_code 'setup_not_verified' (fase analysis), NUNCA INSERT bloqueios.
    const wait = calls.find(call =>
      call.sql.includes('UPDATE task_runtime_facts') && call.sql.includes('capacity_wait_reason_code=?'))
    expect(wait).toBeDefined()
    expect(wait!.params).toContain('setup_not_verified')
    expect(wait!.params).toContain('analysis')
    expect(calls.some(call => call.sql.includes('INSERT INTO bloqueios'))).toBe(false)
    expect(calls.some(call => call.sql.includes('SET analysis_started_at = NOW()'))).toBe(false)
    expect(connection.commit).toHaveBeenCalledOnce()
    expect(connection.rollback).not.toHaveBeenCalled()
  })

  it('projeto do setup verificado no banco: getTask não projeta espera setup_not_verified; row retido projeta', async () => {
    // Snapshot sem flags de espera (estado pós-verified) → capacityWait null.
    const limpo = repositoryWithTaskRow(claimRow({
      setup_status: 'verified', titulo: 'Tarefa', descricao: 'Desc', tipo: 'desenvolvimento',
      project_layout: 'standalone', repo_path: '/srv/repos/painel', motor_config_present: 1,
    }))
    const snapshot = await limpo.repository.getTask('task-p2-1429-dep')
    expect(snapshot).not.toBeNull()
    expect(snapshot!.capacityWait ?? null).toBeNull()
    expect(snapshot!.projectLayout).toBe('standalone')

    // Row com flags persistidas pela retenção → projeção canônica do sub-motivo.
    const retida = repositoryWithTaskRow(claimRow({
      titulo: 'Tarefa', descricao: 'Desc', tipo: 'desenvolvimento',
      project_layout: 'standalone', repo_path: '/srv/repos/painel', motor_config_present: 1,
      capacity_wait_phase: 'analysis', capacity_wait_reason_code: 'setup_not_verified',
      capacity_wait_limit_scope: 'project', capacity_wait_limit_value: 0,
      capacity_wait_provider: null, capacity_wait_retry_at: null,
      capacity_wait_setup_state: 'setup_em_andamento', capacity_wait_setup_error: null,
      capacity_wait_detail: null,
    }))
    const snapshotRetida = await retida.repository.getTask('task-p2-1429-dep')
    expect(snapshotRetida!.capacityWait).toMatchObject({
      phase: 'analysis',
      reasonCode: 'setup_not_verified',
      setupState: 'setup_em_andamento',
    })
  })
})

// ============================================================================
// Cenário 3 — preflight do Analista: standalone aprovado na raiz; monorepo preservado
// ============================================================================

describe('E2E standalone: preflight do ConsoleAnalystRunner', () => {
  const plan = JSON.stringify({
    subtarefas: [{
      seq: 1, titulo: 'Implementar', scope: 'Alterar o código', acceptance_criteria: ['Funciona'],
      deliverables: ['Código'], requirements_covered: ['REQ-1'], depends_on: [],
    }],
    requirements: [{ id: 'REQ-1', description: 'Requisito' }],
    coverage: [{ requirement: 'REQ-1', covered_by: [1] }],
  })

  const snapshot = (overrides: Partial<TaskSnapshot>): TaskSnapshot => ({
    taskId: 'task-p2-1429-standalone', title: 'Tarefa standalone', description: 'Descrição',
    taskType: 'desenvolvimento', agentId: 'analista', projectSlug: SLUG, repoPath: '',
    status: 'planned', paused: false, terminal: false, analysisStartedAt: null,
    subtaskCount: 0, motorConfigPresent: true, ...overrides,
  })

  /** Console stub: createSession resolve um id fake (passar daqui = preflight ok). */
  function consoleStub(responses: string[]): AnalystConsole & { createSession: ReturnType<typeof vi.fn> } {
    const session: AnalystSession = { sessionId: 'session-e2e-standalone', sessionKey: 'agent:analista:e2e', agentId: 'analista' }
    return {
      createSession: vi.fn(async () => session),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn(async () => ({ isComplete: true, lastResponse: responses.shift() })),
    }
  }

  it('standalone com docs/CONTEXTO-ANALISTA.md na RAIZ: preflight passa e a sessão é criada', async () => {
    const repoRoot = await makeStandaloneRepo(true)
    const api = consoleStub(['CONTEXTO_RECEBIDO', plan])
    const runner = new ConsoleAnalystRunner(api, { workspacePreflight: true, pollIntervalMs: 1 })

    await expect(runner.start(snapshot({ repoPath: repoRoot, projectLayout: 'standalone' }), 'exec-e2e-1'))
      .resolves.toMatchObject({ kind: 'plan' })
    // createSession chamado = passou pelo preflight (nenhum project_setup_preflight_failed).
    expect(api.createSession).toHaveBeenCalledOnce()
  })

  it('regressão monorepo: sem <root>/projects/<slug> nem artefato na raiz → project_setup_preflight_failed', async () => {
    // Repo monorepo onde só OUTRO slug tem scaffold — o alvo não tem nem
    // <root>/projects/<slug> nem docs/CONTEXTO-ANALISTA.md na raiz.
    const repoRoot = await mkdtemp(join(tmpdir(), 'setup-standalone-e2e-mono-'))
    tempDirs.push(repoRoot)
    await mkdir(join(repoRoot, 'projects', 'outro-projeto', 'docs'), { recursive: true })
    await writeFile(join(repoRoot, 'projects', 'outro-projeto', 'docs', 'CONTEXTO-ANALISTA.md'), '# Outro projeto\n')

    const api = consoleStub([])
    const runner = new ConsoleAnalystRunner(api, { workspacePreflight: true, pollIntervalMs: 1 })

    const error = await runner.start(snapshot({ repoPath: repoRoot, projectLayout: 'monorepo' }), 'exec-e2e-2')
      .then(() => null, (caught: unknown) => caught as Error)
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toContain('project_setup_preflight_failed:')
    expect(error!.message).toContain('docs/CONTEXTO-ANALISTA.md')
    // A falha é ANTES do Console: nenhuma sessão criada.
    expect(api.createSession).not.toHaveBeenCalled()
  })
})

// ============================================================================
// Cenário 4 — bind ausente (negativo): failed descritivo e nenhum verified
// ============================================================================

describe('E2E standalone: bind ausente no compose (negativo)', () => {
  const INEXISTENTE = '/caminho/que-nao-existe-e2e'

  it('resolveSetupProjectDir com caminho inexistente → erro canônico de bind ausente no compose', async () => {
    await expect(resolveSetupProjectDir(INEXISTENTE, SLUG, 'standalone')).rejects.toThrow(
      /repositório inacessível no container do Motor.*bind ausente no compose.*INFRA\.md/,
    )
  })

  it('validateProjectSetupArtifacts em diretório vazio/inexistente → ok=false com razões explícitas', async () => {
    const vazio = await mkdtemp(join(tmpdir(), 'setup-standalone-e2e-vazio-'))
    tempDirs.push(vazio)
    const vazioResultado = await validateProjectSetupArtifacts(vazio)
    expect(vazioResultado.ok).toBe(false)
    if (!vazioResultado.ok) {
      expect(vazioResultado.reasons).toContain('artefato obrigatório ausente: docs/CONTEXTO-ANALISTA.md')
    }
    const inexistenteResultado = await validateProjectSetupArtifacts(join(vazio, 'nao-existe'))
    expect(inexistenteResultado.ok).toBe(false)
    if (!inexistenteResultado.ok) {
      expect(inexistenteResultado.reasons.some(r => r.includes('inexistente ou inacessível'))).toBe(true)
    }
  })

  it('reconcile com repo_path inexistente: failed com bind ausente e NENHUM UPDATE verified emitido', async () => {
    const { pool, sqls, updates } = createRecordingPool({
      projectStatus: 'queued', repoPath: INEXISTENTE, projectLayout: 'standalone',
      deployKind: 'manual', resultados: [JSON.stringify({ checklist: standaloneChecklist })],
    })

    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_standalone_e2e' })
    expect(result.outcome).toBe('failed')

    // Caminho negativo jamais promove: contagem de UPDATEs verified começa e termina zero.
    expect(updates.filter(u => u.sql.includes("SET setup_status='verified'"))).toHaveLength(0)
    const failed = updates.find(u => u.sql.includes("SET setup_status='failed'"))
    expect(String(failed!.params[0])).toContain('bind ausente no compose')
    // Nem mesmo a SQL lida no pool menciona verified fora do SELECT inicial.
    expect(sqls.some(s => s.sql.includes("SET setup_status='verified'"))).toBe(false)
  })
})
