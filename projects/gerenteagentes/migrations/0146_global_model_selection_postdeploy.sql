-- Migration: CLASSIFICAÇÃO POSTDEPLOY na configuração GLOBAL de modelos.

-- POR QUE

--   A classificação 'POSTDEPLOY' (cadeia opcional da auditoria pós-deploy — PostDeployVerifier) existe apenas em `project_model_selection` desde a migration 0139 e nas telas de seleção por projeto. Na tela CONFIGURAÇÕES > MODELOS (configuração global) só há DEV/ANALYST/MONITOR: o Alexandre confirmou que a cadeia Pós-deploy também deve ser configurável globalmente e propagada para todos os projetos ativos junto com as demais filas (DELETE/INSERT por projeto), como já acontece nos outros tipos. Hoje a análise pós-deploy ignora os limites/filas configurados em configurações-providers porque não há fila POSTDEPLOY global para propagar.

-- O QUE MUDA (puramente aditivo ao fim do ENUM; idempotente)

--   `global_model_selection.tipo` passa de enum('DEV','ANALYST','MONITOR') para enum('DEV','ANALYST','MONITOR','POSTDEPLOY'). ALTER TABLE ... MODIFY COLUMN com valor já presente no ENUM é re-execução no-op (MySQL preserva dados existentes; nenhum INSERT é feito). Nenhuma linha é apagada ou convertida.
--> statement-breakpoint

ALTER TABLE `global_model_selection`
  MODIFY COLUMN `tipo` enum('DEV', 'ANALYST', 'MONITOR', 'POSTDEPLOY') NOT NULL;
--> statement-breakpoint

-- ROLLBACK documentado:
-- ALTER TABLE `global_model_selection` MODIFY COLUMN `tipo` enum('DEV', 'ANALYST', 'MONITOR') NOT NULL;
