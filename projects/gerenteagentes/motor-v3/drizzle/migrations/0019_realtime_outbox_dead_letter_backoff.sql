-- postdeploy-e7252fef-1359-high-1798669359816 (subtarefa 1):
-- Limite de tentativas, backoff exponencial e estado terminal 'dead' (dead-letter)
-- no outbox de eventos realtime.
-- Idempotente (padrão 0010/0011/0012/0015/0018): MySQL 8 não suporta ADD COLUMN
-- IF NOT EXISTS; checamos information_schema via prepared statement.

SET @rt_outbox_next_attempt_col := (
  SELECT COUNT(*)
    FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'realtime_event_outbox'
     AND column_name = 'next_attempt_at'
);
--> statement-breakpoint
SET @rt_outbox_next_attempt_ddl := IF(
  @rt_outbox_next_attempt_col = 0,
  'ALTER TABLE `realtime_event_outbox` ADD COLUMN `next_attempt_at` timestamp NULL',
  'DO 0'
);
--> statement-breakpoint
PREPARE rt_outbox_next_attempt_stmt FROM @rt_outbox_next_attempt_ddl;
--> statement-breakpoint
EXECUTE rt_outbox_next_attempt_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE rt_outbox_next_attempt_stmt;
--> statement-breakpoint
SET @rt_outbox_has_dead := (
  SELECT COUNT(*)
    FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'realtime_event_outbox'
     AND column_name = 'delivery_status'
     AND column_type LIKE '%''dead''%'
);
--> statement-breakpoint
SET @rt_outbox_status_ddl := IF(
  @rt_outbox_has_dead = 0,
  'ALTER TABLE `realtime_event_outbox` MODIFY COLUMN `delivery_status` enum(''pending'',''published'',''failed'',''dead'') NOT NULL DEFAULT ''pending''',
  'DO 0'
);
--> statement-breakpoint
PREPARE rt_outbox_status_stmt FROM @rt_outbox_status_ddl;
--> statement-breakpoint
EXECUTE rt_outbox_status_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE rt_outbox_status_stmt;
