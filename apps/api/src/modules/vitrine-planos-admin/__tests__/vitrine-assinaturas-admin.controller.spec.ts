// @vitest-environment node
/**
 * Spec de autorização do cancelamento de assinatura pelo painel (tarefa
 * 1268/S7 — R6): o `VitrineAssinaturasAdminController` EXIGE a trilogia
 * idêntica ao CRUD de planos admin (pricing-ssot R3): `JwtAuthGuard` →
 * `ProjectScopeGuard` → `RolesGuard` com `@Roles("admin")` — nenhuma rota é
 * pública. Verifica metadados (a ordem importa: Jwt popula `authClaims`;
 * ProjectScope popula `req.scope`; Roles lê `req.scope.projeto.perfil`) e o
 * comportamento do RolesGuard sobre eles, mais o roteamento POST
 * `/api/vitrine/assinaturas/:pedidoId/cancelar` delegado ao service. A S8
 * (R7) estende a MESMA classe com lista, lançamento manual e comprovantes —
 * os guards de classe cobrem todas as rotas novas (verificado abaixo rota a
 * rota, com as estáticas registradas antes da parametrizada).
 */
import { describe, expect, it, vi } from "vitest"
import { ForbiddenException, RequestMethod, type ExecutionContext } from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants"
import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { IS_PUBLIC_KEY } from "../../../common/decorators/public.decorator"
import { VitrineAssinaturasAdminController } from "../vitrine-assinaturas-admin.controller"

const contexto = (controller: object, handler: object, perfil: string | null) =>
  ({
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({
      getRequest: () => ({
        scope: perfil === null ? null : { projeto: { perfil } },
        authClaims: perfil === null ? undefined : { projetoId: 640 },
      }),
    }),
  }) as unknown as ExecutionContext

