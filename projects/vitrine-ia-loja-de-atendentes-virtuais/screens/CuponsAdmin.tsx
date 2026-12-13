/**
 * CuponsAdmin — tela administrativa de cupons (tarefa 1269/S6 — C7).
 *
 * Duas abas no mesmo componentId (padrão das telas custom do projeto,
 * registrado em `screens/registry.ts` e referenciado pelo grupo "Cupons"
 * do config com roleFilter [admin, gerente, operador] para leitura):
 *
 *  1. FILA DE RESGATES — lista paginada (`listarFilaResgates`, filtro por
 *     status) com as três transições vigentes:
 *       aprovar (pendente → aprovado);
 *       recusar (pendente → recusado) com MOTIVO obrigatório (3–255,
 *         espelhando `vitrineCupomResgateRecusaSchema` — visível ao dono);
 *       marcar pago (aprovado → pago) COM UPLOAD DE COMPROVANTE via módulo
 *         de assets (`enviarComprovante` → `assetComprovanteId` obrigatório
 *         em `vitrineCupomResgatePagamentoSchema`).
 *  2. USOS POR CUPOM — `listarUsos(cupomId)` com o snapshot congelado de
 *     regras por uso, status do pedido consumidor e AÇÃO DE ESTORNO
 *     (`estornarPedido`, endpoint da S3/S5) que cancela os créditos da venda.
 *
 * Papel (C7/decisão do Alexandre): leitura [admin, gerente, operador]; as
 * AÇÕES DE ESCRITA (aprovar/recusar/marcar pago/estornar) são EXCLUSIVAS de
 * admin — o front espelha a guarda `Roles('admin')` do backend lendo
 * `useAuth().projeto?.perfil`. Identidade JAMAIS sai do payload: operador é
 * o `sub` do token, resolvido server-side. Todo HTTP passa pelos clientes
 * tipados do `packages/api-client` (a UI não faz fetch).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import {
  ApiClientError,
  VitrineAssinaturasAdminClient,
  VitrineCuponsAdminClient,
} from "@biblioteca-global/api-client"
import type {
  VitrineCupomResgateItem,
  VitrineCupomResgateStatus,
  VitrineCupomUsoItem,
} from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

export const componentId = "vitrine-cupons-admin"

const PAGE_SIZE = 20

/** Mesma régua do contrato `vitrineCupomResgateRecusaSchema` (3–255). */
const MOTIVO_RECUSA_MIN = 3
const MOTIVO_RECUSA_MAX = 255
/** Mesma régua do body de estorno (`motivo` 1–200, opcional). */
const MOTIVO_ESTORNO_MAX = 200

const ROTULO_STATUS: Record<VitrineCupomResgateStatus, string> = {
  pendente: "Pendente",
  aprovado: "Aprovado",
  pago: "Pago",
  recusado: "Recusado",
}

const CHIP_STATUS: Record<VitrineCupomResgateStatus, "warning" | "info" | "success" | "error"> = {
  pendente: "warning",
  aprovado: "info",
  pago: "success",
  recusado: "error",
}

function textoDoErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  if (erro instanceof Error) return erro.message
  return "Falha inesperada. Tente novamente."
}

/** Valor em centavos no formato BRL do cliente (mesma régua das telas irmã). */
export function formatarCentavos(centavos: number): string {
  return (centavos / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  })
}

export function formatarDataHora(iso: string | null | undefined): string {
  if (!iso) return "—"
  const data = new Date(iso)
  return Number.isNaN(data.getTime())
    ? iso
    : data.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })
}

type Aba = "fila" | "usos"

interface RascunhoRecusa {
  aberto: boolean
  alvo: VitrineCupomResgateItem | null
  motivo: string
}

interface RascunhoPagamento {
  aberto: boolean
  alvo: VitrineCupomResgateItem | null
  assetId: number | null
  assetNome: string
  enviandoAnexo: boolean
}

interface RascunhoEstorno {
  aberto: boolean
  alvo: VitrineCupomUsoItem | null
  motivo: string
}

const RECUSA_INICIAL: RascunhoRecusa = { aberto: false, alvo: null, motivo: "" }
const PAGAMENTO_INICIAL: RascunhoPagamento = {
  aberto: false,
  alvo: null,
  assetId: null,
  assetNome: "",
  enviandoAnexo: false,
}
const ESTORNO_INICIAL: RascunhoEstorno = { aberto: false, alvo: null, motivo: "" }

