// @vitest-environment node
/**
 * Subtarefa 1 (macro #11, "Analytics") — API de analytics: agregações,
 * ingestão manual e regra canônica anti-duplicidade (UC-07/FR-07.1/FR-07.2/
 * REQ-F-030/REQ-F-031/REQ-F-032).
 *
 * Estratégia (mesma família de `agenda/__tests__/agenda.spec.ts`): o
 * `RepositorioAnalyticsMySql` VERDADEIRO roda sobre pool mysql2 fake com
 * semântica de transação (BEGIN/COMMIT/ROLLBACK tudo-ou-nada; SELECTs
 * enxergam apenas estado confirmado). As asserções provam, e não simulam:
 *  - GET /analytics/pecas: uma linha por peça publicada com tema/formato do
 *    BRIEF de origem, campanha/canal via joins, views/curtidas/comentarios
 *    resolvidos por MAX entre fontes, cliques/contatos das colunas canônicas;
 *    peça sem publicação e publicação cancelada FICAM FORA;
 *  - GET /analytics/ranking: tema×formato com SUM(contatos)/SUM(cliques)/
 *    COUNT(peças distintas), ordem contatos desc; par com apenas cliques
 *    (contatos=0) entra;
 *  - GET /analytics/resumo: totais + contatos dos últimos 7 dias (histórico
 *    de incrementos em `metrics.historico_contatos`);
 *  - PATCH /analytics/publicacoes/:id/metricas: valores ABSOLUTOS,
 *    idempotente (mesmo payload duas vezes → MESMO resultado), merge por
 *    fonte usa MAX e NUNCA soma (manual=6 + youtube=6 → 6; youtube=8 → 8);
 *    `cliques` no body → 400 (contador é do shortlink); fonte fora de
 *    manual|youtube → 400; inexistente/out-of-tenant → 404;
 *  - tenancy e tríade de guards reais (401/403) e ordem do AppModule
 *    (AnalyticsModule antes do CrudModule — anti-shadowing, precedente de
 *    `agenda/__tests__/shortlink.spec.ts`).
 */
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import type { Pool as MySqlPool } from "mysql2/promise"
import { resolve } from "node:path"
import { readFileSync } from "node:fs"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { AnalyticsController } from "../analytics.controller"
import { AnalyticsModule } from "../analytics.module"
import {
  ANALYTICS_REPOSITORIO_RESOLVEDOR,
  RepositorioAnalyticsMySql,
  type ResolvedorDeRepositorioAnalytics,
} from "../analytics.repositorio"
import {
  AnalyticsService,
  mesclarIngestao,
  resolverFontes,
} from "../analytics.service"

// ============================================================================
// Banco fake com SEMÂNTICA DE TRANSAÇÃO (escrita só sobrevive ao COMMIT)
// ============================================================================

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  status: string
  url_publicada: string | null
  shortlink: string | null
  short_code: string | null
  cliques: number
  contatos: number | null
  metrics: Record<string, unknown> | null
}

interface Banco {
  publicacoes: PublicacaoRow[]
  pecas: { id: number; brief_id: number; rev: number; status: string; formato: string }[]
  briefs: {
    id: number
    tema: string
    formato: string
    objetivo: string
    campanha_id: number | null
  }[]
  campanhas: { id: number; nome: string; utm_campaign: string }[]
  canais: { id: number; tipo: string; nome: string }[]
  transacoes: { commit: number; rollback: number }
}

function novoBanco(): Banco {
  return {
    publicacoes: [],
    pecas: [],
    briefs: [],
    campanhas: [],
    canais: [],
    transacoes: { commit: 0, rollback: 0 },
  }
}

