-- Subtarefa 3 da tarefa "Monitor: contagem honesta de reuso no catálogo de erros e
-- soluções" (2026-12-24): consolida as linhas do catálogo `motor_error_solutions` que a
-- assinatura antiga (SHA1 da prosa livre do veredito) fragmentou — hoje o catálogo
-- registra "1 vez" para classes visivelmente recorrentes (ex.: 'sessão DEV esgotou
-- contexto/sem ::DONE::' vivido por ids 18,21,23,25 como linhas separadas).
--
-- O que esta migration faz (e NADA mais — mínima, nunca lança em dados existentes):
--  1) cria a tabela de archive própria `motor_error_solutions_archive` (motor_dlq_archive
--     NÃO serve: é fila de mensagens, schema incompatível) e arquiva TODA linha tocada
--     ANTES de qualquer alteração: duplicadas removidas (motivo 'duplicada_consolidada')
--     e o pré-estado das linhas vigentes atualizadas (motivo 'vigente_atualizada');
--  2) re-aponta `motor_solution_applications.solution_id` das duplicadas para a linha
--     VIGENTE do grupo ANTES de deletar — a FK tem ON DELETE CASCADE (deletar sem
--     re-apontar apagaria o histórico de aplicações; por isso a ordem é fixa:
--     archive → re-apontar → atualizar vigente → deletar);
--  3) na linha vigente de cada grupo: `error_signature` passa a ser a assinatura
--     determinística da CLASSE (algoritmo EXATO da subtarefa 1), `resolved_count` = SUM
--     das linhas do grupo e `last_resolved_at` = MAX do grupo; linhas solitárias com
--     assinatura antiga são CANONICALIZADAS (recebem a assinatura de classe) para que o
--     `registerResolution` da subtarefa 1 encontre a MESMA linha na próxima ocorrência;
--  4) deleta as duplicadas já esvaziadas de vínculos.
--
-- Agrupamento = EXATAMENTE o algoritmo `computeStableErrorSignature` de
-- src/shared/failureSignature.ts (subtarefa 1): SHA1 de [token(category),
-- token(block_reason), failureToken].filter(Boolean).sort().join('|'), onde
-- token(x) = x.trim().toLowerCase().replace(/[^a-z0-9_]+/g,'_').replace(/^_+|_+$/g,'')
-- .slice(0,80) e failureToken = classifyFailureSignature({ text: error_summary }) na
-- precedência compaction → output_limit → run_timeout → provider → 'unknown'.
-- Espelho SQL (documentado por token abaixo); a equivalência é travada por teste
-- (test/motor-error-solutions-consolidation-migration-0016-mysql.test.ts) que compara o
-- resultado do SQL com o do módulo TS real sobre textos-prova, incluindo os casos de
-- ordem binária ('_' vs dígitos) que divergiriam sob collation ci.
--  - token(category)/token(block_reason): LOWER → REGEXP_REPLACE '[^a-z0-9_]+'=>'_' →
--    strip `^_+|_+$` → LEFT 80 (mesma ordem do TS; entradas vazias viram '').
--  - failureToken: CASE com os mesmos quatro padrões (minúsculos, `LOWER(texto)` binário;
--    \\b/[:space:] são a tradução ICU de \b/\s; (?:x|y) TS → (x|y) SQL — captura não
--    altera o teste de presença). '' e não-adiamante: ELSE 'unknown' reproduz o default.
--  - sort()+join('|'): os três tokens são comparados BINARY (utf8mb4_bin) para reproduzir
--    a ordem por code unit do Array.sort() do JS (collations ci trocariam '_' vs dígitos);
--    vazios ('') sempre ordenam primeiro, então min/mediana/max + TRIM(BOTH '|' FROM ...)
--    equivale a filter(Boolean)+sort+join. mediana = GREATEST dos três LEASTs aos pares.
--  - survivor do grupo: ORDER BY last_resolved_at DESC, id DESC — a MESMA ordem de
--    lookup do registerResolution; SUM(resolved_count) e MAX(last_resolved_at) do grupo.
--
-- Idempotência de propósito (padrão 0013/0014/0015 — as duas pastas de migrations
-- compartilham __drizzle_migrations e o bootstrap aplica por hash, mas o SQL precisa
-- sobreviver a reexecução/reentrega): CREATE TABLE IF NOT EXISTS; os INSERTs de archive
-- têm guarda NOT EXISTS; após a 1ª execução cada classe já é UMA linha canônica
-- (qtd=1 e error_signature = assinatura de classe, que é determinística sobre os próprios
-- campos) → todos os conjuntos ficam vazios e a 2ª execução é no-op total, inclusive em
-- tabela vazia (instalção nova). Nenhum statement usa estado de sessão (pool do start.ts
-- multiplexa conexões); cada statement recomputa o mapa a partir do estado corrente.
-- Robustez: nenhuma asserção que possa lançar sobre dados existentes — SET-based,
-- NOT NULLs preservados, FK respeitada; se algo falhar, o applyMigration do bootstrap
-- registra a falha visível no log ([Motor v3 bootstrap] Falha ...) sem corromper o
-- catálogo (statements individuais InnoDB são atômicos e a reexecução converge).

