/**
 * Superfície de REUSO da biblioteca de assets (macro #11, "Biblioteca de
 * assets", subtarefa 4 — REQ-F-034).
 *
 * Três operações sobre entidades EXISTENTES de
 * `projects/marketingglobal/schema.ts` — nenhuma tabela nova:
 *
 *  1. REFERENCIAR — o asset vira contexto reutilizável para um brief:
 *     `{url, tipo, tema, tags, promptFinal do job de origem}` na resposta e,
 *     com `briefId`, anexa `{assetId, em}` a `briefs.modelo_overrides` →
 *     chave `referencias[]` (merge preservando as demais chaves do JSON;
 *     brief em QUALQUER status; nenhum job criado, nenhuma geração
 *     disparada — disparo é do orquestrador, UC-10).
 *
 *  2. REMIXAR — cria asset DERIVADO com `asset_origem_id` = asset de origem
 *     (REQ-F-034 "remix com origem"). `url` obrigatória (o artefato do remix);
 *     `tema`/`tags`/`campanhaId` editáveis (ausentes herdam da origem);
 *     `pecaOrigemId` do corpo ou herdada da origem; `jobId` sempre NULL
 *     (nenhum job é criado — geração é t3/fora de escopo); `hash` NULL
 *     (dedup é da criação, subtarefa 3). Remix de asset de peça PUBLICADA é
 *     permitido: cria derivado, não toca o original (a blindagem de
 *     exclusão protege a origem, não impede reuso).
 *
 *  3. CADEIA — caminhada por `asset_origem_id` (origem→...→asset) com guarda
 *     de ciclo (visitados) e teto de 50 saltos: dado corrompido nunca trava
 *     a request, e o stop é sinalizado na resposta (`ciclo`/`truncada`).
 *
 * Composição (não duplicação): `ReusoAssetsMySql` REUSA `EscritaAssetsMySql`
 * (subtarefa 3) para SELECT de asset, INSERT (mesma SQL única
 * `SQL_INSERIR_ASSET`) e audit (`inserirAuditLog` — REQ-D-014) — o INSERT de
 * assets continua com uma única fonte no módulo. As três consultas NOVAS
 * (prompt do job, leitura/merge do brief) são SQL como funções puras
 * exportadas, pináveis em spec sem MySQL — mesmo padrão de
 * `assets.repositorio.ts`/`assets.escrita.ts`.
 */
import type { ExecutorSql } from "../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../crud/project-db.factory"
import type { EventoAuditoriaLog } from "../../common/logs/audit-sql"
import {
  EscritaAssetsMemoria,
  EscritaAssetsMySql,
  type NovoAssetEscrita,
  type PecaEscritaMemoria,
  type ResultadoInsercaoAssets,
} from "./assets.escrita"
import {
  executorDoDbParaAssets,
  type AssetMemoria,
  type BriefMemoria,
  type JobMemoria,
  type LinhaAsset,
} from "./assets.repositorio"

// ============================================================================
// Tokens DI + nomes de auditoria
// ============================================================================

/** Resolvedor da superfície de reuso por projeto (mesma técnica vizinha). */
export const ASSETS_REUSO_RESOLVEDOR = Symbol("ASSETS_REUSO_RESOLVEDOR")

export const ACAO_ASSET_REFERENCIADO = "asset_referenciado"
export const ACAO_ASSET_REMIXADO = "asset_remixado"

/** Teto da caminhada de cadeia (critério: "teto 50 saltos"). */
export const CADEIA_TETO_SALTOS = 50

// ============================================================================
// Portas de dados (reuso)
// ============================================================================

/** Linha mínima de `briefs` para o merge de `modelo_overrides`. */
export interface BriefReuso {
  id: number
  /** Conteúdo bruto da coluna JSON (objeto, null ou degenerado). */
  modeloOverrides: unknown
}

