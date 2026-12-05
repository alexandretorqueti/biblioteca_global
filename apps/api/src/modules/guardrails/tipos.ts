/**
 * Tipos e constantes compartilhados do módulo de guard-rails (macro #11,
 * tarefa "Guard-rails: faceless e orçamento semanal", subtarefa 1).
 *
 * Este arquivo é a única fonte tipada das políticas inegociáveis:
 *  - `faceless.ts` consome `TERMOS_FACELESS_FALLBACK` (regra de código, não
 *    de confiança: a checagem de fallback acontece mesmo sem /config);
 *  - o resolvedor de `termos-bloqueados.ts` lê sempre a tabela
 *    `configuracoes` do projeto (slug `marketingglobal`), registro
 *    `chave = 'termos_bloqueados'`, `valor` json = array de strings — a
 *    fonte de verdade É o registro; o fallback é semente documentada.
 *  - `semana-iso.ts` produz `JanelaSemanaIso`, a janela [início, fim] usada
 *    pelas somas de orçamento semanal (gasto_atual vs. limite).
 */

/** Slug do projeto dono das configurações de guard-rail. */
export const SLUG_PROJETO_GUARDRAILS = "marketingglobal"

/** Chave do registro de termos bloqueados em `configuracoes`. */
export const CHAVE_CONFIG_TERMOS_BLOQUEADOS = "termos_bloqueados"

/**
 * Fallback documentado da política faceless (REQ-F-009): se o registro
 * `termos_bloqueados` estiver ausente, vazio ou inválido em /config, a
 * checagem destes termos continua valendo — "faceless é regra de código,
 * não de confiança". Quando o registro existe, seus termos são ADITIVOS a
 * esta semente (a fonte de verdade do catálogo configurável é o registro).
 */
export const TERMOS_FACELESS_FALLBACK: readonly string[] = [
  "rosto do fundador",
  "voz do Alexandre",
]

/** Resultado de uma comparação de termo bloqueado no prompt. */
export interface CorrespondenciaFaceless {
  /** Termo como escrito na lista efetiva de bloqueio (config ou fallback). */
  termo: string
  /** Trecho do prompt normalizado que casou com o termo. */
  trecho: string
}

/** Resultado puro da validação faceless pré-geração. */
export interface ResultadoValidacaoFaceless {
  /** `true` quando algum termo da lista efetiva casou com o prompt. */
  bloqueado: boolean
  /** Exatamente os termos casados, na forma original da lista efetiva. */
  termosEncontrados: string[]
  /** Pares termo × trecho casado — rastro para auditoria do bloqueio. */
  correspondencias: CorrespondenciaFaceless[]
}

/** Janela [início, fim] de uma semana ISO para somas de custo/orçamento. */
export interface JanelaSemanaIso {
  /** Identificador canônico, ex.: `2026-W49`. */
  semanaIso: string
  /** Segunda-feira 00:00:00.000 (UTC) — início inclusivo. */
  inicio: Date
  /** Domingo 23:59:59.999 (UTC) — fim inclusivo (usável em BETWEEN). */
  fim: Date
}

/**
 * Leitor do catálogo de termos bloqueados do projeto. A leitura acontece
 * SEMPRE no momento da validação — nenhuma implementação pode cacheiar o
 * valor entre chamadas (editar /config vale sem deploy).
 */
export interface LeitorTermosBloqueados {
  /**
   * `string[]` = registro presente (pode ser vazio);
   * `null` = registro ausente ou valor não-array (usa-se o fallback).
   */
  ler(): Promise<string[] | null>
}

/** Resolvedor do leitor por projeto (produção: ProjectDbFactory + core). */
export interface ResolvedorTermosBloqueados {
  /** `slug` default: `marketingglobal` (SLUG_PROJETO_GUARDRAILS). */
  paraProjeto(slug?: string): Promise<LeitorTermosBloqueados>
}
