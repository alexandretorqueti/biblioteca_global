-- task-p2-1359 (subtarefa 3): remediação do backlog existente em realtime_event_outbox.
-- Encerra o retry storm: linhas 'failed' que já ultrapassaram o teto de tentativas por linha
-- (MAX_LINE_ATTEMPTS_DEFAULT = 20, RealtimeOutboxDispatcher.ts — mesmo limiar com que as irmãs
-- promovem falha a 'dead') viram 'dead' e saem da seleção do despachante; sem elas, o anti-join da consulta de seleção mantém TODOS os eventos posteriores da mesma tarefa presos para sempre.
-- Idempotente: reexecução não tem efeito sobre um estado já saneado (WHERE delivery_status='failed').
-- NÃO toca em linhas 'pending' (as ~92 com attempts=0 devem fluir sozinhas após os fixes das subtarefas 1 e 2), nem em 'published', 'dead' ou 'superseded'.
UPDATE `realtime_event_outbox`
SET `delivery_status` = 'dead',
    `next_attempt_at` = NULL,
    `last_error` = CONCAT(COALESCE(`last_error`, ''), ' [remediacao-backlog: dead-letter pelo teto de ', 20, ' tentativas]')
WHERE `delivery_status` = 'failed'
  AND `attempts` >= 20;
