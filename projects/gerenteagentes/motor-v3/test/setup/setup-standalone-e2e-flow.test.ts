// @vitest-environment node
/**
 * task-p2-1429 (subtarefa 4/2539) — E2E simulado do fluxo standalone no motor:
 * banco fake (pool mysql2 `query` roteado por SQL, espelhando o fixture da
 * subtarefa 1) + repositório git REAL em diretório temporário (`git init`,
 * branch de trabalho, `docs/CONTEXTO-ANALISTA.md` commitado na branch de
 * integração do setup).
 *
 * Cenários (critérios de aceite da subtarefa):
 * 1. setup standalone verified de ponta a ponta: `persistAnalysis` do veredito
 *    do DEV com evidência sem smoke (deploy_kind='manual') →
 *    `setup_status='verified'` com `setup_evidence.origem=
 *    'setup_standalone_sem_ambiente'` e `setup_verified_at`; NENHUMA linha de
 *    deploy/ambiente criada (nenhum INSERT em deploy_batches/deploy_requests);
 *    o mesmo caminho canônico (reconcileSetupCompletion do
 *    SetupCompletionConsumer/sweeper) é no-op idempotente depois disso.
 * 2. tarefa dependente deixa de ser retida: com setup pendente o claim
 *    devolve 'capacity_waiting' (setup_not_verified); após o verified o mesmo
 *    claim despacha normalmente.
 * 3. preflight do ConsoleAnalystRunner aprova a tarefa dependente standalone
 *    sem exigir `projects/<slug>` (repo fora da biblioteca).
 * 4. caso negativo — bind ausente: repo_path inacessível no container →
 *    falha com 'bind ausente no compose', setup NÃO vira verified (failed com
 *    razão explícita; estado no banco permanece não-verified).
 */
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'

import { ConsoleAnalystRunner, type AnalystConsole, type AnalystSession } from '../../src/analysis/ConsoleAnalystRunner.js'
import { MySqlTaskCoordinatorRepository } from '../../src/coordinator/index.js'
import type { TaskSnapshot } from '../../src/coordinator/TaskCoordinator.js'
import { reconcileSetupCompletion } from '../../src/setup/SetupCompletionConsumer.js'
import { SETUP_STANDALONE_EVIDENCE_ORIGIN } from '../../src/setup/ProjectSetupGate.js'
import type { AnalysisOutcome } from '../../src/analysis/AnalystReply.js'

const SLUG = 'painel-e2e'
const SETUP_EXTERNAL_ID = `setup-${SLUG}`
const DEPENDENTE_EXTERNAL_ID = `task-e2e-${SLUG}`
const SETUP_TASK_DB_ID = 1501
const DEPENDENTE_TASK_DB_ID = 1502
const PROJETO_ID = 19
const SETUP_EXECUTION_ID = 'exec-setup-e2e'

const standaloneChecklist = { repoInspected: true, analystContext: true, commitPush: true }
const evidenciaStandalone = {
  checklist: standaloneChecklist,
  gates: { build_command: 'npm run build · exit 0', unit_test_command: 'npm test · exit 0' },
}

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * Repo standalone REAL em tmpdir: git init + branch de trabalho +
 * docs/CONTEXTO-ANALISTA.md commitado na branch de integração do setup —
 * precedente do caso painel (30/12), agora pelo fluxo oficial.
 */
async function makeStandaloneGitRepo(withArtifact: boolean): Promise<string> {
  const repoRoot = await mkdtemp(join(tmpdir(), 'setup-standalone-e2e-'))
  tempDirs.push(repoRoot)
  const git = (args: string[]): void => {
    execFileSync('git', ['-C', repoRoot, ...args], { stdio: 'pipe' })
  }
  git(['init', '-b', 'setup-main'])
  git(['config', 'user.email', 'motor-e2e@local'])
  git(['config', 'user.name', 'Motor E2E'])
  if (withArtifact) {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(repoRoot, 'docs'), { recursive: true })
    writeFileSync(join(repoRoot, 'docs', 'CONTEXTO-ANALISTA.md'), `# Contexto do Analista — ${SLUG}\n`)
    git(['add', '-A'])
    git(['commit', '-m', 'docs: contexto do analista (setup standalone)'])
  } else {
    // repo existe mas sem artefato: precisa de ao menos um commit para a branch
    // ser válida — o artefato continua ausente (o que o gate reprova).
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(repoRoot, 'README.md'), 'sem contexto ainda\n')
    git(['add', '-A'])
    git(['commit', '-m', 'chore: bootstrap sem artefato de contexto'])
  }
  return repoRoot
}

