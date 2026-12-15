/**
 * Repositórios da tabela `cofre` (macro #11, subtarefa 4 — REQ-NF-005).
 *
 * Padrão da fila (subtarefa 2): o módulo NÃO abre conexão própria — recebe
 * um executor SQL (mysql2 `Pool.execute` do banco do projeto, resolvido via
 * ProjectDbFactory) e fala com a tabela `cofre` (mesmo nome do schema/migr-
 * ation do projeto). Todo SQL é estático com placeholders `?`: o valor
 * cifrado viaja SOMENTE em parâmetros; plaintext jamais aparece aqui.
 *
 * `RepositorioCofreMemoria` existe para os testes de contrato rodarem sem
 * MySQL no ambiente (mesma postura das specs irmãs).
 */
import type { ProjectDbFactory } from "../crud/project-db.factory"
import type {
  LinhaCofre,
  MetadadoSegredo,
  RepositorioCofre,
  ResolvedorRepositorioCofre,
} from "./cofre-tipos"

/** Superfície mínima do mysql2 (Pool.execute) usada pelo repositório. */
export interface ExecutorSql {
  execute(
    sql: string,
    params?: readonly unknown[],
  ): Promise<[unknown[], unknown]>
}

/** Nome real da tabela no schema do projeto (migration 0001). */
const TABELA = "cofre"

const COLUNAS = "chave, valor_encrypted, algoritmo, versao, criado_em, atualizado_em"

const SQL_BUSCAR = `SELECT ${COLUNAS} FROM ${TABELA} WHERE chave = ? LIMIT 1`
const SQL_LISTAR = `SELECT chave, algoritmo, versao, criado_em, atualizado_em FROM ${TABELA} ORDER BY chave`
const SQL_GRAVAR = `INSERT INTO ${TABELA} (chave, valor_encrypted, algoritmo, versao)
  VALUES (?, ?, ?, ?)
  ON DUPLICATE KEY UPDATE
    valor_encrypted = VALUES(valor_encrypted),
    algoritmo = VALUES(algoritmo),
    versao = VALUES(versao)`

const SQL_EXPURGAR = `DELETE FROM ${TABELA} WHERE chave = ?`

interface LinhaRaw {
  chave: string
  valor_encrypted: string | null
  algoritmo: string | null
  versao: number | null
  criado_em: Date | string | null
  atualizado_em: Date | string | null
}

function comoData(valor: Date | string | null): Date {
  if (valor instanceof Date) return valor
  const data = valor ? new Date(valor) : null
  return data && !Number.isNaN(data.getTime()) ? data : new Date(0)
}

function comoLinha(raw: LinhaRaw): LinhaCofre {
  return {
    chave: String(raw.chave),
    valorEncrypted: String(raw.valor_encrypted ?? ""),
    algoritmo: String(raw.algoritmo ?? "aes-256-gcm"),
    versao: Number(raw.versao ?? 1),
    criadoEm: comoData(raw.criado_em),
    atualizadoEm: comoData(raw.atualizado_em),
  }
}

function comoMetadado(linha: LinhaCofre): MetadadoSegredo {
  return {
    chave: linha.chave,
    algoritmo: linha.algoritmo,
    versao: linha.versao,
    criadoEm: linha.criadoEm,
    atualizadoEm: linha.atualizadoEm,
  }
}

/** Implementação MySQL (tabela `cofre` do banco do projeto). */
export class RepositorioCofreMySql implements RepositorioCofre {
  constructor(private readonly executor: ExecutorSql) {}

  async buscar(chave: string): Promise<LinhaCofre | undefined> {
    const [linhas] = await this.executor.execute(SQL_BUSCAR, [chave])
    const linha = (linhas as LinhaRaw[])[0]
    return linha ? comoLinha(linha) : undefined
  }

  async listarMetadados(): Promise<MetadadoSegredo[]> {
    const [linhas] = await this.executor.execute(SQL_LISTAR, [])
    return (linhas as LinhaRaw[]).map((raw) => ({
      chave: String(raw.chave),
      algoritmo: String(raw.algoritmo ?? "aes-256-gcm"),
      versao: Number(raw.versao ?? 1),
      criadoEm: comoData(raw.criado_em),
      atualizadoEm: comoData(raw.atualizado_em),
    }))
  }

