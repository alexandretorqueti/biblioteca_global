// @vitest-environment node
/**
 * Specs da verificação mínima de arte (macro #11, subtarefa 4 — gate de
 * `pronta` do UC-01). Constrói PNG/JPEG/WebP reais ( cabeçalhos íntegros com
 * dimensões) byte a byte — sem decoder externo — e cobre:
 * - decodificação de dimensões e marca de fim (arquivo truncado NÃO passa);
 * - política do canal RESOLVIDA POR CONFIG (`arte.canal.<id>` >
 *   `arte.canal.<tipo>` > `arte.canal.padrao` > default do tipo);
 * - reprovação com motivos legíveis (formato, dimensão, razão, peso).
 */
import { describe, expect, it } from "vitest"
import {
  ESPECIFICACOES_PADRAO_POR_TIPO,
  inspecionarImagem,
  mesclarEspecificacao,
  resolverEspecificacaoCanal,
  verificarArte,
} from "../pipelines/verificacao-arte"
import type { EspecificacaoArte } from "../pipelines/verificacao-arte"

// ============================================================================
// Geradores de imagem mínima válida (cabeçalhos reais, payload sintético)
// ============================================================================

function chunk(tipo: string, dados: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(dados.length, 0)
  return Buffer.concat([len, Buffer.from(tipo, "ascii"), dados, Buffer.alloc(4) /* CRC fake */])
}

export function pngFake(largura: number, altura: number, padding = 0): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(largura, 0)
  ihdr.writeUInt32BE(altura, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  const partes = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
  ]
  if (padding > 0) partes.push(chunk("tEXt", Buffer.alloc(padding, 0x20)))
  partes.push(chunk("IEND", Buffer.alloc(0)))
  return new Uint8Array(Buffer.concat(partes))
}

/** PNG com IHDR válido mas sem IEND → truncado/corrompido. */
function pngTruncado(largura: number, altura: number): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(largura, 0)
  ihdr.writeUInt32BE(altura, 4)
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", Buffer.alloc(40, 0xab)), // sem IEND
    ]),
  )
}

export function jpegFake(largura: number, altura: number, padding = 0): Uint8Array {
  const app0Payload = Buffer.concat([Buffer.from("JFIF\0", "ascii"), Buffer.alloc(padding, 0x20)])
  const app0Len = Buffer.alloc(2)
  app0Len.writeUInt16BE(app0Payload.length + 2, 0)
  // SOF0: comprimento (2) + precisão (1) + altura (2) + largura (2) + Nf (1) + 3×Nf (9) = 17
  const sof = Buffer.alloc(15)
  sof[0] = 0x08
  sof.writeUInt16BE(altura, 1)
  sof.writeUInt16BE(largura, 3)
  sof[5] = 0x03
  const sofLen = Buffer.alloc(2)
  sofLen.writeUInt16BE(sof.length + 2, 0)
  const partes = [
    Buffer.from([0xff, 0xd8]),
    Buffer.concat([Buffer.from([0xff, 0xe0]), app0Len, app0Payload]),
    Buffer.concat([Buffer.from([0xff, 0xc0]), sofLen, sof]),
    Buffer.from([0xff, 0xd9]),
  ]
  return new Uint8Array(Buffer.concat(partes))
}

export function webpFake(largura: number, altura: number): Uint8Array {
  const vp8l = Buffer.alloc(5)
  vp8l[0] = 0x21
  const bits = (largura - 1) | ((altura - 1) << 14)
  vp8l.writeUInt32LE(bits, 1)
  const corpo = Buffer.concat([
    Buffer.from([0x56, 0x50, 0x38, 0x4c /* VP8L */]),
    uint32(vp8l.length),
    vp8l,
  ])
  return new Uint8Array(
    Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      uint32(4 + corpo.length),
      Buffer.from("WEBP", "ascii"),
      corpo,
    ]),
  )
}

function uint32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n, 0)
  return b
}

// ============================================================================
// inspecionarImagem
// ============================================================================

