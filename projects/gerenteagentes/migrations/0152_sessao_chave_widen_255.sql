-- Migration: 0152_sessao_chave_widen_255 (bloqueio 5452 / subtarefa 2531, task
-- syncfix-9, 2026-12-30).
--
-- POR QUE
--   O Console armazena a chave da sessão como `agent:<agentId>:<key>` — ou seja,
--   o valor que chega em `tarefa_contextos_execucao.sessao_chave` é SEMPRE maior
--   que o enviado pelo motor (23 chars a mais com `programador-senior`). Com
--   taskId slug de 64 chars + executionId de ~69, a key baseline_fix de 176 chars
--   (que passava intacta pelo teto de 200 do gerador) virou 201 no INSERT e a
--   coluna VARCHAR(200) derrubou a criação da sessão com `Data too long` — o
--   baseline_preflight queimou as 2 tentativas e bloqueou a tarefa.
--
-- O QUE ESTA MIGRATION FAZ
--   Alarga `sessao_chave` de VARCHAR(200) para VARCHAR(255) em
--   `tarefa_contextos_execucao` e `tarefa_chat_entregas`. WIDening puro: nenhum
--   dado existente é alterado ou truncado; os índices por coluna
--   (`tarefa_contextos_execucao_sessao_idx`, `tarefa_chat_entregas_sessao_estado_idx`)
--   continuam válidos (255*4 + 1 byte de ENUM < 3072 bytes do limite InnoDB
--   DYNAMIC). É DEFESA EM PROFUNDIDADE: a fonte primária da correção é o teto
--   correto no gerador de keys (`storedSessionKeyMaxChars()` em
--   motor-v3/src/primitives/session.ts), que passa a descontar o prefixo do
--   Console. O widen apenas evita que caminhos irmãos ainda não capsados
--   (keys de análise/revisão, resgates e linhas escritas por versões antigas)
--   voltem a derrubar um INSERT por tamanho.
--
-- SEGURANÇA / IDEMPOTENCIA
--   Re-execução do MODIFY com o mesmo tipo é no-op estrutural (padrão 0138/0143).
--   Nenhuma outra tabela ou coluna é tocada; nenhum índice novo.
--
-- ROLLBACK DOCUMENTADO (não executado por esta migration):
--   UPDATE `tarefa_contextos_execucao` SET `sessao_chave` = LEFT(`sessao_chave`, 200)
--     WHERE CHAR_LENGTH(`sessao_chave`) > 200;
--   UPDATE `tarefa_chat_entregas` SET `sessao_chave` = LEFT(`sessao_chave`, 200)
--     WHERE CHAR_LENGTH(`sessao_chave`) > 200;
--   ALTER TABLE `tarefa_contextos_execucao`
--     MODIFY COLUMN `sessao_chave` VARCHAR(200) NOT NULL;
--   ALTER TABLE `tarefa_chat_entregas`
--     MODIFY COLUMN `sessao_chave` VARCHAR(200) NULL;

--> statement-breakpoint

ALTER TABLE `tarefa_contextos_execucao`
  MODIFY COLUMN `sessao_chave` VARCHAR(255) NOT NULL;

--> statement-breakpoint

ALTER TABLE `tarefa_chat_entregas`
  MODIFY COLUMN `sessao_chave` VARCHAR(255) NULL;