  async gravar(input: {
    chave: string
    valorEncrypted: string
    algoritmo: string
    versao: number
  }): Promise<LinhaCofre> {
    await this.executor.execute(SQL_GRAVAR, [
      input.chave,
      input.valorEncrypted,
      input.algoritmo,
      input.versao,
    ])
    const gravado = await this.buscar(input.chave)
    if (!gravado) throw new Error("Falha ao confirmar gravação no cofre")
    return gravado
  }

  async expurgar(chave: string): Promise<boolean> {
    const [res] = await this.executor.execute(SQL_EXPURGAR, [chave])
    return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0
  }
}

/** Implementação em memória para testes (mesmo contrato, sem MySQL). */
export class RepositorioCofreMemoria implements RepositorioCofre {
  private readonly linhas = new Map<string, LinhaCofre>()

  async buscar(chave: string): Promise<LinhaCofre | undefined> {
    const linha = this.linhas.get(chave)
    return linha ? { ...linha } : undefined
  }

  async listarMetadados(): Promise<MetadadoSegredo[]> {
    return Array.from(this.linhas.values())
      .sort((a, b) => a.chave.localeCompare(b.chave))
      .map(comoMetadado)
  }

  async gravar(input: {
    chave: string
    valorEncrypted: string
    algoritmo: string
    versao: number
  }): Promise<LinhaCofre> {
    const agora = new Date()
    const anterior = this.linhas.get(input.chave)
    const linha: LinhaCofre = {
      chave: input.chave,
      valorEncrypted: input.valorEncrypted,
      algoritmo: input.algoritmo,
      versao: input.versao,
      criadoEm: anterior?.criadoEm ?? agora,
      atualizadoEm: agora,
    }
    this.linhas.set(input.chave, linha)
    return { ...linha }
  }

  /** Inspeção de teste: estado bruto da "tabela". */
  dump(): LinhaCofre[] {
    return Array.from(this.linhas.values()).map((l) => ({ ...l }))
  }

  async expurgar(chave: string): Promise<boolean> {
    return this.linhas.delete(chave)
  }
}

/**
 * Adaptador drizzle → ExecutorSql. `MySql2Database.$client` é o pool mysql2
 * (drizzle ≥ 0.36); o fallback cobre builds sem o getter.
 */
export function executorDoDb(db: unknown): ExecutorSql {
  const client = (db as { $client?: { execute?: ExecutorSql["execute"] } })?.$client
  const exec = client?.execute
  if (typeof exec === "function") {
    // `exec.call(client, …)` é obrigatório: o `execute` do pool mysql2 depende
    // do `this` (usa `this.pool`). A função extraída solta e chamada sem bind
    // quebrava todo acesso ao cofre com "Cannot read properties of undefined
    // (reading 'pool')" (regressão de produção, 2026-12-12 — patch aplicado no
    // host sem commit; esta é a versão canônica). Regressão coberta em
    // __tests__/cofre-repositorio.bind.spec.ts.
    return { execute: (sql, params) => exec.call(client, sql, params ?? []) }
  }
  const bruto = db as { query?: unknown; execute?: unknown }
  if (typeof bruto.query === "function") {
    const query = bruto.query as ExecutorSql["execute"]
    // `query.call(bruto, …)`: o `query` do pool mysql2 depende do `this`
    // (mesmo bind obrigatório do ramo `execute` acima).
    return { execute: (sql, params) => query.call(bruto, sql, params ?? []) }
  }
  throw new Error("Conexão do projeto sem superfície SQL executável")
}

/** Resolvedor de produção: repositório do banco do projeto (via factory do CRUD). */
export class ResolvedorRepositorioCofreProjectDb implements ResolvedorRepositorioCofre {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<RepositorioCofre> {
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioCofreMySql(executorDoDb(db))
  }
}

/** Fábrica default ligada no CofreModule (token → resolvedor por projeto). */
export function criarResolvedorPadrao(factory: ProjectDbFactory): ResolvedorRepositorioCofre {
  return new ResolvedorRepositorioCofreProjectDb(factory)
}
