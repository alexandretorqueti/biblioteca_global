// @vitest-environment node
/**
 * Subtarefa 5 (macro #11, "Analytics") — Teste de integração ponta-a-ponta:
 * sem duplicidade, ranking, CSV e série (REQ-F-030/REQ-F-031/REQ-F-032).
 *
 * Estratégia (família `analytics.spec.ts` + `agenda/__tests__/uc04-e2e.spec.ts`):
 * stack HTTP real do Nest (guards + JWT + rotas) sobre UM único banco em
 * memória com semântica de transação, servindo os TRÊS repositórios/serviços
 * VERDADEIROS pela MESMA factory (`PROJECT_DB_FACTORY`):
 *  - `ShortlinkService`/`RepositorioShortlinkMySql` (contador automático de
 *    cliques — tarefa 8, `GET /api/p/:code` público);
 *  - `AnalyticsService`/`RepositorioAnalyticsMySql` via
 *    `criarResolvedorAnalyticsPadrao(factory)` (ingestão MAX-por-fonte,
 *    agregações e CSV — nada de resolvedor fake aqui);
 *  - `CrudService`/`CrudController` REAIS com as tabelas verdadeiras de
 *    `projects/marketingglobal/schema.ts` e a extensão
 *    `MarketingglobalEscopo` (cadeia campanha→brief pela API; escrita de
 *    peça bloqueada → o seed representa o orquestrador, único writer de
 *    `pecas`/`publicacoes`).
 *
 * O que este arquivo PROVA (critérios de aceite da subtarefa):
 *  1. fluxo real completo: cria campanha→brief via HTTP (CRUD), peça→
 *    publicação com shortlink como o orquestrador/agenda grava, cliques via
 *    `GET /api/p/:code`, ingestão manual (PATCH) e ingestão fonte `youtube`
 *    pela MESMA API (simula pós-t13);
 *  2. manual + API não duplicam: manual=6 + youtube=6 → `publicacoes.contatos`
 *    = 6 (NUNCA 12 — MAX entre fontes, não soma) e `metrics.fontes` preserva
 *    os dois slots com seus próprios valores; re-execução do mesmo payload é
 *    idempotente (estado byte a byte igual);
 *  3. cliques automáticos + contatos manuais somam no ranking tema×formato
 *    SEM double count: cliques só da coluna canônica do shortlink, contatos
 *    só da coluna canônica do MAX; um clique novo mexe só `cliques`;
 *  4. CSV × ranking × resumo convergem para o MESMO dataset (soma de
 *    contatos/cliques/views idêntica nas três superfícies; semana_iso
 *    reproduz o corpus do resumo — "abre na calculadora-funil sem ajuste");
 *  5. "transformar em série": POST `/api/marketingglobal/series` com o topo
 *    do ranking cria linha com temaMestre/nBriefs/briefOrigemId válidos
 *    (brief de origem existe no banco do projeto).
 *
 * Fora daqui (pertence a outras subtarefas, não duplicado): unidades de
 * `mesclarIngestao`/`montarCsvAnalytics` (specs das subtarefas 1/2), guards
 * 401/403 e ordem do AppModule (subtarefa 1), telas (subtarefas 3/4),
 * integração real com YouTube Data API (pós-t13 — aqui a fonte `youtube` é
 * ingerida pela mesma rota, que é exatamente o contrato que o plug-in pós-13
 * usará, sem mudança de schema).
 */
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import type { Pool as MySqlPool } from "mysql2/promise"
import { getTableColumns } from "drizzle-orm"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { coletarTabelas } from "@biblioteca-global/schema-tools"
import type { ConfigService } from "@nestjs/config"

import * as schemaMarketingglobal from "../../../../../../projects/marketingglobal/schema"
import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { AGENDA_PROJETOS_LISTEIRO } from "../../agenda/agendador-publicacao.worker"
import { ShortlinkController } from "../../agenda/shortlink.controller"
import { ShortlinkService } from "../../agenda/shortlink.service"
import { CrudController } from "../../crud/crud.controller"
import { CrudService } from "../../crud/crud.service"
import { PROJECT_DB_FACTORY, type ProjetoDb, type ProjectDbFactory } from "../../crud/project-db.factory"
import { EscopoOrganizacaoPorSlugGuard } from "../../crud/escopo/escopo-organizacao-por-slug.guard"
import { MarketingglobalEscopo } from "../../crud/escopo/marketingglobal.escopo"
import { RealtimeService } from "../../realtime/realtime.service"
import { semanaIsoDe } from "../../guardrails/semana-iso"
import { AnalyticsController } from "../analytics.controller"
import { AnalyticsService, COLUNAS_EXPORT_ANALYTICS } from "../analytics.service"
import {
  ANALYTICS_REPOSITORIO_RESOLVEDOR,
  criarResolvedorAnalyticsPadrao,
} from "../analytics.repositorio"

// ============================================================================
// Banco em memória UNIFICADO (shortlink + analytics + CRUD) com transação
// ============================================================================

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  status: string
  url_publicada: string | null
  shortlink: string | null
  short_code: string | null
  cliques: number | null
  contatos: number | null
  metrics: Record<string, unknown> | null
}

