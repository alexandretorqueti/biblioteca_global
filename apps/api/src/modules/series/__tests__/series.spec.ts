// @vitest-environment node
/**
 * Spec de aceite — série programática (UC-06; macro #11 pos. 12/14,
 * subtarefa 4). Criterião a criterião, sem MySQL e sem provedor real:
 * repositório em memória + adapter LLM fake determinístico (custo zero).
 *
 * Critérios do plano cobertos:
 *  1. Série com N=10 cria EXATAMENTE 10 briefs rascunho numerados 1..10
 *     vinculados à série (prefixo `[Série X · i/N]` no título — visível no
 *     kanban) e series.status rascunho→gerada.
 *  2. Variações vêm de chamada ao LLM (não enumeração estática) e preservam
 *     o tema-mestre como referência (prompt contém o tema-mestre; trocar o
 *     artefato do fake troca os briefs).
 *  3. nBriefs fora de 2..50 → 400 sem escrever nada.
 *  4. Nenhum job vai para fila sem aprovação Admin posterior (o módulo não
 *     conhece o EnfileiradorService; job existente é só o recibo de custo,
 *     status `pronto`; briefs nascem `rascunho`).
 *  5. Custo da geração registrado SEM EXCEÇÃO (sucesso E falha do provedor
 *     deixam linha em jobs com provider/modelo/estimado/real/tokens).
 *  6. Guards: JWT admin/gerente; operador 403; sem token 401; x-api-key 403
 *     (ChaveApiKeyNegadaGuard antes do JWT); brief de origem inexistente ou
 *     de outro projeto → 404; LLM indisponível → 502 sem escrita.
 *  7. Wiring: SeriesModule antes de HelpDesk/Crud, cadeia de guards canônica,
 *     migration 0004 com briefs.serie_id (lacuna UC-06 registrada).
 */
import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { beforeEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest"
import { Test } from "@nestjs/testing"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Reflector } from "@nestjs/core"
import { GUARDS_METADATA } from "@nestjs/common/constants"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import type { UsuarioAutenticado } from "@biblioteca-global/shared"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { ChaveApiKeyNegadaGuard } from "../../../common/guards/chave-api-key-negada.guard"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { ErroPermanente } from "../../orquestrador/adapters/contratos"
import type { AdapterGeracao, EntradaGeracao } from "../../orquestrador/adapters/contratos"

import { SeriesController } from "../series.controller"
import { SeriesService } from "../series.service"
import { SERIES_LLM_PORTA, SERIES_REPOSITORIO_RESOLVEDOR, SerieJaGeradaError } from "../series-tipos"
import type {
  NovaBriefSerie,
  PortaLlmSerie,
  ResolvedorDeRepositorioSeries,
  VariacaoTema,
} from "../series-tipos"
import { RepositorioSeriesMemoria, type SementeBriefMemoria } from "../series.repositorio"
import { montarPromptVariacoes, parseVariacoes } from "../serie-variacoes"
import { tituloDaSerie } from "../series-tipos"

// ============================================================================
// Fixtures
// ============================================================================

const SECRET = "se…-ua"
const ADMIN_ID = 1
const GERENTE_ID = 3
const OPERADOR_ID = 2
const PROJETO_A = 10
const PROJETO_B = 99
const NOME_ADMIN = "Alexandre Produtor"

const ORIGEM: SementeBriefMemoria = {
  id: 7,
  titulo: "Demo do Atendente Virtual",
  tema: "atendimento automático",
  objetivo: "atrair",
  formato: "video_60s",
  campanhaId: 3,
  canalId: 5,
}

/** Variações do fake — marcadores únicos provam que o brief veio do LLM. */
function variacoesFake(prefixo = "VAR"): VariacaoTema[] {
  return Array.from({ length: 10 }, (_, i) => ({
    titulo: `${prefixo}-gancho-${i + 1}: automação de atendimento`,
    tema: `${prefixo}-tema-${i + 1} do atendimento no WhatsApp`,
  }))
}

interface OpcoesLlm {
  artefato?: unknown
  erro?: Error
  custoEstimado?: number
  custoReal?: number
  tokensUsados?: number | null
}

