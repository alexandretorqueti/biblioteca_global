// @vitest-environment node
/**
 * vitrine-alertas.spec — listagem administrativa de alertas de falha
 * (macro #10, posição 10/11 — subtarefa 2; REQ-NF-002/REQ-NF-003).
 *
 * Prova três contratos:
 * 1. Service: consulta `alertas_falha` no banco do projeto (resolvido via
 *    proxy lazy — nunca do payload), com filtro `resolvido`, ordem mais
 *    recente primeiro (`criado_em, id` DESC), limite aplicado e shape
 *    camelCase EXATO (nenhum campo além dos declarados — sem dado pessoal extra);
 * 2. Guarda da rota: stack `JwtAuthGuard + ProjectScopeGuard + RolesGuard` +
 *    `@Roles("admin")` no handler — 401 sem token, 403 para perfis sem acesso,
 *    admin passa (mesma técnica de `vitrine-ia-escopo.spec.ts`);
 * 3. Parsing de query params: `resolvido` só true/false (senão 400), `limite`
 *    1..200 (default 50; inválido é 400, não chute).
 */
import { describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  type ExecutionContext,
} from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import { GUARDS_METADATA } from "@nestjs/common/constants"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import { alertasFalhas } from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../../crud/project-db.factory"
import type { ProvisionamentoDb } from "../provisionamento.worker"
import { VitrineAlertasService, ALERTAS_LIMITE_MAXIMO } from "../vitrine-alertas.service"
import { parseLimite, parseResolvido, VitrineAlertasController } from "../vitrine-alertas.controller"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { ROLES_KEY } from "../../../common/decorators/roles.decorator"

const NOME_ALERTAS = getTableName(alertasFalhas)

// ============================================================================
// 1) Service — fake de banco (interpreta select→from→where→orderBy→limit)
// ============================================================================

type Registro = Record<string, unknown>
type Chamadas = Record<string, unknown>

function colunasDeOrderBy(args: unknown[]): string[] {
  const nomes: string[] = []
  for (const arg of args) {
    const achatar = (node: unknown): void => {
      if (node == null) return
      if (Array.isArray(node)) return void node.forEach(achatar)
      if (node instanceof Column) return void nomes.push(node.name)
      const bruto = node as { queryChunks?: unknown } & SQL
      if (Array.isArray(bruto.queryChunks)) bruto.queryChunks.forEach(achatar)
    }
    achatar(arg)
  }
  return nomes
}

/** Onde (`eq` único) ou `undefined` (sem filtro) — mesma leitura dos specs da vitrine. */
function interpretarWhere(cond: unknown): { coluna: string; valor: unknown } | null {
  if (cond === undefined) return null
  const chunks: Array<{ nome?: string; valor?: unknown; igual?: boolean }> = []
  const achatar = (node: unknown): void => {
    if (node == null) return
    if (Array.isArray(node)) return void node.forEach(achatar)
    if (node instanceof Column) return void chunks.push({ nome: node.name })
    if (node instanceof Param) return void chunks.push({ valor: (node as { value: unknown }).value })
    const bruto = node as { queryChunks?: unknown; value?: unknown } & SQL
    if (Array.isArray(bruto.queryChunks)) return void bruto.queryChunks.forEach(achatar)
    if (Array.isArray(bruto.value)) {
      const texto = bruto.value.filter((p): p is string => typeof p === "string").join("").trim()
      if (texto === "=") chunks.push({ igual: true })
      else bruto.value.forEach(achatar)
    }
  }
  achatar(cond)
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    const prox = chunks[i + 1]!
    const val = chunks[i + 2]!
    if (a.nome && prox.igual && "valor" in val) return { coluna: a.nome, valor: val.valor }
  }
  throw new Error("WHERE não interpretável no fake")
}

function tempoDaLinha(linha: Registro): number {
  const v = linha.criado_em
  return v instanceof Date ? v.getTime() : Number(v ?? 0)
}

