/**
 * Parser determinístico Markdown → payload v1 do gerador de personalidades.
 *
 * Converte os três documentos que o Forjador emite (`ForjadorPersonaTexts`:
 * SOUL.md / IDENTITY.md / AGENTS.md) no objeto-JSON pré-barreira compatível
 * com `personalidadeResponseV1Schema` (packages/shared — não tocado aqui).
 * O resultado é devolvido em objeto OU string JSON; quem consome deve
 * passá-lo por `parsePersonalidadeResponseV1`.
 *
 * DETERMINÍSTICO — sem rede, sem LLM, sem aleatoriedade, sem Date.now():
 * - Parsing por rótulos com aliases pt/en (case-insensitive), seções por
 *   heading Markdown (`#`/`##`) e bullets (`-`/`*`/`•`/numéricos).
 * - Truncamento de listas excedentes por corte determinístico preservando
 *   ordem (tracos≤12, vocabulario≤20, regras≤30, condicoes≤10).
 * - `geradoEm` é injetado pelo chamador via parâmetro opcional para manter
 *   idempotência testável (mesma entrada + mesmo geradoEm → mesma saída);
 *   ausente, usa carimbo ISO atual (≤64 chars).
 * - Campos semânticos obrigatórios não parseáveis (identidade.nome/papel/
 *   missao vazios) → `PersonalidadeContratoError` codigo='contrato_invalido'
 *   com problemas (nunca Error crua, nunca payload inválido silencioso).
 *
 * Defaults conservadores (documentados):
 * - formalidade ausente = 'neutro'; usarEmojis ausente = false;
 *   vocabulario ausente = [].
 * - transbordo.ativo = true se a seção não for encontrada; condicoes = [];
 *   mensagem ausente → fallback genérico determinístico.
 * - listas vazias exigidas (tracos, regras): tracos ausente/vazio →
 *   fallback genérico; regras ausente/vazio → fallback genérico.
 *
 * Limites do contrato (packages/shared/vitrine-personalidade.ts):
 * - identidade.tracos: 1..12, cada item ≤120 chars;
 * - tom.vocabulario: 0..20, cada item ≤120 chars;
 * - regras: 1..30, situacao ≤500, acao ≤1000;
 * - transbordo.condicoes: 0..10, cada ≤500 chars; mensagem ≤1000;
 * - identidade.nome ≤120, papel ≤300, missao ≤1000;
 * - tom.estilo ≤500;
 * - correlationId ≤100 (eco opcional);
 * - geradoEm ≤64 chars (ISO).
 */
