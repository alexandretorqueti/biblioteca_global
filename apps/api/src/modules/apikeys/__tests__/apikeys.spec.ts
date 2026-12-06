// @vitest-environment node
/**
 * Spec de aceite — modelo de API key de serviço (tarefa macro #11,
 * posição 12/14, subtarefa 1; UC-10/REQ-NF-007/REQ-F-003).
 *
 * Criterião a criterião, sem MySQL (repositório `api_keys` em memória +
 * CofreService REAL com RepositorioCofreMemoria — mesmo padrão de
 * contas.spec, incluindo a cifra AES-256-GCM de verdade):
 *
 * 1. Criar: token em texto puro retornado UMA única vez; a linha guarda só
 *    o SHA-256 (hashDeToken) e o ponteiro `apikey/<id>/token`; a cópia
 *    cifrada vai ao cofre via CofreService.
 * 2. Canary: nenhuma leitura posterior (GET/list/revogar), nenhum storage
 *    (dump do repositório, dump do cofre) e nenhum log (Logger espionado)
 *    contém o token; o hash também não sai por rota.
 * 3. Rotação: token anterior invalidado imediatamente (buscarPorTokenHash do
 *    hash velho → null), cofre versao+1, resposta traz só o token novo.
 * 4. Revogação: soft (`ativo=false`, `revogadoAt`), exige admin; criar/
 *    rotacionar aceitam admin/gerente (RolesGuard real sobre metadados).
 * 5. Auditoria: toda operação de key grava linha em audit_log com ator
 *    identificado e payload de metadados (nunca token/hash).
 * 6. Registro: guards no controller, ApiKeysModule ANTES do CrudModule,
 *    AuthModule+CofreModule importados e veto de `api_keys` no CRUD
 *    genérico (extensão de escopo marketingglobal).
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { SQL_INSERIR_AUDIT_LOG } from "../../../common/logs/audit-sql"
import type { EnvService } from "../../../config/env.service"
import { CofreCrypto } from "../../cofre/cofre-crypto"
import { CofreService } from "../../cofre/cofre.service"
import { RepositorioCofreMemoria } from "../../cofre/cofre-repositorio"
import { MarketingglobalEscopo } from "../../crud/escopo/marketingglobal.escopo"
import { ApiKeysController } from "../apikeys.controller"
import {
  ApiKeysService,
  chaveApiKey,
  gerarToken,
  hashDeToken,
  TOKEN_PREFIX,
} from "../apikeys.service"
import {
  ACAO_APIKEY_CRIADA,
  ACAO_APIKEY_REVOGADA,
  ACAO_APIKEY_ROTACIONADA,
  ENTIDADE_API_KEYS,
  RepositorioApiKeysMemoria,
  ResolvedorApiKeysMemoria,
} from "../apikeys.repositorio"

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

const CHAVE_HEX = "0f".repeat(32) // 64 hex chars = 32 bytes (formato COFRE_ENCRYPTION_KEY)

function montar() {
  const repoKeys = new RepositorioApiKeysMemoria()
  const repoCofre = new RepositorioCofreMemoria()
  const env = {
    cofreEncryptionKey: CHAVE_HEX,
    cofreEncryptionKeyAnterior: "",
  } as unknown as EnvService
  const cofre = new CofreService(new CofreCrypto(env), {
    paraProjeto: async () => repoCofre,
  })
  const service = new ApiKeysService(cofre, new ResolvedorApiKeysMemoria(repoKeys))
  const controller = new ApiKeysController(service)
  return { repoKeys, repoCofre, cofre, service, controller }
}

/** Espiona todo o log do processo durante o bloco (canary de Logger). */
async function semLogComSegredo<T>(fn: () => Promise<T>, segredos: string[]): Promise<T> {
  const chamadas: string[] = []
  const alvos = ["log", "warn", "error", "debug", "verbose"] as const
  const spies = alvos.map((m) =>
    vi.spyOn(Logger.prototype, m).mockImplementation((...args: unknown[]) => {
      chamadas.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
    }),
  )
  let saida: T
  try {
    saida = await fn()
  } finally {
    for (const s of spies) s.mockRestore()
  }
  const tudo = chamadas.join("\n")
  for (const segredo of segredos) expect(tudo).not.toContain(segredo)
  return saida
}

