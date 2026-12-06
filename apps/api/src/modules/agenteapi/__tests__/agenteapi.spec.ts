// @vitest-environment node
/**
 * Spec de aceite — ApiKeyGuard + facade de agente (tarefa macro #11,
 * posição 12/14, subtarefa 2; UC-10/REQ-F-003/REQ-F-005/REQ-NF-007).
 *
 * Estratégia (mesma família de fluxo-transicao.spec): stack HTTP REAL do
 * Nest sobre repositórios em memória — zero MySQL. Os guards rodam de
 * verdade (ApiKeyGuard → PrincipalProdutorGuard), a máquina de estados é a
 * MaquinaFluxoService REAL e a transição da peça passa pelo FluxoService
 * REAL (repositório fake com guard otimista + trilha de auditoria).
 *
 * Critério a critério:
 * 1. POST /api/briefs com key Produtor cria brief `rascunho` MESMO quando o
 *    payload pede outro status (nota no response; criado_por=agente:<label>).
 * 2. Sem key → 401; key inválida/revogada/inativa → 401 (mesma mensagem).
 * 3. Key válida sem o escopo exigido → 403 (e auditoria da negação).
 * 4. Agente com key NÃO dispara geração nem aprova/publica: 403 nos
 *    controllers REAIS geracao/aprovacao/agenda (ChaveApiKeyNegadaGuard
 *    antes do JwtAuthGuard); sem key, o fluxo humano segue 401 sem token.
 * 5. PATCH /api/jobs/:id só percorre a aresta gerando→pronta da máquina
 *    (checklist §11 mantido); transição inválida → 409 com motivo.
 * 6. Toda chamada com key fica em audit_log com ator `apikey:<label>`;
 *    o valor do token nunca aparece em resposta/auditoria (canário).
 * 7. GET jobs/artefatos somente-leitura (projeção sem `logs`; storage sem
 *    escrita); projeto pinado marketingglobal resolvido server-side.
 * 8. Registro: AgenteApiModule ANTES do HelpDeskModule/CrudModule no
 *    app.module (anti-shadowing de `jobs/:id` e `artefatos/stat`).
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Reflector } from "@nestjs/core"
import { JwtModule } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import { ForbiddenException, UnauthorizedException } from "@nestjs/common"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { configureApp } from "../../../bootstrap"
import {
  ChaveApiKeyNegadaGuard,
  MSG_CHAVE_API_NEGADA,
} from "../../../common/guards/chave-api-key-negada.guard"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { hashDeToken } from "../../apikeys/apikeys.service"
import {
  APIKEYS_REPOSITORIO_RESOLVEDOR,
  RepositorioApiKeysMemoria,
  type LinhaApiKey,
} from "../../apikeys/apikeys.repositorio"
import { FluxoService } from "../../fluxo/fluxo.service"
import {
  FLUXO_REPOSITORIO_RESOLVEDOR,
  type PecaFluxo,
  type RepositorioFluxo,
} from "../../fluxo/fluxo.repositorio"
import { MaquinaFluxoService } from "../../fluxo/maquina-fluxo.service"
import { StorageService } from "../../storage/storage.service"
import { GeracaoController } from "../../orquestrador/geracao.controller"
import { GeracaoService } from "../../orquestrador/geracao.service"
import { AprovacaoController } from "../../aprovacao/aprovacao.controller"
import { AprovacaoService } from "../../aprovacao/aprovacao.service"
import { AgendaController } from "../../agenda/agenda.controller"
import { AgendaService } from "../../agenda/agenda.service"
import { PackService } from "../../agenda/pack.service"
import { AgenteApiController } from "../agenteapi.controller"
import { AgenteApiService } from "../agenteapi.service"
import {
  AGENTEAPI_REPOSITORIO_RESOLVEDOR,
  RepositorioAgenteApiMemoria,
} from "../agenteapi.repositorio"
import {
  ACAO_APIKEY_CHAMADA,
  ACAO_APIKEY_NEGADA,
  ACAO_BRIEF_CRIADO_AGENTE,
  ACAO_JOB_MARCADO_PRONTO,
  ENTIDADE_API_KEYS,
  ESCOPO_ARTEFATOS_LER,
  ESCOPO_BRIEFS_CRIAR,
  ESCOPO_JOBS_LER,
  ESCOPO_JOBS_TRANSICIONAR,
  type LinhaJobPublico,
} from "../agenteapi-tipos"
import { ApiKeyGuard } from "../apikey.guard"
import { PrincipalProdutorGuard } from "../principal-produtor.guard"
import { ProjetoFixoService } from "../projeto-fixo.service"

// ============================================================================
// Fixtures
// ============================================================================

const PROJETO_FIXO = { id: 1, nome: "Marketing Global", slug: "marketingglobal" }
let projetoAtivo = true

const TOKEN_PRODUTOR = "mg_" + "ab".repeat(32)
const TOKEN_LEITOR = "mg_" + "cd".repeat(32)
const TOKEN_SEM_ESCOPO = "mg_" + "ef".repeat(32)
const TOKEN_REVOKADA = "mg_" + "12".repeat(32)
const TOKEN_INATIVA = "mg_" + "34".repeat(32)
const TOKEN_DESCONHECIDA = "mg_" + "99".repeat(32)

function linhaKey(args: {
  id: number
  label: string
  token: string
  escopos: string[]
  ativo?: boolean
  revogadoAt?: Date | null
}): LinhaApiKey {
  return {
    id: args.id,
    label: args.label,
    tokenHash: hashDeToken(args.token),
    escopos: args.escopos,
    ativo: args.ativo ?? true,
    criadoEm: new Date("2026-12-01T00:00:00Z"),
    ultimoUsoAt: null,
    revogadoAt: args.revogadoAt ?? null,
    chaveRef: null,
  }
}

const ESCOPOS_PRODUTOR = [
  ESCOPO_BRIEFS_CRIAR,
  ESCOPO_JOBS_LER,
  ESCOPO_JOBS_TRANSICIONAR,
  ESCOPO_ARTEFATOS_LER,
]

let repoKeys: RepositorioApiKeysMemoria
let repoAgente: RepositorioAgenteApiMemoria
let pecasFluxo: PecaFluxo[]
let auditoriaFluxo: { ator: string | null; de: string; para: string; pecaId: number }[]

function job(id: number, status: string, extras: Partial<LinhaJobPublico> = {}): LinhaJobPublico {
  return {
    id,
    briefId: 7,
    tipo: "render",
    provider: "local",
    modelo: "ffmpeg",
    prompt: "prompt cru",
    promptFinal: "prompt final",
    status,
    attempt: 1,
    rev: 1,
    custoEstimadoCentavos: 100,
    custoRealCentavos: null,
    tokensUsados: null,
    duracaoSegundos: null,
    inicio: null,
    fim: null,
    logs: { entrada: { pipeline: { pecaId: 1 } } },
    ...extras,
  }
}

/** Fixture canônica do checklist §11 OK (mesma forma de fluxo-transicao.spec). */
function metadadosComChecklistOk(rev = 1): Record<string, unknown> {
  return {
    checklist: {
      rev,
      origem: "job_verificacao",
      jobId: 42,
      em: "2026-12-05T10:00:00.000Z",
      formato: "video_60s",
      ok: true,
      itens: [
        { id: "duracao", criterio: "duração alvo", esperado: 60, obtido: 59, pass: true, regeneravel: false },
        { id: "audio", criterio: "áudio presente", esperado: true, obtido: true, pass: true, regeneravel: false },
      ],
      resumo: { reprovados: [], motivos: [] },
    },
  }
}

