/**
 * lib-configuracoes — núcleo puro da tela ConfiguracoesScreen (macro #11,
 * subtarefa 5 — REQ-F-039/REQ-F-037: Parâmetros & Brand Kit).
 *
 * Sem React, sem MUI, sem Node: só tipos, validação e serialização do
 * `configuracoes.valor` (json) das chaves canônicas. É a única fonte da
 * forma persistida — consumida pela tela (web) e pela spec de integração
 * do resolvedor (apps/api guardrails), para que o JSON gravado na tela e o
 * JSON lido pelo validador sejam SEMPRE o mesmo contrato.
 *
 * ## Formato documentado das chaves canônicas
 *
 * - `brandkit` (objeto):
 *   ```json
 *   {
 *     "paleta": { "primaria": "#0E7C7B", "secundaria": "#1E3A8A",
 *                 "destaque": "#F59E0B", "fundo": "#FFFFFF", "texto": "#111827" },
 *     "fontes": { "titulo": "Inter", "corpo": "Inter" },
 *     "tom": "direto, técnico, pt-BR"
 *   }
 *   ```
 *   Cores são hex `#RGB`/`#RRGGBB` (validadas no form); campos vazios são
 *   omitidos; campos extras já presentes no registro (ex.: `logoUrl`) são
 *   preservados no merge — a tela edita os campos documentados, não
 *   destrói o resto.
 *
 * - `voz_tts_padrao` (objeto):
 *   ```json
 *   { "voz": "nova-brazil-1", "idioma": "pt-BR", "velocidade": 1 }
 *   ```
 *   `voz` obrigatória e não vazia; `idioma` é invariante "pt-BR" (política
 *   do produto); a voz do fundador é BLOQUEADA por regra faceless — valores
 *   que a referenciem ("alexandre", "fundador", "voz do alexandre") nunca
 *   são aceitos no editor.
 *
 * - `termos_bloqueados` (array de strings não vazias):
 *   ```json
 *   ["clone de rosto", "sotaque do fundador"]
 *   ```
 *   Lista vazia (`[]`) é válida e documentada: sem termos próprios, o
 *   validador aplica apenas o fallback de `guardrails/tipos.ts`
 *   (TERMOS_FACELESS_FALLBACK) — a geração não quebra.
 *
 * Chave desconhecida: qualquer JSON válido (parse obrigatório no form;
 * vazio = coluna `valor` nula, nullable no schema.ts).
 */
import {
  CHAVE_CONFIG_TERMOS_BLOQUEADOS,
  TERMOS_FACELESS_FALLBACK,
} from "../../../apps/api/src/modules/guardrails/tipos"

// ============================================================================
// Identidade das chaves
// ============================================================================

/** Chave canônica do Brand Kit em `configuracoes.chave`. */
export const CHAVE_CONFIG_BRANDKIT = "brandkit"
/** Chave canônica da voz TTS padrão (pt-BR, nunca a voz do fundador). */
export const CHAVE_CONFIG_VOZ_TTS_PADRAO = "voz_tts_padrao"
/** Mesma constante do resolvedor de guard-rails (fonte única). */
export const CHAVE_CONFIG_TERMOS = CHAVE_CONFIG_TERMOS_BLOQUEADOS

/** Limite da coluna `configuracoes.chave` (schema.ts varchar(191)). */
export const CHAVE_MAX = 191

export type ClasseChave =
  | "brandkit"
  | "voz_tts_padrao"
  | "termos_bloqueados"
  | "desconhecida"

/**
 * Classe de edição de uma chave: as três canônicas têm editor estruturado;
 * qualquer outra cai no editor JSON com validação de parse.
 * Comparação exata após trim+lowercase (o CRUD grava `chave` como digitada;
 * a canonicalidade é tolerante a caixa para não bifurcar o editor).
 */
export function classeDeChave(chave: string): ClasseChave {
  const norma = chave.trim().toLowerCase()
  if (norma === CHAVE_CONFIG_BRANDKIT) return "brandkit"
  if (norma === CHAVE_CONFIG_VOZ_TTS_PADRAO) return "voz_tts_padrao"
  if (norma === CHAVE_CONFIG_TERMOS) return "termos_bloqueados"
  return "desconhecida"
}

// ============================================================================
// Utilidades de valor json (tolerância mysql2: objeto pronto OU string)
// ============================================================================

/**
 * `configuracoes.valor` → valor JS. O CRUD devolve o json da coluna pronto
 * (objeto/array), mas o mysql2 pode entregar string; aceita os dois, assim
 * como `extrairTermosBloqueados` no resolvedor. `undefined` em erro de
 * parse (nunca lança).
 */