function criarLlmFake(opts: OpcoesLlm = {}) {
  const chamadas: EntradaGeracao[] = []
  const adapter: AdapterGeracao = {
    tipo: "llm",
    provedorId: 42,
    estimarCusto: vi.fn(() => opts.custoEstimado ?? 777),
    gerar: vi.fn(async (entrada: EntradaGeracao) => {
      chamadas.push(entrada)
      if (opts.erro) throw opts.erro
      return {
        artefato:
          opts.artefato ?? JSON.stringify({ variacoes: variacoesFake() }),
        custoReal: opts.custoReal ?? 0, // seed fake → custo ZERO nos testes
        tokensUsados: opts.tokensUsados ?? 1234,
        duracaoSegundos: 3,
        promptFinal: entrada.prompt,
      }
    }),
  }
  return { adapter, chamadas }
}

// Estado re-semeado a cada teste (isolamento total).
let repoA = new RepositorioSeriesMemoria([ORIGEM])
let repoB = new RepositorioSeriesMemoria([])
let llm = criarLlmFake()
let portaRecusa = false

const resolvedor: ResolvedorDeRepositorioSeries = {
  async paraProjeto(projetoId: number) {
    if (projetoId === PROJETO_A) return repoA
    if (projetoId === PROJETO_B) return repoB
    throw new Error(`projeto ${String(projetoId)} sem banco`)
  },
}

const portaLlm: PortaLlmSerie = {
  async llmVigente() {
    if (portaRecusa) {
      throw new ErroPermanente("nenhum modelo ativo do tipo llm em provedores_modelos")
    }
    return { adapter: llm.adapter, linha: { id: 42, nome: "llm-de-spec" } }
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
    if (usuarioId === OPERADOR_ID && projetoId === PROJETO_B) return undefined
    const perfil =
      usuarioId === ADMIN_ID
        ? ("admin" as const)
        : usuarioId === GERENTE_ID
          ? ("gerente" as const)
          : ("operador" as const)
    return {
      usuario: usuario(
        usuarioId,
        usuarioId === ADMIN_ID
          ? NOME_ADMIN
          : usuarioId === GERENTE_ID
            ? "Gerente Global"
            : "Opér",
      ),
      projeto: {
        id: projetoId,
        nome: `p${String(projetoId)}`,
        slug: `p${String(projetoId)}`,
        perfil,
      },
    }
  },
}

// ============================================================================
// Harness HTTP (guards reais + JWT real)
// ============================================================================

let app: INestApplication
let jwt: JwtService
let tokenAdmin = ""
let tokenGerente = ""
let tokenOperador = ""
let tokenAdminB = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  return jwt.signAsync({ sub, projetoId, perfil })
}

function chamar(body: object, tok = tokenAdmin, headers: Record<string, string> = {}) {
  let req = request(app.getHttpServer()).post("/api/series")
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v)
  if (tok) req = req.set("Authorization", `Bearer ${tok}`)
  return req.send(body)
}

const BODY_VALIDO = { temaMestre: "automação de atendimento", nBriefs: 10, briefOrigemId: 7 }

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [SeriesController],
    providers: [
      Reflector,
      SeriesService,
      { provide: SERIES_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: SERIES_LLM_PORTA, useValue: portaLlm },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()
  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()
  jwt = app.get(JwtService)
  tokenAdmin = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenGerente = await token(GERENTE_ID, PROJETO_A, "gerente")
  tokenOperador = await token(OPERADOR_ID, PROJETO_A, "operador")
  tokenAdminB = await token(ADMIN_ID, PROJETO_B, "admin")
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  repoA = new RepositorioSeriesMemoria([ORIGEM])
  repoB = new RepositorioSeriesMemoria([])
  llm = criarLlmFake()
  portaRecusa = false
})

// ============================================================================
// 1. UC-06: N=10 → 10 briefs rascunho numerados, vinculados, série `gerada`
// ============================================================================

