/**
 * Prompt builder da revisão do analista (T6 · subtarefa 1, task-p2-1211) —
 * `docs/REVISAO-ANALISTA-SUBTAREFAS.md` §3, §4 (V5/V6) e §5.
 *
 * Contrato: módulo PURO — zero I/O, zero relógio, zero aleatoriedade e zero
 * imports (mesma técnica dos módulos V2/V3/V4: tipagem estrutural local para
 * interoperar com `citationCheck.ts` e com o contexto de `resolveReviewRound.ts`
 * (T5) sem acoplamento de importação).
 *
 * `buildReviewPrompt(input)` — prompt da 1ª opinião: régua semântica de
 * confiança V5 (faixas 90–100 / 70–89 / 40–69 / <40 com os descritores canônicos
 * do desenho §4 V5), contrato de saída com os marcadores exatamente como o parser
 * V1 (`verdictParser.ts`) os lê, critérios de aceite da subtarefa e — somente
 * quando fornecidos — os PONTOS_DE_INCERTEZA do DEV (D8; o parse do protocolo
 * `::DONE::` pertence a T12 — o caller entrega strings já extraídas). A incerteza
 * declarada NUNCA é gate: o prompt instrui revisar sem bloquear por ela.
 *
 * `buildSecondOpinionPrompt(ctx)` — prompt da 2ª opinião (V6): material original
 * + veredito/confiança/ressalvas da 1ª opinião + citações fantasmas nominais (V2)
 * + PONTOS_DE_INCERTEZA, mantendo a régua V5 e o contrato. A entrada
 * `ReviewSecondOpinionPromptContext` é tipada estruturalmente para aceitar o
 * contexto exportado por `resolveReviewRound.ts` (T5) por compatibilidade de
 * forma; citações aceitam o formato `{ arquivo, linha, trecho, motivo }` de
 * `ReviewCitationInvalid` (V2) ou strings livres.
 *
 * Fora de escopo (outras subtarefas): sessão no Console/cadeia ANALYST/retry
 * (runner da T6), resolução de rodada (T5), parse de `PONTOS_DE_INCERTEZA` do
 * `::DONE::` (T12), wiring no `WorkerLauncher` (T7).
 */

/** Tipo do material revisado: diff unificado (com código) ou relatório do DEV (sem código — D3). */
export type ReviewMaterialKind = 'diff' | 'relatorio'

/** Entrada do prompt da 1ª opinião. */
export interface ReviewPromptInput {
  /** Critérios de aceite da subtarefa (lista; pode vir vazia). */
  criterios: readonly string[]
  /** Material revisado: diff unificado ou relatório do DEV (D3). */
  material: string
  /** Natureza do material (default: `'diff'`). */
  materialKind?: ReviewMaterialKind
  /**
   * PONTOS_DE_INCERTEZA do DEV (D8), já extraídos pelo caller — o parse do
   * protocolo `::DONE::` pertence a T12. Ausentes/vazios → seção não renderizada.
   */
  pontosDeIncerteza?: readonly string[]
}

/** Resumo estrutural da 1ª opinião (compatível com `ParsedVerdict` de T2 via mapeamento do caller). */
export interface ReviewFirstOpinionLike {
  /** Veredito declarado (`aprovado` | `reprovado` | `unavailable`). */
  veredito?: string
  /** Confiança declarada 0–100 (ou `null` quando ausente). */
  confianca?: number | null
  /** RESUMO da 1ª opinião. */
  resumo?: string
  /** Ressalvas registradas na rodada (ex.: critérios faltantes, esforço implausível — V3/V4). */
  ressalvas?: readonly string[]
  /** MOTIVOS da 1ª opinião (quando reprovado). */
  motivos?: readonly string[]
  /** ORIENTACOES_PARA_O_DEV da 1ª opinião. */
  orientacoes?: string
}

/**
 * Citação fantasma (V2). Aceita a forma estrutural de `ReviewCitationInvalid`
 * (`{ arquivo, linha, trecho, motivo }`) ou string livre já formatada
 * (`citacao`). Campos opcionais para tolerar ambas.
 */
export interface ReviewGhostCitationLike {
  citacao?: string
  arquivo?: string | null
  linha?: number | null
  trecho?: string
  motivo?: string
}

/**
 * Contexto do prompt da 2ª opinião (V6). Estruturalmente compatível com o
 * contexto que `resolveReviewRound.ts` (T5) produz ao pedir a 2ª opinião.
 */
