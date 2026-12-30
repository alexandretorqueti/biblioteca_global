// @vitest-environment node
/**
 * Geração Macro F1 (task-p2-1056, subtarefa 5) — aprovação do plano e
 * materialização de tarefas (docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md §3.2/§4):
 * - approve materializa em transação única: cadeia topológica linear
 *   (depends_on_task_id), external_id macro-<slug>-<n> idempotente,
 *   roteamento por executor, auto_start conforme o plano (com a cabeça da
 *   cadeia sempre normalizada para true — incidente 27/11/2026), lacunas_biblioteca,
 *   ESPEC-CRUD.md, events/outboxes e chat do projeto;
 * - reject não cria nada; revise volta a running com feedback;
 * - requerAgenteDedicado=false + tarefa agente-projeto → 422 sem criar nada;
 * - estado inválido → 409.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { externalIdMacroTarefa } from '../macro-plan';

import { GerenteAgentesService } from '../gerenteagentes.service';
import {
  tarefas,
  tarefaDependencias,
  tarefaEventos,
  projetoChats,
  projetosCaptados,
  geracoesProjeto,
  lacunasBiblioteca,
  motorOutbox,
  realtimeEventOutbox,
  projetoMotorConfig,
  funcionalidades,
} from '../../schema';

const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn(async (..._args: unknown[]) => undefined),
  writeFile: vi.fn(async (..._args: unknown[]) => undefined),
  existsSync: vi.fn(() => false),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    mkdir: fsMocks.mkdir,
    writeFile: fsMocks.writeFile,
    default: { ...actual, mkdir: fsMocks.mkdir, writeFile: fsMocks.writeFile },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    existsSync: fsMocks.existsSync,
    default: { ...actual, existsSync: fsMocks.existsSync },
  };
});

// ---------------------------------------------------------------------------
// Fixture de plano válido no contrato §5 (forma "plano", normalizada).
// ---------------------------------------------------------------------------
function planoFixture(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'plano',
    classificacaoSistema: 'misto',
    requerAgenteDedicado: true,
    requisitos: [
      { id: 'REQ-F-001', texto: 'Cadastro de clientes', origem: '§1', classificacao: 'crud' },
      { id: 'REQ-F-002', texto: 'Painel personalizado', origem: '§2', classificacao: 'custom' },
      { id: 'REQ-F-003', texto: 'Exportação fiscal', origem: '§3', classificacao: 'lacuna' },
    ],
    especificacaoCrud: {
      entidades: [
        { nome: 'Cliente', campos: ['nome', 'cpf'], mascarasValidacoes: ['CPF 000.000.000-00'], menu: 'Cadastros' },
      ],
      observacoes: 'Entidade raiz do projeto.',
    },
    tarefas: [
      {
        seq: 1,
        titulo: 'Modelo de dados e CRUD base',
        objetivo: 'Definir entidades e telas CRUD padrão',
        escopo: 'Entra: schema/config. Não entra: telas custom.',
        aceite: ['config.ts gerado a partir do ESPEC-CRUD.md', 'CRUD de Cliente funcional'],
        requisitos: ['REQ-F-001'],
        executor: 'biblioteca-global',
        depende_de: [],
        auto_start: true,
        risco: 'baixo',
      },
      {
        seq: 2,
        titulo: 'Painel personalizado de acompanhamento',
        objetivo: 'Tela custom do projeto',
        escopo: 'Entra: painel. Não entra: relatórios fiscais.',
        aceite: ['Painel renderiza dados do projeto'],
        requisitos: ['REQ-F-002'],
        executor: 'agente-projeto',
        depende_de: [1],
        auto_start: false,
        risco: 'medio',
      },
    ],
    matrizCobertura: [
      { req: 'REQ-F-001', cobertoPor: 'tarefa:1' },
      { req: 'REQ-F-002', cobertoPor: 'tarefa:2' },
      { req: 'REQ-F-003', cobertoPor: 'fora_de_fase', justificativa: 'lacuna da biblioteca' },
    ],
    lacunas: [],
    lacunasBiblioteca: [
      { funcionalidade: 'Exportação fiscal', req: 'REQ-F-003', contexto: 'Biblioteca não cobre nativamente' },
    ],
    riscos: [],
    foraDeFase: [{ req: 'REQ-F-003', motivo: 'lacuna da biblioteca registrada' }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Banco fake: roteia selects por tabela com fila de respostas e captura
// inserts/updates (padrão dos specs existentes em api/__tests__).
// ---------------------------------------------------------------------------
interface CenarioOpts {
  geracaoStatus?: string;
  tasks?: unknown;
  tarefasExistentes?: Array<Record<string, unknown>>;
  lacunasExistentes?: Array<Record<string, unknown>>;
  /** Linhas pré-existentes da tabela funcionalidades (task-p2-1363/2401). */
  funcionalidadesExistentes?: Array<Record<string, unknown>>;
  /** Lança erro no N-ésimo insert de tarefa (simula falha no meio da transação). */
  falharInsertTarefaNo?: number;
  biblioteca?: Record<string, unknown> | null;
  motorConfig?: Array<Record<string, unknown>>;
  geracaoExiste?: boolean;
}

