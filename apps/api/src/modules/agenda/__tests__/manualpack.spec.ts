// @vitest-environment node
/**
 * Subtarefa 2 (macro #11, "Agenda editorial") — ManualPack:
 * `POST /api/agenda/manualpack/:publicacaoId` e
 * `GET /api/agenda/manualpack/:publicacaoId/download`.
 *
 * Estratégia (mesma família de `agenda.spec.ts`): o `RepositorioAgendaMySql`
 * VERDADEIRO roda sobre pool mysql2 fake (só SELECTs — ManualPack não escreve
 * no banco) e o `StorageService` é substituído por um fake em memória com a
 * SEMÂNTICA real do driver (put em chave existente → ObjetoExistenteError;
 * etag = sha256 hex). O ZIP é validado por LEITOR INDEPENDENTE (`unzip` do
 * sistema — Info-ZIP OU BusyBox, usando apenas flags comuns aos dois:
 * listagem `-l`, teste de CRC `-t`, extração `-p`). Nada de parser próprio
 * validando o próprio writer. ATENÇÃO: `-Z/-Z1` é exclusivo do Info-ZIP e o
 * container do gate tem BusyBox unzip (macete do bloqueio macro-7/1843).
 *
 * As asserções provam, critério por critério:
 *  - post.md bate 1:1 com os metadados da peça aprovada (assert literal do
 *    template: título, descrição, tags, link UTM = shortlink da publicação;
 *    fallback para metadados.utm.shortlink);
 *  - ZIP contém artefato + thumbnail + post.md e é parseável pelo `unzip`;
 *  - rev diferente da aprovada na linhagem → 409 com motivo (inclusive
 *    quando AMBAS as revs são aprovadas — a corrente é a maior);
 *  - pack da rev_N nunca sobrescreve: re-POST idêntico revalida a mesma
 *    chave; conteúdo diferente cria `pack-2.zip` e os bytes antigos
 *    permanecem íntegros;
 *  - download exige auth (401/403), publicação/pack inexistentes → 404, e
 *    serve EXATAMENTE o pack da publicação pedida (duas publicações ≠ mesmo
 *    corpo); tenancy cross-project → 404.
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { promisify } from "node:util"

import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import type { Pool as MySqlPool } from "mysql2/promise"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { ObjetoExistenteError, ObjetoNaoEncontradoError } from "@biblioteca-global/storage"
import type { MetaObjeto } from "@biblioteca-global/storage"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { StorageService } from "../../storage/storage.service"
import { MaquinaFluxoService } from "../../fluxo/maquina-fluxo.service"
import { FluxoService } from "../../fluxo/fluxo.service"
import { AgendaController } from "../agenda.controller"
import { AgendaService } from "../agenda.service"
import {
  AGENDA_REPOSITORIO_RESOLVEDOR,
  STATUS_APROVADAS_LINHAGEM,
  RepositorioAgendaMySql,
  type ResolvedorDeRepositorioAgenda,
} from "../agenda.repositorio"
import { PackService, gerarPostMd } from "../pack.service"
import { criarZip } from "../zip"

const execArquivo = promisify(execFile)

// ============================================================================
// Fixture canônico — metadados da peça aprovada
// ============================================================================

const TITULO = "3 assistentes que vendem enquanto você dorme"
const DESCRICAO = "Primeira linha da descrição.\n\nÚltimo parágrafo — multi-linha."
const TAGS = ["atendentevirtual", "vendas", "automacao"]
const SHORTLINK_PUB =
  "https://lnk.teste/Xy7Kq?utm_source=youtube&utm_campaign=dezembro&utm_content=peca11_rev2"
const UTM_METADADOS =
  "https://lnk.teste/Ab12Cd?utm_source=youtube&utm_campaign=dezembro&utm_content=meta_fallback"

/** Bytes "de verdade" (compressíveis) para o artefato — deflate deve vencer. */
const VIDEO_BYTES = Buffer.concat([
  Buffer.from("FAKE-MP4-HEADER\x00\x00\x00\x20ftypisom"),
  Buffer.from("AAAA BBBB CCCC ".repeat(400), "utf8"),
])
const THUMB_BYTES = Buffer.concat([
  Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
  Buffer.alloc(283, "ihandropixelspixels", "utf8"),
])
const VIDEO_B_BYTES = Buffer.concat([
  Buffer.from("FAKE-WEBP-HEADER\x00"),
  Buffer.from("ZZZZ YYYY XXXX ".repeat(250), "utf8"),
])

// ============================================================================
// Banco fake (somente-leitura — ManualPack não escreve SQL)
// ============================================================================

