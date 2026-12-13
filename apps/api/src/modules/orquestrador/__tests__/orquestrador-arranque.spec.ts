// @vitest-environment node
/**
 * OrquestradorArranque — testes unitários do arranque da esteira
 * (subtarefa 3). Diferente do spec do próprio serviço (arranque.spec.ts,
 * worker mockado): aqui a costura é comprovada sobre o GRAFO REAL em
 * memória — `OrquestradorWorkerService` e `OrquestradorWorker` de verdade
 * consumindo `MemoriaFilaRepositorio`/`RepositorioJobsOrquestradorMemoria`
 * (tokens sobrescritos na construção direta, mesmo padrão de
 * orquestrador-worker.spec.ts). Nenhum MySQL / IO externo na suíte:
 * CORE_DB e PROJECT_DB_FACTORY são fakes na superfície `query` que
 * `executorDoDb` aceita, e a varredura "tem job em fila?" é respondida
 * pelo estado REAL da fila em memória do projeto (o fake não mente).
 *
 * Cenários do escopo:
 * (a) flag desabilitada/ausente → paraProjeto, registrarPipelines e start
 *     NÃO são chamados; job segue quieto em `fila`, sem erro no boot;
 * (b) flag habilitada + 1 projeto com job `fila` → ordem exata
 *     paraProjeto → registrarPipelines → start com o projetoId correto
 *     (assert por array cronológico E por invocationCallOrder), e o job é
 *     de fato consumido pelo worker real (job vai a `pronto` na fila em
 *     memória — estado de sucesso de `common/fila`);
 * (c) dois projetos com jobs → dois workers distintos, dois logs
 *     "[orquestrador] worker ativo projeto=<id>";
 * (d) erro em `start()` de um projeto não propaga: o worker do OUTRO
 *     projeto liga e consome o job dele (a fila não trava); o projeto
 *     quebrado vira warn, sem log de worker ativo, e mantém o job em fila.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import {
  ENV_ORQUESTRADOR_WORKER_ENABLED,
  OrquestradorArranqueService,
} from "../arranque.service"
import { EnfileiradorService } from "../enfileirador.service"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import type { GeracaoService } from "../geracao.service"
import { ResolvedorJobsMemoria } from "../jobs-orquestrador.repositorio"
import type { NotificadorFalha } from "../notificador-falha"
import {
  OrquestradorWorker,
  OrquestradorWorkerService,
} from "../orquestrador-worker"

const ENV_ON = { [ENV_ORQUESTRADOR_WORKER_ENABLED]: "true" }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Fake de connection na superfície `query` (fallback do executorDoDb). */
function dbFake(responder: (sql: string) => unknown[][] | Promise<unknown[][]>) {
  return {
    query: async (sql: string) => responder(sql),
  }
}

interface Cena {
  arranque: OrquestradorArranqueService
  workers: OrquestradorWorkerService
  enfileirador: EnfileiradorService
  /** Fila em memória REAL do projeto (Mesma instância que o worker usa). */
  filaDe: (projetoId: number) => Promise<MemoriaFilaRepositorio>
  obter: ReturnType<typeof vi.fn>
  registrarPipelines: ReturnType<typeof vi.fn>
  notificarFalha: ReturnType<typeof vi.fn>
  logs: string[]
  warns: string[]
  /** Sequência cronológica da costura (empurrada pelos próprios mocks). */
  ordem: string[]
  sqlJobs: string[]
}

let cenaAtual: Cena | null = null

