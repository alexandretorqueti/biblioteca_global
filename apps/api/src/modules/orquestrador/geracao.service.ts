/**
 * FACHADA DE GERAÇÃO — costura de integração (macro #11, subtarefa 8).
 *
 * `solicitarGeracao(briefId)` é o ponto de entrada único do motor: valida o
 * brief (`aprovado_geracao`), resolve a precedência de modelos
 * (`briefs.modeloOverrides` > `agentes_config.modelo_default_id` > 1ª linha
 * ativa de `provedores_modelos`), decide o pipeline pelo formato
 * (`arte | video_30s | video_60s | short | carrossel`) e enfileira a cadeia
 * de jobs com custo estimado ANTES de qualquer execução.
 *
 * `statusConsolidado(briefId)` expõe jobs + peças + custo acumulado para o
 * kanban (t5) e para o `GET /geracao/:slug/status` desta subtarefa.
 *
 * `registrarPipelines(worker)` costura TODOS os handlers no worker, incluindo
 * o dispatcher do tipo compartilhado `"imagem"`: carrossel primeiro (meta
 * própria), depois o pipeline de arte (meta arte), e por fim o caminho
 * padrão de adapter (B-roll do vídeo) preservado pelo handler de arte.
 *
 * Fora do escopo (outras subtarefas): faceless/orçamento (t4 — ganchos já
 * acoplados nos pipelines), kanban UI (t5), publicação (M2).
 */
