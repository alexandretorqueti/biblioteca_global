// @vitest-environment node
/**
 * BATERIA INTEGRADA DE ACEITE — macro #11, posição 12/14, subtarefa 5.
 * (tarefa: "API para agentes (OpenAPI + API key Produtor) e séries programáticas")
 *
 * Consolida, NUMA SÓ stack HTTP real do Nest, os 5 critérios de aceite da
 * tarefa inteira — sobre os controllers REAIS das subtarefas 1–4
 * (apikeys/agenteapi = st1+st2, openapi = st3, series = st4), com
 * repositórios em memória (zero MySQL) e adapter LLM fake determinístico
 * (custo zero). Suite negativa embutida. Cada `it` nomeia o critério que
 * prova; o mapa critério→teste fica registrado em
 * `docs/evidencias/macro-marketingglobal-12-st5-bateria-aceite.md`.
 *
 * Critérios de aceite da tarefa:
 *  AC1. POST /api/briefs com key Produtor entra como RASCUNHO (UC-10) — e
 *       nada vai para fila na criação por agente.
 *  AC2. Sem key → 401; key inválida/revogada/inativa → 401 (sem oráculo);
 *       key válida sem o escopo da rota → 403.
 *  AC3. OpenAPI gerado no bootstrap e ACESSÍVEL em GET /api/openapi.json
 *       (paths da facade + securityScheme api-key + UI /api/docs em dev).
 *  AC4. Série N=10 cria 10 briefs rascunho NUMERADOS 1/10..10/10 (UC-06),
 *       via LLM (variações do artefato, tema-mestre preservado).
 *  AC5. Agente NÃO dispara geração sem aprovação Admin: x-api-key em
 *       geracao/aprovacao/agenda/series → 403 antes do JWT (spies intocados);
 *       facade só conhece a aresta gerando→pronta (destinos aprovada/
 *       publicada/fila → 409); a porta de aprovação é exclusivamente
 *       humana (JWT admin atinge o service).
 *
 * Canário de segredo (critério transversal): o valor de nenhuma API key
 * aparece em resposta, auditoria, dump de repositório ou documento OpenAPI;
 * a linha da key só carrega SHA-256 (`tokenHash`) + ponteiro do cofre.
 *
 * Rodar SEMPRE a partir da ROOT com o config raiz (armadilha conhecida:
 * `vitest` dentro de apps/api perde o include/exclude do root):
 *   node --no-experimental-strip-types node_modules/vitest/vitest.mjs run \
 *     apps/api/src/__tests__/aceite-agentes-series.spec.ts
 */
import "reflect-metadata"

import { Test } from "@nestjs/testing"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Reflector } from "@nestjs/core"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type { UsuarioAutenticado } from "@biblioteca-global/shared"