export function normalizarValorBruto(valor: unknown): unknown {
  if (typeof valor !== "string") return valor
  try {
    return JSON.parse(valor)
  } catch {
    return undefined
  }
}

/**
 * Valor JS → texto legível para o editor/preview da grade.
 * `compacto=true` (grade): uma linha, truncado por quem renderiza.
 * `compacto=false` (modal): indentado 2 espaços.
 */
export function textoDoValor(valor: unknown, compacto = false): string {
  if (valor === undefined) return ""
  if (typeof valor === "string") return valor
  try {
    return compacto
      ? JSON.stringify(valor)
      : JSON.stringify(valor, null, 2)
  } catch {
    return String(valor)
  }
}

/** Parse do editor JSON de chave desconhecida: vazio → null; inválido → erro claro. */
export function parseValorJson(
  texto: string,
): { ok: true; valor: unknown } | { ok: false; erro: string } {
  const bruto = texto.trim()
  if (bruto.length === 0) return { ok: true, valor: null }
  try {
    return { ok: true, valor: JSON.parse(bruto) }
  } catch {
    return {
      ok: false,
      erro:
        "JSON inválido na aba Valor — corrija a sintaxe (aspas duplas, vírgulas, sem comentários) ou use um dos editores estruturados das chaves canônicas.",
    }
  }
}