/** Porta de reuso — MySQL real e memória de teste atrás do MESMO contrato. */
export interface ReusoAssets {
  obterAsset(id: number): Promise<LinhaAsset | null>
  /** `jobs.prompt_final` do job de origem; null sem job/sem prompt. */
  promptFinalDoJob(jobId: number): Promise<string | null>
  obterBrief(briefId: number): Promise<BriefReuso | null>
  /** UPDATE parametrizado de `modelo_overrides`; false = brief sumiu. */
  atualizarModeloOverridesBrief(
    briefId: number,
    overrides: Record<string, unknown>,
  ): Promise<boolean>
  /** INSERT do derivado — MESMA SQL da criação (subtarefa 3). */
  inserirAsset(novo: NovoAssetEscrita): Promise<ResultadoInsercaoAssets>
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

export interface ResolvedorDeReusoAssets {
  paraProjeto(projetoId: number): Promise<ReusoAssets>
}

// ============================================================================
// MySQL — SQL como funções puras (pinnable), executor injetado
// ============================================================================

export const SQL_PROMPT_FINAL_DO_JOB =
  "SELECT prompt_final FROM jobs WHERE id = ? LIMIT 1"

export const SQL_BRIEF_POR_ID =
  "SELECT id, modelo_overrides FROM briefs WHERE id = ? LIMIT 1"

export const SQL_ATUALIZAR_MODELO_OVERRIDES_BRIEF =
  "UPDATE briefs SET modelo_overrides = ? WHERE id = ?"

/** Coluna JSON do brief: serialização centralizada aqui. */
export function overridesParaSql(overrides: Record<string, unknown>): string {
  return JSON.stringify(overrides)
}

/**
 * Coluna JSON crua → valor JS. O mysql2 já parseia JSON; string residual
 * (dado antigo/corrompido) é parseada com tolerância — se ilegível, a
 * string segue e o merge decide (não-objeto → 409, nunca sobrescreve às
 * cegas).
 */
export function comoValorJsonBrief(v: unknown): unknown {
  if (typeof v !== "string") return v ?? null
  const t = v.trim()
  if (!t) return null
  try {
    return JSON.parse(t)
  } catch {
    return v
  }
}

export class ReusoAssetsMySql implements ReusoAssets {
  private readonly escrita: EscritaAssetsMySql

  constructor(private readonly executor: ExecutorSql) {
    // Composição: obterAsset/inserirAsset/registrarAudit usam o MESMO SQL
    // da superfície de escrita (asset por id, INSERT único, audit canônico).
    this.escrita = new EscritaAssetsMySql(executor)
  }

  obterAsset(id: number): Promise<LinhaAsset | null> {
    return this.escrita.obterPorId(id)
  }

  async promptFinalDoJob(jobId: number): Promise<string | null> {
    const [linhas] = await this.executor.execute(SQL_PROMPT_FINAL_DO_JOB, [
      jobId,
    ])
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const prompt = bruto.prompt_final
    return typeof prompt === "string" && prompt.length > 0 ? prompt : null
  }

  async obterBrief(briefId: number): Promise<BriefReuso | null> {
    const [linhas] = await this.executor.execute(SQL_BRIEF_POR_ID, [briefId])
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    return {
      id: Number(bruto.id),
      modeloOverrides: comoValorJsonBrief(bruto.modelo_overrides),
    }
  }

  async atualizarModeloOverridesBrief(
    briefId: number,
    overrides: Record<string, unknown>,
  ): Promise<boolean> {
    const [resultado] = await this.executor.execute(
      SQL_ATUALIZAR_MODELO_OVERRIDES_BRIEF,
      [overridesParaSql(overrides), briefId],
    )
    const info = resultado as { affectedRows?: number } | undefined
    // O merge SEMPRE anexa uma referência nova (timestamp em ms), então
    // affectedRows = 0 aqui só acontece com brief removido em corrida.
    return Number(info?.affectedRows ?? 0) > 0
  }

  inserirAsset(novo: NovoAssetEscrita): Promise<ResultadoInsercaoAssets> {
    return this.escrita.inserir(novo)
  }

  registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    return this.escrita.registrarAudit(evento)
  }
}

/** Resolvedor padrão: banco do projeto via PROJECT_DB_FACTORY (@Global). */
export class ResolvedorReusoProjectDb implements ResolvedorDeReusoAssets {
  constructor(
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
  ) {}

  async paraProjeto(projetoId: number): Promise<ReusoAssets> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error("projetoId inválido para o reuso de assets")
    }
    const db = await this.factory.obter({ id: projetoId })
    return new ReusoAssetsMySql(executorDoDbParaAssets(db))
  }
}

export function criarResolvedorReusoAssetsPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeReusoAssets {
  return new ResolvedorReusoProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

// ============================================================================
// Memória — mesmo contrato, para specs HTTP sem MySQL
// ============================================================================

/** Mínimo de `jobs` para o contexto de reuso (prompt do job de origem). */
export interface JobReusoMemoria extends JobMemoria {
  promptFinal?: string | null
}

/**
 * Mínimo de `briefs` para o merge. `status` existe só para o seed pinar
 * "brief em qualquer status" — a superfície de reuso NUNCA o lê (não há
 * guarda de status no merge, por especificação).
 */
export interface BriefReusoMemoria extends BriefMemoria {
  modeloOverrides?: unknown
  status?: string | null
}

export interface SeedReusoAssets {
  assets: AssetMemoria[]
  jobs: JobReusoMemoria[]
  briefs: BriefReusoMemoria[]
  /** Somente contagem/inspeção em teste: reuso jamais escreve em pecas. */
  pecas?: PecaEscritaMemoria[]
}

/**
 * Superfície de reuso em memória. Delega asset-read/asset-insert/audit a um
 * `EscritaAssetsMemoria` interno (mesma semântica de tick de microtask e do
 * unique de hash da subtarefa 3) e mantém o estado de `briefs`/`jobs`/`pecas`
 * que a superfície de escrita não carrega.
 */
export class ReusoAssetsMemoria implements ReusoAssets {
  private readonly escritaInterna: EscritaAssetsMemoria
  readonly jobs: JobReusoMemoria[]
  readonly pecas: PecaEscritaMemoria[]
  /** Snapshot inspecionável (contagem em teste); a fonte do merge é o map. */
  readonly briefs: BriefReusoMemoria[]

  private readonly overridesPorBrief = new Map<number, unknown>()
  private readonly brevesIds: Set<number>

  constructor(seed: SeedReusoAssets) {
    this.jobs = seed.jobs.map((j) => ({ ...j }))
    this.pecas = (seed.pecas ?? []).map((p) => ({ ...p }))
    this.briefs = seed.briefs.map((b) => ({ ...b }))
    this.brevesIds = new Set(this.briefs.map((b) => b.id))
    for (const b of this.briefs) {
      this.overridesPorBrief.set(b.id, b.modeloOverrides ?? null)
    }
    this.escritaInterna = new EscritaAssetsMemoria({
      assets: seed.assets.map((a) => ({ ...a, tags: a.tags ? [...a.tags] : null })),
      jobs: this.jobs.map((j) => ({ id: j.id, briefId: j.briefId ?? null })),
      briefs: this.briefs.map((b) => ({ id: b.id, agenteId: b.agenteId ?? null })),
      pecas: this.pecas,
    })
  }

  /** Inspeção direta em teste: linhas de assets após remix. */
  get assets(): AssetMemoria[] {
    return this.escritaInterna.assets
  }

  /** Trilha de auditoria produzida por esta instância (ordem de escrita). */
  get auditoria(): EventoAuditoriaLog[] {
    return this.escritaInterna.auditoria
  }

  /** Cede um microtask por método (mesma semântica do driver SQL). */
  private async tick(): Promise<void> {
    await Promise.resolve()
  }

  obterAsset(id: number): Promise<LinhaAsset | null> {
    return this.escritaInterna.obterPorId(id)
  }

  async promptFinalDoJob(jobId: number): Promise<string | null> {
    await this.tick()
    const job = this.jobs.find((j) => j.id === jobId)
    if (!job) return null
    const prompt = job.promptFinal
    return typeof prompt === "string" && prompt.length > 0 ? prompt : null
  }

  async obterBrief(briefId: number): Promise<BriefReuso | null> {
    await this.tick()
    if (!this.brevesIds.has(briefId)) return null
    return { id: briefId, modeloOverrides: this.overridesPorBrief.get(briefId) ?? null }
  }

  async atualizarModeloOverridesBrief(
    briefId: number,
    overrides: Record<string, unknown>,
  ): Promise<boolean> {
    await this.tick()
    if (!this.brevesIds.has(briefId)) return false
    this.overridesPorBrief.set(briefId, overrides)
    const espelho = this.briefs.find((b) => b.id === briefId)
    if (espelho) espelho.modeloOverrides = overrides
    return true
  }

  inserirAsset(novo: NovoAssetEscrita): Promise<ResultadoInsercaoAssets> {
    return this.escritaInterna.inserir(novo)
  }

  registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    return this.escritaInterna.registrarAudit(evento)
  }
}

/** Resolvedor de memória: instância por projeto (ou compartilhada). */
export class ResolvedorReusoMemoria implements ResolvedorDeReusoAssets {
  constructor(
    private readonly porProjeto: Map<number, ReusoAssets>,
    private readonly padrao?: ReusoAssets,
  ) {}

  async paraProjeto(projetoId: number): Promise<ReusoAssets> {
    const reuso = this.porProjeto.get(projetoId) ?? this.padrao
    if (!reuso) {
      throw new Error(`sem superfície de reuso para o projeto ${projetoId}`)
    }
    return reuso
  }
}
