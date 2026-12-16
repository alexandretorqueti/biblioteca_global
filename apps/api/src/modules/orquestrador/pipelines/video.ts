/**
 * PIPELINE DE VÍDEO — etapa A (macro #11, subtarefa 5; §FR-02.1,
 * UC-02 do documento mestre; Manual Global §1/§2/§3a/§3b).
 *
 * Cadeia de jobs (cada uma com custo estimado ANTES e real DEPOIS, via
 * `EnfileiradorService` — nada de valor "de cabeça"):
 *
 *   brief (formato video_*, aprovado_geracao)
 *     └─ `iniciar` → peça rev=N em `fila` + job `roteiro` (linha llm do /config)
 *          └─ handler roteiro: LLM → frases parseadas → shot list tipada
 *               ({flux_broll|slide|demo, frase, duracaoEstimada}) com CTA
 *               final fixo → asset `roteiro.json` → job `render`
 *               (linha image do /config = provedor de B-roll)
 *                └─ handler render: demo real §3b (captura DEMO_URL via
 *                     RenderExecutor) → slides HTML (identidade versionada)
 *                     → PNG de cada slide (chrome headless, 1 PNG por slide)
 *                     → B-roll §3a (1 imagem por frase, adapter image)
 *                     → TUDO vira row em `assets` (hash sha256, origem=job,
 *                     jobId) + metadados da peça (shots, custos por etapa).
 *
 * Esta etapa PARA aqui: TTS, timeline, montagem ffmpeg e o gate de
 * verificação §7/§11 (peça `pronta`) pertencem à etapa B — a peça segue em
 * `gerando` com `metadados.render.concluido = true` para o encadeamento.
 *
 * Sem hardcode: chrome/ffmpeg/SSH/binários/tmp/DEMO_URL vêm de env/config;
 * provedores vêm de `provedores_modelos` (overrides do brief → 1ª linha
 * ativa do tipo). A falha segue a política da fila (retry máx. 2 com
 * variação determinística → `falho` + notificação; fila nunca trava) e
 * B-roll com erro PERMANENTE de provider degrada para slides (Manual §0/§10:
 * "versão só com slides HTML funciona bem") — nunca leva a peça ao lixo por
 * enfeite, mas nunca finge que entregou o que não entregou (alertas).
 */
import { Readable } from "node:stream"

import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../common/fila/tipos"
import { classificarErro, type AdapterGeracao, type EntradaGeracao } from "../adapters/contratos"
import type { ResumoProvedor } from "../adapters/registry"
import { ProvedorRegistry } from "../adapters/registry"
import { EnfileiradorService } from "../enfileirador.service"
import { extrairProviderId, OrquestradorWorker } from "../orquestrador-worker"
import type { ContextoExecucaoJob, ResultadoHandlerJob } from "../orquestrador-worker"
import {
  CHAVE_CONFIG_BRANDKIT,
  CHAVE_META_PIPELINE,
  bytesDoArtefato,
  montarUtmArte,
  parametrosBrandKit,
  sha256Hex,
  type GravadorArtefato,
  type UtmArte,
} from "./arte"
import { urlPendenteAsset } from "./arte.repositorio"
import type {
  EventoPipelineArte,
  ResolvedorDeRepositorioArte,
  RepositorioPipelineArte,
} from "./arte.repositorio"
import { inspecionarImagem } from "./verificacao-arte"
import { variarPrompt } from "../variacao"
import {
  CTA_PADRAO,
  ESTRUTURAS,
  type FormatoVideo,
  type ShotRoteiro,
  duracaoTotalEstimada,
  montarPromptBroll,
  montarPromptRoteiro,
  montarShots,
  parseFrasesRoteiro,
  perguntaDemoParaShot,
  validarShots,
} from "./video/roteiro"
import {
  IDENTIDADE_GLOBAL,
  gerarSlidesDoRoteiro,
  type CapturaDemoSlide,
  type SlideGerado,
} from "./video/slides"
import {
  criarRenderExecutor,
  type RenderExecutor,
} from "./video/render-executor"

// ============================================================================
// Meta no job
// ============================================================================

/** Meta do pipeline de vídeo na `entrada` do job (origem="video"). */
export interface MetaPipelineVideo {
  origem: "video"
  pecaId: number
  briefId: number
  rev: number
  formato: FormatoVideo
  canalId: number
  campanhaId: number | null
  resolucao: { largura: number; altura: number }
  utm: UtmArte
  /** Preenchida pelo handler roteiro (shots congelados p/ o render). */
  frases?: string[]
  shots?: ShotRoteiro[]
  roteiroAssetId?: number
  alertaRoteiro?: string[]
  /** Defaults do agente (t8) — fluem para as etapas encadeadas (tts). */
  preferencias?: PreferenciasModeloAgente | null
  /**
   * Confirmação UC-09 gravada no enfileiramento (t5): `lerGuardrailsDoJob`
   * lê daqui (candidato 1). Etapas que espelham o meta inteiro (render via
   * `{...meta}`) herdam a flag; etapas de encadeamento próprio regem-se pelo
   * estado da semana no momento da execução.
   */
  guardrails?: { confirmarEstouro?: boolean }
}

export function lerMetaPipelineVideo(
  entrada: Record<string, unknown> | null | undefined,
): MetaPipelineVideo | null {
  const bruto = entrada?.[CHAVE_META_PIPELINE]
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null
  const meta = bruto as Record<string, unknown>
  if (meta.origem !== "video" || typeof meta.pecaId !== "number") return null
  if (typeof meta.formato !== "string" || !ESTRUTURAS[meta.formato as FormatoVideo]) return null
  return meta as unknown as MetaPipelineVideo
}

// ============================================================================
// Piece data / deps
// ============================================================================

