/**
 * Orçamento semanal ISO — parte PURA (macro #11, guard-rails, subtarefa 2 —
 * REQ-F-010 / UC-09).
 *
 * Sem I/O, sem DI, sem Nest: o que este arquivo decide, o serviço persiste.
 * Políticas inegociáveis codificadas aqui:
 *  - gasto ≥ 80% do limite → alerta (idempotente por semana — o serviço
 *    guarda o registro em `orcamentos.alertas` / `audit_log`);
 *  - gasto + previsto > limite, com gasto < 100% → estouro exige
 *    confirmação explícita do Admin (`permitido_com_confirmacao`);
 *  - gasto ≥ 100% do limite → bloqueio absoluto; confirmação NÃO dribla;
 *  - sem limite (linha `orcamentos` da semana ausente E
 *    `configuracoes.chave='limite_orcamento_semanal_centavos'` ausente) →
 *    operação segue sem limite, mas a lacuna é registrada no payload de
 *    auditoria pelo serviço — nunca silenciosa.
 *
 * Tudo em centavos (inteiros, sem float — REQ-D-005). Comparação de 80%
 * por multiplicação inteira (`gasto*100 >= limite*80`), sem erro de
 * arredondamento de divisão.
 */
import type { JanelaSemanaIso } from "./tipos"

// ============================================================================
// Constantes da política
// ============================================================================

/** Chave do limite semanal de fallback em `configuracoes` (REQ-F-010). */
export const CHAVE_CONFIG_LIMITE_ORCAMENTO = "limite_orcamento_semanal_centavos"

/** Limiar de alerta do orçamento (UC-09: alerta em 80% do limite). */
export const LIMIAR_ALERTA_PERCENTUAL = 80

/** `acao` do alerta de 80% em `audit_log` e `tipo` em `orcamentos.alertas`. */
export const ACAO_AUDIT_ALERTA_80 = "orcamento_alerta_80"

/** `acao` da confirmação de estouro do Admin em `audit_log`. */
export const ACAO_AUDIT_CONFIRMACAO_ESTOURO = "orcamento_estouro_confirmado"

/** `acao` da lacuna "sem limite definido" em `audit_log` (nunca silencioso). */
export const ACAO_AUDIT_LACUNA_SEM_LIMITE = "orcamento_sem_limite"

/** Ator técnico das escritas de auditoria geradas pelo próprio guard-rail. */
export const ATOR_GUARDRAIL_ORCAMENTO = "guardrails:orcamento"

/** Entidade registrada nas auditorias de orçamento. */
export const ENTIDADE_ORCAMENTOS = "orcamentos"

// ============================================================================
// Tipos
// ============================================================================

/** Situação resolvida da semana (formato do escopo da subtarefa). */
export interface SituacaoOrcamento {
  /** Identificador canônico da semana, ex.: `2026-W49`. */
  semanaIso: string
  /** Limite efetivo da semana; `null` = sem limite definido (lacuna). */
  limiteCentavos: number | null
  /** Gasto da semana = SUM(jobs.custo_real_centavos) com `fim` na janela. */
  gastoCentavos: number
  /** Custo previsto da solicitação em avaliação (0 quando não informado). */
  previstoCentavos: number
  /** `gasto/limite` em % (floor); `null` sem limite. */
  percentual: number | null
  /** `true` quando gasto ≥ 80% do limite (condição; a emissão é idempotente). */
  alerta80: boolean
  /** `true` quando gasto + previsto > limite com gasto < 100%. */
  estouroPrevisto: boolean
  /** `true` quando gasto ≥ 100% do limite — bloqueio absoluto. */
  esgotado: boolean
  /** Derivado: `limiteCentavos === null` — lacuna registrada, nunca calada. */
  semLimite: boolean
  /** De onde veio o limite efetivo (auditoria/rastreabilidade). */
  origemLimite: OrigemLimite
}

/** Prioridade de resolução do limite: linha da semana > config > nada. */
export type OrigemLimite = "linha_orcamentos" | "configuracoes" | "nenhuma"

/** Decisão de gate para uma geração com custo previsto. */
export type DecisaoGeracao = "permitido" | "permitido_com_confirmacao" | "bloqueado"