import { configureApp } from "../bootstrap"
import {
  CAMINHO_DOCUMENTO,
  CAMINHO_UI,
  SCHEME_API_KEY,
  registrarOpenApi,
} from "../openapi"
import { AUTH_REPOSITORY } from "../modules/auth/auth.repository"
import {
  HEADER_API_KEY,
  MSG_CHAVE_API_NEGADA,
} from "../common/guards/chave-api-key-negada.guard"
import { hashDeToken } from "../modules/apikeys/apikeys.service"
import {
  APIKEYS_REPOSITORIO_RESOLVEDOR,
  RepositorioApiKeysMemoria,
  type LinhaApiKey,
} from "../modules/apikeys/apikeys.repositorio"
import { FluxoService } from "../modules/fluxo/fluxo.service"
import {
  FLUXO_REPOSITORIO_RESOLVEDOR,
  type PecaFluxo,
  type RepositorioFluxo,
} from "../modules/fluxo/fluxo.repositorio"
import { MaquinaFluxoService } from "../modules/fluxo/maquina-fluxo.service"
import { StorageService } from "../modules/storage/storage.service"
import { AgenteApiController } from "../modules/agenteapi/agenteapi.controller"
import { AgenteApiService } from "../modules/agenteapi/agenteapi.service"
import {
  AGENTEAPI_REPOSITORIO_RESOLVEDOR,
  RepositorioAgenteApiMemoria,
} from "../modules/agenteapi/agenteapi.repositorio"
import {
  ACAO_APIKEY_CHAMADA,
  ACAO_APIKEY_NEGADA,
  ESCOPO_ARTEFATOS_LER,
  ESCOPO_BRIEFS_CRIAR,
  ESCOPO_JOBS_LER,
  ESCOPO_JOBS_TRANSICIONAR,
  type LinhaJobPublico,
} from "../modules/agenteapi/agenteapi-tipos"
import { ApiKeyGuard } from "../modules/agenteapi/apikey.guard"
import { PrincipalProdutorGuard } from "../modules/agenteapi/principal-produtor.guard"
import { ProjetoFixoService } from "../modules/agenteapi/projeto-fixo.service"
import { GeracaoController } from "../modules/orquestrador/geracao.controller"
import { GeracaoService } from "../modules/orquestrador/geracao.service"
import { ErroPermanente } from "../modules/orquestrador/adapters/contratos"
import type { AdapterGeracao, EntradaGeracao } from "../modules/orquestrador/adapters/contratos"
import { AprovacaoController } from "../modules/aprovacao/aprovacao.controller"
import { AprovacaoService } from "../modules/aprovacao/aprovacao.service"
import { AgendaController } from "../modules/agenda/agenda.controller"
import { AgendaService } from "../modules/agenda/agenda.service"
import { PackService } from "../modules/agenda/pack.service"
import { SeriesController } from "../modules/series/series.controller"
import { SeriesService } from "../modules/series/series.service"
import {
  SERIES_LLM_PORTA,
  SERIES_REPOSITORIO_RESOLVEDOR,
  type PortaLlmSerie,
  type ResolvedorDeRepositorioSeries,
  type VariacaoTema,
} from "../modules/series/series-tipos"
import {
  RepositorioSeriesMemoria,
  type SementeBriefMemoria,
} from "../modules/series/series.repositorio"

// ============================================================================
// Fixtures — projeto pinado da key é o MESMO da sessão Admin (tenancy única)
// ============================================================================

const PROJETO = { id: 1, nome: "Marketing Global", slug: "marketingglobal" }
const JWT_SECRET = "se…te-5"
const ADMIN_ID = 1
const GERENTE_ID = 3
const OPERADOR_ID = 2
const NOME_ADMIN = "Alexandre Admin"

// Valores-canário: qualquer vazamento (resposta/log/storage/doc) é falha.
const TOKEN_PRODUTOR = "mg_" + "a1".repeat(32)
const TOKEN_LEITOR = "mg_" + "b2".repeat(32)
const TOKEN_SEM_ESCOPO = "mg_" + "c3".repeat(32)
const TOKEN_REVOKADA = "mg_" + "d4".repeat(32)
const TOKEN_INATIVA = "mg_" + "e5".repeat(32)
const TOKEN_DESCONHECIDA = "mg_" + "f6".repeat(32)
const TOKENS = [
  TOKEN_PRODUTOR,
  TOKEN_LEITOR,
  TOKEN_SEM_ESCOPO,
  TOKEN_REVOKADA,
  TOKEN_INATIVA,
  TOKEN_DESCONHECIDA,
] as const

const ESCOPOS_PRODUTOR = [
  ESCOPO_BRIEFS_CRIAR,
  ESCOPO_JOBS_LER,
  ESCOPO_JOBS_TRANSICIONAR,
  ESCOPO_ARTEFATOS_LER,
]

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

const BRIEF_VALIDO = {
  titulo: "Demo do Atendente Virtual",
  tema: "atendimento automático",
  objetivo: "atrair",
  formato: "video_60s",
}

function job(id: number, status: string): LinhaJobPublico {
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
  }
}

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

let pecasFluxo: PecaFluxo[]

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
  listar: async (prefixo: string, limite?: number) =>
    OBJETOS_STORAGE.filter((o) => o.chave.startsWith(prefixo)).slice(0, limite ?? 100),
  estatisticas: async (chave: string) =>
    OBJETOS_STORAGE.find((o) => o.chave === chave) ?? null,
}

