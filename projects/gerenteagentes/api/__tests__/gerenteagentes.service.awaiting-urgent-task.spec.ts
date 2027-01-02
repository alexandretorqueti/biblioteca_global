// @vitest-environment node
/**
 * task-p2-1450 caso 1420 (subtarefa 2/2622): exposição do motivo
 * `awaiting_urgent_task` nas respostas da API (tarefas-com-status e
 * motor-detail) a partir da PROJEÇÃO DO MOTOR — o service não re-derive a
 * regra, só consome `urgentDrainWaits` × `capacityWaitQueue` do by-status.
 *
 * Cobre os critérios de aceite:
 *  - retenção por dreno + lock urgente vivo (projeção no by-status) → payload
 *    de tarefas-com-status traz `awaitingUrgentTask` com waitingForTaskId /
 *    lockedBy / since / urgentTitle; motor-detail idem;
 *  - sem lock urgente (by-status sem `urgentDrainWaits`, motor legado) → campo
 *    `null` em ambas as respostas;
 *  - mudança estritamente aditiva: shape anterior segue válido (nenhum campo
 *    existente removido/renomeado — asserção de chaves + valores legados);
 *  - paridade com a fonte do motor: `AWAITING_URGENT_TASK_REASON` e os códigos
 *    de retenção por dreno batem com `isDrainRetentionRow`/
 *    `AWAITING_URGENT_TASK_REASON` de motor-v3 (a API não importa motor-v3 em
 *    runtime; só o teste compara — padrão setup-reverify-paridade.spec.ts);
 *  - parse defensivo: payload inesperado nunca lança e degrada para null.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { IncomingMessage } from 'node:http';

// O teste de paridade carrega UrgentDrainWaitVisibility (que value-importa
// DeployRepository) — mesmo mock de child_process usado pelo teste do motor
// (urgent-drain-wait-visibility-1450.test.ts) para o boot não tocar processos.
vi.mock('node:child_process', () => {
  type Callback = (error: Error | null, result: { stdout: string; stderr: string }) => void;
  const execFile = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb?: Callback) => {
    if (cb) cb(null, { stdout: '', stderr: '' });
  });
  return { default: { execFile }, execFile };
});

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', () => ({ request: vi.fn() }));

import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { GerenteAgentesService } from '../gerenteagentes.service';
import {
  AWAITING_URGENT_TASK_REASON,
  DRAIN_RETENTION_REASON_CODES,
  motivoAguardandoUrgenteParaTarefa,
  parsearProjeccaoAguardandoUrgente,
} from '../awaiting-urgent-task-view';
// Paridade com a fonte única do motor (só em teste — doutrina CJS/ESM do repo,
// mesmo padrão de deploy-bloco-paridade.spec.ts).
import {
  AWAITING_URGENT_TASK_REASON as MOTOR_REASON,
  buildAwaitingUrgentProjection,
  isDrainRetentionRow,
} from '../../motor-v3/src/status/UrgentDrainWaitVisibility';

const URGENT_OWNER = 'urgente-task-p2-1413-deploy-fix';

/** Motivo como o motor serializa no by-status (UrgentDrainWaitProjection). */
const PROJECAO_MOTOR = {
  reasonCode: 'awaiting_urgent_task',
  details: {
    waitingForTaskId: 'task-p2-1413-deploy-fix',
    lockedBy: URGENT_OWNER,
    since: '2026-12-30T15:58:00.000Z',
    urgentTitle: 'Corrigir dreno do deploy da urgente',
  },
};

/** Fila de retenção do by-status: a tarefa 1420 está segurada por dreno. */
const FILA_DRENO = [{
  taskId: 1420,
  externalId: 'task-p2-1420',
  phase: 'dispatch',
  reasonCode: 'deploy_drain',
  limitScope: 'project',
  limitValue: 1,
  provider: null,
  since: '2026-12-30T16:06:00.000Z',
  retryAt: null,
  setupState: null,
  setupError: null,
  detail: null,
}];

function byStatusComDreno() {
  return JSON.stringify({
    executions: [],
    capacityWaitQueue: FILA_DRENO,
    capacityWaitVisible: true,
    urgentDrainWaits: [PROJECAO_MOTOR],
  });
}

/** Payload legado do by-status (pré-subtarefa 1): sem `urgentDrainWaits`. */
function byStatusLegado() {
  return JSON.stringify({
    executions: [],
    capacityWaitQueue: FILA_DRENO,
    capacityWaitVisible: true,
  });
}

