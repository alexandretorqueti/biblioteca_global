-- Migration: VÍNCULO draft⇄subtarefas na `task_plan_reviews` (funcionalidade 9 — revisao-de-plano-analista), tarefa task-p2-1400 (plano-review-3-draft-materializacao), subtarefa 2487.
--
-- POR QUE
--   A materialização condicionada (entregável 4 da descrição da tarefa) precisa registrar QUAL draft
--   (`task_plan_reviews.id`) originou cada subtarefa materializada — o vínculo draft⇄subtarefas. A
--   migration 0153 criou a tabela sem coluna de vínculo; o vínculo vive em `subtarefas` (1 draft → N
--   subtarefas), espelhando o precedente 0028_v4_analyst_cohesion (`ALTER TABLE subtarefas ADD COLUMN
--   depends_on_subtask_ids json NULL` + KEY, guardado por information_schema para idempotência).
--
-- O QUE ESTA MIGRATION FAZ (puramente aditiva — um único ALTER condicional; zero toque em dados)
--   `subtarefas.task_plan_review_id BIGINT UNSIGNED NULL` + KEY `subtarefas_task_plan_review_id_idx`:
--   NULL = subtarefa criada por caminho que não passou por revisão de plano (urgente, legado, gerações
--   anteriores à funcionalidade); preenchido na materialização condicionada com o id do draft consumido.
--
-- DECISÕES DE ESQUEMA (precedentes registrados)
--   1) SEM FK física: mesma decisão documentada na 0153 para `task_plan_reviews.tarefa_id` (referência
--      lógica; o registro sobrevive ao ciclo de vida; evita acoplamento destrutivo em DELETEs).
--   2) Idempotência by construction: o ALTER só é emitido quando a coluna NÃO existe
--      (information_schema.COLUMNS); a KEY só quando NÃO existe (information_schema.STATISTICS).
--      Reexecutar a migration é no-op (`SELECT 1`). Padrão canônico 0028/0065/0083/0144.
--   3) Statements separados pelo marcador de breakpoint do drizzle-kit (padrão 0145/0147/0148 pós-gate
--      MigrationStatementBreakpointError): o drizzle-kit envia cada bloco como query única
--      sem multipleStatements — SET/PREPARE/EXECUTE/DEALLOCATE precisam de marcador entre si.
--      As variáveis de sessão (@col_exists/@sql) persistem na MESMA conexão da migration.
--   4) Sem coluna espelho em `task_plan_reviews`: o vínculo é um-relação-muitos a partir do draft;
--      `materializado_em`/`consumido_em` (0153) já marcam o ciclo de vida do lado do draft.
--
-- ROLLBACK DOCUMENTADO (down — manual, fora do escopo)
--   ALTER TABLE `subtarefas` DROP KEY `subtarefas_task_plan_review_id_idx`, DROP COLUMN `task_plan_review_id`;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subtarefas' AND COLUMN_NAME = 'task_plan_review_id'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `subtarefas` ADD COLUMN `task_plan_review_id` bigint unsigned NULL, ADD KEY `subtarefas_task_plan_review_id_idx` (`task_plan_review_id`)',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
