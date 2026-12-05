/**
 * `OllamaLlmAdapter` — LLM local via Ollama (macro #11, subtarefa 2).
 *
 * Fala a API nativa `POST {base}/api/generate` (corpo `{model, prompt,
 * stream:false}`; resposta `{response, prompt_eval_count, eval_count}`) e
 * também o modo compatível OpenAI (`/v1/chat/completions`) quando a linha de
 * config aponta para essa rota. A linha de `provedores_modelos` define host,
 * porta, modelo e preço — nada disto existe em código:
 *   endpoint: "http://host.interno:11434/api/generate" (nativo)
 *   unidade de custo: token — estimados antes da chamada, contados depois via
 *   `prompt_eval_count + eval_count` (nativo) ou `usage` (compat).
 */
import {
  ErroPermanente,
  type EntradaGeracao,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
} from "../contratos"
import {
  TIMEOUT_PADRAO_MS,
  cabecalhosBase,
  cabecalhosDosParametros,
  baseSemSufixo,
  fetchJson,
  interpretarJson,
  urlComSufixo,
} from "../protocolos/comum"
import { AdapterConcreto, extrasDoBody, numeroPositivo } from "./base"

const SUFIXOS_NATIVOS = ["/api/generate", "/api/chat", "/api"]

/** Forma de rota Ollama nativa (`/api/...`), não fornecedor no hostname. */
export function rotaOllamaNativa(endpoint: string): boolean {
  const p = endpoint.toLowerCase()
  return SUFIXOS_NATIVOS.some((sufixo) => p.endsWith(sufixo) || p.includes(`${sufixo}/`))
}

function somarTokens(...valores: unknown[]): number | undefined {
  const numeros = valores.filter((v): v is number => numeroPositivo(v) !== undefined)
  if (numeros.length === 0) return undefined
  return numeros.reduce((soma, n) => soma + n, 0)
}

function textoDeResposta(dados: Record<string, unknown>): string | undefined {
  const direto = dados.response ?? dados.output ?? dados.text
  if (typeof direto === "string" && direto) return direto
  const choices = dados.choices
  if (Array.isArray(choices) && choices.length > 0) {
    const primeiro = choices[0] as { message?: { content?: unknown }; text?: unknown }
    const conteudo = primeiro?.message?.content ?? primeiro?.text
    if (typeof conteudo === "string" && conteudo) return conteudo
  }
  return undefined
}

export class OllamaLlmAdapter extends AdapterConcreto {
  /** Rota efetiva: nativa (/api/generate) ou compat OpenAI (/v1/...). */
  private rota(entrada: EntradaGeracao): "nativa" | "openai" {
    const p = this.linha.endpoint.toLowerCase()
    if (rotaOllamaNativa(p)) return "nativa"
    if (p.includes("/v1")) return "openai"
    // Sem marcador de rota: padrão do produto é a API nativa do Ollama.
    void entrada
    return "nativa"
  }

  async gerarBruto(entrada: EntradaGeracao): Promise<GeracaoBruta> {
    const credencial = await this.ctx.obterCredencial()
    const headers = cabecalhosBase(credencial, cabecalhosDosParametros(entrada.parametros))
    const timeoutMs = entrada.timeoutMs ?? TIMEOUT_PADRAO_MS
    const modo = this.rota(entrada)
    const extras = extrasDoBody(entrada, [
      "model",
      "prompt",
      "stream",
      "messages",
      "formato",
      "template",
    ])

    let url: string
    let corpo: Record<string, unknown>
    if (modo === "openai") {
      url = urlComSufixo(this.linha.endpoint, "chat/completions")
      corpo = {
        model: this.linha.nome,
        messages: [{ role: "user", content: entrada.prompt }],
        ...extras,
      }
    } else {
      const base = baseSemSufixo(this.linha.endpoint, SUFIXOS_NATIVOS)
      url = urlComSufixo(base, "api/generate")
      corpo = {
        model: this.linha.nome,
        prompt: entrada.prompt,
        stream: false,
        // `formato: "json"` vira o `format` do Ollama sem expor chaves cruas.
        ...(typeof entrada.parametros?.formato === "string"
          ? { format: entrada.parametros.formato }
          : {}),
        ...extras,
      }
    }

    const { corpo: texto } = await fetchJson(
      url,
      { method: "POST", headers, body: JSON.stringify(corpo) },
      this.provedorId,
      timeoutMs,
    )
    const dados = interpretarJson(texto, this.provedorId)

    const resposta = textoDeResposta(dados)
    if (resposta === undefined) {
      throw new ErroPermanente(`modelo ${this.provedorId}: resposta sem conteúdo de texto`)
    }

    const usage = (dados.usage ?? {}) as Record<string, unknown>
    const tokensUsados =
      somarTokens(dados.prompt_eval_count, dados.eval_count) ??
      (typeof usage.total_tokens === "number"
        ? usage.total_tokens
        : somarTokens(usage.prompt_tokens, usage.completion_tokens))

    return {
      artefato: resposta,
      ...(tokensUsados !== undefined ? { tokensUsados } : {}),
      promptFinal: entrada.prompt,
    }
  }
}

/** Ponte para o registry: linhas llm com rota nativa `/api/...`. */
export const protocoloOllamaLlm: ImplementacaoProtocolo = {
  nome: "ollama_llm",
  detecta: (linha) => linha.tipo === "llm" && rotaOllamaNativa(linha.endpoint),
  criar: (ctx) => (entrada) => new OllamaLlmAdapter(ctx).gerarBruto(entrada),
}
