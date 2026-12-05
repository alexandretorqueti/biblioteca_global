/**
 * Resolvedor de fila por projeto (macro #11, subtarefa 3).
 *
 * O `OrquestradorWorker`/`EnfileiradorService` consomem a fila EXISTENTE
 * (`common/fila` — FilaWorker, claim atômico, lease, chaveIdempotenciaCusto)
 * sem abrir conexão própria: assim como o `ProvedorRegistry` (subtarefa 1)
 * resolve `provedores_modelos` por projeto, aqui se resolve o
 * `FilaRepositorio` (tabela `jobs`) do banco do projeto via
 * `PROJECT_DB_FACTORY`. O pool é o `$client` da connection drizzle que a
 * factory já cacheia/invalida por fingerprint — nada de pool paralelo.
 *
 * Em teste sobrescreve-se o token (`ResolvedorFilasMemoria`); nenhum MySQL
 * entra na suíte unitária — mesmo padrão dos specs da subtarefa 1.
 */
import {
  MemoriaFilaRepositorio,
  MySqlFilaRepositorio,
  type FilaRepositorio,
} from "../../common/fila"
import type { ProjectDbFactory } from "../crud/project-db.factory"

export const ORQUESTRADOR_FILA_RESOLVEDOR = Symbol("ORQUESTRADOR_FILA_RESOLVEDOR")

/** Port: fila de execução de jobs do banco de cada projeto. */
export interface ResolvedorDeFilas {
  paraProjeto(projetoId: number): Promise<FilaRepositorio>
}

/** True quando o objeto tem a superfície mínima de pool mysql2/promise. */
function ehPoolMysql2(cand: unknown): boolean {
  const c = cand as { query?: unknown; getConnection?: unknown } | null
  return typeof c?.query === "function" && typeof c.getConnection === "function"
}

/** Extrai o pool mysql2 da connection drizzle do projeto (nunca abre um próprio). */
function poolDoDb(db: unknown): import("mysql2/promise").Pool {
  const bruto = db as { $client?: unknown; promise?: () => unknown } | null
  if (ehPoolMysql2(bruto?.$client)) return bruto?.$client as import("mysql2/promise").Pool
  if (typeof bruto?.promise === "function" && ehPoolMysql2(bruto.promise())) {
    return bruto.promise() as import("mysql2/promise").Pool
  }
  throw new Error("Conexão do projeto sem pool mysql2 para a fila")
}

/** Produção: `MySqlFilaRepositorio` sobre o pool do projeto (factory do CRUD). */
export class ResolvedorFilasProjectDb implements ResolvedorDeFilas {
  constructor(
    private readonly factory: { obter(projeto: { id: number }): Promise<unknown> },
  ) {}

  async paraProjeto(projetoId: number): Promise<FilaRepositorio> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para a fila: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return new MySqlFilaRepositorio(poolDoDb(db))
  }
}

export function criarResolvedorFilasPadrao(
  factory: ProjectDbFactory,
): ResolvedorDeFilas {
  return new ResolvedorFilasProjectDb(
    factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
  )
}

/**
 * Spec: fila em memória. Com `compartilhado`, todos os projetos caem no MESMO
 * repositório (é assim que dois workers disputam o mesmo job em teste).
 */
export class ResolvedorFilasMemoria implements ResolvedorDeFilas {
  private readonly porProjeto = new Map<number, MemoriaFilaRepositorio>()

  constructor(private readonly compartilhado?: FilaRepositorio) {}

  async paraProjeto(projetoId: number): Promise<FilaRepositorio> {
    if (this.compartilhado) return this.compartilhado
    const existente = this.porProjeto.get(projetoId)
    if (existente) return existente
    const criado = new MemoriaFilaRepositorio()
    this.porProjeto.set(projetoId, criado)
    return criado
  }
}
