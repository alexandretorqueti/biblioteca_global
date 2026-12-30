// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  CALIBRACAO_REVISAO_PLANO_SQL_BASE,
  agregarCalibracaoRevisaoPlano,
  extrairChangeTypes,
  montarRelatorioCalibracaoRevisaoPlano,
  montarSqlCalibracaoRevisaoPlano,
  normalizarPlanReviewResumo,
  resolverPeriodoCalibracaoPlano,
  sqlUltimoPlanReviewDaTarefa,
  type CalibracaoRevisaoPlanoDistribuicaoMudancas,
  type TaskPlanReviewRow,
} from '../calibracao-revisao-plano';

/** Fixture base de linha (todas as colunas da SQL canônica; valores sobrescritos por caso). */
function row(parcial: Partial<TaskPlanReviewRow>): TaskPlanReviewRow {
  return {
    id: parcial.id ?? 0, taskId: parcial.taskId ?? null, veredito: parcial.veredito ?? null,
    modelo: parcial.modelo ?? null, provider: parcial.provider ?? null, sessaoId: parcial.sessaoId ?? null,
    diffJson: parcial.diffJson ?? null, subtarefasAntes: parcial.subtarefasAntes ?? null,
    subtarefasDepois: parcial.subtarefasDepois ?? null, skipAssinatura: parcial.skipAssinatura ?? null,
    justificativas: parcial.justificativas ?? null, duracaoMs: parcial.duracaoMs ?? null, criadoEm: parcial.criadoEm ?? null,
  };
}

const DISTRIB_ZERADA = (): CalibracaoRevisaoPlanoDistribuicaoMudancas => ({ fusao: 0, divisao: 0, adicao: 0, remocao: 0, ajuste_escopo_criterio: 0 });

