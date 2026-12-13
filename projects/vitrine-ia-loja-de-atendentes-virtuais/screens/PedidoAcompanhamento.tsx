/**
 * PedidoAcompanhamento — acompanhamento público do pedido da Vitrine IA
 * (macro #10, posição 3/11 — subtarefa 2; REQ-F-004/REQ-F-015).
 *
 * Carrega EXCLUSIVAMENTE o pedido do token da rota
 * (`GET /vitrine/pedidos/:token` via `VitrinePublicaClient.obterPedidoPorToken`,
 * auth "none") — o backend é a fonte única e só devolve o pedido daquele
 * token; nenhuma listagem existe. Estados honestos:
 * - carregando: spinner;
 * - 404 (token inexistente/fora do formato): mensagem clara de link
 *   inválido, sem distinguir os casos (o servidor também não distingue);
 * - outro erro: falha genérica com opção de tentar de novo;
 * - pronto: status, dados do próprio pedido e metadados dos documentos
 *   (nome, tipo, tamanho) — texto livre aparece como documento
 *   `texto_livre`; lista vazia tem mensagem própria; quando o status é
 *   `entregue`, as entregas finais do contrato ampliado (linkAgente/
 *   scriptEmbed — macro #10, subtarefa 3) viram o link definitivo e o
 *   script copiável do atendente (RF-17/RF-20); em qualquer outro status
 *   esses campos não existem (o contrato strict os rejeita) e nada muda.
 * - com `linkAgente` no contrato (pedido entregue), a seção WhatsApp
 *   (macro #10, posição 8/11 — subtarefa 2) permite parear o número por QR
 *   com poll automático e definir o alcance (todos|whitelist|lista_negra
 *   E.164) sem intervenção da Global.
 * - com `statusAssinatura` no contrato (assinatura recorrente — tarefa
 *   1268/S6/S9), a seção «Minha assinatura» exibe valor do ciclo, próxima
 *   cobrança, histórico de cobranças, aviso destacado de inadimplência e o
 *   botão de cancelamento com confirmação em duas etapas (rota tokenizada
 *   do S7). Pedido legado/avulso (sem os campos) não vê a seção — nada muda
 *   para ele; para entregues, o conteúdo de entrega permanece prioritário
 *   (a seção vem depois).
 *
 * Nenhum dado é inventado quando a resposta vem fora do contrato: o
 * api-client converte em `ApiClientError` (INVALID_RESPONSE) e a tela
 * mostra o estado de erro.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { Link, useParams } from "react-router-dom"
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  FormControlLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import { ApiClientError, isApiClientError, VitrinePublicaClient } from "@biblioteca-global/api-client"
import type {
  VitrineAssinaturaStatus,
  VitrinePedidoAcompanhamento,
  VitrinePedidoStatus,
  VitrineWhatsappAlcance,
  VitrineWhatsappStatusPareamento,
} from "@biblioteca-global/shared"
import {
  isE164,
  VITRINE_WHATSAPP_BLACKLIST_MAX,
  VITRINE_WHATSAPP_WHITELIST_MAX,
} from "@biblioteca-global/shared"
import { formatTelefone, onlyDigits } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"

type Estado = "carregando" | "pronto" | "invalido" | "erro"

/** Rótulos funcionais por status (espelham o enum do contrato; UI fixa). */
export const ROTULOS_STATUS: Record<
  VitrinePedidoStatus,
  { rotulo: string; cor: "default" | "info" | "success" | "warning" | "error" }
> = {
  criado: { rotulo: "Pedido recebido", cor: "info" },
  aguardando_pagamento: { rotulo: "Aguardando pagamento", cor: "warning" },
  pago: { rotulo: "Pagamento confirmado", cor: "success" },
  provisionando: { rotulo: "Provisionando seu atendente", cor: "info" },
  entregue: { rotulo: "Atendente entregue", cor: "success" },
  falha: { rotulo: "Falha no processamento", cor: "error" },
}

/**
 * Rótulos do estado da assinatura (tarefa 1268/S9 — R8; espelham o enum
 * `vitrineAssinaturaStatusSchema`, UI fixa). O chip nunca deriva do status do
 * pedido (provisionamento) — os dois estados são independentes (R3/R9).
 */
export const ROTULOS_ASSINATURA: Record<
  VitrineAssinaturaStatus,
  { rotulo: string; cor: "default" | "success" | "warning" }
> = {
  ativa: { rotulo: "Assinatura ativa", cor: "success" },
  inadimplente: { rotulo: "Inadimplente", cor: "warning" },
  cancelada: { rotulo: "Cancelada", cor: "default" },
  expirada: { rotulo: "Expirada", cor: "default" },
}

/** Rótulos por lançamento do histórico de cobranças (S9 — R8). */
export const ROTULOS_COBRANCA: Record<
  "aprovado" | "recusado" | "pendente",
  { rotulo: string; cor: "default" | "success" | "warning" | "error" }
> = {
  aprovado: { rotulo: "Aprovada", cor: "success" },
  recusado: { rotulo: "Recusada", cor: "error" },
  pendente: { rotulo: "Pendente", cor: "warning" },
}

/** Valor em centavos no formato BRL do cliente (mesma régua da tela admin). */
export function formatarCentavos(centavos: number): string {
  return (centavos / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  })
}

/** Data curta pt-BR para linhas do histórico; ISO ilegível sai como veio. */
export function formatarDataCurta(iso: string): string {
  const data = new Date(iso)
  if (Number.isNaN(data.getTime())) return iso
  return data.toLocaleDateString("pt-BR")
}

/** Data/hora pt-BR; string fora do formato ISO não é inventada — sai como veio. */
export function formatarDataHora(iso: string): string {
  const data = new Date(iso)
  if (Number.isNaN(data.getTime())) return iso
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "long", timeStyle: "short" }).format(data)
}