/** JOIN em memória equivalente ao SELECT canônico do repositório. */
function linhasAtivas(banco: Banco): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const pub of banco.publicacoes) {
    if (pub.status === "cancelada") continue
    const peca = banco.pecas.find((x) => x.id === pub.peca_id)
    if (!peca) continue
    const brief = banco.briefs.find((x) => x.id === peca.brief_id)
    if (!brief) continue
    const canal = banco.canais.find((x) => x.id === pub.canal_id)
    if (!canal) continue
    const camp =
      brief.campanha_id == null
        ? undefined
        : banco.campanhas.find((x) => x.id === brief.campanha_id)
    out.push({
      publicacao_id: pub.id,
      peca_id: pub.peca_id,
      publicacao_status: pub.status,
      url_publicada: pub.url_publicada,
      shortlink: pub.shortlink,
      short_code: pub.short_code,
      cliques: pub.cliques,
      contatos: pub.contatos,
      metrics: pub.metrics,
      peca_rev: peca.rev,
      peca_status: peca.status,
      peca_formato: peca.formato,
      brief_id: brief.id,
      tema: brief.tema,
      formato: brief.formato,
      objetivo: brief.objetivo,
      campanha_id: camp?.id ?? null,
      campanha_nome: camp?.nome ?? null,
      utm_campaign: camp?.utm_campaign ?? null,
      canal_id: canal.id,
      canal_nome: canal.nome,
      canal_tipo: canal.tipo,
    })
  }
  return out.sort((a, b) => Number(a.publicacao_id) - Number(b.publicacao_id))
}

function criarPoolFake(banco: Banco): MySqlPool {
  const pool = {
    async execute(sql: string) {
      if (/\bFROM publicacoes pub\b/i.test(sql)) {
        return [linhasAtivas(banco), []]
      }
      throw new Error(`SQL não suportado no pool fake: ${sql}`)
    },
    async getConnection() {
      let pendentes: Array<() => void> = []
      return {
        async query(sql: string, values?: readonly unknown[]) {
          const args = (values ?? []) as unknown[]
          const s = sql.trim()
          if (/^BEGIN\b/i.test(s)) {
            pendentes = []
            return [{ affectedRows: 0 }, []]
          }
          if (/^COMMIT\b/i.test(s)) {
            for (const aplicar of pendentes) aplicar()
            pendentes = []
            banco.transacoes.commit += 1
            return [{}, []]
          }
          if (/^ROLLBACK\b/i.test(s)) {
            pendentes = []
            banco.transacoes.rollback += 1
            return [{}, []]
          }
          if (/^SELECT\b/i.test(s) && /\bFROM publicacoes\b/i.test(s) && /FOR UPDATE/i.test(s)) {
            // SELECT contatos, metrics ... WHERE id = ? LIMIT 1 FOR UPDATE
            const pub = banco.publicacoes.find((x) => x.id === Number(args[0]))
            if (!pub) return [[], []]
            return [
              [
                {
                  contatos: pub.contatos,
                  metrics: pub.metrics == null ? null : structuredClone(pub.metrics),
                },
              ],
              [],
            ]
          }
          if (/^UPDATE publicacoes\b/i.test(s)) {
            const tocaContatos = /contatos = \?/i.test(s)
            const metricsJson = String(args[0])
            const id = Number(tocaContatos ? args[2] : args[1])
            const novoContatos = tocaContatos ? Number(args[1]) : null
            const pub = banco.publicacoes.find((x) => x.id === id)
            if (!pub) return [{ affectedRows: 0 }, []]
            pendentes.push(() => {
              pub.metrics = JSON.parse(metricsJson) as Record<string, unknown>
              if (novoContatos !== null) pub.contatos = novoContatos
            })
            return [{ affectedRows: 1 }, []]
          }
          throw new Error(`SQL não suportado no pool fake: ${sql}`)
        },
        release() {
          /* noop */
        },
      }
    },
  }
  return pool as unknown as MySqlPool
}

// ============================================================================
// Harness HTTP (guards reais + JWT real + resolvedor por projeto)
// ============================================================================

const SECRET = "***"
const ADMIN_ID = 1
const OPERADOR_ID = 2
const PROJETO_A = 10
const PROJETO_B = 99

