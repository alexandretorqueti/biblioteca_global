/**
 * PedidoCompra — formulário público de autoatendimento da Vitrine IA
 * (macro #10, posição 3/11 — subtarefa 2; REQ-F-004/REQ-F-015).
 *
 * Regras da subtarefa:
 * - UI não fala HTTP: todo transporte via `VitrinePublicaClient`
 *   (packages/api-client) — planos vêm de `GET /vitrine/conteudo`
 *   (seleção POR NOME, apenas planos ativos) e a criação vai em
 *   `POST /vitrine/pedidos` multipart montado pelo cliente;
 * - máscara de telefone da plataforma (`formatTelefone` de
 *   `@biblioteca-global/ui`) e validação de cliente pelo MESMO contrato
 *   Zod server-side (`vitrinePedidoDadosSchema`: e-mail, telefone via
 *   `isValidBrPhone`, maxLengths, ciclo, consentimento literal) — a
 *   autoridade é o backend: erros 400 chegam como `ApiClientError` com a
 *   mensagem clara do servidor e são exibidos como estado global;
 * - envio bloqueado sem consentimento LGPD marcado (checkbox obrigatório);
 * - arquivos restringidos a .pdf/.docx/.txt: `accept` no input + rejeição
 *   ANTES do envio com mensagem por arquivo (extensão, vazio, limite de
 *   bytes e máximo de arquivos — limites espelhados do service para
 *   comunicação na UI; a validação canônica continua server-side);
 * - texto livre vira campo `textoLivre` do multipart (documento
 *   `texto_livre` no backend), com o mesmo teto de caracteres do contrato;
 * - sucesso → confirmação com o token de acompanhamento retornado pelo
 *   backend e link para `/vitrine-ia/pedido/:token` (nunca um id interno).
 *
 * Nenhum copy comercial ou telefone é hardcoded aqui: rótulos são
 * funcionais (campos/ações) e os planos/texto vêm do conteúdo publicado.
 *
 * Fase 2 (macro #10, posição 11/11 — subtarefa 2; REQ-F-003/012/013/014):
 * o `usePonteIsaFormulario` escuta postMessages de MESMA ORIGIN validados
 * por `vitrineIsaMensagemSchema` (subtarefa 1) — `abrir_formulario` traz o
 * formulário para exibição/foco e `preenchimento` aplica campo a campo no
 * MESMO estado local que o usuário digitaria (incremental; edição manual
 * subsequente vence o re-preenchimento; feedback discreto por campo, tudo
 * segue editável). Submissão, validação Zod, multipart, checkout e
 * acompanhamento permanecem intocados — a fonte única continua o backend.
 * O widget (`WidgetIsaVendas`) repete o gate de fase: sem agente publicado,
 * nada de iframe.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react"
import { Link, useSearchParams } from "react-router-dom"
import {
  Alert,
  Box,
  Button,
  Card,
  Checkbox,
  Chip,
  CircularProgress,
  Container,
  FormControl,
  FormControlLabel,
  FormHelperText,
  FormLabel,
  IconButton,
  InputLabel,
  MenuItem,
  Radio,
  RadioGroup,
  Select,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import CloseIcon from "@mui/icons-material/Close"
import { ApiClientError, VitrinePublicaClient } from "@biblioteca-global/api-client"
import {
  VITRINE_NOME_AGENTE_MAX,
  VITRINE_TEXTO_LIVRE_MAX_CHARS,
  vitrineIsaMensagemSchema,
  vitrinePedidoDadosSchema,
  type VitrineCupomMotivoValidacao,
  type VitrineCupomValidacaoResposta,
  type VitrineIsaCampos,
  type VitrinePedidoCiclo,
  type VitrinePedidoCriacaoResposta,
  type VitrinePublicaPlano,
} from "@biblioteca-global/shared"
import { formatTelefone } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { WidgetIsaVendas } from "./widget-isa"

/**
 * Limites ESPELHADOS do backend para comunicação e pré-checagem na UI
 * (`vitrine-pedidos.constantes.ts` + env `VITRINE_UPLOAD_MAX_BYTES`,
 * default 10 MB). A autoridade é server-side: se o env divergir, o 400 do
 * service (com o limite real) é exibido como mensagem global.
 */
export const LIMITE_ARQUIVO_BYTES_UI = 10 * 1024 * 1024
export const MAX_ARQUIVOS_UI = 10
const EXTENSOES_ACEITAS = ["pdf", "docx", "txt"] as const

/** Extensão em minúsculas do nome do arquivo ("" quando não há extensão). */
export function extensaoArquivo(nome: string): string {
  const ponto = nome.lastIndexOf(".")
  return ponto > 0 ? nome.slice(ponto + 1).toLowerCase() : ""
}

/** Remove o prefixo país do campo mascarado — o contrato aceita DDD+número. */
export function telefoneParaEnvio(valorMascarado: string): string {
  const valor = valorMascarado.trim()
  return valor.startsWith("+55") ? valor.slice(3).trim() : valor
}