/** Código de bloqueio (estouro exige confirmação; esgotado é absoluto). */
export type CodigoBloqueioOrcamento = "orcamento_estouro" | "orcamento_esgotado" | null

export interface DecisaoOrcamento {
  decisao: DecisaoGeracao
  codigo: CodigoBloqueioOrcamento
}

/** Entrada persistida em `orcamentos.alertas` (json). */
export interface RegistroAlerta {
  tipo: string
  semanaIso: string
  em: string
  percentual?: number | null
  gastoCentavos?: number
  limiteCentavos?: number | null
  [campo: string]: unknown
}

// ============================================================================
// Validação/coerção de centavos (inteiros não-negativos)
// ============================================================================

/**
 * Valor vindo do driver (`int unsigned` costuma chegar number; json pode
 * trazer string) → centavos inteiros. `null` para ausente/inválido/negativo/
 * não-inteiro — o chamador decide se é erro ou lacuna.
 */
export function comoCentavos(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null
  let bruto = valor
  if (typeof bruto === "string") {
    const texto = bruto.trim()
    if (!texto) return null
    bruto = Number(texto)
  }
  if (typeof bruto !== "number" || !Number.isSafeInteger(bruto)) return null
  return bruto >= 0 ? bruto : null
}

/** Centavos obrigatórios (input de previsto): rejeita inválidos com erro claro. */
export function validarCentavos(nome: string, valor: unknown): number {
  const centavos = comoCentavos(valor)
  if (centavos === null) {
    throw new Error(
      `${nome} deve ser um inteiro não-negativo de centavos (recebeu: ${String(valor)})`,
    )
  }
  return centavos
}

/**
 * `%` inteiro (floor) do gasto sobre o limite. Casos-limite documentados:
 *  - limite ausente → `null` (sem percentual);
 *  - limite 0 → 0 se nada foi gasto, 100 caso contrário (orçamento zero já
 *    está esgotado por definição: `gasto ≥ 0 ≥ limite`).
 */
export function percentualDe(gastoCentavos: number, limiteCentavos: number | null): number | null {
  if (limiteCentavos === null) return null
  if (limiteCentavos === 0) return gastoCentavos <= 0 ? 0 : 100
  return Math.floor((gastoCentavos * 100) / limiteCentavos)
}

// ============================================================================
// Resolução pura da situação da semana
// ============================================================================

export interface EntradaSituacao {
  semanaIso: string
  /** Limite efetivo já resolvido (linha > config > null); undefined = null. */
  limiteCentavos?: number | null
  /** Gasto apurado da semana (SUM dos jobs com fim na janela). */
  gastoCentavos: number
  /** Custo previsto da solicitação em avaliação (opcional; default 0). */
  previstoCentavos?: number | null
}

/**
 * Situação da semana a partir de números já lidos do banco — nenhuma
 * consulta aqui. É a "conferência por construção": quem chama garante que
 * `gastoCentavos` veio de SUM(custo_real_centavos) na janela ISO.
 */
export function calcularSituacao(entrada: EntradaSituacao): SituacaoOrcamento {
  const limite = entrada.limiteCentavos ?? null
  const gasto = validarCentavos("gastoCentavos", entrada.gastoCentavos)
  const previsto = validarCentavos(
    "previstoCentavos",
    entrada.previstoCentavos ?? 0,
  )

  const semLimite = limite === null
  const alerta80 = !semLimite && gasto * 100 >= limite! * LIMIAR_ALERTA_PERCENTUAL
  const esgotado = !semLimite && gasto >= limite!
  // Estouro "previsto" é o intervalo entre o alerta e o esgotamento:
  // ainda há limite a respeitar (gasto < 100%), mas a soma passaria dele.
  const estouroPrevisto =
    !semLimite && !esgotado && gasto + previsto > limite!

  return {
    semanaIso: entrada.semanaIso,
    limiteCentavos: limite,
    gastoCentavos: gasto,
    previstoCentavos: previsto,
    percentual: percentualDe(gasto, limite),
    alerta80,
    estouroPrevisto,
    esgotado,
    semLimite,
    origemLimite: semLimite ? "nenhuma" : "linha_orcamentos",
  }
}

