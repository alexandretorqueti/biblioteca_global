// @vitest-environment node
/**
 * Subtarefa 4 (macro #11, "Agenda editorial") — `POST /api/agenda/marcar-publicado`
 * {publicacaoId, urlPublicada} (UC-04/FR-05.4/FR-05.5).
 *
 * Estratégia (mesma família de `agenda.spec.ts`/`fluxo-transicao.spec.ts`):
 * stack HTTP real do Nest sobre pool mysql2 fake, com os repositórios
 * VERDADEIROS dos dois módulos (`RepositorioAgendaMySql` +
 * `RepositorioFluxoMySql`) apontando para o MESMO banco em memória — só assim
 * a asserção "peça terminou publicada e publicação publicada com URL" prova o
 * fluxo inteiro, não uma simulação. Diferença deliberada de semântica do fake:
 * escritas dentro da transação são VISÍVEIS à própria transação (snapshot no
 * BEGIN + restauração no ROLLBACK), como no InnoDB — é o que permite provar a
 * cadeia `agendada → publicando → publicada` numa única transação.
 *
 * Critérios de aceite provados aqui:
 *  - feliz: peça `publicada`, publicação `publicada` com `url_publicada`
 *    gravada, `shortlink`/`short_code` intocados, ≥2 audits de peça
 *    (publicando/publicada) + 1 audit da publicação, ator = sessão;
 *  - `manual_pendente` e `falha_publish` também marcam publicada (retry do
 *    pack manual) sem violar a matriz §10 (a peça percorre a aresta do
 *    publicador);
 *  - rev ultrapassada na linhagem (rev+1 derivada aprovada existe) → 409
 *    `rev_diferente_aprovada` com ZERO escrita (nenhum commit, nenhum audit);
 *  - publicação `publicada` imutável: marcar de novo → 409
 *    `publicacao_imutavel` e reagendar → 409 (status/URL inalteráveis);
 *  - peça fora de `agendada` → 409 `peca_nao_agendada`, zero escrita;
 *  - URL inválida (sem esquema, ftp, vazia, não-string) → 400 antes de
 *    qualquer carga de entidade;
 *  - corrida: guarda condicional do publicador perdendo → 409
 *    `estado_concorrente` com ROLLBACK integral (peça, publicação e auditoria
 *    intactos);
 *  - tenancy (publicação de outro projeto → 404) e tríade de guards
 *    (401 sem token, 403 operador).
 *
 * A barreira v1 do kanban (rota `/fluxo/peca/transicao` não alcança
 * `publicando`) tem regressão própria em `fluxo/__tests__/fluxo-transicao.spec.ts`.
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
import {
  ACAO_PECA_TRANSICAO,
  ENTIDADE_PECAS,
  FLUXO_REPOSITORIO_RESOLVEDOR,
  RepositorioFluxoMySql,
  type ResolvedorDeRepositorioFluxo,
} from "../../fluxo/fluxo.repositorio"
import { FluxoService } from "../../fluxo/fluxo.service"
import { MaquinaFluxoService } from "../../fluxo/maquina-fluxo.service"
import { AgendaController } from "../agenda.controller"
import {
  ACAO_PUBLICACAO_MARCADA_PUBLICADA,
  RepositorioAgendaMySql,
  AGENDA_REPOSITORIO_RESOLVEDOR,
  type ResolvedorDeRepositorioAgenda,
} from "../agenda.repositorio"
import { AgendaService } from "../agenda.service"
import { PackService } from "../pack.service"
import { StorageService } from "../../storage/storage.service"

// ============================================================================
// Banco em memória com transação VISÍVEL (snapshot/restore = InnoDB p/ teste)
// ============================================================================

interface PecaRow {
  id: number
  brief_id: number
  rev: number
  status: string
  canal_id: number | null
  metadados: Record<string, unknown> | null
}

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  status: string
  agendado_para: string | null
  tentativas: number
  shortlink: string | null
  short_code: string | null
  url_publicada: string | null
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
  publicacoes: PublicacaoRow[]
  jobs: Array<{
    brief_id: number
    rev: number
    custo_real_centavos: number | null
    custo_estimado_centavos: number | null
  }>
  auditoria: AuditRow[]
  proximoAuditId: number
  proximoPublicacaoId: number
  transacoes: { commit: number; rollback: number }
  /** Injeção de corrida: UPDATE condicionado do publicador nunca casa. */
  impedirUpdatePecaPublicador?: boolean
}

