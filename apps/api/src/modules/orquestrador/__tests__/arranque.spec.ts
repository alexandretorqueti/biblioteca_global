// @vitest-environment node
/**
 * OrquestradorArranqueService — specs do bootstrap da esteira (subtarefa:
 * ligar o OrquestradorWorker na API). Critérios comprovados aqui:
 *
 * 1. Gate: `ORQUESTRADOR_WORKER_ENABLED` ausente/vazio/qualquer valor que
 *    não seja a string exata "true" → no-op total (nenhuma query, nenhuma
 *    chamada a paraProjeto/registrarPipelines/start, sem erro no boot);
 * 2. Habilitado: para cada projeto ativo COM job `fila` a costura acontece
 *    na ordem exata `paraProjeto → registrarPipelines → start` (nada
 *    reimplementado); projeto sem job pendente não gera worker;
 * 3. Observabilidade: exatamente 1 log `[orquestrador] worker ativo
 *    projeto=<id>` por worker iniciado;
 * 4. Resiliência: core DB quebrado não cria workers e não lança; falha em
 *    um projeto (obter/start) não impede os demais.
 *
 * Nenhum MySQL: coreDb/fábrica são fakes na superfície `query` que
 * `executorDoDb` aceita (mesmo padrão dos fakes do cofre).
 */
import { describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"

import { OrquestradorArranqueService } from "../arranque.service"
import type { GeracaoService } from "../geracao.service"
import type { OrquestradorWorker, OrquestradorWorkerService } from "../orquestrador-worker"

/** Fake de connection com a superfície `query` (fallback do executorDoDb). */
function dbFake(resposta: (sql: string) => unknown[][] | undefined) {
  return {
    query: async (sql: string) => resposta(sql) ?? [[], []],
  }
}

interface Cena {
  logs: string[]
  warns: string[]
  sqlJobs: string[]
  ordem: string[]
  worker: { start: ReturnType<typeof vi.fn> }
  paraProjeto: ReturnType<typeof vi.fn>
  registrarPipelines: ReturnType<typeof vi.fn>
  obter: ReturnType<typeof vi.fn>
  arranque: OrquestradorArranqueService
}

function montarCena(opcoes: {
  env?: Record<string, string | undefined>
  projetos?: number[]
  coreFalha?: boolean
  filaPorProjeto?: Record<number, boolean>
  obterFalhaPara?: number
  startFalhaPara?: number
}): Cena {
  const ordem: string[] = []
  const logs: string[] = []
  const warns: string[] = []
  const sqlJobs: string[] = []

  const coreDb = dbFake(() => {
    if (opcoes.coreFalha) throw new Error("core fora do ar")
    return [(opcoes.projetos ?? []).map((id) => ({ id })), []]
  })

  const worker = {
    start: vi.fn(async () => {
      ordem.push("start")
    }),
  }
  const paraProjeto = vi.fn(async (projetoId: number) => {
    ordem.push(`paraProjeto:${projetoId}`)
    if (opcoes.startFalhaPara === projetoId) throw new Error("worker não arranca")
    return worker as unknown as OrquestradorWorker
  })
  const registrarPipelines = vi.fn(() => {
    ordem.push("registrarPipelines")
  })
  const obter = vi.fn(async ({ id }: { id: number }) => {
    if (opcoes.obterFalhaPara === id) throw new Error(`sem banco para ${id}`)
    const tem = opcoes.filaPorProjeto?.[id] === true
    return dbFake((sql) => {
      if (sql.includes("FROM jobs")) {
        sqlJobs.push(sql)
        return [(tem ? [{ id: 7 }] : []), []]
      }
      return [[], []]
    })
  })

  const arranque = new OrquestradorArranqueService(
    coreDb,
    { obter } as unknown as never,
    { paraProjeto } as unknown as OrquestradorWorkerService,
    { registrarPipelines } as unknown as GeracaoService,
    opcoes.env,
  )
  vi.spyOn(Logger.prototype, "log").mockImplementation((msg: unknown) => {
    logs.push(String(msg))
  })
  vi.spyOn(Logger.prototype, "warn").mockImplementation((msg: unknown) => {
    warns.push(String(msg))
  })
  return { logs, warns, sqlJobs, ordem, worker, paraProjeto, registrarPipelines, obter, arranque }
}

describe("OrquestradorArranqueService — gate", () => {
  it.each([
    ["ausente", {}],
    ["vazio", { ORQUESTRADOR_WORKER_ENABLED: "" }],
    ["false", { ORQUESTRADOR_WORKER_ENABLED: "false" }],
    ["TRUE (maiúsculas não valem)", { ORQUESTRADOR_WORKER_ENABLED: "TRUE" }],
    ["1", { ORQUESTRADOR_WORKER_ENABLED: "1" }],
  ])("env %s → no-op, sem tocar em DB ou worker", async (_rotulo, env) => {
    const cena = montarCena({ env, projetos: [8709], filaPorProjeto: { 8709: true } })
    await expect(cena.arranque.onApplicationBootstrap()).resolves.toBeUndefined()
    expect(cena.obter).not.toHaveBeenCalled()
    expect(cena.paraProjeto).not.toHaveBeenCalled()
    expect(cena.registrarPipelines).not.toHaveBeenCalled()
    expect(cena.worker.start).not.toHaveBeenCalled()
    expect(cena.logs).toHaveLength(0)
    expect(cena.warns).toHaveLength(0)
  })

  it("sem env injetada, process.env decide (ausente → no-op)", async () => {
    delete process.env.ORQUESTRADOR_WORKER_ENABLED
    const cena = montarCena({ projetos: [8709], filaPorProjeto: { 8709: true } })
    await cena.arranque.onApplicationBootstrap()
    expect(cena.paraProjeto).not.toHaveBeenCalled()
  })
})

describe("OrquestradorArranqueService — costura habilitada", () => {
  const ENV_ON = { ORQUESTRADOR_WORKER_ENABLED: "true" }

  it("paraProjeto → registrarPipelines → start, na ordem, só em projeto com job fila", async () => {
    const cena = montarCena({
      env: ENV_ON,
      projetos: [8709, 42],
      filaPorProjeto: { 8709: true, 42: false },
    })
    await cena.arranque.onApplicationBootstrap()

    expect(cena.paraProjeto).toHaveBeenCalledTimes(1)
    expect(cena.paraProjeto).toHaveBeenCalledWith(8709)
    expect(cena.registrarPipelines).toHaveBeenCalledTimes(1)
    expect(cena.registrarPipelines).toHaveBeenCalledWith(cena.worker)
    expect(cena.worker.start).toHaveBeenCalledTimes(1)
    expect(cena.obter).toHaveBeenCalledTimes(2) // varredura dos dois ativos
    expect(cena.ordem).toEqual(["paraProjeto:8709", "registrarPipelines", "start"])
  })

  it("registra a sequência completa por projeto (ordem cronológica das calls)", async () => {
    const cena = montarCena({
      env: ENV_ON,
      projetos: [8709],
      filaPorProjeto: { 8709: true },
    })
    await cena.arranque.onApplicationBootstrap()
    const chamadas = [
      { nome: "paraProjeto", ordem: cena.paraProjeto.mock.invocationCallOrder[0] },
      { nome: "registrarPipelines", ordem: cena.registrarPipelines.mock.invocationCallOrder[0] },
      { nome: "start", ordem: cena.worker.start.mock.invocationCallOrder[0] },
    ].sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0))
    expect(chamadas.map((c) => c.nome)).toEqual([
      "paraProjeto",
      "registrarPipelines",
      "start",
    ])
  })

  it("exatamente 1 log '[orquestrador] worker ativo projeto=<id>' por worker", async () => {
    const cena = montarCena({
      env: ENV_ON,
      projetos: [8709, 7],
      filaPorProjeto: { 8709: true, 7: true },
    })
    await cena.arranque.onApplicationBootstrap()
    expect(cena.logs.filter((l) => l.includes("[orquestrador] worker ativo"))).toEqual([
      "[orquestrador] worker ativo projeto=8709",
      "[orquestrador] worker ativo projeto=7",
    ])
  })

  it("job com next_retry_at futuro ('retry_agendado') também liga o worker — SQL não filtra a janela", async () => {
    // O critério de descoberta é status='fila' a qualquer momento (retry
    // agendado É fila com janela futura); o poll do worker respeita a
    // janela. Prova: a consulta emitida não menciona next_retry_at.
    const cena = montarCena({ env: ENV_ON, projetos: [8709], filaPorProjeto: { 8709: true } })
    await cena.arranque.onApplicationBootstrap()
    expect(cena.sqlJobs.length).toBeGreaterThan(0)
    for (const sql of cena.sqlJobs) {
      expect(sql).toContain("status = 'fila'")
      expect(sql).not.toContain("next_retry_at")
    }
    expect(cena.paraProjeto).toHaveBeenCalledWith(8709)
  })
})

