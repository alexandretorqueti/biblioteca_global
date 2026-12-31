-- Migration: CONTRATO DE SAÍDA da revisão de plano do analista (chave
-- `analista.revisao_plano`) — funcionalidade 9 (revisao-de-plano-analista),
-- tarefa task-p2-1389, subtarefa 2470.
--
-- POR QUE
--
--   A etapa de revisão do plano (revisor que devolve o plano COMPLETO revisado
--   antes de o motor materializar as subtarefas) precisa de um contrato de
--   saída publicado e versionado no banco, exatamente como os demais prompts:
--   `prompts_contratos` + `prompts_contratos_versoes` (schema_json,
--   exemplo_json, instrucoes). A fonte única do contrato é
--   `src/prompts/output-contract-catalog.ts` (OUTPUT_CONTRACT_CATALOG); este
--   arquivo espelha o conteúdo dessa entrada na primeira chamada e é
--   idempotente (INSERT IGNORE na chave + NOT EXISTS na versão 1 + UPDATE da
--   versão ativa), no padrão das migrations 0021/0025.
--
-- O QUE MUDA (puramente aditivo)
--
--   - Nova chave `analista.revisao_plano` em `prompts_contratos` (status
--     final `active` após vincular a versão 1).
--   - Versão 1 em `prompts_contratos_versoes` com o schema JSON (1..20
--     subtarefas, seq estritamente crescente, depends_on retroativo,
--     completion_kind obrigatório, justificativa opcional, resumo_alteracoes)
--     e o exemplo canônico que passa na validação.
--   - `prompts_contratos.versao_ativa_id` apontando para a versão 1.
--
-- NÃO MEXE em `analista.plano_ou_perguntas` nem em qualquer prompt existente;
-- o seed do prompt (`prompts_agentes`/`prompts_versoes`) fica com a subtarefa
-- do PlanReviewPromptResolver. Restrições de ordem/dependência/ciclo que o
-- subconjunto de JSON Schema do motor não expressa são cobradas pela função
-- pura `validatePlanReviewResponse` (motor-v3/src/review/planReviewResponse.ts).

