// @vitest-environment node
/**
 * Subtarefa 2 (macro #11, "Biblioteca de assets") — AssetsModule na API:
 * busca facetada paginada `GET /api/:slug/assets/busca` (REQ-F-033).
 *
 * Estratégia (mesma família de `analytics/__tests__/analytics.spec.ts`):
 * harness HTTP com guards REAIS (JwtAuthGuard + ProjectScopeGuard +
 * RolesGuard), JWT real e `AUTH_REPOSITORY` fake; o resolvedor de
 * repositório entrega o `RepositorioAssetsMemoria` (semântica espelhada do
 * SQL) — as asserções provam, e não simulam:
 *  - busca combinando tipo+campanhaId+tags retorna SOMENTE a interseção,
 *    paginada com total correto (AND entre tags e entre facetas);
 *  - filtro por agente encontra assets gerados via jobs daquele agente
 *    (cadeia assets→jobs→briefs; sem job e brief sem agente ficam FORA);
 *  - filtro por intervalo de data usa `criado_em` e exclui o que está fora
 *    (inicio-only, fim-only, inicio>fim → 400);
 *  - page/pageSize além dos limites e orderBy/filtro inválido → 400 com os
 *    MESMOS valores/mensagens casados com o CrudService
 *    ("Paginação inválida", "Coluna desconhecida: X",
 *    "direction inválida: X (use asc ou desc)", "orderBy inválido: X");
 *  - `search` textual casa url/tema/tags;
 *  - orderBy default `criado_em:desc`; `valuesLast` replica o CrudService;
 *  - slug ≠ projeto do token OU slug ≠ "marketingglobal" → 404; sem token
 *    401; não-admin 403;
 *  - `construirSqlBuscaAssets` (função pura) pinada: JSON_CONTAINS por tag,
 *    LIKE em LOWER, range sobre a.criado_em, br.agente_id via LEFT JOINs,
 *    LIMIT/OFFSET parametrizados e paridade de params com o COUNT;
 *  - wiring: AssetsModule no grafo com AuthModule importado e registrado
 *    ANTES de HelpDesk/Crud na fonte do AppModule (anti-shadowing
 *    `:slug/:resource/:id`; posição estável após ContasModule — lesson
 *    learned macro-9).
 */
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import { resolve } from "node:path"
import { readFileSync } from "node:fs"
import request from "supertest"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { AssetsController, SLUG_BIBLIOTECA } from "../assets.controller"
import { AssetsModule } from "../assets.module"
import {
  ASSETS_REPOSITORIO_RESOLVEDOR,
  RepositorioAssetsMemoria,
  RepositorioAssetsMySql,
  construirSqlBuscaAssets,
  type FiltroBuscaAssets,
  type ResolvedorDeRepositorioAssets,
  type SeedAssetsMemoria,
} from "../assets.repositorio"
import {
  AssetsService,
  PAGE_SIZE_MAXIMO,
  PAGE_SIZE_PADRAO,
  montarFiltroAssets,
  parseOrderByAssets,
} from "../assets.service"

// ============================================================================
// Harness (guards reais + JWT real + repositório em memória por projeto)
// ============================================================================

const SECRET = "***"
const ADMIN_ID = 1
const OPERADOR_ID = 2
const PROJETO_MG = 10
const PROJETO_OUTRO = 20

const authFake = {
  async resolveScope(usuarioId: number, projetoId: number) {
    const slug = projetoId === PROJETO_MG ? SLUG_BIBLIOTECA : "outro-proj"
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
          nome: slug,
          slug,
          perfil: "admin" as const,
        },
      }
    }
    if (usuarioId === OPERADOR_ID && projetoId === PROJETO_MG) {
      return {
        usuario: {
          id: OPERADOR_ID,
          nome: "Opér",
          username: "operador",
          email: null,
          telefone: null,
          cpf: null,
        },
        projeto: { id: projetoId, nome: slug, slug, perfil: "operador" as const },
      }
    }
    return undefined
  },
}

// ============================================================================
// Seed da biblioteca (assets ⋈ jobs ⋈ briefs — cadeia da faceta de agente)
// ============================================================================

