/**
 * Calibração por modelo (V8, Tarefa 11 — docs/REVISAO-ANALISTA-SUBTAREFAS.md §4).
 *
 * Responde: *"quando o modelo X disse 90%+, quantas vezes tinha razão?"*.
 * A consulta agrega `motor_subtask_reviews` (V2 citações + V5 confiança
 * declarada + V7 outcome pós-merge) por modelo e faixa de dezena de
 * confiança. v1 apenas expõe os números — política automática (reordenar
 * cadeia ANALYST por precisão medida) é fora de escopo (§9 do desenho).
 *
 * Segue o padrão de `api/relatorios-medias-modelos.ts`: módulo puro, sem
 * imports do NestJS, exportando a SQL canônica, os tipos e a transformação
 * para permitir teste unitário com fixture (critério da subtarefa).
 * A leitura da tabela é feita pelo chamador (service/endpoint da subtarefa
 * seguinte); aqui só SQL-travada + normalização + formatação.
 */

import { normalizeModelNameOr } from './model-name-normalizer'

/**
 * Query canônica do §4 (V8). Qualquer mudança aqui DEVE ser precedida de
 * mudança no doc — o teste `api/__tests__/calibracao-modelos.spec.ts` trava
 * a paridade com a query canônica normalizada.
 */
export const CALIBRACAO_V8_SQL = `SELECT model,
       FLOOR(confidence/10)*10 AS faixa,
       COUNT(*) AS total,
       SUM(outcome='survived')/COUNT(*) AS taxa_sobrevivencia,
       SUM(citations_valid)/SUM(citations_total) AS taxa_citacoes_validas
  FROM motor_subtask_reviews
 WHERE outcome IS NOT NULL
 GROUP BY model, faixa ORDER BY model, faixa;`

/** Linha crua retornada pelo MySQL para `CALIBRACAO_V8_SQL`. */
export type CalibracaoRow = {
  /** NULL quando a revisão não registrou modelo (agrupado como 'desconhecido'). */
  model?: string | null
  /** `FLOOR(confidence/10)*10`; NULL quando confidence não foi declarada. */
  faixa?: number | string | null
  /** COUNT(*) — o driver pode devolver number ou string. */
  total?: number | string | null
  /** 0–1; decimal do MySQL pode vir como string. */
  taxa_sobrevivencia?: number | string | null
  /** 0–1; NULL quando `SUM(citations_total) = 0` (divisão por zero no SQL). */
  taxa_citacoes_validas?: number | string | null
}

/** Item calibrado para exibição no painel. */
export type CalibracaoItem = {
  /** Nome do modelo normalizado (`normalizeModelNameOr`; fallback 'desconhecido'). */
  modelo: string
  /** Dezena inicial da faixa (ex.: 90); NULL quando confidence era NULL. */
  faixa: number | null
  /** Rótulo exibível: '90–100'; '—' quando `faixa` é NULL. */
  faixaLabel: string
  /** Quantidade de reviews do grupo. */
  total: number
  /** Fração das reviews em que o veredito sobreviveu pós-merge (0–1); null se ausente. */
  taxaSobrevivencia: number | null
  /** Fração de citações válidas do grupo (0–1); null quando não houve citação (SUM=0). */
  taxaCitacoesValidas: number | null
}

/** Fallback exibido quando o modelo não é identificável. */
export const MODELO_FALLBACK_CALIBRACAO = 'desconhecido'

/** Rótulo da faixa quando `confidence` é NULL (grupo sem dezena). */
export const FAIXA_LABEL_VAZIA = '—'

/** Converte valor do driver (number/string/null) em número finito ou null. */
function paraNumero(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null
  const n = Number(valor)
  return Number.isFinite(n) ? n : null
}

/** Formata a dezena como rótulo de faixa: 90 → '90–100'; ≥100 → '100'; null → '—'. */
export function formatarFaixaLabel(faixa: number | null): string {
  if (faixa === null) return FAIXA_LABEL_VAZIA
  // confidence é 0–100; FLOOR(100/10)*10 = 100 forma o grupo degenerado '100'.
  if (faixa >= 100) return String(faixa)
  return `${faixa}–${faixa + 10}`
}

/**
 * Normaliza as linhas agregadas do SQL para exibição:
 *  - `model` NULL (ou não-string) → `MODELO_FALLBACK_CALIBRACAO`;
 *  - nomes de modelo passam por `normalizeModelNameOr` (paridade com o mapa
 *    de agentes: variantes de quantização caem no mesmo modelo físico);
 *  - taxas viram número 0–1 preservando NULL (faixa com `SUM(citations_total)=0`
 *    → `taxaCitacoesValidas` null);
 *  - `faixa` NULL (confidence ausente) → `faixaLabel` '—'.
 * A ordem das linhas é preservada (o SQL já ordena por model, faixa).
 */
export function montarItensCalibracao(rows: readonly CalibracaoRow[]): CalibracaoItem[] {
  return rows.map((row) => {
    const faixa = paraNumero(row.faixa ?? null)
    return {
      modelo: normalizeModelNameOr(row.model ?? null, MODELO_FALLBACK_CALIBRACAO),
      faixa,
      faixaLabel: formatarFaixaLabel(faixa),
      total: paraNumero(row.total ?? null) ?? 0,
      taxaSobrevivencia: paraNumero(row.taxa_sobrevivencia ?? null),
      taxaCitacoesValidas: paraNumero(row.taxa_citacoes_validas ?? null),
    }
  })
}

/** Formata fração 0–1 como percentagem inteira ('70%'); null/inválido → '—'. */
export function formatarPercent(valor: number | null | undefined): string {
  if (valor === null || valor === undefined || !Number.isFinite(valor)) {
    return FAIXA_LABEL_VAZIA
  }
  return `${Math.round(valor * 100)}%`
}
