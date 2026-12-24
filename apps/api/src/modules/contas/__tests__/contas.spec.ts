// @vitest-environment node
/**
 * Spec de aceite — módulo `contas` (macro #11, "Contas e canais",
 * subtarefa 1; REQ-F-027/REQ-F-028, REQ-NF-001).
 *
 * Criterião a criterião, sem MySQL (repositório de contas em memória +
 * CofreService REAL com RepositorioCofreMemoria — mesmo padrão de
 * `cofre.controller.spec.ts`, incluindo a cifra AES-256-GCM de verdade):
 *
 * 1. Conectar: segredo gravado SOMENTE via CofreService (chave canônica
 *    `conta/<id>/oauth`), conta recebe credencialRef=ponteiro,
 *    statusCredencial=conectada, verificadoEm=now; resposta = metadados do
 *    segredo + conta SEM segredo.
 * 2. Canary: nenhum response, log (Logger espionado) ou linha de audit_log
 *    contém o valor do segredo; a cifra persistida também não.
 * 3. Desconectar: statusCredencial=desconectada, credencialRef=null,
 *    verificadoEm=now, auditoria `conta_desconectada`; a entrada órfã no
 *    cofre PERMANECE (decisão registrada — expurgo é da t13).
 * 4. Multi-conta: duas contas do mesmo tipo coexistem com `conta/1/oauth` e
 *    `conta/2/oauth` independentes (valores distintos, sem colisão).
 * 5. Higiene de erro: mensagem nunca serializa o body (padrão
 *    `corpoSegredos`); conta inexistente → 404 sem nenhum efeito.
 * 6. Guards/admin-only/ordem: JwtAuthGuard+ProjectScopeGuard+RolesGuard,
 *    `@Roles("admin")`, RolesGuard real bloqueia gerente; ContasModule antes
 *    do CrudModule e com AuthModule importado (scan estático do app.module —
 *    o grafo completo é do app-module-di.spec).
 * 7. Guard-rail H1 (tarefa p17-1350): `conectar` RECUSA credencial manual
 *    para canalTipo=youtube com 400 estático (YouTube conecta somente via
 *    OAuth) — sem nenhum efeito colateral em cofre/conta/auditoria.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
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
import { ContasController } from "../contas.controller"
import { ContasService } from "../contas.service"
import {
  ACAO_CONTA_CONECTADA,
  ACAO_CONTA_DESCONECTADA,
  ENTIDADE_CONTAS,
  RepositorioContasMemoria,
  ResolvedorContasMemoria,
  type LinhaConta,
} from "../contas.repositorio"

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

const CHAVE_HEX = "a7".repeat(32)
const CANARY = "CANAR…9f3e"
const CANARY_JSON = "CANAR…7b2c"

function contaFixtura(par: Partial<LinhaConta> & { id: number }): LinhaConta {
  return {
    // Default não-youtube: após o guard-rail H1 (p17-1350) conta youtube não
    // conecta por credencial manual, e os fluxos genéricos deste spec rodam
    // com canal que ainda aceita a via manual da fase v1.
    canalTipo: "instagram",
    label: `Conta ${String(par.id)}`,
    scopes: null,
    statusCredencial: null,
    verificadoEm: null,
    credencialRef: null,
    ...par,
  }
}

function montar(seed: LinhaConta[]) {
  const repoContas = new RepositorioContasMemoria(seed)
  const repoCofre = new RepositorioCofreMemoria()
  const env = {
    cofreEncryptionKey: CHAVE_HEX,
    cofreEncryptionKeyAnterior: "",
  } as unknown as EnvService
  const cofre = new CofreService(new CofreCrypto(env), {
    paraProjeto: async () => repoCofre,
  })
  const service = new ContasService(cofre, new ResolvedorContasMemoria(repoContas))
  const controller = new ContasController(service)
  return { repoContas, repoCofre, cofre, service, controller }
}

/** Espiona todo o log do processo durante o bloco (canary de Logger). */
async function semLogComSegredo<T>(fn: () => Promise<T>): Promise<T> {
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
  expect(tudo).not.toContain(CANARY)
  expect(tudo).not.toContain(CANARY_JSON)
  return saida
}