/**
 * Acervo (criado_em decrescente nos testes de ordem):
 *  6 video camp5 [whatsapp,campanha-dez] 04/12 job105→brief12→agente102
 *  7 imagem camp5 tags/tema NULL          03/12 upload sem job
 *  2 video  camp5 [precos]                02/12 job102→brief12→agente102
 *  1 imagem camp5 [whatsapp,tutorial]     01/12 job101→brief11→agente101
 *  3 imagem camp6 [tutorial]              25/11 job103→brief11→agente101
 *  4 roteiro camp5 [whatsapp,tutorial]    10/11 upload sem job
 *  5 slide  sem camp [templates]          30/10 job104→brief13→agente NULL
 */
function seedBiblioteca(): SeedAssetsMemoria {
  return {
    assets: [
      {
        id: 1,
        tipo: "imagem",
        url: "https://cdn.teste/img/whatsapp-erros.png",
        hash: "h1",
        tags: ["whatsapp", "tutorial"],
        origem: "job",
        jobId: 101,
        tema: "Erros do WhatsApp",
        campanhaId: 5,
        criadoEm: "2026-12-01T12:00:00.000Z",
      },
      {
        id: 2,
        tipo: "video",
        url: "https://cdn.teste/video/precos.mp4",
        hash: "h2",
        tags: ["precos"],
        origem: "job",
        jobId: 102,
        tema: "Preços do plano",
        campanhaId: 5,
        criadoEm: "2026-12-02T12:00:00.000Z",
      },
      {
        id: 3,
        tipo: "imagem",
        url: "https://cdn.teste/img/install.png",
        hash: "h3",
        tags: ["tutorial"],
        origem: "job",
        jobId: 103,
        tema: "Guia de instalação",
        campanhaId: 6,
        criadoEm: "2026-11-25T12:00:00.000Z",
      },
      {
        id: 4,
        tipo: "roteiro",
        url: "https://cdn.teste/texto/roteiro-whats.txt",
        hash: "h4",
        tags: ["whatsapp", "tutorial"],
        origem: "upload",
        jobId: null,
        tema: "Roteiro semanal",
        campanhaId: 5,
        criadoEm: "2026-11-10T12:00:00.000Z",
      },
      {
        id: 5,
        tipo: "slide_html",
        url: "https://cdn.teste/slides/intro.html",
        hash: null,
        tags: ["templates"],
        origem: "job",
        jobId: 104,
        tema: "Intro template",
        campanhaId: null,
        criadoEm: "2026-10-30T12:00:00.000Z",
      },
      {
        id: 6,
        tipo: "video",
        url: "https://cdn.teste/video/dez-promo.mp4",
        hash: "h6",
        tags: ["whatsapp", "campanha-dez"],
        origem: "job",
        jobId: 105,
        tema: "Dez promo",
        campanhaId: 5,
        criadoEm: "2026-12-04T12:00:00.000Z",
      },
      {
        id: 7,
        tipo: "imagem",
        url: "https://cdn.teste/img/sem-tags.png",
        hash: "h7",
        tags: null,
        origem: "upload",
        jobId: null,
        tema: null,
        campanhaId: 5,
        criadoEm: "2026-12-03T12:00:00.000Z",
      },
    ],
    jobs: [
      { id: 101, briefId: 11 },
      { id: 102, briefId: 12 },
      { id: 103, briefId: 11 },
      { id: 104, briefId: 13 },
      { id: 105, briefId: 12 },
    ],
    briefs: [
      { id: 11, agenteId: 101 },
      { id: 12, agenteId: 102 },
      { id: 13, agenteId: null },
    ],
  }
}

const repoMg = new RepositorioAssetsMemoria(seedBiblioteca())
const repoVazio = new RepositorioAssetsMemoria({ assets: [] })
const resolvedor: ResolvedorDeRepositorioAssets = {
  async paraProjeto(projetoId: number) {
    return projetoId === PROJETO_MG ? repoMg : repoVazio
  },
}

let app: INestApplication
let tokenAdminMg = ""
let tokenAdminOutro = ""
let tokenOperadorMg = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

function chamarBusca(slug: string, query?: string, tk?: string) {
  const url = `/api/${slug}/assets/busca${query ? `?${query}` : ""}`
  const req = request(app.getHttpServer()).get(url)
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req
}

function ids(res: request.Response): number[] {
  return (res.body.itens as Array<{ id: number }>).map((x) => x.id)
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AssetsController],
    providers: [
      Reflector,
      AssetsService,
      { provide: ASSETS_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  tokenAdminMg = await token(ADMIN_ID, PROJETO_MG, "admin")
  tokenAdminOutro = await token(ADMIN_ID, PROJETO_OUTRO, "admin")
  tokenOperadorMg = await token(OPERADOR_ID, PROJETO_MG, "operador")
})

