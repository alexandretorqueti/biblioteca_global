-- GF2 (task-p2-1161): entidade funcionalidade + vínculos (GF1 do plano, §4 do doc
-- FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md, commit b4696581).
-- (1) Tabela `funcionalidades`: bloco de tarefas que deploya junto;
--     UNIQUE (project_slug, slug) protege a branch feat/<slug> por projeto.
-- (2) `tarefas.funcionalidade_id` NULL (NULL = fluxo atual, lote oportunista).
-- (3) `deploy_requests.funcionalidade_id` NULL (regra de drenagem do lote — §5).
-- `bloqueios.funcionalidade_id` fica para a fase 3 (GF12) — fora do escopo da GF2.
-- Rollback (down): DROP TABLE funcionalidades;
-- ALTER TABLE tarefas DROP COLUMN funcionalidade_id;
-- ALTER TABLE deploy_requests DROP COLUMN funcionalidade_id;
-- — aditivo: não toca dados existentes e tarefas sem vínculo seguem o fluxo atual.
CREATE TABLE IF NOT EXISTS `funcionalidades` (
  `id` bigint unsigned AUTO_INCREMENT NOT NULL,
  `project_slug` varchar(100) NOT NULL,
  `slug` varchar(120) NOT NULL,
  `nome` varchar(200) NOT NULL,
  `descricao` text NULL,
  `base_branch` varchar(200) NOT NULL DEFAULT 'base-desenvolvimento',
  `status` varchar(20) NOT NULL DEFAULT 'em_andamento',
  `sync_state` varchar(20) NOT NULL DEFAULT 'ok',
  `last_synced_base_sha` char(40) NULL,
  `deploy_autorizado` tinyint(1) NOT NULL DEFAULT 0,
  `autorizado_por` varchar(100) NULL,
  `autorizado_em` timestamp NULL,
  `ambiente_teste_url` varchar(300) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `funcionalidades_id` PRIMARY KEY(`id`),
  CONSTRAINT `uq_projeto_slug` UNIQUE(`project_slug`,`slug`)
);
--> statement-breakpoint
ALTER TABLE `tarefas` ADD COLUMN `funcionalidade_id` bigint unsigned NULL;
--> statement-breakpoint
ALTER TABLE `deploy_requests` ADD COLUMN `funcionalidade_id` bigint unsigned NULL;
