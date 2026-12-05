/**
 * Medição de duração real de MP3 por METADADOS do próprio arquivo (macro #11,
 * subtarefa 2 — PhononTtsAdapter).
 *
 * Opção "ffprobe ou metadado" do escopo: o parser puro dos frames MPEG Layer
 * III dispensa binário externo no container da API, é determinístico em
 * teste unitário e cobre CBR e VBR (a varredura conta frames reais, não o
 * bitrate do cabeçalho). Se o stream for inesperado, devolve `undefined` —
 * quem chama decide o fallback (duração estimada da entrada), nunca zero
 * silencioso.
 */

const BITRATE_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const BITRATE_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const SAMPLE_RATE: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG1
  2: [22050, 24000, 16000], // MPEG2
  0: [11025, 12000, 8000], // MPEG2.5
}
const SAMPLES_POR_FRAME: Record<number, number> = { 3: 1152, 2: 576, 0: 576 }

/** Salta header ID3v2 ("ID3" + tamanho syncsafe); retorna índice do áudio. */
function inicioDosFrames(dados: Uint8Array): number {
  if (dados.length >= 10 && dados[0] === 0x49 && dados[1] === 0x44 && dados[2] === 0x33) {
    const tamanho =
      ((dados[6]! & 0x7f) << 21) |
      ((dados[7]! & 0x7f) << 14) |
      ((dados[8]! & 0x7f) << 7) |
      (dados[9]! & 0x7f)
    return Math.min(10 + tamanho, dados.length)
  }
  return 0
}

/**
 * Duração em segundos somando os frames MPEG Layer III do buffer.
 * `undefined` quando não há nenhum frame válido.
 */
export function lerDuracaoMp3(dados: Uint8Array): number | undefined {
  let i = inicioDosFrames(dados)
  let segundos = 0
  let frames = 0

  while (i + 4 <= dados.length) {
    const b0 = dados[i]!
    const b1 = dados[i + 1]!
    const b2 = dados[i + 2]!
    const b3 = dados[i + 3]!

    // sync de 11 bits + não-reservado
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
      i += 1
      continue
    }
    const versao = (b1 >> 3) & 3 // 3=MPEG1, 2=MPEG2, 0=MPEG2.5, 1=reservado
    const camada = (b1 >> 1) & 3 // 1 = Layer III
    if (versao === 1 || camada !== 1) {
      i += 1
      continue
    }

    const idxBitrate = (b2 >> 4) & 15
    const idxSample = (b2 >> 2) & 3
    const padding = (b2 >> 1) & 1
    const tabela = versao === 3 ? BITRATE_V1_L3 : BITRATE_V2_L3
    const kbps = tabela[idxBitrate] ?? 0
    const sampleRate = SAMPLE_RATE[versao]?.[idxSample]
    if (!kbps || !sampleRate) {
      i += 1
      continue
    }

    const amostras = SAMPLES_POR_FRAME[versao] ?? 576
    const comprimento =
      versao === 3
        ? Math.floor((144 * kbps * 1000) / sampleRate) + padding
        : Math.floor((72 * kbps * 1000) / sampleRate) + padding
    if (comprimento < 4) {
      i += 1
      continue
    }

    // Cabeçalho plausível: aceita mesmo com corpo truncado no fim do buffer
    // (a contagem de frames é o que mede duração).
    void b3
    segundos += amostras / sampleRate
    frames += 1
    i += comprimento
  }

  if (frames === 0) return undefined
  return Math.round(segundos * 100) / 100
}