// ---------------------------------------------------------------------------
// Mock de HTTP roteado por path: /api/motor/tasks/by-status × task individual
// ---------------------------------------------------------------------------

interface Captura {
  options: Record<string, unknown>;
}

let capturas: Captura[] = [];
let bodyPorPath: Record<string, string>;
let statusPorPath: Record<string, number> = {};

function montarRequestMock(): ReturnType<typeof vi.fn> {
  return vi.fn((options: Record<string, unknown>, callback: (res: IncomingMessage) => void) => {
    const path = String(options.path ?? '');
    capturas.push({ options });
    const body = bodyPorPath[path] ?? bodyPorPath['*'] ?? '{}';
    const status = statusPorPath[path] ?? 200;
    const request = {
      on: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };
    const res = {
      setEncoding: vi.fn(),
      statusCode: status,
      on: vi.fn((evento: string, handler: (chunk?: string) => void) => {
        if (evento === 'data') setImmediate(() => handler(body));
        else if (evento === 'end') setImmediate(() => handler());
      }),
    } as unknown as IncomingMessage;
    setImmediate(() => callback(res));
    return request;
  });
}

beforeEach(() => {
  vi.mocked(httpsRequest).mockReset();
  vi.mocked(httpRequest).mockReset();
  capturas = [];
  statusPorPath = {};
  bodyPorPath = { '*': '{}' };
  vi.mocked(httpsRequest).mockImplementation(montarRequestMock() as never);
  vi.mocked(httpRequest).mockImplementation(montarRequestMock() as never);
});

// ---------------------------------------------------------------------------
// Service — listagem tarefas-com-status
// ---------------------------------------------------------------------------

function serviceListagem(): GerenteAgentesService {
  const configService = {
    get: (chave: string) =>
      chave === 'MOTOR_VERSION' ? 'v3' : chave === 'MOTOR_API_PORT' ? '3010' : undefined,
  } as unknown as ConfigService;
  const fakeDb = {
    select: (campos?: Record<string, unknown>) => campos
      ? { from: () => ({ where: () => Promise.resolve([]) }) }
      : {
          from: () => ({
            where: () => ({
              orderBy: () => Promise.resolve([
                { id: 1420, projetoId: 640, externalId: 'task-p2-1420', titulo: 'Retida pelo dreno', status: 'planned', dependsOnTaskId: null, origemProjetoId: null },
                { id: 1499, projetoId: 640, externalId: 'task-p2-1499', titulo: 'Tarefa sem retenção', status: 'planned', dependsOnTaskId: null, origemProjetoId: null },
              ]),
            }),
          }),
        },
    execute: async () => [[], []],
  };
  return new GerenteAgentesService(
    { obter: () => Promise.resolve(fakeDb) } as never,
    {} as never,
    {} as never,
    configService,
  );
}

