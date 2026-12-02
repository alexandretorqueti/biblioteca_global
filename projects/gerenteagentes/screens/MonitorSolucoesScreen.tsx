import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TablePagination,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import { SearchRounded } from "@mui/icons-material"
import { useApi } from "../../../apps/web/src/hooks/useApi"

export const componentId = "gerenteagentes-monitor-solucoes"

type Row = Record<string, unknown>
type Api = {
  http: {
    request: <T>(method: string, path: string, options?: {
      auth?: "access"
      query?: Record<string, string | number | boolean | undefined>
      body?: unknown
    }) => Promise<T>
  }
}

type SolucoesListResult = { items?: Row[]; total?: number; page?: number; pageSize?: number }
type SolucaoDetailResult = { item?: Row; applications?: Row[] }

type Filtros = { q: string; agent: string; model: string; de: string; ate: string }
const filtrosVazios: Filtros = { q: "", agent: "", model: "", de: "", ate: "" }

const paginaInicial = 1
const tamanhoPaginaInicial = 20

/** Lê coluna snake_case com fallback para camelCase (linhas cruas do SQL). */
function campo(row: Row | undefined, snake: string, camel: string): unknown {
  if (!row) return undefined
  return row[snake] ?? row[camel]
}

function texto(value: unknown): string {
  if (value === null || value === undefined || value === "") return "--"
  return String(value)
}

/** Data/hora legível; aceita Date, ISO "…T…" ou "YYYY-MM-DD HH:mm:ss" do MySQL. */
function formatarDataHora(value: unknown): string {
  if (value === null || value === undefined || value === "") return "--"
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "--" : value.toLocaleString("pt-BR", { timeZone: "UTC" })
  const raw = String(value)
  const date = new Date(raw.includes("T") ? raw : raw.replace(" ", "T") + "Z")
  if (Number.isNaN(date.getTime())) return raw
  return date.toLocaleString("pt-BR", { timeZone: "UTC" })
}