-- 1) Tabela de archive própria (backup das linhas mescladas + pré-estado das vigentes).
--    Cópia fiel das colunas de origem + trilha da consolidação. Sem FK: o archive é
--    trilha de auditoria e sobrevive à remoção das linhas que representa.
CREATE TABLE IF NOT EXISTS `motor_error_solutions_archive` (
  `id` bigint unsigned AUTO_INCREMENT PRIMARY KEY,
  `solution_id` bigint unsigned NOT NULL,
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
  `resolved_count` int NOT NULL,
  `first_seen_at` timestamp NULL,
  `last_resolved_at` timestamp NULL,
  `created_at` timestamp NULL,
  `updated_at` timestamp NULL,
  `motivo` enum('duplicada_consolidada','vigente_atualizada') NOT NULL,
  `consolidated_class_signature` varchar(64) NOT NULL,
  `surviving_solution_id` bigint unsigned NULL,
  `archived_at` timestamp NOT NULL DEFAULT now(),
  INDEX `motor_error_solutions_archive_solution_idx` (`solution_id`),
  INDEX `motor_error_solutions_archive_class_idx` (`consolidated_class_signature`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;
--> statement-breakpoint

-- 2) Backup das linhas duplicadas (serão removidas no fim). Guarda NOT EXISTS: reexecução
--    pós-crash entre este statement e o DELETE não arquiva a mesma linha duas vezes.
INSERT INTO `motor_error_solutions_archive`
  (`solution_id`, `error_signature`, `error_summary`, `solution_summary`, `cause_detail`,
   `correction_detail`, `category`, `resolved_by_agent`, `resolved_by_model`, `source_task_id`,
   `source_subtask_id`, `block_event_id`, `block_reason`, `resolved_count`, `first_seen_at`,
   `last_resolved_at`, `created_at`, `updated_at`, `motivo`, `consolidated_class_signature`,
   `surviving_solution_id`, `archived_at`)
WITH `tokens` AS (
  SELECT
    `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
    LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`category`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `c`,
    LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`block_reason`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `b`,
    CASE
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'auto-?compaction|context limit exceeded|could not recover this turn|maximum context length|prompt is too long|context overflow|janela de contexto|route=compact_only|source=promptError' COLLATE utf8mb4_bin THEN 'context_compaction'
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'stop[_ -]?reason[ :=]+[[:space:]]*length|\\bstop=length\\b|max[_ -]?tokens.{0,40}(exceed|estour|limite)' COLLATE utf8mb4_bin THEN 'output_limit'
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\btimed out\\b|request timeout|deadline exceeded|timeoutseconds|limite de tempo (do|da) (run|gateway|execu[cç][aã]o)|timeout global do worker atingido' COLLATE utf8mb4_bin THEN 'run_timeout'
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\b429\\b|\\b50[234]\\b|rate.?limit|overloaded|no available (model|route)|connection (refused|reset|closed)|econnreset|econnrefused|socket hang up|provider (down|unavailable)|fallback deepseek' COLLATE utf8mb4_bin THEN 'provider_unavailable'
      ELSE 'unknown'
    END COLLATE utf8mb4_bin AS `f`
  FROM `motor_error_solutions`
),
`assinaturas` AS (
  SELECT `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
    SHA1(TRIM(BOTH '|' FROM CONCAT(
      LEAST(`c`, `b`, `f`), '|',
      GREATEST(LEAST(`c`, `b`), LEAST(`c`, `f`), LEAST(`b`, `f`)), '|',
      GREATEST(`c`, `b`, `f`)
    ))) COLLATE utf8mb4_unicode_ci AS `class_sig`
  FROM `tokens`
),
`agrupadas` AS (
  SELECT `id`, `error_signature`, `class_sig`, `resolved_count`, `last_resolved_at`,
    ROW_NUMBER() OVER w AS `rn`,
    FIRST_VALUE(`id`) OVER w AS `survivor_id`,
    COUNT(*) OVER wa AS `qtd`,
    SUM(`resolved_count`) OVER wa AS `soma`,
    MAX(`last_resolved_at`) OVER wa AS `mx`
  FROM `assinaturas`
  WINDOW w AS (PARTITION BY `class_sig` ORDER BY `last_resolved_at` DESC, `id` DESC),
         wa AS (PARTITION BY `class_sig`)
)
SELECT
  d.`id`, d.`error_signature`, d.`error_summary`, d.`solution_summary`, d.`cause_detail`,
  d.`correction_detail`, d.`category`, d.`resolved_by_agent`, d.`resolved_by_model`, d.`source_task_id`,
  d.`source_subtask_id`, d.`block_event_id`, d.`block_reason`, d.`resolved_count`, d.`first_seen_at`,
  d.`last_resolved_at`, d.`created_at`, d.`updated_at`, 'duplicada_consolidada', g.`class_sig`,
  g.`survivor_id`, NOW()
FROM `agrupadas` g
JOIN `motor_error_solutions` d ON d.`id` = g.`id`
WHERE g.`qtd` > 1 AND g.`rn` > 1
  AND NOT EXISTS (
    SELECT 1 FROM `motor_error_solutions_archive` a
     WHERE a.`solution_id` = d.`id` AND a.`motivo` = 'duplicada_consolidada'
  );
--> statement-breakpoint

-- 3) Backup do pré-estado das linhas VIGENTES que este consolidador vai tocar
--    (grupo com duplicadas OU assinatura ainda não canônica). Guarda por pré-estado
--    identical (solution_id + motivo + signature/contagem/data de antes): a 2ª execução
--    não re-arquiva o mesmo estado, mas uma onda futura de consolidação (estado novo)
--    ganha seu próprio snapshot.
INSERT INTO `motor_error_solutions_archive`
  (`solution_id`, `error_signature`, `error_summary`, `solution_summary`, `cause_detail`,
   `correction_detail`, `category`, `resolved_by_agent`, `resolved_by_model`, `source_task_id`,
   `source_subtask_id`, `block_event_id`, `block_reason`, `resolved_count`, `first_seen_at`,
   `last_resolved_at`, `created_at`, `updated_at`, `motivo`, `consolidated_class_signature`,
   `surviving_solution_id`, `archived_at`)
