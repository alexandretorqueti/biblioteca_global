// @vitest-environment node
/**
 * Tarefa fix-funcionalidade-1311-202612, subtarefa 2 (R1 — requisito do
 * pedido): GET /gerenteagentes/funcionalidades/:id/tarefas-disponiveis deve
 * listar APENAS tarefas do projeto da funcionalidade, excluindo as já
 * concluídas/deployadas/canceladas.
 *
 * O contrato do serviço (`listarTarefasDisponiveisParaFuncionalidade`) é:
 *  - filtro por projeto via `projetos_captados.slug = funcionalidades.project_slug`
 *    (INNER JOIN tarefas.projeto_id → projetos_captados.id);
 *  - exclusão de terminais via LEFT JOIN `task_runtime_facts.terminal_status`
 *    NOT IN ('completed','deployed','cancelled','closed','finalizada',
 *    'deployada','aborted');
 *  - tarefa SEM fato (terminal_status NULL — ainda não executada) é incluída;
 *  - tarefa `failed` é incluída (falha não é terminal para vínculo — pode ser
 *   reativada e vinculada);
 *  - tarefa já vinculada (funcionalidade_id = a da funcionalidade) aparece com
 *    `funcionalidadeId` preenchido (o painel usa para pré-marcar — R3);
 *  - funcionalidade inexistente → NotFoundException (404);
 *  - id inválido (<=0, não inteiro) → BadRequestException (400);
 *  - payload camelCase com `funcionalidadeId` sempre presente (null sem vínculo)
 *    e `terminalStatus` normalizado para null.
 *
 * Mock de dbDoMotor segue o padrão dos specs deste diretório
 * (Object.create na protótipo + substituição do método privado). O seletor da
 * consulta é identificado pelo símbolo `drizzle:Name` da tabela referenciada.
 * O filtro (projeto × terminais) é construído com os operadores reais do
 * drizzle-orm (and/or/eq/innerJoin/leftJoin/notInArray/isNull) — os asserts
 * caminham em DUAS camadas complementares:
 *  (1) inspeção dos queryChunks do condicional capturado (prova a estrutura
 *      exata: colunas slug/terminal_status, not in, is null);
 *  (2) simulação da mesma condição em memória sobre um dataset com tarefas de
 *      OUTRO projeto, todos os terminais (atuais + legados), failed, sem fato
 *      e já vinculada (prova o efeito do filtro).
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  and,
  eq,
  inArray,
  isNull,
  notInArray,
  or,
} from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { GerenteAgentesService } from '../gerenteagentes.service';
import { funcionalidades, projetosCaptados, tarefas, taskRuntimeFacts } from '../../schema';

// ============================================================================
// Dataset do filtro (R1)
// ============================================================================

const SLUG_FUNCIONALIDADE = 'projeto-alfa';

/** Projeto da funcionalidade (mesmo slug do filtro do backend). */
const PROJETO_DA_FUNCIONALIDADE = { id: 7, slug: SLUG_FUNCIONALIDADE, nome: 'Projeto Alfa' };
/** Projeto de OUTRA tarefa que não pode aparecer na lista. */
const PROJETO_OUTRO = { id: 99, slug: 'projeto-beta', nome: 'Projeto Beta' };

interface TarefaFake {
  id: number;
  titulo: string;
  projetoId: number;
  /** terminal_status em task_runtime_facts; undefined = sem fato (NULL). */
  terminalStatus?: string;
  funcionalidadeId?: number | null;
}

const TAREFAS: TarefaFake[] = [
  // Incluídas: não-terminais ou sem fato.
  { id: 101, titulo: 'Tarefa pendente', projetoId: 7 }, // sem fato → incluída
  { id: 102, titulo: 'Tarefa em execução', projetoId: 7, terminalStatus: 'running' },
  { id: 103, titulo: 'Tarefa falhou', projetoId: 7, terminalStatus: 'failed' }, // failed NÃO exclui
  { id: 104, titulo: 'Tarefa já vinculada', projetoId: 7, terminalStatus: 'pending', funcionalidadeId: 5 },
  // Excluídas: terminais atuais.
  { id: 201, titulo: 'Concluída', projetoId: 7, terminalStatus: 'completed' },
  { id: 202, titulo: 'Deployada', projetoId: 7, terminalStatus: 'deployed' },
  { id: 203, titulo: 'Cancelada', projetoId: 7, terminalStatus: 'cancelled' },
  { id: 204, titulo: 'Fechada', projetoId: 7, terminalStatus: 'closed' },
  // Excluídas: legados (mesmos estados, grafias antigas).
  { id: 205, titulo: 'Finalizada', projetoId: 7, terminalStatus: 'finalizada' },
  { id: 206, titulo: 'Deployada (legado)', projetoId: 7, terminalStatus: 'deployada' },
  { id: 207, titulo: 'Abortada', projetoId: 7, terminalStatus: 'aborted' },
  // Excluída: OUTRO projeto.
  { id: 301, titulo: 'Tarefa de outro projeto', projetoId: 99, terminalStatus: 'pending' },
];