/** Tamanho legível (KB/MB) — null vira traço, sem número inventado. */
export function formatarBytes(tamanho: number | null): string {
  if (tamanho === null) return "—"
  if (tamanho < 1024) return `${tamanho} B`
  if (tamanho < 1024 * 1024) {
    return `${(tamanho / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} KB`
  }
  return `${(tamanho / (1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} MB`
}

/** Rótulo de documento sem nome (texto livre) — derivado do tipo do contrato. */
export function rotuloDocumento(nomeOriginal: string | null): string {
  return nomeOriginal ?? "Texto livre enviado no formulário"
}

// ── WhatsApp: pareamento QR e alcance (macro #10, posição 8/11 — subtarefa 2)

/** Intervalo do poll de pareamento (REQ-F-018): só roda com QR em aberto. */
export const WHATSAPP_POLL_INTERVALO_MS = 3000

/** Rótulos por estado de pareamento (espelham o enum do contrato; UI fixa). */
export const ROTULOS_PAREAMENTO: Record<
  VitrineWhatsappStatusPareamento,
  { rotulo: string; cor: "default" | "info" | "success" | "warning" }
> = {
  pendente: { rotulo: "Aguardando pareamento", cor: "default" },
  qr_gerado: { rotulo: "QR gerado — escaneie no celular", cor: "info" },
  pareado: { rotulo: "WhatsApp pareado", cor: "success" },
  expirado: { rotulo: "QR expirado", cor: "warning" },
}

/**
 * Converte o campo mascarado em E.164 canônico ("+55 (11) 99999-8888" →
 * "+5511999998888") ou devolve null quando incompleto/inválido — a mesma
 * régua do contrato (isE164), nunca número "quase" enviado.
 */
export function numeroParaE164(valor: string): string | null {
  const digitos = onlyDigits(valor)
  if (digitos.length === 0) return null
  const e164 = `+${digitos}`
  return isE164(e164) ? e164 : null
}

interface SecaoWhatsAppProps {
  token: string
  cliente: VitrinePublicaClient
}

/**
 * Seção WhatsApp do bloco de entrega: pareamento QR autônomo (gerar →
 * escanear → pareado) com poll limitado ao estado transitório qr_gerado,
 * expiração local do `expiresAt` com regeração, e editor de alcance
 * (todos|whitelist|lista_negra com números E.164). HTTP exclusivamente via
 * VitrinePublicaClient — a verdade de estado é sempre a resposta do
 * servidor; nada é inventado quando ela falha.
 */
