// @vitest-environment node
/**
 * Testes unitários do GestaoOrganizacoesController (macro #10, subtarefa 1)
 * com o service MOCKADO — o controller é fina tradução HTTP das invariantes
 * do service (macro #2, subtarefa 3).
 *
 * Cobre:
 * - chain de guards na classe (Jwt → ProjectScope → EscopoPorSlug);
 * - rotas sob `:slug/admin/...` com método HTTP correto;
 * - bootstrap: master+perfil admin chama criarOrganizacaoComAdmin com o body
 *   parseado; colaborador (mesmo admin) → 403; master sem perfil admin → 403;
 *   body inválido → 400 com `details`; erro do service (404 usuarioId
 *   inexistente) propaga intacto;
 * - listagens: contexto ausente (guard transparente) → 403;
 * - rotas de colaboradores: slug ≠ gestao-de-tarefas-global → 404;
 *   SemColaboradorAtivoError do service (master em rota de colaborador)
 *   traduzido para 403; demais erros (400/404/409) propagados;
 * - PUT .../usuario: vincularUsuarioSchema (nullable + strict) — null
 *   desvincula; payload inválido/extrito → 400 com `details`;
 * - usuarios-candidatos: q extraído da query e repassado; colaborador não
 *   admin → 409; master sem perfil admin → 403; 400 do service (q < 2)
 *   propaga.
 */
import { describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  RequestMethod,
} from "@nestjs/common"
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from "@nestjs/common/constants"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import {
  SemColaboradorAtivoError,
  type ContextoEscopoOrganizacao,
  type RequisicaoComEscopoOrganizacao,
} from "../../../../../../projects/gestao-de-tarefas-global/src/tenancy/tipos"
import { EscopoGestaoOrganizacoesPorSlugGuard } from "../escopo-gestao-organizacoes-por-slug.guard"
import { GestaoOrganizacoesController } from "../gestao-organizacoes.controller"
import type { GestãoOrganizacoesService } from "../gestao-organizacoes.service"

const PROJETO_MASTER: ProjetoResumo = {
  id: 640,
  nome: "Biblioteca Global",
  slug: "biblioteca-global",
  perfil: "admin",
}

const PROJETO_MASTER_COMUM: ProjetoResumo = { ...PROJETO_MASTER, perfil: "visualizador" }

const PROJETO_GESTAO: ProjetoResumo = {
  id: 13,
  nome: "Gestão de Tarefas Global",
  slug: "gestao-de-tarefas-global",
  perfil: "admin",
}

const CONTEXTO_MASTER: ContextoEscopoOrganizacao = { tipo: "master", usuarioId: 1 }

const CONTEXTO_ADMIN_ORG: ContextoEscopoOrganizacao = {
  tipo: "colaborador",
  organizacaoId: 149,
  colaboradorId: 400,
  perfil: "admin",
}

const CONTEXTO_GERENTE: ContextoEscopoOrganizacao = {
  tipo: "colaborador",
  organizacaoId: 149,
  colaboradorId: 401,
  perfil: "gerente",
}

function requisicao(escopo?: ContextoEscopoOrganizacao): RequisicaoComEscopoOrganizacao {
  return { scope: { usuario: { id: 1 }, projeto: PROJETO_MASTER }, escopoOrganizacao: escopo }
}

function novoController(overrides: Partial<GestãoOrganizacoesService> = {}) {
  const service = {
    criarOrganizacaoComAdmin: vi.fn().mockResolvedValue({
      organizacaoId: 150,
      colaborador: { id: 401, organizacaoId: 150, usuarioId: 7 },
    }),
    criarColaborador: vi.fn().mockResolvedValue({ id: 402, organizacaoId: 149 }),
    atualizarColaborador: vi.fn().mockResolvedValue({ id: 400, organizacaoId: 149 }),
    vincularUsuario: vi.fn().mockResolvedValue({ id: 400, organizacaoId: 149, usuarioId: null }),
    listarOrganizacoes: vi.fn().mockResolvedValue({
      papelDaSessao: "master",
      organizacoes: [{ id: 149, nome: "Global Tecnologia", descricao: null, ativa: true }],
    }),
    listarColaboradoresAdmin: vi.fn().mockResolvedValue([
      { id: 400, organizacaoId: 149, nome: "Alexandre", usuarioId: 1 },
    ]),
    buscarUsuariosVinculaveis: vi.fn().mockResolvedValue([
      { id: 1, username: "alexandre", nome: "Alexandre Torqueti", email: "a@b.c" },
    ]),
    ...overrides,
  }
  const controller = new GestaoOrganizacoesController(
    service as unknown as GestãoOrganizacoesService,
  )
  return { controller, service }
}