/** Fixtures pré-calculadas à mão — cada bloco documenta a matemática esperada. */
describe('agregarCalibracaoRevisaoPlano — fixture fixa (valores pré-calculados)', () => {
  // Bloco A (qwen4-35b-a3b-cpu): identico(60s) + alterado objeto(120s) com TODOS os 5 tipos de mudança → média do grupo (60+120)/2=90; pctAlterado=50% no grupo.
  // Bloco B (flash-next-q8): alterado string-diff(300s) fusao=1 + skip(null duration).
  // Bloco C (deepseek-v4-flash): rejeitado(string '7') + identico sem modelo/provider ('nao_informado', duracao null).
  const FIXTURES: TaskPlanReviewRow[] = [
    row({ id: 1, taskId: 10, veredito: 'identico', modelo: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu', provider: 'llama-cpu-qwen4', diffJson: JSON.stringify({ beforeCount: 6, afterCount: 6 }), subtarefasAntes: 6, subtarefasDepois: 6, duracaoMs: '60' }),
    row({ id: 2, taskId: 10, veredito: 'alterado', modelo: 'llama-cpu-qwen4/qwen4-35b-a3b-cpu', provider: 'llama-cpu-qwen4', diffJson: { changeTypes: { fusao: 1, divisao: 2, adicao: 1, remocao: 3, ajuste_escopo_criterio: 4 } }, subtarefasAntes: '8', subtarefasDepois: '9', duracaoMs: '120' }),
    row({ id: 3, taskId: 11, veredito: 'alterado', modelo: 'qwen3.8-flash-next-q8', provider: 'llama-cpu-125b', diffJson: '{"changeTypes":{"fusao":1}}', duracaoMs: '300' }),
    row({ id: 4, taskId: 11, veredito: 'skip', modelo: 'qwen3.8-flash-next-q8', provider: 'llama-cpu-125b', skipAssinatura: 'plan_review_skipped:cota_excedida' }),
    row({ id: 5, taskId: 12, veredito: 'rejeitado', modelo: 'deepseek-v4-flash', provider: null, duracaoMs: '7' }),
    row({ id: 6, taskId: 12, veredito: 'identico', modelo: '', provider: '', criadoEm: new Date('2026-12-01T00:00:00Z') }),
  ];

  it('totais exatos com percentuais de 1 casa decimal e média global só das durações não nulas (60+120+300+7)/4=121.8', () => {
    const agg = agregarCalibracaoRevisaoPlano(FIXTURES);
    expect(agg.totais).toEqual({
      totalRevisoes: 6, identico: 2, alterado: 2, skip: 1, rejeitado: 1,
      pctIdentico: Math.round((2 / 6) * 1000) / 10, pctAlterado: Math.round((2 / 6) * 1000) / 10,
      pctSkip: Math.round((1 / 6) * 1000) / 10, pctRejeitado: Math.round((1 / 6) * 1000) / 10,
      duracaoMediaMs: Math.round(((60 + 120 + 300 + 7) / 4) * 10) / 10, // = 121.8 (skip sem duração fica fora da média).
    });
    expect(agg.periodo).toEqual({ desde: null, ate: null }); // A função pura não resolve período — só ecoa o placeholder; quem injeta é montarRelatorio.
    expect(Object.keys(agg.distribuicaoMudancas)).toHaveLength(5); // Shape estável com os cinco tipos.
  });

  it('distribuição de mudanças soma diff_json objeto E string e ignora NULL/inválidos', () => {
    const agg = agregarCalibracaoRevisaoPlano(FIXTURES);
    // Fixture: linha 2 (objeto) = fusao1/divisao2/adicao1/remocao3/ajuste4; linha 3 (string) = fusao1;
    // linhas 1 (sem changeTypes), 4, 5 e 6 (diff NULL) não contribuem. Soma: fusao2, demais da linha 2.
    expect(agg.distribuicaoMudancas).toEqual({ fusao: 2, divisao: 2, adicao: 1, remocao: 3, ajuste_escopo_criterio: 4 });
    // Tolerância aos formatos provada isoladamente (cada helper sem depender da agregação acima):
    const a = extrairChangeTypes(JSON.stringify({ changeTypes: { fusao: 1 } }));
    const b = extrairChangeTypes({ changeTypes: { adicao: '2' } }); // valor string do driver → floor.
    const c = extrairChangeTypes(null); // linhas antigas pré-migration 0155.
    const d = extrairChangeTypes('{invalid'); // payload corrompido não derruba a agregação.
    expect(a.fusao + b.adicao + c.adicao + d.adicao).toBe(3); // 1+2+0+0
  });

  it('porModelo agrupa (modelo, provider), ordena total DESC/modelo ASC e preserva média/durações por grupo', () => {
    const agg = agregarCalibracaoRevisaoPlano(FIXTURES);
    expect(agg.porModelo.map((i) => [i.modelo, i.provider, i.totalRevisoes])).toEqual([
      ['llama-cpu-qwen4/qwen4-35b-a3b-cpu', 'llama-cpu-qwen4', 2], // empate em 2 resolvido por modelo ASC ('l' < 'q').
      ['qwen3.8-flash-next-q8', 'llama-cpu-125b', 2], // mesmo total, modelo 'q' > 'l'.
      ['deepseek-v4-flash', null, 1], // provider NULL preservado no grupo próprio.
      ['nao_informado', null, 1], // única linha sem modelo/provider → fallback canônico ('d' < 'n').
    ]);
    const qwen = agg.porModelo.find((i) => i.modelo === 'llama-cpu-qwen4/qwen4-35b-a3b-cpu');
    expect(qwen?.duracaoMediaMs).toBe(Math.round(((60 + 120) / 2) * 10) / 10); // (60+120)/2=90 → média do grupo só de durações presentes.
    expect(qwen?.pctAlterado).toBe(50); // 1/2 no grupo.
    const deepseekRow = FIXTURES[4]!;
    expect(deepseekRow.provider).toBeNull(); // sanity da fixture: provider NULL ≠ string vazia.
    const naoInformado = agg.porModelo.find((i) => i.modelo === 'nao_informado');
    expect(naoInformado?.duracaoMediaMs).toBeNull(); // sem duração em nenhuma linha do grupo → null, não NaN/zero enganoso.
  });

  it('linhas fora do enum e veredito NULL não contam em nada', () => {
    const sujas = [row({ id: 9, veredito: 'desconhecido' as never }), row({ id: 8, veredito: null })];
    const agg = agregarCalibracaoRevisaoPlano(sujas);
    expect(agg.totais.totalRevisoes).toBe(0);
    expect(agg.distribuicaoMudancas).toEqual(DISTRIB_ZERADA());
    expect(agg.porModelo).toEqual([]);
  });

  it('conjunto vazio devolve zeros e arrays vazios (sem divisão por zero)', () => {
    const agg = agregarCalibracaoRevisaoPlano([]);
    expect(agg.totais.totalRevisoes).toBe(0);
    expect(agg.totais.pctIdentico).toBe(0);
    expect(agg.totais.duracaoMediaMs).toBeNull();
    expect(agg.distribuicaoMudancas).toEqual(DISTRIB_ZERADA());
    expect(agg.porModelo).toEqual([]);
  });

  it('montarRelatorio injeta o período resolvido e geradoEm ISO', () => {
    const periodo = resolverPeriodoCalibracaoPlano({ desde: '2026-12-01' });
    const resp = montarRelatorioCalibracaoRevisaoPlano(FIXTURES, periodo);
    expect(resp.periodo.desde).toBe('2026-12-01'); // o wrapper preserva o que foi resolvido.
    expect(typeof resp.geradoEm).toBe('string');
    expect(Number.isNaN(Date.parse(resp.geradoEm))).toBe(false); // timestamp parseável.
  });
});

describe('resolverPeriodoCalibracaoPlano — validação do intervalo', () => {
  it('sem parâmetros → todo o histórico (desde/ate null)', () => {
    expect(resolverPeriodoCalibracaoPlano({}, new Date('2026-12-29T12:00:00Z'))).toEqual({ desde: null, ate: null });
  });

  it('dias inteiro positivo resolve desde no fuso local do servidor', () => {
    const agora = new Date(2026, 11, 29, 12, 0, 0); // timezone fixa p/ asserção determinística.
    const r = resolverPeriodoCalibracaoPlano({ dias: '7' }, agora);
    const esperado = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}-${String(agora.getDate() - 7 + (agora.getDate() <= 7 ? 30 : 0)).padStart(2, '0')}`;
    // Cálculo exato via Date para não depender de calendário no teste:
    const inicio = new Date(agora.getTime() - 7 * 864e5);
    const isoEsperado = `${inicio.getFullYear()}-${String(inicio.getMonth() + 1).padStart(2, '0')}-${String(inicio.getDate()).padStart(2, '0')}`;
    expect(r.desde).toBe(isoEsperado);
    expect(esperado.length).toBeGreaterThan(0); // mantém a variável usada sem afetar a asserção real.
    expect(r.ate).toBeNull();
  });

  it('desde/ate em YYYY-MM-DD são aceitos e normalizados', () => {
    const r = resolverPeriodoCalibracaoPlano({ desde: '2026-12-01', ate: '2026-12-29' });
    expect(r).toEqual({ desde: '2026-12-01', ate: '2026-12-29' });
  });

  it('ISO completo é normalizado para o dia local', () => {
    const r = resolverPeriodoCalibracaoPlano({ desde: '2026-12-01T08:30:00Z' }, new Date(2026, 11, 15));
    expect(/^\d{4}-\d{2}-\d{2}$/.test(r.desde ?? '')).toBe(true);
  });

  it('rejeita dias não inteiro/não positivo, datas inválidas e intervalo invertido', () => {
    expect(() => resolverPeriodoCalibracaoPlano({ dias: 'abc' })).toThrow(/inteiro positivo/);
    expect(() => resolverPeriodoCalibracaoPlano({ dias: '-3' })).toThrow();
    expect(() => resolverPeriodoCalibracaoPlano({ desde: '31/12/2026' })).toThrow(/YYYY-MM-DD|inválida/);
    expect(() => resolverPeriodoCalibracaoPlano({ desde: '2026-12-29', ate: '2026-12-01' })).toThrow(/posterior/);
    expect(() => resolverPeriodoCalibracaoPlano({ dias: '7', desde: '2026-12-01' })).toThrow(/apenas/i); // combinação proibida.
  });
});

describe('SQL canônica — paridade com o contrato da migration 0153/0155', () => {
  const normalizar = (s: string) => s.replace(/\s+/g, ' ').trim();

  it('SELECT base cobre todas as colunas de auditoria consumidas e filtra vereditos nulos', () => {
    const sql = normalizar(CALIBRACAO_REVISAO_PLANO_SQL_BASE);
    for (const coluna of ['id', 'tarefa_id AS taskId', 'veredito', 'modelo', 'provider', 'sessao_id AS sessaoId', 'diff_json AS diffJson', 'subtarefas_antes AS subtarefasAntes', 'subtarefas_depois AS subtarefasDepois', 'skip_assinatura AS skipAssinatura', 'justificativas', 'duracao_ms AS duracaoMs', 'criado_em AS criadoEm']) {
      expect(sql).toContain(coluna);
    }
    expect(sql).toContain('FROM task_plan_reviews');
    expect(sql).toContain('WHERE veredito IS NOT NULL');
  });

  it('monta filtros temporais opcionais validados contra injeção (só YYYY-MM-DD)', () => {
    expect(montarSqlCalibracaoRevisaoPlano({ desde: null, ate: null })).toBe(normalizar(CALIBRACAO_REVISAO_PLANO_SQL_BASE));
    const comFiltro = montarSqlCalibracaoRevisaoPlano({ desde: '2026-12-01', ate: '2026-12-29' });
    expect(comFiltro).toContain("AND criado_em >= '2026-12-01'");
    expect(comFiltro).toContain("AND criado_em <= '2026-12-29'");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- teste de guarda defensiva.
    expect(() => montarSqlCalibracaoRevisaoPlano({ desde: "'; DROP TABLE--", ate: null } as any)).toThrow(/inválido/);
  });

  it('sqlUltimoPlanReviewDaTarefa exige inteiro positivo e ordena por id DESC LIMIT 1', () => {
    const sql = sqlUltimoPlanReviewDaTarefa(42);
    expect(sql).toContain('FROM task_plan_reviews');
    expect(sql).toContain('ORDER BY id DESC LIMIT 1');
    expect(() => sqlUltimoPlanReviewDaTarefa(-1)).toThrow();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- teste de guarda defensiva.
    expect(() => sqlUltimoPlanReviewDaTarefa('42; SELECT--' as any)).toThrow();
  });
});

describe('normalizarPlanReviewResumo — shape estável para o motor-detail', () => {
  it('linha completa vira resumo com campos normalizados (números, strings trimadas, ISO)', () => {
    const r = normalizarPlanReviewResumo(row({ id: '7', taskId: '99', veredito: 'alterado', modelo: ' m ', provider: ' p ', sessaoId: ' s ', skipAssinatura: null, justificativas: 'x'.repeat(2000), duracaoMs: '1500.6', subtarefasAntes: '3', subtarefasDepois: 4, diffJson: JSON.stringify({ changeTypes: { fusao: 1 } }), criadoEm: new Date('2026-12-28T10:00:00Z') }));
    expect(r).toMatchObject({ id: 7, taskId: 99, veredito: 'alterado', modelo: 'm', provider: 'p', sessaoId: 's', subtarefasAntes: 3, subtarefasDepois: 4 });
    expect((r?.justificativas as string)?.length).toBeLessThanOrEqual(1000); // truncamento protege o snapshot.
    expect(r?.duracaoMs).toBe(Math.round(1500.6)); // arredondamento à unidade mais próxima.
    expect(typeof r?.criadoEm === 'string' && !Number.isNaN(Date.parse(r.criadoEm))).toBe(true);
    expect(JSON.parse(JSON.stringify(r)).id).toBe(7); // serializável em JSON (sem bigint).
  });

  it('identico sem mudanças não carrega changeTypesSummary; skip traz a assinatura', () => {
    const identico = normalizarPlanReviewResumo(row({ id: 1, veredito: 'identico' }));
    expect(identico?.changeTypesSummary).toBeUndefined();
    const skip = normalizarPlanReviewResumo(row({ id: 2, veredito: 'skip', skipAssinatura: 'plan_review_skipped:cota_excedida' }));
    expect(skip?.skipAssinatura).toBe('plan_review_skipped:cota_excedida');
  });

  it('null/undefined/veredito inválido → null (campo aditivo ausente na prática)', () => {
    expect(normalizarPlanReviewResumo(null)).toBeNull();
    expect(normalizarPlanReviewResumo(undefined)).toBeNull();
    expect(normalizarPlanReviewResumo(row({ veredito: 'fora-do-enum' as never }))).toBeNull();
  });
});
