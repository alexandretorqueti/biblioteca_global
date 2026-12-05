/**
 * PipelineVerificacao — job `verificacao` por peça+rev (macro #11,
 * subtarefa 7; gate §7/§11 da transição `pronta`).
 *
 * Fluxo (vídeo): o worker enfileira `verificacao` após CADA sucesso de
 * `montagem` (hook pós-sucesso — subtarefa 6 entrega a peça em `em_revisao`
 * aguardando o gate). O handler mede o MP4 final pelo RenderExecutor
 * (transporte da config; zero binário hardcoded):
 *   1. `ffprobe -show_streams -show_format`  → streams, resolução, fps, pix_fmt, duração
 *   2. `ffmpeg -vf select='gt(scene,T)',metadata=print:file=-` → cortes visuais (pts_time)
 *   3. `ffmpeg -af astats…,ametadata=print:file=-` → RMS global (≡ volumedetect mean_volume)
 * e cruza com o plano gravado nas etapas (`metadados.timeline/render/roteiro`
 * + meta do job). Resultado POR ITEM em `jobs.logs` (evento
 * `verificacao.item`) + espelho §11 em `pecas.metadados.checklist`
 * (rev + timestamp + origem). Tudo passa ⇒ peça vira `pronta` (pelo guard
 * `podeMarcarPronta`). Reprovação ⇒
 *   - só itens regeneráveis (contêiner/timeline) E meta de vídeo disponível
 *     E orçamento de remontagem aberto ⇒ `montagem` re-enfileirada
 *     (`metadados.verificacaoRemontagens` conta; máx. = config, default 2 =
 *     retries da fila) e o job falha PERMANENTE com motivo (fila segue);
 *   - contrário ⇒ peça `falho` com motivo (job falho + notificação do
 *     worker).
 *
 * Fluxo (arte): a verificação mínima da subtarefa 4 roda inline no job
 * `imagem` (contrato merged — UC-01); este handler cobre o MESMO job para
 * re-checks isolados de arte, reaproveitando `verificarArte` e projetando o
 * resultado em itens §11.
 *
 * Regras de imutabilidade: peça em status pós-aprovação
 * (`aprovada|agendada|publicando|publicada|analisando|cancelado`) NÃO é
 * re-verificável; job de rev desatualizada falha permanente; verificação
 * SEMPRE aponta para a rev corrente.
 *
 * Re-check interno (CLI/endpoint): `reexecutarVerificacao(projetoId, pecaId)`
 * enfileira um job `verificacao` novo para a rev corrente — é o ponto de
 * entrada do operador (console/Nest/CLI) sem expor rota pública.
 */
import { Logger } from "@nestjs/common"
import {
  FalhaPermanenteError,
  FalhaTransitoriaError,
} from "../../../../common/fila/tipos"
import type { JobFila } from "../../../../common/fila"
import { EnfileiradorService } from "../../enfileirador.service"
import type { ResolvedorDeFilas } from "../../fila-resolvedor"
import type { ContextoExecucaoJob, OrquestradorWorker, ResultadoHandlerJob } from "../../orquestrador-worker"
import { CHAVE_META_PIPELINE, type GravadorArtefato, type UtmArte } from "../arte"
import type {
  ResolvedorDeRepositorioArte,
  RepositorioPipelineArte,
} from "../arte.repositorio"
import { lerMetaPipelineVideo, type MetaPipelineVideo } from "../video"
import { ESTRUTURAS, type ShotRoteiro } from "../video/roteiro"
import {
  ARQUIVO_SAIDA_MP4,
  type LeitorArtefato,
} from "../video/montagem"
import {
  criarRenderExecutor,
  type ComandoMidia,
  type RenderExecutorMidia,
  type PortaExecucao,
} from "../video/render-executor"
import { resolverEspecificacaoCanal, verificarArte } from "../verificacao-arte"
import {
  CHAVE_CONFIG_VERIFICACAO,
  CHAVE_META_VERIFICACAO,
  construirEspelhoChecklist,
  itensDeResultadoArte,
  lerConfigVerificacao,
  lerMetaJobVerificacao,
  type ConfigVerificacao,
  type MetaJobVerificacao,
} from "./contratos"
import { STATUS_IMUTAVEIS, podeMarcarPronta } from "./guarda"
import {
  parseCortesPtsTime,
  parseProbeFfprobe,
  parseRmsGlobalDb,
} from "./medicoes"
import { ehFormatoVideo, montarItensVideo, type TimelineEspejada } from "./itens"