/** Relógio do serviço (janela de 7 dias do resumo depende dele). */
const AGORA = new Date(Date.UTC(2026, 11, 5, 15, 0, 0)) // sáb 2026-12-05 15:00Z
const DIA_MS = 24 * 60 * 60 * 1000
const emDias = (dias: number): string => new Date(AGORA.getTime() - dias * DIA_MS).toISOString()

const bancos = new Map<number, Banco>()
const resolvedor: ResolvedorDeRepositorioAnalytics = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioAnalyticsMySql(criarPoolFake(banco))
  },
}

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
        projeto: {
          id: projetoId,
          nome: `p${String(projetoId)}`,
          slug: `p${String(projetoId)}`,
          perfil: "admin" as const,
        },
      }
    }
    if (usuarioId === OPERADOR_ID && projetoId === PROJETO_A) {
      return {
        usuario: {
          id: OPERADOR_ID,
          nome: "Opér",
          username: "operador",
          email: null,
          telefone: null,
          cpf: null,
        },
        projeto: { id: projetoId, nome: "a", slug: "a", perfil: "operador" as const },
      }
    }
    return undefined
  },
}

let app: INestApplication
let tokenAdminA = ""
let tokenAdminB = ""
let tokenOperadorA = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

function chamarGet(rota: string, tk?: string) {
  const req = request(app.getHttpServer()).get(`/api/analytics/${rota}`)
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req
}

function chamarPatch(publicacaoId: number | string, body: object, tk?: string) {
  const req = request(app.getHttpServer()).patch(
    `/api/analytics/publicacoes/${String(publicacaoId)}/metricas`,
  )
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req.send(body)
}

// ============================================================================
// Semeadores
// ============================================================================

/**
 * Estado canônico do PROJETO_A:
 *  - peça 1 (rev 2, publicada) do brief 7 "Erros do WhatsApp"×short (campanha
 *    3) com DUAS publicações: 101 youtube (views 4200 do YT, contatos manual
 *    e youtube = 6 → MAX, nunca 12; cliques 38) e 102 instagram (views 300,
 *    contatos 1, cliques 4);
 *  - peça 2 do brief 8 "Preços"×video_60s com publicação 103 só com cliques
 *    (contatos 0 — entra no ranking);
 *  - peça 3 SEM publicação (fora de tudo);
 *  - peça 4 com publicação 104 CANCELADA (fora de tudo);
 *  - peça 5 do brief 9 (mesmo tema/formato da 1) com publicação 105 — segunda
 *    peça no par Erros×short (COUNT DISTINCT = 2).
 */
