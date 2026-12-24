/**
 * Schema do projeto `marketingglobal` — Marketing Global.
 *
 * Fonte de verdade: `projects/marketingglobal/docs/ESPEC-CRUD.md` (plano macro
 * #11, `geracoes_projeto.id=11`, tarefa 1184 — "Modelo de dados, spec CRUD e
 * provisionamento"). Este arquivo substitui o schema Provisório de bootstrap
 * e materializa as 15 entidades da especificacaoCrud: campanhas, briefs,
 * series, jobs, pecas, comentarios_peca, assets, canais, contas, publicacoes,
 * orcamentos, agentes_config, provedores_modelos, configuracoes e audit_log.
 * Requisitos: REQ-D-001..014.
 *
 * Fundação (tarefa macro "fila persistente, storage S3 e cofre cifrado",
 * posição 2/14): `jobs` ganhou colunas de fila resiliente (locked_by,
 * locked_at, next_retry_at, max_attempts def 2, idempotency_key varchar(128)
 * UNIQUE — REQ-NF-003/004) e foi criada a tabela `cofre` (cifras
 * aes-256-gcm server-side, REQ-NF-005/REQ-I-006/REQ-F-027) — 16ª tabela,
 * fora das 15 entidades de CRUD da ESPEC-CRUD; segredo nunca em plaintext.
 *
 * API para agentes (tarefa macro #11, posição 12/14, subtarefa 1): foi criada
 * `api_keys` (17ª tabela) — 16ª ENTIDADE da ESPEC-CRUD, derivada de
 * UC-10/REQ-NF-007 e LACUNA REGISTRADA no documento (não é tabela silenciosa).
 * Texto puro da key nunca é persistido: `token_hash` (SHA-256, UNIQUE) +
 * `chave_ref` (ponteiro do cofre para a cópia cifrada do token); o valor é
 * exibido uma única vez na criação/rotação pelo módulo dedicado
 * `/api/apikeys` (criação/rotação admin|gerente, revogação admin; tudo em
 * audit_log).
 *
 * Convenções aplicadas (padrão projects/vitrine-ia-loja-de-atendentes-virtuais):
 * - Chaves das `annotations` = nome REAL da coluna no banco (snake_case): o
 *   gerarFields consulta `anotacoes[coluna.name]` — chaves camelCase são
 *   ignoradas silenciosamente (verificado contra packages/schema-tools).
 * - Propriedades TS em camelCase; o CRUD genérico normaliza chaves via
 *   normalizarChaves.
 * - ids: bigint unsigned autoincrement; FKs: bigint `<tabela>_id` com
 *   `.references` (integridade física, como na vitrine) + `relations()`
 *   exportadas para selects tipados.
 * - Dinheiro BRL: colunas inteiras `*_centavos` (padrão `preco_centavos` do
 *   core/database/schema.ts) — nunca float/double.
 * - Segredos NUNCA neste schema: apenas ponteiros do cofre
 *   (`credencial_ref`, `chave_ref`, texto puro). `creds_encrypted` do
 *   REQ-D-010 é materializado como ponteiro, conforme critérios de aceite.
 * - Sem tabela `users`: usuários vêm da auth única da plataforma (PoC §8).
 * - Colunas com UNIQUE (assets.hash, orcamentos.semana_iso,
 *   agentes_config.agente_id, configuracoes.chave, publicacoes.short_code,
 *   jobs.idempotency_key, cofre.chave)
 *   usam varchar, não text: MySQL rejeita índice único em TEXT sem prefixo
 *   (erro 1170). Demais campos `text` da spec são text().
 * - Defaults da spec: campanhas.ativo=true, pecas.rev=1,
 *   pecas.auto_publish_allowed=false; timestamps marcados na spec
 *   (comentarios_peca.criado_em, audit_log.em) com defaultNow.
 * - `audit_log` é somente leitura: insertable/editable=false e ausência de
 *   DELETE são impostos pelo config.ts (subtarefa 4) e pela API; aqui as
 *   annotations marcam `disabled` como defesa de UI.
 */
import type { FormAnnotationsPorTabela } from "@biblioteca-global/schema-tools"
import { relations } from "drizzle-orm"
import {
  bigint,
  boolean,
  date,
  datetime,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  text,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/mysql-core"
import type { AnyMySqlColumn } from "drizzle-orm/mysql-core"

// ============================================================================
// PLANEJAMENTO — campanhas, briefs, series
// ============================================================================

/** Campanha de marketing (agrupadora de briefs/assets; carries UTM). */
export const campanhas = mysqlTable("campanhas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  nome: text("nome").notNull(),
  /** Parâmetro utm_campaign aplicado aos links da campanha. */
  utmCampaign: text("utm_campaign").notNull(),
  ativo: boolean("ativo").notNull().default(true),
})

/**
 * Brief de criação — unidade de trabalho aprovada para geração.
 * Objetivo/formato/status são enums exatos da ESPEC-CRUD (REQ-D-002/003);
 * transições de status ocorrem somente via fluxo custom no backend.
 */