const logger = new Logger("PipelineVerificacao")

export interface PipelineVerificacaoDeps {
  arte: ResolvedorDeRepositorioArte
  enfileirador: EnfileiradorService
  storage: GravadorArtefato & LeitorArtefato
  /** Quando informado, o guard valida a trilha do job na fila (obterJob). */
  filas?: ResolvedorDeFilas
  env?: Record<string, string | undefined>
  criarExecutor?: (
    env: Record<string, string | undefined>,
    porta?: PortaExecucao,
  ) => RenderExecutorMidia
}

async function baixarBytes(storage: LeitorArtefato, chave: string): Promise<Buffer> {
  const { stream } = await storage.baixar(chave)
  const pedacos: Buffer[] = []
  for await (const pedaco of stream) {
    pedacos.push(Buffer.isBuffer(pedaco) ? pedaco : Buffer.from(pedaco as Uint8Array))
  }
  return Buffer.concat(pedacos)
}

interface MetadadosPeca {
  timeline?: TimelineEspejada
  render?: {
    brolls?: Array<{ arquivo: string; assetId: number; shot: number }>
    demos?: Array<{ arquivo: string; assetId: number; shot: number }>
    resolucao?: { largura: number; altura: number }
  } | null
  roteiro?: { shots?: ShotRoteiro[]; frases?: string[] } | null
  montagem?: {
    resolucao?: { largura: number; altura: number }
    concluido?: boolean
  } | null
  utm?: UtmArte
  verificacaoRemontagens?: { rev: number; count: number } | null
  [chave: string]: unknown
}

/** Comandos de medição §7 (stdout é o canal de resultado — ver medicoes.ts). */
export function comandosVerificacao(cfg: ConfigVerificacao): ComandoMidia[] {
  return [
    {
      binaria: "ffprobe",
      args: [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        `{F:${ARQUIVO_SAIDA_MP4}}`,
      ],
    },
    {
      binaria: "ffmpeg",
      args: [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        `{F:${ARQUIVO_SAIDA_MP4}}`,
        "-vf",
        `select='gt(scene,${cfg.cenaThreshold})',metadata=print:file=-`,
        "-an",
        "-f",
        "null",
        "-",
      ],
    },
    {
      binaria: "ffmpeg",
      args: [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        `{F:${ARQUIVO_SAIDA_MP4}}`,
        "-af",
        "astats=metadata=1:reset=0,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
        "-vn",
        "-f",
        "null",
        "-",
      ],
    },
  ]
}

export class PipelineVerificacao {
  constructor(private readonly deps: PipelineVerificacaoDeps) {}

  private get env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  private executor(): RenderExecutorMidia {
    const criar =
      this.deps.criarExecutor ??
      ((env, porta) => criarRenderExecutor(env, porta))
    return criar(this.env)
  }

  registrarNo(worker: OrquestradorWorker): void {
    worker.registrarHandler("verificacao", (ctx) => this.executar(ctx))
    // Gate UC-02: cada montagem bem-sucedida dispara UMA verificação da rev.
    worker.registrarAposSucesso("montagem", async (ctx) => {
      const metaVideo = lerMetaPipelineVideo(ctx.entradaBase)
      if (!metaVideo) return
      try {
        await this.enfileirarParaRev(ctx.projetoId, metaVideo.pecaId, metaVideo.briefId, {
          motivo: "pos-montagem",
          rev: metaVideo.rev,
          formato: metaVideo.formato,
          video: metaVideo as unknown as Record<string, unknown>,
        })
      } catch (erro) {
        // fila nunca trava por hook: o re-check interno recupera.
        logger.warn(
          `verificacao: falha ao enfileirar pós-montagem da peça ${metaVideo.pecaId}: ` +
            (erro instanceof Error ? erro.message : String(erro)),
        )
      }
    })
  }

  // ==========================================================================
  // Enfileiramento
  // ==========================================================================