export type ReviewSecondOpinionPromptContext = ReviewPromptInput & {
  /** Veredito e ressalvas da 1ª opinião. */
  primeiraOpiniao: ReviewFirstOpinionLike
  /** Citações fantasmas nominais detectadas pelo grounding check (V2). */
  citacoesFantasma?: readonly (ReviewGhostCitationLike | string)[]
  /** Motivos de rebaixamento da confiança efetiva (V2/V3/V4), quando informados pelo resolutor. */
  motivosRebaixamento?: readonly string[]
}

/**
 * Marcadores do contrato de saída tal como o parser V1 (`parseReviewVerdict`) os
 * reconhece (após normalização de acentos: `CONFIANÇA` ≡ `CONFIANCA`). Fonte
 * única usada na montagem do contrato e no teste redondo.
 */
export const REVIEW_CONTRACT_MARKERS: readonly string[] = [
  'VEREDITO',
  'CONFIANÇA',
  'RESUMO',
  'MOTIVOS',
  'ORIENTACOES_PARA_O_DEV',
  'PERGUNTA_POR_CRITERIO',
  'JUSTIFICATIVA_DA_CONFIANCA',
]

/** Subcampos do bloco `PERGUNTA_POR_CRITERIO` reconhecidos pelo parser V1. */
export const REVIEW_CRITERION_BLOCK_FIELDS: readonly string[] = [
  'CRITERIO',
  'PERGUNTA',
  'EVIDENCIA',
]

/**
 * Régua semântica V5 (§4 do desenho) — descritores canônicos, na ordem.
 * Faixas com en dash (`90–100`) conforme o documento aprovado.
 */
export const REVIEW_CONFIDENCE_SCALE_LINES: readonly string[] = [
  '90–100: diff pequeno e legível, critérios verificáveis no código, testes cobrem.',
  '70–89: entendi, mas algum critério depende de comportamento não verificável no diff.',
  '40–69: diff grande/complexo demais ou escopo ambíguo — veredito é palpite informado.',
  '<40: sem base para julgar.',
]

/** Contrato de saída (V1) — linhas de exemplo com os marcadores exatos. */
const CONTRATO_SAIDA_LINHAS: readonly string[] = [
  'VEREDITO: aprovado | reprovado',
  'CONFIANÇA: <0-100>%',
  'RESUMO: <1 parágrafo>',
  'MOTIVOS:',
  '- <motivo — apenas se reprovado>',
  'ORIENTACOES_PARA_O_DEV: <o que corrigir / o que analisar na justificativa>',
  'PERGUNTA_POR_CRITERIO:',
  'CRITERIO: <texto do critério de aceite avaliado>',
  'PERGUNTA: <o que você questiona sobre este critério>',
  'EVIDENCIA: <arquivo:linha — "trecho literal do material revisado">',
  'JUSTIFICATIVA_DA_CONFIANCA: <obrigatório quando CONFIANÇA < 70>',
]

/** Instruções de preenchimento do contrato (determinísticas, sem I/O). */
const CONTRATO_REGRAS_LINHAS: readonly string[] = [
  'Regras do contrato:',
  '- `VEREDITO` aceita exatamente UM valor: `aprovado` ou `reprovado`. Valor ambíguo ou ausente é lido como falha da revisão — nunca como aprovação silenciosa.',
  '- `CONFIANÇA` é número inteiro 0–100 seguido de `%`, declarado conforme a RÉGUA DE CONFIANÇA acima.',
  '- Repita o bloco `PERGUNTA_POR_CRITERIO` (uma vez por critério de aceite); `EVIDENCIA` deve citar `arquivo:linha — "trecho"` LITERAL do material revisado — o motor verifica cada citação mecanicamente e citação que não bate derruba sua confiança efetiva.',
  '- `JUSTIFICATIVA_DA_CONFIANCA` é obrigatória quando a confiança declarada for abaixo de 70.',
]

/** Cabeçalho fixo da seção de incerteza (D8) — só aparece quando há pontos. */
const SECAO_INCERTEZA_CABECALHO = 'PONTOS_DE_INCERTEZA_DECLARADOS_PELO_DEV:'

/** Instrução D8: incerteza declarada nunca é gate. */
const SECAO_INCERTEZA_INSTRUCAO =
  'INSTRUÇÃO (D8): os pontos acima são CONTEXTO para julgar o material. NÃO reprove nem bloqueie automaticamente por um ponto de incerteza declarado pelo DEV — avalie se ele afeta os critérios de aceite; se não afetar ou já estiver endereçado no material, ignore-o.'

function normalizeList(items: readonly string[] | undefined): string[] {
  if (!Array.isArray(items)) return []
  return items
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item !== '')
}

