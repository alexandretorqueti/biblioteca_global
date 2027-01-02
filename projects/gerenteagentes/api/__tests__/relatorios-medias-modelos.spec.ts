// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import { BadRequestException } from "@nestjs/common";
import {
  calcularEstatisticasModelo,
  formatarDuracaoModelo,
} from "../relatorios-medias-modelos";
import { GerenteAgentesController } from "../gerenteagentes.controller";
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
  // Args tipados (unknown) para que `execute.mock.calls[0][0]` indexe sem TS2493.
  const execute = vi.fn(async (..._args: unknown[]) => [rows, []]);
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

  it("task-1920/1: WHERE aplica a janela de 2 meses sobre COALESCE(finalizada_em, closed_at)", async () => {
    // Regressão da janela temporal (subtarefa 1920): a média deve considerar
    // APENAS subtarefas concluídas nos últimos 2 meses. A filtragem é feita no
    // SQL — verified antiga fica fora e recente entra — então o texto da query
    // é a evidência: predicado temporal junto de status='verified' e do JOIN
    // purpose='development', com NOW() do próprio MySQL como relógio.
    const { service, execute } = novoServicoComExecute([]);

    await service.listarMediasModelos({} as never);

    const s = textoDaQuery(execute.mock.calls[0]?.[0]).replace(/\s+/g, " ");
    expect(s).toMatch(/COALESCE\(\s*st\.finalizada_em\s*,\s*s\.closed_at\s*\)\s*>=\s*DATE_SUB\(\s*NOW\(\)\s*,\s*INTERVAL\s+2\s+MONTH\s*\)/i);
    // O predicado vive no WHERE, entre o gate de status e o ORDER BY.
    const where = /WHERE([\s\S]*?)ORDER\s+BY/i.exec(s);
    expect(where?.[1]).toMatch(/st\.status\s*=\s*'verified'/i);
    expect(where?.[1]).toMatch(/DATE_SUB\(\s*NOW\(\)\s*,\s*INTERVAL\s+2\s+MONTH\s*\)/i);
    // Demais invariantes do recorte preservados.
    expect(s).toMatch(/s\.purpose\s*=\s*'development'/i);
    expect(s).toMatch(/FROM\s+subtarefas\s+st\s+JOIN\s+motor_agent_sessions\s+s/i);
  });

  it("task-p2-1885/2 (janela 1920): WHERE tem gate temporal de seleção, mas segue sem gate de timestamps como fonte de duração", async () => {
    // Desde ~2026-10-05 o motor parou de gravar subtarefas.iniciada_em e
    // duracao_segundos nunca foi gravado; o gate antigo de timestamps como
    // FONTE de duração foi removido (duracao_segundos/iniciada_em seguem só
    // como fallback). A janela de 2 meses (subtarefa 1920) é outra coisa: um
    // gate de SELEÇÃO pelo momento de conclusão — COALESCE(finalizada_em,
    // s.closed_at) >= DATE_SUB(NOW(), INTERVAL 2 MONTH) — que não exige
    // presença de duracao_segundos/iniciada_em na linha.
    const { service, execute } = novoServicoComExecute([]);

    await service.listarMediasModelos({} as never);

    const s = textoDaQuery(execute.mock.calls[0]?.[0]).replace(/\s+/g, " ");
    expect(s).not.toMatch(/duracao_segundos\s+IS\s+NOT\s+NULL/i);
    expect(s).not.toMatch(/iniciada_em\s+IS\s+NOT\s+NULL/i);
    expect(s).toMatch(/WHERE\s+st\.status\s*=\s*'verified'/i);
    // Janela de seleção presente (1920) — sem transformar em gate de timestamps.
    expect(s).toMatch(/COALESCE\(\s*st\.finalizada_em\s*,\s*s\.closed_at\s*\)\s*>=\s*DATE_SUB\(\s*NOW\(\)\s*,\s*INTERVAL\s+2\s+MONTH\s*\)/i);
    // Duração primária exige opened_at na query.
    expect(s).toMatch(/s\.opened_at\s+AS\s+sessaoAbertaEm/i);
    // Fallback secundário preservado.
    expect(s).toMatch(/COALESCE\(st\.duracao_segundos/i);
    // Recorte de sessões não mudou além do necessário: só development.
    expect(s).toMatch(/JOIN\s+motor_agent_sessions\s+s\s+ON\s+s\.subtarefa_id\s*=\s*st\.id\s+AND\s+s\.purpose\s*=\s*'development'/i);
    expect(s).not.toMatch(/baseline_fix/i);
  });

  it("consome as linhas pela chave do alias (modelo) e calcula a média por modelo", async () => {
    // O mock devolve as linhas no formato do MySQL (chave do alias). A linha
    // sem duração válida é ignorada pelo cálculo — média de [100] = 100.
    const linhas = [
      {
        modelo: "openai/gpt-5.6-sol",
        subtarefaId: 10,
        sessaoAbertaEm: "2026-12-01T09:58:20Z",
        sessaoFechadaEm: "2026-12-01T10:00:00Z",
        duracaoSegundos: 100,
        finalizadaEm: "2026-12-01T10:00:00Z",
      },
      {
        modelo: "openai/gpt-5.6-sol",
        subtarefaId: 11,
        sessaoAbertaEm: null,
        sessaoFechadaEm: "2026-12-01T12:00:00Z",
        duracaoSegundos: null,
        finalizadaEm: "2026-12-01T12:00:00Z",
      },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    // Duração primária da sessão escolhida (100s = closed_at - opened_at);
    // a segunda linha sem duração válida (sessão sem opened_at e sem
    // timestamps de subtarefa) é ignorada.
    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]).toMatchObject({
      modelo: "openai/gpt-5.6-sol",
      media: 100,
      totalSubtarefas: 1,
    });
  });

  it("caso do incidente: subtarefa verified SEM iniciada_em/duracao_segundos aparece via sessão development", async () => {
    // Reproduce o cenário de produção documentado na tarefa 1885: o motor
    // parou de gravar subtarefas.iniciada_em em ~2026-10-05 e duracao_segundos
    // nunca foi gravado. Antes da correção o gate do WHERE excluía essas
    // linhas; agora a duração vem de s.opened_at/s.closed_at.
    const linhas = [
      {
        modelo: "qwen4-max",
        subtarefaId: 42,
        sessaoAbertaEm: "2026-12-06T12:00:00Z",
        sessaoFechadaEm: "2026-12-06T12:23:00Z",
        duracaoSegundos: null,
        finalizadaEm: "2026-12-06T12:23:00Z",
      },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]).toMatchObject({
      // Canônico: qwen4-max sem provider → alibaba/qwen4-max (subtarefa 1).
      modelo: "alibaba/qwen4-max",
      // 23 min = closed_at - opened_at da sessão.
      media: 23 * 60,
      totalSubtarefas: 1,
      temOutlier: false,
      maiorDesvio: 0,
    });
  });

  it("duração primária é a da sessão; timestamps de subtarefa só entram como fallback", async () => {
    const linhas = [
      {
        modelo: "gpt-5.6-luna",
        subtarefaId: 1,
        // Sessão: 5 min (300s). Subtarefa: 10 min (600s) — o fallback NÃO deve ser usado.
        sessaoAbertaEm: "2026-12-06T10:00:00Z",
        sessaoFechadaEm: "2026-12-06T10:05:00Z",
        duracaoSegundos: 600,
        finalizadaEm: "2026-12-06T10:05:00Z",
      },
      {
        modelo: "gpt-5.6-luna",
        subtarefaId: 2,
        // Sessão sem closed_at (ativa): não contribui; subtarefa com 120s entra como fallback.
        sessaoAbertaEm: "2026-12-06T11:00:00Z",
        sessaoFechadaEm: null,
        duracaoSegundos: 120,
        finalizadaEm: "2026-12-06T11:02:00Z",
      },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]).toMatchObject({ media: 210, totalSubtarefas: 2 }); // (300 + 120) / 2
  });

  it("subtarefa sem sessão fechada e sem timestamps de subtarefa não contributes (sem NaN/0 na média)", async () => {
    const linhas = [
      {
        modelo: "alibaba/qwen3.8-flash",
        subtarefaId: 1,
        sessaoAbertaEm: "2026-12-06T10:00:00Z",
        sessaoFechadaEm: null,
        duracaoSegundos: null,
        finalizadaEm: "2026-12-06T10:05:00Z",
      },
      {
        modelo: "alibaba/qwen3.8-flash",
        subtarefaId: 2,
        sessaoAbertaEm: "2026-12-06T12:00:00Z",
        sessaoFechadaEm: "2026-12-06T12:10:00Z",
        duracaoSegundos: null,
        finalizadaEm: "2026-12-06T12:10:00Z",
      },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]).toMatchObject({ media: 600, totalSubtarefas: 1 }); // só a sessão fechada (10 min)
  });

  it("agrega por nome canônico: aliases fragmentados viram uma linha (defensivo antes do backfill)", async () => {
    const linhas = [
      // Mesmo modelo físico gravado com 3 notações diferentes em produção.
      { modelo: "qwen3.8-flash", subtarefaId: 1, sessaoAbertaEm: "2026-12-06T10:00:00Z", sessaoFechadaEm: "2026-12-06T10:10:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T10:10:00Z" },
      { modelo: "alibaba/qwen3.8-flash", subtarefaId: 2, sessaoAbertaEm: "2026-12-06T11:00:00Z", sessaoFechadaEm: "2026-12-06T11:20:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T11:20:00Z" },
      { modelo: "qwen3.8-flash-next:125b-a6b-q8_0", subtarefaId: 3, sessaoAbertaEm: "2026-12-06T13:00:00Z", sessaoFechadaEm: "2026-12-06T13:05:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T13:05:00Z" },
      { modelo: "qwen3.8-flash-next@q8_0", subtarefaId: 4, sessaoAbertaEm: "2026-12-06T14:00:00Z", sessaoFechadaEm: "2026-12-06T14:15:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T14:15:00Z" },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    expect(resultado.itens.map((i) => i.modelo).sort()).toEqual([
      "alibaba/qwen3.8-flash",
      "qwen3.8-flash-next",
    ]);
    const flash = resultado.itens.find((i) => i.modelo === "alibaba/qwen3.8-flash");
    expect(flash).toMatchObject({ media: (600 + 1200) / 2, totalSubtarefas: 2 });
    const next = resultado.itens.find((i) => i.modelo === "qwen3.8-flash-next");
    expect(next).toMatchObject({ media: (300 + 900) / 2, totalSubtarefas: 2 });
  });

  it("seleção de sessão inalterada: fecha mais recente anterior/equivalente à finalização", async () => {
    // Subtarefa com 2 sessões development: a escolhida é a fechada mais
    // recente com closed_at <= finalizada_em (não a mais recente de todas).
    const linhas = [
      // ORDER BY s.closed_at DESC — a primeira linha é a mais recente (pós-finalização).
      { modelo: "gpt-5.6-terra", subtarefaId: 7, sessaoAbertaEm: "2026-12-06T12:00:00Z", sessaoFechadaEm: "2026-12-06T13:00:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T11:00:00Z" },
      { modelo: "gpt-5.6-terra", subtarefaId: 7, sessaoAbertaEm: "2026-12-06T10:00:00Z", sessaoFechadaEm: "2026-12-06T10:30:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T11:00:00Z" },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    // Escolhida: sessão de 10:00→10:30 (30 min), anterior à finalização 11:00.
    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]).toMatchObject({ media: 30 * 60, totalSubtarefas: 1 });
  });

  it("regressão de outlier: valores > 2x a média simples continuam excluídos do shape", async () => {
    // [3, 4, 5, 20] min → média 4, outlier 20 (maiorDesvio).
    const min = 60;
    // Durações de 3/4/5/20 min representadas como closed_at - opened_at da sessão
    // (offset fixo de 10h para manter horas válidas em HH:MM).
    const abrir = (minutos: number) => {
      const total = 10 * 60 + minutos;
      return `2026-12-06T${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}:00Z`;
    };
    const linhas = [3, 4, 5, 20].map((valor, i) => ({
      modelo: "gpt-5.6-luna",
      subtarefaId: 100 + i,
      sessaoAbertaEm: abrir(i * 60 + 10),
      sessaoFechadaEm: abrir(i * 60 + 10 + valor),
      duracaoSegundos: null,
      finalizadaEm: null,
    }));
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]).toMatchObject({
      modelo: "openai/gpt-5.6-luna",
      media: 4 * min,
      temOutlier: true,
      maiorDesvio: 20 * min,
      totalSubtarefas: 4,
    });
  });

  it("nenhuma linha com média inflada por iniciada_em antigo: média plausível (< 1 dia) nas durações de sessão", async () => {
    // Cenário do efeito colateral visível na tela (19486min em qwen3.8-flash-next):
    // com a duração vinda de closed_at-opened_at da sessão, médias ficam em minutos.
    const linhas = [
      { modelo: "qwen3.8-flash-next:125b-a6b-q4_K_M", subtarefaId: 1, sessaoAbertaEm: "2026-12-06T08:00:00Z", sessaoFechadaEm: "2026-12-06T08:07:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T08:07:00Z" },
      { modelo: "qwen3.8-flash-next-q8", subtarefaId: 2, sessaoAbertaEm: "2026-12-06T09:00:00Z", sessaoFechadaEm: "2026-12-06T09:05:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-06T09:05:00Z" },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never);

    expect(resultado.itens).toHaveLength(1);
    expect(resultado.itens[0]?.modelo).toBe("qwen3.8-flash-next");
    expect(resultado.itens[0]?.media).toBeLessThan(24 * 60); // < 1440 min (1 dia)
    expect(resultado.itens[0]?.media).toBeCloseTo((7 * 60 + 5 * 60) / 2);
  });
});