function montar(opcoes: {
  env?: Record<string, string | undefined>
  projetosAtivos?: number[]
}): Cena {
  // Ports em memória dos specs da subtarefa 1 — nenhum MySQL.
  const filas = new ResolvedorFilasMemoria()
  const jobs = new ResolvedorJobsMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)

  const notificarFalha = vi.fn(async () => undefined)
  const notificador = { notificarFalha } as unknown as NotificadorFalha

  const workers = new OrquestradorWorkerService(filas, jobs, notificador, registry)
  const enfileirador = new EnfileiradorService(filas, jobs, registry)
  const filaDe = async (projetoId: number) =>
    (await filas.paraProjeto(projetoId)) as MemoriaFilaRepositorio

  const ordem: string[] = []
  const logs: string[] = []
  const warns: string[] = []
  const sqlJobs: string[] = []

  // PROJECT_DB_FACTORY: o "tem job em fila?" do projeto É o estado real da
  // fila em memória — a varredura do arranque reflete a mesma tabela que o
  // worker vai consumir.
  const factory = {
    obter: vi.fn(async ({ id }: { id: number }) =>
      dbFake(async (sql: string) => {
        if (!sql.includes("FROM jobs")) return [[], []]
        sqlJobs.push(sql)
        const fila = await filaDe(id)
        const pendente = fila.listar().find((j) => j.status === "fila")
        return [pendente ? [{ id: pendente.id }] : [], []]
      }),
    ),
  }

  // CORE_DB: projetos ativos da varredura.
  const coreDb = dbFake((sql: string) => {
    if (sql.includes("FROM projetos")) {
      return [(opcoes.projetosAtivos ?? []).map((id) => ({ id })), []]
    }
    return [[], []]
  })

  // GeracaoService sobrescrito no token: spy que costura de verdade no
  // worker (registra o handler do tipo usado nos testes) — prova que o
  // arranque passa a MESMA instância que depois consome a fila.
  const registrarPipelines = vi.fn((worker: OrquestradorWorker) => {
    ordem.push("registrarPipelines")
    worker.registrarHandler("montagem", async () => undefined)
  })
  const geracao = { registrarPipelines } as unknown as GeracaoService

  const arranque = new OrquestradorArranqueService(
    coreDb,
    factory,
    workers,
    geracao,
    opcoes.env,
  )

  vi.spyOn(Logger.prototype, "log").mockImplementation((msg: unknown) => {
    logs.push(String(msg))
  })
  vi.spyOn(Logger.prototype, "warn").mockImplementation((msg: unknown) => {
    warns.push(String(msg))
  })

  const cena: Cena = {
    arranque,
    workers,
    enfileirador,
    filaDe,
    obter: factory.obter,
    registrarPipelines,
    notificarFalha,
    logs,
    warns,
    ordem,
    sqlJobs,
  }
  cenaAtual = cena
  return cena
}

/** Spies da tríade mantendo as implementações reais (costura observável).
 * `realParaProjeto` expõe a função pré-spy: inspeções do teste (memoização)
 * não poluem a contagem/ordem das chamadas feitas pelo arranque. */
function espiarCostura(cena: Cena) {
  const realParaProjeto = cena.workers.paraProjeto.bind(cena.workers)
  const paraProjeto = vi
    .spyOn(cena.workers, "paraProjeto")
    .mockImplementation(async (projetoId: number, opcoes) => {
      cena.ordem.push(`paraProjeto:${projetoId}`)
      return realParaProjeto(projetoId, opcoes)
    })
  const realStart = OrquestradorWorker.prototype.start
  const start = vi
    .spyOn(OrquestradorWorker.prototype, "start")
    .mockImplementation(async function (this: OrquestradorWorker) {
      cena.ordem.push("start")
      await realStart.call(this)
    })
  return { paraProjeto, start, realParaProjeto }
}

/** Job `montagem` (etapa local, adapter null) criado pelo enfileirador real. */
async function enfileirarJobFila(cena: Cena, projetoId: number) {
  const { job } = await cena.enfileirador.enfileirarJob(projetoId, {
    tipo: "montagem",
    prompt: `montagem p/ projeto ${projetoId}`,
  })
  return job
}

async function statusDoJob(cena: Cena, projetoId: number, jobId: number) {
  const fila = await cena.filaDe(projetoId)
  return fila.listar().find((j) => j.id === jobId)?.status
}

/** Deixa o poll do worker real claimar e terminar a execução em curso. */
async function consumir(cena: Cena, ...workersEsperados: OrquestradorWorker[]) {
  await sleep(15)
  await Promise.all(workersEsperados.map((w) => w.aguardarExecuções()))
}

// Precondição hermética: o gate pre_deploy roda sob o env do Motor, que
// carrega o .env da raiz (dotenv/config) — onde a flag pode estar LIGADA por
// decisão de deploy do slot (ex.: aceite da subtarefa 2147 no green). O
// cenário (a) "env ausente, process.env limpo" precisa GARANTIR a ausência,
// não supô-la (mesmo padrão de arranque.spec.ts: delete antes do boot sem
// token). Cada teste que quer a flag ligada a injeta explicitamente.
beforeEach(() => {
  delete process.env[ENV_ORQUESTRADOR_WORKER_ENABLED]
})

afterEach(async () => {
  // Shutdown pelo caminho de produção (onModuleDestroy do serviço real).
  if (cenaAtual) await cenaAtual.workers.onModuleDestroy()
  cenaAtual = null
  vi.restoreAllMocks()
  delete process.env[ENV_ORQUESTRADOR_WORKER_ENABLED]
})

// ============================================================================
// (a) flag desabilitada/ausente → nada acontece
// ============================================================================

