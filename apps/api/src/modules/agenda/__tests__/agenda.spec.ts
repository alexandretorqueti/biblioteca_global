// @vitest-environment node
/**
 * Subtarefa 1 (macro #11, "Agenda editorial") — integração HTTP de
 * `POST /api/agenda/agendar`, `POST /api/agenda/reagendar` e
 * `POST /api/agenda/proxima-janela`.
 *
 * Estratégia (mesma família de `fluxo/__tests__/fluxo-transicao.spec.ts`):
 * o `RepositorioAgendaMySql` VERDADEIRO roda sobre um pool mysql2 fake que
 * emula a semântica de transação (BEGIN/COMMIT/ROLLBACK tudo-ou-nada; SELECTs
 * enxergam apenas estado confirmado). As asserções provam, e não simulam:
 *  - agendar válido: publicacao('agendada') + pecas aprovada→agendada +
 *    audit_log na MESMA transação (1 commit, zero rollback) e shortlink
 *    idêntico ao contrato de `montarUtmArte`;
 *  - peça não-aprovada → 409 com motivo legível e NENHUM write (zero
 *    publicações, zero auditoria, nenhuma transação aberta);
 *  - data no passado → 409; sem data → próxima janela do canal; sem janela
 *    configurada → 400 exigindo data explícita;
 *  - short_code `p{id}` com sufixo `-{canalId}` em colisão;
 *  - reagendar só aceita publicação `agendada`; peça permanece `agendada`;
 *  - lote FR-05.2: só aprovadas do canal, uma transação por peça,
 *    idempotente (publicação ativa do canal ⇒ ignorada);
 *  - falha no INSERT de publicacao → ROLLBACK integral; corrida de estado →
 *    sem escrita; tenancy e tríade de guards reais (401/403/404).
 */
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import type { Pool as MySqlPool } from "mysql2/promise"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { MaquinaFluxoService, STATUS_PECA } from "../../fluxo/maquina-fluxo.service"
import { FluxoService } from "../../fluxo/fluxo.service"
import { montarUtmArte } from "../../orquestrador/pipelines/arte"
import { StorageService } from "../../storage/storage.service"
import { AgendaController } from "../agenda.controller"
import { AgendaService } from "../agenda.service"
import { PackService } from "../pack.service"
import {
  AGENDA_REPOSITORIO_RESOLVEDOR,
  RepositorioAgendaMySql,
  type ResolvedorDeRepositorioAgenda,
} from "../agenda.repositorio"

// ============================================================================
// Banco fake com SEMÂNTICA DE TRANSAÇÃO (escrita só sobrevive ao COMMIT)
// ============================================================================

interface PecaRow {
  id: number
  brief_id: number
  rev: number
  status: string
  canal_id: number | null
}

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  agendado_para: string | null
  status: string
  shortlink: string | null
  short_code: string | null
  tentativas: number
  cliques: number
  contatos: number
}

interface AuditRow {
  id: number
  ator: string | null
  acao: string
  entidade: string
  entidade_id: number
  payload: Record<string, unknown>
}

interface Banco {
  pecas: PecaRow[]
  briefs: { id: number; campanha_id: number | null }[]
  campanhas: { id: number; nome: string; utm_campaign: string }[]
  canais: { id: number; tipo: string; nome: string; janela_padrao: string | null }[]
  publicacoes: PublicacaoRow[]
  configuracoes: { chave: string; valor: unknown }[]
  jobs: {
    brief_id: number
    rev: number
    custo_real_centavos: number | null
    custo_estimado_centavos: number | null
  }[]
  auditoria: AuditRow[]
  proximoAuditId: number
  proximoPublicacaoId: number
  /** Injeção de falha: INSERT de publicacao estoura dentro da transação. */
  falharInsertPublicacao?: boolean
  transacoes: { commit: number; rollback: number }
}

function novoBanco(): Banco {
  return {
    pecas: [],
    briefs: [],
    campanhas: [],
    canais: [],
    publicacoes: [],
    configuracoes: [],
    jobs: [],
    auditoria: [],
    proximoAuditId: 1,
    proximoPublicacaoId: 500,
    transacoes: { commit: 0, rollback: 0 },
  }
}

/** `Date` local → string `datetime` UTC truncada (o que o repositório grava). */
function esperadoMysql(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ")
}

