CREATE TABLE `cliente` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`nome` varchar(120) NOT NULL,
	`telefone` varchar(20) NOT NULL,
	`email` varchar(160),
	`endereco` varchar(160),
	`numero` varchar(20),
	`bairro` varchar(80),
	`cidade` varchar(80),
	`estado` char(2),
	`cep` varchar(9),
	`observacoes` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `cliente_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `pet` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`nome` varchar(120) NOT NULL,
	`tipo` enum('cachorro','gato') NOT NULL,
	`raca` varchar(120),
	`idade` int unsigned NOT NULL,
	`cliente_id` bigint unsigned NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `pet_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
DROP TABLE `nicapetshop_meta`;--> statement-breakpoint
ALTER TABLE `pet` ADD CONSTRAINT `pet_cliente_id_cliente_id_fk` FOREIGN KEY (`cliente_id`) REFERENCES `cliente`(`id`) ON DELETE restrict ON UPDATE no action;