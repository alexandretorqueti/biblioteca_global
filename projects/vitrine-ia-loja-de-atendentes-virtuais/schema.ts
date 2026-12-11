/**
 * Schema do projeto `vitrine-ia-loja-de-atendentes-virtuais` — Vitrine IA,
 * loja de atendentes virtuais.
 *
 * Fonte única do modelo de dados (PoC §6/§7): este arquivo gera as migrations
 * (drizzle-kit, config em drizzle.config.ts → database `projeto_8509`) e é o
 * registro dinâmico da plataforma — o DynamicSchemaRegistry descobre
 * projects/<slug>/schema.ts no boot (readdir + import), sem whitelist estática.
 *
 * Fonte de verdade das 10 entidades do ESPEC-CRUD + `alertas_falha`
 * (evidência operacional da subtarefa 2 da posição 10/11 do plano macro #10;
 * registro dinâmico da plataforma) + `pagamentos_pedido`
 * (cobranças da assinatura recorrente — tarefa "Vitrine IA — Pagamento
 * recorrente", 2026-12). Requisitos: REQ-D-001..009 e a
 * camada de dados dos REQ-F citados no plano.
 *
 * Convenções aplicadas:
 * - Chaves das `annotations` = nome REAL da coluna no banco (snake_case): o
 *   gerarFields consulta `anotacoes[coluna.name]` — chaves camelCase são
 *   ignoradas silenciosamente (verificado contra packages/schema-tools).
 * - Campos de fluxo/status e readOnly recebem `disabled: true` na annotation
 *   (único mecanismo expressável em FormAnnotation; os flags finos
 *   insertable/editable/gridVisible pertencem ao DynamicFieldConfig do
 *   config.ts — subtarefa 2 da mesma tarefa macro). As transições de status
 *   só ocorrem no backend.
 * - `credenciaisCifradas` é write-only: annotation `sensitive: true`; a
 *   ocultação em respostas GET é aplicada pelo CRUD/API (hiddenColumns +
 *   projeção), nunca retornado ao painel.
 */
import type { FormAnnotationsPorTabela } from "@biblioteca-global/schema-tools"
import {
  bigint,
  boolean,
  date,
  datetime,
  index,
  int,
  json,
  longtext,
  mysqlEnum,
  mysqlTable,
  text,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/mysql-core"

// ============================================================================
// VITRINE — conteúdo público parametrizável (planos, FAQ, métricas,
// segmentos, textos)
// ============================================================================

/**
 * Planos comerciais exibidos na vitrine e selecionáveis no pedido.
 *
 * SINGLE SOURCE OF TRUTH de preço (tarefa pricing-ssot, 2026-11-29): esta
 * tabela NÃO guarda preços — `preco_mensal`/`preco_setup` foram removidos.
 * O vínculo `plano_produto_slug` aponta para `core.planos_produto.slug`
 * (tabelas em schemas diferentes — sem FK física, lookup server-side no
 * core pela API). Preço mensal = `preco_centavos` do plano interno ativo;
 * taxa de setup (convenção D1) = `limites_cotas.setupCentavos` (inteiro,
 * centavos; ausente/inválido ⇒ sem setup). Sem vínculo válido (null, slug
 * inexistente ou plano interno inativo) o card NÃO expõe preço. Slugs de
 * plano interno contendo "sandbox"/"e2e" jamais são devolvidos ao cliente.
 */
export const planos = mysqlTable(
  "planos",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    nome: varchar("nome", { length: 120 }).notNull(),
    tagline: varchar("tagline", { length: 200 }),
    /** Slug lógica para `core.planos_produto.slug` (única fonte de preço). */
    planoProdutoSlug: varchar("plano_produto_slug", { length: 100 }),
    /** Lista de benefícios exibida como bullets no card do plano. */
    beneficios: json("beneficios"),
    textoBotao: varchar("texto_botao", { length: 60 }),
    maisPopular: boolean("mais_popular").notNull().default(false),
    ordem: int("ordem"),
    ativo: boolean("ativo").notNull().default(true),
  },
  (table) => [index("planos_plano_produto_slug_idx").on(table.planoProdutoSlug)],
)

/** Itens de FAQ exibidos na vitrine. */
export const itensFaq = mysqlTable(
  "itens_faq",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    pergunta: text("pergunta").notNull(),
    resposta: text("resposta").notNull(),
    ordem: int("ordem"),
    ativo: boolean("ativo").notNull().default(true),
  },
)

/** Métricas de destaque (ex.: "24/7", "+120 atendentes"). */
export const metricasDestaque = mysqlTable(
  "metricas_destaque",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    valor: varchar("valor", { length: 30 }).notNull(),
    rotulo: varchar("rotulo", { length: 120 }),
    ordem: int("ordem"),
    ativo: boolean("ativo").notNull().default(true),
  },
)

