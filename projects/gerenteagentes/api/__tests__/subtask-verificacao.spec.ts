// @vitest-environment node
/**
 * Spec do módulo puro `api/subtask-verificacao.ts` (task-p2-1379, subtarefa 1
 * — correção pós-deploy do stub). Cobre:
 *  - paridade da SQL canônica (texto) com a consulta executável montada por
 *    `buildSubtaskVerificacaoQuery` (placeholders `?` na ordem e valores
 *    sempre bindados como params, nunca interpolados);
 *  - guards de parâmetro (inteiros não-negativos);
 *  - normalização camelCase com fixture realista (linhas com NULLs, colunas
 *    JSON como string e como array, tinyint 0/1, driver devolvendo números
 *    como string) preservando ordem e campo-a-campo.
 */
import { describe, expect, it } from "vitest";
import {
  SUBTASK_VERIFICACAO_SQL,
  buildSubtaskVerificacaoQuery,
  montarSubtaskVerificacao,
  type SubtaskVerificacaoRow,
} from "../subtask-verificacao";

/** Reconstrói { texto com ?, params } do objeto `SQL` do drizzle (queryChunks). */
function desgular(query: unknown): { texto: string; params: unknown[] } {
  const chunks = (query as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) {
    throw new Error(`não é uma query drizzle: ${String(query)}`);
  }
  const params: unknown[] = [];
  const flat = (list: unknown[]): string =>
    list
      .map((c) => {
        if (Array.isArray(c)) return flat(c);
        if (typeof c === "string") return c;
        // StringChunk do drizzle: { value: string[] }.
        const value = (c as { value?: unknown })?.value;
        if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
          return value.join("");
        }
        // Chunk de parâmetro: número/string bindados pelo driver.
        params.push(c);
        return "?";
      })
      .join("");
  return { texto: flat(chunks), params };
}

const normalizar = (valor: string) => valor.replace(/\s+/g, " ").trim();

describe("SUBTASK_VERIFICACAO_SQL — canonicidade e parametrização", () => {
  it("a consulta executável tem o MESMO texto da SQL canônica (? no lugar dos valores)", () => {
    const { texto } = desgular(buildSubtaskVerificacaoQuery(123, 2));
    expect(normalizar(texto)).toBe(
      normalizar(SUBTASK_VERIFICACAO_SQL.replace(/;\s*$/, "")),
    );
  });

  it("tarefaId e seq seguem como params bindados na ordem [tarefaId, seq] — nunca interpolados", () => {
    const { texto, params } = desgular(buildSubtaskVerificacaoQuery(123, 2));
    expect(params).toEqual([123, 2]);
    expect(texto).not.toContain("123");
    expect(texto).not.toContain(" seq = 2");
  });

  it("a SQL casa a subtarefa pela junção lógica tarefa_id × seq e ordena round → opinion_index", () => {
    const sql = normalizar(SUBTASK_VERIFICACAO_SQL);
    expect(sql).toContain("FROM motor_subtask_reviews r");
    expect(sql).toContain("JOIN subtarefas s ON s.id = r.subtarefa_id");
    expect(sql).toContain("WHERE s.tarefa_id = ?");
    expect(sql).toContain("AND s.seq = ?");
    expect(sql).toContain("ORDER BY r.round ASC, r.opinion_index ASC, r.id ASC");
    // Sem filtro de projeto: tenant-scoping é implícito na conexão dbDoMotor().
    expect(sql).not.toMatch(/projeto/i);
  });

  it("rejeita parâmetros inválidos antes de chegar ao banco", () => {
    expect(() => buildSubtaskVerificacaoQuery(-1, 1)).toThrow(/tarefaId inválido/);
    expect(() => buildSubtaskVerificacaoQuery(1.5, 1)).toThrow(/tarefaId inválido/);
    expect(() => buildSubtaskVerificacaoQuery(1, 0.5)).toThrow(/seq inválido/);
    expect(() => buildSubtaskVerificacaoQuery(1, Number.NaN)).toThrow(/seq inválido/);
    // 0 é inteiro válido (guard é de formato, não de existência).
    expect(() => buildSubtaskVerificacaoQuery(0, 0)).not.toThrow();
  });
});

