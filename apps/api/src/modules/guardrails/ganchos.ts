/**
 * Ganchos pré-geração do orquestrador (macro #11, guard-rails, subtarefa 3 —
 * REQ-F-009 / REQ-F-010 / REQ-F-038).
 *
 * Compõem t1 (`faceless.ts` + `termos-bloqueados.ts`) e t2
 * (`orcamento.service.ts`) no contrato de hook já executado por
 * `pipelines/arte.ts` e `pipelines/carrossel.ts` (token
 * `ORQUESTRADOR_ARTE_GANCHOS`): os pipelines chamam os ganchos ANTES de
 * qualquer escrita de peça/job e antes de qualquer chamada de provider —
 * aqui só bloqueio, auditoria e o alerta de 80% (efeito colateral permitido
 * do t2, emitido pelo próprio serviço).
 *
 * Política codificada (inegociável):
 *  1. `ganchoFacelessPreGeracao` — valida o prompt contra o catálogo efetivo
 *     lido de `configuracoes.chave='termos_bloqueados'` NO MOMENTO da
 *     checagem (sem cache em toda a cadeia: editar /config vale sem deploy,
 *     REQ-F-038) + fallback documentado sempre aplicado (REQ-F-009).
 *     Bloqueio → INSERT em `audit_log` (`acao='pregeracao_bloqueado_faceless'`,
 *     `entidade='briefs'`, payload com briefId/rev/termosEncontrados/máscara
 *     do trecho) e `ErroPreGeracaoArte` com o motivo. Falha na auditoria NÃO
 *     libera a geração: o bloqueio acontece e a falha de escrita é logada.
 *  2. `ganchoOrcamentoPreGeracao` — gate semanal via `avaliarGeracao` com o
 *     `custoEstimadoCentavos` do contexto como ÚNICO número previsto (o
 *     gancho não reconsulta `provedores_modelos`; o estimador do pipeline já
 *     fez isso antes do gancho). Estouro sem confirmação → auditoria
 *     `orcamento_estouro_bloqueado` + erro com detalhamento para o modal
 *     UC-09 (gasto, limite, previsto, percentual). Gasto ≥ 100% → bloqueio
 *     absoluto (`orcamento_esgotado_bloqueado`), sem saída: a confirmação do
 *     Admin da semana não dribla o esgotamento.
 *  3. Confirmação UC-09 (subtarefa 5): o gancho só passa `confirmarEstouro=
 *     true` ao serviço quando a CONFIRMAÇÃO EXPLÍCITA viaje no contexto do
 *     pedido (Admin na sessão → `POST /geracao/solicitar|revisao` com
 *     `confirmarEstouro: true`); nesse caso `avaliarGeracao` grava
 *     `orcamentos.confirmacao_admin=1` + auditoria com o ator da sessão.
 *     Sem confirmação no pedido, o gancho consulta a confirmação já
 *     registrada da semana (`orcamentos.confirmacao_admin=1`, ou trilha de
 *     `orcamento_estouro_confirmado` em `audit_log` quando não há linha da
 *     semana — mesmo padrão de deduplicação do t2) e passa sem reauditar.
 *     Esgotado (≥ 100%) nunca passa: bloqueio absoluto, confirmação não
 *     dribla.
 *
 * Sem Nest aqui: fábricas puras de closure + portas injetadas
 * (`ResolvedorTermosBloqueados`, `OrcamentoSemanalService`,
 * `ResolvedorExecutorOrcamento`). O wiring de produção vive em
 * `guardrails.module.ts` → `orquestrador.module.ts`.
 */