/** Segmentos de atendimento exibidos na vitrine (barbearia, clínica…). */
export const segmentos = mysqlTable(
  "segmentos",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    titulo: varchar("titulo", { length: 120 }).notNull(),
    descricao: text("descricao"),
    /** Nome do ícone (biblioteca da vitrine), ex.: "ContentCut". */
    icone: varchar("icone", { length: 60 }),
    ordem: int("ordem"),
    ativo: boolean("ativo").notNull().default(true),
  },
)

/** Textos livres da vitrine por chave única (hero_titulo, whatsapp_link…). */
export const textosVitrine = mysqlTable(
  "textos_vitrine",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    chave: varchar("chave", { length: 80 }).notNull(),
    conteudo: text("conteudo").notNull(),
    secao: mysqlEnum("secao", [
      "hero",
      "dores",
      "beneficios",
      "como_funciona",
      "cta",
      "contato",
    ]),
    ativo: boolean("ativo").notNull().default(true),
  },
  (tabela) => [unique("textos_vitrine_chave_unica").on(tabela.chave)],
)

// ============================================================================
// VENDAS — pedido de compra e documentos anexos
// ============================================================================

/**
 * Pedido de compra originado da vitrine pública.
 *
 * Campos de fluxo (status, pagamentoId, linkAgente, scriptEmbed) são
 * somente leitura no CRUD: transições apenas pelo backend (pagamento →
 * provisionamento). Consentimento LGPD é obrigatório no envio do formulário.
 * `token_acompanhamento` é gerado pelo backend (32 bytes aleatórios em hex,
 * unique) — único meio do cliente acompanhar o pedido público; nunca
 * editável/visível em formulários e jamais exposto em respostas.
 */
