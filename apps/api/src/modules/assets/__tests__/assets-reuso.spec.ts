// @vitest-environment node
/**
 * Subtarefa 4 (macro #11, "Biblioteca de assets") — reuso como referência,
 * remix com cadeia de origem (REQ-F-034).
 *
 * Rotas sombreadas (4 segmentos, anti-shadowing pela ordem do AssetsModule
 * no app.module — mesma garantia da busca/escrita):
 *  - `POST /api/:slug/assets/:id/referenciar` (corpo opcional `{briefId}`);
 *  - `POST /api/:slug/assets/:id/remixar`;
 *  - `GET  /api/:slug/assets/:id/cadeia`.
 *
 * Harness HTTP com guards REAIS (JwtAuthGuard + ProjectScopeGuard +
 * RolesGuard `@Roles("admin","gerente","operador")`); dados via
 * `ReusoAssetsMemoria` (tick de microtask por método; asset-read/INSERT/
 * audit delegados ao `EscritaAssetsMemoria` interno — o MESMO INSERT da
 * subtarefa 3). Nenhum provider, fila ou geração existem nesta superfície:
 * os critérios "remixar não cria rows em jobs nem pecas e não invoca
 * provider" são aserados por contagem no seed + `jobId: null` no derivado.
 *
 * Cobre todos os critérios de aceite:
 *  - remix em cadeia A→B→C: GET cadeia(C) → [A,B,C] ordenada, cada derivado
 *    aponta assetOrigemId para o anterior;
 *  - remixar não cria rows em jobs/pecas nem invoca provider (asserção de
 *    contagem + asserção estrutural de SQL pinada: nenhuma INSERT em
 *    jobs/pecas existe na superfície);
 *  - referenciar com briefId grava modeloOverrides.referencias sem
 *    sobrescrever outras chaves e retorna o contexto reutilizável (url,
 *    tipo, tema, tags, promptFinal do job de origem);
 *  - ciclo de assetOrigemId (dado corrompido) não trava: caminhada para e
 *    sinaliza (`ciclo`), e o teto de 50 saltos para e sinaliza (`truncada`);
 *  - remix/referenciar aparecem no audit_log (ações `asset_remixado` /
 *    `asset_referenciado` na trilha, e SQL canônica no MySQL);
 *  - remix de asset de peça publicada é permitido e o original fica
 *    intocado; 404 para asset/brief inexistentes; 400 no whitelist de corpo;
 *    brief em qualquer status (inclusive `cancelado` e overrides nulos).
 */
import { Reflector } from "@nestjs/core"
import { HTTP_CODE_METADATA } from "@nestjs/common/constants"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { SQL_INSERIR_AUDIT_LOG } from "../../../common/logs/audit-sql"
import { SLUG_BIBLIOTECA } from "../assets.controller"
import { AssetsReusoController } from "../assets.reuso.controller"
import {
  AssetsReusoService,
  CAMPOS_DE_REFERENCIA_ASSETS,
  CAMPOS_DE_REMIX_ASSETS,
  caminharCadeiaAssets,
  mesclarReferenciasBrief,
  montarBriefReferencia,
  montarCorpoRemix,
  type ResultadoCadeiaAssets,
} from "../assets.reuso.service"
import {
  ACAO_ASSET_REFERENCIADO,
  ACAO_ASSET_REMIXADO,
  ASSETS_REUSO_RESOLVEDOR,
  CADEIA_TETO_SALTOS,
  ReusoAssetsMemoria,
  ReusoAssetsMySql,
  SQL_ATUALIZAR_MODELO_OVERRIDES_BRIEF,
  SQL_BRIEF_POR_ID,
  SQL_PROMPT_FINAL_DO_JOB,
  comoValorJsonBrief,
  criarResolvedorReusoAssetsPadrao,
  overridesParaSql,
  type ResolvedorDeReusoAssets,
  type SeedReusoAssets,
} from "../assets.reuso"
import {
  ENTIDADE_ASSETS,
  SQL_ASSET_POR_ID,
  SQL_INSERIR_ASSET,
} from "../assets.escrita"
import { AssetsModule } from "../assets.module"
import type { LinhaAsset } from "../assets.repositorio"

const ADMIN_ID = 1
const OPERADOR_ID = 2
const VISUAL_ID = 3
const OUTRO_ID = 4
const PROJETO_MG = 10
const PROJETO_OUTRO = 20
const SECRET = "***"

// ============================================================================
// Seed do reuso (assets/jobs/briefs/pecas mínimos — cenário por id)
// ============================================================================

