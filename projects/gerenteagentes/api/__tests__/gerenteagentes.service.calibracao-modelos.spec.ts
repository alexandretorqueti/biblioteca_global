// @vitest-environment node
/**
 * Spec do service — endpoint GET relatorios/calibracao-modelos (Tarefa 11, V8).
 *
 * Criterios cobertos (subtarefa 2):
 * - A query canonica do §4 e executada UMA vez por chamada (sem N+1, sem
 *   filtragem extra em JS);
 * - o mapeamento das linhas agregadas usa `montarItensCalibracao` e a
 *   resposta tem o contrato { itens: [{modelo, faixa, faixaLabel, total,
 *   taxaSobrevivencia, taxaCitacoesValidas}], geradoEm };
 * - tabela sem dados (pre-wiring) → `itens: []` e nada mais.
 *
 * Pool fake no mesmo padrao de `gerenteagentes.service.analyst-sessions.spec.ts`
 * (a agregacao real de SQL e provada no teste de integracao MySQL
 * `motor-v3/test/review-calibration-v8-mysql.test.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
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
import { ROLES_KEY } from "../../../../apps/api/src/common/decorators/roles.decorator";
import { CALIBRACAO_V8_SQL, type CalibracaoRow } from "../calibracao-modelos";

const PROJETO = { id: 640, slug: "gerenteagentes" } as never;

/** Reconstroi o texto SQL do objeto `SQL` passado ao driver (queryChunks). */
function textoExecutado(arg: unknown): string {
  const chunks = (arg as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) {
    throw new Error(`db.execute recebeu algo que nao e uma query drizzle: ${String(arg)}`);
  }
  const flat = (list: unknown[]): string =>
    list
      .map((c) => {
        if (Array.isArray(c)) return flat(c);
        if (typeof c === "string") return c;
        // StringChunk do drizzle: { value: string[] }.
        const value = (c as { value?: unknown })?.value;
        if (Array.isArray(value)) return flat(value);
        return "";
      })
      .join("");
  return flat(chunks);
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

describe("GerenteAgentesService.listarCalibracaoModelos — query canonica e contrato", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("executa a SQL canonica do §4 exatamente uma vez por chamada", async () => {
    const execute = vi.fn(async (..._args: unknown[]): Promise<[CalibracaoRow[]]> => [[]]);
    const { service, factory } = criarServiceComDb(execute);

    await service.listarCalibracaoModelos(PROJETO);

    // Uma unica consulta, no banco do motor (projeto_640), sem N+1.
    expect(factory.obter).toHaveBeenCalledTimes(1);
    expect(factory.obter).toHaveBeenCalledWith({ id: 640 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(normalizar(textoExecutado(execute.mock.calls[0]![0]))).toBe(
      normalizar(CALIBRACAO_V8_SQL),
    );
  });

  it("mapeia linhas agregadas para { itens, geradoEm } no contrato do painel", async () => {
    const rows: CalibracaoRow[] = [
      {
        model: "testes/modelo-zulu",
        faixa: "90",
        total: "4",
        taxa_sobrevivencia: "0.7500",
        taxa_citacoes_validas: "0.5000",
      },
      {
        model: "testes/modelo-zulu",
        faixa: "80",
        total: "2",
        taxa_sobrevivencia: "1.0000",
        taxa_citacoes_validas: null, // SUM(citations_total)=0 -> divisao NULL no SQL
      },
      {
        model: null,
        faixa: null, // confidence NULL agrupa em faixa NULL
        total: "1",
        taxa_sobrevivencia: "0.0000",
        taxa_citacoes_validas: "1.0000",
      },
    ];
    const execute = vi.fn(async (..._args: unknown[]): Promise<[CalibracaoRow[]]> => [rows]);
    const { service } = criarServiceComDb(execute);

    const antes = Date.now();
    const resposta = await service.listarCalibracaoModelos(PROJETO);

    expect(resposta.itens).toEqual([
      {
        modelo: "testes/modelo-zulu",
        faixa: 90,
        faixaLabel: "90–100",
        total: 4,
        taxaSobrevivencia: 0.75,
        taxaCitacoesValidas: 0.5,
      },
      {
        modelo: "testes/modelo-zulu",
        faixa: 80,
        faixaLabel: "80–90",
        total: 2,
        taxaSobrevivencia: 1,
        taxaCitacoesValidas: null,
      },
      {
        modelo: "desconhecido",
        faixa: null,
        faixaLabel: "—",
        total: 1,
        taxaSobrevivencia: 0,
        taxaCitacoesValidas: 1,
      },
    ]);
    // geradoEm e timestamp ISO da resposta.
    const gerado = new Date(resposta.geradoEm).getTime();
    expect(Number.isFinite(gerado)).toBe(true);
    expect(gerado).toBeGreaterThanOrEqual(antes - 1000);
    // Contrato de shape: apenas { itens, geradoEm } no topo.
    expect(Object.keys(resposta).sort()).toEqual(["geradoEm", "itens"]);
  });

  it("tabela sem dados (pre-wiring) responde itens: [] e nada mais", async () => {
    const execute = vi.fn(async (..._args: unknown[]): Promise<[CalibracaoRow[]]> => [[]]);
    const { service } = criarServiceComDb(execute);

    const resposta = await service.listarCalibracaoModelos(PROJETO);

    expect(resposta.itens).toEqual([]);
    expect(typeof resposta.geradoEm).toBe("string");
  });
});

describe("GerenteAgentesController — GET relatorios/calibracao-modelos", () => {
  it("registra a rota com auth de projeto e roles admin/gerente/operador", () => {
    const proto = GerenteAgentesController.prototype as unknown as Record<
      string,
      unknown
    >;
    const handler = proto.listarCalibracaoModelos as Object;
    expect(typeof handler).toBe("function");
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      "relatorios/calibracao-modelos",
    );
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([
      "admin",
      "gerente",
      "operador",
    ]);
  });

  it("delega ao service repassando o projeto corrente", async () => {
    const listarCalibracaoModelos = vi
      .fn()
      .mockResolvedValue({ itens: [], geradoEm: new Date().toISOString() });
    const controller = new GerenteAgentesController(
      { listarCalibracaoModelos } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const projeto = { id: 640, slug: "gerenteagentes" } as never;

    const resposta = await controller.listarCalibracaoModelos(projeto);

    expect(listarCalibracaoModelos).toHaveBeenCalledWith(projeto);
    expect(resposta.itens).toEqual([]);
    expect(typeof resposta.geradoEm).toBe("string");
  });
});
