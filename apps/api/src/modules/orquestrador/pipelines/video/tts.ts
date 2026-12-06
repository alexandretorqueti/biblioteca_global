/**
 * TTS por frase — etapa B do pipeline de vídeo (macro #11, subtarefa 6;
 * Manual Global §4/§5, FR-02.6).
 *
 * Contrato da etapa:
 * - **um job `tts` por frase** (o CTA é a última frase do roteiro e também
 *   ganha job — é shot do timeline);
 * - **voz vem da config** (`configuracoes.voz_tts_padrao`), nunca do código;
 *   `modeloOverrides.tts.voz` do brief (override por etapa) vence a config;
 *   o adapter fonon já bloqueia `speed` (§10) e o pipeline nunca envia a
 *   voz do fundador — faceless é política;
 * - o texto enviado ao provedor é a frase EXATA do roteiro — `promptVariado`
 *   da fila (sufixo `[refazer N · …]`) corromperia a narração, então o
 *   handler injeta `promptFinal = frase` para o registro ficar fiel;
 * - **duração real de cada mp3 medida via ffprobe no RenderExecutor**
 *   (transporte local/ssh); sem ffprobe o fallback é o parser de metadados
 *   do MP3 (`duracao-mp3.ts`) ou a duração reportada pelo adapter — com
 *   alerta registrado, nunca silêncio;
 * - cada mp3 vira asset imutável (`audio`), dedup por sha256, mesmo padrão
 *   das etapas A;
 * - fan-in: quando a última frase completa, este módulo enfileira o job
 *   `montagem` (uma vez — guarda `metadados.tts.montagemJobId`) e consolida
 *   `metadados.custo.porEtapa` com todas as etapas de TTS.
 *
 * Custo: estimado ANTES pelo EnfileiradorService (linha `tts`, unidade
 * `segundo` × duração estimada do shot); real DEPOIS do adapter, gravado no
 * job (chave canônica) e na entrada `metadados.tts.itens.<k>`.
 *
 * Encadeamento render→tts: `encadearAposRender` é o ponto de entrada do
 * consumidor que observa `metadados.render.concluido` (o handler `render` da
 * subtarefa 5 não conhece esta etapa — wiring externo é chamado uma vez por
 * peça; é idempotente).
 */
import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../../common/fila/tipos"
import { classificarErro, type AdapterGeracao, type EntradaGeracao } from "../../adapters/contratos"
import { lerDuracaoMp3 } from "../../adapters/concretos/duracao-mp3"
import { VOZ_PADRAO_TTS } from "../../adapters/concretos/phonon-tts"
import type { ProvedorRegistry, ResumoProvedor } from "../../adapters/registry"
import type { EnfileiradorService } from "../../enfileirador.service"
import type {
  ContextoExecucaoJob,
  OrquestradorWorker,
  ResultadoHandlerJob,
} from "../../orquestrador-worker"
import {
  CHAVE_META_PIPELINE,
  bytesDoArtefato,
  sha256Hex,
  type GravadorArtefato,
  type UtmArte,
} from "../arte"
import {
  urlPendenteAsset,
  type ResolvedorDeRepositorioArte,
  type RepositorioPipelineArte,
} from "../arte.repositorio"
import {
  lerMetaPipelineVideo,
  type MetaPipelineVideo,
  type PreferenciasModeloAgente,
} from "../video"
import {
  criarRenderExecutor,
  type PortaExecucao,
  type RenderExecutorMidia,
} from "./render-executor"
import { ESTRUTURAS, type FormatoVideo, type ShotRoteiro } from "./roteiro"

// ============================================================================
// Tipos persistentes (metadados da peça)
// ============================================================================

/** Extensão do meta do pipeline para a etapa TTS (uma frase por job). */
export interface MetaPipelineTts extends MetaPipelineVideo {
  /** 1-based: índice da frase/shot que este job narra. */
  indiceFrase: number
  voz: string
}

/** Entrada de uma frase concluída em `metadados.tts.itens.<indice>`. */
export interface TtsItem {
  indice: number
  jobId: number
  assetId: number
  hash: string
  arquivo: string
  voz: string
  /** Duração real do mp3 em ms (ffprobe ou fallback declarado). */
  duracaoMs: number
  duracaoSegundos: number
  medicao: "ffprobe" | "adapter" | "parser"
  provedorId: number | null
  modelo: string | null
  estimadoCentavos: number | null
  realCentavos: number
  em: string
}

