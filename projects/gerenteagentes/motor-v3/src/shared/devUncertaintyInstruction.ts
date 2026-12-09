/**
 * D8/T12 — Ensino canônico da seção opcional `PONTOS_DE_INCERTEZA` para o agente DEV.
 *
 * A redação abaixo é a FONTE ÚNICA do bloco: o fallback hardcoded
 * (`SubtaskExecutionConsumer.buildHardcodedPrompt`) a importa e a migration
 * `0121_dev_uncertainty_prompt.sql` a reproduz literalmente no `CONCAT` que gera
 * a NOVA versão administrável de `dev.primeira_rodada_tarefa` (nunca editar
 * versão em place — lição do padrão proibido de 0097). O teste
 * `dev-briefing-pontos-incerteza.test.ts` trava a igualdade dos três textos e a
 * compatibilidade com a gramática de `src/review/devUncertainty.ts` (ST1).
 *
 * Regra de ouro (D8): a seção NUNCA é gate — o incentivo do DEV é enviesado para
 * aprovar o próprio trabalho, então o bloco não promete nenhum efeito no
 * veredito; a seção é apenas insumo de auditoria/calibração (V5/V6, T6).
 *
 * O texto não contém aspas simples para poder ser embutido diretamente em
 * string literal SQL entre apóstrofos (migration 0121).
 */

/** Bloco canônico de ensino (parágrafo único; igual ao publicado pela migration 0121). */
export const DEV_UNCERTAINTY_INSTRUCTION =
  'Seção opcional PONTOS_DE_INCERTEZA (D8): se restou alguma incerteza sobre a sua entrega, declare-a na resposta final, imediatamente antes da última linha (a linha que contém ::DONE::). Formato aceito pelo motor: a palavra PONTOS_DE_INCERTEZA no início de uma linha, sozinha (com ou sem dois-pontos no final), seguida de um item por linha começando com hífen ou asterisco seguido de espaço ("- " ou "* "); alternativa inline: PONTOS_DE_INCERTEZA: item A; item B; item C (itens separados por ponto e vírgula na própria linha do cabeçalho). A seção termina na primeira linha vazia, em outro cabeçalho de seção ou na linha dos marcadores. Regra de ouro: a seção NUNCA é gate — declará-la não aprova nem bloqueia nada e não altera o veredito da revisão; é apenas insumo de auditoria e calibração. Se não há incerteza, não escreva a seção.'

/**
 * Motivo identificador fixo da versão publicada pela migration 0121.
 * Exportado para que testes localizem a linha exata em `prompts_versoes`.
 */
export const DEV_UNCERTAINTY_PROMPT_MOTIVO =
  'D8/T12: ensinar seção opcional PONTOS_DE_INCERTEZA no protocolo ::DONE:: do DEV (nunca gate)'
