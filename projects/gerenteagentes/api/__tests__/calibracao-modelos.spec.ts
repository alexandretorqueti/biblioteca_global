// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  CALIBRACAO_V8_SQL,
  FAIXA_LABEL_VAZIA,
  MODELO_FALLBACK_CALIBRACAO,
  formatarFaixaLabel,
  formatarPercent,
  montarItensCalibracao,
  type CalibracaoItem,
  type CalibracaoRow,
} from "../calibracao-modelos";

/** Acessa o único item de um fixture de uma linha (falha explícita se vazio). */
function itemUnico(rows: readonly CalibracaoRow[]): CalibracaoItem {
  const [primeiro] = montarItensCalibracao(rows);
  if (!primeiro) throw new Error("fixture deve produzir ao menos um item");
  return primeiro;
}

/**
 * Query canônica do §4 de docs/REVISAO-ANALISTA-SUBTAREFAS.md (V8), transcrita
 * do doc. O teste compara as constantes normalizadas (whitespace colapsado) —
 * travando a paridade semântica com o desenho.
 */
const SQL_CANONICA_V8 =
  "SELECT model, FLOOR(confidence/10)*10 AS faixa, COUNT(*) AS total, " +
  "SUM(outcome='survived')/COUNT(*) AS taxa_sobrevivencia, " +
  "SUM(citations_valid)/SUM(citations_total) AS taxa_citacoes_validas " +
  "FROM motor_subtask_reviews WHERE outcome IS NOT NULL " +
  "GROUP BY model, faixa ORDER BY model, faixa;";

const normalizarSql = (sql: string): string => sql.replace(/\s+/g, " ").trim();

describe("CALIBRACAO_V8_SQL — paridade com o §4 do desenho", () => {
  it("é semanticamente idêntica à query canônica V8 (whitespace normalizado)", () => {
    expect(normalizarSql(CALIBRACAO_V8_SQL)).toBe(normalizarSql(SQL_CANONICA_V8));
  });

  it("contém cada cláusula exigida pelo §4", () => {
    const sql = normalizarSql(CALIBRACAO_V8_SQL);
    expect(sql).toContain("SELECT model,");
    expect(sql).toContain("FLOOR(confidence/10)*10 AS faixa");
    expect(sql).toContain("COUNT(*) AS total");
    expect(sql).toContain("SUM(outcome='survived')/COUNT(*) AS taxa_sobrevivencia");
    expect(sql).toContain("SUM(citations_valid)/SUM(citations_total) AS taxa_citacoes_validas");
    expect(sql).toContain("FROM motor_subtask_reviews");
    expect(sql).toContain("WHERE outcome IS NOT NULL");
    expect(sql).toContain("GROUP BY model, faixa");
    expect(sql).toContain("ORDER BY model, faixa");
  });

  it("não referencia tabelas ou colunas fora do contrato V8", () => {
    const sql = normalizarSql(CALIBRACAO_V8_SQL);
    expect(sql).not.toContain("subtarefas");
    expect(sql).not.toContain("JOIN");
  });
});

