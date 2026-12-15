import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  MenuItem,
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

export const componentId = "gerenteagentes-verificacoes-pos-deploy"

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

type Finding = { taskId: string; severity: string; description: string; evidence: string }
type Verdict = {
  status?: unknown
  findings?: Finding[]
  raw?: unknown
  parseable?: unknown
  healedNote?: unknown
}
type TarefaLote = { id?: unknown; external_id?: unknown; titulo?: unknown }
type VerificacaoLista = {
  id?: unknown
  batch_id?: unknown
  status?: unknown
  retry_count?: unknown
  created_at?: unknown
  updated_at?: unknown
  batch_status?: unknown
  tarefas?: TarefaLote[]
}
type VerificacaoDetalhe = VerificacaoLista & {
  verdict?: Verdict | null
  verdictParseError?: unknown
  manual?: unknown
  consoleSession?: unknown
  mission?: unknown
  base_branch?: unknown
  expected_commit?: unknown
  batch_started_at?: unknown
  batch_finished_at?: unknown
}
type ListaResult = { items?: VerificacaoLista[]; total?: number; page?: number; pageSize?: number }

type Filtros = { status: string; tarefa: string; de: string; ate: string }
const filtrosVazios: Filtros = { status: "", tarefa: "", de: "", ate: "" }

const paginaInicial = 1
const tamanhoPaginaInicial = 20

/** ENUM REAL de motor_postdeploy_verifications.status (migrations 0082 + 0138). */
const STATUS_OPCOES = ["pending", "running", "consistent", "incongruent", "inconclusive", "failed"] as const
type StatusVerificacao = (typeof STATUS_OPCOES)[number]

const ROTULO_STATUS: Record<StatusVerificacao, string> = {
  pending: "Pendente",
  running: "Em execução",
  consistent: "Consistente",
  incongruent: "Incongruente",
  inconclusive: "Inconclusivo",
  failed: "Falhou",
}

const COR_STATUS: Record<StatusVerificacao, "default" | "info" | "success" | "error" | "warning"> = {
  pending: "default",
  running: "info",
  consistent: "success",
  incongruent: "error",
  inconclusive: "warning",
  failed: "error",
}

const ROTULO_SEVERITY: Record<string, string> = { high: "alta", medium: "média", low: "baixa" }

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

/** Chip colorido do status da verificação (ENUM real da tabela). */
function ChipStatus({ status }: { status: unknown }) {
  const chave = String(status ?? "") as StatusVerificacao
  if (!(chave in ROTULO_STATUS)) return <Chip size="small" label={texto(status)} />
  return <Chip size="small" color={COR_STATUS[chave]} label={ROTULO_STATUS[chave]} data-testid={`vpd-status-${chave}`} />
}

/** Rótulo legível da tarefa do lote: "Título · external_id". */
function rotuloTarefa(tarefa: TarefaLote): string {
  const externalId = texto(tarefa.external_id)
  const titulo = texto(tarefa.titulo)
  return externalId === "--" ? titulo : `${titulo} · ${externalId}`
}