function criarPoolFake(banco: Banco): MySqlPool {
  const linhasPeca = (p: PecaRow) => ({
    id: p.id,
    brief_id: p.brief_id,
    rev: p.rev,
    status: p.status,
    canal_id: p.canal_id,
  })

  const pool = {
    async execute(sql: string, params?: readonly unknown[]) {
      const args = (params ?? []) as unknown[]
      if (/\bFROM pecas\b/i.test(sql)) {
        if (/WHERE id = \?/i.test(sql)) {
          const p = banco.pecas.find((x) => x.id === Number(args[0]))
          return [p ? [{ ...p }] : [], []]
        }
        // listarPecasAprovadasPorCanal: status='aprovada' AND canal_id=?
        const canalId = Number(args[0])
        const rows = banco.pecas
          .filter((p) => p.status === "aprovada" && p.canal_id === canalId)
          .sort((a, b) => a.id - b.id)
          .map(linhasPeca)
        return [rows, []]
      }
      if (/\bFROM canais\b/i.test(sql)) {
        const c = banco.canais.find((x) => x.id === Number(args[0]))
        return [c ? [{ ...c }] : [], []]
      }
      if (/\bFROM publicacoes\b/i.test(sql)) {
        if (/WHERE id = \?/i.test(sql)) {
          const pub = banco.publicacoes.find((x) => x.id === Number(args[0]))
          return [pub ? [{ ...pub }] : [], []]
        }
        if (/short_code = \?/i.test(sql)) {
          const achada = banco.publicacoes.some((x) => x.short_code === String(args[0]))
          return [achada ? [{ id: 1 }] : [], []]
        }
        if (/peca_id/.test(sql)) {
          // idsComPublicacaoAtiva: canal_id=? AND status IN (4 ativos)
          const canalId = Number(args[0])
          const ativos = args.slice(1).map(String)
          return [
            banco.publicacoes
              .filter((x) => x.canal_id === canalId && ativos.includes(x.status))
              .map((x) => ({ peca_id: x.peca_id })),
            [],
          ]
        }
      }
      if (/\bFROM briefs\b/i.test(sql) && /\bJOIN campanhas\b/i.test(sql)) {
        const brief = banco.briefs.find((x) => x.id === Number(args[0]))
        const camp = brief
          ? banco.campanhas.find((x) => x.id === brief.campanha_id)
          : undefined
        return [camp ? [{ id: camp.id, utm_campaign: camp.utm_campaign }] : [], []]
      }
      if (/\bFROM configuracoes\b/i.test(sql)) {
        const cfg = banco.configuracoes.find((x) => x.chave === String(args[0]))
        return [cfg ? [{ valor: cfg.valor }] : [], []]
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
          if (/^UPDATE pecas\b/i.test(s)) {
            // params: [para, id, de] — casamento CONDICIONAL ao estado lido.
            const [para, id, de] = [String(args[0]), Number(args[1]), String(args[2])]
            const linha = banco.pecas.find((p) => p.id === id && p.status === de)
            if (linha) pendentes.push(() => (linha.status = para))
            return [{ affectedRows: linha ? 1 : 0 }, []]
          }
          if (/^UPDATE publicacoes\b/i.test(s)) {
            // params: [agendado_para, id] — só publicações 'agendada'.
            const [novo, id] = [String(args[0]), Number(args[1])]
            const linha = banco.publicacoes.find(
              (x) => x.id === id && x.status === "agendada",
            )
            if (linha) pendentes.push(() => (linha.agendado_para = novo))
            return [{ affectedRows: linha ? 1 : 0 }, []]
          }
          if (/\bFROM jobs\b/i.test(s)) {
            const [briefId, rev] = [Number(args[0]), Number(args[1])]
            let real = 0
            let estimado = 0
            for (const j of banco.jobs) {
              if (j.brief_id === briefId && j.rev === rev) {
                real += j.custo_real_centavos ?? 0
                estimado += j.custo_estimado_centavos ?? 0
              }
            }
            return [[{ real_centavos: real, estimado_centavos: estimado }], []]
          }
          if (/^SELECT\b/i.test(s) && /\bFROM publicacoes\b/i.test(s)) {
            // SELECT agendado_para ... WHERE id=? AND status='agendada'
            const pub = banco.publicacoes.find(
              (x) => x.id === Number(args[0]) && x.status === "agendada",
            )
            return [pub ? [{ agendado_para: pub.agendado_para }] : [], []]
          }
          if (/^INSERT INTO audit_log\b/i.test(s)) {
            // params: [ator, acao, entidade, entidade_id, payload_json]
            const row: AuditRow = {
              id: banco.proximoAuditId++,
              ator: args[0] == null ? null : String(args[0]),
              acao: String(args[1]),
              entidade: String(args[2]),
              entidade_id: Number(args[3]),
              payload: JSON.parse(String(args[4])) as Record<string, unknown>,
            }
            pendentes.push(() => banco.auditoria.push(row))
            return [{ affectedRows: 1, insertId: row.id }, []]
          }
          if (/^INSERT INTO publicacoes\b/i.test(s)) {
            if (banco.falharInsertPublicacao) {
              throw new Error("ER_INTERNAL simulado: INSERT em publicacoes falhou")
            }
            // params: [peca_id, canal_id, agendado_para, shortlink, short_code]
            const row: PublicacaoRow = {
              id: banco.proximoPublicacaoId++,
              peca_id: Number(args[0]),
              canal_id: Number(args[1]),
              agendado_para: String(args[2]),
              status: "agendada",
              shortlink: args[3] == null ? null : String(args[3]),
              short_code: String(args[4]),
              tentativas: 0,
              cliques: 0,
              contatos: 0,
            }
            pendentes.push(() => banco.publicacoes.push(row))
            return [{ affectedRows: 1, insertId: row.id }, []]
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

const SECRET = "se…e-spec"
const ADMIN_ID = 1
const OPERADOR_ID = 2
const PROJETO_A = 10
const PROJETO_B = 99

/** Relógio do serviço (local — janelas são locais por construção). */
const AGORA = new Date(2026, 11, 5, 15, 0, 0) // sábado 2026-12-05 15:00 local

const bancos = new Map<number, Banco>()
const resolvedor: ResolvedorDeRepositorioAgenda = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioAgendaMySql(criarPoolFake(banco))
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

const rotaAgendar = "/api/agenda/agendar"
const rotaReagendar = "/api/agenda/reagendar"
const rotaLote = "/api/agenda/proxima-janela"

function chamarAgendar(body: object, token = tokenAdminA) {
  return request(app.getHttpServer()).post(rotaAgendar).set("Authorization", `Bearer ${token}`).send(body)
}
function chamarReagendar(body: object, token = tokenAdminA) {
  return request(app.getHttpServer()).post(rotaReagendar).set("Authorization", `Bearer ${token}`).send(body)
}
function chamarLote(body: object, token = tokenAdminA) {
  return request(app.getHttpServer()).post(rotaLote).set("Authorization", `Bearer ${token}`).send(body)
}

/** Estado canônico do PROJETO_A: peça 1 aprovada, canal 5 com janela 19:00. */
function semearBasico(overrides: { status?: string; janela?: string | null; comBase?: boolean } = {}) {
  const banco = novoBanco()
  banco.pecas.push({ id: 1, brief_id: 7, rev: 1, status: overrides.status ?? "aprovada", canal_id: 5 })
  banco.briefs.push({ id: 7, campanha_id: 3 })
  banco.campanhas.push({ id: 3, nome: "Dezembro", utm_campaign: "dezembro" })
  banco.canais.push({
    id: 5,
    tipo: "youtube",
    nome: "Canal da Biblioteca",
    // `??` não serve: null é caso de teste explícito (sem janela configurada).
    janela_padrao: overrides.janela === undefined ? "19:00" : overrides.janela,
  })
  if (overrides.comBase !== false) {
    banco.configuracoes.push({ chave: "shortlink.base", valor: { base: "https://lnk.teste" } })
  }
  bancos.set(PROJETO_A, banco)
  return banco
}

function semearPublicacao(
  banco: Banco,
  opts: Partial<PublicacaoRow> & { id: number; peca_id: number },
) {
  banco.publicacoes.push({
    canal_id: 5,
    agendado_para: "2026-12-06 21:00:00",
    status: "agendada",
    shortlink: null,
    short_code: null,
    tentativas: 0,
    cliques: 0,
    contatos: 0,
    ...opts,
  })
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AgendaController],
    providers: [
      Reflector,
      MaquinaFluxoService,
      AgendaService,
      // Subtarefa 4: AgendaService passou a injetar FluxoService (método
      // interno do publicador usado por marcar-publicado). Este spec não
      // exerce essa rota — no-op basta para a árvore de DI resolver.
      { provide: FluxoService, useValue: {} },
      // Subtarefa 2: o controller passou a injetar PackService (rotas de
      // ManualPack). Este spec não exerce essas rotas — o serviço entra com
      // storage no-op apenas para a árvore de DI resolver.
      PackService,
      { provide: StorageService, useValue: {} },
      { provide: AGENDA_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()
  app.get(AgendaService).agora = () => AGORA

  tokenAdminA = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenAdminB = await token(ADMIN_ID, PROJETO_B, "admin")
  tokenOperadorA = await token(OPERADOR_ID, PROJETO_A, "operador")
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  // PROJETO_B tem banco próprio SEM as entidades (teste de tenant).
  bancos.set(PROJETO_A, novoBanco())
  bancos.set(PROJETO_B, novoBanco())
})

// ============================================================================
// POST /api/agenda/agendar
// ============================================================================

describe("POST /api/agenda/agendar", () => {
  it("agendar válido SEM data: publicacao('agendada') + peca aprovada→agendada + audit_log, 1 transação", async () => {
    const banco = semearBasico()
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 })

    expect(res.status).toBe(201)
    const alvo = new Date(2026, 11, 5, 19, 0, 0) // próxima janela "19:00" (sáb 15:00 → 19:00)
    expect(res.body).toMatchObject({
      pecaId: 1,
      canalId: 5,
      status: "agendada",
      agendadoPara: alvo.toISOString(),
      shortCode: "p1",
    })

    // Shortlink EXATAMENTE o contrato de montarUtmArte (REQ-F-025).
    const esperado = montarUtmArte(
      { id: 5, tipo: "youtube", nome: "Canal da Biblioteca" },
      { id: 3, nome: "Dezembro", utmCampaign: "dezembro" },
      1,
      "https://lnk.teste",
    )
    expect(res.body.shortlink).toBe(esperado.shortlink)
    expect(res.body.shortlink).toContain("utm_campaign=dezembro")
    expect(res.body.shortlink).toContain("utm_content=1")

    // DB: tudo-ou-nado confirmado — peça, publicação e auditoria.
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.publicacoes).toHaveLength(1)
    const pub = banco.publicacoes[0]!
    expect(pub.status).toBe("agendada")
    expect(pub.short_code).toBe("p1")
    expect(pub.shortlink).toBe(esperado.shortlink)
    expect(pub.agendado_para).toBe(esperadoMysql(alvo))
    expect(banco.auditoria).toHaveLength(1)
    const audit = banco.auditoria[0]!
    expect(audit.ator).toBe("Alexandre Produtor")
    expect(audit.acao).toBe("peca_transicao") // vocabulário canônico do fluxo
    expect(audit.entidade).toBe("pecas")
    expect(audit.entidade_id).toBe(1)
    expect(audit.payload).toMatchObject({ de: "aprovada", para: "agendada" })
    expect(typeof audit.payload.motivo).toBe("string")
    expect(banco.transacoes).toEqual({ commit: 1, rollback: 0 })
  })

  it("custo acumulado vai no payload da auditoria (jobs por brief+rev)", async () => {
    const banco = semearBasico()
    banco.jobs.push(
      { brief_id: 7, rev: 1, custo_real_centavos: 180, custo_estimado_centavos: 500 },
      { brief_id: 7, rev: 2, custo_real_centavos: 999, custo_estimado_centavos: 0 },
    )
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(res.status).toBe(201)
    expect(banco.auditoria[0]?.payload.custoAcumuladoCentavos).toBe(180)
  })

  it("peça não-aprovada (toda origem ≠ aprovada): 409 com motivo legível e NENHUM write", async () => {
    const invalidas = STATUS_PECA.filter((s) => s !== "aprovada")
    expect(invalidas.length).toBeGreaterThan(4)
    for (const status of invalidas) {
      const banco = semearBasico({ status })
      const res = await chamarAgendar({ pecaId: 1, canalId: 5 })
      expect(res.status, `de ${status}`).toBe(409)
      expect(res.body.details?.codigo, `de ${status}`).toBe("peca_nao_aprovada")
      expect(typeof res.body.message).toBe("string")
      expect(res.body.message.length, `motivo legível de ${status}`).toBeGreaterThan(10)
      expect(banco.pecas[0]?.status, `de ${status}`).toBe(status)
      expect(banco.publicacoes, `de ${status}`).toHaveLength(0)
      expect(banco.auditoria, `de ${status}`).toHaveLength(0)
      // A recusa precede a transação (validação antes de abrir conexão).
      expect(banco.transacoes, `de ${status}`).toEqual({ commit: 0, rollback: 0 })
    }
  })

  it("peça vinculada a OUTRO canal → 409 canal_diferente_da_peca, nenhum write; no canal da peça agenda", async () => {
    // Vínculo peça→canal (Contas e canais, st4): peça 1 pertence ao canal 5.
    const banco = semearBasico()
    banco.canais.push({ id: 6, tipo: "youtube", nome: "Canal secundário", janela_padrao: "19:00" })
    const res = await chamarAgendar({ pecaId: 1, canalId: 6 })
    expect(res.status).toBe(409)
    expect(res.body.details?.codigo).toBe("canal_diferente_da_peca")
    expect(res.body.details?.canalDaPeca).toBe(5)
    expect(res.body.details?.canalSolicitado).toBe(6)
    expect(res.body.message).toMatch(/vinculada ao canal 5/)
    expect(banco.pecas[0]?.status).toBe("aprovada")
    expect(banco.publicacoes).toHaveLength(0)
    expect(banco.auditoria).toHaveLength(0)
    // Rejeita ANTES de abrir transação.
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
    // Comportamento t7/14 preservado: no canal da própria peça, agenda normal.
    const ok = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(ok.status).toBe(201)
    expect(banco.publicacoes).toHaveLength(1)
  })

  it("peça SEM vínculo (canalId null) agenda em qualquer canal (vínculo opcional)", async () => {
    const banco = semearBasico()
    banco.pecas[0]!.canal_id = null
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(res.status).toBe(201)
    expect(banco.publicacoes[0]?.canal_id).toBe(5)
    expect(banco.pecas[0]?.status).toBe("agendada")
  })

  it("agendadoPara no passado → 409 sem nenhuma escrita", async () => {
    const banco = semearBasico()
    const res = await chamarAgendar({
      pecaId: 1,
      canalId: 5,
      agendadoPara: new Date(2026, 11, 5, 14, 0, 0).toISOString(), // 1h atrás
    })
    expect(res.status).toBe(409)
    expect(res.body.details?.codigo).toBe("data_passada")
    expect(banco.pecas[0]?.status).toBe("aprovada")
    expect(banco.publicacoes).toHaveLength(0)
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("agendadoPara explícito futuro vence a janela do canal", async () => {
    const banco = semearBasico()
    const alvo = new Date(2026, 11, 9, 8, 15, 0)
    const res = await chamarAgendar({ pecaId: 1, canalId: 5, agendadoPara: alvo.toISOString() })
    expect(res.status).toBe(201)
    expect(res.body.agendadoPara).toBe(alvo.toISOString())
    expect(banco.publicacoes[0]?.agendado_para).toBe(esperadoMysql(alvo))
  })

  it("canal sem janelaPadrao: sem data → 400 exigindo explícita; com data → ok", async () => {
    const banco = semearBasico({ janela: null })
    const semData = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(semData.status).toBe(400)
    expect(semData.body.codigo).toBe("janela_nao_configurada")
    expect(banco.publicacoes).toHaveLength(0)

    const alvo = new Date(2026, 11, 8, 20, 0, 0)
    const comData = await chamarAgendar({ pecaId: 1, canalId: 5, agendadoPara: alvo.toISOString() })
    expect(comData.status).toBe(201)
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.publicacoes).toHaveLength(1)
  })

  it("janelaPadrao ilegável → 400 com dica de formato", async () => {
    semearBasico({ janela: "todo dia fim de tarde" })
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(res.status).toBe(400)
    expect(res.body.codigo).toBe("janela_nao_configurada")
    expect(res.body.message).toContain("HH:mm")
  })

  it("short_code: p{pecaId}; colisão → sufixo -{canalId}; dupla colisão → -{canalId}-{n}", async () => {
    const banco = semearBasico()
    // p1 E p1-5 já ocupados (canceladas antigas) → a peça 1 cai em p1-5-2.
    semearPublicacao(banco, { id: 100, peca_id: 77, status: "cancelada", short_code: "p1" })
    semearPublicacao(banco, { id: 101, peca_id: 78, status: "cancelada", short_code: "p1-5" })
    const primeira = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(primeira.status).toBe(201)
    expect(primeira.body.shortCode).toBe("p1-5-2")

    // Peça sem colisão alguma nasce com o código canônico p{pecaId}.
    banco.pecas.push({ id: 2, brief_id: 7, rev: 1, status: "aprovada", canal_id: 5 })
    const segunda = await chamarAgendar({ pecaId: 2, canalId: 5 })
    expect(segunda.status).toBe(201)
    expect(segunda.body.shortCode).toBe("p2")
  })

  it("sem 'shortlink.base' configurada: agenda com shortlink null (short_code segue único)", async () => {
    const banco = semearBasico({ comBase: false })
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(res.status).toBe(201)
    expect(res.body.shortlink).toBeNull()
    expect(banco.publicacoes[0]?.shortlink).toBeNull()
    expect(banco.publicacoes[0]?.short_code).toBe("p1")
  })

  it("peça sem campanha → utm_campaign=organico (default do montarUtmArte)", async () => {
    const banco = semearBasico()
    banco.briefs[0]!.campanha_id = null
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(res.status).toBe(201)
    expect(res.body.shortlink).toContain("utm_campaign=organico")
  })

  it("entidades inexistentes → 404 (peça e canal), sem escrita", async () => {
    const banco = semearBasico()
    expect((await chamarAgendar({ pecaId: 404, canalId: 5 })).status).toBe(404)
    expect((await chamarAgendar({ pecaId: 1, canalId: 404 })).status).toBe(404)
    expect(banco.publicacoes).toHaveLength(0)
    expect(banco.auditoria).toHaveLength(0)
  })

  it("falha no INSERT de publicacao → ROLLBACK integral: peça não muda, zero auditoria, zero linha", async () => {
    const banco = semearBasico()
    banco.falharInsertPublicacao = true
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 })
    expect(res.status).toBe(500)
    expect(banco.pecas[0]?.status).toBe("aprovada")
    expect(banco.publicacoes).toHaveLength(0)
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 1 })
  })

  it("corrida (UPDATE condicionado sem match): gravado:false, nada persistido", async () => {
    // Prova direta no repositório (mesma classe usada pelo endpoint): o `de`
    // lido pelo serviço não casa mais com o estado atual da linha.
    const banco = novoBanco()
    banco.pecas.push({ id: 1, brief_id: 7, rev: 1, status: "gerando", canal_id: 5 })
    const repo = new RepositorioAgendaMySql(criarPoolFake(banco))
    const resultado = await repo.aplicarAgendamento({
      pecaId: 1,
      de: "aprovada", // outra mão moveu para "gerando" após a leitura
      briefId: 7,
      rev: 1,
      canalId: 5,
      agendadoPara: new Date(2026, 11, 5, 19, 0, 0),
      shortCode: "p1",
      shortlink: "https://lnk.teste/p/1",
      ator: "Alexandre Produtor",
      motivo: null,
    })
    expect(resultado.gravado).toBe(false)
    expect(resultado.publicacaoId).toBeNull()
    expect(banco.pecas[0]?.status).toBe("gerando")
    expect(banco.publicacoes).toHaveLength(0)
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 1 })
  })

  it("tenancy: peça existe só no projeto A; admin do projeto B recebe 404 sem tocar nenhum banco", async () => {
    const bancoA = semearBasico()
    const bancoB = bancos.get(PROJETO_B)!
    bancoB.pecas.push({ id: 1, brief_id: 7, rev: 1, status: "fila", canal_id: 5 })
    const res = await chamarAgendar({ pecaId: 1, canalId: 5 }, tokenAdminB)
    expect(res.status).toBe(404)
    expect(bancoA.pecas[0]?.status).toBe("aprovada")
    expect(bancoA.publicacoes).toHaveLength(0)
    expect(bancoB.publicacoes).toHaveLength(0)
    expect(bancoB.auditoria).toHaveLength(0)
  })

  it("autorização: sem token → 401; operador → 403 (RolesGuard admin) sem escrita", async () => {
    const banco = semearBasico()
    const semToken = await request(app.getHttpServer()).post(rotaAgendar).send({ pecaId: 1, canalId: 5 })
    expect(semToken.status).toBe(401)
    const operador = await chamarAgendar({ pecaId: 1, canalId: 5 }, tokenOperadorA)
    expect(operador.status).toBe(403)
    expect(banco.pecas[0]?.status).toBe("aprovada")
    expect(banco.publicacoes).toHaveLength(0)
  })

  it("body inválido → 400 antes de qualquer carga de entidade", async () => {
    const banco = semearBasico()
    expect((await chamarAgendar({ canalId: 5 })).status).toBe(400)
    expect((await chamarAgendar({ pecaId: 1 })).status).toBe(400)
    expect((await chamarAgendar({ pecaId: 0, canalId: 5 })).status).toBe(400)
    expect((await chamarAgendar({ pecaId: "abc", canalId: 5 })).status).toBe(400)
    expect((await chamarAgendar({ pecaId: 1, canalId: 5, agendadoPara: "garbage" })).status).toBe(400)
    expect(banco.publicacoes).toHaveLength(0)
    expect(banco.auditoria).toHaveLength(0)
  })
})