describe("POST /api/series — série N=10 (UC-06)", () => {
  it("cria exatamente 10 briefs rascunho numerados 1..10 vinculados à série e marca a série gerada", async () => {
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ status: "gerada", nBriefs: 10 })

    const serieId = res.body.serieId as number
    expect(Number.isSafeInteger(serieId) && serieId > 0).toBe(true)
    expect(res.body.briefs).toHaveLength(10)

    // Numeração i/N visível (resposta + título no kanban).
    res.body.briefs.forEach((b: { numero: string; titulo: string }, idx: number) => {
      expect(b.numero).toBe(`${idx + 1}/10`)
      expect(b.titulo).toContain(`[Série ${serieId} · ${idx + 1}/10]`)
    })

    // Estado no repositório: rascunho, vínculo com a série, herança da origem.
    const gerados = repoA.briefs.filter((b) => b.serieId === serieId)
    expect(gerados).toHaveLength(10)
    for (const b of gerados) {
      expect(b.serieId).toBe(serieId)
      expect(b.status).toBe("rascunho")
      expect(b.formato).toBe(ORIGEM.formato)
      expect(b.objetivo).toBe(ORIGEM.objetivo)
      expect(b.campanhaId).toBe(ORIGEM.campanhaId)
      expect(b.canalId).toBe(ORIGEM.canalId)
      expect(b.criadoPor).toBe(`usuario:${NOME_ADMIN}`)
    }
    // A origem não foi contada como brief da série.
    expect(repoA.briefs).toHaveLength(11)

    const serie = repoA.series.find((s) => s.id === serieId)
    expect(serie).toMatchObject({
      temaMestre: BODY_VALIDO.temaMestre,
      nBriefs: 10,
      briefOrigemId: 7,
      status: "gerada",
    })

    // Auditoria canônica (INSERT-only) do evento de geração.
    expect(repoA.auditoria).toHaveLength(1)
    expect(repoA.auditoria[0]!).toMatchObject({
      acao: "serie_variacoes_geradas",
      entidade: "series",
      entidadeId: serieId,
      ator: NOME_ADMIN,
    })
    expect(repoA.auditoria[0]!.payload).toMatchObject({
      tema_mestre: BODY_VALIDO.temaMestre,
      n_briefs: 10,
      brief_origem_id: 7,
      modelo: "llm-de-spec",
    })
  })

  it("status rascunho fica registrado na linha materializada (RepositorioSeriesMemoria marca rascunho)", async () => {
    // O INSERT SQL fixa status='rascunho'; a memória espelha a coluna —
    // verificação explícita pela projeção persistida no repositório.
    const res = await chamar(BODY_VALIDO)
    expect(res.body.briefs.every((b: { status: string }) => b.status === "rascunho")).toBe(true)
    const serieId = res.body.serieId as number
    expect(repoA.briefs.filter((b) => b.serieId === serieId).every((b) => b.status === "rascunho")).toBe(true)
  })
})

// ============================================================================
// 2. Variações vêm do LLM (não enumeração estática), tema-mestre preservado
// ============================================================================

describe("variações vêm do adapter LLM vigente", () => {
  it("chama o adapter uma vez com prompt contendo tema-mestre e quantidade, e os briefs carregam os temas do artefato", async () => {
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(201)
    expect(llm.adapter.estimarCusto).toHaveBeenCalledTimes(1)
    expect(llm.adapter.gerar).toHaveBeenCalledTimes(1)
    expect(llm.chamadas).toHaveLength(1)
    const entrada = llm.chamadas[0]!
    expect(entrada.quantidade).toBe(10)
    expect(entrada.prompt).toContain("automação de atendimento")
    expect(entrada.prompt).toContain("10 variações")
    // referência à origem no prompt (formato/objetivo do brief original)
    expect(entrada.prompt).toContain(ORIGEM.formato)

    // Os temas dos briefs SÃO os do artefato fake (prova anti-estática).
    const serieId = res.body.serieId as number
    const gerados = repoA.briefs.filter((b) => b.serieId === serieId)
    expect(gerados.map((b) => b.tema)).toEqual(variacoesFake().map((v) => v.tema))
  })

  it("trocar o artefato do LLM troca os briefs gerados (nada hard-coded)", async () => {
    const custom = variacoesFake("OUTRO").map((v) => ({ titulo: v.titulo, tema: v.tema }))
    llm = criarLlmFake({ artefato: JSON.stringify(custom) })
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(201)
    const serieId = res.body.serieId as number
    const gerados = repoA.briefs.filter((b) => b.serieId === serieId)
    expect(gerados.map((b) => b.tema)).toEqual(custom.map((v) => v.tema))
    expect(gerados.every((b) => b.tema.includes("OUTRO"))).toBe(true)
  })

  it("aceita variações em JSON embutido com prosa/cercas e array de strings", async () => {
    const artefato = [
      "Aqui estão as variações:",
      "```json",
      JSON.stringify(variacoesFake("CERCA").map((v) => v.tema)),
      "```",
    ].join("\n")
    llm = criarLlmFake({ artefato })
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(201)
    const gerados = repoA.briefs.filter((b) => b.serieId === (res.body.serieId as number))
    expect(gerados).toHaveLength(10)
    expect(gerados[0]!.tema).toContain("CERCA")
  })
})