interface PecaRow {
  id: number
  brief_id: number
  rev: number
  status: string
  artefinal_url: string | null
  thumbnail_url: string | null
  metadados: Record<string, unknown> | null
  peca_origem_id: number | null
}

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  status: string
  shortlink: string | null
  short_code: string | null
}

interface Banco {
  pecas: PecaRow[]
  publicacoes: PublicacaoRow[]
}

function novoBanco(): Banco {
  return { pecas: [], publicacoes: [] }
}

function criarPoolFake(banco: Banco): MySqlPool {
  const pool = {
    async execute(sql: string, params?: readonly unknown[]) {
      const args = (params ?? []) as unknown[]
      if (/\bMAX\(rev\)/i.test(sql) && /\bFROM pecas\b/i.test(sql)) {
        const briefId = Number(args[0])
        const aprovadas = banco.pecas.filter(
          (p) =>
            p.brief_id === briefId &&
            (STATUS_APROVADAS_LINHAGEM as readonly string[]).includes(p.status),
        )
        const rev = aprovadas.length === 0 ? null : Math.max(...aprovadas.map((p) => p.rev))
        return [[{ rev }], []]
        return [{ rev }, []]
      }
      if (/\bFROM pecas\b/i.test(sql)) {
        const p = banco.pecas.find((x) => x.id === Number(args[0]))
        return [p ? [{ ...p }] : [], []]
      }
      if (/\bFROM publicacoes\b/i.test(sql)) {
        const pub = banco.publicacoes.find((x) => x.id === Number(args[0]))
        return [pub ? [{ ...pub }] : [], []]
      }
      throw new Error(`SQL não coberto pelo fake: ${sql}`)
    },
  }
  return pool as unknown as MySqlPool
}

// ============================================================================
// Storage fake com SEMÂNTICA de driver (imutabilidade + etag sha256)
// ============================================================================

class StorageFake {
  objetos = new Map<string, { bytes: Buffer; meta: MetaObjeto }>()
  puts = 0
  baixos: string[] = []

  private metaDa(chave: string, bytes: Buffer, contentType: string): MetaObjeto {
    return {
      chave,
      byteSize: bytes.length,
      contentType,
      etag: createHash("sha256").update(bytes).digest("hex"),
      ultimoModificado: new Date(0).toISOString(),
      driver: "local",
    }
  }

  /** Gravação direta de fixture (artefatos da peça) — bypassa imutabilidade. */
  semear(chave: string, bytes: Buffer, contentType = "application/octet-stream"): void {
    this.objetos.set(chave, { bytes, meta: this.metaDa(chave, bytes, contentType) })
  }

  /** Superfície do StorageService consumida pelo PackService. */
  readonly storage = {
    put: async (
      chave: string,
      fonte: Readable,
      opcoes?: { contentType?: string; byteSizeDeclarado?: number },
    ): Promise<MetaObjeto> => {
      if (this.objetos.has(chave)) throw new ObjetoExistenteError(chave)
      const pedacos: Buffer[] = []
      for await (const pedaco of fonte) {
        pedacos.push(Buffer.isBuffer(pedaco) ? pedaco : Buffer.from(pedaco as Uint8Array))
      }
      const bytes = Buffer.concat(pedacos)
      const meta = this.metaDa(chave, bytes, opcoes?.contentType ?? "application/octet-stream")
      this.objetos.set(chave, { bytes, meta })
      this.puts += 1
      return meta
    },
  }

  async baixar(chave: string): Promise<{ meta: MetaObjeto; stream: Readable }> {
    const objeto = this.objetos.get(chave)
    if (!objeto) throw new ObjetoNaoEncontradoError(chave)
    this.baixos.push(chave)
    return { meta: objeto.meta, stream: Readable.from([objeto.bytes]) }
  }

  async estatisticas(chave: string): Promise<MetaObjeto | null> {
    return this.objetos.get(chave)?.meta ?? null
  }

  async listar(prefixo: string): Promise<MetaObjeto[]> {
    return [...this.objetos.values()]
      .filter((o) => o.meta.chave.startsWith(prefixo))
      .map((o) => o.meta)
      .sort((a, b) => a.chave.localeCompare(b.chave))
  }

  urlDeAcesso(chave: string): string {
    return `/api/storage/objeto?chave=${encodeURIComponent(chave)}`
  }
}

// ============================================================================
// App + tokens (tríade de guards real, como em agenda.spec.ts)
// ============================================================================

const SECRET = "se…e-spec"
const ADMIN_ID = 1
const OPERADOR_ID = 2
const PROJETO_A = 10
const PROJETO_B = 99

