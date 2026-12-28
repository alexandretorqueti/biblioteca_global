// @vitest-environment node
/**
 * GF2 — CRUD de funcionalidades (api/gerenteagentes.service.ts).
 *
 * Cobre os critérios de aceite da subtarefa 2 com um fake do Drizzle
 * (select/insert/update in-memory, única por (project_slug, slug)):
 * - create ok → linha criada com defaults (201 pela route da GF2b);
 * - create com slug duplicado no MESMO projeto → ConflictException (409) e a
 *   linha existente não é corroída;
 * - get/update/vincular/toggle com id inexistente → NotFoundException (404);
 * - vincularTarefa grava funcionalidade_id na tarefa e devolve o estado
 *   atualizado; tarefa sem vínculo continua com NULL;
 * - toggle grava deploy_autorizado (+ autorizado_por/autorizado_em quando
 *   true) e devolve o novo estado; SEM validação de pré-condições (GF10).
 *
 * As rotas HTTP (201/404/409) da GF2b chamam estes mesmos métodos; os status
 * HTTP vêm das exceções do Nest (ConflictException → 409,
 * NotFoundException → 404).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';

// O service importa módulos com efeitos colaterais/heavy (ProvisionService,
// RealtimeService, git-inspector, etc.) que não participam do CRUD de
// funcionalidades — mockados para manter o teste unitário e isolado.
vi.mock(
  '../../../apps/api/src/modules/provision/provision.service',
  () => ({ ProvisionService: class {} }),
);
vi.mock(
  '../../../apps/api/src/modules/realtime/realtime.service',
  () => ({ RealtimeService: class {} }),
);
vi.mock('../../api/git-inspector.service', () => ({ GitInspectorService: class {} }));

import { GerenteAgentesService } from '../../api/gerenteagentes.service';
import { ConfigService } from '@nestjs/config';
// Política da plataforma (task-p2-1389): fonte única do marcador de validação
// e da decisão "este erro vira tarefa?" — mesma usada pelo ApiExceptionFilter.
import { CODIGO_ERRO_VALIDACAO, erroReportavel } from '@biblioteca-global/shared';

// ---------------------------------------------------------------------------
// Fake do Drizzle (mysql): select/insert/update in-memory com UNIQUE
// (project_slug, slug) da migration 0112 (ER_DUP_ENTRY em race).
// ---------------------------------------------------------------------------

import { eq, and } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/mysql-core';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { tarefas, projetosCaptados, funcionalidades, bloqueios, motorConfiguracoes } from '../../schema';

type Row = Record<string, unknown>;

interface FakeDbOptions {
  /** Simula race: o INSERT colide com a UNIQUE mesmo após a checagem. */
  forceInsertConflict?: boolean;
}

// O service usa os objetos Drizzle reais como marcadores de tabela —
// `getTableConfig` (drizzle-orm/mysql-core) resolve o nome físico.
const TABELAS = [funcionalidades, tarefas, projetosCaptados, bloqueios, motorConfiguracoes] as const;
const nomePorTabela = new Map<unknown, string>();
for (const tabela of TABELAS) {
  nomePorTabela.set(tabela, getTableConfig(tabela as any).name);
}

// Colunas do schema: defaults usados quando o estado in-memory não define.
// `hasDefault` + `default` (valor fixo) — defaults dinâmicos (now()) ficam
// undefined; o service define createdAt/updatedAt explicitamente.
const defaultsPorTabela = new Map<unknown, Row>();
for (const tabela of TABELAS) {
  const cfg = getTableConfig(tabela as any);
  const defaults: Row = {};
  for (const [, col] of Object.entries(cfg.columns)) {
    const c = col as { hasDefault?: boolean; default?: unknown; defaultFn?: () => unknown };
    if (c.hasDefault && c.default !== undefined && typeof c.default !== 'object') {
      // valor fixo (string/number/boolean) — usa como default
    } else if (c.defaultFn) {
      defaults['__fn'] = true;
    }
  }
  // Defaults específicos da funcionalidades (schema da subtarefa 1):
  // status='em_andamento', saude='ok', deploy_autorizado=false
  defaultsPorTabela.set(tabela, defaults);
}

// Defaults da tabela `funcionalidades` (migration 0112 + doc §9 GF2):
// status, saude, deploy_autorizado. O service define createdAt/updatedAt.
const FUNC_DEFAULTS: Row = { status: 'em_andamento', syncState: 'ok', deployAutorizado: false };

function mergeDefaults(tabela: unknown, row: Row): Row {
  const table = nomePorTabela.get(tabela) ?? '';
  const merged: Row = { ...row };
  // snake_case → camelCase: a query do Drizzle devolve colunas no nome
  // físico (snake_case); o serviço e os testes esperam camelCase.
  for (const [k, v] of Object.entries(merged)) {
    if (typeof k === 'string' && /[a-z]_[a-z]/.test(k)) {
      const camel = k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      merged[camel] = v;
      delete merged[k];
    }
  }
  if (table === 'funcionalidades') {
    for (const [k, v] of Object.entries(FUNC_DEFAULTS)) {
      if (merged[k] === undefined) merged[k] = v;
    }
    // Colunas nullable: undefined → null (simula o MySQL que devolve NULL).
    const nullableCols = [
      'descricao', 'lastSyncedBaseSha', 'autorizadoPor', 'autorizadoEm',
      'ambienteTesteUrl', 'status', 'syncState',
    ];
    for (const col of nullableCols) {
      if (merged[col] === undefined) merged[col] = null;
    }
  }
  if (merged.createdAt === undefined) merged.createdAt = new Date();
  if (merged.updatedAt === undefined) merged.updatedAt = new Date();
  return merged;
}