interface EstadoBanco {
  setupStatus: string
  repoPath: string | null
  verifications: Array<{ sql: string; params: unknown[] }>
}

/**
 * Pool fake com roteamento por assinatura de SQL — mesmo padrão do fixture da
 * subtarefa 1 (setup-standalone-no-environment.test.ts), estendido com as
 * consultas do claim de análise e do persistAnalysis.
 */
function criarPool(state: EstadoBanco) {
  const writes: Array<{ sql: string; params: unknown[] }> = []
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = String(sql).replace(/\s+/g, ' ').trim()
      if (text.includes('FROM projetos_captados WHERE slug')) {
        return [[{ id: PROJETO_ID, setup_status: state.setupStatus }], []]
      }
      if (text.includes('FROM tarefas t LEFT JOIN projeto_motor_config pmc') && text.includes('WHERE t.external_id = ? LIMIT 1')) {
        return [[{
          id: SETUP_TASK_DB_ID, external_id: SETUP_EXTERNAL_ID,
          repo_path: state.repoPath,
          project_layout: 'standalone', deploy_kind: 'manual',
        }], []]
      }
      if (text.includes('FROM subtarefas s')) {
        return [[{ resultado: `${JSON.stringify(evidenciaStandalone)} ::DONE::` }], []]
      }
      if (text.includes("SET setup_status='verified'")) {
        writes.push({ sql, params })
        state.setupStatus = 'verified'
        state.verifications.push({ sql, params })
        return [{ affectedRows: 1 }, []]
      }
      if (text.includes("SET setup_status='failed'")) {
        writes.push({ sql, params })
        state.setupStatus = 'failed'
        return [{ affectedRows: 1 }, []]
      }
      if (text.includes('INSERT INTO')) {
        writes.push({ sql, params })
        return [{ affectedRows: 1, insertId: 1 }, []]
      }
      if (text.includes('UPDATE')) {
        writes.push({ sql, params })
        return [{ affectedRows: 1 }, []]
      }
      return [[], []]
    }),
    getConnection: vi.fn(async () => criarConnection(state, writes)),
  } as unknown as Pool
  return { pool, writes }
}

function criarConnection(state: EstadoBanco, writes: Array<{ sql: string; params: unknown[] }>) {
  return {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = String(sql).replace(/\s+/g, ' ').trim()
      // lockTask do claim de análise (tarefa dependente).
      if (text.includes('FOR UPDATE') && text.includes('FROM tarefas t') && text.includes('pc.setup_status')) {
        const isSetupTask = String(params[0]).startsWith('setup-')
        return [[{
          id: isSetupTask ? SETUP_TASK_DB_ID : DEPENDENTE_TASK_DB_ID,
          external_id: isSetupTask ? SETUP_EXTERNAL_ID : DEPENDENTE_EXTERNAL_ID,
          projeto_id: PROJETO_ID, funcionalidade_id: null, paused_at: null, auto_start: 1,
          setup_status: state.setupStatus, motor_config_present: 1,
          analysis_started_at: null, analysis_execution_id: null, terminal_status: null,
          subtask_count: 0, blocked_count: 0,
        }], []]
      }
      // Claim da análise no persistAnalysis (tarefa setup com lease ativo).
      if (text.includes('INNER JOIN task_runtime_facts') && text.includes('pmc.deploy_kind')) {
        return [[{
          id: SETUP_TASK_DB_ID, tipo: 'verificacao', external_id: SETUP_EXTERNAL_ID,
          projeto_id: PROJETO_ID, repo_path: state.repoPath,
          project_layout: 'standalone', deploy_kind: 'manual',
        }], []]
      }
      // Fato de setup: SELECT do estado atual na mesma transação (guarda de idempotência).
      if (text.includes('SELECT setup_status FROM projetos_captados WHERE id = ?')) {
        return [[{ setup_status: state.setupStatus }], []]
      }
      if (text.includes("SET setup_status='verified'")) {
        writes.push({ sql, params })
        state.setupStatus = 'verified'
        state.verifications.push({ sql, params })
        return [{ affectedRows: 1 }, []]
      }
      if (text.includes("SET setup_status='failed'")) {
        writes.push({ sql, params })
        state.setupStatus = 'failed'
        return [{ affectedRows: 1 }, []]
      }
      // releaseProjectTasksAfterSetup: nenhuma tarefa legacy bloqueada.
      if (text.includes('FROM tarefas t') && text.includes('setup_not_verified')) return [[], []]
      if (text.includes('FROM projetos_captados pc')) {
        return [[{
          slug: SLUG, setup_status: state.setupStatus, setup_error: null,
          geracoes_ativas: 0, ultima_geracao_status: null, ultima_geracao_erro: null,
          setup_redispatch_count: 0, setup_redispatch_last_at: null,
        }], []]
      }
      if (text.includes('FROM motor_configuracoes')) {
        return [[{ chave: 'motor.max_workers', limite: 5 }, { chave: 'motor.max_workers_per_project', limite: 5 }], []]
      }
      if (text.includes('COUNT(*) AS total')) return [[{ total: 0 }], []]
      if (text.includes('project_model_selection')) return [[{ model: null, provider: null }], []]
      if (text.includes('FROM tarefas WHERE id = ?')) {
        return [[{ id: DEPENDENTE_TASK_DB_ID, external_id: DEPENDENTE_EXTERNAL_ID, projeto_id: PROJETO_ID }], []]
      }
      if (text.includes('MAX(per_task_seq)')) return [[{ next_seq: 1 }], []]
      if (text.includes('resource_wait_key')) {
        return [[{
          id: DEPENDENTE_TASK_DB_ID, task_type: 'desenvolvimento', paused_at: null, resource_wait_key: null,
          analysis_started_at: null, clarification_pending_at: null, integration_confirmed_at: null,
          terminal_status: null, awaiting_interaction: 0, has_active_blocker: 0,
          deploy_succeeded: 0, deploy_failed: 0, administrative_deploy_cancelled: 0, active_monitor_fix: 0,
        }], []]
      }
      if (text.includes('INSERT INTO') || text.includes('UPDATE')) {
        writes.push({ sql, params })
        return [{ affectedRows: 1, insertId: 1 }, []]
      }
      return [[], []]
    }),
  }
}

