CREATE TABLE `cofre` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`chave` varchar(128) NOT NULL,
	`valor_encrypted` text NOT NULL,
	`algoritmo` varchar(64) DEFAULT 'aes-256-gcm',
	`versao` int DEFAULT 1,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	`atualizado_em` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `cofre_id` PRIMARY KEY(`id`),
	CONSTRAINT `cofre_chave_unica` UNIQUE(`chave`)
);
--> statement-breakpoint
ALTER TABLE `jobs` ADD `locked_by` varchar(191);--> statement-breakpoint
ALTER TABLE `jobs` ADD `locked_at` datetime;--> statement-breakpoint
ALTER TABLE `jobs` ADD `next_retry_at` datetime;--> statement-breakpoint
ALTER TABLE `jobs` ADD `max_attempts` int DEFAULT 2;--> statement-breakpoint
ALTER TABLE `jobs` ADD `idempotency_key` varchar(128);--> statement-breakpoint
ALTER TABLE `jobs` ADD CONSTRAINT `jobs_idempotency_key_unico` UNIQUE(`idempotency_key`);