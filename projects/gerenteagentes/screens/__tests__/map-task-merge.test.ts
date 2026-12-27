/**
 * Testes do helper puro de identidade/merge de tarefas do canal "map"
 * (task-p2-1298, subtarefa 1 — bugs B1/B4 do processo websocket).
 *
 * B1: projetoId da tarefa NUNCA vem do envelope/snapshot (tenant); sempre de
 * `managedProjectId`, com fallback para o projeto anterior da tarefa.
 * B4: merge campo a campo — campos ausentes do snapshot (descricao,
 * subtaskCount, capacityWait…) preservam o valor anterior.
 */
import { describe, expect, it } from "vitest"
import { applyVisibleTaskFacts, mergeSnapshotTaskIntoTask, pickVisibleTaskFacts, taskFromCreatedEvent } from "../map-task-merge"

const TENANT = 640
const MANAGED = 7

function previousTask() {
  return {
    id: 42,
    titulo: "Tarefa anterior",
    descricao: "Descrição da carga REST",
    tipo: "desenvolvimento",
    status: "running",
    projetoId: MANAGED,
    dependsOnTaskId: 41,
    dependsOnTaskIds: [41],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    externalId: "task-p2-x",
    subtaskCount: 5,
    capacityWait: null,
    funcionalidadeId: 3,
    // Propriedades visíveis (task-p2-1371/2) — valores não-neutros de propósito:
    // a preservação deve valer também para `false`/`0` (não é "valor fuzzy").
    pausada: true,
    pausedAt: "2026-12-05T08:00:00.000Z",
    autoStart: false,
    urgente: true,
    maxRework: 2,
    hardTimeoutMs: 5400000,
    bootRetryCount: 0,
  }
}

describe("mergeSnapshotTaskIntoTask (B1/B4)", () => {
  it("usa managedProjectId do snapshot como projetoId da tarefa (nunca o tenant)", () => {
    const merged = mergeSnapshotTaskIntoTask(
      previousTask(),
      { taskId: 42, title: "Tarefa anterior", status: "running", managedProjectId: MANAGED },
      TENANT,
    )
    expect(merged.projetoId).toBe(MANAGED)
    expect(merged.projetoId).not.toBe(TENANT)
  })

  it("sem managedProjectId no snapshot, mantém o projeto anterior da tarefa", () => {
    const merged = mergeSnapshotTaskIntoTask(
      previousTask(),
      { taskId: 42, title: "Tarefa anterior", status: "running" },
      TENANT,
    )
    expect(merged.projetoId).toBe(MANAGED)
  })

  it("tarefa nova sem managedProjectId e sem anterior cai no fallback do canal (último recurso)", () => {
    const merged = mergeSnapshotTaskIntoTask(
      undefined,
      { taskId: 99, title: "Tarefa 99", status: "planned" },
      TENANT,
    )
    expect(merged.projetoId).toBe(TENANT)
    expect(merged.titulo).toBe("Tarefa 99")
  })

  it("merge preserva campo a campo o que o snapshot não traz (descricao, subtaskCount, capacityWait, tipo…)", () => {
    const merged = mergeSnapshotTaskIntoTask(
      previousTask(),
      { taskId: 42, title: "Tarefa anterior", status: "completed", updatedAt: "2026-12-02T10:00:00.000Z", managedProjectId: MANAGED, counters: { total: 6 } },
      TENANT,
    )
    expect(merged.status).toBe("completed")
    expect(merged.updatedAt).toBe("2026-12-02T10:00:00.000Z")
    expect(merged.descricao).toBe("Descrição da carga REST")
    expect(merged.subtaskCount).toBe(6)
    expect(merged.tipo).toBe("desenvolvimento")
    expect(merged.dependsOnTaskIds).toEqual([41])
    expect(merged.externalId).toBe("task-p2-x")
    expect(merged.funcionalidadeId).toBe(3)
    expect(merged.createdAt).toBe("2026-12-01T10:00:00.000Z")
  })

  it("snapshot sem counters não apaga subtaskCount anterior; com counters, atualiza", () => {
    const semCounters = mergeSnapshotTaskIntoTask(
      previousTask(),
      { taskId: 42, title: "Tarefa anterior", status: "running", managedProjectId: MANAGED },
      TENANT,
    )
    expect(semCounters.subtaskCount).toBe(5)
    const comCounters = mergeSnapshotTaskIntoTask(
      previousTask(),
      { taskId: 42, title: "Tarefa anterior", status: "running", managedProjectId: MANAGED, counters: { total: 9, pending: 2, running: 3, completed: 3, failed: 1 } },
      TENANT,
    )
    expect(comCounters.subtaskCount).toBe(9)
  })

  it("capacityWait do snapshot é preservado quando o snapshot o traz", () => {
    const wait = { phase: "development" as const, reasonCode: "provider_limit" as const, limitScope: "provider" as const, limitValue: 1, provider: "vllm", retryAt: null }
    const merged = mergeSnapshotTaskIntoTask(
      previousTask(),
      { taskId: 42, title: "Tarefa anterior", status: "planned", managedProjectId: MANAGED, capacityWait: wait },
      TENANT,
    )
    expect(merged.capacityWait).toEqual(wait)
  })

  it("snapshot sem as propriedades visíveis preserva pausada/auto-start/urgente/limites do estado anterior (task-p2-1371/2)", () => {
    const merged = mergeSnapshotTaskIntoTask(
      previousTask(),
      { taskId: 42, title: "Tarefa anterior", status: "running", managedProjectId: MANAGED },
      TENANT,
    )
    expect(merged.pausada).toBe(true)
    expect(merged.pausedAt).toBe("2026-12-05T08:00:00.000Z")
    expect(merged.autoStart).toBe(false)
    expect(merged.urgente).toBe(true)
    expect(merged.maxRework).toBe(2)
    expect(merged.hardTimeoutMs).toBe(5400000)
    expect(merged.bootRetryCount).toBe(0)
  })
})