function semearAnalitico(): Banco {
  const banco = novoBanco()
  banco.briefs.push(
    { id: 7, tema: "Erros do WhatsApp", formato: "short", objetivo: "educar", campanha_id: 3 },
    { id: 8, tema: "Preços", formato: "video_60s", objetivo: "vender", campanha_id: null },
    { id: 9, tema: "Erros do WhatsApp", formato: "short", objetivo: "atrair", campanha_id: 3 },
  )
  banco.campanhas.push({ id: 3, nome: "Dezembro", utm_campaign: "dezembro" })
  banco.canais.push(
    { id: 5, tipo: "youtube", nome: "Canal da Biblioteca" },
    { id: 6, tipo: "instagram", nome: "Instagram Global" },
  )
  banco.pecas.push(
    { id: 1, brief_id: 7, rev: 2, status: "publicada", formato: "short" },
    { id: 2, brief_id: 8, rev: 1, status: "publicada", formato: "video_60s" },
    { id: 3, brief_id: 7, rev: 1, status: "pronta", formato: "short" },
    { id: 4, brief_id: 8, rev: 1, status: "cancelado", formato: "video_60s" },
    { id: 5, brief_id: 9, rev: 1, status: "publicada", formato: "short" },
  )
  banco.publicacoes.push(
    {
      id: 101,
      peca_id: 1,
      canal_id: 5,
      status: "publicada",
      url_publicada: "https://youtu.be/abc",
      shortlink: "https://lnk.teste/p/1?utm_campaign=dezembro&utm_content=1",
      short_code: "p1",
      cliques: 38,
      contatos: 6,
      metrics: {
        fontes: {
          manual: { contatos: 6, em: emDias(2) },
          youtube: {
            views: 4200,
            curtidas: 90,
            comentarios: 12,
            contatos: 6,
            em: emDias(1),
          },
        },
        historico_contatos: [
          { em: emDias(8), delta: 3 },
          { em: emDias(1), delta: 3 },
        ],
      },
    },
    {
      id: 102,
      peca_id: 1,
      canal_id: 6,
      status: "publicada",
      url_publicada: "https://insta.teste/x",
      shortlink: "https://lnk.teste/p/1-6",
      short_code: "p1-6",
      cliques: 4,
      contatos: 1,
      metrics: {
        fontes: { manual: { views: 300, contatos: 1, em: emDias(3) } },
        historico_contatos: [{ em: emDias(3), delta: 1 }],
      },
    },
    {
      id: 103,
      peca_id: 2,
      canal_id: 5,
      status: "manual_pendente",
      url_publicada: null,
      shortlink: "https://lnk.teste/p/2",
      short_code: "p2",
      cliques: 5,
      contatos: 0,
      metrics: null,
    },
    {
      id: 104,
      peca_id: 4,
      canal_id: 5,
      status: "cancelada",
      url_publicada: null,
      shortlink: null,
      short_code: "p4",
      cliques: 99,
      contatos: 99,
      metrics: null,
    },
    {
      id: 105,
      peca_id: 5,
      canal_id: 5,
      status: "publicada",
      url_publicada: "https://youtu.be/def",
      shortlink: "https://lnk.teste/p/5",
      short_code: "p5",
      cliques: 2,
      contatos: 2,
      metrics: { fontes: { manual: { views: 100, contatos: 2, em: emDias(0.5) } } },
    },
  )
  bancos.set(PROJETO_A, banco)
  bancos.set(PROJETO_B, novoBanco())
  return banco
}

function pubRow(banco: Banco, id: number): PublicacaoRow {
  const pub = banco.publicacoes.find((x) => x.id === id)
  if (!pub) throw new Error(`publicação ${String(id)} não semeada`)
  return pub
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AnalyticsController],
    providers: [
      Reflector,
      AnalyticsService,
      { provide: ANALYTICS_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()
  app.get(AnalyticsService).agora = () => AGORA

  tokenAdminA = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenAdminB = await token(ADMIN_ID, PROJETO_B, "admin")
  tokenOperadorA = await token(OPERADOR_ID, PROJETO_A, "operador")
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  bancos.set(PROJETO_A, novoBanco())
  bancos.set(PROJETO_B, novoBanco())
})

// ============================================================================
// GET /api/analytics/pecas — agregações por peça publicada (REQ-F-030)
// ============================================================================