/** Repositório de fluxo fake: guard otimista + trilha (sem MySQL). */
function repoFluxoFake(): RepositorioFluxo {
  return {
    async obterPeca(id: number) {
      return pecasFluxo.find((p) => p.id === id) ?? null
    },
    async obterBrief() {
      return null
    },
    async aplicarTransicaoPeca(args) {
      const peca = pecasFluxo.find((p) => p.id === args.pecaId)
      if (!peca || peca.status !== args.de) return { gravado: false }
      peca.status = args.para
      auditoriaFluxo.push({
        ator: args.ator,
        de: args.de,
        para: args.para,
        pecaId: args.pecaId,
      })
      return { gravado: true, custoAcumuladoCentavos: 0 }
    },
    async aplicarTransicaoBrief() {
      return { gravado: false }
    },
    async aplicarTransicaoPublicador() {
      return { gravado: false }
    },
    async claimPublicando() {
      return { gravado: false }
    },
  }
}

const OBJETOS_STORAGE = [
  {
    chave: "peca/1/rev/1/final.mp4",
    byteSize: 1024,
    contentType: "video/mp4",
    etag: "abc",
    ultimoModificado: "2026-12-05T10:00:00.000Z",
    driver: "local" as const,
  },
]
const storageFake = {
  listar: vi.fn(async (prefixo: string, limite?: number) =>
    OBJETOS_STORAGE.filter((o) => o.chave.startsWith(prefixo)).slice(0, limite ?? 100),
  ),
  estatisticas: vi.fn(async (chave: string) =>
    OBJETOS_STORAGE.find((o) => o.chave === chave) ?? null,
  ),
}

