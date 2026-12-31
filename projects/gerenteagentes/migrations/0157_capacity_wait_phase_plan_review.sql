-- task-p2-1398 (funcionalidade revisao-de-plano-analista) — espera durável de
-- capacidade da REVISÃO DE PLANO. A sessão do revisor de plano usa fase própria
-- `plan_review` em motor_active_executions.phase (varchar(20), sem migration); a
-- coluna `task_runtime_facts.capacity_wait_phase`, porém, é ENUM e só aceita os
-- valores declarados aqui. Sem este valor o fail-open por saturação de provider
-- (`capacity_wait`) não tem como registrar o waiter no domínio capacity_wait_* da
-- tarefa dona, e o OrphanCapacityQueueReconciler fica sem superfície reavaliável.
-- Espelho exato de 0125_capacity_wait_phase_review.sql: MODIFY para superconjunto
-- preserva todos os valores existentes ('analysis','development','review').
-- Idempotente de propósito: MySQL 8 NÃO aceita MODIFY COLUMN IF NOT EXISTS; o
-- padrão do projeto é checar information_schema e executar o DDL via prepared
-- statement (precedentes 0124/0125). Reexecutar é no-op.
-- Rollback (down): UPDATE task_runtime_facts SET capacity_wait_phase = NULL WHERE
--   capacity_wait_phase = 'plan_review'; ALTER TABLE task_runtime_facts MODIFY
--   COLUMN `capacity_wait_phase` enum('analysis','development','review') NULL;

SET @phase_plan_review_present := (
  SELECT COUNT(*)
    FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'task_runtime_facts'
     AND column_name = 'capacity_wait_phase'
     AND column_type LIKE '%plan_review%'
);
--> statement-breakpoint
SET @phase_plan_review_ddl := IF(
  @phase_plan_review_present = 0,
  'ALTER TABLE `task_runtime_facts` MODIFY COLUMN `capacity_wait_phase` enum(''analysis'',''development'',''review'',''plan_review'') NULL',
  'DO 0'
);
--> statement-breakpoint
PREPARE phase_plan_review_stmt FROM @phase_plan_review_ddl;
--> statement-breakpoint
EXECUTE phase_plan_review_stmt;
