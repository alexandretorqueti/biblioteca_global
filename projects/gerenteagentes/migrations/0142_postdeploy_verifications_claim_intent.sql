-- Migration: colunas de INTENÇÃO do claim pós-deploy (tarefa
-- posdeploy-claim-lease-resiliencia-1, subtarefa 2 — protocolo de claim à prova de morte).
--
-- POR QUE
--   Incidente 2026-12-22 (memory/2026-12-22-investigacao-posdeploy.md): o
--   restart do MySQL 11:55–12:07 GMT-3 derrubou o motor via unhandled rejection;
--   cada boot_scan claimava verificações postdeploy (pending→running) e o
--   processo MORRIA antes de criar a sessão no Console — linha 'running' com
--   sessão 404 e ciclo estéril INCONCLUSIVO raw vazio. A transição pending→
--   running não registrava NENHUMA intenção da execução: sem execution_id nem
--   session_key prevista persistidas junto do claim, a retomada só enxerga o
--   órfão pela janela longa staleRunningMinutes = ceil(timeoutMs/60000)+5min
--   (~20min), quando a lease curta de intenção vence em minutos.
--
-- O QUE MUDA (tudo aditivo, NULL para linhas existentes)
--   `claim_execution_id` varchar(200) NULL — execution_id DETERMINÍSTICO da
--     execução que claimou a verificação (`postdeploy-{batchId}-{ts}` na forma
--     canônica buildPostdeployMonitorExecutionId / `${base}-retry-N` para
--     retries). Persistido NO MESMO ponto do claim, permite correlacionar a
--     linha com a lease de intenção em motor_active_executions.
--   `intent_lease_expires_at` timestamp NULL — cópia local da expiração da LEASE DE INTENÇÃO
--     (phase 'postdeploy_monitor', TTL curto MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS, default 120s).
--     Renewal pelo heartbeat durante a execução; processo morto ⇒ lease vence em MINUTOS e o
--     scan de retomada re-pendenciona/resgata sem esperar os ~20min da janela stale. Distinta do
--     expires_at longo de CAPACIDADE DA LANE (timeout+5min): esta coluna é só o relógio da intenção.
--   `session_key_expected` varchar(255) NULL — sessionKey PREVISTA (mesmo gerador puro
--     buildMonitorSessionKey da primitiva session_create: modelName + taskId + monitorBlockerId??executionId).
--     Complementa `monitor_session_key` (migration 0141), que guarda a key REAL criada no hook
--     onSessionCreated: morte entre claim e criação deixa a prevista persistida (intenção viva);
--     criação completada mantém as duas para auditoria/conferência.
--
-- SEGURANÇA
--   Nenhuma query existente passa a exigir estas colunas: linhas pré-migration seguem com NULL e o
--   comportamento histórico (janela stale longa) permanece válido como fallback. O PostDeployVerifier lê as novas colunas por nome explícito; nenhum consumidor externo (API verificacoes-pos-deploy usa SELECT com colunas explícitas) é afetado. Idempotente via INFORMATION_SCHEMA/COLUMN_NAME? NÃO — MySQL não suporta ADD COLUMN IF NOT EXISTS em todas as versões; drizzle-kit aplica cada migration uma única vez pelo journal, então o arquivo segue o padrão do diretório (ALTER direto, rollback documentado abaixo).
--
-- ROLLBACK DOCUMENTADO (não executado):
--   ALTER TABLE `motor_postdeploy_verifications` DROP COLUMN `session_key_expected`, DROP COLUMN `intent_lease_expires_at`, DROP COLUMN `claim_execution_id`;

ALTER TABLE `motor_postdeploy_verifications`
  ADD COLUMN `claim_execution_id` varchar(200) NULL AFTER `monitor_session_key`,
  ADD COLUMN `intent_lease_expires_at` timestamp NULL AFTER `claim_execution_id`,
  ADD COLUMN `session_key_expected` varchar(255) NULL AFTER `intent_lease_expires_at`;