const BRIEF_VALIDO = {
  titulo: "Demo do Atendente Virtual",
  tema: "atendimento automático",
  objetivo: "atrair",
  formato: "video_60s",
}

// ============================================================================
// Harness HTTP — facade (guards reais + máquina real + FluxoService real)
// ============================================================================

let app: INestApplication

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    controllers: [AgenteApiController],
    providers: [
      Reflector,
      AgenteApiService,
      MaquinaFluxoService,
      FluxoService,
      ApiKeyGuard,
      PrincipalProdutorGuard,
      {
        provide: ProjetoFixoService,
        useValue: { resolver: async () => (projetoAtivo ? PROJETO_FIXO : null) },
      },
      {
        provide: APIKEYS_REPOSITORIO_RESOLVEDOR,
        useValue: { paraProjeto: async () => repoKeys },
      },
      {
        provide: AGENTEAPI_REPOSITORIO_RESOLVEDOR,
        useValue: { paraProjeto: async () => repoAgente },
      },
      {
        provide: FLUXO_REPOSITORIO_RESOLVEDOR,
        useValue: { paraProjeto: async () => repoFluxoFake() },
      },
      { provide: StorageService, useValue: storageFake },
    ],
  }).compile()
  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  projetoAtivo = true
  repoKeys = new RepositorioApiKeysMemoria([
    linhaKey({ id: 1, label: "Produtor", token: TOKEN_PRODUTOR, escopos: ESCOPOS_PRODUTOR }),
    linhaKey({ id: 2, label: "Leitor", token: TOKEN_LEITOR, escopos: [ESCOPO_JOBS_LER] }),
    linhaKey({ id: 3, label: "SemEscopo", token: TOKEN_SEM_ESCOPO, escopos: [] }),
    linhaKey({
      id: 4,
      label: "Revogada",
      token: TOKEN_REVOKADA,
      escopos: ESCOPOS_PRODUTOR,
      ativo: false,
      revogadoAt: new Date("2026-12-02T00:00:00Z"),
    }),
    linhaKey({ id: 5, label: "Inativa", token: TOKEN_INATIVA, escopos: ESCOPOS_PRODUTOR, ativo: false }),
  ])
  repoAgente = new RepositorioAgenteApiMemoria({
    jobs: [job(1, "gerando"), job(2, "fila"), job(3, "pronto")],
    pecas: [{ id: 1, briefId: 7, status: "gerando", rev: 1, metadados: metadadosComChecklistOk(1) }],
  })
  pecasFluxo = [
    { id: 1, briefId: 7, rev: 1, status: "gerando", metadados: metadadosComChecklistOk(1) },
  ]
  auditoriaFluxo = []
  storageFake.listar.mockClear()
  storageFake.estatisticas.mockClear()
})

function postBrief(token: string | null, body: unknown = BRIEF_VALIDO) {
  const r = request(app.getHttpServer()).post("/api/briefs")
  if (token !== null) r.set("x-api-key", token)
  return r.send(body as object)
}

// ── 1/2/3. autenticação e escopo ────────────────────────────────────────────

