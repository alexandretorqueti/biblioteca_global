-- Migration: contador de extensões de parede do pós-deploy (R1 — tarefa
-- hardening verificacao-pos-deploy: "parede física não é morte (esperar sessão
-- ativa e evoluindo)"; subtarefa 2512/2).
--
-- POR QUE
--   Incidente 29/12 (task-p2-1385, batch deploy-9de38e59): ao vencer o
--   orçamento de tempo do monitor pós-deploy, o motor aplicava a parede como
--   MORTE — queimava tentativa (retry_count+1), reenviava em sessão nova ou
--   sentenciava 'postdeploy_session_died' — enquanto a sessão seguia VIVA e
--   TRABALHANDO no Gateway. O requisito R1 do Alexandre (29/12 21:04) inverte
--   a ordem: antes de aplicar qualquer parede de timeout/orçamento, sondar a
--   sessão; viva COM progresso recente ⇒ ESPERAR (renovar deadline, retry_count
--   INTACTO) em vez de matar/queimar tentativa.
--
--   `budget_extends` persiste quantas extensões de deadline essa verificação já
--   sofreu por espera de sessão viva com progresso. É o teto anti-loop: cada
--   extensão consome uma unidade (default do teto: env
--   MOTOR_POSTDEPLOY_WALL_EXTENDS = 3); esgotadas ⇒ bloqueio HONESTO com
--   assinatura nomeada 'postdeploy_wall_exhausted' (família FailureSignature),
--   nunca mais uma sentença silenciosa/falsa de morte de sessão. A linha vive
--   POR BATCH (uk_batch_id) — a unidade da verificação; o contador é resetado
--   apenas quando uma nova verificação do batch nasce (INSERT IGNORE do claim
--   cria linha nova com DEFAULT 0).
--
--   Evidência da extensão (timestamp, progresso observado/fingerprint,
--   contagem) NÃO vive aqui: vai para o evento de auditoria
--   (postdeploy_wall_extended) + operation log, preservando a coluna mínima.
--
-- SEGURANÇA / IDEMPOTÊNCIA
--   (a) ADD COLUMN guardado por information_schema via helper
--       `__bg_ensure_column_0150` (mesmo padrão da 0013/0143, porque MySQL não
--       tem ADD COLUMN IF NOT EXISTS). NOT NULL DEFAULT 0 ⇒ primeira aplicação
--       não toca dados existentes; segunda é no-op garantido.
--   (b) A migration NÃO faz UPDATE/DELETE em nenhuma linha e NÃO toca ENUM nem
--       índices.
--   (c) consumidores da tabela: PostDeployVerifier (SELECT explícito com a
--       coluna nova em findVerification) e os specs postdeploy-*-mysql; colunas
--       novas não vazam para contratos existentes (SELECT nunca usa `*`).
--
-- ROLLBACK DOCUMENTADO (não executado por esta migration):
--   ALTER TABLE `motor_postdeploy_verifications` DROP COLUMN `budget_extends`;

--> statement-breakpoint

-- Contador de extensões de parede (R1): quantas vezes o deadline desta
-- verificação foi renovado por espera de sessão viva com progresso. Teto
-- configurável por env (MOTOR_POSTDEPLOY_WALL_EXTENDS, default 3); esgotado ⇒
-- bloqueio honesto 'postdeploy_wall_exhausted'.
DROP PROCEDURE IF EXISTS `__bg_ensure_column_0150`;

--> statement-breakpoint

CREATE PROCEDURE `__bg_ensure_column_0150`(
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

CALL `__bg_ensure_column_0150`(
  'motor_postdeploy_verifications',
  'budget_extends',
  "int unsigned NOT NULL DEFAULT 0 COMMENT 'Extensoes de deadline por espera de sessao viva com progresso (R1; teto MOTOR_POSTDEPLOY_WALL_EXTENDS; esgotado = postdeploy_wall_exhausted)'"
);

--> statement-breakpoint

DROP PROCEDURE `__bg_ensure_column_0150`;