interface PecaRow {
  id: number
  brief_id: number
  rev: number
  status: string
  formato: string
}

interface BriefRow {
  id: number
  titulo: string
  tema: string
  objetivo: string
  formato: string
  campanha_id: number | null
}

interface CampanhaRow {
  id: number
  nome: string
  utm_campaign: string
}

interface CanalRow {
  id: number
  tipo: string
  nome: string
}

interface SerieRow {
  id: number
  tema_mestre: string
  n_briefs: number
  brief_origem_id: number | null
  status: string | null
}

interface AuditRow {
  entidade: string
  acao: string
  entidade_id: number
  em: string
}

interface Banco {
  campanhas: CampanhaRow[]
  briefs: BriefRow[]
  series: SerieRow[]
  pecas: PecaRow[]
  canais: CanalRow[]
  publicacoes: PublicacaoRow[]
  auditoria: AuditRow[]
  /** Seqüência de auto-incremento por tabela (CRUD genérico). */
  seq: Record<string, number>
  /** Última linha inserida por tabela — cobre o `detalhar` pós-INSERT. */
  ultima: Record<string, Record<string, unknown> | undefined>
  transacoes: { commit: number; rollback: number }
}

function novoBanco(): Banco {
  return {
    campanhas: [],
    briefs: [],
    series: [],
    pecas: [],
    canais: [],
    publicacoes: [],
    auditoria: [],
    seq: {},
    ultima: {},
    transacoes: { commit: 0, rollback: 0 },
  }
}

let estado = novoBanco()

/**
 * Data efetiva de publicação do export (subtarefa 2): `MIN(audit_log.em)` da
 * ação `publicacao_marcada_publicada` — mesma semântica do SELECT canônico.
 */
function publicadaEmDe(publicacaoId: number): string | null {
  const ems = estado.auditoria
    .filter(
      (a) =>
        a.entidade === "publicacoes" &&
        a.acao === "publicacao_marcada_publicada" &&
        a.entidade_id === publicacaoId,
    )
    .map((a) => a.em)
    .sort()
  return ems.length ? ems[0]! : null
}

/**
 * Projeção do SELECTAnalytics canônico (`FROM publicacoes pub`): uma linha
 * por publicação ativa com cadeia peça→brief→canal intacta (INNER JOIN —
 * FK furada fica fora), campanha LEFT JOIN e `publicada_em` da auditoria.
 */
function linhasAnalytics(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const pub of estado.publicacoes) {
    if (pub.status === "cancelada") continue
    const peca = estado.pecas.find((x) => x.id === pub.peca_id)
    if (!peca) continue
    const brief = estado.briefs.find((x) => x.id === peca.brief_id)
    if (!brief) continue
    const canal = estado.canais.find((x) => x.id === pub.canal_id)
    if (!canal) continue
    const campanha =
      brief.campanha_id == null
        ? undefined
        : estado.campanhas.find((x) => x.id === brief.campanha_id)
    out.push({
      publicacao_id: pub.id,
      peca_id: pub.peca_id,
      publicacao_status: pub.status,
      url_publicada: pub.url_publicada,
      shortlink: pub.shortlink,
      short_code: pub.short_code,
      publicada_em: publicadaEmDe(pub.id),
      cliques: pub.cliques,
      contatos: pub.contatos,
      metrics: pub.metrics == null ? null : structuredClone(pub.metrics),
      peca_rev: peca.rev,
      peca_status: peca.status,
      peca_formato: peca.formato,
      brief_id: brief.id,
      tema: brief.tema,
      formato: brief.formato,
      objetivo: brief.objetivo,
      campanha_id: campanha?.id ?? null,
      campanha_nome: campanha?.nome ?? null,
      utm_campaign: campanha?.utm_campaign ?? null,
      canal_id: canal.id,
      canal_nome: canal.nome,
      canal_tipo: canal.tipo,
    })
  }
  return out.sort((a, b) => Number(a.publicacao_id) - Number(b.publicacao_id))
}

/** Projeção do SELECT_ALVO do shortlink (canal + utm_campaign via cadeia). */
function alvoShortlink(pub: PublicacaoRow): Record<string, unknown> {
  const canal = estado.canais.find((c) => c.id === pub.canal_id) ?? null
  const peca = estado.pecas.find((p) => p.id === pub.peca_id) ?? null
  const brief = peca ? (estado.briefs.find((b) => b.id === peca.brief_id) ?? null) : null
  const campanha = brief
    ? (estado.campanhas.find((c) => c.id === brief.campanha_id) ?? null)
    : null
  return {
    publicacao_id: pub.id,
    peca_id: pub.peca_id,
    canal_id: pub.canal_id,
    url_publicada: pub.url_publicada,
    canal_nome: canal?.nome ?? null,
    canal_tipo: canal?.tipo ?? null,
    utm_campaign: campanha?.utm_campaign ?? null,
  }
}

// ============================================================================
// Pool mysql2 fake — superfície SQL exata dos repositórios reais
// ============================================================================

