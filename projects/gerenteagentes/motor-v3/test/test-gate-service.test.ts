import { describe, expect, it, vi } from 'vitest'
import { TestGateService } from '../src/testing/TestGateService.js'
import type { TestFailureRecord, TestGateInput, TestRunResult } from '../src/testing/TestGateService.js'
import type { Pool, RowDataPacket } from 'mysql2/promise'

describe('TestGateService', () => {
  const service = new TestGateService({} as never)

  it('normaliza caminhos de worktrees e reconhece a mesma falha no baseline', () => {
    const baseline = service.parseFailures(`FAIL projects/app/test/example.test.ts > exemplo > falha\nAssertionError: expected 1 to be 2\n at /data/workspace/projects/agentes/x/worktrees/task/1/a1/projects/app/test/example.test.ts:10:2`)
    const after = service.parseFailures(`FAIL projects/app/test/example.test.ts > exemplo > falha\nAssertionError: expected 1 to be 2\n at /data/workspace/projects/agentes/y/worktrees/task/1/a1/projects/app/test/example.test.ts:10:2`)
    const result = service.compare(after, baseline)
    expect(result.newFailures).toHaveLength(0)
    expect(result.preExistingFailures).toHaveLength(1)
    expect(result.preExistingFailures[0]?.classification).toBe('pre_existing')
  })

  it('gera o mesmo fingerprint para a integração e o worktree da subtarefa', () => {
    const baseline = service.parseFailures(`FAIL projects/gerenteagentes/motor-v3/test/queue.test.ts\nError: Cannot find package 'amqplib' imported from /data/workspace/projects/agentes/gerenteagentes/worktrees/task-p6-861/integration/projects/gerenteagentes/motor-v3/src/queue/RabbitMqTransport.ts`)
    const after = service.parseFailures(`FAIL projects/gerenteagentes/motor-v3/test/queue.test.ts\nError: Cannot find package 'amqplib' imported from /data/workspace/projects/agentes/gerenteagentes/worktrees/task-p6-861/1172/a1/projects/gerenteagentes/motor-v3/src/queue/RabbitMqTransport.ts`)
    expect(after[0]?.fingerprint).toBe(baseline[0]?.fingerprint)
    expect(service.compare(after, baseline).newFailures).toHaveLength(0)
  })

  it('classifica falhas novas e resolvidas', () => {
    const baseline = service.parseFailures(`FAIL tests/old.test.ts > antigo\nError: erro antigo`)
    const after = service.parseFailures(`FAIL tests/new.test.ts > novo\nTypeError: erro novo`)
    const result = service.compare(after, baseline)
    expect(result.newFailures.map(failure => failure.suite)).toEqual(['tests/new.test.ts'])
    expect(result.resolvedFailures.map(failure => failure.suite)).toEqual(['tests/old.test.ts'])
  })

  it('transforma falha de setup sem suíte em fingerprint auditável', () => {
    const failures = service.parseFailures(`npm error command failed\nError: Cannot find module 'vitest'`)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ suite: 'test-setup', errorType: 'SetupFailure' })
  })

  // b3618 (task-p2-1160): o fallback "command failed" capturou um log de aplicação
  // em JSON (console.warn de deploy_base_sync_skipped emitido de propósito por teste
  // real-git) e reprovou o gate pre_deploy com status=passed, falhas=1.
  it('não confunde log estruturado de aplicação ({"event":...}) com falha de setup', () => {
    const telemetry = '{"event":"deploy_base_sync_skipped","baseBranch":"base-desenvolvimento","detail":"Command failed: git fetch --quiet origin base-desenvolvimento\\nfatal: \'origin\' does not appear to be a git repository\\nfatal: Could not read from remote repository.\\n\\nPlease make sure you have the correct access rights\\nand the repository exists.\\n"}'
    const failures = service.parseFailures(`stderr | test/deploy-consumer-hotspot-merge-realgit.test.ts > DeployConsumer.composeBatch > conflito NÃO-aditivo → fallback exato\n${telemetry}\n`)
    expect(failures).toEqual([])
  })

  it('mantém a falha real mesmo quando há telemetry JSON na saída', () => {
    const telemetry = '{"event":"deploy_base_sync_skipped","detail":"Command failed: git fetch --quiet origin base\\nfatal: \'origin\' does not appear to be a git repository"}'
    const failures = service.parseFailures(`${telemetry}\nError: Cannot find module 'vitest'`)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.normalizedMessage).toContain("Cannot find module 'vitest'")
  })

  it('classifica aumento de ocorrências como worsened', () => {
    const baseline = service.parseFailures(`FAIL tests/a.test.ts > caso\nError: boom`)
    const after = service.parseFailures(`FAIL tests/a.test.ts > caso\nError: boom\nFAIL tests/a.test.ts > caso\nError: boom`)
    const result = service.compare(after, baseline)
    expect(result.newFailures).toHaveLength(1)
    expect(result.newFailures[0]?.classification).toBe('worsened')
  })

  it('serializa execuções que usam o mesmo workspace', async () => {
    const entered: string[] = []
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve })
    class ObservableGate extends TestGateService {
      protected override async runExclusive(input: TestGateInput): Promise<TestRunResult> {
        entered.push(input.phase)
        if (input.phase === 'baseline') await firstBlocked
        return { id: 1, phase: input.phase, status: 'passed', comparisonStatus: 'not_compared', exitCode: 0,
          failures: [], newFailures: [], preExistingFailures: [], resolvedFailures: [], stdout: '', stderr: '' }
      }
    }
    const gate = new ObservableGate({} as never)
    const input = { projectId: 1, taskDatabaseId: 1, commitSha: 'abc', branchName: 'test',
      workspacePath: '/tmp/shared-worktree', buildCommand: 'npm ci', testCommand: 'npm test' } as const
    const first = gate.run({ ...input, phase: 'baseline' })
    await Promise.resolve()
    const second = gate.run({ ...input, phase: 'monitor_recovery' })
    await Promise.resolve()
    expect(entered).toEqual(['baseline'])
    releaseFirst()
    await Promise.all([first, second])
    expect(entered).toEqual(['baseline', 'monitor_recovery'])
  })

  it('derives comparisonStatus only from confirmed failures — flaky não terminaliza (task-p2-1175/s1710)', () => {
    const current = service.parseFailures(`FAIL suite-a.spec.ts > exemplo\nError: Cannot find module 'rxjs/operators'`)
    const baseline: TestFailureRecord[] = []
    expect(current).toHaveLength(1)
    const compared = service.compare(current, baseline, true)
    expect(compared.newFailures).toHaveLength(1)

    // Reexecução de confirmação: a falha não se reproduziu → zero confirmadas.
    // O gate NÃO pode terminalizar a subtarefa (comportamento antigo emitia
    // 'inconclusive' → SUBTASK_EXECUTION_FAILED sem regressão atribuível).
    const confirmedFingerprints = new Set<string>()
    const confirmedCount = compared.newFailures.filter(item => confirmedFingerprints.has(item.fingerprint)).length
    expect(service.deriveComparisonStatus(true, confirmedCount)).toBe('no_regression')

    // Falha nova confirmada na reexecução continua sendo regressão do DEV.
    expect(service.deriveComparisonStatus(true, compared.newFailures.length)).toBe('regression')

    // Sem baseline não há comparação.
    expect(service.deriveComparisonStatus(false, 0)).toBe('not_compared')
    expect(service.deriveComparisonStatus(false, 3)).toBe('not_compared')
  })

  it('mantém preexistentes registradas quando o único "novo" é flaky (task-p2-1175/s1710)', () => {
    const baseline = service.parseFailures(`FAIL suite-a.spec.ts > antigo\nError: erro antigo`)
    const current = service.parseFailures(
      `FAIL suite-a.spec.ts > antigo\nError: erro antigo\nFAIL suite-b.spec.ts > instável\nError: Cannot find module 'rxjs/operators'`,
    )
    let compared = service.compare(current, baseline, true)
    expect(compared.newFailures).toHaveLength(1)
    expect(compared.preExistingFailures).toHaveLength(1)
    // flaky: o único "novo" não confirmado é filtrado; nada resta para imputar
    compared = { ...compared, newFailures: compared.newFailures.filter(() => false) }
    expect(service.deriveComparisonStatus(true, compared.newFailures.length)).toBe('no_regression')
  })

  describe('dryRunTargetPool (incidente tarefa 1023: dry-run no banco do projeto)', () => {
    class ExposedGate extends TestGateService {
      public resolveTargetPool(projectId: number) {
        return this.dryRunTargetPool(projectId)
      }
    }

    function mockMotorPool(responses: unknown[][]): { pool: Pool; query: ReturnType<typeof vi.fn> } {
      const query = vi.fn()
      for (const response of responses) query.mockResolvedValueOnce([response, []] as [RowDataPacket[], unknown])
      return { pool: { query } as unknown as Pool, query }
    }

    it('usa o banco do projeto quando há mapeamento e schema provisionado', async () => {
      const { pool, query } = mockMotorPool([
        [{ plataforma_projeto_id: 8496 }],
        [{ SCHEMA_NAME: 'projeto_8496' }],
      ])
      const gate = new ExposedGate(pool)
      const target = await gate.resolveTargetPool(13)
      try {
        expect(target.owned).toBe(true)
        expect(target.pool).not.toBe(pool)
        const config = (target.pool as unknown as { pool: { config: { connectionConfig: { database: string } } } }).pool.config.connectionConfig
        expect(config.database).toBe('projeto_8496')
        expect(query.mock.calls[0]![0]).toContain('projetos_captados')
        expect(query.mock.calls[0]![1]).toEqual([13])
      } finally {
        if (target.owned) await target.pool.end().catch(() => undefined)
      }
    })

    it('mantém o pool do motor quando o projeto não tem plataforma_projeto_id', async () => {
      const { pool } = mockMotorPool([[{ plataforma_projeto_id: null }]])
      const gate = new ExposedGate(pool)
      const target = await gate.resolveTargetPool(12)
      expect(target.owned).toBe(false)
      expect(target.pool).toBe(pool)
    })

    it('mantém o pool do motor quando o banco do projeto ainda não foi provisionado', async () => {
      const { pool } = mockMotorPool([
        [{ plataforma_projeto_id: 9999 }],
        [],
      ])
      const gate = new ExposedGate(pool)
      const target = await gate.resolveTargetPool(99)
      expect(target.owned).toBe(false)
      expect(target.pool).toBe(pool)
    })

    it('mantém o pool do motor quando o projeto não existe em projetos_captados', async () => {
      const { pool } = mockMotorPool([[]])
      const gate = new ExposedGate(pool)
      const target = await gate.resolveTargetPool(1234)
      expect(target.owned).toBe(false)
      expect(target.pool).toBe(pool)
    })
  })

  describe('dryRunPoolForProjectSlug (incidente tarefa 1097: alvo pelo projeto da migration)', () => {
    class ExposedGate extends TestGateService {
      public resolveSlugPool(projectSlug: string) {
        return this.dryRunPoolForProjectSlug(projectSlug)
      }
    }

    function mockMotorPool(responses: unknown[][]): { pool: Pool; query: ReturnType<typeof vi.fn> } {
      const query = vi.fn()
      for (const response of responses) query.mockResolvedValueOnce([response, []] as [RowDataPacket[], unknown])
      return { pool: { query } as unknown as Pool, query }
    }

    it('abre o banco do projeto da migration quando há mapeamento e schema provisionado', async () => {
      const { pool, query } = mockMotorPool([
        [{ plataforma_projeto_id: 640 }],
        [{ SCHEMA_NAME: 'projeto_640' }],
      ])
      const gate = new ExposedGate(pool)
      const target = await gate.resolveSlugPool('gerenteagentes')
      try {
        expect(target).not.toBeNull()
        expect(target!.owned).toBe(true)
        expect(target!.pool).not.toBe(pool)
        const config = (target!.pool as unknown as { pool: { config: { connectionConfig: { database: string } } } }).pool.config.connectionConfig
        expect(config.database).toBe('projeto_640')
        expect(query.mock.calls[0]![0]).toContain('WHERE slug = ?')
        expect(query.mock.calls[0]![1]).toEqual(['gerenteagentes'])
      } finally {
        if (target?.owned) await target.pool.end().catch(() => undefined)
      }
    })

    it('retorna null quando o slug não tem plataforma_projeto_id (executor mantém o pool do construtor)', async () => {
      const { pool } = mockMotorPool([[{ plataforma_projeto_id: null }]])
      const gate = new ExposedGate(pool)
      expect(await gate.resolveSlugPool('desconhecido')).toBeNull()
    })

    it('retorna null quando o banco do projeto ainda não foi provisionado', async () => {
      const { pool } = mockMotorPool([
        [{ plataforma_projeto_id: 9999 }],
        [],
      ])
      const gate = new ExposedGate(pool)
      expect(await gate.resolveSlugPool('projeto-novo')).toBeNull()
    })

    it('retorna null quando o slug não existe em projetos_captados', async () => {
      const { pool } = mockMotorPool([[]])
      const gate = new ExposedGate(pool)
      expect(await gate.resolveSlugPool('inexistente')).toBeNull()
    })
  })
})
// @vitest-environment node
