-- Migration: estado de adiamentos/frescor da lane pós-deploy (subtarefa 2346,
-- tarefa posdeploy-lane-full-backoff-1 — backoff com teto no adiamento
-- lane-full + resgate de verificação 'running' órfã; related 1323/1339).
--
-- POR QUE
--   Diagnóstico do gerente (23/12/2026, deploy c913c9b8 / tarefa 1341): desde
--   ~15:40 o motor loga DEPLOY_BATCH_SUCCEEDED → skipped → postdeploy_lane_full
--   a cada ~5s em loop de reemissão sem fim. Duas causas de dados, ambas
--   remediadas pelo mecanismo novo (código em PostDeployVerifier — subtarefas
--   seguintes), que precisa destas colunas para persistir seu estado:
--
--   (1) A verificação 567 (batch deploy-bf44e258) está presa em status='running'
--       sem critério de frescor consultável na PRÓPRIA linha: a guarda da lane
--       não tem como distinguir 'running' vivo de 'running' zumbi (sessão de
--       monitor morta, sem heartbeat/lease). `heartbeat_at` dá à linha o
--       marcador de frescor: escrito no claim pending→running e renovado durante
--       a execução; 'running' com heartbeat fora do prazo configurável (ex. 2x
--       o timeoutSeconds da sessão de monitor) é tratado como órfã — re-pendenciada
--       via outbox (caminho do INCONCLUSIVO) ou encerrada como 'stale' terminal
--       com alerta. Nunca claim manual. A leitura de vivacidade da sessão pode
--       ainda reaproveitar `monitor_session_key` (0141) para probe no Console;
--       nenhum backfill é feito aqui — linhas antigas ficam NULL e o código
--       decide o fallback (updated_at/monitor_session_key).
--
--   (2) reemitLaneFull() adia com atraso FIXO e sem contagem: sem teto nem
--       backoff exponencial, cada ciclo (~5s em produção) grava linha nova em
--       motor_operation_log + motor_outbox sem informação nova.
--       `lane_defer_count` persiste quantos adiamentos lane-full o batch já
--       sofreu (determinante do nível de backoff: primeira reemissão ~30s,
--       dobrando até teto ~15min, e do gatilho de exaustão → notificação humana
--       blockReason 'postdeploy_lane_stuck' em vez de reemitir para sempre);
--       `lane_last_defer_at` ancora o intervalo efetivo (cálculo do prazo,
--       sobrevivência a restart) e permite ao log de operação registrar apenas
--       MUDANÇAS de estado visível (primeiro adiamento, mudança de nível,
--       exaustão) — não cada ciclo.
--
--   As colunas vivem na linha POR BATCH (uk_batch_id) — exatamente a unidade do
--   adiamento. O guard pre-claim pode rodar antes de a linha existir (a guarda
--   da lane roda ANTES do claim e a corrida desfaz o pending via
--   undoPendingClaim); o mecanismo upserta a linha de rastreio quando precisar
--   contar — schema não impede nenhum dos dois desfechos.
--
--   'stale' no ENUM de status: a especificação da tarefa prevê, além do re-pendenciar
--   via outbox, o encerramento terminal da verificação-zumbi como 'stale' com
--   alerta (transição feita por código, nunca por UPDATE manual nesta migration).
--   Valor adicionado ao FIM do ENUM é puramente aditivo: valores e dados
--   existentes preservados; nenhuma linha pode nascer 'stale' antes do código
--   que escreve este estado (default continua 'pending'). Re-execução do MODIFY
--   com o mesmo ENUM é no-op (padrão da 0138).
--
-- SEGURANÇA / IDEMPOTÊNCIA
--   (a) ADD COLUMN das três colunas: guardado por information_schema via
--       helper `__bg_ensure_column_0143` (mesmo padrão da 0013/0139, porque
--       MySQL não tem ADD COLUMN IF NOT EXISTS). Todas NULL-áveis ou com
--       DEFAULT 0 ⇒ primeira aplicação não toca dados existentes e a segunda
--       é no-op garantido (nem erro nem efeito colateral). A migration NÃO
--       faz UPDATE/DELETE em nenhuma linha: o reparo do dado atual (567,
--       559/563 se ainda contarem) acontece pelo mecanismo novo em código.
--   (b) MODIFY ENUM do status: re-execução é no-op estrutural.
--   (c) Nenhum índice novo: as varreduras (guarda da lane, bootScan de órfãs)
--       já usam `idx_status` sobre tabela pequena (uma linha por batch); o
--       filtro de frescor é residual. Índices serão reconsiderados só se o
--       volume justificar (decisão de código, não de schema).
--   (d) consumidores da tabela: PostDeployVerifier, API 'verificacoes-pos-deploy'
--       (SELECT com colunas explícitas — nunca `*`) e os specs
--       postdeploy-*-mysql; colunas novas não vazam para contratos existentes.
--
-- ROLLBACK DOCUMENTADO (não executado por esta migration):
--   ALTER TABLE `motor_postdeploy_verifications`
--     DROP COLUMN `heartbeat_at`, DROP COLUMN `lane_defer_count`, DROP COLUMN `lane_last_defer_at`;
--   UPDATE `motor_postdeploy_verifications` SET `status` = 'failed' WHERE `status` = 'stale';
--   ALTER TABLE `motor_postdeploy_verifications`
--     MODIFY COLUMN `status` ENUM('pending','running','consistent','incongruent','inconclusive','failed') NOT NULL DEFAULT 'pending';

