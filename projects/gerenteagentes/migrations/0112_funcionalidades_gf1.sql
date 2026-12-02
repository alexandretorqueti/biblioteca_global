-- Entidade Funcionalidade (GF1, fase 0) — tarefa task-p2-1160.
-- Doc canônico: docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §4 (commit b4696581).
--
-- Escopo SÓ deste arquivo (zero mudança de comportamento no motor):
-- 1) Tabela `funcionalidades`: agrupador de tarefas por bloco de deploy com
--    branch própria feat/<slug>. Colunas exatas do §4.
-- 2) Coluna `funcionalidade_id` bigint unsigned NULL em `tarefas`,
--    `deploy_requests` e `bloqueios` (FK ON DELETE SET NULL; NULL = fluxo
--    atual / lote oportunista — total compatibilidade, nada muda até existir
--    funcionalidade criada).
--
-- Rollback (down):
--   ALTER TABLE `deploy_requests` DROP FOREIGN KEY `fk_deploy_requests_funcionalidade`, DROP COLUMN `funcionalidade_id`;
--   ALTER TABLE `bloqueios` DROP FOREIGN KEY `fk_bloqueios_funcionalidade`, DROP COLUMN `funcionalidade_id`;
--   ALTER TABLE `tarefas` DROP FOREIGN KEY `fk_tarefas_funcionalidade`, DROP COLUMN `funcionalidade_id`;
--   DROP TABLE `funcionalidades`;
-- (aditivo: nenhuma coluna existente de outra tabela é alterada)
CREATE TABLE `funcionalidades` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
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
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_projeto_slug` (`project_slug`, `slug`)
);
--> statement-breakpoint
ALTER TABLE `tarefas`
  ADD COLUMN `funcionalidade_id` bigint unsigned NULL AFTER `boot_retry_count`,
  ADD CONSTRAINT `fk_tarefas_funcionalidade` FOREIGN KEY (`funcionalidade_id`) REFERENCES `funcionalidades` (`id`) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE `bloqueios`
  ADD COLUMN `funcionalidade_id` bigint unsigned NULL AFTER `subtarefa_id`,
  ADD CONSTRAINT `fk_bloqueios_funcionalidade` FOREIGN KEY (`funcionalidade_id`) REFERENCES `funcionalidades` (`id`) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE `deploy_requests`
  ADD COLUMN `funcionalidade_id` bigint unsigned NULL,
  ADD CONSTRAINT `fk_deploy_requests_funcionalidade` FOREIGN KEY (`funcionalidade_id`) REFERENCES `funcionalidades` (`id`) ON DELETE SET NULL;
