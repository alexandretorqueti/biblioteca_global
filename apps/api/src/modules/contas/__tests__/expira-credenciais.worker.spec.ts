// @vitest-environment node
/**
 * Spec de aceite — worker de expiração de credenciais (macro #11,
 * "Contas e canais", subtarefa 3; REQ-F-027/REQ-NF-001).
 *
 * Relógio falso (vi.setSystemTime) + CofreService REAL com
 * RepositorioCofreMemoria + repositório de contas em memória — zero MySQL,
 * zero timer real nos testes de decisão, nenhuma chamada externa:
 *
 * 1. Conta `conectada` com credencial expirada vira `expirada` +
 *    verificadoEm no tick — SEM nenhuma chamada de teste manual.
 * 2. Conta `expirada` não é reprocessada (o filtro de seleção é a regra);
 *    conta `conectada` ainda válida não é re-carimbada.
 * 3. Conta com erro pontual (testador que lança) não interrompe o lote: as
 *    demais são avaliadas, a faultada mantém o status, o tick não rejeita.
 * 4. Canary: nenhuma string de segredo nos logs do tick (nem a mensagem da
 *    exceção), nem na auditoria; ponteiro `credencial_ref` intocado.
 * 5. Fonte única da decisão: o worker consome o MESMO registry da seq 2 —
 *    testador específico por tipo vence o curinga (t13 pluga sem refatorar).
 * 6. Ciclo de vida: onModuleInit = tick imediato + setInterval(.unref());
 *    onModuleDestroy limpa; timer sobrevive a falha; intervalo
 *    options > env (CONTAS_EXPIRACAO_WORKER_INTERVALO_MS) > default 5 min.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"

import { CofreCrypto } from "../../cofre/cofre-crypto"
import { RepositorioCofreMemoria } from "../../cofre/cofre-repositorio"
import { CofreService } from "../../cofre/cofre.service"
import type { EnvService } from "../../../config/env.service"
import { ContasService } from "../contas.service"
import {
  ACAO_CONTA_EXPIRACAO_AUTOMATICA,
  ATOR_WORKER_EXPIRACAO,
  ENTIDADE_CONTAS,
  RepositorioContasMemoria,
  ResolvedorContasMemoria,
  type LinhaConta,
  type ResolvedorDeRepositorioContas,
} from "../contas.repositorio"
import {
  criarListadorProjetosContasPadrao,
  CONTAS_PROJETOS_LISTEIRO,
  ExpiraCredenciaisWorkerService,
  INTERVALO_EXPIRACAO_PADRAO_MS,
  ListadorProjetosContasCoreDb,
  type ListadorDeProjetosContas,
} from "../expira-credenciais.worker"
import {
  RegistryDeTestadoresConexao,
  TESTADORES_CONEXAO,
  type TestadorConexao,
} from "../testadores/testador-conexao"
import { MOTIVO_EXPIRADA, MOTIVO_SEM_CREDENCIAL, TesterCredencial } from "../testadores/tester-credencial"

// ── fixtures ────────────────────────────────────────────────────────────────

const CHAVE_HEX = "a7".repeat(32)
const CANARY = "CANAR…9f3e"
const T_CONEXAO = new Date("2026-12-05T12:00:00.000Z")
const T_TICK = new Date("2026-12-05T15:00:00.000Z")
const EXPIRADA = "2026-12-01T00:00:00.000Z"
const VALIDA = "2026-12-10T00:00:00.000Z"

function contaFixtura(par: Partial<LinhaConta> & { id: number }): LinhaConta {
  return {
    // Default não-youtube: após o guard-rail H1 (p17-1350) `conectar` recusa
    // credencial manual para youtube; os seeds via ContasService deste spec
    // usam canal que aceita a via manual da fase v1.
    canalTipo: "instagram",
    label: `Conta ${String(par.id)}`,
    scopes: null,
    statusCredencial: null,
    verificadoEm: null,
    credencialRef: null,
    ...par,
  }
}

interface Cenario {
  worker: ExpiraCredenciaisWorkerService
  repoContas: RepositorioContasMemoria
  repoCofre: RepositorioCofreMemoria
  cofre: CofreService
  contas: ContasService
  registry: RegistryDeTestadoresConexao
  logs: () => string
  projetos: (ids: number[]) => void
}

function montar(args: {
  seed?: LinhaConta[]
  testadores?: TestadorConexao[]
  env?: { contasExpiracaoIntervaloMs?: number } | null
  options?: Partial<{ intervalMs: number; batchSize: number }>
  resolvedor?: ResolvedorDeRepositorioContas
} = {}): Cenario {
  const repoContas = new RepositorioContasMemoria(args.seed ?? [])
  const resolvedor = args.resolvedor ?? new ResolvedorContasMemoria(repoContas)
  const repoCofre = new RepositorioCofreMemoria()
  const envCofre = {
    cofreEncryptionKey: CHAVE_HEX,
    cofreEncryptionKeyAnterior: "",
  } as unknown as EnvService
  const cofre = new CofreService(new CofreCrypto(envCofre), {
    paraProjeto: async () => repoCofre,
  })
  const contas = new ContasService(cofre, resolvedor)
  const registry = new RegistryDeTestadoresConexao(
    args.testadores ?? [new TesterCredencial()],
  )
  let lista = [1]
  const listeiro: ListadorDeProjetosContas = {
    async listaProjetos() {
      return lista
    },
  }
  const env =
    args.env === null
      ? undefined
      : (({
          contasExpiracaoIntervaloMs:
            args.env?.contasExpiracaoIntervaloMs ?? 45_000,
        }) as unknown as EnvService)

  const worker = new ExpiraCredenciaisWorkerService(
    resolvedor,
    cofre,
    registry,
    listeiro,
    env,
    { now: () => new Date(T_TICK), ...args.options },
  )

  const linhas: string[] = []
  for (const metodo of ["log", "warn", "error", "debug", "verbose"] as const) {
    vi.spyOn(Logger.prototype, metodo).mockImplementation((...logArgs: unknown[]) => {
      linhas.push(logArgs.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
    })
  }

  return {
    worker,
    repoContas,
    repoCofre,
    cofre,
    contas,
    registry,
    logs: () => linhas.join("\n"),
    projetos: (ids) => {
      lista = ids
    },
  }
}

async function conectarValida(c: Cenario, id: number, expiraEm: string | undefined) {
  vi.setSystemTime(T_CONEXAO)
  await c.contas.conectar({
    projetoId: 1,
    contaId: id,
    ator: "worker-spec",
    credencial:
      expiraEm === undefined ? CANARY : { access_token: CANARY, expiraEm },
  })
  vi.setSystemTime(T_TICK)
}

beforeEach(() => {
  vi.useFakeTimers({ now: T_CONEXAO.getTime() })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ── 1. expiração refletida pelo tick, sem teste manual ────────────────────

describe("tick reflete expiração sem chamada de teste", () => {
  it("conectada com expiraEm no passado → expirada + verificadoEm = now do tick", async () => {
    const c = montar({ seed: [contaFixtura({ id: 1 })] })
    await conectarValida(c, 1, EXPIRADA)
    expect(c.repoContas.dump()[0]!.statusCredencial).toBe("conectada")

    await c.worker.tick()

    const gravada = c.repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("expirada")
    expect(gravada.verificadoEm).toBeInstanceOf(Date)
    expect(gravada.verificadoEm!.getTime()).toBe(T_TICK.getTime())
    // Ponteiro intocado (gravarStatus não desconecta).
    expect(gravada.credencialRef).toBe("conta/1/oauth")
    // Auditoria do flip automático — só metadados estáticos.
    const audit = c.repoContas.auditoria.filter(
      (e) => e.acao === ACAO_CONTA_EXPIRACAO_AUTOMATICA,
    )
    expect(audit).toHaveLength(1)
    expect(audit[0]!.ator).toBe(ATOR_WORKER_EXPIRACAO)
    expect(audit[0]!.entidade).toBe(ENTIDADE_CONTAS)
    expect(audit[0]!.entidadeId).toBe(1)
    expect(audit[0]!.payload).toEqual({
      status_credencial: "expirada",
      motivo: MOTIVO_EXPIRADA,
    })
    expect(JSON.stringify(c.repoContas.auditoria)).not.toContain(CANARY)
    expect(c.logs()).not.toContain(CANARY)
  })

  it("conectada ainda válida → nada muda (sem re-carimbar verificadoEm, sem audit)", async () => {
    const c = montar({ seed: [contaFixtura({ id: 2 })] })
    await conectarValida(c, 2, VALIDA)
    const antes = c.repoContas.dump()[0]!
    expect(antes.statusCredencial).toBe("conectada")

    await c.worker.tick()

    const depois = c.repoContas.dump()[0]!
    expect(depois.statusCredencial).toBe("conectada")
    expect(depois.verificadoEm!.getTime()).toBe(T_CONEXAO.getTime())
    expect(
      c.repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_EXPIRACAO_AUTOMATICA),
    ).toHaveLength(0)
  })

  it("segredo ilegível (ponteiro órfão no cofre) → erro + verificadoEm; ponteiro preservado", async () => {
    const c = montar({
      seed: [
        contaFixtura({ id: 3, credencialRef: "conta/3/oauth", statusCredencial: "conectada" }),
      ],
    })
    await c.worker.tick()
    const gravada = c.repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("erro")
    expect(gravada.verificadoEm!.getTime()).toBe(T_TICK.getTime())
    expect(gravada.credencialRef).toBe("conta/3/oauth")
    const audit = c.repoContas.auditoria.filter(
      (e) => e.acao === ACAO_CONTA_EXPIRACAO_AUTOMATICA,
    )
    expect(audit[0]!.payload).toEqual({
      status_credencial: "erro",
      motivo: MOTIVO_SEM_CREDENCIAL,
    })
  })
})

// ── 2. seleção: só `conectada` é reprocessada ─────────────────────────────

describe("filtro de seleção — expirada/erro/desconectada nunca são reprocessadas", () => {
  it("conta expirada não é reprocessada (testador nem é chamado para ela)", async () => {
    const espiaoDecisoes: number[] = []
    const rastreador: TestadorConexao = {
      tipos: "*",
      testar: async (conta, plano) => {
        espiaoDecisoes.push(conta.id)
        return new TesterCredencial().testar(conta, plano)
      },
    }
    const c = montar({
      seed: [
        contaFixtura({ id: 10, statusCredencial: "expirada" }),
        contaFixtura({ id: 11, statusCredencial: "erro" }),
        contaFixtura({ id: 12, statusCredencial: "desconectada" }),
      ],
      testadores: [rastreador],
    })
    const antes = c.repoContas.dump()

    await c.worker.tick()

    expect(espiaoDecisoes).toEqual([])
    const depois = c.repoContas.dump()
    expect(depois.map((x) => x.statusCredencial)).toEqual(["expirada", "erro", "desconectada"])
    expect(depois.map((x, i) => x.verificadoEm?.getTime() === antes[i]!.verificadoEm?.getTime()))
      .toEqual([true, true, true])
  })

  it("duas contas conectadas no mesmo lote → decisões independentes", async () => {
    const c = montar({
      seed: [contaFixtura({ id: 20 }), contaFixtura({ id: 21 })],
    })
    await conectarValida(c, 20, EXPIRADA)
    await conectarValida(c, 21, VALIDA)

    await c.worker.tick()

    const dump = c.repoContas.dump()
    expect(dump.find((x) => x.id === 20)!.statusCredencial).toBe("expirada")
    expect(dump.find((x) => x.id === 21)!.statusCredencial).toBe("conectada")
    expect(dump.find((x) => x.id === 21)!.verificadoEm!.getTime()).toBe(T_CONEXAO.getTime())
  })
})

// ── 3. falha pontual não derruba o lote nem o tick ───────────────────────

describe("isolamento de falha por conta (fila nunca trava)", () => {
  it("testador que lança em UMA conta (mensagem com segredo) → conta preservada, demais avaliadas, log sem segredo", async () => {
    const generico = new TesterCredencial()
    const instavel: TestadorConexao = {
      tipos: "*",
      testar: async (conta, plano) => {
        if (conta.id === 30) {
          throw new Error(`falha de rede avaliando ${CANARY}`)
        }
        return generico.testar(conta, plano)
      },
    }
    const c = montar({
      seed: [contaFixtura({ id: 30 }), contaFixtura({ id: 31 })],
      testadores: [instavel],
    })
    await conectarValida(c, 30, EXPIRADA)
    await conectarValida(c, 31, EXPIRADA)

    await expect(c.worker.tick()).resolves.toBeUndefined()

    const dump = c.repoContas.dump()
    // A faultada MANTÉM o status (tick não deriva erro de exceção transitória).
    expect(dump.find((x) => x.id === 30)!.statusCredencial).toBe("conectada")
    // A vizinha do lote foi avaliada normalmente.
    expect(dump.find((x) => x.id === 31)!.statusCredencial).toBe("expirada")
    // Canary: a mensagem da exceção (que continha o segredo) nunca foi logada.
    expect(c.logs()).not.toContain(CANARY)
    expect(c.logs()).toContain("conta 30")
  })

  it("status fora do vocabulário → mantém a conta, loga estático, lote segue", async () => {
    const generico = new TesterCredencial()
    const invalido: TestadorConexao = {
      tipos: "*",
      testar: async (conta, plano) => {
        if (conta.id === 40) return { status: "quase-la" as "conectada" }
        return generico.testar(conta, plano)
      },
    }
    const c = montar({
      seed: [contaFixtura({ id: 40 }), contaFixtura({ id: 41 })],
      testadores: [invalido],
    })
    await conectarValida(c, 40, EXPIRADA)
    await conectarValida(c, 41, EXPIRADA)

    await c.worker.tick()

    expect(c.repoContas.dump().find((x) => x.id === 40)!.statusCredencial).toBe("conectada")
    expect(c.repoContas.dump().find((x) => x.id === 41)!.statusCredencial).toBe("expirada")
  })

  it("sem testador para o tipo → conta intacta (decisão é do teste manual, não do tick)", async () => {
    const c = montar({
      seed: [contaFixtura({ id: 50, canalTipo: "instagram" })],
      testadores: [{ tipos: ["youtube"], testar: async () => ({ status: "expirada" as const }) }],
    })
    await conectarValida(c, 50, undefined)
    expect(c.repoContas.dump()[0]!.statusCredencial).toBe("conectada")

    await c.worker.tick()

    expect(c.repoContas.dump().find((x) => x.id === 50)!.statusCredencial).toBe("conectada")
  })

  it("falha do listador ou do banco do projeto não derruba o tick", async () => {
    const c = montar()
    c.projetos([1, 2])
    const original = c.worker as unknown as {
      resolvedor: ResolvedorDeRepositorioContas
    }
    const bom = original.resolvedor
    original.resolvedor = {
      async paraProjeto(projetoId) {
        if (projetoId === 1) throw new Error(`banco caiu ${CANARY}`)
        return bom.paraProjeto(projetoId)
      },
    }
    await expect(c.worker.tick()).resolves.toBeUndefined()
    expect(c.logs()).not.toContain(CANARY)
  })
})

// ── 4. fonte única da decisão (registry da seq 2) ────────────────────────

describe("registry compartilhado — worker não duplica lógica de expiração", () => {
  it("testador específico por canalTipo vence o curinga também no tick", async () => {
    const chamadoEspecifico: number[] = []
    const especifico: TestadorConexao = {
      tipos: ["linkedin"],
      testar: async (conta) => {
        chamadoEspecifico.push(conta.id)
        return { status: "erro" as const, motivo: "testador específico" }
      },
    }
    const c = montar({
      seed: [contaFixtura({ id: 60, canalTipo: "linkedin", statusCredencial: "conectada" })],
      testadores: [new TesterCredencial(), especifico],
    })
    await c.worker.tick()
    expect(chamadoEspecifico).toEqual([60])
    expect(c.repoContas.dump()[0]!.statusCredencial).toBe("erro")
  })

  it("arquivo do worker: nenhuma lógica de expiração nem OAuth/HTTP próprio; module registra worker + listeiro", () => {
    const base = resolve(process.cwd(), "apps/api/src/modules/contas")
    const fonte = readFileSync(resolve(base, "expira-credenciais.worker.ts"), "utf8")
    // Sem OAuth/HTTP real (t13) e sem reimplementar a decisão de `expiraEm`.
    expect(fonte).not.toMatch(/googleapis|accounts\.google|refresh_token|authorization_code|oauth2/i)
    expect(fonte).not.toMatch(/\bfetch\s*\(|axios|node:https?|XMLHttpRequest|gapi\b/)
    expect(fonte).not.toMatch(/expiraEm/) // decisão vive só no TesterCredencial
    expect(fonte).toContain("RegistryDeTestadoresConexao")
    expect(fonte).toContain("setInterval")
    expect(fonte).toContain("unref")

    const mod = readFileSync(resolve(base, "contas.module.ts"), "utf8")
    expect(mod).toContain("ExpiraCredenciaisWorkerService")
    expect(mod).toMatch(/provide:\s*CONTAS_PROJETOS_LISTEIRO/)
    expect(mod).toMatch(/inject:\s*\[CORE_DB\]/)
  })

  it("repositório expõe a varredura e o worker usa somente gravarStatus (ponteiro intocado)", async () => {
    const c = montar({ seed: [contaFixtura({ id: 70 })] })
    await conectarValida(c, 70, EXPIRADA)
    const listar = vi.spyOn(c.repoContas, "listarContasComStatusCredencial")
    const gravarStatus = vi.spyOn(c.repoContas, "gravarStatus")
    const gravarCredencial = vi.spyOn(c.repoContas, "gravarCredencial")

    await c.worker.tick()

    expect(listar).toHaveBeenCalledWith("conectada", 100)
    expect(gravarStatus).toHaveBeenCalledTimes(1)
    expect(gravarCredencial).not.toHaveBeenCalled()
  })
})

// ── 5. lote limitado ─────────────────────────────────────────────────────

describe("lote por tick", () => {
  it("batchSize limita a varredura na ordem por id; o resto fica para o próximo tick", async () => {
    const c = montar({
      seed: [contaFixtura({ id: 80 }), contaFixtura({ id: 81 }), contaFixtura({ id: 82 })],
      options: { batchSize: 2 },
    })
    for (const id of [80, 81, 82]) await conectarValida(c, id, EXPIRADA)

    await c.worker.tick()
    expect(c.repoContas.dump().map((x) => x.statusCredencial)).toEqual([
      "expirada",
      "expirada",
      "conectada",
    ])

    await c.worker.tick()
    expect(c.repoContas.dump().find((x) => x.id === 82)!.statusCredencial).toBe("expirada")
  })

  it("nenhum projeto listado: tick não abre banco nem grava nada", async () => {
    const c = montar({ seed: [contaFixtura({ id: 90, statusCredencial: "conectada" })] })
    c.projetos([])
    await c.worker.tick()
    expect(c.repoContas.dump()[0]!.statusCredencial).toBe("conectada")
    expect(c.repoContas.auditoria).toHaveLength(0)
  })

  it("guarda anti-sobreposição: tick concorrente não reentrância duplicada", async () => {
    const c = montar({ seed: [contaFixtura({ id: 95 })] })
    await conectarValida(c, 95, EXPIRADA)
    let liberar: () => void = () => undefined
    const trava = new Promise<void>((r) => {
      liberar = r
    })
    const lento: TestadorConexao = {
      tipos: "*",
      testar: async () => {
        await trava
        return { status: "expirada" as const, motivo: MOTIVO_EXPIRADA }
      },
    }
    ;(c.worker as unknown as { registry: RegistryDeTestadoresConexao }).registry =
      new RegistryDeTestadoresConexao([lento])

    const primeiro = c.worker.tick()
    const segundo = c.worker.tick() // entra enquanto o primeiro segura `running`
    liberar()
    await Promise.all([primeiro, segundo])

    expect(
      c.repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_EXPIRACAO_AUTOMATICA),
    ).toHaveLength(1)
  })
})

// ── 6. ciclo de vida do timer (padrão agendador-publicacao) ─────────────

describe("timer do worker", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function timerDo(worker: ExpiraCredenciaisWorkerService): NodeJS.Timeout | null {
    return (worker as unknown as { timer: NodeJS.Timeout | null }).timer
  }

  it("onModuleInit: tick imediato + setInterval .unref(); onModuleDestroy limpa e religa", async () => {
    vi.useRealTimers()
    const c = montar({ seed: [contaFixtura({ id: 100 })], options: { intervalMs: 50_000 } })
    await conectarValida(c, 100, EXPIRADA)
    vi.useRealTimers()

    c.worker.onModuleInit()
    await new Promise((r) => setImmediate(r)) // drena o tick imediato

    const timer = timerDo(c.worker)
    expect(timer).not.toBeNull()
    expect(timer!.hasRef()).toBe(false) // nunca segura o event loop
    expect(c.repoContas.dump()[0]!.statusCredencial).toBe("expirada")

    c.worker.onModuleDestroy()
    expect(timerDo(c.worker)).toBeNull()

    c.worker.onModuleInit()
    expect(timerDo(c.worker)).not.toBeNull()
    c.worker.onModuleDestroy()
    expect(timerDo(c.worker)).toBeNull()
  })

  it("timer sobrevive a tick com falha (listador quebrado no boot)", async () => {
    vi.useRealTimers()
    const c = montar({ options: { intervalMs: 50_000 } })
    ;(c.worker as unknown as { listeiro: ListadorDeProjetosContas }).listeiro = {
      async listaProjetos() {
        throw new Error("listador quebrou no boot")
      },
    }

    c.worker.onModuleInit()
    await new Promise((r) => setImmediate(r))

    expect(timerDo(c.worker)).not.toBeNull()
    expect(timerDo(c.worker)!.hasRef()).toBe(false)
    expect(c.logs()).not.toContain("listador quebrou no boot") // log estático
    c.worker.onModuleDestroy()
  })

  it("intervalo: options > env (CONTAS_EXPIRACAO_WORKER_INTERVALO_MS) > default 5 min", () => {
    const comEnv = montar({ env: { contasExpiracaoIntervaloMs: 12_345 } })
    expect(
      (comEnv.worker as unknown as { options: { intervalMs: number } }).options.intervalMs,
    ).toBe(12_345)

    const comOptions = montar({
      env: { contasExpiracaoIntervaloMs: 12_345 },
      options: { intervalMs: 999 },
    })
    expect(
      (comOptions.worker as unknown as { options: { intervalMs: number } }).options.intervalMs,
    ).toBe(999)

    const semEnv = montar({ env: null })
    expect(
      (semEnv.worker as unknown as { options: { intervalMs: number } }).options.intervalMs,
    ).toBe(INTERVALO_EXPIRACAO_PADRAO_MS)
    expect(INTERVALO_EXPIRACAO_PADRAO_MS).toBe(300_000) // conservador: 5 min
  })
})

// ── 7. listador de projetos (core pelo slug) ─────────────────────────────

describe("ListadorProjetosContasCoreDb", () => {
  it("filtra por slug marketingglobal e ativo, saneando ids", async () => {
    const linhas = [
      { id: 11 },
      { id: "12" },
      { id: 0 },
      { id: Number.NaN },
    ]
    const query = {
      select: vi.fn().mockReturnThis(),
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue(linhas),
    }
    const listador = new ListadorProjetosContasCoreDb(
      query as unknown as ConstructorParameters<typeof ListadorProjetosContasCoreDb>[0],
    )
    expect(await listador.listaProjetos()).toEqual([11, 12])
    expect(query.select).toHaveBeenCalled()
    expect(criarListadorProjetosContasPadrao(query as never)).toBeInstanceOf(
      ListadorProjetosContasCoreDb,
    )
    expect(String(CONTAS_PROJETOS_LISTEIRO)).toContain("CONTAS_PROJETOS_LISTEIRO")
    expect(String(TESTADORES_CONEXAO)).toContain("TESTADORES_CONEXAO")
  })
})
