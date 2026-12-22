/**
 * Fábrica de conexões por projeto (PoC §6.1 database/projects):
 * - Cache por projetoId com invalidação por fingerprint (config change → reconnect).
 * - Ponto canônico que resolve a conexão de um projeto a partir do cadastro
 *   (`core.projetos.db_*`): tipo explícito gerenciado|externo via `resolverConexao()`.
 * - Projeto SEM nenhum campo cadastrado: convenção — credenciais MYSQL_* do env
 *   e database `projeto_<id>`.
 * - Projeto COM cadastro completo: banco externo — host/porta/database/user/senha
 *   próprios; a convenção `projeto_<id>` é PROIBIDA quando há cadastro.
 * - Cadastro parcial ou senha indescifrável ⇒ erro classificado visível
 *   (`ConfiguracaoDbProjetoError`) — nunca fallback silencioso para o MySQL local.
 * - A seleção é baseada no projeto do token (id derivado, nunca do payload).
 * - Credenciais descriptografadas em memória (AES-256-GCM) — NUNCA logadas.
 */
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
} from "@nestjs/common"
import { eq } from "drizzle-orm"
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2"
import mysql, { type Pool } from "mysql2/promise"
import { EnvService } from "../../config/env.service"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { decryptDbPassword } from "../../common/crypto/db-credentials"
import { projetos } from "../../../../../database/schema"
import { nomeDatabaseDoProjeto } from "../projetos/projetos.service"

export type ProjetoDb = MySql2Database

export interface ConexaoProjeto {
  db: ProjetoDb
  fechar(): Promise<void>
}

/**
 * Opções completas de conexão MySQL — o conector recebe tudo que precisa
 * para criar o pool, sem depender de env internally.
 */
export interface OpcoesConexao {
  host: string
  port: number
  user: string
  password: string
  database: string
}

/** Injetável para testes unitários (fake sem MySQL real). */
export type ConectorProjeto = (opcoes: OpcoesConexao) => Promise<ConexaoProjeto>

/**
 * Tipo explícito da origem do banco de um projeto:
 * - `gerenciado`: plataforma gerencia o database por convenção (`projeto_<id>`
 *   no MySQL do env MYSQL_*) — só quando NÃO há cadastro algum em core.projetos.db_*.
 * - `externo`: banco cadastrado em core.projetos.db_* (DbaaS etc.) — host/porta/
 *   database/user/senha próprios; a convenção `projeto_<id>` é proibida.
 */
export type TipoBancoProjeto = "gerenciado" | "externo"

/** Conexão resolvida pelo ponto canônico — nunca expõe senha fora de memória. */
export interface ResolucaoConexaoProjeto {
  /** Origem do banco: gerenciado (convenção) ou externo (cadastro completo). */
  tipo: TipoBancoProjeto
  opcoes: OpcoesConexao
}

/** Códigos de classificação dos defeitos de resolução de conexão. */
export const CODIGO_CONFIG_DB_INCOMPLETA = "CONFIG_DB_PROJETO_INCOMPLETA"
export const CODIGO_CREDENCIAL_DB_INVALIDA = "CREDENCIAL_DB_PROJETO_INVALIDA"

/**
 * Erro classificado e visível da resolução de conexão. Estende HttpException para
 * que o ApiExceptionFilter global produza resposta estruturada (`code` + status)
 * sem cair no caminho genérico de INTERNAL_ERROR. NUNCA inclui credenciais na mensagem.
 */
export class ConfiguracaoDbProjetoError extends HttpException {
  readonly codigo: string

  constructor(
    codigo: typeof CODIGO_CONFIG_DB_INCOMPLETA | typeof CODIGO_CREDENCIAL_DB_INVALIDA,
    message: string,
    options?: { cause?: unknown },
  ) {
    // A causa original (ex.: falha da cifra) fica no `cause` para diagnóstico;
    // o corpo HTTP carrega apenas código + mensagem — nunca credenciais.
    super({ code: codigo, message }, HttpStatus.INTERNAL_SERVER_ERROR, { cause: options?.cause })
    this.codigo = codigo
    this.name = "ConfiguracaoDbProjetoError"
  }
}