// ============================================================================
// 3. nBriefs fora de 2..50 → 400 sem escrever nada
// ============================================================================

describe("validação nBriefs 2..50", () => {
  it.each([1, 51, 0, -5, 10.5, "abc", null, undefined, {}, [10]])(
    "nBriefs=%p → 400 e nada escrito",
    async (valor) => {
      const res = await chamar({ ...BODY_VALIDO, nBriefs: valor })
      expect(res.status).toBe(400)
      expect(repoA.series).toHaveLength(0)
      expect(repoA.jobs).toHaveLength(0)
      expect(repoA.briefs).toHaveLength(1) // só a origem
      expect(llm.adapter.gerar).not.toHaveBeenCalled()
    },
  )

  it("aceita fronteira 2 e 50 (inteiros)", async () => {
    llm = criarLlmFake({ artefato: JSON.stringify(variacoesFake("F").concat(variacoesFake("G"))) })
    const res2 = await chamar({ ...BODY_VALIDO, nBriefs: 2 })
    expect(res2.status).toBe(201)
    expect(res2.body.briefs).toHaveLength(2)

    // N=50 precisa de 50 variações no artefato — gera lista estendida.
    const muitas = Array.from({ length: 50 }, (_, i) => ({
      titulo: `titulo-${i + 1} do tema mestre`,
      tema: `tema-${i + 1} do tema mestre`,
    }))
    llm = criarLlmFake({ artefato: JSON.stringify(muitas) })
    const res50 = await chamar({ temaMestre: "tema mestre", nBriefs: 50, briefOrigemId: 7 })
    expect(res50.status).toBe(201)
    expect(res50.body.briefs).toHaveLength(50)
    expect(res50.body.briefs[49].numero).toBe("50/50")
  })

  it("temaMestre vazio e briefOrigemId inválido também são 400", async () => {
    expect((await chamar({ ...BODY_VALIDO, temaMestre: "   " })).status).toBe(400)
    expect((await chamar({ ...BODY_VALIDO, temaMestre: 42 })).status).toBe(400)
    expect((await chamar({ ...BODY_VALIDO, briefOrigemId: 0 })).status).toBe(400)
    expect(repoA.series).toHaveLength(0)
    expect(llm.adapter.gerar).not.toHaveBeenCalled()
  })
})

// ============================================================================
// 4. Nenhum job para a fila sem aprovação Admin
// ============================================================================

describe("fila intocada (aprovação Admin é portão único)", () => {
  it("único job criado é o recibo de custo (status pronto, nunca fila/gerando); briefs ficam rascunho", async () => {
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(201)
    expect(repoA.jobs).toHaveLength(1)
    for (const job of repoA.jobs) {
      expect(job.status).not.toBe("fila")
      expect(job.status).not.toBe("gerando")
      expect(job.tipo).toBe("roteiro") // tipo canônico de roteiro
    }
    const serieId = res.body.serieId as number
    const gerados = repoA.briefs.filter((b) => b.serieId === serieId)
    for (const b of gerados) {
      expect(b.status).toBe("rascunho")
      expect(b.status).not.toBe("aprovado_geracao")
      expect(b.status).not.toBe("em_producao")
    }
  })

  it("o módulo NÃO referencia o EnfileiradorService (inspeção de fonte — impossibilidade estrutural)", () => {
    for (const arquivo of [
      "apps/api/src/modules/series/series.service.ts",
      "apps/api/src/modules/series/series.controller.ts",
      "apps/api/src/modules/series/series.module.ts",
      "apps/api/src/modules/series/series.repositorio.ts",
    ]) {
      const fonte = readFileSync(resolve(process.cwd(), arquivo), "utf8")
        // Só o CÓDIGO importa — docstrings podem nomear o enfileirador para
        // explicar a ausência (é o caso do cabeçalho do service).
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "")
      expect(fonte).not.toMatch(/EnfileiradorService|enfileirar\(|custoEstimadoParaJob/)
    }
  })
})