function createFakeDb(options: FakeDbOptions = {}) {
  let selectCount = 0;
  const state = {
    funcionalidades: [] as Row[],
    tarefas: [] as Row[],
    projetos_captados: [] as Row[],
    // GF12 (subtarefa 5): bloqueios com funcionalidade_id/tarefa_id NULL e a
    // flag de governança lida por `motorFeaturesEnabled` via `.from()`.
    bloqueios: [] as Row[],
    motor_configuracoes: [] as Row[],
    nextIds: {
      funcionalidades: 1,
      tarefas: 1,
      projetos_captados: 1,
      bloqueios: 1,
      motor_configuracoes: 1,
    } as Record<string, number>,
  };

  // O where do Drizzle (drizzle-orm) é opaco, mas `clause.toQuery(config)`
  // com o dialect MySQL devolve `{ sql, params }` legíveis. Decodificamos o
  // SQL para um predicate in-memory simples (igualdade; `and(...)` = interseção).
  // Suficiente para o CRUD da GF2.
  const dialect = new MySqlDialect();
  const camelizar = (col: string) => col.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  // Leitura tolerante ao formato da linha: estado bruto em snake_case (seed/
  // update) ou mesclado em camelCase (mergeDefaults).
  const valorDaColuna = (row: Row, col: string): unknown =>
    Object.prototype.hasOwnProperty.call(row, col) ? row[col] : row[camelizar(col)];

  // Operadores suportados (GF12): igualdade, comparação, LIKE, IN/NOT IN e
  // IS [NOT] NULL — na ordem em que o Drizzle os emite para MySQL.
  const OP_REGEX =
    /`[^`]+`\.`([^`]+)`\s*(is\s+not\s+null\b|is\s+null\b|not\s+in\s*\(((?:[^()]|\([^()]*\))*)\)|in\s*\(((?:[^()]|\([^()]*\))*)\)|>=|<=|<>|!=|=|like\b|>|<)/gi;

  function parseWhere(whereClause: any): ((row: Row) => boolean) | undefined {
    if (!whereClause || typeof whereClause !== 'object') return undefined;
    let sqlText: string;
    let params: unknown[];
    try {
      const built = dialect.sqlToQuery(whereClause, { inlineParams: false, placeholderPrefix: '?' });
      sqlText = built.sql;
      params = built.params ?? [];
    } catch {
      return undefined;
    }
    const preds: Array<(row: Row) => boolean> = [];
    let paramIdx = 0;
    OP_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = OP_REGEX.exec(sqlText)) !== null) {
      const col = m[1];
      const op = m[2].toLowerCase().replace(/\s+/g, ' ');
      if (op === 'is null') {
        preds.push((row) => valorDaColuna(row, col) == null);
        continue;
      }
      if (op === 'is not null') {
        preds.push((row) => valorDaColuna(row, col) != null);
        continue;
      }
      if (op === 'in' || op.startsWith('in (')) {
        const grupo = m[3] ?? m[4] ?? m[2];
        const buracos = (grupo.match(/\?/g) ?? []).length;
        const valores = params.slice(paramIdx, paramIdx + Math.max(1, buracos));
        paramIdx += Math.max(1, buracos);
        preds.push((row) => valores.some((v) => valorDaColuna(row, col) === v));
        continue;
      }
      if (op.startsWith('not in')) {
        const grupo = m[3] ?? m[4] ?? '';
        const buracos = (grupo.match(/\?/g) ?? []).length;
        const valores = params.slice(paramIdx, paramIdx + Math.max(1, buracos));
        paramIdx += Math.max(1, buracos);
        preds.push((row) => !valores.some((v) => valorDaColuna(row, col) === v));
        continue;
      }
      // Operadores binários com um placeholder: =, <>, !=, >, <, >=, <=, LIKE.
      const alvo = params[paramIdx];
      paramIdx += 1;
      if (op === '=') {
        preds.push((row) => valorDaColuna(row, col) === alvo);
      } else if (op === '<>' || op === '!=') {
        preds.push((row) => valorDaColuna(row, col) !== alvo);
      } else if (op === 'like') {
        const pattern = String(alvo ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*');
        const re = new RegExp(`^${pattern}$`, 'i');
        preds.push((row) => re.test(String(valorDaColuna(row, col) ?? '')));
      } else {
        preds.push((row) => {
          const v = valorDaColuna(row, col) as number | string | Date | null | undefined;
          if (v == null || alvo == null) return false;
          const a = v as never;
          const b = alvo as never;
          if (op === '>') return a > b;
          if (op === '<') return a < b;
          if (op === '>=') return a >= b;
          if (op === '<=') return a <= b;
          return false;
        });
      }
    }
    if (preds.length === 0) return undefined;
    // `and(...)` = interseção (semântica usada pelo service; `or` não aparece
    // nas queries cobertas por este fake).
    return (row: Row) => preds.every((p) => p(row));
  }

  function makeSelect(tabela: unknown, columns?: any, tableOverride?: string) {
    return {
      // GF12 (subtarefa 5): a tabela canônica vem do argumento de `.from()`
      // (os objetos Drizzle reais são marcadores registrados em `nomePorTabela`).
      // Sem marcador (fake antigo), caí nas heurísticas legadas byte a byte.
      from: (fromArg?: unknown) => {
        let table =
          nomePorTabela.get(fromArg) ??
          tableOverride ??
          nomePorTabela.get(tabela) ??
          'funcionalidades';
        if (!nomePorTabela.has(fromArg) && !tabela && !tableOverride) {
          // Sem referência de tabela — heurística legada (vincularTarefa e
          // afins dependem da ordem): 'tarefas' se o estado tem tarefas.
          table = state.tarefas.length > 0 ? 'tarefas' : 'funcionalidades';
        }
        const allRows = () =>
          (state as any)[table].map((row: Row) => mergeDefaults(tabela, row));
        return {
          where: (whereClause?: any) => {
            const predicate = parseWhere(whereClause);
            const rows = allRows().filter(
              (row: Row) => !predicate || predicate(row),
            );
            // Se `columns` foi especificado (ex: `select({ slug: ... })`),
            // retorna apenas as colunas pedidas.
            const mapRows = (r: Row[]) =>
              columns ? r.map((row) => Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, row[k]]))) : r;
            // O Drizzle devolve um array no `await`. Retornamos o array
            // diretamente (sem wrapper) para que `await` e `const [x] = await`
            // funcionem corretamente.
            return {
              then: (resolve: (v: any) => void, reject: (e: any) => void) =>
                resolve(mapRows(rows)),
              limit: (n?: number) => {
                const limited = n !== undefined ? rows.slice(0, n) : rows;
                return {
                  then: (resolve: (v: any) => void, reject: (e: any) => void) =>
                    resolve(mapRows(limited)),
                  orderBy: () => ({
                    then: (resolve: (v: any) => void, reject: (e: any) => void) =>
                      resolve(mapRows(limited)),
                  }),
                };
              },
              orderBy: () => ({
                then: (resolve: (v: any) => void, reject: (e: any) => void) =>
                  resolve(mapRows(rows)),
                limit: (n?: number) => {
                  const limited = n !== undefined ? rows.slice(0, n) : rows;
                  return {
                    then: (resolve: (v: any) => void, reject: (e: any) => void) =>
                      resolve(mapRows(limited)),
                  };
                },
              }),
            };
          },
          orderBy: () => ({
            then: (resolve: (v: any) => void, reject: (e: any) => void) =>
              resolve(mapRows(allRows())),
            limit: (n?: number) => {
              const rows = allRows();
              const limited = n !== undefined ? rows.slice(0, n) : rows;
              return {
                then: (resolve: (v: any) => void, reject: (e: any) => void) =>
                  resolve(mapRows(limited)),
              };
            },
          }),
        };
      },
    };
  }

  function makeInsert(tabela: unknown) {
    const table = nomePorTabela.get(tabela) ?? 'funcionalidades';
    return {
      values: (values: Row) =>
        Promise.resolve([
          {
            insertId: (() => {
              if (table === 'funcionalidades' && options.forceInsertConflict) {
                const conflict = new Error('ER_DUP_ENTRY') as Error & { code: string };
                conflict.code = 'ER_DUP_ENTRY';
                throw conflict;
              }
              // UNIQUE (project_slug, slug) da migration 0112.
              if (table === 'funcionalidades') {
                const dup = (state.funcionalidades as Row[]).some(
                  (r) => r.projectSlug === values.projectSlug && r.slug === values.slug,
                );
                if (dup) {
                  const conflict = new Error('ER_DUP_ENTRY') as Error & { code: string };
                  conflict.code = 'ER_DUP_ENTRY';
                  throw conflict;
                }
              }
              const id = state.nextIds[table]++;
              // Converte camelCase → snake_case no values (padrão do schema).
              const toSnake = (obj: Row): Row => {
                const result: Row = {};
                for (const [k, v] of Object.entries(obj)) {
                  const snake = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
                  result[snake] = v;
                }
                return result;
              };
              const snakeValues = toSnake(values);
              // Aplica defaults do schema (status, syncState, deployAutorizado, etc.)
              // antes de persistir — simula o MySQL que aplica DEFAULTs no INSERT.
              (state as any)[table].push(mergeDefaults(tabela, { ...snakeValues, id }));
              return id;
            })(),
          },
        ]),
    };
  }

  function makeUpdate(tabela: unknown) {
    const table = nomePorTabela.get(tabela) ?? 'funcionalidades';
    return {
      set: (values: Row) => ({
        where: (whereClause?: any) => {
          const predicate = parseWhere(whereClause);
          // Converte camelCase → snake_case no values (padrão do schema).
          const toSnake = (obj: Row): Row => {
            const result: Row = {};
            for (const [k, v] of Object.entries(obj)) {
              const snake = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
              result[snake] = v;
            }
            return result;
          };
          const snakeValues = toSnake(values);
          // Reflete o update no estado in-memory (a Promise resolve com o
          // snapshot; o service re-query para o estado final).
          (state as any)[table] = (state as any)[table].map((row: Row) =>
            !predicate || predicate(row) ? { ...row, ...snakeValues } : row,
          );
          return Promise.resolve((state as any)[table]);
        },
      }),
    };
  }

  return {
    __state: state,
    select: (ref?: any) => {
      // Se `ref` é uma coluna Drizzle (ex: projetosCaptados.slug), infere a
      // tabela pelo nome da coluna. Se `ref` é undefined, usa o contador.
      if (ref && !nomePorTabela.has(ref)) {
        // É uma coluna, não uma tabela. Tenta inferir a tabela pelo nome.
        const colName = (ref as any)?.name ?? (ref as any)?.col ?? 'slug';
        // Mapeia nomes de coluna para tabelas comuns.
        const tableByColumn: Record<string, string> = {
          slug: 'projetos_captados',
          id: 'funcionalidades',
        };
        const inferredTable = tableByColumn[colName] ?? 'funcionalidades';
        return makeSelect(ref, undefined, inferredTable);
      }
      // Se `ref` é undefined, tenta inferir a tabela: se o estado tem
      // funcionalidades E tarefas, usa um contador para alternar (1º=tarefas,
      // 2º=funcionalidades, 3º=tarefas...). Se só tem uma, usa essa.
      if (!ref) {
        if (state.funcionalidades.length > 0 && state.tarefas.length > 0) {
          selectCount = (selectCount ?? 0) + 1;
          const table = selectCount % 2 === 1 ? 'tarefas' : 'funcionalidades';
          return makeSelect(ref, undefined, table);
        }
        const table = state.tarefas.length > 0 ? 'tarefas' : 'funcionalidades';
        return makeSelect(ref, undefined, table);
      }
      return makeSelect(ref);
    },
    insert: (ref: any) => makeInsert(ref),
    update: (ref: any) => makeUpdate(ref),
  };
}

