/**
 * PIPELINE DE CARROSSEL — costura de integração (macro #11, subtarefa 8).
 *
 * `brief (formato=carrossel, aprovado_geracao)` → `pecas` rev=N em `fila` →
 * N jobs `imagem` (4–6 telas 1080×1350, MESMA identidade visual — o prompt
 * de cada tela carrega o selo de identidade do carrossel) → cada tela é
 * verificada individualmente (gate mínimo da arte) → só quando TODAS as
 * telas existem a peça vira `pronta` (espelho §11 + gate `podeMarcarPronta`),
 * com custo REAL por tela em `pecas.metadados.custo.porEtapa`.
 *
 * Pontos de desenho:
 * - **Sem hardcode de provedor**: `briefs.modeloOverrides.imagem` → default
 *   do agente (preferência da fachada t8) → 1ª linha `image` ativa do /config.
 * - **Especificação congelada**: 1080×1350 fixos do formato carrossel sobre
 *   a política de peso/formatos do canal (`resolverEspecificacaoCanal`) — o
 *   retry é determinístico e não depende de re-resolver config.
 * - **Handler compartilhado**: jobs de carrossel têm `tipo="imagem"`, o mesmo
 *   do pipeline de arte. `tentarExecutar` devolve `null` quando a entrada não
 *   traz meta de carrossel; a fachada (`GeracaoService`) registra um
 *   dispatcher que consulta este pipeline ANTES do handler de arte.
 * - **Falha**: mesma política da fila (retry máx. 2 com variação de prompt);
 *   falha definitiva → peça `falho` + evento; telas já gravadas permanecem
 *   (assets imutáveis, dedup por hash na retomada).
 */
import { Readable } from "node:stream"

import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../common/fila/tipos"
import { classificarErro } from "../adapters/contratos"
import type { AdapterGeracao } from "../adapters/contratos"
import type { ResumoProvedor } from "../adapters/registry"
import type { ProvedorRegistry } from "../adapters/registry"
import type { EnfileiradorService } from "../enfileirador.service"
import type { ContextoExecucaoJob, ResultadoHandlerJob } from "../orquestrador-worker"
import { urlPendenteAsset } from "./arte.repositorio"
import type {
  RepositorioPipelineArte,
  ResolvedorDeRepositorioArte,
} from "./arte.repositorio"
import {
  CHAVE_META_PIPELINE,
  ErroPreGeracaoArte,
  bytesDoArtefato,
  montarPromptArte,
  montarUtmArte,
  sha256Hex,
} from "./arte"
import type {
  ContextoGanchoPreGeracaoArte,
  GanchoPreGeracaoArte,
  GravadorArtefato,
  ResultadoGanchoPreGeracaoArte,
  UtmArte,
} from "./arte"
import type { DadosImagem, EspecificacaoArte } from "./verificacao-arte"
import {
  mesclarEspecificacao,
  mimeDaImagem,
  resolverEspecificacaoCanal,
  verificarArte,
} from "./verificacao-arte"
import { construirEspelhoChecklist, itensDeResultadoArte } from "./verificacao/contratos"
import { podeMarcarPronta } from "./verificacao/guarda"

const EXT_POR_FORMATO = { png: "png", jpeg: "jpg", webp: "webp" } as const

/** Resolução fixa do formato carrossel (4–6 telas 1080×1350). */
export const RESOLUCAO_CARROSSEL = { largura: 1080, altura: 1350 } as const
export const TELAS_MINIMAS = 4
export const TELAS_MAXIMAS = 6
export const TELAS_PADRAO = 5

/** Meta gravada em cada job `imagem` do carrossel (uma por tela). */
export interface MetaPipelineCarrossel {
  origem: "carrossel"
  pecaId: number
  briefId: number
  rev: number
  canalId: number | null
  campanhaId: number | null
  /** 0-based; `totalTelas` ∈ [4, 6]. */
  indiceTela: number
  totalTelas: number
  /** Selo compartilhado entre as telas (mesma identidade visual). */
  identidade: string
  /** Política de verificação congelada no enfileiramento (retry determinístico). */
  especificacao: EspecificacaoArte
  utm: UtmArte
}

