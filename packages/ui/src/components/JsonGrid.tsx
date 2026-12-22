import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  IconButton,
  InputAdornment,
  Menu,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  TableSortLabel,
  TextField,
  Tooltip,
  Typography,
  useMediaQuery,
} from "@mui/material"
import { useTheme } from "@mui/material/styles"
import {
  DeleteRounded,
  EditRounded,
  MoreHorizRounded,
  SearchRounded,
  ArrowForwardRounded,
  OpenInNewRounded,
  ViewColumnRounded,
} from "@mui/icons-material"
import FieldGridData, {
  type GridDateFormat,
} from "./fields/FieldGridData"
import FieldGridText from "./fields/FieldGridText"
import FieldGridMoney from "./fields/FieldGridMoney"
import type { GeradorSistemaChildRoute } from "../gerador-screens"
import { avaliarDisabledWhen } from "../utils/disabledWhen"
import {
  calcularColunasCompativeis,
  estimarLarguraColuna,
} from "../utils/layout"
import type { CustomAction, EntityRecord } from "../types"

type JsonValue = string | number | boolean | null | object | undefined
type SortDirection = "asc" | "desc"

export type JsonRecord = Record<string, JsonValue>

/** Cores de Chip aceitas pelo MUI (config de cor inválida cai em "default"). */
const CORES_CHIP = new Set([
  "default",
  "primary",
  "secondary",
  "error",
  "info",
  "success",
  "warning",
])

/**
 * Ações exibidas na célula final da coluna "Ações" — normalizadas para os
 * dois modos de renderização (botões rotulados em viewport larga; botões
 * compactos quadrados + Menu overflow em viewport estreita), task-p1-1336 st-2.
 */
type ItemAcaoCelula =
  | {
      kind: "childRoute"
      id: string
      label: string
      route: GeradorSistemaChildRoute
    }
  | {
      kind: "rowAction"
      id: string
      label: string
      action: CustomAction
    }
  | { kind: "edit"; id: string; label: string }
  | { kind: "delete"; id: string; label: string }

/**
 * Link de ação de um badge (subtask 1774): ao clicar, dispara `bg:navigate`
 * com o tarefaId resolvido por `idFrom` na linha — mesmo contrato de
 * NotificacoesSino.tsx e MonitorSolucoesScreen.tsx (consumido pelo shell
 * GeradorSistema e pela tela de destino).
 */
export interface JsonGridColumnLinkConfig {
  label?: string
  path: string
  /** Caminho pontuado na linha (ex.: "setupEvidence.blocked.tarefaId"). */
  idFrom: string
}

export interface JsonGridColumnConfig {
  type?: "text" | "date" | "boolean" | "json" | "money" | "badge"
  label?: string
  dateFormat?: GridDateFormat
  hidden?: boolean
  sortable?: boolean
  searchable?: boolean
  currency?: string
  currencyLocale?: string
  minimumFractionDigits?: number
  maximumFractionDigits?: number
  /** type "badge": cor do Chip por valor da célula (fallback "default"). */
  colors?: Record<string, string>
  /** type "badge": coluna cujo valor (não vazio) vira tooltip do Chip. */
  tooltipFrom?: string
  /** type "badge": ícone de ação exibido quando `idFrom` resolve na linha. */
  link?: JsonGridColumnLinkConfig
}

interface JsonGridProps<T extends JsonRecord = JsonRecord> {
  data: T[]
  title?: string
  emptyMessage?: string
  loading?: boolean
  hiddenColumns?: string[]
  columnLabels?: Record<string, string>
  columns?: Record<string, JsonGridColumnConfig>
  getRowId?: (row: T, index: number) => string | number
  onEdit?: (row: T) => void
  onDelete?: (row: T) => void
  searchable?: boolean
  sortable?: boolean
  pagination?: boolean
  initialPageSize?: number
  pageSizeOptions?: number[]
  /**
   * Exibe colunas de dados JSON (objetos/arrays)?
   * Padrão: false — colunas JSON ficam ocultas da grid (decisão do
   * Alexandre 2026-08-15; antes eram renderizadas como JSON.stringify).
   */
  showJsonColumns?: boolean
  /** Torna as linhas clicáveis para master-detail. */
  clickable?: boolean
  /** Callback chamado ao clicar numa linha (apenas quando clickable=true). */
  onRowClick?: (row: T) => void
  /** Rotas filhas com contexto (navegação hierárquica). */
  childRoutes?: GeradorSistemaChildRoute[]
  /** Callback quando usuário clica em botão de rota filha. */
  onChildRouteClick?: (route: GeradorSistemaChildRoute, parentRow: T) => void
  /** Ações por linha (botões em cada registro da grid). */
  rowActions?: CustomAction[]
  /** Callback quando usuário clica em botão de ação por linha. */
  onRowAction?: (action: CustomAction, row: EntityRecord) => void
  /** ID da ação em execução (para desabilitar botões). */
  executandoAcao?: string | null
  /** Feedback por ação, chave `${rowId}_${actionId}` (success/error). */
  acaoFeedback?: Record<string, { type: "success" | "error"; message: string }>
  /**
   * Mínimo de colunas garantidas visíveis quando falta largura ao container
   * (colunas responsivas — task-p1-1336). Padrão: 1. Sem medição de largura
   * disponível (ex.: ambientes sem ResizeObserver) nada é ocultado.
   */
  minVisibleColumns?: number
}