/** Normalização pt-BR espelhando `guardrails/faceless.ts` (dedupe de termos). */
function normalizarTermo(texto: string): string {
  return texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

// ============================================================================
// brandkit — editor estruturado
// ============================================================================

/** Slots documentados da paleta (todos hex opcionais no form). */
export const SLOTS_PALETA = [
  ["primaria", "Primária"],
  ["secundaria", "Secundária"],
  ["destaque", "Destaque"],
  ["fundo", "Fundo"],
  ["texto", "Texto"],
] as const

export type SlotPaleta = (typeof SLOTS_PALETA)[number][0]

/** Hex #RGB ou #RRGGBB (case-insensitive). */
export function ehCorHex(valor: string): boolean {
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(valor.trim())
}

export interface BrandKitEntrada {
  paleta: Record<SlotPaleta, string>
  fonteTitulo: string
  fonteCorpo: string
  tom: string
  /**
   * Registrado original (edit mode) para merge preservando campos extras
   * documentáveis do FR-09.4 (ex.: `logoUrl`, `assinatura`).
   */
  base?: Record<string, unknown>
}

export function entradaBrandKitVazia(): BrandKitEntrada {
  return {
    paleta: { primaria: "", secundaria: "", destaque: "", fundo: "", texto: "" },
    fonteTitulo: "",
    fonteCorpo: "",
    tom: "",
  }
}

/**
 * Valor persistido → entrada do editor (preencher modal ao editar).
 * Estranho/tolerante: anything não-objeto vira entrada vazia; cores fora de
 * hex persistidas por fora aparecem como texto (serão cobradas na gravação).
 */
export function lerBrandKit(valor: unknown): BrandKitEntrada {
  const bruto = normalizarValorBruto(valor)
  const vazia = entradaBrandKitVazia()
  if (bruto === null || typeof bruto !== "object" || Array.isArray(bruto)) {
    return vazia
  }
  const obj = bruto as Record<string, unknown>
  const paleta = (
    obj.paleta !== null && typeof obj.paleta === "object" && !Array.isArray(obj.paleta)
      ? (obj.paleta as Record<string, unknown>)
      : {}
  ) as Partial<Record<SlotPaleta, unknown>>
  const fontes = (
    obj.fontes !== null && typeof obj.fontes === "object" && !Array.isArray(obj.fontes)
      ? (obj.fontes as Record<string, unknown>)
      : {}
  ) as Record<string, unknown>
  return {
    paleta: {
      primaria: typeof paleta.primaria === "string" ? paleta.primaria : "",
      secundaria: typeof paleta.secundaria === "string" ? paleta.secundaria : "",
      destaque: typeof paleta.destaque === "string" ? paleta.destaque : "",
      fundo: typeof paleta.fundo === "string" ? paleta.fundo : "",
      texto: typeof paleta.texto === "string" ? paleta.texto : "",
    },
    fonteTitulo: typeof fontes.titulo === "string" ? fontes.titulo : "",
    fonteCorpo: typeof fontes.corpo === "string" ? fontes.corpo : "",
    tom: typeof obj.tom === "string" ? obj.tom : "",
    base: obj,
  }
}

export interface ResultadoMontagem<T = unknown> {
  ok: boolean
  erros: string[]
  valor: T | null
}

/**
 * Entrada do editor → `valor` json do brandkit. Regras:
 * - cor preenchida que não é hex válida → erro apontando o slot;
 * - campos vazios omitidos (paleta/fontes só com o que existe);
 * - ao menos UM campo preenchido (não se salva brand kit vazio de propósito
 *   — para limpar, exclui-se o registro);
 * - extras do registro original preservados por merge.
 */
export function montarBrandKit(entrada: BrandKitEntrada): ResultadoMontagem<Record<string, unknown>> {
  const erros: string[] = []
  const paleta: Record<string, string> = {}
  for (const [slot, rotulo] of SLOTS_PALETA) {
    const bruto = (entrada.paleta[slot] ?? "").trim()
    if (bruto.length === 0) continue
    if (!ehCorHex(bruto)) {
      erros.push(`Cor "${rotulo}" precisa ser hex no formato #RGB ou #RRGGBB (recebido: "${bruto}").`)
      continue
    }
    paleta[slot] = bruto
  }
  const fonteTitulo = entrada.fonteTitulo.trim()
  const fonteCorpo = entrada.fonteCorpo.trim()
  const tom = entrada.tom.trim()

  const temAlgum =
    Object.keys(paleta).length > 0 ||
    fonteTitulo.length > 0 ||
    fonteCorpo.length > 0 ||
    tom.length > 0

  if (erros.length > 0) return { ok: false, erros, valor: null }
  if (!temAlgum && Object.keys(entrada.base ?? {}).length === 0) {
    return {
      ok: false,
      erros: ["Preencha ao menos um campo do brand kit (cor, fonte ou tom) — para remover o registro, exclua-o na grade."],
      valor: null,
    }
  }

  const valor: Record<string, unknown> = { ...(entrada.base ?? {}) }
  if (Object.keys(paleta).length > 0 || valor.paleta !== undefined) {
    const mesclado = (
      valor.paleta !== null && typeof valor.paleta === "object" && !Array.isArray(valor.paleta)
        ? { ...(valor.paleta as Record<string, unknown>) }
        : {}
    ) as Record<string, unknown>
    for (const slot of SLOTS_PALETA.map(([s]) => s)) {
      const bruto = (entrada.paleta[slot] ?? "").trim()
      if (bruto.length === 0) continue // slot intocado no merge
      mesclado[slot] = bruto
    }
    valor.paleta = mesclado
  }
  if (fonteTitulo.length > 0 || fonteCorpo.length > 0 || valor.fontes !== undefined) {
    const fontes = (
      valor.fontes !== null && typeof valor.fontes === "object" && !Array.isArray(valor.fontes)
        ? { ...(valor.fontes as Record<string, unknown>) }
        : {}
    ) as Record<string, unknown>
    if (fonteTitulo.length > 0) fontes.titulo = fonteTitulo
    if (fonteCorpo.length > 0) fontes.corpo = fonteCorpo
    valor.fontes = fontes
  }
  if (tom.length > 0) valor.tom = tom
  return { ok: true, erros: [], valor }
}

// ============================================================================
// voz_tts_padrao — editor estruturado
// ============================================================================

/**
 * Heurística faceless do editor de voz: a voz do fundador jamais vira
 * padrão configurável (SOUL: "NÃO uso a voz do Alexandre no TTS"). Varre a
 * forma normalizada pt-BR do nome da voz atrás de referências diretas.
 */
const TOKENS_VOZ_FUNDADOR = ["alexandre", "fundador"] as const

export function vozReferenciaFundador(voz: string): boolean {
  const norma = normalizarTermo(voz)
  return TOKENS_VOZ_FUNDADOR.some((token) => norma.includes(token))
}

export interface VozEntrada {
  voz: string
  /** Texto do número como digitado ("" = não definir velocidade). */
  velocidade: string
  base?: Record<string, unknown>
}

export function entradaVozVazia(): VozEntrada {
  return { voz: "", velocidade: "" }
}

/** Faixa aceita de velocidade de fala (fora disso: erro claro no form). */
export const VELOCIDADE_MIN = 0.5
export const VELOCIDADE_MAX = 2

export function lerVozTts(valor: unknown): VozEntrada {
  const bruto = normalizarValorBruto(valor)
  if (bruto === null || typeof bruto !== "object" || Array.isArray(bruto)) {
    // tolera valor string solto (voz gravada por fora como `"nova"`)
    return typeof bruto === "string" ? { voz: bruto, velocidade: "" } : entradaVozVazia()
  }
  const obj = bruto as Record<string, unknown>
  return {
    voz: typeof obj.voz === "string" ? obj.voz : "",
    velocidade: typeof obj.velocidade === "number" ? String(obj.velocidade) : "",
    base: obj,
  }
}

/**
 * Entrada → valor `{ voz, idioma: "pt-BR", velocidade? }`.
 * `idioma` é invariante do produto; voz vazia ou do fundador bloqueia.
 */
export function montarVozTts(entrada: VozEntrada): ResultadoMontagem<Record<string, unknown>> {
  const erros: string[] = []
  const voz = entrada.voz.trim()
  const vozLimpa = voz
  if (vozLimpa.length === 0) {
    erros.push("Voz padrão é obrigatória — informe o identificador da voz pt-BR (ex.: \"nova-brazil-1\").")
  } else if (vozReferenciaFundador(vozLimpa)) {
    erros.push(
      "A voz do fundador é bloqueada por regra faceless: voz_tts_padrao só aceita voz sintética pt-BR padrão, nunca um clone ou referência ao Alexandre.",
    )
  }

  let velocidade: number | null = null
  const brutoVel = entrada.velocidade.trim()
  if (brutoVel.length > 0) {
    const numero = Number(brutoVel.replace(",", "."))
    if (!Number.isFinite(numero) || numero < VELOCIDADE_MIN || numero > VELOCIDADE_MAX) {
      erros.push(`Velocidade deve ser número entre ${String(VELOCIDADE_MIN)} e ${String(VELOCIDADE_MAX)} (recebido: "${entrada.velocidade}").`)
    } else {
      velocidade = numero
    }
  }

  if (erros.length > 0) return { ok: false, erros, valor: null }
  const valor: Record<string, unknown> = {
    ...(entrada.base ?? {}),
    voz: vozLimpa,
    idioma: "pt-BR",
  }
  if (velocidade !== null) valor.velocidade = velocidade
  else delete valor.velocidade
  return { ok: true, erros: [], valor }
}

// ============================================================================
// termos_bloqueados — editor de chips
// ============================================================================

export interface TermosResultado {
  ok: boolean
  erros: string[]
  /** Array limpo (trim, sem vazios, dedupe normalizado) ou null se inválido. */
  valor: string[] | null
}

/**
 * Lista de chips → `valor` json (array de strings). Regras do form:
 * - termo em branco/vazio após trim → erro ("strings não vazias");
 * - duplicado (normalizado pt-BR) → erro;
 * - lista vazia é VÁLIDA e documentada: o validador mantém o fallback
 *   (TERMOS_FACELESS_FALLBACK) e a geração não quebra.
 */
export function montarTermosBloqueados(termos: readonly string[]): TermosResultado {
  const erros: string[] = []
  const limpos: string[] = []
  const vistos = new Set<string>()
  for (const termo of termos) {
    const bruto = termo.trim()
    if (bruto.length === 0) {
      erros.push("Termo bloqueado não pode ser vazio ou só espaço.")
      continue
    }
    const norma = normalizarTermo(bruto)
    if (vistos.has(norma)) {
      erros.push(`Termo "${bruto}" está duplicado na lista.`)
      continue
    }
    vistos.add(norma)
    limpos.push(bruto)
  }
  if (erros.length > 0) return { ok: false, erros, valor: null }
  return { ok: true, erros: [], valor: limpos }
}

/** Valor persistido → lista de chips (tolerante a string json/não-string). */
export function lerTermosBloqueados(valor: unknown): string[] {
  const bruto = normalizarValorBruto(valor)
  if (!Array.isArray(bruto)) return []
  return bruto
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/** Fallback documentado exibido na UI quando a lista fica vazia (fonte única). */
export function termosDeFallback(): readonly string[] {
  return TERMOS_FACELESS_FALLBACK
}

// ============================================================================
// Chave: required + unicidade
// ============================================================================

/**
 * Validção de chave no form: obrigatória, ≤191 e única contra as linhas
 * carregadas (o backend ainda é a autoridade — unique
 * `configuracoes_chave_unica` → 409 traduzido pela tela).
 */
export function validarChave(
  chave: string,
  linhas: readonly { id: number | string; chave: string }[],
  idAtual: number | null,
): string | null {
  const bruta = chave.trim()
  if (bruta.length === 0) return "Chave é obrigatória."
  if (bruta.length > CHAVE_MAX) return `Chave deve ter no máximo ${String(CHAVE_MAX)} caracteres.`
  const norma = normalizarTermo(bruta)
  const colide = linhas.some(
    (l) => Number(l.id) !== idAtual && normalizarTermo(String(l.chave ?? "")) === norma,
  )
  if (colide) {
    return `Já existe uma configuração com a chave "${bruta}" — a chave é única. Edite o registro existente ou escolha outra.`
  }
  return null
}
