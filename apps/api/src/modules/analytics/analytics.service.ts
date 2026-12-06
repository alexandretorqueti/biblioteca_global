/**
 * AnalyticsService — agregações de desempenho e ingestão de métricas (macro
 * #11, "Analytics", subtarefa 1; UC-07/FR-07.1/FR-07.2/REQ-F-030/REQ-F-031/
 * REQ-F-032).
 *
 * Regra canônica anti-duplicidade (a alma deste módulo):
 *  - `publicacoes.contatos` é o CONTADOR CANÔNICO; cada fonte (manual|
 *    youtube) grava sua última leitura ABSOLUTA em
 *    `metrics.fontes.<fonte> = {views?, curtidas?, comentarios?, contatos?, em}`;
 *  - o valor final é SEMPRE `MAX(fontes)` — nunca soma. Manual=6 +
 *    youtube=6 → contatos=6 (e não 12); youtube re-ingere 8 → 8. A
 *    substituição é POR FONTE (a fonte reporta o total acumulado dela);
 *    reaplicar o mesmo payload é idempotente: mesmo resultado, só `em`
 *    avança (metadado de horário da ingestão, não contador);
 *  - `views/curtidas/comentarios` seguem o MESMO MAX por fonte (resolvidos
 *    na leitura em `resolverFontes`); `cliques` NÃO se ingere aqui — é o
 *    contador atômico do shortlink (`publicacoes.cliques`, incrementado no
 *    redirect público). Aceitar `cliques` no PATCH seria somar duas medidas
 *    do mesmo fenômeno — a fonte paramétrica entra pós-t13 só para os
 *    counters do YT Analytics;
 *  - `fonte` é paramétrica (manual|youtube) desde já: a conexão do YT
 *    Analytics (pós-t13) Pluga SEM mudança de schema — só chama o mesmo
 *    endpoint com `fonte=youtube`.
 *
 * `metrics.historico_contatos`: append `{em, delta}` apenas quando o
 * canônico AUMENTA (correção para baixo não gera entrada). Sustenta
 * "contatos dos últimos 7 dias" do resumo do dashboard (FR-07.2/REQ-D-015)
 * sem tabela nova; cap de 200 entradas por publicação (as mais recentes).
 * Contatos anteriores à introdução do histórico não têm janela — contam 0
 * em `contatos7d` (limitação documentada; o total canônico não é afetado).
 *
 * Agregações (funções puras exportadas, testáveis sem HTTP):
 *  - `construirPecas`: uma linha por PEÇA (todas as publicações ativas da
 *    peça, com canal/UTM/cada contador), ordenada por contatos desc;
 *  - `construirRanking`: tema×formato (dimensões do BRIEF de origem) com
 *    SUM(contatos), SUM(cliques), COUNT(DISTINCT peça) — peças só com
 *    cliques entram (contatos=0); peças sem publicação ficam fora por
 *    construção;
 *  - `construirResumo`: totais + contatos7d (dashboard `/`);
 *  - `montarCsvAnalytics` (subtarefa 2): export CSV UTF-8 com BOM e
 *    separador `;` compatível com `calculadora-funil.html` — uma linha por
 *    publicação do MESMO corpus do resumo, com `semana_iso` (`AAAA-WSS`,
 *    utilitário canônico de `guardrails/semana-iso`) e `data_publicacao`
 *    derivada da auditoria; linhas sem data saem vazias nesses dois campos
 *    e ficam fora do agrupamento semanal (critério da subtarefa 2).
 *
 * Tenancy: banco do projeto da sessão (nunca do body), via resolvedor —
 * mesma porta dos módulos agenda/fluxo.
 */
import { Inject, Injectable } from "@nestjs/common"

import { semanaIsoDe } from "../guardrails/semana-iso"
import {
  ANALYTICS_REPOSITORIO_RESOLVEDOR,
  type EscritaMetricas,
  type LinhaAnalyticsPublicacao,
  type PublicacaoMetricasAtual,
  type RepositorioAnalytics,
  type ResolvedorDeRepositorioAnalytics,
} from "./analytics.repositorio"

