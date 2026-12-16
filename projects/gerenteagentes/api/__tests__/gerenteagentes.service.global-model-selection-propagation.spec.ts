// @vitest-environment node
/**
 * Regressão (subtarefa 5): a propagação GLOBAL de seleção de modelos
 * (saveGlobalModelSelection) opera somente sobre DEV/ANALYST/MONITOR e
 * NUNCA apaga nem regrava linhas POSTDEPLOY de nenhum projeto — a cadeia
 * Pós-deploy é configurada exclusivamente por projeto (aba POSTDEPLOY da
 * tela de seleção), e o fallback MONITOR do verifier depende de ela
 * sobreviver à propagação global.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import { GerenteAgentesService } from "../gerenteagentes.service";

const CONFIG_GLOBAL = {
  DEV: [{ ordem: 1, provider: "alibaba", model: "qwen4-max", enabled: true }],
  ANALYST: [{ ordem: 1, provider: "alibaba", model: "qwen4-max", enabled: true }],
  MONITOR: [{ ordem: 1, provider: "deepseek", model: "deepseek-chat", enabled: true }],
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

describe("saveGlobalModelSelection — propagação nunca toca linhas POSTDEPLOY", () => {
  it("apaga/insere apenas DEV, ANALYST e MONITOR em project_model_selection", async () => {
    const { service } = novoService();

    const resultado = await service.saveGlobalModelSelection(CONFIG_GLOBAL);

    expect(resultado.resultadoPropagacao.sucesso).toBe(true);
    expect(resultado.projetosAplicados).toEqual([
      { projectKey: "projeto-a", tipos: ["DEV", "ANALYST", "MONITOR"] },
      { projectKey: "projeto-b", tipos: ["DEV", "ANALYST", "MONITOR"] },
    ]);

    const deletesProjeto = sqls.filter(
      (s) => s.includes("DELETE FROM project_model_selection"),
    );
    expect(deletesProjeto.length).toBe(6); // 2 projetos × 3 tipos
    for (const sql of deletesProjeto) {
      // O filtro de tipo é parametrizado (mysql2 `?`): garante que nenhum
      // DELETE global por projeto foi emitido (o que apagaria POSTDEPLOY).
      expect(sql).not.toMatch(/DELETE FROM project_model_selection(?! WHERE)/);
    }

    // Nenhum SQL menciona POSTDEPLOY (a cadeia é intocada pela propagação).
    expect(sqls.some((s) => s.toUpperCase().includes("POSTDEPLOY"))).toBe(false);
  });

  it("rejeita configuração global contendo POSTDEPLOY (contrato de 3 tipos)", async () => {
    const { service } = novoService();
    const invalida = {
      ...CONFIG_GLOBAL,
      POSTDEPLOY: [{ ordem: 1, provider: "vllm-4090", model: "qwen4-35b", enabled: true }],
    };

    await expect(service.saveGlobalModelSelection(invalida)).rejects.toThrow(/inválida/i);
    // Nada foi persistido.
    expect(execute).not.toHaveBeenCalled();
  });
});