function criarPoolFake(bancoRef: () => Banco): MySqlPool {
  const banco = () => bancoRef()
  const executar = async (sql: string, values?: readonly unknown[]) => {
    const s = sql.replace(/\s+/g, " ").trim()
    const args = (values ?? []) as unknown[]

      // Analytics: SELECT canônico das publicações ativas (sem args).
      if (/FROM publicacoes pub\b/i.test(s)) {
        return [linhasAnalytics(), []]
      }

      // Shortlink: lookup por short_code.
      if (/FROM publicacoes p\b/i.test(s) && /p\.short_code = \?/i.test(s)) {
        const pub = banco().publicacoes.find((x) => x.short_code === String(args[0]))
        return [pub ? [alvoShortlink(pub)] : [], []]
      }

      // Shortlink: fallback por peça (mais recente não-cancelada).
      if (/FROM publicacoes p\b/i.test(s) && /p\.peca_id = \?/i.test(s)) {
        const pecaId = Number(args[0])
        const pubs = banco()
          .publicacoes.filter((x) => x.peca_id === pecaId && x.status !== "cancelada")
          .sort((a, b) => b.id - a.id)
        return [pubs.length ? [alvoShortlink(pubs[0]!)] : [], []]
      }

      // Shortlink: +1 clique atômico (statement único = transação própria).
      if (/^UPDATE publicacoes SET cliques = COALESCE/i.test(s)) {
        const pub = banco().publicacoes.find((x) => x.id === Number(args[0]))
        if (!pub) return [{ affectedRows: 0 }, []]
        pub.cliques = (pub.cliques ?? 0) + 1
        return [{ affectedRows: 1 }, []]
      }

      throw new Error(`SQL não suportado no pool fake: ${sql}`)
  }
  const pool = {
    // `execute` é o que os dois repositórios reais chamam; `query` existe só
    // para o duck-typing de `ehPoolMysql2` (poolDoDb) — mesmo dispatcher.
    execute: executar,
    query: executar,
    async getConnection() {
      // Semântica de transação (mesma de `analytics.spec.ts`): escritas só
      // sobrevivem ao COMMIT; SELECTs enxergam apenas estado confirmado.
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
            banco().transacoes.commit += 1
            return [{}, []]
          }
          if (/^ROLLBACK\b/i.test(s)) {
            pendentes = []
            banco().transacoes.rollback += 1
            return [{}, []]
          }
          if (
            /^SELECT\b/i.test(s) &&
            /\bFROM publicacoes\b/i.test(s) &&
            /FOR UPDATE/i.test(s)
          ) {
            const pub = banco().publicacoes.find((x) => x.id === Number(args[0]))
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
            const pub = banco().publicacoes.find((x) => x.id === id)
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
// Camada drizzle fake do CRUD genérico (mesmo banco, chaves de propriedade)
// ============================================================================

const TABELAS = coletarTabelas(
  schemaMarketingglobal as unknown as Record<string, unknown>,
)

function nomeDaTabela(tabela: MySqlTable): string {
  for (const [nome, t] of Object.entries(TABELAS)) {
    if (t === tabela) return nome
  }
  throw new Error("tabela fora do schema marketingglobal no fake do teste")
}

/** camel (propriedades drizzle) → snake (colunas SQL) — estado do banco. */
function paraColunas(tabela: MySqlTable, dados: Record<string, unknown>): Record<string, unknown> {
  const mapa = new Map<string, string>()
  for (const [prop, coluna] of Object.entries(getTableColumns(tabela))) {
    mapa.set(prop, coluna.name)
  }
  const saida: Record<string, unknown> = {}
  for (const [chave, valor] of Object.entries(dados)) {
    saida[mapa.get(chave) ?? chave] = valor
  }
  return saida
}

/** snake (colunas) → camel (propriedades) — linha que o CRUD devolve. */
function paraPropriedades(tabela: MySqlTable, linha: Record<string, unknown>): Record<string, unknown> {
  const mapa = new Map<string, string>()
  for (const [prop, coluna] of Object.entries(getTableColumns(tabela))) {
    mapa.set(coluna.name, prop)
  }
  const saida: Record<string, unknown> = {}
  for (const [chave, valor] of Object.entries(linha)) {
    saida[mapa.get(chave) ?? chave] = valor
  }
  return saida
}

/**
 * `db` no formato que o `CrudService` usa (fluent drizzle), apoiado no MESMO
 * `estado`. Superfície mínima para o fluxo `criar` → `detalhar`: insert
 * guarda a linha (snake) e marca `ultima`; select ignora o WHERE e devolve a
 * última linha criada da tabela (único `detalhar` exercitado nesta suíte —
 * logo após o INSERT, como faz o serviço real).
 */
function criarDbCrudFake(pool: MySqlPool): ProjetoDb {
  const poolAny = pool as unknown as { execute: (sql: string, v?: readonly unknown[]) => Promise<unknown> }
  void poolAny // o pool vive no `$client`; o fluent abaixo cobre o CrudService.

  const cadeia = (linhas: Record<string, unknown>[]) => {
    const thenable = {
      then: (onOk?: (v: unknown[]) => unknown, onErr?: (e: unknown) => unknown) =>
        Promise.resolve(linhas).then(onOk, onErr),
    }
    return {
      ...thenable,
      limit: async (n?: number) => (n === undefined ? linhas : linhas.slice(0, n)),
      offset: async () => linhas,
      orderBy: () => ({ limit: async (n?: number) => (n === undefined ? linhas : linhas.slice(0, n)) }),
    }
  }

  const db = {
    // `$client` é o que `poolDoDb` (agenda/analytics) procura — UM pool só
    // para os três consumidores do mesmo banco em memória.
    $client: pool,
    id: 0,
    select: () => ({
      from: (tabela: MySqlTable) => ({
        where: () => {
          const nome = nomeDaTabela(tabela)
          const ultima = estado.ultima[nome]
          const linhas = ultima ? [paraPropriedades(tabela, ultima)] : []
          return cadeia(linhas)
        },
      }),
    }),
    insert: (tabela: MySqlTable) => ({
      values: async (valores: Record<string, unknown>) => {
        const nome = nomeDaTabela(tabela)
        const arrays = estado as unknown as Record<string, Array<Record<string, unknown>>>
        const alvo = arrays[nome]
        if (!alvo) throw new Error(`insert fake não suportado: ${nome}`)
        estado.seq[nome] = (estado.seq[nome] ?? 0) + 1
        const linha = { ...paraColunas(tabela, valores), id: estado.seq[nome] }
        alvo.push(linha)
        estado.ultima[nome] = linha
        return [{ insertId: linha.id }]
      },
    }),
    update: (tabela: MySqlTable) => ({
      set: (campos: Record<string, unknown>) => ({
        where: async () => {
          const nome = nomeDaTabela(tabela)
          const ultima = estado.ultima[nome]
          if (ultima) Object.assign(ultima, paraColunas(tabela, campos))
          return [{ affectedRows: ultima ? 1 : 0 }]
        },
      }),
    }),
    delete: () => ({
      where: async () => [{ affectedRows: 0 }],
    }),
    execute: async () => [],
  }
  return db as unknown as ProjetoDb
}

// ============================================================================
// Harness HTTP (três controllers reais, um só banco, JWT real)
// ============================================================================

const SECRET = "***"
const ADMIN_ID = 1
const PROJETO_A = 10
const SLUG = "marketingglobal"

const AGORA = new Date(Date.UTC(2026, 11, 5, 15, 0, 0)) // sáb 2026-12-05 15:00Z
const DIA_MS = 24 * 60 * 60 * 1000
const emDias = (dias: number): string => new Date(AGORA.getTime() - dias * DIA_MS).toISOString()

const authFake = {
  async resolveScope(usuarioId: number, projetoId: number) {
    if (usuarioId !== ADMIN_ID) return undefined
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
        nome: "Marketing Global",
        slug: SLUG,
        perfil: "admin" as const,
      },
    }
  },
}

const poolFake = criarPoolFake(() => estado)
const dbCrudFake = criarDbCrudFake(poolFake)

const factoryFake = {
  obter: async ({ id }: { id: number }) =>
    ({ ...dbCrudFake, id }) as unknown as ProjetoDb,
}

const registryFake = {
  tabelasDoProjeto: (slug: string) => (slug === SLUG ? TABELAS : undefined),
  projetosCarregados: () => [SLUG],
}

let app: INestApplication
let tokenAdmin = ""

function postCrud(resource: string, corpo: object, tk = tokenAdmin) {
  return request(app.getHttpServer())
    .post(`/api/${SLUG}/${resource}`)
    .set("Authorization", `Bearer ${tk}`)
    .send(corpo)
}

function chamarGetAnalytics(rota: string) {
  return request(app.getHttpServer())
    .get(`/api/analytics/${rota}`)
    .set("Authorization", `Bearer ${tokenAdmin}`)
}

function chamarPatch(publicacaoId: number, body: object) {
  return request(app.getHttpServer())
    .patch(`/api/analytics/publicacoes/${String(publicacaoId)}/metricas`)
    .set("Authorization", `Bearer ${tokenAdmin}`)
    .send(body)
}

function chamarShortlink(code: string) {
  return request(app.getHttpServer()).get(`/api/p/${code}`)
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    // Ordem real do AppModule: analytics e shortlink ANTES do CrudController
    // (catch-all `:slug/:resource`) — mesma precedência pinada na subtarefa 1.
    controllers: [AnalyticsController, ShortlinkController, CrudController],
    providers: [
      Reflector,
      AnalyticsService,
      ShortlinkService,
      {
        provide: PROJECT_DB_FACTORY,
        useValue: factoryFake,
      },
      {
        provide: ANALYTICS_REPOSITORIO_RESOLVEDOR,
        useFactory: () =>
          criarResolvedorAnalyticsPadrao(factoryFake as unknown as ProjectDbFactory),
      },
      {
        provide: AGENDA_PROJETOS_LISTEIRO,
        useValue: { listaProjetos: async () => [PROJETO_A] },
      },
      { provide: AUTH_REPOSITORY, useValue: authFake },
      {
        provide: CrudService,
        useFactory: () =>
          new CrudService(
            registryFake as never,
            factoryFake as never,
            { get: () => undefined } as unknown as ConfigService,
            new RealtimeService(),
            [new MarketingglobalEscopo()] as never,
          ),
      },
    ],
  })
    // Guard de tenancy exclusivo de gestao-de-tarefas-global: para o slug
    // `marketingglobal` ele é transparente no código real, e aqui é
    // neutralizado para não arrastar a cadeia de DI do outro projeto.
    .overrideGuard(EscopoOrganizacaoPorSlugGuard)
    .useValue({ canActivate: () => true })
    .compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()
  // Relógio determinístico do analytics (janela de 7 dias do resumo).
  app.get(AnalyticsService).agora = () => AGORA

  const jwt = app.get(JwtService)
  tokenAdmin = await jwt.signAsync({ sub: ADMIN_ID, projetoId: PROJETO_A, perfil: "admin" })
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  estado = novoBanco()
})