function verificationOutcome(): AnalysisOutcome {
  return {
    kind: 'verification',
    verdict: 'Confirmado',
    summary: 'Setup standalone concluído: repo inspecionado, contexto commitado, gates executados.',
    evidence: [`Concluído. ${JSON.stringify(evidenciaStandalone)} ::DONE::`],
  }
}

describe('E2E simulado — standalone verified sem ambiente + liberação da dependente', () => {
  it('persistAnalysis verifica o standalone com origem canônica e nenhuma linha de deploy/ambiente é criada', async () => {
    const repoRoot = await makeStandaloneGitRepo(true)
    const state: EstadoBanco = {
      setupStatus: 'queued', repoPath: repoRoot, verifications: [],
    }
    const { pool, writes } = criarPool(state)
    const repository = new MySqlTaskCoordinatorRepository(pool)

    await repository.persistAnalysis(SETUP_EXTERNAL_ID, SETUP_EXECUTION_ID, verificationOutcome())

    expect(state.setupStatus).toBe('verified')
    const verified = state.verifications[0]
    expect(verified.sql.includes("setup_status='verified'")).toBe(true)
    expect(verified.sql).toContain('setup_verified_at=NOW()')
    const evidence = JSON.parse(String(verified.params[0]))
    expect(evidence.origem).toBe(SETUP_STANDALONE_EVIDENCE_ORIGIN)
    expect(evidence.checklist).toEqual(standaloneChecklist)
    // "sem criar ambiente": nenhum INSERT em tabelas de deploy/ambiente.
    const inserts = writes.filter(w => /^\s*INSERT/i.test(String(w.sql)))
    expect(inserts.some(w => /deploy_batches|deploy_requests|ambiente/i.test(String(w.sql)))).toBe(false)
    // "sem scaffold": o repo standalone em disco não ganhou projects/<slug> e
    // continua limpo (nenhum arquivo criado pelo fluxo de setup).
    const { existsSync } = await import('node:fs')
    expect(existsSync(join(repoRoot, 'projects'))).toBe(false)
    const status = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain'], { encoding: 'utf8' })
    expect(status.trim()).toBe('')

    // Idempotência canônica pós-verified: o consumer de conclusão (mesmo
    // caminho do sweeper) não reabre nem duplica o efeito.
    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_e2e' })
    expect(result).toEqual({ outcome: 'skipped_already_verified', slug: SLUG })
    expect(state.verifications).toHaveLength(1)
  })

  it('gate setupBlocksTask: dependente espera com setup pendente e é despachada após o verified', async () => {
    const repoRoot = await makeStandaloneGitRepo(true)
    const state: EstadoBanco = {
      setupStatus: 'queued', repoPath: repoRoot, verifications: [],
    }
    const { pool, writes } = criarPool(state)
    const repository = new MySqlTaskCoordinatorRepository(pool)

    // Antes do verified: espera de capacidade, nunca bloqueio.
    await expect(repository.claimAnalysis(DEPENDENTE_EXTERNAL_ID, 'exec-dep-1')).resolves.toBe('capacity_waiting')
    const wait = writes.find(w => /capacity_wait_reason_code/.test(String(w.sql)) && w.params.includes('setup_not_verified'))
    expect(wait).toBeDefined()
    expect(writes.some(w => /INSERT INTO bloqueios/i.test(String(w.sql)))).toBe(false)

    // Setup verificado pelo caminho canônico da análise.
    await repository.persistAnalysis(SETUP_EXTERNAL_ID, SETUP_EXECUTION_ID, verificationOutcome())
    expect(state.setupStatus).toBe('verified')

    // Depois: a dependente sai de setup_not_verified e é despachada.
    await expect(repository.claimAnalysis(DEPENDENTE_EXTERNAL_ID, 'exec-dep-2')).resolves.toEqual({
      provider: null, reservedModel: null,
    })
    const claim = writes.find(w => /SET analysis_started_at = NOW\(\)/.test(String(w.sql)))
    expect(claim).toBeDefined()
  })

  it('preflightWorkspace aprova tarefa dependente standalone sem projects/<slug> (repo na raiz)', async () => {
    const repoRoot = await makeStandaloneGitRepo(true)
    // Sentinela após o preflight: createSession lança para encerrar a execução
    // sem abrir o loop de polling — o assserto é a AUSÊNCIA do erro
    // project_setup_preflight_failed (preflight aprovou) e a sessão ter sido
    // criada (o ponto de chegada pós-preflight).
    const api: AnalystConsole = {
      createSession: vi.fn(async (): Promise<AnalystSession> => { throw new Error('SENTINELA_POS_PREFLIGHT') }),
      sendMessage: vi.fn(async () => {}),
      getSessionStatus: vi.fn(async () => ({ isComplete: true })),
    }
    const runner = new ConsoleAnalystRunner(api, { workspacePreflight: true, pollIntervalMs: 1 })
    const snapshot: TaskSnapshot = {
      taskId: DEPENDENTE_EXTERNAL_ID, title: 'Dependente', description: 'descrição',
      taskType: 'desenvolvimento', agentId: 'dev', projectSlug: SLUG,
      repoPath: repoRoot, projectLayout: 'standalone', status: 'planned', paused: false,
      terminal: false, analysisStartedAt: null, subtaskCount: 0,
    }

    await expect(runner.start(snapshot, 'exec-preflight-1')).rejects.toThrow('SENTINELA_POS_PREFLIGHT')
    expect(api.createSession).toHaveBeenCalledOnce()
  })

  it('caso negativo — bind ausente: falha com "bind ausente no compose" e setup nunca vira verified', async () => {
    const container = await mkdtemp(join(tmpdir(), 'setup-e2e-sem-bind-'))
    tempDirs.push(container)
    const missing = join(container, 'repo')
    const state: EstadoBanco = {
      setupStatus: 'queued', repoPath: missing, verifications: [],
    }
    const { pool, writes } = criarPool(state)
    const repository = new MySqlTaskCoordinatorRepository(pool)

    // persistAnalysis (caminho da análise): gate reprova com a mensagem canônica.
    await expect(
      repository.persistAnalysis(SETUP_EXTERNAL_ID, SETUP_EXECUTION_ID, verificationOutcome()),
    ).rejects.toThrow(/bind ausente no compose/)
    expect(state.setupStatus).toBe('failed')
    expect(state.verifications).toHaveLength(0)

    // reconcileSetupCompletion (caminho do consumer/sweeper): mesma razão, idempotente.
    const result = await reconcileSetupCompletion(pool, SLUG, { origin: 'test_e2e_negativo' })
    expect(result.outcome).toBe('failed')
    if (result.outcome === 'failed') {
      expect(result.reasons.some(r => r.includes('bind ausente no compose'))).toBe(true)
    }
    expect(state.verifications).toHaveLength(0)
    const failed = writes.filter(w => /SET setup_status='failed'/.test(String(w.sql)))
    expect(failed.length).toBeGreaterThanOrEqual(1)
    expect(String(failed[0].params[0])).toContain('bind ausente no compose')
    expect(String(failed[0].params[0])).toContain('INFRA.md')
  })
})
