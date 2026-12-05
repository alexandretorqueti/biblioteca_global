/**
 * Repositório de detalhes de `jobs` para o orquestrador (macro #11,
 * subtarefa 3 — FR-02.2).
 *
 * A fila (`common/fila`) é a ÚNICA dona de estado/lease/custo da tabela
 * `jobs`; este repositório escreve apenas as colunas de EXECUÇÃO que a
 * projeção `JobFila` não cobre — `prompt_final`, `tokens_usados`,
 * `duracao_segundos` e `logs.entrada` — e o fallback de notificação em
 * `audit_log`. Nenhuma escrita aqui toca `status`, `attempt`, lease ou as
 * colunas de custo (isso continua sendo política da fila).
 *
 * Como nos demais tokens do módulo, produção usa o banco do projeto via
 * `PROJECT_DB_FACTORY` (mesmo `executorDoDb` do cofre/registry); em teste o
 * token é sobrescrito pela implementação em memória.
 */
import type { ExecutorSql } from "../cofre/cofre-repositorio"
import { executorDoDb } from "../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../crud/project-db.factory"

export const ORQUESTRADOR_JOBS_RESOLVEDOR = Symbol("ORQUESTRADOR_JOBS_RESOLVEDOR")

/** Projeção de execução da linha `jobs` (o que a fila NÃO expõe). */
export interface DetalheJobOrquestrador {
  id: number
  tipo: string | null
  provider: string | null
  modelo: string | null
  prompt: string | null
  rev: number | null
  /** Parâmetros de geração gravados pelo EnfileiradorService (`logs.entrada`). */
  entrada: Record<string, unknown> | null
}

export interface ResultadoJobPersistido {
  tokensUsados?: number | null
  duracaoSegundos?: number | null
}

/** Contexto do enfileiramento — a impl. memória usa para reconstruir a linha. */
export interface ContextoJobEnfileirado {
  tipo?: string | null
  provider?: string | null
  modelo?: string | null
  prompt?: string | null
  rev?: number | null
}

export interface EventoAuditoria {
  ator: string
  acao: string
  entidade: string
  entidadeId: number
  payload?: Record<string, unknown>
}

export interface RepositorioJobsOrquestrador {
  obterDetalhe(jobId: number): Promise<DetalheJobOrquestrador | null>
  /** Persiste `logs.entrada` (parâmetros do adapter) mantendo o resto do log. */
  gravarEntrada(jobId: number, entrada: Record<string, unknown> | null, contexto: ContextoJobEnfileirado): Promise<void>
  /** `prompt_final` da tentativa corrente (com variação aplicada). */
  gravarPromptFinal(jobId: number, promptFinal: string): Promise<void>
  /** `tokens_usados` / `duracao_segundos` após a geração. */
  gravarResultado(jobId: number, resultado: ResultadoJobPersistido): Promise<void>
  /**
   * Abort do enfileiramento: job recém-criado que NÃO chegou a entrar
   * executável (ex.: escrita do custo estimado falhou) → 'falho' direto.
   * Só age enquanto o job ainda está em 'fila'.
   */
  marcarFalhoEnfileiramento(jobId: number, motivo: string, agora?: Date): Promise<void>
  /** Fallback de notificação: evento em `audit_log` (banco do projeto). */
  registrarAudit(evento: EventoAuditoria): Promise<void>
}

// ============================================================================
// MySQL (produção)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoInteiro(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN
  return Number.isSafeInteger(n) ? n : null
}