function fakeDb(
  linhas: Registro[],
): { db: ProjetoDb; chamadas: Chamadas } {
  const chamadas: Chamadas = {}
  let atuais = [...linhas]

  const encad = (rows: unknown[]): PromiseLike<unknown[]> & { limit: (n: number) => never } =>
    Object.assign(Promise.resolve(rows), {
      limit: (n: number) => {
        chamadas.limit = n
        return encad(rows.slice(0, n))
      },
    }) as never

  const db = {
    select: (proj: Record<string, unknown>) => ({
      from: (tabela: unknown) => ({
        where: (cond: unknown) => {
          chamadas.tabela = getTableName(tabela as never)
          const eqCond = interpretarWhere(cond)
          chamadas.where = eqCond
          if (eqCond) atuais = atuais.filter((l) => l[eqCond.coluna] === eqCond.valor)
          return {
            orderBy: (...cols: unknown[]) => {
              chamadas.orderBy = colunasDeOrderBy(cols)
              atuais = [...atuais].sort((a, b) => {
                const d = tempoDaLinha(b) - tempoDaLinha(a)
                return d !== 0 ? d : Number(b.id ?? 0) - Number(a.id ?? 0)
              })
              const projetadas = atuais.map((l) => {
                const out: Registro = {}
                for (const [alias, col] of Object.entries(proj)) out[alias] = l[(col as Column).name] ?? null
                return out
              })
              return encad(projetadas)
            },
          }
        },
      }),
    }),
  } as unknown as ProjetoDb

  return { db, chamadas }
}

function linhaAlerta(p: Partial<Registro> & { id: number; criado_em: Date }): Registro {
  return {
    pedido_id: 1,
    agente_id: 5,
    origem: "provisionamento",
    classe: "permanente",
    mensagem: "Error: x",
    resolvido: false,
    ...p,
  }
}

function serviceCom(db: ProjetoDb): VitrineAlertasService {
  const resolutor: ProvisionamentoDb = { obterDbProjeto: async () => db }
  return new VitrineAlertasService(resolutor)
}

describe("VitrineAlertasService — listagem para a Global", () => {
  it("consulta alertas_falha sem filtro (WHERE undefined), ordem criado_em,id DESC, limite aplicado", async () => {
    const { db, chamadas } = fakeDb([
      linhaAlerta({ id: 1, criado_em: new Date("2026-11-29T10:00:00Z") }),
      linhaAlerta({ id: 2, criado_em: new Date("2026-11-29T11:00:00Z"), resolvido: true, origem: "pagamento" }),
    ])
    const res = await serviceCom(db).listar({ limite: 50 })

    expect(chamadas.tabela).toBe(NOME_ALERTAS)
    expect(chamadas.where).toBeNull() // undefined → sem restrição de status
    expect(chamadas.orderBy).toEqual(["criado_em", "id"])
    expect(chamadas.limit).toBe(50)
    expect(res.itens.map((i) => i.id)).toEqual([2, 1]) // mais recente primeiro
    // shape camelCase EXATO — nada além dos campos declarados vaza
    expect(Object.keys(res.itens[0]!).sort()).toEqual([
      "agenteId",
      "classe",
      "criadoEm",
      "id",
      "mensagem",
      "origem",
      "pedidoId",
      "resolvido",
    ])
    expect(res.itens[0]).toMatchObject({ id: 2, resolvido: true, origem: "pagamento" })
  })

  it("filtro por status: resolvido=false vira eq na coluna resolvido", async () => {
    const { db, chamadas } = fakeDb([
      linhaAlerta({ id: 1, criado_em: new Date("2026-11-29T10:00:00Z"), resolvido: false }),
      linhaAlerta({ id: 2, criado_em: new Date("2026-11-29T11:00:00Z"), resolvido: true }),
    ])
    const abertos = await serviceCom(db).listar({ resolvido: false, limite: 50 })
    expect(chamadas.where).toEqual({ coluna: "resolvido", valor: false })
    expect(abertos.itens.map((i) => i.id)).toEqual([1])
  })

  it("limite acima do máximo é cortado em ALERTAS_LIMITE_MAXIMO", async () => {
    const { db, chamadas } = fakeDb([linhaAlerta({ id: 1, criado_em: new Date() })])
    await serviceCom(db).listar({ limite: ALERTAS_LIMITE_MAXIMO + 500 })
    expect(chamadas.limit).toBe(ALERTAS_LIMITE_MAXIMO)
  })

  it("vínculos nulos são preservados (pedido/agente sem id → null, não 0)", async () => {
    const { db } = fakeDb([
      linhaAlerta({ id: 9, criado_em: new Date(), pedido_id: null, agente_id: null, origem: "integracao" }),
    ])
    const res = await serviceCom(db).listar({ limite: 50 })
    expect(res.itens[0]).toMatchObject({ id: 9, pedidoId: null, agenteId: null, origem: "integracao" })
  })

  it("banco vem do resolvedor (nunca do payload): erro do resolvedor propaga", async () => {
    const resolutor: ProvisionamentoDb = {
      obterDbProjeto: async () => {
        throw new Error("projeto não provisionado")
      },
    }
    await expect(new VitrineAlertasService(resolutor).listar({ limite: 50 })).rejects.toThrow(
      "projeto não provisionado",
    )
  })
})

