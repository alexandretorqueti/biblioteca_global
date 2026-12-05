/**
 * Protocolo `http_json` — HTTP JSON genérico (macro #11, subtarefa 1).
 *
 * Contrato de wire-format mínimo para endpoints próprios (workers, proxies,
 * serviços internos de mídia): POST {modelo, tipo, prompt, ...} e resposta
 * JSON com o artefato em uma das chaves reconhecíveis. É também o FALLBACK
 * universal do registry (registrado por último): qualquer endpoint que os
 * protocolos nomeados não reivindiquem cai aqui.
 */
import {
  ErroPermanente,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
} from "../contratos"
import { TIMEOUT_PADRAO_MS, cabecalhosBase, cabecalhosDosParametros, fetchJson, interpretarJson } from "./comum"

function primeiroNumero(...valores: unknown[]): number | undefined {
  for (const v of valores) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v
  }
  return undefined
}

/** Normaliza a resposta genérica: artefato em `artefato|output|url|…`. */
export function normalizarRespostaHttpJson(
  dados: Record<string, unknown>,
  prompt: string,
): GeracaoBruta {
  const candidato = (chave: string) => dados[chave]
  let artefato: unknown
  for (const chave of ["artefato", "output", "url", "b64_json", "base64", "audio_base64", "content", "text", "data", "result"] as const) {
    const valor = candidato(chave)
    if (typeof valor === "string" || Array.isArray(valor)) {
      artefato = valor
      break
    }
    if (valor && typeof valor === "object" && chave === "data") {
      // {data: {b64_json|url|items:[…]}} — desce um nível só no `data`.
      const interno = valor as Record<string, unknown>
      const miolo = interno.b64_json ?? interno.url ?? interno.items
      if (typeof miolo === "string" || Array.isArray(miolo)) {
        artefato = miolo
        break
      }
    }
  }
  if (artefato === undefined) {
    throw new ErroPermanente("resposta do provedor sem artefato reconhecível")
  }

  const usage = (dados.usage ?? {}) as Record<string, unknown>
  return {
    artefato,
    tokensUsados: primeiroNumero(
      dados.tokens_usados,
      dados.tokensUsados,
      usage.total_tokens,
      usage.tokens,
    ),
    duracaoSegundos: primeiroNumero(
      dados.duracao_segundos,
      dados.duracaoSegundos,
      dados.duration,
      dados.duration_seconds,
    ),
    promptFinal:
      typeof dados.prompt_final === "string"
        ? dados.prompt_final
        : typeof dados.promptFinal === "string"
          ? dados.promptFinal
          : prompt,
  }
}

export const protocoloHttpJson: ImplementacaoProtocolo = {
  nome: "http_json",
  // Fallback: atende qualquer linha com endpoint (validado no registry).
  detecta: (linha) => typeof linha.endpoint === "string" && linha.endpoint.trim().length > 0,
  criar: (ctx) => async (entrada) => {
    const credencial = await ctx.obterCredencial()
    const corpo = {
      modelo: ctx.linha.nome,
      tipo: ctx.linha.tipo,
      prompt: entrada.prompt,
      ...(entrada.quantidade !== undefined ? { quantidade: entrada.quantidade } : {}),
      ...(entrada.duracaoSegundos !== undefined
        ? { duracao_segundos: entrada.duracaoSegundos }
        : {}),
      ...(entrada.parametros ?? {}),
    }
    const { corpo: texto } = await fetchJson(
      ctx.linha.endpoint,
      {
        method: "POST",
        headers: cabecalhosBase(credencial, {
          ...cabecalhosDosParametros(entrada.parametros),
        }),
        body: JSON.stringify(corpo),
      },
      ctx.linha.id,
      entrada.timeoutMs ?? TIMEOUT_PADRAO_MS,
    )
    return normalizarRespostaHttpJson(interpretarJson(texto, ctx.linha.id), entrada.prompt)
  },
}
