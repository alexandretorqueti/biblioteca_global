import type { Breakpoint } from "@mui/material/styles"

export type ResponsiveValue<T> =
  | T
  | Partial<Record<Breakpoint, T>>

const isResponsiveObject = <T>(
  value: ResponsiveValue<T>,
): value is Partial<Record<Breakpoint, T>> =>
  typeof value === "object" && value !== null

export function mapResponsiveValue<T, R>(
  value: ResponsiveValue<T>,
  mapper: (item: T) => R,
): ResponsiveValue<R> {
  if (!isResponsiveObject(value)) {
    return mapper(value)
  }

  return Object.fromEntries(
    Object.entries(value).map(([breakpoint, item]) => [
      breakpoint,
      mapper(item as T),
    ]),
  ) as Partial<Record<Breakpoint, R>>
}

export function createGridTemplateColumns(
  columns: ResponsiveValue<number>,
  minColumnWidth?: number | string,
): ResponsiveValue<string> {
  if (minColumnWidth !== undefined) {
    const width =
      typeof minColumnWidth === "number"
        ? `${minColumnWidth}px`
        : minColumnWidth

    return `repeat(auto-fit, minmax(min(100%, ${width}), 1fr))`
  }

  return mapResponsiveValue(
    columns,
    (count) => `repeat(${Math.max(1, count)}, minmax(0, 1fr))`,
  )
}

export function createFlexBasis(
  columns: ResponsiveValue<number>,
): ResponsiveValue<string> {
  return mapResponsiveValue(columns, (count) => {
    const normalizedCount = Math.max(1, count)

    if (normalizedCount === 1) {
      return "100%"
    }

    return `calc((100% - ${normalizedCount - 1} * var(--layout-column-gap, 0px)) / ${normalizedCount})`
  })
}

export function createGridSpan(
  span: ResponsiveValue<number>,
): ResponsiveValue<string> {
  return mapResponsiveValue(
    span,
    (count) => `span ${Math.max(1, count)}`,
  )
}

/**
 * Colunas responsivas da JsonGrid (task-p1-1336).
 *
 * A largura necessária por coluna é ESTIMADA (rótulo + amostras de valores),
 * nunca medida no DOM — assim o cálculo é determinístico e testável. Dadas as
 * estimativas, `calcularColunasCompativeis` decide quais colunas cabem
 * inteiras no container: as da direita que não cabem são ocultadas, e o
 * acesso a elas segue garantido pelo affordance "+N colunas" do componente.
 */

/** Largura mínima (px) aceita para uma coluna da grid. */
export const LARGURA_MINIMA_COLUNA = 88
/** Largura máxima (px) aceita para uma coluna da grid. */
export const LARGURA_MAXIMA_COLUNA = 240

const LARGURA_POR_CARACTERE = 8
const LARGURA_HORIZONTAL_CELULA = 32
const CARACTERES_CONSIDERADOS = 40
const LARGURA_BOTAO_ORDENACAO = 24
const LARGURA_EXTRA_CHIP = 16

export interface EstimativaColunaParams {
  /** Rótulo de cabeçalho resolvido da coluna. */
  label: string
  /** Amostras de texto dos valores exibidos nas células. */
  amostras: string[]
  /** Cabeçalho renderiza botão de ordenação (TableSortLabel). */
  sortable?: boolean
  /** Coluna renderiza como Chip (type "badge"). */
  isBadge?: boolean
}

/** Estimativa conservadora de largura (px) de uma coluna, entre mínim e máximo. */
export function estimarLarguraColuna(
  params: EstimativaColunaParams,
): number {
  const maisLongo = [params.label, ...params.amostras].reduce(
    (maior, texto) => Math.max(maior, texto.length),
    0,
  )
  const extra =
    (params.sortable ? LARGURA_BOTAO_ORDENACAO : 0) +
    (params.isBadge ? LARGURA_EXTRA_CHIP : 0)
  const estimada =
    Math.min(maisLongo, CARACTERES_CONSIDERADOS) * LARGURA_POR_CARACTERE +
    LARGURA_HORIZONTAL_CELULA +
    extra

  return Math.min(
    Math.max(estimada, LARGURA_MINIMA_COLUNA),
    LARGURA_MAXIMA_COLUNA,
  )
}

