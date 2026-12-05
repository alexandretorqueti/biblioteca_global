/**
 * `PhononTtsAdapter` — TTS pt-BR (macro #11, subtarefa 2).
 *
 * `POST {endpoint}/v1/audio/speech` no formato OpenAI-compatible — host e
 * porta vêm da linha `provedores_modelos` (a rota `/v1/audio/speech` é
 * completada pelo adapter se a linha guardar só a base). Regras que são
 * contrato de produto (falhas conhecidas, manual §10):
 * - NUNCA envia campo `speed`: se `parametros.speed`/`velocidade` chegar, o
 *   adapter recusa ANTES de qualquer HTTP (erro permanente — correção de
 *   config, não de rede);
 * - voz vem da config (`parametros.voz`, que o pipeline preenche com
 *   `voz_tts_padrao` de `configuracoes`); default do produto: "Marcelo";
 * - a duração REAL do áudio é medida no MP3 devolvido (metadados dos frames,
 *   ver `duracao-mp3.ts` — sem depender de ffprobe no container); sem frames
 *   reconhecíveis, cai na duração estimada da entrada.
 *
 * Custo: unidade `segundo` (ou `caractere`/`palavra`, conforme a linha) — a
 * duração real do MP3 alimenta `quantidadeReal` via `duracaoSegundos`.
 */
import {
  ErroPermanente,
  type EntradaGeracao,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
} from "../contratos"
import {
  TIMEOUT_PADRAO_MS,
  baseSemSufixo,
  cabecalhosBase,
  cabecalhosDosParametros,
  fetchBruto,
  interpretarJson,
  caminhoUrl,
} from "../protocolos/comum"
import { AdapterConcreto, extrasDoBody, numeroPositivo, parametroTexto } from "./base"
import { lerDuracaoMp3 } from "./duracao-mp3"

/** Default de voz do produto quando a config não especifica outra. */
export const VOZ_PADRAO_TTS = "Marcelo"

const SUFIXOS_ROTA = ["/v1/audio/speech", "/audio/speech", "/v1"]

export function rotaSpeech(endpoint: string): boolean {
  const p = caminhoUrl(endpoint).toLowerCase()
  return p.includes("audio/speech") || p.includes("/v1") || p === "/" || p === ""
}

export class PhononTtsAdapter extends AdapterConcreto {
  async gerarBruto(entrada: EntradaGeracao): Promise<GeracaoBruta> {
    // Regressão §10: campo `speed` é bloqueado — não é enviado, jamais.
    const speed = entrada.parametros?.speed ?? entrada.parametros?.velocidade
    if (speed !== undefined) {
      throw new ErroPermanente(
        "tts: campo 'speed' não é suportado (falha conhecida §10 — remova dos parâmetros)",
      )
    }

    const voz = parametroTexto(entrada, "voz", "voice") ?? VOZ_PADRAO_TTS
    const url = `${baseSemSufixo(this.linha.endpoint, SUFIXOS_ROTA)}/v1/audio/speech`

    const corpo: Record<string, unknown> = {
      model: this.linha.nome,
      input: entrada.prompt,
      voice: voz,
      ...extrasDoBody(entrada, [
        "model",
        "input",
        "voice",
        "voz",
        "speed",
        "velocidade",
        "response_format",
      ]),
    }
    const formato = parametroTexto(entrada, "formato", "response_format")
    if (formato) corpo.response_format = formato

    const credencial = await this.ctx.obterCredencial()
    const resposta = await fetchBruto(
      url,
      {
        method: "POST",
        headers: cabecalhosBase(credencial, cabecalhosDosParametros(entrada.parametros)),
        body: JSON.stringify(corpo),
      },
      this.provedorId,
      entrada.timeoutMs ?? TIMEOUT_PADRAO_MS,
    )

    const contentType = resposta.headers?.get?.("content-type") ?? ""
    let bytes: Uint8Array
    let duracaoJson: number | undefined

    if (contentType.includes("json")) {
      // Alguns gateways TTS respondem JSON com áudio base64.
      const dados = interpretarJson(await resposta.text(), this.provedorId)
      const primeiro = Array.isArray(dados.data)
        ? (dados.data[0] as Record<string, unknown> | undefined)
        : undefined
      const b64 =
        (typeof dados.audio_base64 === "string" ? dados.audio_base64 : "") ||
        (typeof primeiro?.b64_json === "string" ? primeiro.b64_json : "")
      if (!b64) {
        throw new ErroPermanente(`modelo ${this.provedorId}: resposta TTS sem áudio`)
      }
      bytes = new Uint8Array(Buffer.from(b64, "base64"))
      duracaoJson = numeroPositivo(dados.duration ?? dados.duration_seconds)
    } else {
      bytes = new Uint8Array(await resposta.arrayBuffer())
    }

    if (bytes.byteLength === 0) {
      throw new ErroPermanente(`modelo ${this.provedorId}: áudio vazio`)
    }

    // Duração REAL medida nos metadados do MP3; só cai no fallback se o
    // stream não for MPEG Layer III reconhecível.
    const duracao = duracaoJson ?? lerDuracaoMp3(bytes)

    return {
      artefato: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
      ...(duracao !== undefined ? { duracaoSegundos: duracao } : {}),
      promptFinal: entrada.prompt,
    }
  }
}

/** Ponte para o registry: linhas tts apontando para host base ou /v1. */
export const protocoloPhononTts: ImplementacaoProtocolo = {
  nome: "phonon_tts",
  detecta: (linha) => linha.tipo === "tts" && rotaSpeech(linha.endpoint),
  criar: (ctx) => (entrada) => new PhononTtsAdapter(ctx).gerarBruto(entrada),
}
