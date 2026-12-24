// @vitest-environment node
/**
 * Regressão FR-01.4 — caminho REAL `CRUD genérico (create) → FluxoRepositorio
 * (obterBrief) → transicionarBrief('aprovado_geracao')`.
 *
 * Lacuna fechada: o aceite `aceite-fui3-solicitacao-e2e.spec.ts` semeava o
 * brief em MEMÓRIA (`semearBrief`), já com `status: "rascunho"`. Por isso o
 * bug real — o INSERT do CRUD genérico gravando `briefs.status` NULL/vazio
 * quando o body do FORM não traz `status` — nunca passava por aqui: a tela
 * de Solicitacao quebrava em produção com
 *   'A API recusou o disparo: estado atual "" nao existe na cadeia do brief (FR-01.4)'
 * e a suíte continuava verde.
 *
 * O que esta spec faz de diferente: o brief NÃO é semeado pronto. Ele é
 * criado pela MESMA camada de create do `CrudService` (Zod + extensão de
 * escopo `MarketingglobalEscopo`, sem `status` no corpo, como o FORM envia) e
 * a linha resultante vai para o MESMO armazenamento que o fluxo lê. Em
 * produção o CRUD usa drizzle (`ProjetoDb`) e o fluxo usa um pool mysql2 —
 * dois drivers sobre o mesmo banco MySQL; no fake, isso é espelhado por um
 * único `banco` compartilhado: o `insert` do `CrudService` materializa a
 * linha em `banco.briefs` e o `RepositorioFluxoMySql` REAL (pool fake com
 * semântica de transação) lê dessa mesma lista.
 *
 * Cobertura (critérios de aceite da subtarefa 2):
 *  1. criação sem `status` → `rascunho`; `obterBrief` (repositório real) lê
 *     `rascunho`; `transicionarBrief('aprovado_geracao')` via
 *     `POST /fluxo/brief/status` conclui com 201, atualiza a linha e grava
 *     exatamente 1 `audit_log` — o caminho que a tela de Solicitacao usa;
 *  2. estado inválido (`""` e `NULL` legado) → 409 com
 *     `codigo: "transicao_invalida"` e motivo legível citando FR-01.4, sem
 *     nenhum write nem auditoria;
 *  3. nenhuma aresta nova na máquina de estados: pular `rascunho →
 *     em_producao` continua 409 (a matriz `TRANSICOES_BRIEF` não muda).
 *
 * `RepositorioFluxoMySql`, `MaquinaFluxoService`, `FluxoService` e o
 * controller HTTP são os REAIS — nenhum provider, banco ou serviço externo.
 */
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import type { ConfigService } from "@nestjs/config"
import type { Pool as MySqlPool } from "mysql2/promise"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { coletarTabelas } from "@biblioteca-global/schema-tools"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { ProjetoResumo } from "@biblioteca-global/shared"

import { configureApp } from "../../../bootstrap"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import * as schemaMarketingglobal from "../../../../../../projects/marketingglobal/schema"
import { CrudService } from "../../crud/crud.service"
import {
  MarketingglobalEscopo,
  SLUG_MARKETINGGLOBAL,
} from "../../crud/escopo/marketingglobal.escopo"
import type { ProjectDbFactory, ProjetoDb } from "../../crud/project-db.factory"
import type { SchemaRegistry } from "../../crud/schema-registry"
import { RealtimeService } from "../../realtime/realtime.service"
import { FluxoController } from "../fluxo.controller"
import { FluxoService } from "../fluxo.service"
import {
  FLUXO_REPOSITORIO_RESOLVEDOR,
  RepositorioFluxoMySql,
  type ResolvedorDeRepositorioFluxo,
} from "../fluxo.repositorio"
import { MaquinaFluxoService } from "../maquina-fluxo.service"

const extensao = new MarketingglobalEscopo()
const tabelas = coletarTabelas(
  schemaMarketingglobal as unknown as Record<string, unknown>,
)