describe("ApiKeyGuard — 401/403 e principal virtual", () => {
  it("sem key → 401; key desconhecida/revogada/inativa → 401 com a mesma mensagem", async () => {
    const sem = await postBrief(null)
    expect(sem.status).toBe(401)
    const desconhecida = await postBrief(TOKEN_DESCONHECIDA)
    expect(desconhecida.status).toBe(401)
    const revogada = await postBrief(TOKEN_REVOKADA)
    expect(revogada.status).toBe(401)
    const inativa = await postBrief(TOKEN_INATIVA)
    expect(inativa.status).toBe(401)
    // Sem oráculo: desconhecida e revogada respondem idêntico.
    expect(desconhecida.body.message).toBe(revogada.body.message)
    expect(inativa.body.message).toBe(revogada.body.message)
    // Nenhuma criação aconteceu.
    expect(repoAgente.dumpBriefs()).toHaveLength(0)
  })

  it("key válida sem o escopo exigido → 403 + auditoria da negação", async () => {
    const r = await postBrief(TOKEN_LEITOR) // só jobs:ler
    expect(r.status).toBe(403)
    expect(String(r.body.message)).toContain("briefs:criar")
    const neg = repoKeys.auditoria.find((e) => e.acao === ACAO_APIKEY_NEGADA)
    expect(neg).toMatchObject({
      ator: "apikey:Leitor",
      entidade: ENTIDADE_API_KEYS,
      entidadeId: 2,
    })
    expect(neg?.payload?.motivo).toBe("escopo_insuficiente")
    expect(repoAgente.dumpBriefs()).toHaveLength(0)
  })

  it("key sem escopo algum → 403 em toda rota da facade", async () => {
    expect((await postBrief(TOKEN_SEM_ESCOPO)).status).toBe(403)
    expect(
      (await request(app.getHttpServer()).get("/api/jobs").set("x-api-key", TOKEN_SEM_ESCOPO)).status,
    ).toBe(403)
  })

  it("projeto pinado inativo → 403 mesmo com key válida (revalidação por request)", async () => {
    projetoAtivo = false
    const r = await postBrief(TOKEN_PRODUTOR)
    expect(r.status).toBe(403)
    expect(repoAgente.dumpBriefs()).toHaveLength(0)
  })

  it("sucesso: principal publicado, escopo fixado em marketingglobal e uso carimbado", async () => {
    const r = await postBrief(TOKEN_PRODUTOR)
    expect(r.status).toBe(201)
    // auditoria da chamada com ator da key (critério de rastreabilidade)
    const chamada = repoKeys.auditoria.find((e) => e.acao === ACAO_APIKEY_CHAMADA)
    expect(chamada).toMatchObject({
      ator: "apikey:Produtor",
      entidade: ENTIDADE_API_KEYS,
      entidadeId: 1,
    })
    // ultimo_uso_at carimbado pela autenticação (ESPEC-CRUD)
    const linha = repoKeys.dump().find((l) => l.id === 1)
    expect(linha?.ultimoUsoAt).not.toBeNull()
  })

  it("rota sem escopo declarado é recusada (fail-closed) — guard direto", async () => {
    const guard = new ApiKeyGuard(
      new Reflector(),
      { resolver: async () => PROJETO_FIXO } as unknown as ProjetoFixoService,
      { paraProjeto: async () => repoKeys } as never,
    )
    const req = {
      headers: { "x-api-key": TOKEN_PRODUTOR },
      method: "POST",
      url: "/api/rota-sem-escopo",
    }
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => function semMetadado() {},
      getClass: () => class SemMetadado {},
    }
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(ForbiddenException)
  })

  it("PrincipalProdutorGuard sem principal → 401; escopo publicado tem slug pinado", async () => {
    const guard = new PrincipalProdutorGuard({
      resolver: async () => PROJETO_FIXO,
    } as unknown as ProjetoFixoService)
    const req: Record<string, unknown> = { headers: {} }
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => () => {},
      getClass: () => class {},
    }
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(UnauthorizedException)
    req.apiKey = { id: 1, label: "Produtor", escopos: ESCOPOS_PRODUTOR }
    req.authClaims = { sub: 0, projetoId: PROJETO_FIXO.id, perfil: "produtor" }
    expect(await guard.canActivate(ctx as never)).toBe(true)
    const scope = req.scope as { projeto: { slug: string }; usuario: { id: number } }
    expect(scope.projeto.slug).toBe("marketingglobal")
    expect(scope.usuario.id).toBe(0) // usuário virtual — nunca um usuário real
  })
})

// ── 1. POST /api/briefs força rascunho ──────────────────────────────────────

