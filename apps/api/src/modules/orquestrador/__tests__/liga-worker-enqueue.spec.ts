// @vitest-environment node
/**
 * Spec — liga-worker sob demanda no enqueue (task 12-14, subtarefa 1).
 *
 * Cobre os critérios da subtarefa:
 * (b) espia de `workers.paraProjeto`/`start` confirma que `POST /geracao/solicitar`
 *     e `POST /geracao/revisao` garantem worker ativo SEM restart — com a flag
 *     `ORQUESTRADOR_WORKER_ENABLED === "true"`;
 * - gate: flag ausente/vazia/que não seja a string exata "true" → no-op total
 *   (mesmo contrato do arranque de boot, `env-worker.ts`);
 * - liga que falha nunca trava a solicitação: a peça já foi enfileirada, o erro
 *   vira warn (rede de segurança: arranque no boot — NFR-03);
 * - idempotência REAL da costura: `registrarPipelines` 2x no MESMO worker não
 *   duplica hooks `aposSucesso` (register-once via WeakSet) e o re-check roda
 *   exatamente 1x por sucesso;
 * - log `[orquestrador] worker ativo projeto=<id>` único por worker, mesmo com
 *   enqueues repetidos;
 * - regressão de superfície: o re-export `ENV_ORQUESTRADOR_WORKER_ENABLED` de
 *   `arranque.service.ts` segue apontando para a env canônica (consumidores e
 *   specs antigos importam o símbolo de lá).
 */
import { Logger } from "@nestjs/common"
import { afterEach, describe, expect, it, vi } from "vitest"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { ENV_ORQUESTRADOR_WORKER_ENABLED } from "../env-worker"
import { ENV_ORQUESTRADOR_WORKER_ENABLED as ENV_DO_ARRANQUE } from "../arranque.service"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import { NotificadorFalhaAdmin } from "../notificador-falha"
import { GeracaoService } from "../geracao.service"
import { OrquestradorWorker } from "../orquestrador-worker"
import type { OrquestradorWorkerService } from "../orquestrador-worker"
import { CHAVE_META_PIPELINE } from "../pipelines/arte"
import type { ResolvedorDeRepositorioArte } from "../pipelines/arte.repositorio"
import type { BriefArte, PecaArte } from "../pipelines/arte.repositorio"
import type { ResolvedorDeFilas } from "../fila-resolvedor"

const PROJETO = 8709
const ENV_ON = { [ENV_ORQUESTRADOR_WORKER_ENABLED]: "true" }

// ============================================================================
// Harness leve — fachada com pipelines fake; fila/worker reais só onde importa
// ============================================================================

function briefArte(overrides: Partial<BriefArte> = {}): BriefArte {
  return {
    id: 5,
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    formato: "arte",
    status: "aprovado_geracao",
    agenteId: null,
    modeloOverrides: null,
    ...overrides,
  } as BriefArte
}

function pecaFalho(overrides: Partial<PecaArte> = {}): PecaArte {
  return {
    id: 4,
    briefId: 5,
    rev: 3,
    formato: "arte",
    status: "falho",
    ...overrides,
  } as PecaArte
}

const resultadoInicio = {
  pecaId: 42,
  jobId: 99,
  rev: 1,
  custoEstimadoCentavos: 0,
  utm: {
    source: "youtube",
    campaign: "atendente-12-2026",
    content: "peca-42-rev-1",
    shortlink: null,
  },
}

interface Cena {
  service: GeracaoService
  logs: string[]
  warns: string[]
  paraProjeto: ReturnType<typeof vi.fn>
  start: ReturnType<typeof vi.fn>
  worker: {
    start: ReturnType<typeof vi.fn>
    registrarHandler: ReturnType<typeof vi.fn>
    registrarAposSucesso: ReturnType<typeof vi.fn>
  }
  arteIniciar: ReturnType<typeof vi.fn>
  revisaoIniciar: ReturnType<typeof vi.fn>
}