function secaoCriterios(criterios: readonly string[]): string {
  const itens = normalizeList(criterios)
  const corpo =
    itens.length > 0
      ? itens.map((criterio, index) => `${index + 1}. ${criterio}`).join('\n')
      : '(nenhum critério de aceite declarado — avalie o material como um todo)'
  return [`CRITÉRIOS DE ACEITE DA SUBTAREFA:`, corpo].join('\n')
}

function rotuloMaterial(materialKind: ReviewMaterialKind | undefined): string {
  return materialKind === 'relatorio'
    ? 'MATERIAL REVISADO (RELATÓRIO DO DEV — SUBTAREFA SEM CÓDIGO):'
    : 'MATERIAL REVISADO (DIFF UNIFICADO):'
}

function secaoMaterial(input: ReviewPromptInput): string {
  const material = typeof input.material === 'string' ? input.material.trimEnd() : ''
  const corpo = material !== '' ? material : '(sem material — nem diff, nem relatório foi entregue)'
  // Cerca `~~~` para não colidir com blocos ``` dentro do diff/relatório.
  return [rotuloMaterial(input.materialKind), '~~~', corpo, '~~~'].join('\n')
}

function secaoIncerteza(pontosDeIncerteza: readonly string[] | undefined): string | null {
  const itens = normalizeList(pontosDeIncerteza)
  if (itens.length === 0) return null
  const bullets = itens.map(ponto => `- ${ponto}`).join('\n')
  return [SECAO_INCERTEZA_CABECALHO, bullets, SECAO_INCERTEZA_INSTRUCAO].join('\n')
}

function secaoRegua(): string {
  return [
    'RÉGUA DE CONFIANÇA (V5) — declare CONFIANÇA usando exatamente estas faixas:',
    ...REVIEW_CONFIDENCE_SCALE_LINES.map(linha => `- ${linha}`),
    'Abaixo de 70 o contrato exige JUSTIFICATIVA_DA_CONFIANCA preenchida.',
  ].join('\n')
}

function secaoContrato(): string {
  return [
    'CONTRATO DE SAÍDA — responda APENAS com as linhas abaixo, nesta ordem, usando cada marcador no início da linha (o parser do motor é literal):',
    '~~~',
    ...CONTRATO_SAIDA_LINHAS,
    '~~~',
    ...CONTRATO_REGRAS_LINHAS,
  ].join('\n')
}

function cabecalhoPapel(papel: string): string {
  return [
    `Você é o ANALISTA do motor-v3 em uma REVISÃO DE SUBTAREFA (${papel}).`,
    'Revisar significa: conferir se o material atende aos critérios de aceite, apontar lacunas e orientar o DEV quando necessário.',
    'Sua resposta será parseada pelo veredito parser do motor (V1): fora do contrato, a revisão é tratada como indisponível — nunca como aprovação.',
  ].join('\n')
}

/**
 * Monta o prompt da 1ª opinião de revisão.
 *
 * FUNÇÃO PURA: determinística, sem I/O, sem relógio, sem aleatoriedade.
 * Sem `pontosDeIncerteza` (ausente ou vazio) a seção D8 não aparece e o texto é
 * idêntico ao comportamento-base.
 */
export function buildReviewPrompt(input: ReviewPromptInput): string {
  const secoes: string[] = [
    cabecalhoPapel('1ª opinião'),
    secaoCriterios(input.criterios ?? []),
    secaoMaterial(input),
  ]

  const incerteza = secaoIncerteza(input.pontosDeIncerteza)
  if (incerteza !== null) secoes.push(incerteza)

  secoes.push(secaoRegua(), secaoContrato())
  return secoes.join('\n\n')
}

/** Formata uma citação fantasma de forma nominal (arquivo:linha — "trecho" (motivo)). */
function formatarCitacaoFantasma(citacao: ReviewGhostCitationLike | string): string {
  if (typeof citacao === 'string') {
    const texto = citacao.trim()
    return texto !== '' ? texto : ''
  }
  if (citacao === null || typeof citacao !== 'object') return ''

  const livre = typeof citacao.citacao === 'string' ? citacao.citacao.trim() : ''
  const trecho = typeof citacao.trecho === 'string' ? citacao.trecho.trim() : ''
  const arquivo = typeof citacao.arquivo === 'string' && citacao.arquivo.trim() !== '' ? citacao.arquivo.trim() : '?'
  const linha = typeof citacao.linha === 'number' && Number.isFinite(citacao.linha) ? `:${citacao.linha}` : ''
  const motivo = typeof citacao.motivo === 'string' && citacao.motivo.trim() !== '' ? ` (motivo: ${citacao.motivo.trim()})` : ''

  if (livre !== '') return `${livre}${motivo}`
  if (trecho !== '') return `${arquivo}${linha} — "${trecho}"${motivo}`
  return `${arquivo}${linha}${motivo}`
}

