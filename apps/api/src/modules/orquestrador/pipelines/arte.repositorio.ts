/**
 * Repositório de apoio do PIPELINE DE ARTE (macro #11, subtarefa 4 — UC-01).
 *
 * O worker/fila (subtarefa 3) é dono de `jobs.status/attempt/custo`; este
 * repositório dá ao pipeline as leituras de contexto que a fila não conhece
 * (`briefs`, `canais`, `campanhas`, `configuracoes`) e as escritas de
 * `pecas`/`assets` + rastro em `jobs.logs.pipeline_eventos` que só o
 * orquestrador faz (criterio: gravação nesses recursos é exclusiva do
 * orquestrador — o CRUD genérico é bloqueado no escopo do projeto).
 *
 * Produção: banco do projeto via `PROJECT_DB_FACTORY` (mesmo `executorDoDb`
 * do cofre/registry/jobs). Spec: implementação em memória com seed explícito.
 */
import { executorDoDb } from "../../cofre/cofre-repositorio"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../../crud/project-db.factory"

export const ORQUESTRADOR_ARTE_RESOLVEDOR = Symbol("ORQUESTRADOR_ARTE_RESOLVEDOR")

// ============================================================================
// Projeções e portas
// ============================================================================

export interface BriefArte {
  id: number
  titulo: string
  tema: string
  objetivo: string | null
  formato: string | null
  status: string | null
  campanhaId: number | null
  canalId: number | null
  observacoes: string | null
  modeloOverrides: Record<string, unknown> | null
  /** Agente executor do brief (`briefs.agente_id` → `agentes_config.id`). */
  agenteId?: number | null
}

export interface CanalArte {
  id: number
  tipo: string
  nome: string
}

export interface CampanhaArte {
  id: number
  nome: string
  utmCampaign: string
}

export interface PecaArte {
  id: number
  briefId: number
  rev: number
  formato: string
  status: string
  canalId: number | null
  artefinalUrl: string | null
  /** Thumbnail do vídeo (subtarefa 6) — chave de storage ou null. */
  thumbnailUrl: string | null
  /** Duração final medida da peça em segundos (coluna inteira). */
  duracaoSegundos: number | null
  metadados: Record<string, unknown> | null
  pecaOrigemId: number | null
}

export interface AssetArte {
  id: number
  url: string
  hash: string | null
}

export interface NovaPecaArte {
  briefId: number
  rev: number
  formato: string
  status: string
  canalId: number | null
  pecaOrigemId?: number | null
  metadados: Record<string, unknown>
}

export interface NovoAssetArte {
  tipo: string
  url: string
  hash: string
  origem: string
  jobId: number
  pecaOrigemId: number | null
  tema: string
  campanhaId: number | null
  tags: string[]
}

/** Evento de auditoria interna do pipeline (vai para `jobs.logs`). */
export interface EventoPipelineArte {
  tipo: string
  pecaId?: number | null
  rev?: number | null
  attempt?: number | null
  status?: string | null
  motivo?: string | null
  dados?: Record<string, unknown>
  em?: string
}

export interface TransicaoPecaArte {
  /** Só transiciona se o status atual estiver aqui (guard de máquina de estados). */
  de: string[]
  para: string
  artefinalUrl?: string
  /** Escrita condicional (idem artefinalUrl) — usada pela montagem de vídeo. */
  thumbnailUrl?: string
  duracaoSegundos?: number | null
  metadadosPatch?: Record<string, unknown>
}

export interface RepositorioPipelineArte {
  obterBrief(id: number): Promise<BriefArte | null>
  obterCanal(id: number | null): Promise<CanalArte | null>
  obterCampanha(id: number | null): Promise<CampanhaArte | null>
  /** `configuracoes.valor` como objeto (null se chave ausente/não-objeto). */
  obterConfiguracao(chave: string): Promise<Record<string, unknown> | null>
  /**
   * `agentes_config.modelo_default_id` do agente (precedência de modelos da
   * fachada de geração: override do brief > default do agente > 1º ativo).
   */
  obterModeloDefaultDoAgente(agenteId: number): Promise<number | null>
  criarPeca(input: NovaPecaArte): Promise<number>
  obterPeca(id: number): Promise<PecaArte | null>
  /** Peças do brief em ordem crescente de id (status consolidado, t8). */
  listarPecasPorBrief(briefId: number): Promise<PecaArte[]>
  /** UPDATE condicional por status; `true` quando a transição ocorreu. */
  transicionarPeca(id: number, transicao: TransicaoPecaArte): Promise<boolean>
  /** aprovado_geracao → em_producao (condicional; nunca recua status). */
  marcarBriefEmProducao(briefId: number): Promise<void>
  /** em_producao → concluido (condicional). */
  marcarBriefConcluido(briefId: number): Promise<void>
  buscarAssetPorHash(hash: string): Promise<AssetArte | null>
  /** INSERT com url provisória (pendente); retorna id (race de hash → existente). */
  inserirAsset(input: NovoAssetArte): Promise<AssetArte | null>
  /** Confirma a url canônica após upload bem-sucedido. */
  definirUrlAsset(id: number, url: string): Promise<void>
  /** Leitura por id (montagem baixa os PNGs/mp3 gravados pelo pipeline). */
  obterAssetPorId(id: number): Promise<AssetArte | null>
  /** Rastro do pipeline em `jobs.logs.pipeline_eventos` (cap 50). */
  anexarEventoPipeline(jobId: number, evento: EventoPipelineArte): Promise<void>
}

