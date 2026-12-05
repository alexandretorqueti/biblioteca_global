/**
 * MaquinaFluxoService — máquina de estados da peça (§10) e do brief
 * (FR-01.4) como função PURA (macro #11, tarefa "Painel de produção",
 * subtarefa 1).
 *
 * Sem DB, sem HTTP, sem NestJS além de `@Injectable()`: o kanban
 * (`/producao`, subtarefa seguinte) e o worker chamam este serviço para
 * decidir se uma transição é legal ANTES de escrever; a escrita auditada
 * (audit_log) é responsabilidade de quem persiste. Testes unitários rodam
 * sem nenhuma infraestrutura.
 *
 * ## Máquina da peça (§10)
 *
 * ```
 * fila → gerando → pronta → em_revisao → aprovada → agendada → publicando
 *   → publicada → analisando
 * gerando/em_revisao → falho → (retry | cancelado)
 * publicando → falha_publish → (retry | manual)
 * ```
 *
 * Regras duras (função, não confiança):
 *  - só `aprovada` agenda (`agendada` inacessível de qualquer outro estado,
 *    sem exceção — o retry de publicação não reagenda a peça);
 *  - só `agendada` publica: `publicando` tem exatamente duas entradas —
 *    `agendada` (primeira publicação) e `falha_publish` (retry §10,
 *    continuação da MESMA tentativa de publicação; não é reentrada de
 *    produção). Nenhuma outra origem entra em `publicando`;
 *  - `publicada` é IMUTÁVEL: nenhuma saída é transição válida — correção é
 *    peça derivada (`pecaOrigemId`, artefato `peca/rev_N` intocado). A
 *    progressão "publicada → analisando" do diagrama §10 pertence ao módulo
 *    de analytics (macro #11, tarefa de analytics — fora do escopo desta
 *    máquina de produção): `analisando` é estado terminal nesta matriz e não
 *    tem entrada pelo fluxo de produção;
 *  - recusa em `em_revisao` NÃO é transição: regen é `rev+1` — o pipeline
 *    cria a revisão seguinte (peça derivada com `pecaOrigemId` apontando a
 *    origem), a linha recusada permanece onde está (UC-02);
 *  - a transição para `pronta` exige o guard do checklist §11 espelhado em
 *    `pecas.metadados.checklist` — mesma política do gate de verificação do
 *    orquestrador (`orquestrador/pipelines/verificacao/guarda.ts`, anotada em
 *    `orquestrador.module.ts`); aqui a leitura é puramente sobre os dados
 *    recebidos (sem repo/fila), porque o serviço não toca infraestrutura.
 *
 * ## Cadeia do brief (FR-01.4)
 *
 * ```
 * rascunho → aprovado_geracao → em_producao → concluido | cancelado
 * ```
 *
 * Exatamente a cadeia do §FR-01.4: `cancelado` deriva de `em_producao`;
 * pular etapa (ex.: `rascunho → em_producao`) ou reabrir terminal é
 * inválido. Agentes criam brief como `rascunho` (UC-10) — aprovação de
 * geração é do Admin.
 */
import { Injectable } from "@nestjs/common"
import { lerEspelhoChecklist } from "../orquestrador/pipelines/verificacao/contratos"

// ============================================================================
// Vocabulário de estados (enum canônico de `pecas.status` / `briefs.status`
// — ESPEC-CRUD, fontes schema.ts do projeto; não alterar sem decisão)
// ============================================================================

export const STATUS_PECA = [
  "fila",
  "gerando",
  "pronta",
  "em_revisao",
  "aprovada",
  "agendada",
  "publicando",
  "publicada",
  "analisando",
  "falho",
  "falha_publish",
  "cancelado",
] as const
export type StatusPeca = (typeof STATUS_PECA)[number]

export const STATUS_BRIEF = [
  "rascunho",
  "aprovado_geracao",
  "em_producao",
  "concluido",
  "cancelado",
] as const
export type StatusBrief = (typeof STATUS_BRIEF)[number]

export function ehStatusPeca(valor: string): valor is StatusPeca {
  return (STATUS_PECA as readonly string[]).includes(valor)
}

export function ehStatusBrief(valor: string): valor is StatusBrief {
  return (STATUS_BRIEF as readonly string[]).includes(valor)
}

// ============================================================================
// Resultado e contexto
// ============================================================================

export interface ResultadoValidacao {
  ok: boolean
  /** Legível em pt-BR quando `ok === false`; ausente quando a transição vale. */
  motivo?: string
}

export interface ContextoTransicaoPeca {
  /**
   * `pecas.metadados` da peça no momento da tentativa — necessário apenas
   * quando `para === "pronta"` (guard do checklist §11).
   */
  metadados?: Record<string, unknown> | null
  /**
   * `pecas.rev` corrente. Quando informada, o checklist precisa apontar para
   * esta mesma rev (verificação de rev antiga não libera `pronta`).
   */
  rev?: number
}

// ============================================================================
// Matriz §10 (peça) e FR-01.4 (brief)
// ============================================================================