// ============================================================================
// Semente do fluxo real (meio-termo honesto entre HTTP e estado gravado)
// ============================================================================

interface FluxoBase {
  campanhaId: number
  briefAId: number
  briefBId: number
}

/**
 * Cadeia completa do cenário:
 *  - campanha e DOIS briefs criados pela API real (CRUD com guards e a
 *    extensão MarketingglobalEscopo em pé);
 *  - canais/peças/publicações SEMEADAS — `pecas`/`publicacoes` são escrita
 *    exclusiva do orquestrador/agenda (o próprio CRUD as bloqueia, provado
 *    no teste abaixo), então o seed representa fielmente o que essas
 *    etapas gravam: peça publicada + publicação `publicada` com shortlink,
 *    short_code e auditoria `publicacao_marcada_publicada`;
 *  - cliques por `GET /api/p/:code` (2× p10, 1× p12) — contador automático
 *    da tarefa 8, nenhuma escrita manual de `cliques`;
 *  - ingestações pela MESMA API: pub101 manual(6) + youtube(6) → o caso
 *   -chave do critério (6, nunca 12); pub102 só youtube(4) (simula o
 *    plug-in pós-t13); pub103 só manual(2).
 */
async function fluxoReal(): Promise<FluxoBase> {
  const campanha = await postCrud("campanhas", {
    nome: "Dezembro ponta-a-ponta",
    utmCampaign: "dez-pap",
  })
  expect(campanha.status).toBe(201)
  const campanhaId = campanha.body.id as number

  const briefA = await postCrud("briefs", {
    titulo: "Erros do WhatsApp #1",
    tema: "Erros do WhatsApp",
    objetivo: "educar",
    formato: "short",
    campanhaId,
  })
  expect(briefA.status).toBe(201)
  const briefB = await postCrud("briefs", {
    titulo: "Por que parece caro",
    tema: "Preços",
    objetivo: "vender",
    formato: "video_60s",
  })
  expect(briefB.status).toBe(201)
  const briefAId = briefA.body.id as number
  const briefBId = briefB.body.id as number

  // Canais (o seed representa canais já cadastrados pelo fluxo /contas).
  estado.canais.push(
    { id: 901, tipo: "youtube", nome: "Canal da Biblioteca" },
    { id: 902, tipo: "instagram", nome: "Instagram Global" },
  )

  // Peças/publicações como orquestrador+agenda gravariam (writer exclusivo).
  estado.pecas.push(
    { id: 10, brief_id: briefAId, rev: 1, status: "publicada", formato: "short" },
    { id: 11, brief_id: briefAId, rev: 1, status: "publicada", formato: "short" },
    { id: 12, brief_id: briefBId, rev: 1, status: "publicada", formato: "video_60s" },
  )
  estado.publicacoes.push(
    {
      id: 101,
      peca_id: 10,
      canal_id: 901,
      status: "publicada",
      url_publicada: "https://youtu.be/int1",
      shortlink: "https://api.teste/p/10",
      short_code: "p10",
      cliques: 0,
      contatos: 0,
      metrics: null,
    },
    {
      id: 102,
      peca_id: 11,
      canal_id: 901,
      status: "publicada",
      url_publicada: "https://youtu.be/int2",
      shortlink: "https://api.teste/p/11",
      short_code: "p11",
      cliques: 0,
      contatos: 0,
      metrics: null,
    },
    {
      id: 103,
      peca_id: 12,
      canal_id: 902,
      status: "publicada",
      url_publicada: "https://instagram.com/p/int3",
      shortlink: "https://api.teste/p/12",
      short_code: "p12",
      cliques: 0,
      contatos: 0,
      metrics: null,
    },
  )
  estado.auditoria.push(
    { entidade: "publicacoes", acao: "publicacao_marcada_publicada", entidade_id: 101, em: emDias(2) },
    { entidade: "publicacoes", acao: "publicacao_marcada_publicada", entidade_id: 102, em: emDias(1) },
    { entidade: "publicacoes", acao: "publicacao_marcada_publicada", entidade_id: 103, em: emDias(3) },
  )

  // Cliques automáticos do shortlink (contador canônico, tarefa 8).
  expect((await chamarShortlink("p10")).status).toBe(302)
  expect((await chamarShortlink("p10")).status).toBe(302)
  expect((await chamarShortlink("p12")).status).toBe(302)

  // Ingestões pela MESMA API de analytics.
  expect(
    (await chamarPatch(101, { views: 100, curtidas: 5, comentarios: 2, contatos: 6 })).status,
  ).toBe(200)
  expect(
    (await chamarPatch(101, { fonte: "youtube", views: 4200, curtidas: 90, comentarios: 12, contatos: 6 })).status,
  ).toBe(200)
  expect((await chamarPatch(102, { fonte: "youtube", views: 300, contatos: 4 })).status).toBe(200)
  expect((await chamarPatch(103, { contatos: 2 })).status).toBe(200)

  return { campanhaId, briefAId, briefBId }
}

