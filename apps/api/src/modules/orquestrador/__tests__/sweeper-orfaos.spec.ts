/**
 * Sweeper de jobs órfãos (task 12-14, subtarefa 2) — specs do contrato:
 *
 * (a) lock velho + attempt ≤ max → `reencaminharOrfaos` (volta a `fila`,
 *     attempt preservado) + worker do projeto garantido ativo (consumidor
 *     real drena o job sem restart do processo);
 * (b) lock velho + attempt > max → job `falho` (via `marcarFalhoOrfao`, sem
 *     guard `locked_by`) + peça sincronizada para `falho` com
 *     `metadados.falha` + notificação ao Admin (`ORQUESTRADOR_NOTIFICADOR`);
 * (c) job com lease fresco NUNCA é tomado;
 * (d) gate `ORQUESTRADOR_WORKER_ENABLED` (OFF = nenhum timer, varrer no-op) e
 *     falha de DB/projeto nunca trava a fila nem o timer.
 *
 * Caso real espelhado: projeto 8709 / job 9 / peça 4 — `gerando` desde o
 * claim de um worker morto, attempt 3 > max 2 → ramo (b) definitivo.
 *
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import { ENV_ORQUESTRADOR_WORKER_ENABLED } from "../env-worker"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import {
  ResolvedorFilasMemoria,
  type ResolvedorDeFilas,
} from "../fila-resolvedor"
import { ResolvedorJobsMemoria } from "../jobs-orquestrador.repositorio"
import {
  RepositorioPipelineArteMemoria,
  ResolvedorArteMemoria,
} from "../pipelines/arte.repositorio"
import { CHAVE_META_PIPELINE } from "../pipelines/arte"
import type { NotificadorFalha } from "../notificador-falha"
import {
  OrquestradorWorker,
  OrquestradorWorkerService,
} from "../orquestrador-worker"
import type { GeracaoService } from "../geracao.service"
import {
  OrquestradorSweeperService,
  lerPecaIdDaEntrada,
} from "../sweeper-orfaos.service"

/** Relógio fixo do cenário (T0 = claim original; AGORA = 10 min depois). */
const T0 = new Date("2026-12-14T12:00:00.000Z")
const AGORA = new Date(T0.getTime() + 10 * 60_000)
const PROJETO = 8709

interface CenaOpcoes {
  env?: Record<string, string | undefined>
  projetosAtivos?: number[]
  coreFalha?: boolean
  /** ids de projeto cujo banco do projeto está fora do ar. */
  projetoDbFalho?: number[]
}

