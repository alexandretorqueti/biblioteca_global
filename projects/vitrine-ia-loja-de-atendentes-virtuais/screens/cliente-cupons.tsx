/**
 * ClienteCupons — tela custom «Cupons» do ambiente administrativo do CLIENTE
 * da vitrine (tarefa "Vitrine IA — Cupons de desconto com redistribuição e
 * resgate", subtarefa 6 — C6).
 *
 * Área do DONO de cupons (perfil `visualizador`, grupo "Cliente" do config):
 * meus cupons, saldo disponível/total (SEMPRE derivado do ledger — nunca
 * coluna mutável), extrato detalhado (venda geradora, tipo, mês, valor,
 * liberação), previsão de liberação (vesting), chave PIX editável e
 * solicitação de resgate (≤ saldo disponível, validação client-side
 * espelhando o contrato strict) + histórico de resgates com comprovante
 * quando pago (acesso via assets do projeto).
 *
 * Identidade NUNCA sai da tela: as rotas (`/vitrine/cliente/cupons[...]`)
 * resolvem o dono pelo `sub` do token — nenhum usuarioId/cupom de terceiro
 * atravessa o payload (cupom alheio responde 404 honesto no servidor).
 * Transporte: exclusivamente `VitrineClienteCuponsClient`
 * (packages/api-client — única camada HTTP) via bundle autenticado do
 * projeto (`useApi`) — zero fetch direto na UI, como em
 * `cliente-treinamento.tsx`.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  Divider,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import {
  ApiClientError,
  VitrineClienteCuponsClient,
} from "@biblioteca-global/api-client"
import {
  isValidChavePix,
  type VitrineCupomExtratoItem,
  type VitrineCupomMeuItem,
  type VitrineCupomResgateItem,
  type VitrineCupomSaldo,
} from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"

export const componentId = "vitrine-cliente-cupons"

/** Mensagem legível de erro da API (ApiClientError preserva message do back). */
function mensagemErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  if (erro instanceof Error) return erro.message
  return "Falha inesperada"
}

/** Centavos → BRL pt-BR (29700 → "R$ 297,00"). */
export function formatarCentavos(centavos: number): string {
  return (centavos / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  })
}

/** ISO → data/hora pt-BR ("—" quando inválido/ausente). */
export function formatarDataHora(iso: string | null | undefined): string {
  if (!iso) return "—"
  const data = new Date(iso)
  return Number.isNaN(data.getTime()) ? "—" : data.toLocaleString("pt-BR")
}

/** Rótulo do status do resgate (enum do contrato shared). */
export const ROTULO_STATUS_RESGATE: Record<
  VitrineCupomResgateItem["status"],
  { rotulo: string; cor: "default" | "info" | "success" | "warning" | "error" }
> = {
  pendente: { rotulo: "Pendente", cor: "warning" },
  aprovado: { rotulo: "Aprovado", cor: "info" },
  pago: { rotulo: "Pago", cor: "success" },
  recusado: { rotulo: "Recusado", cor: "error" },
}

/** Rótulo do tipo de crédito do extrato. */
const ROTULO_TIPO_CREDITO: Record<VitrineCupomExtratoItem["tipo"], string> = {
  setup: "Implantação",
  mensalidade: "Mensalidade",
}

/** Rótulo do status do crédito no extrato. */
const ROTULO_STATUS_CREDITO: Record<VitrineCupomExtratoItem["status"], string> = {
  ativo: "Ativo",
  cancelado: "Cancelado",
}

/** Centavos digitados → inteiro positivo; null quando inválido. */
export function parseCentavos(valor: string): number | null {
  const numero = Number(valor.trim())
  if (!Number.isSafeInteger(numero) || numero <= 0) return null
  return numero
}

interface FormularioResgate {
  aberto: boolean
  cupomId: number | null
  valorCentavos: string
  enviando: boolean
}

const RESGATE_INICIAL: FormularioResgate = {
  aberto: false,
  cupomId: null,
  valorCentavos: "",
  enviando: false,
}

