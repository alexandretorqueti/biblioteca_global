// @vitest-environment node
/**
 * Spec de aceite — teste de conexão genérico (macro #11, "Contas e canais",
 * subtarefa 2; REQ-F-027/REQ-F-028/REQ-NF-001).
 *
 * Criterião a criterião, sem MySQL e sem OAuth real (CofreService REAL com
 * RepositorioCofreMemoria + repositório de contas em memória — padrão da
 * subtarefa 1, cifra AES-256-GCM de verdade):
 *
 * 1. Expiração SIMULADA: conectada → expirada quando a credencial passa a
 *    ter `expiraEm` no passado; statusCredencial E verificadoEm atualizados.
 * 2. POST /contas/:id/teste-conexao grava statusCredencial+verificadoEm em
 *    TODOS os resultados (conectada/expirada/erro), inclusive na falha.
 * 3. Conta sem ponteiro (ou ponteiro órfão/ilegível) → `erro` com status
 *    persistido; o ponteiro não é tocado pelo teste.
 * 4. Duas contas do mesmo tipo no mesmo lote → status independentes.
 * 5. Canary: segredo ausente de resposta, erro, auditoria e logs do fluxo.
 * 6. Estrutura genérica: interface + registry multi-provider por canalTipo
 *   (específico vence curinga; t13 pluga sem refatorar), testador que lança
 *    exceção ou devolve status inválido vira `erro` persistido, e NENHUM código de
 *    OAuth real nos arquivos novos (scan estático).
 * 7. Tríade de guards + admin-only na rota; id inválido 400; conta 404.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { BadRequestException, ForbiddenException, Logger, NotFoundException } from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import type { EnvService } from "../../../config/env.service"
import { CofreCrypto } from "../../cofre/cofre-crypto"
import { RepositorioCofreMemoria } from "../../cofre/cofre-repositorio"
import { CofreService } from "../../cofre/cofre.service"
import { ContasController } from "../contas.controller"
import { ContasService } from "../contas.service"
import {
  ACAO_CONTA_TESTE_CONEXAO,
  ENTIDADE_CONTAS,
  RepositorioContasMemoria,
  ResolvedorContasMemoria,
  type LinhaConta,
} from "../contas.repositorio"
import {
  MOTIVO_FALHA_TESTADOR,
  MOTIVO_STATUS_INVALIDO,
  TesteConexaoService,
} from "../teste-conexao.service"
import { TesteConexaoController } from "../teste-conexao.controller"
import {
  MOTIVO_SEM_TESTADOR,
  RegistryDeTestadoresConexao,
  type TestadorConexao,
} from "../testadores/testador-conexao"
import {
  MOTIVO_EXPIRADA,
  MOTIVO_SEM_CREDENCIAL,
  TesterCredencial,
} from "../testadores/tester-credencial"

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
const NO_PASSADO = () => new Date(Date.now() - 86_400_000).toISOString()
const NO_FUTURO = () => new Date(Date.now() + 86_400_000).toISOString()
const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function contaFixtura(par: Partial<LinhaConta> & { id: number }): LinhaConta {
  return {
    // Default não-youtube: após o guard-rail H1 (p17-1350) conta youtube não
    // conecta por credencial manual; os seeds deste spec usam a via manual
    // genérica, que segue válida para os demais canais da fase v1.
    canalTipo: "instagram",
    label: `Conta ${String(par.id)}`,
    scopes: null,
    statusCredencial: null,
    verificadoEm: null,
    credencialRef: null,
    ...par,
  }
}

function montar(seed: LinhaConta[], testadores?: TestadorConexao[]) {
  const repoContas = new RepositorioContasMemoria(seed)
  const repoCofre = new RepositorioCofreMemoria()
  const env = {
    cofreEncryptionKey: CHAVE_HEX,
    cofreEncryptionKeyAnterior: "",
  } as unknown as EnvService
  const cofre = new CofreService(new CofreCrypto(env), {
    paraProjeto: async () => repoCofre,
  })
  const resolvedor = new ResolvedorContasMemoria(repoContas)
  const contas = new ContasService(cofre, resolvedor)
  const controllerContas = new ContasController(contas)
  const registry = new RegistryDeTestadoresConexao(
    testadores ?? [new TesterCredencial()],
  )
  const teste = new TesteConexaoService(cofre, resolvedor, registry)
  const controller = new TesteConexaoController(teste)
  return { repoContas, repoCofre, cofre, contas, controllerContas, registry, teste, controller }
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
  return saida
}

// ── 1. expiração simulada: conectada → expirada ────────────────────────────

describe("expiração simulada — TesterCredencial decide por expiraEm", () => {
  it("conectada com expiraEm futuro; vira expirada quando a credencial expira (status E verificadoEm atualizados)", async () => {
    const { controller, controllerContas, repoContas } = montar([contaFixtura({ id: 1 })])

    // Conecta JSON OAuth manual com expiraEm no futuro → teste: conectada.
    await controllerContas.conectar(PROJETO, USUARIO, "1", {
      credencial: { access_token: CANARY, expiraEm: NO_FUTURO() },
    })
    const primeira = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "1"),
    )
    expect(primeira.status).toBe("conectada")
    expect(primeira.motivo).toBeNull()
    expect(repoContas.dump()[0]!.statusCredencial).toBe("conectada")
    const verificado1 = (repoContas.dump()[0]!.verificadoEm as Date).getTime()

    // Reconecta com expiraEm no PASSADO (expiração simulada, sem OAuth) e o
    // próximo teste atualiza o par statusCredencial+verificadoEm.
    await dormir(5)
    await controllerContas.conectar(PROJETO, USUARIO, "1", {
      credencial: { access_token: CANARY, expiraEm: NO_PASSADO() },
    })
    const segunda = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "1"),
    )
    expect(segunda.status).toBe("expirada")
    expect(segunda.motivo).toBe(MOTIVO_EXPIRADA)

    const gravada = repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("expirada")
    expect((gravada.verificadoEm as Date).getTime()).toBeGreaterThan(verificado1)
    // Respostas nunca carregam o segredo.
    expect(JSON.stringify(primeira)).not.toContain(CANARY)
    expect(JSON.stringify(segunda)).not.toContain(CANARY)
  })

  it("token simples (não-JSON) e expiraEm ausente → conectada; JSON inválido legível como token não vira erro", async () => {
    const { controller, controllerContas } = montar([contaFixtura({ id: 2 })])
    await controllerContas.conectar(PROJETO, USUARIO, "2", { credencial: CANARY })
    const saida = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "2"),
    )
    expect(saida.status).toBe("conectada")
  })

  it("expiraEm presente e ilegível → erro estático (sem eco) persistido", async () => {
    const { controller, controllerContas, repoContas } = montar([contaFixtura({ id: 3 })])
    await controllerContas.conectar(PROJETO, USUARIO, "3", {
      credencial: { access_token: CANARY, expiraEm: "nao-é-data" },
    })
    const saida = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "3"),
    )
    expect(saida.status).toBe("erro")
    expect(saida.motivo).toBe("Data de expiração inválida na credencial")
    expect(repoContas.dump()[0]!.statusCredencial).toBe("erro")
    expect(saida.motivo).not.toContain(CANARY)
  })
})

// ── 2/3. SEMPRE persiste — inclusive conta sem credencial (erro) ──────────

describe("persistência do resultado em TODOS os desfechos", () => {
  it("conta nunca conectada (sem ponteiro) → erro com statusCredencial=erro e verificadoEm gravados", async () => {
    const { controller, repoContas } = montar([contaFixtura({ id: 10 })])
    const antes = Date.now()
    const saida = await controller.testarConexao(PROJETO, USUARIO, "10")

    expect(saida.status).toBe("erro")
    expect(saida.motivo).toBe(MOTIVO_SEM_CREDENCIAL)
    const gravada = repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("erro")
    expect(gravada.verificadoEm).toBeInstanceOf(Date)
    expect((gravada.verificadoEm as Date).getTime()).toBeGreaterThanOrEqual(antes - 1_000)
  })

  it("conta desconectada no fluxo (subtarefa 1) → teste devolve erro persistido", async () => {
    const { controller, controllerContas, repoContas } = montar([contaFixtura({ id: 11 })])
    await controllerContas.conectar(PROJETO, USUARIO, "11", { credencial: CANARY })
    await controllerContas.desconectar(PROJETO, USUARIO, "11")

    const saida = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "11"),
    )
    expect(saida.status).toBe("erro")
    const gravada = repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("erro")
    expect(gravada.credencialRef).toBeNull() // desconectar já zerou; teste não recria
  })

  it("ponteiro órfão (cofre sem a chave / segredo ilegível) → erro; ponteiro NÃO é tocado pelo teste", async () => {
    const { controller, repoContas } = montar([
      contaFixtura({ id: 12, credencialRef: "conta/12/oauth", statusCredencial: "conectada" }),
    ])
    const saida = await controller.testarConexao(PROJETO, USUARIO, "12")
    expect(saida.status).toBe("erro")
    expect(saida.motivo).toBe(MOTIVO_SEM_CREDENCIAL)
    const gravada = repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("erro")
    expect(gravada.credencialRef).toBe("conta/12/oauth") // gravarStatus não mexe no ponteiro
    expect(gravada.verificadoEm).toBeInstanceOf(Date)
  })

  it("resposta é exatamente { status, verificadoEm, motivo } — sem segredo, ponteiro ou conta", async () => {
    const { controller, controllerContas } = montar([contaFixtura({ id: 13 })])
    await controllerContas.conectar(PROJETO, USUARIO, "13", { credencial: CANARY })
    const saida = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "13"),
    )
    expect(Object.keys(saida).sort()).toEqual(["motivo", "status", "verificadoEm"])
    expect(JSON.stringify(saida)).not.toContain("conta/13/oauth")
  })

  it("auditoria append-only: 1 linha conta_teste_conexao com metadados estáticos (sem segredo)", async () => {
    const { controller, controllerContas, repoContas } = montar([contaFixtura({ id: 14 })])
    await controllerContas.conectar(PROJETO, USUARIO, "14", {
      credencial: { access_token: CANARY, expiraEm: NO_PASSADO() },
    })
    await controller.testarConexao(PROJETO, USUARIO, "14")

    const teste = repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_TESTE_CONEXAO)
    expect(teste).toHaveLength(1)
    expect(teste[0]!.entidade).toBe(ENTIDADE_CONTAS)
    expect(teste[0]!.entidadeId).toBe(14)
    expect(teste[0]!.ator).toBe("Alexandre")
    expect(teste[0]!.payload).toEqual({ status_credencial: "expirada", motivo: MOTIVO_EXPIRADA })
    expect(JSON.stringify(repoContas.auditoria)).not.toContain(CANARY)
  })
})

// ── 4. duas contas do mesmo tipo no mesmo lote ──────────────────────────────

describe("multi-conta no mesmo lote — resultados independentes", () => {
  it("conta 1 conectada e conta 2 expirada no mesmo Promise.all, sem contaminação", async () => {
    const { controller, controllerContas, repoContas } = montar([
      contaFixtura({ id: 21, label: "Canal A" }),
      contaFixtura({ id: 22, label: "Canal B" }),
    ])
    await controllerContas.conectar(PROJETO, USUARIO, "21", {
      credencial: { access_token: CANARY, expiraEm: NO_FUTURO() },
    })
    await controllerContas.conectar(PROJETO, USUARIO, "22", {
      credencial: { access_token: CANARY, expiraEm: NO_PASSADO() },
    })

    const [a, b] = await semLogComSegredo(() =>
      Promise.all([
        controller.testarConexao(PROJETO, USUARIO, "21"),
        controller.testarConexao(PROJETO, USUARIO, "22"),
      ]),
    )
    expect(a.status).toBe("conectada")
    expect(b.status).toBe("expirada")
    expect(b.motivo).toBe(MOTIVO_EXPIRADA)

    const dump = repoContas.dump()
    expect(dump.find((c) => c.id === 21)!.statusCredencial).toBe("conectada")
    expect(dump.find((c) => c.id === 22)!.statusCredencial).toBe("expirada")
    // Cada conta carimba o próprio verificadoEm; ponteiros seguem distintos.
    expect(dump.find((c) => c.id === 21)!.credencialRef).toBe("conta/21/oauth")
    expect(dump.find((c) => c.id === 22)!.credencialRef).toBe("conta/22/oauth")
    expect(JSON.stringify(a) + JSON.stringify(b)).not.toContain(CANARY)
  })
})

// ── 5. canary em todo o fluxo de teste ────────────────────────────────────

describe("higiene de segredo no fluxo de teste", () => {
  it("cofre continua cifrado, resposta/auditoria/logs sem canary depois do teste", async () => {
    const { controller, controllerContas, repoCofre, repoContas } = montar([
      contaFixtura({ id: 31 }),
    ])
    await controllerContas.conectar(PROJETO, USUARIO, "31", {
      credencial: { access_token: CANARY, refresh_token: CANARY, expiraEm: NO_PASSADO() },
    })
    const saida = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "31"),
    )
    expect(saida.status).toBe("expirada")
    expect(JSON.stringify(saida)).not.toContain(CANARY)
    expect(JSON.stringify(repoContas.dump())).not.toContain(CANARY)
    expect(JSON.stringify(repoContas.auditoria)).not.toContain(CANARY)
    expect(repoCofre.dump()[0]!.valorEncrypted).not.toContain(CANARY)
  })

  it("conta inexistente → 404 sem efeito; id inválido → 400 estático", async () => {
    const { controller, repoContas } = montar([contaFixtura({ id: 1 })])
    await expect(controller.testarConexao(PROJETO, USUARIO, "999")).rejects.toBeInstanceOf(
      NotFoundException,
    )
    await expect(controller.testarConexao(PROJETO, USUARIO, "abc")).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(controller.testarConexao(PROJETO, USUARIO, "0")).rejects.toBeInstanceOf(
      BadRequestException,
    )
    // Nenhuma gravação para conta inexistente.
    expect(repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_TESTE_CONEXAO)).toHaveLength(0)
    expect(repoContas.dump()[0]!.statusCredencial).toBeNull()
  })
})

// ── 6. estrutura genérica: registry por canalTipo, costura t13 ───────────

describe("registry de testadores — interface genérica, zero OAuth real", () => {
  it("testador específico por canalTipo vence o curinga; curinga cobre os demais", async () => {
    const youtubeReal: TestadorConexao = {
      tipos: ["youtube"],
      testar: async () => ({ status: "conectada" as const }),
    }
    const generico = new TesterCredencial()
    const registry = new RegistryDeTestadoresConexao([generico, youtubeReal])
    expect(registry.paraTipo("youtube")).toBe(youtubeReal)
    expect(registry.paraTipo("instagram")).toBe(generico)
    expect(registry.paraTipo("tiktok")).toBe(generico)
    expect(registry.paraTipo("linkedin")).toBe(generico)
    expect(new RegistryDeTestadoresConexao([]).paraTipo("youtube")).toBeNull()
  })

  it("testador que lança exceção vira erro estático persistido (costura t13 não derruba a rota)", async () => {
    const explosivo: TestadorConexao = {
      tipos: "*",
      testar: async () => {
        throw new Error(`boom ${CANARY}`)
      },
    }
    const { controller, repoContas } = montar([contaFixtura({ id: 41 })], [explosivo])
    const saida = await semLogComSegredo(() =>
      controller.testarConexao(PROJETO, USUARIO, "41"),
    )
    expect(saida.status).toBe("erro")
    expect(saida.motivo).toBe(MOTIVO_FALHA_TESTADOR)
    expect(saida.motivo).not.toContain(CANARY)
    expect(repoContas.dump()[0]!.statusCredencial).toBe("erro")
    expect(repoContas.dump()[0]!.verificadoEm).toBeInstanceOf(Date)
  })

  it("testador com status fora do vocabulário → erro estático persistido", async () => {
    const invalido = {
      tipos: "*",
      testar: async () => ({ status: "quase-la" as "conectada" }),
    } satisfies TestadorConexao
    const { controller, repoContas } = montar([contaFixtura({ id: 42 })], [invalido])
    const saida = await controller.testarConexao(PROJETO, USUARIO, "42")
    expect(saida.status).toBe("erro")
    expect(saida.motivo).toBe(MOTIVO_STATUS_INVALIDO)
    expect(repoContas.dump()[0]!.statusCredencial).toBe("erro")
  })

  it("tipo sem nenhum testador → erro MOTIVO_SEM_TESTADOR persistido", async () => {
    const { controller, repoContas } = montar(
      [contaFixtura({ id: 43, canalTipo: "instagram" })],
      [{ tipos: ["youtube"], testar: async () => ({ status: "conectada" as const }) }],
    )
    const saida = await controller.testarConexao(PROJETO, USUARIO, "43")
    expect(saida.status).toBe("erro")
    expect(saida.motivo).toBe(MOTIVO_SEM_TESTADOR)
    expect(repoContas.dump()[0]!.statusCredencial).toBe("erro")
  })

  it("nenhum código de OAuth/HTTP real nos arquivos da costura; multi-provider no module", () => {
    const base = resolve(process.cwd(), "apps/api/src/modules/contas")
    for (const arquivo of [
      "testadores/testador-conexao.ts",
      "testadores/tester-credencial.ts",
      "teste-conexao.service.ts",
      "teste-conexao.controller.ts",
    ]) {
      const fonte = readFileSync(resolve(base, arquivo), "utf8")
      // OAuth real / rede externa são da t13 — aqui só decisão local.
      expect(fonte).not.toMatch(/googleapis|accounts\.google|refresh_token|authorization_code|oauth2/i)
      expect(fonte).not.toMatch(/\bfetch\s*\(|axios|node:https?|XMLHttpRequest|gapi\b/)
    }
    const mod = readFileSync(resolve(base, "contas.module.ts"), "utf8")
    // Costura t13: token multi-provider + registro aditivo (useExisting),
    // controller novo no mesmo prefixo `contas`.
    expect(mod).toMatch(/provide:\s*TESTADORES_CONEXAO,\s*useExisting:\s*TesterCredencial/)
    expect(mod).toContain("TesteConexaoController")
  })
})

// ── 7. guards, admin-only e resposta ─────────────────────────────────────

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

describe("rota — tríade de guards e admin", () => {
  it("TesteConexaoController: JwtAuthGuard + ProjectScopeGuard + RolesGuard", () => {
    const guards = (Reflect.getMetadata("__guards__", TesteConexaoController) as unknown[]) ?? []
    expect(guards).toEqual(
      expect.arrayContaining([JwtAuthGuard, ProjectScopeGuard, RolesGuard]),
    )
    // Prefixo compartilhado com o fluxo da subtarefa 1 (mesma base /api/contas).
    expect(Reflect.getMetadata("path", TesteConexaoController)).toBe("contas")
  })

  it("admin-only no handler teste-conexao; RolesGuard real bloqueia gerente", () => {
    expect(Reflect.getMetadata(ROLES_KEY, TesteConexaoController)).toEqual(["admin"])
    expect(
      Reflect.getMetadata(ROLES_KEY, TesteConexaoController.prototype.testarConexao),
    ).toEqual(["admin"])
    const guard = new RolesGuard(new Reflector())
    expect(() =>
      guard.canActivate(
        new CtxFake(
          TesteConexaoController.prototype.testarConexao,
          TesteConexaoController,
          { scope: { projeto: { perfil: "gerente" } } },
        ) as never,
      ),
    ).toThrow(ForbiddenException)
    expect(
      guard.canActivate(
        new CtxFake(
          TesteConexaoController.prototype.testarConexao,
          TesteConexaoController,
          { scope: { projeto: { perfil: "admin" } } },
        ) as never,
      ),
    ).toBe(true)
  })
})