// ============================================================================
// POST /api/agenda/reagendar
// ============================================================================

describe("POST /api/agenda/reagendar", () => {
  it("publicação agendada: nova data, peça PERMANECE agendada, auditoria dedicada", async () => {
    const banco = semearBasico({ status: "agendada" })
    semearPublicacao(banco, {
      id: 50,
      peca_id: 1,
      canal_id: 5,
      status: "agendada",
      agendado_para: "2026-12-05 22:00:00",
      short_code: "p1",
    })
    const novo = new Date(2026, 11, 7, 20, 0, 0)
    const res = await chamarReagendar({ publicacaoId: 50, agendadoPara: novo.toISOString() })

    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      publicacaoId: 50,
      pecaId: 1,
      canalId: 5,
      status: "agendada",
      agendadoPara: novo.toISOString(),
    })
    expect(banco.publicacoes[0]?.agendado_para).toBe(esperadoMysql(novo))
    // A peça não volta para "aprovada" nem avança: permanece "agendada".
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.auditoria).toHaveLength(1)
    const audit = banco.auditoria[0]!
    expect(audit.acao).toBe("publicacao_reagendada")
    expect(audit.entidade).toBe("publicacoes")
    expect(audit.entidade_id).toBe(50)
    expect(audit.payload).toMatchObject({
      pecaId: 1,
      canalId: 5,
      agendadoParaNovo: novo.toISOString(),
    })
    expect(banco.transacoes).toEqual({ commit: 1, rollback: 0 })
  })

  it("só publicação 'agendada' reagenda: demais estados 409 sem nenhum write", async () => {
    for (const status of ["publicando", "publicada", "cancelada", "falha_publish", "manual_pendente"]) {
      const banco = semearBasico({ status: status === "publicada" ? "publicada" : "agendada" })
      semearPublicacao(banco, { id: 50, peca_id: 1, canal_id: 5, status })
      const res = await chamarReagendar({
        publicacaoId: 50,
        agendadoPara: new Date(2026, 11, 9, 19, 0, 0).toISOString(),
      })
      expect(res.status, status).toBe(409)
      expect(res.body.details?.codigo, status).toBe("publicacao_nao_reagendavel")
      expect(banco.publicacoes[0]?.status, status).toBe(status)
      expect(banco.auditoria, status).toHaveLength(0)
      expect(banco.transacoes, status).toEqual({ commit: 0, rollback: 0 })
    }
  })

  it("data no passado → 409; publicação inexistente → 404; body inválido → 400", async () => {
    const banco = semearBasico({ status: "agendada" })
    semearPublicacao(banco, { id: 50, peca_id: 1, canal_id: 5 })
    expect(
      (await chamarReagendar({ publicacaoId: 50, agendadoPara: new Date(2026, 10, 1).toISOString() })).status,
    ).toBe(409)
    expect(
      (await chamarReagendar({ publicacaoId: 777, agendadoPara: new Date(2026, 11, 9).toISOString() })).status,
    ).toBe(404)
    expect((await chamarReagendar({ publicacaoId: 50 })).status).toBe(400)
    expect((await chamarReagendar({ publicacaoId: 50, agendadoPara: "xyz" })).status).toBe(400)
    expect(banco.publicacoes[0]?.agendado_para).toBe("2026-12-06 21:00:00")
    expect(banco.auditoria).toHaveLength(0)
  })

  it("guards: operador → 403; sem token → 401", async () => {
    const banco = semearBasico({ status: "agendada" })
    semearPublicacao(banco, { id: 50, peca_id: 1, canal_id: 5 })
    const iso = new Date(2026, 11, 9).toISOString()
    expect((await chamarReagendar({ publicacaoId: 50, agendadoPara: iso }, tokenOperadorA)).status).toBe(403)
    const semToken = await request(app.getHttpServer())
      .post(rotaReagendar)
      .send({ publicacaoId: 50, agendadoPara: iso })
    expect(semToken.status).toBe(401)
    expect(banco.auditoria).toHaveLength(0)
  })
})

