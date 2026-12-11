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
    /**
     * Cupom aplicado ao pedido (tarefa 1269/S1 — C4). NULÁVEL por
     * compatibilidade: pedidos sem cupom permanecem legíveis e o fluxo sem
     * cupom é byte-idêntico. Vínculo com `cupons.id` SEM FK física: o cupom
     * pode ser inativado/removido do admin sem quebrar histórico de venda
     * (as regras vigentes ficam congeladas em `cupons_usos.snapshot_regras`).
     * Write exclusivo do checkout — nunca editável pelo painel.
     */
    cupomId: bigint("cupom_id", { mode: "number", unsigned: true }),
    /**
     * Origem do pagamento deste pedido: `psp` (cobrança no Mercado Pago) ou
     * `cupom` (parcela zerada pelo cupom — pula o PSP, registra venda paga e
     * provisiona direto; decisão do Alexandre, tarefa 1269). NULÁVEL por
     * compatibilidade: pedidos anteriores à coluna ficam com origem
     * desconhecida (nunca um "psp" fantasma em linhas legadas). Write do
     * checkout/backend.
     */
    origemPagamento: varchar("origem_pagamento", { length: 20 }),
    /**
     * Plano de preços por mês após descontos do cupom (contrato C4 —
     * array de `vitrineCupomPlanoPrecosMesSchema` em
     * `@biblioteca-global/shared`): mês 1..N com valor efetivo em centavos.
     * A tarefa de pagamento recorrente consome; enquanto ela não existe, o
     * desconto vale na compra atual e o plano fica apenas registrado.
     * NULÁVEL: pedidos sem cupom nunca ganham plano.
     */
    planoPrecosMeses: json("plano_precos_meses"),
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
// CUPONS DE DESCONTO (tarefa 1269 — "Vitrine IA — Cupons de desconto com
// redistribuição e resgate").
//
// Invariantemente estrutural (decisão do Alexandre):
// - SALDO E CONTADORES SÃO SEMPRE DERIVADOS — proibido coluna mutável de
//   saldo/contador em `cupons`: usos contam de `cupons_usos`, crédito do
//   dono nasce de `cupons_creditos` (ledger imutável; estorno/cancelamento
//   marca `status='cancelado'`, nunca apaga a linha), saldo de resgate é a
//   soma dos créditos ativos liberados menos resgates em curso;
// - `dono_usuario_id` é vínculo LÓGICO com core.usuarios (sem FK
//   cross-database — mesmo padrão de `pedidos.usuario_id`); a identidade do
//   dono é sempre resolvida do token pelas camadas superiores, jamais do
//   payload;
// - limites numéricos (percentuais 0–100, duração 1–12, meses ≥1) são
//   validados nos contratos shared (`vitrine-cupons.ts`) — o banco não usa
//   CHECKs, coerente com o restante deste schema;
// - `snapshot_regras` congela as regras vigentes no momento do uso: editar
//   o cupom depois jamais reescreve o histórico de uma venda.
// ============================================================================

/**
 * Cupom de desconto com redistribuição de receita. `codigo` é UNIQUE e
 * normalizado maiúsculo (trim+uppercase escritos pelo backend antes do
 * persistir — a coluna não tem default, a normalização é regra de serviço).
 * Validade e máximos usos são OPCIONAIS (`null` = sem limite); vale o que
 * acabar primeiro. Contadores de uso NÃO existem aqui (derivação via
 * `cupons_usos`).
 */
