CREATE TABLE `treinamentos_cliente` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`pedido_id` bigint unsigned NOT NULL,
	`tipo_conteudo` enum('texto_livre','txt') NOT NULL,
	`conteudo` longtext NOT NULL,
	`nome_original` varchar(255),
	`caminho_armazenamento` varchar(500),
	`status_sync` enum('pendente','sincronizado','falha') NOT NULL DEFAULT 'pendente',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `treinamentos_cliente_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `treinamentos_cliente` ADD CONSTRAINT `treinamentos_cliente_pedido_id_pedidos_id_fk` FOREIGN KEY (`pedido_id`) REFERENCES `pedidos`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `treinamentos_cliente_pedido_id_idx` ON `treinamentos_cliente` (`pedido_id`);
