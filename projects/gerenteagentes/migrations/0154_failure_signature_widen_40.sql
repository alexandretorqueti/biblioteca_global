-- 0154_failure_signature_widen_40 — a assinatura 'run_interrupted_with_partial_output'
-- (task-p2-1439, Fantasmas A: takeover/SESSION_FAILED parcial no DEV) tem 35 caracteres e
-- não cabe em varchar(32). Sem este widen, o reconciliador/registry truncaria ou derrubaria
-- o UPDATE de motor_agent_sessions.last_failure_signature (mesma classe do incidente de
-- truncate da subtarefa 1902: limites MySQL são em bytes e o valor novo ultrapassa o teto).
-- analyst_task_sessions usa a mesma semântica/enum (migration 0153) e é alinhada junto.
ALTER TABLE `motor_agent_sessions`
  MODIFY COLUMN `last_failure_signature` varchar(40) COLLATE utf8mb4_unicode_ci NULL;
--> statement-breakpoint
ALTER TABLE `analyst_task_sessions`
  MODIFY COLUMN `last_failure_signature` varchar(40) COLLATE utf8mb4_unicode_ci NULL;
