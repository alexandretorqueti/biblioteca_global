import { createHash } from 'node:crypto'
import { exec } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { gzip as gzipCallback } from 'node:zlib'
import mysql from 'mysql2/promise'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { assertSafeNpmDirectory } from '../shared/worktreeGuard.js'
import { MigrationDryRunError, MigrationDryRunExecutor, MigrationWatermarkError } from '../migrations/MigrationDryRunExecutor.js'
import {
  CadastroDbProjetoNaoResolvidoError,
  classificarCadastroDbProjeto,
  databasePorConvencao,
  SELECT_CAMPOS_CADASTRO_DB,
  type AlvoBancoProjeto,
  type RowBrutoCadastroDb,
} from '../deploy/ProjectDbResolution.js'

const execAsync = promisify(exec)
const gzipAsync = promisify(gzipCallback)
// O monorepo da Biblioteca Global leva >5min no suite completo; timeouts curtos
// matavam o processo e o gate falhava sem nenhuma falha de teste registrada
// (incidente task-p6-929). Configuráveis via env para outros projetos.
const GATE_BUILD_TIMEOUT_MS = Number(process.env.MOTOR_TEST_GATE_BUILD_TIMEOUT_MS || 900_000)
const GATE_TEST_TIMEOUT_MS = Number(process.env.MOTOR_TEST_GATE_TEST_TIMEOUT_MS || 1_800_000)
const ANSI = /\u001b\[[0-9;]*m/g

export type TestRunPhase = 'baseline' | 'post_dev' | 'rework' | 'monitor_recovery' | 'pre_deploy'
export type FailureClassification = 'unclassified' | 'new' | 'pre_existing' | 'resolved' | 'worsened' | 'flaky_or_inconclusive'

export interface TestFailureRecord {
  fingerprint: string
  suite: string
  testCase?: string
  errorType?: string
  normalizedMessage: string
  sourceFile?: string
  sourceLine?: number
  rawExcerpt: string
  occurrenceCount: number
  classification: FailureClassification
}

export interface TestRunResult {
  id: number
  phase: TestRunPhase
  status: 'passed' | 'failed' | 'inconclusive'
  comparisonStatus: 'not_compared' | 'no_regression' | 'regression' | 'inconclusive'
  exitCode: number
  failures: TestFailureRecord[]
  newFailures: TestFailureRecord[]
  preExistingFailures: TestFailureRecord[]
  resolvedFailures: TestFailureRecord[]
  stdout: string
  stderr: string
}

export interface TestGateInput {
  projectId: number
  taskDatabaseId: number
  subtaskId?: number
  phase: TestRunPhase
  baselineRunId?: number
  commitSha: string
  baseCommitSha?: string
  branchName: string
  workspacePath: string
  buildCommand: string
  testCommand: string
  /**
   * Identidade do estado validado do worktree (bloqueio 5378): sha1 do
   * `git diff HEAD --binary` + manifesto de untracked. Quando presente, entra
   * na chave lógica do job e no dedupe vivo — gates rework da mesma execução
   * com worktrees distintos deixam de colidir na mesma chave.
   */
  workspaceStateFingerprint?: string
}

interface FailureRow extends RowDataPacket {
  fingerprint: string
  suite: string
  test_case: string | null
  error_type: string | null
  normalized_message: string
  source_file: string | null
  source_line: number | null
  raw_excerpt: string | null
  occurrence_count: number
}

interface FailureComparison {
  current: TestFailureRecord[]
  newFailures: TestFailureRecord[]
  preExistingFailures: TestFailureRecord[]
  resolvedFailures: TestFailureRecord[]
}

export class TestGateService {
  private static readonly workspaceRuns = new Map<string, Promise<void>>()

  constructor(private readonly pool: Pool) {}

  async run(input: TestGateInput): Promise<TestRunResult> {
    const workspaceKey = resolve(input.workspacePath)
    const previous = TestGateService.workspaceRuns.get(workspaceKey) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolveRun => { release = resolveRun })
    const queued = previous.catch(() => undefined).then(() => current)
    TestGateService.workspaceRuns.set(workspaceKey, queued)
    await previous.catch(() => undefined)
    try {
      return await this.runExclusive(input)
    } finally {
      release()
      if (TestGateService.workspaceRuns.get(workspaceKey) === queued) {
        TestGateService.workspaceRuns.delete(workspaceKey)
      }
    }
  }

  /** Mantém build/test destrutivos (como npm ci) exclusivos por worktree. */
  protected async runExclusive(input: TestGateInput): Promise<TestRunResult> {
    const startedAt = new Date()
    const environment = await this.environment(input.workspacePath, input.buildCommand, input.testCommand)
    if (input.phase === 'baseline') {
      const reused = await this.reuseBaseline(input, environment.fingerprint)
      if (reused) return reused
    }
    // Dry-run de migrations: valida SQL adicionado em tabelas scratch antes de build/test.
    // Somente em pre_deploy e quando há baseCommitSha distinto do commitSha.
    // O dry-run roda no BANCO DO PROJETO, não no pool do motor — incidente
    // tarefa 1023 (2026-10-22): ALTER TABLE sobre tabela criada em migration
    // anterior falhava com errno 1146 porque a estrutura real só existe no
    // banco do projeto (o mesmo alvo do ApplyProjectMigrationsCli).
    if (input.phase === 'pre_deploy' && input.baseCommitSha && input.baseCommitSha !== input.commitSha) {
      // Cadastro de banco (core.projetos.db_*, tarefa cadastro-banco-projeto-canonical-1):
      // com cadastro EXTERNO o dry-run não roda contra a convenção projeto_<id>
      // porque ela não é o banco do runtime — seria o falso-consistente que
      // quebrou a tela de prestadores (2026-12-22). Skip classificado VISÍVEL,
      // espelhando o SKIP do ApplyProjectMigrationsCli (o motor não altera
      // banco externo sem decisão explícita); cadastro parcial falha o gate.
      const alvo = await this.dryRunTargetPool(input.projectId)
      if ('skipExterno' in alvo) {
        // Linha de skip já emitida em dryRunTargetPool; build/test seguem normalmente.
      } else if ('falhaCadastro' in alvo) {
        return this.failWithCadastroDbError(input, alvo.motivo, startedAt, environment)
      } else {
        const dryRunTarget = alvo
        try {
          // O banco alvo do dry-run segue o PROJETO DA MIGRATION (slug do
          // diretório projects/<slug>), não o projeto da tarefa do gate
          // (incidente tarefa 1097, 2026-11-20: tarefa do projeto
          // biblioteca-global — banco projeto_1 vazio — adicionou migration do
          // projeto gerenteagentes, cujo banco real é projeto_640; sem o
          // resolver o modo diferencial falhava 1146 e o fallback de cadeia
          // completa simulava o alvo errado).
          const dryRun = new MigrationDryRunExecutor(
            dryRunTarget.pool,
            input.taskDatabaseId,
            projectSlug => this.dryRunPoolForProjectSlug(projectSlug),
          )
          await dryRun.execute(input.workspacePath, input.baseCommitSha)
        } catch (error) {
          if (error instanceof MigrationDryRunError) {
            return this.failWithMigrationDryRunError(input, error, startedAt, environment)
          }
          if (error instanceof MigrationWatermarkError) {
            return this.failWithMigrationWatermarkError(input, error, startedAt, environment)
          }
          if (error instanceof CadastroDbProjetoNaoResolvidoError) {
            return this.failWithCadastroDbError(input, error.message, startedAt, environment)
          }
          throw error
        } finally {
          if (dryRunTarget.owned) await dryRunTarget.pool.end().catch(() => undefined)
        }
      }
    }
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    // Guarda anti-violação de worktree (incidente 2026-12-03): buildCommand e
    // testCommand rodam com cwd no workspace do gate; se for a pasta base ou
    // tiver node_modules simbólico apontando para fora (ex.: symlink para a
    // base), o npm do gate destrói o destino. Recusa ANTES do spawn — o erro
    // tipado propaga como falha do job (nunca silencioso).
    await assertSafeNpmDirectory(input.workspacePath, { command: `${input.buildCommand} (gate ${input.phase})` })
    try {
      const build = await execAsync(input.buildCommand, { cwd: input.workspacePath, timeout: GATE_BUILD_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 })
      stdout += build.stdout
      stderr += build.stderr
      const tests = await execAsync(input.testCommand, { cwd: input.workspacePath, timeout: GATE_TEST_TIMEOUT_MS, maxBuffer: 30 * 1024 * 1024 })
      stdout += tests.stdout
      stderr += tests.stderr
    } catch (error: any) {
      exitCode = Number(error?.code) || 1
      stdout += String(error?.stdout ?? '')
      stderr += String(error?.stderr ?? error?.message ?? '')
    }

    const failures = this.parseFailures(`${stdout}\n${stderr}`)
    let status: TestRunResult['status'] = exitCode === 0 ? 'passed' : 'failed'
    const baseline = input.baselineRunId ? await this.failuresForRun(input.baselineRunId) : []
    // A branch de integração é exclusiva da tarefa, então não verificamos se o ambiente mudou.
    // Integrações anteriores da mesma tarefa podem ter alterado o ambiente sem afetar a comparação.
    let compared = this.compare(failures, baseline, Boolean(input.baselineRunId))
    if (input.baselineRunId && compared.newFailures.length > 0 && Number(process.env.MOTOR_TEST_FLAKY_RETRIES ?? 1) > 0) {
      const confirmation = await this.confirmFailures(input)
      const confirmed = new Set(confirmation.map(failure => failure.fingerprint))
      const unstable = compared.newFailures.filter(failure => !confirmed.has(failure.fingerprint))
      if (unstable.length > 0) {
        for (const failure of unstable) failure.classification = 'flaky_or_inconclusive'
        compared = {
          ...compared,
          newFailures: compared.newFailures.filter(failure => confirmed.has(failure.fingerprint)),
        }
        status = 'inconclusive'
      }
    }
    // Incidente task-p2-1175/s1710 (2026-12-02): falha nova NÃO reproduzida na
    // reexecução de confirmação gerava comparisonStatus 'inconclusive', e o
    // consumer terminalizava a subtarefa (retryableByDeveloper=false) mesmo sem
    // nenhuma regressão confirmada — dois workers gêmeos no mesmo worktree
    // contaminaram um teste com "Cannot find module 'rxjs/operators'" e a
    // subtarefa morreu em falha terminal embora o gate paralelo estivesse
    // verde. O status comparativo passa a derivar apenas das falhas novas
    // CONFIRMADAS: >0 → 'regression' (rework retryable do DEV); 0 →
    // 'no_regression'. A evidência do flake permanece em test_runs.status=
    // 'inconclusive' e nas falhas classificadas 'flaky_or_inconclusive'.
    const comparisonStatus = this.deriveComparisonStatus(Boolean(input.baselineRunId), compared.newFailures.length)
    const finishedAt = new Date()
    const summary = this.summary(`${stdout}\n${stderr}`)
    const [inserted] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO test_runs
        (projeto_id, tarefa_id, subtarefa_id, phase, baseline_run_id, commit_sha, base_commit_sha,
         branch_name, workspace_path, build_command, test_command, environment_fingerprint,
         environment_json, node_version, started_at, finished_at, exit_code, status,
         comparison_status, passed_count, failed_count, stdout, stderr)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [input.projectId, input.taskDatabaseId, input.subtaskId ?? null, input.phase, input.baselineRunId ?? null,
        input.commitSha, input.baseCommitSha ?? null, input.branchName, input.workspacePath,
        input.buildCommand, input.testCommand, environment.fingerprint, JSON.stringify(environment.evidence), process.version,
        startedAt, finishedAt, exitCode, status, comparisonStatus, summary.passed, summary.failed,
        this.summaryLog(stdout), this.summaryLog(stderr)],
    )
    const runId = inserted.insertId
    try {
      const artifacts = await this.persistArtifacts(runId, stdout, stderr)
      await this.pool.execute(
        'UPDATE test_runs SET stdout_artifact_path=?, stderr_artifact_path=? WHERE id=?',
        [artifacts.stdout, artifacts.stderr, runId],
      )
    } catch {
      // Falha no armazenamento do artefato não pode apagar o resultado do
      // gate; o resumo permanece no banco e o deploy continua obedecendo-o.
    }
    const all = [...compared.current, ...compared.resolvedFailures]
    for (const failure of all) await this.insertFailure(runId, failure)
    return {
      id: runId, phase: input.phase, status, comparisonStatus, exitCode,
      failures: compared.current, newFailures: compared.newFailures,
      preExistingFailures: compared.preExistingFailures, resolvedFailures: compared.resolvedFailures,
      stdout, stderr,
    }
  }

  /**
   * Resolve o pool alvo do dry-run de migrations a partir do banco do projeto,
   * ALINHADO AO RESOLUTOR CANÔNICO (ProjectDbFactory.resolverConexao, tarefa
   * cadastro-banco-projeto-canonical-1): o cadastro `core.projetos.db_*` é
   * classificado primeiro; a convenção `projeto_<id>` só vale quando NÃO há
   * cadastro algum.
   *
   * Resultados:
   * - `{ pool, owned }` — pool onde o dry-run roda (convenção gerenciada ou,
   *   no legado sem mapeamento/banco não provisionado, o pool do motor);
   * - `{ skipExterno: true, motivo }` — projeto com cadastro externo completo:
   *   o dry-run NÃO roda (rodar contra projeto_<id> seria falso-consistente —
   *   foi exatamente o que quebrou a tela de prestadores em 2026-12-22) e o
   *   skip é VISÍVEL (console + retorno discriminado);
   * - `{ falhaCadastro: true, motivo }` — cadastro parcial: gate reprovado com
   *   falha registrada (nunca fallback silencioso para a convenção).
   *
   * Incidente tarefa 1023 (2026-10-22): o dry-run usava o pool do motor
   * (projeto_640). `lembretes` (criada na 0000, já aplicada no banco do
   * projeto) não existe lá; o clone tolerou a ausência e o `ALTER TABLE`
   * reescrito para scratch falhou com errno 1146 — reprovação falsa de uma
   * migration válida. Migrations só com CREATE TABLE passavam por acidente,
   * o que manteve o bug latente até o primeiro ALTER.
   *
   * Sem mapeamento (plataforma_projeto_id nulo) ou banco ainda não
   * provisionado: mantém o pool do motor (comportamento legado — o dry-run
   * continua validando a sintaxe dos CREATE TABLE).
   */
  protected async dryRunTargetPool(
    projectId: number,
  ): Promise<{ pool: Pool; owned: boolean } | { skipExterno: true; motivo: string } | { falhaCadastro: true; motivo: string }> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT plataforma_projeto_id FROM projetos_captados WHERE id = ?', [projectId],
    )
    const plataformaProjetoId = Number(rows[0]?.['plataforma_projeto_id'] ?? 0)
    if (!Number.isInteger(plataformaProjetoId) || plataformaProjetoId <= 0) {
      return { pool: this.pool, owned: false }
    }
    const cadastro = await this.classificarCadastroDbPlataforma(plataformaProjetoId)
    if (cadastro && cadastro.tipo === 'externo') {
      const motivo =
        `projeto ${projectId} (plataforma ${plataformaProjetoId}) tem cadastro de banco EXTERNO ` +
        `${cadastro.host}:${cadastro.port}/${cadastro.database} em core.projetos.db_* — o dry-run de migrations ` +
        `NÃO roda contra a convenção ${databasePorConvencao(plataformaProjetoId)} porque ela não é o banco do runtime; ` +
        'validar/aplicar em banco externo exige decisão explícita (mesma regra do ApplyProjectMigrationsCli).'
      console.log(`[TestGateService] dry-run de migrations: [skip:banco-externo] ${motivo}`)
      return { skipExterno: true, motivo }
    }
    if (cadastro && cadastro.tipo === 'incompleto') {
      return {
        falhaCadastro: true,
        motivo:
          `Cadastro de banco do projeto ${plataformaProjetoId} (core.projetos) está incompleto — campos ausentes: ` +
          `${cadastro.camposAusentes.join(', ')}. A convenção ${databasePorConvencao(plataformaProjetoId)} não se aplica ` +
          'quando há cadastro; preencha todos os campos ou remova o cadastro.',
      }
    }
    return (await this.poolProjetoPorConvencao(plataformaProjetoId)) ?? { pool: this.pool, owned: false }
  }

  /**
   * Lê e classifica o cadastro `core.projetos.db_*` do projeto de plataforma
   * (mesmas regras da ProjectDbFactory via `classificarCadastroDbProjeto`).
   * `core` ilegível (permissão/schema ausente em ambientes sem o core na
   * mesma instância) ⇒ `null` com warning VISÍVEL: mantém o comportamento
   * legado de convenção em vez de travar o gate por limitação de ambiente.
   */
  private async classificarCadastroDbPlataforma(
    plataformaProjetoId: number,
  ): Promise<AlvoBancoProjeto | null> {
    const coreDatabase = process.env.MOTOR_CORE_DATABASE || 'core'
    interface RowCadastroDb extends RowDataPacket, RowBrutoCadastroDb {}
    try {
      const [rows] = await this.pool.query<RowCadastroDb[]>(
        `SELECT ${SELECT_CAMPOS_CADASTRO_DB} FROM \`${coreDatabase}\`.projetos WHERE id = ?`,
        [plataformaProjetoId],
      )
      return classificarCadastroDbProjeto(rows[0])
    } catch (error) {
      console.warn(
        `[TestGateService] [aviso:core-ilegivel] não foi possível ler o cadastro de banco em ` +
        `${coreDatabase}.projetos para o projeto ${plataformaProjetoId} ` +
        `(${error instanceof Error ? error.message.slice(0, 200) : String(error)}) — ` +
        'mantendo a convenção legado para o dry-run; se este projeto tem cadastro externo, ' +
        'o dry-run precisa ser revalidado num ambiente com acesso ao core.',
      )
      return null
    }
  }

  /** Pool do banco gerenciado por convenção (`projeto_<id>`); null se ainda não provisionado. */
  private async poolProjetoPorConvencao(plataformaProjetoId: number): Promise<{ pool: Pool; owned: boolean } | null> {
    const database = databasePorConvencao(plataformaProjetoId)
    const [schemas] = await this.pool.query<RowDataPacket[]>(
      'SELECT SCHEMA_NAME FROM information_schema.schemata WHERE SCHEMA_NAME = ?', [database],
    )
    if (schemas.length === 0) return null
    const pool = mysql.createPool({
      host: process.env.MOTOR_MYSQL_HOST || process.env.MYSQL_HOST || 'host.docker.internal',
      port: Number(process.env.MOTOR_MYSQL_PORT || process.env.MYSQL_PORT || 3308),
      user: process.env.MOTOR_MYSQL_USER || process.env.MYSQL_USER || 'biblioteca',
      password: process.env.MOTOR_MYSQL_PASSWORD || process.env.MYSQL_PASSWORD || '',
      database,
      charset: 'utf8mb4',
      connectionLimit: 2,
    })
    return { pool, owned: true }
  }

  /**
   * Resolve o banco alvo do dry-run pelo SLUG do projeto da migration
   * (diretório projects/<slug>), para o projectPoolResolver do
   * MigrationDryRunExecutor. Sem mapeamento (slug desconhecido ou
   * plataforma_projeto_id nulo) ou banco ainda não provisionado → null: o
   * executor mantém o pool do construtor (comportamento legado).
   *
   * Alinhamento ao resolutor (cadastro-banco-projeto-canonical-1): projeto da
   * migration com cadastro EXTERNO ou PARCIAL não pode ser validado contra
   * alvo errado — lança `CadastroDbProjetoNaoResolvidoError` (falha visível,
   * registrada como falha do gate pelo runExclusive) em vez de devolver null
   * (null silenciosamente simulava no pool do motor = falso-consistente).
   */
  protected async dryRunPoolForProjectSlug(projectSlug: string): Promise<{ pool: Pool; owned: boolean } | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT plataforma_projeto_id FROM projetos_captados WHERE slug = ?', [projectSlug],
    )
    const plataformaProjetoId = Number(rows[0]?.['plataforma_projeto_id'] ?? 0)
    if (!Number.isInteger(plataformaProjetoId) || plataformaProjetoId <= 0) return null
    const cadastro = await this.classificarCadastroDbPlataforma(plataformaProjetoId)
    if (cadastro && cadastro.tipo === 'externo') {
      throw new CadastroDbProjetoNaoResolvidoError(
        'DRYRUN_BANCO_EXTERNO',
        `dry-run de migrations abortado: o projeto da migration '${projectSlug}' (plataforma ${plataformaProjetoId}) ` +
        `tem cadastro de banco EXTERNO ${cadastro.host}:${cadastro.port}/${cadastro.database} em core.projetos.db_*. ` +
        `O motor não valida nem aplica migrations contra a convenção ${databasePorConvencao(plataformaProjetoId)} ` +
        '(não é o banco do runtime); validar um banco externo exige decisão explícita.',
      )
    }
    if (cadastro && cadastro.tipo === 'incompleto') {
      throw new CadastroDbProjetoNaoResolvidoError(
        'CADASTRO_DB_PROJETO_INCOMPLETA',
        `dry-run de migrations abortado: cadastro de banco do projeto da migration '${projectSlug}' ` +
        `(plataforma ${plataformaProjetoId}) está incompleto em core.projetos — campos ausentes: ` +
        `${cadastro.camposAusentes.join(', ')}. Preencha todos os campos ou remova o cadastro; ` +
        'a convenção projeto_<id> não se aplica quando há cadastro.',
      )
    }
    return this.poolProjetoPorConvencao(plataformaProjetoId)
  }

  async failuresForRun(runId: number): Promise<TestFailureRecord[]> {
    const [rows] = await this.pool.query<FailureRow[]>(
      `SELECT fingerprint, suite, test_case, error_type, normalized_message, source_file,
              source_line, raw_excerpt, occurrence_count
         FROM test_failures WHERE test_run_id = ?`, [runId],
    )
    return rows.map(row => ({
      fingerprint: row.fingerprint, suite: row.suite,
      ...(row.test_case ? { testCase: row.test_case } : {}),
      ...(row.error_type ? { errorType: row.error_type } : {}),
      normalizedMessage: row.normalized_message,
      ...(row.source_file ? { sourceFile: row.source_file } : {}),
      ...(row.source_line ? { sourceLine: Number(row.source_line) } : {}),
      rawExcerpt: row.raw_excerpt ?? '', occurrenceCount: Number(row.occurrence_count), classification: 'unclassified',
    }))
  }

  /**
   * Falha estruturada e durável para cadastro de banco inválido no dry-run
   * (parcial, ou projeto da migration externo/incompleto encontrado pelo
   * resolver de slug). Registra um test_run com falha classificada — o gate
   * reprova VISÍVEL em vez de validar contra alvo errado ou passar em silêncio
   * (regra cadastro-banco-projeto-canonical-1: nunca fallback silencioso).
   */
  private async failWithCadastroDbError(
    input: TestGateInput,
    motivo: string,
    startedAt: Date,
    environment: { fingerprint: string; evidence: Record<string, unknown> },
  ): Promise<TestRunResult> {
    const failure: TestFailureRecord = {
      fingerprint: createHash('sha256')
        .update(`migration-cadastro-db|${input.projectId}|${motivo}`)
        .digest('hex'),
      suite: 'migration-dry-run/cadastro-db-projeto',
      testCase: `projeto ${input.projectId}`,
      errorType: 'CadastroDbProjetoInvalidoError',
      normalizedMessage: motivo.slice(0, 2000),
      sourceFile: 'apps/api/src/modules/crud/project-db.factory.ts',
      sourceLine: 0,
      rawExcerpt: motivo.slice(0, 4000),
      occurrenceCount: 1,
      classification: 'new',
    }
    return this.recordMigrationGateFailure(input, [failure], motivo, startedAt, environment)
  }

  /**
   * Registra falha do dry-run de migrations como um test_run durável.
   * As violações são gravadas como test_failures individuais.
   */
  private async failWithMigrationDryRunError(
    input: TestGateInput,
    error: MigrationDryRunError,
    startedAt: Date,
    environment: { fingerprint: string; evidence: Record<string, unknown> },
  ): Promise<TestRunResult> {
    const failures: TestFailureRecord[] = error.violations.map(violation => ({
      fingerprint: createHash('sha256')
        .update(`migration-dry-run|${violation.project}|${violation.migration}|${violation.statementIndex}|${violation.mysqlMessage}`)
        .digest('hex'),
      suite: `migration-dry-run/${violation.project}`,
      testCase: `${violation.migration} (statement ${violation.statementIndex})`,
      errorType: 'MigrationDryRunError',
      normalizedMessage: violation.mysqlMessage.slice(0, 2000),
      sourceFile: `projects/${violation.project}/migrations/${violation.migration}`,
      sourceLine: violation.statementLine,
      rawExcerpt: error.message.slice(0, 4000),
      occurrenceCount: 1,
      classification: 'new',
    }))
    return this.recordMigrationGateFailure(input, failures, error.message, startedAt, environment)
  }

  /**
   * Falha estruturada para `when` de journal abaixo/igual ao watermark de
   * __drizzle_migrations (incidente task-p2-989): o drizzle-kit pularia a
   * migration em silêncio e o deploy subiria sem o schema novo.
   */
  private async failWithMigrationWatermarkError(
    input: TestGateInput,
    error: MigrationWatermarkError,
    startedAt: Date,
    environment: { fingerprint: string; evidence: Record<string, unknown> },
  ): Promise<TestRunResult> {
    const failures: TestFailureRecord[] = error.violations.map(violation => ({
      fingerprint: createHash('sha256')
        .update(`migration-watermark|${violation.project}|${violation.migration}|${violation.entryWhen}|${violation.databaseWatermark}`)
        .digest('hex'),
      suite: `migration-watermark/${violation.project}`,
      testCase: `${violation.migration} (when=${violation.entryWhen})`,
      errorType: 'MigrationWatermarkError',
      normalizedMessage: `when=${violation.entryWhen} <= watermark=${violation.databaseWatermark}: o drizzle-kit PULARIA esta migration em silêncio. Aumente o when no meta/_journal.json.`.slice(0, 2000),
      sourceFile: `projects/${violation.project}/migrations/meta/_journal.json`,
      sourceLine: 0,
      rawExcerpt: error.message.slice(0, 4000),
      occurrenceCount: 1,
      classification: 'new',
    }))
    return this.recordMigrationGateFailure(input, failures, error.message, startedAt, environment)
  }

  private async recordMigrationGateFailure(
    input: TestGateInput,
    failures: TestFailureRecord[],
    stderrContent: string,
    startedAt: Date,
    environment: { fingerprint: string; evidence: Record<string, unknown> },
  ): Promise<TestRunResult> {
    const finishedAt = new Date()
    const [inserted] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO test_runs
        (projeto_id, tarefa_id, subtarefa_id, phase, baseline_run_id, commit_sha, base_commit_sha,
         branch_name, workspace_path, build_command, test_command, environment_fingerprint,
         environment_json, node_version, started_at, finished_at, exit_code, status,
         comparison_status, passed_count, failed_count, stdout, stderr)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [input.projectId, input.taskDatabaseId, input.subtaskId ?? null, input.phase, input.baselineRunId ?? null,
        input.commitSha, input.baseCommitSha ?? null, input.branchName, input.workspacePath,
        input.buildCommand, input.testCommand, environment.fingerprint, JSON.stringify(environment.evidence), process.version,
        startedAt, finishedAt, 1, 'failed', 'not_compared', 0, failures.length,
        '', stderrContent.slice(-20_000)],
    )
    const runId = inserted.insertId
    for (const failure of failures) await this.insertFailure(runId, failure)
    return {
      id: runId, phase: input.phase, status: 'failed', comparisonStatus: 'not_compared',
      exitCode: 1, failures, newFailures: failures, preExistingFailures: [], resolvedFailures: [],
      stdout: '', stderr: stderrContent,
    }
  }

  private async reuseBaseline(input: TestGateInput, environmentFingerprint: string): Promise<TestRunResult | null> {
    const [rows] = await this.pool.query<Array<RowDataPacket & { id: number }>>(
      `SELECT id FROM test_runs
        WHERE projeto_id=? AND phase='baseline' AND commit_sha=?
          AND environment_fingerprint=? AND build_command=? AND test_command=?
        ORDER BY finished_at DESC, id DESC LIMIT 1`,
      [input.projectId, input.commitSha, environmentFingerprint, input.buildCommand, input.testCommand],
    )
    const sourceId = Number(rows[0]?.id ?? 0)
    if (!sourceId) return null
    const [inserted] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO test_runs
        (projeto_id,tarefa_id,subtarefa_id,phase,baseline_run_id,reused_from_run_id,commit_sha,base_commit_sha,
         branch_name,workspace_path,build_command,test_command,environment_fingerprint,environment_json,node_version,
         started_at,finished_at,exit_code,status,comparison_status,passed_count,failed_count,
         stdout,stderr,stdout_artifact_path,stderr_artifact_path)
       SELECT ?,?,?, 'baseline',NULL,id,?,?, ?,?,?,?,environment_fingerprint,environment_json,node_version,
              NOW(3),NOW(3),exit_code,status,'not_compared',passed_count,failed_count,
              stdout,stderr,stdout_artifact_path,stderr_artifact_path
         FROM test_runs WHERE id=?`,
      [input.projectId, input.taskDatabaseId, input.subtaskId ?? null, input.commitSha, input.baseCommitSha ?? null,
        input.branchName, input.workspacePath, input.buildCommand, input.testCommand, sourceId],
    )
    const runId = inserted.insertId
    await this.pool.execute(
      `INSERT INTO test_failures
        (test_run_id,fingerprint_version,fingerprint,suite,test_case,error_type,normalized_message,
         source_file,source_line,raw_excerpt,occurrence_count,classification)
       SELECT ?,fingerprint_version,fingerprint,suite,test_case,error_type,normalized_message,
              source_file,source_line,raw_excerpt,occurrence_count,'unclassified'
         FROM test_failures WHERE test_run_id=?`,
      [runId, sourceId],
    )
    const [runRows] = await this.pool.query<Array<RowDataPacket & { status: 'passed' | 'failed' | 'inconclusive'; exit_code: number; stdout: string | null; stderr: string | null }>>(
      'SELECT status,exit_code,stdout,stderr FROM test_runs WHERE id=?', [runId],
    )
    const run = runRows[0]!
    const failures = await this.failuresForRun(runId)
    return {
      id: runId, phase: 'baseline', status: run.status, comparisonStatus: 'not_compared',
      exitCode: Number(run.exit_code), failures, newFailures: [], preExistingFailures: [], resolvedFailures: [],
      stdout: run.stdout ?? '', stderr: run.stderr ?? '',
    }
  }

  formatNewFailures(run: TestRunResult): string {
    return run.newFailures.map((failure, index) =>
      `${index + 1}. ${failure.suite}${failure.testCase ? ` > ${failure.testCase}` : ''}: ${failure.normalizedMessage}`,
    ).join('\n')
  }

  compare(current: TestFailureRecord[], baseline: TestFailureRecord[], hasBaseline = true): FailureComparison {
    if (!hasBaseline) return { current, newFailures: [], preExistingFailures: [], resolvedFailures: [] }
    const before = new Map(baseline.map(failure => [failure.fingerprint, failure]))
    const after = new Map(current.map(failure => [failure.fingerprint, failure]))
    const newFailures: TestFailureRecord[] = []
    const preExistingFailures: TestFailureRecord[] = []
    for (const failure of current) {
      const previous = before.get(failure.fingerprint)
      if (previous) {
        if (failure.occurrenceCount > previous.occurrenceCount) {
          failure.classification = 'worsened'
          newFailures.push(failure)
        } else {
          failure.classification = 'pre_existing'
          preExistingFailures.push(failure)
        }
      } else {
        failure.classification = 'new'
        newFailures.push(failure)
      }
    }
    const resolvedFailures = baseline.filter(failure => !after.has(failure.fingerprint)).map(failure => ({ ...failure, classification: 'resolved' as const }))
    return { current, newFailures, preExistingFailures, resolvedFailures }
  }

  private inconclusive(current: TestFailureRecord[], baseline: TestFailureRecord[]): FailureComparison {
    const marked = current.map(failure => ({ ...failure, classification: 'flaky_or_inconclusive' as const }))
    return { current: marked, newFailures: [], preExistingFailures: [], resolvedFailures: baseline.filter(failure => !current.some(item => item.fingerprint === failure.fingerprint)).map(failure => ({ ...failure, classification: 'flaky_or_inconclusive' as const })) }
  }

  parseFailures(raw: string): TestFailureRecord[] {
    const text = raw.replace(ANSI, '').replaceAll('\\', '/')
    const lines = text.split(/\r?\n/)
    const found = new Map<string, TestFailureRecord>()
    const consumed = new Set<number>()
    for (let index = 0; index < lines.length; index += 1) {
      if (consumed.has(index)) continue
      const line = lines[index]!.trim()
      // Ignorar logs de aplicação que estão testando comportamento de erro
      // Padrões: [OutboxPublisher], [QueueConsumer], [Motor v3], etc.
      if (this.isApplicationLog(line)) continue
      const fail = line.match(/^FAIL\s+(.+?)(?:\s+\[.*)?$/)
      const importFailure = line.match(/^(?:Error:\s*)?Failed to resolve import\s+["']([^"']+)["']\s+from\s+["']([^"']+)["']/i)
      const generic = line.match(/^(TypeError|ReferenceError|AssertionError|Error):\s+(.+)$/)
      if (!fail && !importFailure && !generic) continue
      let suite = fail?.[1]?.trim() ?? ''
      let testCase: string | undefined
      let errorType = generic?.[1] ?? (importFailure ? 'ImportResolutionError' : 'TestFailure')
      let message = generic?.[2] ?? (importFailure ? `Failed to resolve import ${importFailure[1]}` : 'Test suite failed')
      let sourceFile = importFailure?.[2]
      if (fail) {
        const parts = fail[1]!.split(' > ')
        suite = parts.shift()!.trim()
        testCase = parts.join(' > ').trim() || undefined
        for (let cursor = index + 1; cursor < Math.min(lines.length, index + 12); cursor += 1) {
          const candidate = lines[cursor]!.trim()
          // Ignorar logs de aplicação no stack trace
          if (this.isApplicationLog(candidate)) continue
          const error = candidate.match(/^(TypeError|ReferenceError|AssertionError|Error):\s+(.+)$/)
          if (error) { errorType = error[1]!; message = error[2]!; consumed.add(cursor); break }
        }
      }
      if (!suite) suite = importFailure ? this.normalizePath(importFailure[2]!) : 'test-setup'
      if (suite === 'test-setup' && generic) errorType = 'SetupFailure'
      const normalizedSuite = this.normalizePath(suite)
      const normalizedMessage = this.normalizeMessage(message)
      const signature = [normalizedSuite, testCase ?? '', errorType, normalizedMessage, sourceFile ? this.normalizePath(sourceFile) : ''].join('|')
      const fingerprint = createHash('sha256').update(signature).digest('hex')
      const existing = found.get(fingerprint)
      if (existing) { existing.occurrenceCount += 1; continue }
      found.set(fingerprint, {
        fingerprint, suite: normalizedSuite || sourceFile || 'unknown', ...(testCase ? { testCase } : {}),
        errorType, normalizedMessage, ...(sourceFile ? { sourceFile: this.normalizePath(sourceFile) } : {}),
        rawExcerpt: lines.slice(index, index + 8).join('\n').slice(0, 4000), occurrenceCount: 1, classification: 'unclassified',
      })
    }
    if (found.size === 0 && /command failed|npm error|cannot find module/i.test(text)) {
      // b3618 (task-p2-1160): buscar a primeira linha real de falha de setup, ignorando
      // logs de aplicação — o console.warn estruturado do motor ({"event":...}) contém
      // "Command failed" no detail e era capturado como SetupFailure falso-positivo,
      // reprovando o gate pre_deploy com status=passed e falhas=1.
      const failureLine = lines.find(line => /command failed|npm error|cannot find module/i.test(line) && !this.isApplicationLog(line))
      if (!failureLine) return []
      const message = this.normalizeMessage(failureLine)
      const fingerprint = createHash('sha256').update(`setup|${message}`).digest('hex')
      found.set(fingerprint, { fingerprint, suite: 'test-setup', errorType: 'SetupFailure', normalizedMessage: message, rawExcerpt: text.slice(-4000), occurrenceCount: 1, classification: 'unclassified' })
    }
    return [...found.values()]
  }

  /**
   * Detecta logs de aplicação que estão testando comportamento de erro.
   * Padrões: [OutboxPublisher], [QueueConsumer], [Motor v3], [ActionExecutor], etc.
   */
  private isApplicationLog(line: string): boolean {
    // Logs que começam com [ComponentName] são logs de aplicação
    if (/^\[[\w\s-]+\]/.test(line)) return true
    // Logs estruturados do próprio motor: console.warn/log(JSON.stringify({ event: ... }))
    // (DeployConsumer registra {"event":"deploy_base_sync_skipped",...} com "Command failed" no detail — b3618)
    if (/^\{\s*"event"\s*:/.test(line)) return true
    // Logs do vitest que indicam stderr esperado
    if (line.startsWith('stderr |')) return true
    // Mensagens de erro dentro de stack traces de testes
    if (/at\s+[\w.]+\s+\(/.test(line)) return true
    return false
  }

  private async environment(workspace: string, buildCommand: string, testCommand: string) {
    let containerIdentity = process.env.HOSTNAME ?? null
    try {
      const cgroup = await readFile('/proc/self/cgroup', 'utf8')
      containerIdentity = cgroup.trim().split('\n').map(line => line.split('/').at(-1)).find(Boolean) ?? containerIdentity
    } catch {}
    const safeEnvironment = Object.fromEntries(
      ['CI', 'NODE_ENV', 'TZ', 'LANG'].map(key => [key, process.env[key] ?? null]),
    )
    const evidence = {
      nodeVersion: process.version, platform: process.platform, architecture: process.arch,
      containerIdentity, buildCommand, testCommand, safeEnvironment,
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(evidence)).digest('hex')
    return { fingerprint, evidence }
  }

  /**
   * Deriva o comparisonStatus do gate a partir das falhas novas confirmadas
   * pela reexecução (falhas novas filtradas como flaky não contam). Sem
   * baseline não há comparação; com zero regressões confirmadas o gate passa.
   */
  deriveComparisonStatus(hasBaselineRunId: boolean, confirmedNewFailureCount: number): TestRunResult['comparisonStatus'] {
    if (!hasBaselineRunId) return 'not_compared'
    return confirmedNewFailureCount > 0 ? 'regression' : 'no_regression'
  }

  private async confirmFailures(input: TestGateInput): Promise<TestFailureRecord[]> {
    // Guarda antes do spawn: se o workspace violar o isolamento, o erro tipado
    // propaga (o catch abaixo não pode engolir a violação como "sem falhas").
    await assertSafeNpmDirectory(input.workspacePath, { command: `${input.testCommand} (confirmação de falhas)` })
    try {
      const result = await execAsync(input.testCommand, { cwd: input.workspacePath, timeout: GATE_TEST_TIMEOUT_MS, maxBuffer: 30 * 1024 * 1024 })
      return this.parseFailures(`${result.stdout}\n${result.stderr}`)
    } catch (error: any) {
      return this.parseFailures(`${String(error?.stdout ?? '')}\n${String(error?.stderr ?? error?.message ?? '')}`)
    }
  }

  private normalizePath(value: string): string {
    return value
      .replace(/\/data\/workspace\/projects\/agentes\/[^/]+\/worktrees\/[^/]+\/(?:integration|[^/]+\/[^/]+)\//g, '')
      .replace(/^.*?(?=(?:apps|projects|packages|tests|database)\/)/, '')
  }

  private normalizeMessage(value: string): string {
    return this.normalizePath(value.replace(ANSI, '').replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<duration>').replace(/\b(?:pid|port|id)\s*[=:]?\s*\d+\b/gi, '$1=<value>').trim()).slice(0, 2000)
  }

  private summary(text: string): { passed: number | null; failed: number | null } {
    const clean = text.replace(ANSI, '')
    const line = clean.match(/Tests\s+(?:(\d+) failed\s*\|\s*)?(\d+) passed/i)
    return { failed: line?.[1] ? Number(line[1]) : null, passed: line?.[2] ? Number(line[2]) : null }
  }

  private async insertFailure(runId: number, failure: TestFailureRecord): Promise<void> {
    await this.pool.execute(
      `INSERT INTO test_failures
        (test_run_id, fingerprint_version, fingerprint, suite, test_case, error_type,
         normalized_message, source_file, source_line, raw_excerpt, occurrence_count, classification)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [runId, failure.fingerprint, failure.suite, failure.testCase ?? null, failure.errorType ?? null,
        failure.normalizedMessage, failure.sourceFile ?? null, failure.sourceLine ?? null,
        failure.rawExcerpt, failure.occurrenceCount, failure.classification],
    )
  }

  private summaryLog(value: string): string { return value.slice(-20_000) }

  private async persistArtifacts(runId: number, stdout: string, stderr: string): Promise<{ stdout: string; stderr: string }> {
    const root = process.env.MOTOR_TEST_ARTIFACTS_DIR || '/data/workspace/projects/agentes/gerenteagentes/artifacts/test-runs'
    const directory = resolve(root, String(runId))
    await mkdir(directory, { recursive: true })
    const stdoutPath = resolve(directory, 'stdout.log.gz')
    const stderrPath = resolve(directory, 'stderr.log.gz')
    await Promise.all([
      writeFile(stdoutPath, await gzipAsync(Buffer.from(stdout))),
      writeFile(stderrPath, await gzipAsync(Buffer.from(stderr))),
    ])
    return { stdout: stdoutPath, stderr: stderrPath }
  }
}
