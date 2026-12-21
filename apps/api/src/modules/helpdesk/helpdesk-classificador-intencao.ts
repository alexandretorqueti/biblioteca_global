/**
 * helpdesk-classificador-intencao.ts — Classificador de intenção por LLM
 * pequeno/stateless como «vereditor» do fallback sem perda (tarefa 1258,
 * subtarefa 1).
 *
 * Contexto (incidente 2026-12-10, sessão helpdesk id 9): o trip-wire regex
 * (`ehSolicitacaoAlteracao`) retornou FALSE para «bug na tela agente do
 * pedido. ao clicar em editar o formulario de edicao aparece vazio.» — sem
 * verbo imperativo, sem "nao funciona", sem "deu erro" — e a solicitação se
 * perdeu. Decisão do Alexandre: manter o regex barato como trip-wire, mas o
 * gate de fallback/retry passa a ser «regex OU classifier==sim», com um
 * terceiro julgador LLM pequeno e STATELESS — sem persona de atendimento e
 * SEM ferramentas de escrita (o classificador nunca recebe `tools`).
 *
 * Contrato de saída: `sim` | `nao` | `indisponivel` | `desligado`. A função
 * NUNCA lança — qualquer falha TRANSIENTE (HTTP ≠ 2xx, JSON malformado,
 * saída fora do protocolo, abort/timeout, exceção de rede) vira
 * `indisponivel`, que o chamador trata pelo caminho conservador (cria draft +
 * métrica `classifier_indisponivel`; falso-positivo é apagável,
 * falso-negativo — perder solicitação — não é).
 *
 * Contexto (incidente 2026-12-18, task helpdesk-classificador-desligado-1):
 * sem `HELPDESK_CLASSIFIER_URL` no deploy, o veredito `indisponivel` era
 * devolvido PARA SEMPRE e o gate conservador de 1258 criava uma tarefa draft
 * a cada consulta pura (task farm 1326/1327). Passa a existir o veredito
 * `desligado` (URL vazia/ausente ⇒ sem nenhuma chamada HTTP): configurações
 * ausentes não são mais confundidas com falhas transientes, e o service
 * trata `desligado` pelo comportamento pré-1258 (só o regex cria draft —
 * mudança de gate/métrica no service, fora do escopo deste arquivo).
 *
 * Modelos raciocinadores (evidência 2026-12-21, llama.cpp :1237 qwen3.5-4b):
 * com `max_tokens: 8` e sem kwargs, a resposta vinha com `content` VAZIO e
 * `reasoning_content` preenchido (`finish_reason: length`) ⇒ veredito
 * sempre `indisponivel`. O corpo da chamada passa a enviar
 * `chat_template_kwargs: { enable_thinking: false }` (vLLM e llama.cpp
 * aceitam; servidores que ignoram o campo seguem funcionando) e
 * `max_tokens: 64`; se ainda assim `content` vier vazio/ausente, o mesmo
 * choice é reavaliado a partir de `reasoning_content`.
 */
import { baseSemSufixo, urlComSufixo } from "../orquestrador/adapters/protocolos/comum"

/**
 * Prompt do classificador — pt-BR, curto, sem persona. A resposta esperada é
 * um único token (SIM/NAO); `temperature: 0` e `max_tokens` folgado (64) no
 * corpo da chamada mantêm a saída barata e determinística sem truncar modelos
 * raciocinadores (ver contexto do incidente 2026-12-18 no cabeçalho).
 */
export const PROMPT_CLASSIFICADOR_INTENCAO =
  "Isto é um pedido de alteração/correção/bug a ser encaminhado ao time? Responda somente SIM ou NAO."

/** Máximo de caracteres do texto do usuário enviado ao classificador. */
const MAX_CARACTERES_TEXTO = 1500

/** Sufixos conhecidos de rota que já vêm na URL base (não duplicar no POST). */
const SUFIXOS_ROTA = ["/chat/completions", "chat/completions"]

/** Timeout padrão da chamada (ms) quando o opts não traz valor. */
const TIMEOUT_PADRAO_MS = 3000

