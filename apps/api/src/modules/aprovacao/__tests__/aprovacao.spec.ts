// @vitest-environment node
/**
 * Spec de aceite — módulo de aprovação (macro #11, subtarefa 6; UC-03;
 * REQ-F-016/017/018/019, REQ-NF-002/006).
 *
 * Cobertura criterion-a-criterion, sem MySQL (repositório em memória +
 * EnfileiradorService real com fila/jobs/provedores em memória, padrão
 * `geracao-e2e.spec.ts`):
 *
 * 1. UC-03: 8 peças `pronta` em 1 clique → todas `aprovada` + 8 INSERTs em
 *    `audit_log` na MESMA chamada (`peca_aprovada`, ator/entidade/payload
 *    com rev+custo).
 * 2. Lote com 1 peça inválida → NENHUMA transição, NENHUMA auditoria, 409
 *    lista as inválidas com o estado real.
 * 3. Recusa sem comentário (ausente/vazio/só-espaços) → 400 e zero efeitos
 *    (nenhuma rev+1, nenhum job, nenhum comentário, nenhum log).
 * 4. Recusa válida → derivada rev+1 (`pecaOrigemId`, `fila`,
 *    auto_publish=false, feedback em `metadados.correcao`), original
 *    `cancelado` com artefatos da rev anterior intactos, job de
 *    regeneração com o texto da recusa no prompt (chave peca+rev
 *    preservada) e 1 linha `peca_recusada`.
 * 5. `auto_publish_allowed`: nasce false no schema/migration (scan estático)
 *    e na derivada; troca só por admin (RolesGuard) e cada troca vira
 *    `auto_publish_alterado`.
 * 6. `audit_log` sem UPDATE/DELETE: scan estático das fontes do módulo +
 *    contrato do helper compartilhado.
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { SQL_INSERIR_AUDIT_LOG } from "../../../common/logs/audit-sql"
import { MemoriaFilaRepositorio } from "../../../common/fila"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../../orquestrador/adapters/registry"
import { EnfileiradorService } from "../../orquestrador/enfileirador.service"
import { ResolvedorFilasMemoria } from "../../orquestrador/fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../../orquestrador/jobs-orquestrador.repositorio"
import { AprovacaoController } from "../aprovacao.controller"
import {
  ACAO_AUTO_PUBLISH_ALTERADO,
  ACAO_PECA_APROVADA,
  ACAO_PECA_RECUSADA,
  RepositorioAprovacaoMemoria,
  ResolvedorAprovacaoMemoria,
  type LinhaPecaAprovacao,
} from "../aprovacao.repositorio"
import { AprovacaoService } from "../aprovacao.service"

// ── fixtures ────────────────────────────────────────────────────────────────

const PROJETO: ProjetoResumo = {
  id: 1,
  nome: "Marketing Global",
  slug: "marketingglobal",
  perfil: "admin",
}

const USUARIO: UsuarioAutenticado = {
  id: 7,
  nome: "Alexandre",
  username: "alexandretorqueti",
  email: null,
  telefone: null,
  cpf: null,
}

function pecaFixtura(
  par: Partial<LinhaPecaAprovacao> & { id: number },
): LinhaPecaAprovacao {
  return {
    briefId: 10,
    rev: 1,
    formato: "arte",
    status: "pronta",
    canalId: 3,
    artefinalUrl: `https://storage.exemplo/peca-${String(par.id)}/rev_1.png`,
    metadados: {
      prompt: "gato astronauta sobre lua teal",
      custo: { estimadoCentavos: 40, realCentavos: 38 },
      utm: "https://links.exemplo/utm-antigo",
    },
    autoPublishAllowed: false,
    pecaOrigemId: null,
    ...par,
  }
}

interface Cenario {
  repo: RepositorioAprovacaoMemoria
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
  service: AprovacaoService
  controller: AprovacaoController
}

async function cenario(pecas: LinhaPecaAprovacao[]): Promise<Cenario> {
  const repo = new RepositorioAprovacaoMemoria(pecas)
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  // Modelos ativos mínimos p/ estimativa de custo do job de regeneração
  // (imagem ← arte/carrossel, llm ← vídeo) — sem adapter real, sem rede.
  await provedores.inserir({
    nome: "stub-img",
    tipo: "image",
    endpoint: "https://stub.exemplo/img",
    custoUnitarioCentavos: 12,
    unidadeCusto: "imagem",
  })
  await provedores.inserir({
    nome: "stub-llm",
    tipo: "llm",
    endpoint: "https://stub.exemplo/chat",
    custoUnitarioCentavos: 40,
    unidadeCusto: "chamada",
  })
  const cofre: ResolvedorDeCredenciais = {
    resolverPonteiro: async () => "stub-sem-cofre",
  }
  const registry = new ProvedorRegistry(
    { paraProjeto: async () => provedores },
    cofre,
  )
  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const service = new AprovacaoService(
    new ResolvedorAprovacaoMemoria(repo),
    enfileirador,
  )
  const controller = new AprovacaoController(service)
  return { repo, fila, jobs, service, controller }
}

/** Executação de contexto falsa p/ o RolesGuard real (handler de verdade). */
class CtxFake {
  constructor(
    private readonly handler: unknown,
    private readonly cls: unknown,
    private readonly req: { scope?: { projeto: { perfil: string } } },
  ) {}
  switchToHttp() {
    return { getRequest: () => this.req as never }
  }
  getHandler() {
    return this.handler as never
  }
  getClass() {
    return this.cls as never
  }
}