function seedReuso(): SeedReusoAssets {
  return {
    assets: [
      // A raiz da cadeia de remix + contexto de referência (job 300 com prompt)
      {
        id: 30,
        tipo: "imagem",
        url: "asset/30/a.png",
        hash: "a".repeat(64),
        tags: ["campanha-dez"],
        origem: "job",
        jobId: 300,
        pecaOrigemId: null,
        tema: "Dez",
        campanhaId: 5,
        assetOrigemId: null,
        criadoEm: "2026-12-01T12:00:00.000Z",
      },
      // sem job → promptFinal null
      {
        id: 24,
        tipo: "outro",
        url: "asset/24/livre.bin",
        hash: null,
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: null,
        criadoEm: "2026-11-29T11:00:00.000Z",
      },
      // job sem prompt_final → promptFinal null mesmo com job
      {
        id: 21,
        tipo: "imagem",
        url: "asset/21/frame.png",
        hash: "b".repeat(64),
        tags: null,
        origem: "job",
        jobId: 301,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: null,
        criadoEm: "2026-12-01T11:00:00.000Z",
      },
      // origem de PEÇA PUBLICADA (88) — remix permitido, original intocado
      {
        id: 20,
        tipo: "video",
        url: "asset/20/promo.mp4",
        hash: "c".repeat(64),
        tags: ["lancamento"],
        origem: "job",
        jobId: null,
        pecaOrigemId: 88,
        tema: "Promo",
        campanhaId: 5,
        assetOrigemId: null,
        criadoEm: "2026-12-01T10:00:00.000Z",
      },
      // cadeia pré-sementada 41→42→43 (41 raiz)
      {
        id: 41,
        tipo: "slide_html",
        url: "asset/41/slide.html",
        hash: null,
        tags: null,
        origem: "job",
        jobId: null,
        pecaOrigemId: 70,
        tema: "Slides",
        campanhaId: null,
        assetOrigemId: null,
        criadoEm: "2026-11-27T10:00:00.000Z",
      },
      {
        id: 42,
        tipo: "slide_html",
        url: "asset/42/slide-v2.html",
        hash: null,
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: null,
        tema: "Slides",
        campanhaId: null,
        assetOrigemId: 41,
        criadoEm: "2026-11-27T11:00:00.000Z",
      },
      {
        id: 43,
        tipo: "slide_html",
        url: "asset/43/slide-v3.html",
        hash: null,
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: 71,
        tema: "Slides",
        campanhaId: 3,
        assetOrigemId: 42,
        criadoEm: "2026-11-27T12:00:00.000Z",
      },
      // ciclo corrupto 51↔52 e auto-ciclo 55
      {
        id: 51,
        tipo: "imagem",
        url: "asset/51/x.png",
        hash: null,
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: 52,
        criadoEm: "2026-11-26T10:00:00.000Z",
      },
      {
        id: 52,
        tipo: "imagem",
        url: "asset/52/y.png",
        hash: null,
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: 51,
        criadoEm: "2026-11-26T10:00:00.000Z",
      },
      {
        id: 55,
        tipo: "imagem",
        url: "asset/55/espelho.png",
        hash: null,
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: 55,
        criadoEm: "2026-11-26T09:00:00.000Z",
      },
      // ponteira órfã: origem 999 não existe
      {
        id: 60,
        tipo: "audio",
        url: "asset/60/orfao.mp3",
        hash: null,
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: 999,
        criadoEm: "2026-11-25T09:00:00.000Z",
      },
    ],
    jobs: [
      { id: 300, briefId: 50, promptFinal: "prompt final de origem" },
      { id: 301, briefId: 51, promptFinal: null },
    ],
    briefs: [
      {
        id: 50,
        agenteId: 101,
        status: "aprovado_geracao",
        modeloOverrides: {
          imagem: { prompt: "override de imagem", modelo: "gpt-image" },
          tts: 9,
          referencias: [{ assetId: 7, em: "2026-11-20T10:00:00.000Z" }],
        },
      },
      // brief cancelado, overrides nulos — "qualquer status" e merge a partir de {}
      { id: 51, agenteId: 102, status: "cancelado", modeloOverrides: null },
      // degenerados p/ os dois 409 do merge
      { id: 60, agenteId: null, status: "rascunho", modeloOverrides: ["lista", "corrompida"] },
      { id: 61, agenteId: null, status: "rascunho", modeloOverrides: { referencias: "não-é-lista" } },
    ],
    pecas: [
      { id: 88, briefId: 50, status: "publicada" },
      { id: 70, briefId: 50, status: "rascunho" },
      { id: 71, briefId: 51, status: "rascunho" },
    ],
  }
}

const reusoMg = new ReusoAssetsMemoria(seedReuso())

// ============================================================================
// Auth fake (mesmos campos de sessão do spec vizinho)
// ============================================================================

function usuario(id: number, nome: string) {
  return {
    id,
    nome,
    username: `u${String(id)}`,
    email: `u${String(id)}@global`,
    telefone: null,
    cpf: null,
  }
}

const authFake = {
  async resolveScope(usuarioId: number, projetoId: number) {
    const slug = projetoId === PROJETO_MG ? SLUG_BIBLIOTECA : "outro-proj"
    if (usuarioId === ADMIN_ID) {
      return {
        usuario: usuario(ADMIN_ID, "Alexandre Produtor"),
        projeto: { id: projetoId, nome: slug, slug, perfil: "admin" as const },
      }
    }
    if (usuarioId === OPERADOR_ID && projetoId === PROJETO_MG) {
      return {
        usuario: usuario(OPERADOR_ID, "Opér"),
        projeto: { id: projetoId, nome: slug, slug, perfil: "operador" as const },
      }
    }
    if (usuarioId === VISUAL_ID && projetoId === PROJETO_MG) {
      return {
        usuario: usuario(VISUAL_ID, "Leitor"),
        projeto: { id: projetoId, nome: slug, slug, perfil: "visualizador" as const },
      }
    }
    if (usuarioId === OUTRO_ID && projetoId === PROJETO_OUTRO) {
      return {
        usuario: usuario(OUTRO_ID, "Leitor de outro projeto"),
        projeto: { id: projetoId, nome: slug, slug, perfil: "visualizador" as const },
      }
    }
    return undefined
  },
}

let app: INestApplication
let tokenAdminMg = ""
let tokenOperadorMg = ""
let tokenVisualMg = ""
let tokenAdminOutro = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

