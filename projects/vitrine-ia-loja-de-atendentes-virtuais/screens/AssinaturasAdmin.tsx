/**
 * AssinaturasAdmin — tela admin de assinaturas (tarefa 1268/S8 — R7).
 *
 * Mesmo padrão da tela-irmã `PlanosProdutoAdmin`: todo acesso à API passa
 * pelo `VitrineAssinaturasAdminClient` (api-client tipado; zero fetch/HTTP
 * direto na UI — regra da biblioteca). Mostra as assinaturas do projeto
 * (cliente, plano, ciclo, status, próxima cobrança, meses pagos, valor do
 * ciclo e devido) com filtro de atrasadas, e expõe as três ações do ciclo de
 * vida:
 *
 * - **Lançar pagamento (PIX avulso)** — modal com valor/data/motivo
 *   (auditável) e comprovante opcional (upload via módulo de assets ANTES do
 *   lançamento; o `assetId` volta anexado). Mesma competência já lançada →
 *   o 409 da API aparece literal no Alert — sem inventar dado;
 * - **Cancelar assinatura** (rota admin da S7) com confirmação explícita;
 * - reativação é efeito colateral server-side (lançamento em pedido
 *   inadimplente ⇒ status 'ativa' + console reativado; nenhum fetch aqui).
 *
 * Valores em centavos como em toda a plataforma (29700 = R$ 297,00); o preço
 * exibido vem do join core (pricing-ssot) e é rotulado como exibição.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import AddRounded from "@mui/icons-material/AddRounded"
import BlockRounded from "@mui/icons-material/BlockRounded"
import { ApiClientError, VitrineAssinaturasAdminClient } from "@biblioteca-global/api-client"
import type { VitrineAssinaturaAdminItem } from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"

export const componentId = "vitrine-assinaturas-admin"

/** Mensagem legível de erro da API (ApiClientError preserva message do back). */
function textoDoErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  return "Falha inesperada ao falar com a API. Tente novamente."
}

function formatarCentavos(centavos: number | null): string {
  if (centavos === null) return "—"
  return (centavos / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  })
}

function formatarData(iso: string | null): string {
  if (!iso) return "—"
  const data = new Date(iso)
  return Number.isNaN(data.getTime())
    ? "—"
    : data.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })
}

interface RascunhoLancamento {
  aberto: boolean
  valorCentavos: string
  dataPagamento: string
  motivo: string
  instalamento: string
  referenciaMes: string
  enviandoAnexo: boolean
  assetId: number | null
  assetNome: string | null
}

const RASCUNHO_INICIAL: RascunhoLancamento = {
  aberto: false,
  valorCentavos: "",
  dataPagamento: "",
  motivo: "",
  instalamento: "",
  referenciaMes: "",
  enviandoAnexo: false,
  assetId: null,
  assetNome: null,
}

const CHIP_STATUS: Record<string, { rotulo: string; cor: "success" | "warning" | "error" | "default" | "info" }> = {
  ativa: { rotulo: "Ativa", cor: "success" },
  inadimplente: { rotulo: "Inadimplente", cor: "error" },
  cancelada: { rotulo: "Cancelada", cor: "default" },
  expirada: { rotulo: "Expirada", cor: "warning" },
}

