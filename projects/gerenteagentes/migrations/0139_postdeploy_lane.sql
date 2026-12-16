-- Lane própria do MONITOR PÓS-DEPLOY (auditoria read-only do PostDeployVerifier)
-- — tarefa "Monitor pos-deploy: fila propria, fora dos limites de modelo e
-- nunca trava deploy" (decisão Alexandre 2026-12-15 21:08/21:13), subtarefa
-- 2202 (fundação: migration + schema + contrato shared).
--
-- POR QUE
--   Hoje o monitor escritor (triagem/correção de bloqueios) e o verificador
--   pós-deploy (auditoria, até ~15 min por batch) leem a MESMA cadeia
--   tipo='MONITOR' de project_model_selection. O Alexandre quer configurar um
--   modelo LOCAL PESADO exclusivo para a auditoria (ex.: vllm-4090,
--   llama-cpu-125b — providers hoje fora das cadeias DEV/ANALYST/MONITOR), sem
--   que a auditoria dispute hardware com o pipeline nem conte nos limites de
--   modelo. Para isso o ENUM de project_model_selection precisa aceitar o
--   quarto tipo 'POSTDEPLOY'; a cadeia POSTDEPLOY fica 100% opcional (nenhuma
--   linha é exigida em projetos existentes) e o verifier mantém fallback
--   retrocompatível para MONITOR quando não houver linha POSTDEPLOY (regra da
--   subtarefa seguinte — aqui só o chão de dados).
--
--   E o timeout da auditoria passa a configurável POR PROJETO
--   (projeto_motor_config.postdeploy_timeout_ms, NULL = default do Motor
--   MOTOR_POSTDEPLOY_TIMEOUT_MS, hoje 900s), espelhando o padrão
--   default_hard_timeout_ms da mesma tabela.
--
--   global_model_selection PERMANECE com exatamente 3 tipos
--   ('DEV','ANALYST','MONITOR'): a configuração global não conhece
--   POSTDEPLOY; a propagação (saveGlobalModelSelection, DELETE/INSERT dos 3
--   tipos) não toca linhas POSTDEPLOY e o ENUM global não muda.
--
-- SEGURANÇA / IDEMPOTÊNCIA
--   (a) ALTER ... MODIFY ENUM em project_model_selection: puramente aditivo
--       (adiciona um valor ao fim; valores existentes e dados preservados —
--       nenhuma linha nova é exigida). Re-execução é no-op estrutural (mesmo
--       ENUM já aplicado ⇒ MySQL aceita e nada muda).
--   (b) ADD COLUMN postdeploy_timeout_ms: guardado por information_schema
--       (padrão __bg_ensure_column da 0013) porque MySQL não tem
--       ADD COLUMN IF NOT EXISTS. Coluna NULL-ável: re-execução no-op e
--       retrocompatibilidade garantidas (NULL = default do Motor).
--
-- ROLLBACK DOCUMENTADO (não executado por esta migration):
--   ALTER TABLE `projeto_motor_config` DROP COLUMN `postdeploy_timeout_ms`;
--   ALTER TABLE `project_model_selection`
--     MODIFY COLUMN `tipo` ENUM('DEV','ANALYST','MONITOR') NOT NULL;
--   -- ATENÇÃO: o rollback do ENUM só é possível APÓS remover/deduzir as
--   -- linhas POSTDEPLOY existentes (MySQL recusa enum shrink com dados).

--> statement-breakpoint

-- (a) ENUM de project_model_selection ganha 'POSTDEPLOY' (aditivo ao fim).
ALTER TABLE `project_model_selection`
  MODIFY COLUMN `tipo` ENUM('DEV', 'ANALYST', 'MONITOR', 'POSTDEPLOY') NOT NULL;

--> statement-breakpoint

-- (b) Timeout por projeto da auditoria pós-deploy (NULL = default do Motor).
--     Idempotente via informação de schema (mesmo helper da 0013).
DROP PROCEDURE IF EXISTS `__bg_ensure_column_0139`;

--> statement-breakpoint

CREATE PROCEDURE `__bg_ensure_column_0139`(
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

CALL `__bg_ensure_column_0139`(
  'projeto_motor_config',
  'postdeploy_timeout_ms',
  "bigint NULL"
);

--> statement-breakpoint

DROP PROCEDURE `__bg_ensure_column_0139`;