describe("GET /api/analytics/pecas", () => {
  it("retorna peça publicada com tema/formato do brief, campanha, canal e contadores", async () => {
    semearAnalitico()
    const res = await chamarGet("pecas", tokenAdminA)

    expect(res.status).toBe(200)
    const pecas = res.body.pecas as Array<Record<string, unknown>>
    // Peça 3 (sem publicação) e peça 4 (publicação cancelada) ficam FORA.
    expect(pecas.map((p) => p.pecaId)).toEqual([1, 5, 2])

    const p1 = pecas[0] as {
      pecaId: number
      rev: number
      tema: string
      formato: string
      campanha: string | null
      utmCampaign: string | null
      totais: Record<string, number>
      publicacoes: Array<Record<string, unknown>>
    }
    expect(p1.pecaId).toBe(1)
    expect(p1.rev).toBe(2)
    expect(p1.tema).toBe("Erros do WhatsApp")
    expect(p1.formato).toBe("short") // dimensão do BRIEF de origem
    expect(p1.campanha).toBe("Dezembro")
    expect(p1.utmCampaign).toBe("dezembro")
    expect(p1.publicacoes).toHaveLength(2)

    const pub101 = p1.publicacoes.find((x) => x.publicacaoId === 101)!
    expect(pub101.canalNome).toBe("Canal da Biblioteca")
    expect(pub101.canalTipo).toBe("youtube")
    expect(pub101.urlPublicada).toBe("https://youtu.be/abc")
    expect(pub101.shortCode).toBe("p1")
    // Views/curtidas/comentarios resolvidos do metrics.fontes (MAX);
    // cliques/contatos das colunas canônicas.
    expect(pub101.views).toBe(4200)
    expect(pub101.curtidas).toBe(90)
    expect(pub101.comentarios).toBe(12)
    expect(pub101.cliques).toBe(38)
    expect(pub101.contatos).toBe(6)
    expect(pub101.em).toBe(emDias(1))

    // Totais da peça somam as publicações (cada uma já deduplicada por fonte).
    expect(p1.totais).toEqual({ views: 4500, curtidas: 90, comentarios: 12, cliques: 42, contatos: 7 })
  })

  it("ordena por contatos desc e inclui publicação sem métricas (zeros)", async () => {
    semearAnalitico()
    const res = await chamarGet("pecas", tokenAdminA)
    const pecas = res.body.pecas as Array<{
      pecaId: number
      totais: { contatos: number }
      publicacoes: Array<Record<string, unknown>>
    }>
    expect(pecas.map((p) => p.totais.contatos)).toEqual([7, 2, 0])

    const p2 = pecas.find((p) => p.pecaId === 2)
    expect(p2).toBeTruthy()
    const pub103 = p2!.publicacoes[0]!
    expect(pub103.cliques).toBe(5)
    expect(pub103.contatos).toBe(0)
    expect(pub103.views).toBe(0)
    expect(pub103.em).toBeNull()
  })
})

// ============================================================================
// GET /api/analytics/ranking — tema×formato×contatos (REQ-F-031)
// ============================================================================

describe("GET /api/analytics/ranking", () => {
  it("agrega tema×formato com SUM(contatos), SUM(cliques) e COUNT(peças), ordenado por contatos desc", async () => {
    semearAnalitico()
    const res = await chamarGet("ranking", tokenAdminA)

    expect(res.status).toBe(200)
    expect(res.body.ranking).toEqual([
      {
        tema: "Erros do WhatsApp",
        formato: "short",
        contatos: 9, // 6 (pub101) + 1 (pub102) + 2 (pub105)
        cliques: 44, // 38 + 4 + 2
        pecas: 2, // peças 1 e 5 distintas
        publicacoes: 3,
      },
      {
        tema: "Preços",
        formato: "video_60s",
        contatos: 0,
        cliques: 5,
        pecas: 1,
        publicacoes: 1,
      },
    ])
  })

  it("inclui peças com apenas cliques (contatos=0) e exclui peças sem publicação", async () => {
    semearAnalitico()
    const res = await chamarGet("ranking", tokenAdminA)
    const temas = res.body.ranking.map((r: { tema: string }) => r.tema)
    expect(temas).toContain("Preços") // só cliques
    expect(temas).not.toContain("Tema Fantasma") // peça 3 não tem publicação
    // Publicação cancelada (104, contatos 99) não contamina o ranking.
    const precos = res.body.ranking.find((r: { tema: string }) => r.tema === "Preços")
    expect(precos.contatos).toBe(0)
    expect(precos.cliques).toBe(5)
  })
})

// ============================================================================
// GET /api/analytics/resumo — totais + contatos 7d (REQ-F-030, dashboard)
// ============================================================================

