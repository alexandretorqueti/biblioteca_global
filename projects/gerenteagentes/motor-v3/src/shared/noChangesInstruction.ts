/**
 * Ensino canônico do marcador ::NO_CHANGES:: para o agente DEV
 * (incidente da subtarefa 1718 / tarefa 1181, 2026-12-03).
 *
 * O gate do WorkerLauncher aceita ::DONE:: sem diff por quatro portas:
 * marcador ::NO_CHANGES:: (regex /::NO_CHANGES::/i em primitives/session.ts),
 * flag `allowNoChanges`, base já entregue (`isDeliveredCommittedBase`) e
 * evidência legacy com repositório principal limpo. Até o incidente, o
 * briefing de missão DEV só ensinava ::DONE:: — o DEV respondeu corretamente
 * ::DONE:: sem diff (bootstrap idempotente já satisfeito na base) e foi
 * bloqueado terminalmente duas vezes por seguir um protocolo que nunca lhe
 * foi ensinado.
 *
 * Este módulo centraliza a formulação — reutilizando a frase já existente
 * para subtarefas analíticas em SubtaskExecutionConsumer — para que briefing
 * inicial, continuação e re-orientação ensinem exatamente o mesmo texto.
 */

/** Fórmula canônica do marcador (idêntica à usada para subtarefas analíticas). */
export const NO_CHANGES_MARKER_SENTENCE =
  'Quando a subtarefa não exigir alteração no código-fonte (ex: apenas executar testes, verificar configuração, confirmar comportamento), use ::DONE:: acompanhado de ::NO_CHANGES:: na resposta final.'

/**
 * Instrução completa para subtarefas com código (code_change e legado/NULL):
 * quando não houver alteração legítima a fazer, entregar relatório de
 * validação por extenso e finalizar com os dois marcadores na última linha,
 * sem fabricar diff.
 */
export function buildNoChangesInstruction(): string[] {
  return [
    'Se a subtarefa NÃO exigir nenhuma alteração de código-fonte (ex: bootstrap idempotente já satisfeito na base, verificação pura), não altere o código apenas para produzir diff.',
    NO_CHANGES_MARKER_SENTENCE,
    'Nesse caso, entregue o relatório de validação por extenso (comandos executados e respectivos resultados) e finalize a resposta com ::DONE:: ::NO_CHANGES:: na última linha (dois-pontos duplos nos dois lados, exatamente como o parser espera).',
  ]
}