function postRota(slug: string, id: number, acao: string, corpo?: object, tk?: string) {
  const req = request(app.getHttpServer()).post(
    `/api/${slug}/assets/${String(id)}/${acao}`,
  )
  if (corpo !== undefined) req.set("Content-Type", "application/json").send(corpo)
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req
}

function getCadeia(slug: string, id: number, tk?: string) {
  const req = request(app.getHttpServer()).get(
    `/api/${slug}/assets/${String(id)}/cadeia`,
  )
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AssetsReusoController],
    providers: [
      Reflector,
      AssetsReusoService,
      {
        provide: ASSETS_REUSO_RESOLVEDOR,
        useValue: {
          async paraProjeto(projetoId: number) {
            if (projetoId !== PROJETO_MG) {
              throw new Error(
                "reuso marketingglobal não deve ser alcançado para outro projeto",
              )
            }
            return reusoMg
          },
        } satisfies ResolvedorDeReusoAssets,
      },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  tokenAdminMg = await token(ADMIN_ID, PROJETO_MG, "admin")
  tokenOperadorMg = await token(OPERADOR_ID, PROJETO_MG, "operador")
  tokenVisualMg = await token(VISUAL_ID, PROJETO_MG, "visualizador")
  tokenAdminOutro = await token(ADMIN_ID, PROJETO_OUTRO, "admin")
})

afterAll(async () => {
  await app.close()
})

// helper: brief do seed após mutações
function overridesDoBrief(briefId: number): Record<string, unknown> {
  const bruto = reusoMg.briefs.find((b) => b.id === briefId)?.modeloOverrides
  if (bruto === null || bruto === undefined) return {}
  if (typeof bruto !== "object" || Array.isArray(bruto)) {
    throw new Error("brief degenerado não deveria ter sido atualizado")
  }
  return bruto as Record<string, unknown>
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

// ============================================================================
// 1. POST /:slug/assets/:id/referenciar
// ============================================================================

describe("POST /:slug/assets/:id/referenciar — contexto + anexo ao brief", () => {
  it("sem briefId → contexto reutilizável com promptFinal do job de origem; nada em jobs/pecas; audit", async () => {
    const jobsAntes = reusoMg.jobs.length
    const pecasAntes = reusoMg.pecas.length
    const assetsAntes = reusoMg.assets.length
    const audAntes = reusoMg.auditoria.length

    const res = await postRota(SLUG_BIBLIOTECA, 30, "referenciar", undefined, tokenAdminMg).expect(200)

    expect(res.body).toMatchObject({
      assetId: 30,
      url: "asset/30/a.png",
      tipo: "imagem",
      tema: "Dez",
      tags: ["campanha-dez"],
      campanhaId: 5,
      jobId: 300,
      promptFinal: "prompt final de origem",
      briefId: null,
      referencia: null,
    })
    // nenhuma criação/geração disparada
    expect(reusoMg.jobs.length).toBe(jobsAntes)
    expect(reusoMg.pecas.length).toBe(pecasAntes)
    expect(reusoMg.assets.length).toBe(assetsAntes)

    const aud = reusoMg.auditoria.slice(audAntes)
    expect(aud).toHaveLength(1)
    expect(aud[0]).toMatchObject({
      ator: "Alexandre Produtor",
      acao: ACAO_ASSET_REFERENCIADO,
      entidade: ENTIDADE_ASSETS,
      entidadeId: 30,
      payload: { assetId: 30, briefId: null, url: "asset/30/a.png" },
    })
  })

  it("asset sem job e job sem prompt_final → promptFinal null (\"quando houver\")", async () => {
    const r1 = await postRota(SLUG_BIBLIOTECA, 24, "referenciar", {}, tokenAdminMg).expect(200)
    expect(r1.body.jobId).toBeNull()
    expect(r1.body.promptFinal).toBeNull()

    const r2 = await postRota(SLUG_BIBLIOTECA, 21, "referenciar", {}, tokenOperadorMg).expect(200)
    expect(r2.body.jobId).toBe(301)
    expect(r2.body.promptFinal).toBeNull()
  })

  it("com briefId → anexa {assetId, em} a modeloOverrides.referencias preservando as demais chaves", async () => {
    const res = await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { briefId: 50 }, tokenAdminMg).expect(200)

    expect(res.body.briefId).toBe(50)
    expect(res.body.referencia).toMatchObject({ assetId: 30 })
    expect(String(res.body.referencia.em)).toMatch(ISO_RE)

    const overrides = overridesDoBrief(50)
    // chaves alheias intactas (merge, não sobrescrita)
    expect(overrides.imagem).toEqual({ prompt: "override de imagem", modelo: "gpt-image" })
    expect(overrides.tts).toBe(9)
    const refs = overrides.referencias as Array<Record<string, unknown>>
    // anexar, nunca substituir: a entrada antiga continua primeira
    expect(refs).toHaveLength(2)
    expect(refs[0]).toEqual({ assetId: 7, em: "2026-11-20T10:00:00.000Z" })
    expect(refs[1]).toEqual({ assetId: 30, em: res.body.referencia.em })

    const aud = [...reusoMg.auditoria].reverse().find(
      (e) => e.acao === ACAO_ASSET_REFERENCIADO && e.entidadeId === 30,
    )
    expect(aud?.payload).toMatchObject({ briefId: 50 })
  })

  it("brief em QUALQUER status (cancelado) e com overrides nulos → merge cria referencias[] a partir de {}", async () => {
    await postRota(SLUG_BIBLIOTECA, 24, "referenciar", { briefId: 51 }, tokenAdminMg).expect(200)
    const overrides = overridesDoBrief(51)
    expect(overrides.referencias).toEqual([
      { assetId: 24, em: expect.any(String) },
    ])
    expect((overrides.referencias as unknown[])).toHaveLength(1)
  })

  it("asset inexistente → 404 sem audit; brief inexistente → 404 sem tocar asset", async () => {
    const audAntes = reusoMg.auditoria.length
    await postRota(SLUG_BIBLIOTECA, 999, "referenciar", {}, tokenAdminMg).expect(404)
    expect(reusoMg.auditoria.length).toBe(audAntes)

    await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { briefId: 999 }, tokenAdminMg).expect(404)
    expect(reusoMg.auditoria.length).toBe(audAntes)
  })

  it("modeloOverrides degenerado (array / referencias não-lista) → 409 e brief intacto", async () => {
    const antes60 = JSON.stringify(reusoMg.briefs.find((b) => b.id === 60)?.modeloOverrides)
    const antes61 = JSON.stringify(reusoMg.briefs.find((b) => b.id === 61)?.modeloOverrides)

    const r1 = await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { briefId: 60 }, tokenAdminMg).expect(409)
    expect(String(r1.body.message)).toContain("não é um objeto")
    const r2 = await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { briefId: 61 }, tokenAdminMg).expect(409)
    expect(String(r2.body.message)).toContain("não é uma lista")

    expect(JSON.stringify(reusoMg.briefs.find((b) => b.id === 60)?.modeloOverrides)).toBe(antes60)
    expect(JSON.stringify(reusoMg.briefs.find((b) => b.id === 61)?.modeloOverrides)).toBe(antes61)
  })

  it("validação de corpo → 400 na família de mensagens da criação", async () => {
    await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { jobId: 5 }, tokenAdminMg).expect(400)
    await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { briefId: "abc" }, tokenAdminMg).expect(400)
    await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { briefId: 0 }, tokenAdminMg).expect(400)
    const res = await postRota(SLUG_BIBLIOTECA, 30, "referenciar", { extra: 1 }, tokenAdminMg).expect(400)
    expect(String(res.body.message)).toContain("Campo inválido: extra")
  })
})