afterAll(async () => {
  await app?.close()
})

// ============================================================================
// GET :slug/assets/busca — interseção de facetas e paginação (REQ-F-033)
// ============================================================================

describe("GET /:slug/assets/busca — busca combinada (AND)", () => {
  it("orderBy simples sem direção é tolerado como campo:asc (task-p2-1437)", async () => {
    // Antes da mudança `orderBy=id` devolvia 400 (`partes.length < 2`).
    const asc = await chamarBusca(SLUG_BIBLIOTECA, "orderBy=criado_em:asc", tokenAdminMg)
    const simples = await chamarBusca(SLUG_BIBLIOTECA, "orderBy=criado_em", tokenAdminMg)
    expect(simples.status).toBe(200)
    expect(ids(simples)).toEqual(ids(asc))

    // Campo fora do whitelist continua falhando MESMO em formato simples.
    const desconhecida = await chamarBusca(SLUG_BIBLIOTECA, "orderBy=status", tokenAdminMg)
    expect(desconhecida.status).toBe(400)
    expect(desconhecida.body.message).toMatch(/Coluna desconhecida: status/)
  })
  it("sem filtros: default criado_em:desc, page 1, pageSize 20, total do acervo", async () => {
    const res = await chamarBusca(SLUG_BIBLIOTECA, undefined, tokenAdminMg)
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(7)
    expect(res.body.page).toBe(1)
    expect(res.body.pageSize).toBe(PAGE_SIZE_PADRAO)
    expect(ids(res)).toEqual([6, 7, 2, 1, 3, 4, 5])
    // Projeção camelCase com a cadeia de origem do remix e o agente do join.
    const primeiro = res.body.itens[0] as Record<string, unknown>
    expect(primeiro).toMatchObject({
      id: 6,
      tipo: "video",
      campanhaId: 5,
      assetOrigemId: null,
      agenteId: 102,
      criadoEm: "2026-12-04T12:00:00.000Z",
    })
  })

  it("tipo+campanhaId+tags: retorna SOMENTE a interseção, com total correto", async () => {
    const res = await chamarBusca(
      SLUG_BIBLIOTECA,
      "tipo=video&campanhaId=5&tags=whatsapp",
      tokenAdminMg,
    )
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(1)
    expect(ids(res)).toEqual([6])

    // sem a tag whatsapp entra o video 2; sem o tipo caem os imagens da camp 5
    const semTag = await chamarBusca(SLUG_BIBLIOTECA, "tipo=video&campanhaId=5", tokenAdminMg)
    expect(ids(semTag)).toEqual([6, 2])
    const semTipo = await chamarBusca(
      SLUG_BIBLIOTECA,
      "campanhaId=5&tags=whatsapp",
      tokenAdminMg,
    )
    expect(ids(semTipo)).toEqual([6, 1, 4])
  })

  it("tags em AND: o asset precisa conter TODAS as tags pedidas", async () => {
    const res = await chamarBusca(SLUG_BIBLIOTECA, "tags=whatsapp,tutorial", tokenAdminMg)
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(2)
    expect(ids(res)).toEqual([1, 4])
  })

  it("paginação: pageSize=3 corta itens mas mantém total; page além do fim vem vazio", async () => {
    const p1 = await chamarBusca(SLUG_BIBLIOTECA, "page=1&pageSize=3", tokenAdminMg)
    expect(p1.status).toBe(200)
    expect(ids(p1)).toEqual([6, 7, 2])
    expect(p1.body.total).toBe(7)

    const p3 = await chamarBusca(SLUG_BIBLIOTECA, "page=3&pageSize=3", tokenAdminMg)
    expect(ids(p3)).toEqual([5])

    const p4 = await chamarBusca(SLUG_BIBLIOTECA, "page=4&pageSize=3", tokenAdminMg)
    expect(ids(p4)).toEqual([])
    expect(p4.body.total).toBe(7)
    expect(p4.body.page).toBe(4)
  })

  it("filtro por agente usa a cadeia assets→jobs→briefs (uploads sem job ficam fora)", async () => {
    const a101 = await chamarBusca(SLUG_BIBLIOTECA, "agenteId=101", tokenAdminMg)
    expect(a101.status).toBe(200)
    expect(ids(a101)).toEqual([1, 3]) // jobs 101/103 → brief 11 → agente 101

    const a102 = await chamarBusca(SLUG_BIBLIOTECA, "agenteId=102", tokenAdminMg)
    expect(ids(a102)).toEqual([6, 2]) // jobs 105/102 → brief 12 → agente 102

    // agente 999 inexistente e brief 13 sem agente: asset 5 não aparece.
    const a999 = await chamarBusca(SLUG_BIBLIOTECA, "agenteId=999", tokenAdminMg)
    expect(a999.body.total).toBe(0)
    expect(ids(a999)).toEqual([])
  })

  it("intervalo de data sobre criado_em exclui o que está fora (inicio, fim e ambos)", async () => {
    const ambos = await chamarBusca(
      SLUG_BIBLIOTECA,
      "inicio=2026-12-01T00:00:00.000Z&fim=2026-12-03T23:59:59.000Z",
      tokenAdminMg,
    )
    expect(ambos.status).toBe(200)
    expect(ids(ambos)).toEqual([7, 2, 1])

    const soInicio = await chamarBusca(
      SLUG_BIBLIOTECA,
      "inicio=2026-12-02T12:00:00.000Z",
      tokenAdminMg,
    )
    expect(ids(soInicio)).toEqual([6, 7, 2]) // borda inclusiva em 02/12 12:00Z

    const soFim = await chamarBusca(SLUG_BIBLIOTECA, "fim=2026-10-31T00:00:00.000Z", tokenAdminMg)
    expect(ids(soFim)).toEqual([5])

    const invertido = await chamarBusca(
      SLUG_BIBLIOTECA,
      "inicio=2026-12-05&fim=2026-12-01",
      tokenAdminMg,
    )
    expect(invertido.status).toBe(400)
  })

  it("tema é LIKE case-insensitive; search casa url, tema e tags", async () => {
    const tema = await chamarBusca(SLUG_BIBLIOTECA, "tema=erros", tokenAdminMg)
    expect(ids(tema)).toEqual([1])

    const porUrl = await chamarBusca(SLUG_BIBLIOTECA, "search=cdn.teste/img", tokenAdminMg)
    expect(ids(porUrl)).toEqual([7, 1, 3])

    // "whats": url do 4 (roteiro-whats), tema do 1 (WhatsApp), tags dos 1/4/6
    const porTemaTags = await chamarBusca(SLUG_BIBLIOTECA, "search=whats", tokenAdminMg)
    expect(ids(porTemaTags)).toEqual([6, 1, 4])

    const nada = await chamarBusca(SLUG_BIBLIOTECA, "search=zzz-inexistente", tokenAdminMg)
    expect(nada.body).toMatchObject({ itens: [], total: 0, page: 1, pageSize: PAGE_SIZE_PADRAO })
  })

  it("orderBy: cols da tabela funcionam nos dois nomes e valuesLast espelha o CrudService", async () => {
    const asc = await chamarBusca(SLUG_BIBLIOTECA, "orderBy=criado_em:asc", tokenAdminMg)
    expect(asc.status).toBe(200)
    expect(ids(asc)).toEqual([5, 4, 3, 1, 2, 7, 6])

    const camel = await chamarBusca(SLUG_BIBLIOTECA, "orderBy=criadoEm:asc", tokenAdminMg)
    expect(ids(camel)).toEqual(ids(asc))

    // tipo:desc com valuesLast=video → vídeos por último, demais desc (ties por id)
    const vl = await chamarBusca(SLUG_BIBLIOTECA, "orderBy=tipo:desc:video", tokenAdminMg)
    expect(ids(vl)).toEqual([5, 4, 1, 3, 7, 2, 6])
  })

  it("400: paginação fora dos limites, orderBy inválido, faceta inválida, chave desconhecida", async () => {
    const casos: Array<[string, string | RegExp]> = [
      ["page=0", "Paginação inválida"],
      ["page=-1", "Paginação inválida"],
      ["pageSize=0", "Paginação inválida"],
      [`pageSize=${String(PAGE_SIZE_MAXIMO + 1)}`, "Paginação inválida"],
      ["page=abc", "Paginação inválida"],
      ["page=1.5", "Paginação inválida"],
      ["orderBy=status:desc", /Coluna desconhecida: status/],
      ["orderBy=criado_em:sobre", /direction inválida: sobre \(use asc ou desc\)/],
      // `hash` SEM direção agora é tolerado (campo simples → asc); o caso de
      // erro pinado abaixo usa gramática antiga que segue inválida (>3 partes).
      ["orderBy=a:b:c:d", /orderBy inválido: a:b:c:d/],
      ["tipo=documentario", /Valor inválido para tipo/],
      ["campanhaId=abc", /Valor numérico inválido para campanha_id/],
      ["agenteId=-3", /Valor numérico inválido para agente_id/],
      ["inicio=2026-13-99", /Data inválida em inicio/],
      ["ordem=criado_em:desc", /Filtro inválido: ordem/],
      ["origem=job", /Filtro inválido: origem/],
    ]
    for (const [query, esperado] of casos) {
      const res = await chamarBusca(SLUG_BIBLIOTECA, query, tokenAdminMg)
      expect(res.status, query).toBe(400)
      if (typeof esperado === "string") {
        expect(res.body.message, query).toContain(esperado)
      } else {
        expect(res.body.message, query).toMatch(esperado)
      }
    }
  })
})

