-- D8/T12 — Ensinar a seção opcional PONTOS_DE_INCERTEZA no prompt DEV administrável.
-- Padrão 0077 (NUNCA editar versão em place — não replicar o UPDATE in-place de 0097):
-- insere NOVA linha em prompts_versoes (versao = COALESCE(MAX,0)+1) cujo texto é o
-- CONCAT do texto da versão ativa atual (preservando os marcadores **...** existentes)
-- com o bloco canônico compartilhado de motor-v3/src/shared/devUncertaintyInstruction.ts
-- (teste dev-briefing-pontos-incerteza.test.ts trava a igualdade dos textos).
-- Nota: sem "SET NAMES" — drizzle-kit executa migrations via prepared statements, que
-- não aceitam SET NAMES (exit 1 silencioso). A conexão já é utf8mb4 pela config do
-- drizzle; acentos literais (precedente 922c49ea).
-- Idempotência: NOT EXISTS por motivo — reexecutar é no-op.

INSERT INTO `prompts_versoes`
  (`prompt_id`, `versao`, `texto`, `contrato_versao_id`, `motivo`, `autor`, `validacao`)
SELECT
  p.id,
  COALESCE(MAX(v.versao), 0) + 1,
  CONCAT(av.texto, '\n\n', 'Seção opcional PONTOS_DE_INCERTEZA (D8): se restou alguma incerteza sobre a sua entrega, declare-a na resposta final, imediatamente antes da última linha (a linha que contém ::DONE::). Formato aceito pelo motor: a palavra PONTOS_DE_INCERTEZA no início de uma linha, sozinha (com ou sem dois-pontos no final), seguida de um item por linha começando com hífen ou asterisco seguido de espaço ("- " ou "* "); alternativa inline: PONTOS_DE_INCERTEZA: item A; item B; item C (itens separados por ponto e vírgula na própria linha do cabeçalho). A seção termina na primeira linha vazia, em outro cabeçalho de seção ou na linha dos marcadores. Regra de ouro: a seção NUNCA é gate — declará-la não aprova nem bloqueia nada e não altera o veredito da revisão; é apenas insumo de auditoria e calibração. Se não há incerteza, não escreva a seção.'),
  NULL,
  'D8/T12: ensinar seção opcional PONTOS_DE_INCERTEZA no protocolo ::DONE:: do DEV (nunca gate)',
  'sistema',
  JSON_OBJECT('ok', true)
FROM `prompts_agentes` p
JOIN `prompts_versoes` av ON av.id = p.versao_ativa_id
LEFT JOIN `prompts_versoes` v ON v.prompt_id = p.id
WHERE p.chave = 'dev.primeira_rodada_tarefa'
  AND NOT EXISTS (
    SELECT 1
    FROM `prompts_versoes` existing
    WHERE existing.prompt_id = p.id
      AND existing.motivo = 'D8/T12: ensinar seção opcional PONTOS_DE_INCERTEZA no protocolo ::DONE:: do DEV (nunca gate)'
  )
GROUP BY p.id, av.texto;
--> statement-breakpoint

-- Aponta a versão ativa do prompt para a NOVA linha inserida acima (JOIN pela
-- versão identificada pelo motivo; nunca toca texto de versões antigas).
UPDATE `prompts_agentes` p
JOIN (
  SELECT v.prompt_id, MAX(v.id) AS version_id
  FROM `prompts_versoes` v
  JOIN `prompts_agentes` prompt ON prompt.id = v.prompt_id
  WHERE prompt.chave = 'dev.primeira_rodada_tarefa'
    AND v.motivo = 'D8/T12: ensinar seção opcional PONTOS_DE_INCERTEZA no protocolo ::DONE:: do DEV (nunca gate)'
  GROUP BY v.prompt_id
) latest ON latest.prompt_id = p.id
JOIN `prompts_versoes` v ON v.id = latest.version_id
SET p.versao_ativa_id = v.id,
    p.conteudo = v.texto,
    p.status = 'active'
WHERE p.chave = 'dev.primeira_rodada_tarefa';
