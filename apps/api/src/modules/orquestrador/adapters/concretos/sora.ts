/**
 * `SoraAdapter` — vídeo por segundos com job assíncrono (macro #11,
 * subtarefa 2).
 *
 * Fluxo: `POST {base}/videos` com `{model, prompt, seconds?, size?}` → job
 * `{id, status}`; polling `GET {base}/videos/{id}` até estado final. Quando o
 * provedor não expõe URL direta, baixa o conteúdo do job em
 * `GET {base}/videos/{id}/content` (bytes → base64). Nada de host/chave em
 * código: rota e modelo vêm da linha `provedores_modelos`, credencial do cofre.
 *
 * Custo: unidade `segundo` — estimado por `entrada.duracaoSegundos`, real
 * pela duração reportada pelo provedor (fallback: a pedida).
 * Timeout estourado com job vivo → ERRO TRANSITÓRIO (retry pode refazer);
 * job em estado de falha → PERMANENTE.
 */
import {
  ErroPermanente,
  ErroTransitorio,
  type EntradaGeracao,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
} from "../contratos"
import {
  cabecalhosBase,
  cabecalhosDosParametros,
  fetchBruto,
  fetchGet,
  fetchJson,
  interpretarJson,
  sleep,
  urlComSufixo,
} from "../protocolos/comum"
import { TIMEOUT_COMFY_PADRAO_MS } from "../protocolos/comfyui"
import { AdapterConcreto, extrasDoBody, numeroPositivo, parametroTexto } from "./base"

const ESTADOS_SUCESSO = new Set(["completed", "done", "succeeded", "success"])
const ESTADOS_FALHA = new Set(["failed", "error", "expired", "cancelled", "canceled"])
const POLL_PADRAO_MS = 3_000
/** Timeout de cada GET de polling (o prazo global é `timeoutMs`). */
const POLL_TIMEOUT_MS = 60_000

export function rotaSora(endpoint: string): boolean {
  const p = endpoint.toLowerCase()
  return p.includes("/videos") || p.endsWith("/video")
}

function estadoDe(dados: Record<string, unknown>): string {
  return typeof dados.status === "string" ? dados.status.toLowerCase() : ""
}

/** URL do vídeo pronto em qualquer formato que o provedor reporte. */
export function urlDoVideo(dados: Record<string, unknown>): string | undefined {
  for (const chave of ["video_url", "download_url", "url"]) {
    const valor = dados[chave]
    if (typeof valor === "string" && valor) return valor
  }
  const output = dados.output ?? dados.result ?? dados.video
  if (typeof output === "string" && output.startsWith("http")) return output
  if (output && typeof output === "object") {
    return urlDoVideo(output as Record<string, unknown>)
  }
  return undefined
}

export class SoraAdapter extends AdapterConcreto {
  async gerarBruto(entrada: EntradaGeracao): Promise<GeracaoBruta> {
    const credencial = await this.ctx.obterCredencial()
    const headers = cabecalhosBase(credencial, cabecalhosDosParametros(entrada.parametros))
    const timeoutMs = entrada.timeoutMs ?? TIMEOUT_COMFY_PADRAO_MS
    const urlJobs = urlComSufixo(this.linha.endpoint, "videos")

    const corpo: Record<string, unknown> = {
      model: this.linha.nome,
      prompt: entrada.prompt,
      ...extrasDoBody(entrada, ["model", "prompt", "size", "tamanho"]),
    }
    const segundos = numeroPositivo(entrada.duracaoSegundos)
    if (segundos !== undefined) corpo.seconds = String(segundos)
    const tamanho = parametroTexto(entrada, "size", "tamanho")
    if (tamanho) corpo.size = tamanho

    const { corpo: criado } = await fetchJson(
      urlJobs,
      { method: "POST", headers, body: JSON.stringify(corpo) },
      this.provedorId,
      timeoutMs,
    )
    const job = interpretarJson(criado, this.provedorId)
    const jobId = typeof job.id === "string" && job.id ? job.id : undefined
    if (!jobId) {
      throw new ErroPermanente(`modelo ${this.provedorId}: criação de vídeo sem id de job`)
    }

    const urlJob = `${urlJobs.replace(/\/+$/, "")}/${encodeURIComponent(jobId)}`
    const inicio = Date.now()
    for (;;) {
      const { corpo: vigente } = await fetchGet(
        urlJob,
        this.provedorId,
        headers,
        Math.min(timeoutMs, POLL_TIMEOUT_MS),
      )
      const atual = interpretarJson(vigente, this.provedorId)
      const estado = estadoDe(atual)

      if (ESTADOS_SUCESSO.has(estado)) {
        return this.extrairArtefato(atual, urlJob, headers, entrada, segundos, timeoutMs)
      }
      if (ESTADOS_FALHA.has(estado)) {
        const detalhe =
          typeof atual.error === "object" && atual.error !== null
            ? JSON.stringify(atual.error)
            : String(atual.error ?? atual.failure_reason ?? "sem detalhe")
        throw new ErroPermanente(
          `modelo ${this.provedorId}: job de vídeo falhou (${detalhe.slice(0, 160)})`,
        )
      }
      if (Date.now() - inicio > timeoutMs) {
        throw new ErroTransitorio(
          `modelo ${this.provedorId}: vídeo não concluiu em ${Math.round(timeoutMs / 1000)}s ` +
            `(job ${jobId}, status ${estado || "desconhecido"})`,
        )
      }
      await sleep(numeroPositivo(entrada.parametros?.pollIntervalMs) ?? POLL_PADRAO_MS)
    }
  }

  private async extrairArtefato(
    dados: Record<string, unknown>,
    urlJob: string,
    headers: Record<string, string>,
    entrada: EntradaGeracao,
    segundosPedidos: number | undefined,
    timeoutMs: number,
  ): Promise<GeracaoBruta> {
    const duracaoReportada =
      numeroPositivo(dados.seconds) ??
      numeroPositivo(dados.duration_seconds) ??
      numeroPositivo((dados.output as Record<string, unknown> | undefined)?.duration_seconds)

    let artefato: string | undefined = urlDoVideo(dados)
    if (artefato === undefined) {
      // Sem URL direta: o conteúdo do arquivo do job vira base64.
      const resposta = await fetchBruto(
        `${urlJob}/content`,
        { method: "GET", headers },
        this.provedorId,
        timeoutMs,
      )
      const bytes = new Uint8Array(await resposta.arrayBuffer())
      if (bytes.byteLength === 0) {
        throw new ErroPermanente(`modelo ${this.provedorId}: vídeo concluído sem artefato`)
      }
      artefato = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
    }

    const duracao = duracaoReportada ?? segundosPedidos
    return {
      artefato,
      ...(duracao !== undefined ? { duracaoSegundos: Math.ceil(duracao) } : {}),
      promptFinal: entrada.prompt,
    }
  }
}

/** Ponte para o registry: linhas video com rota de jobs `/videos`. */
export const protocoloSoraVideo: ImplementacaoProtocolo = {
  nome: "sora_video",
  detecta: (linha) => linha.tipo === "video" && rotaSora(linha.endpoint),
  criar: (ctx) => (entrada) => new SoraAdapter(ctx).gerarBruto(entrada),
}
