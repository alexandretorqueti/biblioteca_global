-- Migration: CAMPOS DE AUDITORIA DA REVISÃO DE PLANO em `task_plan_reviews` (funcionalidade 9 — revisao-de-plano-analista), tarefa task-p2-1402 (plano-review-4-auditoria-metricas), subtarefa 2496.
--
-- POR QUE / ESCOPO REGISTRADO NA ENTREGA (padrão 2472/0158)
--   A tabela `task_plan_reviews` (migration 0158) já guarda os identificadores do revisor
--   (`modelo`, `provider`, `sessao_id`) e o ciclo de vida do parecer, mas faltam colunas para tornar a etapa observável e mensurável (entregáveis 1 e 4 da descrição da tarefa): vínculo auditável com a execução do prompt de revisão, diff estruturado entre plano do analista e plano revisado, contagens de subtarefas antes/depois (badge "n→m" sem reparsear JSON), assinatura estruturada do skip/rejeição, duração real da sessão/execução da revisão (insumo do tempo médio de calibração) e índice para consultas agregadas por período. DECISÃO FECHADA COM O ALEXANDRE: nada de tabela nova além da criada na tarefa 3 — os campos vivem em ALTER aditivo sobre a MESMA `task_plan_reviews`. Quem PREENCHE estas colunas são as subtarefas irmãs desta mesma tarefa (diff/chat/métricas); esta migration entrega apenas o esquema.
--
-- JUSTIFICATIVA COLUNA A COLUNA
--   - `prompt_execucao_id BIGINT UNSIGNED NULL`: vínculo auditável com `prompts_execucoes.id` — qual linha de auditoria do prompt registrou a execução que originou ESTA revisão (`PlanReviewPromptResolver.executionRowId`, hoje retornado pelo runner via `PlanReviewRunOutcome.promptExecutionId`). Sem FK física: referência lógica ao registro imutável de prompts_execucoes; NULL = revisão iniciada antes deste campo ou falha anterior à resolução do prompt.
--   - `diff_json JSON NULL`: diff estruturado entre plano do analista e plano revisado ({added}/{removed}/{modified} por item + contagens + changeTypes). JSON pela mesma razão da 0158 (validação nativa, estrutura livre por tipo de mudança); NULL quando não há diff computado (skip/rejeitado/identico sem detalhamento).
--   - `subtarefas_antes INT UNSIGNED NULL` / `subtarefas_depois INT UNSIGNED NULL`: contagem de subtarefas ANTES e DEPOIS para badge "plano revisado (n→m)" e métricas SEM reparsear `plano_do_analista`/`plano_revisado`. Colunas dedicadas espelham o precedente plan_coverage em tarefas.
--   - `skip_assinatura VARCHAR(120) COLLATE utf8mb4_unicode_ci NULL`: assinatura estruturada do skip/rejeição no formato documentado na descrição (`plan_review_skipped:technical_failure:timeout`, `plan_review_skipped:capacity_wait`). Espelha a forma que `registerPlanReviewOutcome` já monta em motivoRejeicao (`plan_review_skipped:<reason>`), agora com coluna própria para agregação; varchar(120) comporta as assinaturas vigentes com folga.
--   - `duracao_ms INT UNSIGNED NULL`: tempo REAL da sessão/execução da revisão em milissegundos (medido pelo PlanReviewRunner via relógio injetável — insumo direto do contador de calibração "tempo médio da sessão de revisão"). int unsigned suporta até ~49 dias, largo demais para uma revisão.
--   - KEY `idx_task_plan_reviews_criado_veredito (criado_em, veredito)`: consultas agregadas por período (contadores de calibração: % identico / % alterado / % skip por janela) sem full scan; prefixo criado_em serve também filtros temporais puros.
--
-- O QUE ESTA MIGRATION FAZ (puramente aditiva — 6 colunas + 1 índice na tabela EXISTENTE; zero toque em dados e zero tabela nova)
--   ALTER condicional sobre `task_plan_reviews`. Reexecutar é no-op: cada action só é emitida quando o objeto NÃO existe ainda (information_schema.COLUMNS / information_schema.STATISTICS). Padrão canônico 0028/0065/0083/0144/0157.
--
-- DECISÕES DE ESQUEMA (precedentes registrados)
--   1) SEM FK física em `prompt_execucao_id` → prompts_execucoes.id: mesma linha das tabelas irmãs desta funcionalidade (referência lógica documentada na 0158); evita acoplamento destrutivo ao ciclo de vida dos registros de prompt. Se uma subtarefa futura exigir FK física, adiciona-se via ALTER próprio com decisão registrada.
--   2) Idempotência by construction por statement PREPARE/EXECUTE guardado: SET @col_exists/@idx_exists consultam information_schema antes do ALTER; a variável de sessão persiste na MESMA conexão da migration (padrão 0159, item 3 do cabeçalho — statements separados pelo marcador de breakpoint do drizzle-kit porque SET/PREPARE/EXECUTE exigem query única sem multipleStatements).
--   3) Colunas NULLáveis TODAS: revisão gravada ANTES deste campo (linhas já existentes no banco de produção quando a migration rodar) permanece válida — NULL = "não computado", nunca default enganoso. O preenchimento é responsabilidade do gravador das subtarefas irmãs.
--   4) NUMERAÇÃO/watermark: próxima posição livre REAL após 0159 no branch (journal idx 161, `when`=1798724406000 estritamente acima de todos os entries conhecidos — projetos migrations MAX=1798656484000 e motor-v3/drizzle MAX=1798300375044 alimentando o MESMO __drizzle_migrations; lição bloqueio 5385 / task-p2-989: when <= watermark faz o drizzle-kit pular em silêncio). NUNCA reusar números existentes.
--
-- ROLLBACK DOCUMENTADO (down — manual, fora do escopo desta migration)
--   ALTER TABLE `task_plan_reviews` DROP KEY `idx_task_plan_reviews_criado_veredito`, DROP COLUMN `prompt_execucao_id`, DROP COLUMN `diff_json`, DROP COLUMN `subtarefas_antes`, DROP COLUMN `subtarefas_depois`, DROP COLUMN `skip_assinatura`, DROP COLUMN `duracao_ms`;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_plan_reviews' AND COLUMN_NAME = 'prompt_execucao_id'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `task_plan_reviews` ADD COLUMN `prompt_execucao_id` bigint unsigned NULL',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_plan_reviews' AND COLUMN_NAME = 'diff_json'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `task_plan_reviews` ADD COLUMN `diff_json` json NULL',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_plan_reviews' AND COLUMN_NAME = 'subtarefas_antes'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `task_plan_reviews` ADD COLUMN `subtarefas_antes` int unsigned NULL',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_plan_reviews' AND COLUMN_NAME = 'subtarefas_depois'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `task_plan_reviews` ADD COLUMN `subtarefas_depois` int unsigned NULL',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_plan_reviews' AND COLUMN_NAME = 'skip_assinatura'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `task_plan_reviews` ADD COLUMN `skip_assinatura` varchar(120) COLLATE utf8mb4_unicode_ci NULL',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_plan_reviews' AND COLUMN_NAME = 'duracao_ms'
);
--> statement-breakpoint
SET @sql = IF(@col_exists = 0,
  'ALTER TABLE `task_plan_reviews` ADD COLUMN `duracao_ms` int unsigned NULL',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
--> statement-breakpoint

SET @idx_exists = (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_plan_reviews' AND INDEX_NAME = 'idx_task_plan_reviews_criado_veredito'
);
--> statement-breakpoint
SET @sql = IF(@idx_exists = 0,
  'ALTER TABLE `task_plan_reviews` ADD KEY `idx_task_plan_reviews_criado_veredito` (`criado_em`, `veredito`)',
  'SELECT 1');
--> statement-breakpoint
PREPARE stmt FROM @sql;
--> statement-breakpoint
EXECUTE stmt;
--> statement-breakpoint
DEALLOCATE PREPARE stmt;