// ── série (UC-06) ────────────────────────────────────────────────────────────

const ORIGEM: SementeBriefMemoria = {
  id: 7,
  titulo: "Demo do Atendente Virtual",
  tema: "atendimento automático",
  objetivo: "atrair",
  formato: "video_60s",
  campanhaId: 3,
  canalId: 5,
}

function variacoesFake(n: number, prefixo = "ACEITE"): VariacaoTema[] {
  return Array.from({ length: n }, (_, i) => ({
    titulo: `${prefixo}-gancho-${i + 1}: automação de atendimento`,
    tema: `${prefixo}-tema-${i + 1} do atendimento no WhatsApp`,
  }))
}

let llmChamadas: EntradaGeracao[]
let llmRecusa = false

const llmAdapter: AdapterGeracao = {
  tipo: "llm",
  provedorId: 42,
  estimarCusto: () => 777,
  gerar: async (entrada: EntradaGeracao) => {
    llmChamadas.push(entrada)
    if (llmRecusa) {
      throw new ErroPermanente("nenhum modelo ativo do tipo llm em provedores_modelos")
    }
    return {
      artefato: JSON.stringify({ variacoes: variacoesFake(entrada.quantidade ?? 10) }),
      custoReal: 0,
      tokensUsados: 1234,
      duracaoSegundos: 3,
      promptFinal: entrada.prompt,
    }
  },
}

const portaLlm: PortaLlmSerie = {
  async llmVigente() {
    return { adapter: llmAdapter, linha: { id: 42, nome: "llm-de-aceite" } }
  },
}

// Estado re-semeado a cada teste (isolamento total entre specs).
let repoKeys: RepositorioApiKeysMemoria
let repoAgente: RepositorioAgenteApiMemoria
let repoSeries: RepositorioSeriesMemoria

const resolvedorSeries: ResolvedorDeRepositorioSeries = {
  async paraProjeto(projetoId: number) {
    if (projetoId !== PROJETO.id) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return repoSeries
  },
}

function usuario(id: number, nome: string): UsuarioAutenticado {
  return {
    id,
    nome,
    username: `u${String(id)}`,
    email: null,
    telefone: null,
    cpf: null,
  } as UsuarioAutenticado
}

const authFake = {
  async resolveScope(usuarioId: number, projetoId: number) {
    // Perfil vem da sessão (mesma forma da spec st4): operador existe, mas o
    // RolesGuard (admin|gerente) é quem nega 403 — porta humana correta.
    const perfil =
      usuarioId === ADMIN_ID ? ("admin" as const) : usuarioId === GERENTE_ID ? ("gerente" as const) : ("operador" as const)
    return {
      usuario: usuario(usuarioId, usuarioId === ADMIN_ID ? NOME_ADMIN : `usuário-${String(usuarioId)}`),
      projeto: { id: projetoId, nome: PROJETO.nome, slug: PROJETO.slug, perfil },
    }
  },
}

// ============================================================================
// Stack HTTP integrada — facade de agente + séries + barreira JWT real
// ============================================================================

let app: INestApplication
let jwt: JwtService
let tokenAdmin = ""
let tokenGerente = ""
let tokenOperador = ""
let openApiDoc: Record<string, unknown>

const solicitarSpy = vi_fn()
const aprovarSpy = vi_fn()
const agendarSpy = vi_fn()