export const briefs = mysqlTable("briefs", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  titulo: text("titulo").notNull(),
  tema: text("tema").notNull(),
  objetivo: mysqlEnum("objetivo", ["atrair", "vender", "provar", "educar"]).notNull(),
  formato: mysqlEnum("formato", [
    "arte",
    "video_30s",
    "video_60s",
    "short",
    "carrossel",
  ]).notNull(),
  campanhaId: bigint("campanha_id", { mode: "number", unsigned: true })
    .references(() => campanhas.id),
  canalId: bigint("canal_id", { mode: "number", unsigned: true })
    .references(() => canais.id),
  prazo: date("prazo"),
  agenteId: bigint("agente_id", { mode: "number", unsigned: true })
    .references(() => agentesConfig.id),
  /** Overrides de modelo/prompt por brief (JSON livre, REQ-D-004). */
  modeloOverrides: json("modelo_overrides"),
  /**
   * FR-01.4: o brief SEMPRE nasce em `rascunho` — a coluna é NOT NULL com
   * default `rascunho` (migration 0007). Status ausente no body do CRUD
   * genérico nunca grava NULL (causa raiz do erro "estado atual \"\" não
   * existe na cadeia do brief").
   */
  status: mysqlEnum("status", [
    "rascunho",
    "aprovado_geracao",
    "em_producao",
    "concluido",
    "cancelado",
  ])
    .default("rascunho")
    .notNull(),
  observacoes: text("observacoes"),
  criadoPor: text("criado_por"),
  /**
   * Vínculo do brief à série programática que o gerou (UC-06 — lacuna
   * registrada na ESPEC-CRUD em 2026-12-06, subtarefa 4 do plano #12).
   * Escrita exclusiva do fluxo `POST /api/series`; NULL = brief avulso.
   *
   * A FK real vive na migration 0004 (DB é a autoridade de integridade).
   * Deliberadamente SEM `.references(() => series.id)`: series já referencia
   * briefs via briefOrigemId, e a referência recíproca no drizzle cria ciclo
   * de inferência de tipos (TS7022). Padrão do resto do schema: referência
   * só de um lado + FK SQL.
   */
  serieId: bigint("serie_id", { mode: "number", unsigned: true }),
})

/** Série de briefs derivada de um tema mestre (geração em cadeia). */
export const series = mysqlTable("series", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  temaMestre: text("tema_mestre").notNull(),
  /** Quantidade de briefs da série (2..50, validado no form). */
  nBriefs: int("n_briefs").notNull(),
  briefOrigemId: bigint("brief_origem_id", { mode: "number", unsigned: true })
    .references(() => briefs.id),
  status: mysqlEnum("status", ["rascunho", "gerada", "concluida"]),
})

// ============================================================================
// PRODUÇÃO — jobs, pecas, comentarios_peca
// ============================================================================

/**
 * Job de geração (etapa do orquestrador). Custos em centavos (REQ-D-005);
 * escrita de progresso/resultados via orquestrador — UI apenas acompanha.
 */
export const jobs = mysqlTable(
  "jobs",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    briefId: bigint("brief_id", { mode: "number", unsigned: true })
      .references(() => briefs.id),
    tipo: mysqlEnum("tipo", [
      "roteiro",
      "imagem",
      "tts",
      "render",
      "montagem",
      "verificacao",
    ]),
    provider: text("provider"),
    modelo: text("modelo"),
    prompt: text("prompt"),
    promptFinal: text("prompt_final"),
    /** Custo estimado do job em centavos de BRL (inteiro — sem float). */
    custoEstimadoCentavos: int("custo_estimado_centavos", { unsigned: true }),
    /** Custo real apurado pelo orquestrador, em centavos de BRL. */
    custoRealCentavos: int("custo_real_centavos", { unsigned: true }),
    status: mysqlEnum("status", [
      "fila",
      "gerando",
      "pronto",
      "falho",
      "cancelado",
    ]),
    attempt: int("attempt"),
    rev: int("rev"),
    /** Log da execução (JSON livre, exigido para auditoria de geração). */
    logs: json("logs"),
    inicio: datetime("inicio"),
    fim: datetime("fim"),
    tokensUsados: int("tokens_usados"),
    duracaoSegundos: int("duracao_segundos"),
    // Fila resiliente (tarefa macro "Fundação: fila persistente, storage S3 e
    // cofre cifrado", REQ-NF-003/004). Todas NULL-able/defaultadas: inserts
    // existentes do CRUD continuam válidos. Escrita exclusiva do orquestrador.
    /** Lease: worker que detém o job no momento (claim atômico). */
    lockedBy: varchar("locked_by", { length: 191 }),
    /** Momento do lock — permite retomar jobs de worker morto (timeout). */
    lockedAt: datetime("locked_at"),
    /** Data/hora mínima da próxima tentativa (retry com backoff). */
    nextRetryAt: datetime("next_retry_at"),
    /** Limite de tentativas do job (política do projeto: máx. 2 automáticas). */
    maxAttempts: int("max_attempts").default(2),
    /**
     * Chave de retomada idempotente (REQ-NF-004): UNIQUE — reprocessar o
     * mesmo job após restart encontra a chave e não duplica custo.
     */
    idempotencyKey: varchar("idempotency_key", { length: 128 }),
  },
  (tabela) => [unique("jobs_idempotency_key_unico").on(tabela.idempotencyKey)],
)

