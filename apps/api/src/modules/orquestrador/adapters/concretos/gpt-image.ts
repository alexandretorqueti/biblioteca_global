/**
 * `GptImageAdapter` — geração de imagem por contagem de imagens (macro #11,
 * subtarefa 2). API no formato `POST {base}/images/generations` com corpo
 * `{model, prompt, n, size?, quality?}` e resposta `data: [{b64_json|url}]`.
 *
 * Unidade de custo: IMAGEM — a estimativa usa `quantidade` e o custo real é a
 * contagem efetiva de imagens da resposta (cobrança por imagem pedida).
 * Nada de chave/endpoint em código: host e rota vêm da linha
 * `provedores_modelos`; a credencial, do cofre (`ctx.obterCredencial`).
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
  fetchJson,
  interpretarJson,
  urlComSufixo,
} from "../protocolos/comum"
import { AdapterConcreto, extrasDoBody, numeroPositivo, parametroTexto } from "./base"

export function rotaImagemGenerations(endpoint: string): boolean {
  const p = endpoint.toLowerCase()
  return p.includes("images/generations") || p.endsWith("/images")
}

/** `data: [{b64_json|url}]` → lista de strings; sem imagem útil → permanente. */
export function extrairImagens(dados: Record<string, unknown>): string[] {
  if (!Array.isArray(dados.data)) return []
  return (dados.data as unknown[])
    .map((item) => {
      if (!item || typeof item !== "object") return undefined
      const bruto = item as Record<string, unknown>
      const valor = bruto.b64_json ?? bruto.url
      return typeof valor === "string" && valor ? valor : undefined
    })
    .filter((v): v is string => !!v)
}

export class GptImageAdapter extends AdapterConcreto {
  async gerarBruto(entrada: EntradaGeracao): Promise<GeracaoBruta> {
    const n =
      typeof entrada.quantidade === "number" && numeroPositivo(entrada.quantidade) !== undefined
        ? Math.ceil(entrada.quantidade)
        : 1

    const corpo: Record<string, unknown> = {
      model: this.linha.nome,
      prompt: entrada.prompt,
      n,
      ...extrasDoBody(entrada, ["model", "prompt", "n", "quantidade", "size", "quality"]),
    }
    const tamanho = parametroTexto(entrada, "size", "tamanho")
    if (tamanho) corpo.size = tamanho
    const qualidade = parametroTexto(entrada, "quality", "qualidade")
    if (qualidade) corpo.quality = qualidade

    const credencial = await this.ctx.obterCredencial()
    const { corpo: texto } = await fetchJson(
      urlComSufixo(this.linha.endpoint, "images/generations"),
      {
        method: "POST",
        headers: cabecalhosBase(credencial, cabecalhosDosParametros(entrada.parametros)),
        body: JSON.stringify(corpo),
      },
      this.provedorId,
      entrada.timeoutMs ?? TIMEOUT_PADRAO_MS,
    )
    const dados = interpretarJson(texto, this.provedorId)

    const imagens = extrairImagens(dados)
    if (imagens.length === 0) {
      throw new ErroPermanente(`modelo ${this.provedorId}: resposta sem imagem`)
    }

    const usage = (dados.usage ?? {}) as Record<string, unknown>
    const tokens = numeroPositivo(usage.total_tokens)

    return {
      artefato: imagens.length === 1 ? imagens[0] : imagens,
      ...(tokens !== undefined ? { tokensUsados: tokens } : {}),
      promptFinal: entrada.prompt,
    }
  }
}

/** Ponte para o registry: linhas image com rota explícita `images/generations`. */
export const protocoloGptImage: ImplementacaoProtocolo = {
  nome: "gpt_image",
  detecta: (linha) => linha.tipo === "image" && rotaImagemGenerations(linha.endpoint),
  criar: (ctx) => (entrada) => new GptImageAdapter(ctx).gerarBruto(entrada),
}
