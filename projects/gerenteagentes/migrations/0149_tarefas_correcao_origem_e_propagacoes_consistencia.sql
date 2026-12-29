-- 0149_tarefas_correcao_origem_e_propagacoes_consistencia — correção de origem + registro de propagações de consistência
-- (tarefa revisão-da-incongruente, subtarefa 1).
--
-- POR QUE: quando o monitor pós-deploy declara uma tarefa INCONGRUENTE, ele cria uma
-- tarefa corretiva; hoje não há coluna que registre qual tarefa original gerou a
-- correção, e a propagação de CONSISTENTE (tarefa N → correção N-1 → correção N-2)
-- precisa de um registro durável e idempotente por lote de verificação para que o
-- reprocessamento do mesmo batch não duplique propagações. Esta migration é
-- puramente aditiva: nada muda até o monitor/materializador gravar os novos campos.
--
-- O QUE MUDA:
--   1. `tarefas.correcao_origem_tarefa_id` (bigint unsigned NULL) — FK → tarefas(id)
--      ON DELETE SET NULL, índice dedicado. NULL = tarefa não é correção de outra
--      (todas as linhas existentes preservadas). Precedentes consolidados: coluna
--      FK self em tarefas (depends_on_task_id, 0000) e coluna FK aditiva com índice
--      (origem_projeto_id, 0140 — mesmo padrão de `AFTER` + CONSTRAINT no ALTER).
--   2. Tabela nova `motor_postdeploy_propagacoes_consistencia` — registra cada par
--      (origem_task_id, verificacao_batch_id) que já gerou propagação. UNIQUE KEY
--      `uk_propagacao_origem_verif` garante idempotência (reprocessar o mesmo lote
--      não duplica linhas nem tarefas). CREATE TABLE IF NOT EXISTS (padrão 0144);
--      sem FK física em origem_task_id (referência lógica, precedente 0119/0136/0144
--      — o registro de auditoria sobrevive ao ciclo de vida da tarefa).
--
-- Decisões registradas:
--   a) NUMERAÇÃO: 0149 é o próximo número livre (última na base: 0148, journal idx 149).
--   b) JOURNAL `when` = 1798570077082: padrão sequencial +1000 sobre o último entry
--      (1798570076082 da 0148) — estritamente crescente (gate MigrationJournalIntegrity)
--      e MAIOR que o watermark compartilhado de __drizzle_migrations (lição do bloqueio
--      5385 / incidente task-p2-989: motor-v3/drizzle 0017 when=1798300375044 e o
--      watermark observado em projeto_640 = 1798570074082; quando <= watermark o
--      drizzle-kit PULARIA a migration em silêncio).
--   c) BREAKPOINTS: dois statements (ALTER tarefas; CREATE TABLE propagacoes) separados pelo
--      marcador de breakpoint nativo do drizzle-kit (gate MigrationStatementBreakpoint; o
--      drizzle envia cada bloco como query única). O índice `idx_tarefas_correcao_origem` nasce
--      NO MESMO ALTER da coluna+FK: o InnoDB reusa o índice nomeado como suporte da FK — um
--      único índice na coluna (padrão 0140/0000), sem o auto-índice duplicado da FK.
--   d) `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP (mesmo tipo/precedente
--      de `reversoes_registradas` 0144 e do `motor_postdeploy_verifications` 0082 — a
--      leitura ordenada por data nunca vê NULL).
--
-- Down (rollback) — documentado, não executado por esta migration:
--   DROP TABLE IF EXISTS `motor_postdeploy_propagacoes_consistencia`;
--   ALTER TABLE `tarefas` DROP FOREIGN KEY `fk_tarefas_correcao_origem`;
--   DROP INDEX `idx_tarefas_correcao_origem` ON `tarefas`;
--   ALTER TABLE `tarefas` DROP COLUMN `correcao_origem_tarefa_id`;
--   (e remover a linha correspondente em `__drizzle_migrations`)
--> statement-breakpoint
ALTER TABLE `tarefas`
  ADD COLUMN `correcao_origem_tarefa_id` bigint unsigned NULL AFTER `depends_on_task_id`,
  ADD INDEX `idx_tarefas_correcao_origem` (`correcao_origem_tarefa_id`),
  ADD CONSTRAINT `fk_tarefas_correcao_origem` FOREIGN KEY (`correcao_origem_tarefa_id`) REFERENCES `tarefas`(`id`) ON DELETE SET NULL;
-- (índice nomeado NO MESMO ALTER: o InnoDB reusa o índice adicionado como índice de
-- suporte da FK — sem duplicar índice na coluna; precedente consolidado 0140 + FK
-- depends_on_task_id da 0000, que têm exatamente um índice servindo o FK.)
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `motor_postdeploy_propagacoes_consistencia` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `origem_verification_batch_id` VARCHAR(255) NOT NULL COMMENT 'batch_id da verificação que originou a propagação',
  `origem_task_id` BIGINT UNSIGNED NOT NULL COMMENT 'tarefa de origem da propagação',
  `propagada_por_external_id` VARCHAR(64) NULL COMMENT 'external_id da task gerada pela propagação (rastreabilidade)',
  `verificacao_batch_id` VARCHAR(255) NOT NULL COMMENT 'batch_id do lote de verificação processado',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_propagacao_origem_verif` (`origem_task_id`, `verificacao_batch_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