function novoBanco(): Banco {
  return {
    pecas: [],
    publicacoes: [],
    jobs: [],
    auditoria: [],
    proximoAuditId: 1,
    proximoPublicacaoId: 100,
    transacoes: { commit: 0, rollback: 0 },
  }
}

interface Snapshot {
  pecas: PecaRow[]
  publicacoes: PublicacaoRow[]
  auditoria: AuditRow[]
  proximoAuditId: number
  proximoPublicacaoId: number
}

function criarPoolFake(banco: Banco): MySqlPool {
  let snapshot: Snapshot | null = null
  const capturar = (): Snapshot => ({
    pecas: structuredClone(banco.pecas),
    publicacoes: structuredClone(banco.publicacoes),
    auditoria: structuredClone(banco.auditoria),
    proximoAuditId: banco.proximoAuditId,
    proximoPublicacaoId: banco.proximoPublicacaoId,
  })
  const restaurar = (s: Snapshot) => {
    banco.pecas.splice(0, banco.pecas.length, ...s.pecas)
    banco.publicacoes.splice(0, banco.publicacoes.length, ...s.publicacoes)
    banco.auditoria.splice(0, banco.auditoria.length, ...s.auditoria)
    banco.proximoAuditId = s.proximoAuditId
    banco.proximoPublicacaoId = s.proximoPublicacaoId
  }

  const executar = (sql: string, args: unknown[]): [unknown, unknown[]] => {
    // ------------------------------ leituras ------------------------------
    if (/\bFROM pecas\b/i.test(sql)) {
      if (/\bMAX\(rev\)/i.test(sql)) {
        // revAprovadaCorrenteDaLinhagem: brief_id=? AND status IN (4 estados)
        const briefId = Number(args[0])
        const estados = args.slice(1).map(String)
        const revs = banco.pecas
          .filter((p) => p.brief_id === briefId && estados.includes(p.status))
          .map((p) => p.rev)
        return [[{ rev: revs.length ? Math.max(...revs) : null }], []]
      }
      const p = banco.pecas.find((x) => x.id === Number(args[0]))
      return [p ? [{ ...p }] : [], []]
    }
    if (/\bFROM publicacoes\b/i.test(sql)) {
      const pub = banco.publicacoes.find((x) => x.id === Number(args[0]))
      return [pub ? [{ ...pub }] : [], []]
    }
    if (/\bFROM jobs\b/i.test(sql)) {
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

    // ------------------------------ escrita -------------------------------
    if (/^UPDATE pecas\b/i.test(sql)) {
      // aplicarTransicaoPublicador: params [para, id, de] — condicional ao
      // estado ATUAL (dentro da transação as escritas já vistas contam).
      const [para, id, de] = [String(args[0]), Number(args[1]), String(args[2])]
      if (banco.impedirUpdatePecaPublicador) return [{ affectedRows: 0 }, []]
      const linha = banco.pecas.find((p) => p.id === id && p.status === de)
      if (linha) linha.status = para
      return [{ affectedRows: linha ? 1 : 0 }, []]
    }
    if (/^UPDATE publicacoes\b/i.test(sql)) {
      // aplicarMarcarPublicado: params [url, id, s1, s2, s3] — só publicações
      // em estado marcável.
      const [url, id] = [String(args[0]), Number(args[1])]
      const marcas = args.slice(2).map(String)
      const linha = banco.publicacoes.find(
        (x) => x.id === id && marcas.includes(x.status),
      )
      if (linha) {
        linha.status = "publicada"
        linha.url_publicada = url
      }
      return [{ affectedRows: linha ? 1 : 0 }, []]
    }
    if (/^INSERT INTO audit_log\b/i.test(sql)) {
      const row: AuditRow = {
        id: banco.proximoAuditId++,
        ator: args[0] == null ? null : String(args[0]),
        acao: String(args[1]),
        entidade: String(args[2]),
        entidade_id: Number(args[3]),
        payload: JSON.parse(String(args[4])) as Record<string, unknown>,
      }
      banco.auditoria.push(row)
      return [{ affectedRows: 1, insertId: row.id }, []]
    }
    throw new Error(`SQL não suportado no pool fake: ${sql}`)
  }

  const pool = {
    async execute(sql: string, params?: readonly unknown[]) {
      return executar(sql, (params ?? []) as unknown[])
    },
    async getConnection() {
      return {
        async query(sql: string, values?: readonly unknown[]) {
          const s = sql.trim()
          if (/^BEGIN\b/i.test(s)) {
            snapshot = capturar()
            return [{ affectedRows: 0 }, []]
          }
          if (/^COMMIT\b/i.test(s)) {
            snapshot = null
            banco.transacoes.commit += 1
            return [{}, []]
          }
          if (/^ROLLBACK\b/i.test(s)) {
            if (snapshot) restaurar(snapshot)
            snapshot = null
            banco.transacoes.rollback += 1
            return [{}, []]
          }
          return executar(sql, (values ?? []) as unknown[])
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

const bancos = new Map<number, Banco>()

const resolvedorAgenda: ResolvedorDeRepositorioAgenda = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioAgendaMySql(criarPoolFake(banco))
  },
}
const resolvedorFluxo: ResolvedorDeRepositorioFluxo = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioFluxoMySql(criarPoolFake(banco))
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
        usuario: { id: OPERADOR_ID, nome: "Opér", username: "operador", email: null, telefone: null, cpf: null },
        projeto: { id: projetoId, nome: "a", slug: "a", perfil: "operador" as const },
      }
    }
    return undefined
  },
}