// ============================================================================
// Banco fake COMPARTILHADO — o CRUD escreve, o fluxo lê (mesma "tabela")
// ============================================================================

interface BriefRow {
  id: number
  status: string | null
  [coluna: string]: unknown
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
  briefs: BriefRow[]
  auditoria: AuditRow[]
  proximoBriefId: number
  proximoAuditId: number
  transacoes: { commit: number; rollback: number }
}

function novoBanco(): Banco {
  return {
    briefs: [],
    auditoria: [],
    proximoBriefId: 400,
    proximoAuditId: 1,
    transacoes: { commit: 0, rollback: 0 },
  }
}

/**
 * Pool mysql2 fake (mesma família do `fluxo-transicao.spec.ts`): SELECT de
 * briefs e transação BEGIN/UPDATE condicionado/INSERT audit_log/COMMIT com
 * rollback por snapshot. É o pool que o `RepositorioFluxoMySql` REAL usa.
 */
function criarPoolFake(banco: Banco): MySqlPool {
  let snapshot: { briefs: BriefRow[]; auditoria: AuditRow[] } | null = null
  const capturar = () => ({
    briefs: structuredClone(banco.briefs),
    auditoria: structuredClone(banco.auditoria),
  })
  const restaurar = (s: NonNullable<typeof snapshot>) => {
    banco.briefs.splice(0, banco.briefs.length, ...s.briefs)
    banco.auditoria.splice(0, banco.auditoria.length, ...s.auditoria)
  }

  const pool = {
    async execute(sql: string, params?: readonly unknown[]) {
      const args = (params ?? []) as unknown[]
      if (/^\s*SELECT\b/i.test(sql) && /\bFROM briefs\b/i.test(sql)) {
        const id = Number(args[0])
        const linha = banco.briefs.find((b) => b.id === id)
        return [linha ? [{ id: linha.id, status: linha.status }] : [], []]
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
          if (/^UPDATE briefs\b/i.test(s)) {
            const [para, id, de] = [String(args[0]), Number(args[1]), String(args[2])]
            const linha = banco.briefs.find((b) => b.id === id && b.status === de)
            if (linha) linha.status = para
            return [{ affectedRows: linha ? 1 : 0 }, []]
          }
          if (/^INSERT INTO audit_log\b/i.test(s)) {
            const row: AuditRow = {
              id: banco.proximoAuditId++,
              ator: args[0] == null ? null : String(args[0]),
              acao: String(args[1]),
              entidade: String(args[2]),
              entidade_id: Number(args[3]),
              payload: JSON.parse(String(args[4])) as Record<string, unknown>,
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

/**
 * `ProjetoDb` (superfície drizzle usada pelo `CrudService`) apontando para o
 * MESMO `banco` do pool: `insert(briefs).values(...)` materializa a linha em
 * `banco.briefs` (é o INSERT real do CRUD genérico, com o `status` que veio
 * do corpo validado/extensão) e `select()...` relê de lá.
 */
function criarProjetoDbFake(banco: Banco): ProjetoDb {
  const nomeTabela = (tabela: MySqlTable) =>
    Object.keys(tabelas).find(
      (k) => (tabelas as Record<string, unknown>)[k] === tabela,
    ) ?? "?"

  const linhasDe = (nome: string): Array<Record<string, unknown>> => {
    if (nome === "briefs") return banco.briefs
    // Tabelas auxiliares (pivôs/FKs) não participam do cenário.
    return [{ id: 1 }]
  }

  const cadeia = (linhas: Array<Record<string, unknown>>) => {
    const thenable = {
      then: (
        onOk?: (v: Array<Record<string, unknown>>) => unknown,
        onErr?: (e: unknown) => unknown,
      ) => Promise.resolve(linhas).then(onOk, onErr),
    }
    return {
      ...thenable,
      limit: () => ({
        ...thenable,
        offset: async () => linhas,
      }),
      offset: async () => linhas,
      orderBy: () => ({ limit: () => ({ offset: async () => linhas }) }),
    }
  }

  const db = {
    select: () => ({
      from: (tabela: MySqlTable) => ({
        where: () => cadeia(linhasDe(nomeTabela(tabela))),
      }),
    }),
    insert: (tabela: MySqlTable) => ({
      values: async (valores: Record<string, unknown>) => {
        const nome = nomeTabela(tabela)
        if (nome !== "briefs") {
          throw new Error(`INSERT não suportado no fake: ${nome}`)
        }
        const id = ++banco.proximoBriefId
        // Espelha a coluna real: chave ausente no INSERT vira NULL (é o que
        // o MySQL fazia antes do fix da seq 1).
        banco.briefs.push({
          id,
          status: null,
          ...valores,
        } as BriefRow)
        return [{ insertId: id }]
      },
    }),
    update: (tabela: MySqlTable) => ({
      set: () => {
        void tabela
        return { where: async () => [{ affectedRows: 1 }] }
      },
    }),
    delete: (tabela: MySqlTable) => ({
      where: async () => {
        void tabela
        return [{ affectedRows: 1 }]
      },
    }),
  }

  return db as unknown as ProjetoDb
}

// ============================================================================
// Harnesses: CrudService real + FluxoService HTTP real sobre o mesmo banco
// ============================================================================

const PROJETO_ID = 8709
const ADMIN_ID = 1
const SECRET = "se…e-spec-regressao-fr014"
const rotaBrief = "/api/fluxo/brief/status"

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
    if (usuarioId !== ADMIN_ID) return undefined
    return {
      usuario: {
        id: ADMIN_ID,
        nome: "Alexandre ADMIN",
        username: "alexandre",
        email: "alexandre@global",
        telefone: null,
        cpf: null,
      },
      projeto: {
        id: projetoId,
        nome: "Marketing Global",
        slug: SLUG_MARKETINGGLOBAL,
        perfil: "admin" as const,
      },
    }
  },
}

function projetoMg(): ProjetoResumo {
  return {
    id: PROJETO_ID,
    nome: "Marketing Global",
    slug: SLUG_MARKETINGGLOBAL,
    perfil: "admin",
  }
}

function crudService(banco: Banco): CrudService {
  const db = criarProjetoDbFake(banco)
  const registry: SchemaRegistry = {
    tabelasDoProjeto: (slug: string) =>
      slug === SLUG_MARKETINGGLOBAL ? (tabelas as never) : undefined,
    projetosCarregados: () => [SLUG_MARKETINGGLOBAL],
  }
  const factory = { obter: async () => db } as unknown as ProjectDbFactory
  const configService = { get: () => undefined } as unknown as ConfigService
  return new CrudService(
    registry,
    factory,
    configService,
    new RealtimeService(),
    [extensao],
  )
}

let app: INestApplication
let tokenAdmin = ""

function chamarBrief(para: string, briefId: number) {
  return request(app.getHttpServer())
    .post(rotaBrief)
    .set("Authorization", `Bearer ${tokenAdmin}`)
    .send({ briefId, para })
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

  tokenAdmin = await app.get(JwtService).signAsync({
    sub: ADMIN_ID,
    projetoId: PROJETO_ID,
    perfil: "admin",
  })
})

afterAll(async () => {
  await app?.close()
})

let banco: Banco

beforeEach(() => {
  banco = novoBanco()
  bancos.set(PROJETO_ID, banco)
})

// ============================================================================
// 1) Caminho real: create do CRUD sem `status` → fluxo aprova
// ============================================================================

describe("caminho REAL criarBrief(CRUD) → obterBrief(FluxoRepositorio) → aprovado_geracao (FR-01.4)", () => {
  it("create sem status grava 'rascunho' e a transição rascunho→aprovado_geracao passa (201 + audit)", async () => {
    const crud = crudService(banco)

    // PASSO 1 — FORM da tela de Solicitacao: POST CRUD /briefs SEM `status`.
    const criado = await crud.criar(projetoMg(), "briefs", {
      titulo: "A portaria que nunca dorme",
      tema: "atendente virtual para condomínios",
      objetivo: "atrair",
      formato: "arte",
    })
    expect(criado).toHaveProperty("status", "rascunho")
    const briefId = Number(criado.id)
    expect(Number.isSafeInteger(briefId)).toBe(true)

    // A linha materializada é a mesma que o pool do fluxo lê (o INSERT do
    // CRUD genérico não pode gravar NULL/'' em briefs.status).
    expect(banco.briefs).toHaveLength(1)
    expect(banco.briefs[0]).toMatchObject({ id: briefId, status: "rascunho" })

    // PASSO 2 — leitura pelo RepositorioFluxoMySql REAL (pool fake).
    const repoFluxo = new RepositorioFluxoMySql(criarPoolFake(banco))
    const lido = await repoFluxo.obterBrief(briefId)
    expect(lido).toEqual({ id: briefId, status: "rascunho" })

    // PASSO 3 — transição pela rota que a tela usa (máquina real).
    const res = await chamarBrief("aprovado_geracao", briefId)
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      briefId,
      de: "rascunho",
      para: "aprovado_geracao",
      status: "aprovado_geracao",
    })
    expect(banco.briefs[0]?.status).toBe("aprovado_geracao")
    expect(banco.auditoria).toHaveLength(1)
    expect(banco.auditoria[0]).toMatchObject({
      acao: "brief_status",
      entidade: "briefs",
      entidade_id: briefId,
      ator: "Alexandre ADMIN",
      payload: { de: "rascunho", para: "aprovado_geracao" },
    })
    expect(banco.transacoes).toEqual({ commit: 1, rollback: 0 })
  })

  it("a cadeia continua fechada: do brief criado pelo CRUD, rascunho→em_producao é 409 (nenhuma aresta nova)", async () => {
    const crud = crudService(banco)
    const criado = await crud.criar(projetoMg(), "briefs", {
      titulo: "Sem atalho",
      tema: "cadeia",
      objetivo: "educar",
      formato: "short",
    })
    const briefId = Number(criado.id)

    const pulo = await chamarBrief("em_producao", briefId)
    expect(pulo.status).toBe(409)
    expect(pulo.body.details?.codigo).toBe("transicao_invalida")
    expect(String(pulo.body.message)).toContain("FR-01.4")
    expect(banco.briefs[0]?.status).toBe("rascunho")
    expect(banco.auditoria).toHaveLength(0)
  })
})

// ============================================================================
// 2) Lado negativo: estado inválido ('' / NULL legado) → 409 FR-01.4
// ============================================================================

describe("brief com estado inválido ('' / NULL legado) é recusado com 409 transicao_invalida", () => {
  it("status '' (vazio) → 409, motivo cita FR-01.4 e o estado vazio, sem write", async () => {
    banco.briefs.push({ id: 501, status: "" })

    const res = await chamarBrief("aprovado_geracao", 501)

    expect(res.status).toBe(409)
    expect(res.body.codigo).toBe("transicao_invalida")
    expect(res.body.details).toMatchObject({
      codigo: "transicao_invalida",
      de: "",
      para: "aprovado_geracao",
    })
    expect(res.body.message).toContain('estado atual "" não existe na cadeia do brief (FR-01.4)')
    expect(banco.briefs[0]?.status).toBe("")
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })

  it("status NULL legado (linha anterior ao fix) → 409 com o mesmo motivo FR-01.4", async () => {
    banco.briefs.push({ id: 502, status: null })

    const res = await chamarBrief("aprovado_geracao", 502)

    expect(res.status).toBe(409)
    expect(res.body.codigo).toBe("transicao_invalida")
    // `obterBrief` normaliza NULL → ""; a máquina recusa com motivo legível.
    expect(res.body.message).toContain('estado atual "" não existe na cadeia do brief (FR-01.4)')
    expect(banco.auditoria).toHaveLength(0)
    expect(banco.transacoes).toEqual({ commit: 0, rollback: 0 })
  })
})
