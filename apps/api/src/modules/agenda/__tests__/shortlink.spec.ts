// @vitest-environment node
/**
 * Subtarefa 5 (macro #11, "Agenda editorial") — shortlink público
 * `GET /api/p/:code` (UC-04/REQ-F-025/REQ-I-007).
 *
 * Estratégia (mesma família de `marcar-publicado.spec.ts`): stack HTTP real
 * do Nest via `configureApp` (prefixo global `api`), pool mysql2 fake em
 * memória com semântica de statement único atômico, e o CrudController REAL
 * montado no MESMO app — assim o e2e prova que `p/:code` não é sombreada por
 * `:slug/:resource` (o shortlink responde 302/404 sem token; o CRUD segue
 * dono dos slugs reais, atrás do guard dele → 401).
 *
 * Critérios de aceite provados aqui:
 *  - 302 para a url_publicada com os 3 UTMs corretos (slug do canal,
 *    utm_campaign da campanha, pecaId), por short_code direto e pelo
 *    fallback numérico `{base}/p/{pecaId}`;
 *  - cada redirect conta +1 clique, inclusive sob chamadas concorrentes
 *    (12 GETs paralelos ⇒ +12 com UPDATE atômico único);
 *  - code inexistente/malformado → 404 sem contagem (sem query quando
 *    malformado);
 *  - publicação não-publicada (sem url_publicada) → 404 sem contagem;
 *    fallback pega a mais recente NÃO-cancelada (cancelada com URL antiga é
 *    ignorada);
 *  - rota funciona sem autenticação e não é sombreada pelo CRUD (stack);
 *  - contagem quebra (UPDATE lança) → redirect 302 intacto (best-effort);
 *  - UTMs já presentes na url_publicada não são duplicadas nem sobrescritas;
 *  - nenhum segredo/PII em log: único log do caminho é warn estático sem
 *    code/URL;
 *  - `@Public()` no handler, classe sem guards, módulo registrado antes do
 *    CrudModule no AppModule (anti-shadowing, padrão aprovacao.spec).
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Reflector } from "@nestjs/core"
import { JwtModule } from "@nestjs/jwt"
import { Logger } from "@nestjs/common"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { CrudController } from "../../crud/crud.controller"
import { CrudService } from "../../crud/crud.service"
import { PROJECT_DB_FACTORY } from "../../crud/project-db.factory"
import { EscopoOrganizacaoGuard } from "../../../../../../projects/gestao-de-tarefas-global/src/tenancy/escopo-organizacao.guard"
import { IS_PUBLIC_KEY } from "../../../common/decorators/public.decorator"
import { AgendaModule } from "../agenda.module"
import { AGENDA_PROJETOS_LISTEIRO } from "../agendador-publicacao.worker"
import { ShortlinkController } from "../shortlink.controller"
import {
  ShortlinkService,
  codeParaPecaId,
  codeValido,
  montarUrlRedirect,
} from "../shortlink.service"

// ============================================================================
// Banco em memória (somente o que o shortlink lê/escreve)
// ============================================================================

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  status: string | null
  url_publicada: string | null
  short_code: string | null
  cliques: number | null
}

interface Banco {
  publicacoes: PublicacaoRow[]
  canais: Array<{ id: number; nome: string; tipo: string }>
  pecas: Array<{ id: number; brief_id: number }>
  briefs: Array<{ id: number; campanha_id: number | null }>
  campanhas: Array<{ id: number; utm_campaign: string }>
  /** Injeção de falha: o UPDATE de cliques lança (melhor-esforço do redirect). */
  falharUpdateClique?: boolean
  /** Contadores para asserts de "sem query/sem contagem". */
  queries: number
  updates: number
}

function novoBanco(): Banco {
  return {
    publicacoes: [],
    canais: [{ id: 5, nome: "YouTube Global", tipo: "youtube" }],
    pecas: [{ id: 7, brief_id: 70 }],
    briefs: [{ id: 70, campanha_id: 80 }],
    campanhas: [{ id: 80, utm_campaign: "lancamento" }],
    queries: 0,
    updates: 0,
  }
}