export interface ColunasCompativeisParams {
  /** Colunas na ordem de exibição atual (esquerda → direita). */
  colunas: string[]
  /** Largura estimada (px) de cada coluna. */
  larguras: Record<string, number>
  /** Largura reservada (px) à coluna "Ações" (0 quando ausente). */
  larguraAcoes: number
  /**
   * Largura disponível medida no container; null/0/NaN = indisponível
   * (sem medição não se oculta nada — comportamento idêntico ao atual).
   */
  disponivel: number | null
  /** Mínimo de colunas garantidas visíveis mesmo sem espaço. Padrão: 1. */
  minVisiveis?: number
  /** Colunas excedentes fixadas visíveis temporariamente (affordance). */
  fixadas?: string[]
}

export interface ColunasCompativeisResultado {
  /** true quando houve falta real de espaço (false = status quo intocado). */
  constrained: boolean
  /** Colunas a renderizar, na ordem original (que cabem + fixadas). */
  visiveis: string[]
  /** Colunas que não cabem (lista do menu do affordance; fixadas permanecem). */
  naoCabem: string[]
  /** Larguras finais (px) por coluna visível — só relevante quando constrained. */
  largurasFinais: Record<string, number>
  /** Largura reservada à coluna "Ações" após o teto (50% do disponível). */
  larguraAcoes: number
}

/**
 * Calcula o prefixo de colunas (da esquerda) que cabe inteiro em `disponivel`.
 * Nada é perdido: o retorno traz `naoCabem` para o affordance reexibir sob
 * demanda. Sem medição disponível ou com folga, devolve todas as colunas.
 */
export function calcularColunasCompativeis(
  params: ColunasCompativeisParams,
): ColunasCompativeisResultado {
  const { colunas, larguras, disponivel, fixadas = [] } = params
  const larguraEfetiva = (coluna: string) =>
    larguras[coluna] ?? LARGURA_MINIMA_COLUNA
  const totalNecessario =
    colunas.reduce((total, coluna) => total + larguraEfetiva(coluna), 0) +
    params.larguraAcoes

  if (
    disponivel === null ||
    !Number.isFinite(disponivel) ||
    disponivel <= 0 ||
    totalNecessario <= disponivel
  ) {
    return {
      constrained: false,
      visiveis: colunas,
      naoCabem: [],
      largurasFinais: {},
      larguraAcoes: params.larguraAcoes,
    }
  }

  const larguraAcoesReservada = Math.min(
    params.larguraAcoes,
    Math.floor(disponivel * 0.5),
  )
  const espacoDados = disponivel - larguraAcoesReservada
  const minimoGarantido = Math.max(
    1,
    Math.min(params.minVisiveis ?? 1, colunas.length),
  )
  const fixadasSet = new Set(fixadas)

  const cabem: string[] = []
  let usado = 0
  for (const coluna of colunas) {
    const largura = larguraEfetiva(coluna)
    if (usado + largura <= espacoDados || cabem.length < minimoGarantido) {
      cabem.push(coluna)
      usado += largura
    } else {
      break
    }
  }

  const cabemSet = new Set(cabem)
  const visiveis = colunas.filter(
    (coluna) => cabemSet.has(coluna) || fixadasSet.has(coluna),
  )
  const naoCabem = colunas.filter((coluna) => !cabemSet.has(coluna))

  const somaVisiveis = visiveis.reduce(
    (total, coluna) => total + larguraEfetiva(coluna),
    0,
  )
  const larguraUniforme =
    visiveis.length > 0
      ? Math.max(64, Math.floor(espacoDados / visiveis.length))
      : espacoDados

  const largurasFinais: Record<string, number> = {}
  for (const coluna of visiveis) {
    const largura = larguraEfetiva(coluna)
    largurasFinais[coluna] =
      somaVisiveis > espacoDados && !fixadasSet.has(coluna)
        ? Math.min(largura, larguraUniforme)
        : largura
  }

  return {
    constrained: true,
    visiveis,
    naoCabem,
    largurasFinais,
    larguraAcoes: larguraAcoesReservada,
  }
}
