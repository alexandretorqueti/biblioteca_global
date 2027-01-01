/**
 * Schema do projeto `gerenteagentes` — gerenciamento de agentes de IA.
 *
 * Tabelas:
 * - Captação (Isa): contatos, projetos_captados, definicoes, chats, chat_mensagens
 * - Execução (motor): tarefas, subtarefas, tarefa_chats, projeto_chats,
 *   geracoes_projeto, lacunas_biblioteca, bloqueios
 * - Agentes: ids dos agentes mantidos pelo OpenClaw (1:1 com projetos_captados)
 *
 * Relações:
 * - projeto → agente OpenClaw (1:1, agenteId único)
 * - projeto → definições (1:N)
 * - projeto → tarefas (1:N; agente e ambiente de execução vêm do projeto)
 * - tarefa → subtarefas (1:N)
 * - tarefa → tarefa_chats (1:N)
 * - projeto → projeto_chats (1:N)
 * - projeto → geracoes_projeto (1:N, histórico de gerações)
 * - geracao → lacunas_biblioteca (1:N, lacunas de capacidades apontadas pelo plano)
 */
import {
  bigint,
  boolean,
  char,
  datetime,
  int,
  json,
  longtext,
  mysqlTable,
  mysqlEnum,
  index,
  uniqueIndex,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/mysql-core"
import type { FormAnnotationsPorTabela } from "@biblioteca-global/schema-tools"
import { sql } from "drizzle-orm"

// Helper text espelhando motor-v3/src/status/DerivedTaskStatus.ts (fonte canônica).
// Não importar do motor aqui: o pacote é ESM e este schema é CJS.
const taskStatusesHelperText = (): string =>
  "draft | planned | analyzing | awaiting_clarification | ready | running | paused | completed | closed | deployed | blocked | motor_fix | failed | cancelled"
const subtaskStatusesHelperText = (): string =>
  "pending | delivered | running | verifying | verified | rejected | blocked | completed | failed | skipped | rework | superseded"

// ============================================================================
// CAPTAÇÃO (Isa)
// ============================================================================

export const contatos = mysqlTable("contatos", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  nome: varchar("nome", { length: 150 }),
  email: varchar("email", { length: 200 }).notNull(),
  telefone: varchar("telefone", { length: 50 }),
  origem: varchar("origem", { length: 300 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

/** Agentes do OpenClaw (espelho local — fonte de verdade é o console). */
export const agentes = mysqlTable("agentes", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  nome: varchar("nome", { length: 150 }).notNull().unique(),
  // Identificador canônico do agente no OpenClaw; `nome` mantém compatibilidade.
  openclawAgentId: varchar("openclaw_agent_id", { length: 150 }).unique(),
  modelo: varchar("modelo", { length: 100 }).notNull(),
  descricao: text("descricao"),
  ativo: boolean("ativo").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

/** Catálogo persistente dos prompts usados nas chamadas aos agentes. */
export const promptsAgentes = mysqlTable(
  "prompts_agentes",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    /** Chave estável no formato agente.situacao, usada pelo motor. */
    chave: varchar("chave", { length: 150 }).notNull(),
    tipoAgente: varchar("tipo_agente", { length: 80 }).notNull(),
    situacao: varchar("situacao", { length: 100 }).notNull(),
    conteudo: text("conteudo").notNull(),
    origem: varchar("origem", { length: 255 }).notNull(),
    marcadores: json("marcadores").notNull(),
    ativo: boolean("ativo").notNull().default(true),
    titulo: varchar("titulo", { length: 200 }).notNull(),
    descricao: text("descricao"),
    status: mysqlEnum("status", ["draft", "active", "inactive"]).notNull().default("draft"),
    versaoAtivaId: bigint("versao_ativa_id", { mode: "number", unsigned: true }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (table) => ({
    chaveIdx: uniqueIndex("prompts_agentes_chave_unique").on(table.chave),
  }),
)

export const projetosCaptados = mysqlTable("projetos_captados", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  nome: varchar("nome", { length: 200 }).notNull(),
  slug: varchar("slug", { length: 100 }).notNull().unique(),
  descricao: text("descricao"),
  /**
   * Especificação do projeto (Geração Macro F3, migration 0101): gravada pelo
   * setup (passo 1.1.x — mesma fonte de projects/<slug>/docs/ESPECIFICACAO.md).
   * Enquanto a Isa não produz o doc completo (F4), aceita a descrição estendida.
   * O ProjectGenerationWorker prefere este campo quando não-vazio e cai em
   * `descricao` como fallback documentado.
   */
  especificacao: longtext("especificacao"),
  regras: text("regras"), // regras do projeto
  contatoId: bigint("contato_id", { mode: "number", unsigned: true })
    .references(() => contatos.id, { onDelete: "set null" }),
  agenteId: bigint("agente_id", { mode: "number", unsigned: true })
    .references(() => agentes.id, { onDelete: "set null" }),
  ativo: boolean("ativo").notNull().default(true),
  // Vínculo 1:1 com app da plataforma (preenchido ao iniciar desenvolvimento)
  plataformaProjetoId: bigint("plataforma_projeto_id", {
    mode: "number",
    unsigned: true,
  }),
  /** Estado durável do setup obrigatório do projeto no Motor v3. */
  setupStatus: mysqlEnum("setup_status", ["pending", "queued", "running", "verified", "failed", "blocked"])
    .notNull().default("pending"),
  setupError: text("setup_error"),
  setupAttempts: int("setup_attempts").notNull().default(0),
  setupLastAttemptAt: timestamp("setup_last_attempt_at"),
  setupVerifiedAt: timestamp("setup_verified_at"),
  setupEvidence: json("setup_evidence"),
  // repo_path e branch_trabalho movidos para projeto_motor_config (evitar duplicação)
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

/** Configuração operacional explícita usada pelo Motor. */
export const projetoMotorConfig = mysqlTable("projeto_motor_config", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  projetoId: bigint("projeto_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => projetosCaptados.id, { onDelete: "cascade" })
    .unique(),
  projectLayout: mysqlEnum("project_layout", ["monorepo", "standalone"])
    .notNull().default("monorepo"),
  repoPath: varchar("repo_path", { length: 500 }).notNull(),
  repoPathHost: varchar("repo_path_host", { length: 500 }),
  branchTrabalho: varchar("branch_trabalho", { length: 255 }).notNull(),
  gitRemote: varchar("git_remote", { length: 500 }),
  buildCommand: varchar("build_command", { length: 500 }).notNull(),
  unitTestCommand: varchar("unit_test_command", { length: 500 }).notNull(),
  unitTestExclude: json("unit_test_exclude"),
  deployScript: varchar("deploy_script", { length: 500 }),
  deployKind: mysqlEnum("deploy_kind", ["blue-green-api", "script", "container-rebuild", "manual"])
    .notNull().default("blue-green-api"),
  deployHostRoot: varchar("deploy_host_root", { length: 500 }),
  defaultMaxRework: int("default_max_rework").notNull().default(3),
  defaultHardTimeoutMs: bigint("default_hard_timeout_ms", { mode: "number" }).notNull().default(3600000),
  /** Timeout por projeto da auditoria pós-deploy (migration 0139).
   *  NULL = default do Motor (MOTOR_POSTDEPLOY_TIMEOUT_MS, hoje 900s). */
  postdeployTimeoutMs: bigint("postdeploy_timeout_ms", { mode: "number" }),
  /** Flag da etapa de revisão de plano do analista (migration 0161, funcionalidade 9).
   *  false (default) = fluxo pré-funcionalidade: materialização direta das subtarefas.
   *  true = draft → sessão MONITOR → parecer → materialização condicionada.
   *  Lida uma vez por análise pelo Motor, sem cache — ligar/desligar vale sem redeploy. */
  planReviewEnabled: boolean("plan_review_enabled").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

/** Configurações operacionais globais editáveis pela tela CONFIGURAÇÕES. */
export const motorConfiguracoes = mysqlTable("motor_configuracoes", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  /** Chave estável do catálogo (ex.: motor.max_workers). */
  chave: varchar("chave", { length: 150 }).notNull().unique(),
  tipo: mysqlEnum("tipo", ["number", "string", "boolean"]).notNull(),
  valor: json("valor").notNull(),
  valorPadrao: json("valor_padrao").notNull(),
  regraValidacao: varchar("regra_validacao", { length: 500 }).notNull(),
  descricao: text("descricao").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

/** Cadeias globais de modelos, independentes das seleções por projeto.
 *
 * 'POSTDEPLOY' (migration 0146): a fila da auditoria pós-deploy também é
 * configurável GLOBALMENTE e propagada para todos os projetos ativos junto
 * com as demais filas (DELETE/INSERT por projeto em saveGlobalModelSelection).
 * O trigger `projetos_captados_inherit_global_model_selection` (migration
 * 0067) copia `tipo` genericamente de global_model_selection — herda o novo
 * valor sem mudança; `project_model_selection.tipo` já aceita POSTDEPLOY
 * desde a migration 0139. */
export const globalModelSelection = mysqlTable(
  "global_model_selection",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    tipo: mysqlEnum("tipo", ["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"]).notNull(),
    ordem: int("ordem").notNull(),
    provider: varchar("provider", { length: 100 }).notNull(),
    model: varchar("model", { length: 200 }).notNull(),
    enabled: boolean("enabled").notNull().default(true),
  },
  (table) => ({
    tipoOrdemUnique: uniqueIndex("global_model_selection_tipo_ordem_unique").on(table.tipo, table.ordem),
    tipoEnabledIdx: index("global_model_selection_tipo_enabled_idx").on(table.tipo, table.enabled),
  }),
)

/** Cadeias materializadas por projeto, inicializadas pela configuração global.
 *
 * 'POSTDEPLOY' (migration 0139) é a cadeia OPCIONAL da auditoria pós-deploy
 * (PostDeployVerifier): quando existir, o verifier usa esta cadeia em vez da
 * MONITOR (fallback retrocompatível — nenhuma linha POSTDEPLOY é exigida em
 * projetos existentes). Desde a migration 0146 essa fila também integra a
 * configuração GLOBAL e a propagação saveGlobalModelSelection. */
export const projectModelSelection = mysqlTable(
  "project_model_selection",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    projectSlug: varchar("project_slug", { length: 100 }).notNull(),
    tipo: mysqlEnum("tipo", ["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"]).notNull(),
    ordem: int("ordem").notNull(),
    provider: varchar("provider", { length: 100 }).notNull(),
    model: varchar("model", { length: 200 }).notNull(),
    enabled: boolean("enabled").notNull().default(true),
  },
  (table) => ({
    projectTipoOrdemUnique: uniqueIndex("project_model_selection_project_tipo_ordem_unique")
      .on(table.projectSlug, table.tipo, table.ordem),
    projectTipoIdx: index("project_model_selection_project_tipo_idx").on(table.projectSlug, table.tipo),
  }),
)

/**
 * Limites de paralelismo por provider (aba PROVIDERS da tela CONFIGURAÇÕES).
 * `provider` usa o mesmo domínio de valor da coluna `provider` de
 * global_model_selection/project_model_selection e do catálogo do Console
 * (fonte: service.listarModelosConsole). Limites NULL = sem restrição pelo
 * provider; a aplicação (menor valor entre geral e provider, com limite de
 * provider absoluto compartilhado entre análise/desenvolvimento) é do Motor.
 */
export const motorProviderLimits = mysqlTable(
  "motor_provider_limits",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    provider: varchar("provider", { length: 100 }).notNull(),
    limiteExecucaoTotal: int("limite_execucao_total", { unsigned: true }),
    limiteAnalises: int("limite_analises", { unsigned: true }),
    limiteDesenvolvimento: int("limite_desenvolvimento", { unsigned: true }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (table) => ({
    providerUq: uniqueIndex("motor_provider_limits_provider_uq").on(table.provider),
  }),
)

export const definicoes = mysqlTable("definicoes", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  // Durante a captação (antes do fechamento) a definição fica vinculada ao
  // chat (buffer); após o fechamento é vinculada ao projetos_captados criado.
  projetoId: bigint("projeto_id", { mode: "number", unsigned: true })
    .references(() => projetosCaptados.id, { onDelete: "cascade" }),
  chatId: bigint("chat_id", { mode: "number", unsigned: true })
    .references(() => chats.id, { onDelete: "cascade" }),
  texto: text("texto").notNull(),
  seq: int("seq").notNull().default(0), // ordem da definição
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

export const chats = mysqlTable("chats", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  contatoId: bigint("contato_id", { mode: "number", unsigned: true })
    .references(() => contatos.id, { onDelete: "set null" }),
  projetoId: bigint("projeto_id", { mode: "number", unsigned: true })
    .references(() => projetosCaptados.id, { onDelete: "set null" }),
  status: varchar("status", { length: 50 }).notNull().default("aberto"), // aberto, em_andamento, finalizado
  // Identidade do visitante (migração Postgres→MySQL, MIGRACAO_MYSQL_PENDENCIAS §3.2/§4.2):
  chatKey: varchar("chat_key", { length: 200 }), // chave estável do navegador (pré-onboarding)
  sessionKey: varchar("session_key", { length: 200 }), // sessão do agente no OpenClaw (ponte)
  visitorName: varchar("visitor_name", { length: 150 }), // onboarding anônimo
  pendingEmail: varchar("pending_email", { length: 200 }), // email pendente de verificação
  // Regra "1 chat por email": fusão de chats do mesmo contato.
  // FK self-referente criada na migration (chats.merged_into → chats.id).
  mergedInto: bigint("merged_into", { mode: "number", unsigned: true }),
  // Handoff pós-criação: personalidade e desenvolvimento (marcas idempotentes).
  handoffs: json("handoffs"), // ex.: { personality: { at, sessionKey }, development: { at, sessionKey } }
  sessionKeys: json("session_keys"), // chaves de sessão por etapa (ex.: { personality, development })
  // Email/nome definitivos (usados por setChatEmail/mergeChatInto no motor).
  email: varchar("email", { length: 200 }),
  name: varchar("name", { length: 150 }),
  // Nome do projeto aprovado pelo cliente durante a captação (sugerido pela Isa).
  nomeProjeto: varchar("nome_projeto", { length: 200 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

export const chatMensagens = mysqlTable("chat_mensagens", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  chatId: bigint("chat_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => chats.id, { onDelete: "cascade" }),
  role: varchar("role", { length: 20 }).notNull(), // user, assistant, system
  texto: text("texto").notNull(),
  // Metadados de anexos (nome/tamanho) — o binário fica em storage separado.
  attachments: json("attachments"),
  typing: boolean("typing").notNull().default(false), // flag de digitação
  seq: int("seq"), // ordem estável de chegada
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/** Registro de visitas ao site (anonimizado — IP como hash SHA-256). */
export const visitasSite = mysqlTable("visitas_site", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  visitorKey: varchar("visitor_key", { length: 255 }), // identificador anônimo do navegador
  pageUrl: varchar("page_url", { length: 4000 }),
  referrer: varchar("referrer", { length: 4000 }),
  userAgent: varchar("user_agent", { length: 2000 }),
  ipHash: varchar("ip_hash", { length: 64 }), // SHA-256 do IP (nunca IP em claro)
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/** Verificação de email do onboarding (código de 6 dígitos, HMAC-SHA256). */
export const emailVerifications = mysqlTable("email_verifications", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  chatId: bigint("chat_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => chats.id, { onDelete: "cascade" }),
  email: varchar("email", { length: 200 }).notNull(),
  codeHash: varchar("code_hash", { length: 64 }).notNull(), // HMAC-SHA256(code, secret + email)
  expiresAt: timestamp("expires_at").notNull(),
  attempts: int("attempts").notNull().default(0),
  used: boolean("used").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

// ============================================================================
// EXECUÇÃO (Motor)
// ============================================================================

export const tarefas = mysqlTable("tarefas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  externalId: varchar("external_id", { length: 64 }).unique(),
  projetoId: bigint("projeto_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => projetosCaptados.id, { onDelete: "cascade" }),
  // Projeto de origem da tarefa (incidente NicaPetShop 2026-12-16): quando a
  // tarefa vive em projeto executor diferente do projeto que a gerou (ex.: macro
  // de um projeto captado materializada no projeto biblioteca-global), esta
  // coluna preserva o projeto de origem. NULL = tarefa nasceu no seu próprio
  // projeto de origem (comportamento padrão). A FK física é criada na migration
  // (mesmo padrão de tarefas.funcionalidade_id — tabela declarada depois neste
  // arquivo). Coluna aditiva: nada muda até o materializador gravá-la.
  origemProjetoId: bigint("origem_projeto_id", { mode: "number", unsigned: true })
    .references(() => projetosCaptados.id, { onDelete: "set null" }),
  // Agente e ambiente de execução (repoPath/buildCommand/unitTestCommand)
  // vivem em projetos_captados — o motor resolve via projeto.
  titulo: varchar("titulo", { length: 200 }).notNull(),
  descricao: text("descricao"),
  tipo: mysqlEnum("tipo", ["desenvolvimento", "automacao", "verificacao"])
    .notNull()
    .default("desenvolvimento"),
  // Última mensagem de erro da execução — separada da descrição para que
  // falhas não sobrescrevam o texto original da tarefa (lacuna do saveTask).
  ultimaMensagemErro: text("ultima_mensagem_erro"),
  // REMOVIDO: status era materializado aqui, mas agora é calculado dinamicamente
  // pelo motor via fatos operacionais (task_runtime_facts, subtarefas, bloqueios, etc.)
  // Ver motor-v3/src/status/DerivedTaskStatus.ts para o calculador central.
  maxRework: int("max_rework").notNull().default(3),
  hardTimeoutMs: bigint("hard_timeout_ms", { mode: "number" }),
  dependsOnTaskId: bigint("depends_on_task_id", { mode: "number", unsigned: true }),
  // Tarefas de correção apontam para a tarefa original (tarefa revisão-da-incongruente,
  // migration 0149). FK self-reference criada na migration (mesmo padrão de
  // tarefas.depends_on_task_id). Coluna aditiva: nada muda até o materializador gravá-la.
  correcaoOrigemTarefaId: bigint("correcao_origem_tarefa_id", {
    mode: "number",
    unsigned: true,
  }),
  autoStart: boolean("auto_start").notNull().default(false),
  // Modo urgente (migration 0128): execução direta na branch base sem plano
  // de subtarefas, segurando a trava única de deploy durante toda a execução.
  urgente: boolean("urgente").notNull().default(false),
  planCoverage: json("plan_coverage"), // requisitos identificados e matriz de cobertura do analista
  // Pausa é um fato operacional; não deve disputar a fonte de verdade com o
  // status derivado da tarefa.
  pausedAt: timestamp("paused_at"),
  bootRetryCount: int("boot_retry_count").notNull().default(0),
  // Vínculo opcional com a funcionalidade (GF1; NULL = fluxo atual/lote
  // oportunista). A FK física é criada na migration (tabela funcionalidades
  // declarada depois neste arquivo — mesmo padrão de tarefas.depends_on_task_id).
  funcionalidadeId: bigint("funcionalidade_id", { mode: "number", unsigned: true }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

/** Dependências N:N entre tarefas do mesmo projeto.
 * `tarefas.depends_on_task_id` permanece durante a transição e espelha a
 * primeira dependência para consumidores legados.
 */
export const tarefaDependencias = mysqlTable(
  "tarefa_dependencias",
  {
    id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
    tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => tarefas.id, { onDelete: "cascade" }),
    dependeDeTarefaId: bigint("depende_de_tarefa_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => tarefas.id, { onDelete: "cascade" }),
  },
  (table) => ({
    tarefaDependenciaUnica: uniqueIndex("tarefa_dependencias_tarefa_depende_unica").on(
      table.tarefaId,
      table.dependeDeTarefaId,
    ),
    tarefaIdx: index("tarefa_dependencias_tarefa_idx").on(table.tarefaId),
    dependeDeIdx: index("tarefa_dependencias_depende_de_idx").on(table.dependeDeTarefaId),
  }),
)

/** Trilha imutável de ações sobre tarefas, inclusive após exclusão. */
export const tarefaEventos = mysqlTable("tarefa_eventos", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }),
  tarefaExternalId: varchar("tarefa_external_id", { length: 64 }),
  evento: varchar("evento", { length: 40 }).notNull(),
  ator: varchar("ator", { length: 255 }).notNull(),
  origem: varchar("origem", { length: 40 }).notNull(),
  payload: json("payload"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/** Fila persistente de deploy. Um único deploy pode publicar várias tarefas
 * concluídas do mesmo repositório quando o Motor ficar ocioso. */
export const deployRequests = mysqlTable("deploy_requests", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => tarefas.id, { onDelete: "cascade" }),
  repoPath: varchar("repo_path", { length: 1000 }).notNull(),
  // GF10: `aguardando_bloco` = pedido com funcionalidade retido até o bloco
  // estar completo/autorizado/sincronizado (docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §5).
  status: mysqlEnum("status", ["pending", "running", "succeeded", "failed", "cancelled", "aguardando_bloco"])
    .notNull()
    .default("pending"),
  batchId: varchar("batch_id", { length: 100 }),
  // Vínculo opcional com a funcionalidade (GF1; NULL = lote oportunista).
  // A FK física é criada na migration (mesmo padrão de tarefas/bloqueios.funcionalidade_id).
  funcionalidadeId: bigint("funcionalidade_id", { mode: "number", unsigned: true }),
  lastError: text("last_error"),
  requestedAt: timestamp("requested_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  tarefaIdx: uniqueIndex("deploy_requests_tarefa_unique").on(table.tarefaId),
}))

/**
 * Lote de deploy (tabelas do motor; DDL físico nas migrations 0061/0062/0114).
 * `funcionalidadeId` (GF11, migration 0114): vínculo do lote com a funcionalidade;
 * NULL = lote avulso/oportunista. A FK física é criada na migration (mesmo padrão
 * de deploy_requests.funcionalidadeId — 0112).
 */
export const deployBatches = mysqlTable("deploy_batches", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  batchId: varchar("batch_id", { length: 100 }).notNull(),
  repoPath: varchar("repo_path", { length: 1000 }).notNull(),
  baseBranch: varchar("base_branch", { length: 255 }).notNull(),
  expectedCommit: varchar("expected_commit", { length: 64 }).notNull(),
  workspacePath: varchar("workspace_path", { length: 1000 }),
  gateJobId: bigint("gate_job_id", { mode: "number", unsigned: true }),
  status: mysqlEnum("status", ["pending", "running", "succeeded", "failed"])
    .notNull()
    .default("pending"),
  remotePid: varchar("remote_pid", { length: 64 }),
  remoteStatusPath: varchar("remote_status_path", { length: 1000 }),
  lastError: text("last_error"),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  // GF11: lote do bloco → funcionalidade; NULL = avulso (fluxo atual intocado).
  funcionalidadeId: bigint("funcionalidade_id", { mode: "number", unsigned: true }),
}, (table) => ({
  batchIdx: uniqueIndex("deploy_batches_batch_unique").on(table.batchId),
  gateJobIdx: uniqueIndex("deploy_batches_gate_job_unique").on(table.gateJobId),
}))

/** Fatos transitórios/terminais que compõem o status derivado da tarefa. */
export const taskRuntimeFacts = mysqlTable("task_runtime_facts", {
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true })
    .primaryKey()
    .references(() => tarefas.id, { onDelete: "cascade" }),
  analysisStartedAt: timestamp("analysis_started_at"),
  analysisExecutionId: varchar("analysis_execution_id", { length: 200 }),
  provider: varchar("provider", { length: 100 }),
  clarificationPendingAt: timestamp("clarification_pending_at"),
  integrationConfirmedAt: timestamp("integration_confirmed_at"),
  integrationCommitSha: varchar("integration_commit_sha", { length: 64 }),
  baseCommitSha: varchar("base_commit_sha", { length: 64 }),
  mergeCommitSha: varchar("merge_commit_sha", { length: 64 }),
  terminalStatus: varchar("terminal_status", { length: 30 }),
  terminalAt: timestamp("terminal_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

export const motorOutbox = mysqlTable("motor_outbox", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  messageId: varchar("message_id", { length: 200 }).notNull().unique(),
  type: varchar("type", { length: 200 }).notNull(),
  taskId: varchar("task_id", { length: 100 }).notNull(),
  executionId: varchar("execution_id", { length: 200 }).notNull(),
  payloadJson: json("payload_json").notNull(),
  timestamp: timestamp("timestamp").notNull(),
  correlationId: varchar("correlation_id", { length: 200 }),
  causationId: varchar("causation_id", { length: 200 }),
  status: mysqlEnum("status", ["pending", "published"]).notNull().default("pending"),
  attempt: int("attempt").notNull().default(0),
  deferCount: int("defer_count").notNull().default(0),
  lastError: text("last_error"),
  publishedAt: timestamp("published_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  logicalKeyUnique: uniqueIndex("motor_outbox_logical_key_unique").on(
    table.type,
    table.taskId,
    table.correlationId,
  ),
}))

/**
 * Outbox do contrato realtime. Não é o motor_outbox: este registro precisa
 * preservar a ordenação por tarefa e o mesmo event_id em cada reenvio.
 */
export const realtimeEventOutbox = mysqlTable("realtime_event_outbox", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  eventId: varchar("event_id", { length: 36 }).notNull().unique(),
  taskId: bigint("task_id", { mode: "number", unsigned: true }).notNull(),
  sourceTaskId: varchar("source_task_id", { length: 64 }),
  projectId: bigint("project_id", { mode: "number", unsigned: true }).notNull(),
  subtaskId: bigint("subtask_id", { mode: "number", unsigned: true }),
  type: varchar("type", { length: 100 }).notNull(),
  previousStatus: varchar("previous_status", { length: 40 }),
  status: varchar("status", { length: 40 }),
  payload: json("payload").notNull(),
  perTaskSeq: bigint("per_task_seq", { mode: "number", unsigned: true }).notNull(),
  // task-p2-1359 (subtarefa 1): teto de tentativas por linha — 'dead' nunca é
  // re-selecionado; 'superseded' fica reservado para eventos substituídos.
  deliveryStatus: mysqlEnum("delivery_status", ["pending", "published", "failed", "dead", "superseded"])
    .notNull().default("pending"),
  attempts: int("attempts").notNull().default(0),
  lastError: text("last_error"),
  /** Próxima tentativa permitida (backoff exponencial por linha); NULL = imediata. */
  nextAttemptAt: timestamp("next_attempt_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  publishedAt: timestamp("published_at"),
}, (table) => ({
  taskOrderIdx: index("realtime_event_outbox_task_order_idx").on(table.taskId, table.perTaskSeq),
  pendingIdx: index("realtime_event_outbox_pending_idx").on(table.deliveryStatus, table.taskId, table.perTaskSeq),
}))

/** Claim idempotente das mensagens consumidas pelo Motor v3. */
export const motorMessageProcessingState = mysqlTable("motor_message_processing_state", {
  messageId: varchar("message_id", { length: 200 }).primaryKey(),
  taskId: varchar("task_id", { length: 200 }),
  messageType: varchar("message_type", { length: 50 }).notNull(),
  status: mysqlEnum("status", ["pending", "processing", "completed", "failed"])
    .notNull()
    .default("pending"),
  attempt: int("attempt").notNull().default(1),
  createdAt: datetime("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  timeoutAt: datetime("timeout_at"),
  errorMessage: text("error_message"),
}, (table) => ({
  statusIdx: index("idx_message_processing_state_status").on(table.status, table.attempt),
  taskIdx: index("idx_message_processing_state_task").on(table.taskId, table.status),
}))

export const subtarefas = mysqlTable("subtarefas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => tarefas.id, { onDelete: "cascade" }),
  seq: int("seq").notNull(), // ordem da subtarefa
  titulo: varchar("titulo", { length: 200 }).notNull(),
  // Escopo e critérios de aceite da subtarefa (migração Postgres→MySQL §3.2/§4.7).
  scope: text("scope"), // escopo da subtarefa
  acceptanceCriteria: json("acceptance_criteria"), // critérios de aceite (lista)
  deliverables: json("deliverables"), // entregáveis concretos da subtarefa
  requirementsCovered: json("requirements_covered"), // IDs REQ-* cobertos
  descricao: text("descricao"),
  status: varchar("status", { length: 50 }).notNull().default("pending"), // pending, running, verified, failed
  provider: varchar("provider", { length: 100 }),
  // Contador de entregas (uma entrega por vez).
  deliverCount: int("deliver_count").notNull().default(0),
  // Encadeamento: subtarefa depende de outra subtarefa da mesma tarefa.
  // FK self-reference criada na migration (0002_brief_sue_storm) — mesmo
  // padrão de tarefas.depends_on_task_id (drizzle exige anotação p/ self-ref).
  dependsOnSubtaskId: bigint("depends_on_subtask_id", {
    mode: "number",
    unsigned: true,
  }),
  // Lista canônica de dependências; o campo singular acima permanece para compatibilidade.
  dependsOnSubtaskIds: json("depends_on_subtask_ids"),
  resultado: text("resultado"),
  correctionForSubtaskId: bigint("correction_for_subtask_id", { mode: "number", unsigned: true }),
  correctionFingerprint: varchar("correction_fingerprint", { length: 500 }),
  correctionCreatedAt: timestamp("correction_created_at"),
  revision: int("revision").notNull().default(0),
  replacesSubtaskId: bigint("replaces_subtask_id", { mode: "number", unsigned: true }),
  supersededBySubtaskId: bigint("superseded_by_subtask_id", { mode: "number", unsigned: true }),
  rebriefCount: int("rebrief_count").notNull().default(0),
  premiseFingerprint: varchar("premise_fingerprint", { length: 500 }),
  premiseEvidence: json("premise_evidence"),
  // Metadados do worktree exclusivo (migration 0011). Permanecem até a
  // integração e limpeza recuperável para permitir auditoria/retomada.
  workspacePath: varchar("workspace_path", { length: 1000 }),
  workspaceBranch: varchar("workspace_branch", { length: 255 }),
  workspaceBaseCommit: varchar("workspace_base_commit", { length: 64 }),
  workspaceCommitSha: varchar("workspace_commit_sha", { length: 64 }),
  workspaceStatus: varchar("workspace_status", { length: 32 }),
  workspaceCreatedAt: timestamp("workspace_created_at"),
  workspaceCleanedAt: timestamp("workspace_cleaned_at"),
  duracaoSegundos: int("duracao_segundos"),
  // Contador cumulativo de execuções da subtarefa (migration 0147). Incrementado
  // por +1 na transação do claim pending->running; subtarefas pré-existentes
  // ficam com 0. Distinto de `attempts` (tentativas DENTRO de uma execução).
  tentativas: int("tentativas", { unsigned: true }).notNull().default(0),
  iniciadaEm: timestamp("iniciada_em"),
  finalizadaEm: timestamp("finalizada_em"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

/** Diagnóstico imutável de falhas devolvidas pelo Console/OpenClaw. */
export const motorAgentSessionFailures = mysqlTable("motor_agent_session_failures", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }).notNull().references(() => tarefas.id, { onDelete: "cascade" }),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true }).references(() => subtarefas.id, { onDelete: "set null" }),
  agentId: varchar("agent_id", { length: 100 }).notNull(),
  sessionKey: varchar("session_key", { length: 300 }).notNull(),
  runtimeSessionId: varchar("runtime_session_id", { length: 300 }),
  runId: varchar("run_id", { length: 300 }).notNull(),
  code: varchar("code", { length: 120 }).notNull(),
  message: varchar("message", { length: 500 }).notNull(),
  occurredAt: timestamp("occurred_at").notNull(),
  observedAt: timestamp("observed_at").notNull().defaultNow(),
  scope: varchar("scope", { length: 20 }).notNull().default("session"),
  classification: varchar("classification", { length: 20 }).notNull(),
  classificationReason: varchar("classification_reason", { length: 160 }).notNull(),
  fingerprint: varchar("fingerprint", { length: 600 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/** Sessões de execução por subtarefa, preservadas para rework e auditoria. */
export const motorAgentSessions = mysqlTable("motor_agent_sessions", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true }).notNull().references(() => subtarefas.id, { onDelete: "cascade" }),
  agentId: varchar("agent_id", { length: 100 }).notNull(),
  modelo: varchar("model", { length: 200 }).notNull(),
  sessionKey: varchar("session_key", { length: 300 }).notNull().unique(),
  runtimeSessionId: varchar("runtime_session_id", { length: 300 }),
  status: varchar("status", { length: 30 }).notNull(),
  purpose: varchar("purpose", { length: 30 }).notNull().default("development"),
  openedAt: timestamp("opened_at").notNull(),
  lastActivityAt: timestamp("last_activity_at").notNull(),
  noProgressTouchCount: int("no_progress_touch_count", { unsigned: true }).notNull().default(0),
  approvedAt: timestamp("approved_at"),
  closedAt: timestamp("closed_at"),
  closeReason: varchar("close_reason", { length: 100 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

/** Histórico persistido das mensagens de uma sessão de execução. */
export const motorAgentSessionMessages = mysqlTable("motor_agent_session_messages", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  sessionId: bigint("session_id", { mode: "number", unsigned: true }).notNull().references(() => motorAgentSessions.id, { onDelete: "cascade" }),
  messageKey: varchar("message_key", { length: 300 }).notNull(),
  sequenceNumber: int("sequence_number").notNull(),
  role: varchar("role", { length: 30 }).notNull(),
  content: text("content").notNull(),
  contentSha256: varchar("content_sha256", { length: 64 }).notNull(),
  occurredAt: timestamp("occurred_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/**
 * Revisões de subtarefas (tarefa task-p2-1206, migration 0119).
 * Espelho do DDL em projects/gerenteagentes/migrations/0119_motor_subtask_reviews.sql
 * e do contrato em docs/REVISAO-ANALISTA-SUBTAREFAS.md §5. `subtarefa_id` é
 * referência LÓGICA (sem FK física, por decisão registrada no cabeçalho da
 * migration). Sessão do revisor usa `motor_agent_sessions` (close_reason
 * varchar(100) livre aceita review_approved|review_rejected|review_unavailable).
 */
export const motorSubtaskReviews = mysqlTable("motor_subtask_reviews", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true }).notNull(),
  executionId: varchar("execution_id", { length: 100 }).notNull(),
  /** Rodada de revisão (loop corretivo). */
  round: int("round").notNull(),
  /** 1 | 2 (segunda opinião). */
  opinionIndex: int("opinion_index").notNull(),
  model: varchar("model", { length: 200 }),
  sessionKey: varchar("session_key", { length: 300 }),
  /** aprovado | reprovado | unavailable. */
  verdict: varchar("verdict", { length: 20 }).notNull(),
  /** Confiança declarada pelo revisor (0-100). */
  confidence: int("confidence"),
  /** Confiança após rebaixamentos V2/V3/V4. */
  confidenceEffective: int("confidence_effective"),
  summary: text("summary"),
  reasons: json("reasons"),
  guidance: text("guidance"),
  devJustification: text("dev_justification"),
  criteriaTotal: int("criteria_total"),
  criteriaAnswered: int("criteria_answered"),
  citationsTotal: int("citations_total"),
  citationsValid: int("citations_valid"),
  citationsInvalid: json("citations_invalid"),
  effortFlag: boolean("effort_flag").notNull().default(false),
  /** Veredito da rodada (só na opinião final). */
  effectiveVerdict: varchar("effective_verdict", { length: 20 }),
  divergent: boolean("divergent").notNull().default(false),
  warnings: json("warnings"),
  /** `git diff --name-only` (insumo V7). */
  filesChanged: json("files_changed"),
  mergedAt: timestamp("merged_at"),
  /** survived | regressed (V7). */
  outcome: varchar("outcome", { length: 20 }),
  outcomeEvidence: varchar("outcome_evidence", { length: 400 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  subtarefaRoundIdx: index("idx_subtarefa_round").on(table.subtarefaId, table.round),
  outcomePendingIdx: index("idx_outcome_pending").on(table.effectiveVerdict, table.mergedAt, table.outcome),
}))

/**
 * Reversões formalizadas de entregas deployadas (task
 * reversao-formalizada-tarefas-deployadas-1, subtarefa 2373/1, migration 0144).
 * Espelho do DDL em projects/gerenteagentes/migrations/0144_reversoes_registradas.sql.
 * Registro do FATO (quem, quando, motivo, sha opcional) — reversão registrada
 * != rollback técnico executado pela app; nenhum caminho desta camada executa
 * deploy. `tarefa_id`/`subtarefa_id` são referência LÓGICA (sem FK física,
 * precedente 0119/0136) com tipo espelhado nos PKs referenciados.
 */
export const reversoesRegistradas = mysqlTable("reversoes_registradas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }).notNull(),
  /** NULL = reversão da tarefa inteira; preenchido = de uma subtarefa específica. */
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true }),
  /** Justificativa do registro — preservada exatamente como recebida. */
  motivo: text("motivo").notNull(),
  /** Commit/sha associado quando houver (revert na integração, tag, etc.). */
  commitSha: varchar("commit_sha", { length: 64 }),
  /** Quem registrou: texto livre do payload ou identidade autenticada. */
  registrador: varchar("registrador", { length: 255 }),
  createdAt: datetime("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
}, (table) => ({
  tarefaIdx: index("idx_reversoes_tarefa").on(table.tarefaId),
  createdAtIdx: index("idx_reversoes_created_at").on(table.createdAt),
}))

/**
 * Histórico persistente de sessões do analista no nível da tarefa.
 * Permite consultar a sessão do analista mesmo após a sessão operacional ser apagada.
 * Suporta múltiplas sessões por tarefa (escalonamento) com ordenação determinística.
 */
export const analystTaskSessions = mysqlTable("analyst_task_sessions", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }).notNull().references(() => tarefas.id, { onDelete: "cascade" }),
  sessionKey: varchar("session_key", { length: 300 }).notNull(),
  runtimeSessionId: varchar("runtime_session_id", { length: 300 }),
  modelo: varchar("model", { length: 200 }).notNull(),
  executionOrder: int("execution_order").notNull(),
  status: varchar("status", { length: 30 }).notNull().default("active"),
  openedAt: timestamp("opened_at").notNull().defaultNow(),
  lastActivityAt: timestamp("last_activity_at").notNull().defaultNow(),
  closedAt: timestamp("closed_at"),
  closeReason: varchar("close_reason", { length: 100 }),
  summary: text("summary"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

/** Mensagens das sessões do analista no nível da tarefa. Conteúdo persistido independentemente da sessão operacional. */
export const analystTaskSessionMessages = mysqlTable("analyst_task_session_messages", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  sessionId: bigint("session_id", { mode: "number", unsigned: true }).notNull().references(() => analystTaskSessions.id, { onDelete: "cascade" }),
  messageKey: varchar("message_key", { length: 300 }).notNull(),
  sequenceNumber: int("sequence_number").notNull(),
  role: varchar("role", { length: 30 }).notNull(),
  content: text("content").notNull(),
  contentSha256: varchar("content_sha256", { length: 64 }).notNull(),
  occurredAt: timestamp("occurred_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/**
 * Checkpoints de clarificação da análise (task-p2-1040). Uma linha por rodada
 * de perguntas do analista, vinculando sessão/runtime, execuções de análise e
 * retomada, pergunta(s), resposta e evidências. Append-only: rodadas antigas
 * viram 'superseded'/'consumed', nunca são apagadas.
 */
export const analysisClarificationCheckpoints = mysqlTable("analysis_clarification_checkpoints", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }).notNull().references(() => tarefas.id, { onDelete: "cascade" }),
  roundNumber: int("round_number").notNull().default(1),
  sessionKey: varchar("session_key", { length: 300 }),
  runtimeSessionId: varchar("runtime_session_id", { length: 300 }),
  model: varchar("model", { length: 200 }),
  modelAttempt: int("model_attempt").notNull().default(1),
  analysisAttemptId: varchar("analysis_attempt_id", { length: 100 }),
  analysisExecutionId: varchar("analysis_execution_id", { length: 200 }).notNull(),
  resumeExecutionId: varchar("resume_execution_id", { length: 200 }),
  analystSessionId: bigint("analyst_session_id", { mode: "number", unsigned: true }),
  questions: json("questions").$type<string[]>().notNull(),
  summary: text("summary"),
  evidence: json("evidence").$type<string[]>(),
  answerChatMessageId: bigint("answer_chat_message_id", { mode: "number", unsigned: true }),
  status: varchar("status", { length: 30 }).notNull().default("awaiting_response"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  answeredAt: timestamp("answered_at"),
  consumedAt: timestamp("consumed_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

/**
 * Histórico de entregas/erros/retornos por subtarefa.
 * Cada evento relevante (entrega iniciada, gate rejeitado, retorno para rework,
 * bloqueio, conclusão) grava uma linha nova — nunca sobrescreve o histórico anterior.
 * Permite auditar quantas vezes a subtarefa foi entregue, quais modelos foram usados,
 * e os motivos de cada rejeição/retorno.
 */
export const subtarefasEntregas = mysqlTable("subtarefas_entregas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => subtarefas.id, { onDelete: "cascade" }),
  deliverNumber: int("deliver_number").notNull(), // número da entrega (1, 2, 3...)
  model: varchar("model", { length: 100 }), // modelo usado nesta entrega
  eventType: varchar("event_type", { length: 50 }).notNull(), // delivery_started, gate_rejected, return_for_rework, blocked, completed, baseline_red, integration_conflict, integration_gate_failed
  reason: text("reason"), // motivo/erro (pode ser longo)
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

export const promptsMascaras = mysqlTable("prompts_mascaras", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  nome: varchar("nome", { length: 100 }).notNull().unique(),
  descricao: text("descricao").notNull(),
  tipoValor: varchar("tipo_valor", { length: 30 }).notNull().default("texto"),
  exemplo: text("exemplo"),
  origem: varchar("origem", { length: 300 }).notNull(),
  obrigatoria: boolean("obrigatoria").notNull().default(false),
  sensivel: boolean("sensivel").notNull().default(false),
  ativa: boolean("ativa").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

export const promptsContratos = mysqlTable("prompts_contratos", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  chave: varchar("chave", { length: 160 }).notNull().unique(),
  titulo: varchar("titulo", { length: 200 }).notNull(),
  descricao: text("descricao"),
  status: mysqlEnum("status", ["draft", "active", "inactive"]).notNull().default("draft"),
  versaoAtivaId: bigint("versao_ativa_id", { mode: "number", unsigned: true }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
})

export const promptsContratosVersoes = mysqlTable("prompts_contratos_versoes", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  contratoId: bigint("contrato_id", { mode: "number", unsigned: true }).notNull().references(() => promptsContratos.id, { onDelete: "cascade" }),
  versao: int("versao").notNull(),
  schemaJson: json("schema_json").notNull(),
  exemploJson: json("exemplo_json").notNull(),
  instrucoes: text("instrucoes").notNull(),
  motivo: text("motivo"),
  autor: varchar("autor", { length: 200 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

export const promptsVersoes = mysqlTable("prompts_versoes", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  promptId: bigint("prompt_id", { mode: "number", unsigned: true }).notNull().references(() => promptsAgentes.id, { onDelete: "cascade" }),
  versao: int("versao").notNull(),
  texto: text("texto").notNull(),
  contratoVersaoId: bigint("contrato_versao_id", { mode: "number", unsigned: true }).references(() => promptsContratosVersoes.id, { onDelete: "restrict" }),
  motivo: text("motivo"),
  autor: varchar("autor", { length: 200 }),
  validacao: json("validacao"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

export const promptsExecucoes = mysqlTable("prompts_execucoes", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  promptId: bigint("prompt_id", { mode: "number", unsigned: true }).references(() => promptsAgentes.id, { onDelete: "set null" }),
  versaoId: bigint("versao_id", { mode: "number", unsigned: true }).references(() => promptsVersoes.id, { onDelete: "set null" }),
  contratoVersaoId: bigint("contrato_versao_id", { mode: "number", unsigned: true }).references(() => promptsContratosVersoes.id, { onDelete: "set null" }),
  chave: varchar("chave", { length: 160 }).notNull(),
  tarefaId: varchar("tarefa_id", { length: 64 }),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true }),
  fallbackUsado: boolean("fallback_usado").notNull().default(false),
  promptFinal: text("prompt_final"),
  composicaoJson: json("composicao_json"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

export const tarefaChats = mysqlTable("tarefa_chats", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => tarefas.id, { onDelete: "cascade" }),
  role: varchar("role", { length: 20 }).notNull(), // user, assistant, system, analyst
  texto: text("texto").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/** Entrega durável de uma mensagem do operador ao contexto do Motor. */
export const tarefaChatEntregas = mysqlTable("tarefa_chat_entregas", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }).notNull().references(() => tarefas.id, { onDelete: "cascade" }),
  mensagemId: bigint("mensagem_id", { mode: "number", unsigned: true }).notNull().references(() => tarefaChats.id, { onDelete: "cascade" }),
  modo: mysqlEnum("modo", ["normal", "solicitar_pausa", "retomar", "replanejar"]).notNull().default("normal"),
  faseAlvo: mysqlEnum("fase_alvo", ["analysis", "development", "verification"]),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true }),
  sessaoChave: varchar("sessao_chave", { length: 200 }),
  estado: mysqlEnum("estado", ["pending", "delivering", "delivered", "consumed", "cancelled", "failed"]).notNull().default("pending"),
  atorId: varchar("ator_id", { length: 100 }),
  atorNome: varchar("ator_nome", { length: 255 }),
  tentativas: int("tentativas").notNull().default(0),
  erro: text("erro"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  deliveredAt: timestamp("delivered_at"),
  consumedAt: timestamp("consumed_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  tarefaEstadoIdx: index("tarefa_chat_entregas_tarefa_estado_idx").on(table.tarefaId, table.estado, table.id),
  sessaoEstadoIdx: index("tarefa_chat_entregas_sessao_estado_idx").on(table.sessaoChave, table.estado),
  mensagemUnique: uniqueIndex("tarefa_chat_entregas_mensagem_unique").on(table.mensagemId),
}))

/** Vínculo durável entre tarefa, subtarefa, worktree e sessão remota. */
export const tarefaContextosExecucao = mysqlTable("tarefa_contextos_execucao", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }).notNull().references(() => tarefas.id, { onDelete: "cascade" }),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true }),
  fase: mysqlEnum("fase", ["analysis", "development", "baseline_fix"]).notNull(),
  sessaoChave: varchar("sessao_chave", { length: 200 }).notNull(),
  agentId: varchar("agent_id", { length: 200 }).notNull(),
  modelo: varchar("modelo", { length: 160 }),
  worktreePath: varchar("worktree_path", { length: 1000 }),
  branchName: varchar("branch_name", { length: 255 }),
  estado: mysqlEnum("estado", ["active", "checkpoint_requested", "awaiting_human", "ready_to_resume", "closed"]).notNull().default("active"),
  lastRunId: varchar("last_run_id", { length: 200 }),
  lastCheckpointAt: timestamp("last_checkpoint_at"),
  resumoContexto: text("resumo_contexto"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  closedAt: timestamp("closed_at"),
}, (table) => ({
  tarefaFaseIdx: index("tarefa_contextos_execucao_tarefa_fase_idx").on(table.tarefaId, table.fase, table.subtarefaId),
  sessaoIdx: index("tarefa_contextos_execucao_sessao_idx").on(table.sessaoChave, table.estado),
}))

export const projetoChats = mysqlTable("projeto_chats", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  projetoId: bigint("projeto_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => projetosCaptados.id, { onDelete: "cascade" }),
  role: varchar("role", { length: 20 }).notNull(), // user, assistant, system, analyst
  texto: text("texto").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/**
 * Gerações macro de plano de tarefas de um projeto captado
 * (docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md).
 *
 * Status possíveis (varchar(50) — sem enum/DDL): pending, running,
 * awaiting_clarification, awaiting_approval, approved, completed, rejected,
 * failed.
 *
 * Transições (migração 0098 — Geração Macro F1):
 * - pending → running                      (claim do ProjectGenerationWorker)
 * - running → awaiting_clarification       (contrato §5 forma "perguntas")
 * - awaiting_clarification → pending       (resposta no chat do projeto, role=user)
 * - running → awaiting_approval            (contrato §5 forma "plano" gravado em tasks)
 * - awaiting_approval → approved/completed (decisao=approve; materializa tarefas)
 * - awaiting_approval → rejected           (decisao=reject; nada é criado)
 * - awaiting_approval → running            (decisao=revise; feedback registrado)
 * - running → failed                       (erro de geração; motivo em erro)
 *
 * Claim/lease (worker_id/claimed_at/lease_expires_at): recuperação de órfãos
 * pelo GenerationClaimReconciler — running sem worker vivo com lease expirado
 * volta para pending (padrão AnalysisClaimReconciler).
 */
export const geracoesProjeto = mysqlTable("geracoes_projeto", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  projetoId: bigint("projeto_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => projetosCaptados.id, { onDelete: "cascade" }),
  // pending | running | awaiting_clarification | awaiting_approval | approved | completed | rejected | failed
  // (transições documentadas no docblock acima)
  status: varchar("status", { length: 50 }).notNull().default("pending"),
  sessionKey: varchar("session_key", { length: 200 }),
  modelo: varchar("modelo", { length: 100 }),
  briefing: text("briefing"),
  // IDs/títulos das tarefas macro geradas nesta geração (migração §4.12).
  tasks: json("tasks"),
  erro: text("erro"),
  // Claim/lease do ProjectGenerationWorker (migração 0098).
  workerId: varchar("worker_id", { length: 200 }),
  claimedAt: timestamp("claimed_at"),
  leaseExpiresAt: timestamp("lease_expires_at"),
  // Feedback humano da revisão do plano (decisao=revise; migração 0098).
  feedback: text("feedback"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

/**
 * Lacunas de capacidades da Biblioteca Global apontadas pelos planos de
 * geração macro (migração 0098; PROPOSTA-GERACAO-MACRO-TAREFAS.md §3.1/§4).
 *
 * Histórico acumulativo persistido na materialização do plano aprovado:
 * recorrência entre projetos = candidata a capacidade nativa (insumo de
 * roadmap da biblioteca).
 *
 * status: aberta | absorver | adiar | recusada (default 'aberta'; decisão
 * posterior registrada em decided_at/decided_by).
 */
export const lacunasBiblioteca = mysqlTable(
  "lacunas_biblioteca",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    projetoId: bigint("projeto_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => projetosCaptados.id, { onDelete: "cascade" }),
    geracaoId: bigint("geracao_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => geracoesProjeto.id, { onDelete: "cascade" }),
    // REQ-* do plano coberto pela lacuna (opcional).
    reqId: varchar("req_id", { length: 50 }),
    funcionalidade: varchar("funcionalidade", { length: 300 }).notNull(),
    // Por que a biblioteca não cobre nativamente.
    contexto: text("contexto"),
    // aberta | absorver | adiar | recusada
    status: varchar("status", { length: 20 }).notNull().default("aberta"),
    decidedAt: timestamp("decided_at"),
    decidedBy: varchar("decided_by", { length: 200 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (table) => ({
    projetoIdx: index("idx_lacunas_biblioteca_projeto").on(table.projetoId),
    statusIdx: index("idx_lacunas_biblioteca_status").on(table.status),
  }),
)

// ============================================================================
// PARALELISMO DO MOTOR
// ============================================================================

export const executionResources = mysqlTable("execution_resources", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  resourceKey: varchar("resource_key", { length: 200 }).notNull().unique(),
  executionId: varchar("execution_id", { length: 200 }).notNull(),
  ownerId: varchar("owner_id", { length: 200 }).notNull(),
  fencingToken: int("fencing_token").notNull().default(1),
  heartbeatAt: timestamp("heartbeat_at").notNull(),
  acquiredAt: timestamp("acquired_at").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/** Presença/heartbeat de workers; não concede exclusividade de recurso. */
export const motorActiveExecutions = mysqlTable("motor_active_executions", {
  executionId: varchar("execution_id", { length: 200 }).primaryKey(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => tarefas.id, { onDelete: "cascade" }),
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true })
    .references(() => subtarefas.id, { onDelete: "cascade" }),
  phase: varchar("phase", { length: 20 }).notNull(),
  provider: varchar("provider", { length: 100 }),
  // task-p2-1116: modelo de IA vigente da execução (NULL = desconhecido; nunca inventar).
  model: varchar("model", { length: 200 }),
  // posdeploy-lease-morte-heartbeat-1 (subtarefa 3): identidade da instância
  // de processo dona da lease (${randomUUID()}@${hostname()}); NULL em linhas
  // pré-migration — resgate imediato só quando o dono é inequivocamente anterior.
  ownerInstance: varchar("owner_instance", { length: 200 }),
  startedAt: timestamp("started_at").notNull().defaultNow(),
  heartbeatAt: timestamp("heartbeat_at").notNull().defaultNow(),
  expiresAt: timestamp("expires_at").notNull(),
}, (table) => ({
  taskExpiryIdx: index("motor_active_executions_task_expiry_idx").on(table.tarefaId, table.expiresAt),
  subtaskExpiryIdx: index("motor_active_executions_subtask_expiry_idx").on(table.subtarefaId, table.expiresAt),
}))

export const executionResourceQueue = mysqlTable("execution_resource_queue", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  resourceKey: varchar("resource_key", { length: 200 }).notNull(),
  executionId: varchar("execution_id", { length: 200 }).notNull(),
  taskId: varchar("task_id", { length: 200 }).notNull(),
  priority: int("priority").notNull().default(0),
  requestedAt: timestamp("requested_at").notNull().defaultNow(),
  status: varchar("status", { length: 20 }).notNull().default("waiting"),
})

/** Registro idempotente de propagações pós-deploy por lote de verificação.
 * Migration 0149; UNIQUE KEY (origem_task_id, verificacao_batch_id) impede
 * duplicação ao reprocessar o mesmo batch.
 */
export const motorPostdeployPropagacoesConsistencia = mysqlTable(
  "motor_postdeploy_propagacoes_consistencia",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    origemVerificationBatchId: varchar("origem_verification_batch_id", {
      length: 255,
    }).notNull(),
    origemTaskId: bigint("origem_task_id", { mode: "number", unsigned: true }).notNull(),
    propagadaPorExternalId: varchar("propagada_por_external_id", { length: 64 }),
    verificacaoBatchId: varchar("verificacao_batch_id", { length: 255 }).notNull(),
    createdAt: datetime("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    ukOrigemVerifIdx:
      uniqueIndex("uk_propagacao_origem_verif").on(table.origemTaskId, table.verificacaoBatchId),
  }),
)

/** Lease único para o conjunto durável de consumidores do Motor. */
export const motorQueueLeadership = mysqlTable("motor_queue_leadership", {
  leadershipKey: varchar("leadership_key", { length: 100 }).primaryKey(),
  holderId: varchar("holder_id", { length: 255 }).notNull(),
  leaseExpiresAt: timestamp("lease_expires_at").notNull(),
  acquiredAt: timestamp("acquired_at").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
})

// ============================================================================
// BLOQUEIOS (Motor v1 - legado)
// ============================================================================

export const bloqueios = mysqlTable("bloqueios", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  // GF12 (migration 0115): bloqueio de funcionalidade (deploy do bloco) não
  // pertence a uma tarefa — tarefa_id NULL. A FK física permanece válida (NULL =
  // sem referência no MySQL); leituras por tarefa usam igualdade estrita e
  // simplesmente não enxergam linhas NULL.
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true })
    .references(() => tarefas.id, { onDelete: "cascade" }),
  // Bloqueio por subtarefa (migração §4.13): opcional quando o bloqueio é da tarefa.
  subtarefaId: bigint("subtarefa_id", { mode: "number", unsigned: true })
    .references(() => subtarefas.id, { onDelete: "cascade" }),
  // Vínculo opcional com a funcionalidade (GF1; NULL = bloqueio sem bloco).
  // A FK física é criada na migration (mesmo padrão de tarefas.funcionalidade_id).
  funcionalidadeId: bigint("funcionalidade_id", { mode: "number", unsigned: true }),
  blockReason: text("block_reason"),
  blockCommand: text("block_command"),
  blockExitCode: int("block_exit_code"),
  blockExcerpt: text("block_excerpt"),
  blockedAt: timestamp("blocked_at"),
  resolvedAt: timestamp("resolved_at"),
  // Migration 0148 (tarefa recuperacao-de-tarefa, subtarefa 2): auditoria de
  // quem resolveu o bloqueio — 'auto_exaustao_modelos' na auto-retomada por
  // exaustão de modelos; NULL nas linhas históricas.
  resolvedBy: varchar("resolved_by", { length: 64 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
})

/** Diagnóstico automático, idempotente e auditável de conflito tarefa → base. */
export const promotionConflictAnalyses = mysqlTable("promotion_conflict_analyses", {
  id: bigint("id", { mode: "number", unsigned: true }).primaryKey().autoincrement(),
  tarefaId: bigint("tarefa_id", { mode: "number", unsigned: true }).notNull().references(() => tarefas.id, { onDelete: "cascade" }),
  bloqueioId: bigint("bloqueio_id", { mode: "number", unsigned: true }).references(() => bloqueios.id, { onDelete: "set null" }),
  fingerprint: varchar("fingerprint", { length: 64 }).notNull(),
  baseBranch: varchar("base_branch", { length: 240 }).notNull(),
  taskBranch: varchar("task_branch", { length: 240 }).notNull(),
  baseCommit: varchar("base_commit", { length: 40 }).notNull(),
  taskCommit: varchar("task_commit", { length: 40 }).notNull(),
  mergeBaseCommit: varchar("merge_base_commit", { length: 40 }).notNull(),
  conflictFilesJson: json("conflict_files_json").notNull(),
  evidenceJson: longtext("evidence_json").notNull(),
  status: varchar("status", { length: 30 }).notNull().default("pending"),
  attempts: int("attempts", { unsigned: true }).notNull().default(0),
  confidence: varchar("confidence", { length: 20 }),
  recommendation: varchar("recommendation", { length: 50 }),
  report: longtext("report"),
  errorMessage: text("error_message"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  fingerprintUq: uniqueIndex("promotion_conflict_analyses_fingerprint_uq").on(table.fingerprint),
  taskStatusIdx: index("promotion_conflict_analyses_task_status_idx").on(table.tarefaId, table.status),
}))

/** Entidade Funcionalidade (GF1, fase 0): agrupador de tarefas por bloco de
 * deploy com branch própria `feat/<slug>`. Doc canônico:
 * docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md §4 (commit b4696581).
 * Colunas funcionalidade_id NULL em tarefas/bloqueios referenciam esta tabela
 * (onDelete: set null); deploy_requests recebe a coluna em uma fase posterior
 * do GF. */
export const funcionalidades = mysqlTable(
  "funcionalidades",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    projectSlug: varchar("project_slug", { length: 100 }).notNull(),
    // Nome curto que forma a branch feat/<slug>.
    slug: varchar("slug", { length: 120 }).notNull(),
    nome: varchar("nome", { length: 200 }).notNull(),
    descricao: text("descricao"),
    baseBranch: varchar("base_branch", { length: 200 })
      .notNull()
      .default("base-desenvolvimento"),
    // em_andamento | concluida (conflito não é status — é sync_state).
    status: varchar("status", { length: 20 }).notNull().default("em_andamento"),
    // ok | conflict (invariante da varredura D12).
    syncState: varchar("sync_state", { length: 20 }).notNull().default("ok"),
    lastSyncedBaseSha: char("last_synced_base_sha", { length: 40 }),
    // Decisão humana (só Alexandre, D10); validada pelo motor (GF10).
    deployAutorizado: boolean("deploy_autorizado").notNull().default(false),
    autorizadoPor: varchar("autorizado_por", { length: 100 }),
    autorizadoEm: timestamp("autorizado_em"),
    // §7 (fase futura, já provisionada no desenho).
    ambienteTesteUrl: varchar("ambiente_teste_url", { length: 300 }),
    // GF17 (migration 0116): estado do ambiente de testes por funcionalidade.
    // subindo | ativo | derrubando | erro; NULL = sem ambiente.
    ambienteTesteStatus: varchar("ambiente_teste_status", { length: 20 }),
    ambienteTestePortaApi: int("ambiente_teste_porta_api"),
    ambienteTestePortaFront: int("ambiente_teste_porta_front"),
    // Compose project dedicado (`biblioteca-test-<slug>`) — nunca blue/green.
    ambienteTesteComposeProject: varchar("ambiente_teste_compose_project", { length: 120 }),
    // SHA do feat/<slug> buildado no ambiente.
    ambienteTesteCommit: char("ambiente_teste_commit", { length: 40 }),
    // Prazo final do ambiente (§7: carência de N dias após concluir).
    ambienteTesteTeardownApos: timestamp("ambiente_teste_teardown_apos"),
    // Último transition de status do ambiente (escrito pelo motor na fase GF17
    // de provisioning; sem default/onUpdate — colunas 100% NULL-able).
    ambienteTesteUpdatedAt: timestamp("ambiente_teste_updated_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (table) => ({
    projetoSlugUq: uniqueIndex("uq_projeto_slug").on(table.projectSlug, table.slug),
  }),
)

// ============================================================================
// ANNOTATIONS (metadata de formulário)
// ============================================================================

export const annotations = {
  contatos: {
    nome: { label: "Nome", fullWidth: true, maxLength: 150 },
    email: { label: "Email", fullWidth: true, maxLength: 200 },
    telefone: { label: "Telefone", maxLength: 50 },
    origem: { label: "Origem", maxLength: 100 },
  },
  agentes: {
    nome: { label: "Nome", fullWidth: true, maxLength: 150 },
    modelo: { label: "Modelo", maxLength: 100 },
    descricao: { label: "Descrição", type: "textarea", fullWidth: true },
    ativo: { label: "Ativo" },
  },
  prompts_agentes: {
    chave: { label: "Chave", maxLength: 150 },
    tipo_agente: { label: "Tipo de agente", maxLength: 80 },
    situacao: { label: "Situação", maxLength: 100 },
    conteudo: { label: "Prompt", type: "textarea", fullWidth: true },
    origem: { label: "Origem", maxLength: 255 },
    marcadores: { label: "Marcadores", type: "textarea", fullWidth: true },
    ativo: { label: "Ativo" },
  },
  projetos_captados: {
    nome: { label: "Nome", fullWidth: true, maxLength: 200 },
    slug: { label: "Slug", maxLength: 100 },
    descricao: { label: "Descrição", type: "textarea", fullWidth: true },
    regras: { label: "Regras", type: "textarea", fullWidth: true },
    contato_id: { label: "Contato" },
    agente_id: { label: "Agente" },
    ativo: { label: "Ativo" },
    plataforma_projeto_id: { label: "Projeto Plataforma" },
  },
  projeto_motor_config: {
    projeto_id: { label: "Projeto" },
    project_layout: { label: "Layout do projeto", helperText: "monorepo | standalone" },
    repo_path: { label: "Caminho do repositório", fullWidth: true, maxLength: 500 },
    repo_path_host: { label: "Caminho do repositório no host", fullWidth: true, maxLength: 500 },
    branch_trabalho: { label: "Branch de trabalho", maxLength: 255 },
    git_remote: { label: "Remote Git", fullWidth: true, maxLength: 500 },
    build_command: { label: "Comando de build", fullWidth: true, maxLength: 500 },
    unit_test_command: { label: "Comando de testes", fullWidth: true, maxLength: 500 },
    unit_test_exclude: { label: "Exclusões de testes", type: "textarea", fullWidth: true },
    deploy_script: { label: "Script de deploy", fullWidth: true, maxLength: 500 },
    deploy_kind: { label: "Tipo de deploy", helperText: "blue-green-api | script | container-rebuild | manual" },
    deploy_host_root: { label: "Raiz do host de deploy", fullWidth: true, maxLength: 500 },
    default_max_rework: { label: "Máx. de retrabalho padrão" },
    default_hard_timeout_ms: { label: "Timeout padrão (ms)" },
  },
  definicoes: {
    projeto_id: { label: "Projeto" },
    texto: { label: "Definição", type: "textarea", fullWidth: true },
    seq: { label: "Ordem" },
  },
  chats: {
    contato_id: { label: "Contato" },
    projeto_id: { label: "Projeto" },
    status: { label: "Status", helperText: "aberto | em_andamento | finalizado" },
  },
  chat_mensagens: {
    chat_id: { label: "Chat" },
    role: { label: "Role", helperText: "user | assistant | system" },
    texto: { label: "Mensagem", type: "textarea", fullWidth: true },
  },
  visitas_site: {
    visitor_key: { label: "Visitante", maxLength: 255 },
    page_url: { label: "Página", maxLength: 4000 },
    referrer: { label: "Referer", maxLength: 4000 },
    user_agent: { label: "User-Agent", maxLength: 2000 },
    ip_hash: { label: "IP (hash)", maxLength: 64 },
  },
  email_verifications: {
    chat_id: { label: "Chat" },
    email: { label: "Email", maxLength: 200 },
    code_hash: { label: "Código (hash)", maxLength: 64 },
    expires_at: { label: "Expira em" },
    attempts: { label: "Tentativas" },
    used: { label: "Usado" },
  },
  tarefas: {
    projeto_id: { label: "Projeto" },
    titulo: { label: "Título", fullWidth: true, maxLength: 200 },
    descricao: { label: "Descrição", type: "textarea", fullWidth: true },
    status: {
      label: "Status",
      helperText: taskStatusesHelperText(),
    },
    max_rework: { label: "Máx. Retrabalho" },
    hard_timeout_ms: { label: "Timeout (ms)" },
    depends_on_task_id: { label: "Depende de" },
    depends_on_task_ids: { label: "Depende das tarefas" },
    auto_start: { label: "Início Automático" },
    boot_retry_count: { label: "Tentativas de Boot" },
  },
  subtarefas: {
    tarefa_id: { label: "Tarefa" },
    seq: { label: "Sequência" },
    titulo: { label: "Título", fullWidth: true, maxLength: 200 },
    descricao: { label: "Descrição", type: "textarea", fullWidth: true },
    status: {
      label: "Status",
      helperText: subtaskStatusesHelperText(),
    },
    depends_on_subtask_id: { label: "Depende de" },
    resultado: { label: "Resultado", type: "textarea", fullWidth: true },
    duracao_segundos: { label: "Duração (s)" },
    iniciada_em: { label: "Iniciada em" },
    finalizada_em: { label: "Finalizada em" },
  },
  subtarefas_entregas: {
    subtarefa_id: { label: "Subtarefa" },
    deliver_number: { label: "Nº da Entrega" },
    model: { label: "Modelo", maxLength: 100 },
    event_type: { label: "Tipo de Evento", helperText: "delivery_started | gate_rejected | return_for_rework | blocked | completed | baseline_red | integration_conflict | integration_gate_failed" },
    reason: { label: "Motivo/Erro", type: "textarea", fullWidth: true },
    created_at: { label: "Registrado em" },
  },
  prompts_mascaras: {
    nome: { label: "Máscara", maxLength: 100 },
    descricao: { label: "Descrição", type: "textarea", fullWidth: true },
    tipo_valor: { label: "Tipo do valor", maxLength: 30 },
    exemplo: { label: "Exemplo", type: "textarea", fullWidth: true },
    origem: { label: "Origem", maxLength: 300 },
    obrigatoria: { label: "Obrigatória" },
    sensivel: { label: "Sensível" },
    ativa: { label: "Ativa" },
  },
  prompts_versoes: {
    prompt_id: { label: "Prompt" },
    versao: { label: "Versão" },
    texto: { label: "Texto", type: "textarea", fullWidth: true },
    motivo: { label: "Motivo", type: "textarea", fullWidth: true },
    autor: { label: "Autor", maxLength: 200 },
  },
  prompts_execucoes: {
    chave: { label: "Chave", maxLength: 160 },
    tarefa_id: { label: "Tarefa", maxLength: 64 },
    subtarefa_id: { label: "Subtarefa" },
    fallback_usado: { label: "Fallback usado" },
  },
  tarefa_chats: {
    tarefa_id: { label: "Tarefa" },
    role: { label: "Role", helperText: "user | assistant | system | analyst" },
    texto: { label: "Mensagem", type: "textarea", fullWidth: true },
  },
  projeto_chats: {
    projeto_id: { label: "Projeto" },
    role: { label: "Role", helperText: "user | assistant | system | analyst" },
    texto: { label: "Mensagem", type: "textarea", fullWidth: true },
  },
  geracoesProjeto: {
    projeto_id: { label: "Projeto" },
    status: {
      label: "Status",
      helperText:
        "pending | running | awaiting_clarification | awaiting_approval | approved | completed | rejected | failed",
    },
    session_key: { label: "Session Key", maxLength: 200 },
    modelo: { label: "Modelo", maxLength: 100 },
    briefing: { label: "Briefing", type: "textarea", fullWidth: true },
    erro: { label: "Erro", type: "textarea", fullWidth: true },
    feedback: { label: "Feedback da revisão", type: "textarea", fullWidth: true },
  },
  lacunas_biblioteca: {
    projeto_id: { label: "Projeto" },
    geracao_id: { label: "Geração" },
    req_id: { label: "Requisito (REQ-*)", maxLength: 50 },
    funcionalidade: { label: "Funcionalidade", maxLength: 300 },
    contexto: { label: "Contexto", type: "textarea", fullWidth: true },
    status: { label: "Status", helperText: "aberta | absorver | adiar | recusada" },
    decided_by: { label: "Decidido por", maxLength: 200 },
  },
  bloqueios: {
    tarefa_id: { label: "Tarefa" },
    block_reason: { label: "Razão", type: "textarea", fullWidth: true },
    block_command: { label: "Comando", type: "textarea", fullWidth: true },
    block_exit_code: { label: "Exit Code" },
    block_excerpt: { label: "Excerto", type: "textarea", fullWidth: true },
    blocked_at: { label: "Bloqueado em" },
  },
  promotion_conflict_analyses: {
    tarefa_id: { label: "Tarefa" },
    bloqueio_id: { label: "Bloqueio de origem" },
    fingerprint: { label: "Fingerprint", maxLength: 64 },
    status: { label: "Status", helperText: "pending | analyzing | completed | failed" },
    confidence: { label: "Confiança", helperText: "low | medium | high" },
    recommendation: { label: "Recomendação" },
    report: { label: "Relatório", type: "textarea", fullWidth: true },
    error_message: { label: "Erro da análise", type: "textarea", fullWidth: true },
  },
  analyst_task_sessions: {
    tarefa_id: { label: "Tarefa" },
    session_key: { label: "Session Key", maxLength: 300 },
    runtime_session_id: { label: "Runtime Session ID", maxLength: 300 },
    model: { label: "Modelo", maxLength: 200 },
    execution_order: { label: "Ordem de Execução" },
    status: { label: "Status", helperText: "active | closed | failed" },
    opened_at: { label: "Aberta em" },
    last_activity_at: { label: "Última Atividade" },
    closed_at: { label: "Fechada em" },
    close_reason: { label: "Motivo do Fechamento", maxLength: 100 },
    summary: { label: "Resumo", type: "textarea", fullWidth: true },
  },
  analyst_task_session_messages: {
    session_id: { label: "Sessão" },
    message_key: { label: "Message Key", maxLength: 300 },
    sequence_number: { label: "Sequência" },
    role: { label: "Role", helperText: "user | assistant | system | analyst" },
    content: { label: "Conteúdo", type: "textarea", fullWidth: true },
    occurred_at: { label: "Ocorrido em" },
  },
} satisfies FormAnnotationsPorTabela