/** Cede o event loop — expõe lost-update em implementação SELECT+escrita. */
const tick = () => new Promise((r) => setImmediate(r))

function projetarAlvo(banco: Banco, p: PublicacaoRow): Record<string, unknown> {
  const canal = banco.canais.find((c) => c.id === p.canal_id)
  const peca = banco.pecas.find((x) => x.id === p.peca_id)
  const brief = peca ? banco.briefs.find((b) => b.id === peca.brief_id) : undefined
  const campanha =
    brief && brief.campanha_id != null
      ? banco.campanhas.find((c) => c.id === brief.campanha_id)
      : undefined
  return {
    publicacao_id: p.id,
    peca_id: p.peca_id,
    canal_id: p.canal_id,
    url_publicada: p.url_publicada,
    canal_nome: canal?.nome ?? null,
    canal_tipo: canal?.tipo ?? null,
    utm_campaign: campanha?.utm_campaign ?? null,
  }
}

async function executar(
  banco: Banco,
  sql: string,
  args: unknown[],
): Promise<[unknown, unknown[]]> {
  await tick()
  if (/UPDATE publicacoes SET cliques = COALESCE/i.test(sql)) {
    if (banco.falharUpdateClique) {
      throw new Error("simulação: falha de conexão no UPDATE de cliques")
    }
    banco.updates += 1
    const pub = banco.publicacoes.find((p) => p.id === Number(args[0]))
    if (!pub) return [{ affectedRows: 0 }, []]
    // Semântica do statement único no InnoDB: computa no servidor, atômico.
    pub.cliques = (pub.cliques ?? 0) + 1
    return [{ affectedRows: 1 }, []]
  }
  if (/FROM publicacoes p/i.test(sql)) {
    banco.queries += 1
    let rows = banco.publicacoes
    if (/short_code = \?/i.test(sql)) {
      rows = rows.filter((p) => p.short_code === String(args[0])).slice(0, 1)
    } else if (/p\.peca_id = \?/i.test(sql)) {
      const pecaId = Number(args[0])
      rows = rows
        .filter((p) => p.peca_id === pecaId && (p.status === null || p.status !== "cancelada"))
        .slice()
        .sort((a, b) => b.id - a.id)
        .slice(0, 1)
    } else {
      rows = []
    }
    return [rows.map((p) => projetarAlvo(banco, p)), []]
  }
  throw new Error(`SQL não mapeado pelo fake: ${sql.slice(0, 100)}`)
}

/** Pool fake com a superfície mínima do `poolDoDb` (query/getConnection). */
function criarPoolFake(estado: { banco: Banco }) {
  const pool = {
    query: async (sql: string, args: unknown[] = []) => executar(estado.banco, sql, args),
    execute: async (sql: string, args: unknown[] = []) => executar(estado.banco, sql, args),
    getConnection: () => {
      throw new Error("shortlink não usa transação manual — statement único")
    },
  }
  return pool as unknown as import("mysql2/promise").Pool
}

// ============================================================================
// Stack
// ============================================================================

const PROJETO = 4242
const estado: { banco: Banco } = { banco: novoBanco() }

let app: INestApplication

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: "segredo-de-teste" })],
    // Ordem real do AppModule (AgendaModule antes do CrudModule) — o teste de
    // shadowing abaixo pin-a também a fonte do app.module.ts.
    controllers: [ShortlinkController, CrudController],
    providers: [
      ShortlinkService,
      Reflector,
      {
        provide: AGENDA_PROJETOS_LISTEIRO,
        useValue: { listaProjetos: async () => [PROJETO] },
      },
      {
        provide: PROJECT_DB_FACTORY,
        useValue: { obter: async ({ id }: { id: number }) => ({ $client: criarPoolFake(estado), id }) },
      },
      { provide: AUTH_REPOSITORY, useValue: {} },
      { provide: EscopoOrganizacaoGuard, useValue: { canActivate: () => true } },
      { provide: CrudService, useValue: { listar: async () => ({ items: ["sentinela-crud"] }) } },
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
  estado.banco = novoBanco()
})

