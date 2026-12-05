/**
 * Protocolo `comfyui` — API do ComfyUI (workflow JSON): POST `{base}/prompt`
 * para enfileirar e polling de GET `{base}/history/{prompt_id}` até a saída
 * aparecer. Cobre image/video self-hosted por workflow; o graph completo vem
 * em `parametros.workflow` (config/pipeline, nunca código do adapter).
 *
 * Detecção por FORMA de rota (`/prompt`, `/comfyui`), não por fornecedor.
 */
import {
  ErroPermanente,
  ErroTransitorio,
  type ImplementacaoProtocolo,
} from "../contratos"
import {
  cabecalhosBase,
  cabecalhosDosParametros,
  baseSemSufixo,
  caminhoUrl,
  fetchJson,
  interpretarJson,
  sleep,
} from "./comum"

/** Jobs de mídia por workflow são longos: default generoso. */
export const TIMEOUT_COMFY_PADRAO_MS = 600_000
const INTERVALO_POLL_MS = 1_000

const SUFIXOS_ROTA = ["/api/prompt", "/prompt"]

export function endpointPareceComfy(endpoint: string): boolean {
  const p = caminhoUrl(endpoint)
  return SUFIXOS_ROTA.some((sufixo) => p === sufixo || p.endsWith(sufixo)) || p.includes("/comfyui")
}

interface MidiaCrua {
  filename?: unknown
  subfolder?: unknown
  type?: unknown
}

/** Coleta `images|gifs|videos` dos nós de saída e monta URL de download. */
export function coletarMidias(
  outputs: Record<string, unknown>,
  base: string,
): Array<Record<string, string>> {
  const midias: Array<Record<string, string>> = []
  for (const no of Object.values(outputs)) {
    if (!no || typeof no !== "object") continue
    const bruto = no as Record<string, unknown>
    for (const chave of ["images", "gifs", "videos"] as const) {
      const lista = bruto[chave]
      if (!Array.isArray(lista)) continue
      for (const item of lista as MidiaCrua[]) {
        const filename = String(item?.filename ?? "")
        if (!filename) continue
        const subfolder = String(item?.subfolder ?? "")
        const tipo = String(item?.type ?? "output")
        const qs = new URLSearchParams({
          filename,
          subfolder,
          type: tipo,
        }).toString()
        midias.push({
          filename,
          subfolder,
          tipo,
          campo: chave,
          url: `${base}/view?${qs}`,
        })
      }
    }
  }
  return midias
}

export const protocoloComfyui: ImplementacaoProtocolo = {
  nome: "comfyui",
  detecta: (linha) => endpointPareceComfy(linha.endpoint),
  criar: (ctx) => async (entrada) => {
    const workflow = entrada.parametros?.workflow
    if (!workflow || typeof workflow !== "object") {
      throw new ErroPermanente(
        `modelo ${ctx.linha.id}: protocolo comfyui exige parametros.workflow`,
      )
    }

    const base = baseSemSufixo(ctx.linha.endpoint, SUFIXOS_ROTA)
    const credencial = await ctx.obterCredencial()
    const headers = cabecalhosBase(credencial, cabecalhosDosParametros(entrada.parametros))
    const timeoutMs = entrada.timeoutMs ?? TIMEOUT_COMFY_PADRAO_MS
    const inicio = Date.now()

    const { corpo: corpoEnfileira } = await fetchJson(
      `${base}/prompt`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: workflow,
          client_id: String(entrada.parametros?.clientId ?? `orquestrador-${ctx.linha.id}`),
        }),
      },
      ctx.linha.id,
      Math.min(timeoutMs, 30_000),
    )
    const enfileirado = interpretarJson(corpoEnfileira, ctx.linha.id)
    const promptId =
      typeof enfileirado.prompt_id === "string" ? enfileirado.prompt_id : undefined
    if (!promptId) {
      throw new ErroPermanente(`modelo ${ctx.linha.id}: comfyui não retornou prompt_id`)
    }

    // Polling do history até a saída do job aparecer (ou estourar a janela).
    const intervalo =
      typeof entrada.parametros?.pollIntervalMs === "number" && entrada.parametros.pollIntervalMs > 0
        ? entrada.parametros.pollIntervalMs
        : INTERVALO_POLL_MS

    for (;;) {
      const { corpo: corpoHistory } = await fetchJson(
        `${base}/history/${encodeURIComponent(promptId)}`,
        { method: "GET", headers },
        ctx.linha.id,
        Math.min(timeoutMs, 30_000),
      )
      const history = interpretarJson(corpoHistory, ctx.linha.id)
      const entrada_ = history[promptId]
      if (entrada_ && typeof entrada_ === "object") {
        const registro = entrada_ as { outputs?: Record<string, unknown>; status?: unknown }
        const statusBruto = registro.status as { status_str?: unknown } | undefined
        if (
          statusBruto &&
          typeof statusBruto.status_str === "string" &&
          statusBruto.status_str.toLowerCase() === "error"
        ) {
          throw new ErroPermanente(`modelo ${ctx.linha.id}: workflow terminou com erro`)
        }
        const outputs = registro.outputs ?? {}
        const midias = coletarMidias(outputs, base)
        if (midias.length > 0) {
          return {
            artefato: midias.length === 1 ? midias[0] : midias,
            promptFinal: entrada.prompt,
          }
        }
        // history presente porém vazio ainda não é falha — segue pollando.
      }

      if (Date.now() - inicio >= timeoutMs) {
        throw new ErroTransitorio(
          `modelo ${ctx.linha.id}: comfyui não concluiu dentro da janela de timeout`,
        )
      }
      await sleep(Math.min(intervalo, Math.max(0, timeoutMs - (Date.now() - inicio))))
    }
  },
}
