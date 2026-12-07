-- Persistência da revisão de subtarefas (tarefa task-p2-1206, subtarefa 1).
-- Doc canônica: projects/gerenteagentes/docs/REVISAO-ANALISTA-SUBTAREFAS.md §5 (linhas 226-261).
--
-- Decisões registradas (precedente: decisão 1 do cabeçalho de 0117):
-- 1) NUMERAÇÃO: a tarefa reservou "0118", mas `0118_motor_agent_sessions_model_backfill.sql`
--    já existe na base (journal idx 118, when 1796550000000). Esta migration ocupa o
--    próximo número livre na implementação: 0119.
-- 2) SEM FK física em `subtarefa_id`: §5 define apenas os dois KEYs
--    (idx_subtarefa_round, idx_outcome_pending); a referência é lógica. Mantém o DDL
--    idêntico ao contrato do documento e evita acoplamento destrutivo com a tabela
--    de subtarefas (reviews sobrevivem ao ciclo de vida da linha).
-- 3) `motor_agent_sessions` NÃO é alterada: `close_reason` já é varchar(100) livre
--    (migration 0026_motor_session_continuity.sql linha 13; schema.ts linha 679).
--    Os valores review_approved | review_rejected | review_unavailable cabem sem DDL —
--    a ramificação "se enum" da tarefa não se aplica (coluna não é enum).
-- 4) Statement ÚNICO (CREATE TABLE): nenhum marcador de breakpoint do drizzle é
--    necessário. Migration puramente aditiva (tabela nova): zero impacto em dados
--    existentes.
--
-- Rollback (down):
--   DROP TABLE IF EXISTS `motor_subtask_reviews`;
--   (e remover a linha correspondente em `__drizzle_migrations` — hash sha256 do SQL)
CREATE TABLE `motor_subtask_reviews` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `subtarefa_id` bigint unsigned NOT NULL,
  `execution_id` varchar(100) NOT NULL,
  `round` int NOT NULL,
  `opinion_index` tinyint NOT NULL,
  `model` varchar(200),
  `session_key` varchar(300),
  `verdict` varchar(20) NOT NULL,
  `confidence` int,
  `confidence_effective` int,
  `summary` text,
  `reasons` json,
  `guidance` text,
  `dev_justification` text,
  `criteria_total` int,
  `criteria_answered` int,
  `citations_total` int,
  `citations_valid` int,
  `citations_invalid` json,
  `effort_flag` tinyint(1) NOT NULL DEFAULT 0,
  `effective_verdict` varchar(20),
  `divergent` tinyint(1) NOT NULL DEFAULT 0,
  `warnings` json,
  `files_changed` json,
  `merged_at` timestamp NULL,
  `outcome` varchar(20),
  `outcome_evidence` varchar(400),
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY (`id`),
  KEY `idx_subtarefa_round` (`subtarefa_id`, `round`),
  KEY `idx_outcome_pending` (`effective_verdict`, `merged_at`, `outcome`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