/**
 * Peça gerada (artefato revisável). `rev` versiona a peça; status transita
 * apenas pelo kanban/aprovação (telas custom). auto_publish_allowed=false por
 * padrão — liberação de publish automático é decisão explícita (REQ-D-006).
 */
export const pecas = mysqlTable("pecas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  briefId: bigint("brief_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => briefs.id),
  rev: int("rev").notNull().default(1),
  formato: mysqlEnum("formato", [
    "arte",
    "video_30s",
    "video_60s",
    "short",
    "carrossel",
  ]).notNull(),
  status: mysqlEnum("status", [
    "fila",
    "gerando",
    "pronta",
    "em_revisao",
    "aprovada",
    "agendada",
    "publicando",
    "publicada",
    "analisando",
    "falho",
    "falha_publish",
    "cancelado",
  ]).notNull(),
  canalId: bigint("canal_id", { mode: "number", unsigned: true })
    .references(() => canais.id),
  artefinalUrl: text("artefinal_url"),
  thumbnailUrl: text("thumbnail_url"),
  metadados: json("metadados"),
  autoPublishAllowed: boolean("auto_publish_allowed")
    .notNull()
    .default(false),
  /** Versão anterior da mesma peça (linha de revisão), quando houver. */
  pecaOrigemId: bigint("peca_origem_id", { mode: "number", unsigned: true })
    .references((): AnyMySqlColumn => pecas.id),
  duracaoSegundos: int("duracao_segundos"),
})

/** Comentário de revisão de peça (child de Peças; criado_em defaultNow). */
export const comentariosPeca = mysqlTable("comentarios_peca", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  pecaId: bigint("peca_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => pecas.id),
  autor: text("autor").notNull(),
  texto: text("texto").notNull(),
  criadoEm: timestamp("criado_em").notNull().defaultNow(),
})

// ============================================================================
// BIBLIOTECA — assets
// ============================================================================

/**
 * Asset de mídia reutilizável (REQ-D-007). `hash` único faz dedup —
 * varchar(64) comporta sha256 hex; índice único em TEXT é impossível no
 * MySQL (erro 1170), por isso varchar.
 */
export const assets = mysqlTable(
  "assets",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    tipo: mysqlEnum("tipo", [
      "imagem",
      "video",
      "audio",
      "roteiro",
      "slide_html",
      "outro",
    ]),
    url: text("url").notNull(),
    hash: varchar("hash", { length: 64 }),
    tags: json("tags"),
    origem: mysqlEnum("origem", ["job", "upload"]),
    jobId: bigint("job_id", { mode: "number", unsigned: true })
      .references(() => jobs.id),
    pecaOrigemId: bigint("peca_origem_id", { mode: "number", unsigned: true })
      .references(() => pecas.id),
    tema: text("tema"),
    campanhaId: bigint("campanha_id", { mode: "number", unsigned: true })
      .references(() => campanhas.id),
    /** Asset remixado a partir deste (cadeia de origem do remix, REQ-F-034). */
    assetOrigemId: bigint("asset_origem_id", { mode: "number", unsigned: true })
      .references((): AnyMySqlColumn => assets.id),
    /** Data de entrada no acervo (faceta de busca por data, REQ-F-033). */
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
  },
  (tabela) => [unique("assets_hash_unico").on(tabela.hash)],
)

// ============================================================================
// PUBLICAÇÃO — contas, canais, publicacoes
// ============================================================================

/**
 * Conta externa de publicação (REQ-D-010). O segredo OAuth jamais é
 * armazenado aqui: `credencial_ref` é ponteiro do cofre (texto).
 */
export const contas = mysqlTable("contas", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  canalTipo: mysqlEnum("canal_tipo", [
    "youtube",
    "instagram",
    "tiktok",
    "linkedin",
  ]).notNull(),
  label: text("label").notNull(),
  /** Escopos OAuth aprovados (texto livre para diagnóstico). */
  scopes: text("scopes"),
  statusCredencial: mysqlEnum("status_credencial", [
    "desconectada",
    "conectada",
    "expirada",
    "erro",
  ]),
  verificadoEm: datetime("verificado_em"),
  /** PONTEIRO DO COFRE — nunca o segredo em si (REQ-D-010). */
  credencialRef: text("credencial_ref"),
})