// ============================================================================
// Guards, slug e tenancy
// ============================================================================

describe("guards, slug e tenancy", () => {
  it("sem token → 401; operador (não-admin) → 403", async () => {
    expect((await chamarBusca(SLUG_BIBLIOTECA)).status).toBe(401)
    expect((await chamarBusca(SLUG_BIBLIOTECA, "tipo=video")).status).toBe(401)
    expect((await chamarBusca(SLUG_BIBLIOTECA, undefined, tokenOperadorMg)).status).toBe(403)
  })

  it("slug do token ≠ slug da rota → 404", async () => {
    const res = await chamarBusca("outro-proj", undefined, tokenAdminMg)
    expect(res.status).toBe(404)
  })

  it("projeto válido mas sem biblioteca (slug ≠ marketingglobal) → 404", async () => {
    // token do PROJETO_OUTRO (slug "outro-proj") batendo no próprio slug:
    // passa no escopo, cai na regra de projeto da biblioteca.
    const res = await chamarBusca("outro-proj", undefined, tokenAdminOutro)
    expect(res.status).toBe(404)
  })

  it("busca no projeto sem acervo responde vazia (não 500)", async () => {
    // PROJETO_OUTRO não tem biblioteca; o 404 da rota vale, mas o resolvedor
    // por projeto garante isolation: banco vazio ⇒ { itens: [], total: 0 }.
    const pagina = await new AssetsService(resolvedor).buscar(PROJETO_OUTRO, {})
    expect(pagina).toEqual({ itens: [], total: 0, page: 1, pageSize: PAGE_SIZE_PADRAO })
  })
})

