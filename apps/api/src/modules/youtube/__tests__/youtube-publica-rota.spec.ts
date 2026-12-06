// @vitest-environment node
/**
 * Teste de contrato da rota POST /api/youtube/publicar (macro #13, tarefa
 * 13 — subtarefa 3, REQ-F-026): upload 100% server-side.
 *
 * Stack HTTP real do Nest (mesma família de `marcar-publicado.spec.ts`)
 * sobre o `UploaderService` com dependências fake — prova o CONTRATO da
 * rota: corpo aceita SOMENTE `publicacaoId`; nenhum arquivo, token ou
 * metadado trafega no request/response; guards reais (JWT + escopo +
 * roles admin); erros de domínio → HTTP estático (404/409/429/502).
 */
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Readable } from "node:stream"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { StorageService } from "../../storage/storage.service"
import { FluxoService } from "../../fluxo/fluxo.service"
import { RealtimeService } from "../../realtime/realtime.service"
import { YoutubeOAuthService } from "../youtube-oauth.service"
import { YoutubePublicaController } from "../youtube-publica.controller"
import { UploaderService } from "../uploader.service"
import { ErroQuotaInsuficiente, YOUTUBE_UPLOAD_TRANSPORTE } from "../youtube-uploader-tipos"
import { YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR } from "../youtube-uploader.repositorio"
import type { RepositorioUploader } from "../youtube-uploader.repositorio"

// ── fakes ───────────────────────────────────────────────────────────────────

const ADMIN_ID = 1
const PROJETO_A = 10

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
        projeto: { id: projetoId, nome: `p${projetoId}`, slug: `p${projetoId}`, perfil: "admin" as const },
      }
    }
    return undefined
  },
}

/** Repositório fake com UMA publicação agendada canônica. */
class RepoFake implements RepositorioUploader {
  audits: { acao: string }[] = []
  async obterPublicacao(id: number) {
    return id === 501 ? { id: 501, pecaId: 71, canalId: 9, status: "agendada", tentativas: 0 } : null
  }
  async obterPeca(id: number) {
    return id === 71
      ? {
          id: 71,
          briefId: 5,
          rev: 2,
          status: "agendada",
          artefinalUrl: "peca/71/rev/2/video.mp4",
          thumbnailUrl: null,
          metadados: { titulo: "Peça", descricao: "Desc", tags: ["a"] },
        }
      : null
  }
  async obterCanal(id: number) {
    return id === 9 ? { id: 9, tipo: "youtube", contaId: 3 } : null
  }
  async aplicarPublicacaoSucesso(args: { publicacaoId: number; videoId: string; urlPublicada: string }) {
    this.audits.push({ acao: "publicacao_youtube_publicada" })
    void args
    return { gravado: true }
  }
  async aplicarFalhaPublish(args: { publicacaoId: number; motivo: string }) {
    this.audits.push({ acao: "publicacao_youtube_falhou" })
    void args
    return { gravado: true, tentativas: 1, esgotada: false }
  }
  async registrarAudit(evento: { acao: string }) {
    this.audits.push({ acao: evento.acao })
  }
}

const repo = new RepoFake()
const resolvedor = {
  async paraProjeto(projetoId: number) {
    if (projetoId !== PROJETO_A) throw new Error("projeto fora do escopo")
    return repo
  },
}

class StorageFake {
  async baixar(chave: string) {
    if (chave !== "peca/71/rev/2/video.mp4") throw new Error(`chave inesperada: ${chave}`)
    return { meta: { chave, byteSize: 5 }, stream: Readable.from([Buffer.from([1, 2, 3, 4, 5])]) }
  }
  async listar() {
    return [{ chave: "peca/71/rev/2/video.mp4" }]
  }
}

const oauthFake = {
  async getValidAccessToken() {
    return "tok-fake-server-side"
  },
}

const transporteFake = {
  async uploadVideo() {
    return { status: 200, corpo: { id: "dQw4w9WgXcQ" }, headers: {} }
  },
  async requestJson() {
    return { status: 200, corpo: {}, headers: {} }
  },
  async getJson() {
    return { status: 200, corpo: {}, headers: { "x-youtube-quota-remaining": "9000" } }
  },
}

const fluxoFake = {
  async transicaoPublicador() {
    return { pecaId: 71, de: "agendada", para: "publicada", rev: 2, status: "publicada", custoAcumuladoCentavos: 0 }
  },
}

const realtimeFake = { publicar() {} }

// ── harness ─────────────────────────────────────────────────────────────────