export default function AssinaturasAdmin() {
  const bundle = useApi()
  const cliente = useMemo(
    () => (bundle ? new VitrineAssinaturasAdminClient(bundle.http) : undefined),
    [bundle],
  )

  const [itens, setItens] = useState<VitrineAssinaturaAdminItem[] | null>(null)
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [somenteAtrasadas, setSomenteAtrasadas] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [lancamento, setLancamento] = useState<RascunhoLancamento>(RASCUNHO_INICIAL)
  const [pedidoAlvo, setPedidoAlvo] = useState<VitrineAssinaturaAdminItem | null>(null)
  const [salvando, setSalvando] = useState(false)
  const [cancelandoId, setCancelandoId] = useState<number | null>(null)
  const [confirmarCancelamento, setConfirmarCancelamento] = useState<VitrineAssinaturaAdminItem | null>(null)

  const PAGE_SIZE = 20

  const carregar = useCallback(async () => {
    if (!cliente) return
    setCarregando(true)
    setErro(null)
    try {
      const lista = await cliente.listarAssinaturas({ page, pageSize: PAGE_SIZE, somenteAtrasadas })
      setItens(lista.itens)
      setTotal(lista.total)
    } catch (e) {
      setErro(textoDoErro(e))
      setItens(null)
    } finally {
      setCarregando(false)
    }
  }, [cliente, page, somenteAtrasadas])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ── Ações ────────────────────────────────────────────────────────────────

  const abrirLancamento = (item: VitrineAssinaturaAdminItem) => {
    setPedidoAlvo(item)
    setLancamento({
      ...RASCUNHO_INICIAL,
      aberto: true,
      valorCentavos: item.valorCicloCentavos !== null ? String(item.valorCicloCentavos) : "",
      motivo: "",
    })
  }

  const fecharLancamento = () => {
    setLancamento(RASCUNHO_INICIAL)
    setPedidoAlvo(null)
  }

  const anexarComprovante = async (arquivo: File | null) => {
    if (!cliente || !arquivo) return
    setLancamento((l) => ({ ...l, enviandoAnexo: true }))
    try {
      const asset = await cliente.enviarComprovante(arquivo)
      setLancamento((l) => ({
        ...l,
        enviandoAnexo: false,
        assetId: asset.assetId,
        assetNome: asset.nomeOriginal || arquivo.name,
      }))
    } catch (e) {
      setLancamento((l) => ({ ...l, enviandoAnexo: false }))
      setErro(`Comprovante não anexado: ${textoDoErro(e)}`)
    }
  }

  const confirmarLancamento = async () => {
    if (!cliente || !pedidoAlvo) return
    const valor = Number(lancamento.valorCentavos)
    if (!Number.isSafeInteger(valor) || valor <= 0) {
      setErro("Informe o valor do ciclo em centavos (inteiro positivo — 29700 = R$ 297,00).")
      return
    }
    if (lancamento.motivo.trim().length < 3) {
      setErro("Descreva o motivo do lançamento (auditoria obrigatória).")
      return
    }
    setSalvando(true)
    setErro(null)
    try {
      const resposta = await cliente.lancarPagamentoManual({
        pedidoId: pedidoAlvo.pedidoId,
        valorCentavos: valor,
        motivo: lancamento.motivo.trim(),
        ...(lancamento.dataPagamento
          ? { dataPagamento: new Date(lancamento.dataPagamento).toISOString() }
          : {}),
        ...(lancamento.instalamento.trim()
          ? { instalamento: Number(lancamento.instalamento) }
          : {}),
        ...(lancamento.referenciaMes.trim()
          ? { referenciaMes: lancamento.referenciaMes.trim() }
          : {}),
        ...(lancamento.assetId !== null ? { assetComprovanteId: lancamento.assetId } : {}),
      })
      setOk(
        resposta.mensagem +
          (resposta.reativacaoAcionada
            ? " Assinatura reativada e atendente em reativação automática."
            : ""),
      )
      fecharLancamento()
      await carregar()
    } catch (e) {
      setErro(textoDoErro(e))
    } finally {
      setSalvando(false)
    }
  }

  const confirmarCancelamentoAction = async () => {
    if (!cliente || !confirmarCancelamento) return
    setCancelandoId(confirmarCancelamento.pedidoId)
    setErro(null)
    try {
      const resposta = await cliente.cancelarAssinatura(confirmarCancelamento.pedidoId)
      setOk(resposta.mensagem)
      setConfirmarCancelamento(null)
      await carregar()
    } catch (e) {
      setErro(textoDoErro(e))
    } finally {
      setCancelandoId(null)
    }
  }

  // ── Render ───────────────────────────────────────────────────────────────

  if (!bundle || !cliente) {
    return (
      <Box data-testid="assinaturas-sem-sessao" p={2}>
        <Alert severity="info">
          Sessão necessária — abra esta tela pelo sistema da Vitrine IA autenticado.
        </Alert>
      </Box>
    )
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <Stack spacing={2} data-testid="assinaturas-admin" sx={{ p: { xs: 1, md: 2 } }}>
      <Box>
        <Typography variant="h5">Assinaturas — recorrência e lançamentos</Typography>
        <Typography variant="body2" color="text.secondary">
          Clientes com pagamento recorrente. Atrasada = inadimplente ou próxima cobrança vencida.
          PIX avulso recebido fora do provedor entra pelo botão «Lançar» (valor em centavos,
          motivo e comprovante auditáveis). Preço exibido vem do core (fonte única).
        </Typography>
      </Box>

      {erro && <Alert severity="error" data-testid="alerta-erro">{erro}</Alert>}
      {ok && <Alert severity="success" data-testid="alerta-sucesso" onClose={() => setOk(null)}>{ok}</Alert>}

      <Paper sx={{ p: 2 }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" mb={1} flexWrap="wrap" gap={1}>
          <FormControlLabel
            control={
              <Checkbox
                checked={somenteAtrasadas}
                onChange={(_, v) => {
                  setSomenteAtrasadas(v)
                  setPage(1)
                }}
                data-testid="filtro-atrasadas"
              />
            }
            label="Somente atrasadas"
          />
          <Button variant="outlined" onClick={() => void carregar()} data-testid="btn-recarregar">
            Atualizar
          </Button>
        </Stack>

        {carregando ? (
          <CircularProgress data-testid="carregando" />
        ) : !itens || itens.length === 0 ? (
          <Typography variant="body2" color="text.secondary" data-testid="lista-vazia">
            {somenteAtrasadas
              ? "Nenhuma assinatura atrasada neste momento."
              : "Nenhum pedido com assinatura de recorrência ainda."}
          </Typography>
        ) : (
          <Box sx={{ overflowX: "auto" }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Cliente</TableCell>
                  <TableCell>Plano</TableCell>
                  <TableCell>Ciclo</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell align="right">Meses pagos</TableCell>
                  <TableCell>Próxima cobrança</TableCell>
                  <TableCell align="right">Valor ciclo</TableCell>
                  <TableCell align="right">Devido</TableCell>
                  <TableCell align="right">Ações</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {itens.map((item) => {
                  const chip =
                    item.statusAssinatura === null
                      ? { rotulo: "Sem ciclo", cor: "info" as const }
                      : (CHIP_STATUS[item.statusAssinatura] ?? { rotulo: item.statusAssinatura, cor: "default" as const })
                  return (
                    <TableRow key={item.pedidoId} data-testid={`linha-${String(item.pedidoId)}`}>
                      <TableCell>
                        <Typography variant="body2" fontWeight={600}>{item.nomeNegocio}</Typography>
                        <Typography variant="caption" color="text.secondary">
                          {item.nomeContato} · {item.email}
                        </Typography>
                      </TableCell>
                      <TableCell>{item.planoNome}</TableCell>
                      <TableCell>{item.ciclo === "anual" ? "Anual" : "Mensal"}</TableCell>
                      <TableCell>
                        <Chip size="small" label={chip.rotulo} color={chip.cor === "info" ? "default" : chip.cor} data-testid={`chip-status-${String(item.pedidoId)}`} />
                        {item.atrasada && (
                          <Chip
                            size="small"
                            label="Atrasada"
                            color="error"
                            variant="outlined"
                            sx={{ ml: 0.5 }}
                            data-testid={`chip-atrasada-${String(item.pedidoId)}`}
                          />
                        )}
                      </TableCell>
                      <TableCell align="right">{item.mesesPagos}</TableCell>
                      <TableCell>{formatarData(item.proximaCobranca)}</TableCell>
                      <TableCell align="right">{formatarCentavos(item.valorCicloCentavos)}</TableCell>
                      <TableCell align="right">
                        {item.atrasada ? (
                          <Typography variant="body2" color="error" fontWeight={700}>
                            {formatarCentavos(item.valorDevidoCentavos)}
                          </Typography>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell align="right">
                        <Button
                          size="small"
                          variant="outlined"
                          startIcon={<AddRounded />}
                          onClick={() => abrirLancamento(item)}
                          disabled={
                            item.statusAssinatura === "cancelada" ||
                            item.statusAssinatura === "expirada" ||
                            item.statusAssinatura === null
                          }
                          data-testid={`btn-lancar-${String(item.pedidoId)}`}
                        >
                          Lançar
                        </Button>
                        {item.statusAssinatura === "ativa" || item.statusAssinatura === "inadimplente" ? (
                          <Button
                            size="small"
                            color="error"
                            startIcon={<BlockRounded />}
                            onClick={() => setConfirmarCancelamento(item)}
                            sx={{ ml: 1 }}
                            data-testid={`btn-cancelar-${String(item.pedidoId)}`}
                          >
                            Cancelar
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <Stack direction="row" alignItems="center" justifyContent="space-between" mt={1}>
              <Typography variant="body2" color="text.secondary">
                {total} assinatura{total === 1 ? "" : "s"} · página {page} de {totalPages}
              </Typography>
              <Stack direction="row" spacing={1}>
                <Button size="small" disabled={page <= 1 || carregando} onClick={() => setPage((p) => p - 1)} data-testid="btn-pagina-anterior">
                  Anterior
                </Button>
                <Button
                  size="small"
                  disabled={page >= totalPages || carregando}
                  onClick={() => setPage((p) => p + 1)}
                  data-testid="btn-proxima-pagina"
                >
                  Próxima
                </Button>
              </Stack>
            </Stack>
          </Box>
        )}
      </Paper>

      {/* ==================== Modal de lançamento manual ==================== */}
      <Dialog open={lancamento.aberto} onClose={salvando ? undefined : fecharLancamento} maxWidth="sm" fullWidth>
        <DialogTitle>
          Lançar pagamento manual — {pedidoAlvo?.nomeNegocio ?? ""} (ciclo{" "}
          {pedidoAlvo ? pedidoAlvo.mesesPagos + 1 : "?"} em aberto)
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2} pt={0.5}>
            <Typography variant="body2" color="text.secondary">
              PIX avulso recebido fora do provedor. O mês em aberto é deduzido do razão
              (máximo lançado + 1) e o estado da assinatura avança sem chamar o gateway.
            </Typography>
            <TextField
              label="Valor (centavos)"
              helperText="Inteiro positivo. 29700 = R$ 297,00"
              value={lancamento.valorCentavos}
              onChange={(e) => setLancamento((l) => ({ ...l, valorCentavos: e.target.value }))}
              inputProps={{ inputMode: "numeric" }}
              fullWidth
              required
              data-testid="campo-valor"
            />
            <TextField
              label="Motivo (auditoria)"
              helperText="Ex.: PIX avulso recebido em 10/12 — banco caiu no dia da cobrança"
              value={lancamento.motivo}
              onChange={(e) => setLancamento((l) => ({ ...l, motivo: e.target.value }))}
              multiline
              minRows={2}
              fullWidth
              required
              data-testid="campo-motivo"
            />
            <TextField
              label="Data do pagamento"
              type="datetime-local"
              value={lancamento.dataPagamento}
              onChange={(e) => setLancamento((l) => ({ ...l, dataPagamento: e.target.value }))}
              InputLabelProps={{ shrink: true }}
              fullWidth
              data-testid="campo-data"
            />
            <Stack direction={{ xs: "column", md: "row" }} spacing={2}>
              <TextField
                label="Ciclo (opcional)"
                helperText="Vazio = ciclo em aberto calculado pela API"
                value={lancamento.instalamento}
                onChange={(e) => setLancamento((l) => ({ ...l, instalamento: e.target.value }))}
                inputProps={{ inputMode: "numeric" }}
                sx={{ flex: 1 }}
                data-testid="campo-instalamento"
              />
              <TextField
                label="Competência AAAA-MM (opcional)"
                helperText="Vazio = mês da data"
                value={lancamento.referenciaMes}
                onChange={(e) => setLancamento((l) => ({ ...l, referenciaMes: e.target.value }))}
                sx={{ flex: 1 }}
                data-testid="campo-referencia"
              />
            </Stack>
            <Box>
              <Button
                variant="outlined"
                component="label"
                disabled={lancamento.enviandoAnexo}
                data-testid="campo-comprovante"
              >
                {lancamento.enviandoAnexo
                  ? "Enviando comprovante…"
                  : lancamento.assetNome
                    ? `Comprovante: ${lancamento.assetNome} ✓ (trocar)`
                    : "Anexar comprovante (PNG/JPEG/WebP/PDF)"}
                <input
                  hidden
                  type="file"
                  data-testid="input-comprovante-arquivo"
                  accept="image/png,image/jpeg,image/webp,application/pdf"
                  onChange={(e) => void anexarComprovante(e.target.files?.[0] ?? null)}
                />
              </Button>
              {lancamento.assetId !== null && (
                <Typography variant="caption" display="block" color="text.secondary">
                  Asset {lancamento.assetId} registrado no acervo do projeto.
                </Typography>
              )}
            </Box>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={fecharLancamento} disabled={salvando}>
            Fechar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarLancamento()}
            disabled={salvando || lancamento.enviandoAnexo}
            data-testid="btn-confirmar-lancamento"
          >
            {salvando ? "Lançando…" : "Lançar pagamento"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* ==================== Confirmação de cancelamento (R6/S7) ==================== */}
      <Dialog
        open={confirmarCancelamento !== null}
        onClose={cancelandoId !== null ? undefined : () => setConfirmarCancelamento(null)}
      >
        <DialogTitle>Cancelar assinatura de {confirmarCancelamento?.nomeNegocio ?? ""}?</DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            Isso encerra as renovações no provedor de pagamento. O atendente provisionado
            NÃO é excluído e os ciclos já pagos seguem válidos até o fim (sem estorno).
            Para reabrir cobrança depois, use «Lançar».
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmarCancelamento(null)} disabled={cancelandoId !== null}>
            Voltar
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => void confirmarCancelamentoAction()}
            disabled={cancelandoId !== null}
            data-testid="btn-confirmar-cancelamento"
          >
            {cancelandoId !== null ? "Cancelando assinatura…" : "Confirmar cancelamento"}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  )
}