// ── 1. conectar: ponteiro + cofre, resposta sem segredo ────────────────────

describe("conectar — segredo só no cofre, conta recebe ponteiro", () => {
  it("grava via CofreService (conta/1/oauth) e seta ref/status/verificadoEm", async () => {
    const { controller, repoContas, repoCofre, cofre } = montar([contaFixtura({ id: 1 })])
    const agoraAntes = Date.now()
    const saida = await semLogComSegredo(() =>
      controller.conectar(PROJETO, USUARIO, "1", { credencial: CANARY }),
    )

    // Resposta: metadados do segredo + conta sem segredo.
    expect(saida.conta.credencialRef).toBe("conta/1/oauth")
    expect(saida.conta.statusCredencial).toBe("conectada")
    expect(saida.conta.verificadoEm).toBeInstanceOf(Date)
    expect((saida.conta.verificadoEm as Date).getTime()).toBeGreaterThanOrEqual(
      agoraAntes - 1_000,
    )
    expect(saida.segredo.chave).toBe("conta/1/oauth")
    expect(saida.segredo.algoritmo).toBe("aes-256-gcm")
    expect(saida.segredo.versao).toBe(1)
    expect(JSON.stringify(saida)).not.toContain(CANARY)

    // Cofre: UMA linha, cifrada (nunca plaintext no armazenamento).
    const linhas = repoCofre.dump()
    expect(linhas).toHaveLength(1)
    expect(linhas[0]!.chave).toBe("conta/1/oauth")
    expect(linhas[0]!.valorEncrypted).not.toContain(CANARY)
    expect(linhas[0]!.valorEncrypted).toMatch(/^[^:]+:[^:]+:[^:]+$/)
    // Round-trip server-side: o cofre decifra o valor exato (prova de que foi
    // gravado SOMENTE via CofreService).
    expect(await cofre.credencialConta(PROJETO.id, 1)).toBe(CANARY)

    // Tabela `contas`: só o ponteiro — nenhum campo com o valor.
    const gravada = repoContas.dump()[0]!
    expect(gravada.credencialRef).toBe("conta/1/oauth")
    expect(gravada.statusCredencial).toBe("conectada")
    expect(JSON.stringify(repoContas.dump())).not.toContain(CANARY)
  })

  it("auditoria: 1 linha conta_conectada em `contas` com metadados (sem segredo)", async () => {
    const { controller, repoContas } = montar([contaFixtura({ id: 1 })])
    await controller.conectar(PROJETO, USUARIO, "1", { credencial: CANARY })

    expect(repoContas.auditoria).toHaveLength(1)
    const evento = repoContas.auditoria[0]!
    expect(evento.acao).toBe(ACAO_CONTA_CONECTADA)
    expect(evento.entidade).toBe(ENTIDADE_CONTAS)
    expect(evento.entidadeId).toBe(1)
    expect(evento.ator).toBe("Alexandre")
    expect(evento.payload).toEqual({
      credencial_ref: "conta/1/oauth",
      status_credencial: "conectada",
      algoritmo: "aes-256-gcm",
      versao: 1,
    })
    expect(JSON.stringify(repoContas.auditoria)).not.toContain(CANARY)
  })

  it("credencial JSON OAuth (objeto) é cifrada inteira; resposta/log/audit sem canary", async () => {
    const corpo = {
      access_token: CANARY_JSON,
      refresh_token: CANARY,
      scope: "https://www.googleapis.com/auth/youtube.upload",
    }
    const { controller, repoContas, repoCofre, cofre } = montar([contaFixtura({ id: 1 })])

    const saida = await controller.conectar(PROJETO, USUARIO, "1", { credencial: corpo })
    expect(saida.conta.credencialRef).toBe("conta/1/oauth")
    expect(JSON.stringify(saida)).not.toContain(CANARY_JSON)
    expect(JSON.stringify(saida)).not.toContain(CANARY)
    expect(JSON.stringify(repoContas.auditoria)).not.toContain(CANARY_JSON)
    expect(repoCofre.dump()[0]!.valorEncrypted).not.toContain(CANARY_JSON)
    // Server-side: o ponteiro resolve o JSON completo, valor por valor.
    const resolvido = JSON.parse(await cofre.credencialConta(PROJETO.id, 1)) as typeof corpo
    expect(resolvido.access_token).toBe(CANARY_JSON)
    expect(resolvido.refresh_token).toBe(CANARY)
  })
})