export interface PipelineVideoDeps {
  arte: ResolvedorDeRepositorioArte
  enfileirador: EnfileiradorService
  registry: ProvedorRegistry
  storage: GravadorArtefato
  /** Env injetável (default process.env) — transporte, DEMO_URL etc. */
  env?: Record<string, string | undefined>
  /** Fábrica do executor por execução (env lido por job, testável). */
  criarExecutor?: (env: Record<string, string | undefined>) => RenderExecutor
}

export interface IniciarVideoArgs {
  projetoId: number
  briefId: number
  rev?: number
  pecaOrigemId?: number | null
  /** Prompt override do pedido (roteiro); vence sobre o template. */
  prompt?: string
  /**
   * Defaults de modelo do agente executor (fachada de geração, t8) por tipo.
   * Precedência: `briefs.modeloOverrides.<chave>` > preferência > 1ª ativa.
   */
  preferencias?: PreferenciasModeloAgente | null
  /**
   * Confirmação UC-09 (subtarefa 5): vídeo não tem gancho de enfileiramento —
   * a flag viaja na entrada/meta do job para o gate pré-adapter do worker
   * (t4) liberar o estouro previsto sem tocar no provider antes da decisão.
   */
  confirmarEstouro?: boolean
}

/** id de linha `provedores_modelos` por tipo, resolvido do agente do brief. */
export interface PreferenciasModeloAgente {
  llm?: number | null
  image?: number | null
  tts?: number | null
  video?: number | null
}

export interface ResultadoInicioVideo {
  pecaId: number
  jobId: number
  rev: number
  formato: FormatoVideo
  custoEstimadoCentavos: number
  utm: UtmArte
}

interface ResultadoEtapa {
  etapa: string
  custoRealCentavos: number
  custoEstimadoCentavos: number | null
  jobId: number
  provedorId: number | null
  modelo: string | null
  tokensUsados: number | null
  extra?: Record<string, unknown>
}

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

/** Classificação na língua da fila (mesma regra do pipeline de arte). */
function classeDaFalha(erro: unknown): "transitorio" | "permanente" {
  if (erro instanceof FalhaTransitoriaError) return "transitorio"
  if (erro instanceof FalhaPermanenteError) return "permanente"
  return classificarErro(erro)
}

function custoValido(valor: unknown, fallback = 0): number {
  return typeof valor === "number" && Number.isInteger(valor) && valor >= 0 ? valor : fallback
}

/**
 * Merge de precedência dos parâmetros do adapter de B-roll (task p17 —
 * mesma canalização que `mesclarParametrosArte` no pipeline de arte:
 * `provedores_modelos.parametros` → `entrada.parametros`).
 *
 * `linha.parametros` (base: workflow comfyui, noPrompt, largura/altura…)
 * < campos computados do pipeline (`size`) < brand kit (`parametrosBrandKit`
 * da config vencem a paleta do row).
 *
 * Linha sem `parametros` = exatamente o comportamento anterior (base vazia).
 * O merge NÃO filtra chaves: é o cadastro da linha que decide o que viaja —
 * adapters ignoram o que não conhecem.
 */
export function mesclarParametrosVideo(
  linhaParametros: Record<string, unknown> | null | undefined,
  computados: Record<string, unknown>,
  brandkit: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const base =
    linhaParametros && typeof linhaParametros === "object" && !Array.isArray(linhaParametros)
      ? linhaParametros
      : {}
  return { ...base, ...computados, ...parametrosBrandKit(brandkit) }
}

// ============================================================================
// Pipeline
// ============================================================================

export class PipelineVideo {
  constructor(private readonly deps: PipelineVideoDeps) {}

  private get env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  /** Registro de handlers no worker (§FR-02.1 plugável). */
  registrarNo(worker: OrquestradorWorker): void {
    worker.registrarHandler("roteiro", (ctx) => this.executarRoteiro(ctx))
    worker.registrarHandler("render", (ctx) => this.executarRender(ctx))
  }

  // ── iniciar: brief → peça + job roteiro ─────────────────────────────────