WITH `tokens` AS (
  SELECT
    `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
    LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`category`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `c`,
    LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`block_reason`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `b`,
    CASE
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'auto-?compaction|context limit exceeded|could not recover this turn|maximum context length|prompt is too long|context overflow|janela de contexto|route=compact_only|source=promptError' COLLATE utf8mb4_bin THEN 'context_compaction'
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'stop[_ -]?reason[ :=]+[[:space:]]*length|\\bstop=length\\b|max[_ -]?tokens.{0,40}(exceed|estour|limite)' COLLATE utf8mb4_bin THEN 'output_limit'
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\btimed out\\b|request timeout|deadline exceeded|timeoutseconds|limite de tempo (do|da) (run|gateway|execu[cç][aã]o)|timeout global do worker atingido' COLLATE utf8mb4_bin THEN 'run_timeout'
      WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\b429\\b|\\b50[234]\\b|rate.?limit|overloaded|no available (model|route)|connection (refused|reset|closed)|econnreset|econnrefused|socket hang up|provider (down|unavailable)|fallback deepseek' COLLATE utf8mb4_bin THEN 'provider_unavailable'
      ELSE 'unknown'
    END COLLATE utf8mb4_bin AS `f`
  FROM `motor_error_solutions`
),
`assinaturas` AS (
  SELECT `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
    SHA1(TRIM(BOTH '|' FROM CONCAT(
      LEAST(`c`, `b`, `f`), '|',
      GREATEST(LEAST(`c`, `b`), LEAST(`c`, `f`), LEAST(`b`, `f`)), '|',
      GREATEST(`c`, `b`, `f`)
    ))) COLLATE utf8mb4_unicode_ci AS `class_sig`
  FROM `tokens`
),
`agrupadas` AS (
  SELECT `id`, `error_signature`, `class_sig`, `resolved_count`, `last_resolved_at`,
    ROW_NUMBER() OVER w AS `rn`,
    FIRST_VALUE(`id`) OVER w AS `survivor_id`,
    COUNT(*) OVER wa AS `qtd`,
    SUM(`resolved_count`) OVER wa AS `soma`,
    MAX(`last_resolved_at`) OVER wa AS `mx`
  FROM `assinaturas`
  WINDOW w AS (PARTITION BY `class_sig` ORDER BY `last_resolved_at` DESC, `id` DESC),
         wa AS (PARTITION BY `class_sig`)
)
SELECT
  m.`id`, m.`error_signature`, m.`error_summary`, m.`solution_summary`, m.`cause_detail`,
  m.`correction_detail`, m.`category`, m.`resolved_by_agent`, m.`resolved_by_model`, m.`source_task_id`,
  m.`source_subtask_id`, m.`block_event_id`, m.`block_reason`, m.`resolved_count`, m.`first_seen_at`,
  m.`last_resolved_at`, m.`created_at`, m.`updated_at`, 'vigente_atualizada', g.`class_sig`,
  g.`id`, NOW()