  private async enfileirarParaRev(
    projetoId: number,
    pecaId: number,
    briefId: number,
    args: {
      motivo: string
      rev: number
      formato: string
      video?: Record<string, unknown> | null
      especificacao?: MetaJobVerificacao["especificacao"]
    },
  ): Promise<{ jobId: number; custoEstimadoCentavos: number }> {
    const meta: MetaJobVerificacao = {
      origem: "verificacao",
      pecaId,
      briefId,
      rev: args.rev,
      formato: args.formato,
      video: args.video ?? null,
      especificacao: args.especificacao ?? null,
      motivo: args.motivo,
    }
    const prompt = `verificação §7/§11 peça ${pecaId} rev ${args.rev} (${args.motivo})`
    const enfileirado = await this.deps.enfileirador.enfileirarJob(projetoId, {
      tipo: "verificacao",
      briefId,
      provider: null,
      modelo: null,
      prompt,
      rev: args.rev,
      entrada: {
        prompt,
        quantidade: 1,
        [CHAVE_META_VERIFICACAO]: meta,
      } as Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"],
    })
    return { jobId: enfileirado.job.id, custoEstimadoCentavos: enfileirado.custoEstimadoCentavos }
  }

  /**
   * Re-check isolado (CLI/endpoint interno): enfileira job `verificacao` para
   * a REV CORRENTE da peça. Publicada/imutável ⇒ recusa (correção = peça
   * derivada, rev+1 — regra da máquina de estados).
   */
  async reexecutarVerificacao(args: {
    projetoId: number
    pecaId: number
    /** Motivo gravado na meta (default `recheck`; fachada t8 usa o seu). */
    motivo?: string
    /** Especificação congelada (carrossel t8); se ausente, resolve do canal. */
    especificacao?: MetaJobVerificacao["especificacao"]
  }): Promise<{ jobId: number; rev: number }> {
    const repo = await this.deps.arte.paraProjeto(args.projetoId)
    const peca = await repo.obterPeca(args.pecaId)
    if (!peca) throw new FalhaPermanenteError(`re-check: peça ${args.pecaId} não existe`)
    if ((STATUS_IMUTAVEIS as readonly string[]).includes(peca.status)) {
      throw new FalhaPermanenteError(
        `re-check: peça ${peca.id} está em "${peca.status}" — publicada/imutável não é re-verificável ` +
          `(correção = peça derivada rev+1)`,
      )
    }
    const metaVideo = ehFormatoVideo(peca.formato)
      ? this.reconstruirMetaVideo(peca)
      : null
    let especificacao: MetaJobVerificacao["especificacao"] = args.especificacao ?? null
    if (especificacao === null && !ehFormatoVideo(peca.formato)) {
      const canal = await repo.obterCanal(peca.canalId)
      especificacao = await resolverEspecificacaoCanal(
        { id: canal?.id ?? peca.canalId, tipo: canal?.tipo ?? null },
        async (chave) => await repo.obterConfiguracao(chave),
      )
    }
    const enfileirado = await this.enfileirarParaRev(args.projetoId, peca.id, peca.briefId, {
      motivo: args.motivo ?? "recheck",
      rev: peca.rev,
      formato: peca.formato,
      video: metaVideo,
      especificacao,
    })
    return { jobId: enfileirado.jobId, rev: peca.rev }
  }

  /** Reconstrói a meta de vídeo (p/ remontagem) a partir do estado da peça. */
  private reconstruirMetaVideo(
    peca: { id: number; briefId: number; rev: number; formato: string; canalId: number | null; metadados: Record<string, unknown> | null },
  ): Record<string, unknown> {
    const m = (peca.metadados ?? {}) as MetadadosPeca
    const estrutura = ESTRUTURAS[peca.formato as keyof typeof ESTRUTURAS]
    const resolucao =
      m.montagem?.resolucao ?? m.render?.resolucao ?? estrutura?.resolucao ?? { largura: 1920, altura: 1080 }
    const meta: MetaPipelineVideo = {
      origem: "video",
      pecaId: peca.id,
      briefId: peca.briefId,
      rev: peca.rev,
      formato: peca.formato as MetaPipelineVideo["formato"],
      canalId: peca.canalId ?? 0,
      campanhaId: (m.campanhaId as number | null | undefined) ?? null,
      resolucao,
      utm: m.utm ?? { source: "", campaign: "", content: "", query: "", shortlink: null },
      frases: m.roteiro?.frases,
      shots: m.roteiro?.shots,
    }
    return meta as unknown as Record<string, unknown>
  }

