/**
 * Verificação mínima de arte do pipeline §FR-02.1 (macro #11, subtarefa 4 —
 * UC-01, REQ-F-007/REQ-F-011). Gate obrigatório antes de `pecas.status =
 * pronta`: a imagem precisa ser decodificável (assinatura + cabeçalhos de
 * dimensão íntegros, arquivo não truncado) e ter dimensões/peso adequados ao
 * canal destino.
 *
 * Política do canal vem de CONFIG, não de código (critério "via config de
 * canal"): a tabela `configuracoes` do projeto responde, nesta ordem:
 *   1. `arte.canal.<canalId>`  — override específico do canal;
 *   2. `arte.canal.<tipo>`     — política por tipo de canal;
 *   3. `arte.canal.padrao`     — política global do projeto;
 *   4. `ESPECIFICACOES_PADRAO_POR_TIPO` — defaults documentados por tipo
 *      (ex.: thumbnail YouTube 1280×720, 16:9).
 * Cada nível faz merge rasaso sobre o anterior (chaves explícitas vencem).
 *
 * Nenhum decoder completo aqui de propósito: o gate precisa de três
 * respostas baratas — "é imagem dos formatos aceitos?", "quais dimensões?",
 * "o arquivo está íntegro (END marker presente)?". PNG corrompido/truncado,
 * lixo com extensão de imagem e SVG disfarçado caem antes de virar asset.
 */

// ============================================================================
// Formatos e inspeção de bytes
// ============================================================================

export type FormatoImagem = "png" | "jpeg" | "webp"

export interface DadosImagem {
  formato: FormatoImagem
  largura: number
  altura: number
  bytes: number
}

const MIME_POR_FORMATO: Record<FormatoImagem, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
}

export function mimeDaImagem(formato: FormatoImagem): string {
  return MIME_POR_FORMATO[formato]
}

/** Dimensão absurda = cabeçalho corrompido (evita inteiro negativo/estouro). */
const DIMENSAO_MAXIMA = 32_768

function temassinatura(bytes: Uint8Array, assinatura: number[], offset = 0): boolean {
  if (bytes.length < offset + assinatura.length) return false
  for (let i = 0; i < assinatura.length; i += 1) {
    if (bytes[offset + i] !== assinatura[i]) return false
  }
  return true
}

function lerU32BE(bytes: Uint8Array, off: number): number {
  return (
    ((bytes[off] ?? 0) << 24) |
    ((bytes[off + 1] ?? 0) << 16) |
    ((bytes[off + 2] ?? 0) << 8) |
    (bytes[off + 3] ?? 0)
  ) &
  0xffffffff
}

function lerU16BE(bytes: Uint8Array, off: number): number {
  return (((bytes[off] ?? 0) << 8) | (bytes[off + 1] ?? 0)) >>> 0
}

function lerU16LE(bytes: Uint8Array, off: number): number {
  return ((bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8)) >>> 0
}

function lerU24LE(bytes: Uint8Array, off: number): number {
  return ((bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8) | ((bytes[off + 2] ?? 0) << 16)) >>> 0
}

/** Marca de fim de PNG (`IEND` sempre nos 8 bytes finais do arquivo íntegro). */
function pngEhIntegro(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false
  const i = bytes.length - 8
  return (
    bytes[i] === 0x49 && // I
    bytes[i + 1] === 0x45 && // E
    bytes[i + 2] === 0x4e && // N
    bytes[i + 3] === 0x44 // D
  )
}