// ============================================================================
// Erros de domínio (controller projeta em HTTP: 404)
// ============================================================================

/** Entidade inexistente no banco do projeto da sessão (inclui out-of-tenant). */
export class ErroAnalyticsNaoEncontrado extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ErroAnalyticsNaoEncontrado"
  }
}

// ============================================================================
// Contratos de ingestão
// ============================================================================

/** Fontes aceitas — `youtube` entra em uso na tarefa pós-t13 (YT Analytics). */
export const FONTES_INGESTAO = ["manual", "youtube"] as const
export type FonteIngestao = (typeof FONTES_INGESTAO)[number]

/** Contadores ABSOLUTOS aceitos no PATCH (cliques é automático — fora daqui). */
export const CAMPOS_METRICAS = ["views", "curtidas", "comentarios", "contatos"] as const
export type CampoMetricas = (typeof CAMPOS_METRICAS)[number]

export type ValoresIngestao = Partial<Record<CampoMetricas, number>>

export interface ArgsIngestao {
  projetoId: number
  publicacaoId: number
  fonte: FonteIngestao
  valores: ValoresIngestao
}

export interface ResultadoIngestao {
  publicacaoId: number
  fonte: FonteIngestao
  /** Contador canônico após o merge (`null` = coluna não tocada nesta fonte). */
  contatos: number | null
  metrics: Record<string, unknown>
}

/** Cap do histórico de incrementos por publicação (JSON não cresce sem limite). */
export const HISTORICO_CONTATOS_CAP = 200

// ============================================================================
// Merge puro (regra canônica — testada unitariamente no spec)
// ============================================================================

function comoNumeroFinite(v: unknown): number | null {
  if (typeof v !== "number") return null
  return Number.isFinite(v) ? v : null
}

/** Lê `metrics.fontes` como mapa de slots objetos; lixo → mapa vazio. */
function fontesAtuais(metrics: Record<string, unknown> | null): Record<string, unknown> {
  const fontes = metrics?.fontes
  if (fontes && typeof fontes === "object" && !Array.isArray(fontes)) {
    return fontes as Record<string, unknown>
  }
  return {}
}

function slotDaFonte(fontes: Record<string, unknown>, fonte: string): Record<string, unknown> {
  const slot = fontes[fonte]
  if (slot && typeof slot === "object" && !Array.isArray(slot)) {
    return { ...(slot as Record<string, unknown>) }
  }
  return {}
}

/**
 * Contadores resolvidos de uma publicação a partir do JSON de fontes:
 * MAX por campo sobre `metrics.fontes.*` (nunca soma). `contatos` canônico
 * vem da COLUNA — aqui só para exibição/debug quando a coluna não cobre.
 */
export function resolverFontes(
  metrics: Record<string, unknown> | null,
): Partial<Record<CampoMetricas, number>> & { em?: string | null } {
  const resolvido: Partial<Record<CampoMetricas, number>> & { em?: string | null } = {}
  let emMaisRecente: string | null = null
  for (const slotBruta of Object.values(fontesAtuais(metrics))) {
    if (!slotBruta || typeof slotBruta !== "object" || Array.isArray(slotBruta)) continue
    const slot = slotBruta as Record<string, unknown>
    for (const campo of CAMPOS_METRICAS) {
      const v = comoNumeroFinite(slot[campo])
      if (v === null) continue
      const atual = resolvido[campo]
      if (atual === undefined || v > atual) resolvido[campo] = v
    }
    if (typeof slot.em === "string" && slot.em > (emMaisRecente ?? "")) {
      emMaisRecente = slot.em
    }
  }
  resolvido.em = emMaisRecente
  return resolvido
}

interface EntradaHistorico {
  em: string
  delta: number
}

function historicoExistente(metrics: Record<string, unknown> | null): EntradaHistorico[] {
  const hist = metrics?.historico_contatos
  if (!Array.isArray(hist)) return []
  const validas: EntradaHistorico[] = []
  for (const item of hist) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const e = item as Record<string, unknown>
    const em = typeof e.em === "string" ? e.em : null
    const delta = comoNumeroFinite(e.delta)
    if (em && delta !== null && delta > 0) validas.push({ em, delta })
  }
  return validas
}