const bancos = new Map<number, Banco>()
const resolvedor: ResolvedorDeRepositorioAgenda = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioAgendaMySql(criarPoolFake(banco))
  },
}

const authFake = {
  async resolveScope(usuarioId: number, projetoId: number) {
    if (usuarioId === ADMIN_ID) {
      return {
        usuario: {
          id: ADMIN_ID,
          nome: "Alexandre Produtor",
          username: "alex",
          email: "alex@global",
          telefone: null,
          cpf: null,
        },
        projeto: { id: projetoId, nome: `p${String(projetoId)}`, slug: `p${String(projetoId)}`, perfil: "admin" as const },
      }
    }
    if (usuarioId === OPERADOR_ID && projetoId === PROJETO_A) {
      return {
        usuario: { id: OPERADOR_ID, nome: "Opér", username: "operador", email: null, telefone: null, cpf: null },
        projeto: { id: projetoId, nome: "a", slug: "a", perfil: "operador" as const },
      }
    }
    return undefined
  },
}

const storage = new StorageFake()

let app: INestApplication
let tokenAdminA = ""
let tokenAdminB = ""
let tokenOperadorA = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

function chamarPack(publicacaoId: number | string, tk = tokenAdminA) {
  return request(app.getHttpServer())
    .post(`/api/agenda/manualpack/${String(publicacaoId)}`)
    .set("Authorization", `Bearer ${tk}`)
}
function chamarDownload(publicacaoId: number, tk: string | null = tokenAdminA) {
  const req = request(app.getHttpServer()).get(
    `/api/agenda/manualpack/${String(publicacaoId)}/download`,
  )
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  // Corpo binário: parser explícito (supertest não bufferiza application/zip).
  return req.buffer(true).parse((res, cb) => {
    const pedacos: Buffer[] = []
    res.on("data", (c: Buffer) => pedacos.push(c))
    res.on("end", () => cb(null, Buffer.concat(pedacos)))
  })
}

// ============================================================================
// Leitor ZIP independente (Info-ZIP `unzip` do container)
// ============================================================================

let dirTmp = ""
let contArquivo = 0

async function arquivoZip(bytes: Buffer): Promise<string> {
  contArquivo += 1
  const caminho = join(dirTmp, `pack-lido-${String(contArquivo)}.zip`)
  await writeFile(caminho, bytes)
  return caminho
}

async function unzipLista(arquivo: string): Promise<string[]> {
  // `unzip -Z1` (zipinfo) é opção exclusiva do Info-ZIP: o container do gate
  // tem BusyBox unzip (`usage: [-lnojpqK]`) e sai com exit code 1 em qualquer
  // pack — falha determinística, não corrida (bloqueio macro-7/1843, 2026-12-05).
  // `unzip -l` imprime a tabela "Length Date Time Name" na MESMA ordem do
  // diretório central (= ordem de gravação) nas duas implementações; ficamos
  // com as linhas de 4 colunas e descartamos cabeçalho, separadores e resumo
  // (o resumo tem só 3 tokens). Nomes de entrada do pack são controlados
  // (`nomeArquivoSeguro`), sem espaços.
  const { stdout } = await execArquivo("unzip", ["-l", arquivo])
  const nomes: string[] = []
  for (const linha of stdout.split("\n")) {
    const m = /^\s*\d+\s+\S+\s+\S+\s+(\S+)\s*$/.exec(linha)
    if (m?.[1]) nomes.push(m[1])
  }
  return nomes
}

async function unzipConteudo(arquivo: string, nome: string): Promise<Buffer> {
  const { stdout } = await execArquivo("unzip", ["-p", arquivo, nome], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  } as { encoding: "buffer" })
  return stdout as unknown as Buffer
}

async function unzipConfere(arquivo: string): Promise<void> {
  // `-t` valida CRC-32 de TODAS as entradas — falha com exit code ≠ 0.
  await execArquivo("unzip", ["-t", arquivo])
}

// ============================================================================
// Sementeira dos cenários
// ============================================================================

function pecaPadrao(
  id: number,
  briefId: number,
  rev: number,
  status: string,
  overrides: Partial<PecaRow> = {},
): PecaRow {
  return {
    id,
    brief_id: briefId,
    rev,
    status,
    artefinal_url: `peca/${String(id)}/rev/${String(rev)}/video-final.mp4`,
    thumbnail_url: `peca/${String(id)}/rev/${String(rev)}/thumb-video.jpg`,
    metadados: {
      titulo: TITULO,
      descricao: DESCRICAO,
      tags: TAGS,
      utm: { shortlink: UTM_METADADOS, utm_source: "youtube", utm_campaign: "dezembro" },
    },
    peca_origem_id: null,
    ...overrides,
  }
}