// ============================================================================
// POST /api/agenda/proxima-janela (lote FR-05.2)
// ============================================================================

describe("POST /api/agenda/proxima-janela", () => {
  it("lote defensivo (st4): peça que chega ao lote com OUTRO canal vinculado é ignorada e registrada em falhas", async () => {
    // A query real já filtra por canal; a barreira server-side não depende só
    // dela — exercita o guard com repositório stub entregando peça de outro
    // canal (e uma sem vínculo, que deve entrar).
    const gravadas: Array<{ pecaId: number; canalId: number }> = []
    const repo = {
      obterCanal: async () => ({ id: 5, tipo: "youtube", nome: "Canal", janelaPadrao: "19:00" }),
      listarPecasAprovadasPorCanal: async () => [
        { id: 10, briefId: 70, rev: 1, status: "aprovada", canalId: 5 },
        { id: 14, briefId: 74, rev: 1, status: "aprovada", canalId: 6 },
        { id: 15, briefId: 75, rev: 1, status: "aprovada", canalId: null },
      ],
      idsComPublicacaoAtiva: async () => new Set<number>(),
      obterBaseShortlink: async () => null,
      obterCampanhaDoBrief: async () => null,
      shortCodeEmUso: async () => false,
      aplicarAgendamento: async (args: { pecaId: number; canalId: number }) => {
        gravadas.push({ pecaId: args.pecaId, canalId: args.canalId })
        return { gravado: true, publicacaoId: 900 + args.pecaId }
      },
    }
    const service = new AgendaService(
      new MaquinaFluxoService(),
      {} as FluxoService,
      { paraProjeto: async () => repo } as unknown as ResolvedorDeRepositorioAgenda,
    )
    service.agora = () => AGORA
    const res = await service.agendarProximaJanela({
      projetoId: PROJETO_A,
      canalId: 5,
      ator: null,
    })
    expect(res.agendadas.map((a) => a.pecaId)).toEqual([10, 15])
    expect(res.ignoradas).toHaveLength(0)
    expect(res.falhas).toHaveLength(1)
    expect(res.falhas[0]).toMatchObject({
      pecaId: 14,
      codigo: "canal_diferente_da_peca",
    })
    expect(res.falhas[0]?.motivo).toMatch(/vinculada ao canal 6/)
    // A peça de outro canal jamais foi escrita no canal do lote.
    expect(gravadas.map((g) => g.pecaId)).toEqual([10, 15])
  })

  it("lote: agenda TODAS as aprovadas do canal na próxima janela, ignora ativas, não toca outras", async () => {
    const banco = semearBasico()
    banco.pecas.length = 0
    banco.pecas.push(
      { id: 10, brief_id: 70, rev: 1, status: "aprovada", canal_id: 5 },
      { id: 11, brief_id: 71, rev: 1, status: "aprovada", canal_id: 5 }, // publicação ativa → ignorada
      { id: 12, brief_id: 72, rev: 1, status: "aprovada", canal_id: 5 },
      { id: 13, brief_id: 73, rev: 1, status: "pronta", canal_id: 5 }, // não aprovada → fora
      { id: 14, brief_id: 74, rev: 1, status: "aprovada", canal_id: 6 }, // outro canal → fora
    )
    for (const b of [70, 71, 72, 73, 74]) banco.briefs.push({ id: b, campanha_id: null })
    semearPublicacao(banco, { id: 400, peca_id: 11, canal_id: 5, status: "agendada" })

    const res = await chamarLote({ canalId: 5 })
    expect(res.status).toBe(201)
    const alvo = new Date(2026, 11, 5, 19, 0, 0)
    expect(res.body).toMatchObject({
      canalId: 5,
      agendadoPara: alvo.toISOString(),
      ignoradas: [11],
      falhas: [],
    })
    expect(res.body.agendadas.map((p: { pecaId: number }) => p.pecaId)).toEqual([10, 12])
    expect(res.body.agendadas[0].shortCode).toBe("p10")
    // UTM default sem campanha + shortlink pleno em cada peça do lote.
    expect(res.body.agendadas[0].shortlink).toContain("/p/10?utm_source=")
    expect(res.body.agendadas[0].shortlink).toContain("utm_campaign=organico")

    expect(banco.pecas.map((p) => `${p.id}:${p.status}`).sort()).toEqual([
      "10:agendada",
      "11:aprovada",
      "12:agendada",
      "13:pronta",
      "14:aprovada",
    ])
    const codes = banco.publicacoes
      .filter((x) => x.peca_id === 10 || x.peca_id === 12)
      .map((x) => x.short_code)
      .sort()
    expect(codes).toEqual(["p10", "p12"])
    expect(banco.auditoria).toHaveLength(2)
    for (const a of banco.auditoria) {
      expect(a.acao).toBe("peca_transicao")
      expect(a.payload).toMatchObject({ de: "aprovada", para: "agendada" })
    }
    // Uma transação por peça agendada (a ignorada não abre transação).
    expect(banco.transacoes).toEqual({ commit: 2, rollback: 0 })
  })

  it("idempotência: segunda chamada não duplica publicações nem agendamentos", async () => {
    const banco = semearBasico()
    banco.pecas.length = 0 // só a peça 10 no lote deste teste
    banco.pecas.push({ id: 10, brief_id: 70, rev: 1, status: "aprovada", canal_id: 5 })
    banco.briefs.push({ id: 70, campanha_id: null })

    const primeira = await chamarLote({ canalId: 5 })
    expect(primeira.status).toBe(201)
    expect(primeira.body.agendadas).toHaveLength(1)

    const segunda = await chamarLote({ canalId: 5 })
    expect(segunda.status).toBe(201)
    expect(segunda.body.agendadas).toHaveLength(0)
    expect(segunda.body.ignoradas).toHaveLength(0) // peça 10 já está 'agendada'
    expect(banco.publicacoes.filter((x) => x.peca_id === 10)).toHaveLength(1)
    expect(banco.auditoria).toHaveLength(1)
    expect(banco.transacoes.commit).toBe(1)
  })

  it("canal sem janela configurada → 400 (lote exige janela fixa), sem escrita", async () => {
    const banco = semearBasico({ janela: null })
    banco.pecas.push({ id: 10, brief_id: 70, rev: 1, status: "aprovada", canal_id: 5 })
    const res = await chamarLote({ canalId: 5 })
    expect(res.status).toBe(400)
    expect(res.body.codigo).toBe("janela_nao_configurada")
    expect(banco.publicacoes).toHaveLength(0)
    expect(banco.auditoria).toHaveLength(0)
  })

  it("canal inexistente → 404; guards e body como nas demais rotas", async () => {
    const banco = semearBasico()
    expect((await chamarLote({ canalId: 404 })).status).toBe(404)
    expect((await chamarLote({})).status).toBe(400)
    expect((await chamarLote({ canalId: 5 }, tokenOperadorA)).status).toBe(403)
    const semToken = await request(app.getHttpServer()).post(rotaLote).send({ canalId: 5 })
    expect(semToken.status).toBe(401)
    expect(banco.publicacoes).toHaveLength(0)
  })
})