async function cena(opts: CenaOpcoes = {}) {
  const projetos = opts.projetosAtivos ?? [PROJETO]
  const filasBase = new ResolvedorFilasMemoria()
  const filas: ResolvedorDeFilas = opts.projetoDbFalho?.length
    ? {
        paraProjeto: async (id: number) => {
          if (opts.projetoDbFalho?.includes(id)) {
            throw new Error(`db do projeto ${id} fora do ar`)
          }
          return filasBase.paraProjeto(id)
        },
      }
    : filasBase
  const jobs = new ResolvedorJobsMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  // Linha `image` ativa: o worker resolve o adapter ANTES de checar handler
  // custom (mesma exigência dos specs do orquestrador-worker) — o stub
  // registra custo/nunca é chamado porque o handler custom vence o adapter.
  await provedores.inserir({
    nome: "stub-sweeper",
    tipo: "image",
    endpoint: "https://stub.exemplo.com/gerar",
    custoUnitarioCentavos: 10,
    unidadeCusto: "imagem",
  })
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)

  const notificarFalha = vi.fn(async () => undefined)
  const notificador = { notificarFalha } as unknown as NotificadorFalha

  const arteRepo = new RepositorioPipelineArteMemoria()
  const arte = new ResolvedorArteMemoria(arteRepo)

  const workers = new OrquestradorWorkerService(filas, jobs, notificador, registry)
  const executados: number[] = []
  const registrarPipelines = vi.fn((w: OrquestradorWorker) => {
    w.registrarHandler("imagem", async ({ job }) => {
      executados.push(job.id)
    })
  })
  const geracao = { registrarPipelines } as unknown as GeracaoService

  const coreDb = {
    query: async (_sql: string, _params?: unknown[]) => {
      if (opts.coreFalha) throw new Error("core fora do ar")
      return [projetos.map((id) => ({ id }))]
    },
  }

  const sweeper = new OrquestradorSweeperService(
    coreDb,
    filas,
    jobs,
    arte,
    notificador,
    workers,
    geracao,
    {
      [ENV_ORQUESTRADOR_WORKER_ENABLED]: "true",
      ORQUESTRADOR_SWEEP_INTERVAL_MS: "60000",
      ...opts.env,
    },
  )

  const filaDe = async (projetoId: number = PROJETO) =>
    (await filasBase.paraProjeto(projetoId)) as MemoriaFilaRepositorio

  /**
   * Só API pública da fila: cria em `fila`, faz `attempt` execuções e o dono
   * morre na última. Cada execução intermediária falha de verdade via
   * `reagendarRetry` (preserva o attempt consumido — diferente de
   * `devolverClaim`, que o devolve); a última fica em `gerando` com
   * `lockedAt = ultimoClaim` e `lockedBy = "worker-morto"`.
   */
  const semearGerando = async (args: {
    attempt: number
    ultimoClaim: Date
    maxAttempts?: number
    projetoId?: number
  }) => {
    const fila = await filaDe(args.projetoId ?? PROJETO)
    const criado = await fila.criarJob({
      tipo: "imagem",
      rev: 1,
      briefId: 42,
      maxAttempts: args.maxAttempts ?? 2,
    })
    for (let i = 1; i < args.attempt; i++) {
      const t = new Date(args.ultimoClaim.getTime() - (args.attempt - i) * 60_000)
      const claim = await fila.claimProximo({ workerId: `exec-${i}`, agora: t })
      if (!claim) throw new Error(`seed: claim ${i} falhou`)
      const reagendado = await fila.reagendarRetry({
        jobId: claim.id,
        workerId: `exec-${i}`,
        agora: t,
        atrasoMs: 0,
        motivo: "seed: execução caída (simulada)",
      })
      if (!reagendado) throw new Error(`seed: retry ${i} falhou`)
    }
    const final = await fila.claimProximo({ workerId: "worker-morto", agora: args.ultimoClaim })
    if (!final) throw new Error("seed: claim final falhou")
    return { fila, jobId: criado.id }
  }

  /** Meta de pipeline de arte em `jobs.logs.entrada` (fonte do pecaId). */
  const semearEntrada = async (jobId: number, pecaId: number) => {
    const repoJobs = await jobs.paraProjeto(PROJETO)
    await repoJobs.gravarEntrada(
      jobId,
      {
        [CHAVE_META_PIPELINE]: {
          origem: "arte",
          pecaId,
          briefId: 42,
          rev: 1,
          especificacao: { prompt: "p", tamanho: "1080x1080" },
        },
      },
      { tipo: "imagem", rev: 1 },
    )
  }

  const semearPeca = (status: string) =>
    arteRepo.criarPeca({
      briefId: 42,
      rev: 1,
      formato: "arte",
      status,
      canalId: null,
      metadados: { titulo: "peça do caso real" },
    })

  return {
    sweeper,
    workers,
    filaDe,
    semearGerando,
    semearEntrada,
    semearPeca,
    arteRepo,
    notificarFalha,
    registrarPipelines,
    executados,
    jobs,
  }
}

async function esperarAte(
  cond: () => Promise<boolean> | boolean,
  prazoMs = 3_000,
  passoMs = 10,
  contexto?: () => string | Promise<string>,
): Promise<void> {
  const fim = Date.now() + prazoMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > fim) {
      throw new Error(
        `esperarAte: prazo estourado${contexto ? ` — ${await contexto()}` : ""}`,
      )
    }
    await new Promise((r) => setTimeout(r, passoMs))
  }
}

// ============================================================================
// (a) lock velho + attempt ≤ max → volta para fila + worker ativo
// ============================================================================

