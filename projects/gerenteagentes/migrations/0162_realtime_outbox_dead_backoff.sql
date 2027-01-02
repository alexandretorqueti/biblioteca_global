-- task-p2-1359 (subtarefa 1): outbox realtime com teto de tentativas por linha.
-- Enum passa a aceitar 'dead' (linha esgotada em maxLineAttempts; fora da seleção do despachante) e 'superseded'. next_attempt_at controla a cadência de retry (backoff exponencial). IF NOT EXISTS / idempotente como as demais migrations runtime.
ALTER TABLE `realtime_event_outbox`
  MODIFY COLUMN `delivery_status` enum('pending','published','failed','dead','superseded') NOT NULL DEFAULT 'pending',
  ADD COLUMN `next_attempt_at` timestamp NULL AFTER `last_error`;