import { Inject, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common"
import { Readable } from "node:stream"
import {
  ChaveInvalidaError,
  validarChave,
  type MetaObjeto,
} from "@biblioteca-global/storage"
import { StorageService } from "../storage/storage.service"

import type { FilaRepositorio, JobFila } from "../../common/fila/tipos"
import {
  ORCAMENTO_SEMANAL_SERVICE,
  type OrcamentoSemanalService,
} from "../guardrails/orcamento.service"
import type { SituacaoOrcamento } from "../guardrails/orcamento"
import { ProvedorRegistry } from "./adapters/registry"
import { ORQUESTRADOR_FILA_RESOLVEDOR } from "./fila-resolvedor"
import type { ResolvedorDeFilas } from "./fila-resolvedor"
import { ORQUESTRADOR_ARTE_RESOLVEDOR } from "./pipelines/arte.repositorio"
import type {
  BriefArte,
  PecaArte,
  RepositorioPipelineArte,
  ResolvedorDeRepositorioArte,
} from "./pipelines/arte.repositorio"
import { PipelineArte, lerMetaPipelineArte } from "./pipelines/arte"
import { PipelineCarrossel, TELAS_MAXIMAS, TELAS_MINIMAS } from "./pipelines/carrossel"
import { PipelineVideo, type PreferenciasModeloAgente } from "./pipelines/video"
import { PipelineVideoTts } from "./pipelines/video/tts"
import { PipelineVideoMontagem } from "./pipelines/video/montagem"
import { PipelineVerificacao } from "./pipelines/verificacao/pipeline-verificacao"
import { montarPromptArte } from "./pipelines/arte"
import {
  OrquestradorWorkerService,
  type HandlerJob,
  type OrquestradorWorker,
} from "./orquestrador-worker"
import { ligaWorkerHabilitada } from "./env-worker"

const logger = new Logger("GeracaoService")

/** Formatos aceitos pela fachada (arte + carrossel + formatos de vídeo). */
export const FORMATOS_GERACAO = ["arte", "carrossel", "video_30s", "video_60s", "short"] as const
export type FormatoGeracao = (typeof FORMATOS_GERACAO)[number]

export function ehFormatoGeracao(valor: unknown): valor is FormatoGeracao {
  return typeof valor === "string" && (FORMATOS_GERACAO as readonly string[]).includes(valor)
}

export interface SolicitarGeracaoArgs {
  projetoId: number
  briefId: number
  /** Prompt explícito do pedido (vence sobre brief/override). */
  prompt?: string
  /** Carrossel: número de telas (4–6; default do pipeline). */
  totalTelas?: number
  /**
   * Agente executor. Default: `briefs.agente_id`. O default do agente
   * (`agentes_config.modelo_default_id`) entra na precedência ABAIXO dos
   * overrides do brief e ACIMA da 1ª linha ativa.
   */
  agenteId?: number | null
  /**
   * UC-09 (t5): confirmação explícita de estouro vinda do body da request
   * (Admin na sessão). Threaded até os ganchos e a entrada/meta dos jobs.
   */
  confirmarEstouro?: boolean
  /** Usuário da sessão que confirmou (ator da auditoria `audit_log.ator`). */
  confirmarEstouroAtor?: string
}

export interface ResultadoSolicitacaoGeracao {
  pecaId: number
  jobIds: number[]
  rev: number
  formato: string
  /** Soma dos custos estimados enfileirados (centavos) — ANTES de executar. */
  custoEstimadoCentavos: number
  utm: { source: string; campaign: string; content: string; shortlink: string | null }
  /** Proveniência da escolha de modelo (auditoria da precedência). */
  precedencia: {
    agenteId: number | null
    modeloDefaultAgenteId: number | null
    modeloOverridePresente: boolean
  }
}

export interface NovaRevisaoArgs {
  projetoId: number
  briefId: number
  /** Peça recusada (rev N) — a nova rev N+1 deriva dela, nunca sobrescreve. */
  pecaOrigemId: number
  /** Comentário da recusa — injetado como instrução de correção no prompt. */
  comentario?: string
  prompt?: string
  totalTelas?: number
  agenteId?: number | null
  /** UC-09 (t5): mesmo contrato de `SolicitarGeracaoArgs` (BodyRevisao). */
  confirmarEstouro?: boolean
  confirmarEstouroAtor?: string
}

export interface StatusConsolidadoJob {
  id: number
  tipo: string | null
  status: JobFila["status"]
  rev: number | null
  attempt: number
  custoEstimadoCentavos: number | null
  custoRealCentavos: number | null
}

export interface ArtefatoPeca {
  meta: MetaObjeto
  stream: Readable
}

export interface StatusConsolidadoPeca {
  id: number
  rev: number
  formato: string
  status: string
  artefinalUrl: string | null
  thumbnailUrl: string | null
  duracaoSegundos: number | null
}

export interface StatusConsolidado {
  brief: { id: number; titulo: string; formato: string | null; status: string | null } | null
  pecas: StatusConsolidadoPeca[]
  jobs: StatusConsolidadoJob[]
  custo: {
    estimadoCentavos: number
    realCentavos: number
    /** real quando registrado; senão estimado (projeção conservadora). */
    acumuladoCentavos: number
  }
}

@Injectable()
export class GeracaoService {
  constructor(
    private readonly arte: PipelineArte,
    private readonly video: PipelineVideo,
    private readonly videoTts: PipelineVideoTts,
    private readonly videoMontagem: PipelineVideoMontagem,
    private readonly verificacao: PipelineVerificacao,
    private readonly carrossel: PipelineCarrossel,
    private readonly registry: ProvedorRegistry,
    @Inject(ORQUESTRADOR_ARTE_RESOLVEDOR)
    private readonly arteRepo: ResolvedorDeRepositorioArte,
    @Inject(ORQUESTRADOR_FILA_RESOLVEDOR)
    private readonly filas: ResolvedorDeFilas,
    // UC-09 (t5): GET /geracao/orcamento lê a MESMA fonte dos ganchos
    // (situação da semana ISO corrente via OrcamentoSemanalService). Opcional
    // para não quebrar construções unitárias antigas da fachada — quando
    // ausente, a leitura de situação falha explícita (nunca inventa número).
    @Optional()
    @Inject(ORCAMENTO_SEMANAL_SERVICE)
    private readonly orcamentoSemana?: OrcamentoSemanalService,
    // Liga-worker sob demanda no enqueue (task 12-14): `OrquestradorWorkerService`
    // NÃO depende de GeracaoService (sem ciclo de DI — ver orquestrador-worker.ts).
    // @Optional preserva os specs unitários antigos que constroem a fachada com
    // 9 argumentos: sem o serviço injetado, o liga vira no-op e a esteira fica
    // somente sob controle do arranque de boot (NFR-03).
    @Optional()
    @Inject(OrquestradorWorkerService)
    private readonly workers?: OrquestradorWorkerService,
    // F-UI-2: leitura de bytes do artefato da peça (rota
    // GET /geracao/pecas/:id/artefato). @Optional preserva construções
    // unitárias antigas; sem storage injetado a rota falha explicitamente
    // (nunca inventa bytes nem cai em presigned URL).
    @Optional()
    @Inject(StorageService)
    private readonly storage?: StorageService,
  ) {}

  // ── UC de solicitação ─────────────────────────────────────────────────────

  async solicitarGeracao(args: SolicitarGeracaoArgs): Promise<ResultadoSolicitacaoGeracao> {
    // Enqueue bem-sucedido (core não lançou) → garante worker do projeto
    // ativo sem esperar restart do container. Falha de liga é warn interno:
    // a peça já está em fila e o arranque de boot é a rede de segurança.
    const resultado = await this.solicitarGeracaoInterna(args)
    await this.garantirWorkerDoProjeto(args.projetoId)
    return resultado
  }

  private async solicitarGeracaoInterna(
    args: SolicitarGeracaoArgs,
  ): Promise<ResultadoSolicitacaoGeracao> {
    const repo = await this.arteRepo.paraProjeto(args.projetoId)
    const brief = await repo.obterBrief(args.briefId)
    if (!brief) throw new Error(`GeracaoService: brief ${args.briefId} não existe`)
    if (!ehFormatoGeracao(brief.formato)) {
      throw new Error(
        `GeracaoService: formato "${String(brief.formato)}" não é gerável (${FORMATOS_GERACAO.join("|")})`,
      )
    }
    if (brief.status !== "aprovado_geracao") {
      throw new Error(
        `GeracaoService: brief ${brief.id} está "${brief.status}"; solicitação exige "aprovado_geracao"`,
      )
    }

    const { preferencias, precedencia } = await this.resolverPrecedencia(
      args.projetoId,
      brief,
      args.agenteId,
      repo,
    )

    if (brief.formato === "arte") {
      const r = await this.arte.iniciar({
        projetoId: args.projetoId,
        briefId: brief.id,
        prompt: args.prompt,
        provedorPreferido: preferencias.image ?? null,
        confirmarEstouro: args.confirmarEstouro,
        confirmarEstouroAtor: args.confirmarEstouroAtor,
      })
      return this.resultado(brief.formato, r.pecaId, [r.jobId], r.rev, r.custoEstimadoCentavos, r.utm, precedencia)
    }

    if (brief.formato === "carrossel") {
      const r = await this.carrossel.iniciar({
        projetoId: args.projetoId,
        briefId: brief.id,
        prompt: args.prompt,
        totalTelas: args.totalTelas,
        provedorPreferido: preferencias.image ?? null,
        confirmarEstouro: args.confirmarEstouro,
        confirmarEstouroAtor: args.confirmarEstouroAtor,
      })
      return this.resultado(brief.formato, r.pecaId, r.jobIds, r.rev, r.custoEstimadoCentavos, r.utm, precedencia)
    }

    // video_30s | video_60s | short — PipelineVideo valida o formato/estrutura.
    const r = await this.video.iniciar({
      projetoId: args.projetoId,
      briefId: brief.id,
      prompt: args.prompt,
      preferencias,
      confirmarEstouro: args.confirmarEstouro === true,
    })
    return this.resultado(r.formato, r.pecaId, [r.jobId], r.rev, r.custoEstimadoCentavos, r.utm, precedencia)
  }

  /**
   * Recusa → rev+1 (UC-05): a peça anterior permanece intacta; o comentário
   * da recusa vira instrução de correção no prompt da nova revisão.
   */
  async solicitarNovaRevisao(args: NovaRevisaoArgs): Promise<ResultadoSolicitacaoGeracao> {
    // Mesmo contrato de `solicitarGeracao`: rev+1 enfileirada → liga-worker.
    const resultado = await this.solicitarNovaRevisaoInterna(args)
    await this.garantirWorkerDoProjeto(args.projetoId)
    return resultado
  }

  private async solicitarNovaRevisaoInterna(
    args: NovaRevisaoArgs,
  ): Promise<ResultadoSolicitacaoGeracao> {
    const repo = await this.arteRepo.paraProjeto(args.projetoId)
    const brief = await repo.obterBrief(args.briefId)
    if (!brief) throw new Error(`GeracaoService: brief ${args.briefId} não existe`)
    if (!ehFormatoGeracao(brief.formato)) {
      throw new Error(`GeracaoService: formato "${String(brief.formato)}" não é gerável`)
    }
    const origem = await repo.obterPeca(args.pecaOrigemId)
    if (!origem || origem.briefId !== brief.id) {
      throw new Error(
        `GeracaoService: pecaOrigemId ${String(args.pecaOrigemId)} não pertence ao brief ${brief.id}`,
      )
    }
    if (["fila", "gerando"].includes(origem.status)) {
      throw new Error(
        `GeracaoService: peça ${origem.id} está "${origem.status}" — revisão só após recusa (em_revisão/aprovada/pronta)`,
      )
    }
    const rev = origem.rev + 1
    const instrucao = args.comentario?.trim()
    const prompt =
      args.prompt?.trim() ||
      (instrucao
        ? `Correção solicitada na recusa: ${instrucao}. ${
            brief.formato === "arte" || brief.formato === "carrossel" ? montarPromptArte(brief) : ""
          }`.trim()
        : undefined)

    const { preferencias, precedencia } = await this.resolverPrecedencia(
      args.projetoId,
      brief,
      args.agenteId,
      repo,
    )

    if (brief.formato === "arte") {
      const r = await this.arte.iniciar({
        projetoId: args.projetoId,
        briefId: brief.id,
        rev,
        pecaOrigemId: origem.id,
        prompt,
        provedorPreferido: preferencias.image ?? null,
        confirmarEstouro: args.confirmarEstouro,
        confirmarEstouroAtor: args.confirmarEstouroAtor,
      })
      return this.resultado(brief.formato, r.pecaId, [r.jobId], r.rev, r.custoEstimadoCentavos, r.utm, precedencia)
    }
    if (brief.formato === "carrossel") {
      const r = await this.carrossel.iniciar({
        projetoId: args.projetoId,
        briefId: brief.id,
        rev,
        pecaOrigemId: origem.id,
        prompt,
        totalTelas: args.totalTelas,
        provedorPreferido: preferencias.image ?? null,
        confirmarEstouro: args.confirmarEstouro,
        confirmarEstouroAtor: args.confirmarEstouroAtor,
      })
      return this.resultado(brief.formato, r.pecaId, r.jobIds, r.rev, r.custoEstimadoCentavos, r.utm, precedencia)
    }
    const r = await this.video.iniciar({
      projetoId: args.projetoId,
      briefId: brief.id,
      rev,
      pecaOrigemId: origem.id,
      prompt,
      preferencias,
      confirmarEstouro: args.confirmarEstouro === true,
    })
    return this.resultado(r.formato, r.pecaId, [r.jobId], r.rev, r.custoEstimadoCentavos, r.utm, precedencia)
  }

  // ── status consolidado (kanban t5 / GET /geracao/:slug/status) ───────────

  /**
   * UC-09 (t5): situação do orçamento da semana ISO CORRENTE para o modal de
   * estouro montar-se (`GET /geracao/orcamento`). Mesma fonte das decisões do
   * gancho: `OrcamentoSemanalService.resolverSituacao` (gasto = SUM de
   * `custo_real` da janela). Previsto não existe aqui (leitura pura): 0.
   */
  async situacaoOrcamentoAtual(projetoId: number): Promise<SituacaoOrcamento> {
    if (!this.orcamentoSemana) {
      throw new Error(
        "GeracaoService: OrcamentoSemanalService não configurado no módulo — GET /geracao/orcamento indisponível",
      )
    }
    return this.orcamentoSemana.resolverSituacao(projetoId)
  }

  async statusConsolidado(args: { projetoId: number; briefId: number }): Promise<StatusConsolidado> {
    const repo = await this.arteRepo.paraProjeto(args.projetoId)
    const fila = await this.filas.paraProjeto(args.projetoId)
    const [brief, pecas, jobs] = await Promise.all([
      repo.obterBrief(args.briefId),
      repo.listarPecasPorBrief(args.briefId),
      fila.listarPorBrief(args.briefId),
    ])
    let estimado = 0
    let real = 0
    for (const job of jobs) {
      estimado += job.custoEstimadoCentavos ?? 0
      real += job.custoRealCentavos ?? 0
    }
    return {
      brief: brief
        ? { id: brief.id, titulo: brief.titulo, formato: brief.formato, status: brief.status }
        : null,
      pecas: pecas.map((p: PecaArte) => ({
        id: p.id,
        rev: p.rev,
        formato: p.formato,
        status: p.status,
        artefinalUrl: p.artefinalUrl,
        thumbnailUrl: p.thumbnailUrl,
        duracaoSegundos: p.duracaoSegundos,
      })),
      jobs: jobs.map((j) => ({
        id: j.id,
        tipo: j.tipo,
        status: j.status,
        rev: j.rev,
        attempt: j.attempt ?? 0,
        custoEstimadoCentavos: j.custoEstimadoCentavos,
        custoRealCentavos: j.custoRealCentavos,
      })),
      custo: {
        estimadoCentavos: estimado,
        realCentavos: real,
        acumuladoCentavos: real > 0 ? real : estimado,
      },
    }
  }

  /**
   * F-UI-2 — bytes do artefato de uma peça para o preview do kanban.
   *
   * Escopo: a peça é carregada pelo MESMO repositório do resto do motor
   * (`paraProjeto(projetoId)` + `obterPeca(id)`), então peça de outro projeto
   * nem existe do ponto de vista desta leitura. A chave vem de
   * `artefinal_url`; `?tipo=thumbnail` (ou fallback quando não há arte final)
   * serve `thumbnail_url`. Somente leitura: nada aqui grava/sobrescreve
   * objeto nem emite presigned URL.
   *
   * Erros de domínio propagam puros (`ChaveInvalidaError` → 400 e
   * `ObjetoNaoEncontradoError` → 404 no controller); peça/chave ausente é
   * 404 com corpo padrão — o controller não vaza detalhes internos.
   */
  async artefatoPeca(args: {
    projetoId: number
    pecaId: number
    tipo?: "artefinal" | "thumbnail"
  }): Promise<ArtefatoPeca> {
    if (!this.storage) {
      throw new Error("GeracaoService: StorageService não injetado — artefato indisponível")
    }
    const repo = await this.arteRepo.paraProjeto(args.projetoId)
    const peca = await repo.obterPeca(args.pecaId)
    if (!peca) throw new NotFoundException("peça não encontrada")

    const chaveBruta =
      args.tipo === "thumbnail"
        ? peca.thumbnailUrl
        : (peca.artefinalUrl ?? peca.thumbnailUrl)
    const chave = chaveBruta?.trim() || null
    if (!chave) throw new NotFoundException("peça sem artefato")

    validarChave(chave) // ChaveInvalidaError → 400 (traversal/caminho hostil)
    try {
      const { meta, stream } = await this.storage.baixar(chave)
      return { meta, stream }
    } catch (erro) {
      if (erro instanceof ChaveInvalidaError) throw erro
      if (erro && typeof erro === "object" && (erro as { name?: string }).name === "ObjetoNaoEncontradoError") {
        // Chave válida mas objeto ausente no bucket → 404 genérico (a chave
        // não vaza no corpo; o detalhe fica no log do servidor).
        throw new NotFoundException("artefato não encontrado")
      }
      // Falha de driver (S3 fora etc.): loga detalhe interno no servidor e
      // devolve erro genérico — o corpo nunca expõe endpoint/bucket/credencial.
      logger.error(
        `artefatoPeca: falha ao baixar chave da peça ${String(peca.id)}: ${erro instanceof Error ? erro.message : String(erro)}`,
      )
      throw new NotFoundException("artefato indisponível")
    }
  }

  // ── costura do worker (todos os pipelines + dispatcher "imagem") ─────────

  /**
   * Registra os handlers de todos os pipelines no worker. O tipo `"imagem"` é
   * compartilhado (arte + carrossel + B-roll do vídeo): um dispatcher consulta
   * o carrossel ANTES do handler de arte, que por sua vez já preserva o
   * caminho padrão do adapter para jobs sem meta (repassarAdapter).
   */
  registrarPipelines(worker: OrquestradorWorker): void {
    // Register-once (idempotência real da costura): `registrarAposSucesso` é
    // ADITIVO (lista.push no worker) — uma segunda chamada duplicaria o hook
    // de re-check. O WeakSet é compartilhado pelos dois caminhos que costuram
    // (arranque de boot e liga-worker no enqueue) porque ambos passam por
    // este método.
    if (this.pipelinesCosturados.has(worker)) return
    this.pipelinesCosturados.add(worker)
    this.video.registrarNo(worker)
    this.videoTts.registrarNo(worker)
    this.videoMontagem.registrarNo(worker)
    this.verificacao.registrarNo(worker)
    this.capturarHandlerArte(worker)
    worker.registrarHandler("imagem", async (ctx) => {
      const doCarrossel = await this.carrossel.tentarExecutar(ctx)
      if (doCarrossel !== null) return doCarrossel
      const daArte = this.handlersCapturados.get("imagem")
      if (!daArte) {
        throw new Error("GeracaoService: handler do pipeline de arte não registrado (imagem)")
      }
      return daArte(ctx)
    })

    // Cadeia do aceite UC-01 ("1 imagem + 1 verificacao"): além do gate
    // inline no job `imagem`, a fachada encadeia um job `verificacao` de
    // re-check para peças de arte. O guard `lerMetaPipelineArte` deixa
    // carrossel e B-roll (meta própria/ausente) de fora — e hook que falha
    // nunca trava a fila (o endpoint de re-check recupera).
    worker.registrarAposSucesso("imagem", async (ctx) => {
      const meta = lerMetaPipelineArte(ctx.entradaBase)
      if (!meta) return
      try {
        await this.verificacao.reexecutarVerificacao({
          projetoId: ctx.projetoId,
          pecaId: meta.pecaId,
        })
      } catch (erro) {
        logger.warn(
          `re-check pós-arte não enfileirado (peça ${String(meta.pecaId)}): ${
            erro instanceof Error ? erro.message : String(erro)
          }`,
        )
      }
    })
  }

  /** Handlers capturados do PipelineArte via worker-proxy (dispatch "imagem"). */
  private readonly handlersCapturados = new Map<string, HandlerJob>()

  /** Workers com pipelines costurados (register-once — ver registrarPipelines). */
  private readonly pipelinesCosturados = new WeakSet<OrquestradorWorker>()

  /** Workers já confirmados ativos via enqueue (log único por worker). */
  private readonly workersAtivosNoEnqueue = new WeakSet<OrquestradorWorker>()

  /**
   * Liga-worker sob demanda no enqueue (task 12-14, UC-01): sem isto, job
   * `fila` criado com o container no ar só seria consumido no próximo boot
   * (o arranque decide projeto por `temJobEmFila` no instante do bootstrap).
   *
   * Contrato:
   * - Gate `ORQUESTRADOR_WORKER_ENABLED === "true"` (string exata — mesma env
   *   do arranque, `env-worker.ts`); OFF/ausente → no-op (consumidor único
   *   blue/green é decisão de deploy);
   * - Idempotência real: `paraProjeto` é Map memoizado,
   *   `registrarPipelines` é register-once (WeakSet) e `start()` tem guard
   *   `rodando` — chamadas repetidas ao mesmo projeto não duplicam hooks
   *   nem reiniciam o poll;
   * - Nunca lança: a peça/já estão em fila; falha de liga é warn (a fila
   *   nunca trava — AGENTS.md) e o arranque de boot segue como rede de
   *   segurança (NFR-03).
   */
  private async garantirWorkerDoProjeto(projetoId: number): Promise<void> {
    if (!ligaWorkerHabilitada()) return
    if (!this.workers) return
    try {
      const worker = await this.workers.paraProjeto(projetoId)
      this.registrarPipelines(worker)
      await worker.start()
      if (!this.workersAtivosNoEnqueue.has(worker)) {
        this.workersAtivosNoEnqueue.add(worker)
        logger.log(`[orquestrador] worker ativo projeto=${projetoId}`)
      }
    } catch (erro) {
      logger.warn(
        `[orquestrador] liga-worker no enqueue falhou projeto=${projetoId}: ${
          erro instanceof Error ? erro.message : String(erro)
        }`,
      )
    }
  }

  private capturarHandlerArte(worker: OrquestradorWorker): void {
    // Captura o handler "imagem" do PipelineArte SEM registrá-lo no worker:
    // o dispatcher acima o consulta depois do carrossel.
    const proxy = {
      registrarHandler: (tipo: string, handler: HandlerJob) => {
        this.handlersCapturados.set(tipo, handler)
        return proxy
      },
      registrarAposSucesso: worker.registrarAposSucesso.bind(worker),
    } as unknown as OrquestradorWorker
    this.arte.registrarNo(proxy)
  }

  // ── precedência de modelos ────────────────────────────────────────────────

  /**
   * `briefs.modeloOverrides` (aplicado DENTRO de cada pipeline) >
   * `agentes_config.modelo_default_id` (resolvido aqui, por tipo da linha) >
   * 1ª linha ativa (fallback dos pipelines).
   */
  private async resolverPrecedencia(
    projetoId: number,
    brief: BriefArte,
    agenteIdArg: number | null | undefined,
    repo: RepositorioPipelineArte,
  ): Promise<{
    preferencias: PreferenciasModeloAgente
    precedencia: ResultadoSolicitacaoGeracao["precedencia"]
  }> {
    const agenteId = agenteIdArg ?? brief.agenteId ?? null
    let modeloDefaultId: number | null = null
    const preferencias: PreferenciasModeloAgente = {}
    if (agenteId != null) {
      modeloDefaultId = await repo.obterModeloDefaultDoAgente(agenteId)
      if (modeloDefaultId != null) {
        // O default do agente é UMA linha; vale para o tipo dela (llm/image/
        // tts/video). Linha inexistente/inativa → ignorada (fallback padrão).
        const linhas = await this.registry.listarResumos(projetoId)
        const linha = linhas.find((l) => l.id === modeloDefaultId && l.ativo)
        if (linha) {
          if (linha.tipo === "llm") preferencias.llm = linha.id
          else if (linha.tipo === "image") preferencias.image = linha.id
          else if (linha.tipo === "tts") preferencias.tts = linha.id
          else if (linha.tipo === "video") preferencias.video = linha.id
        } else {
          modeloDefaultId = null
        }
      }
    }
    const overrides = (brief.modeloOverrides ?? {}) as Record<string, unknown>
    return {
      preferencias,
      precedencia: {
        agenteId,
        modeloDefaultAgenteId: modeloDefaultId,
        modeloOverridePresente: Object.keys(overrides).length > 0,
      },
    }
  }

  private resultado(
    formato: string,
    pecaId: number,
    jobIds: number[],
    rev: number,
    custoEstimadoCentavos: number,
    utm: { source: string; campaign: string; content: string; shortlink: string | null },
    precedencia: ResultadoSolicitacaoGeracao["precedencia"],
  ): ResultadoSolicitacaoGeracao {
    return { pecaId, jobIds, rev, formato, custoEstimadoCentavos, utm, precedencia }
  }
}

/** Faixa de telas do carrossel reexportada para o controller/validação. */
export { TELAS_MINIMAS, TELAS_MAXIMAS }

/** Superfície mínima de fila usada pela fachada (status consolidado). */
export type FilaDaFachada = Pick<FilaRepositorio, "listarPorBrief">
