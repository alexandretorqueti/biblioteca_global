-- Backfill histórico de nomes de modelo em `motor_agent_sessions`
-- (tarefa task-p2-1888, subtarefa 4 — "Médias de Modelos: normalização de
-- nomes de modelo"). Contexto: a coluna `model` era gravada como string
-- livre com notações inconsistentes (mesmo modelo com/sem prefixo de
-- provider; variantes de quantização/tamanho). O normalizador canônico do
-- projeto está em `projects/gerenteagentes/motor-v3/src/shared/modelNameNormalizer.ts`
-- (espelho fiel em `projects/gerenteagentes/api/model-name-normalizer.ts`,
-- paridade travada por teste). Este backfill aplica a MESMA forma canônica
-- às linhas históricas, para que o relatório "Médias de Modelos" e demais
-- consumidores agreguem por modelo canônico.
--
-- Mapeamento EXPLÍCITO alias→canônico: reuso direto da tabela ALIAS_GROUPS
-- do normalizador (fonte única), restringido a aliases != canônico
-- (auto-mapeamentos como 'qwen3.8-flash-next' → 'qwen3.8-flash-next' não
-- são UPDATEs). Grupos observados em produção no levantamento
-- SELECT DISTINCT model FROM motor_agent_sessions de 2026-12-06
-- (37 modelos distintos, 1271 sessões; contagem por modelo pré/pós-backfill
-- registrada no relatório da subtarefa e em
-- projects/gerenteagentes/docs/BACKFILL-NOMES-MODELO-MOTOR-AGENT-SESSIONS.md).
--
-- Aliases deliberadamente NÃO mapeados (decisão registrada na subtarefa 1,
-- normalizador): modelos legados sem grupo de alias confirmado em produção
-- ('qwen3.8:27b-mtp-q8_0', 'qwen3.8-27b-awq', 'qwen3.8-27b-turbo-fable-...',
-- 'deepseek-r1:70b', 'r1-70b-fixed', '125b-turno', '27b-fixed',
-- 'Qwen3-Coder-Next:q4_K_M', 'qwen3.8-omni-flash', 'ollama/qwen3.5:27b',
-- 'ollama/qwen3.5:122b', 'qwen4-35b-a3b', 'ollama/qwen2.5-coder:32b',
-- 'ornith-1.5:397b', 'ornith-397b-turno', 'ollama/qwen3-coder-next:latest',
-- 'ollama/qwen3.8:27b-bf16', 'webai/gemini', 'unknown') são preservados
-- verbatim — normalizá-los "na força" apagaria informação real.
--
-- IDEMPOTÊNCIA (dupla camada, padrão 0013_motor_resource_queue /
-- 0102_setup_legacy_grandfathering):
--   1. `AND model <> <canônico>` — re-executado após o backfill não altera
--      nada (colunas já canônicas ficam fora do UPDATE);
--   2. auditoria registrada ANTES do UPDATE via INSERT...SELECT com
--      NOT EXISTS sobre a tabela de auditoria (UNIQUE(session_id)): um
--      segundo INSERT nas mesmas linhas não insere nada; e a ordem
--      auditoria→UPDATE garante que `model_original` capture o valor PRÉ-
--      backfill (um UPDATE antes da auditoria perderia o original).
--
-- AUDITORIA/REVERSIBILIDADE: `motor_agent_sessions_model_backfill_audit`
-- guarda (session_id, model_original, model_novo) de cada linha alterada —
-- é o insumo do script de reversão documentado no doc do projeto
-- (projects/gerenteagentes/docs/BACKFILL-NOMES-MODELO-MOTOR-AGENT-SESSIONS.md):
--   UPDATE motor_agent_sessions mas
--     JOIN motor_agent_sessions_model_backfill_audit a ON a.session_id = mas.id
--     SET mas.model = a.model_original;
-- A tabela é ADDITIVA (não altera nenhuma coluna existente); nenhuma outra
-- coluna/tabela é tocada. Tabela de destino é observacional (analytics).
--
-- Aplicação em produção segue o pipeline normal do motor (deploy
-- blue-green → ApplyProjectMigrationsCli no slot novo, antes do tráfego).
-- NÃO executar SQL direto no banco de produção.
--
-- Colunas de `motor_agent_sessions` (migration canônica 0026):
--   id bigint unsigned PK AUTO_INCREMENT, model varchar(200) NOT NULL, ...

CREATE TABLE IF NOT EXISTS `motor_agent_sessions_model_backfill_audit` (
  `id` bigint unsigned AUTO_INCREMENT NOT NULL,
  `session_id` bigint unsigned NOT NULL,
  `model_original` varchar(200) NOT NULL,
  `model_novo` varchar(200) NOT NULL,
  `backfilled_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `motor_agent_sessions_model_backfill_audit_id` PRIMARY KEY(`id`),
  CONSTRAINT `motor_agent_sessions_model_backfill_audit_session_unique` UNIQUE(`session_id`),
  INDEX `motor_agent_sessions_model_backfill_audit_novo_idx` (`model_novo`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

--> statement-breakpoint

-- qwen3.8-flash-next: um único modelo físico (llama.cpp 125b-a6b) com 5
-- granularidades observadas em produção (+3 variantes defensivas do grupo).
-- Auditoria PRIMEIRO (captura model_original pré-backfill), UPDATE depois.
INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'qwen3.8-flash-next'
  FROM `motor_agent_sessions`
 WHERE `model` IN (
   'qwen3.8-flash-next:125b-a6b-q8_0',
   'qwen3.8-flash-next:125b-a6b-q4_K_M',
   'qwen3.8-flash-next@q4_k_xl',
   'qwen3.8-flash-next@q8_0',
   'qwen3.8-flash-next-q8',
   'qwen3.8-flash-next:125b-a6b',
   'qwen3.8-flash-next-q4_k_m',
   'qwen3.8-flash-next-q4_k_xl'
 )
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'qwen3.8-flash-next'
 WHERE `model` IN (
   'qwen3.8-flash-next:125b-a6b-q8_0',
   'qwen3.8-flash-next:125b-a6b-q4_K_M',
   'qwen3.8-flash-next@q4_k_xl',
   'qwen3.8-flash-next@q8_0',
   'qwen3.8-flash-next-q8',
   'qwen3.8-flash-next:125b-a6b',
   'qwen3.8-flash-next-q4_k_m',
   'qwen3.8-flash-next-q4_k_xl'
 )
 AND `model` <> 'qwen3.8-flash-next';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'openai/gpt-5.6-luna'
  FROM `motor_agent_sessions`
 WHERE `model` = 'gpt-5.6-luna'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'openai/gpt-5.6-luna'
 WHERE `model` = 'gpt-5.6-luna';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'openai/gpt-5.6-sol'
  FROM `motor_agent_sessions`
 WHERE `model` = 'gpt-5.6-sol'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'openai/gpt-5.6-sol'
 WHERE `model` = 'gpt-5.6-sol';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'openai/gpt-5.6-terra'
  FROM `motor_agent_sessions`
 WHERE `model` = 'gpt-5.6-terra'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'openai/gpt-5.6-terra'
 WHERE `model` = 'gpt-5.6-terra';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'openai/gpt-6-luna'
  FROM `motor_agent_sessions`
 WHERE `model` = 'gpt-6-luna'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'openai/gpt-6-luna'
 WHERE `model` = 'gpt-6-luna';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'alibaba/qwen3.8-flash'
  FROM `motor_agent_sessions`
 WHERE `model` = 'qwen3.8-flash'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'alibaba/qwen3.8-flash'
 WHERE `model` = 'qwen3.8-flash';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'alibaba/qwen3.8-max'
  FROM `motor_agent_sessions`
 WHERE `model` = 'qwen3.8-max'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'alibaba/qwen3.8-max'
 WHERE `model` = 'qwen3.8-max';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'alibaba/qwen3.7-max'
  FROM `motor_agent_sessions`
 WHERE `model` = 'qwen3.7-max'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'alibaba/qwen3.7-max'
 WHERE `model` = 'qwen3.7-max';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'alibaba/qwen3.7-plus'
  FROM `motor_agent_sessions`
 WHERE `model` = 'qwen3.7-plus'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'alibaba/qwen3.7-plus'
 WHERE `model` = 'qwen3.7-plus';

--> statement-breakpoint

INSERT INTO `motor_agent_sessions_model_backfill_audit`
  (`session_id`, `model_original`, `model_novo`)
SELECT `id`, `model`, 'alibaba/qwen4-max'
  FROM `motor_agent_sessions`
 WHERE `model` = 'qwen4-max'
 AND NOT EXISTS (
   SELECT 1 FROM `motor_agent_sessions_model_backfill_audit` a
    WHERE a.`session_id` = `motor_agent_sessions`.`id`
 );

--> statement-breakpoint

UPDATE `motor_agent_sessions`
   SET `model` = 'alibaba/qwen4-max'
 WHERE `model` = 'qwen4-max';
