-- Reversão da migration 0162_realtime_outbox_dead_backoff: volta o enum ao conjunto original e remove next_attempt_at.
ALTER TABLE `realtime_event_outbox`
  DROP COLUMN `next_attempt_at`,
  MODIFY COLUMN `delivery_status` enum('pending','published','failed') NOT NULL DEFAULT 'pending';
