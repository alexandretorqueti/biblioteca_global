// @vitest-environment node
/**
 * Spec do service/controller — endpoint GET relatorios/calibracao-revisao
 * (task-p2-1237, subtarefa 2).
 *
 * Criterios cobertos:
 * - as DUAS SQLs canonicas do modulo puro (docs/CALIBRACAO-REVISAO-METRICAS.md
 *   §2 e §3) sao executadas uma vez cada por chamada (sem N+1, sem filtragem
 *   extra em JS);
 * - a resposta segue o contrato do painel: { itens, distribuicaoRodadas,
 *   geradoEm }, com itens normalizados por `montarItensCalibracaoRevisao` e
 *   histograma por `montarDistribuicaoRodadasRevisao`;
 * - tabela sem dados (pre-wiring) → `itens: []` e `distribuicaoRodadas: []`,
 *   nunca erro;
 * - rota registrada com roles admin/gerente/operador e delegacao ao service
 *   repassando o projeto corrente.
 *
 * Mesmo padrao de mock de `gerenteagentes.service.calibracao-modelos.spec.ts`
 * (a agregacao real de SQL e provada no teste do modulo puro
 * `api/__tests__/calibracao-revisao.spec.ts`).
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
import {
  CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL,
  CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL,
  type CalibracaoRevisaoRow,
  type DistribuicaoRodadasRow,
} from "../calibracao-revisao";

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

/** Linha do agregado principal com valores tipicos do driver MySQL (strings). */
const ROW_FUNCIONALIDADE: CalibracaoRevisaoRow = {
  funcionalidade: "Orquestração",
  opinioes: "4",
  rodadas: "3",
  tarefas: "2",
  subtarefas: "2",
  aprovados: "2",
  reprovados: "1",
  indisponiveis: "1",
  citacoes_invalidas: "2",
  criterios_faltantes: "3",
  esforcos_implausiveis: "1",
  score_medio: "72.5000",
  score_medio_survived: "80.0000",
  score_medio_regressed: null, // grupo sem outcome 'regressed' -> AVG NULL
  survived: "2",
  regressed: "1",
  outcome_pendentes: "1",
  aviso_second_opinion_unavailable: "1",
  aviso_baixa_confianca_ambas: "0",
  aviso_single_model_chain: "0",
  aviso_justificativa_ausente: "0",
  aviso_review_capacity_wait: "0",
};

/** Item esperado apos `montarItensCalibracaoRevisao` (contrato do painel). */
const ITEM_FUNCIONALIDADE = {
  funcionalidade: "Orquestração",
  opinioes: 4,
  rodadas: 3,
  tarefas: 2,
  subtarefas: 2,
  mediaRodadasPorTarefa: 1.5,
  mediaRodadasPorSubtarefa: 1.5,
  taxaAceite: 0.5,
  taxaReprovacao: 0.25,
  taxaIndisponivel: 0.25,
  vereditos: { aprovados: 2, reprovados: 1, indisponiveis: 1 },
  penalidades: {
    citacoesFantasma: { ocorrencias: 2, pontosPorOcorrencia: 30, pontos: 60 },
    criteriosFaltantes: { ocorrencias: 3, pontosPorOcorrencia: 10, pontos: 30 },
    esforcoImplausivel: { ocorrencias: 1, pontosPorOcorrencia: 15, pontos: 15 },
    totalPontos: 105,
  },
  scores: {
    medio: 72.5,
    medioSurvived: 80,
    medioRegressed: null,
    survived: 2,
    regressed: 1,
    outcomePendente: 1,
  },
  failOpen: {
    unavailable: 1,
    porAviso: {
      secondOpinionUnavailable: 1,
      baixaConfiancaAmbas: 0,
      singleModelChain: 0,
      justificativaAusente: 0,
      reviewCapacityWait: 0,
    },
  },
};

const ROW_HISTOGRAMA: DistribuicaoRodadasRow = {
  funcionalidade: "Orquestração",
  rodadas: "2",
  tarefas: "1",
};

const ITEM_HISTOGRAMA = { funcionalidade: "Orquestração", rodadas: 2, tarefas: 1 };

