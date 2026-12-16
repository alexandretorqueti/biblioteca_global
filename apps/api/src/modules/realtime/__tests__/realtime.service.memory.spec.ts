// @vitest-environment node
/**
 * B10 (task-p2-1298/2215) — tetes das estruturas de deduplicação do
 * RealtimeService. Antes, `envelopesPorId` e `eventosRecebidos` cresciam sem
 * limite (TODO(security) na classe). Válidos aqui:
 * - teto respeitado sob carga simulada acima da janela;
 * - idempotência recente preservada (reentrega dentro da janela retorna o
 *   mesmo envelope, sem erro);
 * - eviction é FIFO (sai o mais antigo, nunca o mais novo);
 * - janela de replay dos buffers capados (500/task, 5000/projeto) intacta.
 */
import { beforeEach, describe, expect, it } from "vitest"
import { RealtimeService } from "../realtime.service"

const LIMITE_ENVELOPES_POR_ID = 5000
const LIMITE_IDS_RECEBIDOS = 10000

function evento(i: number, projectId = 7, taskId = 42) {
  return {
    eventId: `evt-load-${i}`,
    occurredAt: "2026-12-16T12:00:00.000Z",
    source: "test",
    projectId,
    taskId,
    type: "task.updated" as const,
    payload: { n: i },
  }
}

describe("RealtimeService — tetes de dedup (B10)", () => {
  let service: RealtimeService

  beforeEach(() => {
    service = new RealtimeService()
  })

  it("envelopesPorId não cresce além do teto sob rajada de eventos únicos", () => {
    for (let i = 0; i < LIMITE_ENVELOPES_POR_ID + 1000; i++) {
      service.publicar(evento(i))
    }
    const envelopes = (service as unknown as { envelopesPorId: Map<string, unknown> }).envelopesPorId
    const recebidos = (service as unknown as { eventosRecebidos: Set<string> }).eventosRecebidos
    expect(envelopes.size).toBeLessThanOrEqual(LIMITE_ENVELOPES_POR_ID)
    expect(recebidos.size).toBeLessThanOrEqual(LIMITE_IDS_RECEBIDOS)
  })

  it("reentrega de evento recente retorna o mesmo envelope (idempotência preservada)", () => {
    for (let i = 0; i < LIMITE_ENVELOPES_POR_ID + 100; i++) {
      service.publicar(evento(i))
    }
    // O último evento publicado está necessariamente dentro da janela mantida.
    const publicado = service.publicar(evento(LIMITE_ENVELOPES_POR_ID + 99))
    expect(publicado.sequence).toBe(LIMITE_ENVELOPES_POR_ID + 100)
    // Repetir não relança nem renumerar: devolve o envelope indexado.
    const repetido = service.publicar(evento(LIMITE_ENVELOPES_POR_ID + 99))
    expect(repetido).toBe(publicado)
  })

  it("eviction FIFO remove o registro mais antigo, nunca os recentes", () => {
    for (let i = 0; i < LIMITE_ENVELOPES_POR_ID + 10; i++) {
      service.publicar(evento(i))
    }
    const envelopes = (service as unknown as { envelopesPorId: Map<string, unknown> }).envelopesPorId
    expect(envelopes.has("evt-load-0")).toBe(false)
    expect(envelopes.has(`evt-load-${LIMITE_ENVELOPES_POR_ID + 9}`)).toBe(true)
  })

  it("aceitarUmaVez limita eventosRecebidos e mantém o dedup da janela recente", () => {
    for (let i = 0; i < LIMITE_IDS_RECEBIDOS + 500; i++) {
      expect(service.aceitarUmaVez(`inflight-${i}`)).toBe(true)
    }
    const recebidos = (service as unknown as { eventosRecebidos: Set<string> }).eventosRecebidos
    expect(recebidos.size).toBeLessThanOrEqual(LIMITE_IDS_RECEBIDOS)
    // Mais recente ainda é rejeitado; o mais antigo (evictado) pode ser aceito.
    expect(service.aceitarUmaVez(`inflight-${LIMITE_IDS_RECEBIDOS + 499}`)).toBe(false)
    expect(service.aceitarUmaVez("inflight-0")).toBe(true)
  })

  it("buffers de replay permanecem capados após a rajada (500/task, 5000/projeto)", () => {
    const porTarefa = (service as unknown as { eventos: Map<string, unknown[]> }).eventos
    const porProjeto = (service as unknown as { eventosPorProjeto: Map<number, unknown[]> }).eventosPorProjeto
    for (let i = 0; i < LIMITE_ENVELOPES_POR_ID + 500; i++) {
      service.publicar(evento(i, 7, 42))
    }
    expect(porTarefa.get("7:42")).toHaveLength(500)
    expect(porProjeto.get(7)).toHaveLength(5000)
  })
})
