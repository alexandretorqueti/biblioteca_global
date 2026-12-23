import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import type { QueueMessage } from '../queue/index.js'
import { insertOutboxMessage, createQueueMessage, classifyMotorErrorDetail, type QueueTransport } from '../queue/index.js'
import type { WorkerLauncher, WorkerResult } from '../worker-launcher/WorkerLauncher.js'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import type { ConsoleHumanNotifier, MonitorHumanNotifier } from './HumanNotifier.js'
import { PostDeployPromptResolver } from './PostDeployPromptResolver.js'
import { parsePostDeployVerdict, type PostDeployVerdict, type PostDeployFinding } from './PostDeployVerdictParser.js'
import {
  classificarAlvoEfetivo,
  gateConsistenteContraAlvos,
  montarSecaoAlvosPosDeploy,
  rotuloAlvoParaEvento,
  sanitizarVereditoPostDeploy,
  textoDoVeredito,
  type AlvoEfetivoPosDeploy,
} from './PostDeployTargetResolution.js'
import { SELECT_CAMPOS_CADASTRO_DB, type RowBrutoCadastroDb } from '../deploy/ProjectDbResolution.js'
import type { OperationLogger, OperationOutcome, OperationPhase } from '../commands/index.js'
import type { AnalystConsole } from '../analysis/ConsoleAnalystRunner.js'
import { isSessionNotFoundError } from '../shared/consoleTransientErrors.js'
import { classifyFailureSignature, isBudgetFailureSignature, failureSignatureLabel, isDatabaseFailureError } from '../shared/failureSignature.js'
import { truncateIdUtf8, truncateResultadoUtf8, RESULTADO_MAX_BYTES } from '../shared/utf8Truncate.js'

/**
 * Nome da fila DEDICADA do pós-deploy (tarefa monitor-posdeploy-leitura,
 * subtarefa 2). A auditoria pós-deploy sai da fila principal motor.commands:
 * gatilho DEPLOY_BATCH_SUCCEEDED, retries e retomada level-triggered fluem
 * por motor.postdeploy com transporte/consumer/outbox próprios (padrão da
 * fila motor.monitor), enquanto TASK_CREATED/TASK_RESUME_REQUESTED das
 * tarefas corretivas permanecem em motor.commands (caminho do pipeline).
 */
export const POSTDEPLOY_QUEUE_ENV = 'MOTOR_POSTDEPLOY_QUEUE'
export const POSTDEPLOY_QUEUE_DEFAULT = 'motor.postdeploy'

/** Resolve o nome da fila pós-deploy (env → default canônico). */
export function resolvePostDeployQueueName(env: NodeJS.ProcessEnv = process.env): string {
  const value = env[POSTDEPLOY_QUEUE_ENV]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : POSTDEPLOY_QUEUE_DEFAULT
}

export const POSTDEPLOY_MAX_CONCURRENT_ENV = 'MOTOR_POSTDEPLOY_MAX_CONCURRENT'
export const POSTDEPLOY_LANE_RETRY_DELAY_ENV = 'MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS'
/**
 * TTL da LEASE DE INTENÇÃO do claim pós-deploy (segundos, default 120).
 * Tarefa posdeploy-claim-lease-resiliencia-1, subtarefa 2 — protocolo de
 * claim à prova de morte. Distinta do TTL longo de CAPACIDADE DA LANE
 * (`leaseTtlSeconds()` = timeout+5min): esta é o relógio da intenção — se o
 * processo morre entre o claim e a criação da sessão, a lease vence em MINUTOS
 * e a retomada re-pendenciona/resgata sem esperar os ~20min da janela stale.
 */
export const POSTDEPLOY_LEASE_TTL_SECONDS_ENV = 'MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS'

function readPositiveEnvNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Limite PRÓPRIO da lane de auditoria pós-deploy (default 1): quantas
 * auditorias read-only rodam em paralelo. Nunca compartilha a cota do
 * pipeline (`motor_provider_limits`) — decisão do Alexandre
 * 2026-12-15 (tarefa monitor-posdeploy-leitura, subtarefa 3).
 */
export function resolvePostDeployMaxConcurrent(env: NodeJS.ProcessEnv = process.env): number {
  return readPositiveEnvNumber(env[POSTDEPLOY_MAX_CONCURRENT_ENV], 1)
}

/**
 * Delay (ms) da reemissão adiada quando a lane está cheia (default 30s). A
 * reemissão usa o timestamp futuro da mensagem: o OutboxPublisher só publica
 * linhas com `timestamp <= NOW()` — sem polling extra nem mensagem visível
 * antes da hora.
 */
export function resolvePostDeployLaneRetryDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  return readPositiveEnvNumber(env[POSTDEPLOY_LANE_RETRY_DELAY_ENV], 30_000)
}

/**
 * TTL (segundos) da LEASE DE INTENÇÃO do claim pós-deploy (default 120).
 * Tarefa posdeploy-claim-lease-resiliencia-1, subtarefa 2 — protocolo de claim
 * à prova de morte. Distinta do TTL longo de CAPACIDADE DA LANE
 * (`leaseTtlSeconds()` = timeout+5min): esta é o relógio da intenção gravado em
 * `intent_lease_expires_at` no MESMO ponto do claim pending→running. Processo
 * morto entre o claim e a criação da sessão ⇒ lease vence em MINUTOS e a
 * retomada re-pendenciona/resgata sem esperar os ~20min da janela stale.
 */
export function resolvePostDeployIntentLeaseTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return readPositiveEnvNumber(env[POSTDEPLOY_LEASE_TTL_SECONDS_ENV], 120)
}

/**
 * Teto em BYTES dos ids de idempotência gravados no motor_outbox
 * (message_id/execution_id/correlation_id/causation_id são varchar(200) —
 * limite em bytes, não caracteres; schema das migrations 0085/0094).
 */
export const MOTOR_OUTBOX_ID_MAX_BYTES = 200

/** Prefixo que identifica mensagens adiadas por lane cheia (evidência de auditoria). */
export const LANE_FULL_PREFIX = 'lane-full-'

/**
 * Remove UM prefixo 'lane-full-' do execution_id antes de compor um novo id de
 * reemissão: garante que retries consecutivos de lane cheia NÃO empilhem o
 * prefixo (causa raiz do estouro de varchar(200) em 2026-12-17).
 */
export function stripLaneFullPrefix(executionId: string): string {
  return executionId.startsWith(LANE_FULL_PREFIX) ? executionId.slice(LANE_FULL_PREFIX.length) : executionId
}

/**
 * Teto de `tarefas.external_id` — varchar(64) (limite em bytes; os ids
 * gerados aqui são ASCII, então chars == bytes). Incidente 17/12: a forma
 * `postdeploy-${batchId}-${task_id}-${Date.now()}` chegava a ~82 chars e o
 * INSERT da tarefa corretiva estourava a coluna — engolido pelo catch
 * (nenhuma tarefa nascia, sem sinal).
 */
export const TAREFAS_EXTERNAL_ID_MAX_BYTES = 64
/** Teto de `tarefas.titulo` — varchar(200) (bytes). */
export const TAREFAS_TITULO_MAX_BYTES = 200

/**
 * Compõe um id do caminho pós-deploy já bounded ao teto da coluna destino
 * (varchar(200) em motor_outbox/motor_active_executions; mesmo padrão do fix
 * da tarefa 1320 — medir em BYTES, nunca `.length`). Preserva início e cauda
 * (truncateIdUtf8), mantendo sufixos de unicidade como '-retry-N'.
 */
export function boundedPostdeployId(value: string, maxBytes: number = MOTOR_OUTBOX_ID_MAX_BYTES): string {
  return truncateIdUtf8(value, maxBytes) ?? ''
}

/** `postdeploy-${batchId}-${ts}` bounded (motor_active_executions.execution_id varchar(200)). */
export function buildPostdeployMonitorExecutionId(batchId: string, timestampMs: number): string {
  return boundedPostdeployId(`postdeploy-${batchId}-${timestampMs}`)
}

/**
 * `${base}-retry-N` bounded — a parede do incidente de 17/12 18:23:59: o
 * execution_id da mensagem já podia estar no teto de 200 (reemissão lane-cheia
 * truncada) e o sufixo '-retry-N' empurrava o INSERT do motor_outbox para
 * 208 bytes → 'Data too long for column execution_id' NO registro da própria
 * falha (a verificação morria sem persistir retry nem veredito).
 */
export function buildPostdeployRetryExecutionId(baseExecutionId: string, retryCount: number): string {
  return boundedPostdeployId(`${baseExecutionId}-retry-${retryCount}`)
}

/**
 * External_id canônico compacto da tarefa corretiva (≤64 chars/bytes,
 * medidos em bytes): `postdeploy-{hash8(batch)}-{taskId}-{sev}-{ms}`.
 * Determinístico para (batch, tarefa origem, severidade, timestamp) e único
 * entre rodadas (ms + severidade separam findings distintos). O hash curto do
 * batch substitui o batchId inteiro (até 100 chars em deploy_batches.batch_id)
 * mantendo discriminação entre lotes.
 */
