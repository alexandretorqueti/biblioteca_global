// @vitest-environment node
/**
 * Testes do construtor do snapshot do Mapa de Agentes
 * (`GerenteAgentesService.construirSnapshotMapa`) — task-p2-1298, subtarefa 1
 * (bugs B1/B3/B4 do processo websocket).
 *
 * Garante:
 *  - `managedProjectId` (tarefas.projeto_id) por tarefa e `counters` por
 *    tarefa no snapshot (contrato §4.1);
 *  - ZERO chamadas HTTP ao motor por tarefa — o status/capacityWait são
 *    derivados em lote por SQL agregado (2 queries);
 *  - status derivados seguem a precedência canônica (terminal > paused >
 *    analyzing > blocked > subtarefas);
 *  - guarda defensiva de capacityWait em tarefa terminal (incidentes
 *    1023/1047 — tarefa concluída nunca projeta espera).
 *
 * O service é instanciado com dependências falsas: o construtor só lê
 * ConfigService; `dbDoMotor()` (privado) é substituído por um stub que
 * devolve um db Drizzle falso com `execute` e `select`.
 */
import { describe, expect, it } from "vitest"
import { GerenteAgentesService } from "../../api/gerenteagentes.service"

const TENANT = 640

interface FatoFake {
  tarefaId: number
  pausedAt: Date | null
  resourceWaitKey: string | null
  terminalStatus: string | null
  analysisStartedAt: Date | null
  clarificationPendingAt: Date | null
  integrationConfirmedAt: Date | null
  awaitingInteraction: number
  hasActiveBlocker: number
  deploySucceeded: number
  deployFailed: number
  administrativeDeployCancelled: number
  activeMonitorFix: number
  capacityWaitPhase?: string | null
  capacityWaitReasonCode?: string | null
  capacityWaitLimitScope?: string | null
  capacityWaitLimitValue?: number | null
  capacityWaitProvider?: string | null
  capacityWaitRetryAt?: Date | null
  capacityWaitSetupState?: string | null
  capacityWaitSetupError?: string | null
  capacityWaitDetail?: string | null
}

interface TarefaFake {
  id: number
  projetoId: number
  titulo: string
  externalId: string | null
  pausedAt: Date | null
  updatedAt: Date
}

interface SubtaskFake {
  tarefaId: number
  status: string
  integratedCode: number
  nonCodeKind: number
}

function serviceComBanco(opcoes: {
  tarefas: TarefaFake[]
  fatos: FatoFake[]
  subtarefas: SubtaskFake[]
  httpChamadas?: string[]
}) {
  const httpChamadas = opcoes.httpChamadas ?? []
  const configService = {
    get: (chave: string) => {
      if (chave === "MOTOR_VERSION") return "v3"
      if (chave === "MOTOR_API_PORT") return "3010"
      return undefined
    },
  }
  const service = new GerenteAgentesService(
    {} as never,
    {} as never,
    {} as never,
    configService as never,
  )
  // Guarda de não-regressão (B3): se o snapshot voltar a fazer 1 HTTP ao
  // motor por tarefa, o teste falha de forma explícita e rastreável.
  ;(service as unknown as { motorRequest: (...args: unknown[]) => Promise<never> }).motorRequest = (
    ...args: unknown[]
  ): Promise<never> => {
    httpChamadas.push(String(args[1] ?? ""))
    throw new Error(`construirSnapshotMapa não deve chamar o motor por tarefa: ${String(args[1] ?? "")}`)
  }
  // dbDoMotor é privado: stub para rotear as consultas do snapshot.
  ;(service as unknown as { dbDoMotor: () => Promise<unknown> }).dbDoMotor = async () => ({
    select: () => ({
      from: () => Promise.resolve(opcoes.tarefas),
    }),
    execute: async (query: unknown) => {
      const texto = extrairSql(query)
      // Detecta qual das 2 queries agregadas é esta pelas colunas do SELECT.
      if (texto.includes("capacity_wait_phase") || texto.includes("FROM tarefas t")) {
        const fatos = opcoes.fatos.map((f) => ({
          tarefaId: f.tarefaId,
          pausedAt: f.pausedAt,
          resourceWaitKey: f.resourceWaitKey,
          terminalStatus: f.terminalStatus,
          analysisStartedAt: f.analysisStartedAt,
          clarificationPendingAt: f.clarificationPendingAt,
          integrationConfirmedAt: f.integrationConfirmedAt,
          awaitingInteraction: f.awaitingInteraction,
          hasActiveBlocker: f.hasActiveBlocker,
          deploySucceeded: f.deploySucceeded,
          deployFailed: f.deployFailed,
          administrativeDeployCancelled: f.administrativeDeployCancelled,
          activeMonitorFix: f.activeMonitorFix,
          capacityWaitPhase: f.capacityWaitPhase ?? null,
          capacityWaitReasonCode: f.capacityWaitReasonCode ?? null,
          capacityWaitLimitScope: f.capacityWaitLimitScope ?? null,
          capacityWaitLimitValue: f.capacityWaitLimitValue ?? null,
          capacityWaitProvider: f.capacityWaitProvider ?? null,
          capacityWaitRetryAt: f.capacityWaitRetryAt ?? null,
          capacityWaitSetupState: f.capacityWaitSetupState ?? null,
          capacityWaitSetupError: f.capacityWaitSetupError ?? null,
          capacityWaitDetail: f.capacityWaitDetail ?? null,
        }))
        return [fatos]
      }
      if (texto.includes("subtarefas")) {
        // Replica o agregado SQL (1 linha por subtarefa; o service acumula por tarefa).
        return [opcoes.subtarefas.map((s) => ({ tarefaId: s.tarefaId, status: s.status, integratedCode: s.integratedCode, nonCodeKind: s.nonCodeKind }))]
      }
      return [[]]
    },
  })
  return { service, httpChamadas }
}