describe("montarItensCalibracao — fixture conhecido (valores pré-calculados à mão)", () => {
  // Fixture espelhando o exemplo da subtarefa:
  //  - gpt-5.6-luna faixa 90: 10 reviews, 7 survived → 7/10 = 0,7;
  //    citações 18/20 → 0,9.
  //  - gpt-5.6-luna faixa 80: 5 reviews, todas survived → 1,0;
  //    SUM(citations_total)=0 → divisão NULL no MySQL → taxa null.
  //  - model NULL, confidence NULL: 3 reviews, 1 survived → 1/3;
  //    citações 0/4 → 0. Vai para 'desconhecido' com faixa '—'.
  const fixture: CalibracaoRow[] = [
    {
      model: "openai/gpt-5.6-luna",
      faixa: 90,
      total: 10,
      taxa_sobrevivencia: "0.7000",
      taxa_citacoes_validas: "0.9000",
    },
    {
      model: "openai/gpt-5.6-luna",
      faixa: 80,
      total: 5,
      taxa_sobrevivencia: 1,
      taxa_citacoes_validas: null,
    },
    {
      model: null,
      faixa: null,
      total: "3",
      taxa_sobrevivencia: "0.3333",
      taxa_citacoes_validas: "0.0000",
    },
  ];

  it("produz os itens exatamente como calculados à mão, preservando a ordem", () => {
    const itens = montarItensCalibracao(fixture);
    const [linha1, linha2, linha3] = itens;
    if (!linha1 || !linha2 || !linha3) throw new Error("fixture deve produzir 3 itens");
    expect(itens).toHaveLength(3);
    expect(linha1).toEqual({
      modelo: "openai/gpt-5.6-luna",
      faixa: 90,
      faixaLabel: "90–100",
      total: 10,
      taxaSobrevivencia: 0.7,
      taxaCitacoesValidas: 0.9,
    });
    expect(linha2).toEqual({
      modelo: "openai/gpt-5.6-luna",
      faixa: 80,
      faixaLabel: "80–90",
      total: 5,
      taxaSobrevivencia: 1,
      taxaCitacoesValidas: null,
    });
    expect(linha3.modelo).toBe(MODELO_FALLBACK_CALIBRACAO);
    expect(linha3.faixa).toBeNull();
    expect(linha3.faixaLabel).toBe(FAIXA_LABEL_VAZIA);
    expect(linha3.total).toBe(3);
    expect(linha3.taxaSobrevivencia).toBeCloseTo(1 / 3, 4);
    expect(linha3.taxaCitacoesValidas).toBe(0);
  });

  it("model NULL ou vazio cai no fallback 'desconhecido'", () => {
    expect(itemUnico([{ model: null, faixa: 50, total: 1 }]).modelo).toBe("desconhecido");
    expect(itemUnico([{ faixa: 50, total: 1 }]).modelo).toBe("desconhecido");
    expect(itemUnico([{ model: "   ", faixa: 50, total: 1 }]).modelo).toBe("desconhecido");
  });

  it("aplica o normalizador de nomes de modelo (variantes caem no modelo canônico)", () => {
    const itens = montarItensCalibracao([
      { model: "gpt-5.6-luna", faixa: 90, total: 1 },
      { model: "openai/gpt-5.6-luna", faixa: 90, total: 1 },
    ]);
    expect(itens.map((i) => i.modelo)).toEqual(["openai/gpt-5.6-luna", "openai/gpt-5.6-luna"]);
  });

  it("faixa NULL gera rótulo '—'; faixa numérica gera '90–100'", () => {
    expect(itemUnico([{ model: "x/y", faixa: null, total: 2 }]).faixaLabel).toBe("—");
    expect(itemUnico([{ model: "x/y", faixa: 90, total: 2 }]).faixaLabel).toBe("90–100");
  });

  it("taxa_citacoes_validas NULL (SUM(citations_total)=0) permanece null", () => {
    const item = itemUnico([
      { model: "openai/gpt-5.6-luna", faixa: 70, total: 4, taxa_sobrevivencia: 0.5, taxa_citacoes_validas: null },
    ]);
    expect(item.taxaCitacoesValidas).toBeNull();
    expect(item.taxaSobrevivencia).toBe(0.5);
  });

  it("converte valores numéricos vindos como string do driver", () => {
    const item = itemUnico([
      { model: "openai/gpt-5.6-luna", faixa: "90", total: "10", taxa_sobrevivencia: "0.7000", taxa_citacoes_validas: "0.9000" },
    ]);
    expect(item.faixa).toBe(90);
    expect(item.total).toBe(10);
    expect(item.taxaSobrevivencia).toBe(0.7);
    expect(item.taxaCitacoesValidas).toBe(0.9);
  });

  it("entrada vazia devolve lista vazia", () => {
    expect(montarItensCalibracao([])).toEqual([]);
  });
});

describe("formatarFaixaLabel", () => {
  it("rótulos: null → '—', 90 → '90–100', 100 → '100' (grupo degenerado do FLOOR)", () => {
    expect(formatarFaixaLabel(null)).toBe("—");
    expect(formatarFaixaLabel(90)).toBe("90–100");
    expect(formatarFaixaLabel(0)).toBe("0–10");
    expect(formatarFaixaLabel(100)).toBe("100");
  });
});

describe("formatarPercent", () => {
  it("null/undefined/NaN viram '—'", () => {
    expect(formatarPercent(null)).toBe("—");
    expect(formatarPercent(undefined)).toBe("—");
    expect(formatarPercent(Number.NaN)).toBe("—");
  });

  it("frações 0–1 viram percentagem inteira", () => {
    expect(formatarPercent(0.7)).toBe("70%");
    expect(formatarPercent(0.9)).toBe("90%");
    expect(formatarPercent(1)).toBe("100%");
    expect(formatarPercent(0)).toBe("0%");
    expect(formatarPercent(1 / 3)).toBe("33%");
  });
});