import { Logger } from "@nestjs/common"
import type { ExecutorSql } from "../cofre/cofre-repositorio"
import {
  ErroPreGeracaoArte,
  type ContextoGanchoPreGeracaoArte,
  type GanchoPreGeracaoArte,
} from "../orquestrador/pipelines/arte"
import { validarPromptContraTermosConfig } from "./termos-bloqueados"
import {
  ACAO_AUDIT_CONFIRMACAO_ESTOURO,
  centavosParaReaisTexto,
  ENTIDADE_ORCAMENTOS,
  type CodigoBloqueioOrcamento,
} from "./orcamento"
import type {
  OrcamentoSemanalService,
  ResolvedorExecutorOrcamento,
} from "./orcamento.service"
import {
  SLUG_PROJETO_GUARDRAILS,
  type ResolvedorTermosBloqueados,
} from "./tipos"

// ============================================================================
// Constantes de política/auditoria do pré-geração
// ============================================================================

/** Ator técnico das escritas de auditoria dos ganchos. */
export const ATOR_GUARDRAIL_PREGERACAO = "guardrails:pregeracao"

/** `audit_log.acao` do bloqueio faceless pré-geração (REQ-F-009/038). */
export const ACAO_AUDIT_BLOQUEIO_FACELESS = "pregeracao_bloqueado_faceless"

/** `audit_log.acao` do estouro bloqueado por falta de confirmação (UC-09). */
export const ACAO_AUDIT_BLOQUEIO_ESTOURO = "orcamento_estouro_bloqueado"

/** `audit_log.acao` do bloqueio absoluto a 100% do limite (sem saída). */
export const ACAO_AUDIT_BLOQUEIO_ESGOTADO = "orcamento_esgotado_bloqueado"

/** `audit_log.entidade` do bloqueio faceless (rastro por brief). */
export const ENTIDADE_BRIEFS = "briefs"

// ============================================================================
// SQL estático (mesmo estilo `orcamento.service.ts`; executor do projeto)
// ============================================================================

const SQL_INSERIR_AUDIT = `
  INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
  VALUES (?, ?, ?, ?, ?)`

/** Confirmação de estouro da semana (flag persistida pelo fluxo UC-09). */
const SQL_CONFIRMACAO_DA_SEMANA = `
  SELECT confirmacao_admin FROM orcamentos WHERE semana_iso = ? LIMIT 1`

/**
 * Fallback sem linha `orcamentos`: a confirmação vive só em `audit_log`
 * (mesmo padrão de deduplicação semanal do t2 — `payload.semanaIso` é
 * sempre preenchido pelo serviço ao registrar a confirmação).
 */
const SQL_AUDIT_CONFIRMACAO_DA_SEMANA = `
  SELECT id FROM audit_log
   WHERE acao = ?
     AND entidade = 'orcamentos'
     AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.semanaIso')) = ?
   LIMIT 1`

// ============================================================================
// Erro com motivo/detalhamento (subclass de ErroPreGeracaoArte)
// ============================================================================

/** Motivo do bloqueio pré-geração (discriminante de `detalhes`). */
export type MotivoBloqueioGuardrail = "faceless" | "orcamento_estouro" | "orcamento_esgotado"

export interface DetalhesBloqueioFaceless {
  motivo: "faceless"
  briefId: number
  rev: number
  /** Termos como escritos no catálogo efetivo (config + fallback). */
  termosEncontrados: string[]
  /** Máscara de cada trecho casado (posição/privacidade; o termo já consta acima). */
  trechosMasqueados: string[]
}

export interface DetalhesBloqueioOrcamento {
  motivo: Exclude<MotivoBloqueioGuardrail, "faceless">
  briefId: number
  rev: number
  semanaIso: string
  gastoCentavos: number
  limiteCentavos: number | null
  previstoCentavos: number
  percentual: number | null
  /** `true` = gasto ≥ 100% do limite: bloqueio absoluto, sem confirmação. */
  absoluto: boolean
}

export type DetalhesBloqueioGuardrail = DetalhesBloqueioFaceless | DetalhesBloqueioOrcamento

/**
 * `ErroPreGeracaoArte` com motivo estruturado + detalhamento para o modal
 * UC-09. Subclass: os pipelines tratam `instanceof ErroPreGeracaoArte` sem
 * alteração de contrato e o chamador (fachada/UI) lê `motivo`/`detalhes`
 * sem parsear mensagem.
 */
