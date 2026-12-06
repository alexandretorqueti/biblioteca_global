/**
 * Repositório da facade de agente (macro #11, posição 12/14, subtarefa 2).
 *
 * Persistência das três leituras/escritas que a API de agentes faz no banco
 * do projeto `marketingglobal`:
 * - INSERT de brief SEMPRE `status = 'rascunho'` (a porta não recebe status
 *   outro — o forçamento do UC-10 é estrutural, não de convenção);
 * - SELECT de jobs em modo leitura (a coluna `logs` chega para o vínculo
 *   job→peça; a projeção pública do service a remove);
 * - UPDATE `gerando → pronto` do job com guarda otimista
 *   (`WHERE id = ? AND status = 'gerando'`) — corrida devolve false;
 * - SELECT do espelho da peça vinculada (status/rev/metadados) para o gate da
 *   máquina de estados — a ESCRITA da peça é exclusiva do FluxoService.
 *
 * Todo SQL é estático com placeholders `?` (mesmo padrão de apikeys/cofre);
 * `audit_log` só via helper canônico. Produção: pool do banco do projeto por
 * `PROJECT_DB_FACTORY`; spec: `RepositorioAgenteApiMemoria`, zero MySQL.
 */
import { executorDoDb, type ExecutorSql } from "../cofre/cofre-repositorio"
import { inserirAuditLog, type EventoAuditoriaLog } from "../../common/logs/audit-sql"
import {
  AGENTEAPI_REPOSITORIO_RESOLVEDOR, // eslint-token — reexportado para o module
  type EspelhoPecaAgente,
  type LinhaBriefCriada,
  type LinhaJobPublico,
  type NovaBriefAgente,
  type ResolvedorDeRepositorioAgenteApi,
  type RepositorioAgenteApi,
} from "./agenteapi-tipos"

export { AGENTEAPI_REPOSITORIO_RESOLVEDOR }

// ============================================================================
// SQL estático
// ============================================================================

const COLUNAS_BRIEF =
  "id, titulo, tema, objetivo, formato, campanha_id, canal_id, prazo, observacoes, status, criado_por"

