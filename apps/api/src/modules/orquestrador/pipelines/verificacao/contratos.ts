/**
 * Verificação obrigatória §7/§11 (macro #11, subtarefa 7) — contratos.
 *
 * Tipos compartilhados do job `verificacao`: item do checklist (pass/fail por
 * critério, legível para a fase de aprovação), espelho persistido em
 * `pecas.metadados.checklist` (rev + timestamp + jobId), e a config lida de
 * `configuracoes` (chave `verificacao.checklist`) com defaults do Manual
 * Global §7. Nada aqui toca banco ou providers — só forma e merge.
 */
import type { EspecificacaoArte, ResultadoVerificacaoArte } from "../verificacao-arte"

// ============================================================================
// Item do checklist (§11)
// ============================================================================

export type OrigemVerificacao = "job_verificacao" | "inline_arte"

export interface ItemChecklist {
  /** Identificador estável do critério (ex.: "duracao", "sincronismo_cortes"). */
  id: string
  /** Descrição legível do critério (§11 — lida pelo Alexandre na aprovação). */
  criterio: string
  esperado: string | number | boolean | null
  obtido: string | number | boolean | null
  pass: boolean
  /** true ⇒ reprovação deste item se resolve re-executando `montagem`. */
  regeneravel: boolean
  /** Motivo humano quando pass === false. */
  motivo?: string
}

/** Espelho persistido em `pecas.metadados.checklist` (relatório §11). */
export interface EspelhoChecklist {
  /** Revisão verificada — SEMPRE a rev corrente da peça no momento do job. */
  rev: number
  origem: OrigemVerificacao
  /** Job que produziu o resultado (`imagem` no inline da arte, `verificacao` no job). */
  jobId: number
  /** Timestamp ISO do fim da verificação (critério de aceite: rev + timestamp). */
  em: string
  /** Formato da peça verificado (reporte). */
  formato: string
  ok: boolean
  itens: ItemChecklist[]
  resumo: { reprovados: string[]; motivos: string[] }
}

export const CHAVE_METADADOS_CHECKLIST = "checklist"

export function construirEspelhoChecklist(args: {
  pecaRev: number
  origem: OrigemVerificacao
  jobId: number
  formato: string
  itens: ItemChecklist[]
  em?: string
}): EspelhoChecklist {
  const reprovados = args.itens.filter((i) => !i.pass)
  return {
    rev: args.pecaRev,
    origem: args.origem,
    jobId: args.jobId,
    em: args.em ?? new Date().toISOString(),
    formato: args.formato,
    ok: reprovados.length === 0 && args.itens.length > 0,
    itens: args.itens,
    resumo: {
      reprovados: reprovados.map((i) => i.id),
      motivos: reprovados.map((i) => i.motivo ?? `${i.id}: ${i.criterio}`),
    },
  }
}

/** Lê e valida o formato do espelho escrito em `pecas.metadados.checklist`. */
export function lerEspelhoChecklist(bruto: unknown): EspelhoChecklist | null {
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null
  const e = bruto as Record<string, unknown>
  if (typeof e.rev !== "number" || typeof e.jobId !== "number") return null
  if (e.origem !== "job_verificacao" && e.origem !== "inline_arte") return null
  if (!Array.isArray(e.itens) || e.itens.length === 0) return null
  const itens = e.itens.filter((i): i is ItemChecklist => !!i && typeof i === "object")
  if (itens.length !== (e.itens as unknown[]).length) return null
  return {
    rev: e.rev,
    origem: e.origem,
    jobId: e.jobId,
    em: typeof e.em === "string" ? e.em : "",
    formato: typeof e.formato === "string" ? e.formato : "",
    ok: e.ok === true && itens.every((i) => i.pass === true),
    itens,
    resumo:
      (e.resumo as EspelhoChecklist["resumo"] | undefined) ?? {
        reprovados: itens.filter((i) => !i.pass).map((i) => i.id),
        motivos: [],
      },
  }
}

// ============================================================================
// Meta do job `verificacao` (jobs.logs.entrada)
// ============================================================================

export const CHAVE_META_VERIFICACAO = "pipeline_verificacao"

/**
 * Meta congelada no enfileiramento. `video` carrega a meta integral do job
 * `montagem` (permite re-enfileirar remontagem sem reconstruir nada);
 * `especificacao` é a política do canal para arte (freezada — retry
 * determinístico, mesma regra da subtarefa 4).
 */