describe("listarMediasModelos — filtro de período de/ate (task-p2-1528)", () => {
  it("de+ate aplicados ao SQL com bordas inclusivas (00:00:00 e 23:59:59)", async () => {
    const { service, execute } = novoServicoComExecute([]);

    await service.listarMediasModelos({} as never, { de: "2026-12-01", ate: "2026-12-31" });

    expect(execute).toHaveBeenCalledTimes(1);
    const s = textoDaQuery(execute.mock.calls[0]?.[0]).replace(/\s+/g, " ");
    // Borda inferior inclusiva no dia `de` e superior cobrindo o dia inteiro de `ate`.
    expect(s).toMatch(/COALESCE\(\s*st\.finalizada_em\s*,\s*s\.closed_at\s*\)\s*>=\s*'2026-12-01\s+00:00:00'/i);
    expect(s).toMatch(/COALESCE\(\s*st\.finalizada_em\s*,\s*s\.closed_at\s*\)\s*<=\s*'2026-12-31\s+23:59:59'/i);
    // Com filtro explícito a janela default de 2 meses NÃO aparece.
    expect(s).not.toMatch(/DATE_SUB/i);
    // Invariantes do recorte preservadas (mesmas da regressão tarefa 1182/1920).
    expect(s.replace(/\s+/g, " ")).toMatch(/FROM\s+subtarefas\s+st\s+JOIN\s+motor_agent_sessions\s+s/i);
    expect(s).toMatch(/s\.purpose\s*=\s*'development'/i);
    expect(s).toMatch(/st\.status\s*=\s*'verified'/i);
  });

  it("apenas de: borda inferior aplicada, sem DATE_SUB e sem borda superior", async () => {
    const { service, execute } = novoServicoComExecute([]);

    await service.listarMediasModelos({} as never, { de: "2026-11-15" });

    const s = textoDaQuery(execute.mock.calls[0]?.[0]).replace(/\s+/g, " ");
    expect(s).toMatch(/>=\s*'2026-11-15\s+00:00:00'/i);
    expect(s).not.toMatch(/<=\s*'/);
    expect(s).not.toMatch(/DATE_SUB/i);
  });

  it("apenas ate: borda superior aplicada, sem DATE_SUB e sem borda inferior", async () => {
    const { service, execute } = novoServicoComExecute([]);

    await service.listarMediasModelos({} as never, { ate: "2026-12-31" });

    const s = textoDaQuery(execute.mock.calls[0]?.[0]).replace(/\s+/g, " ");
    expect(s).toMatch(/<=\s*'2026-12-31\s+23:59:59'/i);
    expect(s).not.toMatch(/>=\s*'/);
    expect(s).not.toMatch(/DATE_SUB/i);
  });

  it("ausência de parâmetros mantém a janela retrocompatível de 2 meses (NOW() do MySQL)", async () => {
    // Chamada sem filtros (retrocompatibilidade com consumidores existentes) E
    // chamada explícita com undefined — ambos devem manter o comportamento atual.
    for (const filtros of [undefined, {}] as Array<{ de?: string; ate?: string } | undefined>) {
      // Mock limpo por iteração — a chamada é sempre a última registrada.
      const { service, execute } = novoServicoComExecute([]);

      if (filtros === undefined) await service.listarMediasModelos({} as never);
      else await service.listarMediasModelos({} as never, filtros);

      const s = textoDaQuery(execute.mock.calls[0]?.[0]).replace(/\s+/g, " ");
      expect(s).toMatch(/COALESCE\(\s*st\.finalizada_em\s*,\s*s\.closed_at\s*\)\s*>=\s*DATE_SUB\(\s*NOW\(\)\s*,\s*INTERVAL\s+2\s+MONTH\s*\)/i);
      // Predicado temporal vive no WHERE (antes do ORDER BY), como nos testes de regressão 1920.
      const where = /WHERE([\s\S]*?)ORDER\s+BY/i.exec(s);
      expect(where?.[1]).toBeDefined();
    }
  });

  it("data malformada em de ou ate retorna 400 via validarDataParam", async () => {
    for (const filtro of [{ de: "15/12/2026" }, { de: "2026-13-01" }, { de: "abc" }] as Array<{ de?: string; ate?: string }>) {
      const { service, execute } = novoServicoComExecute([]);
      await expect(service.listarMediasModelos({} as never, filtro)).rejects.toBeInstanceOf(BadRequestException);
      expect(execute).not.toHaveBeenCalled(); // validação antes do banco — nunca consulta com data inválida.
    }
    const { service, execute } = novoServicoComExecute([]);
    await expect(service.listarMediasModelos({} as never, { ate: "2026-99-99" })).rejects.toBeInstanceOf(BadRequestException);
    expect(execute).not.toHaveBeenCalled();
  });

  it("de posterior a ate retorna 400 com mensagem de inversão", async () => {
    const { service, execute } = novoServicoComExecute([]);

    await expect(
      service.listarMediasModelos({} as never, { de: "2026-12-31", ate: "2026-12-01" }),
    ).rejects.toMatchObject({ message: "Parâmetros 'de' e 'ate' invertidos: 'de' deve ser anterior a 'ate'." });
    expect(execute).not.toHaveBeenCalled();
  });

  it("shape da resposta permanece idêntico com filtro aplicado (itens + mesmos campos)", async () => {
    const linhas = [
      { modelo: "gpt-5.6-sol", subtarefaId: 1, sessaoAbertaEm: "2026-12-01T10:00:00Z", sessaoFechadaEm: "2026-12-01T10:05:00Z", duracaoSegundos: null, finalizadaEm: "2026-12-01T10:05:00Z" },
    ];
    const { service } = novoServicoComExecute(linhas);

    const resultado = await service.listarMediasModelos({} as never, { de: "2026-12-01", ate: "2026-12-31" });

    // Contrato do front (RelatoriosModelosScreen) intacto — filtro não muda shape nem cálculo.
    expect(Object.keys(resultado)).toEqual(["itens"]);
    expect(resultado.itens[0]).toMatchObject({
      modelo: "openai/gpt-5.6-sol",
      media: 300,
      temOutlier: false,
      maiorDesvio: 0,
      totalSubtarefas: 1,
    });
  });
});

describe("GerenteAgentesController — GET relatorios/medias-modelos (filtro de período task-p2-1528)", () => {
  it("delega ao service repassando o projeto corrente e os filtros de/ate", async () => {
    const listarMediasModelos = vi.fn().mockResolvedValue({ itens: [] });
    const controller = new GerenteAgentesController(
      { listarMediasModelos } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const projeto = { id: 640, slug: "gerenteagentes" } as never;

    await controller.listarMediasModelos(projeto, "2026-12-01", "2026-12-31");

    expect(listarMediasModelos).toHaveBeenCalledWith(projeto, { de: "2026-12-01", ate: "2026-12-31" });
  });

  it("sem query string delega com undefined nos dois parâmetros (retrocompatível)", async () => {
    const listarMediasModelos = vi.fn().mockResolvedValue({ itens: [] });
    const controller = new GerenteAgentesController(
      { listarMediasModelos } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const projeto = { id: 640, slug: "gerenteagentes" } as never;

    await controller.listarMediasModelos(projeto);

    expect(listarMediasModelos).toHaveBeenCalledWith(projeto, { de: undefined, ate: undefined });
  });
});
