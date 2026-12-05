/**
 * Gate pré-adapter do worker (macro #11, guard-rails, subtarefa 4 —
 * REQ-F-009 / REQ-F-010 / REQ-F-038).
 *
 * Cobre o vão deixado pelos ganchos de arte/carrossel (t3): os pipelines de
 * arte e carrossel executam `criarGanchosPreGeracao` no ENFILEIRAMENTO, mas
 * os jobs da cadeia de vídeo (roteiro / imagem B-roll / tts / render /
 * verificacao) chegam a `OrquestradorWorker.executar()` sem nenhum validador
 * pré-provider. Aqui vive a interface injetável que fecha esse vão:
 *
 *  - `ORQUESTRADOR_GUARDRAILS` (token Nest) → `GuardrailsPreAdapterWorker`;
 *  - default NO-OP (`GUARDRAILS_PRE_ADAPTER_NOOP`): specs existentes de
 *    worker/pipeline constroem o worker sem o token e mantêm 100% do
 *    comportamento atual;
 *  - bloqueio → `BloqueioGuardrailWorkerError` com motivo canônico; o worker
 *    converte no padrão de erro da fila (`FalhaPermanenteError` → job
 *    'falho' com o motivo nos logs; a fila nunca trava).
 *
 * Política (núcleo de t3, mesmos códigos de auditoria):
 *  1. Discriminador: jobs COM meta de pipeline de arte OU carrossel
 *     (`lerMetaPipelineArte` / `lerMetaPipelineCarrossel`) já foram
 *     validados pelo pipeline no enfileiramento → o worker NÃO re-valida
 *     (nenhuma auditoria/alerta duplicado).
 *  2. Faceless primeiro: valida o texto-base E o `prompt_final` da tentativa
 *     (variação de retry inclusa) contra o catálogo efetivo de
 *     `configuracoes.termos_bloqueados` lido NO momento (REQ-F-038) +
 *     fallback sempre aplicado (REQ-F-009). Bloqueio → INSERT `audit_log`
 *     (`acao='pregeracao_bloqueado_faceless'`, entidade `briefs`) e veto.
 *  3. Orçamento depois: gate semanal via `avaliarGeracao` com o custo
 *     estimado do job como previsto (o serviço mantém o alerta de 80%
 *     idempotente). A confirmação de estouro (UC-09) viaja NA ENTRADA DO
 *     JOB (`meta.guardrails.confirmarEstouro`, gravada pela fachada no
 *     enfileiramento) — nunca é deduzida de estado global; gasto ≥ 100% do
 *     limite bloqueia SEM saída, mesmo com a flag marcada.
 *  4. Falha de leitura/infraestrutura NO gate não libera o provider: o erro
 *    sobe para a política de retry da fila (fail-closed por construção).
 */
import { Logger } from "@nestjs/common"
import { SQL_INSERIR_AUDIT_LOG } from "../../common/logs/audit-sql"
import { validarFaceless } from "../guardrails/faceless"
import {
  ACAO_AUDIT_BLOQUEIO_ESGOTADO,
  ACAO_AUDIT_BLOQUEIO_ESTOURO,
  ACAO_AUDIT_BLOQUEIO_FACELESS,
  ATOR_GUARDRAIL_PREGERACAO,
  ENTIDADE_BRIEFS,
  mascararTrecho,
} from "../guardrails/ganchos"
import {
  centavosParaReaisTexto,
  ENTIDADE_ORCAMENTOS,
} from "../guardrails/orcamento"
import type {
  OrcamentoSemanalService,
  ResolvedorExecutorOrcamento,
} from "../guardrails/orcamento.service"
import {
  SLUG_PROJETO_GUARDRAILS,
  type ResolvedorTermosBloqueados,
} from "../guardrails/tipos"
import {
  CHAVE_META_PIPELINE,
  lerMetaPipelineArte,
} from "./pipelines/arte"
import { lerMetaPipelineCarrossel } from "./pipelines/carrossel"

// ============================================================================
// Token + contrato injetável
// ============================================================================

/** Token Nest do gate pré-adapter do worker (default no-op via @Optional). */
export const ORQUESTRADOR_GUARDRAILS = Symbol("ORQUESTRADOR_GUARDRAILS")

