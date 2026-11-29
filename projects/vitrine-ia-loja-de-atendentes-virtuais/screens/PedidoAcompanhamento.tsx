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
  Divider,
  Stack,
  Typography,
} from "@mui/material"
import { ApiClientError, VitrinePublicaClient } from "@biblioteca-global/api-client"
import type {
  VitrinePedidoAcompanhamento,
  VitrinePedidoStatus,
} from "@biblioteca-global/shared"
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
      window.location.assign(checkout.checkoutUrl)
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
    </Container>
  )
}