export const pedidos = mysqlTable(
  "pedidos",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    nomeNegocio: varchar("nome_negocio", { length: 160 }).notNull(),
    nomeContato: varchar("nome_contato", { length: 160 }).notNull(),
    /**
     * Nome que o cliente dá ao próprio agente (tarefa "Nome da IA") — a IA se
     * apresenta com ele. NULÁVEL por compatibilidade: pedidos anteriores à
     * coluna permanecem legíveis (o front de acompanhamento nunca exibiu nome).
     */
    nomeAgente: varchar("nome_agente", { length: 60 }),
    /**
     * Foto da IA escolhida/enviada pelo cliente (tarefa "Melhorias no chat do
     * atendente virtual") — data URL de imagem (image/png|jpeg|webp, até 2 MB
     * pós-crop) gerenciada pelo cliente na tela «Treinamento». LONGTEXT: um
     * data URL de até 2 MB não cabe em TEXT (65.535 bytes) — mesma escolha de
     * `documentos.texto_extraido` para conteúdo grande. NULÁVEL por
     * compatibilidade: pedidos anteriores à coluna permanecem legíveis (o chat
     * exibe o robozinho padrão quando ausente).
     */
    fotoIa: longtext("foto_ia"),
    email: varchar("email", { length: 160 }).notNull(),
    telefone: varchar("telefone", { length: 20 }).notNull(),
    planoId: bigint("plano_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => planos.id),
    ciclo: mysqlEnum("ciclo", ["mensal", "anual"]).notNull(),
    informacoesNegocio: text("informacoes_negocio"),
    status: mysqlEnum("status", [
      "criado",
      "aguardando_pagamento",
      "pago",
      "provisionando",
      "entregue",
      "falha",
    ])
      .notNull()
      .default("criado"),
    /** Identificador do pagamento no provedor (Mercado Pago) — write backend. */
    pagamentoId: varchar("pagamento_id", { length: 120 }),
    linkAgente: varchar("link_agente", { length: 300 }),
    scriptEmbed: text("script_embed"),
    consentimentoLgpd: boolean("consentimento_lgpd").notNull(),
    /** Token público de acompanhamento (hex 64 chars, aleatório ≥32 bytes). */
    tokenAcompanhamento: varchar("token_acompanhamento", { length: 64 }),
    /**
     * Vínculo com o usuário autenticado da plataforma (core.usuarios.id) —
     * write LAZY do backend: persistido na primeira resolução bem-sucedida
     * do e-mail do usuário (`GET /vitrine/cliente/me`). Uma vez persistido,
     * o vínculo prevalece sobre o matching por e-mail. Nunca editável pelo
     * painel (campo de fluxo no escopo CRUD).
     */
    usuarioId: bigint("usuario_id", { mode: "number", unsigned: true }),
    /**
     * Identificador da assinatura recorrente no provedor (preapproval do
     * Mercado Pago) criada no checkout — write exclusivo do backend
     * (tarefa "Vitrine IA — Pagamento recorrente", 2026-12). NULÁVEL:
     * pedidos anteriores à recorrência (e checkouts avulsos) não têm
     * assinatura.
     */
    assinaturaId: varchar("assinatura_id", { length: 120 }),
    /**
     * Estado da cobrança recorrente do pedido. NULÁVEL por design —
     * `null` = pedido sem assinatura (legado/avulso): jamais um "ativa"
     * fantasma em linhas anteriores à coluna. Transições só pelo backend
     * (webhook/reconciler/rotas de assinatura), nunca pelo painel.
     */
    statusAssinatura: mysqlEnum("status_assinatura", [
      "ativa",
      "inadimplente",
      "cancelada",
      "expirada",
    ]),
    /** Próxima cobrança esperada da assinatura — write do backend. */
    proximaCobranca: timestamp("proxima_cobranca"),
    /**
     * Ciclos aprovados na assinatura (contagem derivada de
     * `pagamentos_pedido`, mantida pelo backend a cada webhook/reconciler).
     * DEFAULT 0: legado não ganha contagem fantasma.
     */
    mesesPagos: int("meses_pagos").notNull().default(0),
    /**
     * Início da condição de inadimplência (cobrança do ciclo falhou) — a
     * suspensão do atendente ocorre após o período de graça configurável
     * por env (R5); regularização reativa limpa o marcador (backend).
     */
    inadimplenteDesde: timestamp("inadimplente_desde"),
    /** Data do cancelamento da assinatura (cliente pelo token, ou painel). */
    assinaturaCanceladaEm: timestamp("assinatura_cancelada_em"),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
    emAtualizacao: timestamp("em_atualizacao")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (tabela) => [
    unique("pedidos_token_acompanhamento_unico").on(tabela.tokenAcompanhamento),
    index("pedidos_usuario_id_idx").on(tabela.usuarioId),
  ],
)

/**
 * Cobranças da assinatura do pedido (tarefa "Vitrine IA — Pagamento
 * recorrente", 2026-12 — R2): uma linha por ciclo registrado — o webhook de
 * renovação aprovado insere/confirma a linha do mês, o reconciler reconfirma
 * ciclos quando o webhook se perde (R4) e o lançamento manual do admin
 * registra mês pago fora do provedor (PIX avulso, R7).
 *
 * `payment_id_mp` é a CHAVE DE IDEMPOTÊNCIA (UNIQUE real no MySQL): webhook
 * duplicado do mesmo payment nunca gera dois lançamentos (R2/R4). NULÁVEL —
 * lançamento manual não tem payment do provedor, e o índice único do MySQL
 * admite múltiplos NULL.
 *
 * `asset_comprovante_id` é vínculo FRACO com o módulo de assets da
 * plataforma — no padrão do próprio módulo (macro #11), a tabela `assets`
 * vive no database físico deste projeto (sem FK física, mesmo padrão de
 * `planoProdutoSlug`/`usuarioId`); o binário do comprovante mora no módulo
 * de storage sob a chave canônica `asset/<id>/<arquivo>`.
 *
 * `lancado_por` registra a identidade de quem executou um lançamento manual
 * (trilha de auditoria R7 — preenchida apenas pelo endpoint admin; webhook
 * e reconciler nunca escrevem nesta coluna).
 *
 * Todas as colunas de conteúdo são de fluxo: gravação apenas nos caminhos
 * dedicados (webhook/reconciler/endpoint admin auditável); o painel lê.
 */
export const pagamentosPedido = mysqlTable(
  "pagamentos_pedido",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    pedidoId: bigint("pedido_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pedidos.id),
    /** Número do ciclo na assinatura (1 = primeira cobrança). */
    instalamento: int("instalamento").notNull(),
    /** Mês de competência da cobrança (data; dia irrelevante p/ o fluxo). */
    referenciaMes: date("referencia_mes").notNull(),
    valorCentavos: int("valor_centavos").notNull(),
    moeda: varchar("moeda", { length: 8 }).notNull().default("BRL"),
    /** Identificador do payment no Mercado Pago — UNIQUE (idempotência). */
    paymentIdMp: varchar("payment_id_mp", { length: 120 }),
    origem: mysqlEnum("origem", ["webhook", "reconciler", "manual"]).notNull(),
    status: mysqlEnum("status", ["aprovado", "recusado", "pendente"])
      .notNull()
      .default("aprovado"),
    dataPagamento: timestamp("data_pagamento").notNull().defaultNow(),
    /** Justificativa do lançamento manual / observação auditável (R7). */
    motivo: varchar("motivo", { length: 255 }),
    /** Comprovante anexado ao lançamento manual (assets deste projeto). */
    assetComprovanteId: bigint("asset_comprovante_id", {
      mode: "number",
      unsigned: true,
    }),
    /** Auditoria R7: quem lançou (endpoint admin); NULL em webhook/reconciler. */
    lancadoPor: varchar("lancado_por", { length: 120 }),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
  },
  (tabela) => [
    unique("pagamentos_pedido_payment_id_mp_unico").on(tabela.paymentIdMp),
    index("pagamentos_pedido_pedido_instalamento_idx").on(
      tabela.pedidoId,
      tabela.instalamento,
    ),
  ],
)

/**
 * Acervo de assets deste projeto (tarefa 1268/S8 — R7): superfície local do
 * módulo de assets da plataforma (macro #11), aqui usada para os COMPROVANTES
 * de lançamento manual — `pagamentos_pedido.asset_comprovante_id` aponta para
 * esta tabela. Espelha o modelo canônico (`marketingglobal`) sem as FKs de
 * campanha/job/peça (inexistentes neste projeto):
 *
 * - `url` guarda a CHAVE CANÔNICA do storage (`asset/<id>/<arquivo>`) e é
 *   escrita apenas pelo fluxo de upload admin — ingravável pelo painel
 *   (campos de fluxo no escopo CRUD), como `caminho_armazenamento` de
 *   `documentos`;
 * - `hash` (SHA-256 do binário) NÃO recebe UNIQUE aqui: o mesmo comprovante
 *   pode legitimamente anexar dois lançamentos distintos (diferente do
 *   acervo editorial de marketingglobal, onde dedup é recurso);
 * - `origem` mantém o enum canônico do módulo — neste projeto só 'upload'.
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
    /** Chave canônica do storage (fluxo de upload); vazia até a gravação. */
    url: text("url").notNull(),
    /** SHA-256 (hex) do binário — auditoria (sem UNIQUE, ver doc acima). */
    hash: varchar("hash", { length: 64 }),
    tags: json("tags"),
    origem: mysqlEnum("origem", ["job", "upload"]),
    /** Descrição humana (ex.: "comprovante lançamento manual pedido 123"). */
    tema: text("tema"),
    /** MIME informado no upload (preview do admin). */
    mimeType: varchar("mime_type", { length: 120 }),
    /** Nome do arquivo como enviado pelo admin (auditoria R7). */
    nomeOriginal: varchar("nome_original", { length: 255 }),
    /** Bytes gravados no storage (auditáveis sem ler o objeto). */
    byteSize: int("byte_size"),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
  },
  (tabela) => [index("assets_origem_idx").on(tabela.origem)],
)