/** Argumentos de uma avaliação pré-adapter de um job em execução. */
export interface GuardrailsPreAdapterArgs {
  projetoId: number
  jobId: number
  jobTipo: string | null
  /** Execução em curso (1 = primeira; 2/3 = retries com variação). */
  attempt: number
  rev: number | null
  /** Prompt original da linha do job. */
  promptBase: string
  /** `prompt_final` da tentativa corrente (variação determinística inclusa). */
  promptFinalTentativa: string
  /** Parâmetros de geração salvos pelo EnfileiradorService (`logs.entrada`). */
  entradaBase: Record<string, unknown>
  /** Custo estimado da linha (centavos) — o ÚNICO número previsto do gate. */
  custoEstimadoCentavos: number | null
}

/** Gate injetável do worker: `avaliar` resolve ou lança o bloqueio. */
export interface GuardrailsPreAdapterWorker {
  /**
   * Resolve silenciosamente quando o job pode chamar o provider; lança
   * `BloqueioGuardrailWorkerError` quando a política veta. Jobs marcados
   * pelo pipeline de arte/carrossel são ignorados (já validados na origem).
   */
  avaliar(args: GuardrailsPreAdapterArgs): Promise<void>
}

/** Default do token: no-op puro — nenhum comportamento fora do escopo. */
export const GUARDRAILS_PRE_ADAPTER_NOOP: GuardrailsPreAdapterWorker = {
  avaliar: async () => undefined,
}

// ============================================================================
// Erro de bloqueio com código canônico
// ============================================================================

/** Motivos do bloqueio pré-adapter (citados nos logs do job). */
export type MotivoBloqueioGuardrailWorker =
  | "faceless_termo"
  | "orcamento_estouro"
  | "orcamento_esgotado"

export interface DetalhesBloqueioGuardrailWorker {
  jobId: number
  jobTipo: string | null
  attempt: number
  [campo: string]: unknown
}

/**
 * Veto de guard-rail ANTES de qualquer chamada de provider. O worker o
 * converte em `FalhaPermanenteError` (padrão de erro da fila): job vai a
 * 'falho' com a mensagem (que cita o motivo) nos logs, sem gastar retry.
 */
export class BloqueioGuardrailWorkerError extends Error {
  constructor(
    message: string,
    readonly motivo: MotivoBloqueioGuardrailWorker,
    readonly detalhes: DetalhesBloqueioGuardrailWorker,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = "BloqueioGuardrailWorkerError"
  }
}

// ============================================================================
// Leitura da meta do job (purezas exportadas para specs)
// ============================================================================

/**
 * `true` quando o job carrega meta do pipeline de ARTE ou de CARROSSEL —
 * esses fluxos já executaram os ganchos de t3 no enfileiramento, então o
 * worker não re-valida (sem duplicar auditoria/alerta). Job de vídeo
 * (origem "video") ou job sem meta NÃO é marcado → passa pelo gate.
 */
export function jobMarcadoPorPipelineGated(
  entrada: Record<string, unknown> | null | undefined,
): boolean {
  return (
    lerMetaPipelineArte(entrada) !== null || lerMetaPipelineCarrossel(entrada) !== null
  )
}

/** Flag de guard-rail que viaja na entrada do job. */
export interface GuardrailsDoJob {
  /** Confirmação de estouro do Admin (UC-09) gravada pela fachada. */
  confirmarEstouro: boolean
}

/**
 * Lê `guardrails` da entrada do job: primeiro dentro da meta de pipeline
 * (`entrada.pipeline.guardrails` — contrato da fachada no enfileiramento),
 * depois direto na entrada (`entrada.guardrails`, jobs sem meta). Ausente ou
 * não-objeto → `null` (sem flag = SEM confirmação; nunca se deduz de estado
 * global).
 */
export function lerGuardrailsDoJob(
  entrada: Record<string, unknown> | null | undefined,
): GuardrailsDoJob | null {
  const candidatos: unknown[] = [entrada?.[CHAVE_META_PIPELINE], entrada]
  for (const bruto of candidatos) {
    if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) continue
    const guardrails = (bruto as Record<string, unknown>).guardrails
    if (!guardrails || typeof guardrails !== "object" || Array.isArray(guardrails)) {
      continue
    }
    return {
      confirmarEstouro:
        (guardrails as Record<string, unknown>).confirmarEstouro === true,
    }
  }
  return null
}

/** `briefId` auditável do job: meta de pipeline > entrada direta > null. */
export function briefIdDoJob(
  entrada: Record<string, unknown> | null | undefined,
): number | null {
  const meta = entrada?.[CHAVE_META_PIPELINE]
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const id = (meta as Record<string, unknown>).briefId
    if (typeof id === "number" && Number.isInteger(id) && id > 0) return id
  }
  const direto = entrada?.briefId
  if (typeof direto === "number" && Number.isInteger(direto) && direto > 0) {
    return direto
  }
  return null
}