/**
 * Limite de itens visíveis na célula de ações do modo compacto (task-p1-1336
 * st-2): quando há MAIS ações do que isto, as excedentes são agrupadas num
 * único Menu overflow "Mais ações" — sem isso a célula estouraria a largura
 * reservada e a tabela voltaria a ter rolagem horizontal. O padrão do escopo
 * conta childRoutes + rowActions; aqui o corte incide sobre todos os itens da
 * célula (childRoutes → rowActions → Editar → Excluir), preservando os dois
 * primeiros como quadrados e mandando o resto para o menu.
 */
export const LIMITE_ACOES_COMPACTAS = 2

const formatHeader = (key: string) =>
  key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (letter) => letter.toUpperCase())

const comparableValue = (value: JsonValue): string | number => {
  if (typeof value === "number") {
    return value
  }

  if (typeof value === "boolean") {
    return value ? 1 : 0
  }

  if (value === null || value === undefined) {
    return ""
  }

  if (typeof value === "object") {
    return JSON.stringify(value)
  }

  return String(value).toLocaleLowerCase()
}

const searchableValue = (value: JsonValue): string => {
  if (value === null || value === undefined) {
    return ""
  }

  if (typeof value === "object") {
    return JSON.stringify(value)
  }

  return String(value)
}

/** Resolve caminho pontuado (ex.: "a.b.c") sobre o objeto da linha. */
const resolverCaminhoLinha = (row: JsonRecord, caminho: string): JsonValue => {
  let atual: unknown = row
  for (const parte of caminho.split(".")) {
    if (atual === null || typeof atual !== "object") {
      return undefined
    }
    atual = (atual as Record<string, unknown>)[parte]
  }
  if (
    typeof atual === "string" ||
    typeof atual === "number" ||
    typeof atual === "boolean" ||
    atual === null ||
    atual === undefined
  ) {
    return atual
  }
  return atual as JsonValue
}

/**
 * Badge de status (subtask 1774): Chip colorido por valor + tooltip com o
 * motivo (outra coluna da linha) + ícone de navegação quando o link resolve
 * um identificador. Sem `type: "badge"` na config nada aqui é alcançado.
 */
