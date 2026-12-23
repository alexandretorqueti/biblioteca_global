// @vitest-environment node
/**
 * Subtarefa 2 (tarefa fix-prompts-verificacao-posdeploy-1347) —
 * `listarPrompts` blindado contra registros fora do catálogo.
 *
 * Defeito confirmado pela verificação 1347: uma linha legítima em
 * `prompts_agentes` (`monitor.verificacao_pos_deploy`, seed das migrations
 * 0083/0137) sem entrada correspondente em `AGENT_PROMPT_CATALOG` fazia o
 * `catalogEntryStatic` lançar BadRequestException e derrubar o GET inteiro.
 *
 * Comportamento esperado (implementado aqui):
 * - chave no catálogo → `allowedMarkers` = markers da entrada (+ `**CONTRATOSAIDA**`
 *   quando há contractKey) e `foraDoCatalogo: false`;
 * - chave FORA do catálogo → a linha volta marcada `foraDoCatalogo: true` com
 *   `allowedMarkers: []`, sem quebrar a resposta;
 * - `salvarRascunhoPrompt`/`publicarVersaoPrompt` continuam rígidos: chave
 *   desconhecida → BadRequestException 'Prompt desconhecido'.
 */
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import { GerenteAgentesService } from '../gerenteagentes.service';
import { AGENT_PROMPT_CATALOG } from '../../src/prompts/prompt-catalog';
import { validatePromptTemplate } from '../../src/prompts/PromptTemplateEngine';
import { promptsAgentes, promptsVersoes, promptsMascaras, promptsContratos, promptsContratosVersoes } from '../../schema';

type Row = Record<string, unknown>;

interface CapturedInsert { table: unknown; values: Record<string, unknown> }
interface CapturedUpdate { table: unknown; set: Record<string, unknown> }

/** Coleta parâmetros vinculados (`.value`) de uma condição SQL do Drizzle, recursivamente (and/or aninham queryChunks). */
function collectParams(cond: unknown, acc: { strs: string[]; nums: number[] } = { strs: [], nums: [] }) {
  if (cond === null || cond === undefined) return acc;
  if (typeof cond === 'string') {
    if (/^-?\d+$/.test(cond.trim())) acc.nums.push(Number(cond.trim()));
    return acc;
  }
  if (typeof cond === 'number') { acc.nums.push(cond); return acc; }
  if (Array.isArray(cond)) { for (const item of cond) collectParams(item, acc); return acc; }
  if (typeof cond === 'object') {
    const o = cond as Record<string, unknown>;
    if (Array.isArray(o.queryChunks)) collectParams(o.queryChunks, acc);
    else if ('value' in o) {
      const v = o.value;
      if (typeof v === 'string') acc.strs.push(v);
      else if (typeof v === 'number') acc.nums.push(v);
    }
  }
  return acc;
}

function dbMock(options: {
  promptsAgentesRows: Row[];
  promptsVersoesRows: Row[];
  promptsMascarasRows?: Row[];
  promptsContratosRows?: Row[];
  promptsContratosVersoesRows?: Row[];
}) {
  const inserts: CapturedInsert[] = [];
  const updates: CapturedUpdate[] = [];

  const rowsFor = (table: unknown): Row[] => {
    if (table === promptsAgentes) return options.promptsAgentesRows;
    if (table === promptsVersoes) return options.promptsVersoesRows;
    if (table === promptsMascaras) return options.promptsMascarasRows ?? [];
    if (table === promptsContratos) return options.promptsContratosRows ?? [];
    if (table === promptsContratosVersoes) return options.promptsContratosVersoesRows ?? [];
    return [];
  };

  const filter = (table: unknown, cond: unknown): Row[] => {
    const rows = rowsFor(table);
    const { strs, nums } = collectParams(cond);
    if (table === promptsAgentes) {
      const byChave = rows.filter((r) => typeof r.chave === 'string' && strs.includes(r.chave as string));
      if (byChave.length > 0) return byChave;
      const byId = rows.filter((r) => nums.includes(Number(r.id)));
      if (byId.length > 0) return byId;
      // Condição presente sem correspondência → vazio (sincronizar trata como inexistente).
      return strs.length > 0 || nums.length > 0 ? [] : rows;
    }
    if (table === promptsVersoes) {
      if (nums.length >= 2) return rows.filter((r) => nums.includes(Number(r.id)));
      if (nums.length === 1) return rows.filter((r) => r.promptId === nums[0]);
      return rows;
    }
    if (table === promptsMascaras) {
      if (strs.length > 0) return rows.filter((r) => strs.includes(String(r.nome)));
      return rows;
    }
    if (table === promptsContratos) {
      if (strs.length > 0) return rows.filter((r) => strs.includes(String(r.chave)));
      if (nums.length > 0) return rows.filter((r) => nums.includes(Number(r.id)));
      return rows;
    }
    if (table === promptsContratosVersoes) {
      if (nums.length > 0) return rows.filter((r) => nums.includes(Number(r.contratoId)) || nums.includes(Number(r.id)));
      return rows;
    }
    return rows;
  };

  const sortVersoes = (table: unknown, rows: Row[]): Row[] =>
    table === promptsVersoes ? [...rows].sort((a, b) => Number(b.versao ?? 0) - Number(a.versao ?? 0)) : rows;

  /** Thenable: `await chain` e `chain.limit(n)` funcionam sobre o mesmo objeto. */
  const thenable = (rows: Row[]) => ({
    limit: async (_n?: number) => rows,
    then: (onFulfilled?: (v: Row[]) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(onFulfilled, onRejected),
  });

  const db = {
    select: vi.fn(() => ({
      from: (table: unknown) => ({
        orderBy: () => thenable(rowsFor(table)),
        where: (cond: unknown) => ({
          limit: async () => filter(table, cond),
          orderBy: () => thenable(sortVersoes(table, filter(table, cond))),
        }),
      }),
    })),
    insert: vi.fn((table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ table, values });
        return Promise.resolve([{ insertId: 99 }]);
      },
    })),
    update: vi.fn((table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        updates.push({ table, set });
        return { where: async () => undefined };
      },
    })),
  };
  return { db, inserts, updates };
}