/**
 * Saídas válidas por estado. Estados terminais têm lista vazia:
 * `publicada` (imutável — correção = peça derivada), `analisando` (terminal
 * nesta matriz; a entrada é escrita pelo módulo de analytics, macro #11),
 * `cancelado`.
 *
 * Retry de `falho` volta para `fila` (o job é re-enfileirado pelo pipeline;
 * `fila → gerando` cuida do resto). Retry de `falha_publish` volta para
 * `publicando`; "manual" (UC-04 — ManualPack, o Admin sobe e cola a URL)
 * aterrissa em `publicada`.
 */
export const TRANSICOES_PECA: Readonly<Record<StatusPeca, readonly StatusPeca[]>> = {
  fila: ["gerando", "cancelado"],
  gerando: ["pronta", "falho", "cancelado"],
  pronta: ["em_revisao"],
  em_revisao: ["aprovada", "falho"],
  aprovada: ["agendada"],
  agendada: ["publicando"],
  publicando: ["publicada", "falha_publish"],
  publicada: [],
  analisando: [],
  falho: ["fila", "cancelado"],
  falha_publish: ["publicando", "publicada"],
  cancelado: [],
}

/** Saídas válidas por estado do brief — cadeia exata do FR-01.4. */
export const TRANSICOES_BRIEF: Readonly<Record<StatusBrief, readonly StatusBrief[]>> = {
  rascunho: ["aprovado_geracao"],
  aprovado_geracao: ["em_producao"],
  em_producao: ["concluido", "cancelado"],
  concluido: [],
  cancelado: [],
}

/**
 * Recusa em `em_revisao` documentada como ação de regeração, não transição:
 * o pipeline cria `rev+1` (peça derivada com `pecaOrigemId`; `peca/rev_N`
 * são imutáveis). Usado como motivo legível quando alguém tenta
 * `em_revisao → fila|gerando` no kanban.
 */
export const REGEN_E_REV_MAIS_1 =
  'recusa em "em_revisao" não é transição: a regeração cria rev+1 ' +
  "(peça derivada com pecaOrigemId; artefatos peca/rev_N são imutáveis) — §10/UC-02"

const MOTIVO_PUBLICADA_IMUTAVEL = (para: string): string =>
  `peça "publicada" é imutável — toda saída é inválida (inclusive "${para}"); ` +
  "correção é peça derivada (pecaOrigemId), nunca transição (regra dura §10)"

// ============================================================================
// Serviço puro
// ============================================================================

@Injectable()
export class MaquinaFluxoService {
  /**
   * Valida a transição `de → para` no kanban de peças (§10).
   *
   * `contexto` é exigido na prática apenas para `para === "pronta"` (guard do
   * checklist §11 em `pecas.metadados.checklist`); para os demais pares é
   * opcional e não altera o veredito da matriz.
   */
  validarTransicaoPeca(
    de: string,
    para: string,
    contexto?: ContextoTransicaoPeca,
  ): ResultadoValidacao {
    if (!ehStatusPeca(de)) {
      return {
        ok: false,
        motivo: `estado atual "${de}" não existe na máquina de estados da peça (§10)`,
      }
    }
    if (!ehStatusPeca(para)) {
      return {
        ok: false,
        motivo: `destino "${para}" não existe na máquina de estados da peça (§10)`,
      }
    }

    const saidas = TRANSICOES_PECA[de]
    if (!saidas.includes(para)) {
      return { ok: false, motivo: this.motivoRecusaPeca(de, para) }
    }

    // Guard do checklist §11: a aresta `gerando → pronta` só passa com
    // verificação OK espelhada em pecas.metadados (mesma política do gate do
    // orquestrador — orquestrador.module.ts / pipelines/verificacao).
    if (para === "pronta") {
      const gate = this.guardarPronta(contexto)
      if (!gate.ok) return gate
    }

    return { ok: true }
  }

  /** Valida a transição `de → para` na cadeia do brief (FR-01.4). */
  validarTransicaoBrief(de: string, para: string): ResultadoValidacao {
    if (!ehStatusBrief(de)) {
      return {
        ok: false,
        motivo: `estado atual "${de}" não existe na cadeia do brief (FR-01.4)`,
      }
    }
    if (!ehStatusBrief(para)) {
      return {
        ok: false,
        motivo: `destino "${para}" não existe na cadeia do brief (FR-01.4)`,
      }
    }

    const saidas = TRANSICOES_BRIEF[de]
    if (!saidas.includes(para)) {
      return { ok: false, motivo: this.motivoRecusaBrief(de, para) }
    }
    return { ok: true }
  }

  /** Saídas válidas do estado (para render de kanban/menu). `null` = estado desconhecido. */
  saidasValidasPeca(de: string): readonly StatusPeca[] | null {
    return ehStatusPeca(de) ? TRANSICOES_PECA[de] : null
  }

  /** Saídas válidas do estado do brief (FR-01.4). `null` = estado desconhecido. */
  saidasValidasBrief(de: string): readonly StatusBrief[] | null {
    return ehStatusBrief(de) ? TRANSICOES_BRIEF[de] : null
  }

