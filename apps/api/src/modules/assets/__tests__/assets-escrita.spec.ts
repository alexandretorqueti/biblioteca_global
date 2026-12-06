// @vitest-environment node
/**
 * Subtarefa 3 (macro #11, "Biblioteca de assets") — dedup por hash na
 * entrada e exclusão segura bloqueada (REQ-F-035).
 *
 * Rotas sombreadas: `POST /api/:slug/assets` e `DELETE /api/:slug/assets/:id`.
 * Harness HTTP com guards REAIS (JwtAuthGuard + ProjectScopeGuard +
 * EscopoOrganizacaoPorSlugGuard com delegado stub — transparente para slugs
 * que não são gestao-de-tarefas-global; RolesGuard só no DELETE, espelhando
 * `CrudController`). Escrita via `EscritaAssetsMemoria` (tick de microtask
 * por método preserva a semântica de corrida do driver SQL); `CrudService`
 * é fake-espião para provar a DELEGAÇÃO literal dos outros slugs.
 *
 * Cobre todos os critérios de aceite:
 *  - POST com hash duplicado → 200 `deduplicado: true` e o nº de linhas de
 *    assets NÃO aumenta;
 *  - inserção concorrente do mesmo hash (Promise.all) → um único registro;
 *  - DELETE de asset ligado a peça publicada (caminho a: peca_origem_id;
 *    caminho b: job→brief) → 409 com motivo legível, linha intacta, nada de
 *    storage (a superfície de escrita nunca toca o driver de storage — o
 *    módulo storage não expõe delete; ver comments);
 *  - DELETE sem vínculo publicado → linha removida + audit_log
 *    (`asset_excluido`); tentativa bloqueada também grava audit_log
 *    (`asset_exclusao_bloqueada`); asset DERIVADO (asset_origem_id apontando
 *    para protegido) é excluível — herança NÃO bloqueia;
 *  - CRUD de assets de OUTRO projeto segue intacto: delegação ao CrudService
 *    com (projeto, "assets", corpo, escopoOrganizacao) — nenhum campo
 *    marketingglobal é aplicado, escrita local não é tocada;
 *  - regra de perfil: POST marketingglobal = default da plataforma
 *    (admin/gerente/operador; visualizador 403 "Perfil insuficiente para
 *    esta operação"), DELETE = RolesGuard triple (visualizador 403, sem
 *    token 401); no caminho de delegação NENHUMA regra nova é adicionada
 *    antes do CrudService (visualizador também delega);
 *  - hash ausente + conteúdo acessível → sha256 calculado (reader fake);
 *    conteúdo inacessível → registro segue com hash NULL;
 *  - pinagem do MySQL: SELECT por hash/id, INSERT com captura de
 *    ER_DUP_ENTRY + rebusca, bloqueios com `p.status = 'publicada'` nos dois
 *    caminhos, DELETE parametrizado, audit via SQL_INSERIR_AUDIT_LOG;
 *  - `chaveDeUrl` (3 formas + traversal/`pendente://` → null) e
 *    `LeitorConteudoStorage` (stream → hex, falha → null).
 */
import { createHash } from "node:crypto"
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { CrudService } from "../../crud/crud.service"
import { EscopoOrganizacaoGuard } from "../../../../../../projects/gestao-de-tarefas-global/src/tenancy/escopo-organizacao.guard"
import { SLUG_BIBLIOTECA } from "../assets.controller"
import { AssetsEscritaController } from "../assets.escrita.controller"
import { AssetsEscritaService, montarNovoAsset } from "../assets.escrita.service"
import {
  ACAO_ASSET_EXCLUSAO_BLOQUEADA,
  ACAO_ASSET_EXCLUIDO,
  ASSETS_ESCRITA_RESOLVEDOR,
  ASSETS_LEITOR_CONTEUDO,
  ENTIDADE_ASSETS,
  EscritaAssetsMemoria,
  EscritaAssetsMySql,
  LeitorConteudoStorage,
  SQL_ASSET_POR_HASH,
  SQL_ASSET_POR_ID,
  SQL_BLOQUEIO_POR_JOB_BRIEF,
  SQL_BLOQUEIO_POR_PECA_ORIGEM,
  SQL_EXCLUIR_ASSET,
  SQL_INSERIR_ASSET,
  chaveDeUrl,
  criarResolvedorEscritaAssetsPadrao,
  paramsDoInsertAsset,
  type LeitorDeConteudoAssets,
  type ResolvedorDeEscritaAssets,
  type SeedEscritaAssets,
} from "../assets.escrita"
import { AssetsModule } from "../assets.module"

// ============================================================================
// Hashes de teste (64 hex minúsculos — o formato real de sha256)
// ============================================================================

const sha = (s: string): string => createHash("sha256").update(s).digest("hex")
const H30 = sha("asset-30-conteudo")
const HCORRIDA = sha("mesmo-conteudo-duas-vezes")
const HNOVO = sha("conteudo-unico")
const HNOVOCALC = sha("conteudo-novo-no-storage")

