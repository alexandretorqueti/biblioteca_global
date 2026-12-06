// @vitest-environment node
/**
 * Subtarefa 2 (macro #11, "Analytics") — GET /api/analytics/export.csv:
 * CSV UTF-8 com BOM e separador `;` compatível com `calculadora-funil.html`
 * (FR-07.2/REQ-F-031).
 *
 * Estratégia (mesma família de `analytics.spec.ts`): o
 * `RepositorioAnalyticsMySql` VERDADEIRO roda sobre pool mysql2 fake — a
 * projeção `publicada_em` vem do MESMO semanticamente da subconsulta de
 * `audit_log` (`publicacao_marcada_publicada`) que o repositório emite. As
 * asserções parseiam o CSV exportado de verdade (parser RFC próprio,
 * sensível a BOM/aspas/`;`) e provam:
 *  - (a) header FIXO exatamente conforme o contrato da subtarefa, BOM EF BB
 *    BF em bytes, separador `;`, CRLF por linha;
 *  - (b) agrupamento `semana_iso` → contatos/semana reproduz o resumo de
 *    `/analytics/resumo` sem NENHUM ajuste de formato (baldes batem com
 *    valores ISO-8601 hardcoded; total dos baldes + linhas sem data =
 *    `contatos` do resumo);
 *  - (c) mapeamento 1:1 para a calculadora-funil (`contatos` por
 *    `semana_iso` vira `contatosSemana`; custo NÃO entra — é do orçamento);
 *  - peça com múltiplas revs/publicações → UMA linha por publicação, sem
 *    duplicar contatos no total semanal (MAX entre fontes já resolvido na
 *    coluna canônica);
 *  - linhas SEM data de publicação ignoradas no agrupamento semanal
 *    (presentes no CSV, baldes vazios, contatos fora das semanas);
 *  - sem valores decimais nas colunas de contagem; escaping de `;`/`"` no
 *    tema (planilha pt-BR não quebra em coluna única nem desloca colunas);
 *  - `cancelada` fora do corpus (mesmo do resumo); guards 401/403 e
 *    tenancy pelo token; projeto vazio → CSV só com header.
 */
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import type { Pool as MySqlPool } from "mysql2/promise"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import {
  ACAO_PUBLICACAO_MARCADA_PUBLICADA,
  ENTIDADE_PUBLICACOES,
} from "../../agenda/agenda.repositorio"
import { AnalyticsController } from "../analytics.controller"
import {
  ANALYTICS_REPOSITORIO_RESOLVEDOR,
  RepositorioAnalyticsMySql,
  type ResolvedorDeRepositorioAnalytics,
} from "../analytics.repositorio"
import { AnalyticsService, montarCsvAnalytics } from "../analytics.service"

// ============================================================================
// Parser CSV do CONTRATO (independente da implementação —RFC 4180 com `;`)
// ============================================================================

/** Separa BOM, trata aspas dupras escapadas, `;` dentro de célula, CRLF. */
function parseCsv(texto: string): string[][] {
  const src = texto.charCodeAt(0) === 0xfeff ? texto.slice(1) : texto
  const linhas: string[][] = []
  let campo = ""
  let atual: string[] = []
  let dentroDeAspas = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (dentroDeAspas) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          campo += '"'
          i += 1
          continue
        }
        dentroDeAspas = false
        continue
      }
      campo += ch
      continue
    }
    if (ch === '"') {
      dentroDeAspas = true
      continue
    }
    if (ch === ";") {
      atual.push(campo)
      campo = ""
      continue
    }
    if (ch === "\r") continue
    if (ch === "\n") {
      atual.push(campo)
      linhas.push(atual)
      atual = []
      campo = ""
      continue
    }
    campo += ch
  }
  if (campo !== "" || atual.length > 0) {
    atual.push(campo)
    linhas.push(atual)
  }
  return linhas
}

/** Header esperado HARDCODED — o teste pin o contrato, não a implementação. */
const HEADER_CONTRATO = [
  "semana_iso",
  "data_publicacao",
  "peca_id",
  "rev",
  "tema",
  "formato",
  "canal",
  "url_publicada",
  "shortlink",
  "short_code",
  "views",
  "curtidas",
  "comentarios",
  "cliques",
  "contatos",
]