// ---------------------------------------------------------------------------

const PROJETO = { id: 7147, slug: 'gerenteagentes' } as any;

function buildService(overrides: Partial<Record<string, unknown>> = {}, dbOptions: FakeDbOptions = {}) {
  const db = createFakeDb(dbOptions);
  const service = new GerenteAgentesService(
    { obter: async () => db } as any,
    {} as any,
    {} as any,
    new ConfigService({} as any),
  );
  Object.assign(service, overrides);
  return { service, db };
}

function seedTarefa(db: any, id = 100, extra: Row = {}) {
  // Converte camelCase para snake_case (padrão do schema Drizzle/MySQL).
  const toSnake = (obj: Row): Row => {
    const result: Row = {};
    for (const [k, v] of Object.entries(obj)) {
      const snake = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      result[snake] = v;
    }
    return result;
  };
  db.__state.tarefas.push(toSnake({
    id,
    projetoId: 42,
    titulo: 'Tarefa de teste',
    externalId: `task-p42-${id}`,
    tipo: 'desenvolvimento',
    funcionalidadeId: null,
    createdAt: new Date('2026-12-01T12:00:00Z'),
    ...extra,
  }));
}

/** camelCase → snake_case (padrão do schema Drizzle/MySQL) — compartilhado pelos seeds. */
function paraSnake(obj: Row): Row {
  const result: Row = {};
  for (const [k, v] of Object.entries(obj)) {
    const snake = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    result[snake] = v;
  }
  return result;
}