function pubPadrao(id: number, pecaId: number, overrides: Partial<PublicacaoRow> = {}): PublicacaoRow {
  return {
    id,
    peca_id: pecaId,
    canal_id: 5,
    status: "agendada",
    shortlink: SHORTLINK_PUB,
    short_code: `Xy7Kq`,
    ...overrides,
  }
}

/**
 * Cenários (fixados por id — estáveis entre testes):
 *  - pub 101 → peça 11 (brief 7, rev 2 AGENDADA; rev 1 cancelada na linhagem;
 *    artefatos gravados nas chaves canônicas) — caminho feliz;
 *  - pub 102 → peça 12 (brief 8, rev 1; artefinal/thumbnail NULL na peça —
 *    resolver por varredura do prefixo); vídeo com bytes distintos;
 *  - pub 103 → peça 13 (brief 9, rev 1 agendada SEM artefatos no storage);
 *  - pub 104 → peça 14 (brief 10, rev 2 agendada) com peça 15 (rev 3
 *    APROVADA) na mesma linhagem — rev corrente ≠ rev da publicação;
 *  - pub 106 → peça 16 (brief 12, rev 1 ainda `pronta`);
 *  - pub 107 → peça 17 (brief 13, rev 1 agendada) com shortlink NULL —
 *    post.md cai no metadados.utm.shortlink.
 */
function semear(banco: Banco): void {
  banco.pecas.push(
    pecaPadrao(10, 7, 1, "cancelado"),
    pecaPadrao(11, 7, 2, "agendada"),
    pecaPadrao(12, 8, 1, "agendada", { artefinal_url: null, thumbnail_url: null }),
    pecaPadrao(13, 9, 1, "agendada", { artefinal_url: null, thumbnail_url: null }),
    pecaPadrao(14, 10, 2, "agendada"),
    pecaPadrao(15, 10, 3, "aprovada"),
    pecaPadrao(16, 12, 1, "pronta"),
    pecaPadrao(17, 13, 1, "agendada"),
  )
  banco.publicacoes.push(
    pubPadrao(101, 11),
    pubPadrao(102, 12, { short_code: "Kq9Zt" }),
    pubPadrao(103, 13),
    pubPadrao(104, 14),
    pubPadrao(106, 16),
    pubPadrao(107, 17, { shortlink: null, short_code: "Mn3Vb" }),
  )
}

/** Artefatos no storage (chaves canônicas de trabalho da peça). */
function semearArtefatos(): void {
  storage.semear("peca/11/rev/2/video-final.mp4", VIDEO_BYTES, "video/mp4")
  storage.semear("peca/11/rev/2/thumb-video.jpg", THUMB_BYTES, "image/jpeg")
  storage.semear("peca/12/rev/1/video.mp4", VIDEO_B_BYTES, "video/mp4")
  storage.semear("peca/12/rev/1/thumb.png", THUMB_BYTES, "image/png")
  // peça 13: nenhum arquivo — artefato_ausente.
  storage.semear("peca/14/rev/2/video-final.mp4", VIDEO_BYTES, "video/mp4")
  storage.semear("peca/14/rev/2/thumb-video.jpg", THUMB_BYTES, "image/jpeg")
  storage.semear("peca/15/rev/3/video-final.mp4", VIDEO_BYTES, "video/mp4")
  storage.semear("peca/15/rev/3/thumb-video.jpg", THUMB_BYTES, "image/jpeg")
  storage.semear("peca/16/rev/1/video-final.mp4", VIDEO_BYTES, "video/mp4")
  storage.semear("peca/16/rev/1/thumb-video.jpg", THUMB_BYTES, "image/jpeg")
  storage.semear("peca/17/rev/1/video-final.mp4", VIDEO_BYTES, "video/mp4")
  storage.semear("peca/17/rev/1/thumb-video.jpg", THUMB_BYTES, "image/jpeg")
}

beforeAll(async () => {
  // tmpdir do SO (como todo o resto da suíte): o diretório de trabalho do
  // repositório é alvo de operações git/worktree concorrentes — zip temporário
  // ali pode sumir no meio do `unzip` (falha intermitente do gate, 2026-12-05).
  dirTmp = await mkdtemp(join(tmpdir(), "manualpack-"))
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AgendaController],
    providers: [
      Reflector,
      MaquinaFluxoService,
      AgendaService,
      // Subtarefa 4: DI de AgendaService exige FluxoService; as rotas deste
      // spec não o exercem — no-op para resolver a árvore.
      { provide: FluxoService, useValue: {} },
      PackService,
      { provide: AGENDA_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: AUTH_REPOSITORY, useValue: authFake },
      { provide: StorageService, useValue: storage as unknown as StorageService },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  tokenAdminA = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenAdminB = await token(ADMIN_ID, PROJETO_B, "admin")
  tokenOperadorA = await token(OPERADOR_ID, PROJETO_A, "operador")
})

