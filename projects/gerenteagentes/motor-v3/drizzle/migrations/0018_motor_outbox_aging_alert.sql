-- task-p2-1426 (subtarefa 1): marcador de alerta de envelhecimento no outbox.
-- Contexto (incidente 30/12/2026, mensagem 5fcfd9f2 / task 1413 URGENTE): linha
-- pending adiada legitimamente por dreno/backoff (deferUntilMotorIsActive,
-- deferUntilProcessingLeaseExpires, requeueForDeployRetry) re-escreve
-- updated_at=NOW() a cada adiamento; o OutboxStuckReconciler mede idade por
-- COALESCE(updated_at, created_at) e a linha re-adiada "para sempre" parece
-- sempre jovem — 2h30 sem nenhum alerta enquanto o projeto parecia parado.
-- O novo OutboxDeferAgingWatcher mede a IDADE DE CRIAÇÃO (created_at) +
-- defer_count e emite o evento durável 'outbox_defer_aging' UMA vez por
-- mensagem; `aging_alerted_at` é o marcador persistido do dedupe (sobrevive a
-- restart). Idempotente de propósito (padrão 0010/0011/0012/0015): as
-- migrations compartilham __drizzle_migrations no banco do projeto (incidente
-- task-p2-989) e o bootstrap aplica por hash; MySQL 8 NÃO aceita ADD COLUMN IF
-- NOT EXISTS (errno 1064), então a coluna é checada em information_schema e
-- aplicada via prepared statement. Sem índice novo: a varredura é rara
-- (1 ciclo/min) e o filtro principal (status='pending') já usa
-- motor_outbox_pending_idx.
SET @motor_outbox_aging_col := (
  SELECT COUNT(*)
    FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'motor_outbox'
     AND column_name = 'aging_alerted_at'
);
--> statement-breakpoint
SET @motor_outbox_aging_ddl := IF(
  @motor_outbox_aging_col = 0,
  'ALTER TABLE `motor_outbox` ADD COLUMN `aging_alerted_at` timestamp NULL',
  'DO 0'
);
--> statement-breakpoint
PREPARE motor_outbox_aging_stmt FROM @motor_outbox_aging_ddl;
--> statement-breakpoint
EXECUTE motor_outbox_aging_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE motor_outbox_aging_stmt;
