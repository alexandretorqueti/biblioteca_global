// @vitest-environment node
/**
 * Subtarefa 2 (macro #11, "Painel de produção") — integração dos endpoints
 * de transição auditada `POST /fluxo/peca/transicao` e
 * `POST /fluxo/brief/status`.
 *
 * Estratégia (mesma família dos e2es do orquestrador — stack HTTP real do
 * Nest sobre banco fake, sem MySQL): o teste exercita o `RepositorioFluxoMySql`
 * VERDADEIRO contra um pool mysql2 fake que emula a semântica de transação
 * (BEGIN/COMMIT/ROLLBACK com escrita tudo-ou-nada e visibilidade
 * intra-transação — snapshot do BEGIN restaurado no ROLLBACK, como InnoDB;
 * leituras fora de transação veem apenas o estado confirmado). Assim as
 * asserções provam, e não simulam:
 *  - transição válida → status atualizado + EXATAMENTE 1 linha em audit_log
 *    (ator/acao/entidade/entidade_id/payload{de,para[,motivo,custoAcumulado]}/em);
 *  - transição inválida → 409 com motivo legível e NENHUM write (a máquina
 *    recusa antes de abrir transação);
 *  - `publicada` imutável → 409 para todos os destinos, nenhum write;
 *  - `agendada → publicando` bloqueada em v1 com motivo 'publicador é t7'
 *    (e `aprovada → agendada` ok — "só aprovada agenda");
 *  - falha no INSERT de auditoria → ROLLBACK integral (status não muda);
 *  - UPDATE condicionado perdendo corrida → sem escrita (gravação única);
 *  - tenancy: peça de outro projeto é 404 nos dois bancos; admin-only via
 *    tríade de guards real (401 sem token, 403 para operador).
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
import { FluxoController } from "../fluxo.controller"
import { FluxoService } from "../fluxo.service"
import {
  FLUXO_REPOSITORIO_RESOLVEDOR,
  RepositorioFluxoMySql,
  type ResolvedorDeRepositorioFluxo,
} from "../fluxo.repositorio"
import {
  MaquinaFluxoService,
  STATUS_PECA,
  TRANSICOES_PECA,
} from "../maquina-fluxo.service"

// ============================================================================
// Banco fake com SEMÂNTICA DE TRANSAÇÃO (escrita só sobrevive ao COMMIT)
// ============================================================================

interface PecaRow {
  id: number
  brief_id: number
  rev: number
  status: string
  metadados: Record<string, unknown> | null
}

interface AuditRow {
  id: number
  ator: string | null
  acao: string
  entidade: string
  entidade_id: number
  payload: Record<string, unknown>
  em: Date
}

interface Banco {
  pecas: PecaRow[]
  briefs: { id: number; status: string }[]
  jobs: {
    brief_id: number
    rev: number
    custo_real_centavos: number | null
    custo_estimado_centavos: number | null
  }[]
  auditoria: AuditRow[]
  proximoAuditId: number
  /** Injeção de falha: INSERT de auditoria estoura após o UPDATE. */
  falharInsertAudit?: boolean
  transacoes: { commit: number; rollback: number }
}

function novoBanco(): Banco {
  return {
    pecas: [],
    briefs: [],
    jobs: [],
    auditoria: [],
    proximoAuditId: 1,
    transacoes: { commit: 0, rollback: 0 },
  }
}