/** Canal de destino de publicação (vínculo canal↔conta). */
export const canais = mysqlTable("canais", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  tipo: mysqlEnum("tipo", ["youtube", "instagram", "tiktok", "linkedin"]).notNull(),
  nome: text("nome").notNull(),
  contaId: bigint("conta_id", { mode: "number", unsigned: true })
    .references(() => contas.id),
  /** Janela/horário padrão de publicação do canal. */
  janelaPadrao: text("janela_padrao"),
  canalPadrao: boolean("canal_padrao"),
})

/**
 * Publicação agendada/realizada (REQ-D-012). `short_code` único sustenta o
 * shortlink de rastreamento; métricas de clique/contato retornam aqui.
 */
export const publicacoes = mysqlTable(
  "publicacoes",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    pecaId: bigint("peca_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pecas.id),
    canalId: bigint("canal_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => canais.id),
    agendadoPara: datetime("agendado_para"),
    tentativas: int("tentativas"),
    status: mysqlEnum("status", [
      "agendada",
      "publicando",
      "publicada",
      "falha_publish",
      "manual_pendente",
      "cancelada",
    ]),
    urlPublicada: text("url_publicada"),
    /**
     * Id do vídeo no YouTube (Data API v3) — gravado pelo uploader
     * automático (macro #13, subtarefa 3). Aditivo: NULL para publicações
     * manuais/ManualPack (v1). Coluna nova exige migration própria.
     */
    youtubeVideoId: varchar("youtube_video_id", { length: 32 }),
    shortlink: text("shortlink"),
    shortCode: varchar("short_code", { length: 64 }),
    cliques: int("cliques"),
    contatos: int("contatos"),
    metrics: json("metrics"),
  },
  (tabela) => [unique("publicacoes_short_code_unico").on(tabela.shortCode)],
)

// ============================================================================
// GOVERNANÇA — orcamentos, audit_log
// ============================================================================

/**
 * Orçamento semanal (REQ-D-008). semana_iso única (ex.: 2026-W49); limites em
 * centavos de BRL. alertas registra avisos de estouro já emitidos.
 */
export const orcamentos = mysqlTable(
  "orcamentos",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    semanaIso: varchar("semana_iso", { length: 32 }).notNull(),
    limiteCentavos: int("limite_centavos", { unsigned: true }).notNull(),
    gastoAtualCentavos: int("gasto_atual_centavos", { unsigned: true }),
    alertas: json("alertas"),
    confirmacaoAdmin: boolean("confirmacao_admin"),
  },
  (tabela) => [unique("orcamentos_semana_iso_unica").on(tabela.semanaIso)],
)

/**
 * Trilha de auditoria — SOMENTE LEITURA (REQ-D-014): insertable/editable
 * false e proibição de DELETE são impostos pelo config.ts/API; nenhuma
 * anotação habilita edição.
 */
export const auditLog = mysqlTable("audit_log", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  ator: text("ator"),
  acao: text("acao"),
  entidade: text("entidade"),
  /** Id da entidade registrada (bigint genérico — polimórfico). */
  entidadeId: bigint("entidade_id", { mode: "number", unsigned: true }),
  payload: json("payload"),
  em: timestamp("em").notNull().defaultNow(),
})

// ============================================================================
// CONFIGURAÇÕES — agentes_config, provedores_modelos, configuracoes
// ============================================================================

/**
 * Agente executor cadastrado na plataforma (REQ-D-009). `agente_id` é o
 * identificador externo do agente (texto, único) — distinto de briefs.agente_id,
 * que é a FK bigint para esta tabela.
 */
export const agentesConfig = mysqlTable(
  "agentes_config",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    nome: text("nome").notNull(),
    /** Identificador externo único do agente (ex.: slug do motor). */
    agenteId: varchar("agente_id", { length: 120 }).notNull(),
    modeloDefaultId: bigint("modelo_default_id", { mode: "number", unsigned: true })
      .references(() => provedoresModelos.id),
    ativo: boolean("ativo"),
  },
  (tabela) => [unique("agentes_config_agente_id_unico").on(tabela.agenteId)],
)

/**
 * Provedor/modelo de geração (REQ-D-004). `custo_unitario_centavos` alimenta
 * o cálculo de custo de job; `chave_ref` é ponteiro do cofre (a chave
 * cifrada jamais vive neste schema).
 */
export const provedoresModelos = mysqlTable("provedores_modelos", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  nome: text("nome").notNull(),
  tipo: mysqlEnum("tipo", ["llm", "image", "video", "tts"]),
  endpoint: text("endpoint"),
  ativo: boolean("ativo"),
  /** Custo unitário em centavos de BRL (inteiro — sem float). */
  custoUnitarioCentavos: int("custo_unitario_centavos", { unsigned: true }),
  /** Unidade do custo (ex.: token, imagem, segundo). */
  unidadeCusto: text("unidade_custo"),
  /** PONTEIRO DO COFRE — chave de API cifrada fora do schema (REQ-D-004). */
  chaveRef: text("chave_ref"),
  /**
   * Parâmetros da linha canalizados pelo pipeline até o adapter (task p17 —
   * comfyui local): JSON nullable com, ex., `workflow` (grafo API-format),
   * `noPrompt`, `clientId`, `pollIntervalMs`, `largura`/`altura`. Segredo
   * NUNCA aqui — chave vive exclusivamente no cofre via `chave_ref`. Linha
   * sem parâmetros = comportamento anterior intato.
   */
  parametros: json("parametros"),
})

