/**
 * Transporte HTTP de produção do fluxo OAuth do YouTube (macro #11, posição
 * 13/14, subtarefa 1) — a camada fetch INJETÁVEL exigida pela spec.
 *
 * Implementa `TransporteHttpYouTube` (`youtube-tipos.ts`) sobre o `fetch`
 * global do Node com timeout duro (`TRANSPORTE_TIMEOUT_MS`). Falha de
 * rede/timeout vira SEMPRE `ErroTransporteYoutube` com mensagem estática:
 * nenhum eco de corpo, cabeçalho ou causa (padrão dos transportes da casa,
 * `vitrine-integracoes`). O corpo parseado sai cru para o service decidir —
 * o service nunca loga nem responde com ele.
 *
 * Testes NUNCA instanciam esta classe: injetam um fake no token
 * `YOUTUBE_TRANSPORTE` (nenhuma chamada real a googleapis.com na suíte).
 */
import { Inject, Injectable } from "@nestjs/common"

import { EnvService } from "../../config/env.service"
import {
  ErroTransporteYoutube,
  TRANSPORTE_TIMEOUT_MS,
  type RespostaHttpYouTube,
  type TransporteHttpYouTube,
} from "./youtube-tipos"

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

@Injectable()
export class HttpTransporteYouTube implements TransporteHttpYouTube {
  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  async postForm(url: string, form: Record<string, string>): Promise<RespostaHttpYouTube> {
    const corpo = new URLSearchParams(form).toString()
    return this.executar(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: corpo,
    })
  }

  async getJson(url: string, headers: Record<string, string>): Promise<RespostaHttpYouTube> {
    return this.executar(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
    })
  }

  private async executar(url: string, init: RequestInit): Promise<RespostaHttpYouTube> {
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
    // Cabeçalhos normalizados (minúsculas) — aditivo da subtarefa 2: o teste de
    // conexão lê daqui as medidas de quota. Nunca contêm segredos.
    const headers: Record<string, string> = {}
    res.headers.forEach((valor, nome) => {
      headers[nome.toLowerCase()] = valor
    })
    return { status: res.status, corpo, headers }
  }
}