INSERT IGNORE INTO `prompts_contratos` (`chave`,`titulo`,`descricao`,`status`) VALUES
('analista.revisao_plano','Plano revisado pelo revisor de plano','Resposta do revisor da etapa de revisão do plano (funcionalidade 9 — revisao-de-plano-analista): o plano COMPLETO do analista devolvido idêntico ou revisado (mais/menos subtarefas). Só após esta resposta o motor materializa as subtarefas.','draft');
--> statement-breakpoint
INSERT INTO `prompts_contratos_versoes` (`contrato_id`,`versao`,`schema_json`,`exemplo_json`,`instrucoes`,`motivo`,`autor`)
SELECT c.id,1,'{"type":"object","additionalProperties":false,"required":["subtarefas","requirements","coverage","estrategia","resumo_alteracoes"],"properties":{"subtarefas":{"type":"array","minItems":1,"maxItems":20,"items":{"type":"object","additionalProperties":false,"required":["seq","titulo","scope","acceptance_criteria","deliverables","requirements_covered","depends_on","completion_kind"],"properties":{"seq":{"type":"integer","minimum":1},"titulo":{"type":"string","minLength":1},"scope":{"type":"string","minLength":1},"acceptance_criteria":{"type":"array","minItems":1,"items":{"type":"string"}},"deliverables":{"type":"array","minItems":1,"items":{"type":"string","minLength":1}},"requirements_covered":{"type":"array","minItems":1,"items":{"type":"string","minLength":1}},"depends_on":{"type":"array","items":{"type":"integer","minimum":1}},"completion_kind":{"enum":["code_change","analysis","no_code_change","external_operation"]},"justificativa":{"type":"string","description":"Obrigatório apenas em subtarefas alteradas/criadas/divididas pelo revisor; curto e objetivo"}}}},"requirements":{"type":"array","minItems":1,"items":{"type":"object","additionalProperties":false,"required":["id","description"],"properties":{"id":{"type":"string","pattern":"^REQ-[A-Z0-9_-]+$"},"description":{"type":"string","minLength":1}}}},"coverage":{"type":"array","minItems":1,"items":{"type":"object","additionalProperties":false,"required":["requirement","covered_by"],"properties":{"requirement":{"type":"string"},"covered_by":{"type":"array","minItems":1,"items":{"type":"integer","minimum":1}}}}},"estrategia":{"type":"object","additionalProperties":false,"required":["invariantes","artefatos_compartilhados","ordem_de_execucao"],"properties":{"invariantes":{"type":"array","items":{"type":"string"}},"artefatos_compartilhados":{"type":"array","items":{"type":"string"}},"ordem_de_execucao":{"type":"array","items":{"type":"integer","minimum":1}}}},"resumo_alteracoes":{"type":"string","description":"Sempre presente: ''nenhuma'' quando o plano foi devolvido sem alterações"}}}','{"subtarefas":[{"seq":1,"titulo":"Criar migration do contrato de revisão","scope":"Adicionar migration idempotente registrando o contrato analista.revisao_plano em prompts_contratos/prompts_contratos_versoes.","acceptance_criteria":["Migration aplicada sem erro","Reexecução do seed não duplica versão"],"deliverables":["migration 0149"],"requirements_covered":["REQ-F-001"],"depends_on":[],"completion_kind":"code_change"},{"seq":2,"titulo":"Validar revisão ponta a ponta","scope":"Executar a sessão de revisão com plano de exemplo e conferir o JSON devolvido contra o contrato.","acceptance_criteria":["Plano devolvido valida no contrato","Plano correto é devolvido sem alterações"],"deliverables":["teste de contrato"],"requirements_covered":["REQ-F-001"],"depends_on":[1],"completion_kind":"analysis","justificativa":"Dividida do item anterior para isolar a validação do contrato."}],"requirements":[{"id":"REQ-F-001","description":"Contrato de saída da revisão de plano publicado e validado"}],"coverage":[{"requirement":"REQ-F-001","covered_by":[1,2]}],"estrategia":{"invariantes":["Contrato analista.plano_ou_perguntas permanece inalterado"],"artefatos_compartilhados":["output-contract-catalog.ts"],"ordem_de_execucao":[1,2]},"resumo_alteracoes":"Plano devolvido sem alterações: o revisor confirmou o plano do analista."}','Responda somente com JSON, sem comentários nem texto ao redor, no contrato do revisor de plano: {"subtarefas":[{"seq":1,"titulo":"...","scope":"...","acceptance_criteria":["..."],"deliverables":["..."],"requirements_covered":["REQ-..."],"depends_on":[],"completion_kind":"code_change|analysis|no_code_change|external_operation","justificativa":"somente em item alterado"}],"requirements":[{"id":"REQ-...","description":"..."}],"coverage":[{"requirement":"REQ-...","covered_by":[1]}],"estrategia":{"invariantes":["..."],"artefatos_compartilhados":["..."],"ordem_de_execucao":[1]},"resumo_alteracoes":"..."}. Devolva o plano COMPLETO revisado no MESMO schema recebido: se o plano estiver correto, devolva-o EXATAMENTE igual (resposta válida e esperada) e use "nenhuma" em resumo_alteracoes. Regras: entre 1 e 20 subtarefas (no máximo 20, no mínimo 1); seq inteiros a partir de 1, estritamente crescentes e sem buracos; depends_on só aponta para seq anteriores (sem ciclo); completion_kind obrigatório em toda subtarefa, um de code_change, analysis, no_code_change, external_operation; justificativa curta apenas nas subtarefas alteradas; resumo_alteracoes sempre presente. NÃO crie subtarefa que não decorra do pedido original.','Contrato da revisão de plano do analista (funcionalidade 9 — revisao-de-plano-analista)','sistema'
FROM `prompts_contratos` c
WHERE c.chave='analista.revisao_plano'
  AND NOT EXISTS (SELECT 1 FROM `prompts_contratos_versoes` v WHERE v.contrato_id=c.id AND v.versao=1);
--> statement-breakpoint
UPDATE `prompts_contratos` c
JOIN (
  SELECT v.contrato_id, MAX(v.id) AS version_id
  FROM `prompts_contratos_versoes` v
  JOIN `prompts_contratos` pc ON pc.id=v.contrato_id
  WHERE pc.chave='analista.revisao_plano'
  GROUP BY v.contrato_id
) latest ON latest.contrato_id=c.id
SET c.versao_ativa_id=latest.version_id, c.status='active'
WHERE c.chave='analista.revisao_plano' AND c.versao_ativa_id IS NULL;