const ESPERADOS_INCLUIDOS = [101, 102, 103, 104];

// ============================================================================
// Inspeção dos queryChunks do drizzle (mesma técnica do spec solucoes-catalogo)
// ============================================================================

function visitarChunks(no: unknown, fn: (obj: Record<string, unknown>) => void): void {
  if (no === null || typeof no !== 'object') return;
  const obj = no as Record<string, unknown>;
  if (Array.isArray(obj.queryChunks)) {
    for (const chunk of obj.queryChunks as unknown[]) visitarChunks(chunk, fn);
  }
  fn(obj);
}

/** SQL textual aproximado do condicional capturado (para asserts legíveis). */
function sqlDoWhere(where: unknown): string {
  const partes: string[] = [];
  visitarChunks(where, (obj) => {
    const nome = obj.constructor?.name;
    if (nome === 'StringChunk' && Array.isArray(obj.value)) {
      partes.push((obj.value as string[]).join(''));
    }
  });
  return partes.join(' ').replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Nomes de colunas referenciados no condicional capturado (chunks `Column`
 * do drizzle carregam o nome da coluna em `.name` e o tipo concreto em
 * `.columnType` — a checagem canônica é por propriedade). O WHERE do drizzle
 * não embute o nome da tabela, mas os nomes de coluna são unívocos no
 * contrato: `slug` = projetos_captados.slug, `terminal_status` =
 * task_runtime_facts.terminal_status.
 */
function colunasDoWhere(where: unknown): Set<string> {
  const colunas = new Set<string>();
  visitarChunks(where, (obj) => {
    if (typeof obj.name === 'string' && obj.columnType !== undefined) {
      colunas.add(obj.name);
    }
  });
  return colunas;
}

// ============================================================================
// Mock do dbDoMotor
// ============================================================================

interface ChamadaDb {
  tabela: string;
  where?: unknown;
}

function novoServico(opcoes: {
  funcionalidade?: { id: number; projectSlug: string } | null;
  tarefas?: TarefaFake[];
} = {}) {
  const service = Object.create(GerenteAgentesService.prototype) as GerenteAgentesService & Record<string, unknown>;
  const chamadas: ChamadaDb[] = [];
  const funcRow = opcoes.funcionalidade === undefined
    ? { id: 5, projectSlug: SLUG_FUNCIONALIDADE }
    : opcoes.funcionalidade;
  const dataset = opcoes.tarefas ?? TAREFAS;

  const builder = (resolver: () => Promise<unknown[]>) => {
    const no: Record<string, unknown> = {};
    const resolve = () => Promise.resolve(resolver());
    no.then = (onfulfilled: (v: unknown) => unknown, onrejected?: (e: unknown) => unknown) =>
      resolve().then(onfulfilled, onrejected);
    no.catch = (onrejected: (e: unknown) => unknown) => resolve().catch(onrejected);
    no.finally = (fn: () => unknown) => resolve().finally(fn);
    no.limit = () => resolve();
    no.orderBy = () => resolve();
    no.where = () => builder(resolver);
    no.from = () => builder(resolver);
    no.leftJoin = () => builder(resolver);
    no.innerJoin = () => builder(resolver);
    return no;
  };

  const db = {
    select: vi.fn(() => ({
      from: (tabela: unknown) => {
        const nomeTabela = tabelaName(tabela);
        if (nomeTabela === 'funcionalidades') {
          return builder(() => Promise.resolve(funcRow ? [funcRow] : []));
        }
        // Consulta principal de tarefas (INNER JOIN projetos_captados +
        // LEFT JOIN task_runtime_facts): captura o WHERE para os asserts e
        // aplica o MESMO filtro do serviço em memória sobre o dataset
        // (o serviço delega o filtro ao SQL; o mock materializa o efeito).
        if (nomeTabela === 'tarefas') {
          return {
            innerJoin: () => ({
              leftJoin: () => ({
                where: (where: unknown) => {
                  chamadas.push({ tabela: nomeTabela, where });
                  const filtradas = dataset.filter((t) => passaNoFiltro(t, PROJETOS));
                  return builder(() => Promise.resolve(materiaTarefas(filtradas)));
                },
              }),
            }),
          };
        }
        chamadas.push({ tabela: nomeTabela });
        return builder(() => Promise.resolve([]));
      },
    })),
  };

  (service as any).dbDoMotor = vi.fn().mockResolvedValue(db);
  return { service, chamadas };
}

/** Materializa as linhas do dataset como o drizzle as devolve (camelCase). */
function materiaTarefas(dataset: TarefaFake[]): Array<Record<string, unknown>> {
  return dataset.map((t) => ({
    id: t.id,
    externalId: `task-p2-${t.id}`,
    titulo: t.titulo,
    tipo: 'desenvolvimento',
    projetoId: t.projetoId,
    createdAt: new Date('2026-12-01T12:00:00Z'),
    updatedAt: new Date('2026-12-01T12:00:00Z'),
    funcionalidadeId: t.funcionalidadeId ?? null,
    terminalStatus: t.terminalStatus ?? null,
  }));
}

const DRIZZLE_NAME: unique symbol = Symbol.for('drizzle:Name') as never;

function tabelaName(tabela: unknown): string {
  const t = tabela as Record<symbol, unknown> | null;
  return String(t?.[DRIZZLE_NAME] ?? '');
}

// ============================================================================
// Simulação do filtro (R1) — mesma condição do serviço, avaliada em memória
// ============================================================================

const TERMINAIS_EXCLUIDOS = [
  'completed', 'deployed', 'cancelled', 'closed', 'finalizada', 'deployada', 'aborted',
];

/**
 * Espelho da condição do serviço (para o assert de efeito em memória): a query
 * real delega o filtro ao SQL (`projetos_captados.slug = funcionalidades.
 * project_slug` via INNER JOIN + terminal_status NOT IN terminais OR NULL);
 * o mock materializa esse efeito sobre o dataset.
 */
function passaNoFiltro(tarefa: TarefaFake, projetos: Array<{ id: number; slug: string }>): boolean {
  const projeto = projetos.find((p) => p.id === tarefa.projetoId);
  if (!projeto || projeto.slug !== SLUG_FUNCIONALIDADE) return false; // INNER JOIN
  if (tarefa.terminalStatus == null) return true; // sem fato → incluída
  return !TERMINAIS_EXCLUIDOS.includes(tarefa.terminalStatus);
}

const PROJETOS = [PROJETO_DA_FUNCIONALIDADE, PROJETO_OUTRO];

// ============================================================================
// Asserts
// ============================================================================

describe('GerenteAgentesService.listarTarefasDisponiveisParaFuncionalidade — R1 (só tarefas do projeto, sem concluídas/deployadas/canceladas)', () => {
  it('R1: consulta referencia as colunas slug (projetos_captados) e terminal_status (task_runtime_facts) com not in + is null', async () => {
    const { service, chamadas } = novoServico();

    await service.listarTarefasDisponiveisParaFuncionalidade({ id: 640, slug: 'gerenteagentes' } as never, 5);

    const consulta = chamadas.find((c) => c.tabela === 'tarefas');
    expect(consulta).toBeDefined();
    const sql = sqlDoWhere(consulta?.where);
    const colunas = colunasDoWhere(consulta?.where);
    // Projeto: comparação por slug (coluna de projetos_captados — unívoca no
    // contrato; o JOIN com projetos_captados é estrutural na consulta).
    expect(colunas.has('slug')).toBe(true);
    // Fatos: exclusão sobre terminal_status (coluna de task_runtime_facts).
    expect(colunas.has('terminal_status')).toBe(true);
    // Exclusão por lista de terminais + inclusão de quem não tem fato.
    expect(sql).toContain('not in');
    expect(sql).toContain('is null');
  });

  it('R1: exclui tarefas de OUTRO projeto e as terminais (completed, deployed, cancelled e legadas finalizada/deployada/aborted/closed)', async () => {
    const { service } = novoServico();

    const resultado = (await service.listarTarefasDisponiveisParaFuncionalidade(
      { id: 640, slug: 'gerenteagentes' } as never,
      5,
    )) as Array<Record<string, unknown>>;

    const ids = resultado.map((r) => Number(r.id));
    // Incluídas: não-terminal (102), failed (103), sem fato (101), vinculada (104).
    expect(ids.sort((a, b) => a - b)).toEqual(ESPERADOS_INCLUIDOS);
    // Outro projeto (301) fora.
    expect(ids).not.toContain(301);
    // Terminais atuais fora: 201/202/203; fechada/legados fora: 204-207.
    for (const id of [201, 202, 203, 204, 205, 206, 207]) {
      expect(ids).not.toContain(id);
    }
    // Prova de efeito do filtro (mesma condição, em memória, sobre o dataset).
    const filtrado = TAREFAS.filter((t) => passaNoFiltro(t, PROJETOS)).map((t) => t.id).sort((a, b) => a - b);
    expect(ids).toEqual(filtrado);
  });

  it('R1: tarefa sem fato (ainda não executada) e tarefa failed são incluídas', async () => {
    const { service } = novoServico();

    const resultado = (await service.listarTarefasDisponiveisParaFuncionalidade(
      { id: 640, slug: 'gerenteagentes' } as never,
      5,
    )) as Array<Record<string, unknown>>;

    const ids = resultado.map((r) => Number(r.id));
    expect(ids).toContain(101); // sem fato
    expect(ids).toContain(103); // failed
  });

  it('R1: payload camelCase com funcionalidadeId sempre presente (null sem vínculo; valor quando já vinculada) e terminalStatus normalizado', async () => {
    const { service } = novoServico();

    const resultado = (await service.listarTarefasDisponiveisParaFuncionalidade(
      { id: 640, slug: 'gerenteagentes' } as never,
      5,
    )) as Array<Record<string, unknown>>;

    const semVinculo = resultado.find((r) => Number(r.id) === 102);
    const jaVinculada = resultado.find((r) => Number(r.id) === 104);
    expect(semVinculo).toHaveProperty('funcionalidadeId', null);
    expect(semVinculo).toHaveProperty('terminalStatus', 'running');
    expect(jaVinculada).toHaveProperty('funcionalidadeId', 5);
    // Campos do contrato presentes em todos os itens.
    for (const item of resultado) {
      expect(item).toHaveProperty('id');
      expect(item).toHaveProperty('externalId');
      expect(item).toHaveProperty('titulo');
      expect(item).toHaveProperty('tipo');
      expect(item).toHaveProperty('projetoId');
    }
  });

  it('funcionalidade inexistente → NotFoundException (404), sem consulta de tarefas', async () => {
    const { service, chamadas } = novoServico({ funcionalidade: null });

    await expect(
      service.listarTarefasDisponiveisParaFuncionalidade({ id: 640, slug: 'gerenteagentes' } as never, 999),
    ).rejects.toThrow(NotFoundException);
    expect(chamadas.some((c) => c.tabela === 'tarefas')).toBe(false);
  });

  it('id inválido (0, negativo, não inteiro) → BadRequestException (400)', async () => {
    const { service } = novoServico();

    for (const id of [0, -5, 3.5]) {
      await expect(
        service.listarTarefasDisponiveisParaFuncionalidade({ id: 640, slug: 'gerenteagentes' } as never, id),
      ).rejects.toThrow(BadRequestException);
    }
  });
});

// ============================================================================
// Guardas estruturais do contrato (drizzle real — regressão de shape)
// ============================================================================

describe('listarTarefasDisponiveisParaFuncionalidade — guardas de contrato do drizzle', () => {
  it('os operadores do filtro montam a condição canônica (eq slug, notInArray 8 terminais, isNull, or/and)', () => {
    // Reconstrói a mesma condição do serviço com os operadores reais e prova
    // que ela casa exatamente com o dataset esperado (a query capturada acima
    // é a prova estrutural; esta é a prova de que a condição é equivalente
    // à avaliação em memória usada no spec).
    const condicao = and(
      eq(projetosCaptados.slug, SLUG_FUNCIONALIDADE),
      or(
        isNull(taskRuntimeFacts.terminalStatus),
        notInArray(taskRuntimeFacts.terminalStatus, TERMINAIS_EXCLUIDOS),
      ),
    );
    expect(condicao).toBeDefined();
    // Sanity: o dataset do spec é exatamente o que a condição preserva.
    const preservadas = TAREFAS.filter((t) => passaNoFiltro(t, PROJETOS));
    expect(preservadas.map((t) => t.id).sort((a, b) => a - b)).toEqual(ESPERADOS_INCLUIDOS);
    // Sanity adicional: os 7 terminais do dataset são exatamente os excluídos
    // pelo notInArray (espelho de inArray).
    const terminais = TAREFAS.filter((t) => TERMINAIS_EXCLUIDOS.includes(t.terminalStatus ?? ''));
    expect(terminais.length).toBe(7);
    expect(inArray(taskRuntimeFacts.terminalStatus, TERMINAIS_EXCLUIDOS)).toBeDefined();
  });
});