/** Semeia a publicação canônica do cenário feliz. */
function semearPublicada(over: Partial<PublicacaoRow> = {}): PublicacaoRow {
  const pub: PublicacaoRow = {
    id: 101,
    peca_id: 7,
    canal_id: 5,
    status: "publicada",
    url_publicada: "https://youtu.be/abc123",
    short_code: "p7",
    cliques: null,
    ...over,
  }
  estado.banco.publicacoes.push(pub)
  return pub
}

// ============================================================================
// Redirect feliz (302 + 3 UTMs + contagem)
// ============================================================================

describe("GET /api/p/:code — redirect com as 3 UTMs e contagem (feliz)", () => {
  it("short_code direto de publicada → 302 para url_publicada com canal/campanha/pecaId, +1 clique", async () => {
    const pub = semearPublicada()

    const res = await request(app.getHttpServer()).get("/api/p/p7")

    expect(res.status).toBe(302)
    expect(res.headers.location).toBe(
      "https://youtu.be/abc123?utm_source=youtube-global&utm_campaign=lancamento&utm_content=7",
    )
    expect(pub.cliques).toBe(1)
  })

  it("fallback numérico ({base}/p/{pecaId} do montarUtmArte) resolve por peça e conta", async () => {
    const pub = semearPublicada()

    const res = await request(app.getHttpServer()).get("/api/p/7")

    expect(res.status).toBe(302)
    expect(res.headers.location).toContain("utm_content=7")
    expect(pub.cliques).toBe(1)
  })

  it("cada redirect conta +1 (dois GETs sequenciais ⇒ cliques 2)", async () => {
    const pub = semearPublicada()

    await request(app.getHttpServer()).get("/api/p/p7").expect(302)
    await request(app.getHttpServer()).get("/api/p/p7").expect(302)

    expect(pub.cliques).toBe(2)
  })

  it("campanha ausente na cadeia cai no default 'organico' (mesma regra do agendamento)", async () => {
    estado.banco.briefs[0]!.campanha_id = null
    semearPublicada()

    const res = await request(app.getHttpServer()).get("/api/p/p7").expect(302)

    expect(new URL(res.headers.location!).searchParams.get("utm_campaign")).toBe("organico")
  })

  it("resposta não ecoa o code nem a URL no corpo (404 é sempre mensagem fixa)", async () => {
    const res = await request(app.getHttpServer()).get("/api/p/nao-existe").expect(404)
    expect(res.body).toEqual({ statusCode: 404, message: "shortlink não encontrado" })
  })
})

// ============================================================================
// 404 sem contagem
// ============================================================================

describe("GET /api/p/:code — 404 sem contagem", () => {
  it("code inexistente → 404, zero UPDATE", async () => {
    semearPublicada()

    const res = await request(app.getHttpServer()).get("/api/p/p999").expect(404)

    expect(res.body.message).toBe("shortlink não encontrado")
    expect(estado.banco.updates).toBe(0)
  })

  it("code malformado → 404 sem sequer consultar o banco (defesa de scanner)", async () => {
    semearPublicada()

    await request(app.getHttpServer()).get(`/api/p/${encodeURIComponent("p7<script>")}`).expect(404)
    await request(app.getHttpServer()).get(`/api/p/${"a".repeat(65)}`).expect(404)

    expect(estado.banco.queries).toBe(0)
    expect(estado.banco.updates).toBe(0)
  })

  it("publicação não-publicada (url_publicada nula) → 404 e cliques intactos", async () => {
    const pub = semearPublicada({ url_publicada: null, status: "agendada" })

    await request(app.getHttpServer()).get("/api/p/p7").expect(404)

    expect(pub.cliques).toBeNull()
    expect(estado.banco.updates).toBe(0)
  })

  it("url_publicada não-http(s) (lixo gravado na base) → 404 sem contagem", async () => {
    const pub = semearPublicada({ url_publicada: "ftp://indevido/x" })

    await request(app.getHttpServer()).get("/api/p/p7").expect(404)

    expect(pub.cliques).toBeNull()
    expect(estado.banco.updates).toBe(0)
  })

  it("fallback: ignora cancelada e pega a mais recente não-cancelada; se ela não tem URL, 404 (URL antiga não vazam)", async () => {
    estado.banco.publicacoes.push(
      {
        id: 200,
        peca_id: 7,
        canal_id: 5,
        status: "cancelada",
        url_publicada: "https://youtu.be/antiga-cancelada",
        short_code: "p7-outro",
        cliques: null,
      },
      {
        id: 201,
        peca_id: 7,
        canal_id: 5,
        status: "agendada",
        url_publicada: null,
        short_code: null,
        cliques: 3,
      },
    )

    await request(app.getHttpServer()).get("/api/p/7").expect(404)

    expect(estado.banco.updates).toBe(0)
    const [cancelada, recente] = estado.banco.publicacoes
    expect(cancelada!.cliques).toBeNull()
    expect(recente!.cliques).toBe(3)
  })
})

