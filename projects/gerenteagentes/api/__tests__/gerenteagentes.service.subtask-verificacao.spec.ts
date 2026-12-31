// @vitest-environment node
/**
 * Spec do service/controller — endpoint GET tarefas/:id/subtarefas/:seq/verificacao
 * (task-p2-1379, subtarefa 1 — correção pós-deploy do stub apontado pelo
 * Monitor: a rota NÃO existia na API ativa; irmã `sessao` respondia 401 e a
 * nova respondia 404 "Cannot GET").
 *
 * Critérios cobertos:
 *  - o service executa a SQL canônica parametrizada UMA vez via dbDoMotor()
 *    (sem N+1) com [tarefaId, seq] bindados como params do driver;
 *  - resposta é o array normalizado (camelCase) — zero linhas ⇒ [] com 200;
 *  - tarefa/subtarefa inexistente ou nunca verificada ⇒ [] (a junção não casa
 *    linhas; o service NÃO consulta tarefas/subtarefas antes — nunca 404/500);
 *  - tabela ausente (ER_NO_SUCH_TABLE / errno 1146) ⇒ [] sem 500;
 *  - rota registrada no controller com o path exato e SEM @Roles extra
 *    (rota de leitura da irmã `sessao`; guards do @Controller).
 *
 * Mesmo padrão de mock de `gerenteagentes.service.calibracao-modelos.spec.ts`
 * (a normalização real é provada no teste do módulo puro
 * `api/__tests__/subtask-verificacao.spec.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { PATH_METADATA } from "@nestjs/common/constants";
import type { ConfigService } from "@nestjs/config";

vi.mock("node:https", () => ({ request: vi.fn() }));
vi.mock("node:http", () => ({ request: vi.fn() }));
vi.mock("../../../apps/api/src/modules/crud/project-db.factory", () => ({
  PROJECT_DB_FACTORY: "PROJECT_DB_FACTORY",
}));
vi.mock("../../../apps/api/src/modules/crud/schema-registry", () => ({
  SCHEMA_REGISTRY: "SCHEMA_REGISTRY",
}));
vi.mock("../../../apps/api/src/modules/provision/provision.service", () => ({
  ProvisionService: class {},
}));
vi.mock("../../../apps/api/src/modules/realtime/realtime.service", () => ({
  RealtimeService: class {},
}));

import { GerenteAgentesService } from "../gerenteagentes.service";
import { GerenteAgentesController } from "../gerenteagentes.controller";
import { SUBTASK_VERIFICACAO_SQL } from "../subtask-verificacao";

const PROJETO = { id: 640, slug: "gerenteagentes" } as never;

/** Reconstroi { texto, params } do objeto `SQL` passado ao driver (queryChunks). */
function desgular(arg: unknown): { texto: string; params: unknown[] } {
  const chunks = (arg as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) {
    throw new Error(`db.execute recebeu algo que nao e uma query drizzle: ${String(arg)}`);
  }
  const params: unknown[] = [];
  const flat = (list: unknown[]): string =>
    list
      .map((c) => {
        if (Array.isArray(c)) return flat(c);
        if (typeof c === "string") return c;
        const value = (c as { value?: unknown })?.value;
        if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
          return value.join("");
        }
        params.push(c);
        return "?";
      })
      .join("");
  return { texto: flat(chunks), params };
}

function criarServiceComDb(execute: (...args: unknown[]) => Promise<[unknown[]]>) {
  const db = { execute };
  const factory = { obter: vi.fn().mockResolvedValue(db) };
  const configService = { get: () => undefined } as unknown as ConfigService;
  const service = new GerenteAgentesService(
    factory as never,
    {} as never,
    {} as never,
    configService,
  );
  return { service, factory };
}

const normalizar = (valor: string) => valor.replace(/\s+/g, " ").trim();