describe("taskFromCreatedEvent (B1)", () => {
  const envelope = {
    eventId: "evt-1",
    occurredAt: "2026-12-15T12:00:00.000Z",
    source: "gerenteagentes-api",
    // Tenant que roteia o canal — NUNCA identidade de projeto da tarefa.
    projectId: TENANT,
    taskId: 100,
    type: "task.created" as const,
    payload: { title: "Nova tarefa", status: "draft", managedProjectId: MANAGED },
  }

  it("usa payload.managedProjectId, nunca event.projectId (tenant)", () => {
    const task = taskFromCreatedEvent(envelope, undefined, TENANT)
    expect(task.projetoId).toBe(MANAGED)
    expect(task.projetoId).not.toBe(TENANT)
    expect(task.titulo).toBe("Nova tarefa")
    expect(task.status).toBe("draft")
  })

  it("sem managedProjectId no payload, mantém o projeto da tarefa existente", () => {
    const task = taskFromCreatedEvent({ ...envelope, payload: { title: "Nova tarefa", status: "draft" } }, previousTask(), TENANT)
    expect(task.projetoId).toBe(MANAGED)
  })

  it("sem managedProjectId e sem tarefa existente, cai no fallback do canal", () => {
    const task = taskFromCreatedEvent({ ...envelope, payload: { title: "Nova tarefa", status: "draft" } }, undefined, TENANT)
    expect(task.projetoId).toBe(TENANT)
  })

  it("aceita managedProjectId como string numérica", () => {
    const task = taskFromCreatedEvent({ ...envelope, payload: { title: "Nova tarefa", managedProjectId: "7" } }, undefined, TENANT)
    expect(task.projetoId).toBe(MANAGED)
  })
})

describe("pickVisibleTaskFacts (task-p2-1371/2)", () => {
  it("lê camelCase e snake_case e retorna apenas as chaves presentes no payload", () => {
    const facts = pickVisibleTaskFacts({ auto_start: true, urgente: 1, max_rework: "3", hard_timeout_ms: 5400000 })
    expect(facts).toEqual({ autoStart: true, urgente: true, maxRework: 3, hardTimeoutMs: 5400000 })
    // Chave ausente ≠ "limpar": pausada/pausedAt/bootRetryCount não afirmados não entram.
    expect(Object.prototype.hasOwnProperty.call(facts, "pausada")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(facts, "pausedAt")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(facts, "bootRetryCount")).toBe(false)
  })

  it("deriva pausada de paused_at; paused_at null afirma sem-pausa (pausada=false)", () => {
    expect(pickVisibleTaskFacts({ paused_at: "2026-12-20T10:00:00Z" })).toEqual({ pausedAt: "2026-12-20T10:00:00Z", pausada: true })
    expect(pickVisibleTaskFacts({ pausedAt: null })).toEqual({ pausedAt: null, pausada: false })
  })

  it("pausada booleana explícita vence a derivação; aceita externalId/funcionalidadeId/bootRetryCount", () => {
    const facts = pickVisibleTaskFacts({ pausada: false, paused_at: "2026-12-20T10:00:00Z", external_id: "task-p2-1371", funcionalidade_id: 12, boot_retry_count: 2 })
    expect(facts.pausada).toBe(false)
    expect(facts.pausedAt).toBe("2026-12-20T10:00:00Z")
    expect(facts.externalId).toBe("task-p2-1371")
    expect(facts.funcionalidadeId).toBe(12)
    expect(facts.bootRetryCount).toBe(2)
  })
})

