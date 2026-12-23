-- Subtarefa 2 da tarefa "Monitor: contagem honesta de reuso no catálogo de erros e soluções"
-- (2026-12-23): `motor_solution_applications` ganha a coluna opcional
-- `applied_block_event_id` — o id do bloqueio (`bloqueios.id`) que motivou a
-- aplicação. Serve para deduplicar a contagem de reuso por bloqueio: quando o
-- Monitor reaproveita uma solução catalogada (`used_existing = 1`, veredito com
-- SOLUCAO_UTILIZADA_ID), o `resolved_count` da linha REAPLICADA só incrementa se
-- ainda não existir aplicação anterior com o mesmo (solution_id, applied_block_event_id).
-- Idempotente de propósito (padrão 0010/0011/0012): as migrations compartilham
-- __drizzle_migrations no banco do projeto (incidente task-p2-989) e o bootstrap
-- aplica por hash; MySQL 8 NÃO aceita ADD COLUMN IF NOT EXISTS / CREATE INDEX IF
-- NOT EXISTS (errno 1064), então coluna e índice são checados em information_schema
-- e aplicados via prepared statement. O bootstrap aplica os statements em ordem na
-- MESMA conexão (applyMigration), então as variáveis de sessão sobrevivem entre os
-- statement-breakpoints. Sem FK declarada: a coluna é puramente informativa/trilha
-- de dedupe — nada pode ser quebrado ao remover/apagar um bloqueio, e linhas antigas
-- ficam com NULL legitimamente.
SET @motor_solution_applications_dedupe_col := (
  SELECT COUNT(*)
    FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'motor_solution_applications'
     AND column_name = 'applied_block_event_id'
);
--> statement-breakpoint
SET @motor_solution_applications_dedupe_idx := (
  SELECT COUNT(DISTINCT index_name)
    FROM information_schema.statistics
   WHERE table_schema = DATABASE()
     AND table_name = 'motor_solution_applications'
     AND index_name = 'motor_solution_applications_dedupe_idx'
);
--> statement-breakpoint
SET @msa_add_column_ddl := IF(
  @motor_solution_applications_dedupe_col = 0,
  'ALTER TABLE `motor_solution_applications` ADD COLUMN `applied_block_event_id` bigint unsigned NULL AFTER `used_existing`',
  'DO 0'
);
--> statement-breakpoint
PREPARE msa_add_column_stmt FROM @msa_add_column_ddl;
--> statement-breakpoint
EXECUTE msa_add_column_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE msa_add_column_stmt;
--> statement-breakpoint
SET @msa_create_index_ddl := IF(
  @motor_solution_applications_dedupe_idx = 0,
  'CREATE INDEX `motor_solution_applications_dedupe_idx` ON `motor_solution_applications` (`solution_id`, `applied_block_event_id`)',
  'DO 0'
);
--> statement-breakpoint
PREPARE msa_create_index_stmt FROM @msa_create_index_ddl;
--> statement-breakpoint
EXECUTE msa_create_index_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE msa_create_index_stmt;
