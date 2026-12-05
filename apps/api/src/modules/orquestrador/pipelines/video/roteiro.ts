/**
 * ROTEIRO POR FORMATO — pipeline de vídeo, job `roteiro` (macro #11,
 * subtarefa 5; §FR-02.1 do documento mestre, Manual Global §1).
 *
 * Regras do Manual Global codificadas AQUI (fonte de verdade do formato):
 * - tampos por formato: short/video_30s 3–4 frases; video_60s (demo) 8–12;
 * - frases de 4–9s de narração (~60–110 caracteres, máx ~140);
 * - números SEMPRE por extenso ("vinte e quatro horas", nunca "24h");
 * - nunca prometer números não medidos (regra de marca);
 * - CTA padrão é FIXO do template: o LLM não escreve o CTA — a esteira o
 *   acrescenta como último shot;
 * - sem siglas em inglês difíceis, sem dado real de condomínio/pessoa.
 *
 * Nada aqui conhece providers: o prompt é texto; quem executa é o adapter
 * LLM resolvido da linha do job (`/config`), e a saída do modelo é parseada
 * e validada nesta camada antes de virar shot list tipada.
 */

// ============================================================================
// Formatos e estrutura (§1 do Manual Global)
// ============================================================================

export const FORMATOS_VIDEO = ["video_30s", "video_60s", "short"] as const
export type FormatoVideo = (typeof FORMATOS_VIDEO)[number]

export function ehFormatoVideo(valor: unknown): valor is FormatoVideo {
  return typeof valor === "string" && (FORMATOS_VIDEO as readonly string[]).includes(valor)
}

/** Tipos de shot do pipeline (workflow §FR-02.1: b-roll, slide, demo real). */
export const TIPOS_SHOT = ["flux_broll", "slide", "demo"] as const
export type TipoShot = (typeof TIPOS_SHOT)[number]

export interface ShotRoteiro {
  tipo: TipoShot
  /** Frase de narração que o shot cobre (CTA no último). */
  frase: string
  /** Duração estimada em segundos (±40% — ajuste fino vem do TTS, §6). */
  duracaoEstimada: number
}

/** CTA padrão fixo do template — todas as peças (Manual Global §1). */
export const CTA_PADRAO =
  "Global Tecnologia. Fale com a Isa e agende uma demonstração gratuita."

export interface EstruturaFormatoVideo {
  /** Resolução do slide/captura (§2): 1920×1080 horizontal, 1080×1920 short. */
  resolucao: { largura: number; altura: number }
  frasesMin: number
  frasesMax: number
  /** Alvo de narração total em segundos (tabela §1). */
  duracaoAlvoSegundos: number
  /** Beats editoriais na ordem (§1). O último beat de cada formato é a
   *  marca+CTA, que NÃO vai ao LLM — o shot de CTA é gerado fixo. */
  beats: readonly string[]
  /** Índice (0-based) do beat de demonstração real (§3b) — só video_60s. */
  indiceBeatDemo: number | null
}

const BEATS_CURTOS = [
  "Gancho/dor (o telefone toca e ninguém atende)",
  "Solução em 1 frase",
  "Prova (número medido ou tela do produto)",
] as const

export const ESTRUTURAS: Readonly<Record<FormatoVideo, EstruturaFormatoVideo>> = {
  short: {
    resolucao: { largura: 1080, altura: 1920 },
    frasesMin: 3,
    frasesMax: 4,
    duracaoAlvoSegundos: 30,
    beats: BEATS_CURTOS,
    indiceBeatDemo: null,
  },
  video_30s: {
    resolucao: { largura: 1920, altura: 1080 },
    frasesMin: 3,
    frasesMax: 4,
    duracaoAlvoSegundos: 30,
    beats: BEATS_CURTOS,
    indiceBeatDemo: null,
  },
  video_60s: {
    resolucao: { largura: 1920, altura: 1080 },
    frasesMin: 8,
    frasesMax: 12,
    duracaoAlvoSegundos: 90,
    beats: [
      "Gancho (dor: telefone congestionado, moradores insatisfeitos, cobertura noturna)",
      "Dor ampliada (custo de ociosidade / reclamação no conselho)",
      "O que é (atendente virtual com IA, instalada em minutos)",
      "Como funciona — parte 1 (perguntas dos moradores: portaria, contas, serviços)",
      "Como funciona — parte 2 (chamados, encaminhamento, registro)",
      "Demonstração real (a tela da Isa de verdade — §3b)",
      "Prova/números (tempo de resposta, vinte e quatro horas, custo vs. portaria)",
      "Segurança (dados no próprio servidor, LGPD, nada vai para nuvem de terceiros)",
      "Quem atende (integração: WhatsApp e site)",
      "Objeção (não precisa demitir ninguém; o humano sobe de função)",
    ],
    indiceBeatDemo: 5,
  },
}