// ============================================================================
// Banco fake (lista + audit_log; mesma semântica da subconsulta do repo)
// ============================================================================

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  status: string
  url_publicada: string | null
  shortlink: string | null
  short_code: string | null
  cliques: number
  contatos: number | null
  metrics: Record<string, unknown> | null
}

interface AuditRow {
  entidade: string
  acao: string
  entidade_id: number
  em: Date | string
}

interface Banco {
  publicacoes: PublicacaoRow[]
  audit_log: AuditRow[]
  pecas: { id: number; brief_id: number; rev: number; status: string; formato: string }[]
  briefs: {
    id: number
    tema: string
    formato: string
    objetivo: string
    campanha_id: number | null
  }[]
  campanhas: { id: number; nome: string; utm_campaign: string }[]
  canais: { id: number; tipo: string; nome: string }[]
}

function novoBanco(): Banco {
  return {
    publicacoes: [],
    audit_log: [],
    pecas: [],
    briefs: [],
    campanhas: [],
    canais: [],
  }
}

/** Emula o SELECT canônico: JOINs + `publicada_em` = MIN(em) do audit. */
function linhasAtivas(banco: Banco): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const pub of banco.publicacoes) {
    if (pub.status === "cancelada") continue
    const peca = banco.pecas.find((x) => x.id === pub.peca_id)
    if (!peca) continue
    const brief = banco.briefs.find((x) => x.id === peca.brief_id)
    if (!brief) continue
    const canal = banco.canais.find((x) => x.id === pub.canal_id)
    if (!canal) continue
    const camp =
      brief.campanha_id == null
        ? undefined
        : banco.campanhas.find((x) => x.id === brief.campanha_id)
    const ems = banco.audit_log
      .filter(
        (a) =>
          a.entidade === "publicacoes" &&
          a.acao === "publicacao_marcada_publicada" &&
          a.entidade_id === pub.id,
      )
      .map((a) => (a.em instanceof Date ? a.em.getTime() : Date.parse(a.em)))
      .filter((t) => !Number.isNaN(t))
    const publicadaEm = ems.length > 0 ? new Date(Math.min(...ems)) : null
    out.push({
      publicacao_id: pub.id,
      peca_id: pub.peca_id,
      publicacao_status: pub.status,
      url_publicada: pub.url_publicada,
      shortlink: pub.shortlink,
      short_code: pub.short_code,
      publicada_em: publicadaEm,
      cliques: pub.cliques,
      contatos: pub.contatos,
      metrics: pub.metrics,
      peca_rev: peca.rev,
      peca_status: peca.status,
      peca_formato: peca.formato,
      brief_id: brief.id,
      tema: brief.tema,
      formato: brief.formato,
      objetivo: brief.objetivo,
      campanha_id: camp?.id ?? null,
      campanha_nome: camp?.nome ?? null,
      utm_campaign: camp?.utm_campaign ?? null,
      canal_id: canal.id,
      canal_nome: canal.nome,
      canal_tipo: canal.tipo,
    })
  }
  return out.sort((a, b) => Number(a.publicacao_id) - Number(b.publicacao_id))
}

function criarPoolFake(banco: Banco): MySqlPool {
  const pool = {
    async execute(sql: string) {
      if (/\bFROM publicacoes pub\b/i.test(sql)) {
        return [linhasAtivas(banco), []]
      }
      throw new Error(`SQL não suportado no pool fake: ${sql}`)
    },
  }
  return pool as unknown as MySqlPool
}

// ============================================================================
// Harness HTTP (guards reais + JWT real + resolvedor por projeto)
// ============================================================================

const SECRET = "***"
const ADMIN_ID = 1
const OPERADOR_ID = 2
const PROJETO_A = 10
const PROJETO_B = 99

const AGORA = new Date(Date.UTC(2026, 11, 5, 15, 0, 0))