function montarCena(opcoes: {
  env?: Record<string, string | undefined>
  paraProjetoFalha?: boolean
  startFalha?: boolean
} = {}): Cena {
  const logs: string[] = []
  const warns: string[] = []

  const worker = {
    start: vi.fn(async () => {
      if (opcoes.startFalha) throw new Error("lease indisponível (start simulado)")
    }),
    registrarHandler: vi.fn(() => worker),
    registrarAposSucesso: vi.fn(() => worker),
  }
  const paraProjeto = vi.fn(async () => {
    if (opcoes.paraProjetoFalha) throw new Error("banco do projeto fora do ar")
    return worker
  })

  // Pipeline de arte fake: registra o handler "imagem" via proxy (a fachada
  // captura para o dispatcher) e `iniciar` devolve o resultado canônico.
  const arte = {
    registrarNo: (w: { registrarHandler: (t: string, h: unknown) => unknown }) => {
      w.registrarHandler("imagem", async () => resultadoInicio)
    },
    iniciar: vi.fn(async () => resultadoInicio),
  }
  const noopPipeline = { registrarNo: vi.fn() }
  const verificacao = { ...noopPipeline, reexecutarVerificacao: vi.fn(async () => resultadoInicio) }
  const carrossel = { ...noopPipeline, tentarExecutar: vi.fn(async () => null), iniciar: vi.fn(async () => resultadoInicio) }
  const video = { ...noopPipeline, iniciar: vi.fn(async () => ({ ...resultadoInicio, formato: "video_60s" })) }

  const repo = {
    obterBrief: vi.fn(async (briefId: number) => (briefId === 5 ? briefArte() : null)),
    obterPeca: vi.fn(async () => pecaFalho()),
  }
  const arteRepo = { paraProjeto: async () => repo } as unknown as ResolvedorDeRepositorioArte
  const filas = { paraProjeto: async () => ({}) } as unknown as ResolvedorDeFilas
  const workers = { paraProjeto } as unknown as OrquestradorWorkerService

  const service = new GeracaoService(
    arte as never,
    video as never,
    noopPipeline as never,
    noopPipeline as never,
    verificacao as never,
    carrossel as never,
    {} as never,
    arteRepo,
    filas,
    undefined,
    workers,
  )

  // env do teste: só liga quando a cena pede ENV_ON
  for (const chave of Object.keys(ENV_ON)) delete process.env[chave]
  if (opcoes.env) {
    for (const [chave, valor] of Object.entries(opcoes.env)) {
      if (valor === undefined) delete process.env[chave]
      else process.env[chave] = valor
    }
  }

  vi.spyOn(Logger.prototype, "log").mockImplementation((msg: unknown) => {
    logs.push(String(msg))
    return undefined as never
  })
  vi.spyOn(Logger.prototype, "warn").mockImplementation((msg: unknown) => {
    warns.push(String(msg))
    return undefined as never
  })

  return {
    service,
    logs,
    warns,
    paraProjeto,
    start: worker.start,
    worker,
    arteIniciar: arte.iniciar,
    revisaoIniciar: video.iniciar,
  }
}

afterEach(() => {
  delete process.env[ENV_ORQUESTRADOR_WORKER_ENABLED]
  vi.restoreAllMocks()
})

// ============================================================================
// (b) solicitar/revisao garantem worker ativo (flag ON)
// ============================================================================