/** Cap defensivo: acima do tampo o modelo divagou; mantemos só o tampo. */
const FRASES_CEIL = 16

// ============================================================================
// Duração estimada por frase (§1: frases de 4–9s; narração ~130 ppm §6)
// ============================================================================

const PALAVRAS_POR_MINUTO = 130
const DURACAO_MIN_S = 4
const DURACAO_MAX_S = 9
/** Respiro do CTA final (§5: `total ≥ delay + A + 1.5s`; arredondado). */
const RESPIRO_CTA_S = 2

function contarPalavras(frase: string): number {
  return frase.trim().split(/\s+/).filter(Boolean).length
}

export function duracaoFraseSegundos(frase: string): number {
  const bruto = (contarPalavras(frase) * 60) / PALAVRAS_POR_MINUTO
  return Math.min(DURACAO_MAX_S, Math.max(DURACAO_MIN_S, Math.round(bruto)))
}

// ============================================================================
// Prompt do roteiro (estrutura por formato + regras de marca)
// ============================================================================

export interface ArgsPromptRoteiro {
  formato: FormatoVideo
  titulo: string
  tema: string
  objetivo?: string | null
  /** Observações do brief — é aqui que feedback de recusa (rev+1) entra. */
  observacoes?: string | null
}

export function montarPromptRoteiro(args: ArgsPromptRoteiro): string {
  const estrutura = ESTRUTURAS[args.formato]
  const linhas: string[] = [
    "Você é roteirista da Global Tecnologia. Peça faceless: sem rosto, sem voz humana real, produto como protagonista.",
    `Título da peça: ${args.titulo.trim()}`,
    `Tema: ${args.tema.trim()}`,
  ]
  if (args.objetivo) linhas.push(`Objetivo do vídeo: ${args.objetivo}`)
  if (args.observacoes?.trim()) {
    linhas.push(`Orientações de produção (siga com prioridade): ${args.observacoes.trim()}`)
  }
  linhas.push(
    "",
    `Formato: ${args.formato} — ${estrutura.frasesMin} a ${estrutura.frasesMax} frases de narração (~${estrutura.duracaoAlvoSegundos}s no total).`,
    "Estrutura obrigatória — uma frase por beat, na ordem:",
  )
  estrutura.beats.forEach((beat, i) => linhas.push(`${i + 1}. ${beat}`))
  linhas.push(
    "O beat final (marca + CTA) NÃO deve ser escrito: o sistema acrescenta o CTA padrão fixo.",
    "",
    "Regras de escrita (rígidas):",
    "- Escreva como se fala, em português brasileiro.",
    "- Números SEMPRE por extenso: escreva \"vinte e quatro horas\", nunca \"24h\" ou \"311\".",
    "- Nunca prometa números não medidos (regra de marca): sem percentuais ou resultados inventados; cite apenas números medidos no produto, e por extenso.",
    "- Cada frase deve caber em 4 a 9 segundos de narração (~60 a 110 caracteres; máximo absoluto de 140).",
    "- Sem siglas em inglês difíceis; se precisar, escreva por extenso.",
    "- Nenhum nome real de pessoa, morador, funcionário ou condomínio; nada de dado pessoal (LGPD).",
    "- NÃO mencione rosto ou voz de pessoas reais; prefira cenas e a atendente Isa como personagem.",
    "",
    "Saída: apenas as frases, uma por linha, sem numeração, sem aspas, sem títulos nem comentários.",
  )
  return linhas.join("\n")
}

// ============================================================================
// Parser da saída do LLM → frases limpas
// ============================================================================