/** execute fake: 1a chamada = agregado principal; 2a = histograma. */
function criarExecute(principais: CalibracaoRevisaoRow[], histograma: DistribuicaoRodadasRow[]) {
  let chamada = 0;
  return vi.fn(async (..._args: unknown[]): Promise<[unknown[]]> => {
    const par = chamada++;
    return [par === 0 ? principais : histograma];
  });
}

describe("GerenteAgentesService.listarCalibracaoRevisao — SQLs canonicas e contrato", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("executa cada SQL canonica do modulo puro exatamente uma vez por chamada", async () => {
    const execute = vi.fn(async (..._args: unknown[]): Promise<[unknown[]]> => [[]]);
    const { service, factory } = criarServiceComDb(execute);

    await service.listarCalibracaoRevisao(PROJETO);

    // Duas consultas no banco do motor (projeto_640): agregado + histograma.
    expect(factory.obter).toHaveBeenCalledTimes(1);
    expect(factory.obter).toHaveBeenCalledWith({ id: 640 });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(normalizar(textoExecutado(execute.mock.calls[0]![0]))).toBe(
      normalizar(CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL),
    );
    expect(normalizar(textoExecutado(execute.mock.calls[1]![0]))).toBe(
      normalizar(CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL),
    );
  });

  it("mapeia linhas agregadas para { itens, distribuicaoRodadas, geradoEm }", async () => {
    const execute = criarExecute([ROW_FUNCIONALIDADE], [ROW_HISTOGRAMA]);
    const { service } = criarServiceComDb(execute as never);

    const antes = Date.now();
    const resposta = await service.listarCalibracaoRevisao(PROJETO);

    expect(resposta.itens).toEqual([ITEM_FUNCIONALIDADE]);
    expect(resposta.distribuicaoRodadas).toEqual([ITEM_HISTOGRAMA]);
    // geradoEm e timestamp ISO da resposta.
    const gerado = new Date(resposta.geradoEm).getTime();
    expect(Number.isFinite(gerado)).toBe(true);
    expect(gerado).toBeGreaterThanOrEqual(antes - 1000);
    // Contrato de shape: apenas { itens, distribuicaoRodadas, geradoEm } no topo.
    expect(Object.keys(resposta).sort()).toEqual([
      "distribuicaoRodadas",
      "geradoEm",
      "itens",
    ]);
  });

  it("tabela sem dados (pre-wiring) responde itens: [] e distribuicaoRodadas: [] sem erro", async () => {
    const execute = criarExecute([], []);
    const { service } = criarServiceComDb(execute as never);

    const resposta = await service.listarCalibracaoRevisao(PROJETO);

    expect(resposta.itens).toEqual([]);
    expect(resposta.distribuicaoRodadas).toEqual([]);
    expect(typeof resposta.geradoEm).toBe("string");
  });
});

describe("GerenteAgentesController — GET relatorios/calibracao-revisao", () => {
  it("registra a rota com auth de projeto e roles admin/gerente/operador", () => {
    const proto = GerenteAgentesController.prototype as unknown as Record<
      string,
      unknown
    >;
    const handler = proto.listarCalibracaoRevisao as Object;
    expect(typeof handler).toBe("function");
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      "relatorios/calibracao-revisao",
    );
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([
      "admin",
      "gerente",
      "operador",
    ]);
  });

  it("delega ao service repassando o projeto corrente", async () => {
    const listarCalibracaoRevisao = vi
      .fn()
      .mockResolvedValue({ itens: [], distribuicaoRodadas: [], geradoEm: new Date().toISOString() });
    const controller = new GerenteAgentesController(
      { listarCalibracaoRevisao } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const projeto = { id: 640, slug: "gerenteagentes" } as never;

    const resposta = await controller.listarCalibracaoRevisao(projeto);

    expect(listarCalibracaoRevisao).toHaveBeenCalledWith(projeto);
    expect(resposta.itens).toEqual([]);
    expect(resposta.distribuicaoRodadas).toEqual([]);
    expect(typeof resposta.geradoEm).toBe("string");
  });
});
