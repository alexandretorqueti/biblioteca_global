/**
 * Superfície de ESCRITA da biblioteca de assets (macro #11, "Biblioteca de
 * assets", subtarefa 3 — REQ-F-035).
 *
 * Duas operações, ambas com verdade no backend:
 *
 *  1. CRIAÇÃO COM DEDUP POR HASH — `assets.hash` tem unique ativo no schema
 *     (`assets_hash_unico`, migration 0001; pinned por
 *     `crud/__tests__/marketingglobal-escopo.spec.ts`). Antes do INSERT o
 *     service busca por hash; em colisão NÃO se cria registro — devolve-se o
 *     asset existente (HTTP 200, `deduplicado: true`). Corrida (dois INSERTs
 *     simultâneos do mesmo hash) é capturada por `ER_DUP_ENTRY` e rebuscada
 *     — mesmo comportamento do pipeline de arte (`arte.repositorio.ts`).
 *     Hash ausente com conteúdo acessível via StorageDriver → SHA-256 do
 *     objeto é calculado (`LeitorDeConteudoAssets`); sem conteúdo acessível,
 *     registra-se com hash NULL (múltiplos NULLs permitidos pelo unique).
 *
 *  2. EXCLUSÃO SEGURA — bloqueada (409, motivo legível) quando o asset tem
 *     vínculo com PEÇA PUBLICADA por qualquer caminho:
 *       (a) `assets.peca_origem_id` → `pecas.id` (o asset é a origem de uma
 *           peça publicada);
 *       (b) `assets.job_id` → `jobs.brief_id` → `pecas.brief_id` (o asset foi
 *           produzido pelo job do brief que originou peça publicada).
 *     Por herança NÃO é requisito: `assetOrigemId` apontando para asset
 *     protegido — asset derivado é excluível; a blindagem é da ORIGEM.
 *     Aceita ou bloqueada, toda tentativa de exclusão grava `audit_log`
 *     (helper único `common/logs/audit-sql.ts` — REQ-D-014). Arquivo de
 *     storage NUNCA é apagado nesta superfície (o driver de storage não
 *     expõe delete — decisão de projeto, não acidente).
 *
 * `construir*`/`motivo*` são funções PURAS exportadas e `EscritaAssetsMySql`
 * recebe o `ExecutorSql` injetado: os specs pinam SQL e semântica sem MySQL
 * real, espelhando `assets.repositorio.ts` (subtarefa 2).
 */
import { createHash } from "node:crypto"

import { validarChave } from "@biblioteca-global/storage"
import type { ExecutorSql } from "../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../crud/project-db.factory"
import {
  executorDoDbParaAssets,
  projecaAsset,
  type AssetMemoria,
  type BriefMemoria,
  type JobMemoria,
  type LinhaAsset,
} from "./assets.repositorio"
import {
  inserirAuditLog,
  type EventoAuditoriaLog,
} from "../../common/logs/audit-sql"

// ============================================================================
// Tokens DI + nomes de auditoria
// ============================================================================

/** Resolvedor de escrita por projeto (mesma técnica do resolvedor de leitura). */
export const ASSETS_ESCRITA_RESOLVEDOR = Symbol("ASSETS_ESCRITA_RESOLVEDOR")

/** Leitor de conteúdo de asset p/ calcular hash quando o body não traz um. */
export const ASSETS_LEITOR_CONTEUDO = Symbol("ASSETS_LEITOR_CONTEUDO")

export const ENTIDADE_ASSETS = "assets"
export const ACAO_ASSET_EXCLUIDO = "asset_excluido"
export const ACAO_ASSET_EXCLUSAO_BLOQUEADA = "asset_exclusao_bloqueada"

// ============================================================================
// Contrato de entrada (validado) + portas
// ============================================================================