export function buildCorrectionExternalId(input: {
  batchId: string
  databaseTaskId: number | string
  severity?: string
  timestampMs?: number
}): string {
  const batchHash = createHash('sha256').update(input.batchId).digest('hex').slice(0, 8)
  const taskPart = String(input.databaseTaskId).replace(/[^0-9A-Za-z-]/g, '').slice(0, 16)
  const sev = String(input.severity ?? '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 6)
  const ts = String(input.timestampMs ?? Date.now())
  const externalId = ['postdeploy', batchHash, taskPart, ...(sev ? [sev] : []), ts].filter(Boolean).join('-')
  return boundedPostdeployId(externalId, TAREFAS_EXTERNAL_ID_MAX_BYTES)
}

/** Remove linhas de comentário SQL (`--...`) de um trecho de migration. */
function stripSqlComments(chunk: string): string {
  return chunk
    .split('\n')
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
}

/**
 * DDL de teste (suíte postdeploy-verifier-retry-resume-mysql.test.ts) fiel às
 * migrations 0082 (motor_postdeploy_verifications), 0138 (status 'running') e
 * 0004 (agentes.openclaw_agent_id). Mantida no módulo de produção para que o
 * teste rode a MESMA query de claim (claimRetryVerification) sem duplicar SQL.
 */
export const POSTDEPLOY_VERIFIER_TEST_DDL: readonly string[] = [
  // Somente o CREATE TABLE da migration 0082 (o seed da flag de ativação é
  // opcional: isActive() defaulta true e o scratch não tem motor_configuracoes).
  readFileSync(fileURLToPath(new URL('../../../migrations/0082_postdeploy_verifications.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('CREATE TABLE'))
    .join(';\n'),
  // Migration 0138: enum do status ganha 'running' (claim atômico de retry).
  // Carregada do MESMO arquivo versionado — scratch e produção convergem.
  // Comentários removidos antes do split: o rollback documentado contém `;`
  // que quebraria o `ddl.split(';')` ingênuo do teste.
  readFileSync(fileURLToPath(new URL('../../../migrations/0138_postdeploy_verifications_running_status.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('ALTER TABLE'))
    .join(';\n'),
  // Migration 0141: monitor_session_key (resgate de veredito órfão, subtarefa
  // 2277). Carregada do MESMO arquivo versionado — scratch e produção convergem.
  readFileSync(fileURLToPath(new URL('../../../migrations/0141_postdeploy_verifications_monitor_session_key.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('ALTER TABLE'))
    .join(';\n'),
  // Migration 0142: colunas de INTENÇÃO do claim pós-deploy (tarefa
  // posdeploy-claim-lease-resiliencia-1, subtarefa 2): claim_execution_id,
  // intent_lease_expires_at e session_key_expected. DEVE vir depois da 0141:
  // as colunas novas usam AFTER monitor_session_key (coluna criada pela 0141).
  readFileSync(fileURLToPath(new URL('../../../migrations/0142_postdeploy_verifications_claim_intent.sql', import.meta.url)), 'utf8')
    .split('--> statement-breakpoint')
    .map(s => stripSqlComments(s))
    .filter(s => s.length > 0 && s.toUpperCase().includes('ALTER TABLE'))
    .join(';\n'),
  `CREATE TABLE \`agentes\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`nome\` varchar(150) NOT NULL,
    \`openclaw_agent_id\` varchar(150) DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`agentes_openclaw_agent_id_unique\` (\`openclaw_agent_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE \`projetos_captados\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`nome\` varchar(200) NOT NULL,
    \`slug\` varchar(100) NOT NULL,
    \`agente_id\` bigint unsigned DEFAULT NULL,
    \`plataforma_projeto_id\` bigint unsigned DEFAULT NULL,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`projetos_captados_slug_unique\` (\`slug\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // isActive() consulta esta tabela (ausência ⇒ default true via catch, mas
  // o erro polui o log; a tabela é criada fiel à migration 0027 sem o seed).
  `CREATE TABLE \`motor_configuracoes\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`chave\` varchar(150) NOT NULL,
    \`tipo\` enum('number','string','boolean') NOT NULL,
    \`valor\` json NOT NULL,
    \`valor_padrao\` json NOT NULL,
    \`regra_validacao\` varchar(500) NOT NULL,
    \`descricao\` text NOT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_configuracoes_chave_unique\` (\`chave\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // A varredura de contexto (buildContext) lê completion_kind de subtarefas;
  // o DDL de scratch do suporte não tem a coluna (adicionada fora das
  // migrations numeradas). Coluna nullable preserva o contrato de leitura.
  `ALTER TABLE \`subtarefas\` ADD COLUMN \`completion_kind\` varchar(32) NULL`,
  // registerMonitorExecution INSERTa em motor_active_executions (migration 0031
  // + model/provider das 0109/0124). Sem a tabela toda verificação morre em failed.
  `CREATE TABLE \`motor_active_executions\` (
    \`execution_id\` varchar(200) NOT NULL,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`phase\` varchar(20) NOT NULL,
    \`provider\` varchar(100) DEFAULT NULL,
    \`model\` varchar(200) DEFAULT NULL,
    \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`heartbeat_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`expires_at\` timestamp NOT NULL,
    PRIMARY KEY (\`execution_id\`),
    KEY \`motor_active_executions_task_expiry_idx\` (\`tarefa_id\`, \`expires_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // Mantida por compatibilidade de schema (migration 0087 + limite_revisoes
  // da 0124). A auditoria pós-deploy NÃO a consulta mais (subtarefa 3:
  // o gate providerHasCapacity saiu do registerMonitorExecution; a lane
  // própria conta leases em motor_active_executions).
  `CREATE TABLE \`motor_provider_limits\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`provider\` varchar(100) NOT NULL,
    \`limite_execucao_total\` int unsigned DEFAULT NULL,
    \`limite_analises\` int unsigned DEFAULT NULL,
    \`limite_desenvolvimento\` int unsigned DEFAULT NULL,
    \`limite_revisoes\` int unsigned DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`motor_provider_limits_provider_uq\` (\`provider\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // monitorProvider/monitorModels consultam as cadeias MONITOR/POSTDEPLOY do
  // projeto (migration 0067 + ENUM da 0139). O scratch cria a tabela com o
  // ENUM pré-0139 ('DEV','ANALYST','MONITOR') para fidelidade histórica;
  // o ALTER abaixo espelha a migration 0139 (tipo 'POSTDEPLOY' para a cadeia
  // própria da auditoria, subtarefa 4). Sem a tabela toda verificação morre em failed.
  `CREATE TABLE \`project_model_selection\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`project_slug\` varchar(100) NOT NULL,
    \`tipo\` enum('DEV','ANALYST','MONITOR') NOT NULL,
    \`ordem\` int NOT NULL,
    \`provider\` varchar(100) NOT NULL,
    \`model\` varchar(200) NOT NULL,
    \`enabled\` boolean NOT NULL DEFAULT true,
    PRIMARY KEY (\`id\`),
    UNIQUE KEY \`project_model_selection_project_tipo_ordem_unique\` (\`project_slug\`, \`tipo\`, \`ordem\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `ALTER TABLE \`project_model_selection\` MODIFY \`tipo\` enum('DEV','ANALYST','MONITOR','POSTDEPLOY') NOT NULL`,
  // Migration 0139 (b): timeout por projeto da auditoria pós-deploy
  // (NULL = default do Motor). Coluna nullable idempotente via ADD COLUMN —
  // o scratch não roda o PROCEDURE da migration, então o ALTER direto é o
  // equivalente estrutural para o ambiente de teste.
  `ALTER TABLE \`projeto_motor_config\` ADD COLUMN \`postdeploy_timeout_ms\` bigint NULL`,
  // buildContext consulta test_runs (migration 0057). DDL mínimo fiel às colunas
  // lidas pela query do verifier (phase/status/passed_count/failed_count/
  // started_at/finished_at/tarefa_id) — sem a tabela TODA verificação morre em failed.
  `CREATE TABLE \`test_runs\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`projeto_id\` bigint unsigned DEFAULT NULL,
    \`tarefa_id\` bigint unsigned DEFAULT NULL,
    \`subtarefa_id\` bigint unsigned DEFAULT NULL,
    \`phase\` enum('baseline','post_dev','rework','monitor_recovery','pre_deploy') NOT NULL,
    \`commit_sha\` varchar(64) NOT NULL,
    \`branch_name\` varchar(255) NOT NULL,
    \`workspace_path\` text NOT NULL,
    \`build_command\` text NOT NULL,
    \`test_command\` text NOT NULL,
    \`environment_fingerprint\` varchar(64) NOT NULL,
    \`started_at\` datetime(3) NOT NULL,
    \`finished_at\` datetime(3) NOT NULL,
    \`exit_code\` int NOT NULL,
    \`status\` enum('passed','failed','inconclusive') NOT NULL,
    \`passed_count\` int DEFAULT NULL,
    \`failed_count\` int DEFAULT NULL,
    \`created_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (\`id\`),
    KEY \`idx_test_runs_task_created\` (\`tarefa_id\`, \`created_at\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

interface BatchTaskContext extends RowDataPacket {
  database_task_id: number
  task_id: string
  titulo: string
  descricao: string
  projeto_id: number
  /**
   * Projeto de plataforma (`core.projetos.id`) mapeado no catálogo — fonte do
   * cadastro de banco (`db_*`) resolvido pela subtarefa 6 (alvo efetivo da
   * verificação). Nulo ⇒ sem mapeamento (alvo não resolvido).
   */
  plataforma_projeto_id: number | null
  project_slug: string
  repo_path: string
  /** Agente do projeto (mesma fonte do monitor de bloqueios). */
  agent_id: string
  criterios_aceite: string | null
}

/**
 * SQL do contexto das tarefas do lote. Exportado para teste de contrato
 * (test/postdeploy-verifier-task-columns-contract.test.ts): toda referência
 * `t.<coluna>` deve existir no schema de `tarefas`.
 *
 * HISTÓRICO (incidente task-p2-984, mesma classe do incidente 912): a query
 * original selecionava `t.criterios_aceite`, coluna que NUNCA existiu no
 * schema/migrations — toda verificação pós-deploy falhava com
 * "Unknown column 't.criterios_aceite' in 'field list'" desde task-p2-971/976,
 * sem bloquear nada (falha silenciosa). Enquanto não houver coluna canônica
 * de critérios de aceite, o campo vai como NULL e o prompt exibe '—'.
 */
export const BATCH_TASKS_SQL = `
      SELECT t.id AS database_task_id,
              COALESCE(NULLIF(t.external_id,''), CAST(t.id AS CHAR)) AS task_id,
              t.titulo,
              t.descricao,
              t.projeto_id,
              pc.plataforma_projeto_id,
              pc.slug AS project_slug,
              pmc.repo_path,
              COALESCE(NULLIF(a.openclaw_agent_id,''), 'biblioteca-global') AS agent_id,
              NULL AS criterios_aceite
         FROM deploy_requests dr
         JOIN tarefas t ON t.id = dr.tarefa_id
         JOIN projetos_captados pc ON pc.id = t.projeto_id
         JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
         LEFT JOIN agentes a ON a.id = pc.agente_id
        WHERE dr.batch_id = ?`

interface SubtaskRow extends RowDataPacket {
  id: number
  titulo: string
  completion_kind: string | null
  status: string
}

interface CommitRow extends RowDataPacket {
  commit_sha: string
  commit_message: string
  files_changed: number | null
  insertions: number | null
  deletions: number | null
}

/**
 * ER_NO_SUCH_TABLE (MySQL errno 1146). `motor_subtask_commits` é uma tabela
 * fantasma — referenciada apenas por esta query desde task-p2-971/976, nunca
 * criada por migration nem populada por código algum (mesma classe do
 * incidente task-p2-984 com `t.criterios_aceite`, corrigido em f7589d69).
 * Toda verificação pós-deploy falhava com "Table ... doesn't exist" em
 * silêncio (ex.: batch deploy-1fe45c83). Enquanto não existir tabela
 * canônica de commits por subtarefa, a ausência é tolerada e o contexto
 * segue sem commits; qualquer outro erro continua propagando.
 */
function isMissingTableError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { errno?: unknown }).errno === 1146
  )
}

interface TestRunRow extends RowDataPacket {
  id: number
  phase: string
  status: string
  passed_count: number | null
  failed_count: number | null
  duration_ms: number | null
}

interface VerificationState extends RowDataPacket {
  id: number
  status: string
  verdict_json: string | null
  retry_count: number
  /**
   * Intenção do claim (migration 0142; NULL = linha pré-migration ou morte antes
   * da persistência): execution_id determinístico da execução que claimou,
   * cópia local da expiração da lease de intenção e sessionKey PREVISTA.
   */
  claim_execution_id?: string | null
  intent_lease_expires_at?: Date | string | null
  session_key_expected?: string | null
  /**
   * sessionKey EXATA criada pela primitiva `session_create` na última claim
   * (migration 0141; NULL = linha pré-coluna ou morte antes da sessão).
   * Fonte do resgate de veredito órfão (subtarefa 2277).
   */
  monitor_session_key?: string | null
  created_at: Date
  updated_at: Date
}

interface CorrectionCount extends RowDataPacket {
  correction_count: number
}

/**
 * PostDeployVerifier — verificação semântica pós-deploy (tarefa 971).
 *
 * Acionado por `DEPLOY_BATCH_SUCCEEDED`, executa verificação assíncrona
 * idempotente por batch_id. Uma sessão única do Monitor por lote, com
 * veredito por tarefa. Cria tarefas corretivas governadas (máx 2 por
 * tarefa-origem) e notifica o humano em caso de incongruência.
 *
 * Contrato:
 * - Nunca bloqueia o pipeline (falha = log error + segue)
 * - Idempotente por batch_id (reprocessamento não duplica)
 * - Evidência empírica somente leitura
 * - Anti-loop: máx 2 correções por tarefa-origem
 * - Flag independente: motor.postdeploy_verification.active
 */
/**
 * Campos da tarefa corretiva já bounded pelas colunas destino — exportado
 * puro para regress (subtarefa 2, classe 1320): external_id ≤64,
 * titulo ≤200 bytes, descricao ≤ RESULTADO_MAX_BYTES (TEXT 65535 bytes;
 * finding.evidence/description vêm do texto do modelo e são ilimitados).
 */
export function composeCorrectionTaskInsert(input: {
  originTask: { task_id: string; titulo: string; database_task_id: number }
  finding: PostDeployFinding
  verdict: Pick<PostDeployVerdict, 'raw'>
  batchId: string
  timestampMs?: number
}): { externalId: string; titulo: string; descricao: string } {
  const externalId = buildCorrectionExternalId({
    batchId: input.batchId,
    databaseTaskId: input.originTask.database_task_id,
    severity: input.finding.severity,
    timestampMs: input.timestampMs,
  })
  const titulo = truncateIdUtf8(
    `Correção pós-deploy: ${input.finding.description}`,
    TAREFAS_TITULO_MAX_BYTES,
  ) ?? ''
  const descricao = truncateResultadoUtf8(
    composeCorrectionDescription(input.originTask, input.finding, input.verdict, input.batchId),
    RESULTADO_MAX_BYTES,
  ) ?? ''
  return { externalId, titulo, descricao }
}

/** Descrição canônica da tarefa corretiva (módulo puro; used by composeCorrectionTaskInsert). */
function composeCorrectionDescription(
  originTask: { task_id: string; titulo: string },
  finding: PostDeployFinding,
  verdict: Pick<PostDeployVerdict, 'raw'>,
  batchId: string,
): string {
  return [
    `## Tarefa corretiva criada pelo Monitor pós-deploy`,
    '',
    `**Tarefa origem:** ${originTask.task_id} (${originTask.titulo})`,
    `**Batch:** ${batchId}`,
    `**Severidade:** ${finding.severity}`,
    '',
    `### Finding`,
    finding.description,
    '',
    `### Evidência`,
    finding.evidence,
    '',
    `### Veredito completo`,
    verdict.raw.slice(0, 2000),
  ].join('\n')
}

export class PostDeployVerifier {
  /**
   * Nome da fila DEDICADA do pós-deploy (motor.postdeploy). Todo DEPLOY_BATCH_SUCCEEDED
   * (gatilho e retry) e a retomada level-triggered são publicados AQUI, fora da
   * fila principal motor.commands — a auditoria read-only não compartilha o
   * consumidor/prefetch com os comandos críticos do pipeline (tarefa
   * monitor-posdeploy-leitura, subtarefa 2). Injetável para testes; default
   * resolvePostDeployQueueName() (env MOTOR_POSTDEPLOY_QUEUE → 'motor.postdeploy').
   */
  readonly queueName: string

  constructor(
    private readonly pool: Pool,
    private readonly worker: Pick<WorkerLauncher, 'executeTask'>,
    private readonly prompts: PostDeployPromptResolver,
    private readonly events: TaskEventSink,
    private readonly notifier: MonitorHumanNotifier,
    private readonly logger?: OperationLogger,
    private readonly timeoutMs = Number(process.env.MOTOR_POSTDEPLOY_TIMEOUT_MS || 900_000), // 15 min
    /**
     * Decisão registrada (tarefa postdeploy-done-marker, 2026-12-15):
     * default mantido em 1. Com o rebrief da subtarefa 2 ( WorkerLauncher
     * re-briefa na MESMA sessão quando o contrato ::DONE:: não foi ensinado),
     * um único erro de formato não esgota mais a verificação. O que se corrige
     * é o CAMINHO DE RETOMADA (claim de retry + boot scan level-triggered),
     * não o aumento cego de retries — cada retry re-executa a missão inteira
     * do monitor (custo real de modelo/tempo).
     */
    private readonly maxRetries = Number(process.env.MOTOR_POSTDEPLOY_MAX_RETRIES || 1),
    private readonly maxCorrectionsPerTask = Number(process.env.MOTOR_POSTDEPLOY_MAX_CORRECTIONS || 2),
    /**
     * Console API do worker (padrão `WorkerConsoleAdapter`, mesma injeção de
     * TestRecoveryConsumer/MonitorResolutionConsumer). Opicional para manter
     * os construtores de teste existentes compilando; em produção (start.ts)
     * é sempre injetada. Sem ela a primitiva `session_create` devolve
     * "Console API não disponível" e a verificação morre em INCONCLUSIVO com
     * raw vazio (incidente confirmado 2026-12-13 — consoleApi:null desde
     * task-p2-971/7c37abef).
     */
    private readonly consoleApi?: unknown,
    /**
     * Nome da fila DEDICADA do pós-deploy (subtarefa 2 da tarefa
     * monitor-posdeploy-leitura). Opcional: default resolvePostDeployQueueName()
     * (env MOTOR_POSTDEPLOY_QUEUE → 'motor.postdeploy').
     */
    postDeployQueueName?: string,
    /**
     * Limite PRÓPRIO da lane de auditoria (subtarefa 3): auditorias
     * postdeploy_monitor simultâneas. Default env
     * MOTOR_POSTDEPLOY_MAX_CONCURRENT → 1. Nunca consulta/consume
     * motor_provider_limits (cota do pipeline intocada pela auditoria).
     */
    maxConcurrent?: number,
    /**
     * Delay (ms) da reemissão adiada quando a lane está cheia (subtarefa 3).
     * Default env MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS → 30000.
     */
    laneRetryDelayMs?: number,
    /**
     * Transporte da fila pós-deploy (subtarefa 3) — usado SOMENTE como
     * fallback direto quando o pool não expõe o outbox (adaptadores de
     * teste/boot). Em produção o outbox motor_outbox + OutboxPublisher são o
     * caminho canônico (a publicação respeita o timestamp futuro da
     * reemissão adiada).
     */
    postDeployTransport?: QueueTransport,
    /**
     * Teto do timeout da auditoria (subtarefa 4 da tarefa
     * monitor-posdeploy-leitura). O timeout EFETIVO por execução é
     * `min(timeoutMs, teto)`; o teto existe para o launcher não cortar um
     * deadline por projeto maior com o timeout padrão de 900s. Default env
     * MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS → 3_600_000 (1h). Posicionado no
     * FIM da assinatura para não deslocar os slots posicionais dos
     * construtores de teste existentes (subtarefas 2/3).
     */
    timeoutCeilingMs?: number,
    /**
     * Console API CANÔNICO (contrato `AnalystConsole` — chaveada por sessionKey,
     * mesma fonte de `createSession`) para o resgate de veredito órfão
     * (subtarefa 2277): a retomada bootScan/resumePendingRetries consulta a
     * sessão da execução claimada e Morta antes de re-dirigi-la. Distinto do
     * slot posicional `consoleApi` acima (WorkerConsoleAdapter, keyed por
     * sessionId) — este é injetado pelo start.ts com o mesmo consoleApi.
     */
    rescueConsoleApi?: AnalystConsole,
  ) {
    this.rescueConsoleApi = rescueConsoleApi ?? null
    this.queueName = postDeployQueueName?.trim() || resolvePostDeployQueueName()
    this.maxConcurrent = maxConcurrent && maxConcurrent > 0 ? maxConcurrent : resolvePostDeployMaxConcurrent()
    this.laneRetryDelayMs = laneRetryDelayMs && laneRetryDelayMs > 0 ? laneRetryDelayMs : resolvePostDeployLaneRetryDelayMs()
    this.postDeployTransport = postDeployTransport ?? null
    this.timeoutCeilingMs = timeoutCeilingMs && timeoutCeilingMs > 0
      ? timeoutCeilingMs
      : Number(process.env.MOTOR_POSTDEPLOY_TIMEOUT_CEILING_MS || 3_600_000)
  }

  readonly maxConcurrent: number
  readonly laneRetryDelayMs: number
  readonly timeoutCeilingMs: number
  private readonly postDeployTransport: QueueTransport | null
  /** Console canônico p/ resgate de veredito órfão (subtarefa 2277). Null = sem resgate. */
  private readonly rescueConsoleApi: AnalystConsole | null

  /**
   * Timeout EFETIVO da auditoria (subtarefa 4): `projeto_motor_config.
   * postdeploy_timeout_ms` (migration 0139, join via projetos_captados.slug)
   * ?? env MOTOR_POSTDEPLOY_TIMEOUT_MS (default 900_000 = 15min), limitado ao
   * teto `min(…, timeoutCeilingMs)`. Teto default 3_600_000 — o launcher é
   * construído com esse teto (start.ts), então um projeto configurado com
   * timeout maior que 900s não é cortado pelos 900s fixos.
   */
  private async resolveEffectiveTimeoutMs(projectSlug: string): Promise<number> {
    let configured: number | null = null
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { postdeploy_timeout_ms: number | string | null }>>(
        `SELECT pmc.postdeploy_timeout_ms
           FROM projeto_motor_config pmc
           JOIN projetos_captados pc ON pc.id = pmc.projeto_id
          WHERE pc.slug = ?`,
        [projectSlug],
      )
      const raw = rows[0]?.postdeploy_timeout_ms
      if (raw != null) {
        const parsed = Number(raw)
        if (Number.isFinite(parsed) && parsed > 0) configured = Math.trunc(parsed)
      }
    } catch (error) {
      // Coluna ausente (scratch pré-0139) ou falha de leitura: default do env,
      // nunca derrubar a auditoria.
      console.warn('[PostDeployVerifier] Falha ao ler timeout por projeto (usando default):', error instanceof Error ? error.message : String(error))
    }
    const base = configured ?? this.timeoutMs
    return Math.min(base, this.timeoutCeilingMs)
  }

  /** O pool expõe o caminho canônico por outbox (motor_outbox)? */
  private hasOutboxPath(): boolean {
    return typeof (this.pool as { query?: unknown }).query === 'function'
  }

  /**
   * Insere mensagem de retry/gatilho no outbox COM destino explícito na fila
   * dedicada do pós-deploy. Sem isto a mensagem cairia no default
   * 'motor.commands' e o consumidor principal a despacharia de volta ao
   * verifier pelo caminho antigo (e a fila nova ficaria vazia).
   */
  private insertRetryOutbox(
    queryable: Pool | PoolConnection,
    message: QueueMessage,
    options?: { respectMessageTimestamp?: boolean },
  ): Promise<void> {
    return insertOutboxMessage(queryable, message, this.queueName, options)
  }

  /**
   * Lane cheia: reemite a MESMA mensagem para a fila dedicada com timestamp
   * FUTURO (delay da lane). Caminho canônico = outbox (motor_outbox): o
   * OutboxPublisher só publica linhas com `timestamp <= NOW()` — a mensagem
   * fica visível na hora certa sem polling extra. Fallback: transporte
   * direto, agendando o publish com setTimeout (adaptadores sem outbox).
   */
  private async reemitLaneFull(message: QueueMessage): Promise<void> {
    // A reemissão é IDENTIFICÁVEL na fila dedicada: o novo execution_id carrega
    // o prefixo 'lane-full-' + o execution_id original (evidência para teste/
    // auditoria). correlation_id MUDA junto (chave única type+task_id+
    // correlation_id da migration 0094): reusar o original faria a reemissão
    // colidir com a linha já publicada e ser descartada pelo ON DUPLICATE KEY.
    //
    // REGRA anti-estouro (incidente 2026-12-17, biblioteca-green-api-1): a
    // reemissão de lane-cheia pode acontecer sobre uma mensagem JÁ adiada
    // (executionId começando com 'lane-full-'). Se o prefixo fosse empilhado
    // a cada retry, o id acumularia 'lane-full-lane-full-...' até estourar
    // motor_outbox.message_id varchar(200) ('Data too long for column
    // message_id') — a retomada adiada se perdia e o batch virava zumbi na
    // tela 'Verificações pós deploy'. Correção: o prefixo é REMOVIDO antes
    // de compor o novo id (consolidação idempotente — sem acúmulo entre
    // retries) e o id resultante passa pelo truncate por bytes
    // (`truncateIdUtf8`, mesmo padrão do truncateResultadoUtf8), preservando
    // o prefixo 'lane-full-' e a cauda única (Date.now + random) que garante
    // unicidade para as chaves motor_outbox_message_id_unique e
    // motor_outbox_logical_key_unique.
    const baseExecutionId = stripLaneFullPrefix(message.executionId)
    const deferredId = truncateIdUtf8(
      `${LANE_FULL_PREFIX}${baseExecutionId}-${Date.now()}-${randomBytes(4).toString('hex')}`,
      MOTOR_OUTBOX_ID_MAX_BYTES,
    )!
    const deferred: QueueMessage = {
      ...message,
      messageId: deferredId,
      executionId: deferredId,
      correlationId: deferredId,
      // causation_id é coluna varchar(200): o id original também passa pelo
      // mesmo teto (em reemissões já adiadas o messageId tem 200 bytes — sem
      // truncate esta coluna estourava junto, classe do mesmo incidente).
      causationId: truncateIdUtf8(message.messageId, MOTOR_OUTBOX_ID_MAX_BYTES) ?? undefined,
      timestamp: new Date(Date.now() + this.laneRetryDelayMs).toISOString(),
    }
    if (this.hasOutboxPath()) {
      try {
        // Await obrigatório: o contrato da lane é "reemissão gravada antes do
        // handle retornar" (fire-and-forget corria com a leitura do outbox em
        // teste e com o crash do processo em produção).
        await this.insertRetryOutbox(this.pool as Pool, deferred, { respectMessageTimestamp: true })
      } catch (error) {
        console.error('[PostDeployVerifier] Falha ao reemitir mensagem da lane cheia:', error)
      }
      return
    }
    const transport = this.postDeployTransport
    if (!transport) {
      console.error('[PostDeployVerifier] Lane cheia sem outbox/transporte — mensagem descartada:', message.messageId)
      return
    }
    const timer = setTimeout(() => {
      transport.publish(this.queueName, deferred, { messageId: deferred.messageId, persistent: true })
        .catch(error => console.error('[PostDeployVerifier] Falha ao publicar mensagem adiada da lane cheia:', error))
    }, this.laneRetryDelayMs)
    timer.unref?.()
  }

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== 'DEPLOY_BATCH_SUCCEEDED') return
    const batchId = String(message.payload?.batchId ?? '')

    // ── Guardião pré-log (subtarefa 3 da tarefa cadastro-banco-projeto-canonical-1) ──
    // Tudo abaixo roda ANTES do primeiro logOperation. Antes do guardião, uma
    // exceção de banco aqui vazia nua para o QueueConsumer: nack → attempt →
    // DLQ → DlqReconciler (family 'postdeploy') vê a linha pending/ausente e
    // re-enfileira → o MESMO erro de banco se repete — o loop
    // publicar→DLQ→re-enfileirar da investigação 2026-12-22
    // (memory/2026-12-22-investigacao-posdeploy.md), sem nenhuma evidência
    // persistida. O guardião troca a exceção nua por decisão explícita:
    //   • erro de BANCO (evidência mysql2 em isDatabaseFailureError) → guarda
    //     contexto (operação + evento estruturado + chat da tarefa vinculada)
    //     e ACK. Re-publicar sobre banco doente só re-alimenta o loop; a
    //     retomada é level-triggered — bootScan (batch sem linha) e
    //     resumePendingRetries (linha pending) re-dirigem quando o ambiente
    //     voltar.
    //   • erro NÃO-classificado → mesmo contexto e RETHROW: a taxonomia do
    //     consumidor decide (tentativas → DLQ com TerminalFailureHandler).
    //     DLQ consciente, nunca skip silencioso.
    // Claim `false` legítimo (duplicata) continua o skip honesto
    // 'postdeploy_already_claimed' — o que mascarava erro de banco como skip
    // era o catch→false dos claims, agora re-thrown e classificado aqui.
    let preLogStage = 'batch_id_lookup'
    try {
      if (!batchId) {
        preLogStage = 'missing_batch_id_log'
        await this.logError('postdeploy_missing_batch_id', message)
        return
      }

      // Verifica flag independente
      preLogStage = 'active_flag'
      if (!await this.isActive()) {
        preLogStage = 'active_flag_log'
        await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_disabled' })
        return
      }

      // Guarda da lane PRÓPRIA (subtarefa 3): ANTES do claim, verifica se há
      // vaga na lane de auditoria (MOTOR_POSTDEPLOY_MAX_CONCURRENT). A guarda
      // NUNCA consulta/consume motor_provider_limits (cota do pipeline
      // intocada pela auditoria). Lane cheia → NÃO reivindica o batch e
      // reemite a mesma mensagem para motor.postdeploy com timestamp futuro
      // (o outbox publica quando timestamp <= NOW()).
      preLogStage = 'lane_capacity'
      if (!await this.postDeployLaneHasCapacity()) {
        preLogStage = 'lane_capacity_log'
        await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_lane_full' })
        await this.safeRecord(batchId, 'postdeploy_lane_full', { delayMs: this.laneRetryDelayMs })
        await this.reemitLaneFull(message)
        return
      }

      // Claim atômico: INSERT IGNORE com status pending. Outra instância ou
      // chamada concorrente/repetida não executa segunda verificação.
      // Exceção: mensagem de retry (payload.retry===true, emitida por
      // applyVerdict/retomada do boot scan) — a linha já existe como pending
      // com retry_count>0; o INSERT IGNORE sempre devolvia affectedRows=0 e a
      // verificação morria em 'postdeploy_already_claimed' PARA SEMPRE (evidência
      // do incidente: linha 457 pending/retry_count=1 sem re-execução, mensagem
      // retry publicada 15/12 17:13Z). Claim de retry é um UPDATE condicional
      // atômico pending→running (migration 0138): duplicatas veem 'running' e
      // saltam; órfãs 'running' vencidas são retomadas pelo scan level-triggered.
      const isRetry = message.payload?.retry === true
      preLogStage = isRetry ? 'claim_retry' : 'claim'
      // Claim à prova de morte (tarefa posdeploy-claim-lease-resiliencia-1,
      // subtarefa 2): o execution_id DETERMINÍSTICO da execução que está
      // claimando é persistido NO MESMO UPDATE pending→running junto com a
      // lease curta de intenção. Sem ele (ou em mensagem sem executionId),
      // o comportamento histórico permanece — nunca piora.
      const claimed = isRetry
        ? await this.claimRetryVerification(batchId, String(message.executionId ?? ''))
        : await this.claimVerification(batchId)
      if (!claimed) {
        preLogStage = 'already_claimed_lookup'
        const existing = await this.findVerification(batchId)
        await this.logOperation(batchId, 'decision', 'skipped', message, {
          reasonCode: 'postdeploy_already_claimed',
          result: existing ? { verificationId: existing.id, status: existing.status } : {},
        })
        return
      }

      // Corrida da lane (subtarefa 3): outra auditoria ocupou a vaga entre a
      // guarda acima e o claim. Desfaz o claim pending recém-criado
      // atomicamente e reemite com delay — NUNCA deixar pending permanente.
      // (bootScan cobre o crash entre o DELETE e a reemissão: com a linha
      // removida, pv.id IS NULL e o batch volta a ser reivindicável.)
      preLogStage = 'lane_capacity_race'
      if (!await this.postDeployLaneHasCapacity()) {
        preLogStage = 'lane_capacity_race_log'
        await this.undoPendingClaim(batchId)
        await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_lane_full_race' })
        await this.safeRecord(batchId, 'postdeploy_lane_full', { delayMs: this.laneRetryDelayMs, race: true })
        await this.reemitLaneFull(message)
        return
      }
    } catch (error) {
      // handlePreLogFailure retorna (ack) somente quando a falha é de banco;
      // nos demais casos RE-LANÇA após persistir evidência — o return abaixo
      // é alcançável apenas no caminho de ack consciente.
      await this.handlePreLogFailure(batchId, message, error, preLogStage)
      return
    }

    const operationId = randomUUID()
    try {
      await this.logOperation(batchId, 'received', 'executed', message, { operationId })
      // Deploy manual não tem um endpoint ou evidência HTTP produzida pelo
      // motor. A conclusão é deliberadamente positiva e auditável, deixando
      // explícita a responsabilidade da verificação humana.
      if (message.payload?.deployKind === 'manual') {
        await this.safeRecord(batchId, 'postdeploy_manual_verification_required', {
          instruction: 'Verificar manualmente o serviço/projeto após a promoção.',
        })
        await this.persistVerification(batchId, 'consistent', JSON.stringify({ status: 'MANUAL', manualVerificationRequired: true }), 0)
        await this.logOperation(batchId, 'completed', 'succeeded', message, {
          operationId, reasonCode: 'manual_deploy_verification_required',
        })
        return
      }
      await this.runVerification(batchId, message, operationId)
    } catch (error) {
      // Falha do verificador NUNCA bloqueia o pipeline — estado terminal failed.
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[PostDeployVerifier] Falha na verificação do batch ${batchId}:`, detail)
      await this.logOperation(batchId, 'failed', 'failed', message, {
        operationId,
        reasonCode: 'postdeploy_verification_failed',
        result: { error: detail },
      })
      await this.persistVerification(batchId, 'failed', null, 0)
    }
  }

  /**
   * Decisão consciente do guardião pré-log (subtarefa 3 da tarefa
   * cadastro-banco-projeto-canonical-1) para exceções lançadas ANTES do
   * primeiro logOperation do handle(): isActive, guards de lane
   * (postDeployLaneHasCapacity/countLivePostDeployLeases), claims
   * (claimVerification/claimRetryVerification) e a consulta do skip
   * 'postdeploy_already_claimed' (findVerification).
   *
   * Nunca silenciosa: os três registros de contexto (linha de operação em
   * motor_operation_log, evento estruturado no sink de tarefas e mensagem no
   * chat da tarefa vinculada) são tentados SEMPRE, cada um fail-open — um
   * destino de auditoria quebrado não veta a decisão, e a operação usa o
   * sentinela 'unknown' quando o batchId nem chegou confirmado (mesmo
   * precedente de logError). A decisão é explícita e testada nos dois
   * caminhos:
   *   • evidência de BANCO (isDatabaseFailureError) ou infra de conexão
   *     (classifyMotorErrorDetail = 'infra') → RETORNA (consumer faz
   *     ack). A mensagem não é re-publicada — sobre banco doente isso recria o
   *     loop publicar→DLQ→re-enfileirar de 2026-12-22; a retomada
   *     level-triggered (bootScan p/ batch sem linha, resumePendingRetries p/
   *     linha pending) re-dirige o batch quando o ambiente voltar, e o alerta
   *     no chat dá ao humano a visão imediata do que não rodou.
   *   • qualquer outro erro → RE-LANÇA o erro original após a evidência: a
   *     taxonomia do QueueConsumer segue o fluxo terminal (tentativas → DLQ +
   *     TerminalFailureHandler). DLQ deliberada, com rastro — nunca a exceção
   *     nua que virava loop.
   */
  private async handlePreLogFailure(
    batchId: string,
    message: QueueMessage,
    error: unknown,
    stage: string,
  ): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error)
    // Parede de BANCO/INFRA ⇒ ack. 'infra' na taxonomia canônica cobre o erro
    // de conexão do pool (ECONNREFUSED/PROTOCOL_CONNECTION_LOST/…), que não é
    // especificamente de banco mas tem o mesmo destino consciente: sem banco
    // acessível, re-publicar só re-alimenta o loop. isDatabaseFailureError
    // cobre o resto da evidência mysql2 (ER_*/errno+sqlState/mensagem),
    // inclusive os determinísticos (ex.: 1146 'Table … doesn't exist' — a
    // digital do fallback local da investigação 2026-12-22), que viram alerta
    // humano imediato no chat em vez de tentativas queimadas até a DLQ.
    const database = isDatabaseFailureError(error) || classifyMotorErrorDetail(error).kind === 'infra'
    const decision = database ? 'ack' : 'dlq'
    const reasonCode = 'postdeploy_prelog_failure'
    const context = {
      stage,
      batchId: batchId || null,
      messageId: message.messageId,
      taskId: message.taskId ?? null,
      error: detail,
      database,
      decision,
    }
    console.error(
      `[PostDeployVerifier] Falha pré-log (estágio ${stage}) no batch ${batchId || '(sem batchId)'}: ${detail} — decisão: ${decision === 'ack'
        ? 'ack consciente (erro de banco: sem re-publicação; retomada level-triggered re-drive quando o ambiente voltar)'
        : 'DLQ deliberada (erro não-classificado: taxonomia do consumidor roteia)'}`,
    )
    // 1) Linha de operação — mesmo sem batchId confirmado (sentinela
    //    'unknown', precedente de logError). Fail-open: se o banco caiu,
    //    também é ele que recusa este INSERT.
    try {
      await this.logOperation(batchId || 'unknown', 'failed', 'failed', message, {
        reasonCode,
        input: { stage, batchId: batchId || null },
        result: { error: detail, database, decision },
      })
    } catch (logError) {
      console.warn('[PostDeployVerifier] falha ao registrar prelog_failure no operation log (fail-open):', logError instanceof Error ? logError.message : String(logError))
    }
    // 2) Evento estruturado no sink de tarefas (safeRecord já é fail-open).
    await this.safeRecord(batchId || 'unknown', reasonCode, context)
    // 3) Chat da tarefa vinculada — a auditoria não rodou; o humano precisa
    //    saber agora, não quando o batch virar zumbi. Fail-open.
    if (message.taskId) {
      try {
        await this.notifier.notify({
          taskId: message.taskId,
          blockReason: reasonCode,
          summary: `A verificação pós-deploy do batch ${batchId || '(sem batchId)'} falhou antes do primeiro registro (estágio ${stage}; causa: ${database ? 'banco de dados indisponível/inconsistente' : 'erro não classificado'}). Decisão: ${decision === 'ack'
            ? 'ack consciente — nenhuma mensagem re-publicada; a retomada level-triggered re-drive o batch quando o banco voltar'
            : 'DLQ deliberada via taxonomia do consumidor'}. Erro: ${detail}`,
        })
      } catch (notifyError) {
        console.warn('[PostDeployVerifier] falha ao alertar falha pré-log no chat da tarefa (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
      }
    }
    // 4) Decisão consciente: não-DB relança (caminho DLQ); DB retorna (ack).
    if (!database) {
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  private async runVerification(batchId: string, message: QueueMessage, operationId: string): Promise<void> {
    // Carrega contexto do batch (todas as tarefas)
    const tasks = await this.loadBatchTasks(batchId)
    if (tasks.length === 0) {
      await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_no_tasks' })
      return
    }

    // ── Alvo efetivo de banco por tarefa (subtarefa 6 — morte do falso-consistente) ──
    // O verificador só pode atestar consistência contra o banco que o runtime
    // consulta: o cadastro `core.projetos.db_*` é resolvido pelo ponto único da
    // subtarefa 5 (classificarCadastroDbProjeto). Incidente 2026-12-22: a
    // verificação 550 confirmou `prestadores` em `projeto_6241` (convenção)
    // enquanto o CRUD consulta o externo `bdportalemp` — CONSISTENTE mentiroso.
    const alvos = await this.resolverAlvosEfetivos(tasks)

    // ── Resgate de veredito órfão (subtarefa 2277) ────────────────────────
    // Mensagem marcada pela retomada level-triggered (bootScan/resume) para um
    // órfão da primeira rodada: o processo morreu, mas a sessão do Console pode
    // ter SOBREVIVIDO e concluído o veredito. Antes de re-dirigir execução
    // (custo real de missão nova), consulta a sessão pela key persistida pela
    // primitiva `session_create` (coluna monitor_session_key, migration 0141 —
    // mesma fonte do gerador puro da subtarefa 2). Resgatado: applyVerdict
    // direto + evento `postdeploy_orphan_rescued`, SEM nova missão ao monitor.
    // Qualquer outra condição (sem Console injetado, sem key, sessão viva ou
    // sem veredito parseável, erro HTTP) → segue o fluxo atual de
    // re-execução. O re-drive único é garantido porque toda execução concluída
    // persiste verdict_json — e o predicate órfão exige verdict_json IS NULL.
    if (message.payload?.orphan_resume === true) {
      const rescued = await this.rescueOrphanVerdict(batchId, tasks, message, operationId, alvos)
      if (rescued) return
    }

    // Carrega subtarefas, commits e test_runs para cada tarefa
    const context = await this.buildContext(batchId, tasks)

    // Resolve prompt gerenciado
    const prompt = await this.prompts.resolve(batchId, {
      batchId,
      tasks: context.tasks.map(t => ({
        taskId: t.task_id,
        title: t.titulo,
        description: t.descricao,
        criteria: t.criterios_aceite ?? '—',
        subtasks: context.subtasks.get(t.database_task_id) ?? [],
      })),
      commits: context.commits,
      testRuns: context.testRuns,
      deployDiagnostics: context.diagnostics,
      // Seção autoritativa com o alvo resolvido por tarefa (o resolver garante
      // a presença dela no texto final mesmo quando o template DB não tem o
      // marcador — mesmo padrão do postDeployProtocolGuard).
      alvos: montarSecaoAlvosPosDeploy(alvos),
    })

    // Carrega cadeia MONITOR do projeto e registra execução ativa do monitor.
    // task-p2-1116: o modelo inicial da cadeia vai na linha de execução para
    // que o Mapa de agentes exiba o modelo em uso pelo Monitor.
    const monitorExecutionId = buildPostdeployMonitorExecutionId(batchId, Date.now())
    const provider = await this.monitorProvider(tasks[0]!.project_slug)
    const models = await this.monitorModels(tasks[0]!.project_slug)
    // Timeout EFETIVO por projeto (subtarefa 4): coluna ?? env ?? 900s, clamp
    // ao teto. Usado no lease (expires_at = efetivo + 5min) e no deadlineAt do
    // executeTask — o teto do launcher (start.ts) é o mesmo, então o deadline
    // por projeto não é cortado pelos 900s fixos.
    const timeoutEfetivoMs = await this.resolveEffectiveTimeoutMs(tasks[0]!.project_slug)
    // Registro da execução + guarda da lane PRÓPRIA (subtarefa 3). Recusado
    // por lane cheia na corrida (outra auditoria ocupou a vaga após o claim):
    // desfaz o claim pending atomicamente e reemite com delay — nenhum
    // pending permanente (bootScan cobre crash entre o DELETE e a reemissão).
    if (!await this.registerMonitorExecution(monitorExecutionId, tasks[0]!.database_task_id, provider, models[0] ?? null, timeoutEfetivoMs)) {
      await this.undoPendingClaim(batchId)
      await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_lane_full_race' })
      await this.safeRecord(batchId, 'postdeploy_lane_full', { delayMs: this.laneRetryDelayMs, race: true })
      await this.reemitLaneFull(message)
      return
    }

    try {
      if (models.length === 0) {
        await this.logOperation(batchId, 'decision', 'skipped', message, { reasonCode: 'postdeploy_no_monitor_models' })
        return
      }

      // Executa missão com a cadeia MONITOR
      const execution = {
        taskId: tasks[0]!.task_id,
        databaseTaskId: tasks[0]!.database_task_id,
        projectId: tasks[0]!.projeto_id,
        sessionKind: 'monitor' as const,
        executionId: message.executionId,
        generation: 1,
        projectSlug: tasks[0]!.project_slug,
        repoPath: tasks[0]!.repo_path,
        worktreePath: '', // Verificação pós-deploy não precisa de worktree
        branchName: '',
        baseCommitSha: '',
        // Decisão Alexandre 2026-12-15: o monitor pós-deploy é o MESMO agente do
        // projeto já registrado no Gateway (agentes.openclaw_agent_id — mesma fonte
        // do MonitorResolutionConsumer). O id hardcoded 'monitor-pos-deploy' não
        // existe no openclaw.json: a sessão era criada mas o envio de mensagem
        // morria em HTTP 500 "Unknown agent id", mantendo todo veredito vazio.
        agentId: (tasks[0]!.agent_id || '').trim() || 'biblioteca-global',
        db: null,
        // Resgate de veredito órfão (subtarefa 2277): a primitiva
        // `session_create` notifica a key EXATA no momento da criação — é a
        // única janela em que o vínculo batch→sessão existe com o modelo
        // efetivo da tentativa (a cadeia pode escalar e taskId/executionId da
        // mensagem não são reconstruíveis após restart). Persistida na coluna
        // (migration 0141), a retomada consulta o Console por ela.
        // Fire-and-forget: falha do UPDATE nunca derruba a criação da sessão.
        onSessionCreated: ({ sessionKey }: { sessionId: string; sessionKey: string; model?: string | null }) => {
          void this.persistMonitorSessionKey(batchId, sessionKey)
        },
        // Tentativa de criação (subtarefa 2 — claim à prova de morte): a key
        // PREVISTA e a renovação da lease de intenção são gravadas ANTES do
        // primeiro createSession. Se o processo morrer entre o claim e a
        // criação real, a linha já carrega intenção + lease curta vencível em
        // MINUTOS (a retomada re-pendenciona via predicate de lease expirada,
        // sem esperar os ~20min da janela stale). Fire-and-forget: falha nunca
        // derruba a criação da sessão.
        onSessionCreateAttempt: (info: { sessionKey: string; modelName: string; taskId: string | number; blockerRef: string | number; attempt: number }) => {
          if (!String(info.sessionKey ?? '').trim()) return
          void this.recordPostDeployIntent({
            batchId,
            executionId: String(execution.executionId ?? ''),
            sessionKeyExpected: info.sessionKey,
          })
        },
        // Console API injetada pelo construtor (era literal `null` desde a
        // 1ª implementação — causa raiz dos 109 failed + 54 pending sem
        // veredito em ~2 meses: session_create sem Console esgota a cadeia
        // em ~0s com resposta vazia).
        consoleApi: this.consoleApi,
        logger: console,
      }

      const modelHeartbeat = setInterval(() => {
        void this.updateMonitorExecutionModel(monitorExecutionId, (execution as { model?: string }).model ?? models[0] ?? null, timeoutEfetivoMs).catch(error => {
          console.warn('[PostDeployVerifier] falha ao atualizar modelo da execução:', error instanceof Error ? error.message : String(error))
        })
      }, 30_000)
      modelHeartbeat.unref?.()
      // deadlineAt (subtarefa 4): o WorkerLauncher limita o orçamento externo
      // a min(globalTimeoutMs, deadlineAt - now). Sem isto o timeout por
      // projeto nunca chegaria ao launcher (a assinatura só expunha
      // timeoutMs/globalTimeoutMs do config — o teto fixo de 900s cortaria
      // qualquer projeto configurado acima disso).
      const deadlineAt = Date.now() + timeoutEfetivoMs
      let result: WorkerResult
      try {
        result = await this.worker.executeTask(
          execution,
          prompt.text,
          models,
          undefined,
          undefined,
          true, // allowNoChanges
          deadlineAt,
        )
      } finally {
        clearInterval(modelHeartbeat)
      }

      await this.safeRecord(batchId, 'postdeploy_verification_finished', {
        success: result.success,
        attempts: result.attempts,
        model: result.model ?? null,
        error: result.error ?? null,
      })

      // Parede física ≠ veredito do modelo (subtarefa 4): quando o worker
      // devolve success=false com erro de orçamento (compaction/output_limit/
      // run_timeout), o erro é PAREDE FÍSICA — nunca veredito parseado nem
      // persistido. Emite evento + alerta fail-open e segue o caminho de retry
      // dentro de maxRetries (status técnico 'failed' com evidência de parede,
      // não veredito). INCONCLUSIVO-com-raw-vazio mantém o comportamento
      // existente (alerta postdeploy_inconclusive_no_raw).
      if (!result.success) {
        const signature = classifyFailureSignature({ text: result.error ?? null })
        if (isBudgetFailureSignature(signature)) {
          const wallEvidence = {
            signature,
            label: failureSignatureLabel(signature),
            error: result.error ?? null,
            attempts: result.attempts,
            model: result.model ?? null,
          }
          await this.safeRecord(batchId, 'postdeploy_physical_wall', wallEvidence)
          try {
            await this.notifier.notify({
              taskId: tasks[0]!.task_id,
              blockReason: 'postdeploy_physical_wall',
              summary: `Verificação pós-deploy atingiu parede física (${wallEvidence.label}) — NÃO é veredito do modelo (batch ${batchId}). signature=${signature} error=${wallEvidence.error ?? '—'} attempts=${wallEvidence.attempts} model=${wallEvidence.model ?? '—'}.`,
            })
          } catch (notifyError) {
            console.warn('[PostDeployVerifier] falha ao alertar parede física (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
          }
          const currentRow = await this.findVerification(batchId)
          const retryCount = currentRow?.retry_count ?? 0
          if (retryCount < this.maxRetries) {
            // Retry técnico dentro do maxRetries (mesmo destino de retry do
            // caminho INCONCLUSIVO): reagenda a missão pelo outbox da fila
            // dedicada; nenhum veredito do modelo é aplicado.
            await this.persistVerification(batchId, 'failed', JSON.stringify({ wall: true, signature }), retryCount + 1)
            await this.safeRecord(batchId, 'postdeploy_physical_wall_rescheduled', { retryCount: retryCount + 1, signature })
            const retryMessage = createQueueMessage({
              type: 'DEPLOY_BATCH_SUCCEEDED',
              taskId: message.taskId,
              executionId: buildPostdeployRetryExecutionId(message.executionId, retryCount + 1),
              correlationId: message.correlationId ?? message.messageId,
              causationId: message.messageId,
              payload: { batchId, retry: true },
            })
            await this.insertRetryOutbox(this.pool, retryMessage)
          } else {
            // Retries esgotados: status técnico failed persistido (sem
            // veredito parseado) e alerta humano já emitido acima.
            await this.persistVerification(batchId, 'failed', JSON.stringify({ wall: true, signature }), retryCount)
          }
          await this.logOperation(batchId, 'failed', 'failed', message, { reasonCode: 'postdeploy_physical_wall', signature })
          return
        }
      }

      // Parse do veredito — todo texto do modelo passa pelo backstop de
      // credenciais ANTES de qualquer persistência/evento/chat (subtarefa 6:
      // "nenhuma credencial em logs/eventos/chat").
      let verdict = sanitizarVereditoPostDeploy(parsePostDeployVerdict(result.response ?? ''))

      // Gate do alvo efetivo (subtarefa 6): CONSISTENTE só sobrevive com os
      // efeitos provados no banco resolvido pelo cadastro. Sem prova (ou com
      // cadastro incompleto, onde o destino é irresolúvel), o veredito é
      // rebaixado para INCONCLUSIVO VISÍVEL — o ciclo de retry/notificação do
      // INCONCLUSIVO cuida do resto; nunca CONSISTENTE falso.
      if (verdict.status === 'CONSISTENTE') {
        const gate = gateConsistenteContraAlvos(textoDoVeredito(verdict), alvos)
        if (!gate.ok) {
          verdict = {
            ...verdict,
            status: 'INCONCLUSIVO',
            bloqueioAlvo: { reasonCode: gate.reasonCode, motivos: gate.motivos },
          }
          await this.safeRecord(batchId, 'postdeploy_consistente_bloqueado_alvo', {
            reasonCode: gate.reasonCode,
            motivos: gate.motivos,
            alvos: alvos.map(rotuloAlvoParaEvento),
          })
          console.warn(
            `[PostDeployVerifier] CONSISTENTE bloqueado pelo gate de alvo (batch ${batchId}, ${gate.reasonCode}): ` +
            gate.motivos.join(' | '),
          )
        }
      }

      // Formato ≠ capacidade: veredito parseável sem ::DONE:: é EVIDÊNCIA.
      // Com o rebrief da subtarefa 2, violação de protocolo não apaga a última
      // resposta da sessão — se o worker devolveu VEREDITO parseável mas
      // success=false (exaustão de tentativas por marcador ausente), o
      // veredito é registrado e aplicado normalmente, com aviso de protocolo
      // auditado. O alerta postdeploy_inconclusive_no_raw abaixo só dispara
      // para raw realmente vazio (comportamento preservado).
      if (!result.success && verdict.parseable) {
        await this.safeRecord(batchId, 'postdeploy_verdict_without_done_marker', {
          verdictStatus: verdict.status,
          attempts: result.attempts,
          model: result.model ?? null,
          error: result.error ?? null,
          responseLength: (result.response ?? '').length,
        })
      }

      // Parede física ≠ veredito do modelo: INCONCLUSIVO com raw vazio significa
      // que o worker não devolveu nenhum caractere (ex.: session_create sem
      // Console API). Emite alerta durável imediato + auditoria com a evidência
      // técnica, sem depender do retry silencioso deixar a verificação pending
      // sem sinal. Falha do alerta é fail-open (nunca bloqueia o pipeline).
      if (verdict.status === 'INCONCLUSIVO' && verdict.raw.trim() === '') {
        const wallEvidence = {
          error: result.error ?? null,
          attempts: result.attempts,
          model: result.model ?? null,
        }
        await this.safeRecord(batchId, 'postdeploy_inconclusive_empty_raw', wallEvidence)
        try {
          await this.notifier.notify({
            taskId: tasks[0]!.task_id,
            blockReason: 'postdeploy_inconclusive_no_raw',
            summary: `Verificação pós-deploy retornou INCONCLUSIVO com resposta vazia — parede física, não veredito do modelo (batch ${batchId}). error=${wallEvidence.error ?? '—'} attempts=${wallEvidence.attempts} model=${wallEvidence.model ?? '—'}.`,
          })
        } catch (notifyError) {
          console.warn('[PostDeployVerifier] falha ao alertar INCONCLUSIVO sem raw (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
        }
      }

      // Persiste verificação — retry_count PRESERVADO (não zerado): a
      // exaustão de retries em applyVerdict compara retry_count com maxRetries,
      // e zerar aqui faria o ciclo INCONCLUSIVO→retry→INCONCLUSIVO nunca
      // esgotar (reemissão infinita de missão do monitor). O defeito era
      // latente porque o claim de retry nunca funcionava — nenhuma execução
      // retryada chegava a este ponto.
      const currentRow = await this.findVerification(batchId)

      // Fim do ciclo estéril (frente 3 da tarefa posdeploy-claim-lease-resiliencia-1,
      // subtarefa 4): INCONCLUSIVO com raw vazio DUAS vezes seguidas não pode mais
      // re-pender indefinidamente — cada reemissão custa uma missão inteira do
      // monitor sem produzir evidência. A segunda ocorrência consecutiva encerra o
      // ciclo: status terminal 'failed', evento + alerta de bloqueio explícito
      // `verification_run_empty` no chat da tarefa e NENHUM retry agendado.
      // Critério conservador: streak SOMENTE entre runs consecutivos do MESMO
      // batch_id; qualquer outro desfecho (veredito parseável, CONSISTENTE ou raw
      // preenchido) zera a contagem. currentRow foi lida ANTES de qualquer escrita
      // deste run — nunca contém o veredito da execução atual.
      if (
        verdict.status === 'INCONCLUSIVO' &&
        verdict.raw.trim() === '' &&
        (() => {
          try {
            const anterior = JSON.parse(currentRow?.verdict_json ?? 'null') as { status?: string; raw?: string } | null
            return anterior != null && typeof anterior === 'object'
              && anterior.status === 'INCONCLUSIVO'
              && typeof anterior.raw === 'string'
              && anterior.raw.trim() === ''
          } catch {
            return false
          }
        })()
      ) {
        await this.persistVerification(batchId, 'failed', JSON.stringify(verdict), currentRow?.retry_count ?? 0)
        await this.safeRecord(batchId, 'postdeploy_verification_run_empty_blocked', {
          blockReason: 'verification_run_empty',
          retryCount: currentRow?.retry_count ?? 0,
          error: result.error ?? null,
          attempts: result.attempts,
          model: result.model ?? null,
        })
        try {
          await this.notifier.notify({
            taskId: tasks[0]!.task_id,
            blockReason: 'verification_run_empty',
            summary: `Verificação pós-deploy estéril duas vezes seguidas (INCONCLUSIVO com resposta vazia) — ciclo encerrado sem novo retry. Batch ${batchId}. Detalhes no evento postdeploy_verification_run_empty_blocked.`,
          })
        } catch (notifyError) {
          console.warn('[PostDeployVerifier] falha ao alertar verification_run_empty (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
        }
        return
      }
      await this.persistVerification(
        batchId,
        this.mapStatus(verdict.status),
        JSON.stringify(verdict),
        currentRow?.retry_count ?? 0,
      )

      // Aplica veredito
      await this.applyVerdict(batchId, verdict, tasks, message, operationId)

      await this.logOperation(batchId, 'completed', 'succeeded', message, {
        operationId,
        result: { 
          verdictStatus: verdict.status,
          taskCount: tasks.length,
          findingCount: verdict.findings.length,
        },
      })
    } finally {
      await this.unregisterMonitorExecution(monitorExecutionId)
    }
  }

  private async applyVerdict(
    batchId: string,
    verdict: PostDeployVerdict,
    tasks: BatchTaskContext[],
    message: QueueMessage,
    operationId: string,
  ): Promise<void> {
    if (verdict.status === 'CONSISTENTE') {
      // Apenas registra o resultado
      await this.safeRecord(batchId, 'postdeploy_consistente', {
        findingCount: verdict.findings.length,
      })
      return
    }

    if (verdict.status === 'INCONCLUSIVO') {
      // Reagenda uma vez, depois notifica humano
      const verification = await this.findVerification(batchId)
      if (verification && verification.retry_count < this.maxRetries) {
        await this.persistVerification(batchId, 'pending', JSON.stringify(verdict), verification.retry_count + 1)
        await this.safeRecord(batchId, 'postdeploy_inconclusivo_rescheduled', {
          retryCount: verification.retry_count + 1,
        })
        // Enqueue retry
        const retryMessage = createQueueMessage({
          type: 'DEPLOY_BATCH_SUCCEEDED',
          taskId: message.taskId,
          executionId: buildPostdeployRetryExecutionId(message.executionId, verification.retry_count + 1),
          correlationId: message.correlationId ?? message.messageId,
          causationId: message.messageId,
          payload: { batchId, retry: true },
        })
        await this.insertRetryOutbox(this.pool, retryMessage)
      } else {
        // Notifica humano
        await this.notifier.notify({
          taskId: tasks[0]!.task_id,
          blockReason: 'postdeploy_inconclusivo',
          summary: `Verificação pós-deploy inconclusiva após ${this.maxRetries} tentativas. Batch ${batchId}.`,
        })
        await this.safeRecord(batchId, 'postdeploy_inconclusivo_notified', {})
      }
      return
    }

    // INCONGRUENTE: cria tarefas corretivas (com anti-loop)
    for (const finding of verdict.findings) {
      const task = tasks.find(t => t.task_id === finding.taskId)
      if (!task) continue

      // Anti-loop: verifica contagem de correções para esta tarefa
      const count = await this.countCorrections(task.task_id)
      if (count >= this.maxCorrectionsPerTask) {
        // Notifica humano com histórico
        await this.notifier.notify({
          taskId: task.task_id,
          blockReason: 'postdeploy_anti_loop',
          summary: `Máximo de ${this.maxCorrectionsPerTask} correções atingido para tarefa ${task.task_id}. Finding: ${finding.description}`,
        })
        await this.safeRecord(batchId, 'postdeploy_anti_loop_triggered', {
          taskId: task.task_id,
          correctionCount: count,
          finding: finding.description,
        })
        continue
      }

      // Cria tarefa de correção (pausada)
      const correctionTaskId = await this.createCorrectionTask(
        task,
        finding,
        batchId,
        verdict,
      )

      // Falha COM exceção: registrada no próprio catch de createCorrectionTask
      // (motor_operation_log + alerta humano), onde o erro original está vivo.
      // Cobrimos também o retorno defensivo null SEM exceção (não deveria ocorrer).
      if (!correctionTaskId) {
        await this.reportCorrectionTaskFailure(
          batchId,
          task,
          finding,
          new Error('createCorrectionTask retornou null sem exceção'),
        )
        continue
      }

      await this.safeRecord(batchId, 'postdeploy_correction_task_created', {
        originTaskId: task.task_id,
        correctionTaskId,
        severity: finding.severity,
        finding: finding.description,
      })

      // Notifica humano (severity baixa pode só notificar)
      if (finding.severity !== 'low') {
        await this.notifier.notify({
          taskId: task.task_id,
          blockReason: 'postdeploy_incongruente',
          summary: `Tarefa corretiva ${correctionTaskId} criada para ${task.task_id}: ${finding.description}`,
        })
      }
    }
  }

  private async createCorrectionTask(
    originTask: BatchTaskContext,
    finding: PostDeployFinding,
    batchId: string,
    verdict: PostDeployVerdict,
  ): Promise<string | null> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()

      // External_id canônico compacto (≤64 chars/bytes — tarefas.external_id;
      // subtarefa 2 / classe 1320): título e descrição da mesma INSERT também
      // levam teto por bytes da coluna destino (varchar(200) / TEXT 65535).
      const { externalId, titulo, descricao } = composeCorrectionTaskInsert({
        originTask,
        finding,
        verdict,
        batchId,
      })

      // Insere tarefa pausada. `tarefas` NÃO tem coluna `status` física —
      // status é derivado (DerivedTaskStatusResolver); tarefa nova ⇒ 'planned'.
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO tarefas
           (external_id, projeto_id, titulo, descricao, tipo, paused_at, created_at, updated_at)
         VALUES
           (?, ?, ?, ?, 'desenvolvimento', NOW(), NOW(), NOW())`,
        [
          externalId,
          originTask.projeto_id,
          titulo,
          descricao,
        ],
      )

      const databaseTaskId = result.insertId

      // Evento created com ator monitor-pos-deploy
      const createdEvent = createQueueMessage({
        type: 'TASK_CREATED',
        taskId: externalId,
        executionId: boundedPostdeployId(`postdeploy-${batchId}`),
        correlationId: undefined,
        causationId: undefined,
        payload: {
          databaseTaskId,
          originTaskId: originTask.task_id,
          actor: 'monitor-pos-deploy',
          batchId,
          findingSeverity: finding.severity,
        },
      })
      await insertOutboxMessage(connection, createdEvent)

      // Evento TASK_RESUME_REQUESTED para retomar a tarefa
      const resumeEvent = createQueueMessage({
        type: 'TASK_RESUME_REQUESTED',
        taskId: externalId,
        executionId: boundedPostdeployId(`postdeploy-resume-${batchId}`),
        correlationId: undefined,
        causationId: createdEvent.messageId,
        payload: {
          databaseTaskId,
          resumedBy: 'monitor-pos-deploy',
        },
      })
      await insertOutboxMessage(connection, resumeEvent)

      await connection.commit()
      return externalId
    } catch (error) {
      await connection.rollback()
      console.error(`[PostDeployVerifier] Falha ao criar tarefa corretiva:`, error)
      // Subtarefa 4 — registra em motor_operation_log + alerta humano aqui,
      // onde o erro ORIGINAL ainda está vivo (o chamador só vê null).
      await this.reportCorrectionTaskFailure(batchId, originTask, finding, error)
      return null
    } finally {
      connection.release()
    }
  }

  private async countCorrections(originTaskId: string): Promise<number> {
    const [rows] = await this.pool.query<CorrectionCount[]>(
      `SELECT COUNT(*) AS correction_count
         FROM tarefas
        WHERE descricao LIKE ? AND tipo = 'desenvolvimento'`,
      [`%Tarefa origem: ${originTaskId}%`],
    )
    return rows[0]?.correction_count ?? 0
  }

  private async persistVerification(
    batchId: string,
    status: string,
    verdictJson: string | null,
    retryCount: number,
  ): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO motor_postdeploy_verifications
           (batch_id, status, verdict_json, retry_count, created_at, updated_at)
         VALUES
           (?, ?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE
           status = VALUES(status),
           verdict_json = VALUES(verdict_json),
           retry_count = VALUES(retry_count),
           updated_at = NOW()`,
        [batchId, status, verdictJson, retryCount],
      )
    } catch (error) {
      console.error(`[PostDeployVerifier] Falha ao persistir verificação:`, error)
      // Subtarefa 4 — observabilidade das falhas silenciosas pós-deploy:
      // a falha de INSERT em motor_postdeploy_verifications deixava rastro
      // apenas no stdout do container. Registra em motor_operation_log com
      // reason_code próprio e o erro preservado como detail; logar é sempre
      // fail-open (nunca pode derrubar o fluxo que já está em recuperação).
      await this.logPersistFailure(batchId, status, retryCount, error)
    }
  }

  /**
   * Observabilidade da falha de persistência do veredito (subtarefa 4):
   * grava linha 'failed'/'failed' em motor_operation_log com reason_code
   * `postdeploy_persist_failed` e a mensagem original do erro preservada.
   * Fail-open: uma falha de auditoria não pode agravar a falha que ela reporta.
   */
  private async logPersistFailure(
    batchId: string,
    status: string,
    retryCount: number,
    error: unknown,
  ): Promise<void> {
    try {
      const message = createQueueMessage({
        type: 'DEPLOY_BATCH_SUCCEEDED',
        taskId: batchId,
        executionId: boundedPostdeployId(`persist-failed-${batchId}`),
        correlationId: undefined,
        causationId: undefined,
        payload: { batchId },
      })
      await this.logOperation(batchId, 'failed', 'failed', message, {
        reasonCode: 'postdeploy_persist_failed',
        input: { targetTable: 'motor_postdeploy_verifications', status, retryCount },
        result: { error: error instanceof Error ? error.message : String(error) },
      })
    } catch (logError) {
      console.warn('[PostDeployVerifier] falha ao registrar persist_failed no operation log (fail-open):', logError instanceof Error ? logError.message : String(logError))
    }
  }

  /**
   * Observabilidade da falha de criação da tarefa corretiva (subtarefa 4):
   * grava linha 'failed'/'failed' em motor_operation_log com reason_code
   * `postdeploy_correction_task_failed` e dispara alerta humano — a entrega
   * do finding INCONGRUENTE foi perdida se ninguém corrigir. Ambos fail-open.
   */
  private async reportCorrectionTaskFailure(
    batchId: string,
    task: BatchTaskContext,
    finding: PostDeployFinding,
    error: unknown,
  ): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error)
    try {
      const message = createQueueMessage({
        type: 'DEPLOY_BATCH_SUCCEEDED',
        taskId: batchId,
        executionId: boundedPostdeployId(`correction-failed-${batchId}`),
        correlationId: undefined,
        causationId: undefined,
        payload: { batchId, originTaskId: task.task_id },
      })
      await this.logOperation(batchId, 'failed', 'failed', message, {
        reasonCode: 'postdeploy_correction_task_failed',
        input: { targetTable: 'tarefas', originTaskId: task.task_id, severity: finding.severity },
        result: { error: detail },
      })
    } catch (logError) {
      console.warn('[PostDeployVerifier] falha ao registrar correction_task_failed no operation log (fail-open):', logError instanceof Error ? logError.message : String(logError))
    }
    // Alerta humano além do log: a perda de entrega exige intervenção.
    try {
      await this.notifier.notify({
        taskId: task.task_id,
        blockReason: 'postdeploy_correction_task_failed',
        summary: `Falha ao criar tarefa corretiva pós-deploy para ${task.task_id} (batch ${batchId}, severidade ${finding.severity}). Finding não corrigido — erro: ${detail}`,
      })
    } catch (notifyError) {
      console.warn('[PostDeployVerifier] falha ao alertar correção perdida (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
    }
  }

  private async findVerification(batchId: string): Promise<VerificationState | null> {
    const [rows] = await this.pool.query<VerificationState[]>(
      `SELECT id, status, verdict_json, retry_count,
              claim_execution_id, intent_lease_expires_at, session_key_expected,
              monitor_session_key, created_at, updated_at
         FROM motor_postdeploy_verifications
        WHERE batch_id = ?
        LIMIT 1`,
      [batchId],
    )
    return rows[0] ?? null
  }

  /**
   * Claim atômico de verificação para um batch_id.
   *
   * Usa INSERT IGNORE apoiado na unique key uk_batch_id: se nenhuma linha
   * existir, insere com status='pending' (claim bem-sucedido); se já existir
   * (outra instância ou verificação completa), não altera nada e retorna false.
   *
   * Isso substitui a janela consulta-antes-de-inserção que permitia race
   * condition entre findVerification() e persistVerification().
   *
   * Guardião pré-log (subtarefa 3 da tarefa cadastro-banco-projeto-canonical-1):
   * o catch costumava devolver `false` — e o handle interpretava o `false` como
   * duplicata, registrando o skip 'postdeploy_already_claimed'. Erro de banco
   * ficava mascarado de skip silencioso (e a mensagem seguia viva para o loop
   * publicar→DLQ→re-enfileirar). Agora a exceção do pool é RE-LANÇADA sem
   * engolir: `false` voltou a significar SOMENTE 'já reivindicado', e falha de
   * infra vira falha classificada no handle() (handlePreLogFailure).
   */
  private async claimVerification(batchId: string): Promise<boolean> {
    let result: ResultSetHeader
    try {
      ;[result] = await this.pool.query<ResultSetHeader>(
        `INSERT IGNORE INTO motor_postdeploy_verifications
           (batch_id, status, created_at, updated_at)
         VALUES (?, 'pending', NOW(), NOW())`,
        [batchId],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha no claim atômico (relançada p/ guardião pré-log):', error)
      throw error
    }
    return result.affectedRows > 0
  }

  /**
   * Claim de RETROADA — compare-and-swap atômico pending→running (migration 0138).
   *
   * Mensagem `DEPLOY_BATCH_SUCCEEDED` com `payload.retry===true` chega sobre
   * uma linha que o INSERT IGNORE não consegue reivindicar (unique key em
   * batch_id ⇒ affectedRows=0 ⇒ skip 'postdeploy_already_claimed' — a linha
   * 457 do incidente ficou pending/retry_count=1 para sempre). O UPDATE
   * condicional casa SOMENTE em status='pending': a transição pending→running
   * é a claim — mensagens duplicadas ou instâncias concorrentes veem 'running'
   * (WHERE não casa ⇒ affectedRows=0) e desistem, SEM depender de resolução de
   * relógio (a CAS por updated_at seria loteria: DATETIME de resolução de
   * segundo, incidente re-executando no mesmo segundo do claim).
   *
   * retry_count>0 deixou de ser filtro do claim (subtarefa 2277): o órfão do
   * restart de 17/12 (17:18:59 UTC) é justamente pending/retry_count=0 — a
   * primeira execução claimou via INSERT IGNORE e morreu SEM re-pendenciar.
   * Quem passa a restringir o histórico é a VARREDURA (janela de 48h do
   * finished_at + janela stale do updated_at + lease viva em
   * motor_active_executions), nunca o claim; linhas terminal
   * ('consistent'/'failed'/...) nunca casam aqui porque só scan de
   * pending/running as alcança.
   *
   * O terminal é escrito por persistVerification(); INCONCLUSIVO regrava
   * 'pending' com retry_count+1 (applyVerdict), liberando a claim para o
   * próximo retry. Órfã 'running' (processo morto no meio) é re-pendenciada
   * por resetStaleRunningVerification() na retomada level-triggered.
   *
   * Exceção do pool é RE-LANÇADA (mesma regra do claimVerification: catch→false
   * mascarava erro de banco como 'already_claimed'; o guardião pré-log do
   * handle classifica — subtarefa 3, cadastro-banco-projeto-canonical-1).
   */
  private async claimRetryVerification(batchId: string, executionId?: string): Promise<boolean> {
    let result: ResultSetHeader
    const intentLeaseTtlSeconds = resolvePostDeployIntentLeaseTtlSeconds()
    // Intenção persistida NO MESMO ponto do claim pending→running (tarefa
    // posdeploy-claim-lease-resiliencia-1, subtarefa 2 — protocolo à prova de
    // morte). O UPDATE condicional casa SOMENTE em status='pending': a própria
    // CAS é o gate atômico; as colunas de intenção são escritas junto para que
    // um processo morto entre o claim e a criação da sessão deixe rastro com
    // lease curta (intent_lease_expires_at) — retomada re-pendenciona/resgata
    // em MINUTOS, sem esperar os ~20min da janela stale.
    const intentColumns = executionId !== undefined && executionId.length > 0
      ? `, claim_execution_id = ?, session_key_expected = NULL,
            intent_lease_expires_at = DATE_ADD(NOW(), INTERVAL ${intentLeaseTtlSeconds} SECOND)`
      : ''
    try {
      ;[result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications
            SET status = 'running', updated_at = NOW()${intentColumns}
          WHERE batch_id = ?
            AND status = 'pending'`,
        executionId !== undefined && executionId.length > 0 ? [boundedPostdeployId(executionId, 200), batchId] : [batchId],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha no claim de retry (relançada p/ guardião pré-log):', error)
      throw error
    }
    return result.affectedRows > 0
  }

  /**
   * Janela de graça de uma execução em 'running': timeoutMs do worker + 5 min
   * de margem (registro do monitor, writes de auditoria, skew de relógio).
   * Abaixo dela, uma linha 'running' é considerada execução VIVA e nenhum
   * scan a toca — é isso que impede o boot scan/retomada de duplicar uma
   * verificação em andamento ao trocar claims entre instâncias.
   */
  private get staleRunningMinutes(): number {
    return Math.ceil(this.timeoutMs / 60_000) + 5
  }

  /**
   * Re-pendencia uma linha 'running' ÓRFÃ (morto com o processo) — UPDATE
   * condicional atômico. Duas formas de órfã casam (subtarefa 2, task
   * posdeploy-claim-lease-resiliencia-1):
   *  1. janela clássica: status='running' AND updated_at vencido além de
   *     staleRunningMinutes (~20min) — comportamento histórico, linhas
   *     pré-migration 0142 (lease NULL) ficam somente nela;
   *  2. lease de INTENÇÃO expirada (migration 0142): processo morto entre o
   *     claim e a criação da sessão deixa `intent_lease_expires_at` vencer em
   *     MINUTOS (TTL MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS, default 120s) com
   *     `updated_at` novo — alcançada SEM esperar a janela longa, desde que
   *     não exista lease viva do dono em motor_active_executions (phase
   *     'postdeploy_monitor', mesmo padrão de prefixo do ORPHAN_FIRST_RUN_SQL).
   * A guarda mora neste UPDATE (e não só em quem SELECTa) porque a varredura
   * pode enxergar uma linha cujo dono seguiu vivo entre o SELECT e o reset;
   * execução viva nunca casa — a claim não é quebrada. Duas instâncias na
   * varredura: o vencedor do UPDATE segue para claimRetryVerification(); a
   * perdedora vê affectedRows=0 e desiste. retry_count>0 deixou de ser filtro
   * (subtarefa 2277): o restart também mata execuções da PRIMEIRA rodada
   * (retry_count=0, exatamente o órfão do batch deploy-0dd90fc7).
   */
  private async resetStaleRunningVerification(batchId: string): Promise<boolean> {
    try {
      const [result] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications pv
            SET pv.status = 'pending', pv.updated_at = NOW()
          WHERE pv.batch_id = ?
            AND pv.status = 'running'
            AND (
              pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
              OR (
                pv.intent_lease_expires_at IS NOT NULL
                AND pv.intent_lease_expires_at < NOW()
                AND NOT EXISTS (
                  SELECT 1 FROM motor_active_executions mae
                   WHERE mae.phase = 'postdeploy_monitor'
                     AND mae.expires_at > NOW()
                     AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
                )
              )
            )`,
        [batchId, this.staleRunningMinutes],
      )
      return result.affectedRows > 0
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao re-pendenciar running órfã:', error)
      return false
    }
  }

  /**
   * Guarda de "dono vivo" para a claim-cremação (subtarefa 3) — a MESMA
   * disciplina de `resetStaleRunningVerification`: mora no SELECT e em cada
   * UPDATE CAS, porque entre a leitura e a cremação o dono pode ter seguido
   * vivo. Duas camadas:
   *  1. lease de INTENÇÃO (migration 0142) ainda vigente ⇒ claim recente,
   *     dono presumidamente vivo (a janela claim→registerMonitorExecution é
   *     coberta por ela; vencida em minutos, TTL MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS);
   *  2. nenhuma lease viva em motor_active_executions (phase
   *     'postdeploy_monitor', prefixo `postdeploy-<batchId>-` comparado por
   *     LEFT + CHAR_LENGTH exato) ⇒ o processo que claimou morreu (registro
   *     happens antes de qualquer session_create e o heartbeat renova
   *     expires_at até o fim da execução).
   */
  private static readonly CREMATION_NO_LIVE_OWNER_SQL = `
            AND (pv.intent_lease_expires_at IS NULL OR pv.intent_lease_expires_at < NOW())
            AND NOT EXISTS (
              SELECT 1 FROM motor_active_executions mae
               WHERE mae.phase = 'postdeploy_monitor'
                 AND mae.expires_at > NOW()
                 AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
            )`

  /**
   * Claim-cremação determinística (tarefa posdeploy-claim-lease-resiliencia-1,
   * subtarefa 3) — predicado PARALELO à janela longa de stale.
   *
   * Linha 'running' cuja sessão NÃO existe no Console (describe → HTTP 404,
   * `isSessionNotFoundError`) E sem dono vivo (guarda CREMATION_NO_LIVE_OWNER_SQL)
   * = claim queimado: re-pende IMEDIATAMENTE com retry_count+1, SEM esperar
   * staleRunningMinutes (~20min). Incidente 22/12 (memory/2026-12-22-investigacao-posdeploy.md):
   * restart do MySQL derrubou o motor entre claim e criação de sessão; as
   * linhas 555/559/563 ficaram 'running' com sessão 404 em ciclo estéril — a
   * janela longa e a lease de intenção resgatam SEM re-execução, mas nada
   * LIMITAVA o ciclo; aqui cada cremação consome um retry e a exaustão
   * terminaliza.
   *
   * Conservador por construção:
   *  - sem `rescueConsoleApi` injetado ⇒ no-op (fallback: comportamento de
   *    hoje — janela longa + predicate de lease da subtarefa 2);
   *  - linha sem key (nem monitor_session_key nem session_key_expected, os
   *    rastros gravados pela subtarefa 2) ⇒ não é candidata (sem describe não
   *    há certeza; o vencimento da lease cuida);
   *  - describe OK (sessão VIVA) ⇒ NUNCA crema; erro NÃO-404 (transiente,
   *    5xx, rede, parse) ⇒ NUNCA crema — sem certeza absoluta de que a sessão
   *    morreu, o claim fica intacto;
   *  - a adjudicação vive no CAS de cada UPDATE (não só no SELECT): dono vivo
   *    surgido entre a leitura e a cremação faz o UPDATE não casar.
   *
   * Limite: o CAS de re-pendência exige `retry_count < maxRetries` (mesmo
   * gate de applyVerdict). Na exaustão, desfecho TERMINAL explícito — status
   * técnico 'failed' (mesma forma da parede física, veredito antigo
   * preservado via COALESCE) + alerta humano + auditoria; nunca re-pende
   * indefinidamente e nenhuma varredura posterior toca linha terminal.
   *
   * A re-pendência NÃO publica mensagem aqui: pending + retry_count>0 casa no
   * predicate clássico da MESMA varredura que chama este método
   * (bootScan/resumePendingRetries executam-no ANTES do SELECT principal),
   * então o re-drive segue o caminho único já testado (sem duplicar outbox).
   * Nunca lança: erro de consulta/Console vira log e a varredura continua.
   */
  async cremateBurnedClaims(): Promise<number> {
    if (!this.rescueConsoleApi) return 0
    let cremated = 0
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & {
        batch_id: string
        retry_count: number | null
        claim_execution_id: string | null
        session_key: string | null
        primary_task_id: string | null
      }>>(
        `SELECT pv.batch_id,
                pv.retry_count,
                pv.claim_execution_id,
                -- Key do describe: a REAL criada pela primitiva (0141) ou a PREVISTA
                -- gravada pelo hook da tentativa (0142) — ambas fontes da subtarefa 2.
                COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) AS session_key,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('pv.batch_id')} AS primary_task_id
           FROM motor_postdeploy_verifications pv
           JOIN deploy_batches db ON db.batch_id = pv.batch_id
          WHERE db.status = 'succeeded'
            AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
            AND pv.status = 'running'
            AND COALESCE(NULLIF(pv.monitor_session_key, ''), NULLIF(pv.session_key_expected, '')) IS NOT NULL
            ${PostDeployVerifier.CREMATION_NO_LIVE_OWNER_SQL}`,
      )
      if (rows.length === 0) return 0

      for (const row of rows) {
        const batchId = String(row.batch_id)
        const sessionKey = String(row.session_key ?? '').trim()
        if (!sessionKey) continue

        // agentId da MESMA fonte do resgate órfão (tarefa do lote via
        // BATCH_TASKS_SQL; fallback canônico) — describe é keyed por key+agentId.
        let agentId = 'biblioteca-global'
        try {
          const tasks = await this.loadBatchTasks(batchId)
          agentId = (tasks[0]?.agent_id || '').trim() || agentId
        } catch {
          // sem contexto de tarefa o describe ainda decide pela key
        }

        // O predicado determinístico é o describe: só o 404 CANÔNICO
        // (`Console HTTP 404: …`, ConsoleHttpApi.request) prova que a sessão
        // não existe. Sessão viva ou erro incerto ⇒ nunca crema.
        try {
          await this.rescueConsoleApi.getSessionStatus({ sessionId: '', sessionKey, agentId })
          continue
        } catch (error) {
          if (!isSessionNotFoundError(error)) {
            console.warn(`[PostDeployVerifier] Claim-cremação — describe incerto p/ batch ${batchId} (fallback: janela longa + lease):`, error instanceof Error ? error.message : String(error))
            continue
          }
        }

        const outcome = await this.cremateOrTerminalizeClaim(batchId)
        if (outcome === 'skipped') continue
        cremated += 1
        const executionId = String(row.claim_execution_id ?? '').trim()
        const retryCount = Number(row.retry_count ?? 0)
        if (outcome === 'cremated') {
          await this.safeRecord(batchId, 'postdeploy_claim_cremation', {
            batchId,
            executionId: executionId || null,
            sessionKey,
            motivo: 'console_404_sem_lease_viva',
            retryCount: retryCount + 1,
            maxRetries: this.maxRetries,
          })
          console.warn(`[PostDeployVerifier] Claim-cremação: batch ${batchId} re-pendente com retry_count=${retryCount + 1}/${this.maxRetries} — sessão ${sessionKey} 404 no Console sem dono vivo`)
        } else {
          await this.safeRecord(batchId, 'postdeploy_claim_cremation_exhausted', {
            batchId,
            executionId: executionId || null,
            sessionKey,
            motivo: 'console_404_sem_lease_viva',
            retryCount,
            maxRetries: this.maxRetries,
          })
          console.warn(`[PostDeployVerifier] Claim-cremação EXAUSTO retries: batch ${batchId} terminalizado 'failed' (retry_count=${retryCount} >= maxRetries=${this.maxRetries})`)
          try {
            await this.notifier.notify({
              taskId: String(row.primary_task_id ?? '').trim() || batchId,
              blockReason: 'postdeploy_claim_cremation_exhausted',
              summary: `Claim pós-deploy queimado re-pendente desde sempre no mesmo padrão (sessão ${sessionKey} → 404 no Console, sem lease viva) após ${retryCount} retry(ies) (máx ${this.maxRetries}). Verificação terminalizada como 'failed' técnico sem re-pendência (batch ${batchId}).`,
            })
          } catch (notifyError) {
            console.warn('[PostDeployVerifier] falha ao alertar cremação exausta (fail-open):', notifyError instanceof Error ? notifyError.message : String(notifyError))
          }
        }
      }
    } catch (error) {
      // Cremação nunca derruba a varredura que a chama (boot/startup) — o
      // fallback (janela longa + lease) segue válido independente daqui.
      console.error('[PostDeployVerifier] Claim-cremação determinística falhou:', error)
    }
    return cremated
  }

  /**
   * CAS da claim-cremação (subtarefa 3) — dois UPDATEs atômicos, na ordem:
   *  1. re-pendência com retry_count+1 (dentro do limite `retry_count <
   *     maxRetries`); limpa as colunas de INTENÇÃO da claim queimada
   *     (execution_id/session_key_expected/lease) — a próxima claim grava as
   *     suas; monitor_session_key é PRESERVADA como ancora de describe e
   *     evidência (a próxima criação real a regrava);
   *  2. exaustão (`retry_count >= maxRetries`): desfecho terminal 'failed'
   *     técnico com marcador no verdict_json (COALESCE preserva veredito
   *     antigo como evidência), nunca mais alcançada por scan algum
   *     (predicates exigem pending/running).
   * Ambos carregam a guarda de dono vivo: corrida com claim/registro recente
   * faz o UPDATE não casar (⇒ 'skipped', nenhuma linha tocada).
   */
  private async cremateOrTerminalizeClaim(
    batchId: string,
  ): Promise<'cremated' | 'terminal' | 'skipped'> {
    try {
      const [cremated] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications pv
            SET pv.status = 'pending',
                pv.retry_count = pv.retry_count + 1,
                pv.claim_execution_id = NULL,
                pv.session_key_expected = NULL,
                pv.intent_lease_expires_at = NULL,
                pv.updated_at = NOW()
          WHERE pv.batch_id = ?
            AND pv.status = 'running'
            AND pv.retry_count < ?
            ${PostDeployVerifier.CREMATION_NO_LIVE_OWNER_SQL}`,
        [batchId, this.maxRetries],
      )
      if (cremated.affectedRows > 0) return 'cremated'

      const [terminal] = await this.pool.query<ResultSetHeader>(
        `UPDATE motor_postdeploy_verifications pv
            SET pv.status = 'failed',
                pv.verdict_json = COALESCE(pv.verdict_json, ?),
                pv.claim_execution_id = NULL,
                pv.session_key_expected = NULL,
                pv.intent_lease_expires_at = NULL,
                pv.updated_at = NOW()
          WHERE pv.batch_id = ?
            AND pv.status = 'running'
            AND pv.retry_count >= ?
            ${PostDeployVerifier.CREMATION_NO_LIVE_OWNER_SQL}`,
        [
          JSON.stringify({ claimBurned: true, motivo: 'console_404_sem_lease_viva' }),
          batchId,
          this.maxRetries,
        ],
      )
      if (terminal.affectedRows > 0) return 'terminal'
      return 'skipped'
    } catch (error) {
      console.error('[PostDeployVerifier] Falha no CAS da claim-cremação:', error)
      return 'skipped'
    }
  }

  /**
   * Persiste a sessionKey criada pela primitiva `session_create` na linha de
   * verificação (coluna monitor_session_key, migration 0141 — subtarefa 2277).
   * `updated_at = updated_at` é intencional: o UPDATE é neutro no relógio de
   * stale — capturar a key no meio de uma execução viva não pode atrasar a
   * detecção de órfão (e a coluna é escrita uma única vez por claim).
   * Fire-and-forget: falha nunca derruba a criação da sessão (resgate vira
   * re-execução pura — comportamento anterior).
   */
  private async persistMonitorSessionKey(batchId: string, sessionKey: string): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE motor_postdeploy_verifications
            SET monitor_session_key = ?, updated_at = updated_at
          WHERE batch_id = ?`,
        [boundedPostdeployId(sessionKey, 255), batchId],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao persistir monitor_session_key:', error)
    }
  }

  /**
   * Intenção do claim pós-deploy (tarefa posdeploy-claim-lease-resiliencia-1,
   * subtarefa 2 — protocolo de claim à prova de morte). Chamada pelo hook
   * `onSessionCreateAttempt` da primitiva session_create ANTES do primeiro
   * createSession e renovada a cada POSTDEPLOY_LEASE_RENEW_MS enquanto o dono
   * aguarda. Grava na linha (migration 0142):
   *  - `session_key_expected`: key PREVISTA reconstruída pelo gerador puro
   *    buildMonitorSessionKey (mesma fonte da criação real);
   *  - `intent_lease_expires_at`: renovação da lease curta de intenção
   *    (TTL MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS, default 120s).
   *
   * Guards conservadores: só casa em status='running' E apenas quando ainda há
   * execução viva — NUNCA sobrescreve a intenção de um dono mais recente nem
   * toca linhas terminalizadas; um processo morto deixa a lease vencer e os
   * predicates de retomada (ORPHAN_FIRST_RUN_SQL / varreduras) passam a
   * alcançá-lo em MINUTOS.
   *
   * `updated_at = updated_at` é intencional (mesmo padrão do monitor_session_key)
   * — o UPDATE é neutro no relógio de stale; capturar intenção durante execução
   * viva não pode atrasar a detecção de órfão.
   */
  private async recordPostDeployIntent(input: {
    batchId: string
    executionId: string
    sessionKeyExpected?: string | null
  }): Promise<void> {
    const ttlSeconds = resolvePostDeployIntentLeaseTtlSeconds()
    try {
      await this.pool.query(
        `UPDATE motor_postdeploy_verifications pv
            JOIN motor_active_executions mae ON mae.execution_id = ?
           SET pv.session_key_expected = COALESCE(?, pv.session_key_expected),
               pv.claim_execution_id = ?,
               pv.intent_lease_expires_at = DATE_ADD(NOW(), INTERVAL ${ttlSeconds} SECOND),
               pv.updated_at = pv.updated_at
          WHERE pv.batch_id = ? AND pv.status = 'running'`,
        [
          boundedPostdeployId(input.executionId, 200) || input.executionId,
          input.sessionKeyExpected != null && String(input.sessionKeyExpected).trim().length > 0
            ? boundedPostdeployId(String(input.sessionKeyExpected), 255)
            : null,
          boundedPostdeployId(input.executionId, 200) || input.executionId,
          input.batchId,
        ],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao registrar intenção do claim pós-deploy:', error)
    }
  }

  /**
   * Resgate de veredito órfão (subtarefa 2277) — chamado por runVerification
   * quando a mensagem da retomada carrega `orphan_resume:true`. Antes de
   * re-dirigir a execução do monitor (missão nova = custo real de modelo),
   * verifica se a SESSÃO da execução morta sobreviveu ao processo e concluiu
   * um veredito parseável; se sim, aplica-o diretamente (applyVerdict) sem
   * novo dispatch, registrando `postdeploy_orphan_rescued`.
   *
   * Guards (todos devolvem false → fluxo atual de re-execução):
   * - sem rescueConsoleApi injetado (testes/boot sem Console canônico);
   * - linha sem key persistida (pré-migration ou morte antes do
   *   session_create) — nunca se chuta a key por reconstrução: o vínculo é a
   *   MESMA fonte da criação (hook da primitiva);
   * - linha sem status 'running' (claim CAS própria não confirmada) ou com
   *   verdict_json já persistido (nunca sobrescrever veredito);
   * - getSessionStatus lança erro HTTP, sessão não concluída, sem
   *   lastResponse, ou veredito não parseável (parsePostDeployVerdict).
   * Falha do resgate é sempre fail-open para a re-execução — o órfão nunca
   * fica pendente de novo por erro do caminho de resgate.
   */
  private async rescueOrphanVerdict(
    batchId: string,
    tasks: BatchTaskContext[],
    message: QueueMessage,
    operationId: string,
    alvos: AlvoEfetivoPosDeploy[],
  ): Promise<boolean> {
    if (!this.rescueConsoleApi) return false

    const row = await this.findVerification(batchId)
    if (!row || row.status !== 'running' || row.verdict_json != null) return false
    const sessionKey = String(row.monitor_session_key ?? '').trim()
    if (!sessionKey) return false

    const agentId = (tasks[0]?.agent_id || '').trim() || 'biblioteca-global'
    let lastResponse: string | undefined
    try {
      // AnalystSession é keyed por sessionKey+agentId (ConsoleHttpApi
      // `/api/sessions/describe?key=…&agentId=…`) — sessionId não é usado.
      const status = await this.rescueConsoleApi.getSessionStatus({ sessionId: '', sessionKey, agentId })
      if (!status.isComplete) return false
      lastResponse = status.lastResponse
    } catch (error) {
      console.warn(`[PostDeployVerifier] Resgate órfão — getSessionStatus falhou (fail-open p/ re-execução) batch=${batchId}:`, error instanceof Error ? error.message : String(error))
      return false
    }
    if (!lastResponse || lastResponse.trim() === '') return false

    const verdict = sanitizarVereditoPostDeploy(parsePostDeployVerdict(lastResponse))
    if (!verdict.parseable) return false

    // Gate do alvo efetivo também no resgate (subtarefa 6): o veredito
    // sobrevivente da sessão sofre a mesma regra — CONSISTENTE sem prova no
    // banco resolvido é rebaixado a INCONCLUSIVO (o fluxo acima de re-execução
    // fica para o retry do applyVerdict, com o alvo no prompt).
    if (verdict.status === 'CONSISTENTE') {
      const gate = gateConsistenteContraAlvos(textoDoVeredito(verdict), alvos)
      if (!gate.ok) {
        verdict.status = 'INCONCLUSIVO'
        verdict.bloqueioAlvo = { reasonCode: gate.reasonCode, motivos: gate.motivos }
        await this.safeRecord(batchId, 'postdeploy_consistente_bloqueado_alvo', {
          reasonCode: gate.reasonCode,
          motivos: gate.motivos,
          alvos: alvos.map(rotuloAlvoParaEvento),
          origem: 'resgate_orfao',
        })
        console.warn(
          `[PostDeployVerifier] CONSISTENTE resgatado bloqueado pelo gate de alvo (batch ${batchId}, ${gate.reasonCode}): ` +
          gate.motivos.join(' | '),
        )
      }
    }

    // Resgate: veredito sobrevivente aplicado SEM nova missão. retry_count
    // preservado (0 — órfão de primeira rodada); persistVerification fecha o
    // ciclo órfão (verdict_json preenchido ⇒ predicate nunca mais casa).
    await this.persistVerification(batchId, this.mapStatus(verdict.status), JSON.stringify(verdict), row.retry_count)
    await this.safeRecord(batchId, 'postdeploy_orphan_rescued', {
      sessionKey,
      agentId,
      verdictStatus: verdict.status,
      findingCount: verdict.findings.length,
      newMissionDispatched: false,
    })
    await this.applyVerdict(batchId, verdict, tasks, message, operationId)
    await this.logOperation(batchId, 'completed', 'succeeded', message, {
      operationId,
      reasonCode: 'postdeploy_orphan_rescued',
      result: {
        verdictStatus: verdict.status,
        taskCount: tasks.length,
        findingCount: verdict.findings.length,
      },
    })
    return true
  }

  /**
   * Predicate SQL — órfão da PRIMEIRA rodada (subtarefa 2277, resgate de
   * veredito órfão). A primeira execução claima via INSERT IGNORE e roda com
   * status 'pending' (nunca vira 'running'); quando o processo morre no meio
   * (restart da API 17/12 17:18:59 UTC), a linha fica pending/retry_count=0/
   * sem veredito e a lease vence com o dono — o ActiveExecutionSweeper limpa a
   * lease sem re-drive e a verificação morreria para sempre (linha 512).
   * O predicate é conservador por três camadas:
   *  1. `verdict_json IS NULL` — retry genuíno (INCONCLUSIVO aplicado) tem
   *     veredito persistido e continua no fluxo histórico de retry_count>0;
   *  2. `updated_at` vencido além de staleRunningMinutes — execução viva
   *     nunca é alcançada pela janela de stale;
   *  3. NOT EXISTS lease viva em motor_active_executions (phase
   *     'postdeploy_monitor', prefixo `postdeploy-<batchId>-` do
   *     buildPostdeployMonitorExecutionId, expires_at renovado por heartbeat)
   *     — mesmo com updated_at parado, dono vivo protege a linha. A comparação
   *     é por prefixo EXATO (LEFT + CHAR_LENGTH), não LIKE: batch_ids com `_`
   *     não viram curinga. A contagem de CHAR_LENGTH parte do id completo
   *     `postdeploy-` (11) + batch + `-` (1) = +12; truncamento do sufixo de
   *     timestamp (boundedPostdeployId preserva o início) não quebra o prefixo.
   * Histórico pré-fix (~54 linhas pending retry_count=0) fica fora porque as
   * varreduras só alcançam batches succeeded nas últimas 48h (janela
   * preservada — critério de aceite).
   */
  private static readonly ORPHAN_FIRST_RUN_SQL = `(
    pv.retry_count = 0
    AND pv.verdict_json IS NULL
    AND pv.status IN ('pending', 'running')
    AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
    AND NOT EXISTS (
      SELECT 1 FROM motor_active_executions mae
       WHERE mae.phase = 'postdeploy_monitor'
         AND mae.expires_at > NOW()
         AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
    )
  )`

  /**
   * Predicate SQL — linha `pending` PROMOVIDA MANUALMENTE com veredito antigo
   * preservado (subtarefa 4, tarefa cadastro-banco-projeto-canonical-1 —
   * investigação 2026-12-22, memory/2026-12-22-investigacao-posdeploy.md).
   *
   * A operação de promover verificações terminalizadas de volta a 'pending'
   * (ex.: linhas 552/494/488/485) PRESERVA o verdict_json como evidência e
   * naturalmente zera retry_count. Essa forma não casa com nenhum predicate
   * anterior: a branche clássica exige `retry_count > 0`, e o
   * ORPHAN_FIRST_RUN_SQL exige `verdict_json IS NULL`. Sem este predicate, a
   * promoção manual só funcionava após HACK de retry_count ou re-injeção de
   * mensagem — e o caminho de mensagem morria no QueueConsumer
   * ('invalid-message': varreduras publicavam taskId vazio; digital dos
   * arquivos `motor_dlq_archive` com `deadLetterReason: invalid-message`). Os
   * scans passaram a publicar taskId válido (tarefa primária do lote — abaixo),
   * e este predicate garante que a forma natural de promoção manual seja
   * alcançada pela retomada level-triggered dentro da janela de 48h.
   *
   * Conservador nas MESMAS três camadas do predicate órfão:
   *  1. `pending` + `verdict_json IS NOT NULL` + `retry_count = 0` — o fluxo
   *     normal INCONCLUSIVO regrava pending sempre com retry_count+1,
   *     portanto esta forma só existe por promoção; linhas promovidas com
   *     `retry_count > 0` (o hack de 2026-12-22) já casam na branche clássica;
   *  2. `updated_at` vencido além de staleRunningMinutes — `updated_at` tem
   *     `ON UPDATE CURRENT_TIMESTAMP`, então a própria promoção reinicia o
   *     relógio: a linha ganha chance primeiro pelo caminho normal de mensagem
   *     e só depois a varredura a toca;
   *  3. NOT EXISTS lease viva em motor_active_executions (phase
   *     'postdeploy_monitor', prefixo `postdeploy-<batchId>-` comparado por
   *     LEFT + CHAR_LENGTH EXATO, não LIKE) — dono vivo protege a linha.
   *
   * A janela de 48h do batch (deploy_batches.finished_at) é PRESERVADA: linhas
   * fora dela usam o caminho manual documentado em
   * `projects/gerenteagentes/docs/POSTDEPLOY-VERIFIER.md` (re-injeção via
   * motor_outbox com payload canônico). A reemissão é idempotente: o
   * consumidor executa somente via claim CAS pending→running — duplicatas e
   * redelivery da DLQ não duplicam a verificação.
   */
  private static readonly MANUAL_PROMOTION_SQL = `(
    pv.status = 'pending'
    AND pv.verdict_json IS NOT NULL
    AND pv.retry_count = 0
    AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)
    AND NOT EXISTS (
      SELECT 1 FROM motor_active_executions mae
       WHERE mae.phase = 'postdeploy_monitor'
         AND mae.expires_at > NOW()
         AND LEFT(mae.execution_id, CHAR_LENGTH(pv.batch_id) + 12) = CONCAT('postdeploy-', pv.batch_id, '-')
    )
  )`

  /**
   * Identificador canônico da tarefa primária do lote para mensagens de
   * varredura (subtarefa 4). O QueueConsumer REJEITA mensagem com taskId vazio
   * ('invalid-message' → DLQ → loop publicar→DLQ→re-enfileirar→arquivar da
   * investigação 2026-12-22). Scans publicam, portanto, a mesma forma canônica
   * de task_id do BATCH_TASKS_SQL (COALESCE(NULLIF(external_id,''), id)); se o
   * lote não tem tarefa resolvível, o batchId entra como fallback — sempre
   * não-vazio e auditável (o verificador é keyed por payload.batchId e ignora
   * taskId no roteamento).
   */
  private static readonly SCAN_TASK_ID_SUBSQL = (column: string) => `(
        SELECT COALESCE(NULLIF(t.external_id, ''), CAST(t.id AS CHAR))
          FROM deploy_requests dr
          JOIN tarefas t ON t.id = dr.tarefa_id
         WHERE dr.batch_id = ${column}
         ORDER BY dr.id
         LIMIT 1
      )`

  /**
   * Retomada level-triggered de retries perdidos (regra MEMORY 2026-12-04 —
   * evento sozinho não garante retomada: o swap de container pode perder a
   * mensagem retry publicada no outbox, deixando a linha pending/retry_count>0
   * sem re-execução — exatamente o defecto da linha 457 do incidente
   * postdeploy-done-marker; e o mesmo swap pode matar uma execução já
   * claimada, deixando a linha 'running' órfã para sempre).
   *
   * Varre linhas de batches succeeded nas últimas 48h:
   * - pending com retry_count>0 → reemite a mensagem retry;
   * - 'running' com updated_at vencido (timeoutMs + margem) → re-pendencia
   *   atomicamente (resetStaleRunningVerification) e só então reemite —
   *   execução viva nunca é tocada;
   * - órfão da primeira rodada (predicate ORPHAN_FIRST_RUN_SQL: pending/
   *   running, retry_count=0, sem veredito, sem lease viva, updated_at
   *   vencido) → reemite com `orphan_resume:true`; o consumidor tenta PRIMEIRO
   *   o resgate do veredito pela sessão persistida (migration 0141) antes de
   *   re-dirigir execução — veredito sobrevivente ao processo é aplicado sem
   *   missão nova (subtarefa 2277);
   * - promoção manual (predicate MANUAL_PROMOTION_SQL: pending, veredito
   *   antigo preservado, retry_count=0, updated_at vencido, sem lease viva) →
   *   reemite retry SEM `orphan_resume` (o pedido do operador é verificação
   *   NOVA; o veredito velho é sobrescrito pelo novo no persist final).
   * Toda mensagem de varredura carrega taskId válido (tarefa primária do lote,
   * fallback batchId) — nunca mais 'invalid-message' na DLQ (subtarefa 4).
   * A re-emissão é idempotente: o consumidor só executa se o claim
   * pending→running casar — duplicatas não executam em paralelo.
   * Linhas terminalizadas ('consistent'/'failed'/...) nunca são tocadas — o
   * predicate exige pending/running.
   *
   * NUNCA lança (fire-and-forget no boot; nunca derruba o startup).
   */
  async resumePendingRetries(): Promise<void> {
    if (!await this.isActive()) return

    // Claim-cremação determinística ANTES da varredura (subtarefa 3): claims
    // queimados ('running' + sessão 404 + sem dono vivo) saem de 'running' na
    // hora com retry_count+1; os predicates abaixo (pending retry_count>0)
    // fazem o re-drive pelo caminho único já coberto pelos testes.
    await this.cremateBurnedClaims()

    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { batch_id: string; retry_count: number; status: string; verdict_null: number; primary_task_id: string | null }>>(
        `SELECT pv.batch_id, pv.retry_count, pv.status,
                (pv.verdict_json IS NULL) AS verdict_null,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('pv.batch_id')} AS primary_task_id
           FROM motor_postdeploy_verifications pv
           JOIN deploy_batches db ON db.batch_id = pv.batch_id
          WHERE db.status = 'succeeded'
            AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
            AND (
              (
                pv.retry_count > 0
                AND (pv.status = 'pending' OR (pv.status = 'running'
                     AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE)))
              )
              -- Lease de INTENÇÃO expirada (migration 0142, subtarefa 2): morto
              -- entre o claim e a criação da sessão deixa 'running' com updated_at
              -- novo — o resgate em MINUTOS não pode esperar a janela longa. A
              -- adjudicação de "dono vivo" é atômica no resetStaleRunningVerification
              -- (NOT EXISTS lease viva), que já guarda o re-emit abaixo.
              OR (pv.status = 'running'
                  AND pv.intent_lease_expires_at IS NOT NULL
                  AND pv.intent_lease_expires_at < NOW())
              OR ${PostDeployVerifier.ORPHAN_FIRST_RUN_SQL}
              OR ${PostDeployVerifier.MANUAL_PROMOTION_SQL}
            )`,
        [this.staleRunningMinutes, this.staleRunningMinutes, this.staleRunningMinutes],
      )
      if (rows.length === 0) return

      console.log(`[PostDeployVerifier] Retomada de retries pendentes/órfaos: ${rows.length} linha(s)`)

      for (const row of rows) {
        const batchId = String(row.batch_id)
        // 'running' órfã: primeiro re-pendencia (CAS). Se outra instância
        // venceu o reset, ela também claimou — não reemitir por cima.
        if (row.status === 'running' && !await this.resetStaleRunningVerification(batchId)) continue
        const retryMessage = createQueueMessage({
          type: 'DEPLOY_BATCH_SUCCEEDED',
          // taskId canônico da varredura (subtarefa 4): tarefa primária do
          // lote, fallback batchId — nunca vazio (QueueConsumer rejeitaria
          // 'invalid-message' e a mensagem voltaria para a DLQ em loop).
          taskId: String(row.primary_task_id ?? '').trim() || batchId,
          executionId: boundedPostdeployId(`postdeploy-retry-scan-${batchId}-${row.retry_count}`),
          correlationId: undefined,
          causationId: undefined,
          // retry_count=0 cobre DUAS formas: órfão de primeira rodada (sem
          // veredito — resgate pela sessão persistida vem antes de re-dirigir
          // execução) e promoção manual (veredito antigo preservado — o
          // operador pediu verificação NOVA, então NÃO orphan_resume).
          payload: {
            batchId,
            retry: true,
            ...(Number(row.retry_count ?? 0) === 0 && Number(row.verdict_null ?? 0) === 1
              ? { orphan_resume: true }
              : {}),
          },
        })
        await this.insertRetryOutbox(this.pool, retryMessage)
      }
    } catch (error) {
      console.error('[PostDeployVerifier] Retomada de retries pendentes falhou:', error)
    }
  }

  /**
   * Boot scan — varredura de batches succeeded sem verificação.
   *
   * Executado no start do motor para cobrir o gap do swap de container:
   * quando o swap acontece, o motor ANTIGO processa o evento de sucesso
   * do próprio batch — o motor NOVO que sobe já contém o verifier mas
   * nunca recebe o evento daquele batch.
   *
   * Busca em deploy_batches os batches com status='succeeded' finalizados
   * nas últimas 48 horas SEM linha em motor_postdeploy_verifications e
   * dispara verificação pendente para cada um.
   *
   * Idempotente: cada batch é reivindicado via claimVerification() antes
   * de processar. Duas instâncias iniciando simultaneamente não processam
   * o mesmo batch.
   */
  async bootScan(): Promise<void> {
    if (!await this.isActive()) return

    // Claim-cremação determinística ANTES da varredura (subtarefa 3) — mesmo
    // ponto da retomada: a linha crema-da entra como pending/retry_count>0 e
    // o boot scan a claima/reexecuta na MESMA passada, sem a janela de ~20min.
    await this.cremateBurnedClaims()

    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { batch_id: string; verification_id: number | null; verification_status: string | null; retry_count: number | null; has_verdict: number; primary_task_id: string | null }>>(
        `SELECT db.batch_id,
                pv.id AS verification_id,
                pv.status AS verification_status,
                pv.retry_count,
                (pv.verdict_json IS NOT NULL) AS has_verdict,
                -- Lease de INTENÇÃO expirada (migration 0142): processo morto entre o
                -- claim e a criação da sessão deixa intent_lease_expires_at vencer em
                -- MINUTOS — retomada alcança sem esperar staleRunningMinutes (~20min).
                -- COALESCE preserva o comportamento histórico para linhas pré-migration.
                ((pv.status = 'running'
                  AND pv.intent_lease_expires_at IS NOT NULL
                  AND pv.intent_lease_expires_at < NOW()) OR 0) AS intent_expired,
                ${PostDeployVerifier.SCAN_TASK_ID_SUBSQL('db.batch_id')} AS primary_task_id
           FROM deploy_batches db
           LEFT JOIN motor_postdeploy_verifications pv ON pv.batch_id = db.batch_id
          WHERE db.status = 'succeeded'
            AND db.finished_at >= DATE_SUB(NOW(), INTERVAL 48 HOUR)
            AND (
              pv.id IS NULL
              OR (pv.status = 'pending' AND pv.retry_count > 0)
              OR (pv.status = 'running' AND pv.retry_count > 0
                  AND pv.updated_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
              OR ((pv.status = 'running'
                   AND pv.intent_lease_expires_at IS NOT NULL
                   AND pv.intent_lease_expires_at < NOW()))
              OR ${PostDeployVerifier.ORPHAN_FIRST_RUN_SQL}
              OR ${PostDeployVerifier.MANUAL_PROMOTION_SQL}
            )`,
        [this.staleRunningMinutes, this.staleRunningMinutes, this.staleRunningMinutes],
      )

      if (rows.length === 0) return

      console.log(`[PostDeployVerifier] Boot scan: ${rows.length} batch(es) succeeded sem verificação ou aguardando retry`)

      for (const row of rows) {
        const batchId = String(row.batch_id)
        const retryCount = Number(row.retry_count ?? 0)
        const isOrphanRunning = row.verification_status === 'running'
        const isPendingRetry = row.verification_id != null && !isOrphanRunning
        // Órfão de primeira rodada (subtarefa 2277): linha existente,
        // retry_count=0 e SEM veredito — o WHERE só devolve tais linhas nas
        // condições do predicate (sem veredito, stale, sem lease viva). A
        // mensagem ganha orphan_resume para o consumidor/inline tentar o
        // resgate do veredito da sessão sobrevivente ANTES de re-dirigir a
        // execução. Linha retry_count=0 COM veredito preservado é PROMOÇÃO
        // MANUAL (predicate MANUAL_PROMOTION_SQL, subtarefa 4): reexecução
        // pura, sem resgate — o operador pediu verificação nova.
        const isOrphanFirstRun = row.verification_id != null && retryCount === 0 && Number(row.has_verdict ?? 0) === 0

        // Claim atômico — se outra instância já reivindicou, ignora.
        // - Sem linha: INSERT IGNORE clássico (primeiro processamento).
        // - pending com retry_count>0 (retry perdido, ex.: swap de container
        //   entre o outbox e o consumo): claim de retry pending→running — o
        //   INSERT IGNORE não a reivindica e ela morreria para sempre.
        // - 'running' órfã vencida (processo morto no meio da execução
        //   retryada OU da primeira rodada — predicate ORPHAN_FIRST_RUN_SQL):
        //   re-pendencia atômica e só então claim — o perdedor do reset desiste
        //   (quem venceu o reset é o dono da retomada).
        // O claim CAS pending→running (claimRetryVerification) é a proteção
        // contra dupla processamento entre instâncias — inclusive para o órfão
        // retry_count=0, cujo WHERE de seleção não usa relógio próprio.
        if (isOrphanRunning && !await this.resetStaleRunningVerification(batchId)) continue
        // O id de execução desta varredura nasce ANTES do claim: o CAS
        // pending→running grava junto as colunas de intenção da migration 0142
        // (claim_execution_id + lease curta) — processo morto depois do claim
        // deixa rastro alcançável pelos predicates de retomada em minutos.
        const bootExecutionId = boundedPostdeployId(isPendingRetry || isOrphanRunning ? `boot-scan-${batchId}-retry-${retryCount}` : `boot-scan-${batchId}`)
        const claimed = isPendingRetry || isOrphanRunning
          ? await this.claimRetryVerification(batchId, bootExecutionId)
          : await this.claimVerification(batchId)
        if (!claimed) continue

        const operationId = randomUUID()
        const syntheticMessage = createQueueMessage({
          type: 'DEPLOY_BATCH_SUCCEEDED',
          // taskId canônico da varredura (subtarefa 4): tarefa primária do
          // lote, fallback batchId — auditável no operation log/outbox e nunca
          // rejeitável como 'invalid-message' se a mensagem for re-dirigida.
          taskId: String(row.primary_task_id ?? '').trim() || batchId,
          executionId: bootExecutionId,
          correlationId: undefined,
          causationId: undefined,
          payload: {
            batchId,
            source: 'boot_scan',
            ...(isPendingRetry || isOrphanRunning
              ? { retry: true, ...(isOrphanFirstRun ? { orphan_resume: true } : {}) }
              : {}),
          },
        })

        try {
          await this.logOperation(batchId, 'received', 'executed', syntheticMessage, {
            operationId,
            source: 'boot_scan',
          })
          await this.runVerification(batchId, syntheticMessage, operationId)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          console.error(`[PostDeployVerifier] Boot scan — falha na verificação do batch ${batchId}:`, detail)
          await this.persistVerification(batchId, 'failed', null, 0)
          await this.logOperation(batchId, 'failed', 'failed', syntheticMessage, {
            operationId,
            reasonCode: 'postdeploy_boot_scan_failed',
            result: { error: detail },
            source: 'boot_scan',
          })
        }
      }
    } catch (error) {
      // Boot scan nunca derruba o startup
      console.error('[PostDeployVerifier] Boot scan falhou:', error)
    }
  }

  private async loadBatchTasks(batchId: string): Promise<BatchTaskContext[]> {
    const [rows] = await this.pool.query<BatchTaskContext[]>(BATCH_TASKS_SQL, [batchId])
    return rows
  }

  /**
   * Resolve o banco EFETIVO do runtime por grupo de tarefas do batch (subtarefa
   * 6 — morte do falso-consistente): cadastro `core.projetos.db_*` lido pelo
   * MESMO ponto canônico da subtarefa 5 (`classificarCadastroDbProjeto`, via
   * `classificarAlvoEfetivo`) — nunca a convenção `projeto_<id>` presumida.
   *
   * Casos (regras espelhadas da TestGateService, mesma tarefa):
   * - sem mapeamento `plataforma_projeto_id` ⇒ `nao-resolvido` (visível);
   * - core ilegível ⇒ `gerenciado` por convenção COM aviso no rótulo
   *   (limitação de ambiente não trava a auditoria — nunca silencioso);
   * - cadastro completo ⇒ `externo` (host/porta/database do cadastro);
   * - cadastro parcial ⇒ `incompleto` (falha visível, sem fallback);
   * - sem cadastro ⇒ `gerenciado` pela convenção (destino correto neste caso).
   *
   * Nunca lança: erro de leitura vira alvo-classificado com aviso visível; o gate do
   * veredito e o prompt recebem a resultante.
   */
  private async resolverAlvosEfetivos(tasks: BatchTaskContext[]): Promise<AlvoEfetivoPosDeploy[]> {
    const coreDatabase = process.env.MOTOR_CORE_DATABASE || 'core'
    const hostLocal = process.env.MOTOR_MYSQL_HOST || process.env.MYSQL_HOST || 'host.docker.internal'
    const portaLocal = Number(process.env.MOTOR_MYSQL_PORT || process.env.MYSQL_PORT || 3308) || 3308

    interface Grupo {
      plataformaProjetoId: number | null
      taskIds: string[]
    }
    const grupos = new Map<string, Grupo>()
    for (const task of tasks) {
      const pid = Number(task.plataforma_projeto_id ?? 0)
      const chave = Number.isInteger(pid) && pid > 0 ? `p:${pid}` : 'sem-mapeamento'
      const grupo = grupos.get(chave) ?? { plataformaProjetoId: chave === 'sem-mapeamento' ? null : pid, taskIds: [] }
      grupo.taskIds.push(task.task_id)
      grupos.set(chave, grupo)
    }

    const alvos: AlvoEfetivoPosDeploy[] = []
    for (const grupo of grupos.values()) {
      if (grupo.plataformaProjetoId === null) {
        alvos.push(classificarAlvoEfetivo({
          plataformaProjetoId: null,
          rowCadastro: undefined,
          hostLocal,
          portaLocal,
          taskIds: grupo.taskIds,
        }))
        continue
      }
      let rowCadastro: RowBrutoCadastroDb | undefined
      let coreIlegivel = false
      try {
        const [rows] = await this.pool.query<Array<RowDataPacket & RowBrutoCadastroDb>>(
          `SELECT ${SELECT_CAMPOS_CADASTRO_DB} FROM \`${coreDatabase}\`.projetos WHERE id = ?`,
          [grupo.plataformaProjetoId],
        )
        rowCadastro = rows[0]
      } catch (error) {
        coreIlegivel = true
        console.warn(
          `[PostDeployVerifier] [aviso:core-ilegivel] não foi possível ler o cadastro de banco em ` +
          `${coreDatabase}.projetos para o projeto ${grupo.plataformaProjetoId} ` +
          `(${error instanceof Error ? error.message : String(error)}) — a verificação usará a convenção ` +
          'com aviso VISÍVEL; se este projeto tem cadastro externo, o veredito precisa ser revalidado num ambiente com acesso ao core.',
        )
      }
      const alvo = classificarAlvoEfetivo({
        plataformaProjetoId: grupo.plataformaProjetoId,
        rowCadastro,
        coreIlegivel,
        hostLocal,
        portaLocal,
        taskIds: grupo.taskIds,
      })
      if (alvo.tipo === 'incompleto') {
        console.warn(
          `[PostDeployVerifier] [aviso:cadastro-incompleto] projeto ${grupo.plataformaProjetoId}: ` +
          `campos ausentes ${alvo.camposAusentes.join(', ')} — CONSISTENTE será bloqueado (nunca fallback para a convenção).`,
        )
      }
      alvos.push(alvo)
    }
    return alvos
  }

  private async buildContext(batchId: string, tasks: BatchTaskContext[]) {
    const subtasks = new Map<number, SubtaskRow[]>()
    const commits: CommitRow[] = []
    const testRuns: TestRunRow[] = []

    for (const task of tasks) {
      const [subtaskRows] = await this.pool.query<SubtaskRow[]>(
        `SELECT id, titulo, completion_kind, status
           FROM subtarefas
          WHERE tarefa_id = ?
          ORDER BY id`,
        [task.database_task_id],
      )
      subtasks.set(task.database_task_id, subtaskRows)

      try {
        const [commitRows] = await this.pool.query<CommitRow[]>(
          `SELECT commit_sha, commit_message, files_changed, insertions, deletions
             FROM motor_subtask_commits
            WHERE subtarefa_id IN (SELECT id FROM subtarefas WHERE tarefa_id = ?)
            ORDER BY committed_at DESC
            LIMIT 20`,
          [task.database_task_id],
        )
        commits.push(...commitRows)
      } catch (error) {
        if (!isMissingTableError(error)) throw error
        console.warn(
          '[PostDeployVerifier] motor_subtask_commits ausente; contexto segue sem commits de subtarefa',
        )
      }

      const [testRunRows] = await this.pool.query<TestRunRow[]>(
        // b3585: `test_runs` não tem coluna `duration_ms` — o schema registra
        // started_at/finished_at. A query literal quebrava toda verificação
        // pós-deploy com ER_BAD_FIELD_ERROR (o contexto é parte crítica do
        // veredito; sem ele o batch fica 'failed' sem veredito).
        `SELECT id, phase, status, passed_count, failed_count,
                CASE WHEN started_at IS NOT NULL AND finished_at IS NOT NULL
                     THEN ROUND(TIMESTAMPDIFF(MICROSECOND, started_at, finished_at) / 1000)
                     ELSE NULL END AS duration_ms
           FROM test_runs
          WHERE tarefa_id = ?
          ORDER BY id DESC
          LIMIT 10`,
        [task.database_task_id],
      )
      testRuns.push(...testRunRows)
    }

    // Diagnóstico do deploy (do deploy_batches)
    const [batchRows] = await this.pool.query<Array<RowDataPacket & { last_error: string | null; started_at: Date; finished_at: Date }>>(
      `SELECT last_error, started_at, finished_at FROM deploy_batches WHERE batch_id = ? LIMIT 1`,
      [batchId],
    )
    const diagnostics = batchRows[0] ?? { last_error: null, started_at: null, finished_at: null }

    return { tasks, subtasks, commits, testRuns, diagnostics }
  }

  private async monitorModels(projectSlug: string): Promise<string[]> {
    // Subtarefa 4: cadeia PRÓPRIA 'POSTDEPLOY' quando existir (enabled=1,
    // ORDER BY ordem); sem NENHUMA linha POSTDEPLOY habilitada → fallback
    // retrocompatível para 'MONITOR' (consulta atual, preserva projetos
    // existentes). O escritor (MonitorResolutionConsumer) segue 'MONITOR'.
    const [postdeployRows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT model FROM project_model_selection WHERE project_slug=? AND tipo='POSTDEPLOY' AND enabled=1 ORDER BY ordem`,
      [projectSlug],
    )
    if (postdeployRows.length > 0) {
      return postdeployRows.map(row => String(row.model)).filter(Boolean)
    }
    const [monitorRows] = await this.pool.query<Array<RowDataPacket & { model: string }>>(
      `SELECT model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem`,
      [projectSlug],
    )
    return monitorRows.map(row => String(row.model)).filter(Boolean)
  }

  private async registerMonitorExecution(executionId: string, databaseTaskId: number, provider: string | null, model: string | null, timeoutEfetivoMs?: number): Promise<boolean> {
    // Subtarefa 3 (tarefa monitor-posdeploy-leitura): o gate de cota do
    // provider (gate 'monitor' de capacidade) foi REMOVIDO daqui — a
    // auditoria read-only nunca consulta nem consome a cota do pipeline
    // (tabela de limites de provider). A concorrência é regida pela lane própria
    // (postDeployLaneHasCapacity, guardada em handle() ANTES do claim e
    // reavaliada na corrida do register) — limite
    // MOTOR_POSTDEPLOY_MAX_CONCURRENT, default 1.
    // Alguns adaptadores de teste/boot não expõem conexão transacional; a
    // guarda é feita pelo pool e o INSERT segue o contrato legado.
    const hasConnection = typeof (this.pool as { getConnection?: unknown }).getConnection === 'function'
    if (!hasConnection || !await this.postDeployLaneHasCapacity()) {
      if (hasConnection) {
        console.warn('[PostDeployVerifier] Lane pós-deploy cheia — registro da execução recusado:', executionId)
        return false
      }
      await this.pool.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
         VALUES (?, ?, NULL, 'postdeploy_monitor', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))`,
        [executionId, databaseTaskId, provider, model, this.leaseTtlSeconds(timeoutEfetivoMs)],
      )
      return true
    }
    const connection = await this.pool.getConnection()
    if (!connection) {
      await this.pool.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
         VALUES (?, ?, NULL, 'postdeploy_monitor', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))`,
        [executionId, databaseTaskId, provider, model, this.leaseTtlSeconds(timeoutEfetivoMs)],
      )
      return true
    }
    try {
      await connection.beginTransaction()
      await connection.query(`SELECT chave FROM motor_configuracoes WHERE chave IN ('motor.max_workers', 'motor.max_workers_per_project') ORDER BY chave FOR UPDATE`)
      // Guarda da lane PRÓPRIA dentro da transação (subtarefa 3): conta apenas
      // leases vivos de postdeploy_monitor (NÃO conta a própria execução — o
      // INSERT ainda não ocorreu) e nunca toca a cota do pipeline.
      // cheio → rollback: o chamador desfaz o claim pendente (handle/runVerification).
      if (await this.countLivePostDeployLeases(connection) >= this.maxConcurrent) {
        await connection.rollback()
        console.warn('[PostDeployVerifier] Lane pós-deploy cheia na transação do registro — execução não registrada:', executionId)
        return false
      }
      await connection.query(
        `INSERT INTO motor_active_executions (execution_id, tarefa_id, subtarefa_id, phase, provider, model, started_at, heartbeat_at, expires_at)
         VALUES (?, ?, NULL, 'postdeploy_monitor', ?, ?, NOW(), NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))`,
        [executionId, databaseTaskId, provider, model, this.leaseTtlSeconds(timeoutEfetivoMs)],
      )
      await connection.commit()
      return true
    } catch (error) {
      await connection.rollback()
      console.warn('[PostDeployVerifier] Falha ao registrar execução:', error)
      return false
    } finally {
      connection.release()
    }
  }

  /**
   * Leases vivos de auditoria pós-deploy (subtarefa 3). Fonte da guarda da
   * lane própria: COUNT em motor_active_executions com
   * phase='postdeploy_monitor' e expires_at > NOW(). Nunca consulta
   * motor_provider_limits — a cota do pipeline fica intocada pela auditoria.
   */
  private async countLivePostDeployLeases(queryable: Pool | PoolConnection): Promise<number> {
    const [rows] = await queryable.query<Array<RowDataPacket & { total: number | string }>>(
      `SELECT COUNT(*) AS total FROM motor_active_executions
        WHERE phase = 'postdeploy_monitor' AND expires_at > NOW()`,
    )
    return Number(rows[0]?.total ?? 0)
  }

  /** Lane própria tem vaga? (leases vivos < MOTOR_POSTDEPLOY_MAX_CONCURRENT) */
  private async postDeployLaneHasCapacity(): Promise<boolean> {
    return await this.countLivePostDeployLeases(this.pool) < this.maxConcurrent
  }

  /**
   * Desfaz atomicamente o claim pending recém-criado na corrida da lane
   * (subtarefa 3): DELETE da linha pending do batch. Só casa em
   * status='pending' — uma execução já 'running' nunca é tocada aqui.
   * Após o DELETE a retomada level-triggered (bootScan/resumePendingRetries)
   * vê pv.id IS NULL e o batch volta a ser reivindícvel — nenhum pending
   * permanente.
   */
  private async undoPendingClaim(batchId: string): Promise<void> {
    try {
      await this.pool.query(
        `DELETE FROM motor_postdeploy_verifications WHERE batch_id = ? AND status = 'pending'`,
        [batchId],
      )
    } catch (error) {
      console.error('[PostDeployVerifier] Falha ao desfazer claim pendente (lane cheia):', error)
    }
  }

  /**
   * TTL do lease (segundos) = timeout efetivo da auditoria + margem de 5min
   * (subtarefa 4). O registro nasce com expires_at já além da execução viva;
   * o heartbeat renova heartbeat_at/expires_at a cada 30s. Default retro-
   * compatível quando nenhum timeout é informado: 20min (comportamento
   * anterior, mantido para adaptadores que não conhecem o timeout).
   */
  private leaseTtlSeconds(timeoutEfetivoMs?: number): number {
    const base = timeoutEfetivoMs && timeoutEfetivoMs > 0 ? timeoutEfetivoMs : 1_200_000
    return Math.ceil((base + 300_000) / 1000)
  }

  /**
   * Atualiza `model` e RENOVA o heartbeat/TTL da execução ativa (subtarefa
   * 4). O heartbeat de 30s mantém expires_at sempre à frente de um relógio
   * de execução: com timeout por projeto > 20min o sweeper (que varre
   * expires_at <= NOW()) não varre a auditoria viva. Só renova leases
   * postdeploy_monitor.
   */
  private async updateMonitorExecutionModel(executionId: string, model: string | null, ttlSeconds?: number): Promise<void> {
    const ttl = this.leaseTtlSeconds(ttlSeconds)
    await this.pool.query(
      `UPDATE motor_active_executions
          SET model=?, heartbeat_at=NOW(), expires_at=DATE_ADD(NOW(), INTERVAL ? SECOND)
        WHERE execution_id=? AND phase='postdeploy_monitor'`,
      [model, ttl, executionId],
    )
  }

  private async unregisterMonitorExecution(executionId: string): Promise<void> {
    try {
      await this.pool.query(
        'DELETE FROM motor_active_executions WHERE execution_id = ?',
        [executionId],
      )
    } catch (error) {
      console.warn('[PostDeployVerifier] Falha ao remover registro:', error)
    }
  }

  private async monitorProvider(projectSlug: string): Promise<string | null> {
    // Subtarefa 4: cadeia PRÓPRIA 'POSTDEPLOY' quando existir (linha
    // habilitada com provider); sem NENHUMA linha POSTDEPLOY habilitada →
    // fallback retrocompatível para 'MONITOR' (consulta atual). O escritor
    // (MonitorResolutionConsumer) segue 'MONITOR'.
    const [postdeployRows] = await this.pool.query<Array<RowDataPacket & { provider: string | null; model: string }>>(
      `SELECT provider, model FROM project_model_selection WHERE project_slug=? AND tipo='POSTDEPLOY' AND enabled=1 ORDER BY ordem LIMIT 1`, [projectSlug],
    )
    let rows = postdeployRows
    if (rows.length === 0) {
      ;[rows] = await this.pool.query<Array<RowDataPacket & { provider: string | null; model: string }>>(
        `SELECT provider, model FROM project_model_selection WHERE project_slug=? AND tipo='MONITOR' AND enabled=1 ORDER BY ordem LIMIT 1`, [projectSlug],
      )
    }
    if (rows[0]?.provider) return String(rows[0].provider)
    const model = String(rows[0]?.model ?? '')
    const slash = model.indexOf('/')
    return slash > 0 ? model.slice(0, slash) : null
  }

  private async isActive(): Promise<boolean> {
    try {
      const [rows] = await this.pool.query<Array<RowDataPacket & { valor: boolean | number | string | null }>>(
        `SELECT valor FROM motor_configuracoes WHERE chave = 'motor.postdeploy_verification.active' LIMIT 1`,
      )
      const value = rows[0]?.valor
      if (value == null) return true // Default true
      if (typeof value === 'boolean') return value
      if (typeof value === 'number') return value !== 0
      return value === 'true' || value === '1'
    } catch (error) {
      console.warn('[PostDeployVerifier] Falha ao verificar flag:', error)
      return true // Em caso de erro, assume ativo
    }
  }

  private mapStatus(verdictStatus: string): string {
    switch (verdictStatus) {
      case 'CONSISTENTE': return 'consistent'
      case 'INCONGRUENTE': return 'incongruent'
      case 'INCONCLUSIVO': return 'inconclusive'
      default: return 'unknown'
    }
  }

  private async safeRecord(batchId: string, evento: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.events.record(`batch:${batchId}`, evento, 'motor', payload)
    } catch {
      // Auditoria nunca derruba o fluxo principal
    }
  }

  private async logOperation(
    batchId: string,
    phase: OperationPhase,
    outcome: OperationOutcome,
    message: QueueMessage,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const operationId = randomUUID()
    await this.logger?.append({
      operationId,
      sequence: 1,
      phase,
      outcome,
      messageId: message.messageId,
      messageType: message.type,
      correlationId: message.correlationId,
      causationId: message.causationId,
      taskId: message.taskId,
      batchId,
      ...(extra as any),
    })
  }

  private async logError(reasonCode: string, message: QueueMessage): Promise<void> {
    await this.logOperation('unknown', 'failed', 'failed', message, { reasonCode })
  }
}
