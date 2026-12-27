/**
 * Ambiente tipado da API (PoC §6.1 — config/).
 * Lê do ConfigModule (@nestjs/config), que carrega o .env da raiz.
 */
import { Inject, Injectable } from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import { TENANT_SLUG_REGEX } from "@biblioteca-global/shared"

@Injectable()
export class EnvService {
  // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (tsx/esbuild).
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  get mysqlHost(): string {
    return this.required("MYSQL_HOST")
  }

  get mysqlPort(): number {
    return Number(this.required("MYSQL_PORT"))
  }

  get mysqlUser(): string {
    return this.required("MYSQL_USER")
  }

  get mysqlPassword(): string {
    return this.required("MYSQL_PASSWORD")
  }

  /** Usuário root — somente para DDL do provisionamento de projetos. */
  get mysqlRootPassword(): string {
    return this.required("MYSQL_ROOT_PASSWORD")
  }

  get mysqlDatabase(): string {
    return this.required("MYSQL_DATABASE")
  }

  get jwtSecret(): string {
    return this.required("JWT_SECRET")
  }

  /** TTL do access token (padrão seguro: 2 horas). */
  get jwtAccessExpiration(): string {
    return (
      this.config.get<string>("JWT_ACCESS_EXPIRATION") ??
      this.config.get<string>("JWT_ACCESS_TTL") ??
      "2h"
    )
  }

  /** TTL do refresh token (global, revogável; padrão: 7 dias). */
  get refreshTokenTtlDays(): number {
    const expiration =
      this.config.get<string>("JWT_REFRESH_EXPIRATION") ??
      (this.config.get<string>("REFRESH_TOKEN_TTL_DAYS")
        ? `${this.config.get<string>("REFRESH_TOKEN_TTL_DAYS")}d`
        : "7d")
    const match = /^(\d+(?:\.\d+)?)d$/.exec(expiration.trim())
    return match ? Number(match[1]) : 7
  }

  get apiPort(): number {
    return Number(this.config.get<string>("API_PORT") ?? "3001")
  }

  /**
   * Modo produção por padrão de segurança: `true` quando NODE_ENV=production.
   * O ConfigService do @nestjs/config já incorpora o process.env, então a
   * leitura via config cobre tanto o .env quanto o ambiente do processo
   * (containers blue-green definem NODE_ENV no processo, não no .env).
   */
  get isProduction(): boolean {
    return this.config.get<string>("NODE_ENV") === "production"
  }

  /**
   * APENAS DEBUG: envia mensagem e stack de exceções inesperadas ao cliente.
   * Em produção (NODE_ENV=production) NUNCA expõe detalhes reais, mesmo com
   * API_EXPOSE_REAL_ERRORS=true — o comportamento seguro é o padrão.
   */
  get exposeRealErrors(): boolean {
    if (this.isProduction) return false
    return this.config.get<string>("API_EXPOSE_REAL_ERRORS") === "true"
  }

  // ── Auth por código (passwordless) ───────────────────────────────────

  /** Segredo HMAC-SHA256 dos códigos de verificação (D5). */
  get authCodeSecret(): string {
    return this.required("AUTH_CODE_SECRET")
  }

  /** TTL do código em ms (padrão 10 min). */
  get authCodeTtlMs(): number {
    return Number(this.config.get<string>("AUTH_CODE_TTL_MS") ?? "600000")
  }

  /** Máximo de tentativas de verificação por código (estouro invalida). */
  get authMaxAttempts(): number {
    return Number(this.config.get<string>("AUTH_MAX_ATTEMPTS") ?? "5")
  }

  /** Códigos permitidos por janela (rate-limit no request-code). */
  get authRateLimitMax(): number {
    return Number(this.config.get<string>("AUTH_RATE_LIMIT_MAX") ?? "3")
  }

  /** Janela do rate-limit em ms (padrão 15 min). */
  get authRateLimitWindowMs(): number {
    return Number(
      this.config.get<string>("AUTH_RATE_LIMIT_WINDOW_MS") ?? "900000",
    )
  }

  /**
   * Rate-limit BASE da infra (macro #11, subtarefa 3 — REQ-NF-005): guard
   * aplicado aos prefixes de fila/storage/cofre; estouro responde 429 com
   * Retry-After em segundos. Default ligado.
   */
  get rateLimitEnabled(): boolean {
    const valor = this.config.get<string>("RATE_LIMIT_ENABLED");
    if (valor == null || String(valor).trim() === "") return true
    return String(valor).trim().toLowerCase() !== "false"
  }

  /** Requisições permitidas por chave (IP ou usuário) na janela BASE. */
  get rateLimitMax(): number {
    return Number(this.config.get<string>("RATE_LIMIT_MAX") ?? "100")
  }

  /** Janela do rate-limit BASE, em ms (padrão 60s). */
  get rateLimitWindowMs(): number {
    return Number(this.config.get<string>("RATE_LIMIT_WINDOW_MS") ?? "60000")
  }

