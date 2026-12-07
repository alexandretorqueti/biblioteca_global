/**
 * helpdesk-intencao-alteracao.ts — Detector conservador de solicitação de
 * alteração (subtarefa 2 — task helpdesk-contrato-garantias).
 *
 * Responde, apenas com a ÚLTIMA PERGUNTA do usuário e sem LLM, se a interação
 * tem cara de solicitação de alteração no sistema (adicionar, corrigir, criar,
 * remover, relatar defeito...). É a base do caso `contrato_ausente_intencao_alteracao`
 * da métrica de conformidade do contrato `criar_tarefa` (evento
 * `helpdesk.conformidade_contrato`) e o gatilho do retry corretivo / fallback
 * sem perda das subtarefas seguintes.
 *
 * Conservadora por construção:
 *  - só classifica como solicitação quando há verbo de ação em forma de pedido
 *    (imperativo/subjuntivo: "adicione", "corrija", "mude", ...) ou locução
 *    explícita de vontade ("quero que", "preciso que", ...) ou de defeito
 *    ("não está funcionando", "não funciona", "deu erro");
 *  - infinitivos soltos ("criar", "adicionar") NÃO contam: descrevem, não
 *    pedem — "criar backups é automático?" continua sendo consulta;
 *  - quadro interrogativo de consulta PURA na ABERTURA da frase ("como faço
 *    para consultar", "o que é", "onde vejo") contrapõe o detector, ainda que
 *    haja verbo de ação adiante (a dúvida recai a favor da consulta);
 *  - texto vazio ou fora desses conjuntos → `false` (nenhuma inferência extra).
 */

/**
 * Normalização defensiva do texto antes das regex: minúsculas, sem acentos
 * (NFD + remoção dos combining marks) e espaços colapsados — tolera variações
 * de digitação como "NAO ESTA FUNCIONANDO" / "não está funcionando".
 */
function normalizarTexto(texto: string): string {
  if (typeof texto !== "string") return ""
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Verbos de ação em forma de pedido/implementação e locuções explícitas de
 * vontade ou defeito — a lista canônica do detector. Fronteira de palavra
 * (`\b`) evita raízes acopladas ("recrie" não dispara "crie").
 */
const REGEX_ACAO = new RegExp(
  [
    // pedidos diretos (imperativo / subjuntivo)
    "\\b(?:adicione|acrescente|inclua|insira|cadastre|registre|crie|implemente|desenvolva|configure|corrija|conserte|retifique|ajuste|altere|mude|modifique|renomeie|substitua|troque|atualize|remova|exclua|apague|retire|mova|coloque|refatore|reorganize|ative|desative|habilite|desabilite)\\b",
    // vontade/urgência explícitas ("quero que o sistema...", "preciso que...")
    "\\b(?:quero|preciso|gostaria|precisamos)\\s+que\\b",
    "\\bquero\\s+(?:adicionar|incluir|criar|remover|excluir|alterar|mudar|corrigir|atualizar|cadastrear|implementar)\\b",
    // defeito relatado (bug report é solicitação de alteração)
    "\\bnao\\s+esta\\s+funcionando\\b",
    "\\bnao\\s+funciona(?:m)?\\b",
    "\\b(?:esta|ta)\\s+com\\s+erro\\b",
    "\\b(?:deu|apareceu)\\s+erro\\b",
  ].join("|"),
  "u",
)

/**
 * Quadros de consulta PURA ancorados na abertura da frase. Só contrapõem o
 * detector quando a pergunta COMEÇA com eles — um pedido explícito iniciado
 * por verbo de ação ("adicione ... para consultar X") segue classificação
 * normal.
 */
const REGEX_CONSULTA = new RegExp(
  [
    "^como\\s+(?:faco|posso|devo|consigo|funciona|acesso)\\b",
    "^o\\s+que\\s+(?:e\\b|sao\\b|significa\\b|acontece\\b|ocorre\\b)",
    "^onde\\s+(?:vejo|encontro|fica|esta|estao)\\b",
    "^(?:qual|quais)\\s+(?:e|sao)\\b",
    "^qual\\s+(?:a|o)\\s+(?:diferenca|finalidade|utilidade)\\b",
    "^por\\s+que\\b",
    "^pq\\b",
    "^(?:para|pra)\\s+que\\s+serve\\b",
    "^(?:me\\s+)?(?:explique|diga|informe)\\b",
  ].join("|"),
  "u",
)

/**
 * Detecta se a pergunta do usuário é uma solicitação de alteração.
 * @param pergunta texto da última pergunta do usuário (bruta, acentos e
 * capitalização tolerados).
 * @returns true somente com verbo de ação/locução explícita e SEM quadro de
 * consulta pura na abertura; qualquer outro caso é `false`.
 */
export function ehSolicitacaoAlteracao(pergunta: string): boolean {
  const texto = normalizarTexto(pergunta)
  if (!texto) return false
  if (REGEX_CONSULTA.test(texto)) return false
  return REGEX_ACAO.test(texto)
}