const bancos = new Map<number, Banco>()
const resolvedor: ResolvedorDeRepositorioAnalytics = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioAnalyticsMySql(criarPoolFake(banco))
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
        projeto: {
          id: projetoId,
          nome: `p${String(projetoId)}`,
          slug: `p${String(projetoId)}`,
          perfil: "admin" as const,
        },
      }
    }
    if (OPERADOR_ID === usuarioId && projetoId === PROJETO_A) {
      return {
        usuario: {
          id: OPERADOR_ID,
          nome: "Opér",
          username: "operador",
          email: null,
          telefone: null,
          cpf: null,
        },
        projeto: { id: projetoId, nome: "a", slug: "a", perfil: "operador" as const },
      }
    }
    return undefined
  },
}

let app: INestApplication
let tokenAdminA = ""
let tokenAdminB = ""
let tokenOperadorA = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

/** Baixa o export como Buffer (prova BOM em BYTES, não só em texto). */
async function baixarExport(tk: string): Promise<{ res: request.Response; buf: Buffer }> {
  const res = await request(app.getHttpServer())
    .get("/api/analytics/export.csv")
    .set("Authorization", `Bearer ${tk}`)
    .buffer(true)
    .parse((r, cb) => {
      const chunks: Buffer[] = []
      r.on("data", (c: Buffer) => chunks.push(Buffer.from(c)))
      r.on("end", () => cb(null, Buffer.concat(chunks)))
    })
  return { res, buf: res.body as Buffer }
}

// ============================================================================
// Semeadura
// ============================================================================

/**
 * PROJETO_A:
 *  - peça 1 (rev 2, brief 7 "Erros do WhatsApp"×short) com DUAS publicações
 *    publicadas na MESMA semana ISO (101: contatos canônicos 6 com fontes
 *    manual=6+youtube=6 → MAX, nunca 12; 102: contatos 1) → W49 = 7 sem
 *    duplicar;
 *  - peça 3 (rev 3 — linhagem derivada, mesmo brief) com publicação 107
 *    publicada em 2027-01-01 (sexta) → semana ISO `2026-W53` (fronteira de
 *    ano: prova o formato AAAA-WSS que a calculadora consome);
 *  - peça 2 (brief 8 "Preços; Vendas & \"Marketing\""×video_60s) com
 *    publicação 103 `manual_pendente` SEM audit → linha SEM data no CSV,
 *    contatos 2 fora das semanas; views fracionárias (1200.75) → 1200;
 *  - peça 5 com publicação 108 `publicada` SEM audit (legado importado) →
 *    também sem data, contatos 3;
 *  - peça 4 com publicação 104 CANCELADA → fora do CSV (mesmo corpus do
 *    resumo).
 */