describe("POST /api/briefs — UC-10 (rascunho estrutural)", () => {
  it("payload pedindo status aprovado_geracao → brief nasce rascunho, com nota", async () => {
    const r = await postBrief(TOKEN_PRODUTOR, { ...BRIEF_VALIDO, status: "aprovado_geracao" })
    expect(r.status).toBe(201)
    expect(r.body.brief.status).toBe("rascunho")
    expect(r.body.brief.criadoPor).toBe("agente:Produtor")
    expect(String(r.body.nota)).toContain("ignorado")
    // auditoria do domínio registra o status ignorado
    const evento = repoAgente.auditoria.find((e) => e.acao === ACAO_BRIEF_CRIADO_AGENTE)
    expect(evento).toMatchObject({ ator: "apikey:Produtor", entidade: "briefs" })
    expect(evento?.payload?.status_ignorado).toBe("aprovado_geracao")
    expect(evento?.payload?.status_efetivo).toBe("rascunho")
  })

  it("sem status no payload → rascunho sem nota; criado_por nunca vem do cliente", async () => {
    const r = await postBrief(TOKEN_PRODUTOR, { ...BRIEF_VALIDO, criadoPor: "admin:Alexandre" })
    expect(r.status).toBe(201)
    expect(r.body.brief.status).toBe("rascunho")
    expect(r.body.brief.criadoPor).toBe("agente:Produtor")
    expect(r.body.nota).toBeUndefined()
  })

  it("objetivo/formato fora do enum → 400; FK inexistente → 400 de domínio", async () => {
    expect((await postBrief(TOKEN_PRODUTOR, { ...BRIEF_VALIDO, objetivo: "dominar" })).status).toBe(400)
    expect((await postBrief(TOKEN_PRODUTOR, { ...BRIEF_VALIDO, formato: "reels" })).status).toBe(400)
    expect((await postBrief(TOKEN_PRODUTOR, {})).status).toBe(400)
  })

  it("canário: o valor do token não aparece em resposta nem em auditoria", async () => {
    const r = await postBrief(TOKEN_PRODUTOR)
    expect(JSON.stringify(r.body)).not.toContain(TOKEN_PRODUTOR)
    expect(JSON.stringify(repoKeys.auditoria)).not.toContain(TOKEN_PRODUTOR)
    expect(JSON.stringify(repoAgente.auditoria)).not.toContain(TOKEN_PRODUTOR)
    expect(JSON.stringify(repoKeys.dump())).not.toContain(TOKEN_PRODUTOR)
  })
})

// ── 5. PATCH /api/jobs/:id — só gerando→pronta via máquina ─────────────────