export interface TtsEstado {
  nFrases: number
  voz: string
  itens: Record<string, TtsItem>
  concluido?: boolean
  montagemJobId?: number
  alertas?: string[]
  em?: string
}

export interface ResultadoEncadeamentoTts {
  jobIds: number[]
  jaEnfileirado: boolean
  voz: string
}

// ============================================================================
// Helpers puros (exportados para specs)
// ============================================================================

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

function classeDaFalha(erro: unknown): "transitorio" | "permanente" {
  if (erro instanceof FalhaTransitoriaError) return "transitorio"
  if (erro instanceof FalhaPermanenteError) return "permanente"
  return classificarErro(erro)
}

function custoValido(valor: unknown, fallback = 0): number {
  return typeof valor === "number" && Number.isInteger(valor) && valor >= 0 ? valor : fallback
}

/** Lê `configuracoes.voz_tts_padrao` ({voz|voice}) aceitando valor nu também. */
export function vozDaConfiguracao(valor: Record<string, unknown> | null): string {
  const bruto = (valor?.voz ?? valor?.voice) as unknown
  if (typeof bruto === "string" && bruto.trim()) return bruto.trim()
  return VOZ_PADRAO_TTS
}

/**
 * `briefs.modeloOverrides.tts.voz|voice` — override por etapa (FR-01.2,
 * subtarefa 7): vence a voz default de /config; ausente → null (config manda).
 */
export function vozDoOverrideTts(
  overrides: Record<string, unknown> | null | undefined,
): string | null {
  const tts = (overrides?.tts ?? null) as Record<string, unknown> | null
  if (!tts || typeof tts !== "object") return null
  const bruto = (tts.voz ?? tts.voice) as unknown
  return typeof bruto === "string" && bruto.trim() ? bruto.trim() : null
}

/** `{F:...}` do mp3 da frase k no executor de mídia. */
export function arquivoTtsNome(indice: number): string {
  return `frase${indice}.mp3`
}

/**
 *ffprobe `format=duration` sobre os bytes do mp3. Devolve null em qualquer
 * indisponibilidade (binário ausente, saída ilegível) — o chamador cai no
 * fallback documentado; medida válida ⇒ ms inteiro > 0.
 */
export async function medirDuracaoMp3Ffprobe(
  executor: Pick<RenderExecutorMidia, "executarMidia">,
  args: { rotulo: string; arquivo: string; bytes: Uint8Array; timeoutMs?: number },
): Promise<{ duracaoMs: number } | { erro: string }> {
  try {
    const resultado = await executor.executarMidia({
      rotulo: args.rotulo,
      enviar: [{ nome: args.arquivo, bytes: args.bytes }],
      comandos: [
        {
          binaria: "ffprobe",
          args: [
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
            `{F:${args.arquivo}}`,
          ],
        },
      ],
      timeoutMs: args.timeoutMs,
    })
    const bruto = (resultado.saidas[0] ?? "").trim().replace(",", ".")
    const segundos = Number(bruto)
    if (!Number.isFinite(segundos) || segundos <= 0) {
      return { erro: `ffprobe devolveu duração ilegível ("${bruto.slice(0, 40)}")` }
    }
    const duracaoMs = Math.round(segundos * 1000)
    if (!Number.isSafeInteger(duracaoMs) || duracaoMs <= 0) {
      return { erro: "ffprobe devolveu duração fora do intervalo utilizável" }
    }
    return { duracaoMs }
  } catch (erro) {
    return { erro: mensagemDe(erro) }
  }
}

/** Extração canônica dos bytes do artefato TTS (base64/data-url/string). */
export async function bytesDoArtefatoTts(
  artefato: unknown,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return bytesDoArtefato(artefato, signal)
}

// ============================================================================
// Pipeline etapa B — TTS
// ============================================================================

export interface PipelineVideoTtsDeps {
  arte: ResolvedorDeRepositorioArte
  enfileirador: EnfileiradorService
  registry: ProvedorRegistry
  storage: GravadorArtefato
  env?: Record<string, string | undefined>
  /** Fábrica injetável — o contrato ampliado exige suporte a mídia. */
  criarExecutor?: (
    env: Record<string, string | undefined>,
    porta?: PortaExecucao,
  ) => RenderExecutorMidia
}