function secaoPrimeiraOpiniao(primeiraOpiniao: ReviewFirstOpinionLike, citacoesFantasma: readonly (ReviewGhostCitationLike | string)[], motivosRebaixamento: readonly string[]): string {
  const linhas: string[] = ['PRIMEIRA OPINIÃO DA REVISÃO (para contraste — não a trate como verdade):']

  const veredito = typeof primeiraOpiniao.veredito === 'string' && primeiraOpiniao.veredito.trim() !== '' ? primeiraOpiniao.veredito.trim() : '—'
  linhas.push(`- Veredito: ${veredito}`)

  const confianca =
    typeof primeiraOpiniao.confianca === 'number' && Number.isFinite(primeiraOpiniao.confianca)
      ? `${primeiraOpiniao.confianca}%`
      : 'não declarada'
  linhas.push(`- Confiança declarada: ${confianca}`)

  const resumo = typeof primeiraOpiniao.resumo === 'string' ? primeiraOpiniao.resumo.trim() : ''
  if (resumo !== '') linhas.push(`- Resumo: ${resumo}`)

  const ressalvas = normalizeList(primeiraOpiniao.ressalvas)
  if (ressalvas.length > 0) {
    linhas.push('- Ressalvas registradas:')
    ressalvas.forEach(ressalva => linhas.push(`  - ${ressalva}`))
  }

  const motivos = normalizeList(primeiraOpiniao.motivos)
  if (motivos.length > 0) {
    linhas.push('- Motivos da 1ª opinião:')
    motivos.forEach(motivo => linhas.push(`  - ${motivo}`))
  }

  const orientacoes = typeof primeiraOpiniao.orientacoes === 'string' ? primeiraOpiniao.orientacoes.trim() : ''
  if (orientacoes !== '') linhas.push(`- Orientações à DEV: ${orientacoes}`)

  if (citacoesFantasma.length > 0) {
    linhas.push('- Citações fantasmas da 1ª opinião (evidências que NÃO batem com o material — V2):')
    citacoesFantasma.forEach(citacao => {
      const texto = formatarCitacaoFantasma(citacao)
      if (texto !== '') linhas.push(`  - ${texto}`)
    })
  }

  if (motivosRebaixamento.length > 0) {
    linhas.push('- Motivos de rebaixamento da confiança efetiva:')
    motivosRebaixamento.forEach(motivo => linhas.push(`  - ${motivo}`))
  }

  return linhas.join('\n')
}

/**
 * Monta o prompt da 2ª opinião (V6): material original + primeira opinião +
 * citações fantasmas + PONTOS_DE_INCERTEZA (D8), com a mesma régua V5 e o mesmo
 * contrato de saída.
 *
 * FUNÇÃO PURA: determinística, sem I/O, sem relógio, sem aleatoriedade.
 */
export function buildSecondOpinionPrompt(ctx: ReviewSecondOpinionPromptContext): string {
  const primeiraOpiniao =
    ctx.primeiraOpiniao !== null && typeof ctx.primeiraOpiniao === 'object' ? ctx.primeiraOpiniao : {}
  const citacoesFantasma = Array.isArray(ctx.citacoesFantasma) ? ctx.citacoesFantasma : []
  const motivosRebaixamento = normalizeList(ctx.motivosRebaixamento)

  const secoes: string[] = [
    cabecalhoPapel('2ª opinião'),
    [
      'A 1ª opinião sobre este material ficou abaixo do limiar de confiança efetiva e você foi chamado como 2º revisor (V6).',
      'Avalie o material ORIGINAL de forma INDEPENDENTE: não presuma que a 1ª opinião estava certa. Concorde ou discorde apontando evidência literal do material.',
      'Em caso de divergência, o veredito efetivo será o do revisor com maior confiança efetiva — por isso cite evidências verificáveis e declare confiança honesta conforme a régua.',
    ].join('\n'),
    secaoPrimeiraOpiniao(primeiraOpiniao, citacoesFantasma, motivosRebaixamento),
    secaoCriterios(ctx.criterios ?? []),
    secaoMaterial(ctx),
  ]

  const incerteza = secaoIncerteza(ctx.pontosDeIncerteza)
  if (incerteza !== null) secoes.push(incerteza)

  secoes.push(secaoRegua(), secaoContrato())
  return secoes.join('\n\n')
}