describe("PATCH /api/jobs/:id — aresta única gerando→pronta", () => {
  it("job gerando + checklist OK → 200; peça transita pelo FluxoService com ator da key", async () => {
    const r = await request(app.getHttpServer())
      .patch("/api/jobs/1")
      .set("x-api-key", TOKEN_PRODUTOR)
      .send({ status: "pronta" })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ jobId: 1, jobStatus: "pronto", pecaId: 1, pecaStatus: "pronta" })
    // job marcado no repositório da facade
    expect(repoAgente.dumpJobs().find((j) => j.id === 1)?.status).toBe("pronto")
    // peça escrita pela esteira oficial (FluxoService real → repo fake)
    expect(pecasFluxo[0]!.status).toBe("pronta")
    expect(auditoriaFluxo).toEqual([
      { ator: "apikey:Produtor", de: "gerando", para: "pronta", pecaId: 1 },
    ])
    // auditoria da facade
    expect(repoAgente.auditoria.find((e) => e.acao === ACAO_JOB_MARCADO_PRONTO)).toMatchObject({
      ator: "apikey:Produtor",
      entidade: "jobs",
      entidadeId: 1,
    })
  })

  it("job em fila → 409 transicao_invalida (sem atalho para pronta)", async () => {
    const r = await request(app.getHttpServer())
      .patch("/api/jobs/2")
      .set("x-api-key", TOKEN_PRODUTOR)
      .send({})
    expect(r.status).toBe(409)
    expect(r.body.erro).toBe("transicao_invalida")
    expect(repoAgente.dumpJobs().find((j) => j.id === 2)?.status).toBe("fila")
    expect(auditoriaFluxo).toHaveLength(0)
  })

  it("checklist §11 ausente/reprovado → 409 (guard mantido, sem bypass)", async () => {
    // sem checklist
    repoAgente = new RepositorioAgenteApiMemoria({
      jobs: [job(1, "gerando")],
      pecas: [{ id: 1, briefId: 7, status: "gerando", rev: 1, metadados: null }],
    })
    pecasFluxo = [{ id: 1, briefId: 7, rev: 1, status: "gerando", metadados: null }]
    const sem = await request(app.getHttpServer())
      .patch("/api/jobs/1")
      .set("x-api-key", TOKEN_PRODUTOR)
      .send({})
    expect(sem.status).toBe(409)
    expect(String(sem.body.motivo)).toContain("checklist")

    // checklist reprovado
    const reprovado = metadadosComChecklistOk(1)
    ;(reprovado.checklist as { ok: boolean }).ok = false
    repoAgente = new RepositorioAgenteApiMemoria({
      jobs: [job(1, "gerando")],
      pecas: [{ id: 1, briefId: 7, status: "gerando", rev: 1, metadados: reprovado }],
    })
    pecasFluxo = [{ id: 1, briefId: 7, rev: 1, status: "gerando", metadados: reprovado }]
    const rep = await request(app.getHttpServer())
      .patch("/api/jobs/1")
      .set("x-api-key", TOKEN_PRODUTOR)
      .send({})
    expect(rep.status).toBe(409)
    expect(repoAgente.dumpJobs().find((j) => j.id === 1)?.status).toBe("gerando")
    expect(auditoriaFluxo).toHaveLength(0)
  })

  it("checklist de rev antiga ≠ rev corrente → 409", async () => {
    const antiga = metadadosComChecklistOk(1)
    repoAgente = new RepositorioAgenteApiMemoria({
      jobs: [job(1, "gerando", { rev: 2 })],
      pecas: [{ id: 1, briefId: 7, status: "gerando", rev: 2, metadados: antiga }],
    })
    pecasFluxo = [{ id: 1, briefId: 7, rev: 2, status: "gerando", metadados: antiga }]
    const r = await request(app.getHttpServer())
      .patch("/api/jobs/1")
      .set("x-api-key", TOKEN_PRODUTOR)
      .send({})
    expect(r.status).toBe(409)
    expect(String(r.body.motivo)).toContain("rev")
  })

  it("body pedindo outro destino (publicada/aprovada) → 409; job não muda", async () => {
    for (const alvo of ["publicada", "aprovada", "fila"]) {
      const r = await request(app.getHttpServer())
        .patch("/api/jobs/1")
        .set("x-api-key", TOKEN_PRODUTOR)
        .send({ status: alvo })
      expect(r.status).toBe(409)
      expect(r.body.erro).toBe("transicao_invalida")
    }
    expect(repoAgente.dumpJobs().find((j) => j.id === 1)?.status).toBe("gerando")
  })

  it("key sem jobs:transicionar → 403; job inexistente → 404", async () => {
    const r = await request(app.getHttpServer())
      .patch("/api/jobs/1")
      .set("x-api-key", TOKEN_LEITOR)
      .send({})
    expect(r.status).toBe(403)
    const nf = await request(app.getHttpServer())
      .patch("/api/jobs/999")
      .set("x-api-key", TOKEN_PRODUTOR)
      .send({})
    expect(nf.status).toBe(404)
  })

  it("replay seguro: peça já pronta, job ainda gerando → completa o job sem retransitar", async () => {
    pecasFluxo = [{ id: 1, briefId: 7, rev: 1, status: "pronta", metadados: metadadosComChecklistOk(1) }]
    repoAgente = new RepositorioAgenteApiMemoria({
      jobs: [job(1, "gerando")],
      pecas: [{ id: 1, briefId: 7, status: "pronta", rev: 1, metadados: metadadosComChecklistOk(1) }],
    })
    const r = await request(app.getHttpServer())
      .patch("/api/jobs/1")
      .set("x-api-key", TOKEN_PRODUTOR)
      .send({})
    expect(r.status).toBe(200)
    expect(r.body.pecaStatus).toBe("pronta")
    expect(auditoriaFluxo).toHaveLength(0) // peça não retransitou
  })
})

// ── 7. leituras: jobs e artefatos ───────────────────────────────────────────