export class ErroPreGeracaoGuardrail extends ErroPreGeracaoArte {
  constructor(
    message: string,
    readonly motivo: MotivoBloqueioGuardrail,
    readonly detalhes: DetalhesBloqueioGuardrail,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = "ErroPreGeracaoGuardrail"
  }
}

// ============================================================================
// Utilidades puras (exportadas para specs)
// ============================================================================

/**
 * Máscara de um trecho casado: mantém primeiro e último caracteres e troca
 * o miolo por `*` (comprimento preservado). Trechos de até 2 caracteres são
 * totalmente mascarados. A auditoria guarda a máscara — o termo em si, já
 * normalizado, vai em `termosEncontrados`.
 */
export function mascararTrecho(trecho: string): string {
  if (trecho.length <= 2) return "*".repeat(trecho.length)
  const medio = trecho
    .slice(1, -1)
    .replace(/[^\s]/g, "*")
  return `${trecho[0]}${medio}${trecho.slice(-1)}`
}

/** Decisão de orçamento do gancho a partir do resultado puro do t2. */
export type VereditoOrcamentoGancho =
  | { passa: true }
  | { passa: false; codigo: Exclude<CodigoBloqueioOrcamento, null>; absoluto: boolean }

// ============================================================================
// Dependências das fábricas
// ============================================================================

export interface DependenciasGanchoFaceless {
  /** t1: slug → leitor de `termos_bloqueados` (leitura sempre fresca). */
  resolvedorTermos: ResolvedorTermosBloqueados
  /** Executor do banco do projeto (INSERT de auditoria do bloqueio). */
  resolvedorExecutor: ResolvedorExecutorOrcamento
  /** Default `SLUG_PROJETO_GUARDRAILS` (`marketingglobal`). */
  slug?: string
  logger?: Pick<Logger, "error" | "warn">
}

export interface DependenciasGanchoOrcamento {
  /** t2: situação da semana, gate e efeitos colaterais permitidos (alerta 80%). */
  orcamento: OrcamentoSemanalService
  /** Executor do banco do projeto (auditoria de bloqueio + consulta de confirmação). */
  resolvedorExecutor: ResolvedorExecutorOrcamento
  logger?: Pick<Logger, "error" | "warn">
}

export interface DependenciasGanchosPreGeracao
  extends DependenciasGanchoFaceless,
    DependenciasGanchoOrcamento {}

// ============================================================================
// Auditoria (best-effort na ESCRITA; o bloqueio nunca depende dela)
// ============================================================================

async function auditarBloqueio(
  deps: { resolvedorExecutor: ResolvedorExecutorOrcamento; logger?: Pick<Logger, "error" | "warn"> },
  args: {
    projetoId: number
    acao: string
    entidade: string
    entidadeId: number | null
    payload: Record<string, unknown>
  },
): Promise<void> {
  const log = deps.logger ?? new Logger("GuardrailsGanchos")
  try {
    const executor = await deps.resolvedorExecutor.paraProjeto(args.projetoId)
    await executor.execute(SQL_INSERIR_AUDIT, [
      ATOR_GUARDRAIL_PREGERACAO,
      args.acao,
      args.entidade,
      args.entidadeId,
      JSON.stringify(args.payload),
    ])
  } catch (erro) {
    // Fail-closed: sem auditoria escrita o bloqueio VALE mesmo assim — a
    // geração não segue. A falha de escrita fica no log para correção.
    log.error(
      `auditoria '${args.acao}' falhou (brief ${String(args.entidadeId)}): ` +
        (erro instanceof Error ? erro.message : String(erro)),
    )
  }
}

/**
 * A semana já tem confirmação de estouro registrada pelo Admin?
 * (flag `orcamentos.confirmacao_admin`, ou trilha em `audit_log` quando não
 * há linha da semana). Indisponibilidade de leitura = SEM confirmação
 * (fail-closed).
 */
