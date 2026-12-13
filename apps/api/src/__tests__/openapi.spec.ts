// @vitest-environment node
/**
 * e2e anti-drift do OpenAPI (macro #11, posição 12/14, subtarefa 3 —
 * REQ-NF-007/UC-10).
 *
 * O documento é gerado no bootstrap real (`registrarOpenApi` sobre o
 * AppModule completo — mesmas metadatas que o roteador do Nest usa), então
 * este spec prova três coisas:
 *
 * 1. `GET /api/openapi.json` responde 200 com JSON válido e igual ao
 *    documento gerado (critério de aceite);
 * 2. o documento contém os paths da facade de agente com seus verbos, o
 *    securityScheme `apiKey` (header `x-api-key`) e a referência de security
 *    em cada operação da facade;
 * 3. ANTI-DRIFT: cada rota declarada no AgenteApiController (metadatas Nest
 *    reais, lidas via Reflect) existe no documento com path+verbo. Se alguém
 *    renomear/removeir uma rota da facade sem refletir isso na documentação,
 *    este teste falha.
 *
 * A UI (`/api/docs`) é verificada com `ui: true` (modo dev); em produção o
 * registro da UI é desligado no main.ts.
 */
import "reflect-metadata"

// Envs que só existem no compose (PSP_*): defaults para rodar em qualquer
// worktree/gate (mesmo padrão do smoke test de DI do AppModule).
process.env.PSP_PROVIDER ??= "mercadopago"
process.env.PSP_API_URL ??= "https://api.mercadopago.com"
process.env.PSP_TIMEOUT_MS ??= "10000"
// JWT_SECRET idem: o AuthModule exige o segredo no compile; valor fictício
// só para o teste (nunca usado para assinar token real).
process.env.JWT_SECRET ??= "jwt-secret-ficticio-de-teste"
// MYSQL_* idem: o DatabaseModule cria o pool no compile (conexão é lazy —
// nenhum banco real é tocado por este teste).
process.env.MYSQL_HOST ??= "127.0.0.1"
process.env.MYSQL_PORT ??= "3306"
process.env.MYSQL_USER ??= "usuario-ficticio-de-teste"
process.env.MYSQL_PASSWORD ??= "senha-ficticia-de-teste"
process.env.MYSQL_DATABASE ??= "banco-ficticio-de-teste"

import { type INestApplication } from "@nestjs/common"
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants"
import { RequestMethod } from "@nestjs/common/enums"
import { Test } from "@nestjs/testing"
import request from "supertest"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { AppModule } from "../app.module"
import { configureApp } from "../bootstrap"
import { AgenteApiController } from "../modules/agenteapi/agenteapi.controller"
import {
  CAMINHO_DOCUMENTO,
  CAMINHO_UI,
  SCHEME_API_KEY,
  SCHEME_JWT,
  registrarOpenApi,
} from "../openapi"

const VERBO: Record<number, string> = {
  [RequestMethod.GET]: "get",
  [RequestMethod.POST]: "post",
  [RequestMethod.PUT]: "put",
  [RequestMethod.DELETE]: "delete",
  [RequestMethod.PATCH]: "patch",
  [RequestMethod.OPTIONS]: "options",
  [RequestMethod.HEAD]: "head",
  [RequestMethod.ALL]: "all",
}

/** Converte path de rota Nest (`jobs/:id`) em path OpenAPI (`/api/jobs/{id}`). */
function paraOpenApi(prefixoController: string, pathMetodo: string): string {
  const caminho = [prefixoController, pathMetodo]
    .filter(Boolean)
    .join("/")
    .replace(/\/+/g, "/")
    .split("/")
    .map((seg) => (seg.startsWith(":") ? `{${seg.slice(1)}}` : seg))
    .join("/")
  return `/api${caminho.startsWith("/") ? caminho : `/${caminho}`}`
}

function rotasDoController(ctor: { prototype: object }): Array<{ verbo: string; path: string }> {
  const prefixo = String(Reflect.getMetadata(PATH_METADATA, ctor) ?? "")
  const rotas: Array<{ verbo: string; path: string }> = []
  const proto = ctor.prototype as Record<string, unknown>
  for (const nome of Object.getOwnPropertyNames(proto)) {
    if (nome === "constructor") continue
    const metodo = proto[nome]
    if (typeof metodo !== "function") continue
    const path = Reflect.getMetadata(PATH_METADATA, metodo)
    const verbo = Reflect.getMetadata(METHOD_METADATA, metodo)
    if (typeof path !== "string" || typeof verbo !== "number") continue
    rotas.push({ verbo: VERBO[verbo] ?? String(verbo), path: paraOpenApi(prefixo, path) })
  }
  return rotas
}

type OperacaoDoc = Record<string, unknown> & {
  security?: Array<Record<string, unknown>>
  parameters?: Array<{ in: string; name: string; required?: boolean }>
  requestBody?: { content?: Record<string, { schema?: unknown }> }
}