function montarCenario(opts: CenarioOpts = {}) {
  const projetoCaptado = { id: 7, slug: 'gestao-tarefas', nome: 'Gestão de Tarefas Global' };
  const geracao = {
    id: 33,
    projetoId: 7,
    status: opts.geracaoStatus ?? 'awaiting_approval',
    tasks: opts.tasks ?? planoFixture(),
    feedback: null,
  };
  const biblioteca =
    opts.biblioteca === undefined ? { id: 3, slug: 'biblioteca-global', ativo: true } : opts.biblioteca;
  const motorConfig = opts.motorConfig ?? [{ repoPath: '/repo/projects/gestao-tarefas' }];

  const filas = new Map<unknown, Array<Array<Record<string, unknown>>>>();
  filas.set(projetosCaptados, [[projetoCaptado], biblioteca ? [biblioteca] : []]);
  filas.set(geracoesProjeto, [opts.geracaoExiste === false ? [] : [geracao]]);
  filas.set(tarefas, [opts.tarefasExistentes ?? []]);
  filas.set(projetoMotorConfig, [motorConfig]);
  filas.set(lacunasBiblioteca, [opts.lacunasExistentes ?? []]);
  filas.set(funcionalidades, [opts.funcionalidadesExistentes ?? []]);

  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const updates: Array<{ table: unknown; set: Record<string, unknown> }> = [];
  let tarefaIdSeq = 101;
  let funcionalidadeIdSeq = 1;
  let insercoesTarefa = 0;

  const consumir = (table: unknown): Array<Record<string, unknown>> => {
    const fila = filas.get(table);
    return fila && fila.length > 0 ? fila.shift()! : [];
  };

  const roteador: any = {
    select: (_cols?: unknown) => ({
      from: (table: unknown) => ({
        where: (_cond?: unknown) => {
          const rows = consumir(table);
          return Object.assign(Promise.resolve(rows), {
            limit: async (_n?: number) => rows,
            orderBy: async () => rows,
          });
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>) => {
        if (table === tarefas) {
          insercoesTarefa += 1;
          if (opts.falharInsertTarefaNo === insercoesTarefa) {
            throw new Error('falha simulada no insert de tarefa');
          }
        }
        inserts.push({ table, values });
        if (table === tarefas) return [{ insertId: tarefaIdSeq++ }];
        if (table === funcionalidades) return [{ insertId: funcionalidadeIdSeq++ }];
        return [{ insertId: 1 }];
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        updates.push({ table, set: values });
        return { where: async (_cond?: unknown) => undefined };
      },
    }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(roteador),
  };

  const config = { get: (_key: string) => undefined } as unknown as ConfigService;
  const service = new GerenteAgentesService(
    { obter: () => Promise.resolve(roteador) } as never,
    {} as never,
    {} as never,
    config,
  );

  const insertsNaTabela = (table: unknown) => inserts.filter((item) => item.table === table);
  const updatesNaTabela = (table: unknown) => updates.filter((item) => item.table === table);

  return { service, inserts, updates, insertsNaTabela, updatesNaTabela, geracao, projetoCaptado };
}

const projetoToken = { id: 640, slug: 'gerenteagentes' } as never;

function chamarAprovacao(service: GerenteAgentesService, input: Record<string, unknown> = {}) {
  return service.aprovarGeracaoProjeto(projetoToken, 7, 33, {
    decisao: 'approve',
    ator: 'alexandre@globaltecnologia.net',
    ...input,
  } as never);
}

beforeEach(() => {
  fsMocks.mkdir.mockClear();
  fsMocks.writeFile.mockClear();
  fsMocks.existsSync.mockClear();
});

describe('GerenteAgentesService.aprovarGeracaoProjeto — approve (materialização §4)', () => {
  it('materializa tarefas em cadeia topológica linear com roteamento por executor', async () => {
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario();

    const resultado: any = await chamarAprovacao(service);

    expect(resultado.status).toBe('approved');
    expect(resultado.tarefasCriadas).toBe(2);

    const inseridas = insertsNaTabela(tarefas);
    expect(inseridas).toHaveLength(2);

    // Tarefa 1: executor biblioteca-global → a tarefa NASCE no projeto de
    // origem (id 7, gestao-tarefas), não no projeto executor (id 3) — o
    // incidente NicaPetShop (2026-12-16) mostrou que rotear para o projeto do
    // executor deixa o projeto de origem cego do próprio plano.
    // origem_projeto_id preserva o vínculo plano↔origem (migration 0139).
    const t1 = inseridas[0]!;
    expect(t1.values).toMatchObject({
      projetoId: 7,
      origemProjetoId: 7,
      externalId: 'macro-gestao-tarefas-1',
      titulo: 'Modelo de dados e CRUD base',
      tipo: 'desenvolvimento',
      dependsOnTaskId: null,
      autoStart: true,
      pausedAt: null,
    });
    // Descrição rica: objetivo, escopo, aceite, REQ-* cobertos e apontadores (§4).
    const descricao1 = String(t1.values.descricao);
    expect(descricao1).toContain('## Objetivo');
    expect(descricao1).toContain('## Escopo');
    expect(descricao1).toContain('## Critérios de aceite');
    expect(descricao1).toContain('REQ-F-001');
    expect(descricao1).toContain('projects/gestao-tarefas/docs/ESPECIFICACAO.md');
    expect(descricao1).toContain('projects/gestao-tarefas/docs/ESPEC-CRUD.md');

    // Tarefa 2: executor agente-projeto → mesmo projeto de origem (id 7),
    // depende da anterior na cadeia topológica linear.
    const t2 = inseridas[1]!;
    expect(t2.values).toMatchObject({
      projetoId: 7,
      origemProjetoId: 7,
      externalId: 'macro-gestao-tarefas-2',
      dependsOnTaskId: 101,
      autoStart: false,
    });
    expect(String(t2.values.descricao)).toContain('REQ-F-002');

    // tarefa_dependencias espelha a cadeia.
    const dependencias = insertsNaTabela(tarefaDependencias);
    expect(dependencias).toHaveLength(1);
    expect(dependencias[0]!.values).toEqual({ tarefaId: 102, dependeDeTarefaId: 101 });

    // Padrão criarTarefa: evento 'created' + TASK_CREATED + realtime outbox por tarefa.
    const eventos = insertsNaTabela(tarefaEventos);
    expect(eventos).toHaveLength(2);
    expect(eventos[0]!.values).toMatchObject({ evento: 'created', origem: 'usuario' });
    expect(eventos[0]!.values.payload).toMatchObject({ macro: true, geracaoId: 33 });

    const outbox = insertsNaTabela(motorOutbox);
    expect(outbox).toHaveLength(2);
    expect(outbox[0]!.values).toMatchObject({
      type: 'TASK_CREATED',
      taskId: 'macro-gestao-tarefas-1',
      status: 'pending',
    });
    expect(outbox[0]!.values.payloadJson).toMatchObject({
      taskId: 'macro-gestao-tarefas-1',
      taskDatabaseId: 101,
      managedProjectId: 7,
      paused: false,
    });
    expect(outbox[1]!.values.payloadJson).toMatchObject({ managedProjectId: 7 });

    const realtime = insertsNaTabela(realtimeEventOutbox);
    expect(realtime).toHaveLength(2);
    expect(realtime[0]!.values).toMatchObject({
      type: 'task.created',
      taskId: 101,
      sourceTaskId: 'macro-gestao-tarefas-1',
      projectId: 640,
      perTaskSeq: 1,
    });

    // Lacunas da biblioteca persistidas com status='aberta', geracao_id e req_id.
    const lacunas = insertsNaTabela(lacunasBiblioteca);
    expect(lacunas).toHaveLength(1);
    expect(lacunas[0]!.values).toMatchObject({
      projetoId: 7,
      geracaoId: 33,
      reqId: 'REQ-F-003',
      funcionalidade: 'Exportação fiscal',
      contexto: 'Biblioteca não cobre nativamente',
      status: 'aberta',
    });

    // Geração → approved com ids/títulos no json tasks.
    const updatesGeracao = updatesNaTabela(geracoesProjeto);
    expect(updatesGeracao).toHaveLength(1);
    expect(updatesGeracao[0]!.set.status).toBe('approved');
    const tasksJson: any = updatesGeracao[0]!.set.tasks;
    expect(tasksJson.kind).toBe('plano');
    expect(tasksJson.materializacao.tarefas).toHaveLength(2);
    expect(tasksJson.materializacao.tarefas[0]).toMatchObject({
      id: 101,
      externalId: 'macro-gestao-tarefas-1',
      titulo: 'Modelo de dados e CRUD base',
      executor: 'biblioteca-global',
      projetoId: 7,
      criada: true,
    });
    expect(tasksJson.materializacao.tarefas[1]).toMatchObject({ id: 102, executor: 'agente-projeto', projetoId: 7 });

    // Chat do projeto registra a decisão.
    const chats = insertsNaTabela(projetoChats);
    expect(chats).toHaveLength(1);
    expect(chats[0]!.values).toMatchObject({ projetoId: 7, role: 'system' });
    expect(String(chats[0]!.values.texto)).toContain('Plano aprovado');
    expect(String(chats[0]!.values.texto)).toContain('2 tarefas macro materializadas');
    expect(String(chats[0]!.values.texto)).toContain('macro-gestao-tarefas-1');

    // ESPEC-CRUD.md gravado em projects/<slug>/docs (via repo_path do projeto).
    expect(fsMocks.mkdir).toHaveBeenCalledWith('/repo/projects/gestao-tarefas/docs', { recursive: true });
    expect(fsMocks.writeFile).toHaveBeenCalledTimes(1);
    const [caminho, conteudo] = fsMocks.writeFile.mock.calls[0]!;
    expect(caminho).toBe('/repo/projects/gestao-tarefas/docs/ESPEC-CRUD.md');
    expect(String(conteudo)).toContain('# ESPEC-CRUD — Gestão de Tarefas Global (gestao-tarefas)');
    expect(String(conteudo)).toContain('### Cliente');
    expect(String(conteudo)).toContain('CPF 000.000.000-00');
    expect(resultado.especCrud).toMatchObject({ gravado: true });
  });

  it('cabeça com auto_start=false é normalizada: cabeca nasce autoStart=true e 2..N mantêm o plano', async () => {
    const planoCabecaFalsa = planoFixture();
    planoCabecaFalsa.tarefas[0]!.auto_start = false;
    planoCabecaFalsa.tarefas[1]!.auto_start = false;
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario({ tasks: planoCabecaFalsa });

    const resultado: any = await chamarAprovacao(service);

    expect(resultado.status).toBe('approved');
    expect(resultado.tarefasCriadas).toBe(2);

    const inseridas = insertsNaTabela(tarefas);
    expect(inseridas).toHaveLength(2);

    // Cabeça (seq=1, sem depende_de): mesmo com auto_start=false no plano, o
    // INSERT nasce autoStart=true — plano aprovado inicia sem intervenção manual.
    expect(inseridas[0]!.values).toMatchObject({
      externalId: 'macro-gestao-tarefas-1',
      dependsOnTaskId: null,
      autoStart: true,
    });
    // A descrição reflete o valor corrigido (sem duplicar lógica no service).
    expect(String(inseridas[0]!.values.descricao)).toContain('auto_start: sim');

    // Tarefa 2: mantém 1:1 o auto_start do plano (false), ordenada por dependência.
    expect(inseridas[1]!.values).toMatchObject({
      externalId: 'macro-gestao-tarefas-2',
      dependsOnTaskId: 101,
      autoStart: false,
    });
    expect(String(inseridas[1]!.values.descricao)).toContain('auto_start: não');

    // Nenhuma retroedição na tabela tarefas (apenas inserts novos).
    expect(updatesNaTabela(tarefas)).toHaveLength(0);
  });

  it('é idempotente: external_id existente é reutilizado e não duplica tarefa', async () => {
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario({
      tarefasExistentes: [
        { id: 900, externalId: 'macro-gestao-tarefas-1', projetoId: 7, titulo: 'Modelo de dados e CRUD base' },
      ],
    });

    const resultado: any = await chamarAprovacao(service);

    expect(resultado.tarefasCriadas).toBe(1);
    expect(resultado.tarefasReutilizadas).toBe(1);

    const inseridas = insertsNaTabela(tarefas);
    expect(inseridas).toHaveLength(1);
    expect(inseridas[0]!.values).toMatchObject({
      externalId: 'macro-gestao-tarefas-2',
      dependsOnTaskId: 900, // cadeia continua a partir da tarefa já existente
    });

    // Outbox/eventos apenas para a tarefa nova.
    expect(insertsNaTabela(motorOutbox)).toHaveLength(1);
    expect(insertsNaTabela(tarefaEventos)).toHaveLength(1);

    // Cabeça já materializada NÃO sofre UPDATE retroativo (nem normalização de
    // auto_start, nem qualquer outro): re-aprovacao só reutiliza via external_id.
    expect(updatesNaTabela(tarefas)).toHaveLength(0);

    const tasksJson: any = updatesNaTabela(geracoesProjeto)[0]!.set.tasks;
    expect(tasksJson.materializacao.tarefas[0]).toMatchObject({ id: 900, criada: false });
    expect(tasksJson.materializacao.tarefas[1]).toMatchObject({ id: 101, criada: true });
  });

  it('approve com planoEditado re-salva o plano editado em tasks antes de materializar', async () => {
    const planoEditado = planoFixture();
    planoEditado.tarefas[0]!.titulo = 'Título editado pelo dono';
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario();

    const resultado: any = await chamarAprovacao(service, { planoEditado });

    expect(resultado.status).toBe('approved');
    expect(insertsNaTabela(tarefas)[0]!.values.titulo).toBe('Título editado pelo dono');
    const tasksJson: any = updatesNaTabela(geracoesProjeto)[0]!.set.tasks;
    expect(tasksJson.tarefas[0].titulo).toBe('Título editado pelo dono');
    expect(tasksJson.materializacao.tarefas[0].titulo).toBe('Título editado pelo dono');
  });

  it('planoEditado inválido → 422 sem criar nada', async () => {
    const { service, inserts, updates } = montarCenario();

    await expect(
      chamarAprovacao(service, { planoEditado: { kind: 'plano', tarefas: [] } }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);

    expect(inserts.filter((item) => item.table !== projetoChats)).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('requerAgenteDedicado=false com tarefa agente-projeto → 422 sem criar nada', async () => {
    const { service, inserts, updates } = montarCenario({
      tasks: planoFixture({ requerAgenteDedicado: false }),
    });

    await expect(chamarAprovacao(service)).rejects.toThrow(
      /requerAgenteDedicado=false/,
    );
    await Promise.resolve();
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('projeto executor biblioteca-global ausente → 422 sem criar nada', async () => {
    const { service, inserts, updates } = montarCenario({ biblioteca: null });

    await expect(chamarAprovacao(service)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('cenário NicaPetShop: plano 100% executor=biblioteca-global para slug nicapetshop materializa as 10 macros no projeto de origem com origem_projeto_id', async () => {
    // Reprodução do incidente 2026-12-16 (geracoes_projeto #12): o plano do
    // NicaPetShop veio com executor='biblioteca-global' em TODAS as 12 tarefas
    // e o roteador antigo alocava tudo no projeto biblioteca-global (id 1),
    // deixando o projeto de origem (id 18, nicapetshop) sem nenhuma tarefa.
    // Comportamento escolhido (documentado na subtarefa): o executor apenas
    // declara QUEM executa; a tarefa materializa SEMPRE no projeto de origem,
    // com o vínculo explícito em tarefas.origem_projeto_id (migration 0139).
    const planoNicapetshop = {
      ...planoFixture(),
      requerAgenteDedicado: false, // plano do incidente: sem agente dedicado
      requisitos: [{ id: 'REQ-F-001', texto: 'Cadastro de pets', origem: '§1', classificacao: 'crud' }],
      tarefas: Array.from({ length: 10 }, (_, indice) => ({
        seq: indice + 1,
        titulo: `Macro ${indice + 1} do plano NicaPetShop`,
        objetivo: `Entregar a macro ${indice + 1}`,
        escopo: 'Entra: macro. Não entra: fora de fase.',
        aceite: ['Critério de aceite da macro'],
        requisitos: ['REQ-F-001'],
        executor: 'biblioteca-global', // TODAS como no incidente
        depende_de: indice === 0 ? [] : [indice],
        auto_start: indice === 0,
        risco: 'baixo',
      })),
      matrizCobertura: [{ req: 'REQ-F-001', cobertoPor: 'tarefa:1' }],
      lacunasBiblioteca: [],
    };
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario({ tasks: planoNicapetshop });

    const resultado: any = await chamarAprovacao(service);

    expect(resultado.status).toBe('approved');
    expect(resultado.tarefasCriadas).toBe(10);

    const inseridas = insertsNaTabela(tarefas);
    expect(inseridas).toHaveLength(10);
    // As 10 macros nascem no projeto de origem (id 7) — NENHUMA vai para o
    // projeto executor (id 3, biblioteca-global) — e carregam a origem explícita.
    for (let indice = 0; indice < 10; indice += 1) {
      const values = inseridas[indice]!.values;
      expect(values).toMatchObject({
        projetoId: 7,
        origemProjetoId: 7,
        externalId: externalIdMacroTarefa('gestao-tarefas', indice + 1),
      });
      // O executor continua gravado no planCoverage (quem executa ≠ onde vive).
      expect((values.planCoverage as Record<string, unknown>)?.executor).toBe('biblioteca-global');
      if (indice > 0) {
        expect(values.dependsOnTaskId).toBe(100 + indice); // cadeia linear 101→110
      }
    }
    // Nenhum insert de tarefa referencia o projeto executor (id 3).
    expect(inseridas.some((item) => item.values.projetoId === 3)).toBe(false);

    // Outbox/realtime seguem o projeto de origem.
    const outbox = insertsNaTabela(motorOutbox);
    expect(outbox).toHaveLength(10);
    expect(outbox.every((item) => (item.values.payloadJson as Record<string, unknown>)?.managedProjectId === 7)).toBe(true);

    // Materialização persistida na geração reflete o projeto de origem.
    const tasksJson: any = updatesNaTabela(geracoesProjeto)[0]!.set.tasks;
    expect(tasksJson.materializacao.tarefas).toHaveLength(10);
    expect(tasksJson.materializacao.tarefas.every((tarefa: any) => tarefa.projetoId === 7)).toBe(true);
  });
});

describe('GerenteAgentesService.aprovarGeracaoProjeto — reject/revise', () => {
  it('reject → status rejected, nenhuma tarefa criada, decisão registrada no chat', async () => {
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario();

    const resultado: any = await chamarAprovacao(service, { decisao: 'reject', comentario: 'plano fraco' });

    expect(resultado.status).toBe('rejected');
    expect(resultado.tarefasCriadas).toBe(0);
    expect(insertsNaTabela(tarefas)).toHaveLength(0);
    expect(insertsNaTabela(motorOutbox)).toHaveLength(0);
    expect(insertsNaTabela(lacunasBiblioteca)).toHaveLength(0);
    expect(fsMocks.writeFile).not.toHaveBeenCalled();

    const updatesGeracao = updatesNaTabela(geracoesProjeto);
    expect(updatesGeracao).toHaveLength(1);
    expect(updatesGeracao[0]!.set.status).toBe('rejected');

    const chats = insertsNaTabela(projetoChats);
    expect(chats).toHaveLength(1);
    expect(String(chats[0]!.values.texto)).toContain('rejeitado');
    expect(String(chats[0]!.values.texto)).toContain('plano fraco');
  });

  it('revise → status running com feedback gravado e sem tarefas', async () => {
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario();

    const resultado: any = await chamarAprovacao(service, {
      decisao: 'revise',
      comentario: 'Detalhar multi-tenancy e permissões',
    });

    expect(resultado.status).toBe('running');
    expect(insertsNaTabela(tarefas)).toHaveLength(0);
    expect(fsMocks.writeFile).not.toHaveBeenCalled();

    const updatesGeracao = updatesNaTabela(geracoesProjeto);
    expect(updatesGeracao).toHaveLength(1);
    expect(updatesGeracao[0]!.set).toMatchObject({
      status: 'running',
      feedback: 'Detalhar multi-tenancy e permissões',
      workerId: null,
      claimedAt: null,
      leaseExpiresAt: null,
    });

    const chats = insertsNaTabela(projetoChats);
    expect(chats).toHaveLength(1);
    expect(String(chats[0]!.values.texto)).toContain('Revisão solicitada');
  });

  it('revise sem comentario → 400', async () => {
    const { service, inserts, updates } = montarCenario();
    await expect(chamarAprovacao(service, { decisao: 'revise' })).rejects.toBeInstanceOf(BadRequestException);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });
});

describe('GerenteAgentesService.aprovarGeracaoProjeto — validações de estado', () => {
  it('geracao fora de awaiting_approval → 409', async () => {
    const { service, inserts, updates } = montarCenario({ geracaoStatus: 'pending' });
    await expect(chamarAprovacao(service)).rejects.toBeInstanceOf(ConflictException);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('segunda aprovação (status já approved) → 409 sem duplicar', async () => {
    const { service, inserts } = montarCenario({ geracaoStatus: 'approved' });
    await expect(chamarAprovacao(service)).rejects.toBeInstanceOf(ConflictException);
    expect(inserts).toHaveLength(0);
  });

  it('geracao inexistente para o projeto → 404', async () => {
    const { service } = montarCenario({ geracaoExiste: false });
    await expect(chamarAprovacao(service)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('decisao inválida → 400', async () => {
    const { service } = montarCenario();
    await expect(chamarAprovacao(service, { decisao: 'talvez' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('GerenteAgentesService — missão de setup standalone', () => {
  it('gera briefing de inspeção no repo existente sem scaffold do monorepo', () => {
    const { service } = montarCenario()
    const montar = (service as unknown as {
      montarMissaoSetup: (projeto: unknown, plataformaProjetoId: number, plano: null, config: unknown) => string
    }).montarMissaoSetup.bind(service)
    const briefing = montar(
      { nome: 'Console OpenClaw', slug: 'consoleopenclaw', descricao: 'Console do OpenClaw', especificacao: null },
      12,
      null,
      {
        layout: 'standalone',
        repoPath: '/data/workspace/projects/codigofonte/openclaw-console',
        branchTrabalho: 'main',
        gitRemote: 'git@github.com:global/openclaw-console.git',
      },
    )
    expect(briefing).toContain('JÁ EXISTE neste repositório independente')
    expect(briefing).toContain('docs/CONTEXTO-ANALISTA.md')
    expect(briefing).toContain('Committe a minuta na branch de integração do setup')
    expect(briefing).toContain('push para git@github.com:global/openclaw-console.git')
    expect(briefing).toContain('NUNCA criar projects/consoleopenclaw na biblioteca-global')
    expect(briefing).not.toContain('schema-registry da API')
    expect(briefing).not.toContain('LOCKFILE DA RAIZ')
  })

  // task-p2-1429 (subtarefa 2/2537): missão standalone = PROCEDIMENTOS BÁSICOS
  // (bind/branch, artefato+minuta+commit, build/test condicionais, evidência no
  // schema do gate da subtarefa 1) — sem smoke de ambiente quando
  // deploy_kind='manual', sem qualquer criação de ambiente/scaffold.
  it('standalone deploy_kind=manual: 4 procedimentos básicos, evidência no schema do gate, SEM smoke de ambiente', () => {
    const { service } = montarCenario()
    const montar = (service as unknown as {
      montarMissaoSetup: (projeto: unknown, plataformaProjetoId: number, plano: null, config: unknown) => string
    }).montarMissaoSetup.bind(service)
    const briefing = montar(
      { nome: 'Painel', slug: 'painel', descricao: 'Painel standalone', especificacao: null },
      19,
      null,
      {
        layout: 'standalone',
        repoPath: '/data/workspace/projects/painel',
        branchTrabalho: 'base-desenvolvimento',
        gitRemote: 'git@github.com:global/painel.git',
        buildCommand: 'npm run build',
        unitTestCommand: 'npm test',
        deployKind: 'manual',
      },
    )
    // (1) bind/repo + branch
    expect(briefing).toContain('bind ausente no compose')
    expect(briefing).toContain('/data/workspace/INFRA.md')
    expect(briefing).toContain('git -C <repo> rev-parse --verify base-desenvolvimento')
    // (2) artefato + minuta mínima + commit na branch de integração do setup
    expect(briefing).toContain('MINUTA MÍNIMA')
    expect(briefing).toContain('Committe a minuta na branch de integração do setup')
    // (3) gates condicionais com os comandos cadastrados
    expect(briefing).toContain('npm run build')
    expect(briefing).toContain('npm test')
    expect(briefing).toContain('exit_code')
    // (4) evidência no schema aceito pelo gate (checklist standalone + gates + origem)
    expect(briefing).toContain('"origem":"setup_standalone_sem_ambiente"')
    expect(briefing).toContain('setup_standalone_sem_ambiente')
    // sem ambiente: nenhum passo de smoke contra ambiente da biblioteca
    expect(briefing).not.toContain('smoke test HTTP')
    expect(briefing).not.toContain('A resposta deve ser 2xx')
    expect(briefing).toContain('NÃO produza smoke_test')
    // proibições explícitas de ambiente/scaffold permanecem
    expect(briefing).toContain('NUNCA scaffoldar o projeto.')
    expect(briefing).toContain('NUNCA criar projects/painel na biblioteca-global')
    expect(briefing).toContain('NUNCA criar ambiente blue-green')
  })

  it('standalone sem comandos cadastrados → gates omitidos instruídos (ausência não reprova)', () => {
    const { service } = montarCenario()
    const montar = (service as unknown as {
      montarMissaoSetup: (projeto: unknown, plataformaProjetoId: number, plano: null, config: unknown) => string
    }).montarMissaoSetup.bind(service)
    const briefing = montar(
      { nome: 'Painel', slug: 'painel', descricao: 'Painel standalone', especificacao: null },
      19,
      null,
      {
        layout: 'standalone',
        repoPath: '/data/workspace/projects/painel',
        branchTrabalho: 'main',
        gitRemote: null,
        buildCommand: '',
        unitTestCommand: '',
        deployKind: 'manual',
      },
    )
    expect(briefing).toContain('build_command NÃO está cadastrado')
    expect(briefing).toContain('unit_test_command NÃO está cadastrado')
    expect(briefing).toContain('OMITA o gate de build')
    expect(briefing).toContain('OMITA o gate de teste')
  })

  it('standalone com deploy próprio (deploy_kind=script) → exige smoke do próprio projeto', () => {
    const { service } = montarCenario()
    const montar = (service as unknown as {
      montarMissaoSetup: (projeto: unknown, plataformaProjetoId: number, plano: null, config: unknown) => string
    }).montarMissaoSetup.bind(service)
    const briefing = montar(
      { nome: 'Console OpenClaw', slug: 'consoleopenclaw', descricao: 'Console do OpenClaw', especificacao: null },
      12,
      null,
      {
        layout: 'standalone',
        repoPath: '/data/workspace/projects/codigofonte/openclaw-console',
        branchTrabalho: 'main',
        gitRemote: 'git@github.com:global/openclaw-console.git',
        buildCommand: 'npm run build',
        unitTestCommand: 'npm test',
        deployKind: 'script',
      },
    )
    expect(briefing).toContain("não está em deploy_kind='manual' (valor: script)")
    expect(briefing).toContain('smoke_test')
    expect(briefing).toContain('"smoke_test":{"url":"http://..."')
    expect(briefing).toContain('deploy PRÓPRIO do projeto')
    expect(briefing).not.toContain('NÃO produza smoke_test')
  })
})

// ---------------------------------------------------------------------------
// task-p2-1363 (subtarefa 3/2401): materialização do agrupamento do plano em
// funcionalidades + vínculo tarefas.funcionalidade_id na MESMA transação da
// aprovação. Critérios: upsert idempotente (reuso sem alterar nome/descrição/
// deployAutorizado/status), vínculo correto na criação, set-if-null na
// reaprovação, plano legado intacto, atomicidade da transação.
// ---------------------------------------------------------------------------
function planoAgrupado(
  funcs: Array<{ slug: string; nome: string; descricao?: string }>,
  funcsPorTarefa: string[],
) {
  const base = planoFixture({ funcionalidades: funcs });
  return {
    ...base,
    tarefas: (base.tarefas as Array<Record<string, unknown>>).map((tarefa, indice) => ({
      ...tarefa,
      funcionalidade: funcsPorTarefa[indice],
    })),
  };
}

describe('GerenteAgentesService.aprovarGeracaoProjeto — agrupamento por funcionalidades (task-p2-1363/2401)', () => {
  it('1 funcionalidade: cria a entidade e vincula TODAS as tarefas na mesma transação', async () => {
    const tasks = planoAgrupado(
      [{ slug: 'nucleo-crud', nome: 'Núcleo CRUD', descricao: 'Cadastro e listagem' }],
      ['nucleo-crud', 'nucleo-crud'],
    );
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario({ tasks });
    const resposta = (await chamarAprovacao(service)) as Record<string, unknown>;
    expect(resposta.ok).toBe(true);

    // Funcionalidade materializada com defaults exigidos (deploy segue humano).
    const funcsInsert = insertsNaTabela(funcionalidades);
    expect(funcsInsert).toHaveLength(1);
    expect(funcsInsert[0]!.values).toMatchObject({
      projectSlug: 'gestao-tarefas',
      slug: 'nucleo-crud',
      nome: 'Núcleo CRUD',
      descricao: 'Cadastro e listagem',
      baseBranch: 'base-desenvolvimento',
      status: 'em_andamento',
      deployAutorizado: false,
    });
    expect(updatesNaTabela(funcionalidades)).toHaveLength(0);

    // Todas as tarefas nascem com funcionalidade_id + planCoverage auditável.
    const tarefasInserts = insertsNaTabela(tarefas);
    expect(tarefasInserts).toHaveLength(2);
    for (const item of tarefasInserts) {
      expect(item.values.funcionalidadeId).toBe(1);
      expect((item.values.planCoverage as Record<string, unknown>).funcionalidade).toBe('nucleo-crud');
    }

    // Evento 'created' carrega o slug da funcionalidade no payload.
    const eventos = insertsNaTabela(tarefaEventos)
      .map((item) => item.values)
      .filter((values) => values.evento === 'created');
    expect(eventos.length).toBeGreaterThan(0);
    for (const valores of eventos) {
      expect((valores.payload as Record<string, unknown>).funcionalidade).toBe('nucleo-crud');
    }

    // Chat do projeto resume o agrupamento.
    const chatTextos = insertsNaTabela(projetoChats)
      .map((item) => String(item.values.texto))
      .join('\n');
    expect(chatTextos).toContain('2 tarefas em 1 funcionalidades');
    expect(chatTextos).toContain('nucleo-crud (2 tarefa(s))');
  });

  it('N funcionalidades: cada tarefa vai para o grupo certo; existente é reutilizada sem alteração', async () => {
    const tasks = planoAgrupado(
      [
        { slug: 'cadastro-clientes', nome: 'Cadastro de Clientes' },
        { slug: 'painel-acompanhamento', nome: 'Painel de Acompanhamento', descricao: 'Tela custom' },
      ],
      ['cadastro-clientes', 'painel-acompanhamento'],
    );
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario({
      tasks,
      funcionalidadesExistentes: [{ id: 55, slug: 'cadastro-clientes', nome: 'Nome antigo', deployAutorizado: true }],
    });
    await chamarAprovacao(service);

    // Só a inexistente é inserida; a existente NUNCA é alterada (nome/descrição/
    // deployAutorizado/status preservados — reuso puro por SELECT).
    const funcsInsert = insertsNaTabela(funcionalidades);
    expect(funcsInsert).toHaveLength(1);
    expect(funcsInsert[0]!.values.slug).toBe('painel-acompanhamento');
    expect(updatesNaTabela(funcionalidades)).toHaveLength(0);

    const tarefasInserts = insertsNaTabela(tarefas);
    expect(tarefasInserts).toHaveLength(2);
    // Tarefa 1 → id reutilizado (55); tarefa 2 → id recém-criado (1 do fake).
    expect(tarefasInserts[0]!.values.funcionalidadeId).toBe(55);
    expect(tarefasInserts[1]!.values.funcionalidadeId).toBe(1);
    expect((tarefasInserts[0]!.values.planCoverage as Record<string, unknown>).funcionalidade).toBe('cadastro-clientes');
    expect((tarefasInserts[1]!.values.planCoverage as Record<string, unknown>).funcionalidade).toBe('painel-acompanhamento');

    const chatTextos = insertsNaTabela(projetoChats)
      .map((item) => String(item.values.texto))
      .join('\n');
    expect(chatTextos).toContain('2 tarefas em 2 funcionalidades');
  });

  it('reaprovação idempotente: não duplica funcionalidades/tarefas e completa vínculo NULL sem sobrescrever manual', async () => {
    const tasks = planoAgrupado(
      [
        { slug: 'cadastro-clientes', nome: 'Cadastro de Clientes' },
        { slug: 'painel-acompanhamento', nome: 'Painel de Acompanhamento' },
      ],
      ['cadastro-clientes', 'painel-acompanhamento'],
    );
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario({
      tasks,
      funcionalidadesExistentes: [
        { id: 55, slug: 'cadastro-clientes' },
        { id: 56, slug: 'painel-acompanhamento' },
      ],
      tarefasExistentes: [
        { id: 101, externalId: 'macro-gestao-tarefas-1', projetoId: 7, titulo: 'T1', funcionalidadeId: null },
        { id: 102, externalId: 'macro-gestao-tarefas-2', projetoId: 7, titulo: 'T2', funcionalidadeId: 77 },
      ],
    });
    const resposta = (await chamarAprovacao(service)) as Record<string, unknown>;
    expect(resposta.tarefasReutilizadas).toBe(2);

    // Nenhuma criação duplicada.
    expect(insertsNaTabela(funcionalidades)).toHaveLength(0);
    expect(insertsNaTabela(tarefas)).toHaveLength(0);

    // Vínculo NULL é corrigido (set-if-null); vínculo manual (77) é preservado.
    const updatesTarefa = updatesNaTabela(tarefas).filter(
      (item) => item.set.funcionalidadeId !== undefined,
    );
    expect(updatesTarefa).toHaveLength(1);
    expect(updatesTarefa[0]!.set.funcionalidadeId).toBe(55);
  });

  it('plano legado sem funcionalidades: fluxo intacto e tarefas nascem avulsas (funcionalidade_id NULL)', async () => {
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario();
    const resposta = (await chamarAprovacao(service)) as Record<string, unknown>;
    expect(resposta.ok).toBe(true);

    expect(insertsNaTabela(funcionalidades)).toHaveLength(0);
    expect(updatesNaTabela(funcionalidades)).toHaveLength(0);

    const tarefasInserts = insertsNaTabela(tarefas);
    expect(tarefasInserts).toHaveLength(2);
    for (const item of tarefasInserts) {
      expect(item.values.funcionalidadeId).toBeNull();
      expect((item.values.planCoverage as Record<string, unknown>).funcionalidade).toBeNull();
    }

    // Sem agrupamento → nenhuma linha de agrupamento no chat, nenhum UPDATE de vínculo.
    const chatTextos = insertsNaTabela(projetoChats)
      .map((item) => String(item.values.texto))
      .join('\n');
    expect(chatTextos).not.toContain('Agrupamento');
    expect(updatesNaTabela(tarefas).filter((item) => item.set.funcionalidadeId !== undefined)).toHaveLength(0);
  });

  it('falha no meio da transação: aborta a materialização antes de outboxes/chat (sem tarefa sem grupo)', async () => {
    const tasks = planoAgrupado(
      [{ slug: 'nucleo-crud', nome: 'Núcleo CRUD' }],
      ['nucleo-crud', 'nucleo-crud'],
    );
    const { service, insertsNaTabela, updatesNaTabela } = montarCenario({
      tasks,
      falharInsertTarefaNo: 2,
    });
    await expect(chamarAprovacao(service)).rejects.toThrow('falha simulada no insert de tarefa');

    // Tudo ocorreu DENTRO do mesmo db.transaction (fake propaga o erro sem
    // fechar a transação): a 2ª tarefa falhou antes do próprio outbox, do
    // evento e do chat — com rollback real do MySQL, nada é persistido.
    expect(insertsNaTabela(funcionalidades)).toHaveLength(1);
    expect(insertsNaTabela(tarefas)).toHaveLength(1);
    expect(insertsNaTabela(motorOutbox)).toHaveLength(1);
    expect(insertsNaTabela(realtimeEventOutbox)).toHaveLength(1);
    expect(insertsNaTabela(projetoChats)).toHaveLength(0);
    expect(updatesNaTabela(geracoesProjeto)).toHaveLength(0);
  });
});