export interface MetaJobVerificacao {
  origem: "verificacao"
  pecaId: number
  briefId: number
  rev: number
  formato: string
  video: Record<string, unknown> | null
  especificacao: EspecificacaoArte | null
  /** Origem do enfileiramento (reporte): "pos-montagem" | "recheck". */
  motivo: string
}

export function lerMetaJobVerificacao(
  entrada: Record<string, unknown> | null | undefined,
): MetaJobVerificacao | null {
  const bruto = entrada?.[CHAVE_META_VERIFICACAO]
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null
  const meta = bruto as Record<string, unknown>
  if (meta.origem !== "verificacao" || typeof meta.pecaId !== "number") return null
  if (typeof meta.rev !== "number" || typeof meta.formato !== "string") return null
  return {
    origem: "verificacao",
    pecaId: meta.pecaId,
    briefId: typeof meta.briefId === "number" ? meta.briefId : 0,
    rev: meta.rev,
    formato: meta.formato,
    video:
      meta.video && typeof meta.video === "object" && !Array.isArray(meta.video)
        ? (meta.video as Record<string, unknown>)
        : null,
    especificacao:
      meta.especificacao && typeof meta.especificacao === "object"
        ? (meta.especificacao as EspecificacaoArte)
        : null,
    motivo: typeof meta.motivo === "string" ? meta.motivo : "recheck",
  }
}

// ============================================================================
// Config (§7 — tolerâncias parametrizáveis, NUNCA hardcoded)
// ============================================================================

export const CHAVE_CONFIG_VERIFICACAO = "verificacao.checklist"

export interface ConfigVerificacao {
  /** ± aceito entre duração do ffprobe e `metadados.timeline.totalMs` (default 500). */
  toleranciaDuracaoMs: number
  /** Score mínimo do filtro `select=gt(scene,X)` para contar corte visual. Default
   * 0.02: um xfade de 800ms a 25fps distribui o delta de luma por ~20 frames
   * (≈0,04–0,05/frame entre cores extremas); hard cuts pontuam >0,3. Acima de
   * ~0,05 dissolves longos viram falsos negativos (peça regenerável infinita). */
  cenaThreshold: number
  /** Janela em torno de cada off_k onde um corte é aceitável (± ms). */
  corteToleranciaMs: number
  /** Duração da transição xfade somada à janela (off_k .. off_k+fMs+tol). */
  corteJanelaFade: boolean
  /** RMS global (astats ≡ mean_volume do volumedetect) mínimo para "não silencioso". */
  rmsMinimoDb: number
  /** Duração mínima por shot (legibilidade §7) em ms. */
  shotMinimoMs: number
  /** Quantidade mínima de b-rolls no render para `conteudo_broll` (0 desliga). */
  brollMinimo: number
  /** null = auto pelo formato (vídeo_60s exige demo §3b); true/false força. */
  exigirDemo: boolean | null
  /** Respiro mínimo após o CTA no último shot (timeline.respiroFinalMs). */
  ctaRespiroMinimoMs: number
  /** Máximo de remontagens re-enfileiradas por verificação reprovada (retries da fila). */
  reexecucoesMontagemMax: number
  /** fps esperado quando `metadados.timeline.fps` ausente. */
  fpsPadrao: number
  pixFmtEsperado: string
}

export const CONFIG_VERIFICACAO_PADRAO: ConfigVerificacao = {
  toleranciaDuracaoMs: 500,
  cenaThreshold: 0.02,
  corteToleranciaMs: 400,
  corteJanelaFade: true,
  rmsMinimoDb: -70,
  shotMinimoMs: 1500,
  brollMinimo: 1,
  exigirDemo: null,
  ctaRespiroMinimoMs: 1000,
  reexecucoesMontagemMax: 2,
  fpsPadrao: 25,
  pixFmtEsperado: "yuv420p",
}

function numero(v: unknown, padrao: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : padrao
}
function booleano(v: unknown, padrao: boolean | null): boolean | null {
  if (v === null) return null
  return typeof v === "boolean" ? v : padrao
}