// ============================================================================
// 5. Custo registrado sem exceção
// ============================================================================

describe("registro de custo (jobs)", () => {
  it("sucesso: job pronto com provider/modelo da linha, estimado ANTES, real/tokens depois, custo real zero no fake", async () => {
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(201)
    expect(repoA.jobs).toHaveLength(1)
    const job = repoA.jobs[0]!
    expect(job).toMatchObject({
      tipo: "roteiro",
      provider: "42",
      modelo: "llm-de-spec",
      status: "pronto",
      custoEstimadoCentavos: 777,
      custoRealCentavos: 0,
      tokensUsados: 1234,
      duracaoSegundos: 3,
    })
    expect(job.prompt).toContain("automação de atendimento")
    expect(job.promptFinal).toContain("automação de atendimento")
    expect(job.inicio).toBeInstanceOf(Date)
    expect(job.fim).toBeInstanceOf(Date)
    expect(job.logs).toMatchObject({
      serie_id: res.body.serieId,
      etapa: "variacoes_serie",
      brief_origem_id: 7,
      n_briefs: 10,
    })
    // Resposta expõe o custo — o produtor vê quanto a série saiu.
    expect(res.body.job).toMatchObject({
      provider: "42",
      modelo: "llm-de-spec",
      custoEstimadoCentavos: 777,
      custoRealCentavos: 0,
    })
    // payload de auditoria carrega o custo (vira CAC na calculadora).
    expect(repoA.auditoria[0]!.payload).toMatchObject({
      custo_estimado_centavos: 777,
      custo_real_centavos: 0,
    })
  })

  it("falha do provedor COM cobrança: job falho registra o custo real apurado, série fica rascunho, zero briefs", async () => {
    const erro = Object.assign(new ErroPermanente("quota do provedor estourada"), {
      custoRealCentavos: 15,
    })
    llm = criarLlmFake({ erro })
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(502)
    expect(repoA.jobs).toHaveLength(1)
    expect(repoA.jobs[0]).toMatchObject({
      status: "falho",
      custoRealCentavos: 15,
      custoEstimadoCentavos: 777,
    })
    expect(repoA.series).toHaveLength(1)
    expect(repoA.series[0]!.status).toBe("rascunho")
    expect(repoA.briefs).toHaveLength(1) // só a origem
    expect(repoA.auditoria).toHaveLength(0)
  })

  it("resposta inutilizável (< N variações): custo fica registrado, série rascunho, 502 sem briefs", async () => {
    llm = criarLlmFake({ artefato: JSON.stringify([{ titulo: "só", tema: "uma" }]) })
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(502)
    expect(res.body.message).toMatch(/varia/i)
    expect(repoA.jobs).toHaveLength(1)
    expect(repoA.jobs[0]!.status).toBe("pronto") // a chamada ocorreu e foi paga
    expect(repoA.series[0]!.status).toBe("rascunho")
    expect(repoA.briefs).toHaveLength(1)
  })

  it("sem modelo llm ativo: 502 ANTES de qualquer escrita", async () => {
    portaRecusa = true
    const res = await chamar(BODY_VALIDO)
    expect(res.status).toBe(502)
    expect(repoA.series).toHaveLength(0)
    expect(repoA.jobs).toHaveLength(0)
    expect(repoA.briefs).toHaveLength(1)
  })
})

// ============================================================================
// 6. Guards e tenants
// ============================================================================

