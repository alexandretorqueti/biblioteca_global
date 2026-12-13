import { NO_CHANGES_MARKER_SENTENCE, buildNoChangesInstruction } from './noChangesInstruction.js'

/**
 * Ensino canônico do protocolo de conclusão por `completion_kind`
 * (incidente da subtarefa 2147 / tarefa 1276, 2026-12-12).
 *
 * O bloco vivia embutido no header de `buildHardcodedPrompt`. Quando o
 * `promptResolver` responde o template gerenciado (`dev.primeira_rodada_tarefa`),
 * o header é substituído pelo texto do template — e o contrato específico do
 * completion_kind (especialmente os rótulos literais de `external_operation`)
 * desaparecia do briefing. O gate, porém, continuava cobrando o contrato:
 * `::DONE::` válido era recusado, a tentativa queimava e o modelo promovia —
 * exatamente a classe do incidente 1718, agora na vertente template×kind.
 *
 * Este módulo é a fonte única: o briefing hardcoded, a guarda invariante do
 * caminho resolvido e o re-brief corretivo compartilham o MESMO texto.
 */

/** Linhas do protocolo de conclusão para o completion_kind dado. */
export function buildCompletionKindBriefing(completionKind: string | null | undefined): string[] {
  if (completionKind === 'analysis' || completionKind === 'no_code_change') {
    return [
      'Esta subtarefa é analítica/sem alteração de código. Entregue o resultado solicitado sem modificar o Git.',
      NO_CHANGES_MARKER_SENTENCE,
      'Entregue o relatório de validação por extenso (comandos executados e respectivos resultados) e finalize com ::DONE:: ::NO_CHANGES:: na última linha.',
    ]
  }
  if (completionKind === 'external_operation') {
    return [
      'Esta subtarefa depende de uma operação externa e não exige diff Git.',
      'Antes de ::DONE::, responda obrigatoriamente com evidência estruturada em duas linhas: "O que foi feito: <ação executada>" e "Como verificar: <passos, comando, URL, estado ou outro critério observável>".',
      '::DONE:: sozinho, ou sem os dois campos preenchidos, será recusado e a subtarefa será reenviada para retry.',
    ]
  }
  // code_change e legado/NULL: o gate aceita entrega sem diff por quatro portas;
  // o briefing precisa ensinar o protocolo antes de cobrar (incidente 1718).
  return buildNoChangesInstruction()
}

/**
 * Guarda invariante para o caminho do template gerenciado: o que o template já
 * ensina não é repetido; o que falta (notadamente os rótulos de
 * `external_operation`) é anexado ao header resolvido. Detector conservador —
 * casa apenas os marcadores estruturais que o próprio parser do gate usa.
 */
export function completionKindProtocolGuard(
  templateText: string,
  completionKind: string | null | undefined,
): string[] {
  if (completionKind === 'external_operation') {
    return /o que foi feito/i.test(templateText) ? [] : buildCompletionKindBriefing(completionKind)
  }
  return /::NO_CHANGES::/i.test(templateText) ? [] : buildCompletionKindBriefing(completionKind)
}

/**
 * Mensagem única de re-orientação de evidência `external_operation` — usada
 * tanto no nudge da MESMA sessão no laço principal (tentativa estornada)
 * quanto no re-brief de sessão recuperada (incidente 3675). Fonte única para
 * o gate e o ensino nunca divergirem (lição da família 1718/1902/2147).
 */
export function buildExternalEvidenceRebriefMessage(): string {
  return [
    'external_operation exige evidência estruturada: informe “O que foi feito” e “Como verificar”.',
    'Reescreva o relatório final com duas seções rotuladas e não vazias — "O que foi feito" (aceita também "What was done") e "Como verificar" ("How to verify") —, em texto puro, negrito ou cabeçalho Markdown.',
    'Não refaça o trabalho nem altere código apenas para produzir evidência: liste os comandos e ações já executados nesta sessão e o caminho independente para conferir cada resultado. Mantenha ::DONE:: na última linha.',
    'Esta é uma reorientação corretiva única nesta sessão.',
  ].join('\n')
}