export const CONECTOR_PROJETO = Symbol("CONECTOR_PROJETO")
export const PROJECT_DB_FACTORY = Symbol("PROJECT_DB_FACTORY")

/** Conector padrão: pool mysql2 com as opções fornecidas pela factory. */
export function criarConectorPadrao(): ConectorProjeto {
  return async (opcoes: OpcoesConexao): Promise<ConexaoProjeto> => {
    const pool: Pool = mysql.createPool({
      host: opcoes.host,
      port: opcoes.port,
      user: opcoes.user,
      password: opcoes.password,
      database: opcoes.database,
      connectionLimit: 3,
      waitForConnections: true,
    })
    return {
      db: drizzle(pool, { mode: "default" }),
      fechar: () => pool.end(),
    }
  }
}

/** Configuração de conexão customizada lida do core (campos sensíveis inclusos). */
interface ProjetoConfigRow {
  dbHost: string | null
  dbPort: number | null
  dbDatabase: string | null
  dbUser: string | null
  dbPasswordCriptografado: string | null
}

/**
 * Entrada de cache: conexão ativa + fingerprint da configuração que a gerou.
 * Quando a configuração muda (ex.: rotação de senha), o fingerprint difere
 * e a conexão antiga é fechada antes de criar a nova.
 */
interface CacheEntry {
  conexao: ConexaoProjeto
  fingerprint: string
}

/** Campos do cadastro `core.projetos.db_*` usados na detecção de parcialidade. */
type CampoCadastroDb = keyof ProjetoConfigRow

@Injectable()
export class ProjectDbFactory implements OnModuleDestroy {
  private readonly logger = new Logger(ProjectDbFactory.name)
  private readonly cache = new Map<number, CacheEntry>()

  constructor(
    @Inject(CONECTOR_PROJETO) private readonly conector: ConectorProjeto,
    @Inject(CORE_DB) private readonly coreDb: CoreDb,
    private readonly env: EnvService,
  ) {}

  async obter(projeto: { id: number }): Promise<ProjetoDb> {
    const config = await this.buscarConfig(projeto.id)
    const fingerprint = this.calcularFingerprint(config)

    const existente = this.cache.get(projeto.id)
    if (existente && existente.fingerprint === fingerprint) {
      return existente.conexao.db
    }

    // Configuração mudou ou primeira vez — fechar conexão antiga se existir.
    if (existente) {
      this.logger.log(`Configuração MySQL do projeto ${projeto.id} alterada — reconectando`)
      await existente.conexao.fechar().catch(() => undefined)
    }

    const resolucao = this.resolverConexao(config, projeto.id)
    const conexao = await this.conector(resolucao.opcoes)
    this.cache.set(projeto.id, { conexao, fingerprint })
    return conexao.db
  }

  /**
   * Fecha todas as conexões em cache (chamado no shutdown do módulo).
   */
  async onModuleDestroy(): Promise<void> {
    for (const entry of this.cache.values()) {
      await entry.conexao.fechar().catch(() => undefined)
    }
    this.cache.clear()
  }

  /**
   * Busca os campos de cadastro (`core.projetos.db_*`) do projeto no core.
   * Retorna undefined se o projeto não existir ⇒ convenção gerenciada
   * (só sem cadastro algum; cadastro parcial ⇒ erro classificado em resolverConexao).
   */
  private async buscarConfig(projetoId: number): Promise<ProjetoConfigRow | undefined> {
    const linhas = await this.coreDb
      .select({
        dbHost: projetos.dbHost,
        dbPort: projetos.dbPort,
        dbDatabase: projetos.dbDatabase,
        dbUser: projetos.dbUser,
        dbPasswordCriptografado: projetos.dbPasswordCriptografado,
      })
      .from(projetos)
      .where(eq(projetos.id, projetoId))
      .limit(1)
    return linhas.at(0)
  }