/** Achata os chunks de um objeto SQL do drizzle (StringChunk.value pode ser array ou string). */
function extrairSql(query: unknown): string {
  const raiz = query as { queryChunks?: unknown[] } | undefined
  if (!raiz?.queryChunks) return String(query ?? "")
  const partes: string[] = []
  const andar = (no: { queryChunks?: unknown[]; value?: unknown }): void => {
    if (no.queryChunks) {
      for (const chunk of no.queryChunks) andar(chunk as { queryChunks?: unknown[]; value?: unknown })
      return
    }
    const valor = no.value
    if (Array.isArray(valor)) partes.push(valor.map(String).join(""))
    else if (typeof valor === "string") partes.push(valor)
  }
  andar(raiz as { queryChunks?: unknown[]; value?: unknown })
  return partes.join("")
}

const tarefaBase: TarefaFake = {
  id: 42,
  projetoId: 7,
  titulo: "Tarefa do snapshot",
  externalId: "task-p2-42",
  pausedAt: null,
  updatedAt: new Date("2026-12-15T10:00:00.000Z"),
}

const fatoBase: FatoFake = {
  tarefaId: 42,
  pausedAt: null,
  resourceWaitKey: null,
  terminalStatus: null,
  analysisStartedAt: null,
  clarificationPendingAt: null,
  integrationConfirmedAt: null,
  awaitingInteraction: 0,
  hasActiveBlocker: 0,
  deploySucceeded: 0,
  deployFailed: 0,
  administrativeDeployCancelled: 0,
  activeMonitorFix: 0,
}

describe("construirSnapshotMapa — identidade de projeto e counters (B1/§4.1)", () => {
  it("inclui managedProjectId e counters por tarefa em cada item do snapshot", async () => {
    const { service } = serviceComBanco({
      tarefas: [tarefaBase],
      fatos: [fatoBase],
      // Ordem reproduz a precedência canônica: `failed` de subtarefa vence
      // `running` (DerivedTaskStatusResolver: failed → blocked → running).
      subtarefas: [
        { tarefaId: 42, status: "verified", integratedCode: 1, nonCodeKind: 0 },
        { tarefaId: 42, status: "pending", integratedCode: 0, nonCodeKind: 0 },
        { tarefaId: 42, status: "failed", integratedCode: 0, nonCodeKind: 0 },
        { tarefaId: 42, status: "running", integratedCode: 0, nonCodeKind: 0 },
      ],
    })
    const snapshot = await service.construirSnapshotMapa(TENANT)
    expect(snapshot.projectId).toBe(TENANT)
    expect(snapshot.tasks).toHaveLength(1)
    const task = snapshot.tasks[0]!
    expect(task.taskId).toBe(42)
    expect(task.managedProjectId).toBe(7)
    expect(task.managedProjectId).not.toBe(TENANT)
    expect(task.counters).toEqual({ total: 4, pending: 1, running: 1, completed: 1, failed: 1 })
    expect(task.status).toBe("failed")
    expect(snapshot.counters.total).toBe(1)
  })

  it("counters zerados para tarefa sem subtarefas", async () => {
    const { service } = serviceComBanco({ tarefas: [tarefaBase], fatos: [fatoBase], subtarefas: [] })
    const snapshot = await service.construirSnapshotMapa(TENANT)
    expect(snapshot.tasks[0]!.counters).toEqual({ total: 0, pending: 0, running: 0, completed: 0, failed: 0 })
    expect(snapshot.tasks[0]!.status).toBe("planned")
  })
})