describe("liga-worker no enqueue — solicitar/revisao (flag ON)", () => {
  it("solicitar: paraProjeto(projetoId) → start do worker, sem restart", async () => {
    const cena = montarCena({ env: ENV_ON })
    const r = await cena.service.solicitarGeracao({ projetoId: PROJETO, briefId: 5 })
    expect(r.pecaId).toBe(42)
    expect(cena.paraProjeto).toHaveBeenCalledTimes(1)
    expect(cena.paraProjeto).toHaveBeenCalledWith(PROJETO)
    expect(cena.worker.start).toHaveBeenCalledTimes(1)
    expect(cena.logs).toContain(`[orquestrador] worker ativo projeto=${PROJETO}`)
  })

  it("revisao (origem falho sem comentário): também garante worker ativo", async () => {
    const cena = montarCena({ env: ENV_ON })
    const r = await cena.service.solicitarNovaRevisao({
      projetoId: PROJETO,
      briefId: 5,
      pecaOrigemId: 4,
    })
    expect(r.pecaId).toBe(42)
    expect(cena.paraProjeto).toHaveBeenCalledWith(PROJETO)
    expect(cena.worker.start).toHaveBeenCalledTimes(1)
  })

  it("enqueues repetidos: start re-chamado (guard é do worker), log ATIVO único", async () => {
    const cena = montarCena({ env: ENV_ON })
    await cena.service.solicitarGeracao({ projetoId: PROJETO, briefId: 5 })
    await cena.service.solicitarNovaRevisao({
      projetoId: PROJETO,
      briefId: 5,
      pecaOrigemId: 4,
    })
    expect(cena.paraProjeto).toHaveBeenCalledTimes(2)
    expect(cena.worker.start).toHaveBeenCalledTimes(2)
    expect(
      cena.logs.filter((m) => m.includes(`[orquestrador] worker ativo projeto=${PROJETO}`)),
    ).toHaveLength(1)
  })

  it("peça em fila nasce ANTES do liga: falha de start NÃO derruba a solicitação (warn)", async () => {
    const cena = montarCena({ env: ENV_ON, startFalha: true })
    const r = await cena.service.solicitarGeracao({ projetoId: PROJETO, briefId: 5 })
    expect(r.pecaId).toBe(42) // job já enfileirado — a fila nunca trava
    expect(cena.warns.some((m) => m.includes("liga-worker no enqueue falhou"))).toBe(true)
    expect(cena.logs.filter((m) => m.includes("worker ativo"))).toHaveLength(0)
  })

  it("falha de paraProjeto (banco do projeto) vira warn, resposta intacta", async () => {
    const cena = montarCena({ env: ENV_ON, paraProjetoFalha: true })
    await expect(
      cena.service.solicitarGeracao({ projetoId: PROJETO, briefId: 5 }),
    ).resolves.toMatchObject({ pecaId: 42 })
    expect(cena.warns.some((m) => m.includes("liga-worker no enqueue falhou"))).toBe(true)
  })

  it("core falhou (brief inexistente) → nenhum liga: job nunca foi criado", async () => {
    const cena = montarCena({ env: ENV_ON })
    // brief status errado → throws antes do garantirWorkerDoProjeto
    await expect(
      cena.service.solicitarGeracao({ projetoId: PROJETO, briefId: 999 }),
    ).rejects.toThrow()
    expect(cena.paraProjeto).not.toHaveBeenCalled()
  })
})

// ============================================================================
// Gate: mesma env exata do arranque; OFF/ausente = no-op
// ============================================================================

describe("gate ORQUESTRADOR_WORKER_ENABLED no enqueue", () => {
  it("flag ausente → no-op (solicitar segue funcionando via boot/arranque)", async () => {
    const cena = montarCena()
    await cena.service.solicitarGeracao({ projetoId: PROJETO, briefId: 5 })
    expect(cena.paraProjeto).not.toHaveBeenCalled()
    expect(cena.worker.start).not.toHaveBeenCalled()
    expect(cena.logs).toHaveLength(0)
    expect(cena.warns).toHaveLength(0)
  })

  it.each([
    ["vazio", ""],
    ["false", "false"],
    ["TRUE (maiúsculas não valem)", "TRUE"],
    ["1", "1"],
  ])("flag %s → no-op", async (_rotulo, valor) => {
    const cena = montarCena({ env: { [ENV_ORQUESTRADOR_WORKER_ENABLED]: valor } })
    await cena.service.solicitarGeracao({ projetoId: PROJETO, briefId: 5 })
    await cena.service.solicitarNovaRevisao({
      projetoId: PROJETO,
      briefId: 5,
      pecaOrigemId: 4,
    })
    expect(cena.paraProjeto).not.toHaveBeenCalled()
    expect(cena.worker.start).not.toHaveBeenCalled()
  })

  it("re-export do arranque mantém a env canônica (contrato antigo intacto)", async () => {
    expect(ENV_DO_ARRANQUE).toBe(ENV_ORQUESTRADOR_WORKER_ENABLED)
    expect(ENV_DO_ARRANQUE).toBe("ORQUESTRADOR_WORKER_ENABLED")
  })
})

// ============================================================================
// Idempotência real da costura: registrarPipelines 2x = 1 hook de re-check
// ============================================================================