// ============================================================================
// MySQL (produção)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoNumero(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

function comoObjeto(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === "string" && v.trim()) {
    try {
      const parsed = JSON.parse(v)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

function comoId(v: unknown): number | null {
  if (v == null) return null
  const n = comoNumero(v)
  return n != null && n > 0 ? n : null
}

/**
 * Mescla RFC 7386 (JSON Merge Patch) — idêntica à semântica de
 * `JSON_MERGE_PATCH` do MySQL usada na implementação SQL. Em particular:
 * objeto de dois jobs paralelos que gravam `metadados.tts.itens.<k>` cada um
 * PRESERVA os irmãos (shallow replace perderia entradas concorrentes).
 */
export function mesclarRfc7386(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const resultado: Record<string, unknown> = { ...base }
  for (const [chave, valor] of Object.entries(patch)) {
    if (valor === null) {
      delete resultado[chave]
      continue
    }
    const anterior = resultado[chave]
    if (
      valor &&
      typeof valor === "object" &&
      !Array.isArray(valor) &&
      anterior &&
      typeof anterior === "object" &&
      !Array.isArray(anterior)
    ) {
      resultado[chave] = mesclarRfc7386(
        anterior as Record<string, unknown>,
        valor as Record<string, unknown>,
      )
    } else {
      resultado[chave] = valor
    }
  }
  return resultado
}

/** URL provisória do asset enquanto o upload não confirma (nunca pública). */
export function urlPendenteAsset(hash: string): string {
  return `pendente://sha256/${hash}`
}

export class RepositorioPipelineArteMySql implements RepositorioPipelineArte {
  constructor(private readonly executor: ExecutorSql) {}

  async obterBrief(id: number): Promise<BriefArte | null> {
    const [linhas] = await this.executor.execute(
      `SELECT id, titulo, tema, objetivo, formato, status, campanha_id, canal_id,
              observacoes, modelo_overrides, agente_id
         FROM briefs WHERE id = ?`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      titulo: comoTexto(bruto.titulo) ?? "",
      tema: comoTexto(bruto.tema) ?? "",
      objetivo: comoTexto(bruto.objetivo),
      formato: comoTexto(bruto.formato),
      status: comoTexto(bruto.status),
      campanhaId: comoId(bruto.campanha_id),
      canalId: comoId(bruto.canal_id),
      observacoes: comoTexto(bruto.observacoes),
      modeloOverrides: comoObjeto(bruto.modelo_overrides),
      agenteId: comoId(bruto.agente_id),
    }
  }

  async obterCanal(id: number | null): Promise<CanalArte | null> {
    if (id == null) return null
    const [linhas] = await this.executor.execute(
      `SELECT id, tipo, nome FROM canais WHERE id = ?`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return { id: Number(bruto.id), tipo: comoTexto(bruto.tipo) ?? "", nome: comoTexto(bruto.nome) ?? "" }
  }

  async obterCampanha(id: number | null): Promise<CampanhaArte | null> {
    if (id == null) return null
    const [linhas] = await this.executor.execute(
      `SELECT id, nome, utm_campaign FROM campanhas WHERE id = ?`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      nome: comoTexto(bruto.nome) ?? "",
      utmCampaign: comoTexto(bruto.utm_campaign) ?? "",
    }
  }

  async obterConfiguracao(chave: string): Promise<Record<string, unknown> | null> {
    const [linhas] = await this.executor.execute(
      `SELECT valor FROM configuracoes WHERE chave = ?`,
      [chave],
    )
    const bruto = (linhas as { valor?: unknown }[])[0]
    return comoObjeto(bruto?.valor)
  }

  async obterModeloDefaultDoAgente(agenteId: number): Promise<number | null> {
    const [linhas] = await this.executor.execute(
      `SELECT modelo_default_id FROM agentes_config WHERE id = ?`,
      [agenteId],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? comoId(bruto.modelo_default_id) : null
  }

  async criarPeca(input: NovaPecaArte): Promise<number> {
    const [res] = await this.executor.execute(
      `INSERT INTO pecas (brief_id, rev, formato, status, canal_id, peca_origem_id, metadados)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        input.briefId,
        input.rev,
        input.formato,
        input.status,
        input.canalId,
        input.pecaOrigemId ?? null,
        JSON.stringify(input.metadados),
      ],
    )
    return Number((res as { insertId?: number }).insertId)
  }

  async obterPeca(id: number): Promise<PecaArte | null> {
    const [linhas] = await this.executor.execute(
      `SELECT id, brief_id, rev, formato, status, canal_id, artefinal_url, thumbnail_url,
              duracao_segundos, metadados, peca_origem_id
         FROM pecas WHERE id = ?`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      briefId: Number(bruto.brief_id),
      rev: comoNumero(bruto.rev) ?? 1,
      formato: comoTexto(bruto.formato) ?? "arte",
      status: comoTexto(bruto.status) ?? "fila",
      canalId: comoId(bruto.canal_id),
      artefinalUrl: comoTexto(bruto.artefinal_url),
      thumbnailUrl: comoTexto(bruto.thumbnail_url),
      duracaoSegundos: comoNumero(bruto.duracao_segundos),
      metadados: comoObjeto(bruto.metadados),
      pecaOrigemId: comoId(bruto.peca_origem_id),
    }
  }

  async listarPecasPorBrief(briefId: number): Promise<PecaArte[]> {
    const [linhas] = await this.executor.execute(
      `SELECT id, brief_id, rev, formato, status, canal_id, artefinal_url, thumbnail_url,
              duracao_segundos, metadados, peca_origem_id
         FROM pecas WHERE brief_id = ? ORDER BY id ASC`,
      [briefId],
    )
    return (linhas as Record<string, unknown>[]).map((bruto) => ({
      id: Number(bruto.id),
      briefId: Number(bruto.brief_id),
      rev: comoNumero(bruto.rev) ?? 1,
      formato: comoTexto(bruto.formato) ?? "arte",
      status: comoTexto(bruto.status) ?? "fila",
      canalId: comoId(bruto.canal_id),
      artefinalUrl: comoTexto(bruto.artefinal_url),
      thumbnailUrl: comoTexto(bruto.thumbnail_url),
      duracaoSegundos: comoNumero(bruto.duracao_segundos),
      metadados: comoObjeto(bruto.metadados),
      pecaOrigemId: comoId(bruto.peca_origem_id),
    }))
  }

  async transicionarPeca(id: number, t: TransicaoPecaArte): Promise<boolean> {
    if (t.de.length === 0) return false
    const marcadores = t.de.map(() => "?").join(", ")
    const sets = ["status = ?"]
    const params: unknown[] = [t.para]
    if (t.artefinalUrl !== undefined) {
      sets.push("artefinal_url = ?")
      params.push(t.artefinalUrl)
    }
    if (t.thumbnailUrl !== undefined) {
      sets.push("thumbnail_url = ?")
      params.push(t.thumbnailUrl)
    }
    if (t.duracaoSegundos !== undefined) {
      sets.push("duracao_segundos = ?")
      params.push(t.duracaoSegundos)
    }
    if (t.metadadosPatch !== undefined) {
      sets.push("metadados = JSON_MERGE_PATCH(COALESCE(metadados, JSON_OBJECT()), ?)")
      params.push(JSON.stringify(t.metadadosPatch))
    }
    params.push(id, ...t.de)
    const [res] = await this.executor.execute(
      `UPDATE pecas SET ${sets.join(", ")} WHERE id = ? AND status IN (${marcadores})`,
      params,
    )
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async marcarBriefEmProducao(briefId: number): Promise<void> {
    await this.executor.execute(
      `UPDATE briefs SET status = 'em_producao' WHERE id = ? AND status = 'aprovado_geracao'`,
      [briefId],
    )
  }

  async marcarBriefConcluido(briefId: number): Promise<void> {
    await this.executor.execute(
      `UPDATE briefs SET status = 'concluido' WHERE id = ? AND status = 'em_producao'`,
      [briefId],
    )
  }

  async buscarAssetPorHash(hash: string): Promise<AssetArte | null> {
    const [linhas] = await this.executor.execute(
      `SELECT id, url, hash FROM assets WHERE hash = ?`,
      [hash],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return { id: Number(bruto.id), url: comoTexto(bruto.url) ?? "", hash: comoTexto(bruto.hash) }
  }

  async inserirAsset(input: NovoAssetArte): Promise<AssetArte | null> {
    try {
      const [res] = await this.executor.execute(
        `INSERT INTO assets (tipo, url, hash, origem, job_id, peca_origem_id, tema, campanha_id, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.tipo,
          input.url,
          input.hash,
          input.origem,
          input.jobId,
          input.pecaOrigemId,
          input.tema,
          input.campanhaId,
          JSON.stringify(input.tags),
        ],
      )
      const id = Number((res as { insertId?: number }).insertId)
      return { id, url: input.url, hash: input.hash }
    } catch (erro) {
      // Unique `assets_hash_unico`: corrida de hash → dedup, não erro.
      const codigo = (erro as { code?: string } | null)?.code
      if (codigo === "ER_DUP_ENTRY" || codigo === "1062") {
        return this.buscarAssetPorHash(input.hash)
      }
      throw erro
    }
  }

  async definirUrlAsset(id: number, url: string): Promise<void> {
    await this.executor.execute(`UPDATE assets SET url = ? WHERE id = ?`, [url, id])
  }

  async obterAssetPorId(id: number): Promise<AssetArte | null> {
    const [linhas] = await this.executor.execute(
      `SELECT id, url, hash FROM assets WHERE id = ?`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      url: comoTexto(bruto.url) ?? "",
      hash: comoTexto(bruto.hash),
    }
  }

  async anexarEventoPipeline(jobId: number, evento: EventoPipelineArte): Promise<void> {
    const [atual] = await this.executor.execute(`SELECT logs FROM jobs WHERE id = ?`, [jobId])
    const linha = (atual as { logs?: unknown }[])[0]
    const logs = comoObjeto(linha?.logs) ?? {}
    const lista = Array.isArray(logs.pipeline_eventos) ? (logs.pipeline_eventos as unknown[]) : []
    lista.push(evento)
    while (lista.length > 50) lista.shift()
    logs.pipeline_eventos = lista
    await this.executor.execute(`UPDATE jobs SET logs = ? WHERE id = ?`, [JSON.stringify(logs), jobId])
  }
}

// ============================================================================
// Memória (specs)
// ============================================================================

interface SeedMemoria {
  briefs?: BriefArte[]
  canais?: CanalArte[]
  campanhas?: CampanhaArte[]
  configuracoes?: Record<string, Record<string, unknown>>
  /** `agentes_config` mínima: id → modelo_default_id (precedência t8). */
  agentesConfig?: Array<{ id: number; modeloDefaultId: number | null }>
}

export class RepositorioPipelineArteMemoria implements RepositorioPipelineArte {
  readonly briefs = new Map<number, BriefArte>()
  readonly canais = new Map<number, CanalArte>()
  readonly campanhas = new Map<number, CampanhaArte>()
  readonly configuracoes = new Map<string, Record<string, unknown>>()
  readonly agentesConfig = new Map<number, number | null>()
  readonly pecas = new Map<number, PecaArte>()
  readonly assets = new Map<number, AssetArte>()
  /** INSERTs de asset completos (asserts de origem/jobId/peca_origem_id). */
  readonly entradasAsset = new Map<number, NovoAssetArte>()
  /** Rastro por job do que o pipeline escreveu (asserts de "falho com logs"). */
  readonly eventosPipeline = new Map<number, EventoPipelineArte[]>()
  private proximoIdPeca = 1
  private proximoIdAsset = 1

  constructor(seed: SeedMemoria = {}) {
    for (const b of seed.briefs ?? []) this.briefs.set(b.id, { ...b })
    for (const c of seed.canais ?? []) this.canais.set(c.id, { ...c })
    for (const p of seed.campanhas ?? []) this.campanhas.set(p.id, { ...p })
    for (const [chave, valor] of Object.entries(seed.configuracoes ?? {})) {
      this.configuracoes.set(chave, valor)
    }
    for (const a of seed.agentesConfig ?? []) {
      this.agentesConfig.set(a.id, a.modeloDefaultId)
    }
  }

  semearBrief(brief: BriefArte): void {
    this.briefs.set(brief.id, { ...brief })
  }

  async obterBrief(id: number): Promise<BriefArte | null> {
    return this.briefs.get(id) ?? null
  }

  async obterCanal(id: number | null): Promise<CanalArte | null> {
    if (id == null) return null
    return this.canais.get(id) ?? null
  }

  async obterCampanha(id: number | null): Promise<CampanhaArte | null> {
    if (id == null) return null
    return this.campanhas.get(id) ?? null
  }

  async obterConfiguracao(chave: string): Promise<Record<string, unknown> | null> {
    return this.configuracoes.get(chave) ?? null
  }

  async obterModeloDefaultDoAgente(agenteId: number): Promise<number | null> {
    return this.agentesConfig.get(agenteId) ?? null
  }

  async criarPeca(input: NovaPecaArte): Promise<number> {
    const id = this.proximoIdPeca++
    this.pecas.set(id, {
      id,
      briefId: input.briefId,
      rev: input.rev,
      formato: input.formato,
      status: input.status,
      canalId: input.canalId,
      artefinalUrl: null,
      thumbnailUrl: null,
      duracaoSegundos: null,
      metadados: { ...input.metadados },
      pecaOrigemId: input.pecaOrigemId ?? null,
    })
    return id
  }

  async obterPeca(id: number): Promise<PecaArte | null> {
    return this.pecas.get(id) ?? null
  }

  async listarPecasPorBrief(briefId: number): Promise<PecaArte[]> {
    return [...this.pecas.values()].filter((p) => p.briefId === briefId).sort((a, b) => a.id - b.id)
  }

  async transicionarPeca(id: number, t: TransicaoPecaArte): Promise<boolean> {
    const peca = this.pecas.get(id)
    if (!peca || !t.de.includes(peca.status)) return false
    peca.status = t.para
    if (t.artefinalUrl !== undefined) peca.artefinalUrl = t.artefinalUrl
    if (t.thumbnailUrl !== undefined) peca.thumbnailUrl = t.thumbnailUrl
    if (t.duracaoSegundos !== undefined) peca.duracaoSegundos = t.duracaoSegundos
    if (t.metadadosPatch !== undefined) {
      // Mesmo semantic do SQL (JSON_MERGE_PATCH): patch profundo, Irmãos
      // de jobs concorrentes sobrevivem.
      peca.metadados = mesclarRfc7386(peca.metadados ?? {}, t.metadadosPatch)
    }
    return true
  }

  async marcarBriefEmProducao(briefId: number): Promise<void> {
    const brief = this.briefs.get(briefId)
    if (brief && brief.status === "aprovado_geracao") brief.status = "em_producao"
  }

  async marcarBriefConcluido(briefId: number): Promise<void> {
    const brief = this.briefs.get(briefId)
    if (brief && brief.status === "em_producao") brief.status = "concluido"
  }

  async buscarAssetPorHash(hash: string): Promise<AssetArte | null> {
    for (const asset of this.assets.values()) {
      if (asset.hash === hash) return asset
    }
    return null
  }

  async inserirAsset(input: NovoAssetArte): Promise<AssetArte | null> {
    const existente = await this.buscarAssetPorHash(input.hash)
    if (existente) return existente
    const id = this.proximoIdAsset++
    const asset: AssetArte = { id, url: input.url, hash: input.hash }
    this.assets.set(id, asset)
    this.entradasAsset.set(id, { ...input })
    return asset
  }

  async definirUrlAsset(id: number, url: string): Promise<void> {
    const asset = this.assets.get(id)
    if (asset) asset.url = url
  }

  async obterAssetPorId(id: number): Promise<AssetArte | null> {
    return this.assets.get(id) ?? null
  }

  async anexarEventoPipeline(jobId: number, evento: EventoPipelineArte): Promise<void> {
    const lista = this.eventosPipeline.get(jobId) ?? []
    lista.push(evento)
    this.eventosPipeline.set(jobId, lista)
  }
}

// ============================================================================
// Resolvedores (produção por projeto / spec em memória)
// ============================================================================

export interface ResolvedorDeRepositorioArte {
  paraProjeto(projetoId: number): Promise<RepositorioPipelineArte>
}

export class ResolvedorRepositorioArteProjectDb implements ResolvedorDeRepositorioArte {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioPipelineArte> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para pipeline de arte: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioPipelineArteMySql(executorDoDb(db))
  }
}

export function criarResolvedorArtePadrao(factory: ProjectDbFactory): ResolvedorDeRepositorioArte {
  return new ResolvedorRepositorioArteProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

export class ResolvedorArteMemoria implements ResolvedorDeRepositorioArte {
  private readonly porProjeto = new Map<number, RepositorioPipelineArteMemoria>()

  constructor(private readonly compartilhado?: RepositorioPipelineArteMemoria) {}

  async paraProjeto(projetoId: number): Promise<RepositorioPipelineArte> {
    if (this.compartilhado) return this.compartilhado
    const existente = this.porProjeto.get(projetoId)
    if (existente) return existente
    const criado = new RepositorioPipelineArteMemoria()
    this.porProjeto.set(projetoId, criado)
    return criado
  }
}