function criarPoolFake(banco: Banco): MySqlPool {
  // Semântica de transação VISÍVEL (como InnoDB): o snapshot no BEGIN é
  // restaurado no ROLLBACK e as escritas valem imediatamente dentro da
  // transação — necessário para a cadeia multi-UPDATE do publicador
  // (`agendada → publicando → publicada` na mesma transação, st4).
  let snapshot: {
    pecas: PecaRow[]
    briefs: { id: number; status: string }[]
    auditoria: AuditRow[]
    proximoAuditId: number
  } | null = null
  const capturar = () => ({
    pecas: structuredClone(banco.pecas),
    briefs: structuredClone(banco.briefs),
    auditoria: structuredClone(banco.auditoria),
    proximoAuditId: banco.proximoAuditId,
  })
  const restaurar = (s: NonNullable<typeof snapshot>) => {
    banco.pecas.splice(0, banco.pecas.length, ...s.pecas)
    banco.briefs.splice(0, banco.briefs.length, ...s.briefs)
    banco.auditoria.splice(0, banco.auditoria.length, ...s.auditoria)
    banco.proximoAuditId = s.proximoAuditId
  }

  const pool = {
    async execute(sql: string, params?: readonly unknown[]) {
      const args = (params ?? []) as unknown[]
      if (/^\s*SELECT\b/i.test(sql) && /\bFROM pecas\b/i.test(sql)) {
        const id = Number(args[0])
        const p = banco.pecas.find((x) => x.id === id)
        return [p ? [{ ...p }] : [], []]
      }
      if (/^\s*SELECT\b/i.test(sql) && /\bFROM briefs\b/i.test(sql)) {
        const id = Number(args[0])
        const b = banco.briefs.find((x) => x.id === id)
        return [b ? [{ id: b.id, status: b.status }] : [], []]
      }
      throw new Error(`SQL não suportado no pool fake: ${sql}`)
    },
    async getConnection() {
      return {
        async query(sql: string, values?: readonly unknown[]) {
          const args = (values ?? []) as unknown[]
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
          if (/^UPDATE pecas\b/i.test(s)) {
            // params: [para, id, de] — casamento CONDICIONAL ao estado atual
            // (dentro da transação, escritas próprias já valem).
            const [para, id, de] = [String(args[0]), Number(args[1]), String(args[2])]
            const linha = banco.pecas.find((p) => p.id === id && p.status === de)
            if (linha) linha.status = para
            return [{ affectedRows: linha ? 1 : 0 }, []]
          }
          if (/^UPDATE briefs\b/i.test(s)) {
            const [para, id, de] = [String(args[0]), Number(args[1]), String(args[2])]
            const linha = banco.briefs.find((b) => b.id === id && b.status === de)
            if (linha) linha.status = para
            return [{ affectedRows: linha ? 1 : 0 }, []]
          }
          if (/^\s*SELECT\b/i.test(s) && /\bFROM jobs\b/i.test(s)) {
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
          if (/^INSERT INTO audit_log\b/i.test(s)) {
            if (banco.falharInsertAudit) {
              throw new Error("ER_INTERNAL simulado: INSERT em audit_log falhou")
            }
            // params: [ator, acao, entidade, entidade_id, payload_json]
            const row: AuditRow = {
              id: banco.proximoAuditId++,
              ator: args[0] == null ? null : String(args[0]),
              acao: String(args[1]),
              entidade: String(args[2]),
              entidade_id: Number(args[3]),
              payload: JSON.parse(String(args[4])) as Record<string, unknown>,
              // DEFAULT CURRENT_TIMESTAMP da coluna `em`.
              em: new Date(),
            }
            banco.auditoria.push(row)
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

const bancos = new Map<number, Banco>()
const resolvedor: ResolvedorDeRepositorioFluxo = {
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
          nome: "Maria Dev",
          username: "maria",
          email: "maria@global",
          telefone: null,
          cpf: null,
        },
        projeto: { id: projetoId, nome: `p${String(projetoId)}`, slug: `p${String(projetoId)}`, perfil: "admin" as const },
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

const rotaPeca = "/api/fluxo/peca/transicao"
const rotaBrief = "/api/fluxo/brief/status"

function chamarPeca(body: object, token = tokenAdminA) {
  return request(app.getHttpServer()).post(rotaPeca).set("Authorization", `Bearer ${token}`).send(body)
}
function chamarBrief(body: object, token = tokenAdminA) {
  return request(app.getHttpServer()).post(rotaBrief).set("Authorization", `Bearer ${token}`).send(body)
}

/** Projeto A sempre com peça 1 (brief 7, rev 2) no estado pedido. */
function semearPecaA(status: string, opts: { metadados?: Record<string, unknown> | null; rev?: number } = {}) {
  const banco = novoBanco()
  banco.pecas.push({
    id: 1,
    brief_id: 7,
    rev: opts.rev ?? 2,
    status,
    metadados: opts.metadados ?? null,
  })
  banco.briefs.push({ id: 7, status: "aprovado_geracao" })
  bancos.set(PROJETO_A, banco)
  return banco
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [FluxoController],
    providers: [
      Reflector,
      MaquinaFluxoService,
      FluxoService,
      { provide: FLUXO_REPOSITORIO_RESOLVEDOR, useValue: resolvedor },
      { provide: AUTH_REPOSITORY, useValue: authFake },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  tokenAdminA = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenAdminB = await token(ADMIN_ID, PROJETO_B, "admin")
  tokenOperadorA = await token(OPERADOR_ID, PROJETO_A, "operador")
})

afterAll(async () => {
  await app?.close()
})

beforeEach(() => {
  // PROJETO_B tem banco próprio SEM a peça 1 (teste de tenant).
  bancos.set(PROJETO_A, novoBanco())
  bancos.set(PROJETO_B, novoBanco())
})

// ============================================================================
// POST /fluxo/peca/transicao
// ============================================================================

describe("POST /fluxo/peca/transicao", () => {
  it("transição válida: atualiza pecas.status e grava EXATAMENTE 1 audit_log (ator/entidade/payload/em)", async () => {
    const banco = semearPecaA("em_revisao")
    const res = await chamarPeca({ pecaId: 1, para: "aprovada", motivo: "conteúdo ok" })

    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ pecaId: 1, de: "em_revisao", para: "aprovada", status: "aprovada" })
    expect(banco.pecas[0]?.status).toBe("aprovada")
    expect(banco.auditoria).toHaveLength(1)
    const linha = banco.auditoria[0]!
    expect(linha.ator).toBe("Maria Dev")
    expect(linha.acao).toBe("peca_transicao")
    expect(linha.entidade).toBe("pecas")
    expect(linha.entidade_id).toBe(1)
    expect(linha.payload).toMatchObject({ de: "em_revisao", para: "aprovada", motivo: "conteúdo ok" })
    expect(linha.em).toBeInstanceOf(Date)
    expect(banco.transacoes).toEqual({ commit: 1, rollback: 0 })
  })

  it("custo acumulado no payload e na resposta: real > 0 senão estimado (jobs por brief+rev)", async () => {
    const banco = semearPecaA("em_revisao", { rev: 2 })
    banco.jobs.push(
      { brief_id: 7, rev: 2, custo_real_centavos: 250, custo_estimado_centavos: 900 },
      { brief_id: 7, rev: 2, custo_real_centavos: null, custo_estimado_centavos: 100 },
      // rev/outro brief não entramp na conta:
      { brief_id: 7, rev: 3, custo_real_centavos: 999, custo_estimado_centavos: 0 },
      { brief_id: 8, rev: 2, custo_real_centavos: 999, custo_estimado_centavos: 0 },
    )
    const res = await chamarPeca({ pecaId: 1, para: "aprovada" })
    expect(res.status).toBe(201)
    expect(res.body.custoAcumuladoCentavos).toBe(250)
    expect(banco.auditoria[0]?.payload.custoAcumuladoCentavos).toBe(250)

    // Sem custo real SOMADO, cai no estimado conservador.
    banco.jobs.length = 0
    banco.pecas[0]!.status = "em_revisao"
    banco.jobs.push({ brief_id: 7, rev: 2, custo_real_centavos: null, custo_estimado_centavos: 90 })
    const res2 = await chamarPeca({ pecaId: 1, para: "aprovada" })
    expect(res2.status).toBe(201)
    expect(res2.body.custoAcumuladoCentavos).toBe(90)
  })

  it("transição inválida: 409 com motivo legível e NENHUM write (status e auditoria intactos)", async () => {
    const banco = semearPecaA("fila")
    const res = await chamarPeca({ pecaId: 1, para: "aprovada" })

    expect(res.status).toBe(409)
    expect(typeof res.body.message).toBe("string")
    expect(res.body.message.length).toBeGreaterThan(10)
    expect(res.body.details?.codigo).toBe("transicao_invalida")
    expect(banco.pecas[0]?.status).toBe("fila")
    expect(banco.auditoria).toHaveLength(0)
    // Nenhuma transação chegou a ser aberta (validação precede a escrita).
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("peça publicada é IMUTÁVEL: toda saída (12 destinos) retorna 409 sem nenhum write", async () => {
    const banco = semearPecaA("publicada")
    for (const para of STATUS_PECA) {
      const res = await chamarPeca({ pecaId: 1, para })
      expect(res.status, `publicada → ${para}`).toBe(409)
      expect(res.body.details?.codigo).toBe("transicao_invalida")
    }
    expect(banco.pecas[0]?.status).toBe("publicada")
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("só aprovada agenda; agendada→publicando bloqueada em v1 com motivo 'publicador é t7' sem escrita", async () => {
    const banco = semearPecaA("aprovada")
    const ok = await chamarPeca({ pecaId: 1, para: "agendada" })
    expect(ok.status).toBe(201)
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.auditoria).toHaveLength(1)

    const bloqueada = await chamarPeca({ pecaId: 1, para: "publicando" })
    expect(bloqueada.status).toBe(409)
    expect(bloqueada.body.message).toContain("publicador é t7")
    expect(bloqueada.body.details?.codigo).toBe("barreira_v1")
    expect(banco.pecas[0]?.status).toBe("agendada")
    expect(banco.auditoria).toHaveLength(1) // nenhuma auditoria nova
    expect(banco.transacoes.commit).toBe(1) // só a primeira
  })

  it("regressão (st4): com o método interno do publicador vivo, o kanban segue sem alcançar 'publicando'", async () => {
    // Prova os dois lados da moeda: (a) `FluxoService.transicaoPublicador`
    // — via interna do publicador, sem rota HTTP — percorre a cadeia numa
    // transação com 2 auditorias; (b) a barreira v1 da rota
    // `POST /fluxo/peca/transicao` permanece intacta para peça agendada.
    const banco = semearPecaA("agendada")
    const fluxo = app.get(FluxoService)

    const r = await fluxo.transicaoPublicador({
      projetoId: PROJETO_A,
      pecaId: 1,
      ator: "Alexandre Produtor",
      motivo: "marcar-publicado (UC-04): https://youtu.be/interno",
    })
    expect(r).toMatchObject({ de: "agendada", para: "publicada", status: "publicada" })
    expect(banco.pecas[0]?.status).toBe("publicada")
    const auditsPeca = banco.auditoria.filter((a) => a.entidade === "pecas")
    expect(auditsPeca).toHaveLength(2)
    expect(auditsPeca.map((a) => `${String(a.payload.de)}→${String(a.payload.para)}`)).toEqual([
      "agendada→publicando",
      "publicando→publicada",
    ])

    // Kanban continuo cego para o publicador: nem publicando, nem atalho.
    banco.pecas.push({ id: 2, brief_id: 7, rev: 1, status: "agendada", metadados: null })
    const paraPublicando = await chamarPeca({ pecaId: 2, para: "publicando" })
    expect(paraPublicando.status).toBe(409)
    expect(paraPublicando.body.details?.codigo).toBe("barreira_v1")
    const paraPublicada = await chamarPeca({ pecaId: 2, para: "publicada" })
    expect(paraPublicada.status).toBe(409)
    expect(paraPublicada.body.details?.codigo).toBe("transicao_invalida")
    expect(banco.pecas[1]?.status).toBe("agendada")
    expect(banco.auditoria.filter((a) => a.entidade_id === 2)).toHaveLength(0)
  })

  it("'só agendada publica' e 'só aprovada agenda' valem de qualquer outra origem (409, zero writes)", async () => {
    const banco = semearPecaA("fila")
    const agendaSemAprovacao = await chamarPeca({ pecaId: 1, para: "agendada" })
    expect(agendaSemAprovacao.status).toBe(409)
    const publicaSemAgendamento = await chamarPeca({ pecaId: 1, para: "publicando" })
    expect(publicaSemAgendamento.status).toBe(409)
    // A regra dura da máquina (§10) responde antes da barreira v1 aqui.
    expect(publicaSemAgendamento.body.details?.codigo).toBe("transicao_invalida")
    expect(banco.pecas[0]?.status).toBe("fila")
    expect(banco.auditoria).toHaveLength(0)
  })

  it("TODAS as arestas válidas da matriz §10 (exceto destinos a 'publicando', t7) passam com 1 auditoria cada", async () => {
    const pares: Array<[string, string]> = []
    for (const de of Object.keys(TRANSICOES_PECA) as Array<keyof typeof TRANSICOES_PECA>) {
      for (const para of TRANSICOES_PECA[de]) {
        if (para !== "publicando") pares.push([de, para])
      }
    }
    expect(pares.length).toBeGreaterThanOrEqual(13)

    for (const [de, para] of pares) {
      // Peça já em `publicando`/`falha_publish`/etc. precisa nascer no estado;
      // `→ pronta` exige o espelho do checklist §11 na rev corrente.
      semearPecaA(de, {
        rev: 2,
        metadados: para === "pronta" ? metadadosComChecklistOk(2) : null,
      })
      const res = await chamarPeca({ pecaId: 1, para })
      expect(res.status, `${de} → ${para}`).toBe(201)
      const banco = bancos.get(PROJETO_A)!
      expect(banco.pecas[0]?.status, `${de} → ${para} status`).toBe(para)
      expect(banco.auditoria, `${de} → ${para} auditoria`).toHaveLength(1)
      expect(banco.auditoria[0]?.payload).toMatchObject({ de, para })
      expect(banco.transacoes).toEqual({ commit: 1, rollback: 0 })
    }
  })

  it("gerando→pronta SEM o espelho de checklist §11 é 409 e não escreve (guard via endpoint)", async () => {
    const banco = semearPecaA("gerando", { metadados: null })
    const res = await chamarPeca({ pecaId: 1, para: "pronta" })
    expect(res.status).toBe(409)
    expect(res.body.details?.codigo).toBe("transicao_invalida")
    expect(banco.pecas[0]?.status).toBe("gerando")
    expect(banco.auditoria).toHaveLength(0)
  })

  it("falha no INSERT de auditoria → ROLLBACK integral: status NÃO muda e commit não acontece", async () => {
    const banco = semearPecaA("em_revisao")
    banco.falharInsertAudit = true
    const res = await chamarPeca({ pecaId: 1, para: "aprovada" })
    expect(res.status).toBe(500)
    expect(banco.pecas[0]?.status).toBe("em_revisao")
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 1 })
  })

  it("corrida: UPDATE condicionado sem match (estado mudou após leitura) não grava nada", async () => {
    // Prova direta no repositório (mesma classe usada pelo endpoint): o
    // `de` da escrita não casa com o estado atual → gravado:false.
    const banco = novoBanco()
    banco.pecas.push({ id: 1, brief_id: 7, rev: 1, status: "gerando", metadados: null })
    const repo = new RepositorioFluxoMySql(criarPoolFake(banco))
    const resultado = await repo.aplicarTransicaoPeca({
      pecaId: 1,
      de: "fila", // lido antes, mas outra mão moveu para "gerando"
      para: "gerando",
      ator: "Maria Dev",
      motivo: null,
      briefId: 7,
      rev: 1,
    })
    expect(resultado.gravado).toBe(false)
    expect(banco.pecas[0]?.status).toBe("gerando")
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 1 })
  })

  it("tenancy: peça existe só no projeto A; admin do projeto B recebe 404 sem tocar nenhum banco", async () => {
    const bancoA = semearPecaA("em_revisao")
    const bancoB = bancos.get(PROJETO_B)!
    const res = await chamarPeca({ pecaId: 1, para: "aprovada" }, tokenAdminB)
    expect(res.status).toBe(404)
    expect(bancoA.pecas[0]?.status).toBe("em_revisao")
    expect(bancoA.auditoria).toHaveLength(0)
    expect(bancoB.auditoria).toHaveLength(0)
    expect(bancoB.pecas).toHaveLength(0)
  })

  it("autorização: sem token → 401; operador → 403 (RolesGuard admin) sem escrita", async () => {
    const banco = semearPecaA("em_revisao")
    const semToken = await request(app.getHttpServer()).post(rotaPeca).send({ pecaId: 1, para: "aprovada" })
    expect(semToken.status).toBe(401)
    const operador = await chamarPeca({ pecaId: 1, para: "aprovada" }, tokenOperadorA)
    expect(operador.status).toBe(403)
    expect(banco.pecas[0]?.status).toBe("em_revisao")
    expect(banco.auditoria).toHaveLength(0)
  })

  it("body inválido → 400 antes de qualquer carga de entidade", async () => {
    const banco = semearPecaA("em_revisao")
    expect((await chamarPeca({ para: "aprovada" })).status).toBe(400)
    expect((await chamarPeca({ pecaId: 0, para: "aprovada" })).status).toBe(400)
    expect((await chamarPeca({ pecaId: "abc", para: "aprovada" })).status).toBe(400)
    expect((await chamarPeca({ pecaId: 1 })).status).toBe(400)
    expect((await chamarPeca({ pecaId: 1, para: "  " })).status).toBe(400)
    expect(banco.auditoria).toHaveLength(0)
  })
})

// ============================================================================
// POST /fluxo/brief/status (FR-01.4)
// ============================================================================

describe("POST /fluxo/brief/status", () => {
  it("rascunho→aprovado_geracao: atualiza status e grava 1 audit_log (acao brief_status, entidade briefs)", async () => {
    const banco = novoBanco()
    banco.briefs.push({ id: 7, status: "rascunho" })
    bancos.set(PROJETO_A, banco)

    const res = await chamarBrief({ briefId: 7, para: "aprovado_geracao" })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ briefId: 7, de: "rascunho", para: "aprovado_geracao" })
    expect(banco.briefs[0]?.status).toBe("aprovado_geracao")
    expect(banco.auditoria).toHaveLength(1)
    const linha = banco.auditoria[0]!
    expect(linha.acao).toBe("brief_status")
    expect(linha.entidade).toBe("briefs")
    expect(linha.entidade_id).toBe(7)
    expect(linha.ator).toBe("Maria Dev")
    expect(linha.payload).toMatchObject({ de: "rascunho", para: "aprovado_geracao" })
    expect(linha.em).toBeInstanceOf(Date)
  })

  it("cadeia completa FR-01.4 aceita passo a passo, 1 auditoria por passo", async () => {
    const banco = novoBanco()
    banco.briefs.push({ id: 7, status: "rascunho" })
    bancos.set(PROJETO_A, banco)
    const passos = ["aprovado_geracao", "em_producao", "concluido"] as const
    for (let i = 0; i < passos.length; i++) {
      const para = passos[i]!
      const res = await chamarBrief({ briefId: 7, para })
      expect(res.status, `→ ${para}`).toBe(201)
      expect(banco.auditoria).toHaveLength(i + 1)
    }
    expect(banco.briefs[0]?.status).toBe("concluido")
  })

  it("pular etapa e saída de terminal são 409 sem nenhum write", async () => {
    const banco = novoBanco()
    banco.briefs.push({ id: 7, status: "rascunho" })
    bancos.set(PROJETO_A, banco)
    const pulo = await chamarBrief({ briefId: 7, para: "em_producao" })
    expect(pulo.status).toBe(409)
    expect(pulo.body.details?.codigo).toBe("transicao_invalida")
    expect(banco.briefs[0]?.status).toBe("rascunho")

    banco.briefs[0]!.status = "concluido"
    const terminal = await chamarBrief({ briefId: 7, para: "cancelado" })
    expect(terminal.status).toBe(409)
    expect(banco.briefs[0]?.status).toBe("concluido")
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("brief inexistente → 404; operador → 403; sem token → 401", async () => {
    const banco = novoBanco()
    bancos.set(PROJETO_A, banco)
    expect((await chamarBrief({ briefId: 77, para: "aprovado_geracao" })).status).toBe(404)
    banco.briefs.push({ id: 7, status: "rascunho" })
    expect((await chamarBrief({ briefId: 7, para: "aprovado_geracao" }, tokenOperadorA)).status).toBe(403)
    const semToken = await request(app.getHttpServer())
      .post(rotaBrief)
      .send({ briefId: 7, para: "aprovado_geracao" })
    expect(semToken.status).toBe(401)
    expect(banco.briefs[0]?.status).toBe("rascunho")
    expect(banco.auditoria).toHaveLength(0)
  })
})