  async iniciar(args: IniciarVideoArgs): Promise<ResultadoInicioVideo> {
    const repo = await this.deps.arte.paraProjeto(args.projetoId)
    const rev = args.rev ?? 1
    if (!Number.isSafeInteger(rev) || rev < 1) {
      throw new Error(`PipelineVideo: rev inválida ${String(args.rev)}`)
    }
    if (rev > 1 && args.pecaOrigemId == null) {
      throw new Error("PipelineVideo: rev > 1 exige pecaOrigemId (linha de revisão)")
    }

    const brief = await repo.obterBrief(args.briefId)
    if (!brief) throw new Error(`PipelineVideo: brief ${args.briefId} não existe`)
    if (brief.formato !== "video_30s" && brief.formato !== "video_60s" && brief.formato !== "short") {
      throw new Error(
        `PipelineVideo: brief ${brief.id} é de formato "${brief.formato}", não um formato de vídeo`,
      )
    }
    const formato = brief.formato
    if (brief.status !== "aprovado_geracao") {
      const reentrada =
        rev > 1 &&
        args.pecaOrigemId != null &&
        (brief.status === "em_producao" || brief.status === "concluido")
      if (!reentrada) {
        throw new Error(
          `PipelineVideo: brief ${brief.id} está "${brief.status}"; geração exige "aprovado_geracao"`,
        )
      }
    }
    if (rev > 1) {
      const origem = await repo.obterPeca(args.pecaOrigemId as number)
      if (!origem || origem.briefId !== brief.id) {
        throw new Error(
          `PipelineVideo: pecaOrigemId ${String(args.pecaOrigemId)} inválida para o brief`,
        )
      }
    }
    if (brief.canalId == null) {
      throw new Error(`PipelineVideo: brief ${brief.id} sem canal destino — sem utm_source`)
    }
    const canal = await repo.obterCanal(brief.canalId)
    if (!canal) throw new Error(`PipelineVideo: canal ${String(brief.canalId)} não existe`)
    const campanha = await repo.obterCampanha(brief.campanhaId)

    // Provedores SEM hardcode: overrides do brief → 1ª linha ativa do tipo.
    const linhaLlm = await this.resolverLinhaAtiva(
      args.projetoId,
      brief,
      "llm",
      "roteiro",
      args.preferencias?.llm ?? null,
    )
    // B-roll é parte do escopo do render — sem linha image ativa o pipeline
    // nem começa (explícito > fila que "sucessamente" gera vídeo sem imagem).
    await this.resolverLinhaAtiva(
      args.projetoId,
      brief,
      "image",
      "imagem",
      args.preferencias?.image ?? null,
    )

    const promptOverride =
      args.prompt?.trim() ||
      (typeof (brief.modeloOverrides?.roteiro as Record<string, unknown> | undefined)?.prompt ===
        "string"
        ? String((brief.modeloOverrides!.roteiro as Record<string, unknown>).prompt).trim()
        : "") ||
      ""
    const prompt =
      promptOverride ||
      montarPromptRoteiro({
        formato,
        titulo: brief.titulo,
        tema: brief.tema,
        objetivo: brief.objetivo,
        observacoes: brief.observacoes,
      })

    const estrutura = ESTRUTURAS[formato]
    const entradaBase = {
      prompt,
      // llm estima por tokens do prompt (unidades não-forçadas).
      parametros: { formato, tema: brief.tema },
    }

    const custoEstimadoCentavos = await this.deps.enfileirador.custoEstimadoParaJob(
      args.projetoId,
      {
        tipo: "roteiro",
        briefId: brief.id,
        provider: String(linhaLlm.id),
        modelo: linhaLlm.nome,
        prompt,
        rev,
        entrada: entradaBase,
      },
    )

    const pecaId = await repo.criarPeca({
      briefId: brief.id,
      rev,
      formato,
      status: "fila",
      canalId: canal.id,
      pecaOrigemId: args.pecaOrigemId ?? null,
      metadados: {
        pipeline: "video",
        rev,
        formato,
        provedor: { roteiro: { id: linhaLlm.id, modelo: linhaLlm.nome } },
        preferencias: args.preferencias ?? null,
      },
    })
    const baseShortlink = (await repo.obterConfiguracao("shortlink.base"))?.base
    const utm = montarUtmArte(
      canal,
      campanha,
      pecaId,
      typeof baseShortlink === "string" ? baseShortlink : null,
    )
    await repo.transicionarPeca(pecaId, { de: ["fila"], para: "fila", metadadosPatch: { utm } })

    const meta: MetaPipelineVideo = {
      origem: "video",
      pecaId,
      briefId: brief.id,
      rev,
      formato,
      canalId: canal.id,
      campanhaId: brief.campanhaId,
      resolucao: estrutura.resolucao,
      utm,
      preferencias: args.preferencias ?? null,
      ...(args.confirmarEstouro === true ? { guardrails: { confirmarEstouro: true } } : {}),
    }
    let jobId: number
    try {
      const enfileirado = await this.deps.enfileirador.enfileirarJob(args.projetoId, {
        tipo: "roteiro",
        briefId: brief.id,
        provider: String(linhaLlm.id),
        modelo: linhaLlm.nome,
        prompt,
        rev,
        entrada: {
          ...entradaBase,
          [CHAVE_META_PIPELINE]: meta,
          // UC-09 (t5): flag também na entrada — segundo candidato do leitor
          // do worker; redundância defensiva, ausente = não confirmado.
          ...(args.confirmarEstouro === true
            ? { guardrails: { confirmarEstouro: true } }
            : {}),
        } as NonNullable<Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"]>,
      })
      jobId = enfileirado.job.id
    } catch (erro) {
      await repo
        .transicionarPeca(pecaId, {
          de: ["fila"],
          para: "falho",
          metadadosPatch: {
            falha: { motivo: `enfileiramento falhou: ${mensagemDe(erro)}`, etapa: "roteiro" },
          },
        })
        .catch(() => false)
      throw erro
    }

    await repo.marcarBriefEmProducao(brief.id)
    await this.anexarEvento(repo, jobId, {
      tipo: "video.enfileirada",
      pecaId,
      rev,
      status: "fila",
      dados: {
        formato,
        provedorId: linhaLlm.id,
        modelo: linhaLlm.nome,
        custoEstimadoCentavos,
        resolucao: meta.resolucao,
      },
    })
    return { pecaId, jobId, rev, formato, custoEstimadoCentavos, utm }
  }

  // ── handler `roteiro` ────────────────────────────────────────────────────

  private async executarRoteiro(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const meta = lerMetaPipelineVideo(ctx.entradaBase)
    if (!meta) return this.repassarAdapter(ctx)
    const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
    try {
      return await this.processarRoteiro(ctx, meta, repo)
    } catch (erro) {
      await this.tratarFalhaVideo(ctx, meta, repo, erro, "roteiro")
      throw erro
    }
  }

