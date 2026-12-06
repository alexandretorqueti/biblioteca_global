CREATE TABLE `api_keys` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`label` text NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`escopos` json,
	`ativo` boolean NOT NULL DEFAULT true,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	`ultimo_uso_at` timestamp,
	`revogado_at` timestamp,
	`chave_ref` text,
	CONSTRAINT `api_keys_id` PRIMARY KEY(`id`),
	CONSTRAINT `api_keys_token_hash_unico` UNIQUE(`token_hash`)
);
