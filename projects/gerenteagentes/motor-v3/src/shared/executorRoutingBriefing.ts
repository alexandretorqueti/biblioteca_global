/**
 * Ensino canônico do roteamento executor × projeto na GERAÇÃO DO PLANO MACRO
 * (incidente NicaPetShop 2026-12-16, geracoes_projeto #12 / tarefas 1299-1309).
 *
 * O gerador do plano macro emitia `executor="biblioteca-global"` em todas as
 * tarefas e o materializador alocava o plano inteiro no projeto da Biblioteca —
 * deixando o projeto captado sem nenhuma tarefa (Mapa de agentes, chat e
 * limites de capacidade no projeto errado). A regra de produto corrigida é:
 * **executor define quem executa, nunca o projeto dono da tarefa**.
 *
 * Mesma família da regra MEMORY `7510a9b9` (quem cobra contrato tem que
 * garantir o ensino em TODOS os caminhos de prompt): o template default do
 * catálogo ensina a regra no corpo, mas quando o template GERENCIADO
 * (prompts_agentes → prompts_versoes) responde, o texto pode não ensinar —
 * este módulo é a fonte única do adendo determinístico aplicado na montagem
 * do prompt (`applyExecutorRoutingAddendum`). O que o template já ensina não
 * é repetido (detector conservador pela frase-sentinela).
 */

/** Frase-sentinela do ensino (catálogo e adendo a usam literalmente). */
const SENTINELA = 'executor define quem executa'

/** Bloco canônico de ensinamento — mesmas linhas no catálogo e no adendo. */
export function buildExecutorRoutingBriefing(): string[] {
  return [
    '== ROTEAMENTO executor × projeto (regra canônica do Motor) ==',
    '- EXECUTOR DEFINE QUEM EXECUTA, NUNCA O PROJETO DONO DA TAREFA: o campo "executor" de cada tarefa macro aceita apenas "biblioteca-global" ou "agente-projeto" e seleciona SOMENTE o agente executor.',
    '- As tarefas macro do plano pertencem sempre ao projeto planejado: dono, chat, pipeline, Mapa de agentes e limites de capacidade ficam no projeto do plano. Um plano do projeto X nunca aloca tarefas em outro projeto.',
    '- Monorepo: o agente biblioteca-global executa tarefas CRUD/config dentro do repo da Biblioteca, mas as tarefas continuam sendo do projeto captado. Standalone: projeto com agente próprio usa executor "agente-projeto".',
    '- A tarefa de setup do projeto fica no projeto biblioteca-global como bootstrap criado pelo Motor (com a origem registrada); o plano não deve criá-la nem nomeá-la.',
  ]
}

/**
 * Guarda determinística para o caminho do template gerenciado: devolve o
 * bloco de ensino apenas quando o texto do prompt ainda não ensina a regra
 * (o que já é ensinado não se repete — padrão `completionKindProtocolGuard`).
 */
export function executorRoutingProtocolGuard(promptText: string): string[] {
  if (new RegExp(SENTINELA, 'i').test(promptText)) return []
  return buildExecutorRoutingBriefing()
}

/**
 * Aplicador único do adendo na montagem do prompt de geração: retorna o texto
 * com o bloco acrescentado quando a regra não está ensinada, ou o texto
 * original (sem duplicar) quando o template já ensina.
 */
export function applyExecutorRoutingAddendum(promptText: string): string {
  const guard = executorRoutingProtocolGuard(promptText)
  if (guard.length === 0) return promptText
  return `${promptText}\n\n${guard.join('\n')}`
}