const corpoOrganizacaoValido = {
  nome: "Filial SP",
  admin: { usuarioId: 7, nome: "Novo Admin", email: "novo@adm.io" },
}

describe("GestaoOrganizacoesController — chain e rotas", () => {
  it("aplica JwtAuthGuard → ProjectScopeGuard → EscopoGestaoOrganizacoesPorSlugGuard", () => {
    expect(Reflect.getMetadata("__guards__", GestaoOrganizacoesController)).toEqual([
      JwtAuthGuard,
      ProjectScopeGuard,
      EscopoGestaoOrganizacoesPorSlugGuard,
    ])
  })

  it("todas as rotas vivem sob :slug/admin/... com o método HTTP do contrato", () => {
    const proto = GestaoOrganizacoesController.prototype as unknown as Record<
      string, () => void
    >
    const esperado: Array<[string, string, RequestMethod]> = [
      ["listarOrganizacoes", ":slug/admin/organizacoes", RequestMethod.GET],
      ["criarOrganizacao", ":slug/admin/organizacoes", RequestMethod.POST],
      ["listarColaboradores", ":slug/admin/colaboradores", RequestMethod.GET],
      ["criarColaborador", ":slug/admin/colaboradores", RequestMethod.POST],
      ["atualizarColaborador", ":slug/admin/colaboradores/:id", RequestMethod.PUT],
      ["vincularUsuario", ":slug/admin/colaboradores/:id/usuario", RequestMethod.PUT],
      ["usuariosCandidatos", ":slug/admin/usuarios-candidatos", RequestMethod.GET],
    ]
    for (const [handler, path, method] of esperado) {
      const fn = proto[handler]!
      expect(Reflect.getMetadata(PATH_METADATA, fn), handler).toBe(path)
      expect(Reflect.getMetadata(METHOD_METADATA, fn), handler).toBe(method)
    }
  })

  // Lição da base dae7a260: os controllers de fluxo/visoes/sino declaram o
  // parâmetro `req` SEM @Req() — Nest resolve `undefined` e a rota explode em
  // 500 (visto ao vivo no fluxo-e2e funcional). Estes asserts travam a mesma
  // regressão aqui: todo parâmetro do handler precisa de decorator registrado
  // em ROUTE_ARGS_METADATA (metadata por-método; chave `0:<idx>` = @Req()), e
  // `req` deve estar na posição exata da assinatura.
  it("cada handler injeta req via @Req() na posição correta (sem parâmetro nu)", () => {
    // [handler, nº de params da assinatura, índice do parâmetro `req`]
    const assinaturas: Array<[string, number, number]> = [
      ["listarOrganizacoes", 2, 1],
      ["criarOrganizacao", 3, 2],
      ["listarColaboradores", 3, 2],
      ["criarColaborador", 4, 3],
      ["atualizarColaborador", 5, 4],
      ["vincularUsuario", 5, 4],
      ["usuariosCandidatos", 3, 2],
    ]
    for (const [handler, arity, idxReq] of assinaturas) {
      const meta = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        GestaoOrganizacoesController,
        handler,
      ) as Record<string, { index: number }> | undefined
      expect(meta, `${handler}: sem ROUTE_ARGS_METADATA (nenhum decorator)`).toBeDefined()
      const chaves = Object.keys(meta!)
      expect(
        chaves.some((c) => c === `0:${idxReq}`),
        `${handler}: expected @Req() no índice ${idxReq} (chaves: ${chaves.join(", ")})`,
      ).toBe(true)
      const indicesDecorados = new Set(
        chaves.map((c) => Number(c.slice(c.lastIndexOf(":") + 1))).filter((n) => Number.isFinite(n)),
      )
      for (let i = 0; i < arity; i++) {
        expect(indicesDecorados.has(i), `${handler}: param ${i} sem decorator`).toBe(true)
      }
    }
  })
})