FROM `agrupadas` g
JOIN `motor_error_solutions` m ON m.`id` = g.`id`
WHERE g.`rn` = 1 AND (g.`qtd` > 1 OR m.`error_signature` <> g.`class_sig`)
  AND NOT EXISTS (
    SELECT 1 FROM `motor_error_solutions_archive` a
     WHERE a.`solution_id` = m.`id` AND a.`motivo` = 'vigente_atualizada'
       AND a.`error_signature` <=> m.`error_signature`
       AND a.`resolved_count` = m.`resolved_count`
       AND a.`last_resolved_at` <=> m.`last_resolved_at`
  );
--> statement-breakpoint

-- 4) Re-aponta as aplicações das duplicadas para a linha vigente (ANTES do DELETE — a
--    FK solution_id → motor_error_solutions.id tem ON DELETE CASCADE e deletar primeiro
--    perderia o histórico; o vínculo de cada tarefa sobrevive trocando só a chave).
UPDATE `motor_solution_applications` ap
JOIN (
  WITH `tokens` AS (
    SELECT
      `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
      LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`category`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `c`,
      LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`block_reason`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `b`,
      CASE
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'auto-?compaction|context limit exceeded|could not recover this turn|maximum context length|prompt is too long|context overflow|janela de contexto|route=compact_only|source=promptError' COLLATE utf8mb4_bin THEN 'context_compaction'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'stop[_ -]?reason[ :=]+[[:space:]]*length|\\bstop=length\\b|max[_ -]?tokens.{0,40}(exceed|estour|limite)' COLLATE utf8mb4_bin THEN 'output_limit'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\btimed out\\b|request timeout|deadline exceeded|timeoutseconds|limite de tempo (do|da) (run|gateway|execu[cç][aã]o)|timeout global do worker atingido' COLLATE utf8mb4_bin THEN 'run_timeout'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\b429\\b|\\b50[234]\\b|rate.?limit|overloaded|no available (model|route)|connection (refused|reset|closed)|econnreset|econnrefused|socket hang up|provider (down|unavailable)|fallback deepseek' COLLATE utf8mb4_bin THEN 'provider_unavailable'
        ELSE 'unknown'
      END COLLATE utf8mb4_bin AS `f`
    FROM `motor_error_solutions`
  ),
  `assinaturas` AS (
    SELECT `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
      SHA1(TRIM(BOTH '|' FROM CONCAT(
        LEAST(`c`, `b`, `f`), '|',
        GREATEST(LEAST(`c`, `b`), LEAST(`c`, `f`), LEAST(`b`, `f`)), '|',
        GREATEST(`c`, `b`, `f`)
      ))) COLLATE utf8mb4_unicode_ci AS `class_sig`
    FROM `tokens`
  ),
  `agrupadas` AS (
    SELECT `id`, `error_signature`, `class_sig`, `resolved_count`, `last_resolved_at`,
      ROW_NUMBER() OVER w AS `rn`,
      FIRST_VALUE(`id`) OVER w AS `survivor_id`,
      COUNT(*) OVER wa AS `qtd`,
      SUM(`resolved_count`) OVER wa AS `soma`,
      MAX(`last_resolved_at`) OVER wa AS `mx`
    FROM `assinaturas`
    WINDOW w AS (PARTITION BY `class_sig` ORDER BY `last_resolved_at` DESC, `id` DESC),
           wa AS (PARTITION BY `class_sig`)
  )
  SELECT `id`, `survivor_id` FROM `agrupadas` WHERE `qtd` > 1 AND `rn` > 1
) dup ON dup.`id` = ap.`solution_id`
SET ap.`solution_id` = dup.`survivor_id`;
--> statement-breakpoint