  /**
   * Prefixos de rota (relativos ao global prefix /api) sujeitos ao limite
   * base da infra. Default: fila, storage, cofre — os endpoints da
   * "Fundação" já nascem limitados.
   */
  get rateLimitInfraPaths(): string[] {
    const bruto =
      this.config.get<string>("RATE_LIMIT_INFRA_PATHS") ?? "fila,storage,cofre"
    return String(bruto)
      .split(",")
      .map((s) => s.trim().replace(/^\/+/, "").replace(/\/+$/, ""))
      .filter((s) => s.length > 0)
  }

  /**
   * Chave do cofre de segredos server-side (macro #11, subtarefa 4 —
   * REQ-NF-005): 32 bytes em hex (64 chars), NUNCA no repositório. Lida por
   * chamada pelo `CofreCrypto` (rotação via env + restart tem efeito
   * imediato). O valor desta env jamais aparece em log/resposta — a redação
   * global a registra como segredo.
   */
  get cofreEncryptionKey(): string {
    return this.required("COFRE_ENCRYPTION_KEY")
  }

  /**
   * Chave anterior, opcional, válida apenas durante a janela de rotação de
   * `COFRE_ENCRYPTION_KEY`: cifras antigas continuam legíveis e são
   * re-cifradas com a chave nova sob demanda (coluna `versao` incrementa).
   */
  get cofreEncryptionKeyAnterior(): string {
    return this.config.get<string>("COFRE_ENCRYPTION_KEY_ANTERIOR") ?? ""
  }

  /** TTL do token efêmero emitido no verify-code (1ª vez, sem senha). */
  get authVerifyTokenTtl(): string {
    return this.config.get<string>("AUTH_VERIFY_TOKEN_TTL") ?? "5m"
  }

  /**
   * APENAS DEBUG (default off): loga o código quando o SMTP não está
   * configurado — usado na validação manual (Etapa 11 do passo a passo).
   * NUNCA ligar em produção.
   */
  get authCodeDebugLog(): boolean {
    return this.config.get<string>("AUTH_CODE_DEBUG_LOG") === "true"
  }

  // ── E-mail (SMTP) ────────────────────────────────────────────────────

  get smtpHost(): string {
    return this.config.get<string>("SMTP_HOST") ?? ""
  }

  get smtpPort(): number {
    return Number(this.config.get<string>("SMTP_PORT") ?? "587")
  }

  get smtpUser(): string {
    return this.config.get<string>("SMTP_USER") ?? ""
  }

  get smtpPassword(): string {
    return this.config.get<string>("SMTP_PASSWORD") ?? ""
  }

  get smtpFrom(): string {
    return (
      this.config.get<string>("SMTP_FROM") ??
      "noreply@globaltecnologia.com.br"
    )
  }

  // ── Provisionamento (token de serviço) ───────────────────────────────

  /** Token de serviço do GerenteAgentes (nunca logar). */
  get provisionToken(): string {
    return this.required("PROVISION_TOKEN")
  }

  get tenantIngestToken(): string { return this.required("TENANT_INGEST_TOKEN") }

  /**
   * Token de serviço do ingest de tarefas pelo Motor (task-p2-1267).
   * Diferente dos demais tokens: NÃO usa `required()` — o getter devolve
   * `null` quando ausente para que o MotorTaskIngestGuard responda 503
   * (sem chave configurada a rota fica indisponível, nunca aberta).
   */
  get motorTaskIngestToken(): string | null {
    return this.config.get<string>("MOTOR_TASK_INGEST_TOKEN") ?? null
  }

  /** Token de serviço da API interna de forjamento de personas. */
  get forjadorToken(): string {
    return this.required("FORJADOR_TOKEN")
  }

  /** Upstream do BFF do Console (com fallback para a ponte legada da Isa). */
  get forjadorBffUpstream(): string {
    return this.config.get<string>("FORJADOR_BFF_UPSTREAM")
      || this.config.get<string>("ISA_BFF_UPSTREAM")
      || ""
  }

  /** Token do BFF do Console (com fallback para a ponte legada da Isa). */
  get forjadorBffToken(): string {
    return this.config.get<string>("FORJADOR_BFF_TOKEN")
      || this.config.get<string>("ISA_BFF_TOKEN")
      || ""
  }

  get forjadorAgentId(): string {
    return this.config.get<string>("FORJADOR_AGENT_ID") || "definicao-personalidade-agentes"
  }

  /** Limite de espera do forjamento; nunca permite exceder 30 minutos. */
  get forjadorTimeoutMs(): number {
    const value = Number(this.config.get<string>("FORJADOR_TIMEOUT_MS") ?? "1740000")
    if (!Number.isInteger(value) || value < 1000 || value > 1_800_000) {
      throw new Error("FORJADOR_TIMEOUT_MS deve ser um inteiro entre 1000 e 1800000 ms")
    }
    return value
  }