describe("GET /api/analytics/resumo", () => {
  it("retorna totais e contatos dos últimos 7 dias (histórico de incrementos)", async () => {
    semearAnalitico()
    const res = await chamarGet("resumo", tokenAdminA)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      pecas: 3,
      publicacoes: 4, // 101, 102, 103, 105 (104 é cancelada)
      views: 4600, // 4200 + 300 + 0 + 100
      curtidas: 90,
      comentarios: 12,
      cliques: 49, // 38 + 4 + 5 + 2
      contatos: 9, // 6 + 1 + 0 + 2 (colunas canônicas)
      // pub101: delta 3 há 8 dias FORA; delta 3 há 1 dia DENTRO;
      // pub102: delta 1 há 3 dias DENTRO; pub105: sem histórico → 0.
      contatos7d: 4,
    })
  })

  it("projeto sem publicações: zeros (banco do projeto da sessão)", async () => {
    bancos.set(PROJETO_A, novoBanco())
    const res = await chamarGet("resumo", tokenAdminA)
    expect(res.status).toBe(200)
    expect(res.body.contatos).toBe(0)
    expect(res.body.contatos7d).toBe(0)
    expect(res.body.publicacoes).toBe(0)
  })
})

// ============================================================================
// PATCH /api/analytics/publicacoes/:id/metricas — ingestão anti-duplicidade
// (REQ-F-032; valores absolutos, MAX por fonte, nunca soma)
// ============================================================================