// ============================================================================
// 2. POST /:slug/assets/:id/remixar
// ============================================================================

describe("POST /:slug/assets/:id/remixar — derivado com origem rastreada", () => {
  it("remix mínimo → 201 com assetOrigemId=origem, herdando tipo/origem/tema/tags/campanha/pecaOrigem, jobId e hash null", async () => {
    const assetsAntes = reusoMg.assets.length
    const jobsAntes = reusoMg.jobs.length
    const pecasAntes = reusoMg.pecas.length

    const res = await postRota(SLUG_BIBLIOTECA, 30, "remixar", {
      url: "asset/70/remix.png",
    }, tokenAdminMg).expect(201)

    expect(res.body).toMatchObject({
      url: "asset/70/remix.png",
      tipo: "imagem", // herdado
      origem: "job", // herdado
      hash: null, // dedup é da criação (t3)
      jobId: null, // NUNCA cria job
      assetOrigemId: 30,
      tema: "Dez",
      tags: ["campanha-dez"],
      campanhaId: 5,
      pecaOrigemId: null,
    })
    expect(reusoMg.assets.length).toBe(assetsAntes + 1)
    expect(reusoMg.jobs.length).toBe(jobsAntes)
    expect(reusoMg.pecas.length).toBe(pecasAntes)

    const aud = reusoMg.auditoria.at(-1)
    expect(aud).toMatchObject({
      ator: "Alexandre Produtor",
      acao: ACAO_ASSET_REMIXADO,
      entidade: ENTIDADE_ASSETS,
      entidadeId: res.body.id,
      payload: { assetOrigemId: 30, url: "asset/70/remix.png" },
    })
  })

  it("campos editáveis (tema/tags/campanhaId) sobrescrevem a herança; pecaOrigemId do corpo vence", async () => {
    const res = await postRota(SLUG_BIBLIOTECA, 30, "remixar", {
      url: "asset/71/remix-tema.png",
      tema: "  Janeiro  ",
      tags: [" novo ", "novo", ""],
      campanhaId: "9",
      pecaOrigemId: 42,
    }, tokenOperadorMg).expect(201)

    expect(res.body).toMatchObject({
      tema: "Janeiro",
      tags: ["novo"],
      campanhaId: 9,
      pecaOrigemId: 42,
      assetOrigemId: 30,
    })
  })

  it("remix de asset de peça PUBLICADA é permitido: derivado criado, original intocado", async () => {
    const originalAntes = { ...(await reusoMg.obterAsset(20))! }
    const res = await postRota(SLUG_BIBLIOTECA, 20, "remixar", {
      url: "asset/72/promo-cut.mp4",
    }, tokenAdminMg).expect(201)

    expect(res.body.assetOrigemId).toBe(20)
    expect(res.body.pecaOrigemId).toBe(88) // herdado — vínculo de peça rastreável
    expect(res.body.tipo).toBe("video")

    const originalDepois = (await reusoMg.obterAsset(20))!
    expect(originalDepois).toEqual(originalAntes)
  })

  it("validação: url obrigatória, chaves fora do whitelist, FK degenerada → 400", async () => {
    let res = await postRota(SLUG_BIBLIOTECA, 30, "remixar", { tema: "x" }, tokenAdminMg).expect(400)
    expect(String(res.body.message)).toContain("url é obrigatória")

    res = await postRota(SLUG_BIBLIOTECA, 30, "remixar", { url: 42 }, tokenAdminMg).expect(400)
    expect(String(res.body.message)).toContain("Valor inválido para url")

    res = await postRota(SLUG_BIBLIOTECA, 30, "remixar", { url: "u", hash: "x".repeat(64) }, tokenAdminMg).expect(400)
    expect(String(res.body.message)).toContain("Campo inválido: hash")

    await postRota(SLUG_BIBLIOTECA, 30, "remixar", { url: "u", campanhaId: -2 }, tokenAdminMg).expect(400)
    await postRota(SLUG_BIBLIOTECA, 30, "remixar", { url: "u", tags: 123 }, tokenAdminMg).expect(400)
  })

  it("asset de origem inexistente → 404 e NENHUM registro/audit novo", async () => {
    const assetsAntes = reusoMg.assets.length
    const audAntes = reusoMg.auditoria.length
    await postRota(SLUG_BIBLIOTECA, 999, "remixar", { url: "asset/x.png" }, tokenAdminMg).expect(404)
    expect(reusoMg.assets.length).toBe(assetsAntes)
    expect(reusoMg.auditoria.length).toBe(audAntes)
  })
})

