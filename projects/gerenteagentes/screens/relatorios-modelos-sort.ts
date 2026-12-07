/**
 * Comparadores de ordenação client-side da tela Médias de Modelos
 * (RelatoriosModelosScreen — tarefa 1220, subtarefa 2, 2026-12-07).
 *
 * A ordenação é aplicada sobre os itens já recebidos da API
 * (`GET /gerenteagentes/relatorios/medias-modelos`, contrato `{ itens: [...] }`);
 * o contrato e a requisição não mudam. Colunas:
 * - `modelo`: string, `localeCompare`;
 * - `totalSubtarefas`, `media`, `maiorDesvio`: numéricas;
 * - `temOutlier`: boolean equivalente a `maiorDesvio > 0` (não-outliers têm
 *   `maiorDesvio = 0` por construção em `calcularEstatisticasModelo`), portanto
 *   ordenar pelo valor numérico de `maiorDesvio` satisfaz o requisito e mantém
 *   a ordem estável entre empates.
 */

/** Item do relatório conforme o contrato da API. */
export type ItemRelatorio = {
  modelo: string
  totalSubtarefas: number
  media: number
  temOutlier: boolean
  maiorDesvio: number
}

/** Chave da coluna ordenável (cabeçalhos clicáveis da tabela). */
export type ColunaOrdenavel = keyof ItemRelatorio

/** Direção da ordenação. */
export type DirecaoOrdenacao = "asc" | "desc"

/**
 * Comparação ascendente de dois itens por coluna. `desc` é aplicado como
 * inversão de sinal em `ordenarItensMediasModelos` (mantém o sort estável).
 */
export function compararItensMediasModelos(
  a: ItemRelatorio,
  b: ItemRelatorio,
  coluna: ColunaOrdenavel,
): number {
  switch (coluna) {
    case "modelo":
      return a.modelo.localeCompare(b.modelo)
    case "totalSubtarefas":
      return a.totalSubtarefas - b.totalSubtarefas
    case "media":
      return a.media - b.media
    case "temOutlier":
    case "maiorDesvio":
      return a.maiorDesvio - b.maiorDesvio
    default: {
      // Exaustividade: coluna nova sem comparador explícito falha no build.
      const _exhaustivo: never = coluna
      return _exhaustivo
    }
  }
}

/**
 * Retorna uma cópia ordenada de `itens` (não muta o array recebido) pela
 * coluna/direção informadas.
 */
export function ordenarItensMediasModelos(
  itens: ItemRelatorio[],
  coluna: ColunaOrdenavel,
  direcao: DirecaoOrdenacao,
): ItemRelatorio[] {
  const sinal = direcao === "desc" ? -1 : 1
  return [...itens].sort((a, b) => sinal * compararItensMediasModelos(a, b, coluna))
}
