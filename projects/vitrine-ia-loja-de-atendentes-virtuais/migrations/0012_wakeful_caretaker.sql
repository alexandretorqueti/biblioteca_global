CREATE TABLE `assets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tipo` enum('imagem','video','audio','roteiro','slide_html','outro'),
	`url` text NOT NULL,
	`hash` varchar(64),
	`tags` json,
	`origem` enum('job','upload'),
	`tema` text,
	`mime_type` varchar(120),
	`nome_original` varchar(255),
	`byte_size` int,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `assets_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `pagamentos_pedido` ADD `lancado_por` varchar(120);--> statement-breakpoint
CREATE INDEX `assets_origem_idx` ON `assets` (`origem`);