// ============================================================================
// Implementação real (núcleo t3 recomposto para o worker)
// ============================================================================

export interface DependenciasGuardrailsWorker {
  /** t1: slug → leitor de `termos_bloqueados` (leitura sempre fresca). */
  resolvedorTermos: ResolvedorTermosBloqueados
  /** t2: situação da semana, gate e alerta de 80% (idempotente). */
  orcamento: OrcamentoSemanalService
  /** Executor do banco do projeto (INSERT de auditoria dos bloqueios). */
  resolvedorExecutor: ResolvedorExecutorOrcamento
  /** Default `SLUG_PROJETO_GUARDRAILS` (`marketingglobal`). */
  slug?: string
  logger?: Pick<Logger, "error" | "warn">
}

/**
 * INSERT de auditoria do gate — SQL canônico compartilhado (extraído para
 * `common/logs/audit-sql.ts` na subtarefa 6; mesma string, mesmo contrato
 * append-only). Falha de escrita NÃO libera a geração (fail-closed).
 */

/**
 * Bloqueio do gate → INSERT em `audit_log` com os MESMOS códigos de t3
 * (`pregeracao_bloqueado_faceless` / `orcamento_estouro_bloqueado` /
 * `orcamento_esgotado_bloqueado`). Fail-closed: falha de escrita de
 * auditoria NÃO libera a geração — fica no log e o veto vale.
 */
async function auditarBloqueioWorker(
  deps: DependenciasGuardrailsWorker,
  args: {
    projetoId: number
    acao: string
    entidade: string
    entidadeId: number | null
    payload: Record<string, unknown>
  },
): Promise<void> {
  const log = deps.logger ?? new Logger("GuardrailsWorker")
  try {
    const executor = await deps.resolvedorExecutor.paraProjeto(args.projetoId)
    await executor.execute(SQL_INSERIR_AUDIT_LOG, [
      ATOR_GUARDRAIL_PREGERACAO,
      args.acao,
      args.entidade,
      args.entidadeId,
      JSON.stringify(args.payload),
    ])
  } catch (erro) {
    log.error(
      `auditoria '${args.acao}' do gate pré-adapter falhou (job ` +
        `${String(args.payload.jobId)}): ${erro instanceof Error ? erro.message : String(erro)}`,
    )
  }
}

function centavosValidos(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null
}

/**
 * Fábrica do gate real do worker: mesma ordem contratual de t3 (faceless
 * primeiro, orçamento depois) sobre o prompt/prompt_final da tentativa e o
 * custo estimado da linha. Composição SEM Nest (closures + portas), igual
 * `ganchos.ts`; o wiring de produção vive em `orquestrador.module.ts`.
 */
