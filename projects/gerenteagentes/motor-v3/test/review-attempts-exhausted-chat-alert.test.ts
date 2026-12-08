// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  blockAlertMarker,
  buildBlockerChatAlertText,
  insertBlockerChatAlert,
  recommendedActionForBlockReason,
} from '../src/execution/blockerChatAlert.js'
import { REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON } from '../src/shared/reviewAttemptsBudget.js'

// ---------------------------------------------------------------------------
// task-p2-1236 (subtarefa 4) — regressão direta do módulo `blockerChatAlert`
// para o motivo durável novo `review_attempts_exhausted`.
//
// A subtarefa 3 provou o roteamento ponta a ponta pelo repositório
// (`review-attempts-exhausted-block.test.ts`); este arquivo fecha a outra
// metade do critério — o contraste UNIDADE por unidade do texto do alerta:
//  - título específico de revisão (o operador lê desde a primeira linha que foi
//    a REVISÃO que reprovou, não o programador que esgotou tentativas);
//  - nextStep default derivado de `recommendedActionForBlockReason` (ação
//    distinta do genérico, sem sobrescrever entrada explícita);
//  - não-regressão: todo outro block_reason mantém título/shape anteriores;
//  - deduplicação por marcador do blockId no INSERT (redelivery seguro) e
//    guardas de entrada inválida (nunca query sem blockId/databaseTaskId).
// ---------------------------------------------------------------------------

const REVIEW_EXHAUSTED_INPUT = {
  databaseTaskId: 1236,
  blockId: 501,
  taskId: 'task-p2-1236',
  subtaskId: 1978,
  blockReason: REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON,
  cause: `${REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON}: o revisor reprovou a entrega em 2 rodada(s) de reprovação`,
  evidence: JSON.stringify({
    error: `${REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON}: ...`,
    review: { verdict: 'reprovado', rounds: 2, rejections: 2, reviewMaxAttempts: 2 },
  }),
}

describe('buildBlockerChatAlertText — motivo review_attempts_exhausted (task-p2-1236)', () => {
  it('usa título específico de revisão e distingue do alerta genérico de falha terminal', () => {
    const texto = buildBlockerChatAlertText(REVIEW_EXHAUSTED_INPUT)
    const primeiraLinha = texto.split('\n')[0]

    expect(primeiraLinha).toContain('orçamento de rodadas de revisão esgotado')
    expect(primeiraLinha).not.toContain('falha terminal de subtarefa')

    // Cabeçalho identificador + marcador de idempotência na última linha.
    expect(texto).toContain('**Tarefa:** task-p2-1236 (id 1236)')
    expect(texto).toContain('**Subtarefa:** 1978')
    expect(texto).toContain(`**Causa:** ${REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON} —`)
    expect(texto.endsWith(blockAlertMarker(501))).toBe(true)
  })

  it('nextStep default vem de recommendedActionForBlockReason e fala de revisão, nunca de tentativas do programador', () => {
    const texto = buildBlockerChatAlertText(REVIEW_EXHAUSTED_INPUT)
    const action = recommendedActionForBlockReason(REVIEW_ATTEMPTS_EXHAUSTED_BLOCK_REASON)

    expect(texto).toContain(`**Próximo passo:** ${action}`)
    expect(texto).toContain('orçamento dedicado de rodadas de revisão')
    expect(texto).toContain('NÃO é esgotamento das tentativas de execução do programador')
    expect(texto).not.toContain('O programador esgotou as tentativas de execução desta subtarefa')
  })

  it('nextStep explícito do chamador tem precedência sobre a ação derivada (contrato inalterado)', () => {
    const texto = buildBlockerChatAlertText({ ...REVIEW_EXHAUSTED_INPUT, nextStep: 'Ação manual acordada' })
    expect(texto).toContain('**Próximo passo:** Ação manual acordada')
    // Título continua específico de revisão mesmo com nextStep sobrescrito.
    expect(texto.split('\n')[0]).toContain('orçamento de rodadas de revisão esgotado')
  })

  it('não-regressão: worker_exhausted e motivos comuns mantêm o título genérico de falha terminal', () => {
    for (const blockReason of ['worker_exhausted', 'subtask_terminal_failure', 'baseline_preflight_failed', 'outro_motivo']) {
      const texto = buildBlockerChatAlertText({ ...REVIEW_EXHAUSTED_INPUT, blockReason })
      expect(texto.split('\n')[0]).toContain('Bloqueio automático — falha terminal de subtarefa')
      expect(texto).not.toContain('orçamento de rodadas de revisão esgotado')
    }
  })

  it('evidência é limitada a 1000 caracteres e subtaskId nulo renderiza travessão (shape original preservado)', () => {
    const texto = buildBlockerChatAlertText({
      ...REVIEW_EXHAUSTED_INPUT,
      subtaskId: null,
      evidence: 'x'.repeat(2_500),
    })
    expect(texto).toContain('**Subtarefa:** —')
    expect(texto).toContain(`**Evidência:** ${'x'.repeat(1_000)}`)
    expect(texto).not.toContain('x'.repeat(1_001))
  })
})

describe('insertBlockerChatAlert — deduplicação e guardas com o motivo novo (task-p2-1236)', () => {
  function makeConnection(affectedRows: number) {
    const query = vi.fn().mockResolvedValue([{ affectedRows, insertId: affectedRows > 0 ? 777 : 0 }])
    return { connection: { query } as never, query }
  }

  it('primeira entrega insere a mensagem com o marcador do blockId nos parâmetros LIKE (idempotência estrutural)', async () => {
    const { connection, query } = makeConnection(1)

    const created = await insertBlockerChatAlert(connection, REVIEW_EXHAUSTED_INPUT)

    expect(created).toEqual({ id: 777, texto: expect.stringContaining('orçamento de rodadas de revisão esgotado') })
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, params] = query.mock.calls[0] as [string, unknown[]]
    expect(String(sql)).toContain('INSERT INTO tarefa_chats')
    expect(String(sql)).toContain('WHERE NOT EXISTS')
    expect(params).toEqual([
      1236,
      created!.texto,
      1236,
      `%${blockAlertMarker(501)}%`,
    ])
  })

  it('redelivery (affectedRows=0) devolve null sem quebrar — alerta único por bloqueio', async () => {
    const { connection } = makeConnection(0)
    await expect(insertBlockerChatAlert(connection, REVIEW_EXHAUSTED_INPUT)).resolves.toBeNull()
  })

  it('blockId ou databaseTaskId inválidos curto-circuitam antes de qualquer query', async () => {
    const { connection, query } = makeConnection(1)
    await expect(insertBlockerChatAlert(connection, { ...REVIEW_EXHAUSTED_INPUT, blockId: 0 })).resolves.toBeNull()
    await expect(insertBlockerChatAlert(connection, { ...REVIEW_EXHAUSTED_INPUT, databaseTaskId: -3 })).resolves.toBeNull()
    expect(query).not.toHaveBeenCalled()
  })
})
