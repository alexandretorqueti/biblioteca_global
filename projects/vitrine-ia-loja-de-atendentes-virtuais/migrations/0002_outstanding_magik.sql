CREATE TABLE `alertas_falha` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`pedido_id` bigint unsigned,
	`agente_id` bigint unsigned,
	`origem` enum('provisionamento','pagamento','integracao') NOT NULL,
	`classe` enum('transitoria','permanente') NOT NULL,
	`mensagem` text NOT NULL,
	`resolvido` boolean NOT NULL DEFAULT false,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `alertas_falha_id` PRIMARY KEY(`id`)
);