/**
 * Parâmetros do sistema e Brand Kit (REQ-D-013): registros chave/valor
 * (brandkit, voz_tts_padrao, termos_bloqueados, …). `chave` é única.
 */
export const configuracoes = mysqlTable(
  "configuracoes",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    chave: varchar("chave", { length: 191 }).notNull(),
    valor: json("valor"),
    descricao: text("descricao"),
  },
  (tabela) => [unique("configuracoes_chave_unica").on(tabela.chave)],
)

// ============================================================================
// INFRA — cofre (cofre cifrado server-side)
// ============================================================================

/**
 * Cofre cifrado server-side (tarefa macro "Fundação: fila persistente, storage
 * S3 e cofre cifrado"; REQ-NF-005/REQ-I-006/REQ-F-027). Armazena APENAS
 * ciphertext — plaintext jamais é persistido aqui (e o serviço que escreve
 * nesta tabela nunca expõe o valor em API, log ou front). Consumers: os
 * ponteiros `contas.credencial_ref` e `provedores_modelos.chave_ref`
 * (REQ-D-004/010) guardam a `chave` deste cofre, nunca o segredo.
 * `chave` é UNIQUE; rotação de segredo incrementa `versao`.
 */
export const cofre = mysqlTable(
  "cofre",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    /** Identificador do segredo (ex.: `conta/<id>/oauth`, `provedor/<id>/chave`). */
    chave: varchar("chave", { length: 128 }).notNull(),
    /** Valor CIFRADO (aes-256-gcm, serializado) — nunca plaintext. */
    valorEncrypted: text("valor_encrypted").notNull(),
    /** Algoritmo de cifra usado (agora: aes-256-gcm). */
    algoritmo: varchar("algoritmo", { length: 64 }).default("aes-256-gcm"),
    /** Versão do segredo (rotação incrementa; 1 = primeira gravação). */
    versao: int("versao").default(1),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
    atualizadoEm: timestamp("atualizado_em")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (tabela) => [unique("cofre_chave_unica").on(tabela.chave)],
)

/**
 * API key de servico para agentes (tarefa macro #11, posicao 12/14, subtarefa 1
 * — UC-10/REQ-NF-007; 16a entidade da ESPEC-CRUD, lacuna registrada). O texto
 * puro da key NUNCA e persistido aqui: `token_hash` e o SHA-256 hex (64 chars,
 * UNIQUE — lookup de autenticacao) e `chave_ref` e o ponteiro do cofre para a
 * copia CIFRADA do token (convencao `apikey/<id>/token`, mesma regra de
 * provedores_modelos.chave_ref — REQ-NF-005/REQ-I-006). O valor e exibido uma
 * unica vez na criacao/rotacao pelo modulo dedicado `/api/apikeys`; nenhuma
 * rota de leitura o devolve. `escopos` e array JSON de identificadores (ex.:
 * `briefs:criar`); `ultimo_uso_at` e carimbado pela autenticacao (subtarefa da
 * API para agentes, mesmo plano). Ciclo de vida: `ativo` + `revogado_at` —
 * rotacao invalida o hash anterior imediatamente; revogacao e admin-only.
 * Toda operacao gera linha em audit_log (ator identificado).
 */
export const apiKeys = mysqlTable(
  "api_keys",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    label: text("label").notNull(),
    /** SHA-256 hex do token — UNIQUE; o valor em claro jamais aparece aqui. */
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    /** Escopos concedidos (JSON array de strings — ex.: ["briefs:criar"]). */
    escopos: json("escopos"),
    ativo: boolean("ativo").notNull().default(true),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
    /** Carimbado pela autenticacao da API de agentes (leitura no painel). */
    ultimoUsoAt: timestamp("ultimo_uso_at"),
    /** Non-null ⇒ revogada (DELETE admin-only do modulo de gestao). */
    revogadoAt: timestamp("revogado_at"),
    /** PONTEIRO DO COFRE (`apikey/<id>/token`) — nunca o segredo. */
    chaveRef: text("chave_ref"),
  },
  (tabela) => [unique("api_keys_token_hash_unico").on(tabela.tokenHash)],
)

// ============================================================================
// RELATIONS (drizzle) — joins para selects tipados
// ============================================================================

export const campanhasRelations = relations(campanhas, ({ many }) => ({
  briefs: many(briefs),
  assets: many(assets),
}))