/** Tamanho humanizado pt-BR (KB/MB) para a lista de arquivos. */
export function formatarTamanho(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} KB`
  return `${(bytes / (1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} MB`
}

/**
 * Pré-checagem client-side da whitelist (extensão, vazio, tamanho) e do
 * máximo de arquivos. Devolve os aceitos e a mensagem clara por rejeitado
 * — o backend revalida tudo (fonte única).
 */
export function revisarArquivos(
  atuais: readonly File[],
  novas: readonly File[],
): { aceitos: File[]; rejeicoes: string[]; estourouLimite: boolean } {
  const aceitos: File[] = [...atuais]
  const rejeicoes: string[] = []
  let estourouLimite = false
  for (const arquivo of novas) {
    const nome = arquivo.name || "arquivo sem nome"
    const extensao = extensaoArquivo(arquivo.name ?? "")
    if (!EXTENSOES_ACEITAS.includes(extensao as (typeof EXTENSOES_ACEITAS)[number])) {
      rejeicoes.push(`"${nome}": tipo não aceito. Envie apenas PDF, DOCX ou TXT.`)
      continue
    }
    if (arquivo.size === 0) {
      rejeicoes.push(`"${nome}" está vazio — remova-o antes de enviar.`)
      continue
    }
    if (arquivo.size > LIMITE_ARQUIVO_BYTES_UI) {
      rejeicoes.push(
        `"${nome}" tem ${formatarTamanho(arquivo.size)} — o limite é ${formatarTamanho(LIMITE_ARQUIVO_BYTES_UI)} por arquivo.`,
      )
      continue
    }
    if (aceitos.length >= MAX_ARQUIVOS_UI) {
      rejeicoes.push(`Máximo de ${MAX_ARQUIVOS_UI} arquivos por pedido — "${nome}" não foi adicionado.`)
      estourouLimite = true
      continue
    }
    aceitos.push(arquivo)
  }
  return { aceitos, rejeicoes, estourouLimite }
}

type ErrosCampo = Partial<Record<"nomeNegocio" | "nomeContato" | "nomeAgente" | "email" | "telefone" | "plano" | "ciclo" | "consentimentoLgpd", string>>

/**
 * Campos que a ISA pode preencher — projeção da whitelist do contrato
 * (`vitrineIsaCamposSchema` = `vitrinePedidoDadosSchema` sem consentimento,
 * tudo opcional). `textoLivre`, arquivos e `consentimentoLgpd` NÃO existem
 * aqui: continuam exclusivamente manuais.
 */
export type CampoPreenchivelIsa = keyof VitrineIsaCampos

/** Aviso discreto exibido no helperText de campo preenchido pela ISA. */
export const DICA_ISA_CAMPO = "Preenchido pela atendente — revise e edite à vontade"

/**
 * Rótulos por motivo de recusa do cupom (tarefa 1269/S2 — C3). A mensagem
 * canônica vem SEMPRE do servidor (`mensagem` do contrato); estes rótulos
 * apenas categorizam o Alert por severidade — o motivo enumerado nunca é
 * texto livre.
 */
export const ROTULO_MOTIVO_CUPOM: Record<VitrineCupomMotivoValidacao, string> = {
  valido: "Cupom aplicado",
  invalido: "Cupom inválido",
  inativo: "Cupom inativo",
  expirado: "Cupom expirado",
  esgotado: "Cupom esgotado",
  auto_cupom: "Cupom do próprio comprador",
}

/** Severidade do Alert por motivo (valido=success; demais=warning). */
export const SEVERIDADE_MOTIVO_CUPOM: Record<
  VitrineCupomMotivoValidacao,
  "success" | "warning"
> = {
  valido: "success",
  invalido: "warning",
  inativo: "warning",
  expirado: "warning",
  esgotado: "warning",
  auto_cupom: "warning",
}

/** Formata centavos como BRL pt-BR (29700 → "R$ 297,00"). */
export function formatarCentavosCupom(centavos: number): string {
  return (centavos / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  })
}

export interface PonteIsaFormularioResultado {
  /** Campos ainda com valor vindo da ISA (feedback visual "editável"). */
  preenchidosPorIsa: ReadonlySet<string>
  /**
   * Chamado no onChange manual de cada campo: marca prioridade do usuário
   * (re-preenchimentos da ISA são ignorados para o campo) e retira a dica
   * visual assim que o valor deixa de ser o da assistente.
   */
  marcarEdicaoManual: (campo: CampoPreenchivelIsa) => void
}

/**
 * usePonteIsaFormulario — receptáculo da ponte ISA→formulário (REQ-F-003/
 * 012/013). Regras de segurança e precedência:
 * - só aceita mensagens com `event.origin === window.location.origin` — a
 *   página do agente roda na MESMA origem da aplicação (src do widget), e
 *   qualquer outra origem é descartada em silêncio;
 * - payload validado por `vitrineIsaMensagemSchema` (strict, da subtarefa 1)
 *   — schema inválido, `tipo` desconhecido ou campo fora da whitelist
 *   simplesmente não chega ao formulário (sem exceção, sem console);
 * - `abrir_formulario` delega ao host a exibição/foco do formulário;
 * - `preenchimento` é incremental: cada mensagem pode trazer um subsetor de
 *   `campos`; campo com edição manual posterior ao último preenchimento da
 *   ISA NUNCA é sobrescrito (flag `editadoPorUsuario` por campo);
 * - o que a ponte faz é apenas escrever no MESMO estado local que o usuário
 *   digitaria — submissão/validação/checkout seguem intocados.
 */
export function usePonteIsaFormulario(parametros: {
  /** `false` desliga a escuta (ex.: formulário já substituído pela confirmação). */
  ativo: boolean
  /** Aplica um valor de whitelist ao estado do formulário (campo a campo). */
  aoAplicarCampo: (campo: CampoPreenchivelIsa, valor: string) => void
  /** Traz o formulário para exibição/foco (`abrir_formulario`). */
  aoAbrirFormulario: () => void
}): PonteIsaFormularioResultado {
  const { ativo, aoAplicarCampo, aoAbrirFormulario } = parametros
  // Refs mantêm os callbacks correntes sem re-registrar o listener a cada
  // render (o efeito depende apenas de `ativo`).
  const aplicarRef = useRef(aoAplicarCampo)
  aplicarRef.current = aoAplicarCampo
  const abrirRef = useRef(aoAbrirFormulario)
  abrirRef.current = aoAbrirFormulario
  /** Campos editados manualmente — prioridade do usuário é pegajosa. */
  const editadosPorUsuarioRef = useRef<Set<string>>(new Set())
  const [preenchidosPorIsa, setPreenchidosPorIsa] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!ativo) return
    const aoMensagem = (evento: MessageEvent): void => {
      if (evento.origin !== window.location.origin) return
      const resultado = vitrineIsaMensagemSchema.safeParse(evento.data)
      if (!resultado.success) return
      const mensagem = resultado.data
      if (mensagem.tipo === "abrir_formulario") {
        abrirRef.current()
        return
      }
      for (const [campo, valor] of Object.entries(mensagem.campos) as [
        CampoPreenchivelIsa,
        string | undefined,
      ][]) {
        if (valor === undefined) continue
        if (editadosPorUsuarioRef.current.has(campo)) continue
        aplicarRef.current(campo, valor)
        setPreenchidosPorIsa((atual) =>
          atual.has(campo) ? atual : new Set(atual).add(campo),
        )
      }
    }
    window.addEventListener("message", aoMensagem)
    return () => window.removeEventListener("message", aoMensagem)
  }, [ativo])

  const marcarEdicaoManual = useCallback((campo: CampoPreenchivelIsa): void => {
    editadosPorUsuarioRef.current.add(campo)
    setPreenchidosPorIsa((atual) => {
      if (!atual.has(campo)) return atual
      const proximo = new Set(atual)
      proximo.delete(campo)
      return proximo
    })
  }, [])

  return { preenchidosPorIsa, marcarEdicaoManual }
}

type EstadoCarregamento = "carregando" | "pronto" | "erro"

const ROTULO_CICLO: Record<VitrinePedidoCiclo, string> = {
  mensal: "Mensal",
  anual: "Anual",
}

export default function PedidoCompra(): ReactNode {
  const bundle = useApi()
  const cliente = useMemo(
    () => (bundle ? new VitrinePublicaClient(bundle.http) : undefined),
    [bundle],
  )
  const [searchParams] = useSearchParams()

  // ── planos (fonte: conteúdo público ativo) ─────────────────────────────
  const [estadoPlanos, setEstadoPlanos] = useState<EstadoCarregamento>("carregando")
  const [planos, setPlanos] = useState<VitrinePublicaPlano[]>([])
  // Gate de fase da ponte ISA (subtarefa 2): vem do conteúdo público
  // (`isaVendasAgenteId`, env) — vazio ⇒ nem widget nem necessidade de escuta.
  const [isaVendasAgenteId, setIsaVendasAgenteId] = useState("")

  const carregarPlanos = useCallback(() => {
    if (!cliente) {
      setEstadoPlanos("erro")
      return
    }
    let vivo = true
    setEstadoPlanos("carregando")
    cliente
      .obterConteudo()
      .then((conteudo) => {
        if (!vivo) return
        setPlanos(conteudo.planos)
        setIsaVendasAgenteId(conteudo.isaVendasAgenteId)
        setEstadoPlanos("pronto")
      })
      .catch(() => {
        if (!vivo) return
        setEstadoPlanos("erro")
      })
    return () => {
      vivo = false
    }
  }, [cliente])

  useEffect(() => carregarPlanos(), [carregarPlanos])

  // ── campos do formulário ────────────────────────────────────────────────
  const [nomeNegocio, setNomeNegocio] = useState("")
  const [nomeContato, setNomeContato] = useState("")
  const [nomeAgente, setNomeAgente] = useState("")
  const [email, setEmail] = useState("")
  const [telefone, setTelefone] = useState("")
  const [plano, setPlano] = useState("")
  const [ciclo, setCiclo] = useState<VitrinePedidoCiclo>("mensal")
  const [informacoesNegocio, setInformacoesNegocio] = useState("")
  const [textoLivre, setTextoLivre] = useState("")
  const [consentido, setConsentido] = useState(false)
  const [arquivos, setArquivos] = useState<File[]>([])
  const [rejeicoes, setRejeicoes] = useState<string[]>([])

  const [erros, setErros] = useState<ErrosCampo>({})
  const [erroGlobal, setErroGlobal] = useState<string | null>(null)
  const [enviando, setEnviando] = useState(false)
  const [confirmacao, setConfirmacao] = useState<VitrinePedidoCriacaoResposta | null>(null)
  const [avisoCheckout, setAvisoCheckout] = useState<string | null>(null)
  /** Feedback de venda paga por cupom (parcela zero — PSP pulado). */
  const [vendaPagaPorCupom, setVendaPagaPorCupom] = useState<string | null>(null)

  // ── Cupom de desconto (tarefa 1269/S6 — C3) ──────────────────────────
  // Campo OPCIONAL: validação via POST /vitrine/cupons/validar (blur/botão
  // aplicar) com preview do total; motivos claros NUNCA bloqueiam a compra
  // sem cupom. O código viaja no `dados` do multipart na criação do pedido.
  const [cupom, setCupom] = useState("")
  const [validandoCupom, setValidandoCupom] = useState(false)
  const [resultadoCupom, setResultadoCupom] = useState<VitrineCupomValidacaoResposta | null>(null)
  const [erroCupom, setErroCupom] = useState<string | null>(null)
  /** Código já validado contra o servidor — o que de fato vai no pedido. */
  const [cupomAplicado, setCupomAplicado] = useState<string | null>(null)

  // ── Ponte ISA→formulário (fase 2 — subtarefa 2; REQ-F-003/012/013) ──────
  const formularioRef = useRef<HTMLFormElement | null>(null)
  const primeiroCampoRef = useRef<HTMLInputElement | null>(null)

  /** Aplica um valor da whitelist no MESMO estado que a digitação usaria. */
  const aoAplicarCampoIsa = useCallback((campo: CampoPreenchivelIsa, valor: string): void => {
    switch (campo) {
      case "nomeNegocio":
        setNomeNegocio(valor)
        break
      case "nomeContato":
        setNomeContato(valor)
        break
      case "nomeAgente":
        setNomeAgente(valor)
        break
      case "email":
        setEmail(valor)
        break
      case "telefone":
        // Mesma máscara da digitação — o envio (`telefoneParaEnvio`) já
        // tolera o formato mascarado.
        setTelefone(formatTelefone(valor))
        break
      case "plano":
        setPlano(valor)
        break
      case "ciclo":
        setCiclo(valor === "anual" ? "anual" : "mensal")
        break
      case "informacoesNegocio":
        setInformacoesNegocio(valor)
        break
    }
  }, [])

  const aoAbrirFormularioIsa = useCallback((): void => {
    const form = formularioRef.current
    if (form && typeof form.scrollIntoView === "function") {
      form.scrollIntoView({ behavior: "smooth", block: "start" })
    }
    primeiroCampoRef.current?.focus()
  }, [])

  const { preenchidosPorIsa, marcarEdicaoManual } = usePonteIsaFormulario({
    ativo: confirmacao === null,
    aoAplicarCampo: aoAplicarCampoIsa,
    aoAbrirFormulario: aoAbrirFormularioIsa,
  })

  /** Helper com feedback discreto quando o valor veio da ISA (campo editável). */
  const ajudaCampo = (campo: CampoPreenchivelIsa, padrao: string): string =>
    preenchidosPorIsa.has(campo) ? DICA_ISA_CAMPO : padrao

  // Pré-seleção vinda da vitrine (?plano=<nome>) — só vale se o plano está
  // entre os planos ativos publicados; caso contrário, o usuário escolhe.
  useEffect(() => {
    if (estadoPlanos !== "pronto" || plano !== "") return
    const doLink = searchParams.get("plano")
    if (doLink && planos.some((p) => p.nome === doLink)) setPlano(doLink)
  }, [estadoPlanos, planos, searchParams, plano])

  const aoSelecionarArquivos = (evento: ChangeEvent<HTMLInputElement>) => {
    const selecionados = Array.from(evento.target.files ?? [])
    const resultado = revisarArquivos([], selecionados)
    setArquivos(resultado.aceitos)
    setRejeicoes(resultado.rejeicoes)
  }

  const removerArquivo = (indice: number) => {
    setArquivos((lista) => lista.filter((_, i) => i !== indice))
  }

  // ── Cupom (tarefa 1269/S6 — C3): validação + preview ────────────────────
  /**
   * Valida o código digitado no MESMO endpoint público do checkout
   * (`POST /vitrine/cupons/validar` via `validarCupom` do api-client). O
   * contexto (e-mail + plano + ciclo) habilita o preview anti-abuso e o
   * total com desconto; sem plano selecionado a validação roda só pelo
   * código. ERRO de transporte NUNCA bloqueia a compra: vira mensagem
   * discreta e o formulário segue sem cupom.
   */
  const aplicarCupom = useCallback(async (): Promise<void> => {
    if (!cliente) return
    const codigo = cupom.trim()
    setErroCupom(null)
    setResultadoCupom(null)
    setCupomAplicado(null)
    if (codigo === "") return
    setValidandoCupom(true)
    try {
      const resposta = await cliente.validarCupom({
        codigo,
        ...(email.trim() !== "" ? { email: email.trim() } : {}),
        ...(plano !== "" ? { plano } : {}),
        ...(plano !== "" ? { ciclo } : {}),
      })
      setResultadoCupom(resposta)
      if (resposta.valido) setCupomAplicado(codigo)
    } catch (erro) {
      if (erro instanceof ApiClientError && erro.status >= 500) {
        setErroCupom(
          "Não foi possível validar o cupom agora. Você pode enviar o pedido sem cupom — o desconto não será aplicado.",
        )
      } else {
        setErroCupom(erro instanceof ApiClientError ? erro.message : "Falha inesperada ao validar o cupom.")
      }
    } finally {
      setValidandoCupom(false)
    }
  }, [cliente, cupom, email, plano, ciclo])

  const aoEnviar = async (evento: FormEvent) => {
    evento.preventDefault()
    setErroGlobal(null)
    if (!cliente) {
      setErroGlobal("Serviço indisponível no momento. Tente novamente em instantes.")
      return
    }

    // Validação de cliente com o MESMO contrato do backend (strict): campos
    // obrigatórios, e-mail, telefone (isValidBrPhone), maxLengths, ciclo,
    // consentimento literal. A autoridade continua sendo o servidor.
    // Cupom (tarefa 1269/S6): SOMENTE o código já validado contra o servidor
    // (`cupomAplicado`) entra no payload — código digitado mas nunca aplicado
    // viaja vazio (a compra segue sem desconto; jamais bloqueada por ele).
    const tentativa: Record<string, unknown> = {
      nomeNegocio,
      nomeContato,
      nomeAgente,
      email,
      telefone: telefoneParaEnvio(telefone),
      plano,
      ciclo,
      informacoesNegocio: informacoesNegocio.trim() === "" ? undefined : informacoesNegocio,
      consentimentoLgpd: consentido,
      ...(cupomAplicado !== null ? { cupom: cupomAplicado } : {}),
    }
    const resultado = vitrinePedidoDadosSchema.safeParse(tentativa)
    if (!resultado.success) {
      const novosErros: ErrosCampo = {}
      for (const issue of resultado.error.issues) {
        const campo = String(issue.path[0] ?? "payload") as keyof ErrosCampo
        if (!novosErros[campo]) novosErros[campo] = issue.message
      }
      setErros(novosErros)
      if (novosErros.consentimentoLgpd) {
        setErroGlobal(novosErros.consentimentoLgpd)
      }
      return
    }
    setErros({})

    setEnviando(true)
    try {
      const resposta = await cliente.criarPedido({
        dados: resultado.data,
        arquivos,
        textoLivre: textoLivre.trim() === "" ? undefined : textoLivre,
      })

      // Pedido criado — tentar redirecionar ao checkout MP.
      // Se o checkout falhar (erro de rede, 409, 500), mostrar a confirmação
      // com token + link para acompanhamento onde o pagamento pode ser retomado.
      try {
        const checkout = await cliente.criarCheckout(resposta.tokenAcompanhamento)
        // Parcela zero paga por cupom (tarefa 1269/S2): SEM checkoutUrl —
        // a venda já está paga (PSP pulado). Nada para redirecionar:
        // confirmação com feedback claro de venda paga por cupom.
        if (checkout.status === "pago" && checkout.origemPagamento === "cupom") {
          setVendaPagaPorCupom(checkout.mensagem)
          setConfirmacao(resposta)
          setAvisoCheckout(null)
          return
        }
        if (checkout.status === "aguardando_pagamento") {
          window.location.assign(checkout.checkoutUrl)
          return
        }
      } catch (checkoutErro) {
        let aviso: string | null = null
        if (
          checkoutErro instanceof ApiClientError &&
          (checkoutErro.status === 409 || checkoutErro.code === "INVALID_RESPONSE")
        ) {
          // Checkout já existe ou resposta inválida — mostrar confirmação.
          aviso = null
        } else if (checkoutErro instanceof ApiClientError) {
          aviso = `Pedido enviado, mas não foi possível iniciar o pagamento agora (${checkoutErro.status}). Use o link de acompanhamento para pagar depois.`
        } else {
          // Erro de rede — mostrar confirmação com token.
          aviso = "Pedido enviado, mas não foi possível conectar ao pagamento agora. Use o link de acompanhamento para pagar depois."
        }
        setAvisoCheckout(aviso)
        setConfirmacao(resposta)
      }
    } catch (erro) {
      if (erro instanceof ApiClientError && erro.status === 400) {
        // O service devolve mensagem clara (campo: motivo / upload / plano
        // inativo) — exibida como estado global, sem inventar detalhes.
        setErroGlobal(erro.message)
      } else if (erro instanceof ApiClientError && erro.code === "INVALID_RESPONSE") {
        setErroGlobal("Resposta inesperada do servidor. Tente novamente em instantes.")
      } else {
        setErroGlobal("Não foi possível enviar o pedido agora. Verifique sua conexão e tente novamente.")
      }
    } finally {
      setEnviando(false)
    }
  }

  if (confirmacao) {
    return (
      <Container maxWidth="sm" sx={{ py: 6 }}>
        <Card variant="outlined" sx={{ p: 4 }} data-testid="confirmacao-sucesso">
          <Stack spacing={2.5}>
            <Typography variant="h4" component="h1" sx={{ fontWeight: 800 }}>
              Pedido enviado!
            </Typography>
            {avisoCheckout !== null && (
              <Alert severity="warning" data-testid="erro-global">
                {avisoCheckout}
              </Alert>
            )}
            <Alert severity="success" data-testid="confirmacao-mensagem">
              {confirmacao.mensagem}
            </Alert>
            {vendaPagaPorCupom !== null && (
              <Alert severity="success" data-testid="venda-paga-por-cupom">
                {vendaPagaPorCupom} O desconto do cupom cobriu a parcela deste pedido — não há
                cobrança pendente no provedor de pagamento.
              </Alert>
            )}
            <Typography variant="body2" color="text.secondary">
              Guarde o código de acompanhamento abaixo. Ele é a única forma de consultar o
              seu pedido:
            </Typography>
            <Box
              component="code"
              data-testid="token-acompanhamento"
              sx={{
                p: 1.5,
                borderRadius: 2,
                bgcolor: "action.hover",
                fontFamily: "monospace",
                fontSize: 13,
                wordBreak: "break-all",
              }}
            >
              {confirmacao.tokenAcompanhamento}
            </Box>
            <Button
              component={Link}
              to={`/vitrine-ia/pedido/${confirmacao.tokenAcompanhamento}`}
              variant="contained"
              size="large"
              sx={{ alignSelf: "flex-start", borderRadius: 999, px: 3, fontWeight: 700 }}
              data-testid="link-acompanhar"
            >
              Acompanhar meu pedido
            </Button>
            <Button
              component={Link}
              to="/vitrine-ia"
              color="inherit"
              sx={{ alignSelf: "flex-start" }}
            >
              Voltar para a vitrine
            </Button>
          </Stack>
        </Card>
      </Container>
    )
  }

  return (
    <>
      {/* Ponte de fase 2: widget com gate — sem agente publicado, nenhum iframe. */}
      <WidgetIsaVendas agenteId={isaVendasAgenteId} />
      <Container maxWidth="sm" sx={{ py: 6 }}>
      <Stack
        spacing={3}
        component="form"
        onSubmit={aoEnviar}
        noValidate
        data-testid="pedido-form"
        ref={formularioRef}
      >
        <Box>
          <Typography variant="h4" component="h1" sx={{ fontWeight: 800 }}>
            Pedido de compra
          </Typography>
          <Typography variant="body1" color="text.secondary">
            Conte sobre o seu negócio e envie o material que a atendente virtual deve
            conhecer. Você recebe um código para acompanhar o pedido.
          </Typography>
        </Box>

        {erroGlobal !== null && (
          <Alert severity="error" data-testid="erro-global">
            {erroGlobal}
          </Alert>
        )}

        <TextField
          label="Nome do negócio"
          value={nomeNegocio}
          onChange={(e) => {
            setNomeNegocio(e.target.value)
            marcarEdicaoManual("nomeNegocio")
          }}
          inputRef={primeiroCampoRef}
          error={Boolean(erros.nomeNegocio)}
          helperText={erros.nomeNegocio ?? ajudaCampo("nomeNegocio", "Como sua empresa se chama")}
          inputProps={{ maxLength: 160 }}
          required
          fullWidth
          autoComplete="organization"
        />
        <TextField
          label="Nome do contato"
          value={nomeContato}
          onChange={(e) => {
            setNomeContato(e.target.value)
            marcarEdicaoManual("nomeContato")
          }}
          error={Boolean(erros.nomeContato)}
          helperText={erros.nomeContato ?? ajudaCampo("nomeContato", "Quem fala com a gente sobre este pedido")}
          inputProps={{ maxLength: 160 }}
          required
          fullWidth
          autoComplete="name"
        />
        <TextField
          label="Nome do agente"
          value={nomeAgente}
          onChange={(e) => {
            setNomeAgente(e.target.value)
            marcarEdicaoManual("nomeAgente")
          }}
          error={Boolean(erros.nomeAgente)}
          helperText={erros.nomeAgente ?? ajudaCampo("nomeAgente", "Como a sua IA deve se chamar nos atendimentos")}
          inputProps={{ maxLength: VITRINE_NOME_AGENTE_MAX, "data-testid": "campo-nome-agente" }}
          required
          fullWidth
          autoComplete="off"
        />
        <TextField
          label="E-mail"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value)
            marcarEdicaoManual("email")
          }}
          error={Boolean(erros.email)}
          helperText={erros.email ?? ajudaCampo("email", "Usado só para este pedido")}
          inputProps={{ maxLength: 160, type: "email" }}
          required
          fullWidth
          autoComplete="email"
        />
        <TextField
          label="Telefone (WhatsApp)"
          value={telefone}
          onChange={(e) => {
            setTelefone(formatTelefone(e.target.value))
            marcarEdicaoManual("telefone")
          }}
          error={Boolean(erros.telefone)}
          helperText={erros.telefone ?? ajudaCampo("telefone", "Com DDD — máscara aplicada automaticamente")}
          inputProps={{ inputMode: "tel", maxLength: 20, "data-testid": "campo-telefone" }}
          required
          fullWidth
          autoComplete="tel"
        />

        <FormControl fullWidth required>
          <InputLabel id="plano-label">Plano</InputLabel>
          <Select
            labelId="plano-label"
            label="Plano"
            value={plano}
            onChange={(e) => {
              setPlano(e.target.value)
              marcarEdicaoManual("plano")
            }}
            error={Boolean(erros.plano)}
            disabled={estadoPlanos !== "pronto" || enviando}
            data-testid="campo-plano"
          >
            {planos.map((p) => (
              <MenuItem key={p.nome} value={p.nome}>
                {p.nome}
              </MenuItem>
            ))}
          </Select>
          <FormHelperText
            sx={{
              ml: 0,
              mr: 0,
              ...(estadoPlanos === "carregando" ? { minHeight: 1, color: "text.disabled" } : {}),
            }}
          >
            {estadoPlanos === "carregando" && "Carregando planos…"}
            {estadoPlanos === "erro" && "Não foi possível carregar os planos. Tente novamente."}
            {estadoPlanos === "pronto" && planos.length === 0 && "Nenhum plano disponível no momento."}
            {estadoPlanos === "pronto" && planos.length > 0 && (erros.plano ?? ajudaCampo("plano", "Selecione um plano ativo"))}
          </FormHelperText>
        </FormControl>

        <FormControl component="fieldset" required>
          <FormLabel component="legend">Ciclo de cobrança</FormLabel>
          <RadioGroup
            row
            value={ciclo}
            onChange={(e) => {
              setCiclo(e.target.value === "anual" ? "anual" : "mensal")
              marcarEdicaoManual("ciclo")
            }}
          >
            <FormControlLabel value="mensal" control={<Radio />} label={ROTULO_CICLO.mensal} />
            <FormControlLabel value="anual" control={<Radio />} label={ROTULO_CICLO.anual} />
          </RadioGroup>
          {erros.ciclo ? (
            <FormHelperText error>{erros.ciclo}</FormHelperText>
          ) : (
            preenchidosPorIsa.has("ciclo") && <FormHelperText>{DICA_ISA_CAMPO}</FormHelperText>
          )}
        </FormControl>

        {/* ── Cupom de desconto (tarefa 1269/S6 — C3) ──────────────────────
           Campo OPCIONAL: código validado via POST /vitrine/cupons/validar
           (blur ou botão «Aplicar») com preview do total; motivos claros
           NUNCA bloqueiam a compra sem cupom. O código só entra no pedido
           quando o servidor o marcou como válido (cupomAplicado). */}
        <Stack direction="row" spacing={1} alignItems="flex-start">
          <TextField
            label="Cupom (opcional)"
            value={cupom}
            onChange={(e) => {
              setCupom(e.target.value.toUpperCase())
              // Editar o código invalida qualquer validação anterior.
              setResultadoCupom(null)
              setCupomAplicado(null)
              setErroCupom(null)
            }}
            onBlur={() => {
              if (cupom.trim() !== "" && resultadoCupom === null) void aplicarCupom()
            }}
            disabled={enviando}
            error={Boolean(erroCupom) || (resultadoCupom !== null && !resultadoCupom.valido)}
            inputProps={{ maxLength: 80, "data-testid": "campo-cupom" }}
            fullWidth
            helperText={
              erroCupom ??
              (resultadoCupom === null
                ? "Tem um código de desconto? Aplique antes de enviar — comprar sem cupom nunca é bloqueado."
                : undefined)
            }
          />
          <Button
            variant="outlined"
            onClick={() => void aplicarCupom()}
            disabled={enviando || validandoCupom || cupom.trim() === ""}
            sx={{ mt: 1, minWidth: 110 }}
            data-testid="botao-aplicar-cupom"
          >
            {validandoCupom ? "Validando…" : "Aplicar"}
          </Button>
        </Stack>

        {resultadoCupom !== null && (
          <Alert
            severity={SEVERIDADE_MOTIVO_CUPOM[resultadoCupom.motivo]}
            data-testid="resultado-cupom"
          >
            <Typography variant="body2" fontWeight={700} data-testid="resultado-cupom-titulo">
              {ROTULO_MOTIVO_CUPOM[resultadoCupom.motivo]}
            </Typography>
            <Typography variant="body2" data-testid="resultado-cupom-mensagem">
              {resultadoCupom.mensagem}
            </Typography>
            {resultadoCupom.valido &&
              resultadoCupom.totalComDescontoCentavos !== null &&
              resultadoCupom.totalComDescontoCentavos !== undefined && (
                <Typography variant="body2" data-testid="resultado-cupom-preview">
                  Total com desconto:{" "}
                  <strong>{formatarCentavosCupom(resultadoCupom.totalComDescontoCentavos)}</strong>
                  {resultadoCupom.descontoTotalCentavos != null &&
                  resultadoCupom.descontoTotalCentavos > 0 ? (
                    <>
                      {" "}
                      (economia de{" "}
                      {formatarCentavosCupom(resultadoCupom.descontoTotalCentavos)})
                    </>
                  ) : null}
                  {resultadoCupom.totalComDescontoCentavos === 0
                    ? " — parcela zero: a venda será confirmada como paga por cupom, sem cobrança no provedor."
                    : ""}
                </Typography>
              )}
            {resultadoCupom.valido &&
              resultadoCupom.planoPrecos != null &&
              resultadoCupom.planoPrecos.length > 1 && (
                <Typography variant="caption" color="text.secondary" data-testid="resultado-cupom-plano">
                  Desconto vigente por {resultadoCupom.duracaoMeses ?? "?"}mês(es); meses fora da
                  vigência pagam o valor cheio.
                </Typography>
              )}
          </Alert>
        )}
        {cupomAplicado !== null && resultadoCupom?.valido && (
          <Typography variant="caption" color="text.success" data-testid="cupom-confirmado">
            Cupom {cupomAplicado} será aplicado ao pedido.
          </Typography>
        )}

        <TextField
          label="Informações do negócio (opcional)"
          value={informacoesNegocio}
          onChange={(e) => {
            setInformacoesNegocio(e.target.value)
            marcarEdicaoManual("informacoesNegocio")
          }}
          multiline
          minRows={3}
          fullWidth
          helperText={ajudaCampo("informacoesNegocio", "Resumo do que a atendente precisa saber sobre a sua empresa")}
        />

        <Box>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>
            Arquivos de conhecimento
          </Typography>
          <Typography variant="body2" color="text.secondary" data-testid="limite-upload" sx={{ mb: 1 }}>
            Formatos aceitos: PDF, DOCX ou TXT · até {formatarTamanho(LIMITE_ARQUIVO_BYTES_UI)} por
            arquivo · no máximo {MAX_ARQUIVOS_UI} arquivos.
          </Typography>
          <input
            type="file"
            multiple
            accept=".pdf,.docx,.txt"
            onChange={aoSelecionarArquivos}
            data-testid="arquivos-input"
          />
          {rejeicoes.length > 0 && (
            <Stack spacing={0.5} sx={{ mt: 1 }} data-testid="arquivo-rejeicoes">
              {rejeicoes.map((mensagem, indice) => (
                <Alert key={`${mensagem}-${indice}`} severity="warning" sx={{ py: 0 }}>
                  {mensagem}
                </Alert>
              ))}
            </Stack>
          )}
          {arquivos.length > 0 && (
            <Stack spacing={1} sx={{ mt: 1.5 }} data-testid="lista-arquivos">
              {arquivos.map((arquivo, indice) => (
                <Card key={`${arquivo.name}-${indice}`} variant="outlined" sx={{ px: 1.5, py: 0.5 }}>
                  <Stack direction="row" alignItems="center" spacing={1}>
                    <Chip label="anexo" size="small" variant="outlined" />
                    <Typography variant="body2" sx={{ flexGrow: 1, wordBreak: "break-all" }}>
                      {arquivo.name} ({formatarTamanho(arquivo.size)})
                    </Typography>
                    <IconButton
                      size="small"
                      aria-label={`Remover ${arquivo.name}`}
                      onClick={() => removerArquivo(indice)}
                    >
                      <CloseIcon fontSize="small" />
                    </IconButton>
                  </Stack>
                </Card>
              ))}
            </Stack>
          )}
        </Box>

        <TextField
          label="Texto livre (opcional)"
          value={textoLivre}
          onChange={(e) => setTextoLivre(e.target.value)}
          multiline
          minRows={4}
          fullWidth
          inputProps={{ maxLength: VITRINE_TEXTO_LIVRE_MAX_CHARS }}
          helperText={`Descreva em texto o conhecimento da atendente (vira documento do pedido) · até ${VITRINE_TEXTO_LIVRE_MAX_CHARS.toLocaleString("pt-BR")} caracteres`}
        />

        <Box>
          <FormControlLabel
            control={
              <Checkbox
                checked={consentido}
                onChange={(e) => setConsentido(e.target.checked)}
                data-testid="checkbox-lgpd"
              />
            }
            label="Li e autorizo o tratamento dos meus dados para a elaboração deste pedido, conforme a LGPD."
          />
          {erros.consentimentoLgpd && (
            <FormHelperText error data-testid="erro-consentimento">
              {erros.consentimentoLgpd}
            </FormHelperText>
          )}
        </Box>

        <Button
          type="submit"
          variant="contained"
          size="large"
          disabled={!consentido || enviando || estadoPlanos !== "pronto" || planos.length === 0}
          sx={{ alignSelf: "flex-start", borderRadius: 999, px: 4, py: 1.25, fontWeight: 700 }}
          data-testid="botao-enviar"
        >
          {enviando ? (
            <Stack direction="row" spacing={1.5} alignItems="center">
              <CircularProgress size={18} color="inherit" />
              <span>Enviando pedido…</span>
            </Stack>
          ) : (
            "Enviar pedido"
          )}
        </Button>
        {!consentido && (
          <Typography variant="body2" color="text.secondary" data-testid="aviso-consentimento">
            Marque o consentimento LGPD para habilitar o envio.
          </Typography>
        )}
        <Box sx={{ pt: 1 }}>
          <Button component={Link} to="/vitrine-ia" color="inherit" sx={{ alignSelf: "flex-start" }}>
            Voltar para a vitrine
          </Button>
        </Box>
      </Stack>
      </Container>
    </>
  )
}
