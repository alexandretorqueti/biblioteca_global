-- Catálogo de soluções do Monitor (tarefa "documentação de soluções"):
-- `motor_error_solutions` guarda o par erro→solução em forma resumida
-- (assinatura SHA1 do texto normalizado, resumo do erro, causa, correção,
-- agente/modelo que resolveu, data/hora e contador de recorrência);
-- `motor_solution_applications` é o histórico de aplicações — registra em qual
-- tarefa/subtarefa cada solução foi usada e se era uma solução já existente
-- (`used_existing`), atendendo ao requisito de vincular a resolução à tarefa.
-- Idempotente de propósito (padrão 0013_motor_dlq_archive): as duas pastas de
-- migrations compartilham __drizzle_migrations no banco do projeto (incidente
-- task-p2-989) e o bootstrap do motor-v3 aplica por hash — CREATE TABLE IF NOT
-- EXISTS permite rodar em qualquer ordem/repetidas vezes. A FK de
-- `motor_solution_applications` é declarada INLINE no CREATE TABLE (nunca em
-- ALTER separado) para que a segunda execução seja no-op completo.
CREATE TABLE IF NOT EXISTS `motor_error_solutions` (
  `id` bigint unsigned AUTO_INCREMENT PRIMARY KEY,
  `error_signature` varchar(64) NOT NULL,
  `error_summary` varchar(500) NOT NULL,
  `solution_summary` text NOT NULL,
  `cause_detail` text NULL,
  `correction_detail` text NULL,
  `category` varchar(80) NULL,
  `resolved_by_agent` varchar(100) NULL,
  `resolved_by_model` varchar(120) NULL,
  `source_task_id` varchar(80) NULL,
  `source_subtask_id` bigint unsigned NULL,
  `block_event_id` bigint unsigned NULL,
  `block_reason` varchar(120) NULL,
  `resolved_count` int NOT NULL DEFAULT 0,
  `first_seen_at` timestamp NOT NULL DEFAULT now(),
  `last_resolved_at` timestamp NULL,
  `created_at` timestamp NOT NULL DEFAULT now(),
  `updated_at` timestamp NOT NULL DEFAULT now() ON UPDATE now(),
  INDEX `motor_error_solutions_signature_idx` (`error_signature`),
  INDEX `motor_error_solutions_category_idx` (`category`),
  INDEX `motor_error_solutions_last_resolved_idx` (`last_resolved_at`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `motor_solution_applications` (
  `id` bigint unsigned AUTO_INCREMENT PRIMARY KEY,
  `solution_id` bigint unsigned NOT NULL,
  `task_id` varchar(80) NULL,
  `subtask_id` bigint unsigned NULL,
  `used_existing` tinyint NOT NULL DEFAULT 0,
  `agent_name` varchar(100) NULL,
  `model` varchar(120) NULL,
  `applied_at` timestamp NOT NULL DEFAULT now(),
  `note` text NULL,
  CONSTRAINT `motor_solution_applications_solution_id_fk` FOREIGN KEY (`solution_id`) REFERENCES `motor_error_solutions`(`id`) ON DELETE cascade ON UPDATE no action,
  INDEX `motor_solution_applications_solution_idx` (`solution_id`),
  INDEX `motor_solution_applications_task_idx` (`task_id`),
  INDEX `motor_solution_applications_applied_idx` (`applied_at`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;