describe("montarSubtaskVerificacao — normalização camelCase", () => {
  it("zero linhas ⇒ array vazio (nunca erro)", () => {
    expect(montarSubtaskVerificacao([])).toEqual([]);
  });

  it("normaliza linha completa com o driver devolvendo números como string e JSON como texto", () => {
    const row: SubtaskVerificacaoRow = {
      round: "1",
      opinion_index: "2",
      model: "deepseek/deepseek-v4-pro",
      verdict: "reprovado",
      confidence: "74",
      confidence_effective: "69",
      summary: "Cobertura de testes abaixo do esperado.",
      reasons: '["Critério 2 sem teste dedicado","Gate incompleto"]',
      guidance: "Adicionar teste unitário do critério 2.",
      dev_justification: "Critério 2 cobre caminho não-testado.",
      files_changed: '["src/a.ts","src/b.ts"]',
      effective_verdict: "reprovado",
      divergent: 1,
      outcome: "regressed",
      created_at: new Date("2026-12-30T18:00:00.000Z"),
    };
    expect(montarSubtaskVerificacao([row])).toEqual([
      {
        round: 1,
        opinionIndex: 2,
        verdict: "reprovado",
        model: "deepseek/deepseek-v4-pro",
        confidence: 74,
        confidenceEffective: 69,
        effectiveVerdict: "reprovado",
        divergent: true,
        summary: "Cobertura de testes abaixo do esperado.",
        reasons: ["Critério 2 sem teste dedicado", "Gate incompleto"],
        guidance: "Adicionar teste unitário do critério 2.",
        devJustification: "Critério 2 cobre caminho não-testado.",
        filesChanged: ["src/a.ts", "src/b.ts"],
        outcome: "regressed",
        criadoEm: "2026-12-30T18:00:00.000Z",
      },
    ]);
  });

  it("preserva NULLs (opinião não-final: effective_verdict/outcome/justificativa) e aceita JSON já parseado pelo driver", () => {
    const rows: SubtaskVerificacaoRow[] = [
      {
        round: 2,
        opinion_index: 1,
        model: null,
        verdict: "aprovado",
        confidence: null,
        confidence_effective: null,
        summary: null,
        reasons: ["Escopo atendido"], // driver devolveu array pronto
        guidance: null,
        dev_justification: null,
        files_changed: null,
        effective_verdict: null,
        divergent: 0,
        outcome: null,
        created_at: "2026-12-31T09:00:00Z",
      },
    ];
    const [item] = montarSubtaskVerificacao(rows);
    expect(item).toMatchObject({
      round: 2,
      opinionIndex: 1,
      model: null,
      confidence: null,
      confidenceEffective: null,
      effectiveVerdict: null,
      divergent: false,
      summary: null,
      reasons: ["Escopo atendido"],
      guidance: null,
      devJustification: null,
      filesChanged: null,
      outcome: null,
      criadoEm: "2026-12-31T09:00:00.000Z",
    });
  });

  it("linhas totalmente nulas não quebram (divergent null ⇒ false; JSON malformado vira array-unitário robusto)", () => {
    const [item] = montarSubtaskVerificacao([{}]);
    expect(item).toEqual({
      round: 0,
      opinionIndex: 0,
      verdict: null,
      model: null,
      confidence: null,
      confidenceEffective: null,
      effectiveVerdict: null,
      divergent: false,
      summary: null,
      reasons: null,
      guidance: null,
      devJustification: null,
      filesChanged: null,
      outcome: null,
      criadoEm: null,
    });
    const linhaExtra = montarSubtaskVerificacao([
      { reasons: "texto solto", files_changed: "{quebrado", divergent: "true", created_at: "data inválida" },
    ])[0] as NonNullable<ReturnType<typeof montarSubtaskVerificacao>[number]>;
    expect(linhaExtra.reasons).toEqual(["texto solto"]);
    expect(linhaExtra.filesChanged).toEqual(["{quebrado"]);
    expect(linhaExtra.divergent).toBe(true);
    expect(linhaExtra.criadoEm).toBeNull();
  });

  it("preserva a ordem do SQL (round → opinion_index) na saída", () => {
    const rows: SubtaskVerificacaoRow[] = [
      { round: 1, opinion_index: 1 },
      { round: 1, opinion_index: 2 },
      { round: 2, opinion_index: 1 },
    ];
    expect(montarSubtaskVerificacao(rows).map((i) => [i.round, i.opinionIndex])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
    ]);
  });
});
