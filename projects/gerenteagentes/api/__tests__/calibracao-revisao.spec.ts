// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL,
  CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL,
  NOTA_REVIEW_CAPACITY_WAIT,
  REVIEW_AVISOS_CALIBRADOS,
  REVIEW_PENALIDADES,
  SEM_FUNCIONALIDADE,
  montarDistribuicaoRodadasRevisao,
  montarItensCalibracaoRevisao,
  type CalibracaoRevisaoItem,
  type CalibracaoRevisaoRow,
  type DistribuicaoRodadasRow,
} from "../calibracao-revisao";

/**
 * Queries canônicas transcritas de `docs/CALIBRACAO-REVISAO-METRICAS.md`
 * (§2 e §3). O teste compara as constantes normalizadas (whitespace
 * colapsado) — travando a paridade módulo↔doc com o mesmo método de
 * `calibracao-modelos.spec.ts`.
 */
const SQL_CANONICA_FUNCIONALIDADE =
  "SELECT COALESCE(f.nome, 'sem funcionalidade') AS funcionalidade, " +
  "COUNT(*) AS opinioes, " +
  "COUNT(DISTINCT r.subtarefa_id, r.round) AS rodadas, " +
  "COUNT(DISTINCT s.tarefa_id) AS tarefas, " +
  "COUNT(DISTINCT r.subtarefa_id) AS subtarefas, " +
  "SUM(COALESCE(r.effective_verdict, r.verdict) = 'aprovado') AS aprovados, " +
  "SUM(COALESCE(r.effective_verdict, r.verdict) = 'reprovado') AS reprovados, " +
  "SUM(COALESCE(r.effective_verdict, r.verdict) = 'unavailable') AS indisponiveis, " +
  "COALESCE(SUM(JSON_LENGTH(r.citations_invalid)), 0) AS citacoes_invalidas, " +
  "COALESCE(SUM(GREATEST(COALESCE(r.criteria_total, 0) - COALESCE(r.criteria_answered, 0), 0)), 0) AS criterios_faltantes, " +
  "COALESCE(SUM(r.effort_flag), 0) AS esforcos_implausiveis, " +
  "AVG(r.confidence_effective) AS score_medio, " +
  "AVG(CASE WHEN r.outcome = 'survived' THEN r.confidence_effective END) AS score_medio_survived, " +
  "AVG(CASE WHEN r.outcome = 'regressed' THEN r.confidence_effective END) AS score_medio_regressed, " +
  "COALESCE(SUM(r.outcome = 'survived'), 0) AS survived, " +
  "COALESCE(SUM(r.outcome = 'regressed'), 0) AS regressed, " +
  "COALESCE(SUM(r.outcome IS NULL), 0) AS outcome_pendentes, " +
  "COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '\"second_opinion_unavailable\"'), 0)), 0) AS aviso_second_opinion_unavailable, " +
  "COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '\"baixa_confianca_ambas\"'), 0)), 0) AS aviso_baixa_confianca_ambas, " +
  "COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '\"single_model_chain\"'), 0)), 0) AS aviso_single_model_chain, " +
  "COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '\"justificativa_ausente\"'), 0)), 0) AS aviso_justificativa_ausente, " +
  "COALESCE(SUM(COALESCE(JSON_CONTAINS(r.warnings, '\"review_capacity_wait\"'), 0)), 0) AS aviso_review_capacity_wait " +
  "FROM motor_subtask_reviews r " +
  "JOIN subtarefas s ON s.id = r.subtarefa_id " +
  "JOIN tarefas t ON t.id = s.tarefa_id " +
  "LEFT JOIN funcionalidades f ON f.id = t.funcionalidade_id " +
  "GROUP BY funcionalidade " +
  "ORDER BY funcionalidade;";

const SQL_CANONICA_DISTRIBUICAO =
  "SELECT COALESCE(f.nome, 'sem funcionalidade') AS funcionalidade, " +
  "d.rodadas AS rodadas, " +
  "COUNT(*) AS tarefas " +
  "FROM (SELECT t.id, t.funcionalidade_id, " +
  "COUNT(DISTINCT r.subtarefa_id, r.round) AS rodadas " +
  "FROM motor_subtask_reviews r " +
  "JOIN subtarefas s ON s.id = r.subtarefa_id " +
  "JOIN tarefas t ON t.id = s.tarefa_id " +
  "GROUP BY t.id, t.funcionalidade_id) d " +
  "LEFT JOIN funcionalidades f ON f.id = d.funcionalidade_id " +
  "GROUP BY funcionalidade, d.rodadas " +
  "ORDER BY funcionalidade, d.rodadas;";

