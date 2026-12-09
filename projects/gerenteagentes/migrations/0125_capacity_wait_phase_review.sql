-- task-p2-1235/1992 — retomada level-triggered das esperas de capacidade da
-- revisão. `capacity_wait_phase` nasceu enum('analysis','development') (0091):
-- o fail-open revisor por estouro de teto (`review_capacity_wait`, introduzido
-- em task-p2-1234/1981) não tinha como registrar o waiter no domínio
-- capacity_wait_* da tarefa dona, e o OrphanCapacityQueueReconciler ficava sem
-- superfície reavaliável sem evento edge. Esta migration amplia o ENUM com
-- 'review'; MODIFY para superconjunto preserva todos os valores existentes.
--
-- A escrita do valor 'review' é feita por SubtaskReviewRunner.persistRound no
-- caminho fail-open, sempre gated pela flag MOTOR_SUBTASK_REVIEW_ENABLED
-- (persistRound não roda com a flag desligada — paridade 1982).
--
-- Idempotente de propósito: MySQL 8 NÃO aceita MODIFY COLUMN IF NOT EXISTS
-- (sintaxe MariaDB); o padrão do projeto é checar information_schema e
-- executar o DDL via prepared statement (precedente 0124/0012). Reexecutar é
-- no-op.
--
-- Rollback (down): UPDATE task_runtime_facts SET capacity_wait_phase = NULL
--   WHERE capacity_wait_phase = 'review'; ALTER TABLE task_runtime_facts
--   MODIFY COLUMN `capacity_wait_phase` enum('analysis','development') NULL;

SET @phase_review_present := (
  SELECT COUNT(*)
    FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'task_runtime_facts'
     AND column_name = 'capacity_wait_phase'
     AND column_type LIKE '%review%'
);
--> statement-breakpoint
SET @phase_review_ddl := IF(
  @phase_review_present = 0,
  'ALTER TABLE `task_runtime_facts` MODIFY COLUMN `capacity_wait_phase` enum(''analysis'',''development'',''review'') NULL',
  'DO 0'
);
--> statement-breakpoint
PREPARE phase_review_stmt FROM @phase_review_ddl;
--> statement-breakpoint
EXECUTE phase_review_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE phase_review_stmt;