/** Spy mínimo sem dependência de `vi` em escopo de módulo (limpeza no beforeEach). */
function vi_fn() {
  const fn: { (...args: unknown[]): Promise<unknown>; calls: unknown[][]; result?: unknown } =
    ((...args: unknown[]) => {
      fn.calls.push(args)
      return Promise.resolve(fn.result)
    }) as never
  return fn
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: JWT_SECRET })],
    controllers: [
      AgenteApiController,
      SeriesController,
      GeracaoController,
      AprovacaoController,
      AgendaController,
    ],
    providers: [
      Reflector,
      // facade de agente (st2)
      AgenteApiService,
      MaquinaFluxoService,
      FluxoService,
      ApiKeyGuard,
      PrincipalProdutorGuard,
      { provide: ProjetoFixoService, useValue: { resolver: async () => PROJETO } },
      {
        provide: APIKEYS_REPOSITORIO_RESOLVEDOR,
        useValue: { paraProjeto: async () => repoKeys },
      },
      {
        provide: AGENTEAPI_REPOSITORIO_RESOLVEDOR,
        useValue: { paraProjeto: async () => repoAgente },
      },
      { provide: FLUXO_REPOSITORIO_RESOLVEDOR, useValue: { paraProjeto: async () => repoFluxoFake() } },
      { provide: StorageService, useValue: storageFake },
      // séries (st4)
      SeriesService,
      { provide: SERIES_REPOSITORIO_RESOLVEDOR, useValue: resolvedorSeries },
      { provide: SERIES_LLM_PORTA, useValue: portaLlm },
      // JWT humano (st2 barreira)
      { provide: AUTH_REPOSITORY, useValue: authFake },
      { provide: GeracaoService, useValue: { solicitar: solicitarSpy } },
      { provide: AprovacaoService, useValue: { aprovarLote: aprovarSpy } },
      { provide: AgendaService, useValue: { agendar: agendarSpy } },
      { provide: PackService, useValue: {} },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  // OpenAPI no bootstrap real (st3): registro ANTES do init (mesma ordem do main.ts).
  openApiDoc = registrarOpenApi(app, { ui: true }) as unknown as Record<string, unknown>
  await app.init()

  jwt = app.get(JwtService)
  tokenAdmin = await jwt.signAsync({ sub: ADMIN_ID, projetoId: PROJETO.id, perfil: "admin" })
  tokenGerente = await jwt.signAsync({ sub: GERENTE_ID, projetoId: PROJETO.id, perfil: "gerente" })
  tokenOperador = await jwt.signAsync({ sub: OPERADOR_ID, projetoId: PROJETO.id, perfil: "operador" })
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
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
    jobs: [job(1, "gerando"), job(2, "fila")],
    pecas: [{ id: 1, briefId: 7, status: "gerando", rev: 1, metadados: metadadosComChecklistOk(1) }],
  })
  pecasFluxo = [{ id: 1, briefId: 7, rev: 1, status: "gerando", metadados: metadadosComChecklistOk(1) }]
  repoSeries = new RepositorioSeriesMemoria([ORIGEM])
  llmChamadas = []
  llmRecusa = false
  solicitarSpy.calls = []
  aprovarSpy.calls = []
  agendarSpy.calls = []
})

function postBrief(token: string | null, body: unknown = BRIEF_VALIDO) {
  const r = request(app.getHttpServer()).post("/api/briefs")
  if (token !== null) r.set(HEADER_API_KEY, token)
  return r.send(body as object)
}

function chamarSerie(body: unknown, tok = tokenAdmin, headers: Record<string, string> = {}) {
  let req = request(app.getHttpServer()).post("/api/series")
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v)
  if (tok) req = req.set("Authorization", `Bearer ${tok}`)
  return req.send(body as object)
}

const BODY_SERIE = { temaMestre: "automação de atendimento", nBriefs: 10, briefOrigemId: 7 }

// ============================================================================
// AC1 — POST /api/briefs com key entra como rascunho (UC-10)
// ============================================================================