describe("applyVisibleTaskFacts (task-p2-1371/2, R4)", () => {
  const base = { id: 1, titulo: "T", status: "running", projetoId: MANAGED, pausada: false, pausedAt: null, autoStart: true, urgente: false }

  it("payload sem as chaves não descarta o estado otimista local", () => {
    // O helper não transporta `status` (pertence ao chamador, que já o aplicou no alvo):
    // aqui o alvo vem com status 'blocked' e o payload sem as chaves visíveis.
    const next = applyVisibleTaskFacts({ ...base, status: "blocked" }, { status: "blocked" }, "2026-12-26T00:00:00Z")
    expect(next.status).toBe("blocked")
    expect(next.pausada).toBe(false)
    expect(next.autoStart).toBe(true)
    expect(next.urgente).toBe(false)
    expect(next.pausedAt).toBeNull()
  })

  it("status 'paused' no evento prova a pausa mesmo sem o campo no payload", () => {
    const next = applyVisibleTaskFacts(base, { status: "paused" }, "2026-12-26T00:00:00Z")
    expect(next.pausada).toBe(true)
    expect(next.pausedAt).toBe("2026-12-26T00:00:00Z")
  })

  it("sair de 'paused' NÃO limpa pausada por inferência — só campo explícito limpa", () => {
    const paused = { ...base, pausada: true, pausedAt: "2026-12-25T23:00:00Z" }
    const running = applyVisibleTaskFacts(paused, { status: "running" }, "2026-12-26T01:00:00Z")
    expect(running.pausada).toBe(true)
    const cleared = applyVisibleTaskFacts(paused, { status: "running", paused_at: null }, "2026-12-26T01:00:00Z")
    expect(cleared.pausada).toBe(false)
    expect(cleared.pausedAt).toBeNull()
  })

  it("campos explícitos do payload sobrescrevem o estado anterior", () => {
    const next = applyVisibleTaskFacts(base, { auto_start: false, urgente: true, max_rework: 4, boot_retry_count: 1, tipo: "desenvolvimento" })
    expect(next.autoStart).toBe(false)
    expect(next.urgente).toBe(true)
    expect(next.maxRework).toBe(4)
    expect(next.bootRetryCount).toBe(1)
    expect(next.tipo).toBe("desenvolvimento")
  })
})

describe("taskFromCreatedEvent preserva propriedades visíveis (task-p2-1371/2)", () => {
  it("traz pausada/pausedAt/autoStart/urgente do payload do evento de criação", () => {
    const task = taskFromCreatedEvent({
      eventId: "evt-2",
      occurredAt: "2026-12-26T10:00:00.000Z",
      source: "gerenteagentes-api",
      projectId: TENANT,
      taskId: 101,
      type: "task.created",
      payload: { title: "Criada", status: "planned", managedProjectId: MANAGED, paused_at: "2026-12-26T10:00:00.000Z", auto_start: true, urgente: false, external_id: "ext-101" },
    }, undefined, TENANT)
    expect(task.pausada).toBe(true)
    expect(task.pausedAt).toBe("2026-12-26T10:00:00.000Z")
    expect(task.autoStart).toBe(true)
    expect(task.urgente).toBe(false)
    expect(task.externalId).toBe("ext-101")
  })

  it("payload sem as chaves mantém o que já era conhecido da tarefa existente", () => {
    const task = taskFromCreatedEvent({
      eventId: "evt-3",
      occurredAt: "2026-12-26T11:00:00.000Z",
      source: "gerenteagentes-api",
      projectId: TENANT,
      taskId: 42,
      type: "task.created",
      payload: { title: "Re-sincronizada" },
    }, { ...previousTask(), projetoId: MANAGED }, TENANT)
    expect(task.pausada).toBe(true)
    expect(task.autoStart).toBe(false)
    expect(task.maxRework).toBe(2)
  })
})
