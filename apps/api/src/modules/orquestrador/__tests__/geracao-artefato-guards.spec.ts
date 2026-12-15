// @vitest-environment node
/**
 * F-UI-2 — GET /api/geracao/pecas/:id/artefato sob os guards REAIS do
 * GeracaoController (ChaveApiKeyNegadaGuard + JwtAuthGuard +
 * ProjectScopeGuard + RolesGuard) + o caminho feliz HTTP com driver local.
 *
 * - sem token → 401; com x-api-key → 403 (chave de agente é negada antes do
 *   JWT — gatilho/leitura de geração é humano);
 * - JWT de projeto SEM vínculo (resolveScope → undefined) → 403: negação
 *   cross-projeto;
 * - JWT do projeto certo (perfil admin) + driver local → 200 com
 *   Content-Type image/png, Cache-Control private e bytes intactos;
 *   peca inexistente → 404 com corpo padrão.
 *
 * Sem MySQL: AUTH_REPOSITORY fake; storage local em pasta do worktree.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Readable } from "node:stream"
import { Test } from "@nestjs/testing"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { ChaveApiKeyNegadaGuard } from "../../../common/guards/chave-api-key-negada.guard"
import { Reflector } from "@nestjs/core"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { GeracaoController } from "../geracao.controller"
import { GeracaoService } from "../geracao.service"
import { StorageService } from "../../storage/storage.service"
import type { EnvService } from "../../../config/env.service"

const PROJETO = 8709
const SECRET = "***"

let RAIZ = ""
let diretorio = ""

/** Bytes determinísticos "como PNG" gravados no driver local. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("arte-fake-1280x720", "utf8"),
])

interface PecaFake {
  id: number
  artefinalUrl: string | null
  thumbnailUrl: string | null
}
let pecas: PecaFake[] = []

function envFake(dir: string): EnvService {
  return {
    storageDriver: "local",
    storageDir: dir,
    storageMaxBytes: 500 * 1024 * 1024,
    storagePartBytes: 16 * 1024 * 1024,
    storagePresignedTtlSegundos: 3600,
  } as unknown as EnvService
}

function token(projetoId: number): string {
  return new JwtService({ secret: SECRET }).sign({
    sub: 7,
    projetoId,
    perfil: "admin",
  })
}

let app: INestApplication

beforeAll(async () => {
  RAIZ = resolve(__dirname, "../.tmp-test/artefato-guards")
  await rm(RAIZ, { recursive: true, force: true }).catch(() => undefined)
  await mkdir(RAIZ, { recursive: true })
  diretorio = await mkdtemp(join(RAIZ, "local-"))

  // Grava o artefato no driver local (mesma chave que a peça referencia).
  const storage = new StorageService(envFake(diretorio))
  const meta = await storage.storage.put(
    "asset/1/arte.png",
    Readable.from([PNG]),
    { contentType: "image/png" },
  )
  expect(meta.byteSize).toBe(PNG.length)

  pecas = [{ id: 10, artefinalUrl: "asset/1/arte.png", thumbnailUrl: null }]

  const service = {
    artefatoPeca: async (args: { projetoId: number; pecaId: number; tipo?: "thumbnail" }) => {
      // Espelha a semântica de escopo do GeracaoService real: peça de outro
      // projeto não existe (o repo é por projeto).
      if (args.projetoId !== PROJETO) {
        const { NotFoundException } = await import("@nestjs/common")
        throw new NotFoundException("peça não encontrada")
      }
      const peca = pecas.find((p) => p.id === args.pecaId)
      if (!peca) {
        const { NotFoundException } = await import("@nestjs/common")
        throw new NotFoundException("peça não encontrada")
      }
      const chave = args.tipo === "thumbnail" ? peca.thumbnailUrl : (peca.artefinalUrl ?? peca.thumbnailUrl)
      if (!chave) {
        const { NotFoundException } = await import("@nestjs/common")
        throw new NotFoundException("peça sem artefato")
      }
      const { validarChave } = await import("@biblioteca-global/storage")
      validarChave(chave)
      return await storage.baixar(chave)
    },
  } as unknown as GeracaoService

  const moduleRef = await Test.createTestingModule({
    // JwtAuthGuard consome JwtService via token de módulo — JwtModule com o
    // MESMO secret dos tokens da spec (guard real, sem mock).
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [GeracaoController],
    providers: [
      Reflector,
      { provide: GeracaoService, useValue: service },
      {
        provide: AUTH_REPOSITORY,
        useValue: {
          resolveScope: async (_sub: number, projetoId: number) =>
            projetoId === PROJETO
              ? {
                  usuario: { id: 7, nome: "Admin", username: "admin" },
                  projeto: { id: PROJETO, perfil: "admin" },
                }
              : undefined,
        },
      },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()
})

afterAll(async () => {
  await app?.close()
  await rm(RAIZ, { recursive: true, force: true }).catch(() => undefined)
})

describe("GET /api/geracao/pecas/:id/artefato — guards reais do GeracaoController", () => {
  it("sem JWT → 401 (corpo de erro padrão)", async () => {
    const r = await request(app.getHttpServer()).get("/api/geracao/pecas/10/artefato")
    expect(r.status).toBe(401)
    expect(r.body).toHaveProperty("message")
  })

  it("com x-api-key → 403 ANTES do JWT (ChaveApiKeyNegadaGuard)", async () => {
    const r = await request(app.getHttpServer())
      .get("/api/geracao/pecas/10/artefato")
      .set("x-api-key", "chave-de-agente-qualquer")
    expect(r.status).toBe(403)
  })

  it("JWT de projeto sem vínculo (cross-projeto) → 403 (ProjectScopeGuard)", async () => {
    const r = await request(app.getHttpServer())
      .get("/api/geracao/pecas/10/artefato")
      .set("Authorization", `Bearer ${token(9999)}`)
    expect(r.status).toBe(403)
  })

  it("JWT do projeto 8709 → 200 image/png com Cache-Control private e bytes intactos", async () => {
    const r = await request(app.getHttpServer())
      .get("/api/geracao/pecas/10/artefato")
      .set("Authorization", `Bearer ${token(PROJETO)}`)
      .buffer()
      .parse((res, cb) => {
        const partes: Buffer[] = []
        res.on("data", (p: Buffer) => partes.push(p))
        res.on("end", () => cb(null, Buffer.concat(partes)))
      })
    expect(r.status).toBe(200)
    expect(r.headers["content-type"]).toContain("image/png")
    expect(r.headers["cache-control"]).toContain("private")
    expect(r.headers["cache-control"]).not.toContain("public")
    expect(Number(r.headers["content-length"])).toBe(PNG.length)
    expect(Buffer.from(r.body)).toEqual(PNG)
  })

  it("peça sem arte no projeto → 404 com corpo padrão (sem vazar chave interna)", async () => {
    const r = await request(app.getHttpServer())
      .get("/api/geracao/pecas/999/artefato")
      .set("Authorization", `Bearer ${token(PROJETO)}`)
    expect(r.status).toBe(404)
    expect(r.body).toHaveProperty("message")
    expect(JSON.stringify(r.body)).not.toContain("asset/")
  })

  it("rota é somente leitura: nenhum endpoint novo emite presigned (chaves servidas são bytes)", async () => {
    // A resposta é o próprio binário — jamais uma URL assinada.
    const r = await request(app.getHttpServer())
      .get("/api/geracao/pecas/10/artefato?tipo=thumbnail")
      .set("Authorization", `Bearer ${token(PROJETO)}`)
    expect(r.status).toBe(404) // thumbnail null na peça → 404, nunca URL.
    expect(typeof r.body).not.toBe("string") // sem string de presigned URL
  })
})