describe("sweeper (a) — órfão com budget volta para fila e worker é ligado", () => {
  it("reencaminha e o worker recém-ligado consome o job sem restart (fila vazia no boot)", async () => {
    const c = await cena()
    const { fila, jobId } = await c.semearGerando({ attempt: 1, ultimoClaim: T0 })
    expect((await fila.obterJob(jobId))?.status).toBe("gerando")

    const spyPara = vi.spyOn(c.workers, "paraProjeto")
    const resumo = await c.sweeper.varrer({ agora: AGORA })

    expect(resumo).toMatchObject({
      pulado: false,
      projetosVarridos: 1,
      reencaminhados: 1,
      falhos: 0,
    })
    expect(spyPara).toHaveBeenCalledWith(PROJETO)
    expect(c.registrarPipelines).toHaveBeenCalledTimes(1)

    // O worker ligado pelo sweeper drena a fila sozinho (sem restart):
    await esperarAte(
      async () => (await fila.obterJob(jobId))?.status === "pronto",
      3_000,
      10,
      async () => JSON.stringify(await fila.obterJob(jobId)),
    )
    expect(c.executados).toContain(jobId)

    const depois = await fila.obterJob(jobId)
    expect(depois?.attempt).toBe(2) // claim seguinte incrementou; nada foi perdido
    expect(depois?.status).toBe("pronto")

    await c.workers.onModuleDestroy()
  })

  it("attempt é preservado na devolução (reclaim incrementa, não zera)", async () => {
    const c = await cena()
    const { fila, jobId } = await c.semearGerando({ attempt: 2, ultimoClaim: T0 })
    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo.reencaminhados).toBe(1)
    const devolvido = await fila.obterJob(jobId)
    expect(devolvido?.status).toBe("fila")
    expect(devolvido?.attempt).toBe(2)
    await c.workers.onModuleDestroy()
  })
})

// ============================================================================
// (b) attempt > max → falho + peça falho + notificação (caso real 8709)
// ============================================================================

describe("sweeper (b) — caso real 8709: job órfão (attempt 3 > max 2) e peça 4", () => {
  it("job vai a falho, peça sincroniza com metadados.falha, Admin é notificado", async () => {
    const c = await cena()
    const pecaId = await c.semearPeca("gerando")
    const { fila, jobId } = await c.semearGerando({ attempt: 3, ultimoClaim: T0 })
    await c.semearEntrada(jobId, pecaId)

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo).toMatchObject({ reencaminhados: 0, falhos: 1, projetosVarridos: 1 })

    const job = await fila.obterJob(jobId)
    expect(job?.status).toBe("falho")
    expect(job?.fim).toBeInstanceOf(Date)
    expect(job?.lockedBy).toBeNull()
    expect(job?.lockedAt).toBeNull()
    const motivos = (job?.logs?.motivosFalha as unknown[]) ?? []
    expect(motivos.map(String).join(" |")).toMatch(/tentativas esgotadas/)

    // Peça sincronizada: gerando → falho com metadados.falha (mesmo shape do
    // tratarFalhaArte do pipeline), rev original preservada (kanban consistente).
    const peca = c.arteRepo.pecas.get(pecaId)!
    const meta = peca.metadados ?? {}
    expect(peca.status).toBe("falho")
    expect(meta.falha).toMatchObject({ definitiva: true, attempt: 3 })
    expect(String((meta.falha as { motivo?: string }).motivo)).toMatch(
      /tentativas esgotadas/,
    )
    expect(meta.titulo).toBe("peça do caso real") // patch não apaga metadados

    expect(c.notificarFalha).toHaveBeenCalledTimes(1)
    expect(c.notificarFalha).toHaveBeenCalledWith(
      expect.objectContaining({
        projetoId: PROJETO,
        jobId,
        tipo: "imagem",
        rev: 1,
        attempt: 3,
        motivo: expect.stringMatching(/tentativas esgotadas/),
      }),
    )

    // Ramo (b) não liga worker — não há budget para executar de novo.
    await c.workers.onModuleDestroy()
  })

  it("peça já resolvida (pronta) NÃO é rebaixada; job falho e notificação disparam igual", async () => {
    const c = await cena()
    const pecaId = await c.semearPeca("pronta")
    const { fila, jobId } = await c.semearGerando({ attempt: 3, ultimoClaim: T0 })
    await c.semearEntrada(jobId, pecaId)

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo.falhos).toBe(1)
    expect((await fila.obterJob(jobId))?.status).toBe("falho")
    expect(c.arteRepo.pecas.get(pecaId)?.status).toBe("pronta")
    expect(c.arteRepo.pecas.get(pecaId)?.metadados?.falha).toBeUndefined()
    expect(c.notificarFalha).toHaveBeenCalledTimes(1)

    await c.workers.onModuleDestroy()
  })

  it("job sem meta de pipeline: falho + notificação, sync de peça é omitido", async () => {
    const c = await cena()
    const { fila, jobId } = await c.semearGerando({ attempt: 3, ultimoClaim: T0 })
    // sem semearEntrada — obterDetalhe devolve entrada null

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo.falhos).toBe(1)
    expect((await fila.obterJob(jobId))?.status).toBe("falho")
    expect(c.notificarFalha).toHaveBeenCalledTimes(1)

    await c.workers.onModuleDestroy()
  })
})