  get vendasAceiteManual(): boolean {
    return this.config.get<string>("VENDAS_ACEITE_MANUAL") !== "false"
  }

  /** Token exclusivo para ingestão de eventos do motor de tarefas. */
  get libraryRealtimeEventsToken(): string {
    return this.config.get<string>("LIBRARY_REALTIME_EVENTS_TOKEN") ?? ""
  }

  // ── Billing / Mercado Pago ──────────────────────────────────────────

  get pspProvider(): string {
    return this.required("PSP_PROVIDER")
  }

  get pspAccessToken(): string {
    return this.required("PSP_ACCESS_TOKEN")
  }

  get pspWebhookSecret(): string {
    return this.required("PSP_WEBHOOK_SECRET")
  }

  get pspApiUrl(): string {
    return this.config.get<string>("PSP_API_URL") ?? "https://api.mercadopago.com"
  }

  get pspTimeoutMs(): number {
    const value = Number(this.config.get<string>("PSP_TIMEOUT_MS") ?? "10000")
    if (!Number.isInteger(value) || value < 100 || value > 120000) {
      throw new Error("PSP_TIMEOUT_MS deve ser um inteiro entre 100 e 120000 ms")
    }
    return value
  }

  get vendasDocumentosDir(): string {
    return this.config.get<string>("VENDAS_DOCUMENTOS_DIR") ?? "/data/vendas-documentos"
  }