describe("construirSnapshotMapa — derivação SQL em lote, sem N+1 HTTP (B3)", () => {
  it("não faz nenhuma chamada HTTP ao motor por tarefa", async () => {
    const httpChamadas: string[] = []
    const { service } = serviceComBanco({
      tarefas: [tarefaBase, { ...tarefaBase, id: 43, externalId: "task-p2-43" }, { ...tarefaBase, id: 44, externalId: "task-p2-44" }],
      fatos: [
        { ...fatoBase, tarefaId: 42 },
        { ...fatoBase, tarefaId: 43, terminalStatus: "completed" },
        { ...fatoBase, tarefaId: 44, pausedAt: new Date("2026-12-15T09:00:00.000Z") },
      ],
      subtarefas: [
        { tarefaId: 42, status: "running", integratedCode: 0, nonCodeKind: 0 },
        { tarefaId: 43, status: "verified", integratedCode: 1, nonCodeKind: 0 },
      ],
      httpChamadas,
    })
    await service.construirSnapshotMapa(TENANT)
    expect(httpChamadas).toEqual([])
  })

  it("status terminal, paused e blocked seguem a precedência canônica", async () => {
    const { service } = serviceComBanco({
      tarefas: [
        { ...tarefaBase, id: 42 },
        { ...tarefaBase, id: 43 },
        { ...tarefaBase, id: 44 },
        { ...tarefaBase, id: 45 },
      ],
      fatos: [
        { ...fatoBase, tarefaId: 42, terminalStatus: "cancelled" },
        // Pausa com subtarefas → `paused` (sem subtarefas seria `draft`).
        { ...fatoBase, tarefaId: 43, pausedAt: new Date("2026-12-15T09:00:00.000Z") },
        { ...fatoBase, tarefaId: 44, hasActiveBlocker: 1 },
        { ...fatoBase, tarefaId: 45, analysisStartedAt: new Date("2026-12-15T09:30:00.000Z") },
      ],
      subtarefas: [
        { tarefaId: 43, status: "pending", integratedCode: 0, nonCodeKind: 0 },
        { tarefaId: 44, status: "pending", integratedCode: 0, nonCodeKind: 0 },
      ],
    })
    const snapshot = await service.construirSnapshotMapa(TENANT)
    const porId = new Map(snapshot.tasks.map((t) => [t.taskId, t.status]))
    expect(porId.get(42)).toBe("cancelled")
    expect(porId.get(43)).toBe("paused")
    expect(porId.get(44)).toBe("blocked")
    expect(porId.get(45)).toBe("analyzing")
  })
})

describe("construirSnapshotMapa — capacityWait (guarda defensiva 1059)", () => {
  it("projeta espera de capacidade quando há phase e a tarefa não é terminal", async () => {
    const { service } = serviceComBanco({
      tarefas: [tarefaBase],
      fatos: [{
        ...fatoBase,
        capacityWaitPhase: "development",
        capacityWaitReasonCode: "provider_limit",
        capacityWaitLimitScope: "provider",
        capacityWaitLimitValue: 1,
        capacityWaitProvider: "vllm",
        capacityWaitRetryAt: new Date("2026-12-15T11:00:00.000Z"),
      }],
      subtarefas: [],
    })
    const snapshot = await service.construirSnapshotMapa(TENANT)
    expect(snapshot.tasks[0]!.capacityWait).toMatchObject({
      phase: "development",
      reasonCode: "provider_limit",
      limitScope: "provider",
      limitValue: 1,
      provider: "vllm",
    })
  })

  it("tarefa terminal nunca projeta espera (flags residuais no banco)", async () => {
    const { service } = serviceComBanco({
      tarefas: [tarefaBase],
      fatos: [{
        ...fatoBase,
        // `completed` sem subtarefas é fato terminal independente do tipo
        // (DerivedTaskStatusResolver: incidente 1029 → estação `closed`).
        terminalStatus: "completed",
        capacityWaitPhase: "development",
        capacityWaitReasonCode: "global_limit",
        capacityWaitLimitScope: "global",
        capacityWaitLimitValue: 2,
        capacityWaitProvider: null,
      }],
      subtarefas: [],
    })
    const snapshot = await service.construirSnapshotMapa(TENANT)
    expect(snapshot.tasks[0]!.status).toBe("closed")
    expect(snapshot.tasks[0]!.capacityWait).toBeNull()
  })
})