describe("inspecionarImagem — decodificação mínima", () => {
  it("PNG: dimensões do IHDR", () => {
    expect(inspecionarImagem(pngFake(1280, 720))).toMatchObject({
      formato: "png",
      largura: 1280,
      altura: 720,
    })
  })

  it("JPEG: dimensões do SOF0", () => {
    expect(inspecionarImagem(jpegFake(1080, 1080, 8))).toMatchObject({
      formato: "jpeg",
      largura: 1080,
      altura: 1080,
    })
  })

  it("WebP lossless: dimensões do VP8L", () => {
    expect(inspecionarImagem(webpFake(1024, 1024))).toMatchObject({
      formato: "webp",
      largura: 1024,
      altura: 1024,
    })
  })

  it("PNG truncado (sem IEND) não é decodificável — PNG corrompido pegó", () => {
    expect(inspecionarImagem(pngTruncado(1280, 720))).toBeNull()
  })

  it("lixo com nome de imagem não é decodificável", () => {
    expect(inspecionarImagem(new TextEncoder().encode("<svg onload='pwn()'/>"))).toBeNull()
    expect(inspecionarImagem(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull()
    expect(inspecionarImagem(new Uint8Array(0))).toBeNull()
  })

  it("dimensões absurdas (cabeçalho corrompido) são rejeitadas", () => {
    expect(inspecionarImagem(pngFake(0, 720))).toBeNull()
    expect(inspecionarImagem(pngFake(100_000, 720))).toBeNull()
  })
})

// ============================================================================
// Especificação via config de canal
// ============================================================================

const ESPEC: EspecificacaoArte = {
  larguraMinima: 1280,
  alturaMinima: 720,
  ratio: 16 / 9,
  toleranciaRatio: 0.06,
  pesoMinimoBytes: 64,
  pesoMaximoBytes: 25 * 1024 * 1024,
  formatos: ["png", "jpeg", "webp"],
}

describe("resolverEspecificacaoCanal — política via config", () => {
  it("default por tipo sem config (YouTube 1280×720; Instagram 1080²)", async () => {
    const lerNada = async () => null
    await expect(resolverEspecificacaoCanal({ id: 1, tipo: "youtube" }, lerNada)).resolves.toMatchObject(
      { larguraMinima: 1280, alturaMinima: 720 },
    )
    await expect(
      resolverEspecificacaoCanal({ id: 2, tipo: "instagram" }, lerNada),
    ).resolves.toMatchObject({ larguraMinima: 1080, alturaMinima: 1080, ratio: 1 })
    expect(Object.keys(ESPECIFICACOES_PADRAO_POR_TIPO).length).toBeGreaterThanOrEqual(4)
  })

  it("precedência: arte.canal.<canalId> vence tipo, que vence padrao global", async () => {
    const configs: Record<string, Record<string, unknown>> = {
      "arte.canal.padrao": { larguraMinima: 800, alturaMinima: 600, ratio: 4 / 3 },
      "arte.canal.youtube": { larguraMinima: 1600, alturaMinima: 900 },
      "arte.canal.7": { pesoMaximoBytes: 1234 },
    }
    const espec = await resolverEspecificacaoCanal(
      { id: 7, tipo: "youtube" },
      async (chave) => configs[chave] ?? null,
    )
    expect(espec.larguraMinima).toBe(1600) // tipo > global
    expect(espec.alturaMinima).toBe(900)
    expect(espec.ratio).toBeCloseTo(16 / 9, 5) // recalculado do par do tipo
    expect(espec.pesoMaximoBytes).toBe(1234) // canal > tipo
  })

  it("mesclarEspecificacao ignora lixo e aceita aliases de formatos", () => {
    const m = mesclarEspecificacao(ESPEC, {
      larguraMinima: "1080",
      formatos: ["PNG", "jpeg", "gif"],
      toleranciaRatio: 2,
    })
    expect(m.larguraMinima).toBe(1080)
    expect(m.formatos).toEqual(["png", "jpeg"]) // gif não é suportado pelo gate
    expect(m.toleranciaRatio).toBe(1)
    expect(mesclarEspecificacao(ESPEC, { larguraMinima: -3 })).toEqual(ESPEC)
  })
})

// ============================================================================
// Gate
// ============================================================================

describe("verificarArte — gate obrigatório", () => {
  it("aprova arte dentro da política e reporta dados", () => {
    const r = verificarArte(pngFake(1280, 720, 64), ESPEC)
    expect(r.ok).toBe(true)
    expect(r.motivos).toEqual([])
    expect(r.dados).toMatchObject({ formato: "png", largura: 1280, altura: 720 })
  })

  it("reprova com motivos legíveis: dimensão abaixo do mínimo", () => {
    const r = verificarArte(pngFake(640, 360, 64), ESPEC)
    expect(r.ok).toBe(false)
    expect(r.motivos.join(" ")).toMatch(/640x360.*mínimo.*1280x720/s)
  })

  it("reprova razão fora da tolerância (quadrado em canal 16:9)", () => {
    const r = verificarArte(pngFake(1280, 1280, 64), ESPEC)
    expect(r.ok).toBe(false)
    expect(r.motivos.join(" ")).toMatch(/razão/)
  })

  it("reprova peso acima do máximo do canal", () => {
    const r = verificarArte(pngFake(1280, 720), { ...ESPEC, pesoMinimoBytes: 1, pesoMaximoBytes: 40 })
    expect(r.ok).toBe(false)
    expect(r.motivos.join(" ")).toMatch(/acima do máximo/)
  })

  it("reprova formato fora da política do canal", () => {
    const r = verificarArte(webpFake(1280, 720), { ...ESPEC, formatos: ["png", "jpeg"] })
    expect(r.ok).toBe(false)
    expect(r.motivos.join(" ")).toMatch(/formato webp/)
  })

  it("PNG corrompido → motivo único de decodificação (nunca chega a 'pronta')", () => {
    const r = verificarArte(new TextEncoder().encode("nem de longe png"), ESPEC)
    expect(r.ok).toBe(false)
    expect(r.dados).toBeNull()
    expect(r.motivos[0]).toMatch(/não decodificável/)
  })
})
