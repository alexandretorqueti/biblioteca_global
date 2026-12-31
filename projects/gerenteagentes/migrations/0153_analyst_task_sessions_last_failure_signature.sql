-- 0153_analyst_task_sessions_failure_signature — assinatura de falha da sessão do analista.
-- Tarefa task-urg-phantom-session-5458 (evidência task-p2-1428): quando a cadeia de
-- análise promove modelo após parede física/takeover auto-infligido sem consultar o
-- classificador compartilhado, a sessão fantasma reanimada queima CPU e ninguém lê o
-- resultado. O runner passa a registrar em analyst_task_sessions.last_failure_signature a
-- assinatura detectada (mesma semântica/enum de motor_agent_sessions.last_failure_signature,
-- migration 0127), para auditoria e para o coordinator emitir bloqueio honesto com classe.
ALTER TABLE `analyst_task_sessions`
  ADD COLUMN `last_failure_signature` varchar(32) COLLATE utf8mb4_unicode_ci NULL AFTER `close_reason`;