-- 5) Linha vigente de cada classe: assinatura canônica da subtarefa 1 + contagem somada
--    + última resolução do grupo. Textos legíveis (error_summary/solution_summary e
--    demais campos da resolução mais recente) ficam intactos — a prosa continua sendo a
--    da própria vigente; o que se perde textualmente das duplicadas está no archive e em
--    motor_solution_applications. `first_seen_at` não é reescrito (o spec define apenas
--    resolved_count=SUM e last_resolved_at=MAX; o primeiro sighting das duplicadas fica
--    preservado nas linhas arquivadas).
UPDATE `motor_error_solutions` m
JOIN (
  WITH `tokens` AS (
    SELECT
      `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
      LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`category`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `c`,
      LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`block_reason`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `b`,
      CASE
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'auto-?compaction|context limit exceeded|could not recover this turn|maximum context length|prompt is too long|context overflow|janela de contexto|route=compact_only|source=promptError' COLLATE utf8mb4_bin THEN 'context_compaction'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'stop[_ -]?reason[ :=]+[[:space:]]*length|\\bstop=length\\b|max[_ -]?tokens.{0,40}(exceed|estour|limite)' COLLATE utf8mb4_bin THEN 'output_limit'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\btimed out\\b|request timeout|deadline exceeded|timeoutseconds|limite de tempo (do|da) (run|gateway|execu[cç][aã]o)|timeout global do worker atingido' COLLATE utf8mb4_bin THEN 'run_timeout'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\b429\\b|\\b50[234]\\b|rate.?limit|overloaded|no available (model|route)|connection (refused|reset|closed)|econnreset|econnrefused|socket hang up|provider (down|unavailable)|fallback deepseek' COLLATE utf8mb4_bin THEN 'provider_unavailable'
        ELSE 'unknown'
      END COLLATE utf8mb4_bin AS `f`
    FROM `motor_error_solutions`
  ),
  `assinaturas` AS (
    SELECT `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
      SHA1(TRIM(BOTH '|' FROM CONCAT(
        LEAST(`c`, `b`, `f`), '|',
        GREATEST(LEAST(`c`, `b`), LEAST(`c`, `f`), LEAST(`b`, `f`)), '|',
        GREATEST(`c`, `b`, `f`)
      ))) COLLATE utf8mb4_unicode_ci AS `class_sig`
    FROM `tokens`
  ),
  `agrupadas` AS (
    SELECT `id`, `error_signature`, `class_sig`, `resolved_count`, `last_resolved_at`,
      ROW_NUMBER() OVER w AS `rn`,
      FIRST_VALUE(`id`) OVER w AS `survivor_id`,
      COUNT(*) OVER wa AS `qtd`,
      SUM(`resolved_count`) OVER wa AS `soma`,
      MAX(`last_resolved_at`) OVER wa AS `mx`
    FROM `assinaturas`
    WINDOW w AS (PARTITION BY `class_sig` ORDER BY `last_resolved_at` DESC, `id` DESC),
           wa AS (PARTITION BY `class_sig`)
  )
  SELECT `id`, `class_sig`, `soma`, `mx`, `qtd`, `error_signature` FROM `agrupadas` WHERE `rn` = 1
) g ON g.`id` = m.`id`
SET m.`error_signature` = g.`class_sig`,
    m.`resolved_count` = g.`soma`,
    m.`last_resolved_at` = COALESCE(g.`mx`, m.`last_resolved_at`)
