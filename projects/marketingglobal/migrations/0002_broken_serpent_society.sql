ALTER TABLE `assets` ADD `asset_origem_id` bigint unsigned;--> statement-breakpoint
ALTER TABLE `assets` ADD `criado_em` timestamp DEFAULT (now()) NOT NULL;--> statement-breakpoint
ALTER TABLE `assets` ADD CONSTRAINT `assets_asset_origem_id_assets_id_fk` FOREIGN KEY (`asset_origem_id`) REFERENCES `assets`(`id`) ON DELETE no action ON UPDATE no action;