/**
 * Merge de UMA ingestão sobre o estado atual (função PURA — zero I/O):
 *  1. clona o objeto `metrics` preservando chaves desconhecidas;
 *  2. substitui APENAS os campos reportados no slot `fontes.<fonte>` e
 *     grava `em` (timestamp da ingestão) — valores são absolutos;
 *  3. canônico = MAX de `contatos` entre todas as fontes presentes (sem
 *     fonte com contatos → `null`, coluna intocada);
 *  4. aumento do canônico vs. coluna → append `{em, delta}` no histórico
 *     (cap nas entradas mais recentes); diminuição/correção não reescreve
 *     histórico algum.
 *
 * Idempotência: aplicar o mesmo payload duas vezes produz o MESMO resultado
 * (mesmo slot, mesmo max, nenhum delta novo); apenas `em` reflete a última
 * ingestão — metadado de auditoria, não contador.
 */
export function mesclarIngestao(
  atual: PublicacaoMetricasAtual,
  args: { fonte: FonteIngestao; valores: ValoresIngestao; agora: Date },
): EscritaMetricas {
  const base: Record<string, unknown> = { ...(atual.metrics ?? {}) }
  const fontes = fontesAtuais(atual.metrics)
  const slot = slotDaFonte(fontes, args.fonte)

  for (const campo of CAMPOS_METRICAS) {
    const v = args.valores[campo]
    if (v !== undefined) slot[campo] = v
  }
  slot.em = args.agora.toISOString()

  const novasFontes: Record<string, unknown> = { ...fontes, [args.fonte]: slot }
  const canidato = resolverFontes({ fontes: novasFontes }).contatos ?? null

  const metrics: Record<string, unknown> = { ...base, fontes: novasFontes }

  const anterior = atual.contatos ?? 0
  if (canidato !== null && canidato > anterior) {
    const historico = historicoExistente(atual.metrics)
    historico.push({ em: args.agora.toISOString(), delta: canidato - anterior })
    metrics.historico_contatos = historico.slice(-HISTORICO_CONTATOS_CAP)
  } else {
    const existente = atual.metrics?.historico_contatos
    if (existente !== undefined) metrics.historico_contatos = existente
  }

  return { metrics, contatos: canidato }
}

// ============================================================================
// Projeções HTTP (agregações puras sobre as linhas do repositório)
// ============================================================================

export interface PublicacaoAnalytics {
  publicacaoId: number
  canalId: number
  canalNome: string
  canalTipo: string
  status: string
  urlPublicada: string | null
  shortlink: string | null
  shortCode: string | null
  views: number
  curtidas: number
  comentarios: number
  /** Coluna canônica (contador do shortlink). */
  cliques: number
  /** Coluna canônica (MAX entre fontes). */
  contatos: number
  em: string | null
}

export interface PecaAnalytics {
  pecaId: number
  rev: number
  pecaStatus: string
  briefId: number
  tema: string
  /** Formato do BRIEF de origem (dimensão do ranking, FR-07.3). */
  formato: string
  pecaFormato: string
  objetivo: string
  campanhaId: number | null
  campanha: string | null
  utmCampaign: string | null
  publicacoes: PublicacaoAnalytics[]
  totais: {
    views: number
    curtidas: number
    comentarios: number
    cliques: number
    contatos: number
  }
}

export interface LinhaRanking {
  tema: string
  formato: string
  contatos: number
  cliques: number
  /** Peças DISTINTAS no par tema×formato. */
  pecas: number
  publicacoes: number
}

export interface ResumoAnalytics {
  pecas: number
  publicacoes: number
  views: number
  curtidas: number
  comentarios: number
  cliques: number
  contatos: number
  /** Somatórios de incrementos registrados nos últimos 7 dias (FR-07.2). */
  contatos7d: number
}

