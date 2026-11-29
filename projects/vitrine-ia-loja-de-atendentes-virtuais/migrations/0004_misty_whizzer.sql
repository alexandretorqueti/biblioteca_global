ALTER TABLE `planos` ADD `plano_produto_slug` varchar(100);
--> statement-breakpoint
CREATE INDEX `planos_plano_produto_slug_idx` ON `planos` (`plano_produto_slug`);
--> statement-breakpoint
ALTER TABLE `planos` DROP COLUMN `preco_mensal`;
--> statement-breakpoint
ALTER TABLE `planos` DROP COLUMN `preco_setup`;