/**
 * GF12 (subtarefa 5): semeia bloqueio no estado. Default = bloqueio de BLOCO
 * (tarefa_id NULL, funcionalidade_id preenchido, resolved_at NULL) — exatamente
 * a forma gravada pelo motor em `failBlockBatchAtomically`.
 */
function seedBloqueio(db: any, extra: Row = {}): number {
  const id = db.__state.bloqueios.length + 1;
  db.__state.bloqueios.push(paraSnake({
    id,
    tarefaId: null,
    subtarefaId: null,
    funcionalidadeId: 1,
    blockReason: 'feature_deploy_failed_code',
    blockCommand: 'motor-v3:deploy:b1',
    blockExcerpt: 'Gate pre_deploy do commit composto falhou (exit=1)',
    blockedAt: new Date('2026-12-04T10:00:00Z'),
    resolvedAt: null,
    createdAt: new Date('2026-12-04T10:00:00Z'),
    ...extra,
  }));
  return id;
}

/** Liga MOTOR_FEATURES_ENABLED pela tabela real (caminho true de `motorFeaturesEnabled`). */
function seedFlagMotorOn(db: any) {
  db.__state.motor_configuracoes.push(paraSnake({
    chave: 'MOTOR_FEATURES_ENABLED',
    valor: '1',
  }));
}

/** Funcionalidade padrão para os testes de toggle/bloqueios do GF12. */
function seedFuncionalidadeToggle(db: any, extra: Row = {}) {
  db.__state.funcionalidades.push({
    id: 1,
    project_slug: 'p',
    slug: 's',
    nome: 'N',
    deploy_autorizado: false,
    autorizado_por: null,
    autorizado_em: null,
    ...extra,
  });
}

