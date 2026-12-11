-- task-p2-1272/2117 — Fila de integrações held (dreno com fila de integração).
--
-- Problema: o dreno de deploy pausava o dispatch de NOVAS execuções à espera
-- das execuções DEV em andamento para compor o batch; tarefas pequenas ficavam
-- presas atrás de tarefas-monstro em modelos locais (CPU). A fila desacopla as
-- duas proteções hoje acopladas: (a) serialização da integração na base
-- (journal single-writer) vira uma FILA persistida (`motor_held_integrations`)
-- cujos itens são reaplicados por um reconciler periódico na primeira janela
-- livre; (b) a virada blue-green mantém a recuperação existente.
--
-- Quando a flag `motor.deploy.drain.integrationQueue` está ativa e o lock de
-- integração/deploy está tomado por um batch, o `tryIntegrateOnVerified` grava
-- a integração como `held` NA MESMA transação de aceitação do verified
-- (`DeployRepository.continueAfterPreDeployGate`) — o verified nunca falha e
-- nada é empurrado para a base. A re-aplicação (reconciler) é escopo de outra
-- subtarefa; esta migration é puramente aditiva.
--
-- Idempotência por tarefa: UNIQUE(tarefa_id) — uma fila por tarefa; a gravação
-- é INSERT IGNORE (reexecução do mesmo verified não duplica nem sobrescreve).
--
-- Rollback (down): DROP TABLE IF EXISTS `motor_held_integrations`.

CREATE TABLE IF NOT EXISTS `motor_held_integrations` (
  `id` bigint unsigned AUTO_INCREMENT NOT NULL,
  `tarefa_id` bigint unsigned NOT NULL,
  `subtarefa_id` bigint unsigned NULL,
  `integracao_commit` varchar(64) NOT NULL,
  `branch_alvo` varchar(255) NOT NULL,
  `base_commit_esperada` varchar(64) NOT NULL,
  `status` enum('held','applied','failed') NOT NULL DEFAULT 'held',
  `motivo` text NULL,
  `aplicada_em` timestamp NULL DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `motor_held_integrations_id` PRIMARY KEY(`id`),
  CONSTRAINT `motor_held_integrations_tarefa_unique` UNIQUE(`tarefa_id`),
  CONSTRAINT `motor_held_integrations_tarefa_fk` FOREIGN KEY (`tarefa_id`) REFERENCES `tarefas`(`id`) ON DELETE CASCADE,
  KEY `motor_held_integrations_status_idx` (`status`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

--> statement-breakpoint

INSERT IGNORE INTO `motor_configuracoes`
  (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`)
VALUES (
  'motor.deploy.drain.integrationQueue', 'boolean', '0', '0', 'booleano',
  'Fila de integrações held no dreno de deploy: com a flag ativa (1/true), integrações cujo lock está tomado por batch são enfileiradas em motor_held_integrations (na mesma transação do verified) em vez de esperar o dreno; ausente/ilegível/0 = legado (fail-safe). Padrão de flags 0117/0120.'
);
