-- 0135_motor_catalogo_higiene_reacoes_tumulo — fecha o ciclo de consistência do
-- catálogo (task-p2-1279 / subtarefa 2153, validação integrada da
-- AUDITORIA-CATALOGO-EVENTOS-REACOES, critério "query de consistência sem
-- órfãos nem meios-registrados").
--
-- O PROBLEMA QUE ESTA MIGRATION FECHA
--   A 0075 (28/09/2026) semeou reações CANDIDATAS deliberadamente INATIVAS
--   (active=0) para os túmulos da família de planejamento:
--     * E36_VERIFICATION_TERMINAL_FAILURE → A23_BLOCK_VERIFICATION_SUBTASK (occ 1)
--     * E39_ANALYSIS_TERMINAL_FAILURE     → A25_BLOCK_TASK_AFTER_ANALYSIS_FAILURE (occ 1)
--     * E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE → A24_RECORD_UNHANDLED_TERMINAL_FAILURE (occ 1)
--   A 0129 (higiene, 13/12/2026) desativou os EVENTS e os PATTERNS correspondentes,
--   mas NÃO tocou as reações — nenhuma migration desativou essas linhas.
--   Resultado: reações ativas (r.active=1, herdados de seeds posteriores que podem
--   reativá-las) apontando para eventos desativados (e.active=0) violam o invariante
--   de consistência "zero túmulo ativo" e deixam o catálogo com referências órfãs.
--
--   No banco real (projeto_640, probe 13/12/2026): as 3 reações da 0075 já estão
--   active=0, mas a migration as torna explicitamente inativas (defesa em profundidade)
--   e garante que NENHUMA reação ativa sobreviva para um evento desativado.
--
-- O QUE ESTA MIGRATION FAZ (idempotente, formato 0117)
--   1) Desativa (active=0) as reações CANDIDATAS da 0075 cujos eventos foram
--      túmulos pela 0129 (E36_VERIFICATION…, E39_ANALYSIS…, E57_UNHANDLED…).
--   2) Desativa QUALQUER outra reação ativa cujo evento esteja desativado
--      (defesa genérica — cobre o caso de uma seed futura reativar sem querer).
--   Nenhuma DELETE: soft-disable auditável (mesmo padrão da 0129).
--
-- POR QUE NÃO É "MEIO-REGISTRADO"
--   Os eventos E36/E39/E57 permanecem TÚMULOS (active=0, nome com marcador da 0129).
--   A regra de ouro da 0129 ("reativar-and-conectar OU active=0, nunca meio-termo")
--   é satisfeita: evento desativado + reação desativada = estado coerente de túmulo.
--   Os eventos VIVOS equivalentes (E62_VERIFICATION…, E64_ANALYSIS…, e a família
--   roteada) mantêm suas reações ativas e emissões no código.
--
-- Rollback (down) — reverte exatamente o que esta seed desativou:
--   UPDATE `motor_reactions` r JOIN `motor_events` e ON e.id=r.event_id
--   SET r.`active` = 1
--   WHERE e.`code` IN (
--     'E36_VERIFICATION_TERMINAL_FAILURE','E39_ANALYSIS_TERMINAL_FAILURE',
--     'E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE'
--   ) AND r.`active` = 0;
--   (Seguro: a down só reativa as 3 reações-candidato da 0075; a defesa genérica
--    do passo 2 não tem down dedicada — reativar um evento desativado é decisão
--    explícita de nova migration, nunca de rollback automático.)
SET NAMES utf8mb4;
--> statement-breakpoint

-- 1) Reações-candidato da 0075 sobre os túmulos da 0129 → inativas.
UPDATE `motor_reactions` r
JOIN `motor_events` e ON e.`id` = r.`event_id`
SET r.`active` = 0
WHERE e.`code` IN (
  'E36_VERIFICATION_TERMINAL_FAILURE',
  'E39_ANALYSIS_TERMINAL_FAILURE',
  'E57_UNHANDLED_TERMINAL_MESSAGE_FAILURE'
) AND r.`active` = 1;
--> statement-breakpoint

-- 2) Defesa genérica: nenhuma reação ativa sobrevive para um evento desativado.
UPDATE `motor_reactions` r
JOIN `motor_events` e ON e.`id` = r.`event_id`
SET r.`active` = 0
WHERE e.`active` = 0 AND r.`active` = 1;