export function lerMetaPipelineCarrossel(
  entrada: Record<string, unknown> | null | undefined,
): MetaPipelineCarrossel | null {
  const bruto = entrada?.[CHAVE_META_PIPELINE]
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null
  const meta = bruto as Record<string, unknown>
  if (meta.origem !== "carrossel" || typeof meta.pecaId !== "number") return null
  if (typeof meta.indiceTela !== "number" || typeof meta.totalTelas !== "number") return null
  if (!meta.especificacao || typeof meta.especificacao !== "object") return null
  return meta as unknown as MetaPipelineCarrossel
}

export interface PipelineCarrosselDeps {
  arte: ResolvedorDeRepositorioArte
  enfileirador: EnfileiradorService
  registry: ProvedorRegistry
  storage: GravadorArtefato
  ganchos?: GanchoPreGeracaoArte[]
}

export interface IniciarCarrosselArgs {
  projetoId: number
  briefId: number
  rev?: number
  pecaOrigemId?: number | null
  /** Prompt base explícito (vence sobre brief/override). */
  prompt?: string
  /** 4–6 telas (default 5). Fora da faixa → erro explícito. */
  totalTelas?: number
  /** Linha de imagem preferida (default do agente na fachada, t8). */
  provedorPreferido?: number | null
  /**
   * Confirmação UC-09 (subtarefa 5): mesmo contrato da arte — libera o
   * estouro previsto no gancho com auditoria do ator e viaja nos jobs.
   */
  confirmarEstouro?: boolean
  /** Usuário da sessão que confirmou (ator da auditoria). */
  confirmarEstouroAtor?: string
}

export interface ResultadoInicioCarrossel {
  pecaId: number
  jobIds: number[]
  rev: number
  totalTelas: number
  /** Soma dos custos estimados das N telas (centavos). */
  custoEstimadoCentavos: number
  utm: UtmArte
  especificacao: EspecificacaoArte
}

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

function classeDaFalha(erro: unknown): "transitorio" | "permanente" {
  if (erro instanceof FalhaTransitoriaError) return "transitorio"
  if (erro instanceof FalhaPermanenteError) return "permanente"
  return classificarErro(erro)
}

function classifiqueDefinitiva(erro: unknown): boolean {
  return classeDaFalha(erro) === "permanente"
}

export class PipelineCarrossel {
  constructor(private readonly deps: PipelineCarrosselDeps) {}

  // ── brief aprovado → peça + N jobs de tela em fila ──────────────────────