describe("autenticação, autorização e escopo", () => {
  it("sem token → 401", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/series")
      .send(BODY_VALIDO)
    expect(res.status).toBe(401)
  })

  it("operador → 403 (exigente admin/gerente)", async () => {
    const res = await chamar(BODY_VALIDO, tokenOperador)
    expect(res.status).toBe(403)
    expect(repoA.series).toHaveLength(0)
  })

  it("header x-api-key → 403 antes do JWT (ChaveApiKeyNegadaGuard; API key não materializa série)", async () => {
    const res = await chamar(BODY_VALIDO, tokenAdmin, { "x-api-key": "***" })
    expect(res.status).toBe(403)
    expect(repoA.series).toHaveLength(0)
    expect(llm.adapter.gerar).not.toHaveBeenCalled()
  })

  it("gerente pode criar (role aceita admin E gerente)", async () => {
    const res = await chamar(BODY_VALIDO, tokenGerente)
    expect(res.status).toBe(201)
  })

  it("brief de origem inexistente → 404 sem escrever; origem de outro projeto não vaza (404)", async () => {
    const resInexistente = await chamar({ ...BODY_VALIDO, briefOrigemId: 999 })
    expect(resInexistente.status).toBe(404)
    expect(repoA.series).toHaveLength(0)
    expect(llm.adapter.gerar).not.toHaveBeenCalled()

    // PROJETO_B não tem a origem 7 — o id não cruza tenant pelo endpoint.
    const resCrossTenant = await chamar(BODY_VALIDO, tokenAdminB)
    expect(resCrossTenant.status).toBe(404)
    expect(repoB.series).toHaveLength(0)
    expect(repoA.series).toHaveLength(0)
  })
})

// ============================================================================
// 7. Parser de variações (unidades — a mesma função que o serviço usa)
// ============================================================================

describe("parseVariacoes", () => {
  it("extrai de objeto {variacoes}, array raiz, cercas de código e linhas numeradas", () => {
    const alvos = variacoesFake("P")
    const casos: Array<[string, unknown]> = [
      ["objeto com chave", JSON.stringify({ variacoes: alvos })],
      ["array raiz", JSON.stringify(alvos)],
      ["array de strings", JSON.stringify(alvos.map((v) => v.tema))],
      ["prosa + cerca", `Veja:\n\`\`\`json\n${JSON.stringify(alvos)}\n\`\`\``],
      [
        "linhas numeradas",
        alvos.map((v, i) => `${i + 1}. ${v.titulo} — ${v.tema}`).join("\n"),
      ],
    ]
    for (const [nome, artefato] of casos) {
      const texto = typeof artefato === "string" ? artefato : JSON.stringify(artefato)
      const parsed = parseVariacoes(texto, 10)
      expect(parsed.ok, nome).toBe(true)
      if (parsed.ok) {
        expect(parsed.variacoes, nome).toHaveLength(10)
        expect(parsed.variacoes[0]!.tema, nome).toContain("P-tema-1")
      }
    }
  })

  it("deduplica e recusa quando sobram menos de N itens utilizáveis", () => {
    const repetidas = [...variacoesFake("D"), ...variacoesFake("D").slice(0, 4)]
    const dedupe = parseVariacoes(JSON.stringify(repetidas), 10)
    expect(dedupe.ok).toBe(true)
    if (dedupe.ok) expect(dedupe.variacoes).toHaveLength(10)

    const insuf = parseVariacoes('[{"titulo":"a","tema":"a"},{"titulo":"b","tema":"b"}]', 5)
    expect(insuf.ok).toBe(false)
    if (!insuf.ok) expect(insuf.motivo).toMatch(/2 varia/)

    expect(parseVariacoes("   ", 3)).toMatchObject({ ok: false })
    expect(parseVariacoes("não há lista aqui", 3).ok).toBe(false)
  })

  it("prompt preserva o tema-mestre como referência da série", () => {
    const prompt = montarPromptVariacoes({
      temaMestre: "IA para pequenas clínicas",
      nBriefs: 5,
      origem: { titulo: "T", tema: "Q", objetivo: "atrair", formato: "short" },
    })
    expect(prompt).toContain("IA para pequenas clínicas")
    expect(prompt).toContain("5 varia")
    expect(prompt).toContain("short")
  })
})

// ============================================================================
// 8. Guarda de concorrência (materialização uma única vez) + formato título
// ============================================================================

