/**
 * Serviço de série programática (UC-06 — subtarefa 4, plano #11).
 *
 * Fluxo canônico (ordem importa):
 *  1. valida entrada (N 2..50) e resolve o brief de origem (404 se não existir
 *     — ele fornece formato/canal/campanha/objetivo para os N briefs);
 *  2. resolve o adapter LLM vigente do projeto (sem ele: 502 SEM escrever nada);
 *  3. cria a linha `series` em `rascunho` (rastro da tentativa);
 *  4. custo estimado ANTES da chamada (contrato do adapter) → `adapter.gerar`;
 *  5. registra o job de custo SEM EXCEÇÃO — sucesso (`pronto`) e falha do
 *     provedor (`falho`, custo real quando o adapter o apura) deixam linha em
 *     `jobs` (tipo `roteiro`, o mesmo tipo do job de roteiro do pipeline);
 *  6. faz o parse das N variações (preservando o tema-mestre como referência);
 *  7. materializa em UMA transação: N briefs `rascunho` numerados
 *     (`[Série X · i/N]` no título — visível no kanban), série `gerada` e
 *     audit_log. Guarda de concorrência: série que já saiu de `rascunho`
 *     não materializa de novo (409).
 *
 * Nada aqui enfileira geração: `EnfileiradorService` NÃO é dependência deste
 * módulo. O enqueue continua condicionado à aprovação Admin pelo fluxo
 * existente (`POST /api/fluxo/brief/:id` → fila).
 */
import { Inject, Injectable } from "@nestjs/common"
import { textoDoArtefatoLlm } from "../orquestrador/pipelines/video"
import { montarPromptVariacoes, parseVariacoes } from "./serie-variacoes"
import {
  indicativoSerie,
  tituloDaSerie,
  N_BRIEFS_MAXIMO,
  N_BRIEFS_MINIMO,
  SERIES_LLM_PORTA,
  SERIES_REPOSITORIO_RESOLVEDOR,
  SerieJaGeradaError,
} from "./series-tipos"
import type {
  NovaBriefSerie,
  PortaLlmSerie,
  RepositorioSeries,
  ResolvedorDeRepositorioSeries,
} from "./series-tipos"

// ============================================================================
// Erros de domínio → HTTP (mapeados no controller)
// ============================================================================

export class ErroNForaFaixa extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "ErroNForaFaixa"
  }
}
export class ErroBriefOrigemInexistente extends Error {
  constructor(briefId: number) {
    super(`brief de origem ${briefId} não existe neste projeto`)
    this.name = "ErroBriefOrigemInexistente"
  }
}
export class ErroLlmIndisponivel extends Error {
  constructor(motivo: string) {
    super(`LLM vigente indisponível para a série: ${motivo}`)
    this.name = "ErroLlmIndisponivel"
  }
}
export class ErroLlmVariacoesInsuficientes extends Error {
  readonly custoRegistrado: boolean
  constructor(motivo: string, custoRegistrado: boolean) {
    super(`variações do LLM insuficientes: ${motivo}${custoRegistrado ? " (custo registrado no job)" : ""}`)
    this.name = "ErroLlmVariacoesInsuficientes"
    this.custoRegistrado = custoRegistrado
  }
}

/** Reexporta para o controller mapear 409 sem importar o módulo do repositório. */
export { SerieJaGeradaError }

// ============================================================================
// Payload/retorno
// ============================================================================

export interface ParamsCriarSerie {
  projetoId: number
  ator: string
  temaMestre: string
  nBriefs: number
  briefOrigemId: number
}

export interface RetornoSerieGerada {
  serieId: number
  status: "gerada"
  nBriefs: number
  briefs: Array<{ id: number; numero: string; titulo: string; tema: string; status: string }>
  job: {
    id: number
    provider: string
    modelo: string
    custoEstimadoCentavos: number
    custoRealCentavos: number
    tokensUsados: number | null
  }
}

// ============================================================================
// Helpers
// ============================================================================

function comoInteiroNaoNegativo(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  if (!Number.isFinite(n)) return null
  const i = Math.trunc(n)
  return i >= 0 ? i : null
}

function motivoDaFalha(erro: unknown): string {
  if (erro instanceof Error && erro.message) return erro.message.slice(0, 300)
  return String(erro).slice(0, 300)
}

// ============================================================================
// Serviço
// ============================================================================

@Injectable()
export class SeriesService {
  constructor(
    @Inject(SERIES_REPOSITORIO_RESOLVEDOR) private readonly resolvedor: ResolvedorDeRepositorioSeries,
    @Inject(SERIES_LLM_PORTA) private readonly llm: PortaLlmSerie,
  ) {}