// ============================================================================
// Funções puras: filtro validado + SQL construído
// ============================================================================

describe("montarFiltroAssets (validação pura)", () => {
  it("aplica defaults page=1/pageSize=20 e orderBy criado_em:desc", () => {
    expect(montarFiltroAssets({})).toEqual({
      page: 1,
      pageSize: PAGE_SIZE_PADRAO,
      orderBy: [{ campo: "criado_em", direction: "desc" }],
    })
    expect(parseOrderByAssets(undefined)).toEqual([{ campo: "criado_em", direction: "desc" }])
    expect(parseOrderByAssets("")).toEqual([{ campo: "criado_em", direction: "desc" }])
  })

  it("converte facetas: tags deduplicadas, datas em Date, ids em number", () => {
    const f = montarFiltroAssets({
      tags: "a,b,a",
      tema: "  Erros  ",
      tipo: "video",
      campanhaId: "5",
      inicio: "2026-12-01T00:00:00.000Z",
      fim: "2026-12-31T23:59:59.000Z",
      agenteId: "102",
      search: "x",
      page: "2",
      pageSize: "3",
    })
    expect(f).toEqual({
      tags: ["a", "b"],
      tema: "Erros",
      tipo: "video",
      campanhaId: 5,
      inicio: new Date("2026-12-01T00:00:00.000Z"),
      fim: new Date("2026-12-31T23:59:59.000Z"),
      agenteId: 102,
      search: "x",
      page: 2,
      pageSize: 3,
      orderBy: [{ campo: "criado_em", direction: "desc" }],
    })
  })

  it("faceta vazia/espelho significa sem filtro; valuesLast respeita o teto de 20", () => {
    expect(montarFiltroAssets({ tags: " , ", tema: "  ", tipo: "" })).toEqual({
      page: 1,
      pageSize: PAGE_SIZE_PADRAO,
      orderBy: [{ campo: "criado_em", direction: "desc" }],
    })
    const muitos = Array.from({ length: 21 }, (_, i) => `v${String(i)}`).join("|")
    expect(() => parseOrderByAssets(`tema:asc:${muitos}`)).toThrowError(
      /valuesLast de "tema" excede o máximo de 20 itens/,
    )
  })
})