describe("PATCH /api/analytics/publicacoes/:id/metricas", () => {
  function semearPubLimpa(): Banco {
    const banco = novoBanco()
    banco.briefs.push({ id: 7, tema: "T", formato: "short", objetivo: "atrair", campanha_id: null })
    banco.canais.push({ id: 5, tipo: "youtube", nome: "C" })
    banco.pecas.push({ id: 1, brief_id: 7, rev: 1, status: "publicada", formato: "short" })
    banco.publicacoes.push({
      id: 200,
      peca_id: 1,
      canal_id: 5,
      status: "publicada",
      url_publicada: null,
      shortlink: null,
      short_code: "p200",
      cliques: 7,
      contatos: 0,
      metrics: null,
    })
    bancos.set(PROJETO_A, banco)
    return banco
  }

  it("idempotente: o MESMO payload duas vezes não altera o resultado", async () => {
    const banco = semearPubLimpa()

    const primeiro = await chamarPatch(200, { contatos: 6 }, tokenAdminA)
    expect(primeiro.status).toBe(200)
    expect(primeiro.body.contatos).toBe(6)
    expect(pubRow(banco, 200).contatos).toBe(6)

    const antes = JSON.stringify(pubRow(banco, 200).metrics)
    const segundo = await chamarPatch(200, { contatos: 6 }, tokenAdminA)
    expect(segundo.status).toBe(200)
    expect(segundo.body.contatos).toBe(6)
    expect(pubRow(banco, 200).contatos).toBe(6)

    const metrics = pubRow(banco, 200).metrics as Record<string, unknown>
    const fontes = metrics.fontes as Record<string, Record<string, unknown>>
    expect(fontes.manual).toMatchObject({ contatos: 6 })
    // Resultado = contadores e histórico. `em` é metadado da ÚLTIMA
    // ingestão (relógio fake não avança entre chamadas; a igualdade dele
    // aqui é evidência extra de regravar só o slot da fonte).
    expect(metrics.historico_contatos).toEqual([{ em: AGORA.toISOString(), delta: 6 }])
    expect(JSON.stringify(metrics)).toBe(antes)

    // Uma transação commitada por ingestão, nenhum rollback.
    expect(banco.transacoes).toEqual({ commit: 2, rollback: 0 })
  })

  it("merge por fonte usa MAX, NUNCA soma: manual=6 + youtube=6 → 6; youtube=8 → 8", async () => {
    const banco = semearPubLimpa()

    expect((await chamarPatch(200, { contatos: 6 }, tokenAdminA)).body.contatos).toBe(6)
    expect((await chamarPatch(200, { contatos: 6, fonte: "youtube" }, tokenAdminA)).body.contatos).toBe(6)
    expect(pubRow(banco, 200).contatos).toBe(6) // e NÃO 12

    expect((await chamarPatch(200, { contatos: 8, fonte: "youtube" }, tokenAdminA)).body.contatos).toBe(8)
    expect(pubRow(banco, 200).contatos).toBe(8)

    // Re-ingestão manual antiga não derruba o canônico nem duplica.
    expect((await chamarPatch(200, { contatos: 6 }, tokenAdminA)).body.contatos).toBe(8)
    expect(pubRow(banco, 200).contatos).toBe(8)

    // Histórico só com aumentos reais do canônico: 0→6 (delta 6), 6→8 (delta 2).
    const metrics = pubRow(banco, 200).metrics as {
      historico_contatos: Array<{ delta: number }>
      fontes: Record<string, Record<string, unknown>>
    }
    expect(metrics.historico_contatos.map((h) => h.delta)).toEqual([6, 2])
    expect(metrics.fontes.manual).toMatchObject({ contatos: 6 })
    expect(metrics.fontes.youtube).toMatchObject({ contatos: 8 })
  })

  it("valores são ABSOLUTOS: re-reportear views substitui (não acumula) e não toca contatos", async () => {
    const banco = semearPubLimpa()
    await chamarPatch(200, { views: 100, curtidas: 10, comentarios: 2 }, tokenAdminA)
    await chamarPatch(200, { views: 40 }, tokenAdminA)

    const pub = pubRow(banco, 200)
    expect(pub.contatos).toBe(0) // coluna intocada: fonte não reportou contatos
    const resolvido = resolverFontes(pub.metrics)
    expect(resolvido.views).toBe(40)
    expect(resolvido.curtidas).toBe(10) // campo não mencionado preserva a leitura
    expect(resolvido.comentarios).toBe(2)

    const res = await chamarGet("pecas", tokenAdminA)
    expect(res.body.pecas[0].publicacoes[0].views).toBe(40)
  })

  it("cliques no body → 400 (contador automático do shortlink); fonte inválida → 400; vazio → 400", async () => {
    semearPubLimpa()
    expect((await chamarPatch(200, { cliques: 5 }, tokenAdminA)).status).toBe(400)
    expect((await chamarPatch(200, { contatos: 5, fonte: "twitter" }, tokenAdminA)).status).toBe(400)
    expect((await chamarPatch(200, {}, tokenAdminA)).status).toBe(400)
    expect((await chamarPatch(200, { contatos: -1 }, tokenAdminA)).status).toBe(400)
    expect((await chamarPatch(200, { contatos: 1.5 }, tokenAdminA)).status).toBe(400)
    expect((await chamarPatch("abc", { contatos: 1 }, tokenAdminA)).status).toBe(400)
  })

  it("publicação inexistente → 404 com ROLLBACK e zero UPDATE; out-of-tenant → 404", async () => {
    const banco = semearPubLimpa()
    const res = await chamarPatch(999, { contatos: 1 }, tokenAdminA)
    expect(res.status).toBe(404)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 1 })

    // PROJETO_B tem banco próprio SEM a publicação 200 (tenancy pelo token).
    const out = await chamarPatch(200, { contatos: 1 }, tokenAdminB)
    expect(out.status).toBe(404)
    expect(pubRow(banco, 200).contatos).toBe(0)
  })

  it("query ?fonte=youtube também parametriza a fonte", async () => {
    const banco = semearPubLimpa()
    const res = await request(app.getHttpServer())
      .patch("/api/analytics/publicacoes/200/metricas?fonte=youtube")
      .set("Authorization", `Bearer ${tokenAdminA}`)
      .send({ contatos: 9 })
    expect(res.status).toBe(200)
    const metrics = pubRow(banco, 200).metrics as { fontes: Record<string, unknown> }
    expect(Object.keys(metrics.fontes)).toEqual(["youtube"])
  })
})

// ============================================================================
// Regra pura (unidade) — a MESMA função usada dentro da transação
// ============================================================================

