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
import { mergeSnapshotTaskIntoTask, taskFromCreatedEvent } from "../map-task-merge"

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