let app: INestApplication
let tokenAdminA = ""
let tokenOperadorA = ""

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

const rota = "/api/agenda/marcar-publicado"

function chamar(body: object, tk = tokenAdminA) {
  return request(app.getHttpServer()).post(rota).set("Authorization", `Bearer ${tk}`).send(body)
}

/**
 * Constrói o banco canônico de publicação pendente: peça 1 `agendada`
 * (brief 7, rev 1) + publicação 11 com shortlink do agendamento (id 11).
 * `extras` permitem linhagem (rev+1 derivada) e estados variantes.
 */
function montarBancoPublicavel(
  opts: {
    statusPeca?: string
    statusPublicacao?: string
    urlPublicada?: string | null
    comDerivadaAprovada?: boolean
    jobs?: boolean
  } = {},
): Banco {
  const banco = novoBanco()
  banco.pecas.push({
    id: 1,
    brief_id: 7,
    rev: 1,
    status: opts.statusPeca ?? "agendada",
    canal_id: 5,
    metadados: null,
  })
  if (opts.comDerivadaAprovada) {
    banco.pecas.push({
      id: 2,
      brief_id: 7,
      rev: 2,
      status: "aprovada",
      canal_id: 5,
      metadados: null,
    })
  }
  banco.publicacoes.push({
    id: 11,
    peca_id: 1,
    canal_id: 5,
    status: opts.statusPublicacao ?? "agendada",
    agendado_para: "2026-12-06 21:00:00",
    tentativas: 0,
    shortlink: "https://lnk.teste/p1",
    short_code: "p1",
    url_publicada: opts.urlPublicada ?? null,
    cliques: 7,
    contatos: 2,
  })
  if (opts.jobs !== false) {
    banco.jobs.push({ brief_id: 7, rev: 1, custo_real_centavos: 120, custo_estimado_centavos: 100 })
  }
  return banco
}

/** Semeia o estado canônico no PROJETO_A e devolve o banco para asserts. */
function semearPublicavel(opts: Parameters<typeof montarBancoPublicavel>[0] = {}): Banco {
  const banco = montarBancoPublicavel(opts)
  bancos.set(PROJETO_A, banco)
  return banco
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [AgendaController],
    providers: [
      Reflector,
      MaquinaFluxoService,
      FluxoService,
      AgendaService,
      PackService,
      { provide: StorageService, useValue: {} },
      { provide: AGENDA_REPOSITORIO_RESOLVEDOR, useValue: resolvedorAgenda },
      { provide: FLUXO_REPOSITORIO_RESOLVEDOR, useValue: resolvedorFluxo },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  tokenAdminA = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenOperadorA = await token(OPERADOR_ID, PROJETO_A, "operador")
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  bancos.clear()
})

