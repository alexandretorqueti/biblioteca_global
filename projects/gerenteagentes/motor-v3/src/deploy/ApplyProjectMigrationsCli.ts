import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import mysql, { type RowDataPacket } from 'mysql2/promise'
import { drizzle } from 'drizzle-orm/mysql2'
import { migrate } from 'drizzle-orm/mysql2/migrator'
import {
  classificarCadastroDbProjeto,
  databasePorConvencao,
  SELECT_CAMPOS_CADASTRO_DB,
} from './ProjectDbResolution.js'

interface ProjectRow extends RowDataPacket {
  id: number
  slug: string
  db_host: string | null
  db_port: number | null
  db_database: string | null
  db_user: string | null
  db_password_criptografado: string | null
}
interface CountRow extends RowDataPacket { total: number | string }
interface LockRow extends RowDataPacket { acquired: number | string }

const slugIsSafe = (slug: string): boolean => /^[a-z][a-z0-9-]*$/.test(slug)

function repositoryRoot(): string {
  const candidates = [process.env.MOTOR_REPO_ROOT_CONTAINER, process.env.REPO_PATH, '/data/workspace/projects/codigofonte/biblioteca-global', '/app']
    .filter((candidate): candidate is string => Boolean(candidate))
  const root = candidates.find(candidate => existsSync(resolve(candidate, 'package.json')))
  if (!root) throw new Error('Raiz do repositório não encontrada para migrations de projetos')
  return root
}

async function migrationCount(connection: mysql.Connection): Promise<number> {
  const [tables] = await connection.query<CountRow[]>(
    `SELECT COUNT(*) AS total FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '__drizzle_migrations'`,
  )
  if (Number(tables[0]?.total ?? 0) === 0) return 0
  const [migrations] = await connection.query<CountRow[]>('SELECT COUNT(*) AS total FROM __drizzle_migrations')
  return Number(migrations[0]?.total ?? 0)
}

/** Resultado auditável de uma rodada de migrations dos projetos ativos. */
export interface ResultadoMigrationsProjetos {
  /** Projetos gerenciados (sem cadastro) com journal presente que rodaram migrate. */
  aplicados: string[]
  /** `projects/<slug>/migrations` sem journal — nada a aplicar (comportamento legado). */
  semJournal: string[]
  /** Cadastro externo completo: skip classificado VISÍVEL (motor não altera banco externo). */
  skipsExternos: string[]
  /** Cadastro parcial: erro de cadastro, visível; bloqueia o exit code. */
  falhasCadastro: string[]
}

/**
 * Loop canônico de migrations dos projetos ativos. O alvo de banco de cada
 * projeto vem da classificação do cadastro `core.projetos.db_*` (regras da
 * ProjectDbFactory — ponto único via `classificarCadastroDbProjeto`):
 * - sem cadastro ⇒ convenção gerenciada `databasePorConvencao(id)` (igual ao
 *   comportamento histórico do CLI);
 * - cadastro completo (externo) ⇒ SKIP classificado visível: aplicar migrations
 *   em banco externo exige decisão explícita (incidente 2026-12-22: aplicar em
 *   `projeto_<id>` enquanto o runtime consulta o externo produziu
 *   falso-consistente);
 * - cadastro parcial ⇒ falha visível por projeto (nunca fallback silencioso
 *   para a convenção quando há cadastro); a rodada continua nos demais
 *   projetos e o chamador sai com exit code 1.
 */