describe("registrarPipelines register-once (WeakSet) no worker real", () => {
  function montarWorkerReal() {
    const fila = new MemoriaFilaRepositorio()
    const jobs = new RepositorioJobsOrquestradorMemoria()
    const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub" }
    const registry = new ProvedorRegistry(
      { paraProjeto: async () => new RepositorioProvedoresModelosMemoria() },
      cofre,
    )
    const notificador = new NotificadorFalhaAdmin({
      usuarioAdminId: null,
      resolvedorJobs: new ResolvedorJobsMemoria(jobs),
    })
    const worker = new OrquestradorWorker(
      { projetoId: PROJETO, fila, registry, jobs, notificador },
      { workerId: "WLigaEnqueue" },
    )
    return { worker }
  }

  function montarFachada(verificacao: { registrarNo: () => void; reexecutarVerificacao: ReturnType<typeof vi.fn> }) {
    const arte = {
      registrarNo: (w: { registrarHandler: (t: string, h: unknown) => unknown }) => {
        w.registrarHandler("imagem", async () => ({}) as never)
      },
      iniciar: vi.fn(async () => resultadoInicio),
    }
    const repo = { obterBrief: vi.fn(async () => briefArte()), obterPeca: vi.fn(async () => pecaFalho()) }
    return new GeracaoService(
      arte as never,
      { registrarNo: vi.fn() } as never,
      { registrarNo: vi.fn() } as never,
      { registrarNo: vi.fn() } as never,
      verificacao as never,
      { registrarNo: vi.fn(), tentarExecutar: vi.fn(async () => null) } as never,
      {} as never,
      { paraProjeto: async () => repo } as unknown as ResolvedorDeRepositorioArte,
      { paraProjeto: async () => ({}) } as unknown as ResolvedorDeFilas,
      undefined,
      undefined,
    )
  }

  it("2x registrarPipelines no MESMO worker → nenhum hook adicional; re-check 1x por sucesso", async () => {
    const { worker } = montarWorkerReal()
    const registrarAposSucesso = vi.spyOn(worker, "registrarAposSucesso")
    const registrarHandler = vi.spyOn(worker, "registrarHandler")
    const reexecutarVerificacao = vi.fn(async () => undefined)
    const service = montarFachada({ registrarNo: () => {}, reexecutarVerificacao })

    service.registrarPipelines(worker)
    const aposPrimeira = registrarAposSucesso.mock.calls.length
    const handlersPrimeiro = registrarHandler.mock.calls.length
    expect(aposPrimeira).toBeGreaterThan(0)

    // Segunda costura do MESMO worker (boot + enqueue coexistindo): nada entra.
    service.registrarPipelines(worker)
    service.registrarPipelines(worker)
    expect(registrarAposSucesso.mock.calls.length).toBe(aposPrimeira)
    expect(registrarHandler.mock.calls.length).toBe(handlersPrimeiro)

    // Prova funcional: o hook de re-check capturado roda 1x por sucesso e só
    // para jobs com meta de arte (carrossel/B-roll ficam de fora).
    const hooks = registrarAposSucesso.mock.calls
      .filter(([tipo]) => tipo === "imagem")
      .map(([, fn]) => fn!)
    expect(hooks).toHaveLength(1)
    const ctx = {
      projetoId: PROJETO,
      entradaBase: {
        [CHAVE_META_PIPELINE]: { origem: "arte", pecaId: 77, especificacao: {} },
      },
    }
    await hooks[0]!(ctx as never, {} as never)
    expect(reexecutarVerificacao).toHaveBeenCalledTimes(1)
    expect(reexecutarVerificacao).toHaveBeenCalledWith({ projetoId: PROJETO, pecaId: 77 })

    await hooks[0]!({ projetoId: PROJETO, entradaBase: {} } as never, {} as never)
    expect(reexecutarVerificacao).toHaveBeenCalledTimes(1) // sem meta arte → no-op
  })

  it("workers DISTINTOS (outro projeto/worker recriado) são costurados cada um", () => {
    const a = montarWorkerReal().worker
    const b = new OrquestradorWorker(
      {
        projetoId: 7,
        fila: new MemoriaFilaRepositorio(),
        registry: new ProvedorRegistry(
          { paraProjeto: async () => new RepositorioProvedoresModelosMemoria() },
          { resolverPonteiro: async () => "stub" },
        ),
        jobs: new RepositorioJobsOrquestradorMemoria(),
        notificador: new NotificadorFalhaAdmin({ usuarioAdminId: null }),
      },
      { workerId: "WB" },
    )
    const reexecutarVerificacao = vi.fn(async () => undefined)
    const service = montarFachada({ registrarNo: () => {}, reexecutarVerificacao })
    const spyA = vi.spyOn(a, "registrarAposSucesso")
    const spyB = vi.spyOn(b, "registrarAposSucesso")
    service.registrarPipelines(a)
    service.registrarPipelines(b)
    expect(spyA.mock.calls.length).toBeGreaterThan(0)
    expect(spyB.mock.calls.length).toBe(spyA.mock.calls.length)
  })
})
