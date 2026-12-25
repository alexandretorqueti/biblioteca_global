-- task reversao-formalizada-tarefas-deployadas-1 (subtarefa 2373/1) — tabela
-- `reversoes_registradas`.
--
-- O PROBLEMA QUE ESTA MIGRATION ABRE CAMINHO DE RESOLUÇÃO
--   Não existe caminho formalizado na aplicação para reverter/desinstalar uma
--   entrega já deployada (verificado no controller e nas telas em 2026-12-24).
--   O sinal V7 revert do ReviewOutcomeReconciler detecta commits Revert na
--   branch de integração ou rollback azul-verde, mas depende de FATO EXTERNO
--   que hoje só acontece manualmente via infra/deploy.sh. Consequência
--   documentada em docs/REVISAO-ANALISTA-SUBTAREFAS.md §8: taxas de
--   sobrevivência infladas por viés de seleção enquanto a reversão não for um
--   mecanismo da própria app. Esta tabela persiste o FATO registrado (quem,
--   quando, motivo, sha opcional) — o registro é a fonte que a reavaliação
--   imediata dos outcomes (subtarefa seguinte) consumirá.
--
-- O QUE ESTA MIGRATION FAZ (idempotente)
--   Cria a tabela vazia com `CREATE TABLE IF NOT EXISTS` — puramente aditiva:
--   zero ALTER, zero impacto em dados existentes. NENHUM caminho de execução
--   de deploy/rollback técnico parte daqui ou da camada de repositório
--   correspondente (motor-v3/src/review/ReversionsRepository.ts): reversão
--   registrada != rollback executado pela app (decisão explícita do escopo da
--   tarefa).
--
-- Decisões registradas (precedentes):
-- 1) NUMERAÇÃO: 0144 é o próximo número livre (última migration na base:
--    0143_postdeploy_lane_defer_state, journal idx 144).
-- 2) SEM FK física em `tarefa_id`/`subtarefa_id`: referência LÓGICA, precedente
--    registrado em 0119_motor_subtask_reviews.sql (decisão 2), repetido em
--    0123/0136 — evita acoplamento destrutivo com o ciclo de vida das linhas de
--    planejamento (o registro de reversão sobrevive a renumeração/cleanup).
-- 3) Statement ÚNICO (CREATE TABLE): nenhum marcador de breakpoint do drizzle é
--    necessário (mesmo precedente de 0119/0123/0136). A idempotência fica no
--    próprio DDL (`IF NOT EXISTS`).
-- 4) TIPOS DAS CHAVES LÓGICAS: a especificação da subtarefa pediu INT, mas os
--    PKs referenciados (`tarefas.id`, `subtarefas.id`) são
--    `bigint unsigned` (schema.ts) — e toda tabela-motor de referência lógica
--    espelha o tipo do alvo (0119: `subtarefa_id bigint unsigned`; 0136:
--    idem). Código e contratos vigentes prevalecem sobre o resumo: as colunas
--    nascem `bigint unsigned` para não truncar ids nem forçar conversão
--    implícita em junções. `id` é `bigint unsigned AUTO_INCREMENT` (padrão
--    0119/0136).
-- 5) SEM UNIQUE: dois registros da mesma tarefa com shas distintos são
--    legítimos (reversões parciais/sucessivas); repetição do mesmo sha também
--    é permitida (outro registrador/motivo/momento). Deduplicação, se houver,
--    é do gravador, não do schema (precedente 0123/0136 decisão 4).
-- 6) `motivo` é TEXT NOT NULL (justificativas passam de 255 chars com
--    frequência; o aceite exige preservação exata do texto recebido — o
--    repositório rejeita estouro em vez de truncar silenciosamente, lição da
--    classe "Data too long" de 2026-12-07). `commit_sha` é varchar(64)
--    (sha1 completo=40, sha256=64) e `registrador` varchar(255) — a
--    especificação pediu VARCHAR sem comprimento (MySQL exige); 255 é a
--    largura padrão de texto livre do projeto (ex.: `tarefas.titulo`),
--    suficiente para identidade autenticada ou texto livre do payload.
-- 7) `created_at` é DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP (tipo pedido
--    na especificação; NOT NULL para que a listagem ordenada nunca veja NULL —
--    mesmo raciocínio da decisão 6 de 0136).
-- 8) ÍNDICES: KEY `tarefa_id` e KEY `created_at` — os dois padrões de leitura
--    do registro: "reversões desta tarefa" (reavaliação de outcomes) e
--    "reversões mais recentes" (auditoria/data de corte da Calibração §8).
--    Sem índice em `subtarefa_id`: a tabela nasce pequena (eventos raros de
--    reversão) e a consulta por subtarefa roda sobre o subconjunto da tarefa;
--    índice extra será reconsiderado só com volume (mesma economia da 0143
--    decisão (c)).
--
-- Rollback (down) — documentado, não executado por esta migration:
--   DROP TABLE IF EXISTS `reversoes_registradas`;
--   (e remover a linha correspondente em `__drizzle_migrations` — hash sha256
--    do SQL)

CREATE TABLE IF NOT EXISTS `reversoes_registradas` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `tarefa_id` bigint unsigned NOT NULL,
  `subtarefa_id` bigint unsigned NULL,
  `motivo` text NOT NULL,
  `commit_sha` varchar(64) NULL,
  `registrador` varchar(255) NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `reversoes_registradas_id` PRIMARY KEY(`id`),
  KEY `idx_reversoes_tarefa` (`tarefa_id`),
  KEY `idx_reversoes_created_at` (`created_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