export const briefsRelations = relations(briefs, ({ one, many }) => ({
  campanha: one(campanhas, {
    fields: [briefs.campanhaId],
    references: [campanhas.id],
  }),
  canal: one(canais, { fields: [briefs.canalId], references: [canais.id] }),
  agente: one(agentesConfig, {
    fields: [briefs.agenteId],
    references: [agentesConfig.id],
  }),
  series: many(series),
  jobs: many(jobs),
  pecas: many(pecas),
}))

export const seriesRelations = relations(series, ({ one }) => ({
  briefOrigem: one(briefs, {
    fields: [series.briefOrigemId],
    references: [briefs.id],
  }),
}))

export const jobsRelations = relations(jobs, ({ one, many }) => ({
  brief: one(briefs, { fields: [jobs.briefId], references: [briefs.id] }),
  assets: many(assets),
}))

export const pecasRelations = relations(pecas, ({ one, many }) => ({
  brief: one(briefs, { fields: [pecas.briefId], references: [briefs.id] }),
  canal: one(canais, { fields: [pecas.canalId], references: [canais.id] }),
  pecaOrigem: one(pecas, {
    fields: [pecas.pecaOrigemId],
    references: [pecas.id],
    relationName: "pecasOrigem",
  }),
  comentarios: many(comentariosPeca),
  publicacoes: many(publicacoes),
  assetsOrigem: many(assets),
}))

export const comentariosPecaRelations = relations(comentariosPeca, ({ one }) => ({
  peca: one(pecas, { fields: [comentariosPeca.pecaId], references: [pecas.id] }),
}))

export const assetsRelations = relations(assets, ({ one }) => ({
  job: one(jobs, { fields: [assets.jobId], references: [jobs.id] }),
  pecaOrigem: one(pecas, {
    fields: [assets.pecaOrigemId],
    references: [pecas.id],
  }),
  campanha: one(campanhas, {
    fields: [assets.campanhaId],
    references: [campanhas.id],
  }),
  assetOrigem: one(assets, {
    fields: [assets.assetOrigemId],
    references: [assets.id],
    relationName: "assetsOrigem",
  }),
}))

export const contasRelations = relations(contas, ({ many }) => ({
  canais: many(canais),
}))

export const canaisRelations = relations(canais, ({ one, many }) => ({
  conta: one(contas, { fields: [canais.contaId], references: [contas.id] }),
  briefs: many(briefs),
  pecas: many(pecas),
  publicacoes: many(publicacoes),
}))

export const publicacoesRelations = relations(publicacoes, ({ one }) => ({
  peca: one(pecas, { fields: [publicacoes.pecaId], references: [pecas.id] }),
  canal: one(canais, { fields: [publicacoes.canalId], references: [canais.id] }),
}))

export const agentesConfigRelations = relations(agentesConfig, ({ one, many }) => ({
  modeloDefault: one(provedoresModelos, {
    fields: [agentesConfig.modeloDefaultId],
    references: [provedoresModelos.id],
  }),
  briefs: many(briefs),
}))

export const provedoresModelosRelations = relations(
  provedoresModelos,
  ({ many }) => ({
    agentesConfig: many(agentesConfig),
  }),
)

// ============================================================================
// ANNOTATIONS — chaves = nome REAL da coluna (snake_case); camelCase é
// ignorado silenciosamente pelo gerarFields (packages/schema-tools).
// ============================================================================