describe('tarefas-com-status — awaitingUrgentTask (projeção do motor, campo aditivo)', () => {
  it('retenção por dreno + lock urgente vivo → payload traz o motivo na tarefa retida', async () => {
    bodyPorPath = {
      '*': JSON.stringify({ status: 'planned', subtasks: [] }),
      '/api/motor/tasks/by-status': byStatusComDreno(),
    };
    const service = serviceListagem();

    const resultado = await service.listarTarefasComStatusCalculado(
      { id: 640, slug: 'gerenteagentes' } as never,
    );

    const retida = resultado.find((t) => t.id === 1420);
    expect(retida).toBeDefined();
    expect(retida?.awaitingUrgentTask).toEqual({
      reasonCode: AWAITING_URGENT_TASK_REASON,
      waitingForTaskId: 'task-p2-1413-deploy-fix',
      lockedBy: URGENT_OWNER,
      since: '2026-12-30T15:58:00.000Z',
      urgentTitle: 'Corrigir dreno do deploy da urgente',
    });
    // Tarefa fora da fila de retenção não recebe o aviso (level-triggered).
    const livre = resultado.find((t) => t.id === 1499);
    expect(livre?.awaitingUrgentTask).toBeNull();
    // Uma única chamada de by-status para toda a listagem (não é por tarefa).
    const chamadasByStatus = capturas.filter((c) => String(c.options.path) === '/api/motor/tasks/by-status');
    expect(chamadasByStatus).toHaveLength(1);
  });

  it('sem lock urgente (by-status legado, sem urgentDrainWaits) → awaitingUrgentTask null e shape anterior intacto', async () => {
    bodyPorPath = {
      '*': JSON.stringify({ status: 'planned', subtasks: [{ seq: 1 }], capacityWait: { phase: 'dispatch' } }),
      '/api/motor/tasks/by-status': byStatusLegado(),
    };
    const service = serviceListagem();

    const resultado = await service.listarTarefasComStatusCalculado(
      { id: 640, slug: 'gerenteagentes' } as never,
    );

    const retida = resultado.find((t) => t.id === 1420);
    expect(retida?.awaitingUrgentTask).toBeNull();
    // Regression de contrato: consumidores antigos veem o shape de antes.
    expect(retida?.status).toBe('planned');
    expect(retida?.subtaskCount).toBe(1);
    expect(retida?.capacityWait).toEqual({ phase: 'dispatch' });
    expect(retida?.contextMetrics).toEqual({ toolResultCharsTotal: null, estimatedPromptTokensMax: null });
    for (const chave of ['id', 'externalId', 'titulo', 'status', 'subtaskCount', 'capacityWait', 'dependsOnTaskIds']) {
      expect(chave in (retida ?? {})).toBe(true);
    }
  });

  it('motor do by-status offline/erro → listagem sobrevive com motivo null (fail-open)', async () => {
    bodyPorPath = { '*': JSON.stringify({ status: 'planned', subtasks: [] }) };
    statusPorPath = { '/api/motor/tasks/by-status': 500 };
    const service = serviceListagem();

    const resultado = await service.listarTarefasComStatusCalculado(
      { id: 640, slug: 'gerenteagentes' } as never,
    );

    expect(resultado).toHaveLength(2);
    expect(resultado.every((t) => t.awaitingUrgentTask === null)).toBe(true);
  });

  it('fallback do motor por tarefa (erro) mantém awaitingUrgentTask presente (null ou motivo)', async () => {
    bodyPorPath = {
      '*': 'NAO-JSON', // cai no ramo de fallback (status 'planned')
      '/api/motor/tasks/by-status': byStatusComDreno(),
    };
    const service = serviceListagem();

    const resultado = await service.listarTarefasComStatusCalculado(
      { id: 640, slug: 'gerenteagentes' } as never,
    );

    const retida = resultado.find((t) => t.id === 1420);
    expect(retida?.status).toBe('planned');
    // Ramo de fallback também consultou a projeção do motor → aviso visível.
    expect((retida?.awaitingUrgentTask as Record<string, unknown>).reasonCode).toBe(AWAITING_URGENT_TASK_REASON);
  });
});

// ---------------------------------------------------------------------------
// Service — motor-detail
// ---------------------------------------------------------------------------

/** Títulos/status das tarefas dependidas (mock estável, padrão motor-detail.spec). */
const DEPENDENCIAS_TAREFAS = [{ id: 3, titulo: 'Tarefa depende três' }];
const STATUS_DEPENDE = [{ taskId: 3, status: 'running' }];

function serviceDetail(tarefaRow?: Record<string, unknown>): GerenteAgentesService {
  let orderedSelects = 0;
  const task = { id: 1420, externalId: 'task-p2-1420', titulo: 'Retida pelo dreno', ...(tarefaRow ?? {}) };
  const subtaskRows = [
    { id: 10, seq: 1, titulo: 'Pendente', status: 'pending', deliverCount: 0, resultado: null, scope: null, acceptanceCriteria: null, workspaceStatus: null, workspaceBranch: null, workspaceCommitSha: null, correctionForSubtaskId: null, tentativas: 0 },
  ];
  const db = {
    select: () => ({ from: () => ({ where: (where?: unknown) => {
      const w = where as { queryChunks?: Array<{ queryChunks?: unknown[] }> } | null;
      const flat = (w?.queryChunks ?? []).flatMap((c) => c?.queryChunks ?? [c]);
      const tabelas = flat
        .map((c) => (c as { table?: { name?: string; [k: symbol]: string } } | null)?.table)
        .map((t) => (t ? String(t[Symbol.for('drizzle:Name')] ?? t.name ?? '') : ''))
        .filter(Boolean);
      const ehInArray = flat.some((c) => Array.isArray(c) && c.length > 0);
      const isDependenciasLigacoes = tabelas.includes('tarefa_dependencias');
      const isDependenciasTarefas = tabelas.includes('tarefas') && ehInArray;
      const resultado = isDependenciasLigacoes ? [] : isDependenciasTarefas ? DEPENDENCIAS_TAREFAS : [task];
      return {
        then: (onfulfilled: (valor: unknown) => void) => void Promise.resolve(resultado).then(onfulfilled),
        toQuery: () => ({ sql: '', params: [] }),
        limit: () => Promise.resolve([task]),
        groupBy: () => Promise.resolve([]),
        orderBy: () => {
          const n = ++orderedSelects;
          return Promise.resolve(n === 1 ? subtaskRows : []);
        },
      };
    } }) }),
    execute: vi.fn(async () => [STATUS_DEPENDE, []]),
  };
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : key === 'MOTOR_API_PORT' ? '3010' : undefined) } as unknown as ConfigService;
  return new GerenteAgentesService({ obter: () => Promise.resolve(db) } as never, {} as never, {} as never, config);
}