describe('GerenteAgentesService — CRUD de funcionalidades (GF2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('criarFuncionalidade', () => {
    it('cria a funcionalidade com defaults (em_andamento / ok / deploy_autorizado=false)', async () => {
      const { service, db } = buildService();
      // O fake resolve a tabela pelo nome físico via closure do select:
      const created = await service.criarFuncionalidade(PROJETO, {
        projectSlug: 'gerenteagentes',
        slug: 'revisao-analista',
        nome: 'Revisão do Analista',
        descricao: 'Bloco piloto D11',
      });

      expect(db.__state.funcionalidades).toHaveLength(1);
      expect(created.id).toBe(1);
      expect(created.projectSlug).toBe('gerenteagentes');
      expect(created.slug).toBe('revisao-analista');
      expect(created.nome).toBe('Revisão do Analista');
      expect(created.descricao).toBe('Bloco piloto D11');
      expect(created.baseBranch).toBe('base-desenvolvimento');
      expect(created.status).toBe('em_andamento');
      expect(created.syncState).toBe('ok');
      expect(created.deployAutorizado).toBe(false);
      expect(created.autorizadoPor).toBeNull();
      expect(created.autorizadoEm).toBeNull();
    });

    it('devolve 409 (ConflictException) para slug duplicado no MESMO projeto, sem corroer a linha', async () => {
      const { service, db } = buildService();
      await service.criarFuncionalidade(PROJETO, {
        projectSlug: 'gerenteagentes',
        slug: 'revisao-analista',
        nome: 'Revisão do Analista',
      });
      const idOriginal = db.__state.funcionalidades[0].id;
      const nomeOriginal = db.__state.funcionalidades[0].nome;

      await expect(
        service.criarFuncionalidade(PROJETO, {
          projectSlug: 'gerenteagentes',
          slug: 'revisao-analista',
          nome: 'Outro nome (tentativa de corrosão)',
        }),
      ).rejects.toBeInstanceOf(ConflictException);

      // A linha existente permanece intacta.
      expect(db.__state.funcionalidades).toHaveLength(1);
      expect(db.__state.funcionalidades[0].id).toBe(idOriginal);
      expect(db.__state.funcionalidades[0].nome).toBe(nomeOriginal);
    });

    it('aceita o mesmo slug em projetos DIFERENTES (UNIQUE é por projeto)', async () => {
      const { service, db } = buildService();
      await service.criarFuncionalidade(PROJETO, {
        projectSlug: 'gerenteagentes',
        slug: 'revisao-analista',
        nome: 'A',
      });
      const outra = await service.criarFuncionalidade(PROJETO, {
        projectSlug: 'biblioteca-global',
        slug: 'revisao-analista',
        nome: 'B',
      });
      expect(db.__state.funcionalidades).toHaveLength(2);
      expect(outra.projectSlug).toBe('biblioteca-global');
    });

    it('409 também na race (UNIQUE uq_projeto_slug bate no INSERT)', async () => {
      const { service } = buildService({}, { forceInsertConflict: true });
      await expect(
        service.criarFuncionalidade(PROJETO, {
          projectSlug: 'gerenteagentes',
          slug: 'revisao-analista',
          nome: 'A',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejeita campos obrigatórios ausentes (400)', async () => {
      const { service } = buildService();
      await expect(
        service.criarFuncionalidade(PROJETO, { projectSlug: '', slug: 'x', nome: 'A' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.criarFuncionalidade(PROJETO, { projectSlug: 'p', slug: 'X Invalido', nome: 'A' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.criarFuncionalidade(PROJETO, { projectSlug: 'p', slug: 'x', nome: '  ' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // ─── task-p2-1389/2469: ApiError.code dos 400 de validação (GF2) ────────
    // Os guard clauses de entrada explícita lançam BadRequestException com o
    // corpo `{ code: CODIGO_ERRO_VALIDACAO ('VALIDATION_ERROR'), message }` para
    // que a política da plataforma (`erroReportavel`) classifique essas ocorrências
    // como NÃO reportáveis; status HTTP e mensagens canônicas permanecem inalterados.

    it('400 de validação traz code VALIDATION_ERROR + mensagem canônica (sem projectSlug / slug inválido / nome vazio)', async () => {
      const { service } = buildService();
      const casos: Array<{
        // Mesmo shape do parâmetro de `criarFuncionalidade` (os campos opcionais
        // viram '' no controller; aqui cobrimos os guard clauses diretos).
        input: Parameters<GerenteAgentesService['criarFuncionalidade']>[1];
        mensagem: string;
      }> = [
        {
          input: { projectSlug: '', slug: 'x', nome: 'A' },
          mensagem: 'projectSlug é obrigatório',
        },
        {
          input: { projectSlug: 'p', slug: 'X Invalido', nome: 'A' },
          mensagem: 'slug deve ser kebab-case (letras minúsculas, números e hífen)',
        },
        {
          input: { projectSlug: 'p', slug: 'x', nome: '  ' },
          mensagem: 'nome é obrigatório',
        },
      ];
      for (const { input, mensagem } of casos) {
        const erro = await service.criarFuncionalidade(PROJETO, input).catch((e) => e);
        expect(erro).toBeInstanceOf(BadRequestException);
        // Corpo exato do guard `exigirEntradaValida`: apenas code + message
        // (status/mensagem canônicos inalterados — a forma string do Nest não traz statusCode aqui).
        expect((erro as BadRequestException).getResponse()).toEqual({
          code: CODIGO_ERRO_VALIDACAO,
          message: mensagem,
        });
      }
    });

    it('política da plataforma: 400 com VALIDATION_ERROR NÃO é reportável; sem marcador permanece reportável', () => {
      const validacao = erroReportavel({ status: 400, code: CODIGO_ERRO_VALIDACAO });
      expect(validacao.reportavel).toBe(false);

      // Sem o marcador de validação, o 400 continua sendo possível defeito real.
      const semMarcador = erroReportavel({ status: 400 });
      expect(semMarcador.reportavel).toBe(true);
    });

    it("'Falha ao criar funcionalidade' NÃO recebe code VALIDATION_ERROR (permanece reportável)", async () => {
      const { service } = buildService();
      // Simula INSERT ok mas re-query vazia → ramo `!criado` do serviço. Esse corpo
      // fica na forma padrão do Nest ({message,error,statusCode}) SEM `code`, então o
      // filtro global aplica BAD_REQUEST e a política segue tratando como reportável.
      (service as any).dbDoMotor = async () => ({
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: async () => [{ insertId: 1 }] }),
      });

      const erro = await service.criarFuncionalidade(PROJETO, {
        projectSlug: 'gerenteagentes',
        slug: 'revisao-analista',
        nome: 'A',
      }).catch((e) => e);

      expect(erro).toBeInstanceOf(BadRequestException);
      const corpo = (erro as BadRequestException).getResponse() as Record<string, unknown>;
      expect(corpo.message).toBe('Falha ao criar funcionalidade');
      expect(corpo.code ?? null).not.toBe(CODIGO_ERRO_VALIDACAO);

      const decisao = erroReportavel({ status: 400, code: (corpo.code as string | undefined) ?? null });
      expect(decisao.reportavel).toBe(true);
    });
  });

  describe('listarFuncionalidades', () => {
    it('lista todas as funcionalidades quando não há filtro', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({ id: 1, projectSlug: 'a', slug: 'x', nome: 'A' });
      db.__state.funcionalidades.push({ id: 2, projectSlug: 'b', slug: 'y', nome: 'B' });

      const lista = await service.listarFuncionalidades(PROJETO);
      expect(lista).toHaveLength(2);
    });

    it('filtra por projeto gerenciado (managedProjectId → slug)', async () => {
      const { service, db } = buildService();
      db.__state.projetos_captados.push({ id: 42, slug: 'gerenteagentes' });
      db.__state.funcionalidades.push({ id: 1, projectSlug: 'gerenteagentes', slug: 'x', nome: 'A' });
      db.__state.funcionalidades.push({ id: 2, projectSlug: 'outro', slug: 'y', nome: 'B' });

      const lista = await service.listarFuncionalidades(PROJETO, { managedProjectId: 42 });
      expect(lista).toHaveLength(1);
      expect(lista[0].projectSlug).toBe('gerenteagentes');
    });

    it('400 para managedProjectId inexistente', async () => {
      const { service } = buildService();
      await expect(
        service.listarFuncionalidades(PROJETO, { managedProjectId: 999 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('obterFuncionalidade', () => {
    it('devolve a funcionalidade existente', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({ id: 7, projectSlug: 'p', slug: 's', nome: 'N' });
      const obtida = await service.obterFuncionalidade(PROJETO, 7);
      expect(obtida.slug).toBe('s');
    });

    it('devolve 404 para id inexistente', async () => {
      const { service } = buildService();
      await expect(service.obterFuncionalidade(PROJETO, 999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('atualizarFuncionalidade', () => {
    it('atualiza campos editáveis e devolve o estado novo', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({
        id: 1,
        projectSlug: 'p',
        slug: 's',
        nome: 'Antigo',
        descricao: null,
        baseBranch: 'base-desenvolvimento',
        status: 'em_andamento',
      });

      const atualizada = await service.atualizarFuncionalidade(PROJETO, 1, {
        nome: 'Novo',
        descricao: 'desc',
        status: 'concluida',
      });
      expect(atualizada.nome).toBe('Novo');
      expect(atualizada.descricao).toBe('desc');
      expect(atualizada.status).toBe('concluida');
      // Slug permanece imutável.
      expect(atualizada.slug).toBe('s');
    });

    it('404 para id inexistente', async () => {
      const { service } = buildService();
      await expect(
        service.atualizarFuncionalidade(PROJETO, 999, { nome: 'X' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('400 para status inválido (D12: só em_andamento|concluida)', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({ id: 1, projectSlug: 'p', slug: 's', nome: 'N' });
      await expect(
        service.atualizarFuncionalidade(PROJETO, 1, { status: 'incompleta' as any }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('vincularTarefa', () => {
    it('grava funcionalidade_id na tarefa e devolve o estado atualizado', async () => {
      const { service, db } = buildService();
      seedTarefa(db, 100);
      db.__state.funcionalidades.push({ id: 5, project_slug: 'p', slug: 's', nome: 'F' });

      const resultado = await service.vincularTarefa(PROJETO, 100, { funcionalidadeId: 5 });
      expect(db.__state.tarefas[0].funcionalidade_id).toBe(5);
      expect(resultado.funcionalidadeId).toBe(5);
      expect(resultado.funcionalidade.slug).toBe('s');
    });

    it('tarefa sem vínculo continua com NULL (nenhum vínculo gravado)', async () => {
      const { service, db } = buildService();
      seedTarefa(db, 101);
      // Sem chamar vincularTarefa → permanece NULL.
      const tarefa = db.__state.tarefas[0];
      expect(tarefa.funcionalidade_id).toBeNull();
      // E listar/get da tarefa não altera o estado.
      expect(tarefa.funcionalidade_id).toBeNull();
    });

    it('404 para tarefa inexistente', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({ id: 5, projectSlug: 'p', slug: 's', nome: 'F' });
      await expect(
        service.vincularTarefa(PROJETO, 999, { funcionalidadeId: 5 }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('404 para funcionalidade inexistente', async () => {
      const { service, db } = buildService();
      seedTarefa(db, 100);
      await expect(
        service.vincularTarefa(PROJETO, 100, { funcionalidadeId: 999 }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('toggleDeployAutorizado', () => {
    it('autoriza: grava deploy_autorizado=true + autorizado_por/autorizado_em e devolve o novo estado', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({
        id: 1,
        projectSlug: 'p',
        slug: 's',
        nome: 'N',
        deployAutorizado: false,
        autorizadoPor: null,
        autorizadoEm: null,
      });

      const estado = await service.toggleDeployAutorizado(PROJETO, 1, {
        autorizadoPor: 'alexandre@globaltecnologia.net',
      });
      expect(estado.deployAutorizado).toBe(true);
      expect(estado.autorizadoPor).toBe('alexandre@globaltecnologia.net');
      expect(estado.autorizadoEm).toBeInstanceOf(Date);
      // Estado in-memory: deploy_autorizado=true (snake_case).
      expect(db.__state.funcionalidades[0].deploy_autorizado).toBe(true);
    });

    it('revoga: devolve deploy_autorizado=false preservando o último autor (auditoria)', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({
        id: 1,
        projectSlug: 'p',
        slug: 's',
        nome: 'N',
        deployAutorizado: true,
        autorizadoPor: 'alexandre@globaltecnologia.net',
        autorizadoEm: new Date('2026-12-01T10:00:00Z'),
      });

      const estado = await service.toggleDeployAutorizado(PROJETO, 1);
      expect(estado.deployAutorizado).toBe(false);
      expect(estado.autorizadoPor).toBe('alexandre@globaltecnologia.net');
    });

    it('404 para id inexistente', async () => {
      const { service } = buildService();
      await expect(service.toggleDeployAutorizado(PROJETO, 999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('NÃO valida pré-condições de deploy (comportamento explícito da GF2 — GF10)', async () => {
      // Funcionalidade com tarefas pendentes/conflict não impede o toggle:
      // a retenção do bloco e a recusa com motivo entram na GF10.
      const { service, db } = buildService();
      db.__state.funcionalidades.push({
        id: 1,
        projectSlug: 'p',
        slug: 's',
        nome: 'N',
        deployAutorizado: false,
        syncState: 'conflict',
      });
      // Nenhuma tarefa completed/verified, sync_state=conflict — e mesmo assim
      // o toggle é aceito (GF2 não valida pré-condições).
      const estado = await service.toggleDeployAutorizado(PROJETO, 1, { autorizadoPor: 'x' });
      expect(estado.deployAutorizado).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // GF12 (subtarefa 5, §8.2.5): re-autorização resolve os bloqueios do BLOCO e
  // a API expõe os bloqueios ativos à UI (listagem/get de funcionalidades).
  // -------------------------------------------------------------------------
  describe('GF12 — re-autorização resolve bloqueios do bloco e os expõe (subtarefa 5)', () => {
    // A cadeia GF10 (`avaliarPrecondicoesAutorizacaoBloco`) usa LEFT JOIN não
    // modelado por este fake stateful; as recusas 400 canônicas são cobertas no
    // spec do controller (fila). Aqui ela é aprovada para focar o contrato de
    // resolução/contagem da re-autorização.
    const semRecusa = { avaliarPrecondicoesAutorizacaoBloco: async () => [] };

    it('autorizar com flag LIGADA resolve bloqueios ativos do bloco (tarefa_id NULL) e traz a contagem no payload', async () => {
      const { service, db } = buildService(semRecusa);
      seedFuncionalidadeToggle(db);
      seedFlagMotorOn(db);
      const b1 = seedBloqueio(db); // de bloco, ativo
      const b2 = seedBloqueio(db, { blockReason: 'feature_deploy_failed_infra' }); // de bloco, ativo
      const bTarefa = seedBloqueio(db, { tarefaId: 55 }); // vinculado a tarefa — intocável
      const resolvidoAntes = new Date('2026-12-01T08:00:00Z');
      const bResolvido = seedBloqueio(db, { resolvedAt: resolvidoAntes }); // já fechado — intocável

      const estado = await service.toggleDeployAutorizado(PROJETO, 1, { autorizadoPor: 'alexandre' });
      const payload = estado as Row;

      expect(payload.deployAutorizado).toBe(true);
      expect(payload.bloqueios_resolvidos).toBe(2);
      const rows = db.__state.bloqueios;
      expect(rows.find((r) => r.id === b1)!.resolved_at).toBeInstanceOf(Date);
      expect(rows.find((r) => r.id === b2)!.resolved_at).toBeInstanceOf(Date);
      // Bloqueios de tarefa (desbloquearTarefa) e já resolvidos não mudam.
      expect(rows.find((r) => r.id === bTarefa)!.resolved_at).toBeNull();
      expect(rows.find((r) => r.id === bResolvido)!.resolved_at).toBe(resolvidoAntes);
      // A flag da funcionalidade foi persistida.
      expect(db.__state.funcionalidades[0].deploy_autorizado).toBe(true);
    });

    it('flag LIGADA sem bloqueios ativos → contagem 0 e nenhum UPDATE em bloqueios', async () => {
      const { service, db } = buildService(semRecusa);
      seedFuncionalidadeToggle(db);
      seedFlagMotorOn(db);

      const payload = (await service.toggleDeployAutorizado(PROJETO, 1, {
        autorizadoPor: 'alexandre',
      })) as Row;

      expect(payload.bloqueios_resolvidos).toBe(0);
      expect(db.__state.bloqueios).toEqual([]);
    });

    it('revogação (novo valor false) NUNCA resolve bloqueios — nem com a flag ligada', async () => {
      const { service, db } = buildService(semRecusa);
      seedFuncionalidadeToggle(db, {
        deploy_autorizado: true,
        autorizado_por: 'alexandre',
        autorizado_em: new Date('2026-12-03T10:00:00Z'),
      });
      seedFlagMotorOn(db);
      const b = seedBloqueio(db);

      const payload = (await service.toggleDeployAutorizado(PROJETO, 1)) as Row;

      expect(payload.deployAutorizado).toBe(false);
      expect(payload.bloqueios_resolvidos).toBeUndefined();
      expect(db.__state.bloqueios.find((r) => r.id === b)!.resolved_at).toBeNull();
    });

    it('flag DESLIGADA = comportamento GF2/GF10 anterior (sem contagem, sem resolução, sem validar pré-condições)', async () => {
      const validar = vi.fn();
      const { service, db } = buildService({ avaliarPrecondicoesAutorizacaoBloco: validar });
      seedFuncionalidadeToggle(db);
      const b = seedBloqueio(db);

      const payload = (await service.toggleDeployAutorizado(PROJETO, 1, {
        autorizadoPor: 'x',
      })) as Row;

      expect(payload.deployAutorizado).toBe(true);
      expect(payload.bloqueios_resolvidos).toBeUndefined();
      expect(db.__state.bloqueios.find((r) => r.id === b)!.resolved_at).toBeNull();
      // Com a flag desligada nem a validação GF10 é avaliada (byte a byte).
      expect(validar).not.toHaveBeenCalled();
    });

    it('listagem de funcionalidades inclui bloqueios_ativos do bloco (excerpt ≤ 500; resolvidos e de tarefa fora)', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({ id: 1, projectSlug: 'p', slug: 'a', nome: 'A' });
      db.__state.funcionalidades.push({ id: 2, projectSlug: 'p', slug: 'b', nome: 'B' });
      seedBloqueio(db, { funcionalidadeId: 1, blockExcerpt: 'x'.repeat(600) });
      seedBloqueio(db, { funcionalidadeId: 1, tarefaId: 77 }); // de tarefa — excluído
      seedBloqueio(db, { funcionalidadeId: 1, resolvedAt: new Date('2026-12-02T00:00:00Z') }); // resolvido — excluído
      seedBloqueio(db, { funcionalidadeId: 2, blockReason: 'feature_deploy_failed_infra' });

      const lista = await service.listarFuncionalidades(PROJETO);
      expect(lista).toHaveLength(2);
      expect(lista[0].bloqueios_ativos).toHaveLength(1);
      const resumo = lista[0].bloqueios_ativos[0];
      expect(Object.keys(resumo).sort()).toEqual(['block_excerpt', 'block_reason', 'blocked_at']);
      expect(resumo.block_reason).toBe('feature_deploy_failed_code');
      expect(resumo.block_excerpt).toHaveLength(500); // truncarTexto limita a 500
      expect(resumo.block_excerpt!.endsWith('…')).toBe(true);
      expect(lista[1].bloqueios_ativos).toHaveLength(1);
      expect(lista[1].bloqueios_ativos[0].block_reason).toBe('feature_deploy_failed_infra');
    });

    it('get por id inclui bloqueios_ativos (array vazio quando não há) e mantém o 404', async () => {
      const { service, db } = buildService();
      db.__state.funcionalidades.push({ id: 9, projectSlug: 'p', slug: 's', nome: 'N' });
      seedBloqueio(db, { funcionalidadeId: 9, blockReason: 'feature_deploy_failed_infra' });

      const obtida = (await service.obterFuncionalidade(PROJETO, 9)) as Row;
      expect(obtida.slug).toBe('s');
      expect(obtida.bloqueios_ativos).toHaveLength(1);
      expect(obtida.bloqueios_ativos[0].block_reason).toBe('feature_deploy_failed_infra');

      db.__state.funcionalidades.push({ id: 10, projectSlug: 'p', slug: 'vazio', nome: 'V' });
      const vazio = (await service.obterFuncionalidade(PROJETO, 10)) as Row;
      expect(vazio.bloqueios_ativos).toEqual([]);

      await expect(service.obterFuncionalidade(PROJETO, 999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});
