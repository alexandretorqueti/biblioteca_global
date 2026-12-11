// @vitest-environment node
/**
 * Spec de autorização do cancelamento de assinatura pelo painel (tarefa
 * 1268/S7 — R6): o `VitrineAssinaturasAdminController` EXIGE a trilogia
 * idêntica ao CRUD de planos admin (pricing-ssot R3): `JwtAuthGuard` →
 * `ProjectScopeGuard` → `RolesGuard` com `@Roles("admin")` — nenhuma rota é
 * pública. Verifica metadados (a ordem importa: Jwt popula `authClaims`;
 * ProjectScope popula `req.scope`; Roles lê `req.scope.projeto.perfil`) e o
 * comportamento do RolesGuard sobre eles, mais o roteamento POST
 * `/api/vitrine/assinaturas/:pedidoId/cancelar` delegado ao service.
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
    } as never)
    await controller.cancelar("400")
    expect(chamado).toHaveBeenCalledWith("400")
  })
})
