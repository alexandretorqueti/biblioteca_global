// @vitest-environment node
/**
 * Spec de autorização da superfície admin do pricing (pricing-ssot R3):
 * os controllers EXIGEM a trilogia idêntica ao aceite de pedido
 * (`POST /vendas/pedidos/:id/aceite`) — JwtAuthGuard + ProjectScopeGuard +
 * RolesGuard com `@Roles("admin")` — e nenhuma rota é pública.
 *
 * Verifica metadados (ordem dos guards importa: Jwt → populate authClaims;
 * ProjectScope → revalida pivot e popula `req.scope`; Roles → lê
 * `req.scope.projeto.perfil`) e o comportamento do RolesGuard sobre eles.
 */
import { describe, expect, it } from "vitest"
import {
  ForbiddenException,
  RequestMethod,
  type ExecutionContext,
} from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants"
import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { IS_PUBLIC_KEY } from "../../../common/decorators/public.decorator"
import {
  PlanosProdutoAdminController,
  VitrinePlanosVinculoController,
} from "../planos-produto-admin.controller"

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

describe.each([
  ["PlanosProdutoAdminController", PlanosProdutoAdminController],
  ["VitrinePlanosVinculoController", VitrinePlanosVinculoController],
] as const)("%s — guards admin", (_nome, Controller) => {
  const proto = Controller.prototype as unknown as Record<string, () => void>

  it("classe aplica JwtAuthGuard → ProjectScopeGuard → RolesGuard (ordem do aceite)", () => {
    expect(Reflect.getMetadata("__guards__", Controller)).toEqual([
      JwtAuthGuard,
      ProjectScopeGuard,
      RolesGuard,
    ])
  })

  it("classe exige @Roles('admin') e nenhuma rota é pública", () => {
    expect(Reflect.getMetadata(ROLES_KEY, Controller)).toEqual(["admin"])
    for (const handler of Object.values(proto)) {
      if (typeof handler !== "function") continue
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined()
    }
  })

  it("RolesGuard bloqueia não-admin em TODOS os handlers (403)", () => {
    const guard = new RolesGuard(new Reflector())
    for (const [nome, handler] of Object.entries(proto)) {
      if (typeof handler !== "function") continue
      for (const perfil of ["operador", "leitor", "visualizador"] as const) {
        expect(() => guard.canActivate(contexto(Controller, handler, perfil)), `${nome}/${perfil}`)
          .toThrow(ForbiddenException)
      }
      expect(() => guard.canActivate(contexto(Controller, handler, null))).toThrow(
        "Perfil insuficiente para esta operação",
      )
      expect(guard.canActivate(contexto(Controller, handler, "admin"))).toBe(true)
    }
  })
})

describe("PlanosProdutoAdminController — rotas do CRUD de core.planos_produto", () => {
  const p = PlanosProdutoAdminController.prototype as unknown as Record<
    string,
    () => void
  >

  it("GET/POST em /vitrine/planos-produto; PUT/DELETE em /:id", () => {
    expect(Reflect.getMetadata(PATH_METADATA, PlanosProdutoAdminController)).toBe(
      "vitrine/planos-produto",
    )
    const listar = p.listar!
    const criar = p.criar!
    const atualizar = p.atualizar!
    const remover = p.remover!
    expect([
      Reflect.getMetadata(METHOD_METADATA, listar),
      Reflect.getMetadata(METHOD_METADATA, criar),
      Reflect.getMetadata(METHOD_METADATA, atualizar),
      Reflect.getMetadata(METHOD_METADATA, remover),
    ]).toEqual([RequestMethod.GET, RequestMethod.POST, RequestMethod.PUT, RequestMethod.DELETE])
    expect(Reflect.getMetadata(PATH_METADATA, listar)).toBe("/")
    expect(Reflect.getMetadata(PATH_METADATA, criar)).toBe("/")
    expect(Reflect.getMetadata(PATH_METADATA, atualizar)).toBe(":id")
    expect(Reflect.getMetadata(PATH_METADATA, remover)).toBe(":id")
  })
})

describe("VitrinePlanosVinculoController — rotas de vínculo da vitrine", () => {
  const p = VitrinePlanosVinculoController.prototype as unknown as Record<
    string,
    () => void
  >

  it("GET /vitrine/planos e PUT /vitrine/planos/:id/vinculo", () => {
    expect(Reflect.getMetadata(PATH_METADATA, VitrinePlanosVinculoController)).toBe(
      "vitrine/planos",
    )
    const listar = p.listar!
    const vinculo = p.vinculo!
    expect(Reflect.getMetadata(METHOD_METADATA, listar)).toBe(RequestMethod.GET)
    expect(Reflect.getMetadata(METHOD_METADATA, vinculo)).toBe(RequestMethod.PUT)
    expect(Reflect.getMetadata(PATH_METADATA, listar)).toBe("/")
    expect(Reflect.getMetadata(PATH_METADATA, vinculo)).toBe(":id/vinculo")
  })
})
