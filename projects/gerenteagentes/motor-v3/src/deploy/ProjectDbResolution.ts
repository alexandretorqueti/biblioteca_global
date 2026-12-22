/**
 * Classificação canônica do cadastro de banco do projeto para o motor-v3.
 *
 * Espelho fiel das regras de `apps/api/src/modules/crud/project-db.factory.ts`
 * (`ProjectDbFactory.resolverConexao` — fonte de verdade, subtarefa 1 da tarefa
 * cadastro-banco-projeto-canonical-1). O motor não pode importar apps/api
 * (build próprio com `rootDir=src`), então as regras vivem AQUI, em um único
 * ponto para todos os consumers do motor (`ApplyProjectMigrationsCli`,
 * `TestGateService`) — nunca repetidas em cada call site.
 *
 * Regras (idênticas à factory):
 * - Nenhum campo `core.projetos.db_*` preenchido ⇒ `sem-cadastro`: convenção
 *   gerenciada (MySQL do env + database por `databasePorConvencao`).
 * - Todos os campos preenchidos ⇒ `externo`: coordenadas do cadastro
 *   (DbaaS etc.). A convenção `projeto_<id>` é PROIBIDA quando há cadastro.
 *   O motor NÃO aplica migrations nem dry-run contra o banco externo sem
 *   decisão explícita do responsável — consumers pulam/falham visivelmente.
 * - Cadastro parcial ⇒ `incompleto` com a lista de campos ausentes: erro de
 *   cadastro, falha visível — NUNCA fallback silencioso para o MySQL local.
 *
 * A senha criptografada (`db_password_criptografado`) não é decifrada aqui:
 * esta resolução apenas CLASSIFICA; quem decide conectar é o apps/api.
 */

/** Campos do cadastro `core.projetos.db_*` que definem completo|parcial. */
export const CAMPOS_CADASTRO_DB_PROJETO = [
  'dbHost',
  'dbPort',
  'dbDatabase',
  'dbUser',
  'dbPasswordCriptografado',
] as const

export type CampoCadastroDbProjeto = (typeof CAMPOS_CADASTRO_DB_PROJETO)[number]

/** Fragmento SQL (colunas reais de `core.projetos`) para ler o cadastro. */
export const SELECT_CAMPOS_CADASTRO_DB =
  'db_host, db_port, db_database, db_user, db_password_criptografado'

/** Linha crua do cadastro (colunas snake_case do MySQL). */
export interface RowBrutoCadastroDb {
  db_host?: string | null
  db_port?: number | string | null
  db_database?: string | null
  db_user?: string | null
  db_password_criptografado?: string | null
}

/** Linha normalizada consumida por `classificarCadastroDbProjeto`. */
export interface CadastroDbProjetoRow {
  dbHost: string | null
  dbPort: number | string | null
  dbDatabase: string | null
  dbUser: string | null
  dbPasswordCriptografado: string | null
}

/** Resultado da classificação do cadastro de banco de um projeto. */
export type AlvoBancoProjeto =
  | { tipo: 'sem-cadastro' }
  | { tipo: 'incompleto'; camposAusentes: CampoCadastroDbProjeto[] }
  | { tipo: 'externo'; host: string; port: number; database: string; user: string }

/**
 * Convenção gerenciada — o ÚNICO ponto do motor que materializa `projeto_<id>`,
 * chamado SOMENTE quando a classificação atesta ausência total de cadastro
 * (regra da ProjectDbFactory: com cadastro, a convenção é proibida).
 */
export function databasePorConvencao(projetoId: number): string {
  return `projeto_${projetoId}`
}

/** Normaliza a linha snake_case devolvida pelo mysql2. */
export function mapearRowCadastroDb(raw: RowBrutoCadastroDb): CadastroDbProjetoRow {
  return {
    dbHost: raw.db_host ?? null,
    dbPort: raw.db_port ?? null,
    dbDatabase: raw.db_database ?? null,
    dbUser: raw.db_user ?? null,
    dbPasswordCriptografado: raw.db_password_criptografado ?? null,
  }
}

/** Mesma semântica de `preenchido` da ProjectDbFactory (trim ≠ vazio). */
function preenchido(valor: string | number | null | undefined): boolean {
  return valor !== null && valor !== undefined && String(valor).trim() !== ''
}

/**
 * Classifica o cadastro de banco de um projeto (regras da ProjectDbFactory).
 * `row === undefined` (projeto sem linha no core) conta como `sem-cadastro`.
 */
export function classificarCadastroDbProjeto(
  row: CadastroDbProjetoRow | RowBrutoCadastroDb | undefined,
): AlvoBancoProjeto {
  const config = row && ('dbHost' in row || 'db_host' in row)
    ? (('db_host' in row ? mapearRowCadastroDb(row as RowBrutoCadastroDb) : row) as CadastroDbProjetoRow)
    : undefined

  const temAlgumCampo = CAMPOS_CADASTRO_DB_PROJETO.some(
    campo => preenchido(config?.[campo]),
  )
  if (!temAlgumCampo) return { tipo: 'sem-cadastro' }

  const camposAusentes = CAMPOS_CADASTRO_DB_PROJETO.filter(
    campo => !preenchido(config?.[campo]),
  )
  if (camposAusentes.length > 0) return { tipo: 'incompleto', camposAusentes }

  return {
    tipo: 'externo',
    host: String(config!.dbHost),
    port: Number(config!.dbPort),
    database: String(config!.dbDatabase),
    user: String(config!.dbUser),
  }
}

/**
 * Erro classificado de cadastro que impede a resolução do alvo de banco no
 * motor (parcial ou externo onde a operação exigiria acesso não gerenciado).
 * Consumidores devem falhar VISÍVEL (nunca fallback silencioso).
 */
export class CadastroDbProjetoNaoResolvidoError extends Error {
  readonly codigo: 'CADASTRO_DB_PROJETO_INCOMPLETA' | 'DRYRUN_BANCO_EXTERNO'

  constructor(
    codigo: 'CADASTRO_DB_PROJETO_INCOMPLETA' | 'DRYRUN_BANCO_EXTERNO',
    message: string,
  ) {
    super(message)
    this.name = 'CadastroDbProjetoNaoResolvidoError'
    this.codigo = codigo
  }
}
