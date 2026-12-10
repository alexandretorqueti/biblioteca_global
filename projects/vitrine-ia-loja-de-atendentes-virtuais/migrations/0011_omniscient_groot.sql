CREATE TABLE `pagamentos_pedido` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`pedido_id` bigint unsigned NOT NULL,
	`instalamento` int NOT NULL,
	`referencia_mes` date NOT NULL,
	`valor_centavos` int NOT NULL,
	`moeda` varchar(8) NOT NULL DEFAULT 'BRL',
	`payment_id_mp` varchar(120),
	`origem` enum('webhook','reconciler','manual') NOT NULL,
	`status` enum('aprovado','recusado','pendente') NOT NULL DEFAULT 'aprovado',
	`data_pagamento` timestamp NOT NULL DEFAULT (now()),
	`motivo` varchar(255),
	`asset_comprovante_id` bigint unsigned,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `pagamentos_pedido_id` PRIMARY KEY(`id`),
	CONSTRAINT `pagamentos_pedido_payment_id_mp_unico` UNIQUE(`payment_id_mp`)
);
--> statement-breakpoint
ALTER TABLE `pedidos` ADD `assinatura_id` varchar(120);--> statement-breakpoint
ALTER TABLE `pedidos` ADD `status_assinatura` enum('ativa','inadimplente','cancelada','expirada');--> statement-breakpoint
ALTER TABLE `pedidos` ADD `proxima_cobranca` timestamp;--> statement-breakpoint
ALTER TABLE `pedidos` ADD `meses_pagos` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pedidos` ADD `inadimplente_desde` timestamp;--> statement-breakpoint
ALTER TABLE `pedidos` ADD `assinatura_cancelada_em` timestamp;--> statement-breakpoint
ALTER TABLE `pagamentos_pedido` ADD CONSTRAINT `pagamentos_pedido_pedido_id_pedidos_id_fk` FOREIGN KEY (`pedido_id`) REFERENCES `pedidos`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `pagamentos_pedido_pedido_instalamento_idx` ON `pagamentos_pedido` (`pedido_id`,`instalamento`);