-- FR-01.4: o brief nasce em `rascunho`. Backfill das linhas existentes com
-- `status` NULL (causa raiz do erro 'estado atual "" não existe na cadeia do
-- brief') ANTES do MODIFY NOT NULL, que falharia em strict mode com NULLs.
UPDATE `briefs` SET `status` = 'rascunho' WHERE `status` IS NULL;--> statement-breakpoint
ALTER TABLE `briefs` MODIFY COLUMN `status` enum('rascunho','aprovado_geracao','em_producao','concluido','cancelado') NOT NULL DEFAULT 'rascunho';