function semearExport(): Banco {
  const banco = novoBanco()
  banco.briefs.push(
    { id: 7, tema: "Erros do WhatsApp", formato: "short", objetivo: "educar", campanha_id: 3 },
    {
      id: 8,
      tema: 'Preços; Vendas & "Marketing"',
      formato: "video_60s",
      objetivo: "vender",
      campanha_id: null,
    },
  )
  banco.campanhas.push({ id: 3, nome: "Dezembro", utm_campaign: "dezembro" })
  banco.canais.push(
    { id: 5, tipo: "youtube", nome: "Canal da Biblioteca" },
    { id: 6, tipo: "instagram", nome: "Instagram Global" },
  )
  banco.pecas.push(
    { id: 1, brief_id: 7, rev: 2, status: "publicada", formato: "short" },
    { id: 2, brief_id: 8, rev: 1, status: "analisando", formato: "video_60s" },
    { id: 3, brief_id: 7, rev: 3, status: "publicada", formato: "short" },
    { id: 4, brief_id: 8, rev: 1, status: "cancelado", formato: "video_60s" },
    { id: 5, brief_id: 7, rev: 1, status: "publicada", formato: "short" },
  )
  banco.publicacoes.push(
    {
      id: 101,
      peca_id: 1,
      canal_id: 5,
      status: "publicada",
      url_publicada: "https://youtu.be/abc",
      shortlink: "https://lnk.teste/p/1?utm_campaign=dezembro&utm_content=1",
      short_code: "p1",
      cliques: 38,
      contatos: 6,
      metrics: {
        fontes: {
          manual: { contatos: 6, em: "2026-12-02T12:00:00.000Z" },
          youtube: {
            views: 4200,
            curtidas: 90,
            comentarios: 12,
            contatos: 6,
            em: "2026-12-04T12:00:00.000Z",
          },
        },
      },
    },
    {
      id: 102,
      peca_id: 1,
      canal_id: 6,
      status: "publicada",
      url_publicada: "https://insta.teste/x",
      shortlink: "https://lnk.teste/p/1-6",
      short_code: "p1-6",
      cliques: 4,
      contatos: 1,
      metrics: { fontes: { manual: { views: 300, contatos: 1, em: "2026-12-03T10:00:00.000Z" } } },
    },
    {
      id: 103,
      peca_id: 2,
      canal_id: 5,
      status: "manual_pendente",
      url_publicada: null,
      shortlink: "https://lnk.teste/p/2",
      short_code: "p2",
      cliques: 5,
      contatos: 2,
      metrics: { fontes: { manual: { views: 1200.75, contatos: 2, em: "2026-12-04T09:00:00.000Z" } } },
    },
    {
      id: 104,
      peca_id: 4,
      canal_id: 5,
      status: "cancelada",
      url_publicada: null,
      shortlink: null,
      short_code: "p4",
      cliques: 99,
      contatos: 99,
      metrics: null,
    },
    {
      id: 107,
      peca_id: 3,
      canal_id: 5,
      status: "publicada",
      url_publicada: "https://youtu.be/ghi",
      shortlink: "https://lnk.teste/p/3",
      short_code: "p3",
      cliques: 11,
      contatos: 5,
      metrics: { fontes: { youtube: { views: 800, contatos: 5, em: "2027-01-02T09:00:00.000Z" } } },
    },
    {
      id: 108,
      peca_id: 5,
      canal_id: 5,
      status: "publicada",
      url_publicada: "https://youtu.be/sem-audit",
      shortlink: "https://lnk.teste/p/5",
      short_code: "p5",
      cliques: 1,
      contatos: 3,
      metrics: null,
    },
  )
  // 107 vem como Date (o driver mysql2 devolve Date p/ datetime — o repo
  // precisa normalizar; 101/102 vêm como string ISO).
  banco.audit_log.push(
    {
      entidade: "publicacoes",
      acao: "publicacao_marcada_publicada",
      entidade_id: 101,
      em: "2026-12-01T18:30:00.000Z",
    },
    { entidade: "publicacoes", acao: "publicacao_marcada_publicada", entidade_id: 102, em: "2026-12-02T10:00:00.000Z" },
    { entidade: "publicacoes", acao: "publicacao_marcada_publicada", entidade_id: 107, em: new Date("2027-01-01T03:00:00.000Z") },
    // Ruído: outras ações/entidades NÃO podem virar data de publicação.
    { entidade: "publicacoes", acao: "publicacao_marcada_agendada", entidade_id: 103, em: "2026-12-01T08:00:00.000Z" },
    { entidade: "pecas", acao: "publicacao_marcada_publicada", entidade_id: 103, em: "2026-12-01T08:00:00.000Z" },
  )
  bancos.set(PROJETO_A, banco)
  bancos.set(PROJETO_B, novoBanco())
  return banco
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AnalyticsController],
    providers: [
      Reflector,
      AnalyticsService,
      { provide: ANALYTICS_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()
  app.get(AnalyticsService).agora = () => AGORA

  tokenAdminA = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenAdminB = await token(ADMIN_ID, PROJETO_B, "admin")
  tokenOperadorA = await token(OPERADOR_ID, PROJETO_A, "operador")
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  bancos.set(PROJETO_A, novoBanco())
  bancos.set(PROJETO_B, novoBanco())
})

// ============================================================================
// (a) Contrato de formato: BOM, header fixo, `;`, CRLF, content-type
// ============================================================================