// ============================================================================
// 3. Cadeia A→B→C via remix + GET cadeia
// ============================================================================

describe("GET /:slug/assets/:id/cadeia — rastreabilidade origem→...→asset", () => {
  it("critério: remix em cadeia A→B→C retorna [A,B,C] e cada derivado aponta para o anterior", async () => {
    const b = await postRota(SLUG_BIBLIOTECA, 30, "remixar", { url: "asset/80/b.png" }, tokenAdminMg).expect(201)
    const c = await postRota(SLUG_BIBLIOTECA, b.body.id as number, "remixar", { url: "asset/81/c.png" }, tokenAdminMg).expect(201)

    expect(b.body.assetOrigemId).toBe(30)
    expect(c.body.assetOrigemId).toBe(b.body.id)

    const res = await getCadeia(SLUG_BIBLIOTECA, c.body.id as number, tokenAdminMg).expect(200)
    expect(res.body.ciclo).toBe(false)
    expect(res.body.truncada).toBe(false)
    expect(res.body.total).toBe(3)
    expect(res.body.itens.map((e: { id: number }) => e.id)).toEqual([30, b.body.id, c.body.id])

    const elos = res.body.itens as Array<Record<string, unknown>>
    expect(elos[0]).toMatchObject({ id: 30, url: "asset/30/a.png", assetOrigemId: null, pecaOrigemId: null, jobId: 300 })
    expect(elos[1]).toMatchObject({ id: b.body.id, url: "asset/80/b.png", assetOrigemId: 30 })
    expect(elos[2]).toMatchObject({ id: c.body.id, url: "asset/81/c.png", assetOrigemId: b.body.id })
  })

  it("cadeia pré-sementada 41→42→43 → [41,42,43] com vínculos de peça; raiz sozinha → [raiz]", async () => {
    const res = await getCadeia(SLUG_BIBLIOTECA, 43, tokenAdminMg).expect(200)
    expect(res.body.itens.map((e: { id: number }) => e.id)).toEqual([41, 42, 43])
    const elos = res.body.itens as Array<Record<string, unknown>>
    expect(elos[0]).toMatchObject({ pecaOrigemId: 70, assetOrigemId: null })
    expect(elos[2]).toMatchObject({ pecaOrigemId: 71, assetOrigemId: 42 })

    const raiz = await getCadeia(SLUG_BIBLIOTECA, 41, tokenOperadorMg).expect(200)
    expect(raiz.body.itens.map((e: { id: number }) => e.id)).toEqual([41])
    expect(raiz.body).toMatchObject({ total: 1, ciclo: false, truncada: false })
  })

  it("ciclo corrupto 51↔52 não trava: caminhada para e sinaliza ciclo com elos únicos", async () => {
    const res = await getCadeia(SLUG_BIBLIOTECA, 51, tokenAdminMg).expect(200)
    expect(res.body.ciclo).toBe(true)
    const ids = (res.body.itens as Array<{ id: number }>).map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain(51)
  })

  it("auto-ciclo (asset apontando para si) → sinaliza ciclo sem repetir elo", async () => {
    const res = await getCadeia(SLUG_BIBLIOTECA, 55, tokenAdminMg).expect(200)
    expect(res.body.ciclo).toBe(true)
    expect(res.body.itens.map((e: { id: number }) => e.id)).toEqual([55])
  })

  it("ponteira órfã (origem inexistente) → truncada sinalizada, sem 500", async () => {
    const res = await getCadeia(SLUG_BIBLIOTECA, 60, tokenAdminMg).expect(200)
    expect(res.body).toMatchObject({ ciclo: false, truncada: true, total: 1 })
  })

  it("asset inexistente → 404", async () => {
    await getCadeia(SLUG_BIBLIOTECA, 999, tokenAdminMg).expect(404)
  })
})

// ============================================================================
// 4. Auth, tenancy e ids degenerados
// ============================================================================