afterAll(async () => {
  await app?.close()
  await rm(dirTmp, { recursive: true, force: true })
})

beforeEach(() => {
  const banco = novoBanco()
  semear(banco)
  bancos.set(PROJETO_A, banco)
  bancos.set(PROJETO_B, novoBanco())
  storage.objetos.clear()
  storage.puts = 0
  storage.baixos = []
  // Cada teste começa do zero: packs de testes anteriores NÃO sobrevivem.
  semearArtefatos()
})

// ============================================================================
// POST /api/agenda/manualpack/:publicacaoId — caminho feliz
// ============================================================================

describe("POST /api/agenda/manualpack (geração)", () => {
  it("gera pack da rev aprovada: chave canônica, 3 entradas, artefatos íntegros (unzip -t)", async () => {
    const res = await chamarPack(101)
    expect(res.status).toBe(201)
    expect(res.body.chave).toBe("manualpack/11/rev/2/pack.zip")
    expect(res.body.novo).toBe(true)
    expect(res.body.pecaId).toBe(11)
    expect(res.body.rev).toBe(2)
    expect(res.body.downloadUrl).toBe("/api/agenda/manualpack/101/download")

    const gravado = storage.objetos.get("manualpack/11/rev/2/pack.zip")
    expect(gravado).toBeDefined()
    const arquivo = await arquivoZip(gravado!.bytes)
    await unzipConfere(arquivo) // CRC-32 de todas as entradas via Info-ZIP

    // Ordem de listagem = ordem de gravação no arquivo (ZIP não reordena).
    expect(await unzipLista(arquivo)).toEqual([
      "video-final.mp4",
      "thumb-video.jpg",
      "post.md",
    ])
    expect((await unzipConteudo(arquivo, "video-final.mp4")).equals(VIDEO_BYTES)).toBe(true)
    expect((await unzipConteudo(arquivo, "thumb-video.jpg")).equals(THUMB_BYTES)).toBe(true)
  })

  it("post.md bate 1:1 com os metadados da aprovada (assert literal do template)", async () => {
    const res = await chamarPack(101)
    expect(res.status).toBe(201)

    // Assert INDEPENDENTE da implementação: o contrato do template é literal.
    const esperado = [
      `# ${TITULO}`,
      "",
      DESCRICAO,
      "",
      `Tags: ${TAGS.join(", ")}`,
      "",
      `Link UTM: ${SHORTLINK_PUB}`,
      "",
    ].join("\n")

    const gravado = storage.objetos.get("manualpack/11/rev/2/pack.zip")!
    const arquivo = await arquivoZip(gravado.bytes)
    const postMd = (await unzipConteudo(arquivo, "post.md")).toString("utf8")
    expect(postMd).toBe(esperado)
    expect(res.body.postMd).toBe(esperado)
    // 1:1 campo a campo, inclusive contra a função pura (mesma fonte).
    expect(postMd).toBe(
      gerarPostMd({ titulo: TITULO, descricao: DESCRICAO, tags: TAGS, linkUtm: SHORTLINK_PUB }),
    )
    expect(postMd).toContain(TITULO)
    expect(postMd).toContain(DESCRICAO)
    expect(postMd).toContain("atendentevirtual, vendas, automacao")
    expect(postMd).toContain(SHORTLINK_PUB)
    expect(postMd).not.toContain(UTM_METADADOS) // shortlink da publicação tem precedência
  })

  it("sem shortlink na publicação: link UTM cai em metadados.utm.shortlink", async () => {
    const res = await chamarPack(107)
    expect(res.status).toBe(201)
    const gravado = storage.objetos.get("manualpack/17/rev/1/pack.zip")!
    const arquivo = await arquivoZip(gravado.bytes)
    const postMd = (await unzipConteudo(arquivo, "post.md")).toString("utf8")
    expect(postMd).toContain(`Link UTM: ${UTM_METADADOS}`)
    expect(res.body.conteudo.linkUtm).toBe(UTM_METADADOS)
  })

  it("artefinal/thumbnail NULL na peça: resolve por varredura de peca/{id}/rev/{N}/", async () => {
    const res = await chamarPack(102)
    expect(res.status).toBe(201)
    expect(res.body.artefatos).toEqual({
      artefatoChave: "peca/12/rev/1/video.mp4",
      thumbnailChave: "peca/12/rev/1/thumb.png",
    })
    const gravado = storage.objetos.get("manualpack/12/rev/1/pack.zip")!
    const arquivo = await arquivoZip(gravado.bytes)
    await unzipConfere(arquivo)
    expect((await unzipConteudo(arquivo, "video.mp4")).equals(VIDEO_B_BYTES)).toBe(true)
    expect((await unzipConteudo(arquivo, "thumb.png")).equals(THUMB_BYTES)).toBe(true)
  })

  it("sem artefatos no storage → 409 artefato_ausente com o que faltou; nada gravado", async () => {
    const res = await chamarPack(103)
    expect(res.status).toBe(409)
    expect(res.body.details.codigo).toBe("artefato_ausente")
    expect(res.body.message).toContain("artefato final")
    expect(res.body.message).toContain("thumbnail")
    expect(storage.puts).toBe(0)
  })

  it("id de publicação inválido → 400; inexistente → 404; tenancy: token B não vê pub de A", async () => {
    expect((await chamarPack(0)).status).toBe(400)
    expect((await chamarPack("abc")).status).toBe(400)
    expect((await chamarPack(999)).status).toBe(404)
    expect((await chamarPack(101, tokenAdminB)).status).toBe(404)
    expect(storage.puts).toBe(0)
  })
})

