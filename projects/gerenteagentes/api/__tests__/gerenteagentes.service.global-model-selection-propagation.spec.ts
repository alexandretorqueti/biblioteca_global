// @vitest-environment node
/**
 * Regressão (subtarefa task-p2-1373, migration 0146): a propagação GLOBAL de
 * seleção de modelos (saveGlobalModelSelection) opera sobre as QUATRO filas —
 * DEV, ANALYST, MONITOR e POSTDEPLOY. A fila pós-deploy é persistida em
 * global_model_selection e sobrescrita em project_model_selection por projeto
 * ativo via DELETE/INSERT, como nos demais tipos (confirmado pelo Alexandre).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";

import { GerenteAgentesService } from "../gerenteagentes.service";

const CONFIG_GLOBAL = {
  DEV: [{ ordem: 1, provider: "alibaba", model: "qwen4-max", enabled: true }],
  ANALYST: [{ ordem: 1, provider: "alibaba", model: "qwen4-max", enabled: true }],
  MONITOR: [{ ordem: 1, provider: "deepseek", model: "deepseek-chat", enabled: true }],
  POSTDEPLOY: [{ ordem: 1, provider: "vllm-4090", model: "qwen4-35b-a3b", enabled: true }],
};

let execute = vi.fn();
let obter = vi.fn();
/** Registra cada SQL executado (fora e dentro de transação). */
let sqls: string[] = [];

function novoService(): { service: GerenteAgentesService } {
  const configService = { get: () => undefined } as unknown as ConfigService;
  const db = {
    execute,
    transaction: vi.fn(async (callback: (tx: { execute: typeof execute }) => Promise<void>) => {
      await callback({ execute });
    }),
  };
  obter.mockResolvedValue(db);
  return {
    service: new GerenteAgentesService(
      { obter } as never,
      {} as never,
      {} as never,
      configService,
    ),
  };
}

beforeEach(() => {
  sqls = [];
  execute = vi.fn(async (query: unknown) => {
    // Drizzle v1+: objeto com `queryChunks` (strings e valores intercalados).
    let texto: string;
    if (Array.isArray(query)) {
      texto = String(query[0]);
    } else if (query && typeof query === "object" && Array.isArray((query as { queryChunks?: unknown[] }).queryChunks)) {
      texto = (query as { queryChunks: Array<{ value?: unknown } | string> })
        .queryChunks.map((c) => (typeof c === "string" ? c : String((c as { value?: unknown })?.value ?? "?")))
        .join("");
    } else {
      texto = String(query);
    }
    sqls.push(texto);
    if (texto.includes("FROM projetos_captados") && texto.includes("slug")) {
      return [[{ slug: "projeto-a" }, { slug: "projeto-b" }], []];
    }
    return [[], []];
  });
  obter = vi.fn();
});

describe("saveGlobalModelSelection / getGlobalModelSelection — configuração global de 4 filas (migration 0146)", () => {
  it("persiste a fila global de POSTDEPLOY em global_model_selection", async () => {
    const { service } = novoService();

    await service.saveGlobalModelSelection(CONFIG_GLOBAL);

    // INSERT global por tipo × projeto: 4 tipos na tabela global.
    const insertsGlobais = sqls.filter(
      (s) => s.includes("INSERT INTO global_model_selection"),
    );
    expect(insertsGlobais.length).toBe(4); // DEV, ANALYST, MONITOR, POSTDEPLOY
  });

  it("apaga/insere DEV, ANALYST, MONITOR e POSTDEPLOY em project_model_selection para cada projeto ativo", async () => {
    const { service } = novoService();

    const resultado = await service.saveGlobalModelSelection(CONFIG_GLOBAL);

    expect(resultado.resultadoPropagacao.sucesso).toBe(true);
    expect(resultado.projetosAplicados).toEqual([
      { projectKey: "projeto-a", tipos: ["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"] },
      { projectKey: "projeto-b", tipos: ["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"] },
    ]);

    const deletesProjeto = sqls.filter(
      (s) => s.includes("DELETE FROM project_model_selection"),
    );
    expect(deletesProjeto.length).toBe(8); // 2 projetos × 4 tipos
    for (const sql of deletesProjeto) {
      // O filtro de tipo é parametrizado (mysql2 `?`): garante que nenhum
      // DELETE global por projeto foi emitido.
      expect(sql).not.toMatch(/DELETE FROM project_model_selection(?! WHERE)/);
    }

    // A cadeia pós-deploy agora integra a propagação (INSERT com o provider/model configurado na fila global).
    const insertsPostdeploy = sqls.filter((s) => s.toUpperCase().includes("POSTDEPLOY"));
    expect(insertsPostdeploy.length).toBeGreaterThanOrEqual(1 + 2 * 1); // global + 2 projetos
  });

  it("GET devolve POSTDEPLOY como lista vazia quando não há linhas no banco", async () => {
    // Sem linhas na tabela global (SELECT vazio) — o objeto inicial já traz a fila.
    execute = vi.fn(async () => [[], []]);

    const { service } = novoService();

    await expect(service.getGlobalModelSelection()).resolves.toEqual({
      ok: true,
      configuracaoGlobal: { DEV: [], ANALYST: [], MONITOR: [], POSTDEPLOY: [] },
    });
  });

  it("rejeita configuração global sem a fila POSTDEPLOY (contrato de 4 tipos)", async () => {
    const { service } = novoService();
    const semPostdeploy = {
      DEV: CONFIG_GLOBAL.DEV,
      ANALYST: CONFIG_GLOBAL.ANALYST,
      MONITOR: CONFIG_GLOBAL.MONITOR,
    };

    await expect(service.saveGlobalModelSelection(semPostdeploy)).rejects.toThrow(/inválida/i);
    // Nada foi persistido.
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejeita configuração global contendo fila extra desconhecida", async () => {
    const { service } = novoService();
    const invalida = { ...CONFIG_GLOBAL, REVIEWER: [{ ordem: 1, provider: "vllm-4090", model: "qwen4-35b-a3b", enabled: true }] };

    await expect(service.saveGlobalModelSelection(invalida)).rejects.toThrow(/inválida/i);
    expect(execute).not.toHaveBeenCalled();
  });
});