  private async processarRoteiro(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineVideo,
    repo: RepositorioPipelineArte,
  ): Promise<ResultadoHandlerJob> {
    const peca = await repo.obterPeca(meta.pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`peça ${meta.pecaId} do pipeline de vídeo não existe`)
    }
    const roteiroJaFeito = (peca.metadados as Record<string, unknown> | null)?.roteiroAssetId
    if (typeof roteiroJaFeito === "number" && roteiroJaFeito > 0) {
      // Retomada: roteiro já virou asset e o job render foi enfileirado.
      return {
        custoRealCentavos: ctx.job.custoRealCentavos ?? ctx.job.custoEstimadoCentavos ?? 0,
        promptFinal: null,
      }
    }
    if (!["fila", "gerando", "em_revisao"].includes(peca.status)) {
      throw new FalhaPermanenteError(
        `peça ${peca.id} está em "${peca.status}" — pipeline de vídeo só age em fila/gerando`,
      )
    }
    await repo.transicionarPeca(peca.id, { de: [peca.status], para: "gerando" })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.roteiro_gerando",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      status: "gerando",
    })

    const adapter = ctx.adapter
    if (!adapter) {
      throw new FalhaPermanenteError(
        `nenhum adapter llm ativo para o job de roteiro ${ctx.job.id}`,
      )
    }

    const { [CHAVE_META_PIPELINE]: _meta, ...entradaSemMeta } = ctx.entradaBase
    void _meta
    const r = await this.gerarComContabilidade(
      adapter,
      {
        ...(entradaSemMeta as Omit<EntradaGeracao, "prompt">),
        prompt: ctx.promptVariado,
      },
      ctx,
    )

    const texto = textoDoArtefatoLlm(r.artefato)
    const frases = parseFrasesRoteiro(texto)
    if (frases.length === 0) {
      throw new FalhaTransitoriaError(
        `roteiro sem frases utilizáveis (saída do modelo: ${texto.slice(0, 120) || "vazia"})`,
      )
    }
    // mínimo do formato (§1) é porta de retry no pipeline: validarShots é brando
    // (o fixture de 2 frases continua uma shot list válida); abaixo do mínimo o
    // job falha TRANSITORIO para tentar de novo com variação de prompt.
    const estrutura = ESTRUTURAS[meta.formato]
    if (frases.length < estrutura.frasesMin) {
      throw new FalhaTransitoriaError(
        `roteiro com ${frases.length} frase(s); ${meta.formato} exige ` +
          `${estrutura.frasesMin}–${estrutura.frasesMax} — retry com variação de prompt`,
      )
    }
    const shots = montarShots(meta.formato, frases)
    const validacao = validarShots(meta.formato, shots)
    if (!validacao.ok) {
      throw new FalhaTransitoriaError(
        `shot list inválida: ${validacao.motivos.join("; ")}`,
      )
    }

    const payloadRoteiro = {
      formato: meta.formato,
      modelo: ctx.detalhe?.modelo ?? null,
      identidade: IDENTIDADE_GLOBAL.versao,
      cta: CTA_PADRAO,
      frases,
      shots,
      duracaoTotalEstimada: duracaoTotalEstimada(shots),
      alertas: validacao.alertas,
    }
    const json = `${JSON.stringify(payloadRoteiro, null, 2)}\n`
    const asset = await this.persistirAsset(
      ctx,
      repo,
      Buffer.from(json, "utf8"),
      {
        tipo: "roteiro",
        arquivo: "roteiro.json",
        mime: "application/json",
        tema: `roteiro peca ${meta.pecaId} rev ${meta.rev} (${meta.formato})`,
        tags: ["video", "roteiro", `peca:${meta.pecaId}`, `rev:${meta.rev}`, `formato:${meta.formato}`],
        meta,
      },
    )

    // Próximas etapas dependem da linha image (B-roll) vigente AGORA.
    const brief = await repo.obterBrief(meta.briefId)
    const linhaImage = await this.resolverLinhaAtiva(
      ctx.projetoId,
      { modeloOverrides: brief?.modeloOverrides ?? null },
      "image",
      "imagem",
      meta.preferencias?.image ?? null,
    )
    const nBrolls = shots.filter((s) => s.tipo === "flux_broll").length
    const promptRender = `render peca ${meta.pecaId} rev ${meta.rev}: ${shots.length} slide(s), ${nBrolls} B-roll(s)`

    const metaRender: MetaPipelineVideo = {
      ...meta,
      frases,
      shots,
      roteiroAssetId: asset.id,
      alertaRoteiro: validacao.alertas,
    }
    let jobIdRender: number
    try {
      const enfileirado = await this.deps.enfileirador.enfileirarJob(ctx.projetoId, {
        tipo: "render",
        briefId: meta.briefId,
        provider: String(linhaImage.id),
        modelo: linhaImage.nome,
        prompt: promptRender,
        rev: meta.rev,
        entrada: {
          prompt: promptRender,
          quantidade: Math.max(nBrolls, 1),
          unidadesEstimadas: Math.max(nBrolls, 1),
          duracaoSegundos: duracaoTotalEstimada(shots),
          parametros: { formato: meta.formato, resolucao: meta.resolucao },
          [CHAVE_META_PIPELINE]: metaRender,
        } as NonNullable<Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"]>,
      })
      jobIdRender = enfileirado.job.id
    } catch (erro) {
      throw new FalhaTransitoriaError(
        `falha ao enfileirar job render: ${mensagemDe(erro)}`,
        { cause: erro },
      )
    }

    const custoRoteiro = custoValido(r.custoReal, ctx.job.custoEstimadoCentavos ?? 0)
    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "gerando",
      metadadosPatch: {
        roteiroAssetId: asset.id,
        roteiro: {
          frases,
          shots,
          alertas: validacao.alertas,
          modelo: ctx.detalhe?.modelo ?? null,
          jobId: ctx.job.id,
        },
        custo: {
          porEtapa: [
            ...(this.etapasAnteriores(peca, "roteiro")),
            {
              etapa: "roteiro",
              jobId: ctx.job.id,
              provedorId: adapter.provedorId,
              modelo: ctx.detalhe?.modelo ?? null,
              estimadoCentavos: ctx.job.custoEstimadoCentavos,
              realCentavos: custoRoteiro,
              tokensUsados: r.tokensUsados ?? null,
            },
          ],
        },
      },
    })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.roteiro_pronto",
      pecaId: peca.id,
      rev: meta.rev,
      dados: {
        assetId: asset.id,
        hash: asset.hash,
        nShots: shots.length,
        nBrolls,
        jobIdRender,
        alertas: validacao.alertas,
      },
    })
    return {
      custoRealCentavos: custoRoteiro,
      tokensUsados: r.tokensUsados ?? null,
      duracaoSegundos: duracaoTotalEstimada(shots),
      promptFinal:
        typeof r.promptFinal === "string" && r.promptFinal.trim()
          ? r.promptFinal
          : ctx.promptVariado,
    }
  }

  // ── handler `render` ─────────────────────────────────────────────────────

  private async executarRender(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const meta = lerMetaPipelineVideo(ctx.entradaBase)
    if (!meta || !Array.isArray(meta.shots) || meta.shots.length === 0) {
      return this.repassarAdapter(ctx)
    }
    const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
    try {
      return await this.processarRender(ctx, meta, repo)
    } catch (erro) {
      await this.tratarFalhaVideo(ctx, meta, repo, erro, "render")
      throw erro
    }
  }

  private async processarRender(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineVideo,
    repo: RepositorioPipelineArte,
  ): Promise<ResultadoHandlerJob> {
    const peca = await repo.obterPeca(meta.pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`peça ${meta.pecaId} do pipeline de vídeo não existe`)
    }
    if (!["fila", "gerando", "em_revisao"].includes(peca.status)) {
      throw new FalhaPermanenteError(
        `peça ${peca.id} está em "${peca.status}" — pipeline de vídeo só age em fila/gerando`,
      )
    }
    await repo.transicionarPeca(peca.id, { de: [peca.status], para: "gerando" })

    const env = this.env
    const executor = (this.deps.criarExecutor ?? criarRenderExecutor)(env)
    const { largura, altura } = meta.resolucao
    const demoUrl = await this.resolverDemoUrl(repo, env)
    const alertas: string[] = [...(meta.alertaRoteiro ?? [])]
    const pngs: Array<{ arquivo: string; assetId: number; tipo: string }> = []
    const brolls: Array<{ arquivo: string; assetId: number; shot: number }> = []
    const demos: Array<{ arquivo: string; assetId: number; shot: number }> = []

    const shots = meta.shots as ShotRoteiro[]
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.render_gerando",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      dados: {
        transporte: executor.transporte,
        resolucao: meta.resolucao,
        nShots: shots.length,
        demoUrl: demoUrl ?? null,
      },
    })

    // 1) Demo real §3b (método A): captura da Isa via RenderExecutor.
    const demosPorIndice = new Map<number, CapturaDemoSlide>()
    for (let i = 0; i < shots.length; i += 1) {
      const shot = shots[i] as ShotRoteiro
      if (shot.tipo !== "demo") continue
      const arquivo = `demo${i + 1}.png`
      if (!demoUrl) {
        alertas.push(`demo indisponível: DEMO_URL não configurada (shot ${i + 1} vira slide)`)
        continue
      }
      let captura
      try {
        captura = await executor.capturar({
          rotulo: `demo${i + 1}`,
          url: demoUrl,
          largura,
          altura,
        })
      } catch (erro) {
        if (classeDaFalha(erro) === "transitorio") throw erro
        alertas.push(`demo ${i + 1}: captura falhou (${mensagemDe(erro)})`)
        continue
      }
      const dados = inspecionarImagem(captura.bytes)
      if (!dados) {
        throw new FalhaTransitoriaError(`demo ${i + 1}: print retornado não é imagem válida`)
      }
      const asset = await this.persistirAsset(ctx, repo, captura.bytes, {
        tipo: "imagem",
        arquivo,
        mime: "image/png",
        tema: `demo isa peca ${meta.pecaId} rev ${meta.rev} shot ${i + 1}`,
        tags: [
          "video",
          "demo",
          `peca:${meta.pecaId}`,
          `rev:${meta.rev}`,
          `formato:${meta.formato}`,
        ],
        meta,
      })
      demos.push({ arquivo, assetId: asset.id, shot: i + 1 })
      demosPorIndice.set(i, {
        imagemDataUrl: `data:image/png;base64,${Buffer.from(captura.bytes).toString("base64")}`,
        pergunta: perguntaDemoParaShot(i),
      })
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "video.demo_gravado",
        pecaId: peca.id,
        dados: { assetId: asset.id, arquivo, hash: asset.hash },
      })
    }

    // 2) Slides HTML (identidade versionada) + 1 PNG por slide.
    const slides: SlideGerado[] = gerarSlidesDoRoteiro(shots, meta.resolucao, demosPorIndice)
    for (const slide of slides) {
      const htmlBytes = Buffer.from(slide.html, "utf8")
      const assetHtml = await this.persistirAsset(ctx, repo, htmlBytes, {
        tipo: "slide_html",
        arquivo: slide.arquivo,
        mime: "text/html",
        tema: `slide peca ${meta.pecaId} rev ${meta.rev} (${slide.arquivo})`,
        tags: [
          "video",
          "slide_html",
          `peca:${meta.pecaId}`,
          `rev:${meta.rev}`,
          `formato:${meta.formato}`,
        ],
        meta,
      })
      pngs.push({ arquivo: assetHtml.arquivo, assetId: assetHtml.id, tipo: "slide_html" })

      let captura
      try {
        captura = await executor.capturar({
          rotulo: slide.arquivo.replace(/\.html$/, ""),
          html: slide.html,
          largura,
          altura,
        })
      } catch (erro) {
        if (classeDaFalha(erro) === "transitorio") throw erro
        throw new FalhaTransitoriaError(
          `chrome não renderizou ${slide.arquivo}: ${mensagemDe(erro)}`,
          { cause: erro },
        )
      }
      const dados = inspecionarImagem(captura.bytes)
      if (!dados) {
        throw new FalhaTransitoriaError(
          `PNG de ${slide.arquivo} não é imagem decodificável`,
        )
      }
      if (dados.largura !== largura || dados.altura !== altura) {
        throw new FalhaTransitoriaError(
          `PNG de ${slide.arquivo} mede ${dados.largura}x${dados.altura}, esperado ${largura}x${altura}`,
        )
      }
      const arquivoPng = slide.arquivo.replace(/\.html$/, ".png")
      const assetPng = await this.persistirAsset(ctx, repo, captura.bytes, {
        tipo: "imagem",
        arquivo: arquivoPng,
        mime: "image/png",
        tema: `slide png peca ${meta.pecaId} rev ${meta.rev} (${arquivoPng})`,
        tags: [
          "video",
          "slide_png",
          `peca:${meta.pecaId}`,
          `rev:${meta.rev}`,
          `formato:${meta.formato}`,
        ],
        meta,
      })
      pngs.push({ arquivo: arquivoPng, assetId: assetPng.id, tipo: "png" })
    }

    // 3) B-roll §3a via adapter image (1 imagem por frase), com variação
    //    determinística por attempt (FR-02.3). Erro PERMANENTE do provedor de
    //    imagem degrada para slides (Manual §0/§10); transitorio devolve pra
    //    fila retryar. Brand kit de /config entra nos parâmetros (subtarefa 7
    //    — REQ-F-037); sem brandkit, entrada idêntica à de antes.
    //
    //    task p17 (regressão §7): os `parametros` da linha image do /config
    //    (ex.: `workflow` exigido pelo protocolo comfyui) entram na base do
    //    merge — mesma precedência linha < computados < brandkit que o
    //    pipeline de arte usa (`mesclarParametrosArte`). A linha é resolvida
    //    pelo `provider` do job de render (o MESMO `linhaImage` que o job
    //    registrou no enfileiramento); linha sem `parametros` = comportamento
    //    anterior intato.
    const adapter = ctx.adapter
    // Valor BRUTO do config (mesma forma que o pipeline de arte passa para
    // `mesclarParametrosArte`): o merge aplica `parametrosBrandKit` uma única
    // vez — dupla aplicação aninharia o kit.
    const brandkitCfg = await repo.obterConfiguracao(CHAVE_CONFIG_BRANDKIT)
    const linhaBroll = await this.resolverLinhaBrollDoJob(ctx)
    const linhaBrollParametros = linhaBroll?.parametros ?? null
    let custoBroll = 0
    let nBrollsOk = 0
    for (let i = 0; i < shots.length; i += 1) {
      const shot = shots[i] as ShotRoteiro
      if (shot.tipo !== "flux_broll") continue
      const arquivo = `broll${i + 1}.png`
      if (!adapter) {
        alertas.push(`broll indisponível: job sem adapter image (shot ${i + 1} só terá slide)`)
        continue
      }
      const promptBroll = variarPrompt(montarPromptBroll(shot, meta.formato), ctx.attempt)
      try {
        const r = await this.gerarComContabilidade(
          adapter,
          {
            prompt: promptBroll,
            quantidade: 1,
            parametros: mesclarParametrosVideo(
              linhaBrollParametros,
              { size: meta.formato === "short" ? "1024x1536" : "1024x1024" },
              brandkitCfg,
            ),
          },
          ctx,
        )
        const bytes = await bytesDoArtefato(r.artefato, ctx.signal)
        const dados = inspecionarImagem(bytes)
        if (!dados) {
          throw new FalhaTransitoriaError(`broll ${i + 1}: resposta não é imagem decodificável`)
        }
        const asset = await this.persistirAsset(ctx, repo, bytes, {
          tipo: "imagem",
          arquivo,
          mime: "image/png",
          tema: `broll peca ${meta.pecaId} rev ${meta.rev} shot ${i + 1}`,
          tags: [
            "video",
            "broll",
            `peca:${meta.pecaId}`,
            `rev:${meta.rev}`,
            `formato:${meta.formato}`,
          ],
          meta,
        })
        brolls.push({ arquivo, assetId: asset.id, shot: i + 1 })
        nBrollsOk += 1
        custoBroll += custoValido(r.custoReal)
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "video.broll_gravado",
          pecaId: peca.id,
          dados: { assetId: asset.id, arquivo, hash: asset.hash, custoRealCentavos: r.custoReal },
        })
      } catch (erro) {
        if (classeDaFalha(erro) === "transitorio") throw erro
        alertas.push(`broll ${i + 1}: provider falhou em definitivo (${mensagemDe(erro)})`)
      }
    }

    const custoRender = custoBroll
    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "gerando",
      metadadosPatch: {
        render: {
          concluido: true,
          transporte: executor.transporte,
          resolucao: meta.resolucao,
          identidade: IDENTIDADE_GLOBAL.versao,
          pngs: pngs.filter((p) => p.tipo === "png").map((p) => p.assetId),
          slidesHtml: pngs.filter((p) => p.tipo === "slide_html").map((p) => p.assetId),
          brolls: brolls.map((b) => b.assetId),
          demos: demos.map((d) => d.assetId),
          nBrollsOk,
          alertas,
          em: new Date().toISOString(),
        },
        custo: {
          porEtapa: [
            ...this.etapasAnteriores(peca, "render"),
            {
              etapa: "render",
              jobId: ctx.job.id,
              provedorId: adapter?.provedorId ?? null,
              modelo: ctx.detalhe?.modelo ?? null,
              estimadoCentavos: ctx.job.custoEstimadoCentavos,
              realCentavos: custoRender,
              tokensUsados: null,
            },
          ],
        },
      },
    })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.render_pronto",
      pecaId: peca.id,
      rev: meta.rev,
      dados: {
        nSlides: slides.length,
        nBrolls: nBrollsOk,
        nDemos: demos.length,
        transporte: executor.transporte,
        custoRealCentavos: custoRender,
        alertas,
      },
    })
    return {
      custoRealCentavos: custoRender,
      duracaoSegundos: duracaoTotalEstimada(shots),
      promptFinal: null,
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async resolverDemoUrl(
    repo: RepositorioPipelineArte,
    env: Record<string, string | undefined>,
  ): Promise<string | null> {
    const bruto = env.DEMO_URL?.trim()
    if (bruto && /^https?:\/\//i.test(bruto)) return bruto
    const cfg = await repo.obterConfiguracao("demo.url")
    const url = (cfg as { url?: unknown } | null)?.url
    return typeof url === "string" && /^https?:\/\//i.test(url.trim()) ? url.trim() : null
  }

  /** overrides do brief (`modeloOverrides.<chave>`) → 1ª linha ativa do tipo. */
  private async resolverLinhaAtiva(
    projetoId: number,
    brief: { modeloOverrides: Record<string, unknown> | null },
    tipo: "llm" | "image",
    chaveOverride: "roteiro" | "imagem",
    preferencia?: number | null,
  ): Promise<ResumoProvedor> {
    const override = (brief.modeloOverrides?.[chaveOverride] ?? null) as Record<
      string,
      unknown
    > | null
    const todos = await this.deps.registry.listarResumos(projetoId)
    const ativas = todos.filter((l) => l.ativo && l.tipo === tipo)
    if (override?.providerId != null) {
      const alvo = ativas.find((l) => l.id === Number(override.providerId))
      if (!alvo) {
        throw new Error(
          `PipelineVideo: provedor ${String(override.providerId)} do brief não é um modelo ${tipo} ativo em /config`,
        )
      }
      return alvo
    }
    if (override?.modelo) {
      const alvo = ativas.find(
        (l) => l.nome.trim().toLowerCase() === String(override.modelo).trim().toLowerCase(),
      )
      if (alvo) return alvo
    }
    // Default do agente (t8): vale se ativo e do tipo; senão cai no padrão.
    if (preferencia != null) {
      const pref = ativas.find((l) => l.id === Number(preferencia))
      if (pref) return pref
    }
    const alvo = ativas[0]
    if (!alvo) {
      throw new Error(
        `PipelineVideo: nenhum modelo ativo do tipo ${tipo} em provedores_modelos (/config)`,
      )
    }
    return alvo
  }

  /**
   * task p17: linha de B-roll do job de render = a MESMA linha image que o
   * enfileiramento registrou em `job.provider` (resolvida no handler roteiro).
   * Devolve o resumo COM `parametros` (base do merge na entrada do adapter);
   * `null` quando o provider não é numérico ou a linha sumiu/foi desativada
   * entre o enfileiramento e a execução — nesse caso o merge cai na base
   * vazia (comportamento anterior, sem erro novo).
   */
  private async resolverLinhaBrollDoJob(
    ctx: ContextoExecucaoJob,
  ): Promise<ResumoProvedor | null> {
    const providerId = extrairProviderId(ctx.detalhe?.provider ?? null)
    if (providerId == null) return null
    try {
      return await this.deps.registry.resumoPorId(ctx.projetoId, providerId)
    } catch {
      return null
    }
  }

  /** Costura o patch de custo preservando etapas anteriores da MESMA rev. */
  private etapasAnteriores(
    peca: { metadados: Record<string, unknown> | null },
    etapaAtual: string,
  ): ResultadoEtapa[] {
    const custo = (peca.metadados as { custo?: { porEtapa?: ResultadoEtapa[] } } | null)?.custo
    const lista = Array.isArray(custo?.porEtapa) ? custo!.porEtapa! : []
    return lista.filter((e) => e && e.etapa !== etapaAtual)
  }

  /** INSERT com dedup por sha256 + upload imutável (mesma política arte). */
  private async persistirAsset(
    ctx: ContextoExecucaoJob,
    repo: RepositorioPipelineArte,
    bytes: Uint8Array,
    spec: {
      tipo: string
      arquivo: string
      mime: string
      tema: string
      tags: string[]
      meta: MetaPipelineVideo
    },
  ): Promise<{ id: number; hash: string; url: string; arquivo: string; reutilizado: boolean }> {
    const hash = sha256Hex(bytes)
    const existente = await repo.buscarAssetPorHash(hash)
    if (existente && !existente.url.startsWith("pendente://")) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "video.asset_dedup",
        pecaId: spec.meta.pecaId,
        dados: { assetId: existente.id, hash, arquivo: spec.arquivo },
      })
      return {
        id: existente.id,
        hash,
        url: existente.url,
        arquivo: spec.arquivo,
        reutilizado: true,
      }
    }
    const assetId = existente?.id ?? (await this.novoAsset(repo, ctx, spec, hash))
    const chave = await this.gravarComClassificacao(assetId, spec.arquivo, bytes, spec.mime)
    await repo.definirUrlAsset(assetId, chave)
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.asset_gravado",
      pecaId: spec.meta.pecaId,
      dados: { assetId, hash, arquivo: spec.arquivo, chave, byteSize: bytes.length },
    })
    return { id: assetId, hash, url: chave, arquivo: spec.arquivo, reutilizado: false }
  }

  private async novoAsset(
    repo: RepositorioPipelineArte,
    ctx: ContextoExecucaoJob,
    spec: { tipo: string; tema: string; tags: string[]; meta: MetaPipelineVideo },
    hash: string,
  ): Promise<number> {
    const criado = await repo.inserirAsset({
      tipo: spec.tipo,
      url: urlPendenteAsset(hash),
      hash,
      origem: "job",
      jobId: ctx.job.id,
      pecaOrigemId: spec.meta.pecaId,
      tema: spec.tema,
      campanhaId: spec.meta.campanhaId,
      tags: spec.tags,
    })
    if (!criado) {
      throw new FalhaTransitoriaError(`falha ao registrar asset ${spec.tipo} (hash ${hash.slice(0, 8)}…)`)
    }
    return criado.id
  }

  private async gravarComClassificacao(
    assetId: number,
    arquivo: string,
    bytes: Uint8Array,
    mime: string,
  ): Promise<string> {
    try {
      const gravado = await this.deps.storage.gravarAsset(
        assetId,
        arquivo,
        Readable.from([Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]),
        mime,
        bytes.length,
      )
      return gravado.chave
    } catch (erro) {
      if (erro instanceof FalhaPermanenteError) throw erro
      throw new FalhaTransitoriaError(`upload do artefato falhou: ${mensagemDe(erro)}`, {
        cause: erro,
      })
    }
  }

  /** `adapter.gerar` com contabilização de despesa incorrida em falha. */
  private async gerarComContabilidade(
    adapter: AdapterGeracao,
    entrada: EntradaGeracao,
    ctx: ContextoExecucaoJob,
  ): Promise<Awaited<ReturnType<AdapterGeracao["gerar"]>>> {
    try {
      return await adapter.gerar(entrada)
    } catch (erro) {
      const cobrado = (erro as { custoRealCentavos?: unknown } | null)?.custoRealCentavos
      if (typeof cobrado === "number" && Number.isInteger(cobrado) && cobrado >= 0) {
        await ctx.registrarCusto({ custoRealCentavos: cobrado }).catch(() => "no-op")
      }
      throw classeDaFalha(erro) === "transitorio"
        ? new FalhaTransitoriaError(mensagemDe(erro), { cause: erro })
        : new FalhaPermanenteError(mensagemDe(erro), { cause: erro })
    }
  }

  /** A peça acompanha a fila: retry → volta a `fila`; esgotada → `falho`. */
  private async tratarFalhaVideo(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineVideo,
    repo: RepositorioPipelineArte,
    erro: unknown,
    etapa: "roteiro" | "render",
  ): Promise<void> {
    const maxAttempts = ctx.job.maxAttempts ?? 2
    const retriesUsados = Math.max((ctx.job.attempt ?? ctx.attempt) - 1, 0)
    const permanente = classeDaFalha(erro) === "permanente"
    const definitiva = permanente || retriesUsados >= maxAttempts
    const motivo = `[${etapa}] ${mensagemDe(erro)}`
    try {
      if (definitiva) {
        const mudou = await repo.transicionarPeca(meta.pecaId, {
          de: ["fila", "gerando"],
          para: "falho",
          metadadosPatch: {
            falha: { motivo, etapa, attempt: ctx.attempt, definitiva: true, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "video.falho",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: mudou ? "falho" : null,
          motivo,
          dados: { etapa, classe: permanente ? "permanente" : "transitorio_esgotado" },
        })
      } else {
        await repo.transicionarPeca(meta.pecaId, {
          de: ["gerando", "fila"],
          para: "fila",
          metadadosPatch: {
            falha: { motivo, etapa, attempt: ctx.attempt, definitiva: false, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "video.retry_agendado",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: "fila",
          motivo,
          dados: { etapa },
        })
      }
    } catch (erroRepo) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "video.erro_de_estado",
        pecaId: meta.pecaId,
        motivo: `falha ao atualizar estado da peça: ${mensagemDe(erroRepo)}`,
      }).catch(() => undefined)
    }
  }

  /** Jobs do tipo SEM marcador de vídeo → caminho padrão do worker. */
  private async repassarAdapter(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const { [CHAVE_META_PIPELINE]: _meta, ...entradaSemMeta } = ctx.entradaBase
    void _meta
    if (!ctx.adapter) {
      throw new FalhaPermanenteError(
        `nenhum adapter/executor para o tipo "${ctx.job.tipo ?? "?"}" do job ${ctx.job.id} ` +
          `(linha sem provider/modelo ativo em provedores_modelos)`,
      )
    }
    const entrada = { ...entradaSemMeta, prompt: ctx.promptVariado } as EntradaGeracao
    try {
      const r = await ctx.adapter.gerar(entrada)
      return {
        custoRealCentavos: r.custoReal,
        tokensUsados: r.tokensUsados,
        duracaoSegundos: r.duracaoSegundos,
        promptFinal:
          typeof r.promptFinal === "string" && r.promptFinal.trim()
            ? r.promptFinal
            : ctx.promptVariado,
      }
    } catch (erro) {
      const cobrado = (erro as { custoRealCentavos?: unknown } | null)?.custoRealCentavos
      if (typeof cobrado === "number" && Number.isInteger(cobrado) && cobrado >= 0) {
        await ctx.registrarCusto({ custoRealCentavos: cobrado }).catch(() => "no-op")
      }
      throw classeDaFalha(erro) === "transitorio"
        ? new FalhaTransitoriaError(mensagemDe(erro), { cause: erro })
        : new FalhaPermanenteError(mensagemDe(erro), { cause: erro })
    }
  }

  private async anexarEvento(
    repo: RepositorioPipelineArte,
    jobId: number,
    evento: EventoPipelineArte,
  ): Promise<void> {
    try {
      await repo.anexarEventoPipeline(jobId, { ...evento, em: new Date().toISOString() })
    } catch {
      /* log de pipeline nunca trava a esteira */
    }
  }
}

/** Artefato de adapter LLM (string | {response|text|content|choices}) → texto. */
export function textoDoArtefatoLlm(artefato: unknown): string {
  if (typeof artefato === "string") return artefato
  if (artefato == null) return ""
  if (Array.isArray(artefato)) return textoDoArtefatoLlm(artefato[0])
  if (typeof artefato === "object") {
    const bruto = artefato as Record<string, unknown>
    for (const chave of ["response", "output", "text", "content"]) {
      const v = bruto[chave]
      if (typeof v === "string" && v.trim()) return v
    }
    const choices = bruto.choices
    if (Array.isArray(choices) && choices.length > 0) {
      const primeiro = choices[0] as { message?: { content?: unknown }; text?: unknown }
      const conteudo = primeiro?.message?.content ?? primeiro?.text
      if (typeof conteudo === "string" && conteudo.trim()) return conteudo
    }
  }
  return ""
}