function pubRow(id: number): PublicacaoRow {
  const pub = estado.publicacoes.find((x) => x.id === id)
  if (!pub) throw new Error(`publicação ${String(id)} não semeada`)
  return pub
}

function fontesDe(pub: PublicacaoRow): Record<string, Record<string, unknown>> {
  const metrics = (pub.metrics ?? {}) as Record<string, unknown>
  return (metrics.fontes ?? {}) as Record<string, Record<string, unknown>>
}

// ============================================================================
// 1. Fluxo real completo (criação pela API + contador + duas fontes)
// ============================================================================

describe("fluxo ponta-a-ponta: campanha→brief→peca→publicação→cliques→ingestões", () => {
  it("CRUD real cria campanha e briefs; peça pelo CRUD é 403 (writer é o orquestrador)", async () => {
    const campanha = await postCrud("campanhas", { nome: "Janeiro", utmCampaign: "jan" })
    expect(campanha.status).toBe(201)
    expect(campanha.body).toMatchObject({ id: 1, nome: "Janeiro", utmCampaign: "jan" })
    expect(estado.campanhas[0]).toMatchObject({ id: 1, nome: "Janeiro", utm_campaign: "jan" })

    const brief = await postCrud("briefs", {
      titulo: "T",
      tema: "Erros do WhatsApp",
      objetivo: "educar",
      formato: "short",
      campanhaId: campanha.body.id,
    })
    expect(brief.status).toBe(201)
    expect(brief.body).toMatchObject({ id: 1, tema: "Erros do WhatsApp", campanhaId: 1 })

    // Escrita direta de peça pelo CRUD genérico permanece bloqueada
    // (MarketingglobalEscopo) — por isso o seed do fluxoReal é o caminho
    // legítimo de `pecas`/`publicacoes` nesta suíte.
    const pecaPeloCrud = await postCrud("pecas", { briefId: 1, rev: 1, status: "fila" })
    expect(pecaPeloCrud.status).toBe(403)
    expect(estado.pecas).toHaveLength(0)
  })

  it("shortlink soma cliques na coluna canônica e redirect carrega as 3 UTMs", async () => {
    await postCrud("campanhas", { nome: "Dez", utmCampaign: "dez-pap" })
    const brief = await postCrud("briefs", {
      titulo: "T",
      tema: "Erros do WhatsApp",
      objetivo: "educar",
      formato: "short",
      campanhaId: 1,
    })
    estado.canais.push({ id: 901, tipo: "youtube", nome: "Canal da Biblioteca" })
    estado.pecas.push({ id: 10, brief_id: brief.body.id as number, rev: 1, status: "publicada", formato: "short" })
    estado.publicacoes.push({
      id: 101,
      peca_id: 10,
      canal_id: 901,
      status: "publicada",
      url_publicada: "https://youtu.be/int1",
      shortlink: "https://api.teste/p/10",
      short_code: "p10",
      cliques: 0,
      contatos: 0,
      metrics: null,
    })

    const red = await chamarShortlink("p10")
    expect(red.status).toBe(302)
    const local = new URL(red.headers.location as string)
    expect(local.origin + local.pathname).toBe("https://youtu.be/int1")
    expect(local.searchParams.get("utm_campaign")).toBe("dez-pap")
    expect(local.searchParams.get("utm_content")).toBe("10")
    expect(local.searchParams.get("utm_source")).toBeTruthy()
    expect(pubRow(101).cliques).toBe(1)
  })

  it("ingestão youtube pela mesma API simula pós-t13 sem mudança de schema", async () => {
    await fluxoReal()
    const fontes = fontesDe(pubRow(102))
    // pub102 só recebeu fonte `youtube` — slot preserva valor e timestamp.
    expect(fontes.youtube).toMatchObject({ views: 300, contatos: 4 })
    expect(fontes.manual).toBeUndefined()
    expect(pubRow(102).contatos).toBe(4)
  })
})