// ── 1. aprovação em lote (UC-03 / REQ-F-016) ───────────────────────────────

describe("aprovar em lote — UC-03, REQ-F-016", () => {
  it("8 peças `pronta` em 1 clique → 8 `aprovada` + 8 INSERTs em audit_log", async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8]
    const { repo, controller } = await cenario(
      ids.map((id) => pecaFixtura({ id })),
    )

    const saida = await controller.aprovar(PROJETO, USUARIO, {
      pecasIds: ids,
    })

    expect(saida).toEqual({ aprovadas: 8, pecaIds: ids })
    for (const id of ids) {
      expect(repo.pecas.get(id)?.status).toBe("aprovada")
    }
    expect(repo.auditoria).toHaveLength(8)
    expect(repo.auditoria.every((a) => a.acao === ACAO_PECA_APROVADA)).toBe(true)
    expect(repo.auditoria.every((a) => a.entidade === "pecas")).toBe(true)
    expect(repo.auditoria.every((a) => a.ator === "Alexandre")).toBe(true)
    // payload registra rev e custo da peça (evidência de custo na auditoria)
    expect(repo.auditoria[0]?.payload).toMatchObject({
      rev: 1,
      formato: "arte",
      custo: { estimadoCentavos: 40, realCentavos: 38 },
    })
    expect(new Set(repo.auditoria.map((a) => a.entidadeId)).size).toBe(8)
  })

  it("aprovação unitária (lista de 1) também transiciona e loga", async () => {
    const { repo, controller } = await cenario([pecaFixtura({ id: 42 })])
    const saida = await controller.aprovar(PROJETO, USUARIO, { pecasIds: [42] })
    expect(saida.aprovadas).toBe(1)
    expect(repo.pecas.get(42)?.status).toBe("aprovada")
    expect(repo.auditoria).toHaveLength(1)
  })

  it("`em_revisao` também é estado do gate", async () => {
    const { repo, controller } = await cenario([
      pecaFixtura({ id: 9, status: "em_revisao" }),
    ])
    await controller.aprovar(PROJETO, USUARIO, { pecasIds: [9] })
    expect(repo.pecas.get(9)?.status).toBe("aprovada")
  })

  it("lote com peça inválida → 409 lista as inválidas e NADA é escrito", async () => {
    const { repo, controller } = await cenario([
      pecaFixtura({ id: 1 }),
      pecaFixtura({ id: 2 }),
      pecaFixtura({ id: 3, status: "gerando" }),
      pecaFixtura({ id: 4, status: "publicada" }),
    ])

    await expect(
      controller.aprovar(PROJETO, USUARIO, { pecasIds: [1, 2, 3, 4, 500] }),
    ).rejects.toBeInstanceOf(ConflictException)

    let erroLote: unknown = null
    try {
      await controller.aprovar(PROJETO, USUARIO, { pecasIds: [1, 2, 3, 4, 500] })
    } catch (e) {
      erroLote = e
    }
    expect(erroLote).toBeInstanceOf(ConflictException)
    const corpo = (erroLote as ConflictException).getResponse() as {
      message: string
      details: { invalidas: Array<{ id: number; status: string }> }
    }
    expect(corpo.details.invalidas).toEqual([
      { id: 3, status: "gerando" },
      { id: 4, status: "publicada" },
      { id: 500, status: "inexistente" },
    ])
    // all-or-nothing: nenhuma transição, nenhuma auditoria
    expect(repo.pecas.get(1)?.status).toBe("pronta")
    expect(repo.pecas.get(2)?.status).toBe("pronta")
    expect(repo.auditoria).toHaveLength(0)
  })

  it("body inválido (sem lista / id não-inteiro) → 400 sem efeito", async () => {
    const { repo, controller } = await cenario([pecaFixtura({ id: 1 })])
    await expect(controller.aprovar(PROJETO, USUARIO, {})).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(
      controller.aprovar(PROJETO, USUARIO, { pecasIds: ["abc"] }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(repo.pecas.get(1)?.status).toBe("pronta")
    expect(repo.auditoria).toHaveLength(0)
  })
})