const normalizarSql = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/** Acessa o único item de um fixture de uma linha (falha explícita se vazio). */
function itemUnico(rows: readonly CalibracaoRevisaoRow[]): CalibracaoRevisaoItem {
  const [primeiro] = montarItensCalibracaoRevisao(rows);
  if (!primeiro) throw new Error("fixture deve produzir ao menos um item");
  return primeiro;
}

describe("CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL — paridade com a doc §2", () => {
  it("é semanticamente idêntica à query canônica (whitespace normalizado)", () => {
    expect(normalizarSql(CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL)).toBe(
      normalizarSql(SQL_CANONICA_FUNCIONALIDADE),
    );
  });

  it("contém cada cláusula exigida pelo escopo (a)-(e)", () => {
    const sql = normalizarSql(CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL);
    // (a) rodadas por tarefa
    expect(sql).toContain("COUNT(DISTINCT r.subtarefa_id, r.round) AS rodadas");
    expect(sql).toContain("COUNT(DISTINCT s.tarefa_id) AS tarefas");
    // (b) veredito efetivo com fallback (linha não-final não tem effective_verdict)
    expect(sql).toContain("SUM(COALESCE(r.effective_verdict, r.verdict) = 'aprovado') AS aprovados");
    expect(sql).toContain("SUM(COALESCE(r.effective_verdict, r.verdict) = 'reprovado') AS reprovados");
    expect(sql).toContain("SUM(COALESCE(r.effective_verdict, r.verdict) = 'unavailable') AS indisponiveis");
    // (c) penalidades derivadas das colunas persistidas (sem coluna nova)
    expect(sql).toContain("COALESCE(SUM(JSON_LENGTH(r.citations_invalid)), 0) AS citacoes_invalidas");
    expect(sql).toContain(
      "COALESCE(SUM(GREATEST(COALESCE(r.criteria_total, 0) - COALESCE(r.criteria_answered, 0), 0)), 0) AS criterios_faltantes",
    );
    expect(sql).toContain("COALESCE(SUM(r.effort_flag), 0) AS esforcos_implausiveis");
    // (d) score efetivo vs desfecho real (V7)
    expect(sql).toContain("AVG(r.confidence_effective) AS score_medio");
    expect(sql).toContain("AVG(CASE WHEN r.outcome = 'survived' THEN r.confidence_effective END) AS score_medio_survived");
    expect(sql).toContain("AVG(CASE WHEN r.outcome = 'regressed' THEN r.confidence_effective END) AS score_medio_regressed");
    // (e) fail-open por warning persistido
    expect(sql).toContain("FROM motor_subtask_reviews r");
    expect(sql).toContain("JOIN subtarefas s ON s.id = r.subtarefa_id");
    expect(sql).toContain("JOIN tarefas t ON t.id = s.tarefa_id");
    expect(sql).toContain("LEFT JOIN funcionalidades f ON f.id = t.funcionalidade_id");
  });

  it("usa exatamente os literais de warning do módulo (nenhum aviso inventado)", () => {
    const sql = normalizarSql(CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL);
    for (const literal of Object.values(REVIEW_AVISOS_CALIBRADOS)) {
      expect(sql).toContain(`JSON_CONTAINS(r.warnings, '"${literal}"')`);
    }
    // O warning reservado é o único fora dos quatro persistidos hoje.
    expect(sql).toContain('"review_capacity_wait"');
  });

  it("não referencia colunas fora do contrato da migration 0119", () => {
    const sql = normalizarSql(CALIBRACAO_REVISAO_FUNCIONALIDADE_SQL);
    // Nenhuma coluna nova em motor_subtask_reviews (critério da subtarefa):
    // apenas colunas persistidas conhecidas aparecem com prefixo r.
    const colunasR = [...sql.matchAll(/\br\.([a-z_]+)/g)]
      .map((m) => m[1])
      .filter((c): c is string => typeof c === "string");
    const conhecidas = new Set([
      "subtarefa_id", "round", "effective_verdict", "verdict", "citations_invalid",
      "criteria_total", "criteria_answered", "effort_flag", "confidence_effective",
      "outcome", "warnings",
    ]);
    for (const coluna of colunasR) {
      expect(conhecidas.has(coluna), `coluna r.${coluna} não está no contrato 0119`).toBe(true);
    }
  });
});

