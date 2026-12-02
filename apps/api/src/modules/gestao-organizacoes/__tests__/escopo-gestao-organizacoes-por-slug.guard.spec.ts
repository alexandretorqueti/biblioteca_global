// @vitest-environment node
/**
 * Testes unitários do EscopoGestaoOrganizacoesPorSlugGuard (macro #10,
 * subtarefa 1): a tenancy (EscopoOrganizacaoGuard) só é acionada quando a
 * request diz respeito à gestão de organizações —
 * - slug da URL === `gestao-de-tarefas-global` (sessão do projeto), OU
 * - sessão master (`req.scope.projeto.slug === biblioteca-global`; o bundle
 *   do web antepõe o slug autenticado, ex.: POST
 *   /api/biblioteca-global/admin/organizacoes).
 * Nos demais slugs/sessões o guard é transparente (critério: "requests de
 * outros slugs não acionam a tenancy do novo guard") e o controller responde
 * 403 por ausência de contexto.
 */
import { describe, expect, it, vi } from "vitest"
import type { ExecutionContext } from "@nestjs/common"
import type { EscopoOrganizacaoGuard } from "../../../../../../projects/gestao-de-tarefas-global/src/tenancy/escopo-organizacao.guard"
import { EscopoGestaoOrganizacoesPorSlugGuard } from "../escopo-gestao-organizacoes-por-slug.guard"

function contextoDe(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext
}

function novoGuard(delegadoResultado = true) {
  const delegado = {
    canActivate: vi.fn().mockResolvedValue(delegadoResultado),
  }
  const guard = new EscopoGestaoOrganizacoesPorSlugGuard(
    delegado as unknown as EscopoOrganizacaoGuard,
  )
  return { guard, delegado }
}

describe("EscopoGestaoOrganizacoesPorSlugGuard", () => {
  it("delega quando o slug da URL é gestao-de-tarefas-global", async () => {
    const { guard, delegado } = novoGuard()
    const ctx = contextoDe({ params: { slug: "gestao-de-tarefas-global" }, scope: null })
    await expect(guard.canActivate(ctx)).resolves.toBe(true)
    expect(delegado.canActivate).toHaveBeenCalledWith(ctx)
  })

  it("delega na sessão master mesmo com outro slug na URL (bootstrap em /api/biblioteca-global/...)", async () => {
    const { guard, delegado } = novoGuard()
    const ctx = contextoDe({
      params: { slug: "biblioteca-global" },
      scope: { projeto: { slug: "biblioteca-global" } },
    })
    await expect(guard.canActivate(ctx)).resolves.toBe(true)
    expect(delegado.canActivate).toHaveBeenCalledTimes(1)
  })

  it("é transparente para outros slugs em sessões não-master (nenhuma tenancy)", async () => {
    const { guard, delegado } = novoGuard()
    const ctx = contextoDe({
      params: { slug: "taqui" },
      scope: { projeto: { slug: "taqui" } },
    })
    expect(guard.canActivate(ctx)).toBe(true)
    expect(delegado.canActivate).not.toHaveBeenCalled()
  })

  it("não quebra sem params/scope (request mínima) — permanece transparente", () => {
    const { guard, delegado } = novoGuard()
    expect(guard.canActivate(contextoDe({}))).toBe(true)
    expect(delegado.canActivate).not.toHaveBeenCalled()
  })

  it("propaga a recusa do delegado (403 do EscopoOrganizacaoGuard)", async () => {
    const { guard } = novoGuard(false)
    const ctx = contextoDe({
      params: { slug: "gestao-de-tarefas-global" },
      scope: { projeto: { slug: "gestao-de-tarefas-global" } },
    })
    await expect(guard.canActivate(ctx)).resolves.toBe(false)
  })
})