/** Tela "Verificações pós-deploy" (tela-verificacoes-posdeploy-20261215): veredito do Monitor. */
export default function VerificacoesPosDeployScreen(): ReactNode {
  const api = useApi() as Api | undefined
  const [form, setForm] = useState<Filtros>(filtrosVazios)
  const [aplicados, setAplicados] = useState<Filtros>(filtrosVazios)
  const [rows, setRows] = useState<VerificacaoLista[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(paginaInicial)
  const [pageSize, setPageSize] = useState(tamanhoPaginaInicial)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detail, setDetail] = useState<VerificacaoDetalhe | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const carregar = useCallback(async () => {
    if (!api) { setLoading(false); setError("A conexão com a API ainda não está disponível.") ; return }
    setLoading(true)
    setError(null)
    try {
      const result = await api.http.request<ListaResult>("GET", "/gerenteagentes/motor-v3/verificacoes-pos-deploy", {
        auth: "access",
        query: {
          status: aplicados.status || undefined,
          tarefa: aplicados.tarefa || undefined,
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
      setError(cause instanceof Error ? cause.message : "Não foi possível carregar as verificações pós-deploy.")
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
      const result = await api.http.request<VerificacaoDetalhe>("GET", `/gerenteagentes/motor-v3/verificacoes-pos-deploy/${id}`, { auth: "access" })
      setDetail(result)
    } catch (cause) {
      setDetail(null)
      setDetailError(cause instanceof Error ? cause.message : "Não foi possível carregar o detalhe da verificação.")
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

  const verdict = detail?.verdict ?? null
  const findings = Array.isArray(verdict?.findings) ? verdict!.findings ?? [] : []
  const healedNote = verdict && typeof verdict.healedNote === "string" && verdict.healedNote !== "" ? verdict.healedNote : null
  // Regressão do incidente 2026-12-15 (casos 431/443/454): raw rasgado por
  // newline → parseable=false no JSON persistido. O badge cobre parseable=false
  // E o JSON inválido (verdictParseError).
  const naoParseavel = verdictParseErrorFlag(detail)
  const manual = detail?.manual === true
  const consoleSession = typeof detail?.consoleSession === "string" && detail.consoleSession !== "" ? detail.consoleSession : null
  const mission = typeof detail?.mission === "string" && detail.mission !== "" ? detail.mission : null

  return (
    <Stack spacing={2} data-testid="verificacoes-pos-deploy-screen">
      <Box>
        <Typography variant="h4" fontWeight={700}>Verificações pós-deploy</Typography>
        <Typography color="text.secondary">
          Resultado da análise do Monitor após cada deploy: veredito (consistente, incongruente,
          inconclusivo), achados e resposta bruta. Clique em uma linha para ver o veredito completo —
          inclusive quando o texto estiver rasgado e não parseável.
        </Typography>
      </Box>

      <Paper variant="outlined" sx={{ p: 2 }} component="form" onSubmit={aplicarFiltros}>
        <Stack direction={{ xs: "column", md: "row" }} spacing={1.5} useFlexGap flexWrap="wrap">
          <TextField
            data-testid="vpd-filtro-status"
            label="Status"
            size="small"
            select
            value={form.status}
            onChange={(event) => setForm({ ...form, status: event.target.value })}
            sx={{ minWidth: { md: 180 } }}
          >
            <MenuItem value="">Todos</MenuItem>
            {STATUS_OPCOES.map((opcao) => (
              <MenuItem key={opcao} value={opcao}>{ROTULO_STATUS[opcao]}</MenuItem>
            ))}
          </TextField>
          <TextField
            data-testid="vpd-filtro-tarefa"
            label="Tarefa (id ou external_id)"
            size="small"
            value={form.tarefa}
            onChange={(event) => setForm({ ...form, tarefa: event.target.value })}
            sx={{ minWidth: { md: 240 } }}
          />
          <TextField data-testid="vpd-filtro-de" label="De" type="date" size="small" value={form.de} onChange={(event) => setForm({ ...form, de: event.target.value })} InputLabelProps={{ shrink: true }} />
          <TextField data-testid="vpd-filtro-ate" label="Até" type="date" size="small" value={form.ate} onChange={(event) => setForm({ ...form, ate: event.target.value })} InputLabelProps={{ shrink: true }} />
          <Stack direction="row" spacing={1}>
            <Button type="submit" variant="contained" startIcon={<SearchRounded />} data-testid="vpd-aplicar">Filtrar</Button>
            <Button type="button" onClick={limparFiltros} data-testid="vpd-limpar">Limpar</Button>
          </Stack>
        </Stack>
      </Paper>

      {error && <Alert severity="error" data-testid="vpd-erro">{error}</Alert>}

      <Paper variant="outlined" sx={{ overflow: "auto" }}>
        {loading ? (
          <Stack alignItems="center" sx={{ py: 4 }} data-testid="vpd-carregando"><CircularProgress /></Stack>
        ) : (
          <>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 700 }}>ID</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Tarefa</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Lote</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
                  <TableCell sx={{ fontWeight: 700 }} align="right">Retries</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Criada em</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Atualizada em</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.length === 0 ? (
                  <TableRow data-testid="vpd-vazio">
                    <TableCell colSpan={7} sx={{ textAlign: "center", color: "text.secondary" }}>Nenhuma verificação pós-deploy registrada.</TableCell>
                  </TableRow>
                ) : rows.map((row, index) => {
                  const id = numero(row.id ?? index + 1)
                  const tarefas = Array.isArray(row.tarefas) ? row.tarefas : []
                  return (
                    <TableRow
                      key={String(row.id ?? index)}
                      hover
                      onClick={() => void selecionar(id)}
                      data-testid={`vpd-linha-${id}`}
                      selected={selectedId === id}
                      sx={{ cursor: "pointer" }}
                    >
                      <TableCell>{id}</TableCell>
                      <TableCell sx={{ maxWidth: 320 }}>
                        {tarefas.length === 0 ? "--" : tarefas.map((tarefa, tIndex) => {
                          const tarefaId = campo(tarefa as Row, "id", "id")
                          return tarefaId === null || tarefaId === undefined || tarefaId === "" ? (
                            <Typography key={tIndex} variant="body2">{rotuloTarefa(tarefa)}</Typography>
                          ) : (
                            <Button
                              key={tIndex}
                              size="small"
                              data-testid={`vpd-linha-tarefa-${id}-${tarefaId}`}
                              onClick={(event) => { event.stopPropagation(); abrirTarefaNoMapa(tarefaId) }}
                            >
                              {rotuloTarefa(tarefa)}
                            </Button>
                          )
                        })}
                      </TableCell>
                      <TableCell sx={{ whiteSpace: "nowrap" }}>{texto(row.batch_id)}</TableCell>
                      <TableCell><ChipStatus status={row.status} /></TableCell>
                      <TableCell align="right">{numero(row.retry_count)}</TableCell>
                      <TableCell sx={{ whiteSpace: "nowrap" }}>{formatarDataHora(row.created_at)}</TableCell>
                      <TableCell sx={{ whiteSpace: "nowrap" }}>{formatarDataHora(row.updated_at)}</TableCell>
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
              data-testid="vpd-paginacao"
            />
          </>
        )}
      </Paper>

      {(selectedId !== null) && (
        <Paper variant="outlined" sx={{ p: 2 }} data-testid="vpd-detalhe">
          {detailLoading ? (
            <Stack alignItems="center" sx={{ py: 3 }} data-testid="vpd-detalhe-carregando"><CircularProgress /></Stack>
          ) : detailError ? (
            <Alert severity="error" data-testid="vpd-detalhe-erro">{detailError}</Alert>
          ) : detail ? (
            <Stack spacing={2}>
              <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
                <Typography variant="h6">Verificação #{texto(detail.id ?? selectedId)}</Typography>
                <Button size="small" onClick={fecharDetalhe} data-testid="vpd-detalhe-fechar">Fechar</Button>
              </Stack>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center">
                <ChipStatus status={detail.status} />
                {naoParseavel && <Chip size="small" color="error" variant="outlined" label="não parseável" data-testid="vpd-badge-nao-parseavel" />}
                {manual && <Chip size="small" color="info" variant="outlined" label="verificação manual" data-testid="vpd-chip-manual" />}
                {mission !== null && <Chip size="small" label={`Missão: ${mission}`} data-testid="vpd-chip-missao" />}
                <Chip size="small" label={`Lote: ${texto(detail.batch_id)}`} />
                <Chip size="small" label={`Status do lote: ${texto(detail.batch_status)}`} />
                <Chip size="small" label={`Retries: ${numero(detail.retry_count)}`} />
                <Chip size="small" label={`Criada: ${formatarDataHora(detail.created_at)}`} />
                <Chip size="small" label={`Atualizada: ${formatarDataHora(detail.updated_at)}`} />
              </Stack>

              {healedNote !== null && (
                <Alert severity="info" data-testid="vpd-healed-note">
                  Texto do veredito reparado antes do parse: {healedNote}
                </Alert>
              )}

              <Box>
                <Typography variant="subtitle2">Tarefas do lote ({Array.isArray(detail.tarefas) ? detail.tarefas!.length : 0})</Typography>
                {Array.isArray(detail.tarefas) && detail.tarefas!.length > 0 ? (
                  <Stack spacing={0.5} sx={{ mt: 0.5 }}>
                    {detail.tarefas!.map((tarefa, tIndex) => {
                      const tarefaId = campo(tarefa as Row, "id", "id")
                      return tarefaId === null || tarefaId === undefined || tarefaId === "" ? (
                        <Typography key={tIndex} variant="body2">{rotuloTarefa(tarefa)}</Typography>
                      ) : (
                        <Button
                          key={tIndex}
                          size="small"
                          data-testid={`vpd-detalhe-tarefa-${tarefaId}`}
                          onClick={() => abrirTarefaNoMapa(tarefaId)}
                        >
                          {rotuloTarefa(tarefa)}
                        </Button>
                      )
                    })}
                  </Stack>
                ) : (
                  <Typography variant="body2" color="text.secondary">--</Typography>
                )}
              </Box>

              <Divider />
              <Box>
                <Typography variant="subtitle2">Veredito (resposta bruta do Monitor)</Typography>
                {manual ? (
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    Verificação manual registrada pelo PostDeployVerifier: sem resposta bruta (raw) para exibição.
                  </Typography>
                ) : detail.verdictParseError === true || verdict === null ? (
                  <Alert severity="warning" sx={{ mt: 0.5 }} data-testid="vpd-raw-invalido">
                    O JSON armazenado é inválido ou não é um objeto — o raw não pôde ser exibido.
                  </Alert>
                ) : (
                  <Box
                    component="pre"
                    data-testid="vpd-raw"
                    sx={{
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      bgcolor: "action.hover",
                      p: 1.5,
                      borderRadius: 1,
                      fontFamily: "monospace",
                      fontSize: 13,
                      mt: 0.5,
                      m: 0,
                    }}
                  >
                    {typeof verdict?.raw === "string" && verdict.raw !== "" ? verdict.raw : "--"}
                  </Box>
                )}
              </Box>

              <Box>
                <Typography variant="subtitle2">Achados ({findings.length})</Typography>
                {findings.length === 0 ? (
                  <Typography variant="body2" color="text.secondary" data-testid="vpd-findings-vazio">--</Typography>
                ) : (
                  <Table size="small" data-testid="vpd-findings">
                    <TableHead>
                      <TableRow>
                        <TableCell sx={{ fontWeight: 700 }}>Tarefa</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Severidade</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Descrição</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Evidência</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {findings.map((finding, fIndex) => (
                        <TableRow key={fIndex} data-testid={`vpd-finding-${fIndex}`}>
                          <TableCell sx={{ whiteSpace: "nowrap" }}>{texto(finding.taskId)}</TableCell>
                          <TableCell sx={{ whiteSpace: "nowrap" }}>{ROTULO_SEVERITY[String(finding.severity)] ?? texto(finding.severity)}</TableCell>
                          <TableCell sx={{ maxWidth: 360 }}>{texto(finding.description)}</TableCell>
                          <TableCell sx={{ maxWidth: 360 }}>{texto(finding.evidence)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </Box>

              <Divider />
              <Box>
                <Typography variant="subtitle2">Sessão do Console</Typography>
                <Typography variant="body2" data-testid="vpd-console-session">
                  {consoleSession !== null ? (
                    <Box component="a" href={consoleSession} target="_blank" rel="noreferrer" sx={{ color: "primary.main", wordBreak: "break-all" }}>
                      {consoleSession}
                    </Box>
                  ) : "--"}
                </Typography>
              </Box>

              <Box>
                <Typography variant="subtitle2">Auditoria do lote</Typography>
                <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap>
                  <Typography variant="body2">Branch base: {texto(detail.base_branch)}</Typography>
                  <Typography variant="body2" sx={{ fontFamily: "monospace" }}>Commit esperado: {texto(detail.expected_commit)}</Typography>
                  <Typography variant="body2">Início do lote: {formatarDataHora(detail.batch_started_at)}</Typography>
                  <Typography variant="body2">Fim do lote: {formatarDataHora(detail.batch_finished_at)}</Typography>
                </Stack>
              </Box>
            </Stack>
          ) : null}
        </Paper>
      )}
    </Stack>
  )
}

/** Badge 'não parseável': parseable===false OU JSON inválido (verdictParseError). */
function verdictParseErrorFlag(detail: VerificacaoDetalhe | null): boolean {
  if (!detail) return false
  if (detail.verdictParseError === true) return true
  const verdict = detail.verdict
  if (verdict === null || verdict === undefined) return false
  return verdict.parseable === false
}