/** Nenhuma string serializável do objeto contém nenhum dos segredos. */
function semSegredoNoObjeto(objeto: unknown, segredos: string[]): void {
  const serializado = JSON.stringify(objeto, (_k, v) =>
    v instanceof Date ? v.toISOString() : v,
  )
  for (const segredo of segredos) expect(serializado).not.toContain(segredo)
}

// ── 1. criação: valor uma única vez, storage só hash + ponteiro ─────────────

describe("criar api key", () => {
  it("retorna o token uma única vez; linha guarda só SHA-256 e ponteiro do cofre", async () => {
    const { controller, repoKeys, repoCofre } = montar()
    const saida = await semLogComSegredo(
      () => controller.criar(PROJETO, USUARIO, { label: "Produtor (agente)", escopos: ["briefs:criar"] }),
      [],
    )
    expect(saida.token).toMatch(/^mg_[0-9a-f]{64}$/)
    expect(saida.apiKey.label).toBe("Produtor (agente)")
    expect(saida.apiKey.escopos).toEqual(["briefs:criar"])
    expect(saida.apiKey.ativo).toBe(true)
    expect(saida.apiKey.revogadoAt).toBeNull()
    expect(saida.apiKey.chaveRef).toBe(chaveApiKey(saida.apiKey.id))

    // Resposta pública não tem campo de hash nem de valor além do token.
    expect(Object.keys(saida.apiKey)).not.toContain("tokenHash")
    expect(saida).not.toHaveProperty("tokenHash")

    // Storage: linha com SHA-256 do token (nunca o valor); cofre com cifra.
    const linha = repoKeys.dump()[0]!
    expect(linha.tokenHash).toBe(hashDeToken(saida.token))
    expect(linha.tokenHash).not.toBe(saida.token)
    expect(repoKeys.dump().some((l) => JSON.stringify(l).includes(saida.token))).toBe(false)
    const cifra = repoCofre.dump()[0]!
    expect(cifra.chave).toBe(`apikey/${String(saida.apiKey.id)}/token`)
    expect(cifra.valorEncrypted).not.toContain(saida.token)
    expect(cifra.algoritmo).toBe("aes-256-gcm")

    // Auditoria da operação, com ator identificado e sem segredo no payload.
    expect(repoKeys.auditoria).toHaveLength(1)
    expect(repoKeys.auditoria[0]).toMatchObject({
      ator: "Alexandre",
      acao: ACAO_APIKEY_CRIADA,
      entidade: ENTIDADE_API_KEYS,
      entidadeId: saida.apiKey.id,
    })
    semSegredoNoObjeto(repoKeys.auditoria, [saida.token])
  })

  it("label/escopos inválidos → 400 com mensagem estática (sem eco)", async () => {
    const { controller, repoKeys } = montar()
    const CANARY_L = "rótulo-que-nao-deve-ecoar-".repeat(10)
    await expect(controller.criar(PROJETO, USUARIO, {})).rejects.toBeInstanceOf(BadRequestException)
    await expect(controller.criar(PROJETO, USUARIO, { label: "   " })).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(controller.criar(PROJETO, USUARIO, { label: CANARY_L })).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(
      controller.criar(PROJETO, USUARIO, { label: "ok", escopos: ["SCOPES INVALIDOS!!"] }),
    ).rejects.toThrow(/Escopos inválidos/)
    await expect(
      controller.criar(PROJETO, USUARIO, { label: "ok", escopos: "briefs:criar" }),
    ).rejects.toBeInstanceOf(BadRequestException)
    try {
      await controller.criar(PROJETO, USUARIO, { label: CANARY_L })
    } catch (e) {
      expect(e instanceof Error ? e.message : String(e)).not.toContain(CANARY_L)
    }
    expect(repoKeys.dump()).toHaveLength(0)
    expect(repoKeys.auditoria).toHaveLength(0)
  })

  it("escopos omitidos → []; duplicados são deduplicados", async () => {
    const { controller } = montar()
    const a = await controller.criar(PROJETO, USUARIO, { label: "sem escopos" })
    expect(a.apiKey.escopos).toEqual([])
    const b = await controller.criar(PROJETO, USUARIO, {
      label: "dups",
      escopos: ["jobs:ler", "jobs:ler"],
    })
    expect(b.apiKey.escopos).toEqual(["jobs:ler"])
  })
})