function projetarPublicacao(l: LinhaAnalyticsPublicacao): PublicacaoAnalytics {
  const resolvidas = resolverFontes(l.metrics)
  return {
    publicacaoId: l.publicacaoId,
    canalId: l.canalId,
    canalNome: l.canalNome,
    canalTipo: l.canalTipo,
    status: l.publicacaoStatus,
    urlPublicada: l.urlPublicada,
    shortlink: l.shortlink,
    shortCode: l.shortCode,
    views: resolvidas.views ?? 0,
    curtidas: resolvidas.curtidas ?? 0,
    comentarios: resolvidas.comentarios ?? 0,
    cliques: l.cliques,
    // Coluna canônica; se nunca gravada mas alguma fonte reportou, a fonte
    // manda (caminho raro: ingestão anterior à existência da coluna).
    contatos: l.contatos || (resolvidas.contatos ?? 0),
    em: resolvidas.em ?? null,
  }
}

/** Uma linha por peça; ordem: contatos desc → cliques desc → pecaId asc. */
export function construirPecas(
  linhas: LinhaAnalyticsPublicacao[],
): PecaAnalytics[] {
  const porPeca = new Map<number, PecaAnalytics>()
  for (const l of linhas) {
    let peca = porPeca.get(l.pecaId)
    if (!peca) {
      peca = {
        pecaId: l.pecaId,
        rev: l.pecaRev,
        pecaStatus: l.pecaStatus,
        briefId: l.briefId,
        tema: l.tema,
        formato: l.formato,
        pecaFormato: l.pecaFormato,
        objetivo: l.objetivo,
        campanhaId: l.campanhaId,
        campanha: l.campanhaNome,
        utmCampaign: l.utmCampaign,
        publicacoes: [],
        totais: { views: 0, curtidas: 0, comentarios: 0, cliques: 0, contatos: 0 },
      }
      porPeca.set(l.pecaId, peca)
    }
    const pub = projetarPublicacao(l)
    peca.publicacoes.push(pub)
    peca.totais.views += pub.views
    peca.totais.curtidas += pub.curtidas
    peca.totais.comentarios += pub.comentarios
    peca.totais.cliques += pub.cliques
    peca.totais.contatos += pub.contatos
  }
  return [...porPeca.values()].sort(
    (a, b) =>
      b.totais.contatos - a.totais.contatos ||
      b.totais.cliques - a.totais.cliques ||
      a.pecaId - b.pecaId,
  )
}

/**
 * Ranking tema×formato (FR-07.3/REQ-F-031): SUM(contatos), SUM(cliques) e
 * COUNT(DISTINCT peça) sobre publicações ativas. Inclui pares com apenas
 * cliques (contatos=0); peças sem publicação nunca chegam aqui (o driving
 * table é `publicacoes`). Ordem: contatos desc → cliques desc → tema asc →
 * formato asc (determinística — o "transformar em série" usa o topo).
 */
export function construirRanking(
  linhas: LinhaAnalyticsPublicacao[],
): LinhaRanking[] {
  interface Acumulo {
    tema: string
    formato: string
    contatos: number
    cliques: number
    pecas: Set<number>
    publicacoes: number
  }
  const porPar = new Map<string, Acumulo>()
  for (const l of linhas) {
    const chave = `${l.tema}\u0000${l.formato}`
    let acc = porPar.get(chave)
    if (!acc) {
      acc = {
        tema: l.tema,
        formato: l.formato,
        contatos: 0,
        cliques: 0,
        pecas: new Set<number>(),
        publicacoes: 0,
      }
      porPar.set(chave, acc)
    }
    acc.contatos += l.contatos
    acc.cliques += l.cliques
    acc.pecas.add(l.pecaId)
    acc.publicacoes += 1
  }
  return [...porPar.values()]
    .map((acc) => ({
      tema: acc.tema,
      formato: acc.formato,
      contatos: acc.contatos,
      cliques: acc.cliques,
      pecas: acc.pecas.size,
      publicacoes: acc.publicacoes,
    }))
    .sort(
      (a, b) =>
        b.contatos - a.contatos ||
        b.cliques - a.cliques ||
        a.tema.localeCompare(b.tema) ||
        a.formato.localeCompare(b.formato),
    )
}