export function criarGuardrailsPreAdapterWorker(
  deps: DependenciasGuardrailsWorker,
): GuardrailsPreAdapterWorker {
  const avaliarFaceless = async (
    args: GuardrailsPreAdapterArgs,
  ): Promise<{ bloqueado: boolean }> => {
    const leitor = await deps.resolvedorTermos.paraProjeto(
      deps.slug ?? SLUG_PROJETO_GUARDRAILS,
    )
    // Catálogo lido UMA vez no momento da checagem (REQ-F-038) e aplicado a
    // texto-base e prompt_final da tentativa (variação de retry inclusa).
    const termosConfig = await leitor.ler()
    const alvos = Array.from(
      new Set(
        [args.promptBase, args.promptFinalTentativa]
          .map((p) => (typeof p === "string" ? p : ""))
          .filter((p) => p.trim().length > 0),
      ),
    )
    const termosEncontrados = new Set<string>()
    const correspondencias: string[] = []
    for (const alvo of alvos) {
      const veredito = validarFaceless(alvo, termosConfig)
      if (!veredito.bloqueado) continue
      for (const termo of veredito.termosEncontrados) termosEncontrados.add(termo)
      for (const c of veredito.correspondencias) {
        correspondencias.push(`${c.termo}→${mascararTrecho(c.trecho)}`)
      }
    }
    if (termosEncontrados.size === 0) return { bloqueado: false }

    const termos = [...termosEncontrados]
    await auditarBloqueioWorker(deps, {
      projetoId: args.projetoId,
      acao: ACAO_AUDIT_BLOQUEIO_FACELESS,
      entidade: ENTIDADE_BRIEFS,
      entidadeId: briefIdDoJob(args.entradaBase),
      payload: {
        jobId: args.jobId,
        jobTipo: args.jobTipo,
        attempt: args.attempt,
        rev: args.rev,
        origem: "worker_pre_adapter",
        termosEncontrados: termos,
        trechosMasqueados: correspondencias,
      },
    })
    throw new BloqueioGuardrailWorkerError(
      `guardrail pré-adapter: faceless_termo — prompt da tentativa vetado antes ` +
        `do provider (termos: ${termos.join(", ")})`,
      "faceless_termo",
      {
        jobId: args.jobId,
        jobTipo: args.jobTipo,
        attempt: args.attempt,
        termosEncontrados: termos,
      },
    )
  }

  const avaliarOrcamento = async (
    args: GuardrailsPreAdapterArgs,
  ): Promise<void> => {
    // A confirmação (UC-09) viaja na entrada do job — nunca em estado global.
    const flag = lerGuardrailsDoJob(args.entradaBase)?.confirmarEstouro === true
    const avaliacao = await deps.orcamento.avaliarGeracao(args.projetoId, {
      previstoCentavos: centavosValidos(args.custoEstimadoCentavos) ?? 0,
      // O worker jamais confirma em nome do Admin (a gravação de confirmação
      // pertence ao fluxo do modal); a flag do job só LIBERA o estouro abaixo.
      confirmarEstouro: false,
    })
    if (avaliacao.decisao !== "bloqueado") return

    const situacao = avaliacao.situacao
    const absoluto = situacao.esgotado
    // 100% → bloqueio absoluto, SEM saída: meta.confirmarEstouro=true não
    // dribla. Estouro previsto → passa apenas com a flag gravada no job.
    if (!absoluto && flag) return

    const acao = absoluto ? ACAO_AUDIT_BLOQUEIO_ESGOTADO : ACAO_AUDIT_BLOQUEIO_ESTOURO
    await auditarBloqueioWorker(deps, {
      projetoId: args.projetoId,
      acao,
      entidade: ENTIDADE_ORCAMENTOS,
      entidadeId: null,
      payload: {
        jobId: args.jobId,
        jobTipo: args.jobTipo,
        attempt: args.attempt,
        rev: args.rev,
        origem: "worker_pre_adapter",
        semanaIso: situacao.semanaIso,
        gastoCentavos: situacao.gastoCentavos,
        limiteCentavos: situacao.limiteCentavos,
        previstoCentavos: situacao.previstoCentavos,
        percentual: situacao.percentual,
        origemLimite: situacao.origemLimite,
        absoluto,
      },
    })

    const limiteTexto =
      situacao.limiteCentavos === null
        ? "sem limite definido"
        : centavosParaReaisTexto(situacao.limiteCentavos)
    if (absoluto) {
      throw new BloqueioGuardrailWorkerError(
        `guardrail pré-adapter: orcamento_esgotado — gasto ` +
          `${centavosParaReaisTexto(situacao.gastoCentavos)} de ${limiteTexto} ` +
          `(100% do limite semanal); bloqueio sem confirmação disponível`,
        "orcamento_esgotado",
        {
          jobId: args.jobId,
          jobTipo: args.jobTipo,
          attempt: args.attempt,
          semanaIso: situacao.semanaIso,
          gastoCentavos: situacao.gastoCentavos,
          limiteCentavos: situacao.limiteCentavos,
        },
      )
    }
    throw new BloqueioGuardrailWorkerError(
      `guardrail pré-adapter: orcamento_estouro — gasto ` +
        `${centavosParaReaisTexto(situacao.gastoCentavos)} de ${limiteTexto} ` +
        `(${String(situacao.percentual ?? 0)}%) + previsto ` +
        `${centavosParaReaisTexto(situacao.previstoCentavos)} exige confirmação ` +
        `do Admin (UC-09) na entrada do job`,
      "orcamento_estouro",
      {
        jobId: args.jobId,
        jobTipo: args.jobTipo,
        attempt: args.attempt,
        semanaIso: situacao.semanaIso,
        gastoCentavos: situacao.gastoCentavos,
        limiteCentavos: situacao.limiteCentavos,
        previstoCentavos: situacao.previstoCentavos,
        percentual: situacao.percentual,
      },
    )
  }

  return {
    async avaliar(args: GuardrailsPreAdapterArgs): Promise<void> {
      // Arte/carrossel: ganchos de t3 já rodaram no enfileiramento do
      // pipeline — re-validar aqui duplicaria auditoria/alerta.
      if (jobMarcadoPorPipelineGated(args.entradaBase)) return
      await avaliarFaceless(args)
      await avaliarOrcamento(args)
    },
  }
}