// ============================================================================
// Barreira de rev — "publicar rev diferente da aprovada é bloqueado"
// ============================================================================

describe("POST /api/agenda/manualpack (rev aprovada da linhagem)", () => {
  it("rev da publicação ≠ rev corrente aprovada (ambas em estado aprovado) → 409 com motivo", async () => {
    // brief 10: peça 14 rev 2 (agendada, apontada pela pub) e peça 15 rev 3
    // (aprovada) — a CORRENTE é a 3; embalar a 2 está bloqueado.
    const res = await chamarPack(104)
    expect(res.status).toBe(409)
    expect(res.body.details.codigo).toBe("rev_diferente_aprovada")
    expect(res.body.message).toContain("rev 2")
    expect(res.body.message).toContain("rev aprovada corrente do brief 10 é 3")
    expect(storage.puts).toBe(0)
    expect([...storage.objetos.keys()].filter((k) => k.startsWith("manualpack/"))).toHaveLength(0)
  })

  it("peça fora do conjunto aprovado (pronta) → 409 rev_diferente_aprovada", async () => {
    const res = await chamarPack(106)
    expect(res.status).toBe(409)
    expect(res.body.details.codigo).toBe("rev_diferente_aprovada")
    expect(res.body.message).toContain('está em "pronta"')
    expect(storage.puts).toBe(0)
  })
})

// ============================================================================
// Imutabilidade — pack da rev_N nunca sobrescreve rev_M / geração anterior
// ============================================================================