/**
 * Gate puro para uma geração: o que o serviço aplica e audita, a partir do
 * veredito abaixo.
 *
 * Ordem de precedência (UC-09):
 *  1. esgotado (gasto ≥ 100%) → bloqueio absoluto, `confirmarEstouro` NÃO
 *     dribla;
 *  2. estouro previsto (gasto + previsto > limite, gasto < 100%) → só passa
 *     com confirmação explícita do Admin (`permitido_com_confirmacao`);
 *  3. demais casos → `permitido` (inclusive sem limite definido — a lacuna
 *     é registrada em auditoria pelo serviço, não bloqueia a operação).
 */
export function decidirGeracao(
  situacao: SituacaoOrcamento,
  confirmarEstouro = false,
): DecisaoOrcamento {
  if (situacao.esgotado) {
    return { decisao: "bloqueado", codigo: "orcamento_esgotado" }
  }
  if (situacao.estouroPrevisto) {
    if (confirmarEstouro) {
      return { decisao: "permitido_com_confirmacao", codigo: null }
    }
    return { decisao: "bloqueado", codigo: "orcamento_estouro" }
  }
  return { decisao: "permitido", codigo: null }
}

// ============================================================================
// Parsing de `configuracoes.valor` e `orcamentos.alertas`
// ============================================================================

/**
 * `configuracoes.valor` (json) → centavos do limite de fallback. mysql2 pode
 * entregar número pronto ou string; aceita os dois. Qualquer outro formato
 * (negativo, decimal, objeto, ausente) → `null` (lacuna documentada — o
 * serviço registra, nunca silencia).
 */
export function extrairLimiteCentavos(valor: unknown): number | null {
  let bruto = valor
  if (typeof bruto === "string") {
    const texto = bruto.trim()
    if (!texto) return null
    // json nu de número chega como "20000"; rejeita texto não-numérico.
    if (!/^\d+$/.test(texto)) return null
    bruto = Number(texto)
  }
  return comoCentavos(bruto)
}

/**
 * `orcamentos.alertas` (json; pode vir array pronto ou string) → lista de
 * registros. Não-array/inválido → `[]` (nunca lança; a escrita subsequente
 * compõe sobre o que for legível).
 */
export function extrairAlertas(valor: unknown): RegistroAlerta[] {
  let bruto = valor
  if (typeof bruto === "string") {
    try {
      bruto = JSON.parse(bruto)
    } catch {
      return []
    }
  }
  if (!Array.isArray(bruto)) return []
  return bruto.filter(
    (item): item is RegistroAlerta =>
      !!item && typeof item === "object" && typeof (item as RegistroAlerta).tipo === "string",
  )
}

/** O alerta de 80% já foi registrado na semana (deduplicação do push)? */
export function alerta80JaRegistrado(alertas: unknown): boolean {
  return extrairAlertas(alertas).some((registro) => registro.tipo === ACAO_AUDIT_ALERTA_80)
}

/**
 * Composição pura do novo valor de `orcamentos.alertas`: mantém os registros
 * legíveis existentes e acrescenta `novoRegistro` (uma entrada por evento —
 * o serviço só chama quando a deduplicação atesta que ainda não há).
 */
export function comporAlertas(
  alertas: unknown,
  novoRegistro: RegistroAlerta,
): RegistroAlerta[] {
  return [...extrairAlertas(alertas), novoRegistro]
}

// ============================================================================
// Formatação e utilidades de janela
// ============================================================================

/** Centavos → texto BRL determinístico para corpo de notificação ("R$ 160,00"). */
export function centavosParaReaisTexto(centavos: number): string {
  const valor = comoCentavos(centavos)
  if (valor === null) throw new Error(`centavos inválido: ${String(centavos)}`)
  return `R$ ${(valor / 100).toFixed(2).replace(".", ",")}`
}

/** `datetime` mysql2-friendly (mesmo formato do repositório do orquestrador). */
export function paraMysqlDateTime(data: Date): string {
  return data.toISOString().slice(0, 19).replace("T", " ")
}

/** Parâmetros [início, fim] da janela ISO para `fim BETWEEN ? AND ?`. */
export function paramsJanelaMysql(janela: JanelaSemanaIso): [string, string] {
  return [paraMysqlDateTime(janela.inicio), paraMysqlDateTime(janela.fim)]
}