type IDetailMotorCompleto = {
  motorId: string;
  exists: true;
  task: Record<string, unknown>;
};

describe('motor-detail — awaitingUrgentTask (campo aditivo)', () => {
  it('lock urgente vivo segurando dreno da tarefa → task.awaitingUrgentTask com o motivo', async () => {
    bodyPorPath = {
      '/api/motor/task/task-p2-1420': JSON.stringify({ id: 'task-p2-1420', status: 'planned' }),
      '/api/motor/tasks/by-status': byStatusComDreno(),
    };
    const service = serviceDetail();

    const detalhe = await service.motorDetailTarefa({} as never, 1420) as unknown as IDetailMotorCompleto;

    expect(detalhe.exists).toBe(true);
    expect(detalhe.task.awaitingUrgentTask).toEqual({
      reasonCode: AWAITING_URGENT_TASK_REASON,
      waitingForTaskId: 'task-p2-1413-deploy-fix',
      lockedBy: URGENT_OWNER,
      since: '2026-12-30T15:58:00.000Z',
      urgentTitle: 'Corrigir dreno do deploy da urgente',
    });
    // Campos legados do detalhe permanecem presentes.
    expect(detalhe.task.status).toBe('planned');
    expect('capacityWait' in detalhe.task).toBe(true);
    expect('recoveryEligibility' in detalhe.task).toBe(true);
    expect('planReview' in detalhe.task).toBe(true);
  });

  it('sem lock urgente (by-status legado) → task.awaitingUrgentTask null', async () => {
    bodyPorPath = {
      '/api/motor/task/task-p2-1420': JSON.stringify({ id: 'task-p2-1420', status: 'planned' }),
      '/api/motor/tasks/by-status': byStatusLegado(),
    };
    const service = serviceDetail();

    const detalhe = await service.motorDetailTarefa({} as never, 1420) as unknown as IDetailMotorCompleto;

    expect(detalhe.task.awaitingUrgentTask).toBeNull();
  });

  it('tarefa fora da fila de retenção → null mesmo com lock urgente vivo', async () => {
    bodyPorPath = {
      '/api/motor/task/task-p2-1499': JSON.stringify({ id: 'task-p2-1499', status: 'running' }),
      '/api/motor/tasks/by-status': byStatusComDreno(),
    };
    const service = serviceDetail({ id: 1499, externalId: 'task-p2-1499', titulo: 'Tarefa sem retenção' });

    const detalhe = await service.motorDetailTarefa({} as never, 1499) as unknown as IDetailMotorCompleto;

    expect(detalhe.task.awaitingUrgentTask).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Módulo puro — parse da projeção e paridade com o motor
// ---------------------------------------------------------------------------

describe('parsearProjeccaoAguardandoUrgente — interpretação do wire do motor', () => {
  it('indexa a fila por taskId e externalId apenas para retenções de dreno', () => {
    const payload = {
      capacityWaitQueue: [
        ...FILA_DRENO,
        { taskId: 7, externalId: 'task-7', reasonCode: 'deploy_swap' },
        { taskId: 8, externalId: 'task-8', reasonCode: 'project_limit' },
      ],
      urgentDrainWaits: [PROJECAO_MOTOR],
    };
    const projecao = parsearProjeccaoAguardandoUrgente(payload);
    expect(motivoAguardandoUrgenteParaTarefa(projecao, 1420, null)?.lockedBy).toBe(URGENT_OWNER);
    expect(motivoAguardandoUrgenteParaTarefa(projecao, null, 'task-p2-1420')?.waitingForTaskId).toBe('task-p2-1413-deploy-fix');
    expect(motivoAguardandoUrgenteParaTarefa(projecao, 7, null)).not.toBeNull();
    // project_limit NÃO é retenção por dreno — família de capacidade, não daqui.
    expect(motivoAguardandoUrgenteParaTarefa(projecao, 8, null)).toBeNull();
  });

  it('payload sem urgentDrainWaits (motor legado) ou fila vazia → projeção vazia', () => {
    expect(parsearProjeccaoAguardandoUrgente({ capacityWaitQueue: FILA_DRENO }).porTaskId.size).toBe(0);
    expect(parsearProjeccaoAguardandoUrgente({ urgentDrainWaits: [], capacityWaitQueue: FILA_DRENO }).porTaskId.size).toBe(0);
    expect(parsearProjeccaoAguardandoUrgente({ urgentDrainWaits: [PROJECAO_MOTOR] }).porTaskId.size).toBe(0);
  });

  it('shape inesperado nunca lança e degrada para vazio', () => {
    for (const payload of [null, undefined, 42, 'x', {}, { urgentDrainWaits: {} }, { urgentDrainWaits: [null], capacityWaitQueue: FILA_DRENO }]) {
      expect(() => parsearProjeccaoAguardandoUrgente(payload)).not.toThrow();
      expect(parsearProjeccaoAguardandoUrgente(payload).porTaskId.size).toBe(0);
    }
  });
});

describe('paridade com a fonte única do motor (motor-v3/src/status/UrgentDrainWaitVisibility)', () => {
  it('rótulo do motivo é idêntico ao constants do motor', () => {
    expect(AWAITING_URGENT_TASK_REASON).toBe(MOTOR_REASON);
  });

  it('cada código de retenção que a API indexa é reconhecido como dreno pelo motor, e códigos fora da lista não são', () => {
    expect([...DRAIN_RETENTION_REASON_CODES].sort()).toEqual(['deploy_drain', 'deploy_swap']);
    // RetentionRow do motor estende RowDataPacket (índice explícito) — o
    // fixture é o mesmo shape serializado do by-status; cast local mantém o
    // teste fiel sem depender dos tipos internos do mysql2.
    type LinhaRetencao = Parameters<typeof isDrainRetentionRow>[0];
    const linha = (reasonCode: string): LinhaRetencao =>
      ({ taskId: 1, externalId: 't', reasonCode, since: null, terminalStatus: null }) as LinhaRetencao;
    for (const reasonCode of DRAIN_RETENTION_REASON_CODES) {
      expect(isDrainRetentionRow(linha(reasonCode))).toBe(true);
    }
    for (const reasonCode of ['project_limit', 'provider_limit', 'global_limit', 'setup_pending', '']) {
      expect(isDrainRetentionRow(linha(reasonCode))).toBe(false);
      expect(motivoAguardandoUrgenteParaTarefa(
        parsearProjeccaoAguardandoUrgente({
          capacityWaitQueue: [{ taskId: 1, externalId: 't', reasonCode }],
          urgentDrainWaits: [PROJECAO_MOTOR],
        }),
        1,
        null,
      )).toBeNull();
    }
  });

  it('motivo gerado pelo motor (buildAwaitingUrgentProjection) é normalizado sem perda pela API', () => {
    const wire = buildAwaitingUrgentProjection({
      lockedBy: URGENT_OWNER,
      urgentExternalId: 'task-p2-1413-deploy-fix',
      since: new Date('2026-12-30T15:58:00Z'),
    });
    const projecao = parsearProjeccaoAguardandoUrgente({
      capacityWaitQueue: FILA_DRENO,
      urgentDrainWaits: [wire],
    });
    const motivo = motivoAguardandoUrgenteParaTarefa(projecao, 1420, 'task-p2-1420');
    expect(motivo).toEqual({
      reasonCode: MOTOR_REASON,
      waitingForTaskId: 'task-p2-1413-deploy-fix',
      lockedBy: URGENT_OWNER,
      since: '2026-12-30T15:58:00.000Z',
      urgentTitle: null,
    });
  });
});