function numero(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Link para o detalhe de uma tarefa no Mapa de agentes (OperationMapScreen).
 * Segue o mesmo contrato do sino de notificações (apps/web NotificacoesSino):
 * evento `bg:navigate` consumido pelo shell GeradorSistema.
 */
function abrirTarefaNoMapa(tarefaId: unknown): void {
  if (tarefaId === null || tarefaId === undefined || tarefaId === "") return
  window.dispatchEvent(
    new CustomEvent("bg:navigate", { detail: { path: "mapa-agentes", tarefaId: String(tarefaId) } }),
  )
}

/** Tela "Erros e Soluções do Monitor" (task-p2-1180): catálogo erro→solução. */
export default function MonitorSolucoesScreen(): ReactNode {
  const api = useApi() as Api | undefined
  const [form, setForm] = useState<Filtros>(filtrosVazios)
  const [aplicados, setAplicados] = useState<Filtros>(filtrosVazios)
  const [rows, setRows] = useState<Row[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(paginaInicial)
  const [pageSize, setPageSize] = useState(tamanhoPaginaInicial)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detail, setDetail] = useState<SolucaoDetailResult | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const carregar = useCallback(async () => {
    if (!api) { setLoading(false); setError("A conexão com a API ainda não está disponível.") ; return }
    setLoading(true)
    setError(null)
    try {
      const result = await api.http.request<SolucoesListResult>("GET", "/gerenteagentes/motor-v3/solucoes", {
        auth: "access",
        query: {
          q: aplicados.q || undefined,
          agent: aplicados.agent || undefined,
          model: aplicados.model || undefined,
          de: aplicados.de || undefined,
          ate: aplicados.ate || undefined,
          page,
          pageSize,
        },
      })
      setRows(result.items ?? [])
      setTotal(numero(result.total))
    } catch (cause) {
      setRows([])
      setTotal(0)
      setError(cause instanceof Error ? cause.message : "Não foi possível carregar as soluções do Monitor.")
    } finally {
      setLoading(false)
    }
  }, [api, aplicados, page, pageSize])

  useEffect(() => { void carregar() }, [carregar])

  const selecionar = useCallback(async (id: number) => {
    if (!api) { setDetailError("A conexão com a API ainda não está disponível."); return }
    setSelectedId(id)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    try {
      const result = await api.http.request<SolucaoDetailResult>("GET", `/gerenteagentes/motor-v3/solucoes/${id}`, { auth: "access" })
      setDetail({ item: result.item ?? {}, applications: result.applications ?? [] })
    } catch (cause) {
      setDetail(null)
      setDetailError(cause instanceof Error ? cause.message : "Não foi possível carregar o detalhe da solução.")
    } finally {
      setDetailLoading(false)
    }
  }, [api])

  const fecharDetalhe = () => { setSelectedId(null); setDetail(null); setDetailError(null) }

  const aplicarFiltros = (event: FormEvent) => {
    event.preventDefault()
    setAplicados({ ...form })
    setPage(paginaInicial)
  }

  const limparFiltros = () => {
    setForm(filtrosVazios)
    setAplicados(filtrosVazios)
    setPage(paginaInicial)
  }

  const applications = detail?.applications ?? []

  return (
    <Stack spacing={2} data-testid="monitor-solucoes-screen">
      <Box>
        <Typography variant="h4" fontWeight={700}>Erros e Soluções do Monitor</Typography>
        <Typography color="text.secondary">
          Catálogo de erros resolvidos pelo Monitor: cada linha resume o erro e a solução aplicada,
          com agente, modelo e recorrência. Clique em uma linha para ver causa, correção e o histórico
          de aplicações por tarefa.
        </Typography>
      </Box>

      <Paper variant="outlined" sx={{ p: 2 }} component="form" onSubmit={aplicarFiltros}>
        <Stack direction={{ xs: "column", md: "row" }} spacing={1.5} useFlexGap flexWrap="wrap">
          <TextField
            data-testid="ms-filtro-q"
            label="Buscar erro/solução"
            size="small"
            value={form.q}
            onChange={(event) => setForm({ ...form, q: event.target.value })}
            sx={{ minWidth: { md: 260 } }}
          />
          <TextField
            data-testid="ms-filtro-agent"
            label="Agente"
            size="small"
            value={form.agent}
            onChange={(event) => setForm({ ...form, agent: event.target.value })}
            sx={{ minWidth: { md: 160 } }}
          />
          <TextField
            data-testid="ms-filtro-model"
            label="Modelo"
            size="small"
            value={form.model}
            onChange={(event) => setForm({ ...form, model: event.target.value })}
            sx={{ minWidth: { md: 180 } }}
          />
          <TextField data-testid="ms-filtro-de" label="De" type="date" size="small" value={form.de} onChange={(event) => setForm({ ...form, de: event.target.value })} InputLabelProps={{ shrink: true }} />
          <TextField data-testid="ms-filtro-ate" label="Até" type="date" size="small" value={form.ate} onChange={(event) => setForm({ ...form, ate: event.target.value })} InputLabelProps={{ shrink: true }} />
          <Stack direction="row" spacing={1}>
            <Button type="submit" variant="contained" startIcon={<SearchRounded />} data-testid="ms-aplicar">Filtrar</Button>
            <Button type="button" onClick={limparFiltros} data-testid="ms-limpar">Limpar</Button>
          </Stack>
        </Stack>
      </Paper>

      {error && <Alert severity="error">{error}</Alert>}

      <Paper variant="outlined" sx={{ overflow: "auto" }}>
        {loading ? (
          <Stack alignItems="center" sx={{ py: 4 }}><CircularProgress /></Stack>
        ) : (
          <>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 700 }}>Última solução</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Erro</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Solução</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Agente</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Modelo</TableCell>
                  <TableCell sx={{ fontWeight: 700 }} align="right">Resoluções</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Origem</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} sx={{ textAlign: "center", color: "text.secondary" }}>Nenhuma solução registrada.</TableCell>
                  </TableRow>
                ) : rows.map((row, index) => {
                  const id = numero(row.id ?? index + 1)
                  const origemTarefa = campo(row, "source_task_id", "sourceTaskId")
                  const origemSubtarefa = campo(row, "source_subtask_id", "sourceSubtaskId")
                  return (
                    <TableRow
                      key={String(row.id ?? index)}
                      hover
                      onClick={() => void selecionar(id)}
                      data-testid={`ms-linha-${id}`}
                      selected={selectedId === id}
                      sx={{ cursor: "pointer" }}
                    >
                      <TableCell sx={{ whiteSpace: "nowrap" }}>{formatarDataHora(campo(row, "last_resolved_at", "lastResolvedAt"))}</TableCell>
                      <TableCell sx={{ maxWidth: 320 }}>{texto(row.error_summary)}</TableCell>
                      <TableCell sx={{ maxWidth: 320 }}>{texto(row.solution_summary)}</TableCell>
                      <TableCell>{texto(row.resolved_by_agent)}</TableCell>
                      <TableCell>{texto(row.resolved_by_model)}</TableCell>
                      <TableCell align="right">{numero(row.resolved_count)}</TableCell>
                      <TableCell sx={{ whiteSpace: "nowrap" }}>
                        {origemTarefa === null || origemTarefa === undefined || origemTarefa === "" ? "--" : (
                          <Button
                            size="small"
                            data-testid={`ms-origem-tarefa-${id}`}
                            onClick={(event) => { event.stopPropagation(); abrirTarefaNoMapa(origemTarefa) }}
                          >
                            Tarefa {String(origemTarefa)}{origemSubtarefa ? ` · sub ${String(origemSubtarefa)}` : ""}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <TablePagination
              component="div"
              count={total}
              page={Math.max(page - 1, 0)}
              onPageChange={(_, next) => setPage(next + 1)}
              rowsPerPage={pageSize}
              onRowsPerPageChange={(event) => { setPageSize(Number(event.target.value) || tamanhoPaginaInicial); setPage(paginaInicial) }}
              rowsPerPageOptions={[10, 20, 50, 100]}
              labelRowsPerPage="Linhas por página:"
              slotProps={{ actions: { nextButton: { "aria-label": "Próxima página" }, previousButton: { "aria-label": "Página anterior" } } }}
              data-testid="ms-paginacao"
            />
          </>
        )}
      </Paper>

      {(selectedId !== null) && (
        <Paper variant="outlined" sx={{ p: 2 }} data-testid="ms-detalhe">
          {detailLoading ? (
            <Stack alignItems="center" sx={{ py: 3 }}><CircularProgress /></Stack>
          ) : detailError ? (
            <Alert severity="error">{detailError}</Alert>
          ) : detail?.item ? (
            <Stack spacing={2}>
              <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
                <Typography variant="h6">Solução #{String(campo(detail.item, "id", "id") ?? selectedId)}</Typography>
                <Button size="small" onClick={fecharDetalhe} data-testid="ms-detalhe-fechar">Fechar</Button>
              </Stack>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Chip size="small" label={`Agente: ${texto(detail.item.resolved_by_agent)}`} />
                <Chip size="small" label={`Modelo: ${texto(detail.item.resolved_by_model)}`} />
                <Chip size="small" label={`Categoria: ${texto(detail.item.category)}`} />
                <Chip size="small" label={`Resoluções: ${numero(detail.item.resolved_count)}`} />
                <Chip size="small" label={`Primeira ocorrência: ${formatarDataHora(campo(detail.item, "first_seen_at", "firstSeenAt"))}`} />
                <Chip size="small" label={`Última solução: ${formatarDataHora(campo(detail.item, "last_resolved_at", "lastResolvedAt"))}`} />
              </Stack>
              <Box>
                <Typography variant="subtitle2">Erro</Typography>
                <Typography variant="body2">{texto(detail.item.error_summary)}</Typography>
                <Typography variant="caption" color="text.secondary" sx={{ fontFamily: "monospace" }}>
                  assinatura: {texto(campo(detail.item, "error_signature", "errorSignature"))}
                </Typography>
              </Box>
              <Divider />
              <Box>
                <Typography variant="subtitle2">Causa (detalhada)</Typography>
                <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", bgcolor: "action.hover", p: 1, borderRadius: 1 }}>
                  {texto(detail.item.cause_detail)}
                </Typography>
                <Typography variant="subtitle2" sx={{ mt: 1 }}>Correção (detalhada)</Typography>
                <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", bgcolor: "action.hover", p: 1, borderRadius: 1 }}>
                  {texto(detail.item.correction_detail)}
                </Typography>
              </Box>
              <Divider />
              <Box>
                <Typography variant="subtitle2">Histórico de aplicações ({applications.length})</Typography>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Data/hora</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Tarefa</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Subtarefa</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Agente</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Modelo</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Origem</TableCell>
                      <TableCell sx={{ fontWeight: 700 }}>Nota</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {applications.length === 0 ? (
                      <TableRow data-testid="ms-aplicacoes-vazio">
                        <TableCell colSpan={7} sx={{ textAlign: "center", color: "text.secondary" }}>--</TableCell>
                      </TableRow>
                    ) : applications.map((app, index) => {
                      const taskLink = campo(app, "task_id", "taskId")
                      return (
                        <TableRow key={String(app.id ?? index)}>
                          <TableCell sx={{ whiteSpace: "nowrap" }}>{formatarDataHora(campo(app, "applied_at", "appliedAt"))}</TableCell>
                          <TableCell>
                            {taskLink === null || taskLink === undefined || taskLink === "" ? "--" : (
                              <Button size="small" data-testid={`ms-aplicacao-tarefa-${String(taskLink)}`} onClick={() => abrirTarefaNoMapa(taskLink)}>
                                {String(taskLink)}
                              </Button>
                            )}
                          </TableCell>
                          <TableCell>{texto(campo(app, "subtask_id", "subtaskId"))}</TableCell>
                          <TableCell>{texto(app.agent_name)}</TableCell>
                          <TableCell>{texto(app.model)}</TableCell>
                          <TableCell>
                            <Chip size="small" color={numero(app.used_existing) === 1 ? "info" : "default"} label={numero(app.used_existing) === 1 ? "reaproveitada" : "nova"} />
                          </TableCell>
                          <TableCell sx={{ maxWidth: 320 }}>{texto(app.note)}</TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </Box>
            </Stack>
          ) : null}
        </Paper>
      )}
    </Stack>
  )
}
