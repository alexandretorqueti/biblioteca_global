CREATE TABLE `agentes_config` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`nome` text NOT NULL,
	`agente_id` varchar(120) NOT NULL,
	`modelo_default_id` bigint unsigned,
	`ativo` boolean,
	CONSTRAINT `agentes_config_id` PRIMARY KEY(`id`),
	CONSTRAINT `agentes_config_agente_id_unico` UNIQUE(`agente_id`)
);
--> statement-breakpoint
CREATE TABLE `assets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tipo` enum('imagem','video','audio','roteiro','slide_html','outro'),
	`url` text NOT NULL,
	`hash` varchar(64),
	`tags` json,
	`origem` enum('job','upload'),
	`job_id` bigint unsigned,
	`peca_origem_id` bigint unsigned,
	`tema` text,
	`campanha_id` bigint unsigned,
	CONSTRAINT `assets_id` PRIMARY KEY(`id`),
	CONSTRAINT `assets_hash_unico` UNIQUE(`hash`)
);
--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`ator` text,
	`acao` text,
	`entidade` text,
	`entidade_id` bigint unsigned,
	`payload` json,
	`em` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `audit_log_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `briefs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`titulo` text NOT NULL,
	`tema` text NOT NULL,
	`objetivo` enum('atrair','vender','provar','educar') NOT NULL,
	`formato` enum('arte','video_30s','video_60s','short','carrossel') NOT NULL,
	`campanha_id` bigint unsigned,
	`canal_id` bigint unsigned,
	`prazo` date,
	`agente_id` bigint unsigned,
	`modelo_overrides` json,
	`status` enum('rascunho','aprovado_geracao','em_producao','concluido','cancelado'),
	`observacoes` text,
	`criado_por` text,
	CONSTRAINT `briefs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `campanhas` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`nome` text NOT NULL,
	`utm_campaign` text NOT NULL,
	`ativo` boolean NOT NULL DEFAULT true,
	CONSTRAINT `campanhas_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `canais` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tipo` enum('youtube','instagram','tiktok','linkedin') NOT NULL,
	`nome` text NOT NULL,
	`conta_id` bigint unsigned,
	`janela_padrao` text,
	`canal_padrao` boolean,
	CONSTRAINT `canais_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `comentarios_peca` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`peca_id` bigint unsigned NOT NULL,
	`autor` text NOT NULL,
	`texto` text NOT NULL,
	`criado_em` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `comentarios_peca_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `configuracoes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`chave` varchar(191) NOT NULL,
	`valor` json,
	`descricao` text,
	CONSTRAINT `configuracoes_id` PRIMARY KEY(`id`),
	CONSTRAINT `configuracoes_chave_unica` UNIQUE(`chave`)
);
--> statement-breakpoint
CREATE TABLE `contas` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`canal_tipo` enum('youtube','instagram','tiktok','linkedin') NOT NULL,
	`label` text NOT NULL,
	`scopes` text,
	`status_credencial` enum('desconectada','conectada','expirada','erro'),
	`verificado_em` datetime,
	`credencial_ref` text,
	CONSTRAINT `contas_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`brief_id` bigint unsigned,
	`tipo` enum('roteiro','imagem','tts','render','montagem','verificacao'),
	`provider` text,
	`modelo` text,
	`prompt` text,
	`prompt_final` text,
	`custo_estimado_centavos` int unsigned,
	`custo_real_centavos` int unsigned,
	`status` enum('fila','gerando','pronto','falho','cancelado'),
	`attempt` int,
	`rev` int,
	`logs` json,
	`inicio` datetime,
	`fim` datetime,
	`tokens_usados` int,
	`duracao_segundos` int,
	CONSTRAINT `jobs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `orcamentos` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`semana_iso` varchar(32) NOT NULL,
	`limite_centavos` int unsigned NOT NULL,
	`gasto_atual_centavos` int unsigned,
	`alertas` json,
	`confirmacao_admin` boolean,
	CONSTRAINT `orcamentos_id` PRIMARY KEY(`id`),
	CONSTRAINT `orcamentos_semana_iso_unica` UNIQUE(`semana_iso`)
);
--> statement-breakpoint
CREATE TABLE `pecas` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`brief_id` bigint unsigned NOT NULL,
	`rev` int NOT NULL DEFAULT 1,
	`formato` enum('arte','video_30s','video_60s','short','carrossel') NOT NULL,
	`status` enum('fila','gerando','pronta','em_revisao','aprovada','agendada','publicando','publicada','analisando','falho','falha_publish','cancelado') NOT NULL,
	`canal_id` bigint unsigned,
	`artefinal_url` text,
	`thumbnail_url` text,
	`metadados` json,
	`auto_publish_allowed` boolean NOT NULL DEFAULT false,
	`peca_origem_id` bigint unsigned,
	`duracao_segundos` int,
	CONSTRAINT `pecas_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `provedores_modelos` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`nome` text NOT NULL,
	`tipo` enum('llm','image','video','tts'),
	`endpoint` text,
	`ativo` boolean,
	`custo_unitario_centavos` int unsigned,
	`unidade_custo` text,
	`chave_ref` text,
	CONSTRAINT `provedores_modelos_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `publicacoes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`peca_id` bigint unsigned NOT NULL,
	`canal_id` bigint unsigned NOT NULL,
	`agendado_para` datetime,
	`tentativas` int,
	`status` enum('agendada','publicando','publicada','falha_publish','manual_pendente','cancelada'),
	`url_publicada` text,
	`shortlink` text,
	`short_code` varchar(64),
	`cliques` int,
	`contatos` int,
	`metrics` json,
	CONSTRAINT `publicacoes_id` PRIMARY KEY(`id`),
	CONSTRAINT `publicacoes_short_code_unico` UNIQUE(`short_code`)
);
--> statement-breakpoint
CREATE TABLE `series` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tema_mestre` text NOT NULL,
	`n_briefs` int NOT NULL,
	`brief_origem_id` bigint unsigned,
	`status` enum('rascunho','gerada','concluida'),
	CONSTRAINT `series_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `agentes_config` ADD CONSTRAINT `agentes_config_modelo_default_id_provedores_modelos_id_fk` FOREIGN KEY (`modelo_default_id`) REFERENCES `provedores_modelos`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `assets` ADD CONSTRAINT `assets_job_id_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `assets` ADD CONSTRAINT `assets_peca_origem_id_pecas_id_fk` FOREIGN KEY (`peca_origem_id`) REFERENCES `pecas`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `assets` ADD CONSTRAINT `assets_campanha_id_campanhas_id_fk` FOREIGN KEY (`campanha_id`) REFERENCES `campanhas`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `briefs` ADD CONSTRAINT `briefs_campanha_id_campanhas_id_fk` FOREIGN KEY (`campanha_id`) REFERENCES `campanhas`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `briefs` ADD CONSTRAINT `briefs_canal_id_canais_id_fk` FOREIGN KEY (`canal_id`) REFERENCES `canais`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `briefs` ADD CONSTRAINT `briefs_agente_id_agentes_config_id_fk` FOREIGN KEY (`agente_id`) REFERENCES `agentes_config`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `canais` ADD CONSTRAINT `canais_conta_id_contas_id_fk` FOREIGN KEY (`conta_id`) REFERENCES `contas`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `comentarios_peca` ADD CONSTRAINT `comentarios_peca_peca_id_pecas_id_fk` FOREIGN KEY (`peca_id`) REFERENCES `pecas`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `jobs` ADD CONSTRAINT `jobs_brief_id_briefs_id_fk` FOREIGN KEY (`brief_id`) REFERENCES `briefs`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `pecas` ADD CONSTRAINT `pecas_brief_id_briefs_id_fk` FOREIGN KEY (`brief_id`) REFERENCES `briefs`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `pecas` ADD CONSTRAINT `pecas_canal_id_canais_id_fk` FOREIGN KEY (`canal_id`) REFERENCES `canais`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `pecas` ADD CONSTRAINT `pecas_peca_origem_id_pecas_id_fk` FOREIGN KEY (`peca_origem_id`) REFERENCES `pecas`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `publicacoes` ADD CONSTRAINT `publicacoes_peca_id_pecas_id_fk` FOREIGN KEY (`peca_id`) REFERENCES `pecas`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `publicacoes` ADD CONSTRAINT `publicacoes_canal_id_canais_id_fk` FOREIGN KEY (`canal_id`) REFERENCES `canais`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `series` ADD CONSTRAINT `series_brief_origem_id_briefs_id_fk` FOREIGN KEY (`brief_origem_id`) REFERENCES `briefs`(`id`) ON DELETE no action ON UPDATE no action;