describe("POST :slug/admin/organizacoes — bootstrap MASTER", () => {
  it("master (sessão biblioteca-global + admin) cria org+primeiro admin com body parseado", async () => {
    const { controller, service } = novoController()
    const saida = await controller.criarOrganizacao(
      PROJETO_MASTER,
      corpoOrganizacaoValido,
      requisicao(CONTEXTO_MASTER),
    )
    expect(service.criarOrganizacaoComAdmin).toHaveBeenCalledWith({
      nome: "Filial SP",
      admin: { usuarioId: 7, nome: "Novo Admin", email: "novo@adm.io" },
    })
    expect(saida).toEqual({
      organizacaoId: 150,
      colaborador: { id: 401, organizacaoId: 150, usuarioId: 7 },
    })
  })

  it("admin da organização (contexto colaborador) → 403", async () => {
    const { controller, service } = novoController()
    await expect(
      controller.criarOrganizacao(
        PROJETO_GESTAO,
        corpoOrganizacaoValido,
        requisicao(CONTEXTO_ADMIN_ORG),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(service.criarOrganizacaoComAdmin).not.toHaveBeenCalled()
  })

  it("sessão master sem perfil admin → 403 (fronteira MASTER = biblioteca-global + admin)", async () => {
    const { controller } = novoController()
    await expect(
      controller.criarOrganizacao(
        PROJETO_MASTER_COMUM,
        corpoOrganizacaoValido,
        requisicao(CONTEXTO_MASTER),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException)
  })

  it("body inválido → 400 com mensagens em `details`", async () => {
    const { controller, service } = novoController()
    await expect(
      controller.criarOrganizacao(
        PROJETO_MASTER,
        { nome: "", admin: { usuarioId: -1 } },
        requisicao(CONTEXTO_MASTER),
      ),
    ).rejects.toThrowError(BadRequestException)
    expect(service.criarOrganizacaoComAdmin).not.toHaveBeenCalled()
    try {
      await controller.criarOrganizacao(
        PROJETO_MASTER,
        { nome: "" },
        requisicao(CONTEXTO_MASTER),
      )
      expect.unreachable()
    } catch (erro) {
      expect(erro).toBeInstanceOf(BadRequestException)
      const resposta = ((erro as BadRequestException).getResponse() ?? {}) as {
        details?: Array<{ caminho: string; problema: string }>
      }
      expect(Array.isArray(resposta.details)).toBe(true)
      expect(resposta.details!.length).toBeGreaterThan(0)
    }
  })

  it("erro do service propaga (usuarioId inexistente no core → 404)", async () => {
    const { controller } = novoController({
      criarOrganizacaoComAdmin: vi
        .fn()
        .mockRejectedValue(new NotFoundException("Usuário global 99 não existe")),
    } as unknown as Partial<GestãoOrganizacoesService>)
    await expect(
      controller.criarOrganizacao(
        PROJETO_MASTER,
        corpoOrganizacaoValido,
        requisicao(CONTEXTO_MASTER),
      ),
    ).rejects.toBeInstanceOf(NotFoundException)
  })
})

describe("GET :slug/admin/organizacoes — listagem por sessão", () => {
  it("master recebe a lista completa com papelDaSessao='master'", async () => {
    const { controller, service } = novoController()
    const saida = await controller.listarOrganizacoes(PROJETO_MASTER, requisicao(CONTEXTO_MASTER))
    expect(service.listarOrganizacoes).toHaveBeenCalledWith(CONTEXTO_MASTER)
    expect(saida).toMatchObject({ papelDaSessao: "master" })
  })

  it("admin da organização passa o próprio contexto (service limita à sua org)", async () => {
    const { controller, service } = novoController({
      listarOrganizacoes: vi.fn().mockResolvedValue({
        papelDaSessao: "admin",
        organizacoes: [{ id: 149, nome: "Global Tecnologia", descricao: null, ativa: true }],
      }),
    } as unknown as Partial<GestãoOrganizacoesService>)
    const saida = await controller.listarOrganizacoes(
      PROJETO_GESTAO,
      requisicao(CONTEXTO_ADMIN_ORG),
    )
    expect(service.listarOrganizacoes).toHaveBeenCalledWith(CONTEXTO_ADMIN_ORG)
    expect(saida).toMatchObject({ papelDaSessao: "admin" })
  })

  it("sem contexto (guard transparente p/ outros slugs) → 403", async () => {
    const { controller, service } = novoController()
    await expect(controller.listarOrganizacoes(PROJETO_GESTAO, requisicao(undefined))).rejects.toThrowError(
      ForbiddenException,
    )
    expect(service.listarOrganizacoes).not.toHaveBeenCalled()
  })
})

describe("Rotas de colaboradores — slug×sessão e mapeamento de erros", () => {
  it("GET colaboradores fora do slug gestao-de-tarefas-global → 404", async () => {
    const { controller, service } = novoController()
    await expect(
      controller.listarColaboradores(PROJETO_MASTER, "biblioteca-global", requisicao(CONTEXTO_MASTER)),
    ).rejects.toBeInstanceOf(NotFoundException)
    expect(service.listarColaboradoresAdmin).not.toHaveBeenCalled()
  })

  it("GET colaboradores no slug do projeto repassa o contexto da sessão", async () => {
    const { controller, service } = novoController()
    const saida = await controller.listarColaboradores(
      PROJETO_GESTAO,
      "gestao-de-tarefas-global",
      requisicao(CONTEXTO_ADMIN_ORG),
    )
    expect(service.listarColaboradoresAdmin).toHaveBeenCalledWith(CONTEXTO_ADMIN_ORG)
    expect(saida).toEqual([{ id: 400, organizacaoId: 149, nome: "Alexandre", usuarioId: 1 }])
  })

  it("master em rota de colaborador (SemColaboradorAtivoError do service) → 403", async () => {
    const { controller } = novoController({
      listarColaboradoresAdmin: vi.fn().mockRejectedValue(new SemColaboradorAtivoError(
        "Master da plataforma não opera diretamente sobre dados de negócio da organização — use os endpoints de administração.",
      )),
    } as unknown as Partial<GestãoOrganizacoesService>)
    await expect(
      controller.listarColaboradores(
        PROJETO_MASTER,
        "gestao-de-tarefas-global",
        requisicao(CONTEXTO_MASTER),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException)
  })

  it("POST colaboradores: body não-objeto → 400; objeto passa cru (invariantes do service)", async () => {
    const { controller, service } = novoController()
    await expect(
      controller.criarColaborador(
        PROJETO_GESTAO,
        "gestao-de-tarefas-global",
        "texto",
        requisicao(CONTEXTO_ADMIN_ORG),
      ),
    ).rejects.toBeInstanceOf(BadRequestException)

    await controller.criarColaborador(
      PROJETO_GESTAO,
      "gestao-de-tarefas-global",
      { nome: "Novo", email: "n@x.io", organizacao_id: 999 },
      requisicao(CONTEXTO_ADMIN_ORG),
    )
    expect(service.criarColaborador).toHaveBeenCalledWith(CONTEXTO_ADMIN_ORG, {
      nome: "Novo",
      email: "n@x.io",
      organizacao_id: 999,
    })
  })

  it("PUT colaboradores/:id repassa id numérico e corpo; 404 do service propaga", async () => {
    const { controller, service } = novoController()
    await controller.atualizarColaborador(
      PROJETO_GESTAO,
      "gestao-de-tarefas-global",
      400,
      { nome: "Outro" },
      requisicao(CONTEXTO_ADMIN_ORG),
    )
    expect(service.atualizarColaborador).toHaveBeenCalledWith(
      CONTEXTO_ADMIN_ORG,
      400,
      { nome: "Outro" },
    )

    const com404 = novoController({
      atualizarColaborador: vi.fn().mockRejectedValue(
        new NotFoundException("Colaborador não encontrado nesta organização."),
      ),
    } as unknown as Partial<GestãoOrganizacoesService>)
    await expect(
      com404.controller.atualizarColaborador(
        PROJETO_GESTAO,
        "gestao-de-tarefas-global",
        999,
        { nome: "X" },
        requisicao(CONTEXTO_ADMIN_ORG),
      ),
    ).rejects.toBeInstanceOf(NotFoundException)
  })

  it("PUT .../usuario: usuarioId=null desvincula; payload inválido/estrito → 400", async () => {
    const { controller, service } = novoController()
    await controller.vincularUsuario(
      PROJETO_GESTAO,
      "gestao-de-tarefas-global",
      400,
      { usuarioId: null },
      requisicao(CONTEXTO_ADMIN_ORG),
    )
    expect(service.vincularUsuario).toHaveBeenCalledWith(CONTEXTO_ADMIN_ORG, 400, null)

    await controller.vincularUsuario(
      PROJETO_GESTAO,
      "gestao-de-tarefas-global",
      400,
      { usuarioId: 7 },
      requisicao(CONTEXTO_ADMIN_ORG),
    )
    expect(service.vincularUsuario).toHaveBeenLastCalledWith(CONTEXTO_ADMIN_ORG, 400, 7)

    await expect(
      controller.vincularUsuario(
        PROJETO_GESTAO,
        "gestao-de-tarefas-global",
        400,
        { usuarioId: "sete" },
        requisicao(CONTEXTO_ADMIN_ORG),
      ),
    ).rejects.toBeInstanceOf(BadRequestException)

    // Schema .strict(): campos extras são rejeitados antes de tocar o service.
    await expect(
      controller.vincularUsuario(
        PROJETO_GESTAO,
        "gestao-de-tarefas-global",
        400,
        { usuarioId: 7, organizacaoId: 999 },
        requisicao(CONTEXTO_ADMIN_ORG),
      ),
    ).rejects.toBeInstanceOf(BadRequestException)
  })
})

describe("GET :slug/admin/usuarios-candidatos", () => {
  it("master com perfil admin busca com o q da query", async () => {
    const { controller, service } = novoController()
    const saida = await controller.usuariosCandidatos(
      PROJETO_MASTER,
      { q: "ale" },
      requisicao(CONTEXTO_MASTER),
    )
    expect(service.buscarUsuariosVinculaveis).toHaveBeenCalledWith("ale")
    expect(saida).toEqual([
      { id: 1, username: "alexandre", nome: "Alexandre Torqueti", email: "a@b.c" },
    ])
  })

  it("colaborador não admin (gerente) → 409; sem contexto → 403", async () => {
    const { controller, service } = novoController()
    await expect(
      controller.usuariosCandidatos(PROJETO_GESTAO, { q: "ale" }, requisicao(CONTEXTO_GERENTE)),
    ).rejects.toBeInstanceOf(ConflictException)
    await expect(
      controller.usuariosCandidatos(PROJETO_GESTAO, { q: "ale" }, requisicao(undefined)),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(service.buscarUsuariosVinculaveis).not.toHaveBeenCalled()
  })

  it("master sem perfil admin → 403", async () => {
    const { controller } = novoController()
    await expect(
      controller.usuariosCandidatos(
        PROJETO_MASTER_COMUM,
        { q: "ale" },
        requisicao(CONTEXTO_MASTER),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException)
  })

  it("q ausente vira string vazia e o 400 do service (mín. 2 caracteres) propaga", async () => {
    const { controller } = novoController({
      buscarUsuariosVinculaveis: vi
        .fn()
        .mockRejectedValue(new BadRequestException("A busca de usuários vinculáveis exige ao menos 2 caracteres.")),
    } as unknown as Partial<GestãoOrganizacoesService>)
    await expect(
      controller.usuariosCandidatos(PROJETO_MASTER, {}, requisicao(CONTEXTO_MASTER)),
    ).rejects.toBeInstanceOf(BadRequestException)
  })
})
