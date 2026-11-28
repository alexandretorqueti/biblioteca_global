-- Guardrail anti-releitura e métricas de contexto no runner (task-p2-1151).
-- (1) Métricas por sessão de execução: soma dos chars dos toolResults do run e
-- maior preflight estimado observado (nullable — só existe quando o campo
-- aparece nos eventos; sem mudança no Console).
-- (2) Tabela de incidentes do guardrail: contadores CONSECUTIVOS por
-- (subtarefa, motivo, alvo) que implementam o teto de requeues
-- (re_read_loop/tool_loop) sem consumir tentativa da cadeia. A contagem é
-- zerada na conclusão bem-sucedida da subtarefa.
-- Rollback (down): DROP TABLE motor_read_loop_incidents; ALTER TABLE
-- motor_agent_sessions DROP COLUMN tool_result_chars_total, DROP COLUMN
-- estimated_prompt_tokens_max; — aditivo, não destrói dados existentes.
ALTER TABLE `motor_agent_sessions`
  ADD COLUMN `tool_result_chars_total` bigint unsigned NULL AFTER `close_reason`,
  ADD COLUMN `estimated_prompt_tokens_max` bigint unsigned NULL AFTER `tool_result_chars_total`;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `motor_read_loop_incidents` (
  `id` bigint unsigned AUTO_INCREMENT NOT NULL,
  `subtarefa_id` bigint unsigned NOT NULL,
  `motivo` varchar(40) NOT NULL,
  `alvo` varchar(300) NOT NULL,
  `requeue_count` int unsigned NOT NULL DEFAULT 0,
  `ultima_contagem` int unsigned NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `atualizado_em` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `motor_read_loop_incidents_id` PRIMARY KEY(`id`),
  CONSTRAINT `motor_read_loop_incidents_subtarefa_motivo_alvo` UNIQUE(`subtarefa_id`,`motivo`,`alvo`),
  KEY `motor_read_loop_incidents_subtarefa_idx` (`subtarefa_id`)
);