describe("OrquestradorArranque (a) — gate desligado: nenhum mock do worker/service é invocado", () => {
  const variantes: Array<[string, Record<string, string | undefined> | undefined]> = [
    ["env ausente (sem token, process.env limpo)", undefined],
    ["token vazio", {}],
    ["false", { [ENV_ORQUESTRADOR_WORKER_ENABLED]: "false" }],
    ["TRUE (maiúsculas não valem)", { [ENV_ORQUESTRADOR_WORKER_ENABLED]: "TRUE" }],
    ["qualquer outro valor", { [ENV_ORQUESTRADOR_WORKER_ENABLED]: "1" }],
  ]

  it.each(variantes)("flag %s → paraProjeto/registrarPipelines/start NÃO são chamados", async (_rotulo, env) => {
    const cena = montar({ env, projetosAtivos: [8709] })
    const job = await enfileirarJobFila(cena, 8709)
    const costura = espiarCostura(cena)

    await expect(cena.arranque.onApplicationBootstrap()).resolves.toBeUndefined()

    expect(costura.paraProjeto).not.toHaveBeenCalled()
    expect(cena.registrarPipelines).not.toHaveBeenCalled()
    expect(costura.start).not.toHaveBeenCalled()
    // Nem SQL de varredura foi emitido (gate antes de qualquer IO).
    expect(cena.obter).not.toHaveBeenCalled()
    expect(cena.sqlJobs).toHaveLength(0)
    expect(cena.logs).toEqual([])
    expect(cena.warns).toEqual([])
    // O job continua intacto em `fila` — nada foi consumido.
    expect(await statusDoJob(cena, 8709, job.id)).toBe("fila")
  })
})

// ============================================================================
// (b) flag habilitada + 1 projeto com job fila → costura na ordem
// ============================================================================

