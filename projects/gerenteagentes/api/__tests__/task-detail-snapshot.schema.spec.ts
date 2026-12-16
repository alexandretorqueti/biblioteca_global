// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { taskDetailSnapshotSchema } from '@biblioteca-global/shared';

/**
 * task-p2-1298/2212: o snapshot que o gateway envia no subscribe do canal
 * task precisa passar pelo contrato zod compartilhado (o front valida no
 * handler do task_snapshot). Shape exatamente como o serviço o monta.
 */
describe('taskDetailSnapshotSchema — shape do snapshot de detalhe (task-p2-1298/2212)', () => {
  it('aceita o snapshot montado por snapshotDetalheTarefa', () => {
    const snapshot = {
      projectId: 640,
      taskId: 42,
      task: { id: 42, externalId: 'task-p2-42', titulo: 'Tarefa X', status: 'running', paused: false, projetoId: 7 },
      subtasks: [{ id: 1, seq: 1, titulo: 'Sub 1', status: 'completed', resultado: null }],
      activities: [{ operationId: 'op-1', phase: 'development', outcome: 'success', createdAt: '2026-12-15T20:01:00.000Z' }],
      diagnostics: [{ canStart: true, pendingRequests: 0, reasons: [] }],
      history: [{ id: 77, at: '2026-12-15T20:00:00.000Z', type: 'started', evento: 'started', ator: 'a', origem: 'usuario', payload: {} }],
      chat: [{ id: 9, role: 'user', texto: 'Olá', createdAt: '2026-12-15T20:02:00.000Z' }],
    };
    const parsed = taskDetailSnapshotSchema.parse(snapshot);
    expect(parsed.taskId).toBe(42);
    expect(parsed.projectId).toBe(640);
    expect(parsed.history).toHaveLength(1);
    expect(parsed.activities).toHaveLength(1);
  });

  it('aceita snapshot com seções vazias (tarefa sem operação/chat/histórico)', () => {
    const snapshot = {
      projectId: 640,
      taskId: 7,
      task: { id: 7, status: 'pending' },
      subtasks: [],
      activities: [],
      diagnostics: [],
      history: [],
      chat: [],
    };
    expect(() => taskDetailSnapshotSchema.parse(snapshot)).not.toThrow();
  });
});