  get vendasDocumentosMaxBytes(): number {
    const value = Number(this.config.get<string>("VENDAS_DOCUMENTOS_MAX_BYTES") ?? "10485760")
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error("VENDAS_DOCUMENTOS_MAX_BYTES deve ser um inteiro positivo")
    }
    return value
  }

  /** Diretório de armazenamento dos anexos de tarefas (gestao-de-tarefas-global). */
  get anexosDir(): string {
    return this.config.get<string>("ANEXOS_DIR") ?? "/data/gestao-tarefas-anexos"
  }

  /** Limite máximo de bytes por anexo (default ~10MB). */
  get anexosMaxBytes(): number {
    const value = Number(this.config.get<string>("ANEXOS_MAX_BYTES") ?? "10485760")
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error("ANEXOS_MAX_BYTES deve ser um inteiro positivo")
    }
    return value
  }

  /**
   * Diretório de armazenamento dos documentos da vitrine pública
   * (vitrine-ia — macro #10, posição 3/11). Chave lógica por pedido; o
   * caminho físico nunca aparece em resposta.
   */
  get vitrineDocumentosDir(): string {
    return this.config.get<string>("VITRINE_DOCUMENTOS_DIR") ?? "/data/vitrine-documentos"
  }

  /** Limite máximo de bytes por arquivo enviado no formulário público. */
  get vitrineUploadMaxBytes(): number {
    const value = Number(this.config.get<string>("VITRINE_UPLOAD_MAX_BYTES") ?? "10485760")
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error("VITRINE_UPLOAD_MAX_BYTES deve ser um inteiro positivo")
    }
    return value
  }

  /** URL base do front da vitrine (back_urls do checkout MP). */
  get vitrineWebBaseUrl(): string {
    return this.config.get<string>("VITRINE_WEB_BASE_URL") ?? "http://localhost:5174"
  }

  /**
   * `notification_url` enviada na preferência de checkout da vitrine (tarefa
   * 1242): sem ela o Mercado Pago nunca entrega a aprovação sozinho — o
   * webhook precisa ser reentregue manualmente (E2E 2026-12-08, pedido 208).
   * DEFAULT VAZIO = não envia (comportamento antigo em ambientes sem
   * hostname público). Quando definida, deve ser URL absoluta https://
   * apontando para a rota de webhook já existente
   * (`/api/vitrine/pagamentos/webhook` — VitrinePublicaController
   * @Post("pagamentos/webhook") sob o prefixo global /api); valor inválido
   * falha nomeando a variável, ANTES de tocar o gateway (precedente:
   * `validarBaseUrlCheckoutVitrine` / `vitrineWebBaseUrl`).
   */
  get vitrinePspNotificationUrl(): string {
    const valor = (this.config.get<string>("VITRINE_PSP_NOTIFICATION_URL") ?? "").trim()
    if (valor === "") return ""
    let url: URL
    try {
      url = new URL(valor)
    } catch {
      throw new Error(
        `VITRINE_PSP_NOTIFICATION_URL inválida ("${valor}") — quando definida, deve ser uma URL absoluta https:// apontando para a rota de webhook da vitrine (ex.: https://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook); deixe vazia para não enviar notification_url.`,
      )
    }
    if (url.protocol !== "https:") {
      throw new Error(
        `VITRINE_PSP_NOTIFICATION_URL deve usar https:// (hoje: "${valor}") — o webhook de pagamento da vitrine exige URL pública absoluta (ex.: https://biblioteca-api.webconnect.com.br/api/vitrine/pagamentos/webhook); deixe vazia para não enviar notification_url.`,
      )
    }
    return valor
  }

  /**
   * Gate dos e-mails de pedido da Vitrine IA (tarefa 1158): confirmação
   * pós-criação + notificação por mudança de status real. DEFAULT OFF —
   * com o env ausente/false o serviço não instancia transporte nem faz
   * nenhuma chamada de rede (disparo = no-op). Para ativar: `true` +
   * `SMTP_HOST`/`SMTP_USER`/`SMTP_PASSWORD` configurados (mesmos envs do
   * SMTP global — o envio reusa a conta `isa@globaltecnologia.net`).
   * Aceita `1`/`true` (case-insensitive); qualquer outro valor = off.
   */
  get vitrineEmailPedidosEnabled(): boolean {
    const bruto = this.config.get<string>("VITRINE_EMAIL_PEDIDOS_ENABLED")
    if (bruto == null) return false
    const normalizado = bruto.trim().toLowerCase()
    return normalizado === "true" || normalizado === "1"
  }

  /**
   * Id do agente de vendas publicado para o widget ISA da vitrine (fase 2 —
   * macro #10, posição 11/11 — subtarefa 2; REQ-F-012/REQ-F-014). Gate de
   * fase (RF-22: sem default literal de agente no código — o valor vem só do
   * ambiente; vazio ⇒ `GET /vitrine/conteudo` expõe "" e a vitrine não monta
   * o iframe). Trim defensivo — espaços não são id de agente.
   */
  get vitrineIsaVendasAgentId(): string {
    return (this.config.get<string>("VITRINE_ISA_VENDAS_AGENT_ID") ?? "").trim()
  }

  // ── Vitrine IA — gerador de personalidades (macro #10, posição 5/11) ──
  //
  // RF-22 (sem hardcode): NÃO existe default literal de agente/upstream no
  // TypeScript — os valores vêm exclusivamente do ambiente. Defaults, quando
  // há, vivem apenas em `infra/docker/compose.biblioteca.yaml` e
  // `.env.example`. Trocar o agente provedor é editar configuração.

  /** Agente provedor que gera as personalidades (obrigatório ao usar o cliente). */
  get vitrinePersonalidadeAgentId(): string {
    return this.required("VITRINE_PERSONALIDADE_AGENT_ID")
  }

  /** Base HTTP do BFF do agente provedor (obrigatório ao usar o transporte). */
  get vitrinePersonalidadeBffUpstream(): string {
    return this.required("VITRINE_PERSONALIDADE_BFF_UPSTREAM")
  }

  /** Token de serviço do BFF (opcional; sem default e nunca commitado). */
  get vitrinePersonalidadeBffToken(): string {
    return this.config.get<string>("VITRINE_PERSONALIDADE_BFF_TOKEN") ?? ""
  }

  /** Timeout da chamada ao gerador, em ms — inteiro 1000..1800000 vindo de config. */
  get vitrinePersonalidadeTimeoutMs(): number {
    const value = Number(this.required("VITRINE_PERSONALIDADE_TIMEOUT_MS"))
    if (!Number.isInteger(value) || value < 1000 || value > 1_800_000) {
      throw new Error("VITRINE_PERSONALIDADE_TIMEOUT_MS deve ser um inteiro entre 1000 e 1800000 ms")
    }
    return value
  }

  /**
   * Slug do tenant (vitrine-ia) usado pelo `PersonalidadeForjadorAdapter` para
   * vincular a persona forjada — convenção de `assinaturas.tenant_slug`
   * (mesmo regex `TENANT_SLUG_REGEX` do contrato shared). Default
   * `vitrine-ia-loja-de-atendentes-virtuais`, idêntico ao declarado em
   * `.env.example` e `infra/docker/compose.biblioteca.yaml`; valor inválido
   * (fora do regex) falha nomeando a variável.
   */
  get vitrinePersonalidadeTenantSlug(): string {
    const valor = this.config.get<string>("VITRINE_PERSONALIDADE_TENANT_SLUG")
    const slug = (valor && valor.trim()) || "vitrine-ia-loja-de-atendentes-virtuais"
    if (!TENANT_SLUG_REGEX.test(slug)) {
      throw new Error(
        `VITRINE_PERSONALIDADE_TENANT_SLUG inválido: "${slug}" — deve casar com TENANT_SLUG_REGEX (minúsculas, dígitos e hífen, 1-64 chars)`,
      )
    }
    return slug
  }

  // ── Vitrine IA — ingest de conhecimento pós-pagamento (macro #10, 6/11) ──
  //
  // RF-22 (sem hardcode): getters SEM default literal no TypeScript —
  // `required()` nomeia a variável; os defaults (200000 / 30000) vivem
  // apenas em `infra/docker/compose.biblioteca.yaml` e `.env.example`.

  /** Máximo de caracteres de `documentos.textoExtraido` após normalização. */
  get vitrineIngestMaxCaracteres(): number {
    const value = Number(this.required("VITRINE_INGEST_MAX_CARACTERES"))
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error("VITRINE_INGEST_MAX_CARACTERES deve ser um inteiro positivo")
    }
    return value
  }

  /** Timeout por arquivo da extração, em ms — 1..600000 vindo de config. */
  get vitrineIngestTimeoutMs(): number {
    const value = Number(this.required("VITRINE_INGEST_TIMEOUT_MS"))
    if (!Number.isInteger(value) || value < 1 || value > 600_000) {
      throw new Error("VITRINE_INGEST_TIMEOUT_MS deve ser um inteiro entre 1 e 600000 ms")
    }
    return value
  }

  // ── Vitrine IA — provisionamento OpenClaw (macro #10, posição 7/11) ──
  //
  // RF-22 (sem hardcode): getters SEM default literal no TypeScript —
  // `required()` nomeia a variável; os defaults vivem apenas em
  // `infra/docker/compose.biblioteca.yaml` e `.env.example`.

  /** URL base do OpenClaw Console (obrigatória para a bridge de provisionamento). */
  get openclawConsoleUrl(): string {
    return this.required("OPENCLAW_CONSOLE_URL")
  }

  /** Token de serviço do Console (opcional; sem default e nunca commitado). */
  get openclawConsoleToken(): string {
    return this.config.get<string>("OPENCLAW_CONSOLE_TOKEN") ?? ""
  }

  /** Raiz dos workspaces dos agentes provisionados (obrigatória; final = raiz/subcaminho). */
  get vitrineAgenteWorkspaceRoot(): string {
    return this.required("VITRINE_AGENTE_WORKSPACE_ROOT")
  }

  /** Modelo padrão dos agentes provisionados (opcional; ausente → campo ausente no body). */
  get vitrineAgenteModel(): string {
    return this.config.get<string>("VITRINE_AGENTE_MODEL") ?? ""
  }

  // ── Vitrine IA — canal WhatsApp (macro #10, posição 8/11) ──
  //
  // RF-22 (sem hardcode): getters SEM default literal no TypeScript —
  // `required()` nomeia a variável; o default do token (vazio) vive apenas
  // em `infra/docker/compose.biblioteca.yaml` e `.env.example`. Lidos POR
  // CHAMADA pela bridge (trocar o gateway é mexer só em configuração).

  /** Base HTTP do BFF/gateway de WhatsApp usado pela vitrine (obrigatório ao parear). */
  get vitrineWhatsappBffUpstream(): string {
    return this.required("VITRINE_WHATSAPP_BFF_UPSTREAM")
  }

  /** Token de serviço do gateway (opcional; sem default e nunca commitado). */
  get vitrineWhatsappBffToken(): string {
    return this.config.get<string>("VITRINE_WHATSAPP_BFF_TOKEN") ?? ""
  }

  // ── Vitrine IA — integrações externas (macro #10, posição 9/11) ──
  //
  // RF-22 (sem hardcode): chave da cifra AES-256-GCM das credenciais
  // (64 hex ou base64 de 32 bytes). Getter REQUIRED: sem default no
  // TypeScript — o placeholder/documentação vivem apenas em
  // `infra/docker/compose.biblioteca.yaml` e `.env.example`. Lida por
  // chamada pelo `CredenciaisCipherService`: falta da chave nomeia a
  // variável; rotação não exige mudança de código.

  /** Chave de cifra das credenciais de `integracoes_externas` (obrigatória ao gravar). */
  get vitrineIntegracoesEncryptionKey(): string {
    return this.required("VITRINE_INTEGRACOES_ENCRYPTION_KEY")
  }

  // ── Vitrine IA — worker de provisionamento (macro #10, posição 7/11) ──
  //
  // Diferente dos demais getters RF-22, estes têm default literal no TS
  // porque o worker lê `intervaloMs` NO BOOT (onModuleInit → setInterval):
  // um `required()` aqui derrubaria a compilação do AppModule em qualquer
  // .env sem as variáveis novas. Precedente: `vitrineWebBaseUrl` /
  // `vitrineUploadMaxBytes`. Os defaults vivem também em compose + .env.example.

  /** Intervalo do ciclo de reconciliação do worker (ms). */
  get vitrineProvisionamentoIntervaloMs(): number {
    const value = Number(this.config.get<string>("VITRINE_PROVISIONAMENTO_INTERVALO_MS") ?? "60000")
    if (!Number.isInteger(value) || value < 1000) {
      throw new Error("VITRINE_PROVISIONAMENTO_INTERVALO_MS deve ser um inteiro ≥ 1000 ms")
    }
    return value
  }

  /** Máximo de tentativas de provisionamento por pedido antes da falha limpa + alerta. */
  get vitrineProvisionamentoMaxTentativas(): number {
    const value = Number(this.config.get<string>("VITRINE_PROVISIONAMENTO_MAX_TENTATIVAS") ?? "5")
    if (!Number.isInteger(value) || value < 1) {
      throw new Error("VITRINE_PROVISIONAMENTO_MAX_TENTATIVAS deve ser um inteiro ≥ 1")
    }
    return value
  }

  /**
   * Intervalo do reconciliador de assinaturas da vitrine (ms — tarefa 1268/S5,
   * R4): resgata webhooks de renovação perdidos reconfirmando pagamentos no
   * PSP (idempotente por payment_id). Default 5 minutos, a paridade do
   * `intervalMs` do BillingReconciler do módulo billing.
   */
  get vitrineAssinaturasReconcileIntervaloMs(): number {
    const value = Number(
      this.config.get<string>("VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS") ?? "300000",
    )
    if (!Number.isInteger(value) || value < 1000) {
      throw new Error("VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS deve ser um inteiro ≥ 1000 ms")
    }
    return value
  }

  /**
   * Dias de graça da inadimplência (tarefa 1268/S6 — R5): `proxima_cobranca`
   * vencida há MAIS de N dias sem lançamento aprovado → status_assinatura
   * 'inadimplente' + suspensão do atendente no console. Default 7; 0 é
   * legítimo (suspende no dia seguinte ao vencimento). Paridade com os
   * getters de intervalo da casa: variável AUSENTE cai no default; string
   * VAZIA (`VAR=` no .env) é erro de configuração, nunca default.
   */
  get vitrineAssinaturaDiasGraca(): number {
    const bruto = this.config.get<string>("VITRINE_ASSINATURA_DIAS_GRACA")
    if (bruto === undefined || bruto === null) return 7
    const texto = bruto.trim()
    if (texto === "") {
      throw new Error(
        "VITRINE_ASSINATURA_DIAS_GRACA definido vazio — informe um inteiro entre 0 e 3650 dias (vazio não é default)",
      )
    }
    const value = Number(texto)
    if (!Number.isInteger(value) || value < 0 || value > 3650) {
      throw new Error("VITRINE_ASSINATURA_DIAS_GRACA deve ser um inteiro entre 0 e 3650 dias")
    }
    return value
  }

  /**
   * Vesting do crédito de cupom em dias (tarefa 1269/S3 — C5): lançamento em
   * `cupons_creditos` libera com `liberado_em = data da venda + N`. Default 30;
   * exige inteiro POSITIVO (1..3650) — diferente da carência de inadimplência,
   * que aceita 0 legítimo. Valor vazio/inválido = erro NOMEANDO a env (nunca
   * default silencioso), padrão VITRINE_UPLOAD_MAX_BYTES. Lido por chamada pelo
   * VitrineCuponsCreditoService (RF-22: defaults vivem no compose/.env.example,
   * não no TypeScript).
   */
  get vitrineCupomVestingDias(): number {
    const bruto = this.config.get<string>("VITRINE_CUPOM_VESTING_DIAS")
    if (bruto !== undefined && bruto.trim() === "") {
      throw new Error(
        "VITRINE_CUPOM_VESTING_DIAS definido vazio — informe um inteiro entre 1 e 3650 dias (vazio não é default)",
      )
    }
    const dias = Number(bruto ?? "30")
    if (!Number.isInteger(dias) || dias <= 0 || dias > 3650) {
      throw new Error(
        "VITRINE_CUPOM_VESTING_DIAS deve ser um inteiro entre 1 e 3650 dias",
      )
    }
    return dias
  }

  // ── Marketing Global — agendador de publicação (macro #11, posição 7/14) ──
  // Default literal aqui pela MESMA razão de `vitrineProvisionamentoIntervaloMs`:
  // o `AgendadorPublicacaoService` lê o intervalo NO BOOT (onModuleInit →
  // setInterval). O default vive também no `.env.example`.

  /** Intervalo do tick do agendador de publicação do Marketing Global (ms). */
  get agendaPublicacaoIntervaloMs(): number {
    const value = Number(this.config.get<string>("AGENDA_PUBLICACAO_INTERVALO_MS") ?? "60000")
    if (!Number.isInteger(value) || value < 1000) {
      throw new Error("AGENDA_PUBLICACAO_INTERVALO_MS deve ser um inteiro ≥ 1000 ms")
    }
    return value
  }

  // ── Marketing Global — worker de expiração de credenciais (macro #11, pos. 8) ─
  // Default literal aqui pela MESMA razão de `agendaPublicacaoIntervaloMs`: o
  // `ExpiraCredenciaisWorkerService` lê o intervalo no boot (onModuleInit →
  // setInterval). O default vive também no `.env.example`.

  /** Intervalo do tick do worker de expiração de credenciais (ms). */
  get contasExpiracaoIntervaloMs(): number {
    const value = Number(
      this.config.get<string>("CONTAS_EXPIRACAO_WORKER_INTERVALO_MS") ?? "300000",
    )
    if (!Number.isInteger(value) || value < 1000) {
      throw new Error("CONTAS_EXPIRACAO_WORKER_INTERVALO_MS deve ser um inteiro ≥ 1000 ms")
    }
    return value
  }

  // ── Marketing Global — ingestão de métricas YT Analytics (macro #11, t13 st5) ─
  // Default literal pela MESMA razão dos anteriores: o worker lê o intervalo
  // no boot (onModuleInit → setInterval). Cadência canônica do escopo: 6h.

  /** Intervalo do tick da ingestão de métricas do YouTube Analytics (ms). */
  get youtubeAnalyticsIntervaloMs(): number {
    const value = Number(
      this.config.get<string>("YOUTUBE_ANALYTICS_INTERVALO_MS") ?? "21600000",
    )
    if (!Number.isInteger(value) || value < 1000) {
      throw new Error("YOUTUBE_ANALYTICS_INTERVALO_MS deve ser um inteiro ≥ 1000 ms")
    }
    return value
  }

  // ── Marketing Global — OAuth YouTube (macro #11, posição 13/14) ────────
  // RF-22 (sem hardcode): getters `required()` lidos POR CHAMADA pelo módulo
  // `youtube` — a falta nomeia a variável e derruba só o fluxo OAuth, nunca
  // o boot. SOMENTE SERVIDOR: o client secret jamais entra no bundle web
  // (o web não lê env de Google; o único contato com googleapis.com é a
  // API). Os tokens resultantes vão cifrados para o cofre (`conta/<id>/oauth`).
  //
  // Migração herança 14/12 (3b): o client_secret passou a ter o COFRE como
  // fonte canônica (`youtube/oauth/client_secret`, resolvido no consumer
  // `YoutubeOAuthService` com fallback para env). `youtubeClientSecret` fica
  // como camada de compatibilidade e `youtubeClientSecretObrigatorio()` é a
  // decisão única de obrigatoriedade: quando o cofre NÃO tem a chave, o env
  // continua obrigatório (erro nomeando a variável); quem só tem cofre não
  // precisa da variável — e o boot nunca depende de nenhuma das duas.

  /** Client ID do console OAuth do Google (obrigatório ao usar o fluxo). */
  get youtubeClientId(): string {
    return this.required("YOUTUBE_CLIENT_ID")
  }

  /**
   * Client Secret via ENV (camada de fallback da migração cofre-first).
   * OBRIGATÓRIA: se a chave canônica do cofre não existir, o consumer cai
   * para cá e o erro nomeia a variável (comportamento pré-migração intacto).
   * Prefira `youtubeClientSecretObrigatorio()` no consumer — ele decide a
   * obrigatoriedade conforme a presença da chave no cofre.
   */
  get youtubeClientSecret(): string {
    return this.required("YOUTUBE_CLIENT_SECRET")
  }

  /**
   * `true` quando YOUTUBE_CLIENT_SECRET está definido (string não vazia).
   * Leitura por chamada, sem throw — usada pelo consumer cofre-first para
   * decidir entre cofre e env sem disparar o guard de obrigatoriedade.
   */
  get youtubeClientSecretDefinido(): boolean {
    const valor = this.config.get<string>("YOUTUBE_CLIENT_SECRET")
    return typeof valor === "string" && valor.length > 0
  }

  /**
   * Redirect URI EXATO cadastrado no console do Google — aponta para a rota
   * pública da API `GET /api/youtube/oauth/callback` (CSRF via state).
   */
  get youtubeOauthRedirectUrl(): string {
    return this.required("YOUTUBE_OAUTH_REDIRECT_URL")
  }

  // ── IA local — token de acesso às APIs da biblioteca (tarefa "Token de acesso para IA") ──

  /**
   * Token estático que permite a uma IA local autenticar nas APIs da
   * biblioteca e dos projetos. Gerado pelo dono e colocado SOMENTE no .env do
   * host (`IA_LOCAL_TOKEN=<openssl rand -hex 32>`); nunca versionado, nunca
   * logado.
   *
   * Semântica:
   * - AUSENTE → `null` (feature desligada; nenhuma outra variável muda).
   * - DEFINIDA com menos de 32 caracteres → erro ESTÁTICO no boot (token fraco
   *   não entra; a mensagem jamais ecoa o valor).
   */
  get iaLocalToken(): string | null {
    const bruto = this.config.get<string>("IA_LOCAL_TOKEN")
    if (bruto == null || String(bruto).trim() === "") return null
    const token = String(bruto)
    if (token.length < 32) {
      throw new Error(
        "IA_LOCAL_TOKEN é obrigatória com pelo menos 32 caracteres — gere um token forte com: openssl rand -hex 32",
      )
    }
    return token
  }

  /**
   * Slugs de projeto que a IA local pode acessar via `IA_LOCAL_TOKEN`.
   * Opcional: ausente/vazio ⇒ lista vazia = TODOS os projetos ativos. Parseado
   * como lista separada por vírgula, trim e descarte de entradas vazias
   * (mesma escola do parse de `RATE_LIMIT_INFRA_PATHS`).
   */
  get iaProjetosPermitidos(): string[] {
    const bruto = this.config.get<string>("IA_PROJETOS_PERMITIDOS") ?? ""
    return String(bruto)
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  }

  // ── HelpDesk — classificador de intenção por LLM pequeno (tarefa 1258) ──
  // Third julgador «vereditor» do fallback sem perda (incidente 2026-12-10,
  // sessão helpdesk id 9): endpoint OpenAI-compat stateless, SEM persona e
  // SEM ferramentas. Getters OPCIONAIS com defaults seguros — nunca
  // `required()`, para não quebrar o boot quando o classificador está
  // desligado. URL vazia ⇒ veredito `desligado` (task
  // helpdesk-classificador-desligado-1: separado de `indisponivel`, que é
  // falha transiente; `desligado` NÃO entra no caminho conservador de draft).

  /**
   * Base URL do endpoint OpenAI-compat do classificador (ex.
   * `http://host.docker.internal:1237/v1`). Default vazio = desligado — a
   * chamada retorna `desligado` sem fazer HTTP (não cria draft; só o regex
   * pré-1258 segue ativo).
   */
  get helpdeskClassifierUrl(): string {
    return (this.config.get<string>("HELPDESK_CLASSIFIER_URL") ?? "").trim()
  }

  /** Nome do modelo pequeno/local usado pelo classificador (default canônico). */
  get helpdeskClassifierModel(): string {
    return (
      (this.config.get<string>("HELPDESK_CLASSIFIER_MODEL") ?? "").trim() ||
      "helpdesk-classifier-intencao-llm-1"
    )
  }

  /**
   * Timeout da chamada ao classificador em ms — default 3000, clamp 250..30000
   * (mesma escola de validação dos demais getters de timeout). Valor
   * inválido fora do clamp não derruba o boot: retorna o default.
   */
  get helpdeskClassifierTimeoutMs(): number {
    const bruto = Number(this.config.get<string>("HELPDESK_CLASSIFIER_TIMEOUT_MS") ?? "3000")
    if (!Number.isInteger(bruto) || bruto < 250 || bruto > 30_000) return 3000
    return bruto
  }

  get telegramBotToken(): string {
    return this.config.get<string>("TELEGRAM_BOT_TOKEN") ?? ""
  }

  get telegramDlqChatId(): string {
    return this.config.get<string>("TELEGRAM_DLQ_CHAT_ID") ?? ""
  }

  // ------------------------------------------------------------- storage
  // (macro #11, subtarefa 5 — REQ-NF-004: object storage imutável peca/rev_N)

  /**
   * Driver do object storage: `s3` (minIO no compose) ou `local`
   * (fallback de pasta para dev/teste). Default `local` — o compose
   * sobrescreve para `s3` explicitamente.
   */
  get storageDriver(): "s3" | "local" {
    const v = (this.config.get<string>("STORAGE_DRIVER") ?? "local")
      .trim()
      .toLowerCase()
    if (v !== "s3" && v !== "local") {
      throw new Error(`STORAGE_DRIVER inválido: ${v} (esperado s3|local)`)
    }
    return v
  }

  /** Pasta raiz do driver local (volume persistente no compose). */
  get storageDir(): string {
    return this.config.get<string>("STORAGE_DIR") ?? "./storage-obj"
  }

  /** Endpoint S3 (path-style), ex.: http://minio:9000. */
  get storageS3Endpoint(): string {
    return this.required("STORAGE_S3_ENDPOINT")
  }

  /** Bucket de peças/assets — default canônico do produto. */
  get storageS3Bucket(): string {
    return this.config.get<string>("STORAGE_S3_BUCKET") || "marketing-global"
  }

  get storageS3Region(): string {
    return this.config.get<string>("STORAGE_S3_REGION") || "us-east-1"
  }

  /** Credenciais do bucket — nunca aparecem em log/resposta (redação global). */
  get storageS3AccessKeyId(): string {
    return this.required("STORAGE_S3_ACCESS_KEY_ID")
  }

  get storageS3SecretAccessKey(): string {
    return this.required("STORAGE_S3_SECRET_ACCESS_KEY")
  }

  /** Limite duro por objeto: 500 MiB (524288000 bytes) por REQ-NF-004. */
  get storageMaxBytes(): number {
    return Number(
      this.config.get<string>("STORAGE_MAX_BYTES") ?? String(500 * 1024 * 1024),
    )
  }

  /** Tamanho de parte do multipart S3 (memória do upload = O disto). */
  get storagePartBytes(): number {
    return Number(
      this.config.get<string>("STORAGE_PART_BYTES") ?? String(16 * 1024 * 1024),
    )
  }

  /** TTL (segundos) das URLs assinadas de download. */
  get storagePresignedTtlSegundos(): number {
    return Number(this.config.get<string>("STORAGE_PRESIGNED_TTL") ?? "3600")
  }

  private required(key: string): string {
    const valor = this.config.get<string>(key)
    if (!valor) {
      throw new Error(
        `Variável de ambiente ausente: ${key} — copie .env.example para .env e ajuste.`,
      )
    }
    return valor
  }
}