// ── 2. recusa com feedback injetado (REQ-F-017) ────────────────────────────

describe("recusar — UC-03 recusa, REQ-F-017", () => {
  const FEEDBACK = "trocar a paleta para teal e aumentar contraste do título"

  it("comentário ausente/vazio/só-espaços → 400 e ZERO efeitos colaterais", async () => {
    const { repo, fila, controller } = await cenario([pecaFixtura({ id: 1 })])
    const antes = repo.pecas.size

    await expect(
      controller.recusar(PROJETO, USUARIO, { pecaId: 1 }),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      controller.recusar(PROJETO, USUARIO, { pecaId: 1, comentario: "   " }),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      controller.recusar(PROJETO, USUARIO, { pecaId: 1, comentario: 123 }),
    ).rejects.toBeInstanceOf(BadRequestException)

    expect(repo.pecas.size).toBe(antes)
    expect(repo.pecas.get(1)?.status).toBe("pronta")
    expect(repo.comentarios).toHaveLength(0)
    expect(repo.auditoria).toHaveLength(0)
    expect(await fila.listarPorBrief(10)).toHaveLength(0)
  })

  it("recusa válida → derivada rev+1 com feedback, original cancelado, job com o texto, 1 log", async () => {
    const original = pecaFixtura({ id: 42 })
    const { repo, fila, jobs, controller } = await cenario([original])

    const saida = await controller.recusar(PROJETO, USUARIO, {
      pecaId: 42,
      comentario: FEEDBACK,
    })

    // peça derivada: rev+1, fila, origem, cópia, auto_publish=false, feedback
    expect(saida).toMatchObject({
      pecaOriginalId: 42,
      revAnterior: 1,
      novaRev: 2,
    })
    const derivada = repo.pecas.get(saida.pecaDerivadaId)!
    expect(derivada.rev).toBe(2)
    expect(derivada.status).toBe("fila")
    expect(derivada.pecaOrigemId).toBe(42)
    expect(derivada.briefId).toBe(original.briefId)
    expect(derivada.formato).toBe(original.formato)
    expect(derivada.canalId).toBe(original.canalId)
    expect(derivada.autoPublishAllowed).toBe(false)
    expect(derivada.metadados?.correcao).toMatchObject({
      origem: "recusa_aprovacao",
      pecaOrigemId: 42,
      revAnterior: 1,
      autor: "Alexandre",
      comentario: FEEDBACK,
    })
    // cópia dos metadados originais preservada (prompt-base, custo)
    expect(derivada.metadados?.prompt).toBe("gato astronauta sobre lua teal")

    // original: `cancelado` SEM tocar artefatos da rev anterior
    const pecaOriginal = repo.pecas.get(42)!
    expect(pecaOriginal.status).toBe("cancelado")
    expect(pecaOriginal.rev).toBe(1)
    expect(pecaOriginal.artefinalUrl).toBe(original.artefinalUrl)

    // comentário gravado (autor/texto/timestamp)
    expect(repo.comentarios).toHaveLength(1)
    expect(repo.comentarios[0]).toMatchObject({
      pecaId: 42,
      autor: "Alexandre",
      texto: FEEDBACK,
    })
    expect(repo.comentarios[0]?.criadoEm).toBeInstanceOf(Date)

    // job de regeneração: prompt contém a recusa; chave canônica peca+rev
    expect(saida.jobId).not.toBeNull()
    const job = (await fila.obterJob(saida.jobId!))!
    expect(job.status).toBe("fila")
    expect(job.tipo).toBe("imagem") // formato arte → imagem
    expect(job.rev).toBe(2)
    // vínculo com o brief na fila (JobFila não projeta briefId/prompt; a
    // consulta é por brief e o prompt vive em `jobs.logs.entrada`/contexto)
    const jobsDoBrief = await fila.listarPorBrief(original.briefId)
    expect(jobsDoBrief.map((j) => j.id)).toContain(saida.jobId)
    const detalhe = jobs.ver(saida.jobId!)!
    expect(detalhe.detalhe.prompt).toContain(FEEDBACK)
    expect(detalhe.detalhe.prompt).toContain("gato astronauta") // prompt-base preservado
    expect(detalhe.detalhe.entrada).toMatchObject({
      pecaId: saida.pecaDerivadaId,
      rev: 2,
      correcao: { comentario: FEEDBACK, pecaOrigemId: 42 },
    })

    // auditoria: exatamente 1 `peca_recusada` da original, payload com a derivada
    expect(repo.auditoria).toHaveLength(1)
    expect(repo.auditoria[0]).toMatchObject({
      ator: "Alexandre",
      acao: ACAO_PECA_RECUSADA,
      entidade: "pecas",
      entidadeId: 42,
    })
    expect(repo.auditoria[0]?.payload).toMatchObject({
      rev: 1,
      pecaDerivadaId: saida.pecaDerivadaId,
      novaRev: 2,
    })
  })

  it("formato de vídeo → job de regeneração tipo `roteiro`", async () => {
    const { controller, fila } = await cenario([
      pecaFixtura({ id: 5, formato: "short", artefinalUrl: null }),
    ])
    const saida = await controller.recusar(PROJETO, USUARIO, {
      pecaId: 5,
      comentario: "refazer o gancho dos 3 primeiros segundos",
    })
    const job = await fila.obterJob(saida.jobId!)
    expect(job?.tipo).toBe("roteiro")
  })

  it("peça fora do gate → 409; inexistente → 404; sem efeitos", async () => {
    const { repo, controller } = await cenario([
      pecaFixtura({ id: 8, status: "aprovada" }),
    ])
    await expect(
      controller.recusar(PROJETO, USUARIO, { pecaId: 8, comentario: "muda isso" }),
    ).rejects.toBeInstanceOf(ConflictException)
    await expect(
      controller.recusar(PROJETO, USUARIO, { pecaId: 999, comentario: "muda isso" }),
    ).rejects.toBeInstanceOf(NotFoundException)
    expect(repo.pecas.size).toBe(1)
    expect(repo.auditoria).toHaveLength(0)
  })

  it("duas recusas seguidas: rev nunca sobrescreve (1→2→3, origens encadeadas)", async () => {
    const { repo, controller } = await cenario([pecaFixtura({ id: 1 })])
    const r1 = await controller.recusar(PROJETO, USUARIO, {
      pecaId: 1,
      comentario: "primeira recusa",
    })
    // a derivada nasce `fila`; para recusar de novo precisa chegar `pronta`
    repo.pecas.get(r1.pecaDerivadaId)!.status = "pronta"
    const r2 = await controller.recusar(PROJETO, USUARIO, {
      pecaId: r1.pecaDerivadaId,
      comentario: "segunda recusa",
    })
    expect(repo.pecas.get(r1.pecaDerivadaId)?.rev).toBe(2)
    expect(repo.pecas.get(r2.pecaDerivadaId)?.rev).toBe(3)
    expect(repo.pecas.get(r2.pecaDerivadaId)?.pecaOrigemId).toBe(r1.pecaDerivadaId)
    // cada recusa anotou a sua — trilha append-only
    expect(repo.auditoria.filter((a) => a.acao === ACAO_PECA_RECUSADA)).toHaveLength(2)
  })
})

