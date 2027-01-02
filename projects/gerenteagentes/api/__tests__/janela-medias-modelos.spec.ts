// @vitest-environment node
/** Teste do módulo PURO da janela temporal de `listarMediasModelos` (task-p2-1528). */
import { describe, expect, it } from 'vitest';

import {
  montarSqlJanelaMediasModelos,
  type MediasModelosJanela,
} from '../calculadora-janela-medias-modelos';

const normalizar = (valor: string) => valor.replace(/\s+/g, ' ').trim();

describe('montarSqlJanelaMediasModelos', () => {
  it('de+ate aplicados ao SQL com bordas inclusivas (00:00:00 e 23:59:59)', () => {
    const sql = montarSqlJanelaMediasModelos({ de: '2026-12-01', ate: '2026-12-31' });
    expect(normalizar(sql)).toMatch(/COALESCE\(st\.finalizada_em, s\.closed_at\) >= '2026-12-01 00:00:00'/);
    expect(normalizar(sql)).toMatch(/COALESCE\(st\.finalizada_em, s\.closed_at\) <= '2026-12-31 23:59:59'/);
    // Sem a janela default quando há filtro explícito.
    expect(sql).not.toMatch(/DATE_SUB/i);
  });

  it('apenas de mantém a borda superior ausente e não usa DATE_SUB', () => {
    const sql = montarSqlJanelaMediasModelos({ de: '2026-11-15', ate: null });
    expect(normalizar(sql)).toMatch(/>= '2026-11-15 00:00:00'/);
    expect(sql).not.toMatch(/<= '/);
    expect(sql).not.toMatch(/DATE_SUB/i);
  });

  it('apenas ate mantém a borda inferior ausente e não usa DATE_SUB', () => {
    const sql = montarSqlJanelaMediasModelos({ de: null, ate: '2026-12-31' });
    expect(normalizar(sql)).toMatch(/<= '2026-12-31 23:59:59'/);
    expect(sql).not.toMatch(/>= '/);
    expect(sql).not.toMatch(/DATE_SUB/i);
  });

  it('ausência de parâmetros mantém a janela retrocompatível de 2 meses via NOW()', () => {
    const sql = montarSqlJanelaMediasModelos({ de: null, ate: null });
    expect(normalizar(sql)).toMatch(/>= DATE_SUB\(NOW\(\), INTERVAL 2 MONTH\)/i);
    // Invariantes estruturais preservadas em todos os modos.
    expect(normalizar(sql)).toMatch(/FROM subtarefas st JOIN motor_agent_sessions s ON s\.subtarefa_id = st\.id AND s\.purpose = 'development'/i);
    expect(normalizar(sql)).toMatch(/WHERE st\.status = 'verified'/i);
    expect(normalizar(sql)).toMatch(/ORDER BY s\.subtarefa_id, s\.closed_at DESC, s\.id DESC/i);
  });

  it('data malformada rejeitada pela guarda (defesa em profundidade na borda da SQL)', () => {
    expect(() => montarSqlJanelaMediasModelos({ de: '15-12-2026', ate: null })).toThrow();
    expect(() => montarSqlJanelaMediasModelos({ de: null, ate: "'; DROP TABLE--" })).toThrow();
  });

  it('preserva as demais invariantes do relatório em qualquer modo', () => {
    for (const janela of [
      { de: null, ate: null },
      { de: '2026-12-01', ate: '2026-12-31' },
      { de: '2026-01-01', ate: null },
      { de: null, ate: '2027-01-31' },
    ]) {
      const sql = normalizar(montarSqlJanelaMediasModelos(janela));
      expect(sql).toMatch(/s\.model AS modelo/i);
      expect(sql).not.toMatch(/\bs\.modelo\b/i); // alias é só no objeto JS; coluna física é s.model (regressão tarefa 1182)
      expect(sql).toMatch(/COALESCE\(st\.duracao_segundos/i); // fallback secundário preservado
      expect(sql).not.toMatch(/baseline_fix/i); // recorte de sessões inalterado
    }
  });
});

describe('montarSqlJanelaMediasModelos — equivalência de filtros ausentes', () => {
  const sqlDefault = montarSqlJanelaMediasModelos({});

  it('{ de/ate ausentes (vazio ou null) equivalem à janela default retrocompatível', () => {
    expect(montarSqlJanelaMediasModelos({ de: null, ate: null })).toBe(sqlDefault);
    expect(montarSqlJanelaMediasModelos({})).toBe(sqlDefault);
    // Robustez defensiva na borda da SQL: chamada sem objeto cai no default,
    // nunca em undefined crashado.
    expect(montarSqlJanelaMediasModelos(undefined as unknown as MediasModelosJanela)).toBe(sqlDefault);
  });

  it('string vazia trata como filtro ausente (defensivo contra query param vazio)', () => {
    expect(montarSqlJanelaMediasModelos({ de: '', ate: '' })).toBe(sqlDefault);
    expect(montarSqlJanelaMediasModelos({ de: '2026-12-01', ate: '' })).toContain(">= '2026-12-01 00:00:00'");
    expect(montarSqlJanelaMediasModelos({ de: '', ate: '2026-12-31' })).toContain("<= '2026-12-31 23:59:59'");
  });
});