  async criarVariacoes(args: ParamsCriarSerie): Promise<RetornoSerieGerada> {
    // (1) entrada — o controller valida o shape; a defesa dupla vale para
    // chamadas internas diretas ao service.
    if (
      !Number.isSafeInteger(args.nBriefs) ||
      args.nBriefs < N_BRIEFS_MINIMO ||
      args.nBriefs > N_BRIEFS_MAXIMO
    ) {
      throw new ErroNForaFaixa(
        `nBriefs deve ser inteiro entre ${N_BRIEFS_MINIMO} e ${N_BRIEFS_MAXIMO} (recebido: ${String(args.nBriefs)})`,
      )
    }
    const repo: RepositorioSeries = await this.resolvedor.paraProjeto(args.projetoId)
    const origem = await repo.buscarBriefOrigem(args.briefOrigemId)
    if (!origem) throw new ErroBriefOrigemInexistente(args.briefOrigemId)

    // (2) adapter LLM vigente — sem ele nada é escrito.
    let adapter: Awaited<ReturnType<PortaLlmSerie["llmVigente"]>>["adapter"]
    let linha: { id: number; nome: string }
    try {
      const resolvido = await this.llm.llmVigente(args.projetoId)
      adapter = resolvido.adapter
      linha = resolvido.linha
    } catch (erro) {
      throw new ErroLlmIndisponivel(motivoDaFalha(erro))
    }

    // (3) série em rascunho — rastro da tentativa antes do custo.
    const serie = await repo.criarSerie({
      temaMestre: args.temaMestre,
      nBriefs: args.nBriefs,
      briefOrigemId: args.briefOrigemId,
    })

    // (4) custo estimado ANTES da chamada (contrato do adapter).
    const prompt = montarPromptVariacoes({
      temaMestre: args.temaMestre,
      nBriefs: args.nBriefs,
      origem: { titulo: origem.titulo, tema: origem.tema, objetivo: origem.objetivo, formato: origem.formato },
    })
    const entrada = { prompt, quantidade: args.nBriefs, parametros: { etapa: "variacoes_serie" } }
    const estimadoBruto = adapter.estimarCusto(entrada)
    const custoEstimado = comoInteiroNaoNegativo(estimadoBruto)
    if (custoEstimado === null) {
      throw new ErroLlmIndisponivel(
        `custo estimado inválido do adapter llm: ${String(estimadoBruto)}`,
      )
    }

    const inicio = new Date()
    let resultado: Awaited<ReturnType<typeof adapter.gerar>>
    try {
      resultado = await adapter.gerar(entrada)
    } catch (erro) {
      // (5) falha do provedor: job `falho` registrado sem exceção — custo
      // real é o que o adapter apurou (cobrança na falha), senão 0.
      const cobrado = comoInteiroNaoNegativo(
        (erro as { custoRealCentavos?: unknown })?.custoRealCentavos,
      )
      const fim = new Date()
      await repo.registrarJobVariacoes({
        briefId: null,
        provider: String(linha.id),
        modelo: linha.nome,
        prompt,
        promptFinal: prompt,
        status: "falho",
        custoEstimadoCentavos: custoEstimado,
        custoRealCentavos: cobrado ?? 0,
        tokensUsados: comoInteiroNaoNegativo((erro as { tokensUsados?: unknown })?.tokensUsados),
        duracaoSegundos: Math.max(0, Math.round((fim.getTime() - inicio.getTime()) / 1000)),
        inicio,
        fim,
        logs: {
          serie_id: serie.id,
          etapa: "variacoes_serie",
          brief_origem_id: args.briefOrigemId,
          n_briefs: args.nBriefs,
          erro: motivoDaFalha(erro),
        },
      })
      throw new ErroLlmIndisponivel(motivoDaFalha(erro))
    }
    const fim = new Date()

    // (5) custo registrado — SEM EXCEÇÃO, antes do parse (chamada já ocorreu).
    const custoReal = comoInteiroNaoNegativo(resultado?.custoReal) ?? 0
    const tokensUsados = comoInteiroNaoNegativo(resultado?.tokensUsados)
    const duracaoSegundos =
      comoInteiroNaoNegativo(resultado?.duracaoSegundos) ??
      Math.max(0, Math.round((fim.getTime() - inicio.getTime()) / 1000))
    const promptFinal =
      typeof resultado?.promptFinal === "string" && resultado.promptFinal.trim()
        ? resultado.promptFinal
        : prompt
    const job = await repo.registrarJobVariacoes({
      briefId: null,
      provider: String(linha.id),
      modelo: linha.nome,
      prompt,
      promptFinal,
      status: "pronto",
      custoEstimadoCentavos: custoEstimado,
      custoRealCentavos: custoReal,
      tokensUsados,
      duracaoSegundos,
      inicio,
      fim,
      logs: {
        serie_id: serie.id,
        etapa: "variacoes_serie",
        brief_origem_id: args.briefOrigemId,
        n_briefs: args.nBriefs,
      },
    })

    // (6) parse das variações.
    const texto = textoDoArtefatoLlm(resultado?.artefato)
    const parsed = parseVariacoes(texto, args.nBriefs)
    if (!parsed.ok) {
      throw new ErroLlmVariacoesInsuficientes(parsed.motivo, true)
    }

    // (7) transação final: N briefs numerados + série `gerada` + auditoria.
    const novosBriefs: NovaBriefSerie[] = parsed.variacoes.map((v, idx) => ({
      titulo: tituloDaSerie(serie.id, idx + 1, args.nBriefs, v.titulo),
      tema: v.tema || args.temaMestre,
      objetivo: origem.objetivo,
      formato: origem.formato,
      campanhaId: origem.campanhaId,
      canalId: origem.canalId,
      serieId: serie.id,
      criadoPor: `usuario:${args.ator}`,
    }))
    const criados = await repo.materializarSerie({
      serieId: serie.id,
      ator: args.ator,
      briefs: novosBriefs,
      payloadAuditoria: {
        tema_mestre: args.temaMestre,
        n_briefs: args.nBriefs,
        brief_origem_id: args.briefOrigemId,
        job_id: job.id,
        custo_estimado_centavos: custoEstimado,
        custo_real_centavos: custoReal,
        provider: String(linha.id),
        modelo: linha.nome,
      },
    })

    return {
      serieId: serie.id,
      status: "gerada",
      nBriefs: args.nBriefs,
      briefs: criados.map((b, idx) => ({
        id: b.id,
        numero: indicativoSerie(idx + 1, args.nBriefs),
        titulo: b.titulo,
        tema: b.tema,
        status: b.status,
      })),
      job: {
        id: job.id,
        provider: String(linha.id),
        modelo: linha.nome,
        custoEstimadoCentavos: custoEstimado,
        custoRealCentavos: custoReal,
        tokensUsados,
      },
    }
  }
}
