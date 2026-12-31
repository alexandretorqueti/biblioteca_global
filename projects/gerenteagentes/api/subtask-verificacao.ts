/** Resultado da verificação pós-subtarefa por subtarefa — task-p2-1379, correção pós-deploy (batch deploy-c5e0ef61).
*
* Alimenta o botão "resultado da verificação" no detalhe da tarefa com todas as rodadas/opiniões registradas em `motor_subtask_reviews` para UMA subtarefa via junção lógica `(subtarefas.tarefa_id = :id) AND (subtarefas.seq = :seq)` (`subtarefa_id` é referência LÓGICA sem FK física — decisão 2 do cabeçalho da migration 0119). A consulta vive no service (`GerenteAgentesService.verificacaoSubtarefa`) seguindo a convenção de parâmetros via placeholders do drizzle já usada em `motorDetailTarefa`; este módulo exporta o contrato tipado das linhas devolvidas e os literais canônicos compartilhados com o service. Zero linhas casando ⇒ array vazio (nunca erro), desejado tanto para "subtarefa nunca verificada" quanto para reviews ainda não persistidas; tarefa/subtarefa inexistentes ⇒ 404 no controller/service. Ordenação estável round → opinion_index. Tenant-scoping implícito na conexão do projeto (`dbDoMotor()`). Escopo EXCLUSIVO da revisão pós-subtarefa (`MOTOR_SUBTASK_REVIEW_ENABLED`): nenhum dado de verificação pós-deploy entra aqui.
*/

/**
 * Colunas expostas pela consulta das rodadas de revisão (ordem idêntica ao
 * SELECT montado em `GerenteAgentesService.verificacaoSubtarefa`). O contrato
 * público é snake_case cru do MySQL; a UI normaliza camelCase defensivamente.
 */
export const SUBTASK_VERIFICACAO_COLUMNS = [
  'round',
  'opinion_index',
  'model',
  'verdict',
  'effective_verdict',
  'confidence',
  'summary',
  'reasons',
  'guidance',
  'divergent',
  'created_at',
] as const;

/**
 * Ordenação estável exigida pelo escopo: rodada → opinião. Identificadores
 * QUALIFICADOS com o alias `r.` (padrão das agregações de calibração em
 * `calibracao-revisao.ts`) porque `round()` é função embutida do MySQL e as
 * colunas também existem em outras tabelas do JOIN lógico.
 */
export const SUBTASK_VERIFICACAO_ORDER_BY = 'ORDER BY r.round ASC, r.opinion_index ASC';

/** Mensagens canônicas dos dois casos que não são "array vazio". */
export const MENSAGEM_TAREFA_NAO_ENCONTRADA = 'Tarefa não encontrada';
export const MENSAGEM_SUBTAREFA_NAO_ENCONTRADA = 'Subtarefa não encontrada';

/** Linha crua de `motor_subtask_reviews` devolvida por GET `/gerenteagentes/tarefas/:id/subtarefas/:seq/verificacao`. Chaves em snake_case exatamente como o driver MySQL entrega; campos = os de auditoria definidos no escopo da correção pós-deploy. */
export interface VerificacaoOpiniaoRow {
  /** Rodada de revisão (loop corretivo). */
  round: number | string | null;
  /** 1 | 2 (segunda opinião) — segunda chave de ordenação estável. */
  opinion_index: number | string | null;
  model: string | null;
  /** aprovado | reprovado | unavailable (opinião individual). */
  verdict: string | null;
  /** Veredito efetivo da rodada — só na opinião final; NULL nas demais linhas. */
  effective_verdict: string | null;
  /** Confiança declarada pelo revisor (0-100). */
  confidence: number | string | null;
  summary: string | null;
  /** JSON array persistido ou texto livre — normalização é responsabilidade do consumidor. */
  reasons: unknown;
  guidance: string | null;
  divergent: boolean | number | null;
  created_at: Date | string | null;
}