/**
 * Documentos anexados ao pedido (conhecimento do atendente).
 * Upload físico é lacuna da plataforma tratada na tarefa 3 do plano; o
 * registro guarda metadados + texto extraído (write backend, readOnly aqui).
 */
export const documentos = mysqlTable(
  "documentos",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    pedidoId: bigint("pedido_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pedidos.id),
    nomeOriginal: varchar("nome_original", { length: 255 }),
    mimeType: varchar("mime_type", { length: 120 }),
    tamanhoBytes: bigint("tamanho_bytes", { mode: "number" }),
    /** Caminho no armazenamento de arquivos — write backend. */
    caminhoArmazenamento: varchar("caminho_armazenamento", { length: 500 }),
    tipoConteudo: mysqlEnum("tipo_conteudo", [
      "pdf",
      "docx",
      "txt",
      "texto_livre",
    ]).notNull(),
    /** Texto extraído do documento (ingest) — write backend. */
    textoExtraido: longtext("texto_extraido"),
  },
)

/**
 * Conhecimento adicionado pelo CLIENTE na tela "Treinamento" (tarefa
 * "Ambiente Administrativo do Cliente" — subtarefa 4). O conteúdo é write
 * exclusivo dos endpoints dedicados (`/vitrine/cliente/treinamentos` — texto
 * ou upload .txt) e vai ao MEMORY.md do agente na recomposição de contexto
 * (seção `## Treinamento do cliente`, depois dos documentos). `status_sync`
 * é de fluxo: 'pendente' no registro, 'sincronizado' quando o push ao console
 * incluiu o item, 'falha' caso contrário (retry via POST sincronizar).
 * `caminho_armazenamento` é a chave LÓGICA do .txt gravado sob
 * VITRINE_DOCUMENTOS_DIR (padrão `treinamento/{uuid}/{uuid}.txt` — o caminho
 * físico nunca sai, mesma regra de `documentos`/`pedidos`). Isolamento: as
 * linhas só existem vinculadas a pedidos resolvidos server-side (nunca pelo
 * payload), exatamente como o vínculo usuário↔pedido da subtarefa 1.
 */