describe("OpenAPI — documento publicado da API de agentes (subtarefa 3)", () => {
  let app: INestApplication
  let doc: {
    openapi: string
    info: { title?: string }
    paths: Record<string, Record<string, OperacaoDoc>>
    components?: { securitySchemes?: Record<string, Record<string, unknown>> }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    // ui:true simula ambiente de dev (main.ts passa !env.isProduction).
    doc = registrarOpenApi(app, { ui: true }) as unknown as typeof doc
    await app.init()
  }, 120_000)

  afterAll(async () => {
    await app?.close()
  })

  // ── critério 1: endpoint publicado ────────────────────────────────────────

  it("GET /api/openapi.json responde 200 com JSON válido e igual ao documento gerado", async () => {
    const res = await request(app.getHttpServer()).get(CAMINHO_DOCUMENTO).expect(200)
    expect(res.body).toBeTypeOf("object")
    expect(res.body.openapi).toMatch(/^3\./)
    expect(res.body.info?.title).toBeTruthy()
    expect(res.body).toEqual(doc)
  })

  it("GET /api/docs (UI swagger) responde 200 em modo dev", async () => {
    const res = await request(app.getHttpServer()).get(`${CAMINHO_UI}`).expect(200)
    expect(String(res.text).toLowerCase()).toContain("swagger")
  })

  // ── critério 2: securityScheme + paths da facade ─────────────────────────

  it("documento define securityScheme apiKey (header x-api-key) e o scheme jwt", () => {
    const schemes = doc.components?.securitySchemes
    expect(schemes?.[SCHEME_API_KEY]).toMatchObject({
      type: "apiKey",
      name: "x-api-key",
      in: "header",
    })
    expect(schemes?.[SCHEME_JWT]).toMatchObject({ type: "http", scheme: "bearer" })
  })

  it("documento contém os paths da facade de agente com os verbos corretos", () => {
    const esperadas: Array<[string, string]> = [
      ["post", "/api/briefs"],
      ["get", "/api/jobs"],
      ["get", "/api/jobs/{id}"],
      ["patch", "/api/jobs/{id}"],
      ["get", "/api/artefatos"],
      ["get", "/api/artefatos/stat"],
    ]
    for (const [verbo, path] of esperadas) {
      expect(doc.paths[path]?.[verbo], `facade ${verbo} ${path} sumiu do documento`).toBeDefined()
    }
    // nada de escrita de aprovação/publicação na facade (escopo: NÃO ENTRA)
    expect(doc.paths["/api/briefs"]?.patch).toBeUndefined()
    expect(doc.paths["/api/aprovacao"]).toBeUndefined()
  })

  it("toda operação da facade declara a securityScheme api-key", () => {
    for (const { verbo, path } of rotasDoController(AgenteApiController)) {
      const op = doc.paths[path]?.[verbo]
      expect(op, `${verbo} ${path} ausente do documento`).toBeDefined()
      expect(
        op?.security,
        `${verbo} ${path} sem security api-key`,
      ).toContainEqual({ [SCHEME_API_KEY]: [] })
    }
  })

  it("POST /api/briefs e PATCH /api/jobs/{id} documentam corpo; queries e header também", () => {
    const post = doc.paths["/api/briefs"]?.post
    expect(post?.requestBody?.content?.["application/json"]?.schema).toBeDefined()
    const patch = doc.paths["/api/jobs/{id}"]?.patch
    expect(patch?.requestBody?.content?.["application/json"]?.schema).toBeDefined()
    const listarJobs = doc.paths["/api/jobs"]?.get
    const nomes = (listarJobs?.parameters ?? []).map((p) => p.name)
    expect(nomes).toEqual(expect.arrayContaining(["status", "briefId", "limite"]))
    const stat = doc.paths["/api/artefatos/stat"]?.get
    expect((stat?.parameters ?? []).some((p) => p.name === "chave" && p.in === "query")).toBe(true)
    // header x-api-key documentado (class-level @ApiHeader)
    expect(
      (post?.parameters ?? []).some((p) => p.in === "header" && p.name === "x-api-key"),
    ).toBe(true)
  })

  it("principais rotas CRUD do projeto estão no documento com security jwt", () => {
    const lista = doc.paths["/api/{slug}/{resource}"]
    expect(lista?.get).toBeDefined()
    expect(lista?.post).toBeDefined()
    const item = doc.paths["/api/{slug}/{resource}/{id}"]
    expect(item?.get).toBeDefined()
    expect(item?.put).toBeDefined()
    expect(item?.delete).toBeDefined()
    expect(lista?.get?.security).toContainEqual({ [SCHEME_JWT]: [] })
  })

  // ── critério 3: anti-drift estrutural ────────────────────────────────────

  it("anti-drift: cada rota real do AgenteApiController existe no documento (path+verbo)", () => {
    const rotas = rotasDoController(AgenteApiController)
    // proteção extra: se o scan do controller quebrar (ex.: controller sem
    // decorators HTTP), o teste não pode passar "vazio".
    expect(rotas.length).toBeGreaterThanOrEqual(6)
    for (const { verbo, path } of rotas) {
      expect(
        doc.paths[path]?.[verbo],
        `rota da facade fora do documento: ${verbo.toUpperCase()} ${path}`,
      ).toBeDefined()
    }
  })
})