describe("POST /api/agenda/manualpack (imutabilidade das chaves)", () => {
  it("re-POST sem mudança revalida a MESMA chave (put idempotente por etag+size)", async () => {
    const primeiro = await chamarPack(101)
    expect(primeiro.status).toBe(201)
    expect(primeiro.body.novo).toBe(true)
    const bytesAntes = Buffer.from(storage.objetos.get("manualpack/11/rev/2/pack.zip")!.bytes)
    expect(storage.puts).toBe(1)

    const segundo = await chamarPack(101)
    expect(segundo.status).toBe(201)
    expect(segundo.body.chave).toBe("manualpack/11/rev/2/pack.zip")
    expect(segundo.body.novo).toBe(false)
    expect(storage.puts).toBe(1) // nenhum put novo — pack idêntico foi reaproveitado
    expect(storage.objetos.get("manualpack/11/rev/2/pack.zip")!.bytes.equals(bytesAntes)).toBe(true)
  })

  it("conteúdo diferente da MESMA rev → pack-2.zip; bytes do pack.zip intactos", async () => {
    const primeiro = await chamarPack(101)
    expect(primeiro.body.chave).toBe("manualpack/11/rev/2/pack.zip")
    const zipAntigo = Buffer.from(storage.objetos.get("manualpack/11/rev/2/pack.zip")!.bytes)

    // Correção de metadados (recusa → rev+1 NÃO ocorreu aqui: mesma rev com
    // post.md novo — exatamente o caso que exige sufixo, não sobrescrita).
    const banco = bancos.get(PROJETO_A)!
    banco.pecas.find((p) => p.id === 11)!.metadados = {
      titulo: "TÍTULO CORRIGIDO depois da recusa",
      descricao: DESCRICAO,
      tags: TAGS,
      utm: { shortlink: UTM_METADADOS },
    }

    const segundo = await chamarPack(101)
    expect(segundo.status).toBe(201)
    expect(segundo.body.chave).toBe("manualpack/11/rev/2/pack-2.zip")
    expect(segundo.body.novo).toBe(true)
    expect(storage.puts).toBe(2)

    // O pack antigo permanece EXATAMENTE como estava — nunca sobrescrito.
    expect(storage.objetos.get("manualpack/11/rev/2/pack.zip")!.bytes.equals(zipAntigo)).toBe(true)
    const arquivoAntigo = await arquivoZip(storage.objetos.get("manualpack/11/rev/2/pack.zip")!.bytes)
    const postAntigo = (await unzipConteudo(arquivoAntigo, "post.md")).toString("utf8")
    expect(postAntigo).toContain(TITULO)
    expect(postAntigo).not.toContain("TÍTULO CORRIGIDO")

    const arquivoNovo = await arquivoZip(storage.objetos.get("manualpack/11/rev/2/pack-2.zip")!.bytes)
    await unzipConfere(arquivoNovo)
    const postNovo = (await unzipConteudo(arquivoNovo, "post.md")).toString("utf8")
    expect(postNovo).toContain("TÍTULO CORRIGIDO depois da recusa")
  })

  it("revs diferentes nunca colidem: cada rev tem seu próprio prefixo de chave", async () => {
    // brief 11: rev 1 publicada (pack já existente) e rev 2 aprovada agora.
    const banco = bancos.get(PROJETO_A)!
    banco.pecas.push(
      pecaPadrao(20, 11, 1, "publicada"),
      pecaPadrao(21, 11, 2, "aprovada"),
    )
    banco.publicacoes.push(pubPadrao(110, 20), pubPadrao(111, 21))
    storage.semear("peca/20/rev/1/video-final.mp4", VIDEO_BYTES, "video/mp4")
    storage.semear("peca/20/rev/1/thumb-video.jpg", THUMB_BYTES, "image/jpeg")
    storage.semear("peca/21/rev/2/video-final.mp4", VIDEO_B_BYTES, "video/mp4")
    storage.semear("peca/21/rev/2/thumb-video.jpg", THUMB_BYTES, "image/jpeg")
    // pack antigo da rev 1 já gravado (simula geração passada):
    storage.semear("manualpack/20/rev/1/pack.zip", Buffer.from("PACOTE-ANTIGO-DA-REV1"), "application/zip")

    // rev 1 é a corrente? NÃO — rev 2 (aprovada) é a corrente da linhagem;
    // pub 110 aponta para rev 1 → bloqueada. pub 111 → rev 2 → liberada.
    const bloqueada = await chamarPack(110)
    expect(bloqueada.status).toBe(409)
    expect(bloqueada.body.details.codigo).toBe("rev_diferente_aprovada")

    const nova = await chamarPack(111)
    expect(nova.status).toBe(201)
    expect(nova.body.chave).toBe("manualpack/21/rev/2/pack.zip")
    // pack da rev 1 intocado
    expect(storage.objetos.get("manualpack/20/rev/1/pack.zip")!.bytes.toString()).toBe(
      "PACOTE-ANTIGO-DA-REV1",
    )
  })
})

// ============================================================================
// GET download — auth, 404, exatidão do pack
// ============================================================================