const MARCADOR_LISTA = /^\s*(?:[-•*–—]|\d{1,2}[.)\]])\s+/
const ASPA_FRONTAL = /^["“”'«»\s]+|["“”'«»\s]+$/g

function normalizarCta(texto: string): string {
  return texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

const CTA_NORMALIZADO = normalizarCta(CTA_PADRAO)

/** Linhas que são o CTA (o modelo desobedeceu) ou eco de marca — o shot de
 *  CTA é acrescentado deterministicamente, então aqui nós as descartamos. */
function ehCtaOuMarca(frase: string): boolean {
  const n = normalizarCta(frase)
  if (!n) return true
  if (n === CTA_NORMALIZADO) return true
  return n.includes("fale com a isa") || n.includes("agende uma demonstracao gratuita")
}

export function parseFrasesRoteiro(texto: string): string[] {
  const brutas = texto.split(/\r?\n/)
  const frases: string[] = []
  for (const linha of brutas) {
    const semMarcador = linha.replace(MARCADOR_LISTA, "").replace(ASPA_FRONTAL, "").trim()
    if (semMarcador.length < 2) continue
    // linha só de pontuação/marcador ("1.", "—", "...") não é frase: exige letra
    if (!/[^\W\d_]/u.test(semMarcador)) continue
    if (ehCtaOuMarca(semMarcador)) continue
    frases.push(semMarcador)
    if (frases.length >= FRASES_CEIL) break
  }
  return frases
}

/** Regra "números por extenso": algarismo na frase = alerta de reescrita. */
export function contemAlgarismos(frase: string): boolean {
  return /\d/.test(frase)
}

// ============================================================================
// Shot list (§5: cada frase cobre 1 par [Flux→slide] ou [print→slide];
// CTA final é slide solo)
// ============================================================================

/**
 * Frases (do LLM, sem CTA) → shots tipados. Mapeamento determinístico:
 * - beat de demonstração real do video_60s (frase nº 6) → `demo`;
 * - demais frases → `flux_broll` (B-roll IA por frase, §3a);
 * - arremate: sempre um shot `slide` solo com o CTA_PADRAO fixo.
 */
export function montarShots(formato: FormatoVideo, frases: string[]): ShotRoteiro[] {
  const estrutura = ESTRUTURAS[formato]
  const shots: ShotRoteiro[] = frases.map((frase, i) => ({
    tipo:
      estrutura.indiceBeatDemo !== null && i === estrutura.indiceBeatDemo ? "demo" : "flux_broll",
    frase,
    duracaoEstimada: duracaoFraseSegundos(frase),
  }))
  shots.push({
    tipo: "slide",
    frase: CTA_PADRAO,
    duracaoEstimada: duracaoFraseSegundos(CTA_PADRAO) + RESPIRO_CTA_S,
  })
  return shots
}

export interface ValidacaoShots {
  ok: boolean
  motivos: string[]
  alertas: string[]
}

/**
 * Validação da shot list. `motivos` = estrutura inválida (job deve falhar);
 * `alertas` = desvios de tampo/regra que não bloqueiam (seguem para o
 * roteiro e para a verificação final §7/§11 — subtarefa seguinte).
 */
export function validarShots(formato: FormatoVideo, shots: ShotRoteiro[]): ValidacaoShots {
  const motivos: string[] = []
  const alertas: string[] = []
  const estrutura = ESTRUTURAS[formato]

  if (!Array.isArray(shots) || shots.length === 0) {
    return { ok: false, motivos: ["shot list vazia"], alertas }
  }
  shots.forEach((shot, i) => {
    if (!TIPOS_SHOT.includes(shot.tipo)) {
      motivos.push(`shot ${i + 1}: tipo inválido "${String(shot.tipo)}"`)
    }
    if (typeof shot.frase !== "string" || !shot.frase.trim()) {
      motivos.push(`shot ${i + 1}: frase vazia`)
    }
    if (
      typeof shot.duracaoEstimada !== "number" ||
      !Number.isInteger(shot.duracaoEstimada) ||
      shot.duracaoEstimada < DURACAO_MIN_S ||
      shot.duracaoEstimada > DURACAO_MAX_S + RESPIRO_CTA_S + 1
    ) {
      motivos.push(`shot ${i + 1}: duracaoEstimada inválida (${String(shot.duracaoEstimada)})`)
    }
  })

  const ultimo = shots[shots.length - 1] as ShotRoteiro | undefined
  if (!ultimo || ultimo.tipo !== "slide" || ultimo.frase !== CTA_PADRAO) {
    motivos.push("último shot deve ser o slide de CTA com o texto padrão fixo")
  }
  const extrasSlide = shots.slice(0, -1).filter((s) => s.tipo === "slide").length
  if (extrasSlide > 0) {
    motivos.push(`slide solo só é permitido no CTA final (${extrasSlide} fora do lugar)`)
  }
  const demos = shots.filter((s) => s.tipo === "demo").length
  if (demos > 1) motivos.push(`mais de um shot de demo (${demos})`)
  if (demos > 0 && formato !== "video_60s") {
    motivos.push(`shot de demo só existe no formato video_60s (aqui: ${formato})`)
  }

  const frasesCorpo = shots.length - 1
  if (frasesCorpo < estrutura.frasesMin || frasesCorpo > estrutura.frasesMax) {
    alertas.push(
      `roteiro fora do tampo do formato: ${frasesCorpo} frase(s), esperado ${estrutura.frasesMin}–${estrutura.frasesMax}`,
    )
  }
  shots.forEach((shot, i) => {
    if (shot.tipo !== "slide" && contemAlgarismos(shot.frase)) {
      alertas.push(`shot ${i + 1}: números em algarismo (regra: por extenso)`)
    }
    if (shot.tipo !== "slide" && shot.frase.length > 140) {
      alertas.push(`shot ${i + 1}: frase com ${shot.frase.length} caracteres (máx ~140)`)
    }
  })

  return { ok: motivos.length === 0, motivos, alertas }
}

export function duracaoTotalEstimada(shots: ShotRoteiro[]): number {
  return shots.reduce((soma, s) => soma + (Number.isInteger(s.duracaoEstimada) ? s.duracaoEstimada : 0), 0)
}

// ============================================================================
// B-roll (§3a) — prompt em inglês, paleta corporativa, cena genérica
// ============================================================================

/** Dimensão de render do B-roll por formato (§3a: short → 1024×1536). */
export function tamanhoBroll(formato: FormatoVideo): string {
  return formato === "short" ? "1024x1536" : "1024x1024"
}

export function montarPromptBroll(shot: Pick<ShotRoteiro, "frase">, formato: FormatoVideo): string {
  const aspects =
    formato === "short"
      ? "vertical 9:16 composition"
      : "wide 16:9-friendly composition safe for crop to 1920x1080"
  return [
    `Corporate tech illustration for a narration beat of a product video: "${shot.frase}"`,
    "Style: flat modern vector illustration, minimal, consistent brand identity.",
    "Colors: deep navy blue #003366 background, medium blue #2E8BC0 and light blue #4DA8DA accents, clean corporate tech atmosphere.",
    "Scene must be generic and synthetic (reception desk, smartphone with chat bubbles, building silhouette, night shift, hand raising phone).",
    "Strictly avoid: real people, faces, recognizable photos, names, text, letters, numbers, logos, watermarks, condominium identifiers.",
    aspects,
  ].join("\n")
}

// ============================================================================
// Demo real §3b — perguntas de template ANONIMIZADAS (nunca nome real)
// ============================================================================

/** Perguntas-tipo que a Isa responde na captura de tela (método A). */
export const PERGUNTAS_DEMO_TEMPLATE: readonly string[] = [
  "O morador do 302 pode pagar o boleto pelo site?",
  "A portaria consegue responder de madrugada?",
  "Como o morador abre um chamado de manutenção pelo WhatsApp?",
  "O visitante na garagem é atendido pela Isa?",
]

/** Escolha determinística da pergunta do shot de demo (i = índice do shot). */
export function perguntaDemoParaShot(indice: number): string {
  const n = PERGUNTAS_DEMO_TEMPLATE.length
  return PERGUNTAS_DEMO_TEMPLATE[Math.abs(Math.trunc(indice)) % n] ?? PERGUNTAS_DEMO_TEMPLATE[0] ?? ""
}