export async function confirmacaoEstouroDaSemana(
  executor: ExecutorSql,
  semanaIso: string,
): Promise<boolean> {
  try {
    const [linhas] = await executor.execute(SQL_CONFIRMACAO_DA_SEMANA, [semanaIso])
    const linha = (linhas as { confirmacao_admin?: unknown }[])[0]
    if (linha && linha.confirmacao_admin !== undefined && linha.confirmacao_admin !== null) {
      return Boolean(linha.confirmacao_admin)
    }
    // Sem linha da semana (ou coluna nula): a confirmação pode viver só na
    // trilha de auditoria escrita pelo serviço no fluxo do modal.
    const [audits] = await executor.execute(SQL_AUDIT_CONFIRMACAO_DA_SEMANA, [
      ACAO_AUDIT_CONFIRMACAO_ESTOURO,
      semanaIso,
    ])
    return (audits as unknown[]).length > 0
  } catch (erro) {
    ;(new Logger("GuardrailsGanchos")).warn(
      `consulta de confirmação de estouro indisponível (semana ${semanaIso}): ` +
        (erro instanceof Error ? erro.message : String(erro)),
    )
    return false
  }
}

// ============================================================================
// Gancho 1 — faceless (REQ-F-009 / REQ-F-038)
// ============================================================================

/**
 * Veto faceless pré-geração: `validarPromptContraTermosConfig` lê o catálogo
 * de /config NO momento (sem cache) e aplica o validador puro t1 (fallback
 * sempre mesclado). Bloqueio → auditoria + `ErroPreGeracaoGuardrail`
 * (`motivo='faceless'`) antes de QUALQUER escrita do pipeline.
 */
export function criarGanchoFacelessPreGeracao(
  deps: DependenciasGanchoFaceless,
): GanchoPreGeracaoArte {
  return async (ctx: ContextoGanchoPreGeracaoArte) => {
    const leitor = await deps.resolvedorTermos.paraProjeto(
      deps.slug ?? SLUG_PROJETO_GUARDRAILS,
    )
    const veredito = await validarPromptContraTermosConfig(ctx.prompt, leitor)
    if (!veredito.bloqueado) return undefined

    const trechosMasqueados = veredito.correspondencias.map((correspondencia) =>
      mascararTrecho(correspondencia.trecho),
    )
    const termosEncontrados = [...veredito.termosEncontrados]
    await auditarBloqueio(deps, {
      projetoId: ctx.projetoId,
      acao: ACAO_AUDIT_BLOQUEIO_FACELESS,
      entidade: ENTIDADE_BRIEFS,
      entidadeId: ctx.briefId,
      payload: {
        briefId: ctx.briefId,
        rev: ctx.rev,
        termosEncontrados,
        trechosMasqueados,
      },
    })
    throw new ErroPreGeracaoGuardrail(
      `política faceless: prompt vetado pré-geração (termos: ${termosEncontrados.join(", ")})`,
      "faceless",
      {
        motivo: "faceless",
        briefId: ctx.briefId,
        rev: ctx.rev,
        termosEncontrados,
        trechosMasqueados,
      },
    )
  }
}

// ============================================================================
// Gancho 2 — orçamento semanal (REQ-F-010 / UC-09)
// ============================================================================

/**
 * Gate de orçamento pré-geração: usa o serviço t2 com o custo estimado do
 * contexto como único previsto (sem reconsultar `provedores_modelos`). O
 * serviço resolve gasto/limite da semana ISO, sincroniza `gasto_atual` e emite
 * o alerta de 80% (efeitos colaterais permitidos). Bloqueios:
 *  - estouro previsto sem confirmação → `orcamento_estouro_bloqueado` +
 *    detalhamento para o modal (gasto, limite, previsto, percentual);
 *  - gasto ≥ 100% → `orcamento_esgotado_bloqueado`, absoluto (a confirmação
 *    registrada da semana NÃO dribla).
 */