const ADMIN_ID = 1
const OPERADOR_ID = 2
const VISUAL_ID = 3
const OUTRO_ID = 4
const PROJETO_MG = 10
const PROJETO_OUTRO = 20
const SECRET = "***"

// ============================================================================
// Seed da escrita (pecas/jobs/briefs mínimos p/ os dois caminhos de bloqueio)
// ============================================================================

function seedEscrita(): SeedEscritaAssets {
  return {
    assets: [
      // alvo de dedup
      {
        id: 30,
        tipo: "imagem",
        url: "asset/30/a.png",
        hash: H30,
        tags: ["campanha-dez"],
        origem: "job",
        jobId: 300,
        pecaOrigemId: null,
        tema: "Dez",
        campanhaId: 5,
        assetOrigemId: null,
        criadoEm: "2026-12-01T12:00:00.000Z",
      },
      // caminho (a): origem de peça publicada 88 → bloqueado
      {
        id: 20,
        tipo: "video",
        url: "asset/20/promo.mp4",
        hash: sha("promo"),
        tags: null,
        origem: "job",
        jobId: null,
        pecaOrigemId: 88,
        tema: null,
        campanhaId: null,
        assetOrigemId: null,
        criadoEm: "2026-12-01T10:00:00.000Z",
      },
      // caminho (b): job 300 → brief 50 → peça publicada 88 → bloqueado
      {
        id: 21,
        tipo: "imagem",
        url: "asset/21/frame.png",
        hash: sha("frame"),
        tags: null,
        origem: "job",
        jobId: 300,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: null,
        criadoEm: "2026-12-01T11:00:00.000Z",
      },
      // job 301 → brief 51 → única peça do brief é 'aprovada' → livre
      {
        id: 22,
        tipo: "audio",
        url: "asset/22/loc.mp3",
        hash: sha("loc"),
        tags: null,
        origem: "job",
        jobId: 301,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: null,
        criadoEm: "2026-11-30T11:00:00.000Z",
      },
      // sem vínculo → livre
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
      // derivado de asset protegido (20) → herança NÃO bloqueia (excluível)
      {
        id: 25,
        tipo: "imagem",
        url: "asset/25/remix.png",
        hash: sha("remix"),
        tags: null,
        origem: "upload",
        jobId: null,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: 20,
        criadoEm: "2026-11-28T11:00:00.000Z",
      },
    ],
    jobs: [
      { id: 300, briefId: 50 },
      { id: 301, briefId: 51 },
    ],
    briefs: [
      { id: 50, agenteId: 101 },
      { id: 51, agenteId: 102 },
    ],
    pecas: [
      { id: 88, briefId: 50, status: "publicada" },
      { id: 90, briefId: 51, status: "aprovada" },
      { id: 91, briefId: 50, status: "rascunho" },
    ],
  }
}

const escritaMg = new EscritaAssetsMemoria(seedEscrita())

/** Reader fake: só a chave do storage local "existe" com conteúdo known. */
const leitorFake: LeitorDeConteudoAssets = {
  async sha256DaUrl(url: string) {
    const chave = chaveDeUrl(url)
    if (chave === "asset/99/novo.png") return HNOVOCALC
    return null
  },
}

/** Espião do CrudService — assinatura real (posicional) p/ pinar a delegação. */
interface ProjetoDeSessao {
  id: number
  slug: string
  perfil?: string
}
const crudFake = {
  criar: vi.fn(
    async (
      _projeto: ProjetoDeSessao,
      _resource: string,
      _corpo: string | object,
      _escopo: unknown,
    ): Promise<Record<string, unknown>> => ({ id: 777, url: "vindo-do-crud" }),
  ),
  remover: vi.fn(
    async (
      _projeto: ProjetoDeSessao,
      _resource: string,
      _id: number,
      _escopo: unknown,
    ): Promise<void> => undefined,
  ),
}