describe("GET /api/analytics/export.csv — contrato de formato", () => {
  it("responde text/csv com content-disposition e BOM UTF-8 em bytes", async () => {
    semearExport()
    const { res, buf } = await baixarExport(tokenAdminA)
    expect(res.status).toBe(200)
    expect(res.headers["content-type"]).toContain("text/csv")
    expect(res.headers["content-type"]).toContain("utf-8")
    expect(res.headers["content-disposition"]).toContain("analytics-export.csv")
    expect([...buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  })

  it("header exatamente conforme especificado, separador ';', CRLF por linha", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const texto = buf.toString("utf8")
    expect(texto.startsWith("\uFEFF")).toBe(true)
    // Toda linha termina em CRLF (inclusive a última) e nenhuma célula de
    // cabeçalho sobreviveria ao bug clássico da planilha pt-BR (coluna única).
    const semBom = texto.slice(1)
    expect(semBom.endsWith("\r\n")).toBe(true)
    // Nenhuma quebra "solta" (fora de CRLF): o split bruto por CRLF é o
    // número exato de registros (nenhuma célula contém \n puro neste corpus).
    const registros = semBom.slice(0, -2).split("\r\n")
    expect(registros).toHaveLength(6) // header + 5 publicações ativas
    const linhas = parseCsv(texto)
    expect(linhas[0]).toEqual(HEADER_CONTRATO)
    expect(HEADER_CONTRATO).toHaveLength(15)
    // 6 publicações semeadas, 1 cancelada fora → 5 linhas de dados + header.
    expect(linhas).toHaveLength(6)
    for (const l of linhas) expect(l).toHaveLength(15)
    // CRLF literal presente no corpo (planilha pt-BR tolerante).
    expect(semBom).toContain("\r\n")
  })

  it("peça SEM publicação e publicação CANCELADA ficam fora; uma linha por publicação", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const linhas = parseCsv(buf.toString("utf8")).slice(1)
    const ids = linhas.map((l) => Number(l[2]))
    const shortCodes = linhas.map((l) => l[9])
    expect(shortCodes).toEqual(["p1", "p1-6", "p2", "p3", "p5"])
    expect(shortCodes).not.toContain("p4")
    // Peça 1 tem DUAS publicações → duas linhas com o MESMO peca_id/rev.
    expect(ids.filter((id) => id === 1)).toHaveLength(2)
  })
})

// ============================================================================
// (b) Agrupamento semana_iso → contatos/semana reproduz /analytics/resumo
// ============================================================================

