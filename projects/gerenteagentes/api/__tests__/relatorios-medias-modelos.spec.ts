// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import {
  calcularEstatisticasModelo,
  formatarDuracaoModelo,
} from "../relatorios-medias-modelos";
import { GerenteAgentesService } from "../gerenteagentes.service";

describe("calcularEstatisticasModelo", () => {
  it("caso do exemplo [3, 4, 5, 20]: exclui o outlier e resulta em média 4", () => {
    const resultado = calcularEstatisticasModelo([3, 4, 5, 20]);
    expect(resultado.media).toBeCloseTo(4);
    expect(resultado.temOutlier).toBe(true);
    expect(resultado.maiorDesvio).toBe(20);
    expect(resultado.totalSubtarefas).toBe(4);
  });

  it("caso sem outlier [3, 4, 5]: flag false e maior desvio 0", () => {
    const resultado = calcularEstatisticasModelo([3, 4, 5]);
    expect(resultado.media).toBeCloseTo(4);
    expect(resultado.temOutlier).toBe(false);
    expect(resultado.maiorDesvio).toBe(0);
  });

  it("com outlier alto: maior desvio é a execução outlier mais lenta", () => {
    // soma 115, média simples 19,25, limiar 38,5 → outlier 60;
    // média sem outliers (2+4+8+16+25)/5 = 11
    const resultado = calcularEstatisticasModelo([2, 4, 8, 16, 25, 60]);
    expect(resultado.temOutlier).toBe(true);
    expect(resultado.maiorDesvio).toBe(60);
    expect(resultado.media).toBeCloseTo(11);
  });

  it("valores no limiar (exatamente 2x a média) não são outliers", () => {
    // [2, 4]: média 3, limiar 6 → nada acima de 6 → sem outlier
    const resultado = calcularEstatisticasModelo([2, 4]);
    expect(resultado.temOutlier).toBe(false);
    expect(resultado.media).toBeCloseTo(3);
  });

  it("conjunto vazio: zeros e flag false", () => {
    const resultado = calcularEstatisticasModelo([]);
    expect(resultado).toEqual({ media: 0, temOutlier: false, maiorDesvio: 0, totalSubtarefas: 0 });
  });

  it("ignora durações inválidas (0, negativo, NaN)", () => {
    const resultado = calcularEstatisticasModelo([0, -5, Number.NaN, 10, 12]);
    expect(resultado.totalSubtarefas).toBe(2);
    expect(resultado.media).toBeCloseTo(11);
    expect(resultado.temOutlier).toBe(false);
  });
});

describe("formatarDuracaoModelo", () => {
  it("formata min/seg", () => {
    expect(formatarDuracaoModelo(240)).toBe("4min");
    expect(formatarDuracaoModelo(245)).toBe("4min 5s");
    expect(formatarDuracaoModelo(45)).toBe("45s");
    expect(formatarDuracaoModelo(0)).toBe("0s");
  });
});

/**
 * Regressão da tarefa 1182: a tela Média de Modelos quebrou com "Failed query"
 * porque a SQL de `listarMediasModelos` passou a referenciar `s.modelo` — alias
 * do objeto JS, não coluna física — no lugar de `s.model AS modelo`. Os testes
 * de funções puras acima não cobriam a consulta, por isso o bug passou
 * despercebido. Estes casos exercitam o serviço com `db.execute` mockado e
 * inspecionam a SQL enviada (padrão de travessia de queryChunks usado em
 * `gerenteagentes.service.solucoes-catalogo.spec.ts`, sem depender de dialect).
 */
function textoDaQuery(query: unknown): string {
  const partes: string[] = [];
  const visitar = (chunk: unknown) => {
    if (chunk === undefined) return;
    if (typeof chunk === "string") {
      // Interpolações primitivas do template viram parâmetros vinculados.
      partes.push("?");
      return;
    }
    const obj = chunk as { constructor?: { name?: string }; value?: unknown; queryChunks?: unknown[] };
    if (obj?.constructor?.name === "StringChunk" && Array.isArray(obj.value)) {
      partes.push((obj.value as string[]).join(""));
      return;
    }
    if (Array.isArray(obj.queryChunks)) {
      obj.queryChunks.forEach(visitar);
      return;
    }
    partes.push("?");
  };
  visitar(query);
  return partes.join("");
}

function novoServicoComExecute(rows: Array<Record<string, unknown>>) {
  const execute = vi.fn(async () => [rows, []]);
  const db = { execute };
  const config = { get: () => undefined } as unknown as ConfigService;
  const service = new GerenteAgentesService(
    { obter: async () => db } as never,
    {} as never,
    {} as never,
    config,
  );
  return { service, execute };
}

describe("listarMediasModelos — SQL do relatório (regressão tarefa 1182)", () => {
  it("referencia a coluna física s.model com alias modelo, nunca s.modelo", async () => {
    const { service, execute } = novoServicoComExecute([]);

    await service.listarMediasModelos({} as never);

    expect(execute).toHaveBeenCalledTimes(1);
    const s = textoDaQuery(execute.mock.calls[0]?.[0]);
    // Coluna física real de motor_agent_sessions é `model`; `modelo` é só alias.
    expect(s).toMatch(/s\.model\s+AS\s+modelo/i);
    expect(s).not.toMatch(/\bs\.modelo\b/i);
    // Estrutura mínima do relatório (mesmas tabelas/filtros do bug report).
    expect(s.replace(/\s+/g, " ")).toMatch(/FROM\s+subtarefas\s+st\s+JOIN\s+motor_agent_sessions\s+s/i);
    expect(s).toMatch(/s\.purpose\s*=\s*'development'/i);
    expect(s).toMatch(/st\.status\s*=\s*'verified'/i);
  });

  it("consome as linhas pela chave do alias (modelo) e calcula a média por modelo", async () => {
    // O mock devolve as linhas no formato do MySQL (chave do alias). A linha
    // sem duração válida é ignorada pelo cálculo — média de [100] = 100.
    const linhas = [
      {
        modelo: "openai/gpt-5.6-sol",
        subtarefaId: 10,
        sessaoFechadaEm: "2026-12-01T10:00:00Z",
        duracaoSegundos: 100,
        finalizadaEm: "2026-12-01T10:00:00Z",
      },
      {
        modelo: "openai/gpt-5.6-sol",
        subtarefaId: 11,
        sessaoFechadaEm: "2026-12-01T12:00:00Z",
        duracaoSegundos: null,
        finalizadaEm: "2026-12-01T12:00:00Z",
      },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    // [100] após COALESCE/TIMESTAMPDIFF resolvido no SQL (duracao null fora do
    // recorte WHERE não chegaria; aqui entra como null e é ignorada no cálculo).
    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]).toMatchObject({
      modelo: "openai/gpt-5.6-sol",
      media: 100,
      totalSubtarefas: 1,
    });
  });
});