/** Totais do dashboard + contatos da janela móvel de 7 dias (FR-07.2). */
export function construirResumo(
  linhas: LinhaAnalyticsPublicacao[],
  agora: Date,
): ResumoAnalytics {
  const limite = agora.getTime() - 7 * 24 * 60 * 60 * 1000
  const resumo: ResumoAnalytics = {
    pecas: 0,
    publicacoes: linhas.length,
    views: 0,
    curtidas: 0,
    comentarios: 0,
    cliques: 0,
    contatos: 0,
    contatos7d: 0,
  }
  const pecas = new Set<number>()
  for (const l of linhas) {
    pecas.add(l.pecaId)
    const resolvidas = resolverFontes(l.metrics)
    resumo.views += resolvidas.views ?? 0
    resumo.curtidas += resolvidas.curtidas ?? 0
    resumo.comentarios += resolvidas.comentarios ?? 0
    resumo.cliques += l.cliques
    resumo.contatos += l.contatos || (resolvidas.contatos ?? 0)
    for (const entrada of historicoExistente(l.metrics)) {
      const em = Date.parse(entrada.em)
      if (!Number.isNaN(em) && em >= limite && em <= agora.getTime() + 60_000) {
        resumo.contatos7d += entrada.delta
      }
    }
  }
  resumo.pecas = pecas.size
  return resumo
}

// ============================================================================
// Export CSV (subtarefa 2 — FR-07.2/REQ-F-031; compatível calculadora-funil)
// ============================================================================

/**
 * Header FIXO do export (contrato da subtarefa 2). `contatos` é a coluna que
 * a calculadora-funil consome como `contatosSemana` quando agrupada por
 * `semana_iso`; custo NÃO entra (é do orçamento, não do funil).
 */
export const COLUNAS_EXPORT_ANALYTICS = [
  "semana_iso",
  "data_publicacao",
  "peca_id",
  "rev",
  "tema",
  "formato",
  "canal",
  "url_publicada",
  "shortlink",
  "short_code",
  "views",
  "curtidas",
  "comentarios",
  "cliques",
  "contatos",
] as const

const SEPARADOR_CSV = ";"
const FIM_DE_LINHA_CSV = "\r\n"
/** BOM UTF-8: planilha pt-BR abre os acentos certos sem "assistentes". */
const BOM_UTF8 = "\uFEFF"

