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
 * Ensino canônico do protocolo de conclusão do MONITOR PÓS-DEPLOY (tarefa
 * "Parede ::DONE:: da verificação pós-deploy", batch 1929 / deploy c3bab4a4,
 * 2026-12-15). Mesma família da regra 7510a9b9: o template gerenciado
 * `monitor.verificacao_pos_deploy` (v1, 2597 chars, verificado no banco de
 * produção em 15/12) ensina o contrato `VEREDITO:`/`## Findings` mas NUNCA
 * ensinou `::DONE::` — e `parseReply` (src/primitives/session.ts) cobra o
 * marcador para qualquer sessionKind. Resultado: a sessão do monitor trabalhou
 * ~14min, emitiu `VEREDITO: INCONGRUENTE` com achado real e o veredito foi
 * descartado (exaustão por violação de formato, `MOTOR_POSTDEPLOY_MAX_RETRIES=1`).
 *
 * O formato abaixo é idêntico ao que `PostDeployVerdictParser.ts` parseia
 * (`matchStatus`: linha `VEREDITO: ...`; `extractFindings`: `### Tarefa: <id>`
 * com campos `- Descrição:` / `- Evidência:` / `- Severidade:`) — alterar aqui
 * sem alterar o parser quebra a extração de findings.
 */
export function buildPostDeployProtocolBriefing(): string[] {
  const titulo = 'Protocolo de conclusão da verificação pós-deploy (obrigatório):'
  const somenteLeitura =
    'Missão somente leitura: inspecione produção (endpoints, logs, bundle, banco, browser), mas NUNCA altere código, Git, dados ou configurações.'
  const contrato = [
    'Responda com o veredito na primeira linha no formato exato: "VEREDITO: CONSISTENTE", "VEREDITO: INCONGRUENTE" ou "VEREDITO: INCONCLUSIVO".',
    'Se INCONGRUENTE, liste cada problema na seção "## Findings", com um bloco por tarefa no formato exato:',
    '"### Tarefa: <task_id>" seguido de "- Descrição: <o que está errado>", "- Evidência: <sondagem empírica, logs, endpoints>" e "- Severidade: high | medium | low".',
  ]
  const doneInstrucao =
    'Ao terminar a inspeção, finalize a resposta com o marcador ::DONE:: na última linha (exatamente "::DONE::", dois-pontos duplos dos dois lados). Sem ::DONE:: na última linha o veredito é descartado e a verificação falha por violação de formato.'
  return [titulo, somenteLeitura, ...contrato, doneInstrucao]
}

/**
 * Guarda conservadora do protocolo pós-deploy para o caminho do template
 * gerenciado: anexa o briefing SOMENTE quando o texto do template não ensina
 * `::DONE::` (o que já é ensinado não se repete — mesmo padrão de
 * `completionKindProtocolGuard`). O contrato VEREDITO/Findings não é
 * duplicado: quando o marcador falta mas o template já ensina o contrato
 * (caso da v1 ativa), só as linhas de protocolo de conclusão são acrescentadas.
 */
export function postDeployProtocolGuard(templateText: string): string[] {
  if (/::DONE::/i.test(templateText)) return []
  const [titulo, somenteLeitura, ...resto] = buildPostDeployProtocolBriefing()
  const contrato = resto.slice(0, resto.length - 1)
  const doneInstrucao = resto[resto.length - 1]!
  const teachesVerdictContract = /VEREDITO/i.test(templateText) && /Findings/i.test(templateText)
  // Template que já ensina o contrato VEREDITO/Findings: só acrescenta a
  // instrução de conclusão; template sem contrato nenhum: briefing completo.
  return teachesVerdictContract
    ? [titulo!, doneInstrucao]
    : [titulo!, somenteLeitura!, ...contrato, doneInstrucao]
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
