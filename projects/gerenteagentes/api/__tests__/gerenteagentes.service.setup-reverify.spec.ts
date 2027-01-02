// @vitest-environment node
/**
 * task-p2-1429 (subtarefa 3): rota oficial POST /gerenteagentes/projetos/:id/
 * setup/reverify — re-verificação canônica de setup SEM SQL manual.
 *
 * Cenários (critérios de aceite da subtarefa):
 * - standalone 'failed' herdado + evidência JSON válida na subtarefa verified +
 *   artefato em disco ⇒ 'verified' (setup_verified_at, setup_evidence com
 *   procedência da rota) e tarefas retidas liberadas com o critério exato de
 *   releaseProjectTasksAfterSetup (só bloqueios 'setup_not_verified:%' +
 *   TASK_RESUME_REQUESTED via motor_outbox);
 * - sem evidência válida ⇒ 'failed' com reasons explícitas;
 * - bind ausente (repo inacessível) ⇒ razão 'bind ausente no compose' (sem 500);
 * - monorepo sem smoke_test válido continua REPROVADO (smoke inegociável);
 * - já 'verified' nunca é rebaixado (no-op idempotente);
 * - reexecução é idempotente (messageId determinístico no outbox);
 * - auditoria: evento setup_reverified/setup_reverify_failed com o ator.
 *
 * Disciplina igual ao motor: resolveSetupProjectDir lê o disco REAL (mesmo
 * comportamento de ProjectSetupGate no motor) — os fixtures usam diretórios
 * temporários (mkdtemp), que é a "prova de fogueira" do artefato.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import type { SQL } from 'drizzle-orm';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GerenteAgentesService } from '../gerenteagentes.service';
import {
  bloqueios,
  motorOutbox,
  projetosCaptados,
  projetoMotorConfig,
  subtarefas,
  tarefas,
  tarefaChats,
  tarefaEventos,
} from '../../schema';

const PROJETO_ID = 19;
const SLUG = 'painel-fake';
const TAREFA_SETUP_ID = 501;
const ATOR = 'alexandre@global.com';

const EVIDENCIA_STANDALONE_OK = JSON.stringify({
  checklist: { repoInspected: true, analystContext: true, commitPush: true },
  gates: { build: { command: 'npm run build', exit_code: 0 }, unit_test: { command: 'npm test', exit_code: 0 } },
  origem: 'setup_standalone_sem_ambiente',
});

const SMOKE_OK = { url: 'http://localhost:3003/api/health', method: 'GET', status: 200, timestamp: '2026-12-30T12:00:00.000Z' };
const EVIDENCIA_MONOREPO_OK = JSON.stringify({
  checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true },
  smoke_test: SMOKE_OK,
});

let baseDir = '';
/** Repo standalone válido: raiz + docs/CONTEXTO-ANALISTA.md. */
let repoStandalone = '';
/** Repo monorepo válido: projects/<slug> com fatos de disco do checklist. */
let repoMonorepo = '';

beforeAll(async () => {
  baseDir = await mkdtemp(join(tmpdir(), 'reverify-'));
  repoStandalone = join(baseDir, 'painel');
  await mkdir(join(repoStandalone, 'docs'), { recursive: true });
  await writeFile(join(repoStandalone, 'docs', 'CONTEXTO-ANALISTA.md'), '# Contexto\n', 'utf8');
  repoMonorepo = join(baseDir, 'mono');
  const subdir = join(repoMonorepo, 'projects', SLUG);
  await mkdir(join(subdir, 'migrations'), { recursive: true });
  await mkdir(join(subdir, 'docs'), { recursive: true });
  await writeFile(join(subdir, 'docs', 'CONTEXTO-ANALISTA.md'), '# Contexto\n', 'utf8');
  await writeFile(join(subdir, 'package.json'), '{}', 'utf8');
  await writeFile(join(subdir, 'config.ts'), '', 'utf8');
  await writeFile(join(subdir, 'schema.ts'), '', 'utf8');
});

afterAll(async () => {
  if (baseDir) await rm(baseDir, { recursive: true, force: true });
});