/** Célula escapada (precedente `painel-tenant`): aspas e `;` viram texto. */
function celulaCsv(v: unknown): string {
  const s = v == null ? "" : String(v)
  return /[";\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/** Contador como inteiro SEM decimais (evita conflito de locale `1.234`). */
function inteiroCsv(v: number): string {
  return String(Number.isFinite(v) ? Math.trunc(v) : 0)
}

/**
 * Data efetiva (audit) → `data_publicacao` (`AAAA-MM-DD`, dia UTC) e
 * `semana_iso` (`AAAA-WSS`). Ausente/inválida → ambos vazios: a linha
 * permanece no CSV mas é ignorada no agrupamento semanal.
 */
function datasDoExport(publicadaEm: string | null | undefined): {
  data: string
  semanaIso: string
} {
  if (!publicadaEm) return { data: "", semanaIso: "" }
  const t = Date.parse(publicadaEm)
  if (Number.isNaN(t)) return { data: "", semanaIso: "" }
  return { data: publicadaEm.slice(0, 10), semanaIso: semanaIsoDe(new Date(t)) }
}

/**
 * Uma linha por publicação, no MESMO corpus de `construirResumo`
 * (`status <> 'cancelada'`) — é isso que permite à soma de `contatos`
 * agrupada por `semana_iso` bater com `/analytics/resumo` sem ajuste.
 * Contadores resolvem IDÊNTICO ao resumo: `views/curtidas/comentarios` por
 * MAX entre fontes, `cliques/contatos` pelas colunas canônicas
 * (`projetarPublicacao`) — manual e API não duplicam contagem porque o
 * MAX entre fontes já aconteceu na ingestão; o CSV só lê o canônico.
 * Peças com múltiplas revs/publicações geram uma linha por publicação
 * (cada uma traz o próprio `contatos`; nunca se soma por peça).
 */
export function montarCsvAnalytics(linhas: LinhaAnalyticsPublicacao[]): string {
  const corpo = linhas.map((l) => {
    const pub = projetarPublicacao(l)
    const datas = datasDoExport(l.publicadaEm)
    return [
      datas.semanaIso,
      datas.data,
      inteiroCsv(l.pecaId),
      inteiroCsv(l.pecaRev),
      l.tema,
      l.formato,
      pub.canalNome,
      pub.urlPublicada,
      pub.shortlink,
      pub.shortCode,
      inteiroCsv(pub.views),
      inteiroCsv(pub.curtidas),
      inteiroCsv(pub.comentarios),
      inteiroCsv(pub.cliques),
      inteiroCsv(pub.contatos),
    ]
      .map(celulaCsv)
      .join(SEPARADOR_CSV)
  })
  return (
    BOM_UTF8 +
    [COLUNAS_EXPORT_ANALYTICS.join(SEPARADOR_CSV), ...corpo].join(FIM_DE_LINHA_CSV) +
    FIM_DE_LINHA_CSV
  )
}

// ============================================================================
// Serviço
// ============================================================================

@Injectable()
export class AnalyticsService {
  /** Relógio injetável para spec (produção: `new Date()`). */
  agora: () => Date = () => new Date()

  constructor(
    @Inject(ANALYTICS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioAnalytics,
  ) {}

  private repo(projetoId: number): Promise<RepositorioAnalytics> {
    return this.resolvedor.paraProjeto(projetoId)
  }

  /** GET /analytics/pecas — desempenho por peça publicada (UC-07/FR-07.1). */
  async pecas(projetoId: number): Promise<{ pecas: PecaAnalytics[] }> {
    const repo = await this.repo(projetoId)
    return { pecas: construirPecas(await repo.listarPublicacoesAtivas()) }
  }

  /** GET /analytics/ranking — tema×formato×contatos (FR-07.3/REQ-F-031). */
  async ranking(projetoId: number): Promise<{ ranking: LinhaRanking[] }> {
    const repo = await this.repo(projetoId)
    return { ranking: construirRanking(await repo.listarPublicacoesAtivas()) }
  }

  /** GET /analytics/resumo — totais + contatos 7d p/ dashboard (REQ-F-030). */
  async resumo(projetoId: number): Promise<ResumoAnalytics> {
    const repo = await this.repo(projetoId)
    return construirResumo(await repo.listarPublicacoesAtivas(), this.agora())
  }

  /**
   * GET /analytics/export.csv (subtarefa 2) — CSV UTF-8 com BOM e `;` para
   * a calculadora-funil; mesmo corpus do resumo, então `contatos` agrupado
   * por `semana_iso` reproduz o resumo da API sem nenhum ajuste de formato.
   */
  async exportCsv(projetoId: number): Promise<string> {
    const repo = await this.repo(projetoId)
    return montarCsvAnalytics(await repo.listarPublicacoesAtivas())
  }

  /**
   * PATCH /analytics/publicacoes/:id/metricas — ingestão por fonte com
   * VALORES ABSOLUTOS e merge MAX (nunca soma). Transação única no
   * repositório; a regra é `mesclarIngestao` (pura).
   */
  async ingerir(args: ArgsIngestao): Promise<ResultadoIngestao> {
    const repo = await this.repo(args.projetoId)
    const agora = this.agora()
    const resultado = await repo.mesclarPublicacao(args.publicacaoId, (atual) =>
      mesclarIngestao(atual, { fonte: args.fonte, valores: args.valores, agora }),
    )
    if (!resultado.gravado || !resultado.escrita) {
      throw new ErroAnalyticsNaoEncontrado(
        `publicação ${String(args.publicacaoId)} não existe no escopo deste projeto`,
      )
    }
    return {
      publicacaoId: args.publicacaoId,
      fonte: args.fonte,
      contatos: resultado.escrita.contatos,
      metrics: resultado.escrita.metrics,
    }
  }
}