export function criarGanchoOrcamentoPreGeracao(
  deps: DependenciasGanchoOrcamento,
): GanchoPreGeracaoArte {
  return async (ctx: ContextoGanchoPreGeracaoArte) => {
    const avaliacao = await deps.orcamento.avaliarGeracao(ctx.projetoId, {
      // O ÚNICO número previsto é o custo estimado já resolvido pelo
      // pipeline no contexto — o gancho não reconsulta providers.
      previstoCentavos: ctx.custoEstimadoCentavos,
      // UC-09 (t5): a confirmação é do Admin NA SESSÃO — o gancho apenas
      // transporta o flag explícito do pedido (nunca confirma por conta
      // própria; ausente = false). Confirmado, `avaliarGeracao` grava
      // `confirmacao_admin` + auditoria com o ator informado.
      confirmarEstouro: ctx.confirmarEstouro === true,
      ator: ctx.confirmarEstouroAtor,
    })
    if (avaliacao.decisao !== "bloqueado") return undefined

    const situacao = avaliacao.situacao
    const absoluto = situacao.esgotado
    if (!absoluto) {
      const executor = await deps.resolvedorExecutor.paraProjeto(ctx.projetoId)
      if (await confirmacaoEstouroDaSemana(executor, situacao.semanaIso)) {
        return undefined
      }
    }

    const acao = absoluto
      ? ACAO_AUDIT_BLOQUEIO_ESGOTADO
      : ACAO_AUDIT_BLOQUEIO_ESTOURO
    const payload = {
      briefId: ctx.briefId,
      rev: ctx.rev,
      semanaIso: situacao.semanaIso,
      gastoCentavos: situacao.gastoCentavos,
      limiteCentavos: situacao.limiteCentavos,
      previstoCentavos: situacao.previstoCentavos,
      percentual: situacao.percentual,
      origemLimite: situacao.origemLimite,
      absoluto,
    }
    await auditarBloqueio(deps, {
      projetoId: ctx.projetoId,
      acao,
      entidade: ENTIDADE_ORCAMENTOS,
      entidadeId: null,
      payload,
    })

    const limiteTexto =
      situacao.limiteCentavos === null
        ? "sem limite definido"
        : centavosParaReaisTexto(situacao.limiteCentavos)
    const mensagem = absoluto
      ? `orçamento semanal esgotado: gasto ${centavosParaReaisTexto(
          situacao.gastoCentavos,
        )} de ${limiteTexto} — bloqueio sem confirmação disponível`
      : `orçamento semanal: gasto ${centavosParaReaisTexto(
          situacao.gastoCentavos,
        )} de ${limiteTexto} (${String(situacao.percentual ?? 0)}%) + previsto ` +
        `${centavosParaReaisTexto(situacao.previstoCentavos)} exige confirmação do Admin`

    throw new ErroPreGeracaoGuardrail(
      mensagem,
      absoluto ? "orcamento_esgotado" : "orcamento_estouro",
      {
        motivo: absoluto ? "orcamento_esgotado" : "orcamento_estouro",
        briefId: ctx.briefId,
        rev: ctx.rev,
        semanaIso: situacao.semanaIso,
        gastoCentavos: situacao.gastoCentavos,
        limiteCentavos: situacao.limiteCentavos,
        previstoCentavos: situacao.previstoCentavos,
        percentual: situacao.percentual,
        absoluto,
      },
    )
  }
}

// ============================================================================
// Composição (ordem contratual)
// ============================================================================

/**
 * Lista de ganchos na ordem do contrato: faceless PRIMEIRO (veto de
 * conteúdo sem nenhum efeito colateral de orçamento), orçamento depois (só
 * roda se o prompt passou). É o valor do token `ORQUESTRADOR_ARTE_GANCHOS`.
 */
export function criarGanchosPreGeracao(
  deps: DependenciasGanchosPreGeracao,
): GanchoPreGeracaoArte[] {
  return [
    criarGanchoFacelessPreGeracao(deps),
    criarGanchoOrcamentoPreGeracao(deps),
  ]
}