export const annotations: FormAnnotationsPorTabela = {
  campanhas: {
    nome: { label: "Nome", required: true, fullWidth: true },
    utm_campaign: {
      label: "Campanha UTM",
      required: true,
      helperText: "Valor do parâmetro utm_campaign aplicado aos links",
    },
    ativo: { label: "Ativa" },
  },
  briefs: {
    titulo: { label: "Título", required: true, fullWidth: true },
    tema: { label: "Tema", required: true, fullWidth: true },
    objetivo: { label: "Objetivo", required: true },
    formato: { label: "Formato", required: true },
    campanha_id: { label: "Campanha", helperText: "Selecione a campanha vinculada" },
    canal_id: { label: "Canal", helperText: "Canal de destino pretendido" },
    prazo: { label: "Prazo", helperText: "Data mínima: hoje" },
    agente_id: { label: "Agente", helperText: "Agente executor do brief" },
    modelo_overrides: {
      label: "Substituições de modelo",
      helperText: "JSON com substituições de modelo/prompt para este brief",
    },
    status: {
      label: "Status",
      disabled: true,
      helperText: "Transições somente pelo fluxo de aprovação (backend)",
    },
    observacoes: {
      label: "Observações",
      type: "textarea",
      fullWidth: true,
    },
    criado_por: { label: "Criado por" },
    serie_id: {
      label: "Série",
      disabled: true,
      helperText: "Vínculo criado pela série programática (UC-06) — somente o fluxo /api/series escreve",
    },
  },
  series: {
    tema_mestre: { label: "Tema mestre", required: true, fullWidth: true },
    n_briefs: { label: "Nº de briefs", required: true, min: 2, max: 50 },
    brief_origem_id: { label: "Brief de origem" },
    status: { label: "Status" },
  },
  jobs: {
    brief_id: { label: "Brief" },
    tipo: { label: "Tipo" },
    provider: { label: "Provedor", disabled: true, helperText: "Definido pelo orquestrador" },
    modelo: { label: "Modelo", disabled: true, helperText: "Definido pelo orquestrador" },
    prompt: { label: "Prompt", type: "textarea", fullWidth: true },
    prompt_final: {
      label: "Prompt final",
      type: "textarea",
      fullWidth: true,
      disabled: true,
      helperText: "Prompt efetivo montado pelo orquestrador",
    },
    custo_estimado_centavos: { label: "Custo estimado", type: "money", currency: "BRL" },
    custo_real_centavos: {
      label: "Custo real",
      type: "money",
      currency: "BRL",
      disabled: true,
      helperText: "Apurado pelo orquestrador ao concluir o job",
    },
    status: {
      label: "Status",
      disabled: true,
      helperText: "Escrita via orquestrador",
    },
    attempt: { label: "Tentativa", disabled: true },
    rev: { label: "Revisão", disabled: true },
    logs: { label: "Logs", disabled: true, helperText: "JSON de log da execução" },
    inicio: { label: "Início", disabled: true },
    fim: { label: "Fim", disabled: true },
    tokens_usados: { label: "Tokens usados", disabled: true },
    duracao_segundos: { label: "Duração (segundos)", disabled: true },
    locked_by: {
      label: "Worker (lock)",
      disabled: true,
      helperText: "Lease do job pelo worker — escrita do orquestrador",
    },
    locked_at: { label: "Bloqueado em", disabled: true },
    next_retry_at: {
      label: "Próxima tentativa",
      disabled: true,
      helperText: "Janela de retry da fila (backoff)",
    },
    max_attempts: {
      label: "Tentativas máximas",
      disabled: true,
      helperText: "Limite automático de retries da fila (default 2)",
    },
    idempotency_key: {
      label: "Chave de idempotência",
      disabled: true,
      helperText: "Retomada da fila sem duplicar custo",
    },
  },
  pecas: {
    brief_id: { label: "Brief", required: true },
    rev: { label: "Revisão", helperText: "Versão da peça (inicia em 1)" },
    formato: { label: "Formato", required: true },
    status: {
      label: "Status",
      required: true,
      disabled: true,
      helperText: "Transições somente pelo kanban/aprovação",
    },
    canal_id: { label: "Canal" },
    artefinal_url: { label: "URL da arte final", fullWidth: true },
    thumbnail_url: { label: "URL da thumbnail", fullWidth: true },
    metadados: { label: "Metadados", helperText: "JSON livre de metadados técnicos" },
    auto_publish_allowed: {
      label: "Liberada para publish automático",
      type: "switch",
      helperText: "Liberada = pode ser publicada sem revisão manual; padrão Bloqueada",
    },
    peca_origem_id: { label: "Peça de origem", helperText: "Versão anterior da mesma peça" },
    duracao_segundos: { label: "Duração (segundos)" },
  },
  comentarios_peca: {
    peca_id: { label: "Peça", required: true },
    autor: { label: "Autor", required: true },
    texto: { label: "Comentário", type: "textarea", required: true, fullWidth: true },
    criado_em: { label: "Criado em", disabled: true },
  },
  assets: {
    tipo: { label: "Tipo" },
    url: { label: "URL", required: true, fullWidth: true },
    hash: { label: "Hash", helperText: "Assinatura única do conteúdo (dedup)" },
    tags: { label: "Tags", helperText: "Lista JSON de tags para busca" },
    origem: { label: "Origem" },
    job_id: { label: "Job" },
    peca_origem_id: { label: "Peça de origem" },
    tema: { label: "Tema" },
    campanha_id: { label: "Campanha" },
    asset_origem_id: {
      label: "Asset de origem",
      helperText: "Asset do acervo que originou este remix (cadeia de origem)",
    },
    criado_em: { label: "Criado em", disabled: true },
  },
  canais: {
    tipo: { label: "Tipo", required: true },
    nome: { label: "Nome", required: true, fullWidth: true },
    conta_id: { label: "Conta", helperText: "Conta de publicação vinculada" },
    janela_padrao: { label: "Janela padrão", helperText: "Faixa/horário padrão de publicação" },
    canal_padrao: { label: "Canal padrão" },
  },
  contas: {
    canal_tipo: { label: "Tipo de canal", required: true },
    label: { label: "Rótulo", required: true, fullWidth: true },
    scopes: { label: "Escopos", helperText: "Escopos OAuth aprovados" },
    status_credencial: {
      label: "Status da credencial",
      disabled: true,
      helperText: "Atualizado pelo fluxo de conexão com o provedor",
    },
    verificado_em: { label: "Verificado em", disabled: true },
    credencial_ref: {
      label: "Referência no cofre",
      sensitive: true,
      helperText: "Ponteiro do cofre — o segredo nunca é exibido nem armazenado aqui",
    },
  },
  publicacoes: {
    peca_id: { label: "Peça", required: true },
    canal_id: { label: "Canal", required: true },
    agendado_para: { label: "Agendado para", helperText: "Data mínima: agora" },
    tentativas: { label: "Tentativas", disabled: true },
    status: {
      label: "Status",
      disabled: true,
      helperText: "Somente peça aprovada pode ser agendada; transições pelo fluxo",
    },
    url_publicada: { label: "URL publicada", disabled: true, fullWidth: true },
    shortlink: { label: "Shortlink", disabled: true },
    short_code: {
      label: "Short code",
      disabled: true,
      helperText: "Código único do shortlink (rastreamento)",
    },
    cliques: { label: "Cliques", disabled: true },
    contatos: { label: "Contatos", disabled: true },
    metrics: { label: "Métricas", disabled: true, helperText: "JSON de métricas de retorno" },
  },
  orcamentos: {
    semana_iso: {
      label: "Semana (ISO)",
      required: true,
      helperText: "Semana no formato ISO (ex.: 2026-W49) — única por registro",
    },
    limite_centavos: { label: "Limite semanal", type: "money", currency: "BRL", required: true },
    gasto_atual_centavos: {
      label: "Gasto atual",
      type: "money",
      currency: "BRL",
      disabled: true,
      helperText: "Consolidado pelos fluxos de geração",
    },
    alertas: { label: "Alertas", helperText: "JSON de avisos de estouro já emitidos" },
    confirmacao_admin: { label: "Confirmação do administrador" },
  },
  agentes_config: {
    nome: { label: "Nome", required: true, fullWidth: true },
    agente_id: {
      label: "ID do agente",
      required: true,
      helperText: "Identificador externo único (ex.: slug no motor)",
    },
    modelo_default_id: { label: "Modelo padrão", helperText: "Provedor/modelo default do agente" },
    ativo: { label: "Ativo" },
  },
  provedores_modelos: {
    nome: { label: "Nome", required: true, fullWidth: true },
    tipo: { label: "Tipo" },
    endpoint: { label: "Endpoint", fullWidth: true },
    ativo: { label: "Ativo" },
    custo_unitario_centavos: {
      label: "Custo unitário",
      type: "money",
      currency: "BRL",
      helperText: "Custo por unidade, em centavos de BRL",
    },
    unidade_custo: { label: "Unidade de custo", helperText: "Ex.: token, imagem, segundo" },
    chave_ref: {
      label: "Chave no cofre",
      sensitive: true,
      helperText: "Ponteiro do cofre — a chave cifrada jamais aparece no formulário",
    },
  },
  configuracoes: {
    chave: {
      label: "Chave",
      required: true,
      helperText: "Única — ex.: brandkit, voz_tts_padrao, termos_bloqueados",
    },
    valor: { label: "Valor", helperText: "JSON livre conforme a chave" },
    descricao: { label: "Descrição", fullWidth: true },
  },
  audit_log: {
    ator: { label: "Ator", disabled: true },
    acao: { label: "Ação", disabled: true },
    entidade: { label: "Entidade", disabled: true },
    entidade_id: { label: "ID da entidade", disabled: true },
    payload: { label: "Payload", disabled: true, helperText: "JSON do evento" },
    em: { label: "Data/hora", disabled: true },
  },
  cofre: {
    chave: {
      label: "Chave do segredo",
      disabled: true,
      helperText: "Referência usada por credencial_ref/chave_ref",
    },
    valor_encrypted: {
      label: "Valor cifrado",
      disabled: true,
      sensitive: true,
      helperText: "Ciphertext aes-256-gcm — plaintext nunca existe nesta tabela",
    },
    algoritmo: { label: "Algoritmo", disabled: true },
    versao: { label: "Versão", disabled: true, helperText: "Rotação incrementa" },
    criado_em: { label: "Criado em", disabled: true },
    atualizado_em: { label: "Atualizado em", disabled: true },
  },
  api_keys: {
    label: { label: "Rótulo", required: true, fullWidth: true },
    token_hash: {
      label: "Hash do token",
      disabled: true,
      sensitive: true,
      helperText: "SHA-256 do token — o texto puro nunca é armazenado nem exibido",
    },
    escopos: {
      label: "Escopos",
      helperText: "JSON de escopos concedidos (ex.: [\"briefs:criar\"]) — definidos pela API de agentes",
    },
    ativo: { label: "Ativa", disabled: true },
    criado_em: { label: "Criado em", disabled: true },
    ultimo_uso_at: { label: "Último uso", disabled: true, helperText: "Carimbado pela autenticação de agentes" },
    revogado_at: { label: "Revogada em", disabled: true },
    chave_ref: {
      label: "Chave no cofre",
      sensitive: true,
      helperText: "Ponteiro do cofre (apikey/<id>/token) — a cifra jamais aparece no formulário",
    },
  },
}