describe("construirSqlBuscaAssets (SQL da faceta, sem MySQL)", () => {
  const base: FiltroBuscaAssets = {
    page: 2,
    pageSize: 10,
    orderBy: [{ campo: "criado_em", direction: "desc" }],
  }

  it("tags viram JSON_CONTAINS ANDados; joins e range sobre a.criado_em", () => {
    const sql = construirSqlBuscaAssets({
      ...base,
      tags: ["whatsapp", "tutorial"],
      tema: "erros",
      tipo: "video",
      campanhaId: 5,
      inicio: new Date("2026-12-01T00:00:00.000Z"),
      fim: new Date("2026-12-31T00:00:00.000Z"),
      agenteId: 102,
      search: "promo",
    })
    // AND entre todas as facetas — interseção no WHERE.
    expect((sql.select.match(/JSON_CONTAINS\(a\.tags, JSON_ARRAY\(\?\)\)/g) ?? []).length).toBe(2)
    expect(sql.select).toContain("JSON_CONTAINS(a.tags, JSON_ARRAY(?)) AND JSON_CONTAINS(a.tags, JSON_ARRAY(?))")
    expect(sql.select).toContain("LOWER(a.tema) LIKE ?")
    expect(sql.select).toContain("a.tipo = ?")
    expect(sql.select).toContain("a.campanha_id = ?")
    expect(sql.select).toContain("a.criado_em >= ?")
    expect(sql.select).toContain("a.criado_em <= ?")
    expect(sql.select).toContain("br.agente_id = ?")
    expect(sql.select).toContain("LOWER(CAST(a.tags AS CHAR)) LIKE ?")
    expect(sql.select).toContain("LEFT JOIN jobs j ON j.id = a.job_id")
    expect(sql.select).toContain("LEFT JOIN briefs br ON br.id = j.brief_id")
    expect(sql.select).toContain("ORDER BY a.criado_em DESC LIMIT ? OFFSET ?")
    // params na ordem do WHERE, e select fecha com pageSize/offset.
    expect(sql.whereParams).toEqual([
      "whatsapp",
      "tutorial",
      "%erros%",
      "video",
      5,
      new Date("2026-12-01T00:00:00.000Z"),
      new Date("2026-12-31T00:00:00.000Z"),
      102,
      "%promo%",
      "%promo%",
      "%promo%",
    ])
    expect(sql.selectParams).toEqual([...sql.whereParams, 10, 10])
    // COUNT: mesmo WHERE e mesmos params; JOINs preservados (faceta de agente).
    expect(sql.count).toContain("SELECT COUNT(*) AS total")
    expect(sql.count).toContain("LEFT JOIN briefs br ON br.id = j.brief_id")
    expect(sql.count).toContain("br.agente_id = ?")
    expect(sql.countParams).toEqual(sql.whereParams)
  })

  it("sem filtros: WHERE ausente, ORDER BY default, paginação parametrizada", () => {
    const sql = construirSqlBuscaAssets(base)
    expect(sql.select).not.toContain(" WHERE ")
    expect(sql.count).not.toContain(" WHERE ")
    expect(sql.select).toContain("ORDER BY a.criado_em DESC")
    expect(sql.whereParams).toEqual([])
    expect(sql.selectParams).toEqual([10, 10])
  })

  it("valuesLast vira CASE WHEN … IN (…) antes da direção (padrão do CrudService)", () => {
    const sql = construirSqlBuscaAssets({
      ...base,
      orderBy: [{ campo: "tipo", direction: "desc", valuesLast: ["video", "audio"] }],
    })
    expect(sql.select).toContain(
      "ORDER BY CASE WHEN a.tipo IN (?, ?) THEN 1 ELSE 0 END ASC, a.tipo DESC",
    )
    expect(sql.selectParams).toEqual(["video", "audio", 10, 10])
  })

  it("RepositorioAssetsMySql executa count+select no executor e projeta a linha", async () => {
    const chamadas: Array<{ sql: string; params: readonly unknown[] }> = []
    const executor = {
      async execute(
        sqlText: string,
        params?: readonly unknown[],
      ): Promise<[unknown[], unknown]> {
        chamadas.push({ sql: sqlText, params: params ?? [] })
        if (sqlText.startsWith("SELECT COUNT")) return [[{ total: 1 }], []]
        return [
          [
            {
              id: 42,
              tipo: "video",
              url: "https://cdn.teste/x.mp4",
              hash: "h42",
              tags: '["whatsapp"]', // JSON ainda em string (driver sem parse)
              origem: "job",
              job_id: 105,
              peca_origem_id: 9,
              tema: "Dez promo",
              campanha_id: 5,
              asset_origem_id: 7,
              criado_em: new Date("2026-12-04T12:00:00.000Z"),
              agente_id: 102,
            },
          ],
          [],
        ]
      },
    }
    const repo = new RepositorioAssetsMySql(executor)
    const out = await repo.buscar({ ...base, tags: ["whatsapp"] })
    expect(out.total).toBe(1)
    expect(out.itens[0]).toMatchObject({
      id: 42,
      tags: ["whatsapp"],
      pecaOrigemId: 9,
      assetOrigemId: 7,
      criadoEm: "2026-12-04T12:00:00.000Z",
      agenteId: 102,
    })
    expect(chamadas[0]!.sql).toContain("SELECT COUNT(*)")
    expect(chamadas[0]!.params).toEqual(["whatsapp"])
    expect(chamadas[1]!.sql).toContain("JSON_CONTAINS(a.tags, JSON_ARRAY(?))")
  })
})