--> statement-breakpoint

-- (1) Estado terminal 'stale' para verificação-zumbi com alerta (aditivo ao fim do ENUM).
ALTER TABLE `motor_postdeploy_verifications`
  MODIFY COLUMN `status` ENUM('pending', 'running', 'consistent', 'incongruent', 'inconclusive', 'failed', 'stale') NOT NULL DEFAULT 'pending';

--> statement-breakpoint

-- (2)-(4) Colunas de frescor/adiamento (guards aditivos, padrão __bg_ensure_column da 0013).
DROP PROCEDURE IF EXISTS `__bg_ensure_column_0143`;

--> statement-breakpoint

CREATE PROCEDURE `__bg_ensure_column_0143`(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition VARCHAR(255)
)
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = DATABASE()
      AND table_name = p_table
      AND column_name = p_column
  ) THEN
    SET @bg_column_sql = CONCAT(
      'ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition
    );
    PREPARE bg_column_stmt FROM @bg_column_sql;
    EXECUTE bg_column_stmt;
    DEALLOCATE PREPARE bg_column_stmt;
  END IF;
END;

--> statement-breakpoint

-- Frescor da execução 'running': NOW() no claim pending→running, renovado pelo
-- heartbeat do código; guarda da lane/bootScan tratam como órfã a 'running' com
-- heartbeat_at vencido além do prazo configurável. NULL = linha pré-mecanismo.
CALL `__bg_ensure_column_0143`(
  'motor_postdeploy_verifications',
  'heartbeat_at',
  "datetime NULL COMMENT 'Frescor da execucao running (resgate de orphan/leitura da lane); NULL = pre-mecanismo'"
);

--> statement-breakpoint

-- Contador de adiamentos lane-full do batch (base do backoff exponencial com teto).
CALL `__bg_ensure_column_0143`(
  'motor_postdeploy_verifications',
  'lane_defer_count',
  "int unsigned NOT NULL DEFAULT 0 COMMENT 'Adiamentos lane-full do batch (backoff exponencial; exaustao = notificacao humana)'"
);

--> statement-breakpoint

-- Âncora temporal do último adiamento (cálculo do intervalo, dedupe do log).
CALL `__bg_ensure_column_0143`(
  'motor_postdeploy_verifications',
  'lane_last_defer_at',
  "datetime NULL COMMENT 'Quando o ultimo adiamento lane-full foi registrado (niveis de backoff/log por mudanca de estado)'"
);

--> statement-breakpoint

DROP PROCEDURE `__bg_ensure_column_0143`;
