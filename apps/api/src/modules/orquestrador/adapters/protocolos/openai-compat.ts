/**
 * Protocolo `openai_compat` — API no formato OpenAI-compatible
 * (`/v1/chat/completions`, `/v1/images/generations`, `/v1/audio/speech`).
 *
 * É um PROTOCOLO, não um fornecedor: o modelo concreto, o host e o preço vêm
 * da linha de `provedores_modelos`; qualquer gateway/servidor que fale este
 * wire-format funciona sem mudança de código. Vídeo não tem rota universal
 * neste formato — fica com `http_json`/`comfyui`.
 */
import {
  ErroPermanente,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
} from "../contratos"
import {
  TIMEOUT_PADRAO_MS,
  cabecalhosBase,
  cabecalhosDosParametros,
  fetchBruto,
  fetchJson,
  interpretarJson,
  urlComSufixo,
} from "./comum"

const ROTAS: Record<"llm" | "image" | "tts", string> = {
  llm: "chat/completions",
  image: "images/generations",
  tts: "audio/speech",
}

export function endpointPareceOpenaiCompat(endpoint: string, tipo: string): boolean {
  const e = endpoint.toLowerCase()
  if (tipo === "video") return false
  return (
    e.includes("/v1/") ||
    e.endsWith("/v1") ||
    Object.values(ROTAS).some((rota) => e.includes(rota))
  )
}

/** Corpo da chamada por tipo — extras de `parametros` entram por último. */
export function corpoOpenaiCompat(
  modelo: string,
  tipo: "llm" | "image" | "tts",
  entrada: { prompt: string; quantidade?: number; parametros?: Record<string, unknown> },
): Record<string, unknown> {
  const extras = { ...(entrada.parametros ?? {}) }
  delete extras.cabecalhos
  if (tipo === "llm") {
    return { model: modelo, messages: [{ role: "user", content: entrada.prompt }], ...extras }
  }
  if (tipo === "image") {
    return {
      model: modelo,
      prompt: entrada.prompt,
      n: entrada.quantidade && entrada.quantidade > 0 ? entrada.quantidade : 1,
      ...extras,
    }
  }
  return { model: modelo, input: entrada.prompt, ...extras }
}

function extraiTextoLlm(dados: Record<string, unknown>): string | undefined {
  const choices = dados.choices
  if (!Array.isArray(choices) || choices.length === 0) return undefined
  const primeiro = choices[0] as { message?: { content?: unknown }; text?: unknown } | undefined
  const conteudo = primeiro?.message?.content ?? primeiro?.text
  return typeof conteudo === "string" && conteudo ? conteudo : undefined
}

function extraiB64DaLista(dados: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(dados.data)) return undefined
  const itens = (dados.data as unknown[])
    .map((item) => {
      if (!item || typeof item !== "object") return undefined
      const bruto = item as Record<string, unknown>
      const valor = bruto.b64_json ?? bruto.url
      return typeof valor === "string" && valor ? valor : undefined
    })
    .filter((v): v is string => !!v)
  return itens.length > 0 ? itens : undefined
}

/** Chamada de áudio: corpo binário vence; JSON com b64 é aceito como plano B. */
async function gerarTts(
  ctx: { linha: { id: number; nome: string } },
  url: string,
  headers: Record<string, string>,
  corpoRequest: string,
  timeoutMs: number,
  prompt: string,
): Promise<GeracaoBruta> {
  const resposta = await fetchBruto(
    url,
    { method: "POST", headers, body: corpoRequest },
    ctx.linha.id,
    timeoutMs,
  )
  const contentType = resposta.headers.get("content-type") ?? ""
  if (!contentType.includes("application/json")) {
    const buffer = await resposta.arrayBuffer().catch(() => {
      throw new ErroPermanente(`modelo ${ctx.linha.id}: áudio vazio na resposta`)
    })
    return { artefato: Buffer.from(buffer).toString("base64"), promptFinal: prompt }
  }
  const dados = interpretarJson(await resposta.text(), ctx.linha.id)
  const emLista = extraiB64DaLista(dados)
  const b64 = emLista?.[0] ?? (typeof dados.audio_base64 === "string" ? dados.audio_base64 : undefined)
  if (typeof b64 !== "string" || !b64) {
    throw new ErroPermanente(`modelo ${ctx.linha.id}: resposta sem áudio`)
  }
  return { artefato: b64, promptFinal: prompt }
}

export const protocoloOpenaiCompat: ImplementacaoProtocolo = {
  nome: "openai_compat",
  detecta: (linha) => endpointPareceOpenaiCompat(linha.endpoint, linha.tipo),
  criar: (ctx) => async (entrada) => {
    const tipo = ctx.linha.tipo
    if (tipo === "video") {
      throw new ErroPermanente(
        `modelo ${ctx.linha.id}: formato openai_compat não cobre vídeo (use http_json/comfyui)`,
      )
    }
    const credencial = await ctx.obterCredencial()
    const url = urlComSufixo(ctx.linha.endpoint, ROTAS[tipo])
    const corpoRequest = JSON.stringify(
      corpoOpenaiCompat(ctx.linha.nome, tipo, entrada),
    )
    const headers = cabecalhosBase(credencial, cabecalhosDosParametros(entrada.parametros))
    const timeoutMs = entrada.timeoutMs ?? TIMEOUT_PADRAO_MS

    // tts de sucesso costuma ser áudio binário — caminho dedicado, sem
    // consumir o corpo como texto antes da hora.
    if (tipo === "tts") {
      return gerarTts(ctx, url, headers, corpoRequest, timeoutMs, entrada.prompt)
    }

    const { corpo: texto } = await fetchJson(
      url,
      { method: "POST", headers, body: corpoRequest },
      ctx.linha.id,
      timeoutMs,
    )

    const dados = interpretarJson(texto, ctx.linha.id)
    const usage = (dados.usage ?? {}) as Record<string, unknown>
    const tokens =
      typeof usage.total_tokens === "number"
        ? usage.total_tokens
        : typeof usage.prompt_tokens === "number" && typeof usage.completion_tokens === "number"
          ? usage.prompt_tokens + usage.completion_tokens
          : undefined

    if (tipo === "llm") {
      const conteudo = extraiTextoLlm(dados)
      if (conteudo === undefined) {
        throw new ErroPermanente(`modelo ${ctx.linha.id}: resposta sem conteúdo de texto`)
      }
      return { artefato: conteudo, ...(tokens !== undefined ? { tokensUsados: tokens } : {}), promptFinal: entrada.prompt }
    }

    const imagens = extraiB64DaLista(dados)
    if (imagens === undefined) {
      throw new ErroPermanente(`modelo ${ctx.linha.id}: resposta sem imagem`)
    }
    return {
      artefato: imagens.length === 1 ? imagens[0] : imagens,
      ...(tokens !== undefined ? { tokensUsados: tokens } : {}),
      promptFinal: entrada.prompt,
    }
  },
}