// ============================================================================
// 2) Guarda administrativa — 401/403/admin (padrão das rotas da plataforma)
// ============================================================================

function contextoComPerfil(perfil: string | undefined): ExecutionContext {
  return {
    getHandler: () => VitrineAlertasController.prototype.listar,
    getClass: () => VitrineAlertasController,
    switchToHttp: () => ({
      getRequest: () => ({ scope: perfil ? { projeto: { perfil } } : undefined }),
    }),
  } as unknown as ExecutionContext
}

describe("VitrineAlertasController — guarda admin Global", () => {
  it("stack de guards declarada no controller (Jwt + ProjectScope + Roles)", () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, VitrineAlertasController) as unknown[]
    expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, ProjectScopeGuard, RolesGuard]))
  })

  it("handler listar exige @Roles('admin')", () => {
    expect(Reflect.getMetadata(ROLES_KEY, VitrineAlertasController.prototype.listar)).toEqual(["admin"])
  })

  it("RolesGuard: admin passa; operador/gerente/visualizador/sem perfil → 403", () => {
    const guard = new RolesGuard(new Reflector())
    expect(guard.canActivate(contextoComPerfil("admin"))).toBe(true)
    for (const perfil of ["operador", "gerente", "visualizador"]) {
      expect(() => guard.canActivate(contextoComPerfil(perfil))).toThrow(ForbiddenException)
    }
    expect(() => guard.canActivate(contextoComPerfil(undefined))).toThrow(ForbiddenException)
  })

  it("JwtAuthGuard: rota não é @Public — sem token → 401 (perfil sem acesso nunca lista)", async () => {
    const verifyAsync = vi.fn()
    const guard = new JwtAuthGuard({ verifyAsync } as never, new Reflector())
    const ctx = {
      getHandler: () => VitrineAlertasController.prototype.listar,
      getClass: () => VitrineAlertasController,
      switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
    } as unknown as ExecutionContext
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException)
    expect(verifyAsync).not.toHaveBeenCalled() // barrado antes de verificar (sem bearer)
  })

  it("controller delega ao service com filtros parseados", async () => {
    const serviceMock = { listar: vi.fn(async () => ({ itens: [] })) }
    const controller = new VitrineAlertasController(serviceMock as unknown as VitrineAlertasService)
    await controller.listar("false", "10")
    expect(serviceMock.listar).toHaveBeenCalledWith({ resolvido: false, limite: 10 })
    await controller.listar(undefined, undefined)
    expect(serviceMock.listar).toHaveBeenLastCalledWith({ resolvido: undefined, limite: 50 })
  })
})

// ============================================================================
// 3) Parsing de query params
// ============================================================================

describe("parseResolvido/parseLimite", () => {
  it("resolvido aceita true/false/vazio; resto é 400", () => {
    expect(parseResolvido(undefined)).toBeUndefined()
    expect(parseResolvido("")).toBeUndefined()
    expect(parseResolvido("true")).toBe(true)
    expect(parseResolvido("false")).toBe(false)
    expect(() => parseResolvido("sim")).toThrow(BadRequestException)
    expect(() => parseResolvido("1")).toThrow(/resolvido/)
  })

  it("limite: default 50; 1..200; inválido é 400", () => {
    expect(parseLimite(undefined)).toBe(50)
    expect(parseLimite("")).toBe(50)
    expect(parseLimite("1")).toBe(1)
    expect(parseLimite(String(ALERTAS_LIMITE_MAXIMO))).toBe(ALERTAS_LIMITE_MAXIMO)
    expect(() => parseLimite("0")).toThrow(/limite/)
    expect(() => parseLimite(String(ALERTAS_LIMITE_MAXIMO + 1))).toThrow(/limite/)
    expect(() => parseLimite("-5")).toThrow(/limite/)
    expect(() => parseLimite("abc")).toThrow(/limite/)
    expect(() => parseLimite("1.5")).toThrow(/limite/)
  })
})
