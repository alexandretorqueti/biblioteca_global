// @vitest-environment node
/**
 * B10 (task-p2-1298/2215) — teto LRU do `previousStatusByTaskId` do
 * TaskStatusPollerService. O map crescía a cada tarefa vista pelo poller, sem
 * prune nem limite. Política validada:
 * - acima do teto, sai o registro menos recentemente visto (LRU);
 * - tarefa vista no poll é reposicionada (não se evicta uma tarefa ativa);
 * - id evictado volta como "primeira visão" no poll seguinte: o status é
 *   regravado SEM publicar evento falso de mudança (reconciliação limpa).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TaskStatusPollerService } from "../task-status-poller.service"

// Espelha o teto declarado no serviço (LIMITE_STATUS_ANTERIORES).
const LIMITE = 10_000

interface MotorTaskFake { id: string; status: string; title: string }

function resposta(tasks: MotorTaskFake[], timestamp = "2026-12-16T12:00:00.000Z") {
  const porStatus: Record<string, MotorTaskFake[]> = {}
  for (const t of tasks) (porStatus[t.status] ??= []).push(t)
  return JSON.stringify({ tasks: porStatus, timestamp, count: tasks.length })
}

function construir() {
  const config = { get: () => undefined } as never
  const factory = { obter: vi.fn(async () => ({}) ) } as never
  const boundary = { executar: vi.fn(async () => {}) } as never
  const service = new TaskStatusPollerService(config, undefined, factory, boundary)
  return { service, boundary }
}

async function comRespostas(service: TaskStatusPollerService, corpos: string[]) {
  let i = 0
  // motorGet é privado; o teste simula apenas a resposta HTTP do motor.
  ;(service as unknown as { motorGet: (p: string) => Promise<{ ok: boolean; status: number; body: string }> }).motorGet =
    async () => ({ ok: true, status: 200, body: corpos[Math.min(i++, corpos.length - 1)] ?? "" })
}

describe("TaskStatusPollerService — teto LRU do previousStatusByTaskId (B10)", () => {
  let service: TaskStatusPollerService
  let boundary: { executar: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    const ctx = construir()
    service = ctx.service
    boundary = ctx.boundary
  })

  function cache(): Map<string, string> {
    return (service as unknown as { previousStatusByTaskId: Map<string, string> }).previousStatusByTaskId
  }

  it("não cresce além do teto; os ids menos recentemente vistos são evictados", async () => {
    const tarefas = Array.from({ length: LIMITE + 5 }, (_, i) => ({ id: String(i + 1), status: "running", title: `T${i + 1}` }))
    await comRespostas(service, [resposta(tarefas)])
    await service.poll()
    expect(cache().size).toBeLessThanOrEqual(LIMITE)
    expect(cache().has("1")).toBe(false) // os 5 primeiros saíram (mais antigos)
    expect(cache().has("6")).toBe(true)
    expect(cache().has(String(LIMITE + 5))).toBe(true)
  })

  it("tarefa re-vista é reposicionada e não é evictada antes das ociosas", async () => {
    const iniciais = Array.from({ length: LIMITE }, (_, i) => ({ id: String(i + 1), status: "running", title: `T${i + 1}` }))
    await comRespostas(service, [
      resposta(iniciais),
      resposta([...iniciais.slice(1), { id: "1", status: "running", title: "T1" }, { id: String(LIMITE + 1), status: "running", title: "novo" }]),
    ])
    await service.poll()
    await service.poll()
    // "1" foi vista no poll 2 (reposicionado) → o eviction atinge "2" (órfão).
    expect(cache().has("1")).toBe(true)
    expect(cache().has("2")).toBe(false)
    expect(cache().size).toBe(LIMITE)
  })

  it("mudança de status real continua publicando reconciliação; id evictado volta como primeira visão sem publicar", async () => {
    const iniciais = Array.from({ length: LIMITE }, (_, i) => ({ id: String(i + 1), status: "running", title: `T${i + 1}` }))
    await comRespostas(service, [
      resposta(iniciais),
      resposta([...iniciais, { id: String(LIMITE + 1), status: "completed", title: "novo" }]), // evicta "1"
      resposta([{ id: "1", status: "completed", title: "T1" }, { id: "3", status: "running", title: "T3" }]), // "1" evictado reaparece (primeira visão; ao entrar, desloca "2")
      resposta([{ id: "3", status: "verified", title: "T3" }]), // transição real em tarefa mantida
    ])
    await service.poll() // 1..LIMITE registrados
    await service.poll() // +1 novo → evicta o menos recente "1"
    expect(cache().has("1")).toBe(false)
    expect(cache().has("2")).toBe(true)
    await service.poll() // "1" (evictado) reaparece: primeira visão → regrava sem publicar
    expect(cache().get("1")).toBe("completed")
    expect(boundary.executar).not.toHaveBeenCalled()
    await service.poll() // "3" muda running→verified: transição real → publica
    expect(boundary.executar).toHaveBeenCalledTimes(1)
  })
})