// ============================================================================
// Fluxo feliz
// ============================================================================

describe("POST /api/agenda/marcar-publicado — fluxo feliz (UC-04)", () => {
  it("peça agendada + publicação agendada → peça 'publicada', publicação 'publicada' com URL, 2 audits de peça + 1 da publicação", async () => {
    const banco = semearPublicavel()

    const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc123" })

    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      publicacaoId: 11,
      pecaId: 1,
      canalId: 5,
      rev: 1,
      statusPeca: "publicada",
      statusPublicacao: "publicada",
      statusAnterior: "agendada",
      urlPublicada: "https://youtu.be/abc123",
      shortlink: "https://lnk.teste/p1",
      shortCode: "p1",
      custoAcumuladoCentavos: 120,
    })

    // Peça: cadeia completa percorrida — termina published (imutável).
    expect(banco.pecas[0]?.status).toBe("publicada")
    // Publicação: status + URL gravados; shortlink da origem INTACTO.
    const pub = banco.publicacoes[0]!
    expect(pub.status).toBe("publicada")
    expect(pub.url_publicada).toBe("https://youtu.be/abc123")
    expect(pub.shortlink).toBe("https://lnk.teste/p1")
    expect(pub.short_code).toBe("p1")
    expect(pub.cliques).toBe(7)
    expect(pub.contatos).toBe(2)

    // Auditoria: ≥2 linhas de peça (publicando/publicada) + 1 da publicação,
    // todas com o ator da sessão e a aresta correta no payload.
    const auditsPeca = banco.auditoria.filter(
      (a) => a.entidade === ENTIDADE_PECAS && a.acao === ACAO_PECA_TRANSICAO,
    )
    expect(auditsPeca).toHaveLength(2)
    expect(auditsPeca[0]?.payload).toMatchObject({ de: "agendada", para: "publicando" })
    expect(auditsPeca[1]?.payload).toMatchObject({ de: "publicando", para: "publicada" })
    expect(auditsPeca[0]?.entidade_id).toBe(1)
    expect(auditsPeca[0]?.ator).toBe("Alexandre Produtor")
    expect(auditsPeca[1]?.ator).toBe("Alexandre Produtor")
    // Custo registrado na auditoria (regra do workspace: custo é parte da criação).
    expect(auditsPeca[1]?.payload?.custoAcumuladoCentavos).toBe(120)

    const auditPub = banco.auditoria.filter(
      (a) => a.entidade === "publicacoes" && a.acao === ACAO_PUBLICACAO_MARCADA_PUBLICADA,
    )
    expect(auditPub).toHaveLength(1)
    expect(auditPub[0]?.entidade_id).toBe(11)
    expect(auditPub[0]?.payload).toMatchObject({
      pecaId: 1,
      canalId: 5,
      de: "agendada",
      para: "publicada",
      urlPublicada: "https://youtu.be/abc123",
    })

    // Duas transações COMMITADAS (peça do publicador + publicação), zero rollback.
    expect(banco.transacoes).toEqual({ commit: 2, rollback: 0 })
  })

  it("publicação 'manual_pendente' (pack gerado, subida manual) marca publicada normalmente", async () => {
    const banco = semearPublicavel({ statusPublicacao: "manual_pendente" })

    const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtube.com/watch?v=xyz" })

    expect(res.status).toBe(201)
    expect(res.body.statusAnterior).toBe("manual_pendente")
    expect(banco.pecas[0]?.status).toBe("publicada")
    expect(banco.publicacoes[0]?.url_publicada).toBe("https://youtube.com/watch?v=xyz")
    expect(banco.auditoria.filter((a) => a.entidade === ENTIDADE_PECAS)).toHaveLength(2)
  })

  it("publicação 'falha_publish' pode ser marcada publicada (retry manual) sem violar a matriz §10", async () => {
    // Peça continua 'agendada' (o worker st3 nunca toca `pecas`) — a aresta
    // percorrida é exatamente a do publicador: agendada→publicando→publicada.
    const banco = semearPublicavel({ statusPublicacao: "falha_publish" })

    const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/retry" })

    expect(res.status).toBe(201)
    expect(res.body.statusAnterior).toBe("falha_publish")
    expect(banco.pecas[0]?.status).toBe("publicada")
    const pecaAudits = banco.auditoria.filter(
      (a) => a.entidade === ENTIDADE_PECAS && a.acao === ACAO_PECA_TRANSICAO,
    )
    expect(pecaAudits.map((a) => `${String(a.payload.de)}→${String(a.payload.para)}`)).toEqual([
      "agendada→publicando",
      "publicando→publicada",
    ])
    expect(banco.publicacoes[0]?.status).toBe("publicada")
  })
})