const renderBadge = (
  value: JsonValue,
  config: JsonGridColumnConfig,
  row: JsonRecord,
) => {
  if (value === null || value === undefined || value === "") {
    return null
  }

  const corConfigurada = config.colors?.[String(value)] ?? "default"
  const chip = (
    <Chip
      label={String(value)}
      size="small"
      color={CORES_CHIP.has(corConfigurada) ? corConfigurada as "default" : "default"}
    />
  )

  const tooltip = config.tooltipFrom
    ? String(row[config.tooltipFrom] ?? "").trim()
    : ""

  const idDoLink = config.link
    ? resolverCaminhoLinha(row, config.link.idFrom)
    : undefined
  const linkVisivel =
    config.link !== undefined &&
    idDoLink !== null &&
    idDoLink !== undefined &&
    String(idDoLink).trim() !== ""

  return (
    <Stack direction="row" spacing={0.5} alignItems="center">
      {tooltip ? (
        <Tooltip title={tooltip}>
          <Box component="span" sx={{ display: "inline-flex" }}>
            {chip}
          </Box>
        </Tooltip>
      ) : (
        chip
      )}
      {linkVisivel && config.link && (
        <Tooltip title={config.link.label ?? "Abrir"}>
          <IconButton
            size="small"
            aria-label={config.link.label ?? "Abrir"}
            onClick={(event) => {
              event.stopPropagation()
              window.dispatchEvent(
                new CustomEvent("bg:navigate", {
                  detail: {
                    path: config.link?.path,
                    tarefaId: String(idDoLink),
                  },
                }),
              )
            }}
          >
            <OpenInNewRounded fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
    </Stack>
  )
}

/**
 * Truncamento anti-overflow de células longas (task-p1-1336, subtarefa 4):
 * texto longo é cortado com ellipsis e o conteúdo completo segue acessível
 * via Tooltip no hover. Evita que UMA célula larga force overflow horizontal
 * mesmo depois das colunas responsivas — vale para todos os tipos de coluna,
 * inclusive fora do modo restrito.
 */
type CelulaTruncavelProps = {
  children: ReactNode
  /** Texto integral exibido no Tooltip; null/undefined desliga o tooltip. */
  title?: string | null
}

function CelulaTruncavel({ children, title }: CelulaTruncavelProps) {
  const conteudo = (
    <Box
      sx={{
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      }}
    >
      {children}
    </Box>
  )

  if (!title) {
    return conteudo
  }

  return (
    <Tooltip title={title} enterDelay={0} leaveDelay={0}>
      {conteudo}
    </Tooltip>
  )
}

const renderValue = (
  value: JsonValue,
  config: JsonGridColumnConfig | undefined,
  row: JsonRecord,
) => {
  if (config?.type === "badge") {
    return renderBadge(value, config, row)
  }

  if (config?.type === "date") {
    return (
      <CelulaTruncavel title={textoAmostra(value, config)}>
        <FieldGridData
          value={value}
          format={config.dateFormat ?? "DD/MM/YYYY"}
        />
      </CelulaTruncavel>
    )
  }

  if (config?.type === "money") {
    const money = (
      <FieldGridMoney
        value={value}
        currency={config.currency}
        locale={config.currencyLocale}
        minimumFractionDigits={config.minimumFractionDigits}
        maximumFractionDigits={config.maximumFractionDigits}
      />
    )
    // Formatação de moeda é curta; o wrapper não muda nada no visual.
    return <CelulaTruncavel>{money}</CelulaTruncavel>
  }

  if (config?.type === "text") {
    const texto = FieldGridText({ value })
    return (
      <CelulaTruncavel title={typeof value === "string" ? value : null}>
        {texto}
      </CelulaTruncavel>
    )
  }

  if (value === null || value === undefined) {
    // Célula vazia — sem o rótulo "Nulo" (decisão do Alexandre 2026-08-15).
    return null
  }


  if (config?.type === "boolean" || typeof value === "boolean") {
    return (
      <Chip
        label={value ? "Sim" : "Não"}
        size="small"
        color={value ? "success" : "default"}
      />
    )
  }

  if (config?.type === "json" || typeof value === "object") {
    return (
      <Typography
        component="code"
        variant="body2"
        sx={{ fontFamily: "monospace", whiteSpace: "nowrap" }}
      >
        {JSON.stringify(value)}
      </Typography>
    )
  }

  return <FieldGridText value={value} />
}

/**
 * True quando a coluna carrega dados JSON: config explícita
 * `type: "json"` ou valor objeto/array em alguma linha (arrays e
 * objetos não nulos são tratados como JSON — null não conta).
 */
const eColunaJson = (
  column: string,
  data: JsonRecord[],
  columnConfig: Record<string, JsonGridColumnConfig>,
): boolean => {
  if (columnConfig[column]?.type === "json") {
    return true
  }

  return data.some((row) => {
    const valor = row[column]
    return valor !== null && typeof valor === "object"
  })
}

/**
 * Texto representativo do valor para ESTIMATIVA de largura de coluna
 * (colunas responsivas — task-p1-1336). Não é o texto renderizado: é uma
 * aproximação estável por tipo de campo (datas/money têm formato fixo).
 */
const textoAmostra = (
  value: JsonValue,
  config?: JsonGridColumnConfig,
): string => {
  if (value === null || value === undefined) {
    return ""
  }
  if (config?.type === "date") {
    return "2026-12-31 23:59"
  }
  if (config?.type === "boolean") {
    return "verdadeiro"
  }
  if (config?.type === "money") {
    return "R$ 999.999,99"
  }
  if (typeof value === "object") {
    return JSON.stringify(value)
  }
  return String(value)
}

export default function JsonGrid<T extends JsonRecord>({
  data,
  title,
  emptyMessage = "Nenhum registro encontrado.",
  loading = false,
  hiddenColumns = [],
  columnLabels = {},
  columns: columnConfig = {},
  getRowId,
  onEdit,
  onDelete,
  searchable = true,
  sortable = true,
  pagination = true,
  initialPageSize = 10,
  pageSizeOptions = [5, 10, 25, 50],
  showJsonColumns = false,
  clickable = false,
  onRowClick,
  childRoutes = [],
  onChildRouteClick,
  rowActions = [],
  onRowAction,
  executandoAcao,
  acaoFeedback = {},
  minVisibleColumns = 1,
}: JsonGridProps<T>) {
  const theme = useTheme()
  // Viewport pequena (breakpoint xs→sm do MUI) ativa o modo compacto da
  // coluna Ações; em telas largas permanece o comportamento anterior com
  // botões rotulados. Sem window.matchMedia (SSR/jsdom sem stub) nada muda.
  const viewportCompacta = useMediaQuery(theme.breakpoints.down("md"))
  // Cabeçalho derivado do tema: claro → grey.100, escuro → grey.900.
  const headerBgcolor =
    theme.palette.mode === "dark" ? "grey.900" : "grey.100"
  const [search, setSearch] = useState("")
  const [sortColumn, setSortColumn] = useState<string | null>(null)
  const [sortDirection, setSortDirection] =
    useState<SortDirection>("asc")
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(initialPageSize)
  // Colunas responsivas (task-p1-1336): mede o container para ocultar as
  // colunas da direita que não cabem inteiras, preservando o acesso via
  // affordance "+N colunas". Sem ResizeObserver (ou largura não medida),
  // o comportamento permanece idêntico ao anterior (nenhuma coluna some).
  const paperRef = useRef<HTMLDivElement | null>(null)
  const [larguraContainer, setLarguraContainer] = useState<number | null>(
    null,
  )
  const [colunasFixadas, setColunasFixadas] = useState<string[]>([])
  const [anchorColunasOcultas, setAnchorColunasOcultas] =
    useState<HTMLElement | null>(null)

  useEffect(() => {
    const elemento = paperRef.current
    if (!elemento || typeof ResizeObserver === "undefined") {
      return
    }

    const observer = new ResizeObserver((entries) => {
      const largura = entries[0]?.contentRect.width ?? 0
      setLarguraContainer(largura > 0 ? largura : null)
    })
    observer.observe(elemento)

    return () => observer.disconnect()
  }, [])

  const visibleColumns = useMemo(
    () =>
      Array.from(
        new Set(data.flatMap((item) => Object.keys(item))),
      ).filter(
        (column) =>
          !hiddenColumns.includes(column) &&
          !columnConfig[column]?.hidden &&
          // Colunas JSON ocultas por padrão (objeto/array em qualquer
          // linha, ou config explícita type: "json").
          (showJsonColumns || !eColunaJson(column, data, columnConfig)),
      ),
    [columnConfig, data, hiddenColumns, showJsonColumns],
  )

  const resolverRotuloColuna = useCallback(
    (column: string) =>
      columnConfig[column]?.label ??
      columnLabels[column] ??
      formatHeader(column),
    [columnConfig, columnLabels],
  )

  const estimativasLargura = useMemo(() => {
    const amostra = data.slice(0, 50)
    const registro: Record<string, number> = {}

    for (const column of visibleColumns) {
      const config = columnConfig[column]
      registro[column] = estimarLarguraColuna({
        label: resolverRotuloColuna(column),
        amostras: amostra.map((row) => textoAmostra(row[column], config)),
        sortable: sortable && config?.sortable !== false,
        isBadge: config?.type === "badge",
      })
    }

    return registro
  }, [columnConfig, data, resolverRotuloColuna, sortable, visibleColumns])

  const larguraAcoesEstimada = useMemo(() => {
    const temAcoes =
      Boolean(onEdit || onDelete) ||
      childRoutes.length > 0 ||
      rowActions.length > 0
    if (!temAcoes) {
      return 0
    }

    const rotulos: string[] = [
      ...childRoutes.map((route) => route.label),
      ...rowActions.map((action) => action.label),
    ]
    if (onEdit) {
      rotulos.push("Editar")
    }
    if (onDelete) {
      rotulos.push("Excluir")
    }
    // Botões size="small" com ícone: ~7px por caractere + 48px de chrome,
    // 8px de gap entre botões. O Stack usa flexWrap, então o reservado é
    // limitado (máx. 320px) e o cálculo ainda reserva no máx. 50% da tela.
    const soma =
      rotulos.reduce(
        (total, rotulo) => total + rotulo.length * 7 + 48,
        0,
      ) + Math.max(0, rotulos.length - 1) * 8

    return Math.min(Math.max(soma, 80), 320)
  }, [childRoutes, onDelete, onEdit, rowActions])

  const ajusteResponsivo = useMemo(
    () =>
      calcularColunasCompativeis({
        colunas: visibleColumns,
        larguras: estimativasLargura,
        larguraAcoes: larguraAcoesEstimada,
        disponivel: larguraContainer,
        minVisiveis: Number.isFinite(minVisibleColumns)
          ? Math.max(1, Math.floor(minVisibleColumns))
          : 1,
        fixadas: colunasFixadas,
      }),
    [
      colunasFixadas,
      estimativasLargura,
      larguraAcoesEstimada,
      larguraContainer,
      minVisibleColumns,
      visibleColumns,
    ],
  )

  const colunasExibidas = ajusteResponsivo.visiveis

  const hasActions = Boolean(onEdit || onDelete || childRoutes.length > 0 || rowActions.length > 0)

  /**
   * Modo compacto da coluna Ações — gatilhos do escopo da subtarefa 2:
   * (a) viewport pequena (breakpoint MUI down‑md), ou
   * (b) tabela restrita cuja estimativa da coluna Ações excede a largura que
   * sobrou após o teto de 50% do container. Quando ativo, Editar/Excluir/
   * childRoutes/rowActions viram IconButton quadrados pequenos com Tooltip +
   * aria-label idêntico ao texto original; acima de LIMITE_ACOES_COMPACTAS
   * itens, o excesso vai para um único Menu overflow "Mais ações".
   */
  const modoCompactoAcoes = Boolean(
    hasActions &&
      (viewportCompacta ||
        (ajusteResponsivo.constrained &&
          larguraAcoesEstimada > ajusteResponsivo.larguraAcoes)),
  )

  /** Itens de ação normalizados na ordem de renderização anterior. */
  const itensAcaoCelula = useMemo<ItemAcaoCelula[]>(() => {
    if (!hasActions) return []
    const itens: ItemAcaoCelula[] = [
      ...childRoutes.map((route): ItemAcaoCelula => ({ kind: "childRoute", id: route.id, label: route.label, route })),
      ...rowActions.map((action): ItemAcaoCelula => ({ kind: "rowAction", id: action.id, label: action.label, action })),
    ]
    if (onEdit) itens.push({ kind: "edit", id: "__editar", label: "Editar" })
    if (onDelete) itens.push({ kind: "delete", id: "__excluir", label: "Excluir" })
    return itens
  }, [childRoutes, hasActions, onDelete, onEdit, rowActions])

  // No modo compacto só os primeiros LIMITE_ACOES_COMPACTAS ganham quadrado;
  // o resto vive no Menu overflow da célula.
  const acoesCompactasVisiveis = modoCompactoAcoes
    ? itensAcaoCelula.slice(0, LIMITE_ACOES_COMPACTAS)
    : itensAcaoCelula
  const acoesCompactasOverflow = modoCompactoAcoes
    ? itensAcaoCelula.slice(LIMITE_ACOES_COMPACTAS)
    : []

  /** Estado de execução por item/linha (chave `${rowId}_${actionId}`). */
  const estadoItemPorLinha = (
    item: ItemAcaoCelula,
    rowKey: string | number,
    row?: T,
  ): { executando: boolean; desabilitada: boolean } => {
    void row
    if (item.kind !== "rowAction") {
      return { executando: false, desabilitada: false }
    }
    // disabledWhen (macro 3): template avaliada CONTRA a linha — mesma regra
    // dos botões rotulados. Sem linha fora da grid; expressão inválida falha aberta.
    const desabilitada = avaliarDisabledWhen(
      item.action.disabledWhen,
      row as unknown as EntityRecord | undefined,
    )
    const executando = executandoAcao === `${rowKey}_${item.action.id}`
    return { executando, desabilitada }
  }

  /** Executa um item de ação numa linha — mesma semântica dos botões rotulados. */
  const executarItemAcao = (
    item: ItemAcaoCelula,
    row: T,
  ): void => {
    switch (item.kind) {
      case "childRoute":
        onChildRouteClick?.(item.route, row)
        break
      case "rowAction": {
        // Sem guarda de execução aqui: o quadrado fica desabilitado via prop
        // `disabled` enquanto a ação roda (mesma semântica dos botões rotulados,
        // que também não bloqueiam programaticamente).
        if (!onRowAction) return
        onRowAction(item.action, row as unknown as EntityRecord)
        break
      }
      case "edit":
        onEdit?.(row)
        break
      case "delete":
        onDelete?.(row)
        break
    }
  }

  /**
   * Feedback compacto da célula — substituto documentado do Toast/Popover:
   * mantém o mesmo Alert inline que o modo rotulado usa por ação.
   */
  const feedbackCompactoDaLinha = (_row: T, rowKey: string | number) => {
    for (const action of rowActions) {
      const estado = acaoFeedback[`${rowKey}_${action.id}`]
      if (estado) {
        return { message: estado.message, severity: estado.type }
      }
    }
    return null
  }

  // Menus overflow por linha (apenas no modo compacto), ancorados no botão.
  const [anchorMaisAcoes, setAnchorMaisAcoes] = useState<{
    element: HTMLElement
    row: T
    rowKey: string | number
  } | null>(null)

  const filteredRows = useMemo(() => {
    const normalizedSearch = search.trim().toLocaleLowerCase()

    if (!normalizedSearch) {
      return data
    }

    return data.filter((row) =>
      visibleColumns.some((column) => {
        if (columnConfig[column]?.searchable === false) {
          return false
        }

        return searchableValue(row[column])
          .toLocaleLowerCase()
          .includes(normalizedSearch)
      }),
    )
  }, [columnConfig, data, search, visibleColumns])

  const sortedRows = useMemo(() => {
    if (!sortColumn) {
      return filteredRows
    }

    return [...filteredRows].sort((left, right) => {
      const leftValue = comparableValue(left[sortColumn])
      const rightValue = comparableValue(right[sortColumn])

      if (leftValue < rightValue) {
        return sortDirection === "asc" ? -1 : 1
      }

      if (leftValue > rightValue) {
        return sortDirection === "asc" ? 1 : -1
      }

      return 0
    })
  }, [filteredRows, sortColumn, sortDirection])

  const displayedRows = pagination
    ? sortedRows.slice(page * pageSize, page * pageSize + pageSize)
    : sortedRows

  const handleSort = (column: string) => {
    if (!sortable || columnConfig[column]?.sortable === false) {
      return
    }

    if (sortColumn === column) {
      setSortDirection((current) =>
        current === "asc" ? "desc" : "asc",
      )
    } else {
      setSortColumn(column)
      setSortDirection("asc")
    }

    setPage(0)
  }

  return (
    <Paper
      ref={paperRef}
      elevation={0}
      sx={{
        border: "1px solid",
        borderColor: "divider",

        bgcolor: "background.paper",
        overflow: "hidden",
      }}
    >
      {(title || searchable) && (
        <Stack
          direction={{ xs: "column", sm: "row" }}
          spacing={2}
          alignItems={{ xs: "stretch", sm: "center" }}
          justifyContent="space-between"
          sx={{
            px: 3,
            py: 2,
            borderBottom: "1px solid",
            borderColor: "divider",

        bgcolor: "background.paper",
          }}
        >
          {title && (
            <Typography variant="h6" fontWeight={700}>
              {title}
            </Typography>
          )}

          {searchable && (
            <TextField
              size="small"
              value={search}
              placeholder="Filtrar registros..."
              onChange={(event) => {
                setSearch(event.target.value)
                setPage(0)
              }}
              InputProps={{
                startAdornment: (
                  <InputAdornment position="start">
                    <SearchRounded fontSize="small" />
                  </InputAdornment>
                ),
              }}
              sx={{ minWidth: { sm: 280 } }}
            />
          )}
        </Stack>
      )}

      {loading ? (
        <Box sx={{ p: 6, display: "grid", placeItems: "center" }}>
          <CircularProgress />
        </Box>
      ) : data.length === 0 ? (
        <Box sx={{ p: 4, textAlign: "center" }}>
          <Typography color="text.secondary">{emptyMessage}</Typography>
        </Box>
      ) : filteredRows.length === 0 ? (
        <Box sx={{ p: 4, textAlign: "center" }}>
          <Typography color="text.secondary">
            Nenhum registro encontrado.
          </Typography>
        </Box>
      ) : (
        <>
          {ajusteResponsivo.constrained &&
            ajusteResponsivo.naoCabem.length > 0 && (
              <Box
                data-testid="jsongrid-colunas-ocultas"
                sx={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "flex-end",
                  gap: 0.5,
                  px: 2,
                  py: 0.5,
                  borderBottom: "1px solid",
                  borderColor: "divider",
                }}
              >
                <Tooltip title="Colunas ocultadas para a tabela caber na tela">
                  <IconButton
                    size="small"
                    aria-label={`Exibir colunas ocultas (${ajusteResponsivo.naoCabem.length})`}
                    data-testid="jsongrid-colunas-ocultas-botao"
                    onClick={(event) =>
                      setAnchorColunasOcultas(event.currentTarget)
                    }
                  >
                    <ViewColumnRounded fontSize="small" />
                  </IconButton>
                </Tooltip>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  data-testid="jsongrid-colunas-ocultas-rotulo"
                >
                  +{ajusteResponsivo.naoCabem.length} colunas
                </Typography>
                <Menu
                  anchorEl={anchorColunasOcultas}
                  open={Boolean(anchorColunasOcultas)}
                  onClose={() => setAnchorColunasOcultas(null)}
                >
                  {ajusteResponsivo.naoCabem.map((column) => {
                    const fixada = colunasFixadas.includes(column)
                    return (
                      <MenuItem
                        key={column}
                        dense
                        data-testid={`jsongrid-coluna-oculta-${column}`}
                        onClick={() =>
                          setColunasFixadas((atual) =>
                            fixada
                              ? atual.filter((item) => item !== column)
                              : [...atual, column],
                          )
                        }
                      >
                        <Checkbox
                          size="small"
                          checked={fixada}
                          sx={{ p: 0.5, mr: 1 }}
                        />
                        <Typography variant="body2">
                          {resolverRotuloColuna(column)}
                        </Typography>
                      </MenuItem>
                    )
                  })}
                </Menu>
              </Box>
            )}
          <TableContainer sx={{ maxWidth: "100%", overflowX: "auto" }}>
            <Table
              stickyHeader
              aria-label={title ?? "Grade de dados"}
              sx={
                ajusteResponsivo.constrained
                  ? { tableLayout: "fixed" }
                  : undefined
              }
            >
              {ajusteResponsivo.constrained && (
                <colgroup>
                  {colunasExibidas.map((column) => (
                    <col
                      key={column}
                      style={{
                        width: ajusteResponsivo.largurasFinais[column],
                      }}
                    />
                  ))}
                  {hasActions && (
                    <col style={{ width: ajusteResponsivo.larguraAcoes }} />
                  )}
                </colgroup>
              )}
              <TableHead sx={{ bgcolor: "background.paper" }}>
                <TableRow>
                  {colunasExibidas.map((column) => {
                    const canSort =
                      sortable &&
                      columnConfig[column]?.sortable !== false

                    return (
                      <TableCell
                        key={column}
                        sortDirection={
                          sortColumn === column ? sortDirection : false
                        }
                        sx={{
                          bgcolor: headerBgcolor,
                          fontWeight: 700,
                          whiteSpace: "nowrap",
                          ...(ajusteResponsivo.constrained
                            ? { overflow: "hidden", textOverflow: "ellipsis" }
                            : null),
                        }}
                      >
                        {canSort ? (
                          <TableSortLabel
                            active={sortColumn === column}
                            direction={
                              sortColumn === column
                                ? sortDirection
                                : "asc"
                            }
                            onClick={() => handleSort(column)}
                          >
                            {columnConfig[column]?.label ??
                              columnLabels[column] ??
                              formatHeader(column)}
                          </TableSortLabel>
                        ) : (
                          columnConfig[column]?.label ??
                          columnLabels[column] ??
                          formatHeader(column)
                        )}
                      </TableCell>
                    )
                  })}

                  {hasActions && (
                    <TableCell
                      align="right"
                      sx={{
                        bgcolor: headerBgcolor,
                        fontWeight: 700,
                        whiteSpace: "nowrap",
                      }}
                    >
                      Ações
                    </TableCell>
                  )}
                </TableRow>
              </TableHead>

              <TableBody>
                {displayedRows.map((row, rowIndex) => {
                  const rowKey =
                    getRowId?.(
                      row,
                      pagination
                        ? page * pageSize + rowIndex
                        : rowIndex,
                    ) ?? rowIndex
                  return (
                  <TableRow
                    key={rowKey}
                    hover
                    sx={{
                      cursor: clickable ? "pointer" : "default",
                      bgcolor: clickable ? (theme.palette.action.hover as string) : undefined,
                      "&:hover": clickable ? { bgcolor: theme.palette.action.selected } : undefined,
                    }}
                    onClick={clickable ? () => onRowClick?.(row) : undefined}
                  >
                    {colunasExibidas.map((column) => (
                      <TableCell
                        key={column}
                        sx={
                          ajusteResponsivo.constrained
                            ? { overflow: "hidden", overflowWrap: "anywhere" }
                            : undefined
                        }
                      >
                        {renderValue(
                          row[column],
                          columnConfig[column],
                          row,
                        )}
                      </TableCell>
                    ))}

                    {hasActions && (
                      <TableCell align="right">
                        <Stack
                          direction="row"
                          spacing={1}
                          justifyContent="flex-end"
                          flexWrap="wrap"
                          useFlexGap
                        >
                          {!modoCompactoAcoes && (
                           <>
                          {/* Botões de rotas filhas */}
                          {childRoutes.map((route) => (
                            <Button
                              key={route.id}
                              size="small"
                              variant="contained"
                              color="primary"
                              startIcon={<ArrowForwardRounded />}
                              data-testid={`jsongrid-acao-child-${rowKey}-${route.id}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                onChildRouteClick?.(route, row)
                              }}
                            >
                              {route.label}
                            </Button>
                          ))}

                          {/* Botões de ações por linha */}
                          {rowActions.map((action) => {
                            // Chave composta: `${rowId}_${actionId}` — isola estado por linha.
                            const acaoKey = `${rowKey}_${action.id}`
                            const estado = acaoFeedback[acaoKey]
                            const executando = executandoAcao === acaoKey
                            // disabledWhen (macro 3): template avaliada CONTRA a linha.
                            // Sem linha fora da grid; expressão inválida falha aberta.
                            const desabilitada = avaliarDisabledWhen(
                              action.disabledWhen,
                              row as EntityRecord,
                            )
                            return (
                              <Stack key={action.id} spacing={0.5} alignItems="flex-end">
                                <Button
                                  size="small"
                                  variant="outlined"
                                  color="secondary"
                                  disabled={executando || !onRowAction || desabilitada}
                                  aria-label={executando ? `${action.label}...` : action.label}
                                  title={
                                    desabilitada
                                      ? `"${action.label}" indisponível para este registro`
                                      : undefined
                                  }
                                  data-testid={`jsongrid-acao-row-${rowKey}-${action.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    if (desabilitada) return
                                    onRowAction?.(action, row as EntityRecord)
                                  }}
                                >
                                  {executando ? `${action.label}...` : action.label}
                                </Button>
                                {estado && (
                                  <Alert severity={estado.type} sx={{ py: 0, px: 1, fontSize: 11 }}>
                                    {estado.message}
                                  </Alert>
                                )}
                              </Stack>
                            )
                          })}

                          {onEdit && (
                            <Button
                              size="small"
                              variant="outlined"
                              startIcon={<EditRounded />}
                              data-testid={`jsongrid-acao-editar-${rowKey}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                onEdit?.(row)
                              }}
                            >
                              Editar
                            </Button>
                          )}

                          {onDelete && (
                            <Button
                              size="small"
                              color="error"
                              variant="outlined"
                              startIcon={<DeleteRounded />}
                              data-testid={`jsongrid-acao-excluir-${rowKey}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                onDelete?.(row)
                              }}
                            >
                              Excluir
                            </Button>
                          )}
                           </>
                          )}

                          {/* ===== Modo compacto (viewport pequena OU tabela restrita) =====
                              Quadrados pequenos com Tooltip/aria-label; excedentes em Menu
                              overflow "Mais ações"; feedback vira Alert na célula
                              (documentado como substituto do Toast/Popover). */}
                          {modoCompactoAcoes &&
                            acoesCompactasVisiveis.map((item) => {
                              const { executando, desabilitada } = estadoItemPorLinha(item, rowKey, row)
                              return (
                                <Tooltip key={item.id} title={executando ? `${item.label}...` : item.label} enterDelay={0} leaveDelay={0}>
                                  <span>
                                    {/* Wrapper neutro para hover/focus em botão
                                        desabilitado (MUI aplica pointer-events:none).
                                        O Tooltip continua apontando ao quadrado. */}
                                  <IconButton
                                    size="small"
                                    color={
                                      item.kind === "delete"
                                        ? "error"
                                        : item.kind === "childRoute"
                                          ? "primary"
                                          : "default"
                                    }
                                    disabled={executando || desabilitada}
                                    aria-label={executando ? `${item.label}...` : item.label}
                                    data-testid={`jsongrid-acao-compacta-${rowKey}-${item.id}`}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      executarItemAcao(item, row)
                                    }}
                                  >
                                    {/* Primeira letra do rótulo como conteúdo quando não há
                                        ícone óbvio; Editar/Excluir/rota filha têm ícones. */}
                                    {item.kind === "edit" && <EditRounded fontSize="small" />}
                                    {item.kind === "delete" && <DeleteRounded fontSize="small" />}
                                    {item.kind === "childRoute" && (
                                      <ArrowForwardRounded fontSize="small" />
                                    )}
                                    {item.kind === "rowAction" && (
                                      <Typography component="span" sx={{ fontSize: 12, fontWeight: 700, lineHeight: 1 }}>
                                        {item.label.charAt(0).toUpperCase()}
                                      </Typography>
                                    )}
                                  </IconButton>
                                  </span>
                                </Tooltip>
                              )
                            })}
                          {modoCompactoAcoes && acoesCompactasOverflow.length > 0 && (
                            <>
                              <Tooltip title={`Mais ações (${acoesCompactasOverflow.length})`} enterDelay={0} leaveDelay={0}>
                                <IconButton
                                  size="small"
                                  aria-label={`Mais ações (${acoesCompactasOverflow.map((i) => i.label).join(", ")})`}
                                  data-testid={`jsongrid-acao-mais-${rowKey}`}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setAnchorMaisAcoes({ element: e.currentTarget, row, rowKey })
                                  }}
                                >
                                  <MoreHorizRounded fontSize="small" />
                                </IconButton>
                              </Tooltip>
                              <Menu
                                anchorEl={anchorMaisAcoes?.element ?? null}
                                open={Boolean(anchorMaisAcoes)}
                                onClose={() => setAnchorMaisAcoes(null)}
                              >
                                {acoesCompactasOverflow.map((item) => {
                                  const { executando, desabilitada } = estadoItemPorLinha(item, rowKey, anchorMaisAcoes?.row)
                                  return (
                                    <MenuItem
                                      key={item.id}
                                      dense
                                      disabled={executando || desabilitada || (item.kind === "rowAction" && !onRowAction)}
                                      data-testid={`jsongrid-acao-menu-${rowKey}-${item.id}`}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        setAnchorMaisAcoes(null)
                                        executarItemAcao(item, row)
                                      }}
                                    >
                                      {executando ? `${item.label}...` : item.label}
                                    </MenuItem>
                                  )
                                })}
                              </Menu>
                            </>
                          )}
                          {modoCompactoAcoes && (() => {
                            const feedback = feedbackCompactoDaLinha(row, rowKey)
                            if (!feedback) return null
                            return (
                              <Alert severity={feedback.severity} sx={{ py: 0, px: 1, fontSize: 11 }}>
                                {feedback.message}
                              </Alert>
                            )
                          })()}
                        </Stack>
                      </TableCell>
                    )}
                  </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </TableContainer>

          {pagination && (
            <TablePagination
              component="div"
              count={sortedRows.length}
              page={Math.min(
                page,
                Math.max(0, Math.ceil(sortedRows.length / pageSize) - 1),
              )}
              rowsPerPage={pageSize}
              rowsPerPageOptions={pageSizeOptions}
              labelRowsPerPage="Registros por página"
              labelDisplayedRows={({ from, to, count }) =>
                `${from}–${to} de ${count}`
              }
              onPageChange={(_event, nextPage) => setPage(nextPage)}
              onRowsPerPageChange={(event) => {
                setPageSize(Number(event.target.value))
                setPage(0)
              }}
            />
          )}
        </>
      )}
    </Paper>
  )
}
