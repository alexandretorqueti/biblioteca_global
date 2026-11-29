ALTER TABLE `configuracoes_whatsapp` DROP CONSTRAINT `configuracoes_whatsapp_agente_id_agentes_provisionados_id_fk`;
--> statement-breakpoint
ALTER TABLE `configuracoes_whatsapp` ADD CONSTRAINT `configuracoes_whatsapp_agente_id_agentes_provisionados_id_fk` FOREIGN KEY (`agente_id`) REFERENCES `agentes_provisionados`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `documentos` DROP CONSTRAINT `documentos_pedido_id_pedidos_id_fk`;
--> statement-breakpoint
ALTER TABLE `documentos` ADD CONSTRAINT `documentos_pedido_id_pedidos_id_fk` FOREIGN KEY (`pedido_id`) REFERENCES `pedidos`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `integracoes_externas` DROP CONSTRAINT `integracoes_externas_pedido_id_pedidos_id_fk`;
--> statement-breakpoint
ALTER TABLE `integracoes_externas` ADD CONSTRAINT `integracoes_externas_pedido_id_pedidos_id_fk` FOREIGN KEY (`pedido_id`) REFERENCES `pedidos`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `agentes_provisionados` DROP CONSTRAINT `agentes_provisionados_pedido_id_pedidos_id_fk`;
--> statement-breakpoint
ALTER TABLE `agentes_provisionados` ADD CONSTRAINT `agentes_provisionados_pedido_id_pedidos_id_fk` FOREIGN KEY (`pedido_id`) REFERENCES `pedidos`(`id`) ON DELETE cascade ON UPDATE no action;
