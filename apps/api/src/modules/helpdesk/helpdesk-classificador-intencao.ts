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
 * Contrato de saída: `sim` | `nao` | `indisponivel`. A função NUNCA lança —
 * qualquer falha (HTTP ≠ 2xx, JSON malformado, saída fora do protocolo,
 * abort/timeout, exceção de rede) vira `indisponivel`, que o chamador trata
 * pelo caminho conservador (cria draft + métrica `classifier_indisponivel`;
 * falso-positivo é apagável, falso-negativo — perder solicitação — não é).
 */
import { baseSemSufixo, urlComSufixo } from "../orquestrador/adapters/protocolos/comum"

/**
 * Prompt do classificador — pt-BR, curto, sem persona. A resposta esperada é
 * um único token (SIM/NAO); `temperature: 0` e `max_tokens: 8` no corpo da
 * chamada mantêm a saída barata e determinística.
 */
export const PROMPT_CLASSIFICADOR_INTENCAO =
  "Isto é um pedido de alteração/correção/bug a ser encaminhado ao time? Responda somente SIM ou NAO."

/** Máximo de caracteres do texto do usuário enviado ao classificador. */
const MAX_CARACTERES_TEXTO = 1500

/** Sufixos conhecidos de rota que já vêm na URL base (não duplicar no POST). */
const SUFIXOS_ROTA = ["/chat/completions", "chat/completions"]

/** Timeout padrão da chamada (ms) quando o opts não traz valor. */
const TIMEOUT_PADRAO_MS = 3000

/** Resultado possível da classificação — sempre um destes três valores. */
export type VereditoClassificadorIntencao = "sim" | "nao" | "indisponivel"

/** Opções da chamada: URL/modelo do endpoint OpenAI-compat + timeout + fetch. */
export interface OpcoesClassificadorIntencao {
  /** Base URL do endpoint OpenAI-compat (vazio/ausente ⇒ `indisponivel` SEM HTTP). */
  url: string
  /** Nome do modelo pequeno/local (ex.: llama.cpp/vLLM do host). */
  model: string
  /** Timeout efetivo em ms (AbortSignal.timeout); default 3000. */
  timeoutMs?: number
  /** Injeção para testes; default é o `fetch` global. */
  fetchImpl?: typeof fetch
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

/** Interpreta a resposta normalizada: começa com `sim` → sim; `nao` → nao. */
function interpretarVeredito(normalizado: string): VereditoClassificadorIntencao {
  if (normalizado.startsWith("sim")) return "sim"
  if (normalizado.startsWith("nao")) return "nao"
  return "indisponivel"
}

/**
 * Classifica se o texto do usuário é um pedido de alteração/correção/bug a
 * ser encaminhado ao time, via endpoint OpenAI-compat (stateless: sem
 * persona, sem `tools`). NUNCA lança — contrato de saída é sempre um dos
 * três valores; qualquer falha vira `indisponivel`.
 */
export async function classificarIntencaoAlteracaoLlm(
  texto: string,
  opts: OpcoesClassificadorIntencao,
): Promise<VereditoClassificadorIntencao> {
  // 1) Sem URL configurada: desligado ⇒ caminho conservador SEM fazer HTTP.
  const url = typeof opts.url === "string" ? opts.url.trim() : ""
  if (!url) return "indisponivel"

  // 2) Texto vazio: nada a julgar ⇒ não é solicitação, sem HTTP.
  const conteudoBruto = typeof texto === "string" ? texto.trim() : ""
  if (!conteudoBruto) return "nao"

  try {
    const destino = urlComSufixo(
      baseSemSufixo(url, SUFIXOS_ROTA),
      "chat/completions",
    )
    const corpo = JSON.stringify({
      model: opts.model,
      messages: [{ role: "user", content: montarConteudo(conteudoBruto) }],
      temperature: 0,
      max_tokens: 8,
    })

    const fetcher = opts.fetchImpl ?? fetch
    const resposta = await fetcher(destino, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: corpo,
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_PADRAO_MS),
    })

    // 3) HTTP não-2xx (ou corpo ilegível) ⇒ indisponivel.
    if (!resposta.ok) return "indisponivel"
    let dados: unknown
    try {
      dados = JSON.parse(await resposta.text())
    } catch {
      return "indisponivel"
    }

    // 4) Saída fora do protocolo (sem choices/message/content ou texto vazio)
    //    ⇒ indisponivel; senão normaliza e interpreta SIM/NAO.
    const conteudo = extrairConteudo(dados)
    if (conteudo === undefined) return "indisponivel"
    return interpretarVeredito(normalizarSaida(conteudo))
  } catch {
    // 5) Abort/timeout, exceção de rede, erro de construção de body...
    //    NUNCA lança: qualquer exceção aqui é `indisponivel`.
    return "indisponivel"
  }
}