describe("CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL — paridade com a doc §3", () => {
  it("é semanticamente idêntica à query canônica (whitespace normalizado)", () => {
    expect(normalizarSql(CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL)).toBe(
      normalizarSql(SQL_CANONICA_DISTRIBUICAO),
    );
  });

  it("agrupa primeiro por tarefa e depois colapsa o histograma", () => {
    const sql = normalizarSql(CALIBRACAO_REVISAO_DISTRIBUICAO_RODADAS_SQL);
    expect(sql).toContain("GROUP BY t.id, t.funcionalidade_id) d");
    expect(sql).toContain("GROUP BY funcionalidade, d.rodadas");
    expect(sql).toContain("ORDER BY funcionalidade, d.rodadas");
  });
});

describe("REVIEW_PENALIDADES — paridade com REVIEW_ROUND_PENALTIES do motor", () => {
  it("espelha exatamente os valores de motor-v3/src/review/resolveReviewRound.ts", () => {
    const fonte = readFileSync(
      fileURLToPath(new URL("../../motor-v3/src/review/resolveReviewRound.ts", import.meta.url)),
      "utf8",
    );
    const extrair = (nome: string): number => {
      const m = fonte.match(new RegExp(`${nameToPattern(nome)}:\\s*(\\d+)`));
      if (!m) throw new Error(`REVIEW_ROUND_PENALTIES.${nome} não encontrado na fonte do motor`);
      return Number(m[1]);
    };
    expect(REVIEW_PENALIDADES.porCitacaoFantasma).toBe(extrair("porCitacaoFantasma"));
    expect(REVIEW_PENALIDADES.porCriterioFaltante).toBe(extrair("porCriterioFaltante"));
    expect(REVIEW_PENALIDADES.esforcoImplausivel).toBe(extrair("esforcoImplausivel"));
  });
});

