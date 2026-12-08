-- Persistência do orçamento de tentativas de revisão (tarefa task-p2-1236, subtarefa 1).
-- Política: reprovação de revisão passa a ter teto próprio dedicado
-- (`reviewMaxAttempts`, env MOTOR_REVIEW_MAX_ATTEMPTS), registrado rodada a rodada
-- nesta tabela, em vez de consumir silenciosamente as tentativas de correção do DEV.
-- Substitui o D1 original (docs/REVISAO-ANALISTA-SUBTAREFAS.md linha 23 — "sem teto
-- próprio de rodadas"); ver também specs/politica-capacidade-provider.md quanto ao
-- padrão de motivo durável novo `review_attempts_exhausted`.
--
-- Decisões registradas (precedentes):
-- 1) NUMERAÇÃO: a tarefa sugeriu "0122", mas `0122_analysis_reserved_model.sql` já
--    existe na base (journal idx 123, tag 0122_analysis_reserved_model). Esta
--    migration ocupa o próximo número livre na implementação: 0123
--    (mesmo tratamento do precedente 0119, decisão 1 do seu cabeçalho).
-- 2) SEM FK física em `subtarefa_id`: a referência é lógica (precedente
--    registrado no cabeçalho de 0119_motor_subtask_reviews.sql, decisão 2) —
--    evita acoplamento destrutivo com o ciclo de vida da linha de subtarefas.
-- 3) Statement ÚNICO (CREATE TABLE): puramente aditiva (tabela nova), zero
--    impacto em dados existentes; nenhum marcador de breakpoint do drizzle é
--    necessário (mesmo precedente de 0119).
-- 4) `outcome` é varchar(20) com valores lógicos 'approved' | 'rejected' |
--    'unavailable' — sem ENUM (padrão do projeto; cf. `verdict`/`outcome` de
--    motor_subtask_reviews em 0119).
--
-- Rollback (down):
--   DROP TABLE IF EXISTS `motor_subtask_review_attempts`;
--   (e remover a linha correspondente em `__drizzle_migrations` — hash sha256 do SQL)
CREATE TABLE `motor_subtask_review_attempts` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `subtarefa_id` bigint unsigned NOT NULL,
  `execution_id` varchar(100) NOT NULL,
  `round` int NOT NULL,
  `model` varchar(200),
  `outcome` varchar(20) NOT NULL,
  `feedback` text,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY (`id`),
  KEY `idx_subtarefa` (`subtarefa_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