describe("AC1 — POST /api/briefs com key Produtor entra como rascunho (UC-10)", () => {
  it("AC1: brief via API key nasce rascunho com criado_por=agente:<label> e zero jobs enfileirados", async () => {
    const antes = repoAgente.dumpJobs().length
    const r = await postBrief(TOKEN_PRODUTOR)
    expect(r.status).toBe(201)
    expect(r.body.brief.status).toBe("rascunho")
    expect(r.body.brief.criadoPor).toBe("agente:Produtor")
    // registro em memória confere com a resposta
    const gravados = repoAgente.dumpBriefs()
    expect(gravados).toHaveLength(1)
    expect(gravados[0]).toMatchObject({ status: "rascunho", criadoPor: "agente:Produtor" })
    // enfileirar exige aprovação Admin: criar brief por key NÃO gera job nenhum
    expect(repoAgente.dumpJobs()).toHaveLength(antes)
  })

  it("AC1 (negativo): payload pedindo status aprovado_geracao é ignorado — rascunho com nota e auditoria", async () => {
    const r = await postBrief(TOKEN_PRODUTOR, { ...BRIEF_VALIDO, status: "aprovado_geracao" })
    expect(r.status).toBe(201)
    expect(r.body.brief.status).toBe("rascunho")
    expect(String(r.body.nota)).toContain("ignorado")
    const evento = repoAgente.auditoria.find((e) => e.acao === "brief_criado_por_agente")
    expect(evento?.payload?.status_ignorado).toBe("aprovado_geracao")
    expect(evento?.payload?.status_efetivo).toBe("rascunho")
  })

  it("AC1 (negativo): enum inválido e payload vazio → 400 sem escrever brief", async () => {
    expect((await postBrief(TOKEN_PRODUTOR, { ...BRIEF_VALIDO, objetivo: "dominar" })).status).toBe(400)
    expect((await postBrief(TOKEN_PRODUTOR, { ...BRIEF_VALIDO, formato: "reels" })).status).toBe(400)
    expect((await postBrief(TOKEN_PRODUTOR, {})).status).toBe(400)
    expect(repoAgente.dumpBriefs()).toHaveLength(0)
  })
})

// ============================================================================
// AC2 — sem key/escopo errado retorna 401/403
// ============================================================================

describe("AC2 — sem key → 401; key válida sem escopo → 403", () => {
  it("AC2: sem key → 401; key desconhecida/revogada/inativa → 401 com a mesma mensagem (sem oráculo)", async () => {
    expect((await postBrief(null)).status).toBe(401)
    const desconhecida = await postBrief(TOKEN_DESCONHECIDA)
    const revogada = await postBrief(TOKEN_REVOKADA)
    const inativa = await postBrief(TOKEN_INATIVA)
    expect(desconhecida.status).toBe(401)
    expect(revogada.status).toBe(401)
    expect(inativa.status).toBe(401)
    expect(desconhecida.body.message).toBe(revogada.body.message)
    expect(inativa.body.message).toBe(revogada.body.message)
    expect(repoAgente.dumpBriefs()).toHaveLength(0)
  })

  it("AC2: key válida sem o escopo da rota → 403 citando o escopo exigido + negação auditada", async () => {
    const r = await postBrief(TOKEN_LEITOR) // só jobs:ler
    expect(r.status).toBe(403)
    expect(String(r.body.message)).toContain(ESCOPO_BRIEFS_CRIAR)
    const neg = repoKeys.auditoria.find((e) => e.acao === ACAO_APIKEY_NEGADA)
    expect(neg).toMatchObject({ ator: "apikey:Leitor", entidade: "api_keys", entidadeId: 2 })
    expect(neg?.payload?.motivo).toBe("escopo_insuficiente")
    expect(repoAgente.dumpBriefs()).toHaveLength(0)
  })

  it("AC2: key sem escopo algum → 403 em toda a facade; escopo certo → 200 (jobs:ler)", async () => {
    expect((await request(app.getHttpServer()).get("/api/jobs").set(HEADER_API_KEY, TOKEN_SEM_ESCOPO)).status).toBe(403)
    expect((await postBrief(TOKEN_SEM_ESCOPO)).status).toBe(403)
    const ok = await request(app.getHttpServer()).get("/api/jobs").set(HEADER_API_KEY, TOKEN_LEITOR)
    expect(ok.status).toBe(200)
    // chamada legítima fica em auditoria com ator da key (rastreabilidade)
    expect(repoKeys.auditoria.some((e) => e.acao === ACAO_APIKEY_CHAMADA && e.ator === "apikey:Leitor")).toBe(true)
  })

  it("AC2: key sem jobs:transicionar → 403 em PATCH /api/jobs/:id", async () => {
    const r = await request(app.getHttpServer())
      .patch("/api/jobs/1")
      .set(HEADER_API_KEY, TOKEN_LEITOR)
      .send({ status: "pronta" })
    expect(r.status).toBe(403)
  })
})