describe("guardas internas", () => {
  it("materializar a mesma série duas vezes → SerieJaGeradaError (nada duplica)", async () => {
    const repo = new RepositorioSeriesMemoria([ORIGEM])
    const serie = await repo.criarSerie({ temaMestre: "x", nBriefs: 2, briefOrigemId: 7 })
    const dois: NovaBriefSerie[] = [1, 2].map((i) => ({
      titulo: tituloDaSerie(serie.id, i, 2, `t${String(i)}`),
      tema: `tema ${String(i)}`,
      objetivo: "atrair",
      formato: "video_60s",
      campanhaId: null,
      canalId: null,
      serieId: serie.id,
      criadoPor: "usuario:x",
    }))
    await repo.materializarSerie({ serieId: serie.id, ator: "x", briefs: dois, payloadAuditoria: {} })
    await expect(
      repo.materializarSerie({ serieId: serie.id, ator: "x", briefs: dois, payloadAuditoria: {} }),
    ).rejects.toBeInstanceOf(SerieJaGeradaError)
    expect(repo.briefs.filter((b) => b.serieId === serie.id)).toHaveLength(2)
  })

  it("formato canônico do título: [Série X · i/N]", () => {
    expect(tituloDaSerie(7, 3, 10, "Gancho seco")).toBe("[Série 7 · 3/10] Gancho seco")
  })
})

// ============================================================================
// 9. Wiring (inspeção de fonte — padrão apikeys/agenteapi)
// ============================================================================

describe("registro no app.module e guards do controller", () => {
  it("SeriesModule registrado depois de AgenteApiModule e ANTES de HelpDeskModule/CrudModule", () => {
    const appFonte = readFileSync(resolve(process.cwd(), "apps/api/src/app.module.ts"), "utf8")
    const bloco = appFonte.slice(appFonte.indexOf("@Module("))
    const pos = (nome: string) => bloco.search(new RegExp(`^\\s+${nome},\\s*$`, "m"))
    const iAgente = pos("AgenteApiModule")
    const iSeries = pos("SeriesModule")
    const iHelp = pos("HelpDeskModule")
    const iCrud = pos("CrudModule")
    expect(iAgente).toBeGreaterThanOrEqual(0)
    expect(iSeries).toBeGreaterThanOrEqual(0)
    expect(iHelp).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iSeries).toBeGreaterThan(iAgente)
    expect(iSeries).toBeLessThan(iHelp)
    expect(iSeries).toBeLessThan(iCrud)
  })

  it("controller usa a cadeia canônica de guards com ChaveApiKeyNegadaGuard primeiro", () => {
    const fonte = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/series/series.controller.ts"),
      "utf8",
    )
    expect(fonte).toContain(
      "@UseGuards(ChaveApiKeyNegadaGuard, JwtAuthGuard, ProjectScopeGuard, RolesGuard)",
    )
    const meta = Reflect.getMetadata(GUARDS_METADATA, SeriesController) as Array<{ name: string }>
    expect(meta.map((g) => g.name)).toEqual([
      ChaveApiKeyNegadaGuard.name,
      JwtAuthGuard.name,
      ProjectScopeGuard.name,
      RolesGuard.name,
    ])
    expect(Reflect.getMetadata(ROLES_KEY, SeriesController)).toEqual(["admin", "gerente"])
  })

  it("SeriesModule importa Auth+Orquestrador e exporta o service", () => {
    const mod = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/series/series.module.ts"),
      "utf8",
    )
    expect(mod).toContain("imports: [AuthModule, OrquestradorModule]")
    expect(mod).toContain("exports: [SeriesService, SERIES_REPOSITORIO_RESOLVEDOR, SERIES_LLM_PORTA]")
  })

  it("lacuna UC-06 materializada: schema tem briefs.serie_id e a migration 0004 existe", () => {
    const schema = readFileSync(
      resolve(process.cwd(), "projects/marketingglobal/schema.ts"),
      "utf8",
    )
    expect(schema).toMatch(/serieId: bigint\("serie_id"/) // coluna declarada
    // FK recíproca é deliberadamente só no SQL (migration) — no drizzle
    // fecharia ciclo de inferência com series.briefOrigemId (TS7022).
    const migDir = readdirSync(resolve(process.cwd(), "projects/marketingglobal/migrations"))
    const mig004 = migDir.find((f) => f.startsWith("0004_") && f.endsWith(".sql"))
    expect(mig004).toBeTruthy()
    const sql = readFileSync(
      resolve(process.cwd(), "projects/marketingglobal/migrations", String(mig004)),
      "utf8",
    )
    expect(sql).toMatch(/ALTER TABLE `briefs` ADD `serie_id`/)
    expect(sql).toMatch(/FOREIGN KEY \(`serie_id`\) REFERENCES `series`\(`id`\)/)
  })
})