export default function ClienteCupons(): ReactNode {
  const bundle = useApi()
  const cliente = useMemo(
    () => (bundle ? new VitrineClienteCuponsClient(bundle.http) : undefined),
    [bundle],
  )

  const [cupons, setCupons] = useState<VitrineCupomMeuItem[]>([])
  const [saldos, setSaldos] = useState<Map<number, VitrineCupomSaldo>>(new Map())
  const [extrato, setExtrato] = useState<VitrineCupomExtratoItem[]>([])
  const [resgates, setResgates] = useState<VitrineCupomResgateItem[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erro, setErro] = useState<string | null>(null)
  const [sucesso, setSucesso] = useState<string | null>(null)

  // Chave PIX em edição (por cupom).
  const [chavesPix, setChavesPix] = useState<Map<number, string>>(new Map())
  const [salvandoChave, setSalvandoChave] = useState<number | null>(null)

  // Formulário de resgate.
  const [resgate, setResgate] = useState<FormularioResgate>(RESGATE_INICIAL)

  const carregarTudo = useCallback(async (): Promise<void> => {
    if (!cliente) {
      setCarregando(false)
      setErro("Sessão indisponível — faça login novamente.")
      return
    }
    setCarregando(true)
    setErro(null)
    try {
      const [minhaLista, meusExtratos, historico] = await Promise.all([
        cliente.listarMeusCupons(),
        cliente.listarExtrato({ pageSize: 100 }),
        cliente.listarResgates(),
      ])
      setCupons(minhaLista.itens)
      setExtrato(meusExtratos.itens)
      setResgates(historico.itens)
      // Saldos derivados de cada cupom (ledger — nunca coluna mutável).
      const saldosNovos = new Map<number, VitrineCupomSaldo>()
      for (const cupom of minhaLista.itens) {
        try {
          saldosNovos.set(cupom.cupomId, await cliente.obterSaldo(cupom.cupomId))
        } catch {
          // Cupom sem saldo legível (anomalia) — a tela mostra o que vier.
        }
      }
      setSaldos(saldosNovos)
      setChavesPix(
        new Map(minhaLista.itens.map((c) => [c.cupomId, c.chavePix ?? ""])),
      )
    } catch (falha: unknown) {
      setErro(mensagemErro(falha))
    } finally {
      setCarregando(false)
    }
  }, [cliente])

  useEffect(() => {
    void carregarTudo()
  }, [carregarTudo])

  const salvarChavePix = async (cupom: VitrineCupomMeuItem): Promise<void> => {
    if (!cliente) return
    const chave = (chavesPix.get(cupom.cupomId) ?? "").trim()
    setErro(null)
    if (chave === "") {
      // Remoção explícita (contrato aceita null).
      setSalvandoChave(cupom.cupomId)
      try {
        await cliente.atualizarChavePix(cupom.cupomId, null)
        setSucesso(`Chave PIX do cupom ${cupom.codigo} removida.`)
        await carregarTudo()
      } catch (falha: unknown) {
        setErro(mensagemErro(falha))
      } finally {
        setSalvandoChave(null)
      }
      return
    }
    if (!isValidChavePix(chave)) {
      setErro(
        "Chave PIX inválida: use e-mail, CPF (11 dígitos), CNPJ (14 dígitos), telefone E.164, EVP ou UUID.",
      )
      return
    }
    setSalvandoChave(cupom.cupomId)
    try {
      await cliente.atualizarChavePix(cupom.cupomId, chave)
      setSucesso(`Chave PIX do cupom ${cupom.codigo} salva.`)
      await carregarTudo()
    } catch (falha: unknown) {
      setErro(mensagemErro(falha))
    } finally {
      setSalvandoChave(null)
    }
  }

  const abrirResgate = (cupomId: number): void => {
    setSucesso(null)
    setErro(null)
    setResgate({ aberto: true, cupomId, valorCentavos: "", enviando: false })
  }

  const fecharResgate = (): void => setResgate(RESGATE_INICIAL)

  const confirmarResgate = async (): Promise<void> => {
    if (!cliente || resgate.cupomId === null) return
    const valor = parseCentavos(resgate.valorCentavos)
    if (valor === null) {
      setErro("Informe o valor do resgate em centavos (inteiro positivo — 4000 = R$ 40,00).")
      return
    }
    const saldo = saldos.get(resgate.cupomId)
    // Validação client-side ESPELHANDO o contrato/serviço: valor ≤ saldo
    // disponível (a trava definitiva é transacional no servidor).
    if (saldo !== undefined && valor > saldo.saldoDisponivelCentavos) {
      setErro(
        `Valor do resgate excede o saldo disponível (${formatarCentavos(saldo.saldoDisponivelCentavos)}).`,
      )
      return
    }
    setResgate((r) => ({ ...r, enviando: true }))
    setErro(null)
    try {
      await cliente.solicitarResgate({ cupomId: resgate.cupomId, valorCentavos: valor })
      setSucesso("Resgate solicitado — a Global analisa e paga o PIX manualmente.")
      fecharResgate()
      await carregarTudo()
    } catch (falha: unknown) {
      setErro(mensagemErro(falha))
    } finally {
      setResgate((r) => ({ ...r, enviando: false }))
    }
  }

  if (!bundle || !cliente) {
    return (
      <Box data-testid="cupons-sem-sessao" p={2}>
        <Alert severity="info">
          Sessão necessária — abra esta tela pelo sistema da Vitrine IA autenticado.
        </Alert>
      </Box>
    )
  }

  return (
    <Stack spacing={2} data-testid="cliente-cupons" sx={{ p: { xs: 1, md: 2 } }}>
      <Box>
        <Typography variant="h5">Meus cupons</Typography>
        <Typography variant="body2" color="text.secondary">
          Seus cupons de indicação: saldo derivado dos lançamentos (liberação por
          vesting), extrato detalhado, chave PIX para resgate e histórico. O
          pagamento do resgate é manual — aprovado, a Global faz o PIX e anexa o
          comprovante.
        </Typography>
      </Box>

      {erro && (
        <Alert severity="error" data-testid="alerta-erro" onClose={() => setErro(null)}>
          {erro}
        </Alert>
      )}
      {sucesso && (
        <Alert severity="success" data-testid="alerta-sucesso" onClose={() => setSucesso(null)}>
          {sucesso}
        </Alert>
      )}

      {carregando ? (
        <CircularProgress data-testid="carregando" />
      ) : cupons.length === 0 ? (
        <Typography variant="body2" color="text.secondary" data-testid="lista-vazia">
          Você ainda não é dono de nenhum cupom.
        </Typography>
      ) : (
        cupons.map((cupom) => {
          const saldo = saldos.get(cupom.cupomId)
          return (
            <Card key={cupom.cupomId} variant="outlined" sx={{ p: 2 }} data-testid={`cupom-${cupom.cupomId}`}>
              <Stack spacing={1.5}>
                <Stack direction="row" alignItems="center" spacing={1} flexWrap="wrap" gap={1}>
                  <Typography variant="subtitle1" fontWeight={700} data-testid={`cupom-codigo-${cupom.cupomId}`}>
                    {cupom.codigo}
                  </Typography>
                  <Chip
                    size="small"
                    label={cupom.status === "ativo" ? "Ativo" : "Inativo"}
                    color={cupom.status === "ativo" ? "success" : "default"}
                    data-testid={`cupom-status-${cupom.cupomId}`}
                  />
                  <Chip
                    size="small"
                    variant="outlined"
                    label={`${cupom.descontoSetupPct}% setup · ${cupom.descontoMensalidadePct}% mensalidade · ${cupom.duracaoMeses}m`}
                    data-testid={`cupom-regras-${cupom.cupomId}`}
                  />
                  <Chip
                    size="small"
                    variant="outlined"
                    label={`${cupom.usosCount} uso${cupom.usosCount === 1 ? "" : "s"}${cupom.maxUsos !== null ? ` / ${cupom.maxUsos}` : ""}`}
                    data-testid={`cupom-usos-${cupom.cupomId}`}
                  />
                </Stack>

                <Stack direction="row" spacing={3} flexWrap="wrap" gap={2}>
                  <Box>
                    <Typography variant="caption" color="text.secondary">
                      Saldo disponível
                    </Typography>
                    <Typography variant="h6" fontWeight={700} data-testid={`cupom-saldo-disponivel-${cupom.cupomId}`}>
                      {formatarCentavos(saldo?.saldoDisponivelCentavos ?? cupom.saldoDisponivelCentavos)}
                    </Typography>
                  </Box>
                  <Box>
                    <Typography variant="caption" color="text.secondary">
                      Saldo total
                    </Typography>
                    <Typography variant="body1" data-testid={`cupom-saldo-total-${cupom.cupomId}`}>
                      {formatarCentavos(saldo?.saldoTotalCentavos ?? cupom.saldoTotalCentavos)}
                    </Typography>
                  </Box>
                  {saldo !== null && saldo !== undefined && saldo.proximaLiberacaoEm !== null && (
                    <Box>
                      <Typography variant="caption" color="text.secondary">
                        Próxima liberação
                      </Typography>
                      <Typography variant="body1" data-testid={`cupom-proxima-liberacao-${cupom.cupomId}`}>
                        {formatarDataHora(saldo.proximaLiberacaoEm)}
                      </Typography>
                    </Box>
                  )}
                </Stack>

                <Divider />

                {/* Chave PIX editável (dono). */}
                <Stack direction="row" spacing={1} alignItems="flex-start">
                  <TextField
                    label="Chave PIX para resgate"
                    value={chavesPix.get(cupom.cupomId) ?? ""}
                    onChange={(e) =>
                      setChavesPix((atual) => {
                        const proximo = new Map(atual)
                        proximo.set(cupom.cupomId, e.target.value)
                        return proximo
                      })
                    }
                    size="small"
                    fullWidth
                    inputProps={{ "data-testid": `campo-chave-pix-${cupom.cupomId}` }}
                    helperText="E-mail, CPF, CNPJ, telefone E.164, EVP ou UUID. Vazio remove a chave."
                  />
                  <Button
                    variant="outlined"
                    onClick={() => void salvarChavePix(cupom)}
                    disabled={salvandoChave === cupom.cupomId}
                    sx={{ mt: 0.5, minWidth: 100 }}
                    data-testid={`btn-salvar-chave-${cupom.cupomId}`}
                  >
                    {salvandoChave === cupom.cupomId ? "Salvando…" : "Salvar"}
                  </Button>
                </Stack>

                <Button
                  variant="contained"
                  onClick={() => abrirResgate(cupom.cupomId)}
                  disabled={
                    cupom.status !== "ativo" ||
                    (chavesPix.get(cupom.cupomId) ?? "").trim() === "" ||
                    (saldo?.saldoDisponivelCentavos ?? cupom.saldoDisponivelCentavos) <= 0
                  }
                  sx={{ alignSelf: "flex-start" }}
                  data-testid={`btn-solicitar-resgate-${cupom.cupomId}`}
                >
                  Solicitar resgate
                </Button>
              </Stack>
            </Card>
          )
        })
      )}

      {/* ==================== Extrato detalhado ==================== */}
      {!carregando && extrato.length > 0 && (
        <Card variant="outlined" sx={{ p: 2 }} data-testid="extrato-cupons">
          <Typography variant="subtitle1" fontWeight={700} sx={{ mb: 1 }}>
            Extrato de créditos
          </Typography>
          <Stack spacing={0.5}>
            {extrato.map((linha) => (
              <Stack
                key={linha.creditoId}
                direction="row"
                spacing={1}
                flexWrap="wrap"
                gap={1}
                alignItems="baseline"
                data-testid={`extrato-linha-${linha.creditoId}`}
              >
                <Typography variant="body2" fontWeight={600} data-testid={`extrato-tipo-${linha.creditoId}`}>
                  {ROTULO_TIPO_CREDITO[linha.tipo]}
                  {linha.mesReferencia !== null ? ` · mês ${linha.mesReferencia}` : ""}
                </Typography>
                <Typography variant="body2" data-testid={`extrato-valor-${linha.creditoId}`}>
                  {formatarCentavos(linha.valorCentavos)}
                </Typography>
                <Typography variant="caption" color="text.secondary" data-testid={`extrato-cupom-${linha.creditoId}`}>
                  {linha.codigoCupom}
                </Typography>
                <Typography variant="caption" color="text.secondary" data-testid={`extrato-liberacao-${linha.creditoId}`}>
                  liberação: {formatarDataHora(linha.liberadoEm)}
                </Typography>
                <Chip
                  size="small"
                  variant="outlined"
                  label={ROTULO_STATUS_CREDITO[linha.status]}
                  color={linha.status === "ativo" ? "success" : "default"}
                  data-testid={`extrato-status-${linha.creditoId}`}
                />
                {linha.motivoCancelamento !== null && (
                  <Typography variant="caption" color="error" data-testid={`extrato-motivo-${linha.creditoId}`}>
                    {linha.motivoCancelamento}
                  </Typography>
                )}
              </Stack>
            ))}
          </Stack>
        </Card>
      )}

      {/* ==================== Histórico de resgates ==================== */}
      {!carregando && (
        <Card variant="outlined" sx={{ p: 2 }} data-testid="historico-resgates">
          <Typography variant="subtitle1" fontWeight={700} sx={{ mb: 1 }}>
            Histórico de resgates
          </Typography>
          {resgates.length === 0 ? (
            <Typography variant="body2" color="text.secondary" data-testid="resgates-vazio">
              Nenhum resgate solicitado ainda.
            </Typography>
          ) : (
            <Stack spacing={1}>
              {resgates.map((resgate) => {
                const chip = ROTULO_STATUS_RESGATE[resgate.status]
                return (
                  <Stack
                    key={resgate.resgateId}
                    direction="row"
                    spacing={1}
                    flexWrap="wrap"
                    gap={1}
                    alignItems="center"
                    data-testid={`resgate-${resgate.resgateId}`}
                  >
                    <Typography variant="body2" fontWeight={600} data-testid={`resgate-valor-${resgate.resgateId}`}>
                      {formatarCentavos(resgate.valorCentavos)}
                    </Typography>
                    <Chip
                      size="small"
                      label={chip.rotulo}
                      color={chip.cor}
                      data-testid={`resgate-status-${resgate.resgateId}`}
                    />
                    <Typography variant="caption" color="text.secondary" data-testid={`resgate-data-${resgate.resgateId}`}>
                      {formatarDataHora(resgate.solicitadoEm)} · {resgate.codigoCupom}
                    </Typography>
                    {resgate.motivoRecusa !== null && (
                      <Typography variant="caption" color="error" data-testid={`resgate-motivo-${resgate.resgateId}`}>
                        Motivo: {resgate.motivoRecusa}
                      </Typography>
                    )}
                    {resgate.status === "pago" && resgate.comprovanteAssetId !== null && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        data-testid={`resgate-comprovante-${resgate.resgateId}`}
                      >
                        Comprovante: asset {resgate.comprovanteAssetId} (acervo do projeto)
                      </Typography>
                    )}
                  </Stack>
                )
              })}
            </Stack>
          )}
        </Card>
      )}

      {/* ==================== Modal de solicitação de resgate ==================== */}
      {resgate.aberto && (
        <Card variant="outlined" sx={{ p: 2, bgcolor: "action.hover" }} data-testid="modal-resgate">
          <Typography variant="subtitle1" fontWeight={700}>
            Solicitar resgate
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Valor em centavos (4000 = R$ 40,00), limitado ao saldo disponível. A
            Global aprova, faz o PIX manualmente e anexa o comprovante.
          </Typography>
          <Stack direction="row" spacing={1} alignItems="flex-start">
            <TextField
              label="Valor (centavos)"
              value={resgate.valorCentavos}
              onChange={(e) => setResgate((r) => ({ ...r, valorCentavos: e.target.value }))}
              size="small"
              inputProps={{ inputMode: "numeric", "data-testid": "campo-valor-resgate" }}
            />
            <Button
              variant="contained"
              onClick={() => void confirmarResgate()}
              disabled={resgate.enviando}
              sx={{ mt: 0.5 }}
              data-testid="btn-confirmar-resgate"
            >
              {resgate.enviando ? "Enviando…" : "Solicitar"}
            </Button>
            <Button variant="text" onClick={fecharResgate} sx={{ mt: 0.5 }} data-testid="btn-cancelar-resgate">
              Cancelar
            </Button>
          </Stack>
        </Card>
      )}
    </Stack>
  )
}