// ============================================================================
// AC3 — OpenAPI gerado e acessível
// ============================================================================

describe("AC3 — OpenAPI publicado e acessível (REQ-NF-007)", () => {
  type Doc = {
    openapi: string
    paths: Record<string, Record<string, { security?: Array<Record<string, unknown>> }>>
    components?: { securitySchemes?: Record<string, { type?: string; in?: string; name?: string }> }
  }

  it("AC3: GET /api/openapi.json responde 200 com documento openapi 3.x igual ao gerado no bootstrap", async () => {
    const res = await request(app.getHttpServer()).get(CAMINHO_DOCUMENTO).expect(200)
    const doc = res.body as Doc
    expect(doc.openapi).toMatch(/^3\./)
    expect(doc).toEqual(openApiDoc)
  })

  it("AC3: documento contém os paths da facade de agente com seus verbos e o securityScheme api-key (header x-api-key)", () => {
    const doc = openApiDoc as Doc
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        "/api/briefs",
        "/api/jobs",
        "/api/jobs/{id}",
        "/api/artefatos",
        "/api/artefatos/stat",
      ]),
    )
    expect(doc.paths["/api/briefs"]?.post).toBeDefined()
    expect(doc.paths["/api/jobs"]?.get).toBeDefined()
    expect(doc.paths["/api/jobs/{id}"]?.patch).toBeDefined()
    const scheme = doc.components?.securitySchemes?.[SCHEME_API_KEY]
    expect(scheme).toMatchObject({ type: "apiKey", in: "header", name: HEADER_API_KEY })
    // cada operação da facade referencia o scheme
    expect(doc.paths["/api/briefs"]?.post?.security).toEqual(
      expect.arrayContaining([expect.objectContaining({ [SCHEME_API_KEY]: [] })]),
    )
  })

  it("AC3: Swagger UI (/api/docs) acessível em modo dev e série UC-06 documentada", async () => {
    const ui = await request(app.getHttpServer()).get(CAMINHO_UI).expect(200)
    expect(String(ui.text)).toMatch(/swagger/i)
    const doc = openApiDoc as Doc
    expect(doc.paths["/api/series"]?.post).toBeDefined()
  })
})

// ============================================================================
// AC4 — série N=10 cria 10 briefs numerados (UC-06)
// ============================================================================

describe("AC4 — POST /api/series com N=10 cria 10 briefs rascunho numerados (UC-06)", () => {
  it("AC4: série N=10 via JWT admin cria exatamente 10 briefs rascunho numerados 1/10..10/10, vinculados e com tema do LLM", async () => {
    const res = await chamarSerie(BODY_SERIE)
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ status: "gerada", nBriefs: 10 })
    expect(res.body.briefs).toHaveLength(10)
    const serieId = res.body.serieId as number
    res.body.briefs.forEach((b: { numero: string; titulo: string; status: string }, idx: number) => {
      expect(b.numero).toBe(`${idx + 1}/10`)
      expect(b.titulo).toContain(`[Série ${String(serieId)} · ${idx + 1}/10]`)
      expect(b.status).toBe("rascunho")
    })
    // estado persistido: vínculo com a série + herança da origem + ator humano
    const gerados = repoSeries.briefs.filter((b) => b.serieId === serieId)
    expect(gerados).toHaveLength(10)
    for (const b of gerados) {
      expect(b.status).toBe("rascunho")
      expect(b.objetivo).toBe(ORIGEM.objetivo)
      expect(b.formato).toBe(ORIGEM.formato)
    }
    // variações vêm do LLM (não enumeração estática), com o tema-mestre no prompt
    expect(llmChamadas).toHaveLength(1)
    expect(llmChamadas[0]?.prompt).toContain(BODY_SERIE.temaMestre)
    expect(gerados.map((b) => b.tema)).toEqual(variacoesFake(10).map((v) => v.tema))
    // custo registrado sem exceção (recibo `pronto` — nunca fila)
    expect(repoSeries.jobs.length).toBeGreaterThan(0)
    expect(repoSeries.jobs.every((j) => j.status === "pronto" || j.status === "falho")).toBe(true)
  })

  it("AC4 (negativo): nBriefs=1 e nBriefs=51 → 400 fora da faixa 2..50, sem tocar LLM nem banco", async () => {
    for (const n of [1, 51]) {
      const r = await chamarSerie({ ...BODY_SERIE, nBriefs: n })
      expect(r.status).toBe(400)
    }
    expect(llmChamadas).toHaveLength(0)
    expect(repoSeries.series).toHaveLength(0)
    expect(repoSeries.briefs).toHaveLength(1) // só a origem
  })

  it("AC4 (negativo): JWT gerente ok (roles admin|gerente); operador → 403; sem token → 401", async () => {
    expect((await chamarSerie(BODY_SERIE, tokenGerente)).status).toBe(201)
    expect((await chamarSerie(BODY_SERIE, tokenOperador)).status).toBe(403)
    expect((await chamarSerie(BODY_SERIE, "")).status).toBe(401)
  })

  it("AC4 (negativo): LLM indisponível → 502 sem briefs materializados", async () => {
    llmRecusa = true
    const r = await chamarSerie(BODY_SERIE)
    expect(r.status).toBe(502)
    expect(repoSeries.briefs.filter((b) => b.serieId !== null)).toHaveLength(0)
  })
})