/**
 * `max_tokens` do corpo da chamada. 8 (valor histórico de 1258) trunca
 * modelos raciocinadores ANTES do veredito (`finish_reason: length` com
 * `content` vazio); 64 comporta um SIM/NAO direto ou um veredito curto
 * precedido de raciocínio mínimo. O custo extra é desprezível porque
 * `chat_template_kwargs.enable_thinking: false` desativa o thinking nos
 * servidores que o suportam.
 */
const MAX_TOKENS_PADRAO = 64

/**
 * Resultado possível da classificação — sempre um destes quatro valores.
 * `desligado` é exclusivo do caso «URL não configurada» (sem HTTP); NÃO é
 * falha transiente e não deve entrar no caminho conservador de `indisponivel`.
 */
export type VereditoClassificadorIntencao = "sim" | "nao" | "indisponivel" | "desligado"

/** Opções da chamada: URL/modelo do endpoint OpenAI-compat + timeout + fetch. */
export interface OpcoesClassificadorIntencao {
  /** Base URL do endpoint OpenAI-compat (vazio/ausente ⇒ `desligado` SEM HTTP). */
  url: string
  /** Nome do modelo pequeno/local (ex.: llama.cpp/vLLM do host). */
  model: string
  /** Timeout efetivo em ms (AbortSignal.timeout); default 3000. */
  timeoutMs?: number
  /** Injeção para testes; default é o `fetch` global. */
  fetchImpl?: typeof fetch
  /**
   * Observador opcional de custo (uma linha curta por chamada): recebe o
   * veredito final e a latência em ms. A função é stateless e não tem logger
   * próprio — o chamador (HelpDeskService) injeta `this.logger.debug` aqui.
   * Exceção no observador é engolida: o contrato anti-throw da classificação
   * não depende dele.
   */
  onResultado?: (info: { veredito: VereditoClassificadorIntencao; latenciaMs: number }) => void
}

/**
 * Normalização no padrão de `helpdesk-intencao-alteracao.ts`: minúsculas, sem
 * acentos (NFD + remoção dos combining marks) e espaços colapsados — tolera
 * variações de digitação do modelo ("Não!", "SIM.", "Nao", "Não").
 */