/** Campos aceitos no body de criação — whitelist fechada (400 fora dela). */
export const CAMPOS_DE_CRIACAO_ASSETS = [
  "tipo",
  "url",
  "hash",
  "tags",
  "origem",
  "jobId",
  "pecaOrigemId",
  "tema",
  "campanhaId",
  "assetOrigemId",
] as const

/** Body já validado → INSERT (chaves = colunas reais de `assets`). */
export interface NovoAssetEscrita {
  tipo: string | null
  url: string
  hash: string | null
  tags: string[] | null
  origem: string | null
  jobId: number | null
  pecaOrigemId: number | null
  tema: string | null
  campanhaId: number | null
  assetOrigemId: number | null
}

export interface ResultadoInsercaoAssets {
  duplicado: boolean
  /** Linha final (inserida ou pré-existente); null só na colisão rara de corrida com DELETE no meio. */
  linha: LinhaAsset | null
}

export interface BloqueioExclusaoAssets {
  /** Mensagem legível para o 409. */
  motivo: string
  pecaId: number
  briefId: number | null
  caminho: "peca_origem" | "job_brief"
}

/** Porta de escrita — MySQL real e memória de teste atrás do MESMO contrato. */
export interface EscritaAssets {
  obterPorId(id: number): Promise<LinhaAsset | null>
  buscarPorHash(hash: string): Promise<LinhaAsset | null>
  /** INSERT com captura de `ER_DUP_ENTRY` (corrida) → `duplicado: true`. */
  inserir(novo: NovoAssetEscrita): Promise<ResultadoInsercaoAssets>
  motivoBloqueioExclusao(assetId: number): Promise<BloqueioExclusaoAssets | null>
  /** Remove a LINHA. Arquivo de storage nunca é tocado aqui. */
  excluir(assetId: number): Promise<boolean>
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

export interface ResolvedorDeEscritaAssets {
  paraProjeto(projetoId: number): Promise<EscritaAssets>
}

/**
 * Hash de conteúdo a partir da `url` do body (chave ou URL do objeto).
 * `null` = chave não reconhecível OU conteúdo inacessível → o registro
 * segue sem hash (nunca falha a criação por storage indisponível).
 */
export interface LeitorDeConteudoAssets {
  sha256DaUrl(url: string): Promise<string | null>
}

// ============================================================================
// Extração de chave de storage a partir da `url` (função pura)
// ============================================================================

/**
 * Reconhece as três formas que o storage devolve
 * (`storage.service.ts`/`storage.controller.ts`):
 *  1. a própria chave (`asset/{id}/{arq}` / `peca/{id}/rev/{n}/{arq}`);
 *  2. URL com query `chave=` (proxy interno `/api/storage/objeto?chave=…`);
 *  3. URL http(s) com a chave no caminho após o prefixo de bucket
 *     (presigned/MinIO: `http://host/bucket/asset/5/x.png?X-Amz-…`).
 * `pendente://…` e qualquer outra forma → null (sem hash calculável).
 * O resultado passa por `validarChave` — traversal jamais alcança o driver.
 */
export function chaveDeUrl(url: string): string | null {
  if (typeof url !== "string" || url.trim().length === 0) return null
  const bruto = url.trim()

  // 2) query param chave= tem prioridade (é a forma canônica do proxy).
  const mQuery = /[?&]chave=([^&#]+)/.exec(bruto)
  if (mQuery) {
    let decodificado: string
    try {
      decodificado = decodeURIComponent(mQuery[1] ?? "")
    } catch {
      return null
    }
    return tentarValidarChave(decodificado)
  }

  // 1)/3) chave no início da string ou no caminho de uma URL http(s).
  const semEsquema = bruto.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "")
  const semQuery = semEsquema.split("?")[0] ?? ""
  const mCaminho = /(?:^|\/)((?:asset|peca)\/[^?#]+)/.exec(semQuery)
  if (mCaminho) {
    let decodificado: string
    try {
      decodificado = decodeURIComponent(mCaminho[1] ?? "")
    } catch {
      return null
    }
    return tentarValidarChave(decodificado)
  }
  return null
}

function tentarValidarChave(candidata: string): string | null {
  try {
    return validarChave(candidata)
  } catch {
    return null
  }
}

// ============================================================================
// Motivos de bloqueio (funções puras — mensagens pinadas em spec)
// ============================================================================

export function motivoBloqueioPorPecaOrigem(pecaId: number): string {
  return (
    `Asset é origem de peça publicada (peca_origem_id=${pecaId}): ` +
    "exclusão bloqueada"
  )
}

export function motivoBloqueioPorJobBriefPublicado(
  pecaId: number,
  briefId: number,
): string {
  return (
    `Asset vinculado a peça publicada via job→brief ` +
    `(brief_id=${briefId}, peca_id=${pecaId}): exclusão bloqueada`
  )
}

// ============================================================================
// MySQL — SQL como funções puras (pinnable), executor injetado
// ============================================================================

/** Projeção consistente com a leitura da biblioteca (subtarefa 2). */
const SELECT_ASSETS =
  "SELECT a.id, a.tipo, a.url, a.hash, a.tags, a.origem, a.job_id, a.peca_origem_id," +
  " a.tema, a.campanha_id, a.asset_origem_id, a.criado_em, br.agente_id AS agente_id" +
  " FROM assets a" +
  " LEFT JOIN jobs j ON j.id = a.job_id" +
  " LEFT JOIN briefs br ON br.id = j.brief_id"

export const SQL_ASSET_POR_HASH = `${SELECT_ASSETS} WHERE a.hash = ? LIMIT 1`
export const SQL_ASSET_POR_ID = `${SELECT_ASSETS} WHERE a.id = ? LIMIT 1`

export const SQL_INSERIR_ASSET =
  "INSERT INTO assets (tipo, url, hash, tags, origem, job_id, peca_origem_id, tema, campanha_id, asset_origem_id)" +
  " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"

export const SQL_EXCLUIR_ASSET = "DELETE FROM assets WHERE id = ?"

/** Caminho (a): o asset É a origem de uma peça publicada. */
export const SQL_BLOQUEIO_POR_PECA_ORIGEM =
  "SELECT p.id AS peca_id, p.brief_id AS brief_id FROM assets a" +
  " JOIN pecas p ON p.id = a.peca_origem_id" +
  " WHERE a.id = ? AND p.status = 'publicada' LIMIT 1"

/** Caminho (b): asset do job cujo brief originou peça publicada. */
export const SQL_BLOQUEIO_POR_JOB_BRIEF =
  "SELECT p.id AS peca_id, j.brief_id AS brief_id FROM assets a" +
  " JOIN jobs j ON j.id = a.job_id" +
  " JOIN pecas p ON p.brief_id = j.brief_id" +
  " WHERE a.id = ? AND p.status = 'publicada' ORDER BY p.id LIMIT 1"

/** Coluna `tags` é JSON no schema — serialização centralizada aqui. */
export function tagsParaSql(tags: string[] | null): string | null {
  return tags == null ? null : JSON.stringify(tags)
}

/** INSERT vira `NovoAssetEscrita` na ordem exata de `SQL_INSERIR_ASSET`. */
export function paramsDoInsertAsset(novo: NovoAssetEscrita): unknown[] {
  return [
    novo.tipo,
    novo.url,
    novo.hash,
    tagsParaSql(novo.tags),
    novo.origem,
    novo.jobId,
    novo.pecaOrigemId,
    novo.tema,
    novo.campanhaId,
    novo.assetOrigemId,
  ]
}

function ehErroDuplicadoAssets(erro: unknown): boolean {
  const code = (erro as { code?: string | number } | null)?.code
  return code === "ER_DUP_ENTRY" || code === 1062 || code === "1062"
}

export class EscritaAssetsMySql implements EscritaAssets {
  constructor(private readonly executor: ExecutorSql) {}

  async obterPorId(id: number): Promise<LinhaAsset | null> {
    const [linhas] = await this.executor.execute(SQL_ASSET_POR_ID, [id])
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaAsset(bruto) : null
  }

  async buscarPorHash(hash: string): Promise<LinhaAsset | null> {
    const [linhas] = await this.executor.execute(SQL_ASSET_POR_HASH, [hash])
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaAsset(bruto) : null
  }

  async inserir(novo: NovoAssetEscrita): Promise<ResultadoInsercaoAssets> {
    try {
      const [resultado] = await this.executor.execute(
        SQL_INSERIR_ASSET,
        paramsDoInsertAsset(novo),
      )
      const insertId = Number(
        (resultado as { insertId?: number } | undefined)?.insertId ?? 0,
      )
      const linha = insertId > 0 ? await this.obterPorId(insertId) : null
      return { duplicado: false, linha }
    } catch (erro) {
      // Corrida: outro INSERT gravou o mesmo hash entre a busca e o INSERT.
      // Rebusca e devolve o registro existente — mesmo comportamento do
      // pipeline de arte (arte.repositorio.ts / ER_DUP_ENTRY).
      if (novo.hash !== null && ehErroDuplicadoAssets(erro)) {
        const existente = await this.buscarPorHash(novo.hash)
        return { duplicado: true, linha: existente }
      }
      throw erro
    }
  }

  async motivoBloqueioExclusao(
    assetId: number,
  ): Promise<BloqueioExclusaoAssets | null> {
    const [origem] = await this.executor.execute(
      SQL_BLOQUEIO_POR_PECA_ORIGEM,
      [assetId],
    )
    const linhaOrigem = (origem as Record<string, unknown>[])[0]
    if (linhaOrigem) {
      const pecaId = Number(linhaOrigem.peca_id)
      const briefId =
        linhaOrigem.brief_id == null ? null : Number(linhaOrigem.brief_id)
      return {
        motivo: motivoBloqueioPorPecaOrigem(pecaId),
        pecaId,
        briefId,
        caminho: "peca_origem",
      }
    }
    const [jobBrief] = await this.executor.execute(
      SQL_BLOQUEIO_POR_JOB_BRIEF,
      [assetId],
    )
    const linhaJob = (jobBrief as Record<string, unknown>[])[0]
    if (linhaJob) {
      const pecaId = Number(linhaJob.peca_id)
      const briefId = Number(linhaJob.brief_id)
      return {
        motivo: motivoBloqueioPorJobBriefPublicado(pecaId, briefId),
        pecaId,
        briefId,
        caminho: "job_brief",
      }
    }
    return null
  }

  async excluir(assetId: number): Promise<boolean> {
    const [resultado] = await this.executor.execute(SQL_EXCLUIR_ASSET, [
      assetId,
    ])
    const info = resultado as { affectedRows?: number } | undefined
    return Number(info?.affectedRows ?? 0) > 0
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await inserirAuditLog(this.executor, evento)
  }
}

/** Resolvedor padrão: banco do projeto via PROJECT_DB_FACTORY (@Global). */
export class ResolvedorEscritaProjectDb implements ResolvedorDeEscritaAssets {
  constructor(
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
  ) {}

  async paraProjeto(projetoId: number): Promise<EscritaAssets> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error("projetoId inválido para a escrita de assets")
    }
    const db = await this.factory.obter({ id: projetoId })
    return new EscritaAssetsMySql(executorDoDbParaAssets(db))
  }
}

export function criarResolvedorEscritaAssetsPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeEscritaAssets {
  return new ResolvedorEscritaProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

// ============================================================================
// Leitor de conteúdo (storage → sha256)
// ============================================================================

/** Superfície mínima do StorageService usada aqui (duck-typed de propósito). */
export interface FornecedorDeObjetoAssets {
  baixar(chave: string): Promise<{ stream: AsyncIterable<Uint8Array> }>
}

/**
 * Calcula SHA-256 do objeto apontado pela url. Falha em qualquer etapa
 * (chave irreconhecível, objeto ausente, storage fora do ar) → `null`: a
 * criação segue sem hash, nunca se bloqueia um upload por storage
 * indisponível (dedup é otimização, não validação).
 */
export class LeitorConteudoStorage implements LeitorDeConteudoAssets {
  constructor(private readonly obterFornecedor: () => FornecedorDeObjetoAssets) {}

  async sha256DaUrl(url: string): Promise<string | null> {
    const chave = chaveDeUrl(url)
    if (chave === null) return null
    try {
      const { stream } = await this.obterFornecedor().baixar(chave)
      const hash = createHash("sha256")
      for await (const pedaco of stream) {
        hash.update(pedaco)
      }
      return hash.digest("hex")
    } catch {
      return null
    }
  }
}

export function criarLeitorConteudoStorage(
  obterFornecedor: () => FornecedorDeObjetoAssets,
): LeitorDeConteudoAssets {
  return new LeitorConteudoStorage(obterFornecedor)
}

// ============================================================================
// Memória — mesmo contrato, para specs HTTP sem MySQL
// ============================================================================

/** Mínimo de `pecas` para o bloqueio de exclusão. */
export interface PecaEscritaMemoria {
  id: number
  briefId: number | null
  status: string
}

export interface SeedEscritaAssets {
  assets: AssetMemoria[]
  jobs?: JobMemoria[]
  briefs?: BriefMemoria[]
  pecas?: PecaEscritaMemoria[]
}

/**
 * Escritor em memória com SEMÂNTICA DE CORRIDA preservada: cada método
 * cede um microtask ANTES de tocar o estado (como um round-trip de rede
 * faria), e a checagem de unique acontece dentro do mesmo tick do push —
 * dois `inserir` concorrentes do mesmo hash resultam em UM registro,
 * exatamente como `assets_hash_unico` no MySQL.
 */
export class EscritaAssetsMemoria implements EscritaAssets {
  /** Inspeção direta em teste: quantidade de linhas e conteúdo após corrida/dedup. */
  readonly assets: AssetMemoria[]
  readonly jobs: JobMemoria[]
  readonly briefs: BriefMemoria[]
  readonly pecas: PecaEscritaMemoria[]
  /** Trilha de auditoria produzida por esta instância (ordem de escrita). */
  readonly auditoria: EventoAuditoriaLog[] = []
  private proximoId: number

  constructor(seed: SeedEscritaAssets) {
    this.assets = seed.assets.map((a) => ({ ...a }))
    this.jobs = [...(seed.jobs ?? [])]
    this.briefs = [...(seed.briefs ?? [])]
    this.pecas = [...(seed.pecas ?? [])]
    this.proximoId =
      this.assets.reduce((max, a) => Math.max(max, a.id), 0) + 1
  }

  /** Cede o microtask (simula o await do driver SQL). */
  private async tick(): Promise<void> {
    await Promise.resolve()
  }

  async obterPorId(id: number): Promise<LinhaAsset | null> {
    await this.tick()
    const achado = this.assets.find((a) => a.id === id)
    return achado ? this.projetar(achado) : null
  }

  async buscarPorHash(hash: string): Promise<LinhaAsset | null> {
    await this.tick()
    if (!hash) return null
    const achado = this.assets.find((a) => a.hash != null && a.hash === hash)
    return achado ? this.projetar(achado) : null
  }

  async inserir(novo: NovoAssetEscrita): Promise<ResultadoInsercaoAssets> {
    await this.tick()
    // Checagem de unique NO MESMO tick do push — corrida do mesmo hash
    // resulta em um único registro (espelha assets_hash_unico).
    if (novo.hash !== null) {
      const existente = this.assets.find((a) => a.hash === novo.hash)
      if (existente) {
        return { duplicado: true, linha: this.projetar(existente) }
      }
    }
    const linha: AssetMemoria = {
      id: this.proximoId++,
      criadoEm: new Date().toISOString(),
      tipo: novo.tipo,
      url: novo.url,
      hash: novo.hash,
      tags: novo.tags == null ? null : [...novo.tags],
      origem: novo.origem,
      jobId: novo.jobId,
      pecaOrigemId: novo.pecaOrigemId,
      tema: novo.tema,
      campanhaId: novo.campanhaId,
      assetOrigemId: novo.assetOrigemId,
    }
    this.assets.push(linha)
    return { duplicado: false, linha: this.projetar(linha) }
  }

  async motivoBloqueioExclusao(
    assetId: number,
  ): Promise<BloqueioExclusaoAssets | null> {
    await this.tick()
    const asset = this.assets.find((a) => a.id === assetId)
    if (!asset) return null
    if (asset.pecaOrigemId != null) {
      const peca = this.pecas.find(
        (p) => p.id === asset.pecaOrigemId && p.status === "publicada",
      )
      if (peca) {
        return {
          motivo: motivoBloqueioPorPecaOrigem(peca.id),
          pecaId: peca.id,
          briefId: peca.briefId,
          caminho: "peca_origem",
        }
      }
    }
    if (asset.jobId != null) {
      const job = this.jobs.find((j) => j.id === asset.jobId)
      if (job && job.briefId != null) {
        const peca = this.pecas.find(
          (p) => p.briefId === job.briefId && p.status === "publicada",
        )
        if (peca) {
          return {
            motivo: motivoBloqueioPorJobBriefPublicado(peca.id, job.briefId),
            pecaId: peca.id,
            briefId: job.briefId,
            caminho: "job_brief",
          }
        }
      }
    }
    return null
  }

  async excluir(assetId: number): Promise<boolean> {
    await this.tick()
    const indice = this.assets.findIndex((a) => a.id === assetId)
    if (indice < 0) return false
    this.assets.splice(indice, 1)
    return true
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await this.tick()
    this.auditoria.push({
      ...evento,
      payload: evento.payload ? { ...evento.payload } : undefined,
    })
  }

  private agenteDe(asset: AssetMemoria): number | null {
    if (asset.jobId == null) return null
    const job = this.jobs.find((j) => j.id === asset.jobId)
    if (!job || job.briefId == null) return null
    const brief = this.briefs.find((b) => b.id === job.briefId)
    return brief?.agenteId ?? null
  }

  private projetar(asset: AssetMemoria): LinhaAsset {
    return {
      id: asset.id,
      tipo: asset.tipo ?? null,
      url: asset.url,
      hash: asset.hash ?? null,
      tags: asset.tags ?? null,
      origem: asset.origem ?? null,
      jobId: asset.jobId ?? null,
      pecaOrigemId: asset.pecaOrigemId ?? null,
      tema: asset.tema ?? null,
      campanhaId: asset.campanhaId ?? null,
      assetOrigemId: asset.assetOrigemId ?? null,
      criadoEm:
        asset.criadoEm instanceof Date
          ? asset.criadoEm.toISOString()
          : (paraIso(asset.criadoEm) ?? String(asset.criadoEm)),
      agenteId: this.agenteDe(asset),
    }
  }
}

function paraIso(v: Date | string | null | undefined): string | null {
  if (v == null) return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

/** Resolvedor de memória: instância por projeto (ou compartilhada). */
export class ResolvedorEscritaMemoria implements ResolvedorDeEscritaAssets {
  constructor(
    private readonly porProjeto: Map<number, EscritaAssets>,
    private readonly padrao?: EscritaAssets,
  ) {}

  async paraProjeto(projetoId: number): Promise<EscritaAssets> {
    const escrita = this.porProjeto.get(projetoId) ?? this.padrao
    if (!escrita) {
      throw new Error(`sem superfície de escrita para o projeto ${projetoId}`)
    }
    return escrita
  }
}
