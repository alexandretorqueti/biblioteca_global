ALTER TABLE `pedidos` ADD `usuario_id` bigint unsigned;
--> statement-breakpoint
CREATE INDEX `pedidos_usuario_id_idx` ON `pedidos` (`usuario_id`);