// ============================================================================
// Auth fake (perfis por usuário × projeto — mesmos campos do spec vizinho)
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
    const perfilPorUsuario: Record<number, string> = {
      [ADMIN_ID]: "admin",
      [OPERADOR_ID]: "operador",
      [VISUAL_ID]: "visualizador",
      [OUTRO_ID]: "visualizador",
    }
    const perfil = perfilPorUsuario[usuarioId]
    if (!perfil) return undefined
    if (usuarioId === ADMIN_ID) {
      return {
        usuario: usuario(ADMIN_ID, "Alexandre Produtor"),
        projeto: { id: projetoId, nome: slug, slug, perfil: "admin" as const },
      }
    }
    if (usuarioId === OPERADOR_ID && projetoId === PROJETO_MG) {
      return {
        usuario: usuario(OPERADOR_ID, "Opér"),
        projeto: {
          id: projetoId,
          nome: slug,
          slug,
          perfil: "operador" as const,
        },
      }
    }
    if (usuarioId === VISUAL_ID && projetoId === PROJETO_MG) {
      return {
        usuario: usuario(VISUAL_ID, "Leitor"),
        projeto: {
          id: projetoId,
          nome: slug,
          slug,
          perfil: "visualizador" as const,
        },
      }
    }
    if (usuarioId === OUTRO_ID && projetoId === PROJETO_OUTRO) {
      return {
        usuario: usuario(OUTRO_ID, "Leitor de outro projeto"),
        projeto: {
          id: projetoId,
          nome: slug,
          slug,
          perfil: "visualizador" as const,
        },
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
let tokenVisualOutro = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

function postAssets(slug: string, corpo: string | object, tk?: string) {
  const req = request(app.getHttpServer()).post(`/api/${slug}/assets`)
  req.set("Content-Type", "application/json").send(corpo)
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req
}

function deleteAsset(slug: string, id: number, tk?: string) {
  const req = request(app.getHttpServer()).delete(`/api/${slug}/assets/${String(id)}`)
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AssetsEscritaController],
    providers: [
      Reflector,
      AssetsEscritaService,
      {
        provide: ASSETS_ESCRITA_RESOLVEDOR,
        useValue: {
          async paraProjeto(projetoId: number) {
            if (projetoId !== PROJETO_MG) {
              throw new Error(
                "escrita marketingglobal não deve ser alcançada para outro projeto",
              )
            }
            return escritaMg
          },
        } satisfies ResolvedorDeEscritaAssets,
      },
      { provide: ASSETS_LEITOR_CONTEUDO, useValue: leitorFake },
      { provide: AUTH_REPOSITORY, useValue: authFake },
      { provide: CrudService, useValue: crudFake },
      // Delegado de tenancy: guard transparente p/ slugs deste spec, mas o
      // token precisa existir no grafo (mesmo wiring do CrudModule).
      { provide: EscopoOrganizacaoGuard, useValue: { canActivate: () => true } },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  tokenAdminMg = await token(ADMIN_ID, PROJETO_MG, "admin")
  tokenOperadorMg = await token(OPERADOR_ID, PROJETO_MG, "operador")
  tokenVisualMg = await token(VISUAL_ID, PROJETO_MG, "visualizador")
  tokenAdminOutro = await token(ADMIN_ID, PROJETO_OUTRO, "admin")
  tokenVisualOutro = await token(OUTRO_ID, PROJETO_OUTRO, "visualizador")
})

afterAll(async () => {
  await app.close()
})

// ============================================================================
// 1. Criação com dedup por hash
// ============================================================================

describe("POST /:slug/assets — dedup por hash (marketingglobal)", () => {
  it("hash duplicado → 200 com deduplicado:true, asset existente e nº de linhas inalterado", async () => {
    const antes = escritaMg.assets.length
    const res = await postAssets(SLUG_BIBLIOTECA, {
      url: "asset/novo/duplicado.png",
      tipo: "imagem",
      hash: H30.toUpperCase(), // hex case-insensitive no body; armazenado lowercase
      tags: ["extra"],
      origem: "upload",
    }, tokenAdminMg).expect(200)

    expect(res.body.deduplicado).toBe(true)
    expect(res.body.id).toBe(30) // o existente — nada novo foi criado
    expect(res.body.url).toBe("asset/30/a.png")
    expect(res.body.hash).toBe(H30)
    expect(escritaMg.assets.length).toBe(antes)
    expect(escritaMg.assets.filter((a) => a.hash === H30)).toHaveLength(1)
  })

  it("hash inédito → 201 com deduplicado:false e a linha nova registrada", async () => {
    const antes = escritaMg.assets.length
    const res = await postAssets(SLUG_BIBLIOTECA, {
      url: "asset/97/peca.png",
      tipo: "imagem",
      hash: HNOVO,
      tags: ["campanha-jan", "tutorial"],
      origem: "job",
      jobId: 300,
      tema: "Janeiro",
      campanhaId: 7,
    }, tokenAdminMg).expect(201)

    expect(res.body.deduplicado).toBe(false)
    expect(res.body.hash).toBe(HNOVO)
    expect(res.body.url).toBe("asset/97/peca.png")
    expect(res.body.tags).toEqual(["campanha-jan", "tutorial"])
    expect(res.body.jobId).toBe(300)
    expect(res.body.agenteId).toBe(101) // jobs→briefs espelha a leitura (subtarefa 2)
    expect(escritaMg.assets.length).toBe(antes + 1)
  })

  it("corrida: dois POSTs simultâneos do MESMO hash resultam em um único registro", async () => {
    const antes = escritaMg.assets.length
    const [a, b] = await Promise.all([
      postAssets(SLUG_BIBLIOTECA, { url: "asset/corrida/x1.png", hash: HCORRIDA }, tokenAdminMg),
      postAssets(SLUG_BIBLIOTECA, { url: "asset/corrida/x2.png", hash: HCORRIDA }, tokenOperadorMg),
    ])
    const codigos = [a.status, b.status].sort()
    expect(codigos).toEqual([200, 201])
    const flags = [
      (a.body as { deduplicado?: boolean }).deduplicado,
      (b.body as { deduplicado?: boolean }).deduplicado,
    ].sort()
    expect(flags).toEqual([false, true])
    expect(escritaMg.assets.filter((x) => x.hash === HCORRIDA)).toHaveLength(1)
    expect(escritaMg.assets.length).toBe(antes + 1)
  })

  it("hash ausente + conteúdo acessível → sha256 calculado; repetição do mesmo conteúdo deduplica", async () => {
    const antes = escritaMg.assets.length
    const r1 = await postAssets(SLUG_BIBLIOTECA, {
      url: "asset/99/novo.png",
      tipo: "imagem",
    }, tokenAdminMg).expect(201)
    expect(r1.body.hash).toBe(HNOVOCALC)
    expect(r1.body.deduplicado).toBe(false)

    // mesmo conteúdo (reader devolve o mesmo hash) → colisão na busca pré-INSERT
    const r2 = await postAssets(SLUG_BIBLIOTECA, {
      url: "https://minio.teste/global/asset/99/novo.png?X-Amz-Expires=60",
    }, tokenAdminMg).expect(200)
    expect(r2.body.deduplicado).toBe(true)
    expect(r2.body.hash).toBe(HNOVOCALC)
    expect(escritaMg.assets.length).toBe(antes + 1)
  })

  it("hash ausente + conteúdo inacessível → registro criado com hash NULL (sem erro)", async () => {
    const antes = escritaMg.assets.length
    const res = await postAssets(SLUG_BIBLIOTECA, {
      url: "https://cdn.externo/video/sem-acesso.mp4",
      tipo: "video",
      origem: "upload",
    }, tokenAdminMg).expect(201)
    expect(res.body.hash).toBeNull()
    expect(res.body.deduplicado).toBe(false)
    expect(escritaMg.assets.length).toBe(antes + 1)
  })

  it("dois registros sem hash coexistem (unique permite NULL)", async () => {
    const antes = escritaMg.assets.length
    await postAssets(SLUG_BIBLIOTECA, { url: "asset/98/a.bin" }, tokenAdminMg).expect(201)
    await postAssets(SLUG_BIBLIOTECA, { url: "asset/98/b.bin" }, tokenAdminMg).expect(201)
    expect(escritaMg.assets.length).toBe(antes + 2)
  })

  it("validação: url obrigatória, enums, hash hex-64, tags e inteiros de FK → 400", async () => {
    const base = { url: "asset/96/ok.png" }
    const casos: Array<[string | object, string]> = [
      [{ tipo: "imagem" }, "url é obrigatória"],
      [{ ...base, tipo: "documento" }, "Valor inválido para tipo"],
      [{ ...base, origem: "ftp" }, "Valor inválido para origem"],
      [{ ...base, hash: "não-é-sha256" }, "Valor inválido para hash"],
      [{ ...base, tags: 123 }, "Valor inválido para tags"],
      [{ ...base, jobId: "abc" }, "Valor inválido para job_id"],
      [{ ...base, campanhaId: -2 }, "Valor inválido para campanha_id"],
      [{ ...base, status: "publicada" }, "Campo inválido: status"],
    ]
    for (const [corpo, mensagem] of casos) {
      const res = await postAssets(SLUG_BIBLIOTECA, corpo, tokenAdminMg).expect(400)
      expect(String(res.body.message)).toContain(mensagem)
    }
  })

  it("perfil: visualizador → 403 (default da plataforma, mesma mensagem do CRUD); operador → permitido", async () => {
    const res = await postAssets(SLUG_BIBLIOTECA, {
      url: "asset/95/negado.png",
      hash: sha("negado"),
    }, tokenVisualMg).expect(403)
    expect(String(res.body.message)).toContain("Perfil insuficiente para esta operação")
    expect(escritaMg.assets.some((a) => a.hash === sha("negado"))).toBe(false)

    await postAssets(SLUG_BIBLIOTECA, {
      url: "asset/95/ok.png",
      hash: sha("ok-operador"),
    }, tokenOperadorMg).expect(201)
  })

  it("sem token → 401; slug ≠ projeto do token → 404", async () => {
    await postAssets(SLUG_BIBLIOTECA, { url: "asset/94/anon.png" }).expect(401)
    await postAssets("outro-proj", { url: "asset/94/x.png" }, tokenAdminMg).expect(404)
  })
})

// ============================================================================
// 2. Exclusão segura
// ============================================================================

describe("DELETE /:slug/assets/:id — bloqueio por peça publicada", () => {
  it("caminho (a) assets.peca_origem_id → peça publicada: 409 legível, linha intacta, audit da tentativa", async () => {
    const res = await deleteAsset(SLUG_BIBLIOTECA, 20, tokenAdminMg).expect(409)
    expect(String(res.body.message)).toContain("peca_origem_id=88")
    expect(String(res.body.message)).toContain("exclusão bloqueada")
    expect(escritaMg.assets.some((a) => a.id === 20)).toBe(true)

    const aud = escritaMg.auditoria.filter(
      (e) => e.acao === ACAO_ASSET_EXCLUSAO_BLOQUEADA && e.entidadeId === 20,
    )
    expect(aud).toHaveLength(1)
    expect(aud[0]?.entidade).toBe(ENTIDADE_ASSETS)
    expect(aud[0]?.ator).toBe("Alexandre Produtor")
    expect(aud[0]?.payload).toMatchObject({
      pecaId: 88,
      caminho: "peca_origem",
      url: "asset/20/promo.mp4",
    })
  })

  it("caminho (b) assets.job_id → jobs.brief_id → peça publicada: 409 + linha intacta + audit", async () => {
    const res = await deleteAsset(SLUG_BIBLIOTECA, 21, tokenAdminMg).expect(409)
    expect(String(res.body.message)).toContain("job→brief")
    expect(String(res.body.message)).toContain("peca_id=88")
    expect(escritaMg.assets.some((a) => a.id === 21)).toBe(true)

    const aud = escritaMg.auditoria.find(
      (e) => e.acao === ACAO_ASSET_EXCLUSAO_BLOQUEADA && e.entidadeId === 21,
    )
    expect(aud?.payload).toMatchObject({ pecaId: 88, caminho: "job_brief" })
  })

  it("peça do vínculo existindo em outro status (aprovada) NÃO bloqueia: linha removida + audit asset_excluido", async () => {
    const res = await deleteAsset(SLUG_BIBLIOTECA, 22, tokenAdminMg).expect(200)
    expect(res.body).toEqual({ ok: true })
    expect(escritaMg.assets.some((a) => a.id === 22)).toBe(false)

    const aud = escritaMg.auditoria.find(
      (e) => e.acao === ACAO_ASSET_EXCLUIDO && e.entidadeId === 22,
    )
    expect(aud?.entidade).toBe(ENTIDADE_ASSETS)
    expect(aud?.payload).toMatchObject({
      url: "asset/22/loc.mp3",
      jobId: 301,
      hash: sha("loc"),
    })
  })

  it("asset sem vínculo é excluível; asset DERIVADO de protegido também (herança não bloqueia)", async () => {
    await deleteAsset(SLUG_BIBLIOTECA, 24, tokenOperadorMg).expect(200)
    expect(escritaMg.assets.some((a) => a.id === 24)).toBe(false)

    // 25 tem asset_origem_id → 20 (blindado); ele mesmo não tem vínculo
    // publicado: a origem continua protegida e o derivado sai.
    await deleteAsset(SLUG_BIBLIOTECA, 25, tokenAdminMg).expect(200)
    expect(escritaMg.assets.some((a) => a.id === 25)).toBe(false)
    expect(escritaMg.assets.some((a) => a.id === 20)).toBe(true)
  })

  it("tentativa aceita E tentativa bloqueada gravam audit (as duas ações na trilha)", async () => {
    const bloqueadas = escritaMg.auditoria.filter(
      (e) => e.acao === ACAO_ASSET_EXCLUSAO_BLOQUEADA,
    )
    const excluidos = escritaMg.auditoria.filter((e) => e.acao === ACAO_ASSET_EXCLUIDO)
    expect(bloqueadas.length).toBeGreaterThanOrEqual(2) // 20 e 21
    expect(excluidos.length).toBeGreaterThanOrEqual(2) // 22, 24 e 25
    const idsAuditados = excluidos.map((e) => e.entidadeId).sort()
    expect(idsAuditados).toEqual([22, 24, 25])
  })

  it("asset inexistente → 404 e NENHUM audit (não houve tentativa sobre registro)", async () => {
    const antes = escritaMg.auditoria.length
    await deleteAsset(SLUG_BIBLIOTECA, 999, tokenAdminMg).expect(404)
    expect(escritaMg.auditoria.length).toBe(antes)
  })

  it("id degenerado → 404 (mesma regra do CRUD); perfil insuficiente → 403; sem token → 401", async () => {
    await deleteAsset(SLUG_BIBLIOTECA, 0, tokenAdminMg).expect(404)
    await request(app.getHttpServer())
      .delete(`/api/${SLUG_BIBLIOTECA}/assets/abc`)
      .set("Authorization", `Bearer ${tokenAdminMg}`)
      .expect(404)
    await deleteAsset(SLUG_BIBLIOTECA, 20, tokenVisualMg).expect(403)
    await deleteAsset(SLUG_BIBLIOTECA, 20).expect(401)
  })
})

// ============================================================================
// 3. Delegação — CRUD de outros projetos segue intacto
// ============================================================================

describe("delegação ao CrudService (slug ≠ marketingglobal)", () => {
  it("POST de outro projeto vai ao CrudService com (projeto, 'assets', corpo, escopo) e nada local", async () => {
    crudFake.criar.mockClear()
    escritaMg.assets.slice() // snapshot mental; contagem abaixo
    const antes = escritaMg.assets.length
    const corpo = {
      url: "asset/x.png",
      hash: H30, // duplicaria no marketingglobal — aqui NÃO interfere
      statusPublicacao: "qualquer", // chave fora do whitelist local
    }
    const res = await postAssets("outro-proj", corpo, tokenAdminOutro).expect(201)

    expect(crudFake.criar).toHaveBeenCalledTimes(1)
    const chamada = crudFake.criar.mock.calls[0]
    if (!chamada) throw new Error("CrudService.criar não foi chamado")
    const [projeto, resource, corpoPassado, escopo] = chamada
    expect(projeto).toMatchObject({ id: PROJETO_OUTRO, slug: "outro-proj" })
    expect(resource).toBe("assets")
    expect(corpoPassado).toEqual(corpo) // corpo ORIGINAL (sem validação local)
    expect(escopo).toBeUndefined() // guard transparente para este slug
    expect(res.body).toEqual({ id: 777, url: "vindo-do-crud" })
    expect(escritaMg.assets.length).toBe(antes)
  })

  it("DELETE de outro projeto delega e não toca a biblioteca nem o audit local", async () => {
    crudFake.remover.mockClear()
    const antes = escritaMg.auditoria.length
    const res = await deleteAsset("outro-proj", 5, tokenAdminOutro).expect(200)
    expect(crudFake.remover).toHaveBeenCalledTimes(1)
    const chamadaDel = crudFake.remover.mock.calls[0]
    if (!chamadaDel) throw new Error("CrudService.remover não foi chamado")
    expect(chamadaDel[0]).toMatchObject({ slug: "outro-proj" })
    expect(chamadaDel[1]).toBe("assets")
    expect(chamadaDel[2]).toBe(5)
    expect(res.body).toEqual({ ok: true })
    expect(escritaMg.auditoria.length).toBe(antes)
  })

  it("a sombra NÃO impõe regra de perfil antes do CrudService no caminho delegado (visualizador delega igual)", async () => {
    crudFake.criar.mockClear()
    await postAssets("outro-proj", { url: "asset/y.png" }, tokenVisualOutro).expect(201)
    expect(crudFake.criar).toHaveBeenCalledTimes(1)
    // (a regra de perfil do CRUD delegado é do próprio CrudService — fake aqui)
  })

  it("DELETEPUT não vira POST/DELETE próprio: controlador não tem handler de update (PUT segue no CRUD)", () => {
    const proto = AssetsEscritaController.prototype as unknown as Record<
      string,
      object | undefined
    >
    const handler = (nome: string): object => {
      const alvo = proto[nome]
      if (!alvo) throw new Error(`handler ausente: ${nome}`)
      return alvo
    }
    expect(proto.atualizar).toBeUndefined()
    expect(Reflect.getMetadata("path", handler("criar"))).toBe(":slug/assets")
    expect(Reflect.getMetadata("path", handler("remover"))).toBe(":slug/assets/:id")
    expect(Reflect.getMetadata("method", handler("criar"))).toBe(1) // RequestMethod.POST
    expect(Reflect.getMetadata("method", handler("remover"))).toBe(3) // RequestMethod.DELETE
  })
})

// ============================================================================
// 4. Funções puras de validação
// ============================================================================

describe("montarNovoAsset (validação pura)", () => {
  it("normaliza hash p/ lowercase, deduplica/trim tags e aceita string csv", () => {
    const n = montarNovoAsset({
      url: "  asset/1/a.png  ",
      hash: HNOVO.toUpperCase(),
      tags: [" a ", "a", "", "b"],
      origem: "job",
      tipo: "imagem",
      jobId: "12",
    })
    expect(n.hash).toBe(HNOVO)
    expect(n.url).toBe("asset/1/a.png")
    expect(n.tags).toEqual(["a", "b"])
    expect(n.jobId).toBe(12)
    expect(n.tipo).toBe("imagem")
    expect(n.assetOrigemId).toBeNull()
  })

  it("campos ausentes viram null; corpo não-objeto → 400", () => {
    const n = montarNovoAsset({ url: "asset/1/a.png" })
    expect(n).toMatchObject({
      tipo: null,
      hash: null,
      tags: null,
      origem: null,
      jobId: null,
      pecaOrigemId: null,
      tema: null,
      campanhaId: null,
      assetOrigemId: null,
    })
    expect(() => montarNovoAsset(null)).toThrow(/objeto/)
    expect(() => montarNovoAsset([])).toThrow(/objeto/)
  })
})

describe("chaveDeUrl (extração de chave de storage)", () => {
  it("reconhece a própria chave e o caminho pós-bucket; ignora o resto", () => {
    expect(chaveDeUrl("asset/5/x.png")).toBe("asset/5/x.png")
    expect(chaveDeUrl("peca/9/rev/2/final.mp4")).toBe("peca/9/rev/2/final.mp4")
    expect(chaveDeUrl("http://minio:9000/global/asset/5/x.png?X-Amz-Credential=a")).toBe(
      "asset/5/x.png",
    )
    expect(chaveDeUrl("https://h/bucket/peca/9/rev/1/s.mp4")).toBe(
      "peca/9/rev/1/s.mp4",
    )
    expect(chaveDeUrl("/api/storage/objeto?chave=asset%2F5%2Fx.png")).toBe(
      "asset/5/x.png",
    )
  })

  it("pendente://, urls externas, traversal e lixo → null", () => {
    expect(chaveDeUrl("pendente://sha256/abc123")).toBeNull()
    expect(chaveDeUrl("https://cdn.teste/video/x.mp4")).toBeNull()
    expect(chaveDeUrl("asset/../etc/passwd")).toBeNull()
    expect(chaveDeUrl("asset//x")).toBeNull()
    expect(chaveDeUrl("")).toBeNull()
    expect(chaveDeUrl("   ")).toBeNull()
    expect(chaveDeUrl("?chave=asset%2F..%2Fetc%2Fpasswd")).toBeNull()
  })
})

describe("LeitorConteudoStorage (sha256 do objeto)", () => {
  it("streama o objeto e devolve hex; chave não reconhecível não consulta storage", async () => {
    const baixar = vi.fn(async () => ({
      stream: (async function* () {
        yield new Uint8Array([97, 98, 99])
      })(),
    }))
    const leitor = new LeitorConteudoStorage(() => ({ baixar }))
    expect(await leitor.sha256DaUrl("asset/7/dados.bin")).toBe(sha("abc"))
    expect(baixar).toHaveBeenCalledWith("asset/7/dados.bin")

    expect(await leitor.sha256DaUrl("https://x/ext.png")).toBeNull()
    expect(baixar).toHaveBeenCalledTimes(1) // não chamou storage p/ url externa
  })

  it("objeto ausente / storage fora do ar → null (criação segue sem hash)", async () => {
    const leitor = new LeitorConteudoStorage(() => ({
      baixar: async () => {
        throw new Error("404 NoSuchKey")
      },
    }))
    expect(await leitor.sha256DaUrl("asset/404/x.png")).toBeNull()
  })
})

// ============================================================================
// 5. MySQL — SQL pinado e semântica (executor fake, sem banco)
// ============================================================================

describe("EscritaAssetsMySql (SQL + tratamento de corrida)", () => {
  /**
   * Executor fake: mysql2 resolve para [rows|ResultSetHeader, fields] — o
   * contrato `ExecutorSql` é mais estreito que a realidade do driver, então o
   * cast na saída espelha o que um DELETE/INSERT real devolve.
   */
  const writerFake = (
    responder: (
      sql: string,
      params: readonly unknown[],
    ) => readonly [unknown, unknown],
  ): EscritaAssetsMySql =>
    new EscritaAssetsMySql({
      execute: (sql, params = []) =>
        Promise.resolve(
          responder(sql, params) as unknown as [unknown[], unknown],
        ),
    })

  it("SQLs fixos: unique de hash, ids, os dois caminhos de bloqueio com status 'publicada' e DELETE", () => {
    expect(SQL_ASSET_POR_HASH).toContain("WHERE a.hash = ?")
    expect(SQL_ASSET_POR_ID).toContain("WHERE a.id = ?")
    expect(SQL_BLOQUEIO_POR_PECA_ORIGEM).toContain(
      "JOIN pecas p ON p.id = a.peca_origem_id",
    )
    expect(SQL_BLOQUEIO_POR_PECA_ORIGEM).toContain("p.status = 'publicada'")
    expect(SQL_BLOQUEIO_POR_JOB_BRIEF).toContain("JOIN jobs j ON j.id = a.job_id")
    expect(SQL_BLOQUEIO_POR_JOB_BRIEF).toContain("JOIN pecas p ON p.brief_id = j.brief_id")
    expect(SQL_BLOQUEIO_POR_JOB_BRIEF).toContain("p.status = 'publicada'")
    expect(SQL_EXCLUIR_ASSET).toBe("DELETE FROM assets WHERE id = ?")
    expect(SQL_INSERIR_ASSET).toContain(
      "INSERT INTO assets (tipo, url, hash, tags, origem, job_id, peca_origem_id, tema, campanha_id, asset_origem_id)",
    )
  })

  it("INSERT: tags JSON serializado, params na ordem das colunas", () => {
    const params = paramsDoInsertAsset({
      tipo: "video",
      url: "asset/1/a.mp4",
      hash: HNOVO,
      tags: ["x", "y"],
      origem: "job",
      jobId: 3,
      pecaOrigemId: null,
      tema: null,
      campanhaId: 7,
      assetOrigemId: null,
    })
    expect(params).toEqual(["video", "asset/1/a.mp4", HNOVO, '["x","y"]', "job", 3, null, null, 7, null])
  })

  it("corrida: ER_DUP_ENTRY no INSERT → rebusca por hash e devolve existente (duplicado:true)", async () => {
    const chamado: string[] = []
    const escrita = writerFake((sql, params) => {
      chamado.push(sql)
      if (sql === SQL_INSERIR_ASSET) {
        throw Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" })
      }
      if (sql === SQL_ASSET_POR_HASH) {
        expect(params).toEqual([H30])
        return [[{ id: 30, url: "asset/30/a.png", hash: H30 }], []]
      }
      throw new Error(`sql inesperado: ${sql}`)
    })
    const r = await escrita.inserir({
      tipo: null,
      url: "asset/novo/x.png",
      hash: H30,
      tags: null,
      origem: null,
      jobId: null,
      pecaOrigemId: null,
      tema: null,
      campanhaId: null,
      assetOrigemId: null,
    })
    expect(r.duplicado).toBe(true)
    expect(r.linha?.id).toBe(30)
    expect(chamado).toEqual([SQL_INSERIR_ASSET, SQL_ASSET_POR_HASH])
  })

  it("erro de integridade que NÃO é dup propaga (não vira dedup silencioso)", async () => {
    const escrita = writerFake(() => {
      throw Object.assign(new Error("fk"), { code: "ER_NO_REFERENCED_ROW_2" })
    })
    await expect(
      escrita.inserir({
        tipo: null,
        url: "u",
        hash: null,
        tags: null,
        origem: null,
        jobId: 999,
        pecaOrigemId: null,
        tema: null,
        campanhaId: null,
        assetOrigemId: null,
      }),
    ).rejects.toThrow(/fk/)
  })

  it("bloqueio: caminho (a) tem prioridade sobre (b); sem linhas → null; params = assetId nos dois", async () => {
    const vistos: string[] = []
    const bloqueioA = await writerFake((sql, params) => {
      vistos.push(sql)
      expect(params).toEqual([20])
      if (sql === SQL_BLOQUEIO_POR_PECA_ORIGEM) {
        return [[{ peca_id: 88, brief_id: 50 }], []]
      }
      return [[], []]
    }).motivoBloqueioExclusao(20)
    expect(bloqueioA).toMatchObject({ pecaId: 88, caminho: "peca_origem" })
    expect(bloqueioA?.motivo).toContain("peca_origem_id=88")
    expect(vistos).toEqual([SQL_BLOQUEIO_POR_PECA_ORIGEM]) // (b) nem foi consultado

    const bloqueioB = await writerFake((sql) => {
      if (sql === SQL_BLOQUEIO_POR_JOB_BRIEF) {
        return [[{ peca_id: 88, brief_id: 50 }], []]
      }
      return [[], []]
    }).motivoBloqueioExclusao(21)
    expect(bloqueioB).toMatchObject({ pecaId: 88, briefId: 50, caminho: "job_brief" })
    expect(bloqueioB?.motivo).toContain("job→brief")

    const escritorNenhum = writerFake(() => [[], []])
    expect(await escritorNenhum.motivoBloqueioExclusao(22)).toBeNull()
  })

  it("excluir: affectedRows 0 → false; 1 → true", async () => {
    const escritorDe = (affected: number) =>
      writerFake((sql) => {
        expect(sql).toBe(SQL_EXCLUIR_ASSET)
        return [{ affectedRows: affected }, []]
      })
    expect(await escritorDe(0).excluir(1)).toBe(false)
    expect(await escritorDe(1).excluir(1)).toBe(true)
  })

  it("audit usa o helper canônico do audit_log (INSERT único caminho de trilha)", async () => {
    let sqlVisto = ""
    let paramsVistos: readonly unknown[] = []
    await writerFake((sql, params) => {
      sqlVisto = sql
      paramsVistos = params
      return [{ affectedRows: 1 }, []]
    }).registrarAudit({
      ator: "usuario:1",
      acao: ACAO_ASSET_EXCLUIDO,
      entidade: ENTIDADE_ASSETS,
      entidadeId: 22,
      payload: { url: "u" },
    })
    expect(sqlVisto).toContain("INSERT INTO audit_log")
    expect(paramsVistos[0]).toBe("usuario:1")
    expect(paramsVistos[1]).toBe(ACAO_ASSET_EXCLUIDO)
    expect(paramsVistos[2]).toBe(ENTIDADE_ASSETS)
    expect(paramsVistos[3]).toBe(22)
    expect(JSON.parse(String(paramsVistos[4]))).toEqual({ url: "u" })
  })
})

// ============================================================================
// 6. Wiring do módulo
// ============================================================================

describe("AssetsModule — wiring da escrita", () => {
  it("registra os dois controllers e os providers/tokens de escrita", () => {
    const controllers = Reflect.getMetadata("controllers", AssetsModule) as unknown[]
    expect(controllers).toContain(AssetsEscritaController)
    const providers = Reflect.getMetadata("providers", AssetsModule) as unknown[]
    expect(providers).toContain(AssetsEscritaService)
    expect(
      providers.some(
        (p) =>
          typeof p === "object" &&
          p !== null &&
          (p as { provide?: unknown }).provide === ASSETS_ESCRITA_RESOLVEDOR,
      ),
    ).toBe(true)
    expect(
      providers.some(
        (p) =>
          typeof p === "object" &&
          p !== null &&
          (p as { provide?: unknown }).provide === ASSETS_LEITOR_CONTEUDO,
      ),
    ).toBe(true)
  })

  it("resolvedor padrão valida projetoId e usa a factory @Global (sem importar CrudModule)", async () => {
    const obter = vi.fn(async () => ({ query: async () => [[], []] }))
    const resolvedor = criarResolvedorEscritaAssetsPadrao({ obter } as never)
    await expect(resolvedor.paraProjeto(0)).rejects.toThrow(/inválido/)
    await expect(resolvedor.paraProjeto(-3)).rejects.toThrow(/inválido/)
    const escrita = await resolvedor.paraProjeto(10)
    expect(escrita).toBeInstanceOf(EscritaAssetsMySql)
    expect(obter).toHaveBeenCalledWith({ id: 10 })
  })
})