// ── 3. auto_publish_allowed (REQ-F-018/019, REQ-D-006) ─────────────────────

describe("auto-publish — REQ-F-018/019", () => {
  it("novas peças nascem com auto_publish_allowed=false (schema + migration + derivada)", async () => {
    const raiz = process.cwd()
    const schema = readFileSync(
      join(raiz, "projects", "marketingglobal", "schema.ts"),
      "utf8",
    )
    const migration = readFileSync(
      join(
        raiz,
        "projects",
        "marketingglobal",
        "migrations",
        "0000_naive_ozymandias.sql",
      ),
      "utf8",
    )
    expect(schema).toMatch(/autoPublishAllowed[^]+?\.default\(false\)/)
    expect(migration).toMatch(
      /`auto_publish_allowed` boolean NOT NULL DEFAULT false/,
    )

    // e a derivada da recusa nasce false mesmo se a original estava liberada
    const { repo, controller } = await cenario([
      pecaFixtura({ id: 1, autoPublishAllowed: true }),
    ])
    const saida = await controller.recusar(PROJETO, USUARIO, {
      pecaId: 1,
      comentario: "ajustar enquadramento",
    })
    expect(repo.pecas.get(saida.pecaDerivadaId)?.autoPublishAllowed).toBe(false)
  })

  it("admin altera → grava e audita (liga e desliga); sem peça → 404", async () => {
    const { repo, controller } = await cenario([pecaFixtura({ id: 1 })])

    await controller.autoPublish(PROJETO, USUARIO, { pecaId: 1, ativo: true })
    expect(repo.pecas.get(1)?.autoPublishAllowed).toBe(true)

    await controller.autoPublish(PROJETO, USUARIO, { pecaId: 1, ativo: false })
    expect(repo.pecas.get(1)?.autoPublishAllowed).toBe(false)

    const logs = repo.auditoria.filter((a) => a.acao === ACAO_AUTO_PUBLISH_ALTERADO)
    expect(logs).toHaveLength(2)
    expect(logs[0]?.payload).toMatchObject({ autoPublishAllowed: true, anterior: false })
    expect(logs[1]?.payload).toMatchObject({ autoPublishAllowed: false, anterior: true })

    await expect(
      controller.autoPublish(PROJETO, USUARIO, { pecaId: 777, ativo: true }),
    ).rejects.toBeInstanceOf(NotFoundException)
    // booleano estrito: nada de "true"/1
    await expect(
      controller.autoPublish(PROJETO, USUARIO, { pecaId: 1, ativo: "true" }),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it("rota admin-only: RolesGuard real bloqueia gerente/operador e deixa admin", async () => {
    const guard = new RolesGuard(new Reflector())
    const handler = (
      AprovacaoController.prototype as never as Record<string, unknown>
    )["autoPublish"] as object
    for (const perfil of ["gerente", "operador", "visualizador"] as const) {
      // canActivate é síncrono no RolesGuard — bloqueio é throw imediato.
      expect(() =>
        guard.canActivate(
          new CtxFake(handler, AprovacaoController, {
            scope: { projeto: { perfil } },
          }) as never,
        ),
      ).toThrow(ForbiddenException)
    }
    expect(
      guard.canActivate(
        new CtxFake(handler, AprovacaoController, {
          scope: { projeto: { perfil: "admin" } },
        }) as never,
      ),
    ).toBe(true)

    // @Roles("admin") EXCLUSIVO da rota; classe libera aprovar/recusar p/ admin|gerente
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(["admin"])
    expect(Reflect.getMetadata(ROLES_KEY, AprovacaoController)).toEqual([
      "admin",
      "gerente",
    ])
  })

  it("controller protegido por JwtAuthGuard + ProjectScopeGuard + RolesGuard", () => {
    const guards =
      (Reflect.getMetadata("__guards__", AprovacaoController) as unknown[]) ?? []
    expect(guards).toEqual(
      expect.arrayContaining([JwtAuthGuard, ProjectScopeGuard, RolesGuard]),
    )
  })

  it("app.module registra AprovacaoModule ANTES de CrudModule (anti-shadowing :slug/:resource)", () => {
    // A ordem de `imports:` em AppModule define a ordem de registro das rotas
    // no Express; `/api/:slug/:resource` do CrudModule sombrearia /api/aprovacao/*.
    const fonte = readFileSync(
      resolve(process.cwd(), "apps/api/src/app.module.ts"),
      "utf8",
    )
    const bloco = fonte.slice(fonte.indexOf("@Module("))
    const iAprov = bloco.indexOf("AprovacaoModule,")
    const iCrud = bloco.indexOf("CrudModule,")
    expect(iAprov).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iAprov).toBeLessThan(iCrud)
  })
})

// ── 4. audit_log imutável (REQ-NF-006) ─────────────────────────────────────

describe("audit_log append-only — REQ-NF-006", () => {
  const ARQUIVOS = [
    "apps/api/src/modules/aprovacao/aprovacao.repositorio.ts",
    "apps/api/src/modules/aprovacao/aprovacao.service.ts",
    "apps/api/src/modules/aprovacao/aprovacao.controller.ts",
    "apps/api/src/modules/aprovacao/aprovacao.module.ts",
    "apps/api/src/common/logs/audit-sql.ts",
    "apps/api/src/modules/orquestrador/guardrails-worker.ts",
  ] as const
  it("nenhuma fonte do gate escreve UPDATE/DELETE em audit_log", () => {
    for (const rel of ARQUIVOS) {
      const fonte = readFileSync(resolve(process.cwd(), rel), "utf8")
      expect(fonte, rel).not.toMatch(/UPDATE\s+`?audit_log`?/i)
      expect(fonte, rel).not.toMatch(/DELETE\s+FROM\s+`?audit_log`?/i)
    }
  })

  it("helper compartilhado é INSERT parametrizado (extraído de guardrails-worker)", () => {
    expect(SQL_INSERIR_AUDIT_LOG).toMatch(/INSERT INTO audit_log/i)
    expect(SQL_INSERIR_AUDIT_LOG).not.toMatch(/UPDATE|DELETE/i)
    expect(SQL_INSERIR_AUDIT_LOG).toContain("(?, ?, ?, ?, ?)")
    const worker = readFileSync(
      resolve(
        process.cwd(),
        "apps/api/src/modules/orquestrador/guardrails-worker.ts",
      ),
      "utf8",
    )
    expect(worker).toContain("SQL_INSERIR_AUDIT_LOG")
    expect(worker).not.toMatch(/const SQL_INSERIR_AUDIT = `/)
  })

  it("repositório em memória só anexa (API de escrita não expõe mutação da trilha)", () => {
    const repo = new RepositorioAprovacaoMemoria()
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(repo))).not.toContain(
      "removerAudit",
    )
    const proto = Object.getPrototypeOf(repo) as Record<string, unknown>
    const nomes = Object.getOwnPropertyNames(proto)
    // toda escrita de auditoria é `registrarAudit` (INSERT); não há par
    // equivalente de update/delete em nenhum nome público.
    for (const nome of nomes) {
      expect(nome, nome).not.toMatch(/(update|delete|remover|apagar).*audit/i)
      expect(nome, nome).not.toMatch(/audit.*(update|delete)/i)
    }
  })
})