// ============================================================================
// Concorrência (UPDATE atômico)
// ============================================================================

describe("GET /api/p/:code — concorrência de cliques", () => {
  it("12 GETs concorrentes (lotes de 4) ⇒ +12 cliques (statement único COALESCE+1)", async () => {
    const pub = semearPublicada({ cliques: 0 })

    // Lotes de 4 conexões simultâneas: o ponto do teste é o interleaving no
    // event loop (12 handlers sobrepostos entre seus `await tick()`), não 12
    // sockets ao mesmo tempo — o servidor efêmero do supertest reseta além
    // disso, o que é artefato do cliente e não da rota.
    const umLote = () =>
      Promise.all(
        Array.from({ length: 4 }, () => request(app.getHttpServer()).get("/api/p/p7")),
      )
    const respostas = (await umLote()).concat(await umLote(), await umLote())

    expect(respostas.every((r) => r.status === 302)).toBe(true)
    expect(respostas.every((r) => new URL(r.headers.location!).searchParams.get("utm_content") === "7")).toBe(true)
    expect(pub.cliques).toBe(12)
    expect(estado.banco.updates).toBe(12)
  })
})

// ============================================================================
// Best-effort da contagem
// ============================================================================

describe("GET /api/p/:code — contagem best-effort", () => {
  it("UPDATE de cliques lança → redirect 302 com as UTMs permanece intacto", async () => {
    semearPublicada()
    estado.banco.falharUpdateClique = true

    const res = await request(app.getHttpServer()).get("/api/p/p7")

    expect(res.status).toBe(302)
    expect(res.headers.location).toContain("utm_source=youtube-global")
  })

  it("falha de contagem loga apenas warn estático — sem code, URL ou mensagem de driver", async () => {
    const avisos: string[] = []
    const spy = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation((msg: unknown) => {
        avisos.push(String(msg))
      })
    semearPublicada()
    estado.banco.falharUpdateClique = true

    await request(app.getHttpServer()).get("/api/p/p7").expect(302)

    expect(spy).toHaveBeenCalled()
    const textoLogs = avisos.join("\n")
    expect(textoLogs).not.toMatch(/youtu\.be|p7|abc123|simula/i)
    spy.mockRestore()
  })
})

// ============================================================================
// Duplicação de UTMs
// ============================================================================

describe("GET /api/p/:code — UTMs já presentes não duplicam", () => {
  it("utm_source pré-existente na url_publicada vence e não se repete; outras UTMs e params ficam", async () => {
    semearPublicada({ url_publicada: "https://youtu.be/abc?utm_source=priorit%C3%A1rio&t=5" })

    const res = await request(app.getHttpServer()).get("/api/p/p7").expect(302)

    const params = new URL(res.headers.location!).searchParams
    expect(params.getAll("utm_source")).toEqual(["prioritário"])
    expect(params.getAll("utm_campaign")).toEqual(["lancamento"])
    expect(params.getAll("utm_content")).toEqual(["7"])
    expect(params.get("t")).toBe("5")
  })
})