// ============================================================================
// AC5 — agente não dispara geração sem aprovação Admin
// ============================================================================

describe("AC5 — key de agente jamais dispara geração/aprovação/publicação", () => {
  it.each([
    ["/api/geracao/solicitar", { briefId: 1 }],
    ["/api/aprovacao/aprovar", { pecasIds: [1] }],
    ["/api/agenda/agendar", { pecaId: 1 }],
  ])("AC5: POST %s com x-api-key (válida ou não) → 403 ANTES do JWT; service nunca chamado", async (rota, body) => {
    for (const token of [TOKEN_PRODUTOR, TOKEN_DESCONHECIDA]) {
      const r = await request(app.getHttpServer()).post(rota).set(HEADER_API_KEY, token).send(body)
      expect(r.status).toBe(403)
      expect(r.body.message).toBe(MSG_CHAVE_API_NEGADA)
    }
    expect(solicitarSpy.calls).toHaveLength(0)
    expect(aprovarSpy.calls).toHaveLength(0)
    expect(agendarSpy.calls).toHaveLength(0)
  })

  it("AC5: POST /api/series com x-api-key → 403 (série é gate humano, mesmo com escopos cheios)", async () => {
    const r = await chamarSerie(BODY_SERIE, "", { [HEADER_API_KEY]: TOKEN_PRODUTOR })
    expect(r.status).toBe(403)
    expect(r.body.message).toBe(MSG_CHAVE_API_NEGADA)
    expect(repoSeries.series).toHaveLength(0)
  })

  it("AC5: facade só conhece a aresta gerando→pronta — aprovada/publicada/fila → 409, peça não avança", async () => {
    for (const alvo of ["aprovada", "publicada", "fila", "em_revisao"]) {
      const r = await request(app.getHttpServer())
        .patch("/api/jobs/1")
        .set(HEADER_API_KEY, TOKEN_PRODUTOR)
        .send({ status: alvo })
      expect(r.status).toBe(409)
      expect(r.body.erro).toBe("transicao_invalida")
    }
    expect(repoAgente.dumpJobs().find((j) => j.id === 1)?.status).toBe("gerando")
    expect(pecasFluxo[0]?.status).toBe("gerando")
  })

  it("AC5: a única porta de aprovação é humana — JWT admin atinge o service, key não", async () => {
    aprovarSpy.result = { aprovados: [1], recusada: [] }
    const comKey = await request(app.getHttpServer())
      .post("/api/aprovacao/aprovar")
      .set(HEADER_API_KEY, TOKEN_PRODUTOR)
      .send({ pecasIds: [1] })
    expect(comKey.status).toBe(403)
    const semAuth = await request(app.getHttpServer()).post("/api/aprovacao/aprovar").send({ pecasIds: [1] })
    expect(semAuth.status).toBe(401)
    const admin = await request(app.getHttpServer())
      .post("/api/aprovacao/aprovar")
      .set("Authorization", `Bearer ${tokenAdmin}`)
      .send({ pecasIds: [1] })
    expect(admin.status).toBe(201)
    expect(aprovarSpy.calls).toHaveLength(1)
    expect(aprovarSpy.calls[0]?.[0]).toMatchObject({ projetoId: PROJETO.id, pecaIds: [1] })
  })
})