export default function CuponsAdmin(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  /** Espelho front da guarda `Roles('admin')` — escrita só para admin. */
  const podeEscrever = auth.projeto?.perfil === "admin"
  const admin = useMemo(
    () => (bundle ? new VitrineCuponsAdminClient(bundle.http) : undefined),
    [bundle],
  )
  // Upload do comprovante usa o MESMO módulo de assets já vigente na tela
  // de assinaturas (POST /vitrine/assinaturas/comprovantes → assetId).
  const assets = useMemo(
    () => (bundle ? new VitrineAssinaturasAdminClient(bundle.http) : undefined),
    [bundle],
  )

  const [aba, setAba] = useState<Aba>("fila")
  const [erro, setErro] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)

  // ── aba Fila de resgates ────────────────────────────────────────────────
  const [filtroStatus, setFiltroStatus] = useState<VitrineCupomResgateStatus | "">("")
  const [resgates, setResgates] = useState<VitrineCupomResgateItem[] | null>(null)
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [carregando, setCarregando] = useState(true)
  const [processandoId, setProcessandoId] = useState<number | null>(null)
  const [recusa, setRecusa] = useState<RascunhoRecusa>(RECUSA_INICIAL)
  const [pagamento, setPagamento] = useState<RascunhoPagamento>(PAGAMENTO_INICIAL)

  const carregarFila = useCallback(async () => {
    if (!admin) return
    setCarregando(true)
    setErro(null)
    try {
      const lista = await admin.listarFilaResgates({
        ...(filtroStatus !== "" ? { status: filtroStatus } : {}),
        page,
        pageSize: PAGE_SIZE,
      })
      setResgates(lista.itens)
      setTotal(lista.total)
    } catch (e) {
      setErro(textoDoErro(e))
      setResgates(null)
    } finally {
      setCarregando(false)
    }
  }, [admin, filtroStatus, page])

  useEffect(() => {
    if (aba === "fila") void carregarFila()
  }, [aba, carregarFila])

  // ── aba Usos ────────────────────────────────────────────────────────────
  const [cupomIdTexto, setCupomIdTexto] = useState("")
  const [usos, setUsos] = useState<VitrineCupomUsoItem[] | null>(null)
  const [usosTotal, setUsosTotal] = useState(0)
  const [usosPage, setUsosPage] = useState(1)
  const [carregandoUsos, setCarregandoUsos] = useState(false)
  const [estorno, setEstorno] = useState<RascunhoEstorno>(ESTORNO_INICIAL)
  const [estornando, setEstornando] = useState(false)

  const carregarUsos = useCallback(
    async (pagina: number) => {
      if (!admin) return
      const cupomId = Number(cupomIdTexto)
      if (!Number.isSafeInteger(cupomId) || cupomId <= 0) {
        setErro("Informe o ID do cupom (inteiro positivo).")
        return
      }
      setCarregandoUsos(true)
      setErro(null)
      try {
        const lista = await admin.listarUsos(cupomId, { page: pagina, pageSize: PAGE_SIZE })
        setUsos(lista.itens)
        setUsosTotal(lista.total)
        setUsosPage(pagina)
      } catch (e) {
        setErro(textoDoErro(e))
        setUsos(null)
      } finally {
        setCarregandoUsos(false)
      }
    },
    [admin, cupomIdTexto],
  )

  // ── ações (somente admin — espelho da guarda do backend) ────────────────

  const aprovar = async (item: VitrineCupomResgateItem) => {
    if (!admin || !podeEscrever) return
    setProcessandoId(item.resgateId)
    setErro(null)
    setOk(null)
    try {
      const atualizado = await admin.aprovarResgate(item.resgateId)
      setOk(`Resgate ${atualizado.resgateId} aprovado — faça o PIX manual e marque como pago com o comprovante.`)
      setResgates((lista) => (lista ? lista.map((r) => (r.resgateId === atualizado.resgateId ? atualizado : r)) : lista))
    } catch (e) {
      setErro(textoDoErro(e))
    } finally {
      setProcessandoId(null)
    }
  }

  const confirmarRecusa = async () => {
    if (!admin || !recusa.alvo) return
    const motivo = recusa.motivo.trim()
    if (motivo.length < MOTIVO_RECUSA_MIN) {
      setErro("O motivo da recusa é obrigatório (mínimo de 3 caracteres) — ele fica visível ao dono.")
      return
    }
    setProcessandoId(recusa.alvo.resgateId)
    setErro(null)
    try {
      const atualizado = await admin.recusarResgate({ resgateId: recusa.alvo.resgateId, motivo })
      setOk(`Resgate ${atualizado.resgateId} recusado com motivo registrado.`)
      setRecusa(RECUSA_INICIAL)
      setResgates((lista) => (lista ? lista.map((r) => (r.resgateId === atualizado.resgateId ? atualizado : r)) : lista))
    } catch (e) {
      setErro(textoDoErro(e))
    } finally {
      setProcessandoId(null)
    }
  }

  const anexarComprovante = async (arquivo: File | null) => {
    if (!assets || !arquivo) return
    setPagamento((p) => ({ ...p, enviandoAnexo: true }))
    try {
      const asset = await assets.enviarComprovante(arquivo)
      setPagamento((p) => ({
        ...p,
        enviandoAnexo: false,
        assetId: asset.assetId,
        assetNome: asset.nomeOriginal || arquivo.name,
      }))
    } catch (e) {
      setPagamento((p) => ({ ...p, enviandoAnexo: false }))
      setErro(`Comprovante não anexado: ${textoDoErro(e)}`)
    }
  }

  const confirmarPagamento = async () => {
    if (!admin || !pagamento.alvo) return
    if (pagamento.assetId === null) {
      setErro("Anexe o comprovante do PIX (upload via módulo de assets) antes de marcar como pago.")
      return
    }
    setProcessandoId(pagamento.alvo.resgateId)
    setErro(null)
    try {
      const atualizado = await admin.marcarResgatePago({
        resgateId: pagamento.alvo.resgateId,
        assetComprovanteId: pagamento.assetId,
      })
      setOk(`Resgate ${atualizado.resgateId} pago — comprovante visível ao dono no histórico.`)
      setPagamento(PAGAMENTO_INICIAL)
      setResgates((lista) => (lista ? lista.map((r) => (r.resgateId === atualizado.resgateId ? atualizado : r)) : lista))
    } catch (e) {
      setErro(textoDoErro(e))
    } finally {
      setProcessandoId(null)
    }
  }

  const confirmarEstorno = async () => {
    if (!admin || !estorno.alvo) return
    const motivo = estorno.motivo.trim()
    if (motivo.length > MOTIVO_ESTORNO_MAX) {
      setErro(`Motivo do estorno deve ter no máximo ${MOTIVO_ESTORNO_MAX} caracteres.`)
      return
    }
    setEstornando(true)
    setErro(null)
    try {
      const resposta = await admin.estornarPedido(estorno.alvo.pedidoId, {
        ...(motivo !== "" ? { motivo } : {}),
      })
      setOk(
        `Estorno do pedido ${resposta.pedidoId} registrado: ${resposta.cancelados} lançamento(s) de crédito cancelado(s). ${resposta.motivo}`,
      )
      setEstorno(ESTORNO_INICIAL)
      await carregarUsos(usosPage)
    } catch (e) {
      setErro(textoDoErro(e))
    } finally {
      setEstornando(false)
    }
  }

  return (
    <Stack spacing={2} sx={{ p: { xs: 1, md: 2 } }} data-testid="cupons-admin">
      <Box>
        <Typography variant="h5" fontWeight={800}>
          Cupons — resgates e usos
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Fila de resgates (aprovar → PIX manual → marcar pago com comprovante) e visão de usos
          por cupom com estorno de venda. {podeEscrever ? "" : "Perfil atual somente leitura — aprovações, pagamentos e estornos são exclusivos de admin."}
        </Typography>
      </Box>

      <Stack direction="row" spacing={1}>
        <Button
          variant={aba === "fila" ? "contained" : "outlined"}
          onClick={() => setAba("fila")}
          data-testid="aba-fila"
        >
          Fila de resgates
        </Button>
        <Button
          variant={aba === "usos" ? "contained" : "outlined"}
          onClick={() => setAba("usos")}
          data-testid="aba-usos"
        >
          Usos por cupom
        </Button>
      </Stack>

      {erro !== null && (
        <Alert severity="error" data-testid="alerta-erro" onClose={() => setErro(null)}>
          {erro}
        </Alert>
      )}
      {ok !== null && (
        <Alert severity="success" data-testid="alerta-sucesso" onClose={() => setOk(null)}>
          {ok}
        </Alert>
      )}

      {aba === "fila" && (
        <>
          <Stack direction="row" spacing={1} alignItems="center">
            <TextField
              select
              size="small"
              label="Status"
              value={filtroStatus}
              onChange={(e) => {
                setFiltroStatus(e.target.value as VitrineCupomResgateStatus | "")
                setPage(1)
              }}
              sx={{ minWidth: 180 }}
              inputProps={{ "data-testid": "filtro-status" }}
            >
              <MenuItem value="">Todos</MenuItem>
              <MenuItem value="pendente">Pendente</MenuItem>
              <MenuItem value="aprovado">Aprovado</MenuItem>
              <MenuItem value="pago">Pago</MenuItem>
              <MenuItem value="recusado">Recusado</MenuItem>
            </TextField>
            <Button size="small" onClick={() => void carregarFila()} data-testid="btn-recarregar">
              Atualizar
            </Button>
          </Stack>

          {carregando ? (
            <CircularProgress size={22} data-testid="carregando" />
          ) : resgates === null ? (
            <Alert severity="info" data-testid="fila-indisponivel">
              Não foi possível carregar a fila de resgates.
            </Alert>
          ) : resgates.length === 0 ? (
            <Typography variant="body2" color="text.secondary" data-testid="fila-vazia">
              Nenhum resgate {filtroStatus !== "" ? `com status “${ROTULO_STATUS[filtroStatus]}”` : "cadastrado"}.
            </Typography>
          ) : (
            <Card variant="outlined" sx={{ p: 1 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Resgate</TableCell>
                    <TableCell>Cupom</TableCell>
                    <TableCell align="right">Valor</TableCell>
                    <TableCell>Status</TableCell>
                    <TableCell>Solicitado</TableCell>
                    <TableCell>Recusa / Comprovante</TableCell>
                    <TableCell align="right">Ações</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {resgates.map((item) => (
                    <TableRow key={item.resgateId} data-testid={`resgate-${item.resgateId}`}>
                      <TableCell>#{item.resgateId}</TableCell>
                      <TableCell>
                        <strong>{item.codigoCupom}</strong>
                        <Typography variant="caption" display="block" color="text.secondary">
                          cupom {item.cupomId}
                        </Typography>
                      </TableCell>
                      <TableCell align="right" data-testid={`resgate-valor-${item.resgateId}`}>
                        {formatarCentavos(item.valorCentavos)}
                      </TableCell>
                      <TableCell>
                        <Chip
                          size="small"
                          label={ROTULO_STATUS[item.status]}
                          color={CHIP_STATUS[item.status]}
                          data-testid={`resgate-status-${item.resgateId}`}
                        />
                      </TableCell>
                      <TableCell>{formatarDataHora(item.solicitadoEm)}</TableCell>
                      <TableCell>
                        {item.motivoRecusa !== null && (
                          <Typography variant="caption" color="error" data-testid={`resgate-motivo-${item.resgateId}`}>
                            {item.motivoRecusa}
                          </Typography>
                        )}
                        {item.comprovanteAssetId !== null && (
                          <Typography variant="caption" data-testid={`resgate-comprovante-${item.resgateId}`}>
                            Comprovante: asset {item.comprovanteAssetId}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell align="right">
                        {!podeEscrever ? (
                          <Typography variant="caption" color="text.secondary">
                            somente admin
                          </Typography>
                        ) : processandoId === item.resgateId ? (
                          <CircularProgress size={16} />
                        ) : (
                          <Stack direction="row" spacing={1} justifyContent="flex-end">
                            {item.status === "pendente" && (
                              <>
                                <Button
                                  size="small"
                                  variant="contained"
                                  onClick={() => void aprovar(item)}
                                  data-testid={`btn-aprovar-${item.resgateId}`}
                                >
                                  Aprovar
                                </Button>
                                <Button
                                  size="small"
                                  variant="outlined"
                                  color="error"
                                  onClick={() => setRecusa({ aberto: true, alvo: item, motivo: "" })}
                                  data-testid={`btn-recusar-${item.resgateId}`}
                                >
                                  Recusar
                                </Button>
                              </>
                            )}
                            {item.status === "aprovado" && (
                              <Button
                                size="small"
                                variant="outlined"
                                onClick={() =>
                                  setPagamento({ ...PAGAMENTO_INICIAL, aberto: true, alvo: item })
                                }
                                data-testid={`btn-marcar-pago-${item.resgateId}`}
                              >
                                Marcar pago
                              </Button>
                            )}
                          </Stack>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <Stack direction="row" spacing={1} alignItems="center" sx={{ p: 1 }}>
                <Button
                  size="small"
                  disabled={page <= 1 || carregando}
                  onClick={() => setPage((p) => p - 1)}
                  data-testid="btn-pagina-anterior"
                >
                  Anterior
                </Button>
                <Typography variant="caption" data-testid="contador-fila">
                  Página {page} de {Math.max(1, Math.ceil(total / PAGE_SIZE))} · {total} resgate(s)
                </Typography>
                <Button
                  size="small"
                  disabled={page * PAGE_SIZE >= total || carregando}
                  onClick={() => setPage((p) => p + 1)}
                  data-testid="btn-proxima-pagina"
                >
                  Próxima
                </Button>
              </Stack>
            </Card>
          )}
        </>
      )}

      {aba === "usos" && (
        <>
          <Stack direction="row" spacing={1} alignItems="center">
            <TextField
              size="small"
              label="ID do cupom"
              value={cupomIdTexto}
              onChange={(e) => setCupomIdTexto(e.target.value.replace(/\D/g, ""))}
              sx={{ width: 160 }}
              inputProps={{ "data-testid": "campo-cupom-id", inputMode: "numeric" }}
            />
            <Button
              size="small"
              variant="contained"
              disabled={carregandoUsos || cupomIdTexto === ""}
              onClick={() => void carregarUsos(1)}
              data-testid="btn-carregar-usos"
            >
              {carregandoUsos ? "Carregando…" : "Ver usos"}
            </Button>
          </Stack>

          {!carregandoUsos && usos === null ? (
            <Typography variant="body2" color="text.secondary" data-testid="usos-instrucao">
              Informe o ID do cupom para ver os pedidos que o consumiram (regras congeladas no uso).
            </Typography>
          ) : carregandoUsos ? (
            <CircularProgress size={22} data-testid="carregando-usos" />
          ) : usos !== null && usos.length === 0 ? (
            <Typography variant="body2" color="text.secondary" data-testid="usos-vazio">
              Nenhum uso registrado para este cupom.
            </Typography>
          ) : usos !== null ? (
            <Card variant="outlined" sx={{ p: 1 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Uso</TableCell>
                    <TableCell>Pedido</TableCell>
                    <TableCell>Status do pedido</TableCell>
                    <TableCell align="right">Descontado</TableCell>
                    <TableCell>Snapshot do uso</TableCell>
                    <TableCell>Quando</TableCell>
                    <TableCell align="right">Ações</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {usos.map((uso) => (
                    <TableRow key={uso.usoId} data-testid={`uso-${uso.usoId}`}>
                      <TableCell>#{uso.usoId}</TableCell>
                      <TableCell data-testid={`uso-pedido-${uso.usoId}`}>#{uso.pedidoId}</TableCell>
                      <TableCell>{uso.statusPedido ?? "—"}</TableCell>
                      <TableCell align="right">{formatarCentavos(uso.valorDescontadoCentavos)}</TableCell>
                      <TableCell>
                        <Typography variant="caption" data-testid={`uso-snapshot-${uso.usoId}`}>
                          setup {uso.snapshotRegras.descontoSetupPct}% · mensalidade{" "}
                          {uso.snapshotRegras.descontoMensalidadePct}% por{" "}
                          {uso.snapshotRegras.duracaoMeses}m
                        </Typography>
                      </TableCell>
                      <TableCell>{formatarDataHora(uso.criadoEm)}</TableCell>
                      <TableCell align="right">
                        {!podeEscrever ? (
                          <Typography variant="caption" color="text.secondary">
                            somente admin
                          </Typography>
                        ) : (
                          <Button
                            size="small"
                            variant="outlined"
                            color="error"
                            onClick={() => setEstorno({ aberto: true, alvo: uso, motivo: "" })}
                            data-testid={`btn-estornar-${uso.pedidoId}`}
                          >
                            Estornar venda
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <Stack direction="row" spacing={1} alignItems="center" sx={{ p: 1 }}>
                <Button
                  size="small"
                  disabled={usosPage <= 1 || carregandoUsos}
                  onClick={() => void carregarUsos(usosPage - 1)}
                >
                  Anterior
                </Button>
                <Typography variant="caption">
                  Página {usosPage} de {Math.max(1, Math.ceil(usosTotal / PAGE_SIZE))} · {usosTotal} uso(s)
                </Typography>
                <Button
                  size="small"
                  disabled={usosPage * PAGE_SIZE >= usosTotal || carregandoUsos}
                  onClick={() => void carregarUsos(usosPage + 1)}
                >
                  Próxima
                </Button>
              </Stack>
            </Card>
          ) : null}
        </>
      )}

      {/* ── Dialog: recusar com motivo obrigatório ── */}
      <Dialog open={recusa.aberto} onClose={() => setRecusa(RECUSA_INICIAL)} fullWidth maxWidth="sm">
        <DialogTitle>Recusar resgate #{recusa.alvo?.resgateId ?? ""}</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5}>
            <Typography variant="body2" color="text.secondary">
              O motivo fica registrado e é visível ao dono no histórico de resgates.
            </Typography>
            <TextField
              label="Motivo da recusa"
              multiline
              minRows={3}
              fullWidth
              value={recusa.motivo}
              onChange={(e) =>
                setRecusa((r) => ({ ...r, motivo: e.target.value.slice(0, MOTIVO_RECUSA_MAX) }))
              }
              inputProps={{ "data-testid": "campo-motivo-recusa" }}
              helperText={`Obrigatório · ${MOTIVO_RECUSA_MIN}–${MOTIVO_RECUSA_MAX} caracteres`}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRecusa(RECUSA_INICIAL)} data-testid="btn-cancelar-recusa">
            Cancelar
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={processandoId !== null || recusa.motivo.trim().length < MOTIVO_RECUSA_MIN}
            onClick={() => void confirmarRecusa()}
            data-testid="btn-confirmar-recusa"
          >
            {processandoId !== null ? <CircularProgress size={16} /> : "Recusar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* ── Dialog: marcar pago com comprovante (upload via assets) ── */}
      <Dialog open={pagamento.aberto} onClose={() => setPagamento(PAGAMENTO_INICIAL)} fullWidth maxWidth="sm">
        <DialogTitle>Marcar resgate #{pagamento.alvo?.resgateId ?? ""} como pago</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5}>
            <Typography variant="body2" color="text.secondary">
              PIX no valor de {pagamento.alvo ? formatarCentavos(pagamento.alvo.valorCentavos) : "—"} feito
              manualmente. Anexe o comprovante — ele fica visível ao dono no histórico (módulo de assets).
            </Typography>
            <input
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.webp"
              onChange={(e) => void anexarComprovante(e.target.files?.[0] ?? null)}
              data-testid="input-comprovante"
            />
            {pagamento.enviandoAnexo && <CircularProgress size={20} data-testid="enviando-anexo" />}
            {pagamento.assetId !== null && (
              <Alert severity="success" data-testid="anexo-pronto">
                Comprovante anexado: {pagamento.assetNome} (asset {pagamento.assetId})
              </Alert>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPagamento(PAGAMENTO_INICIAL)} data-testid="btn-cancelar-pagamento">
            Cancelar
          </Button>
          <Button
            variant="contained"
            disabled={pagamento.assetId === null || processandoId !== null || pagamento.enviandoAnexo}
            onClick={() => void confirmarPagamento()}
            data-testid="btn-confirmar-pagamento"
          >
            {processandoId !== null ? <CircularProgress size={16} /> : "Marcar pago"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* ── Dialog: estorno da venda (cancela créditos do cupom) ── */}
      <Dialog open={estorno.aberto} onClose={() => setEstorno(ESTORNO_INICIAL)} fullWidth maxWidth="sm">
        <DialogTitle>Estornar venda do pedido #{estorno.alvo?.pedidoId ?? ""}</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5}>
            <Alert severity="warning">
              O estorno cancela os lançamentos de crédito do cupom gerados por esta venda
              (resgate já pago não é revertido automaticamente). Ação irreversível.
            </Alert>
            <TextField
              label="Motivo (opcional — registro de auditoria)"
              multiline
              minRows={2}
              fullWidth
              value={estorno.motivo}
              onChange={(e) =>
                setEstorno((r) => ({ ...r, motivo: e.target.value.slice(0, MOTIVO_ESTORNO_MAX) }))
              }
              inputProps={{ "data-testid": "campo-motivo-estorno" }}
              helperText={`Até ${MOTIVO_ESTORNO_MAX} caracteres`}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEstorno(ESTORNO_INICIAL)} data-testid="btn-cancelar-estorno">
            Cancelar
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={estornando || estorno.alvo === null}
            onClick={() => void confirmarEstorno()}
            data-testid="btn-confirmar-estorno"
          >
            {estornando ? <CircularProgress size={16} /> : "Estornar"}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  )
}