export class PipelineVideoTts {
  constructor(private readonly deps: PipelineVideoTtsDeps) {}

  private get env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env
  }

  private executor(): RenderExecutorMidia {
    const criar = this.deps.criarExecutor ?? ((env, porta) => criarRenderExecutor(env, porta))
    return criar(this.env)
  }

  /**
   * Registra o handler `tts` e o encadeamento `render → tts` no worker
   * (§FR-02.1 plugável): quando um job `render` conclui com sucesso e a
   * peça tem `metadados.render.concluido`, enfileira um `tts` por frase
   * (idempotente — retries do render não duplicam a etapa).
   */
  registrarNo(worker: OrquestradorWorker): void {
    worker.registrarHandler("tts", (ctx) => this.executarTts(ctx))
    worker.registrarAposSucesso("render", async (ctx) => {
      const meta = lerMetaPipelineVideo(ctx.entradaBase)
      if (!meta) return
      const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
      const peca = await repo.obterPeca(meta.pecaId)
      const render = (peca?.metadados as { render?: { concluido?: boolean } } | undefined)?.render
      if (render?.concluido !== true) return
      await this.encadearAposRender(ctx.projetoId, meta.pecaId)
    })
  }

  // ── encadeamento render → tts (idempotente) ─────────────────────────────

  /**
   * Enfileira um job `tts` por frase do roteiro congelado (shots, CTA
   * incluso). Exige `metadados.render.concluido` — chamada antes da hora é
   * no-op com `jaEnfileirado: false` e lista vazia... na prática lança para
   * o observador corrigir a ordem; peça já encadeada devolve sem duplicar.
   */
  async encadearAposRender(
    projetoId: number,
    pecaId: number,
  ): Promise<ResultadoEncadeamentoTts> {
    const repo = await this.deps.arte.paraProjeto(projetoId)
    const peca = await repo.obterPeca(pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`tts: peça ${pecaId} não existe`)
    }
    const metaPeca = (peca.metadados ?? {}) as {
      roteiro?: { shots?: ShotRoteiro[]; frases?: string[] }
      render?: { concluido?: boolean }
      tts?: TtsEstado
      utm?: UtmArte
      preferencias?: PreferenciasModeloAgente | null
    }
    if (metaPeca.tts && metaPeca.tts.nFrases != null) {
      return { jobIds: [], jaEnfileirado: true, voz: metaPeca.tts.voz }
    }
    if (metaPeca.render?.concluido !== true) {
      throw new FalhaPermanenteError(
        `tts: peça ${pecaId} ainda não tem render concluído — encadeamento é ordem fixa`,
      )
    }
    const shots = metaPeca.roteiro?.shots
    if (!Array.isArray(shots) || shots.length === 0) {
      throw new FalhaPermanenteError(`tts: peça ${pecaId} sem shots no metadados`)
    }
    if (!["fila", "gerando", "em_revisao"].includes(peca.status)) {
      throw new FalhaPermanenteError(
        `tts: peça ${pecaId} em "${peca.status}" — só encadeia em produção`,
      )
    }

    const formato = peca.formato as FormatoVideo
    const estrutura = ESTRUTURAS[formato]
    if (!estrutura) {
      throw new FalhaPermanenteError(`tts: formato "${peca.formato}" não é de vídeo`)
    }
    const brief = await repo.obterBrief(peca.briefId)
    // Voz: override por etapa do brief > `voz_tts_padrao` de /config > constante do
    // adapter (vozDaConfiguracao). Nunca hardcode direto no job (subtarefa 7).
    const voz =
      vozDoOverrideTts(brief?.modeloOverrides ?? null) ??
      vozDaConfiguracao(await repo.obterConfiguracao("voz_tts_padrao"))
    const linha = await this.resolverLinhaTts(
      projetoId,
      brief?.modeloOverrides ?? null,
      metaPeca.preferencias?.tts ?? null,
    )

    const baseMeta: Omit<MetaPipelineVideo, "frases" | "shots" | "roteiroAssetId"> = {
      origem: "video",
      pecaId: peca.id,
      briefId: peca.briefId,
      rev: peca.rev,
      formato,
      canalId: peca.canalId ?? 0,
      campanhaId: brief?.campanhaId ?? null,
      resolucao: { largura: estrutura.resolucao.largura, altura: estrutura.resolucao.altura },
      utm: metaPeca.utm ?? {
        source: "desconhecida",
        campaign: `peca-${peca.id}`,
        content: `rev-${peca.rev}`,
        query: "",
        shortlink: null,
      },
    }

    const jobIds: number[] = []
    for (let i = 0; i < shots.length; i += 1) {
      const shot = shots[i] as ShotRoteiro
      const metaTts: MetaPipelineTts = {
        ...baseMeta,
        frases: shots.map((s) => s.frase),
        shots,
        indiceFrase: i + 1,
        voz,
      }
      const enfileirado = await this.deps.enfileirador.enfileirarJob(projetoId, {
        tipo: "tts",
        briefId: peca.briefId,
        provider: String(linha.id),
        modelo: linha.nome,
        prompt: shot.frase,
        rev: peca.rev,
        entrada: {
          prompt: shot.frase,
          quantidade: 1,
          unidadesEstimadas: 1,
          // Estimativa do adapter: unidade `segundo` × duração do shot.
          duracaoSegundos: Math.max(1, Math.round(shot.duracaoEstimada)),
          [CHAVE_META_PIPELINE]: metaTts,
        } as NonNullable<Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"]>,
      })
      jobIds.push(enfileirado.job.id)
    }

    await repo.transicionarPeca(peca.id, {
      de: [peca.status],
      para: "gerando",
      metadadosPatch: {
        tts: {
          nFrases: shots.length,
          voz,
          itens: {},
          jobIds,
          em: new Date().toISOString(),
        } satisfies Omit<TtsEstado, "itens" | "concluido" | "montagemJobId"> & {
          itens: Record<string, never>
          jobIds: number[]
        },
      },
    })
    return { jobIds, jaEnfileirado: false, voz }
  }

  /** Linha `tts` ativa: override do brief (`modeloOverrides.tts`) → 1ª ativa. */
  private async resolverLinhaTts(
    projetoId: number,
    overrides: Record<string, unknown> | null,
    preferencia?: number | null,
  ): Promise<ResumoProvedor> {
    const override = (overrides?.tts ?? null) as Record<string, unknown> | null
    const todos = await this.deps.registry.listarResumos(projetoId)
    const ativas = todos.filter((l) => l.ativo && l.tipo === "tts")
    if (override?.providerId != null) {
      const alvo = ativas.find((l) => l.id === Number(override.providerId))
      if (!alvo) {
        throw new FalhaPermanenteError(
          `tts: provedor ${String(override.providerId)} do brief não é um modelo tts ativo em /config`,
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
      throw new FalhaPermanenteError(
        "tts: nenhum modelo ativo do tipo tts em provedores_modelos (/config)",
      )
    }
    return alvo
  }

  // ── handler `tts` ────────────────────────────────────────────────────────

  private async executarTts(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const meta = lerMetaPipelineVideo(ctx.entradaBase) as MetaPipelineTts | null
    if (!meta || typeof meta.indiceFrase !== "number" || !Array.isArray(meta.shots)) {
      // Job tts avulso (sem marcador de pipeline) → caminho padrão do worker.
      return this.repassarAdapter(ctx)
    }
    const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
    try {
      return await this.processarTts(ctx, meta, repo)
    } catch (erro) {
      await this.tratarFalhaTts(ctx, meta, repo, erro)
      throw erro
    }
  }

  private async processarTts(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineTts,
    repo: RepositorioPipelineArte,
  ): Promise<ResultadoHandlerJob> {
    const peca = await repo.obterPeca(meta.pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`tts: peça ${meta.pecaId} não existe`)
    }
    if (!["fila", "gerando", "em_revisao"].includes(peca.status)) {
      throw new FalhaPermanenteError(
        `tts: peça ${peca.id} está em "${peca.status}" — pipeline só age em fila/gerando`,
      )
    }
    await repo.transicionarPeca(peca.id, { de: [peca.status], para: "gerando" })

    const indice = meta.indiceFrase
    const shot = (meta.shots as ShotRoteiro[])[indice - 1]
    if (!shot || typeof shot.frase !== "string" || !shot.frase.trim()) {
      throw new FalhaPermanenteError(`tts: frase ${indice} ausente do roteiro congelado`)
    }
    const adapter = ctx.adapter
    if (!adapter) {
      throw new FalhaPermanenteError(
        `tts: job ${ctx.job.id} sem adapter — nenhuma linha tts ativa em /config`,
      )
    }
    const voz = typeof meta.voz === "string" && meta.voz.trim() ? meta.voz.trim() : VOZ_PADRAO_TTS
    const arquivo = arquivoTtsNome(indice)
    const alertas: string[] = []

    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.tts_gerando",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      dados: { indice, voz, arquivo },
    })

    // 1) Geração (texto EXATO — sem variação de attempt no áudio).
    const entrada: EntradaGeracao = {
      prompt: shot.frase,
      quantidade: 1,
      unidadesEstimadas: 1,
      duracaoSegundos: Math.max(1, Math.round(shot.duracaoEstimada)),
      parametros: { voz },
    }
    const r = await this.gerarComContabilidade(adapter, entrada, ctx)
    const bytes = await bytesDoArtefatoTts(r.artefato, ctx.signal)

    // 2) Duração REAL: ffprobe primeiro (§5 exige precisão ms); fallback com
    //    alerta — fila nunca trava por binário ausente (Manual §10).
    let duracaoMs: number
    let medicao: TtsItem["medicao"] = "ffprobe"
    const executor = this.executor()
    const probe = await medirDuracaoMp3Ffprobe(executor, {
      rotulo: `tts-${peca.id}-${indice}`,
      arquivo,
      bytes,
    })
    if ("duracaoMs" in probe) {
      duracaoMs = probe.duracaoMs
    } else {
      alertas.push(`tts ${indice}: ffprobe indisponível (${probe.erro}) — duração por fallback`)
      const adapterSeg = Number.isFinite(r.duracaoSegundos as number)
        ? (r.duracaoSegundos as number)
        : undefined
      const parserSeg = lerDuracaoMp3(bytes)
      const fallbackSeg = adapterSeg ?? parserSeg
      if (fallbackSeg === undefined || !Number.isFinite(fallbackSeg) || fallbackSeg <= 0) {
        throw new FalhaPermanenteError(
          `tts ${indice}: mp3 sem duração mensurável (ffprobe, adapter e parser falharam)`,
        )
      }
      medicao = adapterSeg !== undefined ? "adapter" : "parser"
      duracaoMs = Math.round(fallbackSeg * 1000)
    }
    if (!Number.isSafeInteger(duracaoMs) || duracaoMs < 250) {
      throw new FalhaPermanenteError(
        `tts ${indice}: duração absurda (${duracaoMs}ms) para "${shot.frase.slice(0, 40)}…"`,
      )
    }

    // 3) mp3 → asset imutável (storage), dedup por hash.
    const asset = await this.persistirAsset(ctx, repo, bytes, {
      tipo: "audio",
      arquivo,
      mime: "audio/mpeg",
      tema: `tts peca ${meta.pecaId} rev ${meta.rev} frase ${indice}`,
      tags: ["video", "tts", `peca:${meta.pecaId}`, `rev:${meta.rev}`, `formato:${meta.formato}`],
      meta,
    })

    const item: TtsItem = {
      indice,
      jobId: ctx.job.id,
      assetId: asset.id,
      hash: asset.hash,
      arquivo,
      voz,
      duracaoMs,
      duracaoSegundos: duracaoMs / 1000,
      medicao,
      provedorId: adapter.provedorId,
      modelo: ctx.detalhe?.modelo ?? null,
      estimadoCentavos: ctx.job.custoEstimadoCentavos ?? null,
      realCentavos: custoValido(r.custoReal, ctx.job.custoEstimadoCentavos ?? 0),
      em: new Date().toISOString(),
    }
    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "gerando",
      metadadosPatch: {
        // Merge profundo (JSON_MERGE_PATCH / mesclarRfc7386): cada job escreve
        // apenas a SUA chave — irmãos concorrentes são preservados.
        tts: { itens: { [String(indice)]: item } },
      },
    })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.tts_pronto",
      pecaId: peca.id,
      rev: meta.rev,
      dados: {
        indice,
        assetId: asset.id,
        hash: asset.hash,
        duracaoMs,
        medicao,
        custoRealCentavos: item.realCentavos,
        alertas,
      },
    })

    await this.finalizarFanIn(ctx, meta, repo, peca.id)

    return {
      custoRealCentavos: item.realCentavos,
      duracaoSegundos: duracaoMs / 1000,
      promptFinal: shot.frase,
    }
  }

  /**
   * Fan-in: após CADA tts concluído, verifica se todas as frases têm item;
   * se sim e ninguém enfileirou montagem ainda, enqueue único + consolidação
   * de custo. (Corrida residual entre dois "últimos" é inofensiva: o
   * handler de montagem é idempotente por `metadados.montagem.concluido`.)
   */
  private async finalizarFanIn(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineTts,
    repo: RepositorioPipelineArte,
    pecaId: number,
  ): Promise<void> {
    const peca = await repo.obterPeca(pecaId)
    if (!peca) return
    const estado = ((peca.metadados ?? {}) as { tts?: TtsEstado }).tts
    if (!estado || estado.montagemJobId != null) return
    const n = estado.nFrases
    const itens = estado.itens ?? {}
    for (let k = 1; k <= n; k += 1) {
      if (!itens[String(k)]) return // ainda faltam frases
    }

    const totalMs = Object.values(itens).reduce((s, i) => s + i.duracaoMs, 0)
    const promptMontagem = `montagem peca ${pecaId} rev ${meta.rev}: ${n} ramo(s), ${Math.round(
      totalMs / 1000,
    )}s`
    const metaMontagem: MetaPipelineVideo = {
      origem: "video",
      pecaId,
      briefId: meta.briefId,
      rev: meta.rev,
      formato: meta.formato,
      canalId: meta.canalId,
      campanhaId: meta.campanhaId,
      resolucao: meta.resolucao,
      utm: meta.utm,
      frases: meta.frases ?? (meta.shots ?? []).map((s) => s.frase),
      shots: meta.shots,
    }
    let enfileirado: { job: { id: number } }
    try {
      enfileirado = await this.deps.enfileirador.enfileirarJob(ctx.projetoId, {
        tipo: "montagem",
        briefId: meta.briefId,
        provider: null,
        modelo: null,
        prompt: promptMontagem,
        rev: meta.rev,
        entrada: {
          prompt: promptMontagem,
          quantidade: 1,
          [CHAVE_META_PIPELINE]: metaMontagem,
        } as NonNullable<Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"]>,
      })
    } catch (erro) {
      throw new FalhaTransitoriaError(
        `tts: fan-in não conseguiu enfileirar montagem (${mensagemDe(erro)})`,
        { cause: erro },
      )
    }

    // Custo consolidado: roteiro/render (herdados) + um entry por tts.
    const custoAtual = ((peca.metadados ?? {}) as { custo?: { porEtapa?: unknown[] } }).custo
      ?.porEtapa
    const herdadas = Array.isArray(custoAtual)
      ? custoAtual.filter((e) => {
          const etapa = (e as { etapa?: string })?.etapa ?? ""
          return etapa !== "tts" && !String(etapa).startsWith("tts:")
        })
      : []
    const entradasTts = Object.values(itens).map((i) => ({
      etapa: `tts:${i.indice}`,
      jobId: i.jobId,
      provedorId: i.provedorId,
      modelo: i.modelo,
      estimadoCentavos: i.estimadoCentavos,
      realCentavos: i.realCentavos,
      tokensUsados: null,
    }))
    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "gerando",
      metadadosPatch: {
        tts: {
          concluido: true,
          montagemJobId: enfileirado.job.id,
          em: new Date().toISOString(),
        },
        custo: { porEtapa: [...herdadas, ...entradasTts] },
      },
    })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.tts_concluido",
      pecaId,
      rev: meta.rev,
      dados: {
        nFrases: n,
        totalMs,
        jobIdMontagem: enfileirado.job.id,
        custoTtsCentavos: entradasTts.reduce((s, e) => s + e.realCentavos, 0),
      },
    })
  }

  // ── helpers (mesmo contrato das etapas A) ────────────────────────────────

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
  ): Promise<{ id: number; hash: string; url: string; arquivo: string }> {
    const hash = sha256Hex(bytes)
    const existente = await repo.buscarAssetPorHash(hash)
    if (existente && !existente.url.startsWith("pendente://")) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "video.asset_dedup",
        pecaId: spec.meta.pecaId,
        dados: { assetId: existente.id, hash, arquivo: spec.arquivo },
      })
      return { id: existente.id, hash, url: existente.url, arquivo: spec.arquivo }
    }
    const assetId =
      existente?.id ??
      (await (async () => {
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
          throw new FalhaTransitoriaError(
            `falha ao registrar asset ${spec.tipo} (hash ${hash.slice(0, 8)}…)`,
          )
        }
        return criado.id
      })())
    let gravado: { chave: string }
    try {
      gravado = await this.deps.storage.gravarAsset(
        assetId,
        spec.arquivo,
        // Readable sem dependência de import extra: Buffer é Readable-compatible
        // via Readable.from — igual ao padrão do pipeline de arte.
        Readable.from([Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]),
        spec.mime,
        bytes.length,
      )
    } catch (erro) {
      if (erro instanceof FalhaPermanenteError) throw erro
      throw new FalhaTransitoriaError(`upload do mp3 falhou: ${mensagemDe(erro)}`, {
        cause: erro,
      })
    }
    await repo.definirUrlAsset(assetId, gravado.chave)
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "video.asset_gravado",
      pecaId: spec.meta.pecaId,
      dados: { assetId, hash, arquivo: spec.arquivo, chave: gravado.chave, byteSize: bytes.length },
    })
    return { id: assetId, hash, url: gravado.chave, arquivo: spec.arquivo }
  }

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

  /** Peça acompanha a fila: retry → `fila`; esgotado/permanente → `falho`. */
  private async tratarFalhaTts(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineTts,
    repo: RepositorioPipelineArte,
    erro: unknown,
  ): Promise<void> {
    const maxAttempts = ctx.job.maxAttempts ?? 2
    const retriesUsados = Math.max((ctx.job.attempt ?? ctx.attempt) - 1, 0)
    const permanente = classeDaFalha(erro) === "permanente"
    const definitiva = permanente || retriesUsados >= maxAttempts
    const motivo = `[tts:${meta.indiceFrase}] ${mensagemDe(erro)}`
    try {
      if (definitiva) {
        const mudou = await repo.transicionarPeca(meta.pecaId, {
          de: ["fila", "gerando"],
          para: "falho",
          metadadosPatch: {
            falha: { motivo, etapa: "tts", attempt: ctx.attempt, definitiva: true, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "video.falho",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: mudou ? "falho" : null,
          motivo,
          dados: { etapa: "tts", classe: permanente ? "permanente" : "transitorio_esgotado" },
        })
      } else {
        await repo.transicionarPeca(meta.pecaId, {
          de: ["gerando", "fila"],
          para: "fila",
          metadadosPatch: {
            falha: { motivo, etapa: "tts", attempt: ctx.attempt, definitiva: false, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "video.retry_agendado",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: "fila",
          motivo,
          dados: { etapa: "tts" },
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

  /** Jobs `tts` SEM marcador de pipeline → caminho padrão do worker. */
  private async repassarAdapter(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const { [CHAVE_META_PIPELINE]: _meta, ...entradaSemMeta } = ctx.entradaBase
    void _meta
    if (!ctx.adapter) {
      throw new FalhaPermanenteError(
        `nenhum adapter para o job tts ${ctx.job.id} (linha sem provider/modelo ativo)`,
      )
    }
    const entrada = { ...entradaSemMeta, prompt: ctx.promptVariado } as EntradaGeracao
    try {
      const r = await ctx.adapter.gerar(entrada)
      return {
        custoRealCentavos: r.custoReal,
        tokensUsados: r.tokensUsados,
        duracaoSegundos: r.duracaoSegundos,
        promptFinal: ctx.promptVariado,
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
    evento: Parameters<RepositorioPipelineArte["anexarEventoPipeline"]>[1],
  ): Promise<void> {
    try {
      await repo.anexarEventoPipeline(jobId, { ...evento, em: new Date().toISOString() })
    } catch {
      /* log de pipeline nunca trava a esteira */
    }
  }
}

// Readable para o stream de upload (mesmo padrão das etapas A).
import { Readable } from "node:stream"
