-- 0148_auto_resume_exaustao_modelos — auto-retomada de bloqueios por exaustão de modelos
-- (tarefa recuperacao-de-tarefa, subtarefa 2).
--
-- POR QUE: quando a cadeia de modelos de uma subtarefa se esgota, o motor grava
-- `bloqueios.block_reason = 'worker_exhausted'` e para, esperando ação humana. A causa
-- costuma ser transitória (capacidade/cooldown/timeout do provider) e a tarefa fica
-- parada mesmo depois de a capacidade voltar. O reconciliador
-- `ModelExhaustionAutoResumeReconciler` resolve esses bloqueios depois de uma janela
-- configurável (default 60 min) e emite TASK_UNBLOCKED; o TaskUnblockedConsumer já
-- sabe reabrir a subtarefa (`worker_exhausted` ∈ SUBTASK_TERMINAL_BLOCK_REASONS).
--
-- O QUE MUDA:
--   1. `bloqueios.resolved_by` (varchar 64, NULL) — auditoria de QUEM resolveu o
--      bloqueio ('auto_exaustao_modelos' ou o resolvedBy humano/API). Aditiva: linhas
--      históricas ficam NULL.
--   2. seed das duas chaves de configuração consumidas pelo reconciliador:
--      `motor.auto_resume_exaustao_modelos` (boolean, default 'true' = ligada) e
--      `motor.auto_resume_exaustao_modelos.minutos` (number, default 60, faixa 1–1440).
--      Flag desligada = nenhuma auto-resolução (comportamento anterior intacto).
--
-- Down (rollback):
--   DELETE FROM motor_configuracoes WHERE chave IN
--     ('motor.auto_resume_exaustao_modelos','motor.auto_resume_exaustao_modelos.minutos');
--   ALTER TABLE bloqueios DROP COLUMN resolved_by;
--> statement-breakpoint
ALTER TABLE `bloqueios` ADD COLUMN `resolved_by` varchar(64) NULL;
--> statement-breakpoint
INSERT IGNORE INTO `motor_configuracoes` (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`) VALUES
('motor.auto_resume_exaustao_modelos', 'boolean', 'true', 'true', 'booleano',
 'Liga a auto-retomada de bloqueios por exaustão de modelos (worker_exhausted): depois da janela configurada o reconciliador resolve o bloqueio e reenvia a subtarefa para a fila. Desligada, o bloqueio espera resolução humana como antes.'),
('motor.auto_resume_exaustao_modelos.minutos', 'number', '60', '60', 'inteiro entre 1 e 1440',
 'Janela em minutos após o bloqueio (bloqueios.blocked_at) antes da auto-retomada de um bloqueio por exaustão de modelos.');