describe("GerenteAgentesService.verificacaoSubtarefa — execução da SQL canônica", () => {
  it("executa a query parametrizada exatamente uma vez, no banco do motor, com [tarefaId, seq] bindados", async () => {
    const execute = vi.fn(async (): Promise<[unknown[]]> => [[]]);
    const { service, factory } = criarServiceComDb(execute);

    const resposta = await service.verificacaoSubtarefa(PROJETO, 123, 2);

    expect(factory.obter).toHaveBeenCalledTimes(1);
    expect(factory.obter).toHaveBeenCalledWith({ id: 640 });
    expect(execute).toHaveBeenCalledTimes(1); // sem N+1
    const { texto, params } = desgular(execute.mock.calls[0]?.[0]);
    expect(params).toEqual([123, 2]);
    expect(normalizar(texto)).toBe(
      normalizar(SUBTASK_VERIFICACAO_SQL.replace(/;\s*$/, "")),
    );
    expect(resposta).toEqual([]);
  });

  it("devolve o array normalizado camelCase na ordem do SQL (round → opinion_index)", async () => {
    const rows = [
      {
        round: 1,
        opinion_index: 1,
        model: "deepseek/deepseek-v4-pro",
        verdict: "aprovado",
        confidence: 86,
        confidence_effective: 86,
        summary: "Entrega cobre o escopo.",
        reasons: ["Escopo atendido"],
        guidance: null,
        dev_justification: null,
        files_changed: ["src/x.ts"],
        effective_verdict: "aprovado",
        divergent: 0,
        outcome: "survived",
        created_at: new Date("2026-12-31T10:00:00.000Z"),
      },
      {
        round: 1,
        opinion_index: 2,
        model: "alibaba/qwen3.8-flash",
        verdict: "reprovado",
        confidence: 74,
        confidence_effective: null,
        summary: "Falta teste do critério 2.",
        reasons: ["Critério 2 sem teste"],
        guidance: "Adicionar teste.",
        dev_justification: null,
        files_changed: null,
        effective_verdict: null,
        divergent: 1,
        outcome: null,
        created_at: new Date("2026-12-31T10:05:00.000Z"),
      },
    ];
    const execute = vi.fn(async (): Promise<[unknown[]]> => [rows]);
    const { service } = criarServiceComDb(execute);

    const resposta = await service.verificacaoSubtarefa(PROJETO, 9, 1);

    expect(Array.isArray(resposta)).toBe(true);
    expect(resposta).toHaveLength(2);
    expect(resposta[0]).toMatchObject({
      round: 1,
      opinionIndex: 1,
      effectiveVerdict: "aprovado",
      divergent: false,
      confidenceEffective: 86,
      devJustification: null,
      filesChanged: ["src/x.ts"],
      outcome: "survived",
    });
    expect(resposta[1]).toMatchObject({
      round: 1,
      opinionIndex: 2,
      effectiveVerdict: null,
      divergent: true,
      outcome: null,
      filesChanged: null,
    });
    // Chaves camelCase — nada snake_case vaza para a UI.
    for (const item of resposta) {
      expect(Object.keys(item)).not.toContain("opinion_index");
      expect(Object.keys(item)).not.toContain("effective_verdict");
      expect(Object.keys(item)).toContain("opinionIndex");
      expect(Object.keys(item)).toContain("effectiveVerdict");
    }
  });

  it("tarefa/subtarefa inexistente ou nunca verificada ⇒ [] com 200 (sem 404/500, sem consulta prévia)", async () => {
    // O driver casa zero linhas (INNER JOIN não encontra a subtarefa).
    const execute = vi.fn(async (): Promise<[unknown[]]> => [[]]);
    const db = { execute, select: vi.fn() };
    const factory = { obter: vi.fn().mockResolvedValue(db) };
    const service = new GerenteAgentesService(
      factory as never,
      {} as never,
      {} as never,
      { get: () => undefined } as unknown as ConfigService,
    );

    await expect(service.verificacaoSubtarefa(PROJETO, 999999, 1)).resolves.toEqual([]);
    // Uma única execute e NENHUM select — o service não valida existência antes
    // (é isso que garante 200 [] em vez de NotFoundException).
    expect(execute).toHaveBeenCalledTimes(1);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("tabela ausente (ER_NO_SUCH_TABLE / errno 1146) ⇒ [] sem estourar 500", async () => {
    const errMissing = Object.assign(new Error("table not found"), {
      code: "ER_NO_SUCH_TABLE",
    });
    const { service } = criarServiceComDb(vi.fn().mockRejectedValue(errMissing));
    await expect(service.verificacaoSubtarefa(PROJETO, 1, 1)).resolves.toEqual([]);

    const errErrno = Object.assign(new Error("nope"), { errno: 1146 });
    const segundo = criarServiceComDb(vi.fn().mockRejectedValue(errErrno));
    await expect(segundo.service.verificacaoSubtarefa(PROJETO, 1, 1)).resolves.toEqual([]);
  });

  it("erro real do banco NÃO é engolido (só tabela ausente vira [])", async () => {
    const { service } = criarServiceComDb(
      vi.fn().mockRejectedValue(new Error("connection lost")),
    );
    await expect(service.verificacaoSubtarefa(PROJETO, 1, 1)).rejects.toThrow("connection lost");
  });
});

describe("GerenteAgentesController — GET tarefas/:id/subtarefas/:seq/verificacao", () => {
  it("registra a rota com o path exato da especificação", () => {
    const proto = GerenteAgentesController.prototype as unknown as Record<string, unknown>;
    const handler = proto.verificarSubtarefa as object;
    expect(typeof handler).toBe("function");
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      "tarefas/:id/subtarefas/:seq/verificacao",
    );
  });

  it("rota de leitura como a irmã `sessao`: sem @Roles próprio no handler", () => {
    const proto = GerenteAgentesController.prototype as unknown as Record<string, unknown>;
    const handler = proto.verificarSubtarefa as Record<string, unknown>;
    const sessao = proto.visualizarSessaoSubtarefa as object;
    // Nenhuma metadata 'roles' anexada ao handler (herda apenas os guards do
    // @Controller — mesmos de `sessao`, que também não declara roles).
    expect(Reflect.getMetadata("roles", handler)).toBeUndefined();
    expect(Reflect.getMetadata("roles", sessao)).toBeUndefined();
  });

  it("delega ao service repassando projeto, id e seq", async () => {
    const verificacaoSubtarefa = vi.fn().mockResolvedValue([{ round: 1, opinionIndex: 1 }]);
    const controller = new GerenteAgentesController(
      { verificacaoSubtarefa } as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const resposta = await controller.verificarSubtarefa(PROJETO, 42, 3);

    expect(verificacaoSubtarefa).toHaveBeenCalledWith(PROJETO, 42, 3);
    expect(resposta).toEqual([{ round: 1, opinionIndex: 1 }]);
  });
});