describe("VitrineAssinaturasAdminController — guards admin (R6)", () => {
  const proto = VitrineAssinaturasAdminController.prototype as unknown as Record<
    string,
    () => void
  >

  it("classe aplica JwtAuthGuard → ProjectScopeGuard → RolesGuard (ordem do aceite)", () => {
    expect(Reflect.getMetadata("__guards__", VitrineAssinaturasAdminController)).toEqual([
      JwtAuthGuard,
      ProjectScopeGuard,
      RolesGuard,
    ])
  })

  it("classe exige @Roles('admin') e nenhuma rota é pública", () => {
    expect(Reflect.getMetadata(ROLES_KEY, VitrineAssinaturasAdminController)).toEqual(["admin"])
    for (const handler of Object.values(proto)) {
      if (typeof handler !== "function") continue
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined()
    }
  })

  it("RolesGuard bloqueia não-admin (403) e libera admin", () => {
    const guard = new RolesGuard(new Reflector())
    const handler = proto.cancelar!
    for (const perfil of ["operador", "leitor", "visualizador"] as const) {
      expect(() => guard.canActivate(contexto(VitrineAssinaturasAdminController, handler, perfil)), perfil)
        .toThrow(ForbiddenException)
    }
    expect(() =>
      guard.canActivate(contexto(VitrineAssinaturasAdminController, handler, null)),
    ).toThrow("Perfil insuficiente para esta operação")
    expect(guard.canActivate(contexto(VitrineAssinaturasAdminController, handler, "admin"))).toBe(
      true,
    )
  })

  it("POST /vitrine/assinaturas/:pedidoId/cancelar delega o pedidoId ao service", async () => {
    expect(Reflect.getMetadata(PATH_METADATA, VitrineAssinaturasAdminController)).toBe(
      "vitrine/assinaturas",
    )
    const cancelar = proto.cancelar!
    expect(Reflect.getMetadata(METHOD_METADATA, cancelar)).toBe(RequestMethod.POST)
    expect(Reflect.getMetadata(PATH_METADATA, cancelar)).toBe(":pedidoId/cancelar")

    const chamado = vi.fn(async () => ({
      statusAssinatura: "cancelada" as const,
      assinaturaCanceladaEm: "2026-12-11T12:00:00.000Z",
      mensagem: "ok",
    }))
    const controller = new VitrineAssinaturasAdminController({
      cancelarAssinaturaPorPedidoId: chamado,
    } as never, {
      listarAssinaturas: async () => ({}),
    } as never)
    await controller.cancelar("400")
    expect(chamado).toHaveBeenCalledWith("400")
  })

  // ── S8 (R7): superfície da tela de assinaturas ─────────────────────────

  it("rotas novas declaram os caminhos corretos e as estáticas vêm ANTES da parametrizada", () => {
    const listar = proto.listar!
    const lancar = proto.lancar!
    const enviar = proto.enviarComprovante!
    const obter = proto.obterComprovante!
    const cancelar = proto.cancelar!
    expect([Reflect.getMetadata(METHOD_METADATA, listar), Reflect.getMetadata(PATH_METADATA, listar)]).toEqual([
      RequestMethod.GET,
      "/",
    ])
    expect([Reflect.getMetadata(METHOD_METADATA, lancar), Reflect.getMetadata(PATH_METADATA, lancar)]).toEqual([
      RequestMethod.POST,
      "lancar-pagamento",
    ])
    expect([Reflect.getMetadata(METHOD_METADATA, enviar), Reflect.getMetadata(PATH_METADATA, enviar)]).toEqual([
      RequestMethod.POST,
      "comprovantes",
    ])
    expect([Reflect.getMetadata(METHOD_METADATA, obter), Reflect.getMetadata(PATH_METADATA, obter)]).toEqual([
      RequestMethod.GET,
      "comprovantes/:assetId",
    ])
    // Ordem de registro (Express casa na ordem): estáticas antes de `:pedidoId/cancelar`.
    const ordem = [listar, lancar, enviar, obter, cancelar].map(
      (h) => Reflect.getMetadata(PATH_METADATA, h) as string,
    )
    expect(ordem.indexOf("lancar-pagamento")).toBeLessThan(ordem.indexOf(":pedidoId/cancelar"))
    expect(ordem.indexOf("comprovantes")).toBeLessThan(ordem.indexOf(":pedidoId/cancelar"))
  })

  it("lancar usa o `sub` das claims (nunca o body) e repassa ao service", async () => {
    const chamado = vi.fn(async () => ({}) as Record<string, unknown>)
    const controller = new VitrineAssinaturasAdminController({} as never, {
      lancarPagamentoManual: chamado,
      listarAssinaturas: async () => ({}),
    } as never)
    await controller.lancar(
      { authClaims: { sub: 42, projetoId: 8509, perfil: "admin" } } as never,
      { pedidoId: 7 },
    )
    expect(chamado).toHaveBeenCalledWith({ pedidoId: 7 }, 42)
    await controller.lancar({} as never, { pedidoId: 7 })
    expect(chamado).toHaveBeenLastCalledWith({ pedidoId: 7 }, null)
  })

  it("listar repassa a query; upload extrai ator das claims; preview repassa assetId", async () => {
    const Chamados: {
      lista: unknown
      comprovante: unknown
      asset: unknown
      ator: unknown
    } = { lista: undefined, comprovante: undefined, asset: undefined, ator: undefined }
    const controller = new VitrineAssinaturasAdminController({} as never, {
      listarAssinaturas: async (q: unknown) => {
        Chamados.lista = q
        return { itens: [], total: 0, page: 1, pageSize: 20 }
      },
      criarComprovante: async (arquivo: unknown, ator: string) => {
        Chamados.comprovante = arquivo
        Chamados.ator = ator
        return { assetId: 1, tipo: "imagem", mime: "image/png", nomeOriginal: "a", byteSize: 1, chave: "k" }
      },
      obterComprovante: async (id: string) => {
        Chamados.asset = id
        return { asset: {}, conteudoBase64: "" }
      },
    } as never)
    await controller.listar({ somenteAtrasadas: "true" })
    expect(Chamados.lista).toEqual({ somenteAtrasadas: "true" })
    const arquivo = { buffer: Buffer.from("x"), originalname: "a.png", mimetype: "image/png", size: 1 }
    await controller.enviarComprovante(
      { authClaims: { sub: 9, projetoId: 1, perfil: "admin" } } as never,
      [arquivo],
    )
    expect(Chamados.comprovante).toBe(arquivo)
    expect(Chamados.ator).toBe("usuario:9")
    await controller.obterComprovante("77")
    expect(Chamados.asset).toBe("77")
  })
})