  // ----------------------------------------------------------------------------

  /**
   * Guard puro do checklist §11 para a entrada em `pronta`: lê o espelho
   * `pecas.metadados.checklist` com o MESMO leitor do orquestrador
   * (`lerEspelhoChecklist`) — sem rev literal coerente com a peça não há
   * liberação. Sem `contexto.metadados` (ou sem checklist) a transição é
   * bloqueada; `contexto.rev`, quando informada, deve bater com a rev do
   * espelho.
   */
  private guardarPronta(contexto?: ContextoTransicaoPeca): ResultadoValidacao {
    const bruto = contexto?.metadados?.checklist
    const espelho = lerEspelhoChecklist(bruto)
    if (!espelho) {
      return {
        ok: false,
        motivo:
          'transição para "pronta" exige checklist §11 em pecas.metadados ' +
          "(nenhuma verificação registrada) — gate do orquestrador",
      }
    }
    if (!espelho.ok || espelho.itens.some((i) => !i.pass)) {
      return {
        ok: false,
        motivo:
          `checklist §11 reprovado (${espelho.resumo.reprovados.join(", ") || "itens sem pass"}) — ` +
          'sem checklist OK não há entrada em "pronta"',
      }
    }
    if (contexto?.rev !== undefined && espelho.rev !== contexto.rev) {
      return {
        ok: false,
        motivo:
          `checklist registrado para rev ${espelho.rev} ≠ rev corrente ${contexto.rev} — ` +
          'verificação precisa apontar para a rev da peça ("pronta" bloqueada)',
      }
    }
    return { ok: true }
  }

  /** Motivo legível, na ordem: imutabilidade → terminais → regras duras → matriz. */
  private motivoRecusaPeca(de: StatusPeca, para: StatusPeca): string {
    if (de === "publicada") return MOTIVO_PUBLICADA_IMUTAVEL(para)
    if (de === "cancelado") {
      return `"cancelado" é terminal — peça cancelada não reentra na máquina §10 (regenerar é nova solicitação)`
    }
    if (de === "analisando") {
      return (
        '"analisando" é terminal nesta matriz de produção — análise não retrocede estado; ' +
        'a entrada em "analisando" é escrita pelo módulo de analytics, não pelo kanban'
      )
    }
    if (de === "em_revisao" && (para === "fila" || para === "gerando")) {
      return REGEN_E_REV_MAIS_1
    }
    if (para === "agendada") {
      return (
        'regra dura §10: só peça "aprovada" agenda — entrada em "agendada" a partir de ' +
        `"${de}" é inválida`
      )
    }
    if (para === "publicando") {
      return (
        'regra dura §10: só peça "agendada" publica — entrada em "publicando" a partir de ' +
        `"${de}" é inválida (exceção documentada: retry de "falha_publish", §10)`
      )
    }
    if (para === "publicada") {
      return (
        '"publicada" só se alcança de "publicando" (sucesso) ou de "falha_publish" ' +
        `(publicação manual UC-04) — de "${de}" é inválida`
      )
    }
    if (para === "pronta") {
      return (
        '"pronta" é alcançada apenas de "gerando" (verificação concluída na esteira) — ' +
        `de "${de}" não há atalho para aprovação`
      )
    }
    const saidas = TRANSICOES_PECA[de]
    return (
      `transição "${de}" → "${para}" não existe na matriz §10 — saídas válidas de ` +
      `"${de}": ${saidas.length > 0 ? saidas.join(", ") : "(nenhuma)"}`
    )
  }

  /** Motivo legível para o brief: terminais → regra da cadeia → genérico. */
  private motivoRecusaBrief(de: StatusBrief, para: StatusBrief): string {
    if (de === "concluido" || de === "cancelado") {
      return `"${de}" é terminal na cadeia FR-01.4 — brief concluído/cancelado não reabre`
    }
    if (para === "em_producao") {
      return (
        'FR-01.4: brief só entra em "em_producao" a partir de "aprovado_geracao" — ' +
        `"pular aprovação (${de} → em_producao) é inválido`
      )
    }
    if (para === "aprovado_geracao") {
      return (
        'FR-01.4: aprovação de geração só existe a partir de "rascunho" (UC-10) — ' +
        `"${de}" → aprovado_geracao é inválido`
      )
    }
    if (para === "concluido") {
      return (
        '"concluido" deriva de "em_producao" (peças do brief publicadas) — ' +
        `de "${de}" é inválida`
      )
    }
    if (para === "cancelado") {
      return (
        'FR-01.4: "cancelado" é saída de "em_producao" — cancelar de ' +
        `"${de}" não existe na cadeia (rascunho não aprovado sai do fluxo por outra ação)`
      )
    }
    const saidas = TRANSICOES_BRIEF[de]
    return (
      `transição "${de}" → "${para}" não existe na cadeia FR-01.4 — saídas válidas de ` +
      `"${de}": ${saidas.length > 0 ? saidas.join(", ") : "(nenhuma)"}`
    )
  }
}