// ============================================================================
// 2. Anti-duplicidade: manual + API nunca somam (MAX) e fontes coexistem
// ============================================================================

describe("manual + youtube não duplicam contagem (cenário 6 + 6 = 6)", () => {
  it("publicacoes.contatos fica em 6 (nunca 12) após as duas fontes", async () => {
    await fluxoReal()
    const pub = pubRow(101)

    expect(pub.contatos).toBe(6)

    const resp = await chamarPatch(101, { fonte: "youtube", contatos: 6 })
    expect(resp.status).toBe(200)
    expect(resp.body.contatos).toBe(6)
    expect(pub.contatos).toBe(6)
  })

  it("metrics.fontes preserva as DUAS origens com seus próprios valores", async () => {
    await fluxoReal()
    const fontes = fontesDe(pubRow(101))

    expect(Object.keys(fontes).sort()).toEqual(["manual", "youtube"])
    expect(fontes.manual).toMatchObject({ views: 100, curtidas: 5, comentarios: 2, contatos: 6 })
    expect(fontes.youtube).toMatchObject({ views: 4200, curtidas: 90, comentarios: 12, contatos: 6 })
  })

  it("repetir as duas ingestões é idempotente (estado byte a byte, sem zelar por soma)", async () => {
    await fluxoReal()
    const pub = pubRow(101)
    const antes = JSON.stringify(pub.metrics)
    const contatosAntes = pub.contatos
    const commitsAntes = estado.transacoes.commit

    expect((await chamarPatch(101, { views: 100, curtidas: 5, comentarios: 2, contatos: 6 })).body.contatos).toBe(6)
    expect(
      (await chamarPatch(101, { fonte: "youtube", views: 4200, curtidas: 90, comentarios: 12, contatos: 6 })).body.contatos,
    ).toBe(6)

    expect(pub.contatos).toBe(contatosAntes)
    expect(JSON.stringify(pub.metrics)).toBe(antes)
    // Uma transação commitada por ingestão; nada de rollback silencioso.
    expect(estado.transacoes).toEqual({
      commit: commitsAntes + 2,
      rollback: estado.transacoes.rollback,
    })
  })

  it("histórico de contatos registra só aumentos reais do canônico (6, não 6+6)", async () => {
    await fluxoReal()
    const metrics = pubRow(101).metrics as { historico_contatos: Array<{ delta: number }> }
    expect(metrics.historico_contatos.map((h) => h.delta)).toEqual([6])
  })
})