// ── 2. canário: leitura nenhuma devolve o valor ─────────────────────────────

describe("canário de segredo", () => {
  it("listar/revogar/dumps/logs jamais contêm o token; hash também não sai por rota", async () => {
    const { controller, repoKeys, repoCofre } = montar()
    const criacao = await controller.criar(PROJETO, USUARIO, { label: "Produtor", escopos: ["briefs:criar"] })
    const tokens = [criacao.token]

    const lista = await semLogComSegredo(() => controller.listar(PROJETO), tokens)
    semSegredoNoObjeto(lista, tokens)
    expect(lista[0]!.chaveRef).toBe(chaveApiKey(criacao.apiKey.id))

    // Storage: repositório só conhece hashes; cofre só ciphertext.
    for (const linha of repoKeys.dump()) {
      for (const t of tokens) {
        expect(JSON.stringify(linha)).not.toContain(t)
        expect(linha.tokenHash).toMatch(/^[0-9a-f]{64}$/) // hash puro, nunca "mg_…"
      }
    }
    for (const entrada of repoCofre.dump()) {
      for (const t of tokens) expect(entrada.valorEncrypted).not.toContain(t)
    }

    const revogacao = await semLogComSegredo(
      () => controller.revogar(PROJETO, USUARIO, String(criacao.apiKey.id)),
      tokens,
    )
    semSegredoNoObjeto(revogacao.apiKey, tokens)
    expect(revogacao.apiKey.chaveRef).toBe(chaveApiKey(criacao.apiKey.id))
  })

  it("hashDeToken/gerarToken: SHA-256 hex de 64 chars; token aleatório alta entropia", () => {
    const t = gerarToken()
    expect(t.startsWith(TOKEN_PREFIX)).toBe(true)
    expect(hashDeToken(t)).toMatch(/^[0-9a-f]{64}$/)
    expect(gerarToken()).not.toBe(t)
  })
})

// ── 3. rotação invalida a anterior imediatamente ────────────────────────────