describe("export.csv × resumo — agrupamento semanal reproduz a API", () => {
  it("baldes AAAA-WSS batem com valores ISO hardcoded e com o resumo", async () => {
    const banco = semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const linhas = parseCsv(buf.toString("utf8")).slice(1)

    const porSemana = new Map<string, number>()
    let semData = 0
    for (const l of linhas) {
      const contatos = Number(l[14] ?? 0)
      const semana = l[0] ?? ""
      if (semana === "") {
        semData += contatos
        continue
      }
      expect(semana).toMatch(/^\d{4}-W\d{2}$/)
      porSemana.set(semana, (porSemana.get(semana) ?? 0) + contatos)
    }

    // 2026-12-01 (ter) e 2026-12-02 (qua) → semana ISO 2026-W49 (hardcoded
    // pela regra ISO-8601, não pela utilitário). 2027-01-01 (sex) pertence à
    // semana iniciada em 2026-12-28 → 2026-W53 (fronteira de ano).
    expect([...porSemana.entries()].sort()).toEqual([
      ["2026-W49", 7],
      ["2026-W53", 5],
    ])
    // 103 (manual_pendente sem audit) e 108 (publicada legado sem audit).
    expect(semData).toBe(2 + 3)
    // A data ISO-8601 (`AAAA-MM-DD`, dia UTC) sai junto, sem fuso local.
    const porId = new Map(linhas.map((l) => [l[9], l]))
    expect(porId.get("p1")?.[0]).toBe("2026-W49")
    expect(porId.get("p1")?.[1]).toBe("2026-12-01")
    expect(porId.get("p1-6")?.[1]).toBe("2026-12-02")
    expect(porId.get("p3")?.[0]).toBe("2026-W53")
    expect(porId.get("p3")?.[1]).toBe("2027-01-01")

    // Equivalência com /analytics/resumo: total canônico == baldes + sem data.
    const resumo = await request(app.getHttpServer())
      .get("/api/analytics/resumo")
      .set("Authorization", `Bearer ${tokenAdminA}`)
    expect(resumo.status).toBe(200)
    const somaBaldes = [...porSemana.values()].reduce((a, b) => a + b, 0)
    expect(somaBaldes + semData).toBe(resumo.body.contatos)
    expect(resumo.body.contatos).toBe(17) // 6+1+2+5+3 — cancelada fora

    // E as SEMANAS datadas reproduzem o resumo quando todas as publicações
    // têm data (caso nominal do funil): remove as duas sem audit e confere.
    banco.publicacoes = banco.publicacoes.filter((p) => p.id !== 103 && p.id !== 108)
    const csv2 = parseCsv((await baixarExport(tokenAdminA)).buf.toString("utf8")).slice(1)
    const resumo2 = await request(app.getHttpServer())
      .get("/api/analytics/resumo")
      .set("Authorization", `Bearer ${tokenAdminA}`)
    const soma2 = csv2.reduce((a, l) => a + Number(l[14]), 0)
    expect(soma2).toBe(resumo2.body.contatos)
    expect(csv2.every((l) => l[0] !== "")).toBe(true)
  })

  it("linhas sem data de publicação: presentes no CSV, vazias nos campos de semana, ignoradas no agrupamento", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const linhas = parseCsv(buf.toString("utf8")).slice(1)
    const semData = linhas.filter((l) => l[0] === "")
    expect(semData.map((l) => l[9]).sort()).toEqual(["p2", "p5"])
    for (const l of semData) {
      expect(l[0]).toBe("")
      expect(l[1]).toBe("")
      // dimensões continuam presentes (peca_id/rev/tema/formato/canal)
      expect(Number(l[2])).toBeGreaterThan(0)
      expect(Number(l[3])).toBeGreaterThan(0)
      expect(l[4]).not.toBe("")
      expect(l[6]).not.toBe("")
    }
  })
})

// ============================================================================
// Sem duplicação (manual+API), sem decimais, escaping, mapeamento (c)
// ============================================================================

describe("export.csv — anti-duplicidade, inteiros e mapeamento calculadora", () => {
  it("manual=6 + youtube=6 → contatos 6 na linha (MAX canônico, nunca 12)", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const linhaP1 = parseCsv(buf.toString("utf8"))
      .slice(1)
      .find((l) => l[9] === "p1")
    expect(linhaP1?.[14]).toBe("6")
    // views/curtidas/comentarios resolvidos por MAX entre fontes (youtube):
    expect(linhaP1?.[10]).toBe("4200")
    expect(linhaP1?.[11]).toBe("90")
    expect(linhaP1?.[12]).toBe("12")
    // cliques é a coluna canônica do shortlink:
    expect(linhaP1?.[13]).toBe("38")
  })

  it("nenhuma coluna de contagem sai decimal (locale-safe)", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const linhas = parseCsv(buf.toString("utf8")).slice(1)
    for (const l of linhas) {
      for (const idx of [2, 3, 10, 11, 12, 13, 14]) {
        expect(l[idx]).toMatch(/^\d+$/)
      }
    }
    // views fracionária 1200.75 (metrics manipulada) sai truncada:
    const linhaP2 = linhas.find((l) => l[9] === "p2")
    expect(linhaP2?.[10]).toBe("1200")
  })

  it("tema com ';' e aspas escapa como célula única (sem coluna deslocada)", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const texto = buf.toString("utf8")
    expect(texto).toContain('"Preços; Vendas & ""Marketing"""')
    const linhas = parseCsv(texto).slice(1)
    const p2 = linhas.find((l) => l[9] === "p2")
    expect(p2?.[4]).toBe('Preços; Vendas & "Marketing"')
    expect(p2).toHaveLength(15)
  })

  it("mapeamento 1:1 para a calculadora-funil: contatos→contatosSemana; custo NÃO entra", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminA)
    const linhas = parseCsv(buf.toString("utf8"))
    const header = linhas[0] ?? []
    // As 15 colunas são exatamente as do contrato — nada além:
    expect(header).toEqual(HEADER_CONTRATO)
    // Custo é do orçamento (FR-09) e não pode vazar para o funil:
    expect(header.join(";")).not.toMatch(/custo|orç|budget/i)
    // `contatos` agrupável por `semana_iso` = `contatosSemana` da calculadora:
    const idxSemana = header.indexOf("semana_iso")
    const idxContatos = header.indexOf("contatos")
    expect(idxSemana).toBe(0)
    expect(idxContatos).toBe(14)
    const contatosSemana = new Map<string, number>()
    for (const l of linhas.slice(1)) {
      const sem = l[idxSemana] ?? ""
      if (sem === "") continue
      contatosSemana.set(sem, (contatosSemana.get(sem) ?? 0) + Number(l[idxContatos] ?? 0))
    }
    expect(contatosSemana.get("2026-W49")).toBe(7)
  })
})