describe("mesclarIngestao (regra canônica, unidade)", () => {
  it("exemplo da subtarefa: manual=6 + youtube=6 → 6; youtube=8 → 8 — nunca soma", () => {
    const um = mesclarIngestao({ contatos: 0, metrics: null }, { fonte: "manual", valores: { contatos: 6 }, agora: AGORA })
    expect(um.contatos).toBe(6)
    const dois = mesclarIngestao({ contatos: 6, metrics: um.metrics }, { fonte: "youtube", valores: { contatos: 6 }, agora: AGORA })
    expect(dois.contatos).toBe(6)
    const tres = mesclarIngestao({ contatos: 6, metrics: dois.metrics }, { fonte: "youtube", valores: { contatos: 8 }, agora: AGORA })
    expect(tres.contatos).toBe(8)
  })

  it("preserva chaves desconhecidas do metrics e slots de outras fontes", () => {
    const atual = {
      contatos: 5,
      metrics: {
        importado_de: "planilha-antiga",
        fontes: { youtube: { views: 10, contatos: 5, em: emDias(4) } },
      },
    }
    const escrita = mesclarIngestao(atual, { fonte: "manual", valores: { contatos: 3 }, agora: AGORA })
    const metrics = escrita.metrics as Record<string, unknown>
    expect(metrics.importado_de).toBe("planilha-antiga")
    const fontes = metrics.fontes as Record<string, Record<string, unknown>>
    expect(fontes.youtube).toEqual({ views: 10, contatos: 5, em: emDias(4) })
    expect(fontes.manual).toEqual({ contatos: 3, em: AGORA.toISOString() })
    expect(escrita.contatos).toBe(5) // MAX(3, 5) — queda de uma fonte não derruba a outra
  })

  it("sem fonte reportando contatos → coluna canônica intocada (null)", () => {
    const escrita = mesclarIngestao({ contatos: 2, metrics: null }, { fonte: "manual", valores: { views: 50 }, agora: AGORA })
    expect(escrita.contatos).toBeNull()
  })
})

// ============================================================================
// Guards, tenancy e wiring
// ============================================================================

describe("guards e wiring", () => {
  it("sem token → 401; operador (não-admin) → 403 nas rotas de analytics", async () => {
    semearAnalitico()
    expect((await chamarGet("pecas")).status).toBe(401)
    expect((await chamarGet("resumo")).status).toBe(401)
    expect((await chamarPatch(101, { contatos: 1 })).status).toBe(401)
    expect((await chamarGet("pecas", tokenOperadorA)).status).toBe(403)
    expect((await chamarPatch(101, { contatos: 1 }, tokenOperadorA)).status).toBe(403)
  })

  it("AnalyticsModule registra o controller e é exportável", () => {
    const controllers = (Reflect.getMetadata("controllers", AnalyticsModule) ?? []) as unknown[]
    expect(controllers).toContain(AnalyticsController)
  })

  it("app.module registra AnalyticsModule ANTES de CrudModule (anti-shadowing :slug/:resource)", () => {
    // A ordem de `imports:` do AppModule define a ordem de registro das rotas
    // no Express; `/api/:slug/:resource` do CrudModule sombrearia
    // `/api/analytics/*` registrada depois (precedente pinado em
    // `agenda/__tests__/shortlink.spec.ts`).
    const fonte = readFileSync(resolve(process.cwd(), "apps/api/src/app.module.ts"), "utf8")
    const bloco = fonte.slice(fonte.indexOf("@Module("))
    const iAnalytics = bloco.indexOf("AnalyticsModule,")
    const iHelpDesk = bloco.indexOf("HelpDeskModule,")
    const iCrud = bloco.indexOf("CrudModule,")
    expect(iAnalytics).toBeGreaterThanOrEqual(0)
    expect(iHelpDesk).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iAnalytics).toBeLessThan(iHelpDesk)
    expect(iAnalytics).toBeLessThan(iCrud)
  })
})
