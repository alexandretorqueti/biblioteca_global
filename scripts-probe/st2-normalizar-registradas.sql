-- ST2 tarefa catalogo-config-flags-revisao-1: normalizacao JSON das chaves REGISTRADAS no catalogo.
-- Regra do escopo: linhas cujo JSON_TYPE nao seja TRUE/FALSE recebem CAST('true' AS JSON) se o valor for '1'/habilitado, ou CAST('false' AS JSON) se for '0'. A semantica do resolver (parseFlag aceita 1/true/on/yes/sim; parseIntegrationQueueFlag boolean/number!=0/string true|1) fica preservada em ambos os sentidos. Defaults e linhas inexistentes NAO sao criados nem alterados. Chaves fora da lista abaixo ficam intocadas.


UPDATE motor_configuracoes SET valor = CASE WHEN CAST(valor AS CHAR) IN ('1','"on"','"ON"') THEN CAST('true' AS JSON) ELSE CAST('false' AS JSON) END WHERE chave = 'MOTOR_REVIEW_ENABLED' AND JSON_TYPE(valor) NOT IN ('BOOLEAN');
UPDATE motor_configuracoes SET valor = CASE WHEN CAST(valor AS CHAR) IN ('1','"on"','"ON"') THEN CAST('true' AS JSON) ELSE CAST('false' AS JSON) END WHERE chave = 'MOTOR_REVIEW_OUTCOMES_ENABLED' AND JSON_TYPE(valor) NOT IN ('BOOLEAN');
UPDATE motor_configuracoes SET valor = CASE WHEN CAST(valor AS CHAR) IN ('1','"on"','"ON"') THEN CAST('true' AS JSON) ELSE CAST('false' AS JSON) END WHERE chave = 'MOTOR_REVIEW_SECOND_OPINION_ENABLED' AND JSON_TYPE(valor) NOT IN ('BOOLEAN');
UPDATE motor_configuracoes SET valor = CASE WHEN CAST(valor AS CHAR) IN ('1','"on"','"ON"') THEN CAST('true' AS JSON) ELSE CAST('false' AS JSON) END WHERE chave = 'MOTOR_REVIEW_REJECTION_ENABLED' AND JSON_TYPE(valor) NOT IN ('BOOLEAN');

-- ST2 (decisao de catalogo): chaves fora do prefixo com consumidor real provado por grep.
UPDATE motor_configuracoes SET valor = CASE WHEN CAST(valor AS CHAR) IN ('1','"on"','"ON"') THEN CAST('true' AS JSON) ELSE CAST('false' AS JSON) END WHERE chave = 'governed_failure_analysis_invalid_reply' AND JSON_TYPE(valor) NOT IN ('BOOLEAN');
UPDATE motor_configuracoes SET valor = CASE WHEN CAST(valor AS CHAR) IN ('1','"on"','"ON"') THEN CAST('true' AS JSON) ELSE CAST('false' AS JSON) END WHERE chave = 'governed_failure_analysis_model_fallback' AND JSON_TYPE(valor) NOT IN ('BOOLEAN');
UPDATE motor_configuracoes SET valor = CASE WHEN CAST(valor AS CHAR) IN ('1','"on"','"ON"') THEN CAST('true' AS JSON) ELSE CAST('false' AS JSON) END WHERE chave = 'governed_failure_analysis_terminal' AND JSON_TYPE(valor) NOT IN ('BOOLEAN');

