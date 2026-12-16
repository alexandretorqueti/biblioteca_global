CREATE TABLE `nicapetshop_meta` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`chave` varchar(100) NOT NULL,
	`valor` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `nicapetshop_meta_id` PRIMARY KEY(`id`),
	CONSTRAINT `nicapetshop_meta_chave_unico` UNIQUE(`chave`)
);