describe("rotacionar api key", () => {
  it("novo token substitui o hash na hora; cofre incrementa versão; auditoria grava", async () => {
    const { controller, repoKeys, repoCofre } = montar()
    const antiga = await controller.criar(PROJETO, USUARIO, { label: "Produtor", escopos: ["briefs:criar"] })
    const hashVelho = hashDeToken(antiga.token)

    const rot = await semLogComSegredo(
      () => controller.rotacionar(PROJETO, USUARIO, String(antiga.apiKey.id)),
      [antiga.token],
    )
    expect(rot.token).not.toBe(antiga.token)
    expect(rot.token).toMatch(/^mg_[0-9a-f]{64}$/)
    expect(rot.segredo.versao).toBe(2)
    semSegredoNoObjeto(rot.apiKey, [antiga.token, rot.token])

    // Invalidação IMEDIATÁRIA: o hash antigo não casa com nenhuma linha.
    expect(await repoKeys.buscarPorTokenHash(hashVelho)).toBeNull()
    const atual = await repoKeys.buscarPorTokenHash(hashDeToken(rot.token))
    expect(atual?.id).toBe(antiga.apiKey.id)
    expect(atual?.revogadoAt).toBeNull()

    expect(repoCofre.dump()[0]!.valorEncrypted).not.toContain(antiga.token)
    expect(repoKeys.auditoria.map((a) => a.acao)).toEqual([ACAO_APIKEY_CRIADA, ACAO_APIKEY_ROTACIONADA])
    expect(repoKeys.auditoria[1]).toMatchObject({
      ator: "Alexandre",
      entidade: ENTIDADE_API_KEYS,
      entidadeId: antiga.apiKey.id,
    })
    semSegredoNoObjeto(repoKeys.auditoria[1], [antiga.token, rot.token])
  })

  it("key inexistente → 404; key revogada → 409; id inválido → 400", async () => {
    const { controller } = montar()
    await expect(controller.rotacionar(PROJETO, USUARIO, "99")).rejects.toBeInstanceOf(
      NotFoundException,
    )
    await expect(controller.rotacionar(PROJETO, USUARIO, "zero")).rejects.toBeInstanceOf(
      BadRequestException,
    )
    const criada = await controller.criar(PROJETO, USUARIO, { label: "vai revogar" })
    await controller.revogar(PROJETO, USUARIO, String(criada.apiKey.id))
    await expect(
      controller.rotacionar(PROJETO, USUARIO, String(criada.apiKey.id)),
    ).rejects.toBeInstanceOf(ConflictException)
  })
})

// ── 4. revogação (soft) ─────────────────────────────────────────────────────

describe("revogar api key", () => {
  it("soft-delete: ativo=false + revogadoAt; hash permanece na linha inativa; auditoria grava", async () => {
    const { controller, repoKeys } = montar()
    const criada = await controller.criar(PROJETO, USUARIO, { label: "Produtor", escopos: ["briefs:criar"] })
    const saida = await semLogComSegredo(
      () => controller.revogar(PROJETO, USUARIO, String(criada.apiKey.id)),
      [criada.token],
    )
    expect(saida.apiKey.ativo).toBe(false)
    expect(saida.apiKey.revogadoAt).toBeInstanceOf(Date)
    const linha = repoKeys.dump()[0]!
    expect(linha.ativo).toBe(false)
    expect(linha.revogadoAt).not.toBeNull()
    // A cópia cifrada no cofre PERMANECE (órfã — mesma decisão de contas).
    expect(repoKeys.auditoria[1]).toMatchObject({
      acao: ACAO_APIKEY_REVOGADA,
      entidade: ENTIDADE_API_KEYS,
      entidadeId: criada.apiKey.id,
    })
    expect(repoKeys.auditoria[1]!.payload?.chave_orfa).toBe(chaveApiKey(criada.apiKey.id))
  })

  it("dupla revogação → 409; inexistente → 404; sem efeito na segunda", async () => {
    const { controller, repoKeys } = montar()
    await expect(controller.revogar(PROJETO, USUARIO, "99")).rejects.toBeInstanceOf(
      NotFoundException,
    )
    const criada = await controller.criar(PROJETO, USUARIO, { label: "x" })
    await controller.revogar(PROJETO, USUARIO, String(criada.apiKey.id))
    await expect(
      controller.revogar(PROJETO, USUARIO, String(criada.apiKey.id)),
    ).rejects.toBeInstanceOf(ConflictException)
    expect(repoKeys.auditoria).toHaveLength(2) // criar + revogar (nada na recusa)
  })
})

// ── 5. guards, papéis e registro ────────────────────────────────────────────

/** Executação de contexto falsa p/ o RolesGuard real (padrão contas.spec). */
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