  // ==========================================================================
  // Handler do job `verificacao`
  // ==========================================================================

  private async executar(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const meta = lerMetaJobVerificacao(ctx.entradaBase)
    if (!meta) {
      throw new FalhaPermanenteError("verificacao: job sem meta pipeline_verificacao na entrada")
    }
    const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
    const peca = await repo.obterPeca(meta.pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`verificacao: peça ${meta.pecaId} não existe`)
    }
    if ((STATUS_IMUTAVEIS as readonly string[]).includes(peca.status)) {
      throw new FalhaPermanenteError(
        `verificacao: peça ${peca.id} em "${peca.status}" é publicada/imutável — não é re-verificável`,
      )
    }
    if (meta.rev !== peca.rev) {
      throw new FalhaPermanenteError(
        `verificacao: job da rev ${meta.rev} ≠ rev corrente ${peca.rev} (sempre a rev corrente)`,
      )
    }

    const cfg = lerConfigVerificacao(await repo.obterConfiguracao(CHAVE_CONFIG_VERIFICACAO))
    const video = ehFormatoVideo(peca.formato)
    const { itens, duracaoSegundos } = video
      ? await this.medirVideo(ctx, repo, peca, meta, cfg)
      : await this.medirArte(ctx, repo, peca, meta)

    // Resultado por item → jobs.logs (§11 auditável por critério).
    for (const item of itens) {
      await repo.anexarEventoPipeline(ctx.job.id, {
        tipo: "verificacao.item",
        pecaId: peca.id,
        rev: peca.rev,
        dados: {
          itemId: item.id,
          criterio: item.criterio,
          esperado: item.esperado,
          obtido: item.obtido,
          pass: item.pass,
          regeneravel: item.regeneravel,
          ...(item.motivo ? { motivo: item.motivo } : {}),
        },
      })
    }

    const espelho = construirEspelhoChecklist({
      pecaRev: peca.rev,
      origem: "job_verificacao",
      jobId: ctx.job.id,
      formato: peca.formato,
      itens,
    })
    // Espelho §11 persistido ANTES de qualquer decisão (rev + timestamp).
    await repo.transicionarPeca(peca.id, {
      de: [peca.status],
      para: peca.status,
      metadadosPatch: { checklist: espelho },
    })
    await repo.anexarEventoPipeline(ctx.job.id, {
      tipo: "verificacao.concluida",
      pecaId: peca.id,
      rev: peca.rev,
      dados: { ok: espelho.ok, reprovados: espelho.resumo.reprovados },
    })

    if (!espelho.ok) {
      const motivo = espelho.resumo.motivos.join("; ")
      await this.tratarReprovacao(ctx, repo, peca.id, peca.rev, meta, cfg, itens)
      throw new FalhaPermanenteError(`verificação §7/§11 reprovada: ${motivo}`)
    }