interface EstadoOpts {
  setupStatus?: string;
  setupEvidence?: Record<string, unknown> | null;
  /** undefined ⇒ config standalone default; null ⇒ linha inexistente. */
  configRow?: Record<string, unknown> | null;
  /** undefined ⇒ tarefa setup gravada no executor projeto_id=1; null ⇒ inexistente. */
  tarefaSetup?: { id: number; projetoId: number; externalId: string } | null;
  resultadoSubtarefa?: string | null;
  retidasRows?: Array<{ id: number; externalId: string | null }>;
}

const DIALECT = new MySqlDialect();

function filtrarTarefasPorWhere(
  rows: Array<{ id: number; projetoId: number; externalId: string }>,
  whereCond: unknown,
): Array<{ id: number }> {
  if (!whereCond) return rows.map((r) => ({ id: r.id }));
  const { sql, params } = DIALECT.sqlToQuery(whereCond as SQL);
  const colunas: Array<'projeto_id' | 'external_id'> = [];
  const regex = /`(projeto_id|external_id)`\s*=\s*\?/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(sql)) !== null) {
    colunas.push(m[1] as 'projeto_id' | 'external_id');
  }
  return rows
    .filter((row) => colunas.every((col, idx) => {
      const val = params[idx];
      if (col === 'projeto_id') return Number(row.projetoId) === Number(val);
      if (col === 'external_id') return row.externalId === String(val);
      return true;
    }))
    .map((r) => ({ id: r.id }));
}

function montarCenario(estado: EstadoOpts) {
  const capturas = {
    updatesProjetos: [] as Array<Record<string, unknown>>,
    updatesBloqueios: [] as Array<Record<string, unknown>>,
    insertsOutbox: [] as Array<Record<string, unknown>>,
    insertsEventos: [] as Array<Record<string, unknown>>,
    insertsChats: [] as Array<Record<string, unknown>>,
  };

  const tarefasDb = estado.tarefaSetup === null
    ? []
    : [estado.tarefaSetup ?? { id: TAREFA_SETUP_ID, projetoId: 1, externalId: `setup-${SLUG}` }];

  const resolveForaTx = (table: unknown, whereCond: unknown): unknown[] => {
    if (table === projetosCaptados) {
      return [{
        id: PROJETO_ID,
        slug: SLUG,
        setupStatus: estado.setupStatus ?? 'failed',
        setupError: 'legado do SQL manual de 30/12',
        setupVerifiedAt: null,
        setupEvidence: estado.setupEvidence ?? null,
      }];
    }
    if (table === projetoMotorConfig) {
      if (estado.configRow === null) return [];
      return [estado.configRow ?? { projectLayout: 'standalone', deployKind: 'manual', repoPath: repoStandalone }];
    }
    if (table === tarefas) return filtrarTarefasPorWhere(tarefasDb, whereCond);
    if (table === subtarefas) {
      return estado.resultadoSubtarefa != null ? [{ resultado: estado.resultadoSubtarefa }] : [];
    }
    return [];
  };

  // Cadeia thenable (drizzle executável): select().from(T).where().limit()/orderBy()
  // — resolve por tabela respeitando o WHERE em `tarefas`.
  const makeChain = (resolve: (table: unknown, whereCond: unknown) => unknown[]) => {
    const chain: Record<string, unknown> = {};
    let currentTable: unknown = null;
    let currentWhere: unknown = null;
    chain.select = vi.fn(() => chain);
    chain.from = vi.fn((table: unknown) => { currentTable = table; return chain; });
    chain.where = vi.fn((cond: unknown) => { currentWhere = cond; return chain; });
    chain.orderBy = vi.fn(() => chain);
    chain.limit = vi.fn(() => chain);
    chain.then = (onFulfilled?: (rows: unknown[]) => unknown, onRejected?: (err: unknown) => unknown) =>
      Promise.resolve(resolve(currentTable, currentWhere)).then(onFulfilled, onRejected);
    return chain;
  };

  const fakeQuery = (onValues: (vals: Record<string, unknown>) => void) => {
    const builder: Record<string, unknown> = {};
    builder.values = vi.fn((vals: Record<string, unknown>) => {
      onValues(vals);
      return builder;
    });
    builder.onDuplicateKeyUpdate = vi.fn(async () => undefined);
    builder.$returningId = undefined;
    builder.catch = vi.fn((handler: (e: unknown) => unknown) => Promise.resolve().catch(handler));
    return builder;
  };

  const makeUpdate = (tableCapturada: unknown, sink: Array<Record<string, unknown>>) => vi.fn((table: unknown) => ({
    set: vi.fn((vals: Record<string, unknown>) => {
      if (table === tableCapturada) sink.push(vals);
      return { where: vi.fn(async () => undefined) };
    }),
  }));

  const tx = {
    select: vi.fn(() => makeChain(() => estado.retidasRows ?? [])),
    update: makeUpdate(projetosCaptados, capturas.updatesProjetos),
    insert: vi.fn((table: unknown) => fakeQuery((vals) => {
      if (table === motorOutbox) capturas.insertsOutbox.push(vals);
      if (table === tarefaEventos) capturas.insertsEventos.push(vals);
      if (table === tarefaChats) capturas.insertsChats.push(vals);
    })),
  };
  // update de bloqueios dentro da tx (mesma shape, captura em sink próprio).
  const updateOriginal = tx.update;
  (tx as unknown as Record<string, unknown>).update = vi.fn((table: unknown) => {
    if (table === bloqueios) {
      return {
        set: vi.fn((vals: Record<string, unknown>) => {
          capturas.updatesBloqueios.push(vals);
          return { where: vi.fn(async () => undefined) };
        }),
      };
    }
    return updateOriginal(table);
  });

  const db = {
    select: vi.fn(() => makeChain(resolveForaTx)),
    update: makeUpdate(projetosCaptados, capturas.updatesProjetos),
    insert: vi.fn((table: unknown) => fakeQuery((vals) => {
      if (table === tarefaEventos) capturas.insertsEventos.push(vals);
      if (table === tarefaChats) capturas.insertsChats.push(vals);
    })),
    transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
  };

  const service = new GerenteAgentesService(
    { obter: async () => db } as never,
    {} as never,
    {} as never,
    { get: () => undefined } as never,
  );

  const chamar = (projetoId = PROJETO_ID) =>
    service.reverifyProjectSetup(
      { id: projetoId, slug: SLUG, nome: 'Painel Fake' } as never,
      projetoId,
      ATOR,
    );

  return { service, db, capturas, chamar };
}