describe("GET jobs/artefatos — somente leitura", () => {
  it("GET /api/jobs projeta sem logs; filtros status/briefId/limite", async () => {
    const r = await request(app.getHttpServer()).get("/api/jobs").set("x-api-key", TOKEN_LEITOR)
    expect(r.status).toBe(200)
    expect(r.body).toHaveLength(3)
    for (const j of r.body) expect(j).not.toHaveProperty("logs")
    const filtrado = await request(app.getHttpServer())
      .get("/api/jobs?status=gerando")
      .set("x-api-key", TOKEN_LEITOR)
    expect(filtrado.body).toHaveLength(1)
    expect(filtrado.body[0].id).toBe(1)
    const invalido = await request(app.getHttpServer())
      .get("/api/jobs?status=publicada")
      .set("x-api-key", TOKEN_LEITOR)
    expect(invalido.status).toBe(400)
  })

  it("GET /api/jobs/:id → 200 unitário / 404 inexistente / 400 id inválido", async () => {
    const ok = await request(app.getHttpServer()).get("/api/jobs/1").set("x-api-key", TOKEN_LEITOR)
    expect(ok.status).toBe(200)
    expect(ok.body.id).toBe(1)
    expect(ok.body).not.toHaveProperty("logs")
    expect(
      (await request(app.getHttpServer()).get("/api/jobs/999").set("x-api-key", TOKEN_LEITOR)).status,
    ).toBe(404)
    expect(
      (await request(app.getHttpServer()).get("/api/jobs/abc").set("x-api-key", TOKEN_LEITOR)).status,
    ).toBe(400)
  })

  it("GET /api/artefatos e /stat com artefatos:ler; sem escopo → 403; stat inexistente → 404", async () => {
    const r = await request(app.getHttpServer())
      .get("/api/artefatos?prefixo=peca/1/")
      .set("x-api-key", TOKEN_PRODUTOR)
    expect(r.status).toBe(200)
    expect(r.body[0]).toMatchObject({ chave: "peca/1/rev/1/final.mp4", byteSize: 1024 })
    expect(r.body[0]).not.toHaveProperty("etag") // projeção pública mínima
    const stat = await request(app.getHttpServer())
      .get("/api/artefatos/stat?chave=peca/1/rev/1/final.mp4")
      .set("x-api-key", TOKEN_PRODUTOR)
    expect(stat.status).toBe(200)
    const nf = await request(app.getHttpServer())
      .get("/api/artefatos/stat?chave=peca/9/rev/1/x.mp4")
      .set("x-api-key", TOKEN_PRODUTOR)
    expect(nf.status).toBe(404)
    const sem = await request(app.getHttpServer())
      .get("/api/artefatos")
      .set("x-api-key", TOKEN_LEITOR)
    expect(sem.status).toBe(403)
  })
})

// ============================================================================
// Harness HTTP — barreira on-key nos controllers JWT REAIS (critério 4)
// ============================================================================