// ============================================================================
// Roteamento: pública, não sombreada pelo CRUD
// ============================================================================

describe("GET /api/p/:code — roteamento no stack", () => {
  it("funciona SEM token (302 no feliz, 404 no inexistente — nunca 401/403)", async () => {
    semearPublicada()

    await request(app.getHttpServer()).get("/api/p/p7").expect(302)
    await request(app.getHttpServer()).get("/api/p/sem-token").expect(404)
  })

  it("o slug real do projeto segue pertencendo ao CRUD (guard dele responde 401, não o 404 do shortlink)", async () => {
    const res = await request(app.getHttpServer()).get("/api/marketingglobal/pecas")

    expect(res.status).toBe(401)
    expect(res.body.message).not.toBe("shortlink não encontrado")
  })

  it("handler é @Public e a classe não declara guards (padrão vendas/vitrine-publica)", () => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, ShortlinkController.prototype.redirecionar),
    ).toBe(true)
    expect((Reflect.getMetadata("__guards__", ShortlinkController) ?? []).length).toBe(0)
  })

  it("ShortlinkController está declarado no AgendaModule (que o AppModule importa antes do CrudModule)", () => {
    const controllers = (Reflect.getMetadata("controllers", AgendaModule) ?? []) as unknown[]
    expect(controllers).toContain(ShortlinkController)
  })

  it("app.module registra AgendaModule ANTES de CrudModule (anti-shadowing :slug/:resource)", () => {
    // A ordem de `imports:` do AppModule define a ordem de registro das rotas
    // no Express; `/api/:slug/:resource` do CrudModule sombrearia /api/p/:code.
    const fonte = readFileSync(
      resolve(process.cwd(), "apps/api/src/app.module.ts"),
      "utf8",
    )
    const bloco = fonte.slice(fonte.indexOf("@Module("))
    const iAgenda = bloco.indexOf("AgendaModule,")
    const iCrud = bloco.indexOf("CrudModule,")
    expect(iAgenda).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iAgenda).toBeLessThan(iCrud)
  })
})

// ============================================================================
// Helpers puros
// ============================================================================

describe("helpers do shortlink", () => {
  it("codeValido: aceita [A-Za-z0-9_-] 1..64; rejeita vazio, espaços, >64", () => {
    expect(codeValido("p7")).toBe(true)
    expect(codeValido("p7-5-2")).toBe(true)
    expect(codeValido("")).toBe(false)
    expect(codeValido("p 7")).toBe(false)
    expect(codeValido("p7<script>")).toBe(false)
    expect(codeValido("a".repeat(65))).toBe(false)
  })

  it("codeParaPecaId: {N} e p{N} → N; colisão p{N}-{C} e lixo → null", () => {
    expect(codeParaPecaId("42")).toBe(42)
    expect(codeParaPecaId("p42")).toBe(42)
    expect(codeParaPecaId("P42")).toBe(42)
    expect(codeParaPecaId("p42-3")).toBe(null)
    expect(codeParaPecaId("0")).toBe(null)
    expect(codeParaPecaId("nao")).toBe(null)
  })

  it("montarUrlRedirect: adiciona exatamente as 3 UTMs; null p/ ausente, lixo ou não-http", () => {
    const utm = { source: "youtube-global", campaign: "lancamento", content: "7" }
    expect(montarUrlRedirect(null, utm)).toBeNull()
    expect(montarUrlRedirect("   ", utm)).toBeNull()
    expect(montarUrlRedirect("sem-esquema", utm)).toBeNull()
    expect(montarUrlRedirect("ftp://x/y", utm)).toBeNull()
    const url = montarUrlRedirect("https://youtu.be/abc", utm)
    expect(url).toBe(
      "https://youtu.be/abc?utm_source=youtube-global&utm_campaign=lancamento&utm_content=7",
    )
  })
})