export const cupons = mysqlTable(
  "cupons",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    /** Código público de resgate do cupom — UNIQUE, normalizado MAIÚSCULO. */
    codigo: varchar("codigo", { length: 64 }).notNull(),
    /**
     * Dono do cupom (core.usuarios.id) — vínculo LÓGICO sem FK cross-database
     * (mesmo padrão de `pedidos.usuario_id`). Quem recebe a redistribuição.
     */
    donoUsuarioId: bigint("dono_usuario_id", { mode: "number", unsigned: true })
      .notNull(),
    /** % de desconto na implantação (one-time), inteiro 0–100 (contrato). */
    descontoSetupPct: int("desconto_setup_pct").notNull(),
    /** % de desconto na mensalidade, inteiro 0–100 (contrato). */
    descontoMensalidadePct: int("desconto_mensalidade_pct").notNull(),
    /**
     * Duração do desconto mensal em meses (1–12, padrão 1). Só a mensalidade
     * tem duração; implantação é ganho único por venda.
     */
    duracaoMeses: int("duracao_meses").notNull().default(1),
    /** Forma da redistribuição da implantação: % do valor ou valor fixo. */
    redistributionSetupTipo: mysqlEnum("redistribution_setup_tipo", [
      "percentual",
      "fixo",
    ]).notNull(),
    /**
     * Valor da redistribuição da implantação: percentual 0–100 quando
     * `redistribution_setup_tipo='percentual'`; CENTAVOS ≥0 quando 'fixo'
     * (coerência validada no contrato shared, não no banco).
     */
    redistributionSetupValor: int("redistribution_setup_valor").notNull(),
    /** % da mensalidade creditado ao dono por ciclo, inteiro 0–100. */
    redistributionMensalidadePct: int("redistribution_mensalidade_pct").notNull(),
    /**
     * Nº de meses de redistribuição da mensalidade (≥1). Teto NÃO é
     * fixado na decisão do Alexandre — não inventar cap.
     */
    redistributionMeses: int("redistribution_meses").notNull().default(1),
    /** Chave PIX do dono para resgate (validação de formato no contrato). */
    chavePix: varchar("chave_pix", { length: 200 }),
    /** Fim da vigência (datetime do servidor); NULL = sem validade. */
    validade: datetime("validade"),
    /** Máximo de usos; NULL = sem limite. O que acabar primeiro vence. */
    maxUsos: int("max_usos"),
    status: mysqlEnum("status", ["ativo", "inativo"])
      .notNull()
      .default("ativo"),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
    emAtualizacao: timestamp("em_atualizacao")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (tabela) => [
    unique("cupons_codigo_unico").on(tabela.codigo),
    index("cupons_dono_usuario_id_idx").on(tabela.donoUsuarioId),
    index("cupons_status_idx").on(tabela.status),
  ],
)

/**
 * Uso de cupom em pedido (uma linha por pedido — `pedido_id` UNIQUE):
 * registra o desconto efetivamente aplicado e CONGELA as regras vigentes no
 * momento do uso (`snapshot_regras`), tornando a linha imune a edições
 * posteriores do cupom. Contador de usos do cupom = COUNT(*) desta tabela
 * (nenhum contador materializado em `cupons`).
 */