// ============================================================================
// (c) lease fresco NUNCA é tomado
// ============================================================================

describe("sweeper (c) — job saudável (heartbeat ativo) não é reclaimado", () => {
  it("lockedAt dentro do timeout fica intocado: nada volta, nada falha, nada notifica", async () => {
    const c = await cena()
    const pecaId = await c.semearPeca("gerando")
    // claim há 30s — timeout default é 60s; AGORA relativo ao claim fresco.
    const { fila, jobId } = await c.semearGerando({
      attempt: 3, // attempt esgotado: se houvesse bug de predicado, viraria falho
      ultimoClaim: new Date(AGORA.getTime() - 30_000),
    })
    await c.semearEntrada(jobId, pecaId)

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo).toMatchObject({ reencaminhados: 0, falhos: 0, projetosVarridos: 1 })

    const job = await fila.obterJob(jobId)
    expect(job?.status).toBe("gerando")
    expect(job?.lockedBy).toBe("worker-morto")
    expect(c.arteRepo.pecas.get(pecaId)?.status).toBe("gerando")
    expect(c.notificarFalha).not.toHaveBeenCalled()
    expect(c.registrarPipelines).not.toHaveBeenCalled()

    await c.workers.onModuleDestroy()
  })

  it("timeout configurável: ORQUESTRADOR_ORFAO_TIMEOUT_MS=10s toma o mesmo job de 30s", async () => {
    const c = await cena({ env: { ORQUESTRADOR_ORFAO_TIMEOUT_MS: "10000" } })
    const { fila, jobId } = await c.semearGerando({
      attempt: 1,
      ultimoClaim: new Date(AGORA.getTime() - 30_000),
    })

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo.reencaminhados).toBe(1)
    expect((await fila.obterJob(jobId))?.status).toBe("fila")

    await c.workers.onModuleDestroy()
  })
})

// ============================================================================
// (d) gate + resiliência: timer nunca trava a fila
// ============================================================================

