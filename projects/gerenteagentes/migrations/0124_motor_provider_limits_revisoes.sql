-- task-p2-1234/1979 — gate de capacidade de provider para revisões do analista.
-- Sessão revisora passa a registrar lease `phase='review'` em
-- motor_active_executions (spec specs/politica-capacidade-provider.md; regra de
-- ouro 2026-12-07: quem conta a cota é quem executa). Esta migration persiste o
-- limite específico da fase de revisão: `limite_revisoes` em
-- motor_provider_limits (mesma tela CONFIGURAÇÕES/PROVIDERS da 0087).
--
-- Semântica (0087): LIMITES NULL = sem restrição por provider (vale apenas o
-- limite geral `limite_execucao_total`, que já conta leases phase='review').
-- A semântica de aplicação é do Motor (`providerCapacityDecision` phase
-- 'review'); esta migration apenas persiste a configuração.
--
-- Idempotente de propósito: MySQL 8 NÃO aceita ADD COLUMN IF NOT EXISTS
-- (sintaxe MariaDB, errno 1064 — precedente 0091); o padrão compatível é checar
-- information_schema e executar o DDL via prepared statement (precedente
-- 0007_luxuriant_mesmero / 0012_dev_model_cooldown_wait). Reexecutar é no-op.
--
-- Rollback (down): ALTER TABLE motor_provider_limits DROP COLUMN limite_revisoes;

SET @review_limit_cols := (
  SELECT COUNT(*)
    FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'motor_provider_limits'
     AND column_name = 'limite_revisoes'
);
--> statement-breakpoint
SET @review_limit_ddl := IF(
  @review_limit_cols = 0,
  'ALTER TABLE `motor_provider_limits` ADD COLUMN `limite_revisoes` int unsigned NULL AFTER `limite_desenvolvimento`',
  'DO 0'
);
--> statement-breakpoint
PREPARE review_limit_stmt FROM @review_limit_ddl;
--> statement-breakpoint
EXECUTE review_limit_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE review_limit_stmt;