WHERE g.`qtd` > 1 OR m.`error_signature` <> g.`class_sig`;
--> statement-breakpoint

-- 6) Remove as duplicadas (já arquivadas no statement 2 e sem aplicações apontando para
--    elas desde o statement 4 — a FK cascade não tem mais o que levar). Segunda execução:
--    o conjunto vazio não deleta nada.
DELETE m FROM `motor_error_solutions` m
JOIN (
  WITH `tokens` AS (
    SELECT
      `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
      LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`category`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `c`,
      LEFT(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(COALESCE(`block_reason`, '')), '[^a-z0-9_]+', '_'), '^_+|_+$', ''), 80) COLLATE utf8mb4_bin AS `b`,
      CASE
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'auto-?compaction|context limit exceeded|could not recover this turn|maximum context length|prompt is too long|context overflow|janela de contexto|route=compact_only|source=promptError' COLLATE utf8mb4_bin THEN 'context_compaction'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP 'stop[_ -]?reason[ :=]+[[:space:]]*length|\\bstop=length\\b|max[_ -]?tokens.{0,40}(exceed|estour|limite)' COLLATE utf8mb4_bin THEN 'output_limit'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\btimed out\\b|request timeout|deadline exceeded|timeoutseconds|limite de tempo (do|da) (run|gateway|execu[cç][aã]o)|timeout global do worker atingido' COLLATE utf8mb4_bin THEN 'run_timeout'
        WHEN LOWER(`error_summary`) COLLATE utf8mb4_bin REGEXP '\\b429\\b|\\b50[234]\\b|rate.?limit|overloaded|no available (model|route)|connection (refused|reset|closed)|econnreset|econnrefused|socket hang up|provider (down|unavailable)|fallback deepseek' COLLATE utf8mb4_bin THEN 'provider_unavailable'
        ELSE 'unknown'
      END COLLATE utf8mb4_bin AS `f`
    FROM `motor_error_solutions`
  ),
  `assinaturas` AS (
    SELECT `id`, `error_signature`, `resolved_count`, `last_resolved_at`,
      SHA1(TRIM(BOTH '|' FROM CONCAT(
        LEAST(`c`, `b`, `f`), '|',
        GREATEST(LEAST(`c`, `b`), LEAST(`c`, `f`), LEAST(`b`, `f`)), '|',
        GREATEST(`c`, `b`, `f`)
      ))) COLLATE utf8mb4_unicode_ci AS `class_sig`
    FROM `tokens`
  ),
  `agrupadas` AS (
    SELECT `id`, `error_signature`, `class_sig`, `resolved_count`, `last_resolved_at`,
      ROW_NUMBER() OVER w AS `rn`,
      FIRST_VALUE(`id`) OVER w AS `survivor_id`,
      COUNT(*) OVER wa AS `qtd`,
      SUM(`resolved_count`) OVER wa AS `soma`,
      MAX(`last_resolved_at`) OVER wa AS `mx`
    FROM `assinaturas`
    WINDOW w AS (PARTITION BY `class_sig` ORDER BY `last_resolved_at` DESC, `id` DESC),
           wa AS (PARTITION BY `class_sig`)
  )
  SELECT `id` FROM `agrupadas` WHERE `qtd` > 1 AND `rn` > 1
) dup ON dup.`id` = m.`id`;
