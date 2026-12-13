// @vitest-environment node
/**
 * Regressão — primitivas de bloqueio governado (auditoria Catálogo de Eventos,
 * 13/12/2026, migration 0129). Cobre o contrato das 7 primitivas novas:
 * idempotência (dedup), never-throws, roteamento de parâmetros e composição
 * via ActionExecutor (primitivas registradas no índice canônico).
 */
import { describe, expect, it, vi } from 'vitest'
import { ActionExecutor } from '../src/executor/ActionExecutor.js'
import { CatalogLoader } from '../src/catalog/CatalogLoader.js'
import { registerAllPrimitives, getPrimitiveByCode } from '../src/primitives/index.js'
import {
  blockTaskEntity,
  blockSubtaskEntity,
  deployBlockTask,
  deployBlockBatch,
  deployIsolateMembers,
  deployMemberConflictAnalysis,
  deployGateFailureIsolation,
} from '../src/primitives/governance-block.js'

interface FakeQuery {
  sql: string
  params: unknown[]
}

function fakePool(overrides: Array<{ match: RegExp; result: () => unknown }> = []) {
  const queries: FakeQuery[] = []
  const connection = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] })
      for (const override of overrides) {
        if (override.match.test(sql)) return override.result()
      }
      if (/INSERT INTO bloqueios/i.test(sql)) return [{ affectedRows: 1, insertId: 77 }]
      if (/SELECT id FROM bloqueios/i.test(sql)) return [[{ id: 77 }]]
      if (/SELECT b\.id, b\.tarefa_id/i.test(sql)) return [[{ id: 77, tarefa_id: 640 }]]
      if (/INSERT INTO motor_outbox/i.test(sql)) return [{ affectedRows: 1 }]
      if (/INSERT INTO tarefa_chats/i.test(sql)) return [{ affectedRows: 1, insertId: 91 }]
      return [{ affectedRows: 1 }]
    }),
  }
  const pool = {
    getConnection: vi.fn().mockResolvedValue(connection),
    query: vi.fn().mockImplementation((sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] })
      return [{ affectedRows: 1 }]
    }),
  }
  return { pool, connection, queries }
}

function baseContext(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-p1-100',
    subtaskId: null,
    executionId: 'exec-1',
    generation: 1,
    projectSlug: 'proj',
    repoPath: '/repo',
    worktreePath: '/repo',
    branchName: 'b',
    agentId: 'agent',
    db: null,
    ...overrides,
  } as any
}