function comoLogs(v: unknown): Record<string, unknown> | null {
  if (v == null) return null
  if (typeof v === "object") return v as Record<string, unknown>
  try {
    const parsedo = JSON.parse(String(v)) as unknown
    return parsedo && typeof parsedo === "object" ? (parsedo as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** `datetime` mysql2-friendly (sem dependência de serialização de Date). */
function paraMysqlDateTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ")
}

export class RepositorioJobsOrquestradorMySql implements RepositorioJobsOrquestrador {
  constructor(
    private readonly executor: ExecutorSql,
    private readonly agora: () => Date = () => new Date(),
  ) {}

  async obterDetalhe(jobId: number): Promise<DetalheJobOrquestrador | null> {
    const [linhas] = await this.executor.execute(
      `SELECT id, tipo, provider, modelo, prompt, rev, logs
         FROM jobs WHERE id = ?`,
      [jobId],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const logs = comoLogs(bruto.logs)
    const entrada = logs?.entrada
    return {
      id: Number(bruto.id),
      tipo: comoTexto(bruto.tipo),
      provider: comoTexto(bruto.provider),
      modelo: comoTexto(bruto.modelo),
      prompt: comoTexto(bruto.prompt),
      rev: comoInteiro(bruto.rev),
      entrada: entrada && typeof entrada === "object" ? (entrada as Record<string, unknown>) : null,
    }
  }

  async gravarEntrada(
    jobId: number,
    entrada: Record<string, unknown> | null,
    contexto: ContextoJobEnfileirado,
  ): Promise<void> {
    void contexto // reserva: auditoria contextual em camadas futuras
    if (!entrada) return
    // read-merge-write: o job acabou de ser criado e só o enfileirador escreve
    // em logs nesta janela; merge defensivo preserva chaves já presentes.
    const [atual] = await this.executor.execute(`SELECT logs FROM jobs WHERE id = ?`, [jobId])
    const linha = (atual as { logs?: unknown }[])[0]
    const logs = comoLogs(linha?.logs) ?? {}
    logs.entrada = entrada
    await this.executor.execute(`UPDATE jobs SET logs = ? WHERE id = ?`, [
      JSON.stringify(logs),
      jobId,
    ])
  }

  async gravarPromptFinal(jobId: number, promptFinal: string): Promise<void> {
    await this.executor.execute(`UPDATE jobs SET prompt_final = ? WHERE id = ?`, [
      promptFinal,
      jobId,
    ])
  }

  async gravarResultado(jobId: number, r: ResultadoJobPersistido): Promise<void> {
    const sets: string[] = []
    const params: unknown[] = []
    if (comoInteiro(r.tokensUsados) != null) {
      sets.push("tokens_usados = ?")
      params.push(comoInteiro(r.tokensUsados))
    }
    if (comoInteiro(r.duracaoSegundos) != null) {
      sets.push("duracao_segundos = ?")
      params.push(comoInteiro(r.duracaoSegundos))
    }
    if (sets.length === 0) return
    params.push(jobId)
    await this.executor.execute(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`, params)
  }

  async marcarFalhoEnfileiramento(jobId: number, motivo: string, agora?: Date): Promise<void> {
    const quando = paraMysqlDateTime(agora ?? this.agora())
    const [atual] = await this.executor.execute(`SELECT logs FROM jobs WHERE id = ?`, [jobId])
    const linha = (atual as { logs?: unknown }[])[0]
    if (!linha) return
    const logs = comoLogs(linha.logs) ?? {}
    const motivos = Array.isArray(logs.motivosFalha) ? (logs.motivosFalha as unknown[]) : []
    motivos.push(`enfileiramento: ${motivo}`)
    logs.motivosFalha = motivos
    await this.executor.execute(
      `UPDATE jobs
          SET status = 'falho', fim = ?, locked_by = NULL, locked_at = NULL, logs = ?
        WHERE id = ? AND status = 'fila'`,
      [quando, JSON.stringify(logs), jobId],
    )
  }

  async registrarAudit(evento: EventoAuditoria): Promise<void> {
    await this.executor.execute(
      `INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
       VALUES (?, ?, ?, ?, ?)`,
      [
        evento.ator,
        evento.acao,
        evento.entidade,
        evento.entidadeId,
        JSON.stringify(evento.payload ?? {}),
      ],
    )
  }
}

// ============================================================================
// Memória (specs)
// ============================================================================

interface LinhaMemoria {
  detalhe: DetalheJobOrquestrador
  promptFinal: string | null
  resultado: ResultadoJobPersistido
  falhoEnfileiramento: string | null
}

export class RepositorioJobsOrquestradorMemoria implements RepositorioJobsOrquestrador {
  private readonly linhas = new Map<number, LinhaMemoria>()
  private readonly auditoria: EventoAuditoria[] = []

  /** Copia defensiva — teste nunca muta o estado interno por referência. */
  ver(jobId: number): (LinhaMemoria & { auditCount: number }) | null {
    const l = this.linhas.get(jobId)
    if (!l) return null
    return {
      detalhe: { ...l.detalhe },
      promptFinal: l.promptFinal,
      resultado: { ...l.resultado },
      falhoEnfileiramento: l.falhoEnfileiramento,
      auditCount: this.auditoria.length,
    }
  }

  listarAudit(): EventoAuditoria[] {
    return [...this.auditoria]
  }

  async obterDetalhe(jobId: number): Promise<DetalheJobOrquestrador | null> {
    const l = this.linhas.get(jobId)
    return l ? { ...l.detalhe } : null
  }

  async gravarEntrada(
    jobId: number,
    entrada: Record<string, unknown> | null,
    contexto: ContextoJobEnfileirado,
  ): Promise<void> {
    const existente = this.linhas.get(jobId)
    const detalhe: DetalheJobOrquestrador = existente?.detalhe ?? {
      id: jobId,
      tipo: contexto.tipo ?? null,
      provider: contexto.provider ?? null,
      modelo: contexto.modelo ?? null,
      prompt: contexto.prompt ?? null,
      rev: contexto.rev ?? null,
      entrada: null,
    }
    if (detalhe.prompt == null && contexto.prompt != null) detalhe.prompt = contexto.prompt
    if (detalhe.provider == null && contexto.provider != null) detalhe.provider = contexto.provider
    if (detalhe.modelo == null && contexto.modelo != null) detalhe.modelo = contexto.modelo
    if (detalhe.tipo == null && contexto.tipo != null) detalhe.tipo = contexto.tipo
    if (detalhe.rev == null && contexto.rev != null) detalhe.rev = contexto.rev
    detalhe.entrada = entrada ? { ...entrada } : null
    this.linhas.set(jobId, {
      detalhe,
      promptFinal: existente?.promptFinal ?? null,
      resultado: existente?.resultado ?? {},
      falhoEnfileiramento: existente?.falhoEnfileiramento ?? null,
    })
  }

  async gravarPromptFinal(jobId: number, promptFinal: string): Promise<void> {
    const l = this.linhas.get(jobId)
    if (l) l.promptFinal = promptFinal
  }

  async gravarResultado(jobId: number, r: ResultadoJobPersistido): Promise<void> {
    const l = this.linhas.get(jobId)
    if (!l) return
    if (comoInteiro(r.tokensUsados) != null) l.resultado.tokensUsados = comoInteiro(r.tokensUsados)
    if (comoInteiro(r.duracaoSegundos) != null) {
      l.resultado.duracaoSegundos = comoInteiro(r.duracaoSegundos)
    }
  }

  async marcarFalhoEnfileiramento(jobId: number, motivo: string): Promise<void> {
    const l = this.linhas.get(jobId)
    if (l) l.falhoEnfileiramento = motivo
  }

  async registrarAudit(evento: EventoAuditoria): Promise<void> {
    this.auditoria.push({ ...evento })
  }
}

/** Resolvedor de produção: banco do projeto (factory do CRUD). */
export class ResolvedorJobsOrquestradorProjectDb implements ResolvedorDeJobsOrquestrador {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioJobsOrquestrador> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para jobs: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioJobsOrquestradorMySql(executorDoDb(db))
  }
}

export interface ResolvedorDeJobsOrquestrador {
  paraProjeto(projetoId: number): Promise<RepositorioJobsOrquestrador>
}

export function criarResolvedorJobsPadrao(factory: ProjectDbFactory): ResolvedorDeJobsOrquestrador {
  return new ResolvedorJobsOrquestradorProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

/** Spec: mesmo repositório em memória para todos os projetos (ou por id). */
export class ResolvedorJobsMemoria implements ResolvedorDeJobsOrquestrador {
  private readonly porProjeto = new Map<number, RepositorioJobsOrquestradorMemoria>()

  constructor(private readonly compartilhado?: RepositorioJobsOrquestradorMemoria) {}

  async paraProjeto(projetoId: number): Promise<RepositorioJobsOrquestrador> {
    if (this.compartilhado) return this.compartilhado
    const existente = this.porProjeto.get(projetoId)
    if (existente) return existente
    const criado = new RepositorioJobsOrquestradorMemoria()
    this.porProjeto.set(projetoId, criado)
    return criado
  }
}