describe("guards e tenancy das rotas de reuso", () => {
  it("sem token → 401 nos três pontos", async () => {
    await postRota(SLUG_BIBLIOTECA, 30, "referenciar", {}).expect(401)
    await postRota(SLUG_BIBLIOTECA, 30, "remixar", { url: "u" }).expect(401)
    await getCadeia(SLUG_BIBLIOTECA, 30).expect(401)
  })

  it("visualizador → 403 em remixar/referenciar/cadeia; operador → permitido", async () => {
    await postRota(SLUG_BIBLIOTECA, 30, "referenciar", {}, tokenVisualMg).expect(403)
    await postRota(SLUG_BIBLIOTECA, 30, "remixar", { url: "u" }, tokenVisualMg).expect(403)
    await getCadeia(SLUG_BIBLIOTECA, 30, tokenVisualMg).expect(403)
    await getCadeia(SLUG_BIBLIOTECA, 30, tokenOperadorMg).expect(200)
  })

  it("slug fora do projeto do token ou projeto sem biblioteca → 404", async () => {
    await postRota("outro-proj", 30, "referenciar", {}, tokenAdminMg).expect(404)
    await postRota("outro-proj", 30, "remixar", { url: "u" }, tokenAdminOutro).expect(404)
    await getCadeia("outro-proj", 30, tokenAdminOutro).expect(404)
  })

  it("id degenerado → 404 (mesma regra da escrita)", async () => {
    await postRota(SLUG_BIBLIOTECA, 0, "referenciar", {}, tokenAdminMg).expect(404)
    await request(app.getHttpServer())
      .post(`/api/${SLUG_BIBLIOTECA}/assets/abc/remixar`)
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${tokenAdminMg}`)
      .send({ url: "u" })
      .expect(404)
    await request(app.getHttpServer())
      .get(`/api/${SLUG_BIBLIOTECA}/assets/abc/cadeia`)
      .set("Authorization", `Bearer ${tokenAdminMg}`)
      .expect(404)
  })
})

// ============================================================================
// 5. Funções puras (corpo, merge, cadeia)
// ============================================================================

describe("montarCorpoRemix / montarBriefReferencia (validação pura)", () => {
  it("whitelists pinados", () => {
    expect([...CAMPOS_DE_REMIX_ASSETS]).toEqual(["url", "tema", "tags", "campanhaId", "pecaOrigemId"])
    expect([...CAMPOS_DE_REFERENCIA_ASSETS]).toEqual(["briefId"])
  })

  it("remix: normaliza url/tema/tags (CSV e lista), FKs numéricas e string", () => {
    const n = montarCorpoRemix({
      url: "  asset/1/x.png ",
      tema: "",
      tags: " a , b ,, a ",
      campanhaId: "12",
      pecaOrigemId: 3,
    })
    expect(n).toEqual({
      url: "asset/1/x.png",
      tema: null,
      tags: ["a", "b"],
      campanhaId: 12,
      pecaOrigemId: 3,
    })
  })

  it("remix: corpo ausente/nulo vira objeto vazio (→ 'url é obrigatória'); não-objeto → 400 'objeto'", () => {
    expect(() => montarCorpoRemix([])).toThrow(/objeto/)
    expect(() => montarCorpoRemix("abc")).toThrow(/objeto/)
    expect(() => montarCorpoRemix(undefined)).toThrow(/url é obrigatória/)
    expect(() => montarCorpoRemix(null)).toThrow(/url é obrigatória/)
    expect(() => montarCorpoRemix({})).toThrow(/url é obrigatória/)
    expect(() => montarCorpoRemix({ url: "u", jobId: 1 })).toThrow(/Campo inválido: jobId/)
    expect(() => montarCorpoRemix({ url: "u", pecaOrigemId: "1.5" })).toThrow(/peca_origem_id/)
  })

  it("referenciar: ausente/vazio → null; briefId numérico ou string limpa; resto 400", () => {
    expect(montarBriefReferencia(undefined)).toBeNull()
    expect(montarBriefReferencia(null)).toBeNull()
    expect(montarBriefReferencia({})).toBeNull()
    expect(montarBriefReferencia({ briefId: null })).toBeNull()
    expect(montarBriefReferencia({ briefId: "50" })).toBe(50)
    expect(() => montarBriefReferencia([])).toThrow(/objeto/)
    expect(() => montarBriefReferencia({ briefId: -1 })).toThrow(/brief_id/)
    expect(() => montarBriefReferencia({ x: 1 })).toThrow(/Campo inválido: x/)
  })
})

describe("mesclarReferenciasBrief (merge puro)", () => {
  it("nulo → objeto novo; preserva demais chaves; anexa sem substituir", () => {
    const em = "2026-12-05T20:00:00.000Z"
    const vazio = mesclarReferenciasBrief(null, 30, em)
    expect(vazio.overrides).toEqual({ referencias: [{ assetId: 30, em }] })
    expect(vazio.referencia).toEqual({ assetId: 30, em })

    const completo = mesclarReferenciasBrief(
      { imagem: { prompt: "p" }, referencias: [{ assetId: 1, em: "antes" }] },
      31,
      em,
    )
    expect(completo.overrides.imagem).toEqual({ prompt: "p" })
    expect(completo.overrides.referencias).toEqual([
      { assetId: 1, em: "antes" },
      { assetId: 31, em },
    ])
  })

  it("overrides não-objeto (array/string/número) e referencias não-lista → 409", () => {
    expect(() => mesclarReferenciasBrief(["x"], 1, "em")).toThrow(/não é um objeto/)
    expect(() => mesclarReferenciasBrief("texto", 1, "em")).toThrow(/não é um objeto/)
    expect(() => mesclarReferenciasBrief(7, 1, "em")).toThrow(/não é um objeto/)
    expect(() => mesclarReferenciasBrief({ referencias: "abc" }, 1, "em")).toThrow(/não é uma lista/)
    expect(() => mesclarReferenciasBrief({ referencias: {} }, 1, "em")).toThrow(/não é uma lista/)
  })
})

describe("caminharCadeiaAssets (caminhada pura com guarda de ciclo e teto)", () => {
  const elo = (id: number, assetOrigemId: number | null): LinhaAsset => ({
    id,
    tipo: "imagem",
    url: `asset/${String(id)}/x.png`,
    hash: null,
    tags: null,
    origem: "upload",
    jobId: null,
    pecaOrigemId: null,
    tema: null,
    campanhaId: null,
    assetOrigemId,
    criadoEm: "2026-12-01T00:00:00.000Z",
    agenteId: null,
  })

  const loaderDe = (map: Map<number, LinhaAsset>) => async (id: number) =>
    map.get(id) ?? null

  it("A→B→C: [A,B,C] origem-primeiro, sem flags", async () => {
    const map = new Map([
      [1, elo(1, null)],
      [2, elo(2, 1)],
      [3, elo(3, 2)],
    ])
    const r: ResultadoCadeiaAssets = await caminharCadeiaAssets(map.get(3)!, loaderDe(map))
    expect(r.itens.map((e) => e.id)).toEqual([1, 2, 3])
    expect(r).toMatchObject({ total: 3, ciclo: false, truncada: false })
    expect(r.teto).toBe(CADEIA_TETO_SALTOS)
  })

  it("ciclo A→B→A para por visitados (não pela força bruta do teto) e sinaliza", async () => {
    const map = new Map([
      [1, elo(1, 2)],
      [2, elo(2, 1)],
    ])
    const r = await caminharCadeiaAssets(map.get(1)!, loaderDe(map))
    expect(r.ciclo).toBe(true)
    expect(r.truncada).toBe(false)
    expect(r.itens.map((e) => e.id)).toEqual([2, 1]) // sem elos repetidos
  })

  it("teto: 60 nós param em `teto` saltos com truncada=true e no máximo teto+1 elos", async () => {
    const map = new Map<number, LinhaAsset>()
    for (let i = 1; i <= 60; i += 1) map.set(i, elo(i, i === 1 ? null : i - 1))
    const r = await caminharCadeiaAssets(map.get(60)!, loaderDe(map))
    expect(r.truncada).toBe(true)
    expect(r.ciclo).toBe(false)
    expect(r.total).toBeLessThanOrEqual(CADEIA_TETO_SALTOS + 1)
    expect(r.total).toBeGreaterThan(CADEIA_TETO_SALTOS - 1)
    // teto explícito menor também funciona (caminhada parametrizável)
    const curto = await caminharCadeiaAssets(map.get(60)!, loaderDe(map), 2)
    expect(curto).toMatchObject({ truncada: true, total: 3 })
  })

  it("ponteira para asset inexistente → truncada (dado corrompido não vira 500)", async () => {
    const map = new Map([[5, elo(5, 9)]])
    const r = await caminharCadeiaAssets(map.get(5)!, loaderDe(map))
    expect(r).toMatchObject({ total: 1, ciclo: false, truncada: true })
  })
})

// ============================================================================
// 6. MySQL — SQL pinada e semântica (executor fake, sem banco)
// ============================================================================

describe("ReusoAssetsMySql (SQL + composição da escrita)", () => {
  const fakeExecutor = (
    responder: (sql: string, params: readonly unknown[]) => readonly [unknown, unknown],
  ) => {
    const chamadas: Array<{ sql: string; params: readonly unknown[] }> = []
    const executor = {
      execute: (sql: string, params: readonly unknown[] = []) => {
        chamadas.push({ sql, params })
        return Promise.resolve(responder(sql, params) as unknown as [unknown[], unknown])
      },
    }
    return { reuso: new ReusoAssetsMySql(executor), chamadas }
  }
  it("SQLs fixos: prompt do job, brief por id, UPDATE parametrizado do JSON", () => {
    expect(SQL_PROMPT_FINAL_DO_JOB).toBe("SELECT prompt_final FROM jobs WHERE id = ? LIMIT 1")
    expect(SQL_BRIEF_POR_ID).toContain("SELECT id, modelo_overrides FROM briefs WHERE id = ?")
    expect(SQL_ATUALIZAR_MODELO_OVERRIDES_BRIEF).toBe(
      "UPDATE briefs SET modelo_overrides = ? WHERE id = ?",
    )
    // nenhuma INSERT/DELETE em jobs ou pecas existe na superfície (critério
    // estrutural): as SQL de asset são as MESMAS da subtarefa 3 (composição).
    expect(SQL_INSERIR_ASSET).toContain("INSERT INTO assets")
  })

  it("promptFinalDoJob: linha com prompt → texto; sem linha/string vazia → null", async () => {
    const { reuso, chamadas } = fakeExecutor(() => [[{ prompt_final: "prompt!" }], []])
    expect(await reuso.promptFinalDoJob(300)).toBe("prompt!")
    expect(chamadas[0]).toEqual({ sql: SQL_PROMPT_FINAL_DO_JOB, params: [300] })

    const vazio = fakeExecutor(() => [[], []])
    expect(await vazio.reuso.promptFinalDoJob(301)).toBeNull()

    const emBranco = fakeExecutor(() => [[{ prompt_final: "" }], []])
    expect(await emBranco.reuso.promptFinalDoJob(302)).toBeNull()
  })

  it("obterBrief: JSON parseado (mysql2) e string JSON; ilegível segue cru p/ o merge decidir", async () => {
    const obj = fakeExecutor(() => [[{ id: 50, modelo_overrides: { tts: 9 } }], []])
    expect(await obj.reuso.obterBrief(50)).toEqual({ id: 50, modeloOverrides: { tts: 9 } })

    const str = fakeExecutor(() => [[{ id: 50, modelo_overrides: '{"tts":9}' }], []])
    expect(await str.reuso.obterBrief(50)).toEqual({ id: 50, modeloOverrides: { tts: 9 } })

    expect(comoValorJsonBrief("não-json")).toBe("não-json")
    expect(comoValorJsonBrief(null)).toBeNull()

    const ausente = fakeExecutor(() => [[], []])
    expect(await ausente.reuso.obterBrief(999)).toBeNull()
  })

  it("atualizarModeloOverridesBrief: body JSON-stringified + id; affectedRows decide", async () => {
    const { reuso, chamadas } = fakeExecutor(() => [{ affectedRows: 1 }, []])
    await expect(
      reuso.atualizarModeloOverridesBrief(50, { referencias: [{ assetId: 30, em: "e" }] }),
    ).resolves.toBe(true)
    expect(chamadas[0]).toEqual({
      sql: SQL_ATUALIZAR_MODELO_OVERRIDES_BRIEF,
      params: [JSON.stringify({ referencias: [{ assetId: 30, em: "e" }] }), 50],
    })

    const zero = fakeExecutor(() => [{ affectedRows: 0 }, []])
    await expect(zero.reuso.atualizarModeloOverridesBrief(51, {})).resolves.toBe(false)

    expect(overridesParaSql({ a: 1 })).toBe('{"a":1}')
  })

  it("composição: obterAsset/inserirAsset/registrarAudit usam a MESMA SQL da escrita", async () => {
    const { reuso, chamadas } = fakeExecutor((sql) => {
      if (sql === SQL_ASSET_POR_ID) return [[{ id: 30, url: "asset/30/a.png" }], []]
      if (sql === SQL_INSERIR_ASSET) return [{ insertId: 77 }, []]
      return [[], []]
    })
    await reuso.obterAsset(30)
    await reuso.inserirAsset({
      tipo: null,
      url: "asset/77/novo.png",
      hash: null,
      tags: ["x"],
      origem: null,
      jobId: null,
      pecaOrigemId: null,
      tema: null,
      campanhaId: null,
      assetOrigemId: 30,
    })
    await reuso.registrarAudit({ ator: "a", acao: "asset_remixado", entidade: "assets", entidadeId: 77 })

    const paths = chamadas.map((c) => c.sql)
    expect(paths[0]).toBe(SQL_ASSET_POR_ID)
    expect(paths[1]).toBe(SQL_INSERIR_ASSET)
    const insert = chamadas[1]
    expect(insert?.params).toEqual([null, "asset/77/novo.png", null, '["x"]', null, null, null, null, null, 30])
    expect(paths[paths.length - 1]).toBe(SQL_INSERIR_AUDIT_LOG)
  })
})

// ============================================================================
// 7. Wiring e anti-shadowing das rotas novas
// ============================================================================

describe("wiring do reuso no AssetsModule", () => {
  const handler = (nome: string) => {
    const proto = AssetsReusoController.prototype as unknown as Record<string, object>
    const alvo = proto[nome]
    if (!alvo) throw new Error(`handler ausente: ${nome}`)
    return alvo
  }

  it("routes pinadas: 4 segmentos sob :slug, métodos e @HttpCode corretos", () => {
    expect(Reflect.getMetadata("path", handler("referenciar"))).toBe(":slug/assets/:id/referenciar")
    expect(Reflect.getMetadata("method", handler("referenciar"))).toBe(1) // POST
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler("referenciar"))).toBe(200)
    expect(Reflect.getMetadata("path", handler("remixar"))).toBe(":slug/assets/:id/remixar")
    expect(Reflect.getMetadata("method", handler("remixar"))).toBe(1) // POST (201 default)
    expect(Reflect.getMetadata("path", handler("cadeia"))).toBe(":slug/assets/:id/cadeia")
    expect(Reflect.getMetadata("method", handler("cadeia"))).toBe(0) // GET
  })

  it("AssetsModule registra o controller de reuso e o resolvedor do token", () => {
    const controllers = (Reflect.getMetadata("controllers", AssetsModule) ?? []) as unknown[]
    expect(controllers).toContain(AssetsReusoController)
    const providers = (Reflect.getMetadata("providers", AssetsModule) ?? []) as unknown[]
    expect(providers.some((p) => (p as { provide?: unknown }).provide === ASSETS_REUSO_RESOLVEDOR)).toBe(true)
  })

  it("roles da classe: admin/gerente/operador (visualizador fora)", () => {
    const roles = Reflect.getMetadata("roles", AssetsReusoController) as string[]
    expect(roles).toEqual(["admin", "gerente", "operador"])
  })

  it("criarResolvedorReusoAssetsPadrao exige projetoId válido", async () => {
    const resolvedor = criarResolvedorReusoAssetsPadrao({
      obter: async () => ({}),
    } as never)
    await expect(resolvedor.paraProjeto(0)).rejects.toThrow(/projetoId inválido/)
  })
})