/** Escape mínimo para o nome da chave dentro do RegExp (letras apenas). */
function nameToPattern(nome: string): string {
  return nome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("montarItensCalibracaoRevisao — fixture conhecido (valores pré-calculados à mão)", () => {
  // Funcionalidade com 10 opiniões: 6 rodadas, 4 tarefas, 5 subtarefas.
  // Vereditos efetivos (COALESCE): 5 aprovados, 3 reprovados, 2 unavailable.
  // Penalidades: 4 citações inválidas (×30=120), 3 critérios faltantes (×10=30),
  // 2 flags de esforço (×15=30) → total 180 pontos.
  // Scores: médio 72.5; survived 80; regressed NULL (sem regressed no grupo).
  // Warnings: second_opinion=1, baixa_confianca=1, single_model=0,
  // justificativa=1, capacity_wait=0 (reservado).
  const linhaRich: CalibracaoRevisaoRow = {
    funcionalidade: "Deploy por bloco",
    opinioes: "10",
    rodadas: 6,
    tarefas: "4",
    subtarefas: 5,
    aprovados: "5",
    reprovados: "3",
    indisponiveis: "2",
    citacoes_invalidas: "4",
    criterios_faltantes: "3",
    esforcos_implausiveis: "2",
    score_medio: "72.5000",
    score_medio_survived: "80.0000",
    score_medio_regressed: null,
    survived: "5",
    regressed: "0",
    outcome_pendentes: "5",
    aviso_second_opinion_unavailable: "1",
    aviso_baixa_confianca_ambas: "1",
    aviso_single_model_chain: "0",
    aviso_justificativa_ausente: "1",
    aviso_review_capacity_wait: "0",
  };

  it("converte strings do driver, calcula taxas/médias e pontos exatamente", () => {
    const item = itemUnico([linhaRich]);
    expect(item.funcionalidade).toBe("Deploy por bloco");
    expect([item.opinioes, item.rodadas, item.tarefas, item.subtarefas]).toEqual([10, 6, 4, 5]);
    expect(item.mediaRodadasPorTarefa).toBeCloseTo(6 / 4, 10);
    expect(item.mediaRodadasPorSubtarefa).toBeCloseTo(6 / 5, 10);
    expect(item.taxaAceite).toBeCloseTo(0.5, 10);
    expect(item.taxaReprovacao).toBeCloseTo(0.3, 10);
    expect(item.taxaIndisponivel).toBeCloseTo(0.2, 10);
    expect(item.vereditos).toEqual({ aprovados: 5, reprovados: 3, indisponiveis: 2 });
    expect(item.penalidades.citacoesFantasma).toEqual({ ocorrencias: 4, pontosPorOcorrencia: 30, pontos: 120 });
    expect(item.penalidades.criteriosFaltantes).toEqual({ ocorrencias: 3, pontosPorOcorrencia: 10, pontos: 30 });
    expect(item.penalidades.esforcoImplausivel).toEqual({ ocorrencias: 2, pontosPorOcorrencia: 15, pontos: 30 });
    expect(item.penalidades.totalPontos).toBe(180);
    expect(item.scores.medio).toBe(72.5);
    expect(item.scores.medioSurvived).toBe(80);
    expect(item.scores.medioRegressed).toBeNull();
    expect(item.scores).toMatchObject({ survived: 5, regressed: 0, outcomePendente: 5 });
    expect(item.failOpen.unavailable).toBe(2);
    expect(item.failOpen.porAviso).toEqual({
      secondOpinionUnavailable: 1,
      baixaConfiancaAmbas: 1,
      singleModelChain: 0,
      justificativaAusente: 1,
      reviewCapacityWait: 0,
    });
  });

  it("preserva NULL de score quando o SQL devolve NULL (sem outcome no grupo)", () => {
    const item = itemUnico([
      { funcionalidade: "X", opinioes: 1, score_medio: null, score_medio_survived: null, score_medio_regressed: null },
    ]);
    expect(item.scores.medio).toBeNull();
    expect(item.scores.medioSurvived).toBeNull();
    expect(item.scores.medioRegressed).toBeNull();
  });

  it("funcionalidade NULL/vazia cai em 'sem funcionalidade' (NULL = sem vínculo GF1)", () => {
    expect(itemUnico([{ opinioes: 1 }]).funcionalidade).toBe(SEM_FUNCIONALIDADE);
    expect(itemUnico([{ funcionalidade: null, opinioes: 1 }]).funcionalidade).toBe(SEM_FUNCIONALIDADE);
    expect(itemUnico([{ funcionalidade: "   ", opinioes: 1 }]).funcionalidade).toBe(SEM_FUNCIONALIDADE);
  });

  it("denominador zero gera taxa/média null (sem divisão por zero)", () => {
    const item = itemUnico([
      { funcionalidade: "X", opinioes: 0, rodadas: 0, tarefas: 0, subtarefas: 0 },
    ]);
    expect(item.taxaAceite).toBeNull();
    expect(item.taxaReprovacao).toBeNull();
    expect(item.taxaIndisponivel).toBeNull();
    expect(item.mediaRodadasPorTarefa).toBeNull();
    expect(item.mediaRodadasPorSubtarefa).toBeNull();
  });

  it("valores ausentes (undefined) viram contagem 0 sem NaN", () => {
    const item = itemUnico([{ funcionalidade: "X" }]);
    expect(item.opinioes).toBe(0);
    expect(item.penalidades.totalPontos).toBe(0);
    expect(item.failOpen.porAviso.reviewCapacityWait).toBe(0);
  });

  it("reviewCapacityWait passa a somar sozinho quando a irmã persistir o warning", () => {
    // Mesma SQL/normalização: a task-p2-1234 só precisa gravar o warning no
    // JSON `warnings` — nenhum código novo aqui.
    const item = itemUnico([{ funcionalidade: "X", opinioes: 4, aviso_review_capacity_wait: "3" }]);
    expect(item.failOpen.porAviso.reviewCapacityWait).toBe(3);
    expect(NOTA_REVIEW_CAPACITY_WAIT).toContain("task-p2-1234");
  });

  it("ordem das linhas é preservada", () => {
    const itens = montarItensCalibracaoRevisao([
      { funcionalidade: "B", opinioes: 1 },
      { funcionalidade: "A", opinioes: 1 },
    ]);
    expect(itens.map((i) => i.funcionalidade)).toEqual(["B", "A"]);
  });

  it("entrada vazia devolve lista vazia", () => {
    expect(montarItensCalibracaoRevisao([])).toEqual([]);
  });
});

describe("montarDistribuicaoRodadasRevisao — histograma", () => {
  it("converte linhas do driver para inteiros com grupo sem funcionalidade", () => {
    const rows: DistribuicaoRodadasRow[] = [
      { funcionalidade: "Deploy por bloco", rodadas: "1", tarefas: "7" },
      { funcionalidade: "Deploy por bloco", rodadas: 2, tarefas: 3 },
      { funcionalidade: null, rodadas: "3", tarefas: "1" },
    ];
    expect(montarDistribuicaoRodadasRevisao(rows)).toEqual([
      { funcionalidade: "Deploy por bloco", rodadas: 1, tarefas: 7 },
      { funcionalidade: "Deploy por bloco", rodadas: 2, tarefas: 3 },
      { funcionalidade: SEM_FUNCIONALIDADE, rodadas: 3, tarefas: 1 },
    ]);
  });

  it("entrada vazia devolve lista vazia", () => {
    expect(montarDistribuicaoRodadasRevisao([])).toEqual([]);
  });
});