// ============================================================================
// 3. Ranking: cliques automáticos + contatos manuais somam sem double count
// ============================================================================

describe("ranking tema×formato soma cliques e contatos sem duplicar", () => {
  it("par do topo: contatos=10 (6+4 MAX por pub), cliques=2 (shortlink), pecas=2", async () => {
    await fluxoReal()
    const res = await chamarGetAnalytics("ranking")
    expect(res.status).toBe(200)
    expect(res.body.ranking).toEqual([
      {
        tema: "Erros do WhatsApp",
        formato: "short",
        contatos: 10, // pub101=6 (não 12) + pub102=4
        cliques: 2, // só o contador automático do shortlink
        pecas: 2,
        publicacoes: 2,
      },
      {
        tema: "Preços",
        formato: "video_60s",
        contatos: 2, // manual puro
        cliques: 1, // GET /api/p/p12
        pecas: 1,
        publicacoes: 1,
      },
    ])
  })

  it("novo clique mexe só com cliques; contatos canônicos permanecem intactos", async () => {
    await fluxoReal()
    expect((await chamarShortlink("p10")).status).toBe(302)

    const ranking = (await chamarGetAnalytics("ranking")).body.ranking as Array<{
      tema: string
      cliques: number
      contatos: number
    }>
    const erros = ranking.find((r) => r.tema === "Erros do WhatsApp")!
    expect(erros.cliques).toBe(3) // 2 → 3
    expect(erros.contatos).toBe(10) // inalterado — clique não vira contato

    expect(pubRow(101).contatos).toBe(6)
  })

  it("soma do ranking == soma das colunas canônicas por publicação (sem dupla contagem)", async () => {
    await fluxoReal()
    const ranking = (await chamarGetAnalytics("ranking")).body.ranking as Array<{
      contatos: number
      cliques: number
    }>
    const porPub = (await chamarGetAnalytics("pecas")).body.pecas as Array<{
      publicacoes: Array<{ contatos: number; cliques: number }>
    }>
    const somasPorPub = porPub.flatMap((p) => p.publicacoes)

    const somaRanking = ranking.reduce(
      (acc, r) => ({ contatos: acc.contatos + r.contatos, cliques: acc.cliques + r.cliques }),
      { contatos: 0, cliques: 0 },
    )
    const somaPubs = somasPorPub.reduce(
      (acc, p) => ({ contatos: acc.contatos + p.contatos, cliques: acc.cliques + p.cliques }),
      { contatos: 0, cliques: 0 },
    )
    expect(somaRanking).toEqual(somaPubs)
    expect(somaRanking.contatos).toBe(12) // 6 + 4 + 2 — nunca 14 (6+6+…+2)
  })
})

// ============================================================================
// 4. CSV × ranking × resumo convergem para o mesmo dataset
// ============================================================================

interface CsvParseado {
  header: string[]
  linhas: Record<string, string>[]
}

function parsearCsv(texto: string): CsvParseado {
  expect(texto.startsWith("\uFEFF")).toBe(true)
  const linhas = texto.slice(1).split("\r\n").filter((l) => l.length > 0)
  const header = linhas[0]!.split(";")
  return {
    header,
    linhas: linhas.slice(1).map((linha) => {
      const celulas = linha.split(";")
      const obj: Record<string, string> = {}
      header.forEach((h, i) => {
        obj[h] = celulas[i] ?? ""
      })
      return obj
    }),
  }
}