// ============================================================================
// Canário — nenhum valor de key em resposta, auditoria, dump ou documento
// ============================================================================

describe("Canário de segredo — valor da key nunca vaza (respostas/auditoria/storage/doc)", () => {
  it("canário: tráfego completo (positivo+negativo) não revela nenhum token em resposta, auditoria, dump, storage ou OpenAPI", async () => {
    const respostas: Array<{ onde: string; texto: string }> = []
    const registrar = (onde: string, res: request.Response) =>
      respostas.push({ onde, texto: `${res.text ?? ""}` })

    const ok = await postBrief(TOKEN_PRODUTOR)
    registrar("POST /api/briefs (201)", ok)
    registrar("POST /api/briefs sem key (401)", await postBrief(null))
    registrar("POST /api/briefs key inválida (401)", await postBrief(TOKEN_DESCONHECIDA))
    registrar("POST /api/briefs sem escopo (403)", await postBrief(TOKEN_LEITOR))
    registrar("GET /api/jobs (200)", await request(app.getHttpServer()).get("/api/jobs").set(HEADER_API_KEY, TOKEN_PRODUTOR))
    registrar(
      "PATCH /api/jobs/1 destino vedado (409)",
      await request(app.getHttpServer()).patch("/api/jobs/1").set(HEADER_API_KEY, TOKEN_PRODUTOR).send({ status: "publicada" }),
    )
    registrar(
      "GET /api/artefatos (200)",
      await request(app.getHttpServer()).get("/api/artefatos?prefixo=peca/").set(HEADER_API_KEY, TOKEN_PRODUTOR),
    )
    registrar("POST /api/series com key (403)", await chamarSerie(BODY_SERIE, "", { [HEADER_API_KEY]: TOKEN_PRODUTOR }))
    registrar("POST /api/series (201)", await chamarSerie({ ...BODY_SERIE, nBriefs: 3 }))
    registrar("GET /api/openapi.json", await request(app.getHttpServer()).get(CAMINHO_DOCUMENTO))

    for (const { onde, texto } of respostas) {
      for (const token of TOKENS) {
        expect(texto, `vazamento em ${onde}`).not.toContain(token)
      }
    }

    // repouso: nada em memória/auditoria guarda o valor — só SHA-256 + ponteiro
    const superfícies: Record<string, string> = {
      "repoKeys.dump": JSON.stringify(repoKeys.dump()),
      "repoKeys.auditoria": JSON.stringify(repoKeys.auditoria),
      "repoAgente.auditoria": JSON.stringify(repoAgente.auditoria),
      "repoSeries.auditoria": JSON.stringify(repoSeries.auditoria),
      "openapi.doc": JSON.stringify(openApiDoc),
      storage: JSON.stringify(OBJETOS_STORAGE),
    }
    for (const [nome, blob] of Object.entries(superfícies)) {
      for (const token of TOKENS) {
        expect(blob, `vazamento em ${nome}`).not.toContain(token)
      }
    }

    // a linha da key só carrega hash (não-reversível) — nunca o plaintext
    const linha = repoKeys.dump().find((l) => l.id === 1)
    expect(linha?.tokenHash).toBe(hashDeToken(TOKEN_PRODUTOR))
    expect(linha?.tokenHash).not.toBe(TOKEN_PRODUTOR)
    expect(linha?.tokenHash).toMatch(/^[0-9a-f]{64}$/)
  })
})
