/**
 * ClienteWhatsApp — tela custom «WhatsApp» do ambiente administrativo do
 * CLIENTE da vitrine (tarefa "Associação ao WhatsApp", subtarefa 6).
 *
 * O cliente logado (perfil `visualizador` do grupo "Cliente" do config)
 * conecta o próprio número de WhatsApp ao atendente entregue e define quem
 * a IA pode responder. Identidade NÃO sai da tela: as três rotas
 * (`GET/POST/PUT /vitrine/cliente/whatsapp[...]`) resolvem o atendente
 * server-side pelo `sub` do token — nenhum agenteId/pedidoId/e-mail atravessa
 * o payload (mesma regra das rotas de treinamento).
 *
 * Estados honestos (a verdade é sempre a resposta do servidor):
 * - carregando: spinner;
 * - 404 (nenhum atendente ativo): mensagem clara do backend, sem editor —
 *   o WhatsApp fica disponível após a entrega do agente;
 * - outro erro de carga: falha genérica com "Tentar de novo";
 * - pareamento (chip com rótulos/cores do padrão `PedidoAcompanhamento`):
 *   pendente → botão «Conectar meu WhatsApp»; qr_gerado → QR com
 *   instruções + poll não-bloqueante a cada 3 s (para sozinho ao
 *   parear/expirar, com expiração local do `expiresAt` e regeração);
 *   pareado → ação desabilitada com explicação (gerar QR agora devolve 409
 *   — desligaria o número ativo); expirado → «Regerar QR»;
 * - alcance (mesmo contrato shared das outras superfícies): «Qualquer
 *   número (todos)» | «Somente permitidos (whitelist)» | «Lista negra (não
 *   responder a estes números)»; o editor de lista E.164 (adicionar com
 *   máscara, validar, dedup, remover) espelha o widget da seção de
 *   acompanhamento; lista vazia no modo que exige lista é recusada local-
 *   mente com erro inline — nunca vira requisição; 400/409/502 do servidor
 *   aparecem com a mensagem tal qual.
 *
 * Transporte: exclusivamente as funções tipadas de
 * `@biblioteca-global/api-client` (vitrine-cliente-whatsapp-client) via
 * bundle autenticado do projeto (`useApi`) — zero fetch direto na UI.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  Divider,
  FormControlLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import {
  ApiClientError,
  isApiClientError,
  vitrineClienteWhatsappConsultar,
  vitrineClienteWhatsappDefinirAlcance,
  vitrineClienteWhatsappGerarQr,
} from "@biblioteca-global/api-client"
import type {
  VitrineWhatsappAlcance,
  VitrineWhatsappStatusPareamento,
} from "@biblioteca-global/shared"
import {
  VITRINE_WHATSAPP_BLACKLIST_MAX,
  VITRINE_WHATSAPP_WHITELIST_MAX,
} from "@biblioteca-global/shared"
import { formatTelefone } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import {
  formatarDataHora,
  numeroParaE164,
  ROTULOS_PAREAMENTO,
  WHATSAPP_POLL_INTERVALO_MS,
} from "./PedidoAcompanhamento"

export const componentId = "vitrine-cliente-whatsapp"

type EstadoTela = "carregando" | "pronto" | "sem-atendente" | "erro"

/** Mensagem de erro canônica das ações da tela (nunca dado inventado). */
function mensagemErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  if (erro instanceof Error) return erro.message
  return "Falha inesperada"
}