describe('reverifyProjectSetup — rota oficial POST /projetos/:id/setup/reverify', () => {
  it('id inválido → BadRequestException', async () => {
    const { chamar } = montarCenario({});
    await expect(chamar(0)).rejects.toThrow('id do projeto inválido');
    await expect(chamar(-3)).rejects.toThrow('id do projeto inválido');
  });

  it('standalone failed herdado + evidência válida + artefato em disco → verified, com procedência e liberação das retidas', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      resultadoSubtarefa: `Setup concluído. Evidência:\n${EVIDENCIA_STANDALONE_OK}\n::DONE::`,
      retidasRows: [{ id: 777, externalId: 'task-p19-777' }],
    });

    const resposta = await chamar();

    expect(resposta.setupStatus).toBe('verified');
    expect(resposta.releasedTasks).toEqual([{ taskId: 777, externalId: 'task-p19-777' }]);

    const update = capturas.updatesProjetos[0];
    expect(update?.setupStatus).toBe('verified');
    expect(update?.setupError).toBeNull();
    expect(update?.setupVerifiedAt).toBeInstanceOf(Date);
    const evidencia = update?.setupEvidence as Record<string, unknown>;
    expect(evidencia.origem).toBe('setup_standalone_sem_ambiente');
    expect(evidencia.origem_rota).toBe('setup_reverify');
    expect(evidencia.artifacts).toEqual(['docs/CONTEXTO-ANALISTA.md']);
    expect(typeof evidencia.reverified_at).toBe('string');

    // liberação: só bloqueio setup_not_verified + TASK_RESUME_REQUESTED no outbox.
    expect(capturas.updatesBloqueios).toHaveLength(1);
    expect(capturas.updatesBloqueios[0]).toEqual({ resolvedAt: expect.any(Date) });
    expect(capturas.insertsOutbox).toHaveLength(1);
    const outbox = capturas.insertsOutbox[0]!;
    expect(outbox.type).toBe('TASK_RESUME_REQUESTED');
    expect(outbox.taskId).toBe('task-p19-777');
    expect(outbox.messageId).toBe(`setup-reverify-${SLUG}-777`);
    expect(outbox.payloadJson).toEqual({ reason: 'project_setup_verified', projectSlug: SLUG });

    // auditoria: evento com ator + chat legível best-effort.
    const evento = capturas.insertsEventos.find((e) => e.evento === 'setup_reverified');
    expect(evento?.ator).toBe(ATOR);
    expect((evento?.payload as Record<string, unknown>).outcome).toBe('verified');
    expect(capturas.insertsChats.length).toBeGreaterThanOrEqual(1);
  });

  it('sem evidência válida (prosa sem JSON) → failed com reasons explícitas, sem tocar em bloqueios/outbox', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      resultadoSubtarefa: 'Configurei o repo, revisei a arquitetura e commitei. Tudo certo. ::DONE::',
    });

    const resposta = await chamar();

    expect(resposta.setupStatus).toBe('failed');
    expect(resposta.releasedTasks).toEqual([]);
    expect(resposta.reasons?.join('\n')).toContain(
      'nenhum resultado de subtarefa verified com evidência JSON válida (smoke_test ou checklist standalone)',
    );
    const update = capturas.updatesProjetos[0];
    expect(update?.setupStatus).toBe('failed');
    expect(String(update?.setupError)).toContain('re-verificação oficial');
    expect(capturas.insertsOutbox).toHaveLength(0);
    expect(capturas.updatesBloqueios).toHaveLength(0);
    expect(capturas.insertsEventos.some((e) => e.evento === 'setup_reverify_failed')).toBe(true);
  });

  it('repo inacessível (bind ausente) → failed com razão "bind ausente no compose", nunca exceção', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      configRow: { projectLayout: 'standalone', deployKind: 'manual', repoPath: join(baseDir, 'repo-que-nao-existe') },
      resultadoSubtarefa: EVIDENCIA_STANDALONE_OK,
    });

    const resposta = await chamar();

    expect(resposta.setupStatus).toBe('failed');
    expect(resposta.reasons?.join('\n')).toContain('bind ausente no compose');
    expect(resposta.reasons?.join('\n')).toContain('INFRA.md');
    expect(capturas.updatesProjetos[0]?.setupStatus).toBe('failed');
  });

  it('artefato docs/CONTEXTO-ANALISTA.md ausente no disco → failed com razão do artefato', async () => {
    const repoSemArtefato = join(baseDir, 'sem-artefato');
    await mkdir(repoSemArtefato, { recursive: true });
    const { chamar } = montarCenario({
      setupStatus: 'failed',
      configRow: { projectLayout: 'standalone', deployKind: 'manual', repoPath: repoSemArtefato },
      resultadoSubtarefa: EVIDENCIA_STANDALONE_OK,
    });
    const resposta = await chamar();
    expect(resposta.setupStatus).toBe('failed');
    expect(resposta.reasons?.join('\n')).toContain('artefato obrigatório ausente: docs/CONTEXTO-ANALISTA.md');
  });

  it('monorepo sem smoke_test válido continua reprovado (não regride gate monorepo)', async () => {
    const { chamar } = montarCenario({
      setupStatus: 'failed',
      configRow: { projectLayout: 'monorepo', deployKind: 'blue-green-api', repoPath: repoMonorepo },
      resultadoSubtarefa: JSON.stringify({
        checklist: { structure: true, configSchemaMigrations: true, registries: true, repoPath: true },
      }),
    });
    const resposta = await chamar();
    expect(resposta.setupStatus).toBe('failed');
    // Candidato monorepo exige smoke_test válido (mesmo predicado do reconcile
    // canônico): JSON só com checklist não é candidato → reprovação canônica.
    expect(resposta.reasons?.join('\n')).toContain('evidência smoke_test JSON válida');
    // Rejeição item-a-item do checklist monorepo com smoke presente está coberta
    // pelo teste de paridade (gate de evidência sobre os mesmos fixtures).
  });

  it('monorepo com smoke 2xx + item falso no checklist mas disco completo → verified via re-derivada (paridade canônica)', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      configRow: { projectLayout: 'monorepo', deployKind: 'blue-green-api', repoPath: repoMonorepo },
      resultadoSubtarefa: EVIDENCIA_MONOREPO_OK.replace('"registries": true', '"registries": false'),
    });
    const resposta = await chamar();
    expect(resposta.setupStatus).toBe('verified');
    const evidencia = capturas.updatesProjetos[0]?.setupEvidence as Record<string, unknown>;
    expect(evidencia.checklist_source).toBe('derived_disk_contradiction');
  });

  it('já verified → no-op: nunca rebaixa, não escreve nada', async () => {
    const { capturas, chamar } = montarCenario({ setupStatus: 'verified', resultadoSubtarefa: null });
    const resposta = await chamar();
    expect(resposta.setupStatus).toBe('verified');
    expect(resposta.releasedTasks).toEqual([]);
    expect(capturas.updatesProjetos).toHaveLength(0);
    expect(capturas.insertsOutbox).toHaveLength(0);
    expect(capturas.insertsEventos.some((e) => e.evento === 'setup_reverify_skipped')).toBe(true);
  });

  it('evidência persistida (setup_evidence) recupera estado legado sem resultado verified', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      resultadoSubtarefa: null,
      setupEvidence: {
        checklist: { repoInspected: true, analystContext: true, commitPush: true },
        origem: 'setup_standalone_sem_ambiente',
      },
    });
    const resposta = await chamar();
    expect(resposta.setupStatus).toBe('verified');
    const evidencia = capturas.updatesProjetos[0]?.setupEvidence as Record<string, unknown>;
    expect(evidencia.evidence_source).toBe('setup_evidence_persistida');
  });

  it('idempotência em reexecução: messageId determinístico por tarefa retida (sem duplicar comando)', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      resultadoSubtarefa: EVIDENCIA_STANDALONE_OK,
      retidasRows: [{ id: 777, externalId: 'task-p19-777' }],
    });
    await chamar();
    await chamar();
    expect(capturas.insertsOutbox).toHaveLength(2);
    expect(capturas.insertsOutbox[0]?.messageId).toBe(capturas.insertsOutbox[1]?.messageId);
  });

  it('config ausente → repo_path vazio com razão explícita (fail-closed)', async () => {
    const { chamar } = montarCenario({
      setupStatus: 'failed',
      configRow: null,
      resultadoSubtarefa: EVIDENCIA_STANDALONE_OK,
    });
    const resposta = await chamar();
    expect(resposta.setupStatus).toBe('failed');
    expect(resposta.reasons?.join('\n')).toContain('repo_path do projeto ausente');
  });

  it('regressão postdeploy task-p2-1429: tarefa setup-<slug> em projeto_id=1 (executor) é encontrada para projeto alvo id=19', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      tarefaSetup: { id: TAREFA_SETUP_ID, projetoId: 1, externalId: `setup-${SLUG}` },
      resultadoSubtarefa: `Setup concluído:\n${EVIDENCIA_STANDALONE_OK}\n::DONE::`,
    });
    const resposta = await chamar(PROJETO_ID);
    expect(resposta.setupStatus).toBe('verified');
    const evento = capturas.insertsEventos.find((e) => e.evento === 'setup_reverified');
    expect(evento).toBeDefined();
    expect(evento?.tarefaId).toBe(TAREFA_SETUP_ID);
  });

  it('tarefa setup-<slug> ausente → failed com razão explícita "não encontrada"', async () => {
    const { capturas, chamar } = montarCenario({
      setupStatus: 'failed',
      tarefaSetup: null,
      resultadoSubtarefa: EVIDENCIA_STANDALONE_OK,
    });
    const resposta = await chamar(PROJETO_ID);
    expect(resposta.setupStatus).toBe('failed');
    expect(resposta.reasons?.join('\n')).toContain(
      `tarefa setup canônica 'setup-${SLUG}' não encontrada para o projeto ${PROJETO_ID}`,
    );
    expect(capturas.insertsEventos).toHaveLength(0);
  });
});