// ============================================================================
// Wiring do módulo e anti-shadowing no AppModule
// ============================================================================

describe("wiring e anti-shadowing", () => {
  it("AssetsModule registra o controller e importa AuthModule (gate DI)", () => {
    const controllers = (Reflect.getMetadata("controllers", AssetsModule) ?? []) as unknown[]
    expect(controllers).toContain(AssetsController)
    const imports = (Reflect.getMetadata("imports", AssetsModule) ?? []) as Array<{ name: string }>
    expect(imports.map((m) => m.name)).toContain("AuthModule")
  })

  it("app.module registra AssetsModule ANTES de HelpDesk/Crud e depois de Contas (anti-shadowing :slug/:resource/:id)", () => {
    // `:slug/assets/busca` tem 3 segmentos: o catch-all `:slug/:resource/:id`
    // do CrudController o sombrearia como resource=assets/id=busca. A ordem
    // do array `imports:` define o registro no Express — precedentes
    // Agenda/Analytics/Contas. Posição estável pinada (lesson-learned
    // macro-9): logo após ContasModule, antes de HelpDeskModule/CrudModule.
    const fonte = readFileSync(resolve(process.cwd(), "apps/api/src/app.module.ts"), "utf8")
    const bloco = fonte.slice(fonte.indexOf("@Module("))
    // ANCORADO NA LINHA do item do array: comentários no arquivo mencionam
    // "HelpDeskModule,"/"CrudModule" e um indexOf cru casaria texto de
    // comentário (lesson-learned macro-9 — manter a posição estável e a
    // checagem imune a prosa).
    const posDe = (nome: string) =>
      bloco.search(new RegExp(`^\\s{4}${nome},$`, "m"))
    const iAssets = posDe("AssetsModule")
    const iContas = posDe("ContasModule")
    const iHelpDesk = posDe("HelpDeskModule")
    const iCrud = posDe("CrudModule")
    expect(iAssets).toBeGreaterThanOrEqual(0)
    expect(iContas).toBeGreaterThanOrEqual(0)
    expect(iHelpDesk).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iAssets).toBeGreaterThan(iContas)
    expect(iAssets).toBeLessThan(iHelpDesk)
    expect(iAssets).toBeLessThan(iCrud)
  })

  it("SLUG_BIBLIOTECA é o único projeto com biblioteca de assets", () => {
    expect(SLUG_BIBLIOTECA).toBe("marketingglobal")
  })
})