function SecaoWhatsApp({ token, cliente }: SecaoWhatsAppProps): ReactNode {
  const [status, setStatus] = useState<VitrineWhatsappStatusPareamento>("pendente")
  const [qr, setQr] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<string | null>(null)
  const [gerando, setGerando] = useState(false)
  const [erroQr, setErroQr] = useState<string | null>(null)
  const [avisoPoll, setAvisoPoll] = useState(false)
  const [recargaInicial, setRecargaInicial] = useState(0)

  const [alcance, setAlcance] = useState<VitrineWhatsappAlcance>("todos")
  const [numeros, setNumeros] = useState<string[]>([])
  const [numerosBloqueados, setNumerosBloqueados] = useState<string[]>([])
  const [novoNumero, setNovoNumero] = useState("")
  const [erroNumeros, setErroNumeros] = useState<string | null>(null)
  const [salvandoAlcance, setSalvandoAlcance] = useState(false)
  const [erroAlcance, setErroAlcance] = useState<string | null>(null)
  const [sucessoAlcance, setSucessoAlcance] = useState(false)

  /**
   * Atualiza APENAS o pareamento (poll, 409, retry). Em 'qr_gerado' sem QR
   * no payload (cache perdido no servidor) a única saída honesta é
   * expirado → regerar — não se mostra QR que não existe.
   */
  const aplicarPareamento = useCallback(
    (dados: { statusPareamento: VitrineWhatsappStatusPareamento; qr: string | null; expiresAt: string | null }) => {
      const efetivo =
        dados.statusPareamento === "qr_gerado" && dados.qr === null ? "expirado" : dados.statusPareamento
      setStatus(efetivo)
      setQr(efetivo === "qr_gerado" ? dados.qr : null)
      setExpiresAt(efetivo === "qr_gerado" ? dados.expiresAt : null)
      setAvisoPoll(false)
    },
    [],
  )

  const atualizarPareamento = useCallback(async (): Promise<boolean> => {
    try {
      aplicarPareamento(await cliente.obterWhatsapp(token))
      return true
    } catch {
      setAvisoPoll(true)
      return false
    }
  }, [token, cliente, aplicarPareamento])

  // Carga inicial da seção: estado efetivo completo (pareamento + alcance).
  useEffect(() => {
    let vivo = true
    cliente
      .obterWhatsapp(token)
      .then((dados) => {
        if (!vivo) return
        aplicarPareamento(dados)
        setAlcance(dados.alcance)
        setNumeros(dados.numerosPermitidos ?? [])
        setNumerosBloqueados(dados.numerosBloqueados ?? [])
      })
      .catch(() => {
        if (vivo) setAvisoPoll(true)
      })
    return () => {
      vivo = false
    }
  }, [token, cliente, recargaInicial, aplicarPareamento])

  // Poll com intervalo limitado: roda só com QR em aberto e para sozinho
  // quando o estado fica terminal (pareado/expirado) ou o QR vence local.
  useEffect(() => {
    if (status !== "qr_gerado") return
    let vivo = true
    const id = setInterval(() => {
      const vencido = expiresAt !== null && Date.now() >= Date.parse(expiresAt)
      if (vencido) {
        setStatus("expirado")
        setQr(null)
        setExpiresAt(null)
        return
      }
      void cliente
        .obterWhatsapp(token)
        .then((dados) => {
          if (vivo) aplicarPareamento(dados)
        })
        .catch(() => {
          if (vivo) setAvisoPoll(true)
        })
    }, WHATSAPP_POLL_INTERVALO_MS)
    return () => {
      vivo = false
      clearInterval(id)
    }
  }, [status, expiresAt, token, cliente, aplicarPareamento])

  /** Botão "Vincular"/"Regerar QR": POST .../whatsapp/qr e retoma o poll. */
  const aoGerarQr = useCallback(async () => {
    setGerando(true)
    setErroQr(null)
    try {
      const resposta = await cliente.iniciarPareamentoWhatsapp(token)
      setQr(resposta.qr)
      setExpiresAt(resposta.expiresAt)
      setStatus("qr_gerado")
      setErroQr(null)
    } catch (erro) {
      // Guard estrutural (isApiClientError) em vez de `instanceof` cru: um
      // 4xx/5xx do servidor jamais pode cair no ramo de «falha de transporte»
      // por duplicação do módulo entre chunks do bundle.
      if (isApiClientError(erro) && erro.status === 409) {
        // Já pareado: mostra o motivo e sincroniza com a verdade do servidor.
        setErroQr(erro.message)
        void atualizarPareamento()
      } else if (isApiClientError(erro) && erro.code === "INVALID_RESPONSE") {
        setErroQr("Resposta inesperada do servidor ao gerar o QR. Tente novamente.")
      } else if (isApiClientError(erro)) {
        setErroQr(
          `Não foi possível gerar o QR agora (${erro.status}). Tente novamente mais tarde.`,
        )
      } else {
        setErroQr("Erro de conexão ao gerar o QR. Verifique sua internet e tente novamente.")
      }
    } finally {
      setGerando(false)
    }
  }, [token, cliente, atualizarPareamento])

  /**
   * Adiciona o número mascarado à lista do modo ativo (whitelist ou lista
   * negra) — validação local espelhada no back: E.164 canônico, dedup e
   * limite próprio por lista.
   */
  const aoAdicionarNumero = useCallback(() => {
    setErroNumeros(null)
    setSucessoAlcance(false)
    const alvoListaNegra = alcance === "lista_negra"
    const lista = alvoListaNegra ? numerosBloqueados : numeros
    const limite = alvoListaNegra
      ? VITRINE_WHATSAPP_BLACKLIST_MAX
      : VITRINE_WHATSAPP_WHITELIST_MAX
    const nomeLista = alvoListaNegra ? "lista negra" : "whitelist"
    const e164 = numeroParaE164(novoNumero)
    if (!e164) {
      setErroNumeros("Número incompleto: digite DDD + número (ex.: (11) 99999-8888).")
      return
    }
    if (lista.includes(e164)) {
      setErroNumeros("Este número já está na lista.")
      return
    }
    if (lista.length >= limite) {
      setErroNumeros(`A ${nomeLista} aceita no máximo ${limite} números.`)
      return
    }
    if (alvoListaNegra) setNumerosBloqueados((atual) => [...atual, e164])
    else setNumeros((atual) => [...atual, e164])
    setNovoNumero("")
  }, [novoNumero, numeros, numerosBloqueados, alcance])

  /**
   * Salva o alcance (PUT .../whatsapp/alcance): whitelist vazia é recusada
   * localmente com erro claro — nunca vira requisição; 400 do backend tem a
   * mensagem do servidor exibida tal qual. Cada modo carrega apenas a
   * própria lista (regra shared): a resposta ecoa o estado efetivamente
   * gravado e a tela adota as duas listas dela.
   */
  const aoSalvarAlcance = useCallback(async () => {
    setErroAlcance(null)
    setSucessoAlcance(false)
    if (alcance === "whitelist" && numeros.length === 0) {
      setErroAlcance(
        "A whitelist precisa de ao menos um número autorizado — adicione um número ou escolha \"todos\".",
      )
      return
    }
    if (alcance === "lista_negra" && numerosBloqueados.length === 0) {
      setErroAlcance(
        "A lista negra precisa de ao menos um número bloqueado — adicione um número ou escolha \"todos\".",
      )
      return
    }
    setSalvandoAlcance(true)
    try {
      const resposta = await cliente.definirAlcanceWhatsapp(token, {
        alcance,
        numerosPermitidos: alcance === "whitelist" ? numeros : undefined,
        numerosBloqueados: alcance === "lista_negra" ? numerosBloqueados : undefined,
      })
      setNumeros(resposta.numerosPermitidos ?? [])
      setNumerosBloqueados(resposta.numerosBloqueados ?? [])
      setSucessoAlcance(true)
    } catch (erro) {
      if (erro instanceof ApiClientError && erro.code === "INVALID_REQUEST") {
        setErroAlcance(erro.message)
      } else if (erro instanceof ApiClientError && erro.status === 400) {
        setErroAlcance(erro.message || "Configuração de alcance inválida.")
      } else if (erro instanceof ApiClientError && erro.code === "INVALID_RESPONSE") {
        setErroAlcance("Resposta inesperada do servidor ao salvar o alcance. Tente novamente.")
      } else if (erro instanceof ApiClientError) {
        setErroAlcance(
          `Não foi possível salvar o alcance agora (${erro.status}). Tente novamente mais tarde.`,
        )
      } else {
        setErroAlcance(
          "Erro de conexão ao salvar o alcance. Verifique sua internet e tente novamente.",
        )
      }
    } finally {
      setSalvandoAlcance(false)
    }
  }, [token, cliente, alcance, numeros, numerosBloqueados])

  const rotulo = ROTULOS_PAREAMENTO[status]

  return (
    <Card variant="outlined" sx={{ p: 2 }} data-testid="secao-whatsapp">
      <Stack spacing={1.5}>
        <Stack direction="row" alignItems="center" spacing={1}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            WhatsApp
          </Typography>
          <Chip
            size="small"
            label={rotulo.rotulo}
            color={rotulo.cor}
            sx={{ fontWeight: 700 }}
            data-testid="chip-whatsapp"
          />
        </Stack>
        <Typography variant="body2" color="text.secondary">
          Conecte o número que vai responder pelos seus clientes: gere o QR,
          abra no celular em WhatsApp → Aparelhos conectados → Conectar
          aparelho e escaneie. Você faz tudo sozinho, sem intervenção da
          Global.
        </Typography>

        {avisoPoll && (
          <Alert severity="info" data-testid="aviso-poll-whatsapp">
            Não foi possível carregar/atualizar o estado do WhatsApp agora.
            <Button
              size="small"
              onClick={() => setRecargaInicial((t) => t + 1)}
              data-testid="botao-recarregar-whatsapp"
            >
              Tentar de novo
            </Button>
          </Alert>
        )}

        {status === "pendente" && (
          <Button
            variant="contained"
            onClick={() => void aoGerarQr()}
            disabled={gerando}
            sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
            data-testid="botao-gerar-qr"
          >
            {gerando ? (
              <Stack direction="row" spacing={1.5} alignItems="center">
                <CircularProgress size={18} color="inherit" />
                <span>Gerando QR…</span>
              </Stack>
            ) : (
              "Vincular meu WhatsApp"
            )}
          </Button>
        )}

        {status === "expirado" && (
          <Button
            variant="outlined"
            onClick={() => void aoGerarQr()}
            disabled={gerando}
            sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
            data-testid="botao-regerar-qr"
          >
            {gerando ? "Gerando QR…" : "Regerar QR"}
          </Button>
        )}

        {status === "pareado" && (
          <Typography variant="body2" data-testid="aviso-pareado">
            Pareamento concluído — o atendente já responde pelo número
            conectado. Para trocar de número, fale com o time da Global.
          </Typography>
        )}

        {status === "qr_gerado" && qr !== null && (
          <Stack alignItems="center" spacing={1} data-testid="bloco-qr">
            <Box
              component="img"
              src={qr}
              alt="QR Code para pareamento do WhatsApp"
              sx={{
                width: 220,
                height: 220,
                border: "1px solid",
                borderColor: "divider",
                borderRadius: 2,
                p: 1,
                bgcolor: "common.white",
              }}
              data-testid="imagem-qr"
            />
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ textAlign: "center" }}
              data-testid="aviso-validade-qr"
            >
              O QR expira em {expiresAt !== null ? formatarDataHora(expiresAt) : "instantes"} —
              escaneie antes do prazo. A tela atualiza sozinha quando o
              pareamento concluir.
            </Typography>
          </Stack>
        )}

        {erroQr !== null && (
          <Alert severity="error" data-testid="erro-qr">
            {erroQr}
          </Alert>
        )}

        <Divider />

        <Box>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
            Para quem o atendente responde
          </Typography>
          <RadioGroup
            row
            value={alcance}
            onChange={(evento) => {
              const valor = evento.target.value
              setAlcance(
                valor === "whitelist" || valor === "lista_negra" ? valor : "todos",
              )
              // Cada modo tem sua própria lista em edição — o campo em aberto
              // e o erro pendente não atravessam a troca de modo.
              setNovoNumero("")
              setErroNumeros(null)
            }}
            data-testid="grupo-alcance"
          >
            <FormControlLabel
              value="todos"
              control={<Radio size="small" />}
              label="Todos os números"
            />
            <FormControlLabel
              value="whitelist"
              control={<Radio size="small" />}
              label="Somente minha lista"
            />
            <FormControlLabel
              value="lista_negra"
              control={<Radio size="small" />}
              label="Lista negra (não responder a estes números)"
            />
          </RadioGroup>
        </Box>

        {(alcance === "whitelist" || alcance === "lista_negra") && (
          <Stack
            spacing={1}
            data-testid={alcance === "lista_negra" ? "editor-lista-negra" : "editor-whitelist"}
          >
            <Stack direction="row" spacing={1} alignItems="flex-start">
              <TextField
                size="small"
                label={alcance === "lista_negra" ? "Número bloqueado" : "Número autorizado"}
                placeholder="(11) 99999-8888"
                value={novoNumero}
                onChange={(evento) => setNovoNumero(formatTelefone(evento.target.value))}
                inputProps={{ "data-testid": "campo-numero", maxLength: 23 }}
                sx={{ flexGrow: 1 }}
              />
              <Button
                size="small"
                variant="outlined"
                onClick={aoAdicionarNumero}
                sx={{ borderRadius: 999, px: 2, fontWeight: 700 }}
                data-testid="botao-adicionar-numero"
              >
                Adicionar
              </Button>
            </Stack>
            {(alcance === "lista_negra" ? numerosBloqueados : numeros).length === 0 ? (
              <Typography variant="caption" color="text.secondary">
                {alcance === "lista_negra"
                  ? "Nenhum número bloqueado ainda — com a lista negra salva, o atendente responde a qualquer número exceto estes."
                  : "Nenhum número na lista ainda — com a whitelist salva, quem não estiver aqui não será atendido."}
              </Typography>
            ) : (
              <Stack
                direction="row"
                spacing={0.5}
                sx={{ flexWrap: "wrap" }}
                data-testid={alcance === "lista_negra" ? "lista-bloqueados" : "lista-numeros"}
              >
                {(alcance === "lista_negra" ? numerosBloqueados : numeros).map((numero) => (
                  <Chip
                    key={numero}
                    size="small"
                    label={numero}
                    onDelete={() =>
                      alcance === "lista_negra"
                        ? setNumerosBloqueados((atual) => atual.filter((n) => n !== numero))
                        : setNumeros((atual) => atual.filter((n) => n !== numero))
                    }
                    data-testid={`chip-${alcance === "lista_negra" ? "bloqueado" : "numero"}-${numero}`}
                  />
                ))}
              </Stack>
            )}
            {erroNumeros !== null && (
              <Typography
                variant="caption"
                color="error"
                data-testid="erro-adicionar-numero"
              >
                {erroNumeros}
              </Typography>
            )}
          </Stack>
        )}

        <Button
          variant="contained"
          size="small"
          onClick={() => void aoSalvarAlcance()}
          disabled={salvandoAlcance}
          sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
          data-testid="botao-salvar-alcance"
        >
          {salvandoAlcance ? "Salvando…" : "Salvar alcance"}
        </Button>

        {erroAlcance !== null && (
          <Alert severity="error" data-testid="erro-alcance">
            {erroAlcance}
          </Alert>
        )}
        {sucessoAlcance && (
          <Alert severity="success" data-testid="sucesso-alcance">
            Alcance salvo — aplicado ao seu atendente imediatamente.
          </Alert>
        )}
      </Stack>
    </Card>
  )
}