export const cuponsUsos = mysqlTable(
  "cupons_usos",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    cupomId: bigint("cupom_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => cupons.id),
    /** UNIQUE: um cupom por pedido — reutilizar o mesmo pedido é impossível. */
    pedidoId: bigint("pedido_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pedidos.id),
    /** Total descontado no checkout (setup + mensalidades vigentes), centavos. */
    valorDescontadoCentavos: int("valor_descontado_centavos").notNull(),
    /**
     * Regras vigentes no uso (contrato `vitrineCupomSnapshotRegrasSchema`):
     * percentuais, duração, redistribuições e limites congelados.
     */
    snapshotRegras: json("snapshot_regras").notNull(),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
  },
  (tabela) => [
    unique("cupons_usos_pedido_id_unico").on(tabela.pedidoId),
    index("cupons_usos_cupom_id_idx").on(tabela.cupomId),
  ],
)

/**
 * Resgate de saldo pelo dono do cupom — fila administrativa (decisão do
 * Alexandre: pagamento manual é o mecanismo vigente, sem payout automático).
 * Ciclo de vida: `pendente` → `aprovado` → `pago` (comprovante anexado via
 * módulo de assets) ou `recusado` (motivo obrigatório). Todas as transições
 * são write exclusivo do backend (endpoints admin do token; nunca painel).
 *
 * `comprovante_asset_id` é vínculo FRACO com `assets` deste projeto (mesmo
 * padrão de `pagamentos_pedido.asset_comprovante_id` — sem FK física).
 */
export const cuponsResgates = mysqlTable(
  "cupons_resgates",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    cupomId: bigint("cupom_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => cupons.id),
    valorCentavos: int("valor_centavos").notNull(),
    status: mysqlEnum("status", [
      "pendente",
      "aprovado",
      "pago",
      "recusado",
    ])
      .notNull()
      .default("pendente"),
    /** Sub do token de quem aprovou/recusou/pagou (auditoria); NULL pendente. */
    aprovadoPor: bigint("aprovado_por", { mode: "number", unsigned: true }),
    /** Comprovante do PIX manual (tabela `assets` deste projeto). */
    comprovanteAssetId: bigint("comprovante_asset_id", {
      mode: "number",
      unsigned: true,
    }),
    /** Justificativa obrigatória da recusa (contrato). */
    motivoRecusa: varchar("motivo_recusa", { length: 255 }),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
    emAtualizacao: timestamp("em_atualizacao")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (tabela) => [
    index("cupons_resgates_cupom_status_idx").on(tabela.cupomId, tabela.status),
  ],
)

/**
 * Ledger de créditos ao dono (C5/C6) — o saldo é SEMPRE a soma derivada
 * destas linhas, nunca uma coluna mutável. Cada lançamento:
 * - nasce `ativo` com `liberado_em = venda + vesting` (vesting configurável
 *   por env; decisão: 30 dias default);
 * - estorno/cancelamento da venda ANTES da liberação marca `cancelado` com
 *   `motivo_cancelamento` (a linha permanece — trilha auditável);
 * - `origem` distingue a venda inicial (`venda`: implantação e/ou 1ª
 *   mensalidade) dos ciclos futuros gerados pela recorrência (`renovacao`,
 *   conforme `redistribution_meses`).
 */
export const cuponsCreditos = mysqlTable(
  "cupons_creditos",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    cupomId: bigint("cupom_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => cupons.id),
    pedidoId: bigint("pedido_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => pedidos.id),
    /** Tipo do crédito: implantação (one-time) ou mensalidade (por ciclo). */
    tipo: mysqlEnum("tipo", ["setup", "mensalidade"]).notNull(),
    /** Número do ciclo (1 = 1ª mensalidade); NULL em setup. */
    mesReferencia: int("mes_referencia"),
    valorCentavos: int("valor_centavos").notNull(),
    /** Data de liberação (venda + vesting); antes disso o crédito vinga. */
    liberadoEm: datetime("liberado_em").notNull(),
    status: mysqlEnum("status", ["ativo", "cancelado"])
      .notNull()
      .default("ativo"),
    /** Motivo do estorno/cancelamento (trilha; NULL enquanto ativo). */
    motivoCancelamento: varchar("motivo_cancelamento", { length: 255 }),
    origem: mysqlEnum("origem", ["venda", "renovacao"]).notNull(),
    criadoEm: timestamp("criado_em").notNull().defaultNow(),
  },
  (tabela) => [
    index("cupons_creditos_cupom_status_idx").on(tabela.cupomId, tabela.status),
    index("cupons_creditos_pedido_id_idx").on(tabela.pedidoId),
    index("cupons_creditos_cupom_tipo_idx").on(tabela.cupomId, tabela.tipo),
  ],
)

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
    cupom_id: {
      label: "Cupom aplicado",
      disabled: true,
      helperText:
        "Vínculo gravado pelo checkout quando o cliente informa cupom válido; nunca editável pelo painel",
    },
    origem_pagamento: {
      label: "Origem do pagamento",
      disabled: true,
      helperText:
        "psp (cobrança no provedor) ou cupom (parcela zerada — pula o PSP e provisiona direto); vazio em pedidos legados",
    },
    plano_precos_meses: {
      label: "Plano de preços por mês",
      disabled: true,
      fullWidth: true,
      helperText:
        "Valores efetivos mês a mês após descontos do cupom (contrato da recorrência); registrado pelo checkout, consumo pela tarefa de pagamento recorrente",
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
  cupons: {
    codigo: {
      label: "Código",
      required: true,
      maxLength: 64,
      helperText: "Único; normalizado para maiúsculas pelo backend",
    },
    dono_usuario_id: {
      label: "Usuário dono",
      required: true,
      helperText:
        "core.usuarios.id de quem indica clientes e recebe a redistribuição (identidade nunca aceita do payload nas rotas do dono)",
    },
    desconto_setup_pct: { label: "Desconto implantação (%)", required: true, min: 0, max: 100 },
    desconto_mensalidade_pct: {
      label: "Desconto mensalidade (%)",
      required: true,
      min: 0,
      max: 100,
    },
    duracao_meses: {
      label: "Duração do desconto mensal (meses)",
      min: 1,
      max: 12,
      helperText: "1–12 (padrão 1); implantação é sempre ganho único",
    },
    redistribution_setup_tipo: {
      label: "Redistribuição implantação (forma)",
      required: true,
      helperText: "percentual (0–100) ou fixo (centavos)",
    },
    redistribution_setup_valor: {
      label: "Redistribuição implantação (valor)",
      required: true,
      helperText: "% quando percentual; centavos quando fixo",
    },
    redistribution_mensalidade_pct: {
      label: "Redistribuição mensalidade (%)",
      required: true,
      min: 0,
      max: 100,
    },
    redistribution_meses: {
      label: "Meses de redistribuição",
      min: 1,
      helperText: "Quantos ciclos de mensalidade geram crédito ao dono (≥1; sem teto fixado)",
    },
    chave_pix: {
      label: "Chave PIX do dono",
      maxLength: 200,
      fullWidth: true,
      helperText: "Formato validado (e-mail/CPF/CNPJ/telefone/EVP); usada no resgate manual",
    },
    validade: {
      label: "Validade",
      type: "date",
      helperText: "Fim da vigência (vazio = sem prazo); usos após expiram em 'expirado'",
    },
    max_usos: {
      label: "Máximo de usos",
      min: 1,
      helperText: "Vazio = sem limite; vale o que acabar primeiro (validade ou usos)",
    },
    status: { label: "Status" },
    criado_em: { label: "Criado em", disabled: true },
    em_atualizacao: { label: "Atualizado em", disabled: true },
  },
  cupons_usos: {
    cupom_id: { label: "Cupom", disabled: true },
    pedido_id: {
      label: "Pedido",
      disabled: true,
      helperText: "Um uso por pedido (único); gravado pelo checkout",
    },
    valor_descontado_centavos: {
      label: "Descontado (centavos)",
      disabled: true,
    },
    snapshot_regras: {
      label: "Regras no uso (snapshot)",
      type: "textarea",
      disabled: true,
      fullWidth: true,
      helperText: "Regras vigentes congeladas no momento do uso; imune a edições do cupom",
    },
    criado_em: { label: "Criado em", disabled: true },
  },
  cupons_resgates: {
    cupom_id: { label: "Cupom", disabled: true },
    valor_centavos: { label: "Valor (centavos)", disabled: true },
    status: {
      label: "Status",
      disabled: true,
      helperText: "pendente → aprovado → pago (com comprovante) ou recusado; transições só no backend",
    },
    aprovado_por: {
      label: "Aprovado por",
      disabled: true,
      helperText: "Sub do token do admin (auditoria)",
    },
    comprovante_asset_id: {
      label: "Comprovante (asset)",
      disabled: true,
      helperText: "Anexo do PIX manual (tabela `assets` deste projeto)",
    },
    motivo_recusa: { label: "Motivo da recusa", disabled: true, fullWidth: true },
    criado_em: { label: "Solicitado em", disabled: true },
    em_atualizacao: { label: "Atualizado em", disabled: true },
  },
  cupons_creditos: {
    cupom_id: { label: "Cupom", disabled: true },
    pedido_id: { label: "Pedido (venda geradora)", disabled: true },
    tipo: { label: "Tipo", disabled: true, helperText: "setup (único por venda) ou mensalidade (por ciclo)" },
    mes_referencia: { label: "Mês de referência", disabled: true },
    valor_centavos: { label: "Valor (centavos)", disabled: true },
    liberado_em: {
      label: "Liberação",
      disabled: true,
      helperText: "Venda + vesting (env); antes disso o crédito não compõe saldo disponível",
    },
    status: {
      label: "Status",
      disabled: true,
      helperText: "cancelado por estorno/cancelamento da venda antes da liberação (linha preservada)",
    },
    motivo_cancelamento: { label: "Motivo do cancelamento", disabled: true, fullWidth: true },
    origem: { label: "Origem", disabled: true, helperText: "venda (checkout) ou renovacao (recorrência futura)" },
    criado_em: { label: "Lançado em", disabled: true },
  },
}
