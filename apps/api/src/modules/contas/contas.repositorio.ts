/**
 * Repositório de contas (macro #11, "Contas e canais", subtarefa 1 —
 * REQ-F-027/REQ-NF-001).
 *
 * Escrita restrita às colunas do fluxo de conexão: `status_credencial`,
 * `verificado_em`, `credencial_ref` (PONTEIRO do cofre — o segredo jamais
 * passa por aqui; ele vive só na tabela `cofre`, cifrado). O UPDATE é
 * condicional por id com guarda de `affectedRows` — corrida de estado não
 * escreve em conta fantasma. `parametros` via placeholder sempre: nenhum
 * valor de segredo entra em texto SQL.
 *
 * `audit_log` é append-only via helper canônico (`common/logs/audit-sql`) —
 * payload só com metadados (ponteiro, algoritmo, versão), nunca segredo.
 *
 * Produção: pool do banco do projeto via `PROJECT_DB_FACTORY` (CrudModule é
 * @Global — mesmo padrão de aprovacao/agenda). Spec: memória, zero MySQL.
 */
import type { ProjectDbFactory } from "../crud/project-db.factory"
import { executorDoDb, type ExecutorSql } from "../cofre/cofre-repositorio"
import {
  inserirAuditLog,
  type EventoAuditoriaLog,
} from "../../common/logs/audit-sql"

export const CONTAS_REPOSITORIO_RESOLVEDOR = Symbol("CONTAS_REPOSITORIO_RESOLVEDOR")

/** Vocabulário de auditoria do fluxo de conexão. */
export const ENTIDADE_CONTAS = "contas"
export const ACAO_CONTA_CONECTADA = "conta_conectada"
export const ACAO_CONTA_DESCONECTADA = "conta_desconectada"
export const ACAO_CONTA_TESTE_CONEXAO = "conta_teste_conexao"
// Flip automático do worker de expiração (subtarefa 3) — auditoria só com
// metadados estáticos (status + motivo do vocabulário do testador).
export const ACAO_CONTA_EXPIRACAO_AUTOMATICA = "conta_expiracao_automatica"
/** `ator` das linhas de auditoria gravadas pelo tick periódico. */
export const ATOR_WORKER_EXPIRACAO = "worker_expiracao_credenciais"

/** Estados de `status_credencial` escritos por este módulo (schema enum). */
export const STATUS_CREDENCIAL_CONECTADA = "conectada" as const
export const STATUS_CREDENCIAL_DESCONECTADA = "desconectada" as const
// Escritos pelo teste de conexão (subtarefa 2) — mesmos valores do enum.
export const STATUS_CREDENCIAL_EXPIRADA = "expirada" as const
export const STATUS_CREDENCIAL_ERRO = "erro" as const

// ============================================================================
// Projeções e portas
// ============================================================================

export interface LinhaConta {
  id: number
  canalTipo: string
  label: string
  scopes: string | null
  statusCredencial: string | null
  verificadoEm: Date | null
  /** Ponteiro do cofre (ex.: `conta/3/oauth`) — nunca o segredo. */
  credencialRef: string | null
}

export interface GravacaoCredencial {
  contaId: number
  statusCredencial: string
  credencialRef: string | null
  verificadoEm: Date
}

/**
 * Grava APENAS o par status+verificação do teste de conexão (subtarefa 2):
 * `credencial_ref` NÃO é tocado — o ponteiro permanece para nova tentativa
 * (diferença deliberada vs. `gravarCredencial`, que reescreve o trio).
 */
export interface GravacaoStatus {
  contaId: number
  statusCredencial: string
  verificadoEm: Date
  /**
   * Aditivo da t13 (teste de conexão real): texto de diagnóstico JSON vindo
   * do testador (canal + quota, sem segredo) vai para a coluna `scopes` — o
   * texto de diagnóstico já existente do schema. `undefined` = não toca;
   * nunca há coluna nova.
   */
  diagnostico?: string | null
}

export interface RepositorioContas {
  obterConta(id: number): Promise<LinhaConta | null>
  /**
   * Varredura do worker de expiração (subtarefa 3): contas com um dado
   * `status_credencial`, em ordem determinística (`id`), lote limitado.
   * Só leitura — nenhum efeito colateral; o `status` vem do vocabulário do
   * módulo (constantes), nunca de texto livre.
   */
  listarContasComStatusCredencial(status: string, limite?: number): Promise<LinhaConta[]>
  /** UPDATE condicional por id; false se a linha não existe (corrida). */
  gravarCredencial(input: GravacaoCredencial): Promise<boolean>
  /** UPDATE condicional só de status_credencial+verificado_em (teste). */
  gravarStatus(input: GravacaoStatus): Promise<boolean>
  /** INSERT append-only em `audit_log` (helper canônico compartilhado). */
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

// ============================================================================
// MySQL (produção)
// ============================================================================

function comoTexto(v: unknown): string | null {
  return typeof v === "string" ? v : v == null ? null : String(v)
}

function comoData(v: unknown): Date | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

function projecaConta(bruto: Record<string, unknown>): LinhaConta {
  return {
    id: Number(bruto.id),
    canalTipo: comoTexto(bruto.canal_tipo) ?? "",
    label: comoTexto(bruto.label) ?? "",
    scopes: comoTexto(bruto.scopes),
    statusCredencial: comoTexto(bruto.status_credencial),
    verificadoEm: comoData(bruto.verificado_em),
    credencialRef: comoTexto(bruto.credencial_ref),
  }
}

export class RepositorioContasMySql implements RepositorioContas {
  constructor(private readonly executor: ExecutorSql) {}

