CREATE TABLE `cupons` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`codigo` varchar(64) NOT NULL,
	`dono_usuario_id` bigint unsigned NOT NULL,
	`desconto_setup_pct` int NOT NULL,
	`desconto_mensalidade_pct` int NOT NULL,
	`duracao_meses` int NOT NULL DEFAULT 1,
	`redistribution_setup_tipo` enum('percentual','fixo') NOT NULL,
	`redistribution_setup_valor` int NOT NULL,
	`redistribution_mensalidade_pct` int NOT NULL,
	`redistribution_meses` int NOT NULL DEFAULT 1,
	`chave_pix` varchar(200),
	`validade` datetime,
	`max_usos` int,
	`status` enum('ativo','inativo') NOT NULL DEFAULT 'ativo',
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	`em_atualizacao` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `cupons_id` PRIMARY KEY(`id`),
	CONSTRAINT `cupons_codigo_unico` UNIQUE(`codigo`)
);
--> statement-breakpoint
CREATE TABLE `cupons_creditos` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`cupom_id` bigint unsigned NOT NULL,
	`pedido_id` bigint unsigned NOT NULL,
	`tipo` enum('setup','mensalidade') NOT NULL,
	`mes_referencia` int,
	`valor_centavos` int NOT NULL,
	`liberado_em` datetime NOT NULL,
	`status` enum('ativo','cancelado') NOT NULL DEFAULT 'ativo',
	`motivo_cancelamento` varchar(255),
	`origem` enum('venda','renovacao') NOT NULL,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `cupons_creditos_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `cupons_resgates` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`cupom_id` bigint unsigned NOT NULL,
	`valor_centavos` int NOT NULL,
	`status` enum('pendente','aprovado','pago','recusado') NOT NULL DEFAULT 'pendente',
	`aprovado_por` bigint unsigned,
	`comprovante_asset_id` bigint unsigned,
	`motivo_recusa` varchar(255),
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	`em_atualizacao` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `cupons_resgates_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `cupons_usos` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`cupom_id` bigint unsigned NOT NULL,
	`pedido_id` bigint unsigned NOT NULL,
	`valor_descontado_centavos` int NOT NULL,
	`snapshot_regras` json NOT NULL,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `cupons_usos_id` PRIMARY KEY(`id`),
	CONSTRAINT `cupons_usos_pedido_id_unico` UNIQUE(`pedido_id`)
);
--> statement-breakpoint
ALTER TABLE `pedidos` ADD `cupom_id` bigint unsigned;--> statement-breakpoint
ALTER TABLE `pedidos` ADD `origem_pagamento` varchar(20);--> statement-breakpoint
ALTER TABLE `pedidos` ADD `plano_precos_meses` json;--> statement-breakpoint
ALTER TABLE `cupons_creditos` ADD CONSTRAINT `cupons_creditos_cupom_id_cupons_id_fk` FOREIGN KEY (`cupom_id`) REFERENCES `cupons`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `cupons_creditos` ADD CONSTRAINT `cupons_creditos_pedido_id_pedidos_id_fk` FOREIGN KEY (`pedido_id`) REFERENCES `pedidos`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `cupons_resgates` ADD CONSTRAINT `cupons_resgates_cupom_id_cupons_id_fk` FOREIGN KEY (`cupom_id`) REFERENCES `cupons`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `cupons_usos` ADD CONSTRAINT `cupons_usos_cupom_id_cupons_id_fk` FOREIGN KEY (`cupom_id`) REFERENCES `cupons`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `cupons_usos` ADD CONSTRAINT `cupons_usos_pedido_id_pedidos_id_fk` FOREIGN KEY (`pedido_id`) REFERENCES `pedidos`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `cupons_dono_usuario_id_idx` ON `cupons` (`dono_usuario_id`);--> statement-breakpoint
CREATE INDEX `cupons_status_idx` ON `cupons` (`status`);--> statement-breakpoint
CREATE INDEX `cupons_creditos_cupom_status_idx` ON `cupons_creditos` (`cupom_id`,`status`);--> statement-breakpoint
CREATE INDEX `cupons_creditos_pedido_id_idx` ON `cupons_creditos` (`pedido_id`);--> statement-breakpoint
CREATE INDEX `cupons_creditos_cupom_tipo_idx` ON `cupons_creditos` (`cupom_id`,`tipo`);--> statement-breakpoint
CREATE INDEX `cupons_resgates_cupom_status_idx` ON `cupons_resgates` (`cupom_id`,`status`);--> statement-breakpoint
CREATE INDEX `cupons_usos_cupom_id_idx` ON `cupons_usos` (`cupom_id`);