    // Gate: trilha completa do job + espelho ok na rev corrente.
    const gate = await podeMarcarPronta(
      { repo, obterJob: await this.obterJobDaFila(ctx.projetoId) },
      peca.id,
      peca.rev,
      { jobEmExecucaoId: ctx.job.id },
    )
    if (!gate.ok) {
      await repo.anexarEventoPipeline(ctx.job.id, {
        tipo: "verificacao.gate_bloqueou",
        pecaId: peca.id,
        rev: peca.rev,
        motivo: gate.motivos.join("; "),
      })
      throw new FalhaPermanenteError(`gate 'pronta' bloqueou: ${gate.motivos.join("; ")}`)
    }
    const fez = await repo.transicionarPeca(peca.id, {
      de: ["fila", "gerando", "em_revisao", "pronta"],
      para: "pronta",
      // remontagem nova = contagem zerada para a próxima eventual reprovação
      ...(ehFormatoVideo(peca.formato)
        ? { metadadosPatch: { verificacaoRemontagens: { rev: peca.rev, count: 0, em: new Date().toISOString() } } }
        : {}),
    })
    if (!fez) {
      throw new FalhaTransitoriaError(
        `verificacao: estado "${(await repo.obterPeca(peca.id))?.status}" não aceita 'pronta' agora`,
      )
    }
    await repo.anexarEventoPipeline(ctx.job.id, {
      tipo: "verificacao.pronta",
      pecaId: peca.id,
      rev: peca.rev,
      status: "pronta",
      dados: { itens: itens.length, duracaoSegundos: duracaoSegundos ?? null },
    })
    return { custoRealCentavos: 0, duracaoSegundos: duracaoSegundos ?? null, promptFinal: null }
  }

  private async obterJobDaFila(
    projetoId: number,
  ): Promise<((jobId: number) => Promise<JobFila | null>) | undefined> {
    const filas = this.deps.filas
    if (!filas) return undefined
    const fila = await filas.paraProjeto(projetoId)
    return (jobId: number) => fila.obterJob(jobId)
  }

  // ==========================================================================
  // Reprovação: remontagem regenerável ou peça `falho`
  // ==========================================================================

  private async tratarReprovacao(
    ctx: ContextoExecucaoJob,
    repo: RepositorioPipelineArte,
    pecaId: number,
    rev: number,
    meta: MetaJobVerificacao,
    cfg: ConfigVerificacao,
    itens: ReturnType<typeof itensDeResultadoArte>,
  ): Promise<void> {
    const reprovados = itens.filter((i) => !i.pass)
    const todosRegen = reprovados.every((i) => i.regeneravel)
    const peca = await repo.obterPeca(pecaId)
    const m = (peca?.metadados ?? {}) as MetadadosPeca
    const contador =
      m.verificacaoRemontagens && m.verificacaoRemontagens.rev === rev
        ? m.verificacaoRemontagens.count
        : 0
    const metaVideo =
      meta.video &&
      typeof meta.video === "object" &&
      (meta.video as Record<string, unknown>).origem === "video" &&
      (meta.video as Record<string, unknown>).pecaId === pecaId
        ? (meta.video as unknown as MetaPipelineVideo)
        : null

    if (todosRegen && ehFormatoVideo(meta.formato) && metaVideo && contador < cfg.reexecucoesMontagemMax) {
      // Reset da idempotência da montagem (subtarefa 6 pula se concluído) e
      // do contador; o hook pós-montagem enfileirá a nova verificação.
      await repo.transicionarPeca(pecaId, {
        de: [peca?.status ?? "em_revisao"],
        para: peca?.status ?? "em_revisao",
        metadadosPatch: {
          montagem: { concluido: false, reexecutadaDe: ctx.job.id, em: new Date().toISOString() },
          verificacaoRemontagens: { rev, count: contador + 1, em: new Date().toISOString() },
        },
      })
      const prompt = `remontagem ${contador + 1}/${cfg.reexecucoesMontagemMax} peça ${pecaId} rev ${rev}`
      const enfileirado = await this.deps.enfileirador.enfileirarJob(ctx.projetoId, {
        tipo: "montagem",
        briefId: metaVideo.briefId,
        provider: null,
        modelo: null,
        prompt,
        rev,
        entrada: {
          prompt,
          quantidade: 1,
          [CHAVE_META_PIPELINE]: metaVideo,
        } as Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"],
      })
      await repo.anexarEventoPipeline(ctx.job.id, {
        tipo: "verificacao.remontagem_enfileirada",
        pecaId,
        rev,
        dados: {
          jobIdMontagem: enfileirado.job.id,
          tentativa: contador + 1,
          max: cfg.reexecucoesMontagemMax,
          reprovados: reprovados.map((i) => i.id),
        },
      })
      return
    }

    const motivo = reprovados
      .map((i) => `${i.id}: ${i.motivo ?? i.criterio}`)
      .join("; ")
    const fez = await repo.transicionarPeca(pecaId, {
      de: [peca?.status ?? "em_revisao"],
      para: "falho",
      metadadosPatch: {
        falha: { motivo: `verificação §7/§11: ${motivo}`, etapa: "verificacao", rev, em: new Date().toISOString() },
      },
    })
    await repo.anexarEventoPipeline(ctx.job.id, {
      tipo: "verificacao.reprovada",
      pecaId,
      rev,
      motivo,
      dados: { reprovados: reprovados.map((i) => i.id), transicaoFalho: fez },
    })
  }

  // ==========================================================================
  // Medição — vídeo
  // ==========================================================================

  private async medirVideo(
    ctx: ContextoExecucaoJob,
    _repo: RepositorioPipelineArte,
    peca: { id: number; formato: string; artefinalUrl: string | null; metadados: Record<string, unknown> | null },
    meta: MetaJobVerificacao,
    cfg: ConfigVerificacao,
  ): Promise<{ itens: ReturnType<typeof montarItensVideo>; duracaoSegundos: number | null }> {
    const m = (peca.metadados ?? {}) as MetadadosPeca
    const timeline = m.timeline
    if (
      !timeline ||
      !Array.isArray(timeline.offsetsMs) ||
      typeof timeline.totalMs !== "number"
    ) {
      throw new FalhaPermanenteError(
        `verificacao: peça ${peca.id} sem metadados.timeline — nada contra o que verificar`,
      )
    }
    if (!peca.artefinalUrl) {
      throw new FalhaPermanenteError(
        `verificacao: peça ${peca.id} sem artefinalUrl (MP4) — remontar antes de verificar`,
      )
    }
    const mp4 = await baixarBytes(this.deps.storage, peca.artefinalUrl).catch((erro) => {
      throw new FalhaTransitoriaError(
        `verificacao: falha ao baixar MP4 da peça ${peca.id}: ${
          erro instanceof Error ? erro.message : String(erro)
        }`,
        { cause: erro },
      )
    })
    if (mp4.length === 0) {
      throw new FalhaPermanenteError(`verificacao: MP4 da peça ${peca.id} vazio`)
    }

    const resultado = await this.executor().executarMidia({
      rotulo: `verificacao-peca-${peca.id}-rev${meta.rev}`,
      enviar: [{ nome: ARQUIVO_SAIDA_MP4, bytes: new Uint8Array(mp4) }],
      comandos: comandosVerificacao(cfg),
    })
    let probeJson: unknown
    try {
      probeJson = JSON.parse(resultado.saidas[0] ?? "{}")
    } catch {
      throw new FalhaTransitoriaError("verificacao: ffprobe devolveu JSON ilegível")
    }
    const probe = parseProbeFfprobe(probeJson)
    const cortesMs = parseCortesPtsTime(resultado.saidas[1] ?? "")
    const rmsDb = parseRmsGlobalDb(resultado.saidas[2] ?? "")

    const estrutura = ESTRUTURAS[peca.formato as keyof typeof ESTRUTURAS]
    const esperado =
      (meta.video?.resolucao as { largura: number; altura: number } | undefined) ??
      m.montagem?.resolucao ??
      m.render?.resolucao ??
      estrutura?.resolucao ?? { largura: 1920, altura: 1080 }

    const itens = montarItensVideo({
      formato: peca.formato,
      probe,
      cortesMs,
      rmsDb,
      mp4Bytes: mp4,
      timeline,
      esperado,
      render: (m.render as MetadadosPeca["render"]) ?? null,
      shots: (m.roteiro?.shots as ShotRoteiro[] | undefined) ?? null,
      cfg,
    })
    return { itens, duracaoSegundos: probe.duracaoMs !== undefined ? probe.duracaoMs / 1000 : null }
  }

  // ==========================================================================
  // Medição — arte (job de re-check; UC-1 roda inline no `imagem`)
  // ==========================================================================

  private async medirArte(
    _ctx: ContextoExecucaoJob,
    repo: RepositorioPipelineArte,
    peca: { id: number; canalId: number | null; artefinalUrl: string | null; formato: string },
    meta: MetaJobVerificacao,
  ): Promise<{ itens: ReturnType<typeof itensDeResultadoArte>; duracaoSegundos: null }> {
    if (!peca.artefinalUrl) {
      throw new FalhaPermanenteError(
        `verificacao: arte ${peca.id} sem artefato final — nada a verificar`,
      )
    }
    const bytes = await baixarBytes(this.deps.storage, peca.artefinalUrl).catch((erro) => {
      throw new FalhaTransitoriaError(
        `verificacao: falha ao baixar arte ${peca.id}: ${
          erro instanceof Error ? erro.message : String(erro)
        }`,
        { cause: erro },
      )
    })
    let especificacao = meta.especificacao
    if (!especificacao) {
      const canal = await repo.obterCanal(peca.canalId)
      especificacao = await resolverEspecificacaoCanal(
        { id: canal?.id ?? peca.canalId, tipo: canal?.tipo ?? null },
        async (chave) => await repo.obterConfiguracao(chave),
      )
    }
    const resultado = verificarArte(bytes, especificacao)
    return { itens: itensDeResultadoArte(resultado), duracaoSegundos: null }
  }
}