describe("GET /api/agenda/manualpack/:publicacaoId/download", () => {
  it("exige autenticação e papel admin (401 sem token, 403 operador)", async () => {
    const semToken = await chamarDownload(101, null)
    expect(semToken.status).toBe(401)
    expect((await chamarDownload(101, tokenOperadorA)).status).toBe(403)
  })

  it("publicação inexistente → 404; pack nunca gerado → 404 (sem regerar)", async () => {
    expect((await chamarDownload(999)).status).toBe(404)
    const nuncaGerado = await chamarDownload(101)
    expect(nuncaGerado.status).toBe(404)
    // parser binário do helper: corpo JSON lido como texto cru
    expect(String(nuncaGerado.body)).toContain("ManualPack")
    expect(storage.puts).toBe(0) // download NÃO gera pack
  })

  it("serve exatamente o pack gravado (bytes idênticos, headers de zip)", async () => {
    const gerado = await chamarPack(101)
    expect(gerado.status).toBe(201)
    const gravado = storage.objetos.get("manualpack/11/rev/2/pack.zip")!

    const res = await chamarDownload(101)
    expect(res.status).toBe(200)
    expect(res.headers["content-type"]).toContain("application/zip")
    expect(res.headers["content-disposition"]).toContain("manualpack-Xy7Kq-rev2.zip")
    expect(res.headers["content-length"]).toBe(String(gravado.meta.byteSize))
    expect(Buffer.from(res.body).equals(gravado.bytes)).toBe(true)

    // O corpo baixado é parseável pelo leitor independente e tem post.md certo.
    const arquivo = await arquivoZip(Buffer.from(res.body))
    await unzipConfere(arquivo)
    const postMd = (await unzipConteudo(arquivo, "post.md")).toString("utf8")
    expect(postMd).toContain(SHORTLINK_PUB)
  })

  it("serve o pack MAIS RECENTE da rev (após regeneração com sufixo)", async () => {
    await chamarPack(101)
    const banco = bancos.get(PROJETO_A)!
    banco.pecas.find((p) => p.id === 11)!.metadados = {
      ...banco.pecas.find((p) => p.id === 11)!.metadados!,
      titulo: "Outro título, novo pack",
    }
    const segundo = await chamarPack(101)
    expect(segundo.body.chave).toBe("manualpack/11/rev/2/pack-2.zip")

    const res = await chamarDownload(101)
    expect(res.status).toBe(200)
    const esperado = storage.objetos.get("manualpack/11/rev/2/pack-2.zip")!.bytes
    expect(Buffer.from(res.body).equals(esperado)).toBe(true)
  })

  it("cada publicação serve o SEU pack (duas peças ≠ mesmo zip)", async () => {
    const a = await chamarPack(101)
    const b = await chamarPack(102)
    expect(a.body.chave).toBe("manualpack/11/rev/2/pack.zip")
    expect(b.body.chave).toBe("manualpack/12/rev/1/pack.zip")

    const resA = await chamarDownload(101)
    const resB = await chamarDownload(102)
    const zipA = storage.objetos.get("manualpack/11/rev/2/pack.zip")!.bytes
    const zipB = storage.objetos.get("manualpack/12/rev/1/pack.zip")!.bytes
    expect(Buffer.from(resA.body).equals(zipA)).toBe(true)
    expect(Buffer.from(resB.body).equals(zipB)).toBe(true)
    expect(Buffer.from(resA.body).equals(zipB)).toBe(false)
  })

  it("tenancy: pack de peça do PROJETO_A é invisível para token do PROJETO_B", async () => {
    await chamarPack(101)
    expect((await chamarDownload(101, tokenAdminB)).status).toBe(404)
  })
})

// ============================================================================
// Writer ZIP próprio — determinismo e modos (unidade)
// ============================================================================

describe("criarZip (writer node:zlib sem dependência nova)", () => {
  it("bytes determinísticos: mesmas entradas → MESMO arquivo (timestamp fixo)", () => {
    const entradas = [
      { nome: "a.txt", dados: Buffer.from("conteúdo repetido ".repeat(50), "utf8") },
      { nome: "post.md", dados: Buffer.from("# t\n", "utf8") },
    ]
    const um = criarZip(entradas)
    const dois = criarZip(entradas)
    expect(um.bytes.equals(dois.bytes)).toBe(true)
    expect(um.entradas[0]!.methodo).toBe(8) // compressível → deflate venceu
    expect(um.entradas[1]!.bytes).toBe(Buffer.from("# t\n", "utf8").length)
  })

  it("incompressível/tiny cai em store; extração independente confere CRC e conteúdo", async () => {
    const aleatorio = Buffer.alloc(2048)
    for (let i = 0; i < aleatorio.length; i++) aleatorio[i] = (i * 137 + (i >> 3)) & 0xff
    const { bytes } = criarZip([
      { nome: "bin.dat", dados: aleatorio },
      { nome: "vazio.txt", dados: Buffer.alloc(0) },
    ])
    const arquivo = await arquivoZip(bytes)
    await unzipConfere(arquivo)
    expect((await unzipConteudo(arquivo, "bin.dat")).equals(aleatorio)).toBe(true)
    expect((await unzipConteudo(arquivo, "vazio.txt")).length).toBe(0)
  })

  it("recusa entradas duplicadas/vazias (nomes devem ser únicos no pack)", () => {
    expect(() => criarZip([])).toThrow(/entradas inválido/)
    expect(() =>
      criarZip([
        { nome: "x", dados: Buffer.from("1") },
        { nome: "x", dados: Buffer.from("2") },
      ]),
    ).toThrow(/duplicado/)
    expect(() => criarZip([{ nome: "", dados: Buffer.from("1") }])).toThrow(/vazio/)
  })
})