// ── 1b. H1 (p17-1350): youtube recusa credencial manual — só OAuth ─────────

describe("conectar — youtube nunca aceita credencial manual (guard-rail H1)", () => {
  it("conta youtube + string arbitrária → 400 estático; cofre/conta/audit intactos", async () => {
    const { controller, repoContas, repoCofre } = montar([
      contaFixtura({ id: 1, canalTipo: "youtube" }),
    ])
    await expect(
      semLogComSegredo(() =>
        controller.conectar(PROJETO, USUARIO, "1", { credencial: CANARY }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      controller.conectar(PROJETO, USUARIO, "1", {
        credencial: "alexandre@exemplo.com / senha-de-email",
      }),
    ).rejects.toThrow(/^Conta YouTube conecta somente via OAuth$/)
    // Zero efeito colateral: nada cifrado, nada gravado, nada auditado — a
    // cena H1 (conectada falsa → expirada automática) fica impossível.
    expect(repoCofre.dump()).toHaveLength(0)
    expect(repoContas.auditoria).toHaveLength(0)
    const gravada = repoContas.dump()[0]!
    expect(gravada.credencialRef).toBeNull()
    expect(gravada.statusCredencial).toBeNull()
    expect(gravada.verificadoEm).toBeNull()
  })

  it("JSON OAuth forjado no body também é recusado (via legítima é o fluxo OAuth)", async () => {
    const { controller, repoCofre, repoContas } = montar([
      contaFixtura({ id: 2, canalTipo: "youtube" }),
    ])
    await expect(
      controller.conectar(PROJETO, USUARIO, "2", {
        credencial: { access_token: CANARY_JSON, refresh_token: CANARY },
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(repoCofre.dump()).toHaveLength(0)
    expect(repoContas.auditoria).toHaveLength(0)
  })

  it("normalização de canalTipo: \"YouTube \" e \" youtube\" também são recusados", async () => {
    const { controller, repoCofre } = montar([
      contaFixtura({ id: 3, canalTipo: "YouTube " }),
      contaFixtura({ id: 4, canalTipo: " youtube" }),
    ])
    await expect(
      controller.conectar(PROJETO, USUARIO, "3", { credencial: CANARY }),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      controller.conectar(PROJETO, USUARIO, "4", { credencial: CANARY }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(repoCofre.dump()).toHaveLength(0)
  })

  it("contraste: demais canais seguem conectando por credencial manual (fase v1)", async () => {
    const { controller, repoContas } = montar([contaFixtura({ id: 5 })])
    const saida = await controller.conectar(PROJETO, USUARIO, "5", { credencial: CANARY })
    expect(saida.conta.statusCredencial).toBe("conectada")
    expect(repoContas.dump()[0]!.credencialRef).toBe("conta/5/oauth")
  })
})

// ── 2. desconectar: ponteiro removido + EXPURGO da cifra (t13) ────────────

describe("desconectar — status/ponteiro/verificação, expurgo e auditoria", () => {
  it("seta desconectada + credencialRef=null + verificadoEm=now, expurga a cifra e audita", async () => {
    const { controller, repoContas, repoCofre, cofre } = montar([contaFixtura({ id: 1 })])
    await controller.conectar(PROJETO, USUARIO, "1", { credencial: CANARY })

    const antes = Date.now()
    const saida = await controller.desconectar(PROJETO, USUARIO, "1")

    expect(saida.conta.statusCredencial).toBe("desconectada")
    expect(saida.conta.credencialRef).toBeNull()
    expect(saida.conta.verificadoEm).toBeInstanceOf(Date)
    expect((saida.conta.verificadoEm as Date).getTime()).toBeGreaterThanOrEqual(antes - 1_000)
    expect(JSON.stringify(saida)).not.toContain(CANARY)

    const gravada = repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("desconectada")
    expect(gravada.credencialRef).toBeNull()

    // Auditoria append-only: segunda linha, sem conteúdo do segredo; a
    // `chave_expurgada` é o ponteiro (t13: o expurgo aconteceu aqui).
    expect(repoContas.auditoria).toHaveLength(2)
    const evento = repoContas.auditoria[1]!
    expect(evento.acao).toBe(ACAO_CONTA_DESCONECTADA)
    expect(evento.entidade).toBe(ENTIDADE_CONTAS)
    expect(evento.entidadeId).toBe(1)
    expect(evento.payload).toEqual({
      credencial_ref: null,
      status_credencial: "desconectada",
      chave_expurgada: "conta/1/oauth",
    })
    expect(JSON.stringify(repoContas.auditoria)).not.toContain(CANARY)

    // CRITÉRIO (t13): a cifra morre com a desconexão — nada recuperável.
    expect(repoCofre.dump()).toHaveLength(0)
    await expect(cofre.obter(1, "conta/1/oauth")).rejects.toThrow()
    await expect(cofre.credencialConta(1, 1)).rejects.toThrow()
    // Nem o token nem qualquer derivação (sha256) dele sobrevivem no banco.
    const sha256 = createHash("sha256").update(CANARY).digest("hex")
    const bruto = JSON.stringify(repoCofre.dump()) + JSON.stringify(repoContas.dump())
    expect(bruto).not.toContain(CANARY)
    expect(bruto).not.toContain(sha256)
  })

  it("cofre indisponível no expurgo: conta segue desconectada e a auditoria marca a órfã", async () => {
    const { controller, repoContas, repoCofre } = montar([contaFixtura({ id: 3 })])
    await controller.conectar(PROJETO, USUARIO, "3", { credencial: CANARY })
    const espiao = vi.spyOn(repoCofre, "expurgar").mockRejectedValue(new Error("cofre em manutenção"))

    const saida = await controller.desconectar(PROJETO, USUARIO, "3")

    expect(saida.conta.statusCredencial).toBe("desconectada")
    expect(saida.conta.credencialRef).toBeNull()
    expect(espiao).toHaveBeenCalledWith("conta/3/oauth")
    const payload = repoContas.auditoria[1]!.payload as Record<string, unknown>
    expect(payload).toEqual({
      credencial_ref: null,
      status_credencial: "desconectada",
      chave_orfa: "conta/3/oauth",
    })
    espiao.mockRestore()
  })

  it("desconectar conta nunca conectada é idempotente, não expurga nada nem inventa órfã", async () => {
    const { controller, repoContas, repoCofre } = montar([contaFixtura({ id: 4 })])
    const saida = await controller.desconectar(PROJETO, USUARIO, "4")
    expect(saida.conta.statusCredencial).toBe("desconectada")
    expect(saida.conta.credencialRef).toBeNull()
    expect(repoCofre.dump()).toHaveLength(0)
    expect(repoContas.auditoria[0]!.payload).not.toHaveProperty("chave_orfa")
    expect(repoContas.auditoria[0]!.payload).not.toHaveProperty("chave_expurgada")
  })
})

// ── 3. multi-conta: duas contas do mesmo tipo coexistem sem colisão ────────

describe("multi-conta — contas independentes no cofre", () => {
  it("conta/1/oauth e conta/2/oauth coexistem com valores independentes", async () => {
    const { controller, repoCofre, cofre } = montar([
      contaFixtura({ id: 1, label: "Canal A" }),
      contaFixtura({ id: 2, label: "Canal B" }),
    ])

    const s1 = await controller.conectar(PROJETO, USUARIO, "1", { credencial: CANARY })
    const corpoB = { access_token: CANARY_JSON, token_type: "Bearer" }
    const s2 = await controller.conectar(PROJETO, USUARIO, "2", { credencial: corpoB })

    expect(s1.conta.credencialRef).toBe("conta/1/oauth")
    expect(s2.conta.credencialRef).toBe("conta/2/oauth")
    expect(s2.conta.statusCredencial).toBe("conectada")

    // Duas chaves, nenhuma colisão; cada conta aponta para a própria.
    const chaves = repoCofre.dump().map((l) => l.chave).sort()
    expect(chaves).toEqual(["conta/1/oauth", "conta/2/oauth"])
    expect(await cofre.credencialConta(PROJETO.id, 1)).toBe(CANARY)
    expect(JSON.parse(await cofre.credencialConta(PROJETO.id, 2))).toMatchObject({
      access_token: CANARY_JSON,
    })

    // Reconexão da conta 1 é rotação no cofre (versao+1) — não afeta a 2.
    await controller.conectar(PROJETO, USUARIO, "1", { credencial: "novo-token-conta-1" })
    const pos = repoCofre.dump().find((l) => l.chave === "conta/1/oauth")!
    expect(pos.versao).toBe(2)
    expect(repoCofre.dump().find((l) => l.chave === "conta/2/oauth")!.versao).toBe(1)
  })
})

// ── 4. higiene de erros: mensagem nunca ecoa body/segredo ──────────────────

describe("validação — erro sem serializar o body", () => {
  it("body sem credencial (com canary noutro campo) → 400 estático sem eco", async () => {
    const { controller, repoContas, repoCofre } = montar([contaFixtura({ id: 1 })])
    await expect(
      controller.conectar(PROJETO, USUARIO, "1", { token_secreto: CANARY }),
    ).rejects.toBeInstanceOf(BadRequestException)
    // Nenhum efeito colateral com body inválido.
    expect(repoCofre.dump()).toHaveLength(0)
    expect(repoContas.auditoria).toHaveLength(0)
    expect(repoContas.dump()[0]!.credencialRef).toBeNull()
  })

  it("body não-objeto e id inválido → 400 com mensagem fixa", async () => {
    const { controller } = montar([contaFixtura({ id: 1 })])
    await expect(controller.conectar(PROJETO, USUARIO, "1", [CANARY])).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(
      controller.conectar(PROJETO, USUARIO, "abc", { credencial: CANARY }),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      controller.conectar(PROJETO, USUARIO, "1", { credencial: "   " }),
    ).rejects.toThrow(/Corpo esperado/)
  })

  it("conta inexistente → 404; resposta não contém o canary e cofre fica vazio", async () => {
    const { controller, repoCofre, repoContas } = montar([contaFixtura({ id: 1 })])
    await expect(
      controller.conectar(PROJETO, USUARIO, "99", { credencial: CANARY }),
    ).rejects.toBeInstanceOf(NotFoundException)
    await expect(controller.desconectar(PROJETO, USUARIO, "99")).rejects.toBeInstanceOf(
      NotFoundException,
    )
    expect(repoCofre.dump()).toHaveLength(0)
    expect(repoContas.auditoria).toHaveLength(0)
  })

  it("mensagem de erro nunca contém o valor da credencial", async () => {
    const { controller } = montar([contaFixtura({ id: 1 })])
    const erros: string[] = []
    for (const corpo of [{ credencial: 42 }, { credencial: [] }, {}, []] as unknown[]) {
      try {
        await controller.conectar(PROJETO, USUARIO, "1", corpo)
      } catch (e) {
        erros.push(e instanceof Error ? e.message : String(e))
      }
    }
    expect(erros.length).toBe(4)
    expect(erros.join("\n")).not.toContain(CANARY)
    // Mensagens 100% estáticas: nenhum eco do body (nem número, nem array).
    expect(erros.every((m) => !/42|\[\]|CANARY/.test(m))).toBe(true)
  })
})

// ── 5. guards, admin-only e ordem de registro ──────────────────────────────

/** Executação de contexto falsa p/ o RolesGuard real (padrão aprovacao.spec). */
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

describe("guards e registro", () => {
  it("controller protegido por JwtAuthGuard + ProjectScopeGuard + RolesGuard", () => {
    const guards = (Reflect.getMetadata("__guards__", ContasController) as unknown[]) ?? []
    expect(guards).toEqual(
      expect.arrayContaining([JwtAuthGuard, ProjectScopeGuard, RolesGuard]),
    )
  })

  it("admin-only: @Roles([admin]) no controller e nos handlers", () => {
    expect(Reflect.getMetadata(ROLES_KEY, ContasController)).toEqual(["admin"])
    expect(Reflect.getMetadata(ROLES_KEY, ContasController.prototype.conectar)).toEqual(["admin"])
    expect(Reflect.getMetadata(ROLES_KEY, ContasController.prototype.desconectar)).toEqual([
      "admin",
    ])
  })

  it("RolesGuard real bloqueia gerente/operador e deixa admin", () => {
    const guard = new RolesGuard(new Reflector())
    const req = (perfil: string) => ({ scope: { projeto: { perfil } } })
    for (const perfil of ["gerente", "operador"]) {
      expect(() =>
        guard.canActivate(
          new CtxFake(
            ContasController.prototype.conectar,
            ContasController,
            req(perfil),
          ) as never,
        ),
      ).toThrow(ForbiddenException)
    }
    expect(
      guard.canActivate(
        new CtxFake(
          ContasController.prototype.conectar,
          ContasController,
          req("admin"),
        ) as never,
      ),
    ).toBe(true)
  })

  it("app.module registra ContasModule ANTES do CrudModule; módulo importa AuthModule", () => {
    const app = readFileSync(resolve(process.cwd(), "apps/api/src/app.module.ts"), "utf8")
    const bloco = app.slice(app.indexOf("@Module("))
    const iContas = bloco.indexOf("ContasModule,")
    const iCrud = bloco.indexOf("CrudModule,")
    expect(iContas).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iContas).toBeLessThan(iCrud)

    const mod = readFileSync(
      resolve(process.cwd(), "apps/api/src/modules/contas/contas.module.ts"),
      "utf8",
    )
    expect(mod).toContain('from "../auth/auth.module"')
    expect(mod).toContain("AuthModule,")
  })

  it("auditoria só via helper canônico (INSERT) — sem UPDATE/DELETE na fonte do módulo", () => {
    expect(SQL_INSERIR_AUDIT_LOG).toMatch(/INSERT INTO audit_log/i)
    for (const arquivo of [
      "contas.repositorio.ts",
      "contas.service.ts",
      "contas.controller.ts",
      "contas.module.ts",
    ]) {
      const fonte = readFileSync(
        resolve(process.cwd(), "apps/api/src/modules/contas", arquivo),
        "utf8",
      )
      expect(fonte).not.toMatch(/UPDATE\s+audit_log|DELETE\s+FROM\s+audit_log/i)
      if (arquivo === "contas.repositorio.ts") {
        // A escrita de auditoria é SOMENTE o helper canônico (INSERT) —
        // SQL inline de audit_log na fonte do módulo é veto.
        expect(fonte).toContain("inserirAuditLog")
        expect(fonte).toContain('from "../../common/logs/audit-sql"')
        expect(fonte).not.toMatch(/INSERT\s+INTO\s+audit_log/i)
      }
    }
  })
})