  /**
   * Ponto canônico de resolução da conexão de um projeto a partir do cadastro
   * (`core.projetos.db_*`). Regras:
   * - Sem nenhum campo cadastrado ⇒ `gerenciado`: convenção (env + `projeto_<id>`).
   * - Cadastro completo ⇒ `externo`: valores próprios com senha descriptografada.
   * - Cadastro parcial ou senha indescifrável ⇒ erro classificado visível;
   *   NUNCA fallback silencioso para o MySQL local quando há cadastro.
   *
   * A senha é descriptografada em memória apenas quando necessária e nunca logada.
   */
  resolverConexao(config: ProjetoConfigRow | undefined, projetoId: number): ResolucaoConexaoProjeto {
    if (!this.temAlgumCampoCadastrado(config)) {
      // Convenção legítima SOMENTE sem cadastro algum: credenciais do env + projeto_<id>.
      return {
        tipo: "gerenciado",
        opcoes: {
          host: this.env.mysqlHost,
          port: this.env.mysqlPort,
          user: this.env.mysqlUser,
          password: this.env.mysqlPassword,
          database: nomeDatabaseDoProjeto(projetoId),
        },
      }
    }

    const incompletos = CAMPOS_CADASTRO_DB.filter((campo) => !preenchido(config![campo]))
    if (incompletos.length > 0) {
      throw new ConfiguracaoDbProjetoError(
        CODIGO_CONFIG_DB_INCOMPLETA,
        `Cadastro de banco do projeto ${projetoId} está incompleto — campos ausentes: ${incompletos.join(", ")}. ` +
          "Preencha todos os campos ou remova o cadastro; a convenção projeto_<id> não se aplica quando há cadastro.",
      )
    }

    let senha: string
    try {
      senha = decryptDbPassword(config!.dbPasswordCriptografado!)
    } catch (causa) {
      // Decifragem impossível ⇒ erro visível classificado, jamais fallback silencioso.
      throw new ConfiguracaoDbProjetoError(
        CODIGO_CREDENCIAL_DB_INVALIDA,
        `Credencial do banco do projeto ${projetoId} inválida ou indescifrável — verifique DB_CREDENTIALS_ENCRYPTION_KEY e o valor cadastrado.`,
        { cause: causa },
      )
    }

    return {
      tipo: "externo",
      opcoes: {
        host: config!.dbHost!,
        port: config!.dbPort!,
        user: config!.dbUser!,
        password: senha,
        database: config!.dbDatabase!,
      },
    }
  }

  /** Há ao menos um campo de cadastro preenchido? (parcial conta como presente). */
  private temAlgumCampoCadastrado(config: ProjetoConfigRow | undefined): boolean {
    if (!config) return false
    return CAMPOS_CADASTRO_DB.some((campo) => preenchido(config[campo]))
  }

  /**
   * Configuração customizada é considerada completa quando TODOS os campos
   * estão preenchidos. Parcial ⇒ erro classificado no ponto de resolução
   * (`resolverConexao`) — nunca fallback silencioso com cadastro presente.
   */
  private temConfigCustomizada(config: ProjetoConfigRow | undefined): boolean {
    if (!config) return false
    return CAMPOS_CADASTRO_DB.every((campo) => preenchido(config[campo]))
  }

  /**
   * Fingerprint da configuração — usado para detectar mudanças.
   * Inclui a senha CRIPTOGRAFADA (não a descriptografada) para segurança.
   * Nunca logar este valor em produção (contém hash da senha).
   */
  private calcularFingerprint(config: ProjetoConfigRow | undefined): string {
    if (!this.temAlgumCampoCadastrado(config)) {
      return "default"
    }
    // Fingerprint baseado nos campos cadastrados — muda quando qualquer campo é alterado.
    return CAMPOS_CADASTRO_DB.map((campo) => String(config![campo] ?? "")).join("|")
  }
}

/** Campos do cadastro `core.projetos.db_*` que definem completo|parcial. */
const CAMPOS_CADASTRO_DB: readonly CampoCadastroDb[] = [
  "dbHost",
  "dbPort",
  "dbDatabase",
  "dbUser",
  "dbPasswordCriptografado",
]

function preenchido(valor: string | number | null): boolean {
  return valor !== null && valor !== undefined && String(valor).trim() !== ""
}