import {
  PersonalidadeContratoError,
  VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  VITRINE_PERSONALIDADE_TRACOS_MAX,
  VITRINE_PERSONALIDADE_VOCABULARIO_MAX,
  VITRINE_PERSONALIDADE_REGRAS_MAX,
  VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX,
  type PersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import type { ForjadorPersonaTexts } from "../forjador/forjador.types"

// ---------------------------------------------------------------------------
// Constantes de fallback determinístico
// ---------------------------------------------------------------------------

/** Fallback para identidade.tracos quando a seção não existe ou está vazia. */
const TRACOS_FALLBACK = ["atencioso", "claro", "objetivo"]

/** Fallback para regras quando a seção não existe ou está vazia. */
const REGRAS_FALLBACK = [
  { situacao: "Cliente faz pergunta fora do escopo do negócio", acao: "Explique educadamente que o atendimento é focado no negócio descrito e ofereça redirecionar ao responsável" },
  { situacao: "Cliente solicita cancelamento ou reembolso", acao: "Registre a solicitação, informe o prazo de resposta e encaminhe ao setor responsável" },
]

/** Fallback para transbordo.mensagem quando ausente. */
const TRANSBORDO_MENSAGEM_FALLBACK = "Um atendente humano dará sequência ao seu atendimento em instantes."

/** Fallback para transbordo.condicoes quando ausente. */
const TRANSBORDO_CONDICOES_FALLBACK = ["Cliente solicita atendimento humano", "Pergunta fora do escopo do negócio"]

// ---------------------------------------------------------------------------
// Tipos internos
// ---------------------------------------------------------------------------

interface SecaoMd {
  /** Título normalizado (lowercase, sem #). */
  titulo: string
  /** Linhas de conteúdo após o heading. */
  linhas: string[]
}

// ---------------------------------------------------------------------------
// Funções auxiliares puras
// ---------------------------------------------------------------------------

/**
 * Normaliza string para comparação de rótulos: lowercase, sem acentos
 * básicos, espaços colapsados, trim.
 */
function normalizarRotulo(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // remove diacríticos básicos
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Divide o Markdown em seções por heading (`#`, `##`, `###`...).
 * Retorna array de {titulo, linhas}. Texto antes do primeiro heading
 * fica com titulo="".
 */
function dividirSecoes(md: string): SecaoMd[] {
  const linhas = md.split("\n")
  const secoes: SecaoMd[] = []
  let atual: SecaoMd = { titulo: "", linhas: [] }
  for (const linha of linhas) {
    const m = /^(#{1,6})\s+(.+)$/.exec(linha)
    if (m) {
      if (atual.titulo !== "" || atual.linhas.some((l) => l.trim() !== "")) {
        secoes.push(atual)
      }
      atual = { titulo: normalizarRotulo(m[2] ?? ""), linhas: [] }
    } else {
      atual.linhas.push(linha)
    }
  }
  if (atual.titulo !== "" || atual.linhas.some((l) => l.trim() !== "")) {
    secoes.push(atual)
  }
  return secoes
}

/**
 * Encontra a primeira seção cujo título casa com algum dos aliases
 * (normalizados, contains). Retorna null se não encontrar.
 */
function encontrarSecao(secoes: SecaoMd[], aliases: string[]): SecaoMd | null {
  const normalizados = aliases.map(normalizarRotulo)
  for (const secao of secoes) {
    if (normalizados.some((alias) => secao.titulo.includes(alias))) {
      return secao
    }
  }
  return null
}

/**
 * Extrai valor de linha rotulada (`Rótulo: valor` ou `**Rótulo**: valor`).
 * Casa com qualquer alias (case-insensitive, sem acentos). Retorna null
 * se não encontrar ou valor vazio.
 */
function extrairRotulo(linhas: string[], aliases: string[]): string | null {
  const normalizados = aliases.map(normalizarRotulo)
  for (const linha of linhas) {
    // Tenta formato `**Rótulo**: valor` primeiro
    const mBold = /^\*\*(.+?)\*\*\s*:\s*(.+)$/.exec(linha.trim())
    if (mBold) {
      const chave = normalizarRotulo(mBold[1] ?? "")
      const valor = (mBold[2] ?? "").trim()
      if (valor && normalizados.some((a) => chave === a || chave.includes(a) || a.includes(chave))) {
        return valor
      }
    }
    // Tenta formato `Rótulo: valor`
    const mNormal = /^([A-ZÀ-Úa-zà-ú][\wÀ-ú\s\-/().]*?)\s*:\s+(.+)$/.exec(linha.trim())
    if (mNormal) {
      const chave = normalizarRotulo(mNormal[1] ?? "")
      const valor = (mNormal[2] ?? "").trim()
      if (valor && normalizados.some((a) => chave === a || chave.includes(a) || a.includes(chave))) {
        return valor
      }
    }
  }
  return null
}

/**
 * Extrai bullets de uma lista de linhas (`- item`, `* item`, `• item`,
 * `1. item`). Retorna array de strings (já trimadas, sem marcador).
 */
function extrairBullets(linhas: string[]): string[] {
  const resultado: string[] = []
  for (const linha of linhas) {
    const t = linha.trim()
    const m = /^[-*•]\s+(.+)$/.exec(t) ?? /^\d+[.)]\s+(.+)$/.exec(t)
    if (m) {
      const item = (m[1] ?? "").trim()
      if (item) resultado.push(item)
    }
  }
  return resultado
}

/**
 * Trunca lista excedente por corte determinístico preservando ordem.
 * Se a lista tem N itens e o máximo é M, retorna os primeiros M.
 */
function truncarLista<T>(lista: T[], maximo: number): T[] {
  if (lista.length <= maximo) return lista
  return lista.slice(0, maximo)
}

/**
 * Trunca string no limite de caracteres (contrato).
 */
function truncarTexto(texto: string, maximo: number): string {
  if (texto.length <= maximo) return texto
  return texto.slice(0, maximo)
}

/**
 * Carimba contratoVersao=1 e garante campos opcionais.
 */
function montarResponse(
  identidade: PersonalidadeResponseV1["identidade"],
  tom: PersonalidadeResponseV1["tom"],
  regras: PersonalidadeResponseV1["regras"],
  transbordo: PersonalidadeResponseV1["transbordo"],
  correlationId?: string,
  geradoEm?: string,
): PersonalidadeResponseV1 {
  const agora = geradoEm ?? new Date().toISOString()
  return {
    contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
    identidade,
    tom,
    regras,
    transbordo,
    ...(correlationId ? { correlationId: truncarTexto(correlationId, 100) } : {}),
    geradoEm: truncarTexto(agora, 64),
  }
}

/**
 * Lança PersonalidadeContratoError com problemas determinísticos.
 */
function erroContrato(mensagem: string, detalhes: string[]): PersonalidadeContratoError {
  return new PersonalidadeContratoError({
    codigo: "contrato_invalido",
    mensagem,
    versaoEsperada: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
    problemas: [
      {
        code: "custom",
        message: detalhes.join("; "),
        path: [],
      },
    ],
  })
}

// ---------------------------------------------------------------------------
// Parsing de cada documento
// ---------------------------------------------------------------------------

/**
 * Extrai identidade (nome/papel/missao/tracos) do IDENTITY.md.
 * Rótulos aceitos (aliases pt/en): Nome/Name, Papel/Creature/Role,
 * Missão/Mission, Traços/Traits/Vibe.
 * Seção "Traços" também aceita bullets.
 */
function parseIdentity(md: string): PersonalidadeResponseV1["identidade"] {
  const secoes = dividirSecoes(md)
  const linhas = secoes.flatMap((s) => s.linhas)

  const nome = extrairRotulo(linhas, ["nome", "name"]) ?? ""
  const papel = extrairRotulo(linhas, ["papel", "creature", "role"]) ?? ""
  const missao = extrairRotulo(linhas, ["missao", "mission", "missao"]) ?? ""

  // Traços: tenta seção "Traços"/"Traits"/"Vibe" com bullets; senão,
  // rótulo "Traços:" com valores separados por vírgula; senão, fallback.
  let tracos: string[] = []
  const secaoTracos = encontrarSecao(secoes, ["tracos", "traits", "vibe"])
  if (secaoTracos) {
    tracos = extrairBullets(secaoTracos.linhas)
    // Se não houve bullets, tenta rótulo na própria seção
    if (tracos.length === 0) {
      const valorTracos = extrairRotulo(secaoTracos.linhas, ["tracos", "traits", "vibe"])
      if (valorTracos) {
        tracos = valorTracos.split(/[,;]/).map((t) => t.trim()).filter(Boolean)
      }
    }
  }
  if (tracos.length === 0) {
    // Tenta rótulo no documento todo
    const valorTracos = extrairRotulo(linhas, ["tracos", "traits", "vibe"])
    if (valorTracos) {
      tracos = valorTracos.split(/[,;]/).map((t) => t.trim()).filter(Boolean)
    }
  }
  if (tracos.length === 0) {
    tracos = [...TRACOS_FALLBACK]
  }

  // Validação obrigatória
  const problemas: string[] = []
  if (!nome.trim()) problemas.push("identidade.nome ausente ou vazio")
  if (!papel.trim()) problemas.push("identidade.papel ausente ou vazio")
  if (!missao.trim()) problemas.push("identidade.missao ausente ou vazio")
  if (problemas.length > 0) {
    throw erroContrato("Campos obrigatórios de identidade não parseáveis do IDENTITY.md", problemas)
  }

  return {
    nome: truncarTexto(nome.trim(), 120),
    papel: truncarTexto(papel.trim(), 300),
    missao: truncarTexto(missao.trim(), 1000),
    tracos: truncarLista(
      tracos.slice(0, VITRINE_PERSONALIDADE_TRACOS_MAX).map((t) => truncarTexto(t, 120)),
      VITRINE_PERSONALIDADE_TRACOS_MAX,
    ),
  }
}

/**
 * Extrai tom (estilo/formalidade/vocabulario/usarEmojis) do SOUL.md.
 * Rótulos aceitos: Estilo/Style, Formalidade/Formality, Vocabulário/Vocabulary,
 * Emojis/Emojis. Seção "Tom de Voz"/"Tom"/"Tone" também aceita.
 */
function parseSoul(md: string): PersonalidadeResponseV1["tom"] {
  const secoes = dividirSecoes(md)
  const linhas = secoes.flatMap((s) => s.linhas)

  // Estilo: tenta seção "Estilo"/"Style"/"Tom de Voz"/"Tom"/"Tone"; senão,
  // rótulo; senão, primeira linha não-vazia do documento como fallback.
  let estilo = ""
  const secaoEstilo = encontrarSecao(secoes, ["estilo", "style", "tom de voz", "tom", "tone"])
  if (secaoEstilo) {
    const textoSecao = secaoEstilo.linhas.map((l) => l.trim()).filter(Boolean).join(" ")
    if (textoSecao) estilo = textoSecao
  }
  if (!estilo) {
    const valorEstilo = extrairRotulo(linhas, ["estilo", "style"])
    if (valorEstilo) estilo = valorEstilo
  }
  if (!estilo) {
    // Fallback: primeira linha não-vazia, não-rótulo do documento
    for (const linha of linhas) {
      const t = linha.trim()
      if (t && !/^[-*•]/.test(t) && !/:/.test(t)) {
        estilo = t
        break
      }
    }
  }
  if (!estilo) estilo = "Atendimento cordial e direto ao ponto."

  // Formalidade: rótulo ou enum no texto; default 'neutro'
  let formalidade: "informal" | "neutro" | "formal" = "neutro"
  const valorFormalidade = extrairRotulo(linhas, ["formalidade", "formality"])
  if (valorFormalidade) {
    const norm = normalizarRotulo(valorFormalidade)
    if (norm.includes("informal")) formalidade = "informal"
    else if (norm.includes("formal")) formalidade = "formal"
    else formalidade = "neutro"
  }

  // Vocabulário: seção "Vocabulário"/"Vocabulary" com bullets; senão,
  // rótulo com valores separados por vírgula; senão, [].
  let vocabulario: string[] = []
  const secaoVocab = encontrarSecao(secoes, ["vocabulario", "vocabulary"])
  if (secaoVocab) {
    vocabulario = extrairBullets(secaoVocab.linhas)
    if (vocabulario.length === 0) {
      const valorVocab = extrairRotulo(secaoVocab.linhas, ["vocabulario", "vocabulary"])
      if (valorVocab) {
        vocabulario = valorVocab.split(/[,;]/).map((t) => t.trim()).filter(Boolean)
      }
    }
  }
  if (vocabulario.length === 0) {
    const valorVocab = extrairRotulo(linhas, ["vocabulario", "vocabulary"])
    if (valorVocab) {
      vocabulario = valorVocab.split(/[,;]/).map((t) => t.trim()).filter(Boolean)
    }
  }

  // UsarEmojis: rótulo booleano; default false
  let usarEmojis = false
  const valorEmojis = extrairRotulo(linhas, ["emojis", "usar emojis", "emoji"])
  if (valorEmojis) {
    const norm = normalizarRotulo(valorEmojis)
    usarEmojis = norm === "sim" || norm === "true" || norm === "yes" || norm === "1"
  }

  return {
    estilo: truncarTexto(estilo.trim(), 500),
    formalidade,
    vocabulario: truncarLista(
      vocabulario.slice(0, VITRINE_PERSONALIDADE_VOCABULARIO_MAX).map((t) => truncarTexto(t, 120)),
      VITRINE_PERSONALIDADE_VOCABULARIO_MAX,
    ),
    usarEmojis,
  }
}

/**
 * Extrai regras (situacao/acao) e transbordo do AGENTS.md.
 * Regras: seção "Regras"/"Rules" com bullets ou pares "Situação: ... / Ação: ...".
 * Transbordo: seção "Transbordo"/"Escalation"/"Handoff" com condicoes e mensagem.
 */
function parseAgents(md: string): {
  regras: PersonalidadeResponseV1["regras"]
  transbordo: PersonalidadeResponseV1["transbordo"]
} {
  const secoes = dividirSecoes(md)

  // --- Regras ---
  let regras: PersonalidadeResponseV1["regras"] = []
  const secaoRegras = encontrarSecao(secoes, ["regras", "rules", "regra de conduta", "conduta"])
  if (secaoRegras) {
    const bullets = extrairBullets(secaoRegras.linhas)
    if (bullets.length > 0) {
      // Bullets simples: cada um vira regra com situacao="Geral" e acao=bullet
      regras = bullets.slice(0, VITRINE_PERSONALIDADE_REGRAS_MAX).map((b) => ({
        situacao: "Regra geral",
        acao: truncarTexto(b, 1000),
      }))
    } else {
      // Tenta pares "Situação: ... / Ação: ..." em linhas rotuladas
      const linhas = secaoRegras.linhas
      for (let i = 0; i < linhas.length; i++) {
        const linha = linhas[i]?.trim() ?? ""
        const mSituacao = /^situa[cç][aã]o\s*:\s*(.+)$/i.exec(linha)
        if (mSituacao) {
          const situacao = (mSituacao[1] ?? "").trim()
          // Procura "Ação:" na próxima linha não-vazia
          let acao = ""
          for (let j = i + 1; j < linhas.length && j <= i + 3; j++) {
            const proxima = linhas[j]?.trim() ?? ""
            const mAcao = /^a[cç][aã]o\s*:\s*(.+)$/i.exec(proxima)
            if (mAcao) {
              acao = (mAcao[1] ?? "").trim()
              break
            }
          }
          if (situacao && acao) {
            regras.push({
              situacao: truncarTexto(situacao, 500),
              acao: truncarTexto(acao, 1000),
            })
          }
          if (regras.length >= VITRINE_PERSONALIDADE_REGRAS_MAX) break
        }
      }
    }
  }

  // Fallback: se nenhuma regra foi parseada, usa fallback genérico
  if (regras.length === 0) {
    regras = REGRAS_FALLBACK.map((r) => ({
      situacao: truncarTexto(r.situacao, 500),
      acao: truncarTexto(r.acao, 1000),
    }))
  }

  // --- Transbordo ---
  let transbordoAtivo = true // default: ativo se seção não encontrada
  let condicoes: string[] = []
  let mensagem = ""
  const secaoTransbordo = encontrarSecao(secoes, ["transbordo", "escalation", "handoff", "atendimento humano"])
  if (secaoTransbordo) {
    const linhas = secaoTransbordo.linhas
    // Ativo: rótulo "Ativo:" ou inferido pela presença da seção
    const valorAtivo = extrairRotulo(linhas, ["ativo", "active", "enabled"])
    if (valorAtivo) {
      const norm = normalizarRotulo(valorAtivo)
      transbordoAtivo = norm === "sim" || norm === "true" || norm === "yes" || norm === "1"
    }
    // Condições: bullets ou rótulo "Condições:" com valores separados por vírgula
    condicoes = extrairBullets(linhas)
    if (condicoes.length === 0) {
      const valorCond = extrairRotulo(linhas, ["condicoes", "conditions", "condição"])
      if (valorCond) {
        condicoes = valorCond.split(/[,;]/).map((t) => t.trim()).filter(Boolean)
      }
    }
    // Mensagem: rótulo "Mensagem:" ou primeira linha não-vazia não-bullet
    const valorMsg = extrairRotulo(linhas, ["mensagem", "message"])
    if (valorMsg) {
      mensagem = valorMsg
    } else {
      for (const linha of linhas) {
        const t = linha.trim()
        if (t && !/^[-*•]/.test(t) && !/^(ativo|condi)/i.test(t)) {
          mensagem = t
          break
        }
      }
    }
  }

  // Fallbacks determinísticos
  if (condicoes.length === 0) {
    condicoes = [...TRANSBORDO_CONDICOES_FALLBACK]
  }
  if (!mensagem.trim()) {
    mensagem = TRANSBORDO_MENSAGEM_FALLBACK
  }

  return {
    regras: truncarLista(
      regras.map((r) => ({
        situacao: truncarTexto(r.situacao, 500),
        acao: truncarTexto(r.acao, 1000),
      })),
      VITRINE_PERSONALIDADE_REGRAS_MAX,
    ),
    transbordo: {
      ativo: transbordoAtivo,
      condicoes: truncarLista(
        condicoes.slice(0, VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX).map((c) => truncarTexto(c, 500)),
        VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX,
      ),
      mensagem: truncarTexto(mensagem.trim(), 1000),
    },
  }
}

// ---------------------------------------------------------------------------
// Função pública
// ---------------------------------------------------------------------------

/**
 * Converte os três documentos Markdown do Forjador (SOUL/IDENTITY/AGENTS)
 * no objeto-JSON compatível com `personalidadeResponseV1Schema`.
 *
 * Determinístico: mesma entrada (incluindo `geradoEm` opcional) → mesma saída.
 * Sem rede, sem LLM, sem aleatoriedade.
 *
 * @param texts - Os três documentos Markdown do Forjador.
 * @param correlationId - Eco opcional da chave de idempotência (≤100 chars).
 * @param geradoEm - Carimbo ISO opcional (≤64 chars); ausente usa Date.now().
 * @returns Objeto compatível com PersonalidadeResponseV1.
 * @throws PersonalidadeContratoError se identidade.nome/papel/missao não parseáveis.
 */
export function parsePersonalidadeMdParaResponseV1(
  texts: ForjadorPersonaTexts,
  correlationId?: string,
  geradoEm?: string,
): PersonalidadeResponseV1 {
  const identidade = parseIdentity(texts.identity)
  const tom = parseSoul(texts.soul)
  const { regras, transbordo } = parseAgents(texts.agents)
  return montarResponse(identidade, tom, regras, transbordo, correlationId, geradoEm)
}

/**
 * Versão que retorna string JSON (para quem precisa serializar antes da
 * barreira). Mesma semântica de `parsePersonalidadeMdParaResponseV1`.
 */
export function parsePersonalidadeMdParaJsonV1(
  texts: ForjadorPersonaTexts,
  correlationId?: string,
  geradoEm?: string,
): string {
  return JSON.stringify(parsePersonalidadeMdParaResponseV1(texts, correlationId, geradoEm))
}
