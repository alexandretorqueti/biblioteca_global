-- Migration: 0151_postdeploy_verifications_wall_limbo_terminal (subtarefa 4,
-- tarefa "Hardening verificacao-pos-deploy: parede fisica nao e morte").
--
-- POR QUE (R5 — limbo pending + veredito de parede + retries esgotados)
--   Incidente 29/12 (task-p2-1385, batch deploy-9de38e59, verificacao 735): uma
--   linha `pending` cujo verdict_json carrega assinatura de PAREDE FISICA e cujo
--   retry_count ja atingiu maxRetries nao e reclamada por NENHUM predicado de
--   recuperacao: o boot scan exige retry_count>0 (e RE-EXECUTARIA, repetindo a
--   mesma parede); o MANUAL_PROMOTION_SQL exige retry_count=0; o HUMAN_REDO_SQL
--   exige linha propria do botao "refazer" no outbox. Resultado: zumbi
--   permanente — o motor/tela contam a linha como verificacao em andamento
--   (status pending), nenhuma execucao existe, e a tarefa nunca fecha.
--
-- O QUE ESTA MIGRATION FAZ
--   (1) Adiciona o valor terminal nomeado 'awaiting_human' ao FIM do ENUM
--       `motor_postdeploy_verifications.status`. Aditivo ao fim: valores e
--       dados existentes preservados; nenhuma linha nasce com ele antes do
--       codigo (default continua 'pending'); re-execucao do MODIFY com o mesmo
--       ENUM e no-op estrutural (padrao das migrations 0138/0143). O estado e
--       TERMINAL e NAO-RODANDO: os consumidores de "verificacao rodando"
--       (WorkerActivity pending|running, guarda da lane, YieldReconciler
--       running, DlqReconciler pending|running) nunca mais veem a linha, e a
--       tela exibe o chip "Aguardando humano".
--   (2) Backfill do backlog historico: linhas JA no limbo (pending + JSON
--       valido com `$.signature` de parede + retry_count >= 1 — teto efetivo
--       do default MOTOR_POSTDEPLOY_MAX_RETRIES=1; ver WHERE) sao convertidas
--       na MESMA transicao nomeada antes de qualquer varredura, preservando
--       verdict_json como evidencia. Linhas com retry_count entre 1 e um
--       maxRetries custom >1 historico tambem entram: sem missao em curso
--       possivel (pending com veredito de parede so existe pos-claim), a
--       espera de "retry legitimo" sobre essas linhas e estéril — o resgate
--       humano pelo botao "refazer" (transicao awaiting_human->pending com
--       marcador no outbox) e o caminho consciente a partir daqui.
--
-- SEGURANCA / IDEMPOTENCIA
--   - JSON_VALID() protege o JSON_EXTRACT: verdict_json e LONGTEXT (pode
--     conter texto nao-JSON); sem guard, uma linha invalida abortaria a
--     varredura inteira com erro de parser (mesma disciplina de
--     parseWallVerdictSignature em runtime, que retorna null sem JSON valido).
--   - Nenhuma outra tabela tocada; nenhum indice novo (uk por batch_id +
--     idx_status existentes; tabela pequena, uma linha por batch).
--   - Re-execucao: (1) no-op estrutural; (2) o UPDATE nao encontra mais
--     nenhuma linha `pending` do limbo (ja terminalizadas) => zero linhas.
--
-- ROLLBACK DOCUMENTADO (nao executado por esta migration):
--   UPDATE `motor_postdeploy_verifications` SET `status` = 'pending'
--     WHERE `status` = 'awaiting_human';
--   ALTER TABLE `motor_postdeploy_verifications`
--     MODIFY COLUMN `status` ENUM('pending','running','consistent','incongruent','inconclusive','failed','stale') NOT NULL DEFAULT 'pending';

--> statement-breakpoint

-- (1) Estado terminal 'awaiting_human' (aditivo ao fim do ENUM — padrao 0143).
ALTER TABLE `motor_postdeploy_verifications`
  MODIFY COLUMN `status` ENUM('pending', 'running', 'consistent', 'incongruent', 'inconclusive', 'failed', 'stale', 'awaiting_human') NOT NULL DEFAULT 'pending';

--> statement-breakpoint

-- (2) Backfill: limbo pending + veredito-portador-de-parede vira o terminal
-- nomeado (mesma transicao que o codigo do PostDeployVerifier passa a aplicar
-- nas varreduras; veredicto preservado como evidencia).
UPDATE `motor_postdeploy_verifications` pv
SET pv.`status` = 'awaiting_human',
    pv.`updated_at` = NOW()
WHERE pv.`status` = 'pending'
  AND pv.`retry_count` >= 1
  AND pv.`verdict_json` IS NOT NULL
  AND JSON_VALID(pv.`verdict_json`)
  AND LOWER(TRIM(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(pv.`verdict_json`, '$.signature')), ''))) IN ('context_compaction', 'output_limit', 'run_timeout', 'postdeploy_wall_exhausted');