describe("guards, papéis e registro", () => {
  it("controller protegido por JwtAuthGuard + ProjectScopeGuard + RolesGuard", () => {
    const guards = (Reflect.getMetadata("__guards__", ApiKeysController) as unknown[]) ?? []
    expect(guards).toEqual(
      expect.arrayContaining([JwtAuthGuard, ProjectScopeGuard, RolesGuard]),
    )
  })

  it("criação/rotação aceitam admin|gerente; revogação exige admin", () => {
    expect(Reflect.getMetadata(ROLES_KEY, ApiKeysController.prototype.criar)).toEqual([
      "admin",
      "gerente",
    ])
    expect(
      Reflect.getMetadata(ROLES_KEY, ApiKeysController.prototype.rotacionar),
    ).toEqual(["admin", "gerente"])
    expect(Reflect.getMetadata(ROLES_KEY, ApiKeysController.prototype.listar)).toEqual([
      "admin",
      "gerente",
    ])
    expect(Reflect.getMetadata(ROLES_KEY, ApiKeysController.prototype.revogar)).toEqual([
      "admin",
    ])

    const guard = new RolesGuard(new Reflector())
    const req = (perfil: string) => ({ scope: { projeto: { perfil } } })
    // gerente: cria/rotaciona ok, revoga NÃO
    expect(
      guard.canActivate(
        new CtxFake(ApiKeysController.prototype.criar, ApiKeysController, req("gerente")) as never,
      ),
    ).toBe(true)
    expect(() =>
      guard.canActivate(
        new CtxFake(ApiKeysController.prototype.revogar, ApiKeysController, req("gerente")) as never,
      ),
    ).toThrow(ForbiddenException)
    // operador: nenhuma gestão
    for (const handler of [
      ApiKeysController.prototype.listar,
      ApiKeysController.prototype.criar,
      ApiKeysController.prototype.revogar,
    ]) {
      expect(() =>
        guard.canActivate(new CtxFake(handler, ApiKeysController, req("operador")) as never),
      ).toThrow(ForbiddenException)
    }
    // admin: tudo
    expect(
      guard.canActivate(
        new CtxFake(ApiKeysController.prototype.revogar, ApiKeysController, req("admin")) as never,
      ),
    ).toBe(true)
  })

  it("app.module registra ApiKeysModule ANTES do CrudModule; módulo importa Auth+Cofre", () => {
    const app = readFileSync(resolve(process.cwd(), "apps/api/src/app.module.ts"), "utf8")
    const bloco = app.slice(app.indexOf("@Module("))
    const iKeys = bloco.indexOf("ApiKeysModule,")
    const iCrud = bloco.indexOf("CrudModule,")
    expect(iKeys).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iKeys).toBeLessThan(iCrud)

    const mod = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/apikeys/apikeys.module.ts"),
      "utf8",
    )
    expect(mod).toContain('from "../auth/auth.module"')
    expect(mod).toContain('from "../cofre/cofre.module"')
    expect(mod).toContain("imports: [AuthModule, CofreModule]")
  })

  it("CRUD genérico é vetado para api_keys em qualquer operação (sem bypass)", () => {
    const escopo = new MarketingglobalEscopo()
    for (const operacao of ["create", "update", "delete"] as const) {
      expect(escopo.operacaoBloqueada("api_keys", operacao)).toMatch(/apikeys/)
    }
    // Sanidade: entidades normais seguem livres da barreira de keys.
    expect(escopo.operacaoBloqueada("briefs", "create")).toBeUndefined()
  })

  it("auditoria só via helper canônico (INSERT) — sem UPDATE/DELETE na fonte do módulo", () => {
    expect(SQL_INSERIR_AUDIT_LOG).toMatch(/INSERT INTO audit_log/i)
    for (const arquivo of [
      "apikeys.repositorio.ts",
      "apikeys.service.ts",
      "apikeys.controller.ts",
      "apikeys.module.ts",
    ]) {
      const fonte = readFileSync(
        resolve(process.cwd(), "apps/api/src/modules/apikeys", arquivo),
        "utf8",
      )
      expect(fonte).not.toMatch(/UPDATE\s+audit_log/i)
      expect(fonte).not.toMatch(/DELETE\s+FROM\s+audit_log/i)
    }
  })
})