function serviceComDb(db: unknown) {
  const config = { get: (key: string) => (key === 'MOTOR_VERSION' ? 'v3' : undefined) } as unknown as ConfigService;
  return new GerenteAgentesService(
    { obter: () => Promise.resolve(db) } as never,
    {} as never,
    {} as never,
    config,
  );
}

const ENTRADA_MONITOR = AGENT_PROMPT_CATALOG.find((entry) => entry.key === 'monitor.verificacao_pos_deploy');
const MARCADORES_MONITOR = ['**BATCHID**', '**TAREFAS**', '**COMMITS**', '**TESTRUNS**', '**DIAGNOSTICOS**'];

function linhaMonitor(): Row {
  return {
    id: 6401,
    chave: 'monitor.verificacao_pos_deploy',
    tipoAgente: 'monitor',
    situacao: 'verificacao_pos_deploy',
    conteudo: ENTRADA_MONITOR!.prompt,
    versaoAtivaId: 9001,
    status: 'active',
    ativo: true,
  };
}

describe('GerenteAgentesService.listarPrompts — blindagem contra registros fora do catálogo (verificação 1347)', () => {
  it('inclui monitor.verificacao_pos_deploy com os 5 marcadores canônicos e sem marca de fora do catálogo', async () => {
    expect(ENTRADA_MONITOR).toBeDefined();
    const { db } = dbMock({
      promptsAgentesRows: [linhaMonitor()],
      promptsVersoesRows: [{ id: 9001, promptId: 6401, versao: 2, texto: ENTRADA_MONITOR!.prompt }],
    });
    const service = serviceComDb(db);

    const res = await service.listarPrompts();

    const entry = res.prompts.find((prompt) => prompt.chave === 'monitor.verificacao_pos_deploy');
    expect(entry).toBeDefined();
    expect(entry!.foraDoCatalogo).toBe(false);
    expect(entry!.allowedMarkers).toEqual(MARCADORES_MONITOR);
    expect(entry!.versions).toHaveLength(1);
    expect(entry!.versions[0]?.id).toBe(9001);
  });

  it('mantém comportamento para entrada com contrato: marcadores + **CONTRATOSAIDA**', async () => {
    const comContrato = AGENT_PROMPT_CATALOG.find((entry) => entry.contractKey);
    expect(comContrato).toBeDefined();
    const linha: Row = {
      id: 10,
      chave: comContrato!.key,
      tipoAgente: comContrato!.agentType,
      situacao: comContrato!.situation,
      conteudo: comContrato!.prompt,
      versaoAtivaId: 20,
      status: 'active',
      ativo: true,
    };
    const { db } = dbMock({ promptsAgentesRows: [linha], promptsVersoesRows: [] });
    const service = serviceComDb(db);

    const res = await service.listarPrompts();
    const entry = res.prompts.find((prompt) => prompt.chave === comContrato!.key);
    expect(entry!.foraDoCatalogo).toBe(false);
    expect(entry!.allowedMarkers).toEqual([...comContrato!.markers, '**CONTRATOSAIDA**']);
  });

  it('registro fora do catálogo NÃO derruba a listagem: volta com foraDoCatalogo=true e allowedMarkers=[]', async () => {
    const linhaFora: Row = {
      id: 777,
      chave: 'agente.prompt_inventado',
      tipoAgente: 'dev',
      situacao: 'qualquer',
      conteudo: 'texto órfão',
      versaoAtivaId: null,
      status: 'draft',
      ativo: true,
    };
    const { db } = dbMock({
      promptsAgentesRows: [linhaFora, linhaMonitor()],
      promptsVersoesRows: [{ id: 888, promptId: 777, versao: 1, texto: 'texto órfão' }],
    });
    const service = serviceComDb(db);

    const res = await service.listarPrompts();

    expect(res.prompts).toHaveLength(2);
    const fora = res.prompts.find((prompt) => prompt.chave === 'agente.prompt_inventado');
    expect(fora).toBeDefined();
    expect(fora!.foraDoCatalogo).toBe(true);
    expect(fora!.allowedMarkers).toEqual([]);
    expect(fora!.versions).toHaveLength(1);
    // A demais linhas continuam normais — a lista inteira não caiu.
    const dentro = res.prompts.find((prompt) => prompt.chave === 'monitor.verificacao_pos_deploy');
    expect(dentro!.foraDoCatalogo).toBe(false);
    expect(dentro!.allowedMarkers).toEqual(MARCADORES_MONITOR);
  });
});