// ============================================================================
// Barreiras server-side (409/400 com zero escrita)
// ============================================================================

describe("POST /api/agenda/marcar-publicado — recusas sem escrita", () => {
  it("rev ultrapassada na linhagem (rev+1 derivada aprovada existe) → 409 rev_diferente_aprovada, nenhuma escrita", async () => {
    const banco = semearPublicavel({ comDerivadaAprovada: true })

    const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" })

    expect(res.status).toBe(409)
    expect(res.body.details?.codigo).toBe("rev_diferente_aprovada")
    expect(res.body.details).toMatchObject({ rev: 1, revAprovadaCorrente: 2 })
    // Zero escrita: nada mudou, nada foi auditado, nenhuma transação aberta.
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.pecas[1]?.status).toBe("aprovada")
    expect(banco.publicacoes[0]?.status).toBe("agendada")
    expect(banco.publicacoes[0]?.url_publicada).toBeNull()
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("publicação 'publicada' é imutável: marcar de novo → 409 sem alterar status/URL", async () => {
    const banco = semearPublicavel({
      statusPeca: "publicada",
      statusPublicacao: "publicada",
      urlPublicada: "https://youtu.be/original",
    })

    const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/traicao" })

    expect(res.status).toBe(409)
    expect(res.body.details?.codigo).toBe("publicacao_imutavel")
    expect(banco.publicacoes[0]?.status).toBe("publicada")
    expect(banco.publicacoes[0]?.url_publicada).toBe("https://youtu.be/original")
    expect(banco.pecas[0]?.status).toBe("publicada")
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("após publicar, reagendar a mesma peça é 409 (registro publicado imutável de ponta a ponta)", async () => {
    const banco = semearPublicavel()
    const primeira = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" })
    expect(primeira.status).toBe(201)

    const reagendar = await request(app.getHttpServer())
      .post("/api/agenda/reagendar")
      .set("Authorization", `Bearer ${tokenAdminA}`)
      .send({ publicacaoId: 11, agendadoPara: "2026-12-20T21:00:00.000Z" })

    expect(reagendar.status).toBe(409)
    expect(reagendar.body.details?.codigo).toBe("publicacao_nao_reagendavel")
    expect(banco.pecas[0]?.status).toBe("publicada")
    expect(banco.publicacoes[0]?.status).toBe("publicada")
    // Só os 3 audits da publicação original — a tentativa não escreveu nada.
    expect(banco.auditoria).toHaveLength(3)
  })

  it.each(["aprovada", "em_revisao", "gerando", "falho", "publicada"])(
    "peça em '%s' (não 'agendada') → 409 peca_nao_agendada antes de qualquer escrita",
    async (status) => {
      const banco = semearPublicavel({ statusPeca: status })

      const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" })

      expect(res.status).toBe(409)
      expect(res.body.details?.codigo).toBe("peca_nao_agendada")
      expect(res.body.details?.status).toBe(status)
      expect(banco.pecas[0]?.status).toBe(status)
      expect(banco.publicacoes[0]?.status).toBe("agendada")
      expect(banco.auditoria).toHaveLength(0)
      expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
    },
  )

  it("publicação 'publicando' (worker t13 em voo) e 'cancelada' não são marcáveis → 409", async () => {
    for (const status of ["publicando", "cancelada"]) {
      const banco = semearPublicavel({ statusPublicacao: status })
      const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" })
      expect(res.status, status).toBe(409)
      expect(res.body.details?.codigo).toBe("publicacao_nao_publicavel")
      expect(banco.pecas[0]?.status).toBe("agendada")
      expect(banco.publicacoes[0]?.status).toBe(status)
      expect(banco.auditoria).toHaveLength(0)
      expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
    }
  })

  it.each([
    ["youtube.com/watch?v=abc (sem esquema)", "youtube.com/watch?v=abc"],
    ["ftp://x", "ftp://arquivo"],
    ["javascript:", "javascript:alert(1)"],
    ["vazia", ""],
    ["só espaços", "   "],
    ["número", 42],
    ["ausente", undefined],
  ])("urlPublicada inválida (%s) → 400 sem carregar entidade nem escrever", async (_desc, valor) => {
    const banco = semearPublicavel()

    const res = await chamar({ publicacaoId: 11, ...(valor === undefined ? {} : { urlPublicada: valor }) })

    expect(res.status).toBe(400)
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.publicacoes[0]?.status).toBe("agendada")
    expect(banco.publicacoes[0]?.url_publicada).toBeNull()
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("publicacaoId inválido → 400; publicação inexistente → 404", async () => {
    semearPublicavel()
    expect((await chamar({ publicacaoId: 0, urlPublicada: "https://youtu.be/a" })).status).toBe(400)
    expect((await chamar({ publicacaoId: "abc", urlPublicada: "https://youtu.be/a" })).status).toBe(400)
    const naoExiste = await chamar({ publicacaoId: 999, urlPublicada: "https://youtu.be/a" })
    expect(naoExiste.status).toBe(404)
    expect(naoExiste.body.codigo).toBe("nao_encontrado")
  })
})

// ============================================================================
// Concorrência, tenancy e autorização
// ============================================================================

describe("POST /api/agenda/marcar-publicado — corrida, tenancy e guards", () => {
  it("corrida: UPDATE condicionado do publicador perdendo → 409 estado_concorrente com ROLLBACK integral", async () => {
    const banco = semearPublicavel()
    banco.impedirUpdatePecaPublicador = true

    const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" })

    expect(res.status).toBe(409)
    expect(res.body.details?.codigo).toBe("estado_concorrente")
    // A transação do publicador desfez tudo (nenhuma peça em 'publicando',
    // nenhum audit sobreviveu) e a publicação NEM FOI TOCADA.
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.publicacoes[0]?.status).toBe("agendada")
    expect(banco.publicacoes[0]?.url_publicada).toBeNull()
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 1 })
  })

  it("tenancy: publicação existe só no projeto B; admin do A recebe 404 e nenhum banco é tocado", async () => {
    const bancoA = novoBanco()
    bancoA.pecas.push({ id: 1, brief_id: 7, rev: 1, status: "agendada", canal_id: 5, metadados: null })
    bancos.set(PROJETO_A, bancoA)
    const bancoB = montarBancoPublicavel()
    bancos.set(PROJETO_B, bancoB)

    const res = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" }, tokenAdminA)

    expect(res.status).toBe(404)
    expect(res.body.codigo).toBe("nao_encontrado")
    expect(bancoA.pecas[0]?.status).toBe("agendada")
    expect(bancoA.auditoria).toHaveLength(0)
    // O banco do projeto B também ficou intacto (a rota nem abriu transação).
    expect(bancoB.publicacoes[0]?.status).toBe("agendada")
    expect(bancoB.auditoria).toHaveLength(0)
  })

  it("autorização: sem token → 401; operador → 403 (RolesGuard admin), zero escrita", async () => {
    const banco = semearPublicavel()

    const semToken = await request(app.getHttpServer())
      .post(rota)
      .send({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" })
    expect(semToken.status).toBe(401)

    const operador = await chamar({ publicacaoId: 11, urlPublicada: "https://youtu.be/abc" }, tokenOperadorA)
    expect(operador.status).toBe(403)

    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.publicacoes[0]?.status).toBe("agendada")
    expect(banco.auditoria).toHaveLength(0)
  })
})