  async obterConta(id: number): Promise<LinhaConta | null> {
    const [linhas] = await this.executor.execute(
      `SELECT id, canal_tipo, label, scopes, status_credencial, verificado_em, credencial_ref
         FROM contas WHERE id = ?`,
      [id],
    )
    const bruto = (linhas as Record<string, unknown>[])[0]
    return bruto ? projecaConta(bruto) : null
  }

  async listarContasComStatusCredencial(
    status: string,
    limite = 100,
  ): Promise<LinhaConta[]> {
    // `limite` é inteiro saneado in-line (LIMIT nem sempre é parametrizável);
    // `status` entra como placeholder — nenhum texto livre do caller.
    const lote = Math.min(Math.max(1, Math.trunc(limite) || 1), 500)
    const [linhas] = await this.executor.execute(
      `SELECT id, canal_tipo, label, scopes, status_credencial, verificado_em, credencial_ref
         FROM contas
        WHERE status_credencial = ?
        ORDER BY id
        LIMIT ${String(lote)}`,
      [status],
    )
    return (linhas as Record<string, unknown>[]).map(projecaConta)
  }

  async gravarCredencial(input: GravacaoCredencial): Promise<boolean> {
    const [res] = await this.executor.execute(
      `UPDATE contas
          SET status_credencial = ?, credencial_ref = ?, verificado_em = ?
        WHERE id = ?`,
      [input.statusCredencial, input.credencialRef, input.verificadoEm, input.contaId],
    )
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async gravarStatus(input: GravacaoStatus): Promise<boolean> {
    // `diagnostico` presente → reescreve o texto de diagnóstico (scopes);
    // ausente → comportamento idêntico ao do curinga v1.
    const setDiagnostico = input.diagnostico !== undefined
    const [res] = await this.executor.execute(
      setDiagnostico
        ? `UPDATE contas
              SET status_credencial = ?, verificado_em = ?, scopes = ?
            WHERE id = ?`
        : `UPDATE contas
              SET status_credencial = ?, verificado_em = ?
            WHERE id = ?`,
      setDiagnostico
        ? [input.statusCredencial, input.verificadoEm, input.diagnostico, input.contaId]
        : [input.statusCredencial, input.verificadoEm, input.contaId],
    )
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }

  async registrarAudit(evento: EventoAuditoriaLog): Promise<void> {
    await inserirAuditLog(this.executor, evento)
  }
}

// ============================================================================
// Memória (specs)
// ============================================================================

export class RepositorioContasMemoria implements RepositorioContas {
  readonly contas = new Map<number, LinhaConta>()
  /** Trilha append-only — só empilha; sem API de update/delete de linha. */
  readonly auditoria: EventoAuditoriaLog[] = []

  constructor(seed: LinhaConta[] = []) {
    for (const c of seed) this.contas.set(c.id, { ...c })
  }

  /** Leitura defensiva — teste nunca muta o estado interno por referência. */
  async obterConta(id: number): Promise<LinhaConta | null> {
    const c = this.contas.get(id)
    return c ? { ...c } : null
  }

  async listarContasComStatusCredencial(
    status: string,
    limite = 100,
  ): Promise<LinhaConta[]> {
    const lote = Math.min(Math.max(1, Math.trunc(limite) || 1), 500)
    return Array.from(this.contas.values())
      .filter((c) => c.statusCredencial === status)
      .sort((a, b) => a.id - b.id)
      .slice(0, lote)
      .map((c) => ({ ...c }))
  }

  async gravarCredencial(input: GravacaoCredencial): Promise<boolean> {
    const atual = this.contas.get(input.contaId)
    if (!atual) return false
    this.contas.set(input.contaId, {
      ...atual,
      statusCredencial: input.statusCredencial,
      credencialRef: input.credencialRef,
      verificadoEm: new Date(input.verificadoEm.getTime()),
    })
    return true
  }

  async gravarStatus(input: GravacaoStatus): Promise<boolean> {
    const atual = this.contas.get(input.contaId)
    if (!atual) return false
    // Deliberado: `credencialRef` intocado — o teste não desconecta a conta.
    this.contas.set(input.contaId, {
      ...atual,
      statusCredencial: input.statusCredencial,
      verificadoEm: new Date(input.verificadoEm.getTime()),
      ...(input.diagnostico !== undefined ? { scopes: input.diagnostico } : {}),
    })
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

  /** Inspeção de teste: estado bruto da "tabela". */
  dump(): LinhaConta[] {
    return Array.from(this.contas.values()).map((c) => ({ ...c }))
  }
}

// ============================================================================
// Resolvedores (produção por projeto / spec em memória)
// ============================================================================

export interface ResolvedorDeRepositorioContas {
  paraProjeto(projetoId: number): Promise<RepositorioContas>
}

export class ResolvedorContasProjectDb implements ResolvedorDeRepositorioContas {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioContas> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para contas: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioContasMySql(executorDoDb(db))
  }
}

export function criarResolvedorContasPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeRepositorioContas {
  return new ResolvedorContasProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

/** Spec: mesmo repositório em memória para todos os projetos (ou por id). */
export class ResolvedorContasMemoria implements ResolvedorDeRepositorioContas {
  private readonly porProjeto = new Map<number, RepositorioContasMemoria>()

  constructor(private readonly compartilhado?: RepositorioContasMemoria) {}

  async paraProjeto(projetoId: number): Promise<RepositorioContas> {
    if (this.compartilhado) return this.compartilhado
    const existente = this.porProjeto.get(projetoId)
    if (existente) return existente
    const criado = new RepositorioContasMemoria()
    this.porProjeto.set(projetoId, criado)
    return criado
  }
}