describe('GerenteAgentesService — rascunho/publicação do monitor.verificacao_pos_deploy e rigidez contra chave desconhecida', () => {
  it('validatePromptTemplate aceita o texto v2 com os 5 marcadores (sem desconhecidos/ausentes)', () => {
    const validation = validatePromptTemplate(ENTRADA_MONITOR!.prompt, MARCADORES_MONITOR);
    expect(validation.ok).toBe(true);
    expect(validation.unknown).toEqual([]);
  });

  it('salvarRascunhoPrompt e publicarVersaoPrompt funcionam para monitor.verificacao_pos_deploy', async () => {
    const { db, inserts, updates } = dbMock({
      promptsAgentesRows: [linhaMonitor()],
      promptsVersoesRows: [{ id: 9001, promptId: 6401, versao: 1, texto: ENTRADA_MONITOR!.prompt, contratoVersaoId: null }],
    });
    const service = serviceComDb(db);

    const rascunho = await service.salvarRascunhoPrompt(6401, ENTRADA_MONITOR!.prompt, 'revisão do prompt de verificação', 'teste');
    expect(rascunho.versao).toBe(2);
    expect(rascunho.validation.ok).toBe(true);
    const versaoInsert = inserts.find((insert) => insert.table === promptsVersoes && Number(insert.values.promptId) === 6401);
    expect(versaoInsert).toBeDefined();
    expect(versaoInsert!.values.texto).toBe(ENTRADA_MONITOR!.prompt);

    const publicacao = await service.publicarVersaoPrompt(6401, 9001);
    expect(publicacao).toMatchObject({ ok: true, promptId: 6401, versionId: 9001 });
    const ativa = updates.find((update) => update.table === promptsAgentes && update.set.versaoAtivaId === 9001);
    expect(ativa).toBeDefined();
    expect(ativa!.set.status).toBe('active');
  });

  it('chave fora do catálogo continua REJEITADA com BadRequestException em rascunho e publicação', async () => {
    const linhaFora: Row = { id: 777, chave: 'agente.prompt_inventado', conteudo: 'x', versaoAtivaId: null, status: 'draft' };
    const { db } = dbMock({
      promptsAgentesRows: [linhaFora],
      promptsVersoesRows: [{ id: 888, promptId: 777, versao: 1, texto: '**QUALQUER**', contratoVersaoId: null }],
    });
    const service = serviceComDb(db);

    await expect(service.salvarRascunhoPrompt(777, 'texto', undefined, undefined))
      .rejects.toThrow(BadRequestException);
    await expect(service.salvarRascunhoPrompt(777, 'texto', undefined, undefined))
      .rejects.toThrow(/Prompt desconhecido: agente\.prompt_inventado/);
    await expect(service.publicarVersaoPrompt(777, 888))
      .rejects.toThrow(/Prompt desconhecido/);
  });
});