function inspecionarPng(bytes: Uint8Array): DadosImagem | null {
  // 89 50 4E 47 0D 0A 1A 0A | len(4) | "IHDR" | largura(4) | altura(4) | ...
  if (!temassinatura(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return null
  if (bytes.length < 24) return null
  if (!temassinatura(bytes, [0x49, 0x48, 0x44, 0x52], 12)) return null // "IHDR"
  const largura = lerU32BE(bytes, 16)
  const altura = lerU32BE(bytes, 20)
  if (largura === 0 || altura === 0 || largura > DIMENSAO_MAXIMA || altura > DIMENSAO_MAXIMA) {
    return null
  }
  if (!pngEhIntegro(bytes)) return null // truncado/corrompido não é decodificável
  return { formato: "png", largura, altura, bytes: bytes.length }
}

/** `FF D9` (EOI) precisa aparecer no rabo do JPEG — sem ele está truncado. */
function jpegEhIntegro(bytes: Uint8Array): boolean {
  const inicio = Math.max(2, bytes.length - 32)
  for (let i = bytes.length - 2; i >= inicio; i -= 1) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return true
  }
  return false
}

function inspecionarJpeg(bytes: Uint8Array): DadosImagem | null {
  if (!temassinatura(bytes, [0xff, 0xd8])) return null
  let i = 2
  while (i + 8 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1
      continue
    }
    const marcador = bytes[i + 1]
    if (marcador === undefined) return null
    // RST/standalone e stuffing: sem payload de tamanho.
    if (marcador === 0x00 || marcador === 0xd8 || (marcador >= 0xd0 && marcador <= 0xd7)) {
      i += 2
      continue
    }
    const tamanhoSegmento = lerU16BE(bytes, i + 2)
    if (tamanhoSegmento < 2 || i + 2 + tamanhoSegmento > bytes.length) return null
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15 carregam dimensões.
    const hehSof =
      (marcador >= 0xc0 && marcador <= 0xc3) ||
      (marcador >= 0xc5 && marcador <= 0xc7) ||
      (marcador >= 0xc9 && marcador <= 0xcb) ||
      (marcador >= 0xcd && marcador <= 0xcf)
    if (hehSof) {
      const altura = lerU16BE(bytes, i + 5)
      const largura = lerU16BE(bytes, i + 7)
      if (largura === 0 || altura === 0) return null
      if (largura > DIMENSAO_MAXIMA || altura > DIMENSAO_MAXIMA) return null
      if (!jpegEhIntegro(bytes)) return null
      return { formato: "jpeg", largura, altura, bytes: bytes.length }
    }
    i += 2 + tamanhoSegmento
  }
  return null
}