  async iniciar(args: IniciarCarrosselArgs): Promise<ResultadoInicioCarrossel> {
    const repo = await this.deps.arte.paraProjeto(args.projetoId)
    const rev = args.rev ?? 1
    if (!Number.isSafeInteger(rev) || rev < 1) {
      throw new Error(`PipelineCarrossel: rev inválida ${String(args.rev)}`)
    }
    if (rev > 1 && args.pecaOrigemId == null) {
      throw new Error("PipelineCarrossel: rev > 1 exige pecaOrigemId (linha de revisão)")
    }
    const totalTelas = args.totalTelas ?? TELAS_PADRAO
    if (
      !Number.isSafeInteger(totalTelas) ||
      totalTelas < TELAS_MINIMAS ||
      totalTelas > TELAS_MAXIMAS
    ) {
      throw new Error(
        `PipelineCarrossel: totalTelas ${String(args.totalTelas)} fora da faixa ${TELAS_MINIMAS}–${TELAS_MAXIMAS}`,
      )
    }

    const brief = await repo.obterBrief(args.briefId)
    if (!brief) throw new Error(`PipelineCarrossel: brief ${args.briefId} não existe`)
    if (brief.formato !== "carrossel") {
      throw new Error(
        `PipelineCarrossel: brief ${brief.id} é de formato "${brief.formato}", não "carrossel"`,
      )
    }
    if (brief.status !== "aprovado_geracao") {
      const reentrada =
        rev > 1 &&
        args.pecaOrigemId != null &&
        (brief.status === "em_producao" || brief.status === "concluido")
      if (!reentrada) {
        throw new Error(
          `PipelineCarrossel: brief ${brief.id} está "${brief.status}"; geração exige "aprovado_geracao"`,
        )
      }
    }
    if (rev > 1) {
      const origem = await repo.obterPeca(args.pecaOrigemId as number)
      if (!origem || origem.briefId !== brief.id) {
        throw new Error(
          `PipelineCarrossel: pecaOrigemId ${String(args.pecaOrigemId)} inválida para o brief`,
        )
      }
    }
    if (brief.canalId == null) {
      throw new Error(`PipelineCarrossel: brief ${brief.id} sem canal destino — sem utm_source`)
    }
    const canal = await repo.obterCanal(brief.canalId)
    if (!canal) throw new Error(`PipelineCarrossel: canal ${String(brief.canalId)} não existe`)
    const campanha = await repo.obterCampanha(brief.campanhaId)

    const linha = await this.resolverLinhaImagem(args.projetoId, brief, args.provedorPreferido ?? null)
    // 1080×1350 congelados do formato SOBRE a política de peso/formatos do canal.
    const especificacao = mesclarEspecificacao(
      await resolverEspecificacaoCanal(canal, (chave) => repo.obterConfiguracao(chave)),
      { larguraMinima: RESOLUCAO_CARROSSEL.largura, alturaMinima: RESOLUCAO_CARROSSEL.altura },
    )

    const promptOverride =
      args.prompt?.trim() ||
      (typeof (brief.modeloOverrides?.imagem as Record<string, unknown> | undefined)?.prompt ===
      "string"
        ? String((brief.modeloOverrides!.imagem as Record<string, unknown>).prompt).trim()
        : "") ||
      ""
    const promptBase = promptOverride || montarPromptArte(brief)
    const identidade = sha256Hex(
      Buffer.from(`${brief.id}|${rev}|${brief.tema}|${promptBase}`, "utf8"),
    ).slice(0, 12)

    const entradaBase = this.montarEntrada(brief, linha, especificacao, promptBase)
    const custoPorTela = await this.deps.enfileirador.custoEstimadoParaJob(args.projetoId, {
      tipo: "imagem",
      briefId: brief.id,
      provider: String(linha.id),
      modelo: linha.nome,
      prompt: promptBase,
      rev,
      entrada: entradaBase,
    })
    const custoEstimadoCentavos = custoPorTela * totalTelas

    // ── ganchos pré-geração (faceless/orçamento — t4), uma vez por carrossel ──
    for (const gancho of this.deps.ganchos ?? []) {
      let resultado: ResultadoGanchoPreGeracaoArte
      try {
        resultado = await gancho({
          projetoId: args.projetoId,
          briefId: brief.id,
          rev,
          prompt: promptBase,
          custoEstimadoCentavos,
          canal,
          campanha,
          especificacao,
          confirmarEstouro: args.confirmarEstouro === true,
          confirmarEstouroAtor: args.confirmarEstouroAtor,
        } satisfies ContextoGanchoPreGeracaoArte)
      } catch (erro) {
        if (erro instanceof ErroPreGeracaoArte) throw erro
        throw new ErroPreGeracaoArte(`gancho pré-geração vetou o carrossel: ${mensagemDe(erro)}`, {
          cause: erro,
        })
      }
      if (resultado === false) {
        throw new ErroPreGeracaoArte("gancho pré-geração vetou o carrossel sem motivo")
      }
      if (resultado && typeof resultado === "object" && resultado.bloquearMotivo?.trim()) {
        throw new ErroPreGeracaoArte(
          `gancho pré-geração vetou o carrossel: ${resultado.bloquearMotivo.trim()}`,
        )
      }
    }

    // ── peça (fila) + UTM + N jobs ─────────────────────────────────────────
    const pecaId = await repo.criarPeca({
      briefId: brief.id,
      rev,
      formato: "carrossel",
      status: "fila",
      canalId: canal.id,
      pecaOrigemId: args.pecaOrigemId ?? null,
      metadados: {
        pipeline: "carrossel",
        rev,
        totalTelas,
        resolucao: { ...RESOLUCAO_CARROSSEL },
        identidade,
        provedor: { id: linha.id, modelo: linha.nome },
        carrossel: { totalTelas, telas: [] },
      },
    })
    const baseShortlink = (await repo.obterConfiguracao("shortlink.base"))?.base
    const utm = montarUtmArte(
      canal,
      campanha,
      pecaId,
      typeof baseShortlink === "string" ? baseShortlink : null,
    )
    await repo.transicionarPeca(pecaId, {
      de: ["fila"],
      para: "fila",
      metadadosPatch: { utm },
    })

    const jobIds: number[] = []
    try {
      for (let indice = 0; indice < totalTelas; indice += 1) {
        const meta: MetaPipelineCarrossel = {
          origem: "carrossel",
          pecaId,
          briefId: brief.id,
          rev,
          canalId: canal.id,
          campanhaId: brief.campanhaId,
          indiceTela: indice,
          totalTelas,
          identidade,
          especificacao,
          utm,
        }
        const promptTela =
          `${promptBase} — carrossel tela ${indice + 1}/${totalTelas} ` +
          `(identidade ${identidade}: mesma paleta, tipografia e estilo em todas as telas)`
        const enfileirado = await this.deps.enfileirador.enfileirarJob(args.projetoId, {
          tipo: "imagem",
          briefId: brief.id,
          provider: String(linha.id),
          modelo: linha.nome,
          prompt: promptTela,
          rev,
          entrada: {
            ...this.montarEntrada(brief, linha, especificacao, promptTela),
            [CHAVE_META_PIPELINE]: meta,
            // UC-09 (t5): confirmação registrada em cada job da tela — mesmo
            // contrato da arte (ausente = não confirmado).
            ...(args.confirmarEstouro === true
              ? { guardrails: { confirmarEstouro: true } }
              : {}),
          } as NonNullable<Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"]>,
        })
        jobIds.push(enfileirado.job.id)
      }
    } catch (erro) {
      await repo
        .transicionarPeca(pecaId, {
          de: ["fila"],
          para: "falho",
          metadadosPatch: {
            falha: { motivo: `enfileiramento falhou: ${mensagemDe(erro)}`, etapa: "enfileirar" },
          },
        })
        .catch(() => false)
      throw erro
    }

    await repo.marcarBriefEmProducao(brief.id)
    if (jobIds[0] != null) {
      await this.anexarEvento(repo, jobIds[0], {
        tipo: "carrossel.enfileirado",
        pecaId,
        rev,
        status: "fila",
        dados: {
          provedorId: linha.id,
          modelo: linha.nome,
          totalTelas,
          jobIds,
          custoEstimadoCentavos,
        },
      })
    }
    return { pecaId, jobIds, rev, totalTelas, custoEstimadoCentavos, utm, especificacao }
  }