describe('primitivas de bloqueio governado (0129)', () => {
  it('todas as 7 primitivas estão registradas no índice canônico', () => {
    for (const primitive of [blockTaskEntity, blockSubtaskEntity, deployBlockTask, deployBlockBatch, deployIsolateMembers, deployMemberConflictAnalysis, deployGateFailureIsolation]) {
      expect(getPrimitiveByCode(primitive.code)).toBe(primitive)
    }
  })

  describe('block_task_entity (D1/D4)', () => {
    it('grava bloqueio durável + TASK_BLOCKED no outbox + alerta, em transação própria', async () => {
      const { pool, connection, queries } = fakePool()
      const result = await blockTaskEntity.handler(baseContext({ pool, databaseTaskId: 640 }), {
        blockReason: 'provider_config_unresolved',
        blockCommand: 'SUBTASK_EXECUTION_REQUESTED',
        cause: 'Modelo sem provider derivável',
        evidence: '{"models":["qwen4"]}',
      })
      expect(result.success).toBe(true)
      expect((result.data as any).blocked).toBe(true)
      const sqls = queries.map(q => q.sql)
      expect(sqls.some(s => /INSERT INTO bloqueios/.test(s) && /NOT EXISTS/.test(s))).toBe(true)
      expect(sqls.some(s => /UPDATE tarefas SET status='blocked'/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO motor_outbox/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO tarefa_chats/.test(s))).toBe(true)
      expect(connection.commit).toHaveBeenCalled()
      expect(connection.rollback).not.toHaveBeenCalled()
    })

    it('redelivery com bloqueio ativo não duplica (affectedRows=0 → duplicate)', async () => {
      const { pool, connection } = fakePool([
        { match: /INSERT INTO bloqueios/, result: () => [{ affectedRows: 0, insertId: 0 }] },
      ])
      const result = await blockTaskEntity.handler(baseContext({ pool, databaseTaskId: 640 }), {
        blockReason: 'provider_config_unresolved',
      })
      expect(result.success).toBe(true)
      expect((result.data as any).duplicate).toBe(true)
      // Sem bloqueio novo: commit da transação vazia, nenhum outbox/chat.
      expect(connection.commit).toHaveBeenCalled()
    })

    it('sem pool no contexto → success=false com mensagem (never throws)', async () => {
      const result = await blockTaskEntity.handler(baseContext(), { blockReason: 'x' })
      expect(result.success).toBe(false)
      expect(result.message).toMatch(/pool/)
    })

    it('erro de DB vira success=false e rollback (never throws)', async () => {
      const { pool, connection } = fakePool([
        { match: /INSERT INTO bloqueios/, result: () => { throw new Error('DB connection lost') } },
      ])
      const result = await blockTaskEntity.handler(baseContext({ pool, databaseTaskId: 640 }), { blockReason: 'x' })
      expect(result.success).toBe(false)
      expect(result.message).toMatch(/DB connection lost/)
      expect(connection.rollback).toHaveBeenCalled()
    })
  })

  describe('block_subtask_entity (D3)', () => {
    it('bloqueia a subtarefa, emite TASK_BLOCKED e alerta com nextStep recomendado', async () => {
      const { pool, queries } = fakePool()
      const result = await blockSubtaskEntity.handler(baseContext({ pool, subtaskId: 42, taskId: 'task-p1-939' }), {
        blockReason: 'subtask_terminal_failure',
        cause: 'HTTP 504: Gateway Timeout',
        evidence: '{"messageId":"msg-1"}',
      })
      expect(result.success).toBe(true)
      const sqls = queries.map(q => q.sql)
      expect(sqls.some(s => /INSERT INTO bloqueios/.test(s) && /subtarefa_id/.test(s))).toBe(true)
      expect(sqls.some(s => /UPDATE subtarefas SET status='blocked'/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO motor_outbox/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO tarefa_chats/.test(s))).toBe(true)
    })

    it('sem subtaskId válido → success=false', async () => {
      const { pool } = fakePool()
      const result = await blockSubtaskEntity.handler(baseContext({ pool }), { blockReason: 'x' })
      expect(result.success).toBe(false)
      expect(result.message).toMatch(/subtaskId/)
    })
  })

  describe('deploy_block_task (D4)', () => {
    it('grava bloqueio por external_id + TASK_BLOCKED', async () => {
      const { pool, queries } = fakePool()
      const result = await deployBlockTask.handler(baseContext({ pool, taskId: 'task-p1-100' }), {
        reason: 'pre_deploy_gate_failed',
        detail: 'Gate falhou',
      })
      expect(result.success).toBe(true)
      const sqls = queries.map(q => q.sql)
      expect(sqls.some(s => /INSERT INTO bloqueios/.test(s) && /external_id/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO motor_outbox/.test(s))).toBe(true)
    })
  })

  describe('deploy_block_batch (D4)', () => {
    it('falha lote + requests e bloqueia cada tarefa', async () => {
      const { pool, queries } = fakePool()
      const result = await deployBlockBatch.handler(baseContext({ pool }), {
        batchId: 'batch-1',
        reason: 'Conflito de merge',
        tasks: [{ databaseTaskId: 101, taskId: 'task-a' }, { databaseTaskId: 102, taskId: 'task-b' }],
      })
      expect(result.success).toBe(true)
      expect((result.data as any).blockedCount).toBe(2)
      const sqls = queries.map(q => q.sql)
      expect(sqls.some(s => /UPDATE deploy_batches\s+SET status='failed'/.test(s))).toBe(true)
      expect(sqls.some(s => /UPDATE deploy_requests SET status='failed'/.test(s))).toBe(true)
      expect(sqls.filter(s => /INSERT INTO bloqueios/.test(s)).length).toBe(2)
    })

    it('sem batchId → success=false', async () => {
      const { pool } = fakePool()
      const result = await deployBlockBatch.handler(baseContext({ pool }), { reason: 'x' })
      expect(result.success).toBe(false)
    })
  })

  describe('deploy_isolate_members (D4)', () => {
    it('isola membros: request volta a pending + bloqueio + análise', async () => {
      const { pool, queries } = fakePool()
      const result = await deployIsolateMembers.handler(baseContext({ pool }), {
        batchId: 'batch-1',
        conflicts: [{ databaseTaskId: 101, taskCommit: 'abc123def456', conflictFiles: ['a.ts'], conflictExcerpt: 'conflito' }],
      })
      expect(result.success).toBe(true)
      expect((result.data as any).isolated).toBe(1)
      const sqls = queries.map(q => q.sql)
      expect(sqls.some(s => /UPDATE deploy_requests/.test(s) && /batch_id=NULL/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO bloqueios/.test(s) && /deploy_member_conflict/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT IGNORE INTO promotion_conflict_analyses/.test(s))).toBe(true)
    })

    it('sem conflitos → no-op success', async () => {
      const { pool } = fakePool()
      const result = await deployIsolateMembers.handler(baseContext({ pool }), { batchId: 'batch-1', conflicts: [] })
      expect(result.success).toBe(true)
      expect((result.data as any).isolated).toBe(0)
    })
  })

  describe('deploy_member_conflict_analysis (D4)', () => {
    it('grava bloqueio + análise idempotente por fingerprint', async () => {
      const { pool, queries } = fakePool()
      const result = await deployMemberConflictAnalysis.handler(baseContext({ pool }), {
        databaseTaskId: 101,
        batchId: 'batch-1',
        baseBranch: 'base',
        taskCommit: 'abc123def456',
        conflictFiles: ['a.ts'],
        conflictExcerpt: 'conflito',
      })
      expect(result.success).toBe(true)
      const sqls = queries.map(q => q.sql)
      expect(sqls.some(s => /INSERT INTO bloqueios/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT IGNORE INTO promotion_conflict_analyses/.test(s))).toBe(true)
    })

    it('sem databaseTaskId/batchId → success=false', async () => {
      const { pool } = fakePool()
      const result = await deployMemberConflictAnalysis.handler(baseContext({ pool }), { batchId: '' })
      expect(result.success).toBe(false)
    })
  })

  describe('deploy_gate_failure_isolation (D4)', () => {
    it('isola culpados, recompõe inocentes, falha lote e notifica no chat', async () => {
      const { pool, queries } = fakePool()
      const result = await deployGateFailureIsolation.handler(baseContext({ pool }), {
        batchId: 'batch-1',
        culprits: [{ databaseTaskId: 101, taskId: 'task-a' }],
        reason: 'Gate falhou',
        excerpt: 'build vermelho',
        evidence: [{ databaseTaskId: 101, evidencePath: 'src/a.ts', memberFile: 'a.ts' }],
      })
      expect(result.success).toBe(true)
      expect((result.data as any).isolated).toBe(1)
      const sqls = queries.map(q => q.sql)
      expect(sqls.some(s => /UPDATE deploy_requests/.test(s) && /status='failed'/.test(s))).toBe(true)
      expect(sqls.some(s => /UPDATE deploy_requests/.test(s) && /batch_id=NULL/.test(s))).toBe(true)
      expect(sqls.some(s => /UPDATE deploy_batches\s+SET status='failed'/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO bloqueios/.test(s) && /deploy_pre_gate_member_failed/.test(s))).toBe(true)
      expect(sqls.some(s => /INSERT INTO tarefa_chats/.test(s))).toBe(true)
    })

    it('sem culpados → no-op success', async () => {
      const { pool } = fakePool()
      const result = await deployGateFailureIsolation.handler(baseContext({ pool }), { batchId: 'batch-1', culprits: [] })
      expect(result.success).toBe(true)
      expect((result.data as any).isolated).toBe(0)
    })
  })

  describe('composição via ActionExecutor', () => {
    it('executa block_task_entity + log como ação composta (on_partial_failure continue)', async () => {
      const { pool } = fakePool()
      const loader = {
        load: vi.fn().mockResolvedValue({ events: [], patterns: [], actions: [], reactions: [] }),
        getActionById: vi.fn().mockResolvedValue({
          id: 1, code: 'A31_BLOCK_TASK_ENTITY', name: 'x', description: null,
          primitives: [{ primitive: 'block_task_entity' }, { primitive: 'log', params: { level: 'error' } }],
          onPartialFailure: 'continue', compensationActionId: null, isTerminal: false, version: 1, active: true,
        }),
      } as unknown as CatalogLoader
      const executor = new ActionExecutor({} as any, loader)
      registerAllPrimitives(executor)
      const result = await executor.execute(1, baseContext({ pool, databaseTaskId: 640 }) as any)
      expect(result.success).toBe(true)
      expect(result.primitivesExecuted).toEqual(['block_task_entity', 'log'])
    })
  })
})
