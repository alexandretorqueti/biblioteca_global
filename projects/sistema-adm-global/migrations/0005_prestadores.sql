-- Migration 0005: Criação da tabela prestadores (cadastro de prestadores de serviço)
-- Gerada via drizzle-kit generate (0005_prestadores) a partir de schema.ts.
-- Escopo: apenas a criação da tabela `prestadores`; demais statements do diff
-- foram removidos por não corresponderem a mudanças de schema deste projeto.

CREATE TABLE `prestadores` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`nome` varchar(100) NOT NULL,
	`cpf_cnpj` varchar(20),
	`telefone` varchar(30),
	`email` varchar(150),
	`especialidade` varchar(150),
	`observacoes` text,
	`ativo` boolean DEFAULT true,
	`criado_em` timestamp DEFAULT (now()),
	`atualizado_em` timestamp DEFAULT (now()),
	CONSTRAINT `prestadores_id` PRIMARY KEY(`id`)
);
