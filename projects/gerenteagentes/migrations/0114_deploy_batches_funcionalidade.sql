-- GF11 (task-p2-1170): deploy por bloco — o lote de deploy passa a carregar o
-- vínculo com a funcionalidade que originou o bloco.
-- Doc canônico: docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §3.1, §5 e §9 GF11.
--
-- Escopo SÓ deste arquivo (zero mudança de comportamento no motor):
-- Coluna `funcionalidade_id` bigint unsigned NULL em `deploy_batches`
-- (FK ON DELETE SET NULL; mesmo padrão da migration 0112 em `deploy_requests`).
-- NULL = lote avulso / oportunista (fluxo atual intocado — nada muda até o
-- motor passar a gravar o vínculo na formação do lote, subtarefa seguinte).
--
-- Rollback (down):
--   ALTER TABLE `deploy_batches` DROP FOREIGN KEY `fk_deploy_batches_funcionalidade`, DROP COLUMN `funcionalidade_id`;
-- (aditivo: nenhuma coluna existente é alterada; zero dados afetados)
ALTER TABLE `deploy_batches`
  ADD COLUMN `funcionalidade_id` bigint unsigned NULL,
  ADD CONSTRAINT `fk_deploy_batches_funcionalidade` FOREIGN KEY (`funcionalidade_id`) REFERENCES `funcionalidades` (`id`) ON DELETE SET NULL;