describe("sweeper (d) — gate e resiliência", () => {
  it("gate OFF: bootstrap não cria timer e varrer é no-op (órfão permanece)", async () => {
    const c = await cena({ env: { [ENV_ORQUESTRADOR_WORKER_ENABLED]: "false" } })
    const { fila, jobId } = await c.semearGerando({ attempt: 1, ultimoClaim: T0 })

    c.sweeper.onApplicationBootstrap()
    expect(c.sweeper.timerAtivo).toBe(false)

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo.pulado).toBe(true)
    expect(resumo).toMatchObject({ projetosVarridos: 0, reencaminhados: 0, falhos: 0 })
    expect((await fila.obterJob(jobId))?.status).toBe("gerando")
    expect(c.notificarFalha).not.toHaveBeenCalled()

    c.sweeper.onModuleDestroy()
    await c.workers.onModuleDestroy()
  })

  it("gate ON: bootstrap arma timer + varredura imediata tratam o órfão histórico", async () => {
    const c = await cena()
    // Relógio REAL: o bootstrap varre com `new Date()` — o lease precisa
    // estar vencido contra o agora de verdade, não contra o T0 do cenário.
    const { fila, jobId } = await c.semearGerando({
      attempt: 3,
      ultimoClaim: new Date(Date.now() - 10 * 60_000),
    })

    c.sweeper.onApplicationBootstrap()
    expect(c.sweeper.timerAtivo).toBe(true)

    // Varredura imediata do bootstrap (sem esperar o intervalo do timer):
    await esperarAte(async () => (await fila.obterJob(jobId))?.status === "falho")
    expect(c.notificarFalha).toHaveBeenCalledTimes(1)

    c.sweeper.onModuleDestroy()
    expect(c.sweeper.timerAtivo).toBe(false)
    await c.workers.onModuleDestroy()
  })

  it("core fora do ar: varrer resolve (não rejeita) e nada é escrito", async () => {
    const c = await cena({ coreFalha: true })
    const { fila, jobId } = await c.semearGerando({ attempt: 1, ultimoClaim: T0 })

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo).toMatchObject({ projetosVarridos: 0, reencaminhados: 0, falhos: 0 })
    expect((await fila.obterJob(jobId))?.status).toBe("gerando")

    await c.workers.onModuleDestroy()
  })

  it("um projeto quebrado não trava a varredura dos demais", async () => {
    const c = await cena({ projetosAtivos: [1, 2], projetoDbFalho: [1] })
    const { fila: fila2, jobId: job2 } = await c.semearGerando({
      attempt: 1,
      ultimoClaim: T0,
      projetoId: 2,
    })
    const { fila: fila1, jobId: job1 } = await c.semearGerando({
      attempt: 3,
      ultimoClaim: T0,
      projetoId: 1,
    })

    const resumo = await c.sweeper.varrer({ agora: AGORA })
    expect(resumo.projetosVarridos).toBe(2)
    expect(resumo.reencaminhados).toBe(1) // projeto 2 processado normalmente
    expect((await fila2.obterJob(job2))?.status).toBe("fila")
    // projeto 1: DB fora ⇒ órfão intocado, varredura seguiu adiante
    expect((await fila1.obterJob(job1))?.status).toBe("gerando")
    expect(c.notificarFalha).not.toHaveBeenCalled()

    await c.workers.onModuleDestroy()
  })
})

// ============================================================================
// Resolver de pecaId (meta de pipeline na entrada do job)
// ============================================================================

describe("lerPecaIdDaEntrada", () => {
  it("meta de arte canônica (lerMetaPipelineArte) e fallback genérico", () => {
    expect(
      lerPecaIdDaEntrada({
        [CHAVE_META_PIPELINE]: {
          origem: "arte",
          pecaId: 4,
          briefId: 1,
          rev: 1,
          especificacao: { prompt: "p", tamanho: "1024x1024" },
        },
      }),
    ).toBe(4)
    // carrossel/vídeo não passam em lerMetaPipelineArte, mas têm pecaId na meta
    expect(
      lerPecaIdDaEntrada({
        [CHAVE_META_PIPELINE]: { origem: "carrossel", pecaId: 7, indiceTela: 2 },
      }),
    ).toBe(7)
    expect(lerPecaIdDaEntrada(null)).toBeNull()
    expect(lerPecaIdDaEntrada(undefined)).toBeNull()
    expect(lerPecaIdDaEntrada({})).toBeNull()
    expect(lerPecaIdDaEntrada({ [CHAVE_META_PIPELINE]: { origem: "arte" } })).toBeNull()
    expect(
      lerPecaIdDaEntrada({ [CHAVE_META_PIPELINE]: { origem: "x", pecaId: -3 } }),
    ).toBeNull()
    expect(
      lerPecaIdDaEntrada({ [CHAVE_META_PIPELINE]: { origem: "x", pecaId: "9" } }),
    ).toBeNull()
  })
})
