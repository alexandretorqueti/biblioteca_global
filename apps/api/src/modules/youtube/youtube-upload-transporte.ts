/**
 * Transporte resumável de produção do upload YouTube (macro #13, tarefa
 * 13 — subtarefa 3, REQ-F-026) — a camada fetch INJETÁVEL exigida pela spec.
 *
 * Implementa `TransporteUploadYouTube` (`youtube-uploader-tipos.ts`) sobre o
 * `fetch` global do Node com timeout duro (`TRANSPORTE_TIMEOUT_MS` de
 * `youtube-tipos.ts`). O `uploadVideo` faz o fluxo resumable REAL da Data API
 * v3 em três fases contra `youtube/v3/videos`:
 *
 *   1. init  — POST `uploadType=resumable` (metadata em JSON, corpo vazio)
 *              → o Google responde 200 com o header `location` (session URI);
 *   2. upload — PUT nos bytes com `content-length`/`content-range: bytes
 *              0-(N-1)/N` e `content-type` do artefato;
 *   3. finalize — a resposta 200/201 do PUT já traz o recurso criado
 *              (`id` = videoId); quando o Google devolve 308 (incomplete),
 *              o PUT é repetido até finalizar (limite de rodadas).
 *
 * Falha de rede/timeout vira SEMPRE `ErroTransporteYoutube` com mensagem
 * estática (padrão `youtube-transporte.ts`): nenhum eco de corpo, cabeçalho
 * ou causa. Testes NUNCA instanciam esta classe: injetam fake no token
 * `YOUTUBE_UPLOAD_TRANSPORTE` (nenhuma chamada real a googleapis.com).
 */
import { Inject, Injectable } from "@nestjs/common"

import { EnvService } from "../../config/env.service"
import { ErroTransporteYoutube, TRANSPORTE_TIMEOUT_MS } from "./youtube-tipos"
import {
  type BytesVideo,
  type RespostaUploadYouTube,
  type TransporteUploadYouTube,
} from "./youtube-uploader-tipos"

/** Rodadas máximas do loop resumable (308 incomplete) antes de desistir. */
export const LIMITE_RODADAS_RESUMABLE = 8

/** JSON quando possível; `{ texto }` truncado quando não-JSON. */
async function lerCorpo(res: Response): Promise<unknown> {
  let texto: string
  try {
    texto = await res.text()
  } catch {
    return null
  }
  if (texto.length === 0) return null
  try {
    return JSON.parse(texto) as unknown
  } catch {
    return { texto: texto.slice(0, 2048) }
  }
}

function normalizarHeaders(res: Response): Record<string, string> {
  const headers: Record<string, string> = {}
  res.headers.forEach((valor, nome) => {
    headers[nome.toLowerCase()] = valor
  })
  return headers
}

@Injectable()
export class HttpTransporteUploadYouTube implements TransporteUploadYouTube {
  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  async uploadVideo(params: {
    url: string
    accessToken: string
    metadata: Record<string, unknown>
    bytes: BytesVideo
    contentType: string
  }): Promise<RespostaUploadYouTube> {
    const total = params.bytes.byteLength
    // 1) init — sessão resumable (metadata + partType, corpo vazio).
    const init = await this.executar(params.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": params.contentType,
        "x-upload-content-length": String(total),
        accept: "application/json",
      },
      body: JSON.stringify({
        snippet: params.metadata.snippet,
        status: params.metadata.status,
      }),
    })
    if (init.status >= 300) return init
    const sessao = init.headers?.["location"]
    if (!sessao) {
      // Resposta inesperada (sem session URI): devolve o que veio para o
      // service mapear (payload inválido — falha sem retry de rede).
      return init
    }

    // 2)+3) upload dos bytes; 308 = incomplete → repete até finalizar.
    let ultima: RespostaUploadYouTube = init
    for (let rodada = 0; rodada < LIMITE_RODADAS_RESUMABLE; rodada++) {
      const put = await this.executar(sessao, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${params.accessToken}`,
          "content-type": params.contentType,
          "content-length": String(total),
          "content-range": `bytes 0-${String(Math.max(total - 1, 0))}/${String(total)}`,
          accept: "application/json",
        },
        body: params.bytes as unknown as Uint8Array | undefined,
      })
      ultima = put
      if (put.status !== 308) return put
    }
    return ultima
  }

  async requestJson(params: {
    method: "POST" | "PATCH" | "PUT" | "DELETE"
    url: string
    accessToken: string
    body?: unknown
  }): Promise<RespostaUploadYouTube> {
    return this.executar(params.url, {
      method: params.method,
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        "content-type": "application/json; charset=UTF-8",
        accept: "application/json",
      },
      body: params.body === undefined ? undefined : JSON.stringify(params.body),
    })
  }

  async getJson(params: { url: string; accessToken: string }): Promise<RespostaUploadYouTube> {
    return this.executar(params.url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        accept: "application/json",
      },
    })
  }

  private async executar(url: string, init: RequestInit): Promise<RespostaUploadYouTube> {
    let res: Response
    try {
      res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(TRANSPORTE_TIMEOUT_MS),
        redirect: "manual",
      })
    } catch {
      // Rede/timeout/DNS: causa NUNCA é propagada (pode conter URL material).
      throw new ErroTransporteYoutube()
    }
    const corpo = await lerCorpo(res)
    return { status: res.status, corpo, headers: normalizarHeaders(res) }
  }
}