  // ── handler compartilhado do tipo "imagem" ───────────────────────────────

  /**
   * Devolve `null` quando o job NÃO é de carrossel (o dispatcher da fachada
   * segue para o handler do pipeline de arte / caminho padrão do worker).
   */
  async tentarExecutar(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob | null> {
    const meta = lerMetaPipelineCarrossel(ctx.entradaBase)
    if (!meta) return null
    const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
    try {
      return await this.executarTela(ctx, meta, repo)
    } catch (erro) {
      await this.tratarFalha(ctx, meta, repo, erro)
      throw erro
    }
  }

  private async executarTela(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineCarrossel,
    repo: RepositorioPipelineArte,
  ): Promise<ResultadoHandlerJob> {
    const peca = await repo.obterPeca(meta.pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`peça ${meta.pecaId} do carrossel não existe`)
    }
    if (peca.status === "pronta" || peca.status === "aprovada") {
      // Retomada pós-crash: carrossel já fechado; custo é re-persistido no-op.
      return {
        custoRealCentavos: ctx.job.custoRealCentavos ?? ctx.job.custoEstimadoCentavos ?? 0,
        promptFinal: null,
      }
    }
    if (!["fila", "gerando", "em_revisao"].includes(peca.status)) {
      throw new FalhaPermanenteError(
        `peça ${peca.id} está em "${peca.status}" — carrossel só age em fila/gerando`,
      )
    }
    await repo.transicionarPeca(peca.id, { de: [peca.status], para: "gerando" })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "carrossel.tela_gerando",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      status: "gerando",
      dados: { indiceTela: meta.indiceTela, totalTelas: meta.totalTelas },
    })

    const adapter = ctx.adapter
    if (!adapter) {
      throw new FalhaPermanenteError(
        `nenhum adapter de imagem ativo em provedores_modelos para o job ${ctx.job.id}`,
      )
    }

    const { [CHAVE_META_PIPELINE]: _meta, ...entradaSemMeta } = ctx.entradaBase
    void _meta
    const r = await this.gerarComContabilidade(
      adapter,
      { ...entradaSemMeta, prompt: ctx.promptVariado } as Parameters<AdapterGeracao["gerar"]>[0],
      ctx,
    )
    const bytes = await bytesDoArtefato(r.artefato, ctx.signal)

    // Gate por tela: arte reprovada NUNCA entra no carrossel.
    const verificacao = verificarArte(bytes, meta.especificacao)
    const dados = verificacao.dados
    if (!verificacao.ok || !dados) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "carrossel.tela_reprovada_na_verificacao",
        pecaId: peca.id,
        rev: meta.rev,
        attempt: ctx.attempt,
        motivo: verificacao.motivos.join("; "),
      })
      throw new FalhaTransitoriaError(
        `tela ${meta.indiceTela + 1} reprovada na verificação mínima: ${verificacao.motivos.join("; ")}`,
      )
    }

    const asset = await this.persistirAsset(ctx, meta, repo, bytes, dados)

    // Read-modify-write do painel de telas (workers rodam em série por peça
    // na fila; o patch grava o array inteiro com a tela atual preenchida).
    const estado = ((peca.metadados ?? {}) as { carrossel?: { telas?: unknown[] } }).carrossel
    const telas: unknown[] = Array.isArray(estado?.telas) ? [...(estado!.telas as unknown[])] : []
    while (telas.length < meta.totalTelas) telas.push(null)
    telas[meta.indiceTela] = {
      indice: meta.indiceTela,
      assetId: asset.id,
      url: asset.url,
      hash: asset.hash,
      largura: dados.largura,
      altura: dados.altura,
      custo: {
        estimadoCentavos: ctx.job.custoEstimadoCentavos,
        realCentavos: r.custoReal,
        tokensUsados: r.tokensUsados ?? null,
      },
    }
    const completas = telas.filter((t) => t != null).length
    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "gerando",
      metadadosPatch: { carrossel: { totalTelas: meta.totalTelas, telas } },
    })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "carrossel.tela_pronta",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      dados: { indiceTela: meta.indiceTela, completas, totalTelas: meta.totalTelas, assetId: asset.id },
    })

    if (completas < meta.totalTelas) {
      return {
        custoRealCentavos: r.custoReal,
        tokensUsados: r.tokensUsados ?? null,
        duracaoSegundos: r.duracaoSegundos ?? null,
        promptFinal:
          typeof r.promptFinal === "string" && r.promptFinal.trim() ? r.promptFinal : ctx.promptVariado,
      }
    }

    // ── última tela: espelho §11 + gate `pronta` + fechamento ─────────────
    // `origem: "inline_arte"` é a trilha aceita pelo gate para carrossel
    // (guarda.ts): verificação inline por tela + metadados.verificacao.ok.
    const espelhoChecklist = construirEspelhoChecklist({
      pecaRev: peca.rev,
      origem: "inline_arte",
      jobId: ctx.job.id,
      formato: peca.formato,
      itens: itensDeResultadoArte(verificacao),
    })
    await repo.transicionarPeca(peca.id, {
      de: ["fila", "gerando", "em_revisao"],
      para: "gerando",
      metadadosPatch: {
        checklist: espelhoChecklist,
        verificacao: {
          ok: true,
          verificadoEm: new Date().toISOString(),
          formato: dados.formato,
          largura: dados.largura,
          altura: dados.altura,
          bytes: dados.bytes,
          telasVerificadas: meta.totalTelas,
        },
      },
    })
    const gatePronta = await podeMarcarPronta({ repo }, peca.id, peca.rev, {
      jobEmExecucaoId: ctx.job.id,
    })
    if (!gatePronta.ok) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "verificacao.gate_bloqueou",
        pecaId: peca.id,
        rev: meta.rev,
        attempt: ctx.attempt,
        motivo: gatePronta.motivos.join("; "),
      })
      throw new FalhaPermanenteError(
        `gate 'pronta' bloqueou o carrossel ${peca.id}: ${gatePronta.motivos.join("; ")}`,
      )
    }

    const telaCapa = telas[0] as { url: string } | null
    const porEtapa = telas.map((t, i) => {
      const tela = t as { custo?: { estimadoCentavos?: number | null; realCentavos?: number | null; tokensUsados?: number | null } } | null
      return {
        etapa: `imagem_tela${i + 1}`,
        jobId: i === meta.indiceTela ? ctx.job.id : null,
        provedorId: null,
        modelo: null,
        estimadoCentavos: tela?.custo?.estimadoCentavos ?? null,
        realCentavos: tela?.custo?.realCentavos ?? null,
        tokensUsados: tela?.custo?.tokensUsados ?? null,
      }
    })
    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "pronta",
      artefinalUrl: telaCapa?.url,
      metadadosPatch: {
        pipeline: "carrossel",
        modelo: ctx.detalhe?.modelo ?? null,
        provedorId: adapter.provedorId,
        promptFinal:
          typeof r.promptFinal === "string" && r.promptFinal.trim() ? r.promptFinal : ctx.promptVariado,
        custo: { porEtapa },
        utm: meta.utm,
      },
    })
    await repo.marcarBriefConcluido(meta.briefId)
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "carrossel.pronto",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      status: "pronta",
      dados: { totalTelas: meta.totalTelas, capas: telaCapa?.url ?? null },
    })

    return {
      custoRealCentavos: r.custoReal,
      tokensUsados: r.tokensUsados ?? null,
      duracaoSegundos: r.duracaoSegundos ?? null,
      promptFinal:
        typeof r.promptFinal === "string" && r.promptFinal.trim() ? r.promptFinal : ctx.promptVariado,
    }
  }

  // ── auxiliares (espelho do pipeline de arte) ─────────────────────────────

  private async gerarComContabilidade(
    adapter: AdapterGeracao,
    entrada: Parameters<AdapterGeracao["gerar"]>[0],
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

  private async persistirAsset(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineCarrossel,
    repo: RepositorioPipelineArte,
    bytes: Uint8Array,
    dados: DadosImagem,
  ): Promise<{ id: number; url: string; hash: string; reutilizado: boolean }> {
    const hash = sha256Hex(bytes)
    const arquivo = `carrossel-tela${meta.indiceTela + 1}.${EXT_POR_FORMATO[dados.formato]}`
    const mime = mimeDaImagem(dados.formato)
    const existente = await repo.buscarAssetPorHash(hash)
    if (existente && !existente.url.startsWith("pendente://")) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "carrossel.asset_dedup",
        pecaId: meta.pecaId,
        dados: { assetId: existente.id, hash, indiceTela: meta.indiceTela },
      })
      return { id: existente.id, url: existente.url, hash, reutilizado: true }
    }
    let assetId: number
    if (existente) {
      assetId = existente.id
    } else {
      const criado = await repo.inserirAsset({
        tipo: "imagem",
        url: urlPendenteAsset(hash),
        hash,
        origem: "job",
        jobId: ctx.job.id,
        pecaOrigemId: meta.pecaId,
        tema: `carrossel peca ${meta.pecaId} rev ${meta.rev} tela ${meta.indiceTela + 1}`,
        campanhaId: meta.campanhaId,
        tags: ["carrossel", `peca:${meta.pecaId}`, `rev:${meta.rev}`, `tela:${meta.indiceTela + 1}`],
      })
      if (!criado) {
        throw new FalhaTransitoriaError(
          `falha ao registrar asset de carrossel (hash ${hash.slice(0, 8)}…)`,
        )
      }
      assetId = criado.id
    }
    let chave: string
    try {
      const gravado = await this.deps.storage.gravarAsset(
        assetId,
        arquivo,
        Readable.from([Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]),
        mime,
        bytes.length,
      )
      chave = gravado.chave
    } catch (erro) {
      if (erro instanceof FalhaPermanenteError) throw erro
      throw new FalhaTransitoriaError(`upload da tela falhou: ${mensagemDe(erro)}`, { cause: erro })
    }
    await repo.definirUrlAsset(assetId, chave)
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "carrossel.asset_gravado",
      pecaId: meta.pecaId,
      dados: { assetId, hash, chave, byteSize: bytes.length, indiceTela: meta.indiceTela },
    })
    return { id: assetId, url: chave, hash, reutilizado: false }
  }

  private async tratarFalha(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineCarrossel,
    repo: RepositorioPipelineArte,
    erro: unknown,
  ): Promise<void> {
    const maxAttempts = ctx.job.maxAttempts ?? 2
    const retriesUsados = Math.max((ctx.job.attempt ?? ctx.attempt) - 1, 0)
    const definitiva = classifiqueDefinitiva(erro) || retriesUsados >= maxAttempts
    const motivo = mensagemDe(erro)
    try {
      if (definitiva) {
        const mudou = await repo.transicionarPeca(meta.pecaId, {
          de: ["fila", "gerando"],
          para: "falho",
          metadadosPatch: {
            falha: { motivo, attempt: ctx.attempt, definitiva: true, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "carrossel.falho",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: mudou ? "falho" : null,
          motivo,
        })
      } else {
        await repo.transicionarPeca(meta.pecaId, {
          de: ["gerando", "fila"],
          para: "fila",
          metadadosPatch: {
            falha: { motivo, attempt: ctx.attempt, definitiva: false, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "carrossel.retry_agendado",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: "fila",
          motivo,
        })
      }
    } catch {
      /* log de pipeline nunca trava a esteira */
    }
  }

  private montarEntrada(
    brief: { tema: string },
    linha: { nome: string },
    especificacao: EspecificacaoArte,
    prompt: string,
  ) {
    const tamanho = `${especificacao.larguraMinima}x${especificacao.alturaMinima}`
    return {
      prompt,
      quantidade: 1,
      unidadesEstimadas: 1,
      parametros: { size: tamanho, modelo: linha.nome, tema: brief.tema },
    }
  }

  /** overrides do brief → default do agente (t8) → 1ª linha image ativa. */
  private async resolverLinhaImagem(
    projetoId: number,
    brief: { modeloOverrides: Record<string, unknown> | null },
    preferido?: number | null,
  ): Promise<ResumoProvedor> {
    const override = (brief.modeloOverrides?.imagem ?? null) as Record<string, unknown> | null
    const todos = await this.deps.registry.listarResumos(projetoId)
    if (override?.providerId != null) {
      const alvo = todos.find((l) => l.id === Number(override.providerId))
      if (!alvo || !alvo.ativo || alvo.tipo !== "image") {
        throw new Error(
          `PipelineCarrossel: provedor ${String(override.providerId)} do brief não é um modelo de imagem ativo em /config`,
        )
      }
      return alvo
    }
    const ativas = todos.filter((l) => l.ativo && l.tipo === "image")
    if (override?.modelo) {
      const alvo = ativas.find(
        (l) => l.nome.trim().toLowerCase() === String(override.modelo).trim().toLowerCase(),
      )
      if (alvo) return alvo
    }
    if (preferido != null) {
      const pref = ativas.find((l) => l.id === Number(preferido))
      if (pref) return pref
    }
    const alvo = ativas[0]
    if (!alvo) {
      throw new Error(
        "PipelineCarrossel: nenhum modelo ativo do tipo image em provedores_modelos (/config)",
      )
    }
    return alvo
  }

  private async anexarEvento(
    repo: RepositorioPipelineArte,
    jobId: number,
    evento: { tipo: string; pecaId?: number | null; rev?: number | null; attempt?: number | null; status?: string | null; motivo?: string | null; dados?: Record<string, unknown> },
  ): Promise<void> {
    try {
      await repo.anexarEventoPipeline(jobId, { ...evento, em: new Date().toISOString() })
    } catch {
      /* log de pipeline nunca trava a esteira */
    }
  }
}