/** Merge raso defensivo: só chaves conhecidas, tipos corretos vencem. */
export function lerConfigVerificacao(bruto: Record<string, unknown> | null): ConfigVerificacao {
  const p = CONFIG_VERIFICACAO_PADRAO
  if (!bruto || typeof bruto !== "object") return { ...p }
  const exigirDemoBruto = bruto.exigirDemo
  return {
    toleranciaDuracaoMs: numero(bruto.toleranciaDuracaoMs, p.toleranciaDuracaoMs),
    cenaThreshold: numero(bruto.cenaThreshold, p.cenaThreshold),
    corteToleranciaMs: numero(bruto.corteToleranciaMs, p.corteToleranciaMs),
    corteJanelaFade:
      typeof bruto.corteJanelaFade === "boolean" ? bruto.corteJanelaFade : p.corteJanelaFade,
    rmsMinimoDb: numero(bruto.rmsMinimoDb, p.rmsMinimoDb),
    shotMinimoMs: numero(bruto.shotMinimoMs, p.shotMinimoMs),
    brollMinimo: numero(bruto.brollMinimo, p.brollMinimo),
    exigirDemo:
      exigirDemoBruto === null ? null : booleano(exigirDemoBruto, p.exigirDemo as boolean),
    ctaRespiroMinimoMs: numero(bruto.ctaRespiroMinimoMs, p.ctaRespiroMinimoMs),
    reexecucoesMontagemMax: numero(bruto.reexecucoesMontagemMax, p.reexecucoesMontagemMax),
    fpsPadrao: numero(bruto.fpsPadrao, p.fpsPadrao),
    pixFmtEsperado:
      typeof bruto.pixFmtEsperado === "string" && bruto.pixFmtEsperado
        ? bruto.pixFmtEsperado
        : p.pixFmtEsperado,
  }
}

/**
 * Resultado da verificação mínima (subtarefa 4) → itens §11. Os predicados
 * reproduzem exatamente `verificarArte` (mesma política, reporte granular);
 * `ok` do espelho continua equivalendo a `resultado.ok` por construção.
 */
export function itensDeResultadoArte(resultado: ResultadoVerificacaoArte): ItemChecklist[] {
  const dados = resultado.dados
  const esp = resultado.especificacao
  if (!dados) {
    return [
      {
        id: "decodificavel",
        criterio: "arte decodificável (PNG/JPEG/WebP íntegro)",
        esperado: "imagem válida",
        obtido: "inválida",
        pass: false,
        regeneravel: true,
        motivo: resultado.motivos[0] ?? "imagem não decodificável (arquivo inválido)",
      },
    ]
  }
  const dimOk = dados.largura >= esp.larguraMinima && dados.altura >= esp.alturaMinima
  const desvio = Math.abs(dados.largura / dados.altura - esp.ratio) / esp.ratio
  const formatoOk = esp.formatos.includes(dados.formato)
  const pesoOk = dados.bytes >= esp.pesoMinimoBytes && dados.bytes <= esp.pesoMaximoBytes
  const motivoDe = (chave: string): string | undefined =>
    resultado.motivos.find((m) => m.includes(chave))
  return [
    {
      id: "formato",
      criterio: `formato aceito pelo canal (${esp.formatos.join("/")})`,
      esperado: esp.formatos.join("/"),
      obtido: dados.formato,
      pass: formatoOk,
      regeneravel: true,
      motivo: motivoDe("formato"),
    },
    {
      id: "decodificavel",
      criterio: "arte decodificável",
      esperado: "imagem válida",
      obtido: "imagem válida",
      pass: true,
      regeneravel: true,
    },
    {
      id: "dimensoes",
      criterio: `dimensões ≥ ${esp.larguraMinima}x${esp.alturaMinima}`,
      esperado: `${esp.larguraMinima}x${esp.alturaMinima}`,
      obtido: `${dados.largura}x${dados.altura}`,
      pass: dimOk,
      regeneravel: true,
      motivo: motivoDe("dimensões"),
    },
    {
      id: "ratio",
      criterio: `razão ${esp.ratio.toFixed(3)} ±${(esp.toleranciaRatio * 100).toFixed(0)}%`,
      esperado: esp.ratio.toFixed(3),
      obtido: (dados.largura / dados.altura).toFixed(3),
      // VerificarArte só avalia a razão quando as dimensões passam — coerência.
      pass: dimOk ? desvio <= esp.toleranciaRatio : false,
      regeneravel: true,
      motivo: dimOk ? motivoDe("razão") : motivoDe("dimensões") ?? "razão não avaliada",
    },
    {
      id: "peso",
      criterio: `peso entre ${esp.pesoMinimoBytes}B e ${esp.pesoMaximoBytes}B`,
      esperado: `${esp.pesoMinimoBytes}-${esp.pesoMaximoBytes}B`,
      obtido: `${dados.bytes}B`,
      pass: pesoOk,
      regeneravel: true,
      motivo: motivoDe("peso"),
    },
  ]
}