function normalizarSaida(texto: string): string {
  if (typeof texto !== "string") return ""
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

/** Monta o conteúdo da mensagem: prompt fixo + texto do usuário truncado. */
function montarConteudo(texto: string): string {
  const bruto = typeof texto === "string" ? texto.trim() : ""
  const truncado = bruto.slice(0, MAX_CARACTERES_TEXTO)
  return `${PROMPT_CLASSIFICADOR_INTENCAO}

Texto do usuário:
${truncado}`
}

/** Lê `choices[0].message.content` de uma resposta OpenAI-compat. */
function extrairConteudo(dados: unknown): string | undefined {
  if (!dados || typeof dados !== "object") return undefined
  const choices = (dados as Record<string, unknown>).choices
  if (!Array.isArray(choices) || choices.length === 0) return undefined
  const primeiro = choices[0] as { message?: { content?: unknown } } | undefined
  const conteudo = primeiro?.message?.content
  return typeof conteudo === "string" && conteudo.trim() ? conteudo : undefined
}

/**
 * Lê `choices[0].message.reasoning_content` do MESMO choice (modelos
 * raciocinadores enchem o thinking e deixam `content` vazio sob
 * `finish_reason: length`; tolera também o campo em raíz de choice).
 */
function extrairReasoning(dados: unknown): string | undefined {
  if (!dados || typeof dados !== "object") return undefined
  const choices = (dados as Record<string, unknown>).choices
  if (!Array.isArray(choices) || choices.length === 0) return undefined
  const primeiro = choices[0] as
    | { message?: { reasoning_content?: unknown }; reasoning_content?: unknown }
    | undefined
  const bruto = primeiro?.message?.reasoning_content ?? primeiro?.reasoning_content
  return typeof bruto === "string" && bruto.trim() ? bruto : undefined
}

/** Interpreta a resposta normalizada: começa com `sim` → sim; `nao` → nao. */
function interpretarVeredito(normalizado: string): VereditoClassificadorIntencao {
  if (normalizado.startsWith("sim")) return "sim"
  if (normalizado.startsWith("nao")) return "nao"
  return "indisponivel"
}

/**
 * Veredito a partir de texto longo (reasoning_content): procura o PRIMEIRO
 * token-palavra `sim`/`nao` na saída já normalizada (fronteira `\b` evita
 * «similar», «nao obstante» como falsos dentro de palavra maior). Sem
 * nenhum token legível ⇒ `undefined` (o chamador decide o veredito final).
 */
function interpretarPrimeiroToken(normalizado: string): "sim" | "nao" | undefined {
  const primeiro = normalizado.match(/\b(sim|nao)\b/)?.[1]
  if (primeiro === "sim") return "sim"
  if (primeiro === "nao") return "nao"
  return undefined
}

/**
 * Classifica se o texto do usuário é um pedido de alteração/correção/bug a
 * ser encaminhado ao time, via endpoint OpenAI-compat (stateless: sem
 * persona, sem `tools`). NUNCA lança — o contrato de saída é sempre um dos
 * quatro valores; falha transiente vira `indisponivel`, URL ausente vira
 * `desligado` (sem HTTP).
 */
export async function classificarIntencaoAlteracaoLlm(
  texto: string,
  opts: OpcoesClassificadorIntencao,
): Promise<VereditoClassificadorIntencao> {
  const inicio = Date.now()
  // Observador de custo (uma linha curta por chamada: latência + veredito).
  // Opcional e anti-throw: observar nunca pode quebrar a classificação.
  const registrar = (veredito: VereditoClassificadorIntencao): VereditoClassificadorIntencao => {
    try {
      opts.onResultado?.({ veredito, latenciaMs: Date.now() - inicio })
    } catch {
      // ignorado de propósito
    }
    return veredito
  }

  // 1) URL não configurada ⇒ `desligado` SEM nenhum HTTP (task
  // helpdesk-classificador-desligado-1: não confundir com falha transiente;
  // o service trata `desligado` como comportamento pré-1258 — não cria draft).
  const url = typeof opts.url === "string" ? opts.url.trim() : ""
  if (!url) return registrar("desligado")

  // 2) Texto vazio: nada a julgar ⇒ não é solicitação, sem HTTP
  //    (comportamento pré-1258 preservado).
  const conteudoBruto = typeof texto === "string" ? texto.trim() : ""
  if (!conteudoBruto) return registrar("nao")

  try {
    const destino = urlComSufixo(
      baseSemSufixo(url, SUFIXOS_ROTA),
      "chat/completions",
    )
    const corpo = JSON.stringify({
      model: opts.model,
      messages: [{ role: "user", content: montarConteudo(conteudoBruto) }],
      temperature: 0,
      max_tokens: MAX_TOKENS_PADRAO,
      // Modelos raciocinadores (qwen3.5-4b e afins): sem desligar o thinking,
      // a resposta sai com `content` vazio e veredito preso em
      // `reasoning_content`. vLLM/llama.cpp aceitam o kwargs; servidores que
      // ignoram campos unknown seguem funcionando normalmente.
      chat_template_kwargs: { enable_thinking: false },
    })

    const fetcher = opts.fetchImpl ?? fetch
    const resposta = await fetcher(destino, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: corpo,
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_PADRAO_MS),
    })

    // 3) HTTP não-2xx (ou corpo ilegível) ⇒ indisponivel.
    if (!resposta.ok) return registrar("indisponivel")
    let dados: unknown
    try {
      dados = JSON.parse(await resposta.text())
    } catch {
      return registrar("indisponivel")
    }

    // 4) Saída fora do protocolo (sem choices/message/content ou texto vazio)
    //    ⇒ tenta o `reasoning_content` do MESMO choice (modelos
    //    raciocinadores); sem nenhum dos dois legíveis ⇒ indisponivel.
    const conteudo = extrairConteudo(dados)
    if (conteudo !== undefined) {
      return registrar(interpretarVeredito(normalizarSaida(conteudo)))
    }
    const reasoning = extrairReasoning(dados)
    if (reasoning !== undefined) {
      const veredito = interpretarPrimeiroToken(normalizarSaida(reasoning))
      if (veredito !== undefined) return registrar(veredito)
    }
    return registrar("indisponivel")
  } catch {
    // 5) Abort/timeout, exceção de rede, erro de construção de body...
    //    NUNCA lança: qualquer exceção aqui é `indisponivel`.
    return registrar("indisponivel")
  }
}