// ============================================================================
// Guards, tenancy e função pura
// ============================================================================

describe("export.csv — guards, tenancy e unidade", () => {
  it("sem token → 401; operador (não-admin) → 403", async () => {
    semearExport()
    expect((await request(app.getHttpServer()).get("/api/analytics/export.csv")).status).toBe(401)
    const op = await request(app.getHttpServer())
      .get("/api/analytics/export.csv")
      .set("Authorization", `Bearer ${tokenOperadorA}`)
    expect(op.status).toBe(403)
  })

  it("tenancy pelo token: projeto sem publicações → CSV só com header (BOM incluso)", async () => {
    semearExport()
    const { buf } = await baixarExport(tokenAdminB)
    expect(buf.toString("utf8")).toBe(`\uFEFF${HEADER_CONTRATO.join(";")}\r\n`)
  })

  it("montarCsvAnalytics (unidade): vazio → só header; NULL nos dois campos de data", () => {
    expect(montarCsvAnalytics([])).toBe(`\uFEFF${HEADER_CONTRATO.join(";")}\r\n`)
    const csv = montarCsvAnalytics([
      {
        publicacaoId: 1,
        pecaId: 2,
        pecaRev: 1,
        pecaStatus: "agendada",
        publicacaoStatus: "agendada",
        urlPublicada: null,
        shortlink: "https://lnk.teste/p/2",
        shortCode: "px",
        cliques: 0,
        contatos: 0,
        metrics: null,
        briefId: 3,
        tema: "T",
        formato: "short",
        objetivo: "atrair",
        pecaFormato: "short",
        campanhaId: null,
        campanhaNome: null,
        utmCampaign: null,
        canalId: 5,
        canalNome: "C",
        canalTipo: "youtube",
        publicadaEm: null,
      },
    ])
    const l = parseCsv(csv)[1] ?? []
    expect(l[0]).toBe("")
    expect(l[1]).toBe("")
    expect(l[2]).toBe("2")
    expect(l[14]).toBe("0")
  })

  it("contrato audit↔analytics: a subconsulta usa os MESMAS literals que o agenda grava (sem acoplar módulos em runtime)", () => {
    // O export deriva `data_publicacao` de audit_log. Se o vocabulário do
    // agenda mudar, este teste quebra ANTES da divergência silenciosa.
    expect(ENTIDADE_PUBLICACOES).toBe("publicacoes")
    expect(ACAO_PUBLICACAO_MARCADA_PUBLICADA).toBe("publicacao_marcada_publicada")
    const fonte = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/analytics/analytics.repositorio.ts"),
      "utf8",
    )
    expect(fonte).toContain(`a.entidade = '${ENTIDADE_PUBLICACOES}'`)
    expect(fonte).toContain(`a.acao = '${ACAO_PUBLICACAO_MARCADA_PUBLICADA}'`)
  })
})
