-- 0134_motor_catalogo_flags_pontos_legado — eixo das FLAGS completo (task-p2-1279 / subtarefa 2153).
--
-- Por que: RolloutPolicy.GOVERNED_FAILURE_POINTS declara 30 pontos governados, mas 15 deles
-- (famílias analysis_*, worker_exhausted, baseline_red, gate_result, monitor_recovery_failed,
-- deploy_*, promotion_conflict, queue_*) não possuem chave `governed_failure_<ponto>` em
-- motor_configuracoes em NENHUMA migration (probe 2026-12-13: grep exaustivo em migrations/).
-- Com `createGovernanceFlagResolver`, chave ausente = false permanente → esses pontos só
-- reativam via deploy de código, violando §1 da auditoria ("gate por flag em motor_configuracoes")
-- e deixando a promessa "política ajustável em tabela" pela metade.
--
-- Esta seed é estritamente não-comportamental: valor '0' = exatamente o que o resolver responde
-- hoje (chave ausente → parseFlag(undefined) → false → legado). Ligar uma chave passa a ser
-- decisão operacional do Monitor, não de release.
--
-- Down (rollback):
--   DELETE FROM motor_configuracoes WHERE chave IN (...as 15 abaixo...);
--> statement-breakpoint
INSERT IGNORE INTO `motor_configuracoes` (`chave`, `tipo`, `valor`, `valor_padrao`, `regra_validacao`, `descricao`) VALUES
('governed_failure_analysis_terminal', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo da falha terminal de análise (D5; eventos E39/E41 conforme política semeadas). Desligada (default), AnalysisFailureBlocker legado decide.'),
('governed_failure_analysis_model_fallback', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado do fallback de modelo na análise. Desligada (default), caminho hardcoded da fila de análise decide.'),
('governed_failure_analysis_invalid_reply', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado de resposta inválida do analista. Desligada (default), parser legado aplica retry/bloqueio hardcoded.'),
('governed_failure_analysis_timeout', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado de timeout de análise. Desligada (default), reconciler legado trata o timeout.'),
('governed_failure_worker_exhausted', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo da cadeia DEV esgotada (E37_WORKER_EXHAUSTED, occ1 A06_RETRY → occ2 A03_BLOCK). Desligada (default), WorkerLauncher legado promove modelo/drena cadeia.'),
('governed_failure_baseline_red', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do baseline vermelho (E39_BASELINE_RED e reações semeadas). Desligada (default), executor de baseline legado decide.'),
('governed_failure_gate_result', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado do resultado de gate. Desligada (default), gate do pipeline legado consome o veredito.'),
('governed_failure_monitor_recovery_failed', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado da falha de recuperação do Monitor (TestRecoveryConsumer). Desligada (default), recuperação legacy.'),
('governed_failure_deploy_dispatch_failed', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado da falha de dispatch de deploy (D4). Desligada (default), DeployRepository grava bloqueio/isolamento direto.'),
('governed_failure_deploy_failed', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo da falha de deploy (E36_DEPLOY_FAILED, 2 reações). Desligada (default), callback legado do batch.'),
('governed_failure_deploy_pre_gate_failed', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado da falha de pre-gate do deploy. Desligada (default), pre-gate legado bloqueia o batch.'),
('governed_failure_promotion_conflict', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo do conflito de promoção (E40_PROMOTION_CONFLICT, 2 reações). Desligada (default), integrador legado resolve o conflito.'),
('governed_failure_queue_invalid_message', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento pelo catálogo de mensagem inválida na fila (E38_QUEUE_DLQ via patterns). Desligada (default), QueueConsumer manda para DLQ no caminho fixo.'),
('governed_failure_queue_max_attempts', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado de máximo de tentativas da fila. Desligada (default), DLQ hardcoded.'),
('governed_failure_queue_unexpected_state', 'boolean', '0', '0', 'booleano',
 'Liga o roteamento governado de estado inesperado da fila. Desligada (default), tratamento hardcoded do consumer.');