const SECRET = "se…e-spec"
let app: INestApplication
let tokenAdmin = ""

const rota = "/api/youtube/publicar"

function chamar(body: object, tk = tokenAdmin) {
  return request(app.getHttpServer()).post(rota).set("Authorization", `Bearer ${tk}`).send(body)
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [YoutubePublicaController],
    providers: [
      UploaderService,
      { provide: AUTH_REPOSITORY, useValue: authFake },
      { provide: StorageService, useValue: new StorageFake() },
      { provide: YoutubeOAuthService, useValue: oauthFake },
      { provide: FluxoService, useValue: fluxoFake },
      { provide: YOUTUBE_UPLOAD_TRANSPORTE, useValue: transporteFake },
      { provide: YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: RealtimeService, useValue: realtimeFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  const jwt = app.get(JwtService)
  tokenAdmin = await jwt.signAsync({ sub: ADMIN_ID, projetoId: PROJETO_A, perfil: "admin" })
})

afterAll(async () => {
  await app.close()
})

describe("POST /api/youtube/publicar — contrato server-side (subtarefa 3)", () => {
  it("corpo válido: publica e responde SOMENTE metadados (sem token/arquivo)", async () => {
    const res = await chamar({ publicacaoId: 501 })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      publicacaoId: 501,
      pecaId: 71,
      videoId: "dQw4w9WgXcQ",
      urlPublicada: "https://youtu.be/dQw4w9WgXcQ",
    })
    const json = JSON.stringify(res.body)
    expect(json).not.toContain("tok-")
    expect(json).not.toContain("Bearer")
    expect(json).not.toContain("peca/71")
  })

  it("campos extras no corpo (token/arquivo) são ignorados — contrato mínimo", async () => {
    const res = await chamar({ publicacaoId: 501, accessToken: "***", arquivo: "x.mp4" })
    expect(res.status).toBe(201)
    expect(JSON.stringify(res.body)).not.toContain("tok-")
    expect(JSON.stringify(res.body)).not.toContain("x.mp4")
  })

  it("publicacaoId ausente/inválido → 400 antes de qualquer efeito", async () => {
    const semId = await chamar({})
    expect(semId.status).toBe(400)
    const invalido = await chamar({ publicacaoId: "abc" })
    expect(invalido.status).toBe(400)
  })

  it("publicação inexistente → 404 estático", async () => {
    const res = await chamar({ publicacaoId: 999 })
    expect(res.status).toBe(404)
    expect(res.body.codigo).toBe("nao_encontrado")
  })

  it("quota insuficiente → 429 (falha imediata, sem retry)", async () => {
    const transporteQuota = {
      ...transporteFake,
      getJson: async () => ({
        status: 200,
        corpo: {},
        headers: { "x-youtube-quota-remaining": "100" },
      }),
    }
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: SECRET })],
      controllers: [YoutubePublicaController],
      providers: [
          UploaderService,
        { provide: AUTH_REPOSITORY, useValue: authFake },
        { provide: StorageService, useValue: new StorageFake() },
        { provide: YoutubeOAuthService, useValue: oauthFake },
        { provide: FluxoService, useValue: fluxoFake },
        { provide: YOUTUBE_UPLOAD_TRANSPORTE, useValue: transporteQuota },
        { provide: YOUTUBE_UPLOADER_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
        { provide: RealtimeService, useValue: realtimeFake },
      ],
    }).compile()
    const appQuota = moduleRef.createNestApplication()
    configureApp(appQuota)
    await appQuota.init()
    const jwt = appQuota.get(JwtService)
    const tk = await jwt.signAsync({ sub: ADMIN_ID, projetoId: PROJETO_A, perfil: "admin" })
    const res = await request(appQuota.getHttpServer()).post(rota).set("Authorization", `Bearer ${tk}`).send({ publicacaoId: 501 })
    expect(res.status).toBe(429)
    expect(res.body.codigo).toBe("quota_insuficiente")
    await appQuota.close()
  })

  it("sem token (401) e com chave de API (403) — guards reais", async () => {
    const semToken = await request(app.getHttpServer()).post(rota).send({ publicacaoId: 501 })
    expect(semToken.status).toBe(401)
    const comApiKey = await request(app.getHttpServer())
      .post(rota)
      .set("Authorization", `Bearer ${tokenAdmin}`)
      .set("x-api-key", "chave-qualquer")
      .send({ publicacaoId: 501 })
    expect(comApiKey.status).toBe(403)
  })
})