export default function PedidoAcompanhamento(): ReactNode {
  const { token } = useParams<{ token: string }>()
  const bundle = useApi()
  const cliente = useMemo(
    () => (bundle ? new VitrinePublicaClient(bundle.http) : undefined),
    [bundle],
  )

  const [estado, setEstado] = useState<Estado>("carregando")
  const [pedido, setPedido] = useState<VitrinePedidoAcompanhamento | null>(null)
  const [reprocessar, setReprocessar] = useState(0)
  const [pagando, setPagando] = useState(false)
  const [erroCheckout, setErroCheckout] = useState<string | null>(null)
  const [scriptCopiado, setScriptCopiado] = useState(false)
  const [falhaCopiar, setFalhaCopiar] = useState(false)
  // «Minha assinatura» (tarefa 1268/S9 — R8): cancelamento em duas etapas.
  const [dialogoCancelarAberto, setDialogoCancelarAberto] = useState(false)
  const [etapaConfirmacao, setEtapaConfirmacao] = useState<1 | 2>(1)
  const [cancelando, setCancelando] = useState(false)
  const [erroCancelar, setErroCancelar] = useState<string | null>(null)
  const [sucessoCancelar, setSucessoCancelar] = useState<string | null>(null)

  useEffect(() => {
    if (!token || !cliente) {
      setEstado(token ? "erro" : "invalido")
      return
    }
    let vivo = true
    setEstado("carregando")
    cliente
      .obterPedidoPorToken(token)
      .then((dados) => {
        if (!vivo) return
        setPedido(dados)
        setEstado("pronto")
      })
      .catch((erro: unknown) => {
        if (!vivo) return
        setEstado(erro instanceof ApiClientError && erro.status === 404 ? "invalido" : "erro")
      })
    return () => {
      vivo = false
    }
  }, [token, cliente, reprocessar])

  const tentarNovamente = useCallback(() => setReprocessar((t) => t + 1), [])

  /**
   * Cópia do script de embed (RF-17). Sem clipboard API (http/permissão
   * negada) a tela não some: mostra instrução de cópia manual — o código
   * continua visível e selecionável no bloco.
   */
  const aoCopiarScript = useCallback(async () => {
    if (!pedido?.scriptEmbed) return
    setFalhaCopiar(false)
    try {
      await navigator.clipboard.writeText(pedido.scriptEmbed)
      setScriptCopiado(true)
    } catch {
      setFalhaCopiar(true)
    }
  }, [pedido])

  /**
   * Botão "Pagar agora" / "Retomar pagamento": cria checkout MP e redireciona.
   * Só aparece para status 'criado' ou 'aguardando_pagamento'. Erros são
   * exibidos na tela sem quebrar o layout; a verdade do status vem sempre
   * do GET por token (query params do retorno do MP são ignoradas).
   */
  const aoPagar = useCallback(async () => {
    if (!token || !cliente) return
    setErroCheckout(null)
    setPagando(true)
    try {
      const checkout = await cliente.criarCheckout(token)
      // Parcela zero paga por cupom (tarefa 1269/S2): SEM checkoutUrl — a
      // venda já está paga (PSP pulado). Nada para redirecionar: recarrega
      // o estado pela verdade do servidor (re-GET por token).
      if (checkout.status === "pago" && checkout.origemPagamento === "cupom") {
        setReprocessar((t) => t + 1)
        return
      }
      if (checkout.status === "aguardando_pagamento") {
        window.location.assign(checkout.checkoutUrl)
      }
    } catch (erro) {
      if (erro instanceof ApiClientError && erro.status === 409) {
        // Checkout já existe — tentar redirecionar para o mesmo.
        setErroCheckout(
          "Já existe um checkout em andamento para este pedido. Tente novamente em instantes ou entre em contato.",
        )
      } else if (erro instanceof ApiClientError && erro.code === "INVALID_RESPONSE") {
        setErroCheckout("Resposta inesperada do servidor ao criar o pagamento. Tente novamente.")
      } else if (erro instanceof ApiClientError) {
        setErroCheckout(
          `Não foi possível iniciar o pagamento agora (${erro.status}). Tente novamente mais tarde.`,
        )
      } else {
        setErroCheckout("Erro de conexão ao criar o pagamento. Verifique sua internet e tente novamente.")
      }
    } finally {
      setPagando(false)
    }
  }, [token, cliente])

  /**
   * Abre o modal de cancelamento sempre na 1ª etapa, sem resíduo de
   * tentativa anterior (R6: exigir confirmação explícita do cliente).
   */
  const abrirDialogoCancelar = useCallback(() => {
    setDialogoCancelarAberto(true)
    setEtapaConfirmacao(1)
    setErroCancelar(null)
  }, [])

  const fecharDialogoCancelar = useCallback(() => {
    setDialogoCancelarAberto(false)
    setEtapaConfirmacao(1)
    setErroCancelar(null)
  }, [])

  /**
   * Executa o cancelamento (rota tokenizada do S7) após a DUPLA confirmação.
   * Sucesso: a `mensagem` do contrato (sem estorno, R6) é exibida e o estado
   * 'cancelada' vem da verdade do servidor — re-GET por token, mesma régua do
   * fluxo de pagamento; se o re-GET falhar, a UI reflete o estado terminal
   * confirmado pelo POST sem apagar o resto do pedido. Erro: 409/400 chegam
   * com a mensagem clara do servidor (nada foi gravado em 400 de gateway);
   * falha de transporte nunca confunde com recusa do backend.
   */
  const confirmarCancelamento = useCallback(async () => {
    if (!token || !cliente) return
    setCancelando(true)
    setErroCancelar(null)
    try {
      const resposta = await cliente.cancelarAssinatura(token)
      setSucessoCancelar(resposta.mensagem)
      setDialogoCancelarAberto(false)
      setEtapaConfirmacao(1)
      try {
        setPedido(await cliente.obterPedidoPorToken(token))
      } catch {
        setPedido((atual) =>
          atual
            ? {
                ...atual,
                statusAssinatura: "cancelada",
                avisoInadimplencia: undefined,
              }
            : atual,
        )
      }
    } catch (erro) {
      if (isApiClientError(erro) && erro.code === "INVALID_RESPONSE") {
        setErroCancelar(
          "Resposta inesperada do servidor ao cancelar a assinatura. Tente novamente.",
        )
      } else if (isApiClientError(erro)) {
        setErroCancelar(erro.message)
      } else {
        setErroCancelar(
          "Erro de conexão ao cancelar a assinatura. Verifique sua internet e tente novamente.",
        )
      }
    } finally {
      setCancelando(false)
    }
  }, [token, cliente])

  if (estado === "carregando") {
    return (
      <Box
        data-testid="acompanhamento-loading"
        sx={{ minHeight: "50vh", display: "grid", placeItems: "center" }}
      >
        <CircularProgress aria-label="Carregando pedido" />
      </Box>
    )
  }

  if (estado === "invalido") {
    return (
      <Container maxWidth="sm" sx={{ py: 6 }}>
        <Stack spacing={2}>
          <Alert severity="warning" data-testid="acompanhamento-invalido">
            Link inválido ou pedido não encontrado. Confira o código de
            acompanhamento que você recebeu ao enviar o pedido — ele é a única
            forma de consultar o status.
          </Alert>
          <Button component={Link} to="/vitrine-ia" color="inherit" sx={{ alignSelf: "flex-start" }}>
            Voltar para a vitrine
          </Button>
        </Stack>
      </Container>
    )
  }

  if (estado === "erro" || !pedido) {
    return (
      <Container maxWidth="sm" sx={{ py: 6 }}>
        <Stack spacing={2}>
          <Alert severity="error" data-testid="acompanhamento-erro">
            Não foi possível carregar o seu pedido agora. Tente novamente em
            instantes.
          </Alert>
          <Button
            variant="outlined"
            onClick={tentarNovamente}
            sx={{ alignSelf: "flex-start", borderRadius: 999 }}
            data-testid="botao-tentar-de-novo"
          >
            Tentar de novo
          </Button>
        </Stack>
      </Container>
    )
  }

  const status = ROTULOS_STATUS[pedido.status]
  // «Minha assinatura» (S9): só existe quando o contrato traz o estado da
  // assinatura — pedido legado/avulso não vê a seção (nem o botão).
  const assinaturaRotulo = pedido.statusAssinatura
    ? ROTULOS_ASSINATURA[pedido.statusAssinatura]
    : null
  const assinaturaCancelavel =
    pedido.statusAssinatura === "ativa" || pedido.statusAssinatura === "inadimplente"

  return (
    <Container maxWidth="sm" sx={{ py: 6 }}>
      <Card variant="outlined" sx={{ p: { xs: 3, md: 4 } }}>
        <Stack spacing={2.5}>
          <Box>
            <Typography variant="h4" component="h1" sx={{ fontWeight: 800, mb: 1 }}>
              {pedido.nomeNegocio}
            </Typography>
            <Chip
              label={status.rotulo}
              color={status.cor}
              data-testid="chip-status"
              sx={{ fontWeight: 700 }}
            />
          </Box>

          <Divider />

          <Stack spacing={1}>
            <Typography variant="body2" color="text.secondary">
              Pedido recebido em {formatarDataHora(pedido.criadoEm)}
            </Typography>
            <Typography variant="body2">
              <strong>Contato:</strong> {pedido.nomeContato} · {pedido.email} ·{" "}
              {pedido.telefone}
            </Typography>
            <Typography variant="body2">
              <strong>Plano:</strong> {pedido.planoNome} (cobrança{" "}
              {pedido.ciclo === "anual" ? "anual" : "mensal"})
            </Typography>
          </Stack>

          {/* Cupom (tarefa 1269/S6 — ADITIVO): presente SOMENTE quando o
             pedido foi criado com código. Pedido legado/sem cupom não vê
             nada (corpo byte-idêntico ao anterior à coluna). */}
          {pedido.cupom !== undefined && (
            <Box
              sx={{ p: 2, borderRadius: 2, bgcolor: "action.hover" }}
              data-testid="bloco-cupom"
            >
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                Cupom de desconto
              </Typography>
              <Typography variant="body2" data-testid="cupom-codigo">
                Código: <strong>{pedido.cupom.codigo}</strong>
              </Typography>
              {pedido.cupom.aplicado ? (
                <Typography variant="body2" color="success.main" data-testid="cupom-aplicado">
                  Desconto aplicado a este pedido.
                </Typography>
              ) : (
                <Typography variant="body2" color="text.secondary" data-testid="cupom-nao-aplicado">
                  {pedido.cupom.mensagem ?? "Cupom não aplicado a este pedido."}
                </Typography>
              )}
              {pedido.cupom.planoPrecos !== undefined && pedido.cupom.planoPrecos.length > 0 && (
                <Stack spacing={0.5} sx={{ mt: 1 }} data-testid="cupom-plano-precos">
                  <Typography variant="caption" color="text.secondary">
                    Plano de preços efetivo (mês a mês, após descontos):
                  </Typography>
                  {pedido.cupom.planoPrecos.map((mes) => (
                    <Typography key={mes.mes} variant="body2" data-testid={`cupom-plano-mes-${mes.mes}`}>
                      Mês {mes.mes}: {formatarCentavos(mes.valorCentavos)}
                      {mes.descontoPct > 0 ? ` (${mes.descontoPct}% de desconto)` : ""}
                    </Typography>
                  ))}
                </Stack>
              )}
            </Box>
          )}

          {pedido.informacoesNegocio !== null && (
            <Box
              sx={{ p: 2, borderRadius: 2, bgcolor: "action.hover" }}
              data-testid="bloco-informacoes"
            >
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                Informações do negócio
              </Typography>
              <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {pedido.informacoesNegocio}
              </Typography>
            </Box>
          )}

          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              Documentos do pedido
            </Typography>
            {pedido.documentos.length === 0 ? (
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ mt: 1 }}
                data-testid="documentos-vazio"
              >
                Nenhum documento foi anexado a este pedido.
              </Typography>
            ) : (
              <Stack spacing={1} sx={{ mt: 1 }} data-testid="lista-documentos">
                {pedido.documentos.map((documento, indice) => (
                  <Card key={`${documento.nomeOriginal}-${indice}`} variant="outlined" sx={{ px: 1.5, py: 1 }}>
                    <Stack direction="row" alignItems="center" spacing={1}>
                      <Chip label={documento.tipoConteudo} size="small" variant="outlined" />
                      <Typography variant="body2" sx={{ flexGrow: 1, wordBreak: "break-all" }}>
                        {rotuloDocumento(documento.nomeOriginal)}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        {formatarBytes(documento.tamanhoBytes)}
                      </Typography>
                    </Stack>
                  </Card>
                ))}
              </Stack>
            )}
          </Box>

          {pedido.status === "entregue" &&
            (pedido.linkAgente !== undefined || pedido.scriptEmbed !== undefined) && (
              <Stack spacing={1.5} data-testid="bloco-entrega">
                <Box>
                  <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                    Seu atendente está no ar
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    Use o link abaixo em qualquer lugar — ele é a porta de
                    entrada do seu atendente virtual, 24h por dia.
                  </Typography>
                </Box>

                {pedido.linkAgente !== undefined && (
                  <Button
                    component="a"
                    href={pedido.linkAgente}
                    target="_blank"
                    rel="noopener noreferrer"
                    variant="contained"
                    size="large"
                    sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
                    data-testid="botao-acessar-agente"
                  >
                    Acessar meu atendente
                  </Button>
                )}

                {pedido.scriptEmbed !== undefined && (
                  <Box data-testid="bloco-script-embed">
                    <Stack
                      direction="row"
                      alignItems="center"
                      justifyContent="space-between"
                      spacing={1}
                      sx={{ mb: 0.5 }}
                    >
                      <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                        Código para colar no seu site
                      </Typography>
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => void aoCopiarScript()}
                        data-testid="botao-copiar-script"
                      >
                        {scriptCopiado ? "Copiado!" : "Copiar"}
                      </Button>
                    </Stack>
                    <Box
                      component="pre"
                      sx={{
                        m: 0,
                        p: 1.5,
                        borderRadius: 2,
                        bgcolor: "grey.900",
                        color: "common.white",
                        fontSize: 12,
                        lineHeight: 1.5,
                        overflowX: "auto",
                        whiteSpace: "pre",
                        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                      }}
                    >
                      {pedido.scriptEmbed}
                    </Box>
                    {falhaCopiar && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        data-testid="aviso-copia-manual"
                      >
                        Não foi possível copiar automaticamente. Selecione o
                        código acima e copie manualmente (Ctrl+C).
                      </Typography>
                    )}
                  </Box>
                )}

                {/* Pareamento WhatsApp só com o atendente de fato entregue
                    (linkAgente no contrato) — sem agente não há o que parear. */}
                {pedido.linkAgente !== undefined && token !== undefined && cliente !== undefined && (
                  <SecaoWhatsApp token={token} cliente={cliente} />
                )}
              </Stack>
            )}

          {assinaturaRotulo !== null && (
            <Stack spacing={1.5} data-testid="bloco-minha-assinatura">
              <Divider />
              <Box>
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                  Minha assinatura
                </Typography>
                <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 0.5 }}>
                  <Chip
                    size="small"
                    label={assinaturaRotulo.rotulo}
                    color={assinaturaRotulo.cor}
                    data-testid="chip-status-assinatura"
                    sx={{ fontWeight: 700 }}
                  />
                </Stack>
              </Box>

              {pedido.avisoInadimplencia !== undefined && (
                <Alert severity="warning" data-testid="aviso-inadimplencia">
                  {pedido.avisoInadimplencia}
                </Alert>
              )}

              <Stack spacing={0.5}>
                {pedido.valorCicloCentavos !== undefined && (
                  <Typography variant="body2" data-testid="valor-ciclo-assinatura">
                    <strong>Valor do ciclo:</strong>{" "}
                    {formatarCentavos(pedido.valorCicloCentavos)} (
                      {pedido.ciclo === "anual" ? "por ano" : "por mês"})
                  </Typography>
                )}
                {pedido.proximaCobranca !== undefined && (
                  <Typography variant="body2" data-testid="proxima-cobranca">
                    <strong>Próxima cobrança:</strong>{" "}
                    {formatarDataHora(pedido.proximaCobranca)}
                  </Typography>
                )}
              </Stack>

              {pedido.historicoCobrancas !== undefined &&
                pedido.historicoCobrancas.length > 0 && (
                  <Box data-testid="lista-cobrancas">
                    <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                      Histórico de cobranças
                    </Typography>
                    <Stack spacing={0.5}>
                      {pedido.historicoCobrancas.map((cobranca) => (
                        <Stack
                          key={`${cobranca.instalamento}-${cobranca.referenciaMes}`}
                          direction="row"
                          alignItems="center"
                          spacing={1}
                          data-testid={`cobranca-${cobranca.instalamento}`}
                        >
                          <Chip
                            size="small"
                            variant="outlined"
                            label={ROTULOS_COBRANCA[cobranca.status].rotulo}
                            color={ROTULOS_COBRANCA[cobranca.status].cor}
                          />
                          <Typography variant="body2" sx={{ flexGrow: 1 }}>
                            Ciclo {cobranca.instalamento} · competência{" "}
                            {cobranca.referenciaMes.replace("-", "/")} ·{" "}
                            {formatarDataCurta(cobranca.dataPagamento)}
                          </Typography>
                          <Typography variant="body2" sx={{ fontWeight: 700 }}>
                            {formatarCentavos(cobranca.valorCentavos)}
                          </Typography>
                        </Stack>
                      ))}
                    </Stack>
                  </Box>
                )}

              {assinaturaCancelavel && (
                <Button
                  variant="outlined"
                  color="error"
                  onClick={abrirDialogoCancelar}
                  sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3 }}
                  data-testid="botao-cancelar-assinatura"
                >
                  Cancelar assinatura
                </Button>
              )}

              {sucessoCancelar !== null && (
                <Alert severity="success" data-testid="resultado-cancelamento">
                  {sucessoCancelar}
                </Alert>
              )}
            </Stack>
          )}

          {erroCheckout !== null && (
            <Alert severity="error" data-testid="erro-checkout">
              {erroCheckout}
            </Alert>
          )}

          {(pedido.status === "criado" || pedido.status === "aguardando_pagamento") && (
            <Button
              variant="contained"
              size="large"
              onClick={aoPagar}
              disabled={pagando}
              sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
              data-testid="botao-pagar-agora"
            >
              {pagando ? (
                <Stack direction="row" spacing={1.5} alignItems="center">
                  <CircularProgress size={18} color="inherit" />
                  <span>Iniciando pagamento…</span>
                </Stack>
              ) : pedido.status === "criado" ? (
                "Pagar agora"
              ) : (
                "Retomar pagamento"
              )}
            </Button>
          )}

          <Button component={Link} to="/vitrine-ia" color="inherit" sx={{ alignSelf: "flex-start" }}>
            Voltar para a vitrine
          </Button>
        </Stack>
      </Card>

      {/*
        Cancelamento em DUPLA confirmação (S9 — R6/R8): a 1ª etapa explica o
        efeito (renovações cessam; sem estorno; ativo até o fim do ciclo
        pago), a 2ª exige a confirmação definitiva. Durante a requisição o
        modal fica fechado a si mesmo (sem fechar por clique externo) para o
        cliente ver o resultado — sucesso reflete 'cancelada' via re-GET,
        erro aparece dentro do modal sem perder o estado.
      */}
      <Dialog
        open={dialogoCancelarAberto}
        onClose={cancelando ? undefined : fecharDialogoCancelar}
        aria-labelledby="titulo-dialog-cancelar"
        data-testid="dialog-cancelar-assinatura"
      >
        {etapaConfirmacao === 1 ? (
          <>
            <DialogTitle id="titulo-dialog-cancelar">Cancelar assinatura?</DialogTitle>
            <DialogContent>
              <DialogContentText>
                Seu atendente continua ativo até o fim do ciclo já pago, mas as
                cobranças futuras deixam de ser geradas. Pagamentos já
                confirmados não são estornados. Se você confirmar, a próxima
                etapa pede a confirmação definitiva.
              </DialogContentText>
            </DialogContent>
            <DialogActions>
              <Button onClick={fecharDialogoCancelar} data-testid="botao-manter-assinatura">
                Manter assinatura
              </Button>
              <Button
                variant="contained"
                color="error"
                onClick={() => setEtapaConfirmacao(2)}
                data-testid="botao-avancar-cancelar"
              >
                Continuar
              </Button>
            </DialogActions>
          </>
        ) : (
          <>
            <DialogTitle id="titulo-dialog-cancelar">
              Confirmar cancelamento definitivo
            </DialogTitle>
            <DialogContent>
              <Stack spacing={1.5}>
                <DialogContentText>
                  Esta ação encerra as renovações da sua assinatura e não pode
                  ser desfeita por você — para voltar a assinar, será preciso
                  fazer um novo pedido. Nenhum valor já pago é devolvido; as
                  cobranças lançadas continuam no histórico.
                </DialogContentText>
                {erroCancelar !== null && (
                  <Alert severity="error" data-testid="erro-cancelar-assinatura">
                    {erroCancelar}
                  </Alert>
                )}
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button
                onClick={() => {
                  setEtapaConfirmacao(1)
                  setErroCancelar(null)
                }}
                disabled={cancelando}
                data-testid="botao-voltar-cancelar"
              >
                Voltar
              </Button>
              <Button
                variant="contained"
                color="error"
                onClick={() => void confirmarCancelamento()}
                disabled={cancelando}
                data-testid="botao-confirmar-cancelar"
              >
                {cancelando ? (
                  <Stack direction="row" spacing={1.5} alignItems="center">
                    <CircularProgress size={18} color="inherit" />
                    <span>Cancelando…</span>
                  </Stack>
                ) : (
                  "Cancelar assinatura em definitivo"
                )}
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </Container>
  )
}
