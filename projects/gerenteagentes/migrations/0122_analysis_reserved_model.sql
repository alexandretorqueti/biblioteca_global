-- Par reservado de análise (provider+modelo) — tarefa task-p2-1239, subtarefa 1.
-- Contexto: o gate de capacidade de análise reserva um slot por provider
-- (selectProviderChainPair) mas só gravava f.provider em task_runtime_facts;
-- o modelo reservado não tinha onde persistir, e o runner de análise resolveu
-- o modelo de forma independente da cadeia → todas as sessões concorrentes
-- caíram no mesmo endpoint (incidente 08/12 ~11:40, tarefas 1234-1237).
-- Esta migration adiciona `reserved_model` varchar(200) NULL gravado na MESMA
-- transação da reserva, junto de f.provider, para que o modelChainResolver da
-- análise comece do par reservado (espelhando orderChainFromReserved do DEV).
--
-- Idempotente de propósito: MySQL 8 NÃO aceita ADD COLUMN IF NOT EXISTS
-- (sintaxe MariaDB, errno 1064); o padrão do projeto é checar information_schema
-- e executar o DDL via prepared statement (mesmo padrão de 0063 e das internas
-- motor-v3/drizzle/migrations/0010/0012). Reexecução é no-op.
SET @analysis_reserved_model_col_exists = (
  SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'task_runtime_facts'
     AND column_name = 'reserved_model'
);
--> statement-breakpoint
SET @analysis_reserved_model_ddl = IF(
  @analysis_reserved_model_col_exists = 0,
  'ALTER TABLE task_runtime_facts ADD COLUMN reserved_model varchar(200) NULL AFTER provider',
  'DO 0'
);
--> statement-breakpoint
PREPARE analysis_reserved_model_stmt FROM @analysis_reserved_model_ddl;
--> statement-breakpoint
EXECUTE analysis_reserved_model_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE analysis_reserved_model_stmt;

-- Rollback (down):
--   ALTER TABLE `task_runtime_facts` DROP COLUMN `reserved_model`;
-- (padrão de cabeçalho 0111/0112; aditivo — nenhuma coluna existente é alterada
-- e nenhuma outra tabela é tocada. Sem índice dedicado: reserved_model é
-- consultado por tarefa_id (PK), não por filtro de contagem.)
