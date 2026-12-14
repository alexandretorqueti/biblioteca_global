-- task postdeploy-consoleapi-fix-1 (subtarefa 2161) — tabela `motor_subtask_commits`.
--
-- O PROBLEMA QUE ESTA MIGRATION FECHA
--   O `PostDeployVerifier` (projects/gerenteagentes/motor-v3/src/monitor/
--   PostDeployVerifier.ts, `buildContext`) já CONSULTA a tabela para montar o
--   contexto de verificação pós-deploy (commits da subtarefa: sha, mensagem,
--   arquivos alterados, insertions/deletions, ordenados por `committed_at`).
--   A tabela, porém, NUNCA foi criada em banco algum — sem migration, sem
--   schema. Em produção o query cai em ER_NO_SUCH_TABLE (1146) e o handler de
--   tabela-ausente degrada silenciosamente: "motor_subtask_commits ausente;
--   contexto segue sem commits de subtarefa". Verificação pós-deploy roda sem
--   a evidência de commits, sempre.
--
-- O QUE ESTA MIGRATION FAZ (idempotente)
--   Cria a tabela vazia com `CREATE TABLE IF NOT EXISTS` — puramente aditiva:
--   zero ALTER, zero impacto em dados existentes. A aplicação no banco de
--   produção é escopo de outra subtarefa; este arquivo apenas versiona a DDL.
--
-- Decisões registradas (precedentes):
-- 1) NUMERAÇÃO: 0136 é o primeiro número livre (última migration na base:
--    0135_motor_catalogo_higiene_reacoes_tumulo, journal idx 136).
-- 2) SEM FK física em `subtarefa_id`: referência lógica, precedente registrado
--    no cabeçalho de 0119_motor_subtask_reviews.sql (decisão 2) e repetido em
--    0123_review_attempts_budget.sql — evita acoplamento destrutivo com o ciclo
--    de vida da linha de subtarefas (commits sobrevivem ao ciclo de vida).
-- 3) Statement ÚNICO (CREATE TABLE): nenhum marcador de breakpoint do drizzle é
--    necessário (mesmo precedente de 0119/0123). A idempotência fica no próprio
--    DDL (`IF NOT EXISTS`), exigida pelo aceite da subtarefa.
-- 4) ÍNDICE: KEY composto (subtarefa_id, committed_at) — atende exatamente o
--    padrão de leitura do verificador (`WHERE subtarefa_id IN (...) ORDER BY
--    committed_at DESC LIMIT 20`), permitindo range/ref + ordem sem filesort.
--    Sem UNIQUE em `commit_sha`: rebases/cherry-picks da mesma entrega geram
--    shas diferentes e a gravação é de responsabilidade de outra subtarefa —
--    deduplicação, se houver, é do gravador, não do schema (precedente 0123).
-- 5) `commit_message` é TEXT (mensagens passam de 255 chars com frequência);
--    `files_changed`/`insertions`/`deletions` são int NOT NULL DEFAULT 0 — o
--    verificador os renderiza no contexto e NULL obrigaria coalescência a cada
--    leitura; 0 é o valor lógico honesto para "sem diff registrado".
-- 6) `committed_at` é timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP — ordenação
--    do verificador (`ORDER BY committed_at DESC`) nunca vê NULL, e o default
--    cobre gravadores que só conhecem o momento da inserção.
--
-- Rollback (down):
--   DROP TABLE IF EXISTS `motor_subtask_commits`;
--   (e remover a linha correspondente em `__drizzle_migrations` — hash sha256 do SQL)

CREATE TABLE IF NOT EXISTS `motor_subtask_commits` (
  `id` bigint unsigned AUTO_INCREMENT NOT NULL,
  `subtarefa_id` bigint unsigned NOT NULL,
  `commit_sha` varchar(64) NOT NULL,
  `commit_message` text NULL,
  `files_changed` int NOT NULL DEFAULT 0,
  `insertions` int NOT NULL DEFAULT 0,
  `deletions` int NOT NULL DEFAULT 0,
  `committed_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `motor_subtask_commits_id` PRIMARY KEY(`id`),
  KEY `motor_subtask_commits_subtarefa_committed_idx` (`subtarefa_id`, `committed_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