export default function ClienteWhatsApp(): ReactNode {
  const bundle = useApi()
  const http = bundle?.http

  const [estado, setEstado] = useState<EstadoTela>("carregando")
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [recarga, setRecarga] = useState(0)

  const [status, setStatus] = useState<VitrineWhatsappStatusPareamento>("pendente")
  const [qr, setQr] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<string | null>(null)
  const [gerando, setGerando] = useState(false)
  const [erroQr, setErroQr] = useState<string | null>(null)
  const [avisoPoll, setAvisoPoll] = useState(false)

  const [alcance, setAlcance] = useState<VitrineWhatsappAlcance>("todos")
  const [numerosPermitidos, setNumerosPermitidos] = useState<string[]>([])
  const [numerosBloqueados, setNumerosBloqueados] = useState<string[]>([])
  const [novoNumero, setNovoNumero] = useState("")
  const [erroNumeros, setErroNumeros] = useState<string | null>(null)
  const [salvandoAlcance, setSalvandoAlcance] = useState(false)
  const [erroAlcance, setErroAlcance] = useState<string | null>(null)
  const [sucessoAlcance, setSucessoAlcance] = useState(false)

  /**
   * Aplica apenas o pareamento (poll/409/retry). Em 'qr_gerado' sem QR no
   * payload (cache perdido no servidor) a única saída honesta é expirado →
   * regerar — não se mostra QR que não existe (padrão da seção pública).
   */
  const aplicarPareamento = useCallback(
    (dados: {
      statusPareamento: VitrineWhatsappStatusPareamento
      qr: string | null
      expiresAt: string | null
    }) => {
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
    if (!http) return false
    try {
      aplicarPareamento(await vitrineClienteWhatsappConsultar(http))
      return true
    } catch {
      setAvisoPoll(true)
      return false
    }
  }, [http, aplicarPareamento])

  // Carga inicial (e "Tentar de novo"): estado efetivo completo do MEU
  // atendente — pareamento + alcance + as duas listas, em uma única chamada.
  useEffect(() => {
    if (!http) {
      setEstado("erro")
      setErroCarga("Sessão indisponível — faça login novamente")
      return
    }
    let vivo = true
    setEstado((atual) => (atual === "pronto" ? atual : "carregando"))
    vitrineClienteWhatsappConsultar(http)
      .then((dados) => {
        if (!vivo) return
        aplicarPareamento(dados)
        setAlcance(dados.alcance)
        setNumerosPermitidos(dados.numerosPermitidos ?? [])
        setNumerosBloqueados(dados.numerosBloqueados ?? [])
        setErroCarga(null)
        setEstado("pronto")
      })
      .catch((falha: unknown) => {
        if (!vivo) return
        if (falha instanceof ApiClientError && falha.status === 404) {
          // Nenhum atendente ativo — mensagem do servidor, sem editor.
          setErroCarga(falha.message)
          setEstado("sem-atendente")
          return
        }
        setErroCarga(mensagemErro(falha))
        setEstado("erro")
      })
    return () => {
      vivo = false
    }
  }, [http, recarga, aplicarPareamento])

  // Poll não-bloqueante: roda só com QR em aberto, a cada 3 s; para sozinho
  // quando o estado fica terminal (pareado/expirado) ou o QR vence local.
  useEffect(() => {
    if (estado !== "pronto" || status !== "qr_gerado" || !http) return
    let vivo = true
    const id = setInterval(() => {
      const vencido = expiresAt !== null && Date.now() >= Date.parse(expiresAt)
      if (vencido) {
        setStatus("expirado")
        setQr(null)
        setExpiresAt(null)
        return
      }
      void vitrineClienteWhatsappConsultar(http)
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
  }, [estado, status, expiresAt, http, aplicarPareamento])

  /** «Conectar meu WhatsApp»/«Regerar QR»: POST /qr e retoma o poll. */
  const aoConectar = useCallback(async () => {
    if (!http) return
    setGerando(true)
    setErroQr(null)
    try {
      const resposta = await vitrineClienteWhatsappGerarQr(http)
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
        setErroQr(`Não foi possível gerar o QR agora (${erro.status}). Tente novamente mais tarde.`)
      } else {
        setErroQr("Erro de conexão ao gerar o QR. Verifique sua internet e tente novamente.")
      }
    } finally {
      setGerando(false)
    }
  }, [http, atualizarPareamento])

  /** Adiciona o número mascarado à lista do modo ativo (dedup + limite). */
  const aoAdicionarNumero = useCallback(() => {
    setErroNumeros(null)
    setSucessoAlcance(false)
    const alvoListaNegra = alcance === "lista_negra"
    const lista = alvoListaNegra ? numerosBloqueados : numerosPermitidos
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
    else setNumerosPermitidos((atual) => [...atual, e164])
    setNovoNumero("")
  }, [novoNumero, numerosPermitidos, numerosBloqueados, alcance])

  /**
   * Salva o alcance (PUT /alcance): o modo que exige lista vazia é recusado
   * localmente com erro claro — nunca vira requisição; a resposta ecoa o
   * estado efetivamente gravado (cada modo carrega só a própria lista) e a
   * tela adota as duas listas dela.
   */
  const aoSalvarAlcance = useCallback(async () => {
    if (!http) return
    setErroAlcance(null)
    setSucessoAlcance(false)
    if (alcance === "whitelist" && numerosPermitidos.length === 0) {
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
      const resposta = await vitrineClienteWhatsappDefinirAlcance(http, {
        alcance,
        numerosPermitidos: alcance === "whitelist" ? numerosPermitidos : undefined,
        numerosBloqueados: alcance === "lista_negra" ? numerosBloqueados : undefined,
      })
      setNumerosPermitidos(resposta.numerosPermitidos ?? [])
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
        setErroAlcance(`Não foi possível salvar o alcance agora (${erro.status}). Tente novamente mais tarde.`)
      } else {
        setErroAlcance("Erro de conexão ao salvar o alcance. Verifique sua internet e tente novamente.")
      }
    } finally {
      setSalvandoAlcance(false)
    }
  }, [http, alcance, numerosPermitidos, numerosBloqueados])

  const rotulo = ROTULOS_PAREAMENTO[status]
  const editorAtivo = alcance === "whitelist" || alcance === "lista_negra"
  const listaAlvo = alcance === "lista_negra" ? numerosBloqueados : numerosPermitidos

  return (
    <Stack spacing={2} sx={{ maxWidth: 960 }}>
      <Box>
        <Typography variant="h6" fontWeight={800}>
          WhatsApp
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Conecte o número de WhatsApp do seu atendente e decida quem ele pode
          responder — tudo aqui, sem intervenção da Global.
        </Typography>
      </Box>

      {estado === "carregando" && (
        <Stack direction="row" spacing={1.5} alignItems="center" data-testid="whatsapp-loading">
          <CircularProgress size={22} />
          <Typography variant="body2">Carregando seu WhatsApp...</Typography>
        </Stack>
      )}

      {estado === "sem-atendente" && (
        <Alert severity="info" data-testid="aviso-sem-atendente">
          {erroCarga ??
            "Nenhum atendente ativo vinculado ao seu usuário — o WhatsApp fica disponível após a entrega do agente na vitrine."}
          <Button size="small" onClick={() => setRecarga((t) => t + 1)} data-testid="botao-recarregar-sem-atendente">
            Tentar de novo
          </Button>
        </Alert>
      )}

      {estado === "erro" && (
        <Alert severity="error" data-testid="erro-carregamento">
          {erroCarga ?? "Não foi possível carregar o estado do WhatsApp agora."}
          <Button size="small" onClick={() => setRecarga((t) => t + 1)} data-testid="botao-tentar-de-novo">
            Tentar de novo
          </Button>
        </Alert>
      )}

      {estado === "pronto" && (
        <>
          <Card variant="outlined" sx={{ p: 2 }} data-testid="cartao-pareamento">
            <Stack spacing={1.5}>
              <Stack direction="row" alignItems="center" spacing={1}>
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                  Pareamento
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
                Abra no celular: WhatsApp → Aparelhos conectados → Conectar
                aparelho e escaneie o QR gerado aqui. O número pareado passa a
                responder pelos seus clientes.
              </Typography>

              {avisoPoll && (
                <Alert severity="info" data-testid="aviso-poll-whatsapp">
                  Não foi possível atualizar o estado do WhatsApp agora.
                  <Button size="small" onClick={() => void atualizarPareamento()} data-testid="botao-recarregar-whatsapp">
                    Tentar de novo
                  </Button>
                </Alert>
              )}

              {status === "pareado" ? (
                <>
                  <Button
                    variant="contained"
                    disabled
                    sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
                    data-testid="botao-conectar-whatsapp"
                  >
                    Conectar meu WhatsApp
                  </Button>
                  <Typography variant="body2" data-testid="aviso-pareado">
                    Pareamento concluído — o atendente já responde pelo número
                    conectado. Gerar um novo QR agora desligaria o número ativo
                    (conflito 409); para trocar de número, fale com o time da
                    Global.
                  </Typography>
                </>
              ) : status === "expirado" ? (
                <Button
                  variant="outlined"
                  onClick={() => void aoConectar()}
                  disabled={gerando || !http}
                  sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
                  data-testid="botao-regerar-qr"
                >
                  {gerando ? "Gerando QR…" : "Regerar QR"}
                </Button>
              ) : (
                <Button
                  variant="contained"
                  onClick={() => void aoConectar()}
                  disabled={gerando || status === "qr_gerado" || !http}
                  sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
                  data-testid="botao-conectar-whatsapp"
                >
                  {gerando && status !== "qr_gerado" ? (
                    <Stack direction="row" spacing={1.5} alignItems="center">
                      <CircularProgress size={18} color="inherit" />
                      <span>Gerando QR…</span>
                    </Stack>
                  ) : (
                    "Conectar meu WhatsApp"
                  )}
                </Button>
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
            </Stack>
          </Card>

          <Card variant="outlined" sx={{ p: 2 }} data-testid="cartao-alcance">
            <Stack spacing={1.5}>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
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
                  // Cada modo tem sua própria lista em edição.
                  setNovoNumero("")
                  setErroNumeros(null)
                }}
                data-testid="grupo-alcance"
              >
                <FormControlLabel
                  value="todos"
                  control={<Radio size="small" />}
                  label="Qualquer número (todos)"
                />
                <FormControlLabel
                  value="whitelist"
                  control={<Radio size="small" />}
                  label="Somente permitidos (whitelist)"
                />
                <FormControlLabel
                  value="lista_negra"
                  control={<Radio size="small" />}
                  label="Lista negra (não responder a estes números)"
                />
              </RadioGroup>

              {editorAtivo && (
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
                  {listaAlvo.length === 0 ? (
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
                      {listaAlvo.map((numero) => (
                        <Chip
                          key={numero}
                          size="small"
                          label={numero}
                          onDelete={() =>
                            alcance === "lista_negra"
                              ? setNumerosBloqueados((atual) => atual.filter((n) => n !== numero))
                              : setNumerosPermitidos((atual) => atual.filter((n) => n !== numero))
                          }
                          data-testid={`chip-${alcance === "lista_negra" ? "bloqueado" : "numero"}-${numero}`}
                        />
                      ))}
                    </Stack>
                  )}
                  {erroNumeros !== null && (
                    <Typography variant="caption" color="error" data-testid="erro-adicionar-numero">
                      {erroNumeros}
                    </Typography>
                  )}
                </Stack>
              )}

              <Divider />

              <Button
                variant="contained"
                size="small"
                onClick={() => void aoSalvarAlcance()}
                disabled={salvandoAlcance || !http}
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
        </>
      )}
    </Stack>
  )
}