const SQL_INSERIR_BRIEF = `INSERT INTO briefs
  (titulo, tema, objetivo, formato, campanha_id, canal_id, prazo, observacoes, modelo_overrides, status, criado_por)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

const SQL_BUSCAR_BRIEF_CRIADO = `SELECT ${COLUNAS_BRIEF} FROM briefs WHERE id = LAST_INSERT_ID() LIMIT 1`

const COLUNAS_JOB =
  "id, brief_id, tipo, provider, modelo, prompt, prompt_final, status, attempt, rev, custo_estimado_centavos, custo_real_centavos, tokens_usados, duracao_segundos, inicio, fim, logs"

const SQL_LISTAR_JOBS = `SELECT ${COLUNAS_JOB} FROM jobs ORDER BY id DESC LIMIT ?`
const SQL_LISTAR_JOBS_STATUS = `SELECT ${COLUNAS_JOB} FROM jobs WHERE status = ? ORDER BY id DESC LIMIT ?`
const SQL_LISTAR_JOBS_BRIEF = `SELECT ${COLUNAS_JOB} FROM jobs WHERE brief_id = ? ORDER BY id DESC LIMIT ?`
const SQL_LISTAR_JOBS_BRIEF_STATUS =
  `SELECT ${COLUNAS_JOB} FROM jobs WHERE brief_id = ? AND status = ? ORDER BY id DESC LIMIT ?`

const SQL_BUSCAR_JOB = `SELECT ${COLUNAS_JOB} FROM jobs WHERE id = ? LIMIT 1`

const SQL_BUSCAR_PECA_POR_ID = `SELECT id, brief_id, status, rev, metadados FROM pecas WHERE id = ? LIMIT 1`
const SQL_BUSCAR_PECA_POR_BRIEF_REV =
  `SELECT id, brief_id, status, rev, metadados FROM pecas WHERE brief_id = ? AND rev = ? ORDER BY id DESC LIMIT 1`
const SQL_BUSCAR_PECA_POR_BRIEF =
  `SELECT id, brief_id, status, rev, metadados FROM pecas WHERE brief_id = ? ORDER BY id DESC LIMIT 1`

// Vocabulário FIXO da porta: "pronto" é a única escrita de status que a
// facade faz (transição validada ANTES pela máquina — este UPDATE é só o
// efeito materializado do gate, com guarda de corrida).
const SQL_MARCAR_JOB_PRONTO = `UPDATE jobs
  SET status = 'pronto', fim = COALESCE(fim, NOW())
  WHERE id = ? AND status = 'gerando'`

// ============================================================================
// Leitura defensiva (mysql2 devolve JSON como string ou objeto)
// ============================================================================

function numero(v: unknown): number | null {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : null
}

function texto(v: unknown): string | null {
  if (v === null || v === undefined) return null
  return typeof v === "string" ? v : String(v)
}

function objeto(v: unknown): Record<string, unknown> | null {
  if (v instanceof Date) return null
  if (typeof v === "string") {
    try {
      const parseado = JSON.parse(v) as unknown
      return parseado && typeof parseado === "object" && !Array.isArray(parseado)
        ? (parseado as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function dataOuTexto(v: unknown): Date | string | null {
  if (v instanceof Date) return v
  return texto(v)
}

function projecaJob(bruto: Record<string, unknown>): LinhaJobPublico {
  return {
    id: numero(bruto.id) ?? 0,
    briefId: numero(bruto.brief_id),
    tipo: texto(bruto.tipo),
    provider: texto(bruto.provider),
    modelo: texto(bruto.modelo),
    prompt: texto(bruto.prompt),
    promptFinal: texto(bruto.prompt_final),
    status: texto(bruto.status),
    attempt: numero(bruto.attempt),
    rev: numero(bruto.rev),
    custoEstimadoCentavos: numero(bruto.custo_estimado_centavos),
    custoRealCentavos: numero(bruto.custo_real_centavos),
    tokensUsados: numero(bruto.tokens_usados),
    duracaoSegundos: numero(bruto.duracao_segundos),
    inicio: dataOuTexto(bruto.inicio),
    fim: dataOuTexto(bruto.fim),
    logs: objeto(bruto.logs),
  }
}

function projecaBrief(bruto: Record<string, unknown>): LinhaBriefCriada {
  return {
    id: numero(bruto.id) ?? 0,
    titulo: texto(bruto.titulo) ?? "",
    tema: texto(bruto.tema) ?? "",
    objetivo: texto(bruto.objetivo) ?? "",
    formato: texto(bruto.formato) ?? "",
    campanhaId: numero(bruto.campanha_id),
    canalId: numero(bruto.canal_id),
    prazo: texto(bruto.prazo),
    observacoes: texto(bruto.observacoes),
    status: texto(bruto.status) ?? "rascunho",
    criadoPor: texto(bruto.criado_por) ?? "",
  }
}

function projecaPeca(bruto: Record<string, unknown>): EspelhoPecaAgente {
  return {
    id: numero(bruto.id) ?? 0,
    briefId: numero(bruto.brief_id),
    status: texto(bruto.status) ?? "",
    rev: numero(bruto.rev) ?? 1,
    metadados: objeto(bruto.metadados),
  }
}

/** `pecaId` vínculo canônico do pipeline (`logs.entrada.pipeline` → `logs.entrada`). */
export function pecaIdDoJob(job: LinhaJobPublico): number | null {
  const entrada = job.logs?.entrada
  if (!entrada || typeof entrada !== "object") return null
  const bruto = entrada as Record<string, unknown>
  const meta = objeto(bruto.pipeline)
  const direto = numero(meta?.pecaId) ?? numero(bruto.pecaId)
  return direto !== null && direto > 0 ? direto : null
}

// ============================================================================
// MySQL (produção)
// ============================================================================

export class RepositorioAgenteApiMySql implements RepositorioAgenteApi {
  constructor(private readonly executor: ExecutorSql) {}

  async criarBrief(input: NovaBriefAgente): Promise<LinhaBriefCriada> {
    await this.executor.execute(SQL_INSERIR_BRIEF, [
      input.titulo,
      input.tema,
      input.objetivo,
      input.formato,
      input.campanhaId,
      input.canalId,
      input.prazo,
      input.observacoes,
      input.modeloOverrides === null ? null : JSON.stringify(input.modeloOverrides),
      input.status,
      input.criadoPor,
    ])
    const [linhas] = await this.executor.execute(SQL_BUSCAR_BRIEF_CRIADO, [])
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) {
      throw new Error("brief inserido não encontrado (id ausente do banco do projeto)")
    }
    return projecaBrief(bruto)
  }

  async listarJobs(filtro: {
    status?: string
    briefId?: number
    limite: number
  }): Promise<LinhaJobPublico[]> {
    let sql = SQL_LISTAR_JOBS
    const params: unknown[] = []
    if (filtro.briefId !== undefined && filtro.status !== undefined) {
      sql = SQL_LISTAR_JOBS_BRIEF_STATUS
      params.push(filtro.briefId, filtro.status, filtro.limite)
    } else if (filtro.briefId !== undefined) {
      sql = SQL_LISTAR_JOBS_BRIEF
      params.push(filtro.briefId, filtro.limite)
    } else if (filtro.status !== undefined) {
      sql = SQL_LISTAR_JOBS_STATUS
      params.push(filtro.status, filtro.limite)
    } else {
      params.push(filtro.limite)
    }
    const [linhas] = await this.executor.execute(sql, params)
    return (linhas as Record<string, unknown>[]).map(projecaJob)
  }

  async buscarJob(id: number): Promise<LinhaJobPublico | null> {
    const [linhas] = await this.executor.execute(SQL_BUSCAR_JOB, [id])
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaJob(bruto) : null
  }

  async buscarPecaDoJob(job: LinhaJobPublico): Promise<EspelhoPecaAgente | null> {
    const pecaId = pecaIdDoJob(job)
    if (pecaId !== null) {
      const [linhas] = await this.executor.execute(SQL_BUSCAR_PECA_POR_ID, [pecaId])
      const bruto = (linhas as Record<string, unknown>[])[0]
      return bruto ? projecaPeca(bruto) : null
    }
    if (job.briefId === null) return null
    if (job.rev !== null) {
      const [linhas] = await this.executor.execute(SQL_BUSCAR_PECA_POR_BRIEF_REV, [
        job.briefId,
        job.rev,
      ])
      const bruto = (linhas as Record<string, unknown>[])[0]
      return bruto ? projecaPeca(bruto) : null
    }
    const [linhas] = await this.executor.execute(SQL_BUSCAR_PECA_POR_BRIEF, [job.briefId])
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaPeca(bruto) : null
  }

  async marcarJobPronto(id: number): Promise<boolean> {
    const [res] = await this.executor.execute(SQL_MARCAR_JOB_PRONTO, [id])
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await inserirAuditLog(this.executor, evento)
  }
}

// ============================================================================
// Memória (specs)
// ============================================================================

export interface SementeAgenteApiMemoria {
  briefs?: LinhaBriefCriada[]
  jobs?: LinhaJobPublico[]
  pecas?: EspelhoPecaAgente[]
}

export class RepositorioAgenteApiMemoria implements RepositorioAgenteApi {
  private readonly briefs: LinhaBriefCriada[]
  private readonly jobs: LinhaJobPublico[]
  private readonly pecas: EspelhoPecaAgente[]
  private proximoBriefId = 1
  /** Trilha append-only — inspeção direta das specs. */
  readonly auditoria: EventoAuditoriaLog[] = []

  constructor(semente: SementeAgenteApiMemoria = {}) {
    this.briefs = [...(semente.briefs ?? [])]
    this.jobs = semente.jobs ? semente.jobs.map((j) => ({ ...j })) : []
    this.pecas = semente.pecas ? semente.pecas.map((p) => ({ ...p })) : []
    for (const b of this.briefs) this.proximoBriefId = Math.max(this.proximoBriefId, b.id + 1)
  }

  async criarBrief(input: NovaBriefAgente): Promise<LinhaBriefCriada> {
    if (input.status !== "rascunho") {
      throw new Error("Repositório da facade só cria brief com status rascunho")
    }
    const linha: LinhaBriefCriada = {
      id: this.proximoBriefId++,
      titulo: input.titulo,
      tema: input.tema,
      objetivo: input.objetivo,
      formato: input.formato,
      campanhaId: input.campanhaId,
      canalId: input.canalId,
      prazo: input.prazo,
      observacoes: input.observacoes,
      status: "rascunho",
      criadoPor: input.criadoPor,
    }
    this.briefs.push(linha)
    return { ...linha }
  }

  async listarJobs(filtro: {
    status?: string
    briefId?: number
    limite: number
  }): Promise<LinhaJobPublico[]> {
    return [...this.jobs]
      .sort((a, b) => b.id - a.id)
      .filter((j) => filtro.status === undefined || j.status === filtro.status)
      .filter((j) => filtro.briefId === undefined || j.briefId === filtro.briefId)
      .slice(0, filtro.limite)
      .map((j) => ({ ...j }))
  }

  async buscarJob(id: number): Promise<LinhaJobPublico | null> {
    const j = this.jobs.find((x) => x.id === id)
    return j ? { ...j } : null
  }

  async buscarPecaDoJob(job: LinhaJobPublico): Promise<EspelhoPecaAgente | null> {
    const pecaId = pecaIdDoJob(job)
    if (pecaId !== null) {
      const p = this.pecas.find((x) => x.id === pecaId)
      return p ? { ...p } : null
    }
    if (job.briefId === null) return null
    // espelha o SQL: brief_id = ? (AND rev = ? quando o job tem rev), id DESC
    const alvo = this.pecas
      .filter((p) => p.briefId === job.briefId)
      .filter((p) => job.rev === null || p.rev === job.rev)
      .sort((a, b) => b.id - a.id)
      .at(0)
    return alvo ? { ...alvo } : null
  }

  async marcarJobPronto(id: number): Promise<boolean> {
    const j = this.jobs.find((x) => x.id === id)
    if (!j || j.status !== "gerando") return false
    j.status = "pronto"
    if (j.fim == null) j.fim = new Date()
    return true
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    this.auditoria.push({
      ator: evento.ator,
      acao: evento.acao,
      entidade: evento.entidade,
      entidadeId: evento.entidadeId,
      payload: evento.payload ? { ...evento.payload } : undefined,
    })
  }

  dumpBriefs(): LinhaBriefCriada[] {
    return this.briefs.map((b) => ({ ...b }))
  }

  dumpJobs(): LinhaJobPublico[] {
    return this.jobs.map((j) => ({ ...j }))
  }
}

// ============================================================================
// Resolvedores (produção por projeto / spec em memória)
// ============================================================================

export class ResolvedorAgenteApiProjectDb implements ResolvedorDeRepositorioAgenteApi {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioAgenteApi> {
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioAgenteApiMySql(executorDoDb(db))
  }
}

/** Spec: sempre o mesmo repositório em memória, independentemente do projeto. */
export class ResolvedorAgenteApiMemoria implements ResolvedorDeRepositorioAgenteApi {
  constructor(private readonly repo: RepositorioAgenteApi) {}

  async paraProjeto(_projetoId: number): Promise<RepositorioAgenteApi> {
    void _projetoId
    return this.repo
  }
}

/** Fábrica default do módulo (token → resolvedor ligado ao PROJECT_DB_FACTORY). */
export function criarResolvedorAgenteApiPadrao(factory: {
  obter(projeto: { id: number }): Promise<unknown>
}): ResolvedorDeRepositorioAgenteApi {
  return new ResolvedorAgenteApiProjectDb(factory)
}