export const treinamentosCliente = mysqlTable(
  "treinamentos_cliente",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    pedidoId: bigint("pedido_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pedidos.id),
    tipoConteudo: mysqlEnum("tipo_conteudo", ["texto_livre", "txt"]).notNull(),
    /** Texto normalizado (mesma normalização do vitrine-ingest) — fonte da
     *  recomposição, inclusive para uploads .txt. */
    conteudo: longtext("conteudo").notNull(),
    /** Nome enviado pelo cliente no upload (sanitizado); null em texto livre. */
    nomeOriginal: varchar("nome_original", { length: 255 }),
    /** Chave lógica do arquivo — write backend, null em texto livre. */
    caminhoArmazenamento: varchar("caminho_armazenamento", { length: 500 }),
    statusSync: mysqlEnum("status_sync", [
      "pendente",
      "sincronizado",
      "falha",
    ])
      .notNull()
      .default("pendente"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (tabela) => [index("treinamentos_cliente_pedido_id_idx").on(tabela.pedidoId)],
)

// ============================================================================
// AGENTES — provisionamento, integrações e canal WhatsApp
// ============================================================================

/**
 * Agente provisionado a partir de um pedido pago.
 * Um agente por pedido (unique). Todos os campos além do vínculo são de fluxo
 * (write do pipeline de provisionamento), somente leitura no CRUD.
 */
export const agentesProvisionados = mysqlTable(
  "agentes_provisionados",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    pedidoId: bigint("pedido_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pedidos.id),
    openclawAgenteId: varchar("openclaw_agente_id", { length: 120 }),
    nome: varchar("nome", { length: 160 }),
    status: mysqlEnum("status", [
      "pendente",
      "provisionando",
      "ativo",
      "falha",
    ])
      .notNull()
      .default("pendente"),
    /** Contrato de personalidade do agente (JSON versionado pelo pipeline). */
    personalidade: json("personalidade"),
    linkAcesso: varchar("link_acesso", { length: 300 }),
    scriptEmbed: text("script_embed"),
    tentativas: int("tentativas").notNull().default(0),
    ultimoErro: text("ultimo_erro"),
  },
  (tabela) => [unique("agentes_provisionados_pedido_unico").on(tabela.pedidoId)],
)

/**
 * Integrações externas do cliente (APIs consumidas pelo agente).
 * `credenciaisCifradas` é write-only: aceita gravação, nunca retorna em GET
 * (annotation sensitive + projeção do CRUD). Fase 1: somenteLeitura true.
 */
export const integracoesExternas = mysqlTable(
  "integracoes_externas",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    /** Vínculo com o pedido/cliente dono da integração. */
    pedidoId: bigint("pedido_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pedidos.id),
    nome: varchar("nome", { length: 120 }).notNull(),
    urlBase: varchar("url_base", { length: 300 }).notNull(),
    tipoAutenticacao: mysqlEnum("tipo_autenticacao", [
      "api_key",
      "oauth2",
      "nenhuma",
    ]).notNull(),
    /** Cifrado em repouso; write-only — nunca retornado em respostas GET. */
    credenciaisCifradas: text("credenciais_cifradas"),
    /** Headers fixos enviados nas requisições (JSON). */
    headers: json("headers"),
    limiteRequisicoesMinuto: int("limite_requisicoes_minuto"),
    /** Fase 1: integrações são read-only por design. */
    somenteLeitura: boolean("somente_leitura").notNull().default(true),
    ativo: boolean("ativo").notNull().default(true),
  },
)

/**
 * Configuração do canal WhatsApp de um agente provisionado (um por agente).
 * Pareamento por QR e alcance de atendimento; status de pareamento é de fluxo.
 */
export const configuracoesWhatsapp = mysqlTable(
  "configuracoes_whatsapp",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    agenteId: bigint("agente_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => agentesProvisionados.id),
    statusPareamento: mysqlEnum("status_pareamento", [
      "pendente",
      "qr_gerado",
      "pareado",
      "expirado",
    ])
      .notNull()
      .default("pendente"),
    alcance: mysqlEnum("alcance", ["todos", "whitelist", "lista_negra"])
      .notNull()
      .default("todos"),
    /** Lista de números E.164 permitidos quando alcance = whitelist. */
    numerosPermitidos: json("numeros_permitidos"),
    /** Lista de números E.164 bloqueados quando alcance = lista_negra. */
    numerosBloqueados: json("numeros_bloqueados"),
    ultimoQrGeradoEm: datetime("ultimo_qr_gerado_em"),
  },
  (tabela) => [unique("configuracoes_whatsapp_agente_unico").on(tabela.agenteId)],
)

/**
 * Alertas de falha persistidos, visíveis à Global (macro #10, posição 10/11 —
 * subtarefa 2; REQ-NF-002). O registro entra ANTES da notificação efêmera
 * (Telegram DLQ) — falha do sender nunca perde a evidência.
 *
 * Todas as colunas são de fluxo (write do backend: pipeline de
 * provisionamento/pagamento/integrações; leitura pelo painel via rota
 * administrativa). LGPD: a linha não duplica dados pessoais do cliente — o
 * titular é rastreado pelos vínculos (`pedido_id`/`agente_id`) e `mensagem` é
 * resumo de erro já truncado pelo emissor (`resumoDoErro`, 2000 chars).
 *
 * Vínculos fracos (sem `references` de propósito): o alerta é evidência
 * operacional e precisa sobreviver mesmo quando o pedido/agente de referência
 * não está persistido (ex.: webhook que falha antes do registro); uma FK
 * quebrada jamais engoliria o alerta.
 */
export const alertasFalhas = mysqlTable("alertas_falha", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  pedidoId: bigint("pedido_id", { mode: "number", unsigned: true }),
  agenteId: bigint("agente_id", { mode: "number", unsigned: true }),
  origem: mysqlEnum("origem", ["provisionamento", "pagamento", "integracao"]).notNull(),
  classe: mysqlEnum("classe", ["transitoria", "permanente"]).notNull(),
  mensagem: text("mensagem").notNull(),
  resolvido: boolean("resolvido").notNull().default(false),
  criadoEm: timestamp("criado_em").notNull().defaultNow(),
})

// ============================================================================
// ANNOTATIONS DE FORMULÁRIO (PoC §7.2 — consumidas por coletarAnnotations /
// gerarFields). Chaves = nome REAL da coluna no banco (snake_case).
// readOnly/fluxo → disabled: true (transições só no backend);
// credenciaisCifradas → sensitive: true (write-only, oculta em GET).
// ============================================================================

export const annotations: FormAnnotationsPorTabela = {
  planos: {
    nome: { label: "Nome", required: true, maxLength: 120, fullWidth: true },
    tagline: { label: "Tagline", maxLength: 200, fullWidth: true },
    plano_produto_slug: {
      label: "Plano interno (slug)",
      maxLength: 100,
      fullWidth: true,
      helperText:
        "Vínculo com core.planos_produto (ex.: starter, pro, enterprise). Preço vem do plano interno ativo; sem vínculo o card não exibe preço.",
    },
    beneficios: {
      label: "Benefícios",
      helperText: "Lista de benefícios exibida no card do plano",
    },
    texto_botao: { label: "Texto do botão", maxLength: 60 },
    mais_popular: { label: "Mais popular" },
    ordem: { label: "Ordem", helperText: "Ordenação na vitrine" },
    ativo: { label: "Ativo" },
  },
  itens_faq: {
    pergunta: {
      label: "Pergunta",
      type: "textarea",
      required: true,
      maxLength: 500,
      fullWidth: true,
    },
    resposta: {
      label: "Resposta",
      type: "textarea",
      required: true,
      fullWidth: true,
    },
    ordem: { label: "Ordem" },
    ativo: { label: "Ativo" },
  },
  metricas_destaque: {
    valor: { label: "Valor", required: true, maxLength: 30 },
    rotulo: { label: "Rótulo", maxLength: 120, fullWidth: true },
    ordem: { label: "Ordem" },
    ativo: { label: "Ativo" },
  },
  segmentos: {
    titulo: { label: "Título", required: true, maxLength: 120, fullWidth: true },
    descricao: { label: "Descrição", type: "textarea", fullWidth: true },
    icone: {
      label: "Ícone",
      maxLength: 60,
      helperText: "Nome do ícone exibido na vitrine",
    },
    ordem: { label: "Ordem" },
    ativo: { label: "Ativo" },
  },
  textos_vitrine: {
    chave: {
      label: "Chave",
      required: true,
      maxLength: 80,
      helperText: "Identificador único do texto (ex.: hero_titulo)",
    },
    conteudo: {
      label: "Conteúdo",
      type: "textarea",
      required: true,
      fullWidth: true,
    },
    secao: { label: "Seção" },
    ativo: { label: "Ativo" },
  },
  pedidos: {
    nome_negocio: {
      label: "Nome do negócio",
      required: true,
      maxLength: 160,
      fullWidth: true,
    },
    nome_contato: {
      label: "Nome do contato",
      required: true,
      maxLength: 160,
      validator: "nomeCompleto",
      fullWidth: true,
    },
    nome_agente: {
      label: "Nome do agente",
      required: true,
      maxLength: 60,
      fullWidth: true,
    },
    foto_ia: {
      label: "Foto da IA",
      disabled: true,
      helperText:
        "Escolhida ou enviada pelo cliente na tela Treinamento (data URL de imagem ≤ 2 MB pós-crop); preenchida pelo fluxo, não editável pelo painel",
    },
    email: { label: "E-mail", type: "email", required: true },
    telefone: {
      label: "Telefone",
      required: true,
      maxLength: 20,
      mask: "telefone",
      validator: "telefone",
    },
    plano_id: { label: "Plano", required: true },
    ciclo: { label: "Ciclo de cobrança", required: true },
    informacoes_negocio: {
      label: "Informações do negócio",
      type: "textarea",
      fullWidth: true,
    },
    status: {
      label: "Status",
      disabled: true,
      helperText: "Transições somente pelo backend (pagamento/provisionamento)",
    },
    pagamento_id: {
      label: "ID do pagamento",
      disabled: true,
      helperText: "Preenchido pelo fluxo de pagamento",
    },
    link_agente: {
      label: "Link do agente",
      disabled: true,
      helperText: "Preenchido pelo provisionamento",
    },
    script_embed: {
      label: "Script de incorporação",
      type: "textarea",
      disabled: true,
      fullWidth: true,
      helperText: "Preenchido pelo provisionamento",
    },
    consentimento_lgpd: {
      label: "Consentimento LGPD",
      required: true,
      helperText: "Cliente aceitou o tratamento de dados no envio do pedido",
    },
    token_acompanhamento: {
      label: "Token de acompanhamento",
      disabled: true,
      helperText:
        "Gerado pelo backend no pedido público; usado pelo cliente para acompanhar o pedido",
    },
    usuario_id: {
      label: "Usuário vinculado",
      disabled: true,
      helperText:
        "Vínculo com core.usuarios estabelecido pelo backend na primeira resolução do e-mail (tela cliente 'Meus Dados'); nunca editável pelo painel",
    },
    assinatura_id: {
      label: "ID da assinatura",
      disabled: true,
      helperText: "Preapproval do provedor criado no checkout recorrente; preenchido pelo fluxo",
    },
    status_assinatura: {
      label: "Status da assinatura",
      disabled: true,
      helperText:
        "Transições somente pelo backend (webhook/reconciler/cancelamento); vazio = pedido sem assinatura (legado/avulso)",
    },
    proxima_cobranca: {
      label: "Próxima cobrança",
      disabled: true,
      helperText: "Atualizada pelo fluxo de recorrência a cada ciclo aprovado",
    },
    meses_pagos: {
      label: "Meses pagos",
      disabled: true,
      helperText: "Contagem de ciclos aprovados, derivada de pagamentos_pedido",
    },
    inadimplente_desde: {
      label: "Inadimplente desde",
      disabled: true,
      helperText: "Início da inadimplência; suspensão do atendente após o período de graça (backend)",
    },
    assinatura_cancelada_em: {
      label: "Assinatura cancelada em",
      disabled: true,
      helperText: "Cancelada pelo cliente (token) ou pelo painel; renovações encerradas",
    },
    criado_em: { label: "Criado em", disabled: true },
    em_atualizacao: { label: "Atualizado em", disabled: true },
  },
  pagamentos_pedido: {
    pedido_id: {
      label: "Pedido",
      disabled: true,
      helperText: "Vínculo criado pelo fluxo de pagamento/lançamento",
    },
    instalamento: {
      label: "Instalamento",
      disabled: true,
      helperText: "Número do ciclo na assinatura (1 = primeira cobrança)",
    },
    referencia_mes: { label: "Mês de referência", disabled: true },
    valor_centavos: { label: "Valor (centavos)", disabled: true },
    moeda: { label: "Moeda", disabled: true },
    payment_id_mp: {
      label: "ID do pagamento (MP)",
      disabled: true,
      helperText: "Chave de idempotência do lançamento; vazia em lançamento manual",
    },
    origem: {
      label: "Origem",
      disabled: true,
      helperText: "webhook (tempo real), reconciler (resgate) ou manual (admin)",
    },
    status: { label: "Status", disabled: true },
    data_pagamento: { label: "Data do pagamento", disabled: true },
    motivo: {
      label: "Motivo",
      disabled: true,
      helperText: "Justificativa do lançamento manual (auditável)",
    },
    asset_comprovante_id: {
      label: "Comprovante (asset)",
      disabled: true,
      helperText: "Anexo do lançamento manual (tabela `assets` deste projeto)",
    },
    lancado_por: {
      label: "Lançado por",
      disabled: true,
      helperText: "Auditoria R7: identidade do admin no lançamento manual; vazio em webhook/reconciler",
    },
    criado_em: { label: "Criado em", disabled: true },
  },
  assets: {
    tipo: { label: "Tipo", disabled: true },
    url: {
      label: "Chave no storage",
      disabled: true,
      fullWidth: true,
      helperText: "Gravada pelo fluxo de upload (asset/<id>/<arquivo>); nunca editável pelo painel",
    },
    hash: { label: "SHA-256", disabled: true },
    tags: { label: "Tags", disabled: true },
    origem: { label: "Origem", disabled: true },
    tema: { label: "Tema", fullWidth: true },
    mime_type: { label: "Tipo MIME", disabled: true },
    nome_original: { label: "Nome original", disabled: true, fullWidth: true },
    byte_size: { label: "Tamanho (bytes)", disabled: true },
    criado_em: { label: "Criado em", disabled: true },
  },
  documentos: {
    pedido_id: { label: "Pedido", required: true },
    nome_original: { label: "Nome original", maxLength: 255, fullWidth: true },
    mime_type: { label: "Tipo MIME", maxLength: 120 },
    tamanho_bytes: { label: "Tamanho (bytes)", disabled: true },
    caminho_armazenamento: {
      label: "Caminho de armazenamento",
      disabled: true,
      fullWidth: true,
      helperText: "Preenchido pelo fluxo de upload",
    },
    tipo_conteudo: { label: "Tipo de conteúdo", required: true },
    texto_extraido: {
      label: "Texto extraído",
      type: "textarea",
      disabled: true,
      fullWidth: true,
      helperText: "Preenchido pelo ingest de documentos",
    },
  },
  treinamentos_cliente: {
    pedido_id: { label: "Pedido", required: true },
    tipo_conteudo: { label: "Tipo de conteúdo", required: true },
    conteudo: {
      label: "Conteúdo",
      type: "textarea",
      required: true,
      fullWidth: true,
      helperText: "Normalizado pelo backend; vai ao MEMORY.md do agente na seção de treinamento",
    },
    nome_original: { label: "Nome original", maxLength: 255, fullWidth: true },
    caminho_armazenamento: {
      label: "Caminho de armazenamento",
      disabled: true,
      fullWidth: true,
      helperText: "Preenchido pelo fluxo de upload .txt",
    },
    status_sync: {
      label: "Status de sincronização",
      disabled: true,
      helperText: "Push ao agente controlado pelo backend; retry na tela Treinamento",
    },
    created_at: { label: "Criado em", disabled: true },
  },
  agentes_provisionados: {
    pedido_id: { label: "Pedido", required: true },
    openclaw_agente_id: {
      label: "ID do agente OpenClaw",
      disabled: true,
      helperText: "Preenchido pelo pipeline de provisionamento",
    },
    nome: { label: "Nome", maxLength: 160, fullWidth: true },
    status: {
      label: "Status",
      disabled: true,
      helperText: "Transições somente pelo pipeline de provisionamento",
    },
    personalidade: {
      label: "Personalidade (contrato)",
      disabled: true,
      helperText: "Contrato JSON gerado pelo pipeline",
    },
    link_acesso: {
      label: "Link de acesso",
      disabled: true,
      helperText: "Preenchido pelo provisionamento",
    },
    script_embed: {
      label: "Script de incorporação",
      type: "textarea",
      disabled: true,
      fullWidth: true,
      helperText: "Preenchido pelo provisionamento",
    },
    tentativas: { label: "Tentativas", disabled: true },
    ultimo_erro: {
      label: "Último erro",
      type: "textarea",
      disabled: true,
      fullWidth: true,
    },
  },
  integracoes_externas: {
    pedido_id: { label: "Pedido (cliente)", required: true },
    nome: { label: "Nome", required: true, maxLength: 120, fullWidth: true },
    url_base: {
      label: "URL base",
      type: "text",
      required: true,
      maxLength: 300,
      fullWidth: true,
      helperText: "Validada no backend (URL absoluta)",
    },
    tipo_autenticacao: { label: "Tipo de autenticação", required: true },
    credenciais_cifradas: {
      label: "Credenciais (cifradas)",
      type: "textarea",
      sensitive: true,
      fullWidth: true,
      helperText:
        "Somente gravação: o valor nunca é retornado em consultas nem exibido no painel",
    },
    headers: { label: "Headers fixos" },
    limite_requisicoes_minuto: {
      label: "Limite de requisições/minuto",
      min: 1,
    },
    somente_leitura: {
      label: "Somente leitura",
      disabled: true,
      helperText: "Fase 1: integrações são read-only por design",
    },
    ativo: { label: "Ativo" },
  },
  alertas_falha: {
    pedido_id: {
      label: "Pedido",
      disabled: true,
      helperText: "Vínculo de rastreamento; pode ser vazio quando a falha antecede o registro",
    },
    agente_id: {
      label: "Agente",
      disabled: true,
      helperText: "Preenchido quando a falha tem agente em contexto",
    },
    origem: { label: "Origem", disabled: true },
    classe: { label: "Classe", disabled: true },
    mensagem: {
      label: "Mensagem",
      type: "textarea",
      disabled: true,
      fullWidth: true,
      helperText: "Resumo do erro truncado pelo backend; não contém dados pessoais do pedido",
    },
    resolvido: { label: "Resolvido", disabled: true },
    criado_em: { label: "Criado em", disabled: true },
  },
  configuracoes_whatsapp: {
    agente_id: { label: "Agente", required: true },
    status_pareamento: {
      label: "Status do pareamento",
      disabled: true,
      helperText: "Gerado pelo fluxo de pareamento QR",
    },
    alcance: { label: "Alcance" },
    numeros_permitidos: {
      label: "Números permitidos",
      helperText: "Lista E.164 obrigatória quando o alcance é whitelist",
    },
    numeros_bloqueados: {
      label: "Números bloqueados",
      helperText: "Lista E.164 obrigatória quando o alcance é lista_negra",
    },
    ultimo_qr_gerado_em: {
      label: "Último QR gerado em",
      disabled: true,
    },
  },
}