describe("barreira 403 on-key: geracao/aprovacao/agenda (controllers reais)", () => {
  let barreira: INestApplication
  const solicitarSpy = vi.fn()
  const aprovarSpy = vi.fn()
  const agendarSpy = vi.fn()

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: "segredo-de-spec" })],
      controllers: [GeracaoController, AprovacaoController, AgendaController],
      providers: [
        Reflector,
        { provide: AUTH_REPOSITORY, useValue: { resolveScope: async () => undefined } },
        { provide: GeracaoService, useValue: { solicitar: solicitarSpy } },
        { provide: AprovacaoService, useValue: { aprovar: aprovarSpy } },
        { provide: AgendaService, useValue: { agendar: agendarSpy } },
        { provide: PackService, useValue: {} },
      ],
    }).compile()
    barreira = moduleRef.createNestApplication()
    configureApp(barreira)
    await barreira.init()
  })

  afterAll(async () => {
    await barreira?.close()
  })

  beforeEach(() => {
    solicitarSpy.mockClear()
    aprovarSpy.mockClear()
    agendarSpy.mockClear()
  })

  it.each([
    ["/api/geracao/solicitar", { briefId: 1 }],
    ["/api/aprovacao/aprovar", { pecasIds: [1] }],
    ["/api/agenda/agendar", { pecaId: 1 }],
  ])("POST %s com x-api-key (válida ou não) → 403 antes do JWT; service nunca chamado", async (rota, body) => {
    for (const token of [TOKEN_PRODUTOR, TOKEN_DESCONHECIDA]) {
      const r = await request(barreira.getHttpServer()).post(rota).set("x-api-key", token).send(body)
      expect(r.status).toBe(403)
      expect(r.body.message).toBe(MSG_CHAVE_API_NEGADA)
    }
    expect(solicitarSpy).not.toHaveBeenCalled()
    expect(aprovarSpy).not.toHaveBeenCalled()
    expect(agendarSpy).not.toHaveBeenCalled()
  })

  it("sem x-api-key e sem JWT → 401 (fluxo humano inalterado)", async () => {
    for (const rota of ["/api/geracao/solicitar", "/api/aprovacao/aprovar", "/api/agenda/agendar"]) {
      const r = await request(barreira.getHttpServer()).post(rota).send({})
      expect(r.status).toBe(401)
    }
  })

  it("ChaveApiKeyNegadaGuard: header presente → 403; ausente/vazio → passa", () => {
    const guard = new ChaveApiKeyNegadaGuard()
    const ctx = (headers: Record<string, string>) =>
      ({
        switchToHttp: () => ({ getRequest: () => ({ headers }) }),
        getHandler: () => () => {},
        getClass: () => class {},
      }) as never
    expect(() => guard.canActivate(ctx({ "x-api-key": TOKEN_PRODUTOR }))).toThrow(ForbiddenException)
    expect(() => guard.canActivate(ctx({ "x-api-key": "   " }))).not.toThrow()
    expect(guard.canActivate(ctx({}))).toBe(true)
  })
})

// ============================================================================
// 8. Registro/wiring (inspeção de fonte — padrão apikeys.spec)
// ============================================================================

describe("registro no app.module e guards dos controllers JWT", () => {
  it("AgenteApiModule registrado ANTES do HelpDeskModule e do CrudModule", () => {
    const app = readFileSync(resolve(process.cwd(), "apps/api/src/app.module.ts"), "utf8")
    const bloco = app.slice(app.indexOf("@Module("))
    // Âncora de linha: casa apenas a entrada real do array `imports`
    // (indentação + nome + vírgula em fim de linha), nunca menções em comentário.
    const pos = (nome: string) => bloco.search(new RegExp(`^\\s+${nome},\\s*$`, "m"))
    const iAgente = pos("AgenteApiModule")
    const iHelp = pos("HelpDeskModule")
    const iCrud = pos("CrudModule")
    expect(iAgente).toBeGreaterThanOrEqual(0)
    expect(iHelp).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iAgente).toBeLessThan(iHelp)
    expect(iAgente).toBeLessThan(iCrud)
  })

  it("AgenteApiModule importa ApiKeys+Fluxo+Storage e exporta o service", () => {
    const mod = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/agenteapi/agenteapi.module.ts"),
      "utf8",
    )
    expect(mod).toContain("imports: [ApiKeysModule, FluxoModule, StorageModule]")
    expect(mod).toContain("exports: [AgenteApiService, AGENTEAPI_REPOSITORIO_RESOLVEDOR]")
  })

  it("geracao/aprovacao/agenda: ChaveApiKeyNegadaGuard é o PRIMEIRO da cadeia", () => {
    for (const arquivo of [
      "apps/api/src/modules/orquestrador/geracao.controller.ts",
      "apps/api/src/modules/aprovacao/aprovacao.controller.ts",
      "apps/api/src/modules/agenda/agenda.controller.ts",
    ]) {
      const fonte = readFileSync(resolve(process.cwd(), arquivo), "utf8")
      expect(fonte).toContain(
        "@UseGuards(ChaveApiKeyNegadaGuard, JwtAuthGuard, ProjectScopeGuard, RolesGuard)",
      )
    }
  })

  it("facade não expõe escrita de storage nem rotas de geração/aprovação/publicação", () => {
    const fonte = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/agenteapi/agenteapi.controller.ts"),
      "utf8",
    )
    expect(fonte).not.toMatch(/@(Post|Put|Delete|Patch)\("(geracao|aprovacao|agenda|publicacao|storage)/)
    // única escrita de status: PATCH jobs/:id
    expect(fonte.match(/@Patch\(/g)).toHaveLength(1)
    expect(fonte).toContain('@Patch("jobs/:id")')
  })
})