describe("OrquestradorArranque (b) — gate ligado: paraProjeto → registrarPipelines → start", () => {
  it("custura o worker REAL do projeto na ordem exata e consome o job da fila", async () => {
    const cena = montar({ env: ENV_ON, projetosAtivos: [8709, 42] })
    const job = await enfileirarJobFila(cena, 8709)
    // Projeto 42 está ativo mas SEM job em fila: é varrido, não vira worker.
    const costura = espiarCostura(cena)

    await cena.arranque.onApplicationBootstrap()

    // projetoId correto, exatamente um worker, nenhum para o projeto vazio
    expect(costura.paraProjeto).toHaveBeenCalledTimes(1)
    expect(costura.paraProjeto).toHaveBeenCalledWith(8709)
    expect(costura.paraProjeto).not.toHaveBeenCalledWith(42)
    expect(cena.obter).toHaveBeenCalledTimes(2) // varredura dos dois ativos
    expect(cena.sqlJobs.every((s) => s.includes("status = 'fila'"))).toBe(true)

    // registrarPipelines recebeu o MESMO worker real (memoizado) do projeto
    expect(cena.registrarPipelines).toHaveBeenCalledTimes(1)
    const worker = cena.registrarPipelines.mock.calls[0]![0] as OrquestradorWorker
    expect(worker).toBeInstanceOf(OrquestradorWorker)
    expect(worker.workerId).toBe("orquestrador-8709")
    // memoização do serviço real: o arranque recebeu a mesma instância
    expect(await costura.realParaProjeto(8709)).toBe(worker)

    expect(costura.start).toHaveBeenCalledTimes(1)
    expect(costura.start.mock.instances[0]).toBe(worker)

    // Ordem explícita (1): sequência cronológica registrada pelos próprios mocks
    expect(cena.ordem).toEqual(["paraProjeto:8709", "registrarPipelines", "start"])
    // Ordem explícita (2): invocationCallOrder — paraProjeto ANTES de
    // registrarPipelines ANTES de start
    const ordemPara = costura.paraProjeto.mock.invocationCallOrder[0] ?? 0
    const ordemRegistra = cena.registrarPipelines.mock.invocationCallOrder[0] ?? 0
    const ordemStart = costura.start.mock.invocationCallOrder[0] ?? 0
    expect(ordemPara).toBeLessThan(ordemRegistra)
    expect(ordemRegistra).toBeLessThan(ordemStart)

    // 1 log de worker ativo, sem erro no boot
    expect(cena.logs.filter((l) => l.includes("worker ativo"))).toEqual([
      "[orquestrador] worker ativo projeto=8709",
    ])
    expect(cena.warns).toEqual([])

    // A esteira ligou de verdade: o worker real consumiu o job da fila em memória
    await consumir(cena, worker)
    expect(await statusDoJob(cena, 8709, job.id)).toBe("pronto")
    expect(cena.notificarFalha).not.toHaveBeenCalled()
  })

  it("sem token injetado, process.env=*** decide no boot real", async () => {
    process.env[ENV_ORQUESTRADOR_WORKER_ENABLED] = "true"
    const cena = montar({ projetosAtivos: [8709] })
    await enfileirarJobFila(cena, 8709)
    const costura = espiarCostura(cena)

    await cena.arranque.onApplicationBootstrap()

    expect(costura.paraProjeto).toHaveBeenCalledWith(8709)
    expect(cena.ordem).toEqual(["paraProjeto:8709", "registrarPipelines", "start"])
    expect(costura.start).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// (c) dois projetos com jobs → dois workers, dois logs
// ============================================================================

describe("OrquestradorArranque (c) — dois projetos com job fila", () => {
  it("cria dois workers distintos e loga 'worker ativo' uma vez por projeto", async () => {
    const cena = montar({ env: ENV_ON, projetosAtivos: [8709, 7] })
    const jobA = await enfileirarJobFila(cena, 8709)
    const jobB = await enfileirarJobFila(cena, 7)
    const costura = espiarCostura(cena)

    await cena.arranque.onApplicationBootstrap()

    expect(costura.paraProjeto).toHaveBeenCalledTimes(2)
    expect(costura.paraProjeto).toHaveBeenCalledWith(8709)
    expect(costura.paraProjeto).toHaveBeenCalledWith(7)
    expect(costura.start).toHaveBeenCalledTimes(2)

    // Dois workers DISTINTOS, um por projeto (memoização do serviço real)
    const workers = cena.registrarPipelines.mock.calls.map(([w]) => w as OrquestradorWorker)
    expect(workers).toHaveLength(2)
    expect(workers[0]).not.toBe(workers[1])
    expect(workers.map((w) => w.workerId).sort()).toEqual([
      "orquestrador-7",
      "orquestrador-8709",
    ])
    // Sequência completa por projeto, sem interleaving
    expect(cena.ordem).toEqual([
      "paraProjeto:8709",
      "registrarPipelines",
      "start",
      "paraProjeto:7",
      "registrarPipelines",
      "start",
    ])

    // Exatamente 1 log por worker ativo — sem spam
    expect(cena.logs.filter((l) => l.includes("worker ativo"))).toEqual([
      "[orquestrador] worker ativo projeto=8709",
      "[orquestrador] worker ativo projeto=7",
    ])

    // Os dois filas em memória são consumidos pelos seus workers
    await consumir(cena, ...workers)
    expect(await statusDoJob(cena, 8709, jobA.id)).toBe("pronto")
    expect(await statusDoJob(cena, 7, jobB.id)).toBe("pronto")
  })
})

// ============================================================================
// (d) erro em start() de um projeto não propaga — a fila não trava
// ============================================================================

describe("OrquestradorArranque (d) — start() falho em um projeto", () => {
  it("falha de start no projeto A não impede o projeto B: worker de B liga e consome", async () => {
    const cena = montar({ env: ENV_ON, projetosAtivos: [8709, 7] })
    const jobA = await enfileirarJobFila(cena, 8709)
    const jobB = await enfileirarJobFila(cena, 7)

    // Pré-cria o worker de A pelo serviço real (memoização devolve o mesmo
    // instância para o arranque) e faz o start() DELE lançar.
    const workerA = await cena.workers.paraProjeto(8709)
    const startA = vi
      .spyOn(workerA, "start")
      .mockRejectedValue(new Error("poll indisponível (simulado)"))

    const costura = espiarCostura(cena)

    await expect(cena.arranque.onApplicationBootstrap()).resolves.toBeUndefined()

    // O loop continuou: paraProjeto chamado pelos dois projetos
    expect(costura.paraProjeto).toHaveBeenCalledWith(8709)
    expect(costura.paraProjeto).toHaveBeenCalledWith(7)
    // A costura de A aconteceu antes do start falhar
    expect(startA).toHaveBeenCalledTimes(1)
    expect(cena.registrarPipelines.mock.calls[0]![0]).toBe(workerA)

    // A: warn e NENHUM log de worker ativo. B: liga normalmente.
    expect(cena.warns.some((w) => w.includes("worker projeto=8709 não iniciado"))).toBe(true)
    expect(cena.logs.filter((l) => l.includes("worker ativo"))).toEqual([
      "[orquestrador] worker ativo projeto=7",
    ])
    expect(costura.start).toHaveBeenCalledTimes(1) // só o worker de B (start real)
    const workerB = costura.start.mock.instances[0] as OrquestradorWorker
    expect(workerB.workerId).toBe("orquestrador-7")

    // A fila não trava: o job de B é consumido; o de A segue em fila (o
    // worker quebrado nunca passou a consumir).
    await consumir(cena, workerB)
    expect(await statusDoJob(cena, 7, jobB.id)).toBe("pronto")
    expect(await statusDoJob(cena, 8709, jobA.id)).toBe("fila")
  })
})