function inspecionarWebp(bytes: Uint8Array): DadosImagem | null {
  if (!temassinatura(bytes, [0x52, 0x49, 0x46, 0x46], 0)) return null // "RIFF"
  if (!temassinatura(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return null // "WEBP"
  let off = 12
  while (off + 8 <= bytes.length) {
    const fourcc = String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!)
    const tamanho = (bytes[off + 4]! | (bytes[off + 5]! << 8) | (bytes[off + 6]! << 16) | (bytes[off + 7]! << 24)) >>> 0
    const payload = off + 8
    if (payload + Math.min(tamanho, bytes.length - payload) > bytes.length + 1) return null
    if (fourcc === "VP8X" && payload + 10 <= bytes.length) {
      const largura = lerU24LE(bytes, payload + 4) + 1
      const altura = lerU24LE(bytes, payload + 7) + 1
      return { formato: "webp", largura, altura, bytes: bytes.length }
    }
    if (fourcc === "VP8L" && payload + 5 <= bytes.length) {
      if (bytes[payload] !== 0x21) return null
      const bits =
        (bytes[payload + 1]! | (bytes[payload + 2]! << 8) | (bytes[payload + 3]! << 16) | (bytes[payload + 4]! << 24)) >>>
        0
      const largura = (bits & 0x3fff) + 1
      const altura = ((bits >>> 14) & 0x3fff) + 1
      return { formato: "webp", largura, altura, bytes: bytes.length }
    }
    if (fourcc === "VP8 " && payload + 10 <= bytes.length) {
      // Keyframe: frame tag (3B) + 9D 01 2A + 14 bits de largura/altura.
      if (
        bytes[payload + 3] === 0x9d &&
        bytes[payload + 4] === 0x01 &&
        bytes[payload + 5] === 0x2a
      ) {
        const largura = lerU16LE(bytes, payload + 6) & 0x3fff
        const altura = lerU16LE(bytes, payload + 8) & 0x3fff
        if (largura === 0 || altura === 0) return null
        return { formato: "webp", largura, altura, bytes: bytes.length }
      }
      return null
    }
    if (tamanho === 0) return null
    off = payload + tamanho + (tamanho % 2)
  }
  return null
}

/**
 * Decodifica o mínimo viável dos bytes: formato aceito, dimensões e
 * integridade (markers de fim presentes). `null` = não é imagem
 * decodificável — o gate reprova a arte.
 */
export function inspecionarImagem(bruto: Uint8Array | Buffer | unknown): DadosImagem | null {
  let bytes: Uint8Array
  if (bruto instanceof Uint8Array) bytes = bruto
  else if (typeof bruto === "string") bytes = new TextEncoder().encode(bruto)
  else return null
  if (bytes.length === 0) return null
  return inspecionarPng(bytes) ?? inspecionarJpeg(bytes) ?? inspecionarWebp(bytes)
}

// ============================================================================
// Especificação de arte por canal (config-driven)
// ============================================================================

export interface EspecificacaoArte {
  /** Largura mínima em px (dimensões menores são reprovadas). */
  larguraMinima: number
  /** Altura mínima em px. */
  alturaMinima: number
  /** Razão alvo largura/altura (ex.: 16/9). */
  ratio: number
  /** Tolerância relativa da razão (0.06 = ±6%). */
  toleranciaRatio: number
  /** Piso de peso — guarda contra arquivo vazio/truncado. */
  pesoMinimoBytes: number
  /** Teto de peso do artefato final do canal. */
  pesoMaximoBytes: number
  /** Formatos aceitos pelo canal. */
  formatos: FormatoImagem[]
}

const PADRAO_GLOBAL: Omit<EspecificacaoArte, "ratio" | "larguraMinima" | "alturaMinima"> & {
  ratio: number
  larguraMinima: number
  alturaMinima: number
} = {
  larguraMinima: 1280,
  alturaMinima: 720,
  ratio: 16 / 9,
  toleranciaRatio: 0.06,
  pesoMinimoBytes: 64,
  pesoMaximoBytes: 25 * 1024 * 1024,
  formatos: ["png", "jpeg", "webp"],
}

/**
 * Defaults por tipo de canal (fonte: FR-02.1 "PNG/JPEG nos tamanhos do
 * canal"; thumbnail YouTube 1280×720). `configuracoes` sempre pode
 * sobrepor — isto aqui é apenas o piso de bom senso do produto.
 */
export const ESPECIFICACOES_PADRAO_POR_TIPO: Readonly<Record<string, Partial<EspecificacaoArte>>> = {
  youtube: { larguraMinima: 1280, alturaMinima: 720, ratio: 16 / 9 },
  instagram: { larguraMinima: 1080, alturaMinima: 1080, ratio: 1 },
  tiktok: { larguraMinima: 1080, alturaMinima: 1920, ratio: 9 / 16 },
  linkedin: { larguraMinima: 1200, alturaMinima: 627, ratio: 1200 / 627 },
}

/** Chaves de `configuracoes` consultadas na resolução da política do canal. */
export function chavesConfigEspecificacaoCanal(canalId: number | null, tipoCanal: string | null) {
  return {
    porCanal: canalId != null ? `arte.canal.${canalId}` : null,
    porTipo: tipoCanal ? `arte.canal.${tipoCanal}` : null,
    global: "arte.canal.padrao",
  }
}

function comoNumero(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function comoFormatos(v: unknown): FormatoImagem[] | undefined {
  if (!Array.isArray(v)) return undefined
  const validos = v
    .map((item) => String(item ?? "").trim().toLowerCase())
    .filter((item): item is FormatoImagem => item === "png" || item === "jpeg" || item === "webp")
  return validos.length > 0 ? validos : undefined
}

/** Merge raso defensivo de um registro `configuracoes` sobre a especificação. */
export function mesclarEspecificacao(
  base: EspecificacaoArte,
  override: Record<string, unknown> | null | undefined,
): EspecificacaoArte {
  if (!override || typeof override !== "object") return base
  const mesclado: EspecificacaoArte = { ...base }
  const largura = comoNumero(override.larguraMinima)
  const altura = comoNumero(override.alturaMinima)
  if (largura != null) mesclado.larguraMinima = largura
  if (altura != null) mesclado.alturaMinima = altura
  if (largura != null && altura != null) mesclado.ratio = largura / altura
  const ratio = comoNumero(override.ratio)
  if (ratio != null) mesclado.ratio = ratio
  const tolerancia = comoNumero(override.toleranciaRatio)
  if (tolerancia != null) mesclado.toleranciaRatio = Math.min(tolerancia, 1)
  const pesoMin = comoNumero(override.pesoMinimoBytes)
  if (pesoMin != null) mesclado.pesoMinimoBytes = pesoMin
  const pesoMax = comoNumero(override.pesoMaximoBytes)
  if (pesoMax != null) mesclado.pesoMaximoBytes = pesoMax
  const formatos = comoFormatos(override.formatos ?? override.formatosAceitos)
  if (formatos) mesclado.formatos = formatos
  return mesclado
}

/**
 * Monta a política efetiva do canal: defaults do tipo → `arte.canal.padrao`
 * → `arte.canal.<tipo>` → `arte.canal.<canalId>` (mais específico vence).
 * `lerConfig` é injetada para o pipeline poder cachear/testar sem DB.
 */
export async function resolverEspecificacaoCanal(
  canal: { id: number | null; tipo: string | null },
  lerConfig: (chave: string) => Promise<Record<string, unknown> | null>,
): Promise<EspecificacaoArte> {
  const tipoBase: EspecificacaoArte = {
    ...PADRAO_GLOBAL,
    ...(ESPECIFICACOES_PADRAO_POR_TIPO[canal.tipo ?? ""] ?? {}),
  }
  const chaves = chavesConfigEspecificacaoCanal(canal.id, canal.tipo)
  let efetiva = tipoBase
  for (const chave of [chaves.global, chaves.porTipo, chaves.porCanal]) {
    if (!chave) continue
    const valor = await lerConfig(chave)
    efetiva = mesclarEspecificacao(efetiva, valor)
  }
  return efetiva
}

// ============================================================================
// Gate de verificação
// ============================================================================

export interface ResultadoVerificacaoArte {
  ok: boolean
  motivos: string[]
  dados: DadosImagem | null
  especificacao: EspecificacaoArte
}

/**
 * Verificação mínima obrigatória da arte (gate de `pronta`): formato
 * aceito + decodificável, dimensões mínimas e razão do canal, peso na
 * faixa. Nunca "melhora" os bytes — só aprova/reprova com motivos
 * legíveis para o log do job e a recusa.
 */
export function verificarArte(
  bruto: Uint8Array | Buffer,
  especificacao: EspecificacaoArte,
): ResultadoVerificacaoArte {
  const motivos: string[] = []
  const dados = inspecionarImagem(bruto)
  if (!dados) {
    return {
      ok: false,
      motivos: ["imagem não decodificável (assinatura inválida, formato não aceito ou arquivo truncado)"],
      dados: null,
      especificacao,
    }
  }
  if (!especificacao.formatos.includes(dados.formato)) {
    motivos.push(`formato ${dados.formato} fora da política do canal (${especificacao.formatos.join(", ")})`)
  }
  if (dados.largura < especificacao.larguraMinima || dados.altura < especificacao.alturaMinima) {
    motivos.push(
      `dimensões ${dados.largura}x${dados.altura} abaixo do mínimo do canal ` +
        `(${especificacao.larguraMinima}x${especificacao.alturaMinima})`,
    )
  } else {
    const ratioAtual = dados.largura / dados.altura
    const desvio = Math.abs(ratioAtual - especificacao.ratio) / especificacao.ratio
    if (desvio > especificacao.toleranciaRatio) {
      motivos.push(
        `razão ${ratioAtual.toFixed(3)} fora da política do canal ` +
          `(${especificacao.ratio.toFixed(3)} ±${(especificacao.toleranciaRatio * 100).toFixed(0)}%)`,
      )
    }
  }
  if (dados.bytes < especificacao.pesoMinimoBytes) {
    motivos.push(`peso ${dados.bytes}B abaixo do mínimo (${especificacao.pesoMinimoBytes}B)`)
  }
  if (dados.bytes > especificacao.pesoMaximoBytes) {
    motivos.push(`peso ${dados.bytes}B acima do máximo do canal (${especificacao.pesoMaximoBytes}B)`)
  }
  return { ok: motivos.length === 0, motivos, dados, especificacao }
}
