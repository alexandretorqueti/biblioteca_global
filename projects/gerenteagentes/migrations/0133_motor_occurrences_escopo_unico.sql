-- 0133_motor_occurrences_escopo_unico — fecha o contrato B13 no banco real
-- (task-p2-1279 / subtarefa 2153, validação integrada da AUDITORIA-CATALOGO-EVENTOS-REACOES).
--
-- Por que: a base real (projeto_640, probe read-only 2026-12-13) NÃO possui índice único em
-- (event_id, tarefa_id, escopo de subtarefa, generation) em `motor_occurrences`. O
-- `INSERT ... ON DUPLICATE KEY UPDATE` do EventClassifier nunca incrementou: 108 linhas para
-- 54 escopos, MAX(count)=1 em toda a tabela. Consequência: TODAS as reações de occurrence ≥ 2
-- (E68→chat_notify, E37→A03_BLOCK, E62/E64→alertas, etc.) são inalcançáveis em produção — o
-- modelo progressivo do catálogo está "meio-registrado" (aceitação §7 proíbe).
--
-- Por que coluna gerada: `subtarefa_id` NULL (pontos analysis/provider/D1) não colide em índice
-- único comum — no MySQL, NULLs são sempre distintos. `subtarefa_key = IFNULL(subtarefa_id,-1)`
-- STORED torna o escopo nulo contável e único junto com os demais.
--
-- Idempotência: procedimento com guardas por information_schema (padrão 0003). Re-execução é
-- no-op. O dedupe preserva a semântica agregada: SUM(count) no remetente, MAX(last_occurred_at),
-- created_at do MIN(id). Granularidade por-linha dos timestamps históricos é irreversível.
--
-- Down (rollback):
--   ALTER TABLE `motor_occurrences` DROP INDEX `motor_occurrences_scope_unique`;
--   ALTER TABLE `motor_occurrences` DROP COLUMN `subtarefa_key`;
--> statement-breakpoint
CREATE PROCEDURE `bg_migration_0133`()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'motor_occurrences' AND column_name = 'subtarefa_key'
  ) THEN
    -- 1) Colapsa cada escopo duplicado na linha-remetente (MIN id) com o total real de ocorrências.
    UPDATE motor_occurrences o
    INNER JOIN (
      SELECT event_id, tarefa_id, IFNULL(subtarefa_id, -1) AS k, generation,
             MIN(id) AS keep_id, SUM(`count`) AS soma, MAX(last_occurred_at) AS ultimo
      FROM motor_occurrences
      GROUP BY event_id, tarefa_id, k, generation
      HAVING COUNT(*) > 1
    ) d ON d.event_id = o.event_id AND d.tarefa_id = o.tarefa_id
       AND IFNULL(o.subtarefa_id, -1) = d.k AND d.generation = o.generation
    SET o.`count` = IF(o.id = d.keep_id, d.soma, o.`count`),
        o.last_occurred_at = IF(o.id = d.keep_id, d.ultimo, o.last_occurred_at);

    DELETE o FROM motor_occurrences o
    INNER JOIN (
      SELECT event_id, tarefa_id, IFNULL(subtarefa_id, -1) AS k, generation, MIN(id) AS keep_id
      FROM motor_occurrences
      GROUP BY event_id, tarefa_id, k, generation
      HAVING COUNT(*) > 1
    ) d ON d.event_id = o.event_id AND d.tarefa_id = o.tarefa_id
       AND IFNULL(o.subtarefa_id, -1) = d.k AND d.generation = o.generation
       AND o.id <> d.keep_id;

    -- 2) Chave de escopo: subtarefa NULL vira -1 e passa a entrar no índice único.
    ALTER TABLE motor_occurrences
      ADD COLUMN `subtarefa_key` int GENERATED ALWAYS AS (IFNULL(`subtarefa_id`, -1)) STORED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.statistics
    WHERE table_schema = DATABASE() AND table_name = 'motor_occurrences' AND index_name = 'motor_occurrences_scope_unique'
  ) THEN
    ALTER TABLE motor_occurrences
      ADD UNIQUE KEY `motor_occurrences_scope_unique` (`event_id`, `tarefa_id`, `subtarefa_key`, `generation`);
  END IF;
END
--> statement-breakpoint
CALL `bg_migration_0133`()
--> statement-breakpoint
DROP PROCEDURE `bg_migration_0133`