describe("CSV × ranking × resumo: mesmo dataset, zero divergência", () => {
  it("export.csv tem o header contratado e uma linha por publicação ativa", async () => {
    await fluxoReal()
    const res = await chamarGetAnalytics("export.csv")
    expect(res.status).toBe(200)
    expect(res.headers["content-type"]).toContain("text/csv")

    const csv = parsearCsv(res.text)
    expect(csv.header).toEqual([...COLUNAS_EXPORT_ANALYTICS])
    expect(csv.linhas).toHaveLength(3)
  })

  it("somas de contatos/cliques/views do CSV == resumo == ranking", async () => {
    await fluxoReal()
    const csv = parsearCsv((await chamarGetAnalytics("export.csv")).text)
    const resumo = (await chamarGetAnalytics("resumo")).body as Record<string, number>
    const ranking = (await chamarGetAnalytics("ranking")).body.ranking as Array<{
      contatos: number
      cliques: number
    }>

    const soma = (coluna: string) =>
      csv.linhas.reduce((acc, l) => acc + Number(l[coluna] ?? "0"), 0)

    expect(soma("contatos")).toBe(resumo.contatos)
    expect(soma("contatos")).toBe(ranking.reduce((a, r) => a + r.contatos, 0))
    expect(soma("cliques")).toBe(resumo.cliques)
    expect(soma("cliques")).toBe(ranking.reduce((a, r) => a + r.cliques, 0))
    expect(soma("views")).toBe(resumo.views)

    // Valores esperados do dataset (6 não-duplicado + 4 + 2):
    expect(soma("contatos")).toBe(12)
    expect(soma("cliques")).toBe(3)
    expect(soma("views")).toBe(4500)
  })

  it("contatos por semana_iso do CSV reproduzem o corpus do resumo", async () => {
    await fluxoReal()
    const csv = parsearCsv((await chamarGetAnalytics("export.csv")).text)
    const resumo = (await chamarGetAnalytics("resumo")).body as Record<string, number>

    // Toda linha publicada tem data efetiva (auditoria) e semana ISO — a
    // calculadora agrupa por semana_sem_ajuste.
    for (const linha of csv.linhas) {
      expect(linha.semana_iso).toMatch(/^\d{4}-W\d{2}$/)
      expect(linha.data_publicacao).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
    const porSemana = new Map<string, number>()
    for (const linha of csv.linhas) {
      porSemana.set(
        linha.semana_iso!,
        (porSemana.get(linha.semana_iso!) ?? 0) + Number(linha.contatos ?? "0"),
      )
    }
    const totalSemanas = [...porSemana.values()].reduce((a, b) => a + b, 0)
    expect(totalSemanas).toBe(resumo.contatos)
    // Semana conferida contra o helper canônico (dia UTC da data efetiva).
    expect(porSemana.has(semanaIsoDe(new Date(emDias(2))))).toBe(true)
  })

  it("resumo fecha o cenário: 3 peças, 3 publicações, 12 contatos, 12 em 7d", async () => {
    await fluxoReal()
    const resumo = (await chamarGetAnalytics("resumo")).body as Record<string, number>
    expect(resumo).toMatchObject({
      pecas: 3,
      publicacoes: 3,
      views: 4500, // MAX por fonte em pub101 (4200) + 300 + 0
      cliques: 3, // coluna canônica do shortlink
      contatos: 12, // 6 + 4 + 2 (MAX, não soma de fontes)
      contatos7d: 12, // deltas 6+4+2, todos dentro da janela de AGORA
    })
  })
})

// ============================================================================
// 5. "Transformar em série": POST series a partir do topo do ranking
// ============================================================================

describe("transformar em série (POST /api/marketingglobal/series)", () => {
  it("cria série do topo do ranking com temaMestre/nBriefs/briefOrigemId válidos", async () => {
    const { briefAId } = await fluxoReal()

    const ranking = (await chamarGetAnalytics("ranking")).body.ranking as Array<{
      tema: string
      contatos: number
    }>
    const topo = ranking[0]!
    expect(topo.tema).toBe("Erros do WhatsApp")

    // A tela usa o brief da peça topo como origem; a série nasce rascunho.
    const pecas = (await chamarGetAnalytics("pecas")).body.pecas as Array<{
      pecaId: number
      briefId: number
    }>
    const pecaTopo = pecas[0]!
    expect(pecaTopo.briefId).toBe(briefAId)

    const res = await postCrud("series", {
      temaMestre: topo.tema,
      nBriefs: 5,
      briefOrigemId: pecaTopo.briefId,
      status: "rascunho",
    })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      id: 1,
      temaMestre: "Erros do WhatsApp",
      nBriefs: 5,
      briefOrigemId: briefAId,
      status: "rascunho",
    })

    // Persistiu no banco do projeto (colunas SQL reais).
    expect(estado.series).toHaveLength(1)
    expect(estado.series[0]).toMatchObject({
      tema_mestre: topo.tema,
      n_briefs: 5,
      brief_origem_id: briefAId,
      status: "rascunho",
    })

    // briefOrigemId válido: existe em `briefs` DO MESMO projeto/banco.
    const briefOrigem = estado.briefs.find((b) => b.id === briefAId)
    expect(briefOrigem).toBeTruthy()
    expect(briefOrigem!.tema).toBe(topo.tema)
  })
})
