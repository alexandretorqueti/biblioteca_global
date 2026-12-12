-- Assinatura de falha de run DEV (incidente subtarefa 2134, 2026-12-12):
-- contador próprio para retomadas por parede de orçamento (contexto/compactação,
-- stop=length, timeout do Gateway) — não confunde com nudges de protocolo de
-- conclusão — e coluna de observabilidade com a última assinatura detectada.
ALTER TABLE `motor_agent_sessions`
  ADD COLUMN `budget_resume_count` int unsigned NOT NULL DEFAULT 0 AFTER `completion_nudged_at`,
  ADD COLUMN `budget_resumed_at` timestamp NULL AFTER `budget_resume_count`,
  ADD COLUMN `last_failure_signature` varchar(32) COLLATE utf8mb4_unicode_ci NULL AFTER `budget_resumed_at`;