export async function aplicarMigrationsProjetosAtivos(
  core: mysql.Connection,
  root: string,
  deps: {
    conectar: (options: mysql.ConnectionOptions) => Promise<mysql.Connection>
    aplicarMigrations: (connection: mysql.Connection, migrationsFolder: string) => Promise<void>
    contarMigrations: (connection: mysql.Connection) => Promise<number>
    existeArquivo?: (caminho: string) => boolean
    log?: (line: string) => void
    erro?: (line: string) => void
  } = {
    conectar: options => mysql.createConnection(options),
    aplicarMigrations: async (connection, migrationsFolder) => {
      await migrate(drizzle(connection), { migrationsFolder })
    },
    contarMigrations: connection => migrationCount(connection),
  },
): Promise<ResultadoMigrationsProjetos> {
  const existeArquivo = deps.existeArquivo ?? (existsSync as (caminho: string) => boolean)
  const log = deps.log ?? ((line: string) => console.log(line))
  const erro = deps.erro ?? ((line: string) => console.error(line))
  const resultado: ResultadoMigrationsProjetos = {
    aplicados: [],
    semJournal: [],
    skipsExternos: [],
    falhasCadastro: [],
  }

  const [lockRows] = await core.query<LockRow[]>("SELECT GET_LOCK('motor:project-migrations', 60) AS acquired")
  if (Number(lockRows[0]?.acquired ?? 0) !== 1) throw new Error('Não foi possível obter lock para migrations de projetos')
  try {
    const [projects] = await core.query<ProjectRow[]>(
      `SELECT id, slug, ${SELECT_CAMPOS_CADASTRO_DB} FROM projetos WHERE ativo = 1 ORDER BY id`,
    )
    for (const project of projects) {
      const id = Number(project.id)
      const slug = String(project.slug)
      if (!Number.isInteger(id) || id <= 0 || !slugIsSafe(slug)) throw new Error(`Projeto inválido para migration: id=${project.id} slug=${project.slug}`)
      const migrationsFolder = resolve(root, 'projects', slug, 'migrations')
      if (!existeArquivo(resolve(migrationsFolder, 'meta', '_journal.json'))) {
        resultado.semJournal.push(slug)
        continue
      }
      const alvo = classificarCadastroDbProjeto(project)
      if (alvo.tipo === 'incompleto') {
        resultado.falhasCadastro.push(slug)
        erro(
          `[Motor v3] ERRO [cadastro-db-incompleto] projeto ${slug} (id ${id}): cadastro de banco em core.projetos está incompleto — ` +
          `campos ausentes: ${alvo.camposAusentes.join(', ')}. A convenção projeto_<id> NÃO se aplica quando há cadastro; ` +
          'preencha todos os campos ou remova o cadastro. Migrations NÃO aplicadas para este projeto.',
        )
        continue
      }
      if (alvo.tipo === 'externo') {
        resultado.skipsExternos.push(slug)
        log(
          `[Motor v3] SKIP [banco-externo] projeto ${slug} (id ${id}): cadastro externo ${alvo.host}:${alvo.port}/${alvo.database} — ` +
          'o motor NÃO aplica migrations em banco externo (a convenção projeto_<id> não representa o runtime; aplicar exige decisão explícita).',
        )
        continue
      }
      const database = databasePorConvencao(id)
      const connection = await deps.conectar({
        host: process.env.MYSQL_HOST || 'host.docker.internal',
        port: Number(process.env.MYSQL_PORT || 3308),
        user: 'root',
        password: process.env.MYSQL_ROOT_PASSWORD,
        database,
      })
      try {
        const before = await deps.contarMigrations(connection)
        await deps.aplicarMigrations(connection, migrationsFolder)
        const after = await deps.contarMigrations(connection)
        resultado.aplicados.push(slug)
        log(`[Motor v3] Migrations do projeto ${slug} (${database}): ${after - before} aplicada(s), ${after} total`)
      } finally {
        await connection.end()
      }
    }
    return resultado
  } finally {
    await core.query("SELECT RELEASE_LOCK('motor:project-migrations')").catch(() => undefined)
  }
}

async function main(): Promise<void> {
  const host = process.env.MYSQL_HOST || 'host.docker.internal'
  const port = Number(process.env.MYSQL_PORT || 3308)
  const password = process.env.MYSQL_ROOT_PASSWORD
  const coreDatabase = process.env.MYSQL_DATABASE || 'core'
  if (!password) throw new Error('MYSQL_ROOT_PASSWORD ausente para aplicar migrations de projetos')

  const core = await mysql.createConnection({ host, port, user: 'root', password, database: coreDatabase })
  try {
    const root = repositoryRoot()
    const resultado = await aplicarMigrationsProjetosAtivos(core, root)
    console.log(
      `[Motor v3] Resumo migrations de projetos: ${resultado.aplicados.length} aplicado(s), ` +
      `${resultado.skipsExternos.length} skip banco-externo` +
      (resultado.skipsExternos.length > 0 ? ` (${resultado.skipsExternos.join(', ')})` : '') +
      `, ${resultado.falhasCadastro.length} falha cadastro-db` +
      (resultado.falhasCadastro.length > 0 ? ` (${resultado.falhasCadastro.join(', ')})` : ''),
    )
    if (resultado.falhasCadastro.length > 0) {
      throw new Error(
        `Cadastro de banco incompleto em ${resultado.falhasCadastro.length} projeto(s): ` +
        `${resultado.falhasCadastro.join(', ')} — resolver core.projetos.db_* antes do deploy`,
      )
    }
  } finally {
    await core.end()
  }
}

// Guarda de entry point (padrão de db/bootstrap.ts): o script principal roda
// quando invocado como CLI — inclusive com caminho relativo, como faz
// deploy-blue-green.sh (`node projects/.../dist/deploy/ApplyProjectMigrationsCli.js`,
// ~linha 789; contrato preservado) — mas NUNCA quando importado por testes.
const executadoComoCli =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (executadoComoCli) {
  main().catch(error => {
    console.error('[Motor v3] Falha ao aplicar migrations de projetos:', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