describe("OrquestradorArranqueService — resiliência", () => {
  const ENV_ON = { ORQUESTRADOR_WORKER_ENABLED: "true" }

  it("core DB quebrado → warn, nenhum worker, boot intacto", async () => {
    const cena = montarCena({ env: ENV_ON, coreFalha: true })
    await expect(cena.arranque.onApplicationBootstrap()).resolves.toBeUndefined()
    expect(cena.paraProjeto).not.toHaveBeenCalled()
    expect(cena.warns.some((w) => w.includes("arranque sem workers"))).toBe(true)
  })

  it("falha em um projeto não impede os demais (obter lança em 8709, 7 liga)", async () => {
    const cena = montarCena({
      env: ENV_ON,
      projetos: [8709, 7],
      filaPorProjeto: { 7: true },
      obterFalhaPara: 8709,
    })
    await cena.arranque.onApplicationBootstrap()
    expect(cena.paraProjeto).toHaveBeenCalledTimes(1)
    expect(cena.paraProjeto).toHaveBeenCalledWith(7)
    expect(cena.warns.some((w) => w.includes("worker projeto=8709 não iniciado"))).toBe(true)
    expect(cena.logs.some((l) => l.includes("projeto=7"))).toBe(true)
  })

  it("start() que lança → warn por projeto, sem log de worker ativo", async () => {
    const cena = montarCena({
      env: ENV_ON,
      projetos: [8709],
      filaPorProjeto: { 8709: true },
      startFalhaPara: 8709,
    })
    await cena.arranque.onApplicationBootstrap()
    expect(cena.logs.filter((l) => l.includes("worker ativo"))).toHaveLength(0)
    expect(cena.warns.some((w) => w.includes("não iniciado"))).toBe(true)
  })
})
