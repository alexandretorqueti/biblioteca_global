// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { GerenteAgentesService } from '../gerenteagentes.service';

/**
 * task-p2-1298/2212 (B5): snapshotDetalheTarefa — provider do task_snapshot
 * (canal WS `task`). Reutiliza os builders REST existentes; a tarefa precisa
 * pertencer ao projeto do tenant (senão null → FORBIDDEN_SUBSCRIPTION).
 */
function novoService(mocks: {
  tarefa?: Record<string, unknown> | null;
  detalhe?: unknown;
  subtarefas?: unknown[];
  chat?: unknown[];
  eventos?: { eventos: unknown[] };
  operacoes?: unknown[];
  diagnostics?: unknown;
}) {
  const linhasTarefa = mocks.tarefa === null ? [] : [mocks.tarefa ?? { id: 42, projetoId: 7 }];
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => linhasTarefa),
        })),
      })),
    })),
  };
  const service = new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as never,
  );
  vi.spyOn(service as any, 'dbDoMotor').mockResolvedValue(db as never);
  vi.spyOn(service as any, 'motorDetailTarefa').mockResolvedValue(mocks.detalhe as never);
  vi.spyOn(service as any, 'listarSubtarefas').mockResolvedValue(mocks.subtarefas as never);
  vi.spyOn(service as any, 'listarChatTarefa').mockResolvedValue(mocks.chat as never);
  vi.spyOn(service as any, 'listarEventosTarefa').mockResolvedValue(mocks.eventos as never);
  vi.spyOn(service as any, 'listarOperacoesMotorTarefa').mockResolvedValue(mocks.operacoes as never);
  vi.spyOn(service as any, 'diagnosticoDeploy').mockResolvedValue(mocks.diagnostics as never);
  return service;
}

describe('GerenteAgentesService — snapshotDetalheTarefa (task-p2-1298/2212)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('monta o snapshot de detalhe com as seções do contrato §4.2', async () => {
    const service = novoService({
      tarefa: { id: 42, projetoId: 7 },
      detalhe: { motorId: 'task-p2-42', exists: true, task: { id: 42, title: 'Tarefa X', status: 'running' } },
      subtarefas: [{ id: 1, seq: 1, titulo: 'Sub 1', status: 'completed' }],
      chat: [{ id: 9, role: 'user', texto: 'Olá' }],
      eventos: { eventos: [{ id: 77, evento: 'started', ator: 'a', origem: 'usuario', payload: null, createdAt: new Date('2026-12-15T20:00:00Z') }] },
      operacoes: [{ operationId: 'op-1', phase: 'development', outcome: 'success', createdAt: new Date('2026-12-15T20:01:00Z') }],
      diagnostics: { canStart: true, pendingRequests: 0, reasons: [] },
    });

    const snapshot = await service.snapshotDetalheTarefa(640, 42);

    expect(snapshot).toMatchObject({
      projectId: 640,
      taskId: 42,
      task: { id: 42, title: 'Tarefa X', status: 'running' },
    });
    expect(snapshot?.subtasks).toHaveLength(1);
    expect(snapshot?.chat).toHaveLength(1);
    expect(snapshot?.history).toEqual([
      { id: 77, at: '2026-12-15T20:00:00.000Z', type: 'started', evento: 'started', ator: 'a', origem: 'usuario', payload: {} },
    ]);
    expect(snapshot?.activities).toEqual([
      { operationId: 'op-1', phase: 'development', outcome: 'success', createdAt: '2026-12-15T20:01:00.000Z' },
    ]);
    expect(snapshot?.diagnostics).toEqual([{ canStart: true, pendingRequests: 0, reasons: [] }]);
  });

  it('tarefa fora do projeto do tenant → null (FORBIDDEN_SUBSCRIPTION)', async () => {
    const service = novoService({ tarefa: null });
    await expect(service.snapshotDetalheTarefa(640, 999)).resolves.toBeNull();
  });

  it('falha parcial de uma seção não derruba o snapshot (best-effort)', async () => {
    const service = novoService({
      tarefa: { id: 42, projetoId: 7 },
      detalhe: { motorId: 'task-p2-42', exists: true, task: { id: 42, title: 'Tarefa X', status: 'running' } },
      subtarefas: [],
      chat: [],
      eventos: { eventos: [] },
      operacoes: [],
      diagnostics: null,
    });
    vi.spyOn(service as any, 'listarChatTarefa').mockRejectedValue(new Error('motor fora'));

    const snapshot = await service.snapshotDetalheTarefa(640, 42);

    expect(snapshot).not.toBeNull();
    expect(snapshot?.chat).toEqual([]);
    expect(snapshot?.task).toMatchObject({ id: 42 });
  });
});
