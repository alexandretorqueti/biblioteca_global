// @vitest-environment node
/**
 * SUÍTE E2E DA JORNADA DE CUPONS (tarefa 1269 — subtarefa 7, matriz C9).
 *
 * Orquesta a jornada REAL completa — cupom criado no admin → validação
 * pública → pedido com desconto → checkout (PSP forjado OU parcela zero sem
 * PSP) → webhook aprovado → crédito ao dono com vesting → resgate
 * pendente→aprovado→pago/recusado — sobre Nest bootado + MySQL real do
 * projeto `vitrine-ia-loja-de-atendentes-virtuais` (database `projeto_<id>`
 * do token), com o gateway de billing forjado no padrão de
 * `vitrine-ciclo-e2e.functional.spec.ts`: nenhuma chamada de rede sai do
 * processo; toda lógica de serviço/persistência/guards exercitada é a real.
 *
 * Relógio FALSO determinístico SEM fake timers (vi.setSystemTime quebraria a
 * subida assíncrona do Nest/mysql2): datas de `dateApproved` do PSP forjado,
 * `validade` do cupom e `liberado_em` de crédito são posicionadas em relação
 * ao relógio real do servidor — o mesmo mecanismo que a recorrência usará.
 *
 * Cobertura (matriz C9 da subtarefa):
 * (a) matriz de desconto: setup 100% + mensalidade parcial; anual 50% por 6
 *     meses ⇒ 6× cheio + 6× metade mês a mês; expirado; esgotado (max_usos);
 *     inválido; inativo; auto-cupom barrado (canais e-mail E usuario_id);
 * (b) parcela TOTAL zero ⇒ PSP nunca chamado (spy por marcador), venda paga
 *     origem `cupom`, provisionamento direto (kick capturado); parcela
 *     não-zero ⇒ cobra somente o resto (firstCharge exato);
 * (c) `plano_precos_meses` persistido mês a mês (anual 12 linhas, mensal 1)
 *     — contrato pronto para a recorrência — e snapshot de regras CONGELADO
 *     no uso (edição posterior não reescreve uso antigo);
 * (d) vesting: crédito não disponível antes de venda+30d, disponível depois
 *     (derivação sempre do ledger), env `VITRINE_CUPOM_VESTING_DIAS`
 *     respeitada;
 * (e) estorno (webhook refund) e ação admin REMOVEM (cancelam) os créditos;
 *     redelivery idempotente; estorno depois do estorno ⇒ 0 cancelados;
 * (f) resgate pendente→aprovado→pago com comprovante via assets visível ao
 *     dono; recusa com motivo; resgate > saldo barrado INCLUSIVE em corrida
 *     (FOR UPDATE serializa); recusado não debita;
 * (g) contratos strict rejeitam chaves extras em TODAS as superfícies;
 *     identidade do dono/aprovador sempre do TOKEN (payload forjado
 *     ignorado); isolamento projeto_<id>: dono A não alcança dados do dono B;
 *     admin de OUTRO projeto não alcança a fila/CRUD da vitrine.
 *
 * Execução ad-hoc (RAIZ do worktree autorizado — config tmp DENTRO da raiz;
 * /tmp quebra a resolução `vitest/config` do vite; apagar o config depois):
 *   set -a; . /data/workspace/projects/codigofonte/biblioteca-global/.env; set +a
 *   export MYSQL_HOST=host.docker.internal
 *   npx vitest run --config vitest.cupons-jornada.tmp.config.ts \
 *     apps/api/src/modules/vitrine-publica/__tests__/vitrine-cupons-jornada.functional.spec.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Test } from "@nestjs/testing"
import { Logger } from "@nestjs/common"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { mkdir, rm } from "node:fs/promises"
import { and, eq, inArray, sql } from "drizzle-orm"
import {
  vitrineCheckoutCupomPagoRespostaSchema,
  vitrineCheckoutRespostaSchema,
  vitrineCupomExtratoSchema,
  vitrineCupomMinhaListaSchema,
  vitrineCupomPlanoPrecosSchema,
  vitrineCupomResgateFilaSchema,
  vitrineCupomResgateHistoricoSchema,
  vitrineCupomResgateItemSchema,
  vitrineCupomSaldoSchema,
  vitrineCupomSnapshotRegrasSchema,
  vitrineCupomValidacaoRespostaSchema,
  vitrinePedidoAcompanhamentoSchema,
  vitrinePedidoCriacaoRespostaSchema,
  type VitrineCupomSnapshotRegras,
} from "@biblioteca-global/shared"
import {
  assets,
  cupons,
  cuponsCreditos,
  cuponsResgates,
  cuponsUsos,
  documentos,
  pagamentosPedido,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import {
  planosProduto,
  projetos,
  projetosUsuarios,
  usuarios,
} from "../../../../../../database/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { CORE_DB, type CoreDb } from "../../../database/database.module"
import { SLUG_ADMIN_GLOBAL } from "../../../common/guards/global-admin.guard"
import {
  PROJECT_DB_FACTORY,
  type ProjectDbFactory,
  type ProjetoDb,
} from "../../crud/project-db.factory"
import { SLUG_VITRINE_IA } from "../../crud/escopo/vitrine-ia.escopo"
import {
  criarUsuarioCore,
  loginNaApp,
} from "../../crud/__tests__/fixtures/matriz-perfis.fixture"
import {
  PSP_BILLING_GATEWAY,
  type BillingPayment,
  type BillingPreapprovalInput,
  type PspBillingGateway,
} from "../../billing/psp-billing.gateway"
import {
  VITRINE_INTEGRACOES_TRANSPORTE,
  type IntegracoesTransporte,
} from "../../vitrine-integracoes/execucao-tipos"
import {
  WHATSAPP_VITRINE_TRANSPORTE,
  type WhatsappVitrineTransporte,
} from "../../vitrine-whatsapp/whatsapp.tipos"
import { VitrineIngestService } from "../../vitrine-ingest/vitrine-ingest.service"
import { VitrineProvisionamentoWorker } from "../../vitrine-provisionamento/provisionamento.worker"
import {
  OPENCLAW_CONSOLE_TRANSPORTE,
  type OpenClawConsoleTransporte,
} from "../../vitrine-provisionamento/provisionamento.tipos"
import { VitrinePedidosEmailService } from "../vitrine-pedidos-email.service"
import { ForjadorBridgeService } from "../../forjador/forjador.bridge"

const hasMysql = Boolean(process.env.MYSQL_HOST)

// Defaults determinísticos (??= preserva o que o ambiente configurar). O
// boot do AppModule exige PSP provider; os transportes reais NUNCA são
// chamados (tudo forjado/proibido abaixo).
process.env.PSP_PROVIDER ??= "mercadopago"
process.env.PSP_ACCESS_TOKEN ??= "acesso-fake-e2e-cupons"
process.env.VITRINE_INTEGRACOES_ENCRYPTION_KEY ??=
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
process.env.VITRINE_INGEST_MAX_CARACTERES ??= "200000"
process.env.VITRINE_INGEST_TIMEOUT_MS ??= "30000"
process.env.VITRINE_AGENTE_WORKSPACE_ROOT ??= "/tmp/vitrine-e2e-workspaces"
// Forçada: a base https determinística satisfaz a guarda do checkout sem
// depender do .env do ambiente.
process.env.VITRINE_WEB_BASE_URL = "https://vitrine-cupons-e2e.example.test"
process.env.VITRINE_DOCUMENTOS_DIR ??= "/tmp/vitrine-cupons-e2e-docs"

const ASSINATURA_E2E = "assinatura-e2e-cupons"
const DIA_MS = 86_400_000
const TOLERANCIA_DATA_MS = 120_000

// Base de preços DETERMINÍSTICA da suíte (core.planos_produto — pricing-ssot):
// setup R$ 100,00 e mensalidade R$ 300,00. Toda asserção de desconto/
// crédito/parcela deriva destes números inteiros exatos.
const SETUP_BASE_CENTAVOS = 10_000
const MENSAL_BASE_CENTAVOS = 30_000
const VESTING_DEFAULT_DIAS = 30

/** ISO de `dias` no passado/futuro relativo a agora (relógio falso por data). */
function isoRelativa(dias: number): string {
  return new Date(Date.now() + dias * DIA_MS).toISOString()
}

describe.runIf(hasMysql)("E2E vitrine — jornada de cupons (1269/S7)", () => {
  let app: INestApplication
  let coreDb: CoreDb
  let pdb: ProjetoDb
  let projetoId = 0
  let tokenAdmin = ""
  let tokenDonoA = ""
  let tokenDonoB = ""
  let adminVitrineId = 0
  let donoAId = 0
  let donoBId = 0
  let tokenOutroProjeto = ""
  let outroProjetoSlug = ""
  let slugPlanoInterno = ""
  let nomePlano = ""
  let corePlanoProdutoId = 0
  let projetoPlanoId = 0
  let sufixo = ""

  const usuariosCriados: Array<{ id: number; username: string }> = []
  const pedidoIds: number[] = []
  const cupomIds: number[] = []
  const assetIds: number[] = []
  const PERSONALIDADE_AGENT_ID = "cupons-e2e-agente-fake"
  process.env.VITRINE_PERSONALIDADE_AGENT_ID ??= PERSONALIDADE_AGENT_ID

  // ── captures dos fakes ────────────────────────────────────────────────────
  const pagamentosStub = new Map<string, BillingPayment>()
  const preaprovacoesCriadas: BillingPreapprovalInput[] = []
  const clientesCriados: string[] = []
  const kicksWorker: number[] = []
  const ingestCalls: number[] = []
  const emailsSpy = {
    enviarConfirmacao: vi.fn().mockResolvedValue({ enviado: true }),
    enviarMudancaStatus: vi.fn().mockResolvedValue({ enviado: true }),
  }

  const gatewayStub: PspBillingGateway = {
    async createCustomer(input: { email?: string }) {
      clientesCriados.push(input?.email ?? "?")
      return { id: `cus-cupons-${clientesCriados.length}` }
    },
    async createSubscription() {
      throw new Error("createSubscription (preference) não é usado pelo checkout da vitrine")
    },
    async createPreapproval(input) {
      preaprovacoesCriadas.push(input)
      const n = preaprovacoesCriadas.length
      return {
        preapprovalId: `sub-cupons-${n}`,
        checkoutUrl: `https://mp-sandbox.fake/checkout/sub-cupons-${n}`,
      }
    },
    async getSubscription(id) {
      return { id, status: "authorized" }
    },
    async getPayment(paymentId) {
      const pagamento = pagamentosStub.get(paymentId)
      if (!pagamento) throw new Error(`pagamento ${paymentId} desconhecido pelo fake`)
      return pagamento
    },
    validateWebhookSignature(input) {
      return (
        input.signature === ASSINATURA_E2E &&
        Boolean(input.dataId) &&
        input.rawBody.includes("payment")
      )
    },
  }

  // Transportes externos: proibidos (qualquer chamada = falha da suíte).
  const transporteProibidoIntegracoes: IntegracoesTransporte = {
    async executar() {
      throw new Error("REDE PROIBIDA no e2e de cupons (integracoes)")
    },
  } as unknown as IntegracoesTransporte
  const transporteProibidoWhatsapp: WhatsappVitrineTransporte = {
    async enviarMensagem() {
      throw new Error("REDE PROIBIDA no e2e de cupons (whatsapp)")
    },
  } as unknown as WhatsappVitrineTransporte
  const consoleTransporteStub: OpenClawConsoleTransporte = {
    async listarAgentes() {
      return { agents: [] }
    },
    async criarAgente() {
      throw new Error("console proibido no e2e de cupons")
    },
    async escreverArquivosContexto() {
      throw new Error("console proibido no e2e de cupons")
    },
    async lerArquivosContexto() {
      throw new Error("console proibido no e2e de cupons")
    },
    async excluirArquivosContexto() {
      throw new Error("console proibido no e2e de cupons")
    },
    async iniciarSessao() {
      throw new Error("console proibido no e2e de cupons")
    },
    async enviarMensagem() {
      throw new Error("console proibido no e2e de cupons")
    },
    async statusSessao() {
      return { status: "idle" }
    },
    async historySessao() {
      return { messages: [] }
    },
    async stopped() {
      return { running: false }
    },
  } as unknown as OpenClawConsoleTransporte
  const forjadorBridgeStub = {
    resolveSession: async () => ({ sessionId: "cupons-e2e-sessao" }),
    send: async () => ({ output: "" }),
    describe: async () => ({ status: "idle" }),
    history: async () => ({ messages: [] }),
  }

  // ── estado compartilhado entre os `it` (execução sequencial deliberada) ───
  let C1_ID = 0
  let C1_CODIGO = ""
  let C2_ID = 0
  let C2_CODIGO = ""
  let C_ESG_ID = 0
  let C_INATIVO_CODIGO = ""
  let C_EXPIRADO_CODIGO = ""
  let C_ESGOTADO_CODIGO = ""
  let C_AUTO_CODIGO = ""
  let C_ZERO_CODIGO = ""
  let C_EST_ID = 0
  let C_EST_CODIGO = ""
  let C_RES_ID = 0
  let C_B_ID = 0
  let C_B_CODIGO = ""
  let P1_ID = 0
  let P1_TOKEN = ""
  let P2_ID = 0
  let P2_TOKEN = ""
  let PAGAMENTO_P1 = ""
  let PAGAMENTO_P4 = ""
  let PAGAMENTO_P5 = ""
  let USOS_P1_SNAPSHOT: VitrineCupomSnapshotRegras | null = null
  let RESGATE_PAGO_ID = 0
  let RESGATE_RECUSADO_ID = 0
  let ASSET_COMPROVANTE_ID = 0
  let emailDonoA = ""

  // ── helpers de API ────────────────────────────────────────────────────────

  async function criarPedido(args: {
    email: string
    cupom?: string
    ciclo: "mensal" | "anual"
  }): Promise<{
    token: string
    id: number
    body: ReturnType<typeof vitrinePedidoCriacaoRespostaSchema.parse>
  }> {
    const dados: Record<string, unknown> = {
      nomeNegocio: `Negocio Cupons ${sufixo}`,
      nomeContato: "Contato Cupons",
      email: args.email,
      telefone: "11 97777-0000",
      plano: nomePlano,
      nomeAgente: `Agente ${sufixo}`,
      ciclo: args.ciclo,
      informacoesNegocio: "pizzaria artesanal de bairro",
      consentimentoLgpd: true,
    }
    if (args.cupom !== undefined) dados.cupom = args.cupom
    const res = await request(app.getHttpServer())
      .post("/api/vitrine/pedidos")
      .field(
        "dados",
        JSON.stringify(dados),
      )
      .field("textoLivre", `marcador-cupons-${sufixo}`)
      .attach("arquivos", Buffer.from(`conhecimento-cupons-${sufixo}`, "utf8"), {
        filename: "conhecimento.txt",
        contentType: "text/plain",
      })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const corpo = vitrinePedidoCriacaoRespostaSchema.parse(res.body)
    const linha = (
      await pdb
        .select({ id: pedidos.id })
        .from(pedidos)
        .where(eq(pedidos.tokenAcompanhamento, corpo.tokenAcompanhamento))
        .limit(1)
    ).at(0)
    if (!linha) throw new Error("pedido criado não encontrado no banco")
    const id = Number(linha.id)
    pedidoIds.push(id)
    return { token: corpo.tokenAcompanhamento, id, body: corpo }
  }

  function checkout(token: string, autorizacao?: string) {
    const req = request(app.getHttpServer()).post(`/api/vitrine/pedidos/${token}/checkout`)
    if (autorizacao) req.set("authorization", `Bearer ${autorizacao}`)
    return req.send({})
  }

  function webhookPagamento(paymentId: string, action = "payment.approved") {
    const corpo = { type: "payment", action, data: { id: paymentId } }
    return request(app.getHttpServer())
      .post("/api/vitrine/pagamentos/webhook")
      .set("x-signature", ASSINATURA_E2E)
      .set("x-request-id", `req-${paymentId}-${action}`)
      .send(corpo)
  }

  async function linhaPedido(pedidoId: number) {
    return (
      await pdb
        .select({
          id: pedidos.id,
          status: pedidos.status,
          ciclo: pedidos.ciclo,
          usuarioId: pedidos.usuarioId,
          pagamentoId: pedidos.pagamentoId,
          cupomId: pedidos.cupomId,
          origemPagamento: pedidos.origemPagamento,
          planoPrecosMeses: pedidos.planoPrecosMeses,
        })
        .from(pedidos)
        .where(eq(pedidos.id, pedidoId))
        .limit(1)
    ).at(0)
  }

  async function linhaCupomPorCodigo(codigo: string) {
    return (
      await pdb
        .select({
          id: cupons.id,
          codigo: cupons.codigo,
          status: cupons.status,
          chavePix: cupons.chavePix,
          donoUsuarioId: cupons.donoUsuarioId,
        })
        .from(cupons)
        .where(eq(cupons.codigo, codigo.toUpperCase()))
        .limit(1)
    ).at(0)
  }

  async function usosDoCupom(cupomId: number) {
    return await pdb
      .select({
        id: cuponsUsos.id,
        pedidoId: cuponsUsos.pedidoId,
        valorDescontadoCentavos: cuponsUsos.valorDescontadoCentavos,
        snapshotRegras: cuponsUsos.snapshotRegras,
      })
      .from(cuponsUsos)
      .where(eq(cuponsUsos.cupomId, cupomId))
  }

  async function creditosDoPedido(pedidoId: number) {
    return await pdb
      .select({
        id: cuponsCreditos.id,
        cupomId: cuponsCreditos.cupomId,
        tipo: cuponsCreditos.tipo,
        mesReferencia: cuponsCreditos.mesReferencia,
        valorCentavos: cuponsCreditos.valorCentavos,
        status: cuponsCreditos.status,
        origem: cuponsCreditos.origem,
        motivoCancelamento: cuponsCreditos.motivoCancelamento,
        liberadoEm: cuponsCreditos.liberadoEm,
      })
      .from(cuponsCreditos)
      .where(eq(cuponsCreditos.pedidoId, pedidoId))
  }

  function bearer(token: string) {
    return { authorization: `Bearer ${token}` }
  }

  async function saldoApi(token: string, cupomId: number) {
    const res = await request(app.getHttpServer())
      .get("/api/vitrine/cliente/cupons/saldo")
      .set(bearer(token))
      .query({ cupomId: String(cupomId) })
    return res
  }

  /** Cria cupom pelo CRUD admin e devolve o id persistido (código normalizado). */
  async function criarCupomAdmin(
    codigo: string,
    corpo: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown>; id: number }> {
    const res = await request(app.getHttpServer())
      .post(`/api/${SLUG_VITRINE_IA}/cupons`)
      .set(bearer(tokenAdmin))
      .send({ donoUsuarioId: donoAId, codigo, ...corpo })
    if (res.status !== 201) {
      throw new Error(
        `criarCupomAdmin(${codigo}) -> HTTP ${res.status} ${JSON.stringify(res.body)}`,
      )
    }
    const linha = await linhaCupomPorCodigo(codigo)
    if (!linha) throw new Error(`cupom ${codigo} criado mas ausente do banco`)
    cupomIds.push(Number(linha.id))
    return { status: 201, body: res.body ?? {}, id: Number(linha.id) }
  }

  // ── boot / teardown ───────────────────────────────────────────────────────

  beforeAll(async () => {
    sufixo = String(Date.now()).slice(-9)
    slugPlanoInterno = `interno-cupom-${sufixo}`
    nomePlano = `Promocional ${sufixo}`
    await mkdir("/tmp/vitrine-cupons-e2e-docs", { recursive: true })

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PSP_BILLING_GATEWAY)
      .useValue(gatewayStub)
      .overrideProvider(OPENCLAW_CONSOLE_TRANSPORTE)
      .useValue(consoleTransporteStub)
      .overrideProvider(ForjadorBridgeService)
      .useValue(forjadorBridgeStub)
      .overrideProvider(VITRINE_INTEGRACOES_TRANSPORTE)
      .useValue(transporteProibidoIntegracoes)
      .overrideProvider(WHATSAPP_VITRINE_TRANSPORTE)
      .useValue(transporteProibidoWhatsapp)
      .overrideProvider(VitrinePedidosEmailService)
      .useValue(emailsSpy)
      // Ingest do APP vira capturador (zero rede); provisioning é provado na
      // st de ciclo — aqui basta o kick do worker.
      .overrideProvider(VitrineIngestService)
      .useValue({
        processarPedido: (pedidoId: number) => {
          ingestCalls.push(pedidoId)
          return Promise.resolve()
        },
      })
      .overrideProvider(VitrineProvisionamentoWorker)
      .useValue({
        processarPedido: (pedidoId: number) => {
          kicksWorker.push(pedidoId)
          return Promise.resolve()
        },
      })
      .compile()
    app = moduleRef.createNestApplication({ rawBody: true })
    configureApp(app)
    await app.init()

    coreDb = app.get<CoreDb>(CORE_DB)
    const factory = app.get<ProjectDbFactory>(PROJECT_DB_FACTORY)
    const projeto = (
      await coreDb
        .select({ id: projetos.id })
        .from(projetos)
        .where(eq(projetos.slug, SLUG_VITRINE_IA))
    ).at(0)
    if (!projeto) {
      throw new Error(`projeto ${SLUG_VITRINE_IA} ausente no core — ambiente de integração necessário`)
    }
    projetoId = Number(projeto.id)
    pdb = await factory.obter({ id: projetoId })

    const projetoOutro = (
      await coreDb
        .select({ id: projetos.id, slug: projetos.slug })
        .from(projetos)
        .where(
          sql`${projetos.id} <> ${projetoId} AND ${projetos.slug} <> ${SLUG_ADMIN_GLOBAL}`,
        )
        .limit(1)
    ).at(0)
    if (!projetoOutro) {
      throw new Error("projeto alternativo ausente no core — necessário p/ teste de isolamento")
    }
    outroProjetoSlug = String(projetoOutro.slug)

    // Preço-base determinístico da suíte (core = SSOT) + plano do projeto.
    const [interno] = await coreDb
      .insert(planosProduto)
      .values({
        slug: slugPlanoInterno,
        nome: `Interno Cupons ${sufixo}`,
        precoCentavos: MENSAL_BASE_CENTAVOS,
        moeda: "BRL",
        ciclo: "monthly",
        limitesCotas: { setupCentavos: SETUP_BASE_CENTAVOS },
        ativo: true,
      })
    corePlanoProdutoId = Number(
      (interno as unknown as { insertId?: number; lastInsertId?: number }).insertId ??
        (interno as unknown as { lastInsertId?: number }).lastInsertId ??
        0,
    )
    const [planoRow] = await pdb
      .insert(planos)
      .values({
        nome: nomePlano,
        tagline: "plano da jornada de cupons",
        planoProdutoSlug: slugPlanoInterno,
        beneficios: ["cupons e2e"],
        textoBotao: "Assinar",
        maisPopular: false,
        ordem: 90,
        ativo: true,
      })
    projetoPlanoId = Number(
      (planoRow as unknown as { insertId?: number; lastInsertId?: number }).insertId ??
        (planoRow as unknown as { lastInsertId?: number }).lastInsertId ??
        0,
    )

    // Admin da vitrine + dois donos (A com cupons, B sem nenhum — isolamento).
    const adminVitrine = await criarUsuarioCore(coreDb, usuariosCriados, "cup_admv", sufixo)
    adminVitrineId = adminVitrine.id
    await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: adminVitrine.id, perfil: "admin" })
    tokenAdmin = await loginNaApp(app, adminVitrine.username, projetoId)

    const donoA = await criarUsuarioCore(coreDb, usuariosCriados, "cup_donoa", sufixo)
    donoAId = donoA.id
    await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: donoA.id, perfil: "visualizador" })
    tokenDonoA = await loginNaApp(app, donoA.username, projetoId)

    const donoB = await criarUsuarioCore(coreDb, usuariosCriados, "cup_donob", sufixo)
    donoBId = donoB.id
    await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: donoB.id, perfil: "visualizador" })
    tokenDonoB = await loginNaApp(app, donoB.username, projetoId)

    // Admin de OUTRO projeto — nunca alcança a gestão da vitrine (C8).
    const outroAdmin = await criarUsuarioCore(coreDb, usuariosCriados, "cup_outro", sufixo)
    await coreDb
      .insert(projetosUsuarios)
      .values({ projetoId: Number(projetoOutro.id), usuarioId: outroAdmin.id, perfil: "admin" })
    tokenOutroProjeto = await loginNaApp(app, outroAdmin.username, Number(projetoOutro.id))

    // Captura de logs para não poluir o saída (e futura asserção pontual).
    for (const nivel of ["log", "warn"] as const) {
      vi.spyOn(Logger.prototype, nivel).mockImplementation(((mensagem: unknown) => {
        void mensagem
      }) as never)
    }
  }, 300_000)

  afterAll(async () => {
    vi.restoreAllMocks()
    delete process.env.VITRINE_CUPOM_VESTING_DIAS
    if (app) {
      if (pdb) {
        if (cupomIds.length > 0) {
          await pdb.delete(cuponsResgates).where(inArray(cuponsResgates.cupomId, cupomIds)).catch(() => undefined)
          await pdb.delete(cuponsCreditos).where(inArray(cuponsCreditos.cupomId, cupomIds)).catch(() => undefined)
          await pdb.delete(cuponsUsos).where(inArray(cuponsUsos.cupomId, cupomIds)).catch(() => undefined)
          await pdb.delete(cupons).where(inArray(cupons.id, cupomIds)).catch(() => undefined)
        }
        if (assetIds.length > 0) {
          await pdb.delete(assets).where(inArray(assets.id, assetIds)).catch(() => undefined)
        }
        if (pedidoIds.length > 0) {
          await pdb.delete(pagamentosPedido).where(inArray(pagamentosPedido.pedidoId, pedidoIds)).catch(() => undefined)
          await pdb.delete(documentos).where(inArray(documentos.pedidoId, pedidoIds)).catch(() => undefined)
          await pdb.delete(pedidos).where(inArray(pedidos.id, pedidoIds)).catch(() => undefined)
        }
        if (projetoPlanoId > 0) {
          await pdb.delete(planos).where(eq(planos.id, projetoPlanoId)).catch(() => undefined)
        }
      }
      if (coreDb) {
        if (corePlanoProdutoId > 0) {
          await coreDb.delete(planosProduto).where(eq(planosProduto.id, corePlanoProdutoId)).catch(() => undefined)
        }
        for (const u of usuariosCriados) {
          await coreDb.delete(projetosUsuarios).where(eq(projetosUsuarios.usuarioId, u.id)).catch(() => undefined)
          await coreDb.delete(usuarios).where(eq(usuarios.id, u.id)).catch(() => undefined)
        }
      }
      await app.close().catch(() => undefined)
      await rm("/tmp/vitrine-cupons-e2e-docs", {
        recursive: true,
        force: true,
      }).catch(() => undefined)
    }
  }, 180_000)

  // ==========================================================================
  // (g)+(a) C2/C7 — CRUD admin strict, código normalizado, UNIQUE, leitura
  // com contadores derivados
  // // =========================================================================

  it("cupons-1: CRUD admin — strict rejeita chaves derivadas, UNIQUE 409, codigo normalizado MAIUSCULO, leitura com contadores derivados", async () => {
    const codigo = `PROMO-${sufixo}`
    // Chave derivada (usosCount) no payload ⇒ strict rejeita.
    const foraContrato = await request(app.getHttpServer())
      .post(`/api/${SLUG_VITRINE_IA}/cupons`)
      .set(bearer(tokenAdmin))
      .send({
        codigo,
        donoUsuarioId: donoAId,
        descontoSetupPct: 50,
        descontoMensalidadePct: 50,
        duracaoMeses: 6,
        redistributionSetupTipo: "percentual",
        redistributionSetupValor: 10,
        redistributionMensalidadePct: 20,
        redistributionMeses: 3,
        usosCount: 99,
      })
    expect(foraContrato.status, JSON.stringify(foraContrato.body)).toBe(400)

    // Par percentual+valor incoerente (tipo percentual com valor > 100) ⇒ 400.
    const parInvalido = await request(app.getHttpServer())
      .post(`/api/${SLUG_VITRINE_IA}/cupons`)
      .set(bearer(tokenAdmin))
      .send({
        codigo: `PAR-${sufixo}`,
        donoUsuarioId: donoAId,
        descontoSetupPct: 1,
        descontoMensalidadePct: 1,
        redistributionSetupTipo: "percentual",
        redistributionSetupValor: 150,
        redistributionMensalidadePct: 1,
      })
    expect(parInvalido.status, JSON.stringify(parInvalido.body)).toBe(400)

    // Criação válida (código minúsculo ⇒ normalizado no banco e na resposta).
    const criado = await criarCupomAdmin(codigo, {
      descontoSetupPct: 50,
      descontoMensalidadePct: 50,
      duracaoMeses: 6,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 10,
      redistributionMensalidadePct: 20,
      redistributionMeses: 3,
    })
    expect(criado.status).toBe(201)
    expect(String(criado.body.codigo)).toBe(codigo.toUpperCase())
    const linha = await linhaCupomPorCodigo(codigo)
    expect(linha?.codigo).toBe(codigo.toUpperCase())
    expect(Number(linha?.donoUsuarioId)).toBe(donoAId)
    C1_ID = criado.id
    C1_CODIGO = codigo.toUpperCase()

    // UNIQUE: mesmo código em outro caso ⇒ 409.
    const duplicado = await request(app.getHttpServer())
      .post(`/api/${SLUG_VITRINE_IA}/cupons`)
      .set(bearer(tokenAdmin))
      .send({
        codigo: codigo.toLowerCase(),
        donoUsuarioId: donoBId,
        descontoSetupPct: 1,
        descontoMensalidadePct: 1,
        redistributionSetupTipo: "fixo",
        redistributionSetupValor: 100,
        redistributionMensalidadePct: 1,
      })
    expect(duplicado.status, JSON.stringify(duplicado.body)).toBe(409)

    // Cupons auxiliares da matriz (inativo, expirado, esgotado, auto-cupom).
    const inativo = await criarCupomAdmin(`INATIVO-${sufixo}`, {
      descontoSetupPct: 10,
      descontoMensalidadePct: 10,
      redistributionSetupTipo: "fixo",
      redistributionSetupValor: 100,
      redistributionMensalidadePct: 10,
      status: "inativo",
    })
    expect(inativo.status).toBe(201)
    C_INATIVO_CODIGO = inativo.body.codigo ? String(inativo.body.codigo) : `INATIVO-${sufixo}`.toUpperCase()

    const expirado = await criarCupomAdmin(`EXPIRADO-${sufixo}`, {
      descontoSetupPct: 20,
      descontoMensalidadePct: 20,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 5,
      redistributionMensalidadePct: 5,
      validade: isoRelativa(-1),
    })
    expect(expirado.status).toBe(201)
    C_EXPIRADO_CODIGO = String(expirado.body.codigo ?? `EXPIRADO-${sufixo}`.toUpperCase())

    const esgotado = await criarCupomAdmin(`ESGOTADO-${sufixo}`, {
      descontoSetupPct: 30,
      descontoMensalidadePct: 30,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 5,
      redistributionMensalidadePct: 5,
      maxUsos: 1,
    })
    expect(esgotado.status).toBe(201)
    C_ESG_ID = esgotado.id
    C_ESGOTADO_CODIGO = String(esgotado.body.codigo ?? `ESGOTADO-${sufixo}`.toUpperCase())

    emailDonoA = `cup_donoa_${sufixo}@exemplo.com`
    const auto = await criarCupomAdmin(`AUTOPROMO-${sufixo}`, {
      descontoSetupPct: 40,
      descontoMensalidadePct: 40,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 5,
      redistributionMensalidadePct: 5,
    })
    expect(auto.status).toBe(201)
    C_AUTO_CODIGO = String(auto.body.codigo ?? `AUTOPROMO-${sufixo}`.toUpperCase())

    // Leitura com contadores derivados (hook readOnly da st5): nada materializado.
    const lista = await request(app.getHttpServer())
      .get(`/api/${SLUG_VITRINE_IA}/cupons`)
      .set(bearer(tokenAdmin))
      .query({ page: "1", pageSize: "100" })
    expect(lista.status, JSON.stringify(lista.body)).toBe(200)
    const itens = (lista.body as { items: Array<Record<string, unknown>> }).items
    const meu = itens.find((i) => String(i.codigo) === C1_CODIGO)
    expect(meu, "cupom C1 ausente da lista do admin").toBeDefined()
    expect(Number(meu?.usosCount)).toBe(0)
    expect(Number(meu?.saldoTotalCentavos)).toBe(0)
    expect(Number(meu?.saldoDisponivelCentavos)).toBe(0)

    // Doação de outro usuário jamais pela tela do DONO: visualizador não cria.
    const semPapel = await request(app.getHttpServer())
      .post(`/api/${SLUG_VITRINE_IA}/cupons`)
      .set(bearer(tokenDonoA))
      .send({
        codigo: `NAO${sufixo}`,
        donoUsuarioId: donoAId,
        descontoSetupPct: 1,
        descontoMensalidadePct: 1,
        redistributionSetupTipo: "fixo",
        redistributionSetupValor: 1,
        redistributionMensalidadePct: 1,
      })
    expect(semPapel.status, JSON.stringify(semPapel.body)).toBe(403)
  }, 120_000)

  // ==========================================================================
  // (a) C3 — matriz de validação pública com preview pricing-ssot
  // ==========================================================================

  it("cupons-2: validar público — valido c/ preview anual exato, inativo, expirado, invalido, auto_cupom (e-mail); entrada strict", async () => {
    const url = "/api/vitrine/cupons/validar"

    // Entrada fora do contrato (chave extra) ⇒ 400.
    const strict = await request(app.getHttpServer())
      .post(url)
      .send({ codigo: C1_CODIGO, plano: nomePlano, ciclo: "anual", valorSetup: 1 })
    expect(strict.status, JSON.stringify(strict.body)).toBe(400)

    const valido = await request(app.getHttpServer())
      .post(url)
      .send({ codigo: C1_CODIGO.toLowerCase(), plano: nomePlano, ciclo: "anual" })
    expect(valido.status, JSON.stringify(valido.body)).toBe(200)
    const corpoValido = vitrineCupomValidacaoRespostaSchema.parse(valido.body)
    expect(corpoValido.valido).toBe(true)
    expect(corpoValido.motivo).toBe("valido")
    expect(corpoValido.descontoSetupPct).toBe(50)
    expect(corpoValido.descontoMensalidadePct).toBe(50)
    expect(corpoValido.duracaoMeses).toBe(6)
    expect(corpoValido.precoSetupCentavos).toBe(SETUP_BASE_CENTAVOS)
    expect(corpoValido.precoMensalCentavos).toBe(MENSAL_BASE_CENTAVOS)
    expect(corpoValido.totalOriginalCentavos).toBe(370_000)
    expect(corpoValido.totalComDescontoCentavos).toBe(275_000)
    expect(corpoValido.descontoTotalCentavos).toBe(95_000)
    expect(corpoValido.planoPrecos).toHaveLength(12)

    // Sem contexto de plano/ciclo o preview monetário fica ausente.
    const soCodigo = await request(app.getHttpServer())
      .post(url)
      .send({ codigo: C1_CODIGO })
    expect(soCodigo.status).toBe(200)
    const corpoSoCodigo = vitrineCupomValidacaoRespostaSchema.parse(soCodigo.body)
    expect(corpoSoCodigo.valido).toBe(true)
    expect(corpoSoCodigo.planoPrecos).toBeUndefined()

    const inativo = vitrineCupomValidacaoRespostaSchema.parse(
      (await request(app.getHttpServer()).post(url).send({ codigo: C_INATIVO_CODIGO })).body,
    )
    expect(inativo.valido).toBe(false)
    expect(inativo.motivo).toBe("inativo")
    expect(inativo.descontoSetupPct).toBeNull()

    const expirado = vitrineCupomValidacaoRespostaSchema.parse(
      (await request(app.getHttpServer()).post(url).send({ codigo: C_EXPIRADO_CODIGO })).body,
    )
    expect(expirado.valido).toBe(false)
    expect(expirado.motivo).toBe("expirado")

    const invalido = vitrineCupomValidacaoRespostaSchema.parse(
      (await request(app.getHttpServer()).post(url).send({ codigo: `NAO-EXISTE-${sufixo}` })).body,
    )
    expect(invalido.valido).toBe(false)
    expect(invalido.motivo).toBe("invalido")

    // Anti-abuso no preview: e-mail == dono do cupom ⇒ auto_cupom.
    const auto = vitrineCupomValidacaoRespostaSchema.parse(
      (
        await request(app.getHttpServer())
          .post(url)
          .send({ codigo: C_AUTO_CODIGO, email: `cup_donoa_${sufixo}@exemplo.com` })
      ).body,
    )
    expect(auto.valido).toBe(false)
    expect(auto.motivo).toBe("auto_cupom")
  }, 120_000)

  // ==========================================================================
  // (b)+(c) C3/C4 — venda anual 50%/6: plano mês a mês, snapshot, cobra resto
  // ==========================================================================

  it("cupons-3: venda anual com cupom — plano_precos_meses 12 meses persistido, uso com snapshot, desconto no uso; checkout cobra SOMENTE o resto", async () => {
    const pedido = await criarPedido({
      email: "comprador-p1@exemplo.test",
      cupom: C1_CODIGO,
      ciclo: "anual",
    })
    P1_ID = pedido.id
    P1_TOKEN = pedido.token
    expect(pedido.body.cupom?.aplicado).toBe(true)
    expect(pedido.body.cupom?.motivo).toBe("valido")

    // Uso registrado com o desconto total e snapshot congelado (strict).
    const usos = await usosDoCupom(C1_ID)
    expect(usos).toHaveLength(1)
    expect(Number(usos[0]?.valorDescontadoCentavos)).toBe(95_000)
    const snapshot = vitrineCupomSnapshotRegrasSchema.parse(
      typeof usos[0]?.snapshotRegras === "string" ? JSON.parse(String(usos[0]?.snapshotRegras)) : usos[0]?.snapshotRegras,
    )
    expect(snapshot.codigo).toBe(C1_CODIGO)
    expect(snapshot.descontoSetupPct).toBe(50)
    expect(snapshot.descontoMensalidadePct).toBe(50)
    expect(snapshot.duracaoMeses).toBe(6)
    expect(snapshot.redistributionSetupTipo).toBe("percentual")
    expect(snapshot.redistributionSetupValor).toBe(10)
    expect(snapshot.redistributionMensalidadePct).toBe(20)
    expect(snapshot.redistributionMeses).toBe(3)
    USOS_P1_SNAPSHOT = snapshot

    // Checkout: parcela não-zero ⇒ PSP chamado com EXATAMENTE o resto.
    const preBefore = preaprovacoesCriadas.length
    const res = await checkout(pedido.token)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const corpo = vitrineCheckoutRespostaSchema.parse(res.body)
    expect(corpo.status).toBe("aguardando_pagamento")
    expect(corpo.checkoutUrl.startsWith("https://")).toBe(true)
    expect(preaprovacoesCriadas).toHaveLength(preBefore + 1)
    const input = preaprovacoesCriadas[preaprovacoesCriadas.length - 1]!
    expect(input.externalReference).toBe(`vitrine-pedido:${pedido.id}`)
    expect(input.firstChargeAmountInCents).toBe(275_000)
    expect(input.recurringAmountInCents).toBe(360_000)
    expect(input.currency).toBe("BRL")

    // C4: o plano mês a mês (6× metade + 6× cheio) fica PERSISTIDO no pedido no
    // checkout — contrato pronto para a tarefa de recorrência.
    const linha = await linhaPedido(pedido.id)
    expect(Number(linha?.cupomId)).toBe(C1_ID)
    const plano = vitrineCupomPlanoPrecosSchema.parse(linha?.planoPrecosMeses)
    expect(plano).toHaveLength(12)
    plano.forEach((m, i) => {
      expect(m.mes).toBe(i + 1)
      expect(m.valorOriginalCentavos).toBe(MENSAL_BASE_CENTAVOS)
      if (i < 6) {
        expect(m.descontoPct).toBe(50)
        expect(m.valorCentavos).toBe(15_000)
      } else {
        expect(m.descontoPct).toBe(0)
        expect(m.valorCentavos).toBe(MENSAL_BASE_CENTAVOS)
      }
    })

    // Acompanhamento público pelo token do comprador (st6): o bloco do cupom
    // com plano mês a mês é projetado na leitura.
    const acompanha = await request(app.getHttpServer()).get(
      `/api/vitrine/pedidos/${encodeURIComponent(P1_TOKEN)}`,
    )
    expect(acompanha.status, JSON.stringify(acompanha.body)).toBe(200)
    const achado = vitrinePedidoAcompanhamentoSchema.parse(acompanha.body)
    expect(achado.cupom?.aplicado).toBe(true)
    expect(achado.cupom?.codigo).toBe(C1_CODIGO)
    expect(achado.cupom?.planoPrecos).toHaveLength(12)

    PAGAMENTO_P1 = `pay-cupons-p1-${sufixo}`
    pagamentosStub.set(PAGAMENTO_P1, {
      id: PAGAMENTO_P1,
      status: "approved",
      externalReference: `vitrine-pedido:${pedido.id}`,
      dateApproved: isoRelativa(-10),
    })
  }, 120_000)

  function msDe(valor: unknown): number {
    return valor instanceof Date ? valor.getTime() : new Date(String(valor)).getTime()
  }

  function aproximeData(valor: unknown, alvoMs: number, tol = TOLERANCIA_DATA_MS): void {
    expect(valor, "data ausente").toBeTruthy()
    expect(Math.abs(msDe(valor) - alvoMs)).toBeLessThanOrEqual(tol)
  }

  // ==========================================================================
  // (c) snapshot congelado — editar o cupom NÃO reescreve uso antigo
  // ==========================================================================

  it("cupons-4: edição posterior do cupom não altera o snapshot do uso antigo; venda nova usa as regras novas", async () => {
    const edit = await request(app.getHttpServer())
      .put(`/api/${SLUG_VITRINE_IA}/cupons/${String(C1_ID)}`)
      .set(bearer(tokenAdmin))
      .send({ descontoSetupPct: 10 })
    expect(edit.status, JSON.stringify(edit.body)).toBe(200)

    // Uso antigo (pedido P1) permanece com 50% congelado.
    const usos = await usosDoCupom(C1_ID)
    const usoP1 = usos.find((u) => Number(u.pedidoId) === P1_ID)
    expect(usoP1, "uso do P1 sumiu após edição do cupom").toBeDefined()
    const snapshotP1 = vitrineCupomSnapshotRegrasSchema.parse(
      typeof usoP1?.snapshotRegras === "string"
        ? JSON.parse(String(usoP1?.snapshotRegras))
        : usoP1?.snapshotRegras,
    )
    expect(snapshotP1.descontoSetupPct).toBe(USOS_P1_SNAPSHOT?.descontoSetupPct)
    expect(snapshotP1.descontoSetupPct).toBe(50)
    expect(Number(usoP1?.valorDescontadoCentavos)).toBe(95_000)

    // Venda nova com o MESMO cupom usa as regras EDITADAS (setup 10%).
    const p2 = await criarPedido({
      email: "comprador-p2@exemplo.test",
      cupom: C1_CODIGO,
      ciclo: "anual",
    })
    P2_ID = p2.id
    P2_TOKEN = p2.token
    expect(p2.body.cupom?.aplicado).toBe(true)
    const usos2 = await usosDoCupom(C1_ID)
    expect(usos2).toHaveLength(2)
    const usoP2 = usos2.find((u) => Number(u.pedidoId) === P2_ID)
    const snapP2 = vitrineCupomSnapshotRegrasSchema.parse(
      typeof usoP2?.snapshotRegras === "string"
        ? JSON.parse(String(usoP2?.snapshotRegras))
        : usoP2?.snapshotRegras,
    )
    expect(snapP2.descontoSetupPct).toBe(10)
    // setup efetivo 9.000 + 6×15.000 + 6×30.000 = 279.000; desconto 370.000−279.000
    expect(Number(usoP2?.valorDescontadoCentavos)).toBe(91_000)
  }, 120_000)

  // ==========================================================================
  // (d) webhook aprovado → crédito com vesting default 30d; saldo derivado
  // ==========================================================================

  it("cupons-5: webhook aprovado gera crédito do dono (snapshot-driven) com liberado_em = venda+30d; saldo derivado; redelivery idempotente", async () => {
    const hook = await webhookPagamento(PAGAMENTO_P1)
    expect(hook.status, JSON.stringify(hook.body)).toBe(200)

    const linha = await linhaPedido(P1_ID)
    expect(linha?.status).toBe("pago")
    expect(linha?.pagamentoId).toBe(PAGAMENTO_P1)

    // Créditos do snapshot (não da linha editada): setup 10%×5.000=500;
    // mensalidade 20%×15.000=3.000. dateApproved = agora−10d ⇒ liberação
    // em agora+20d (vesting default 30).
    const creditos = await creditosDoPedido(P1_ID)
    expect(creditos).toHaveLength(2)
    const setup = creditos.find((c) => c.tipo === "setup")
    const mensal = creditos.find((c) => c.tipo === "mensalidade")
    expect(Number(setup?.valorCentavos)).toBe(500)
    expect(Number(mensal?.valorCentavos)).toBe(3_000)
    expect(setup?.status).toBe("ativo")
    expect(mensal?.status).toBe("ativo")
    expect(mensal?.origem).toBe("venda")
    // venda(dateApproved)=agora−10d + vesting default 30d ⇒ agora+20d.
    for (const c of creditos)
      aproximeData(c.liberadoEm, Date.now() + (VESTING_DEFAULT_DIAS - 10) * DIA_MS)

    // Redelivery do MESMO approved: nada novo.
    await webhookPagamento(PAGAMENTO_P1)
    expect(await creditosDoPedido(P1_ID)).toHaveLength(2)

    // Saldo ANTES do vesting: tudo a vencer, nada disponível.
    const saldo0 = await saldoApi(tokenDonoA, C1_ID)
    expect(saldo0.status, JSON.stringify(saldo0.body)).toBe(200)
    const s0 = vitrineCupomSaldoSchema.parse(saldo0.body)
    expect(s0.saldoTotalCentavos).toBe(3_500)
    expect(s0.saldoDisponivelCentavos).toBe(0)
    expect(s0.saldoAVencerCentavos).toBe(3_500)
    expect(s0.resgatesPendentesCentavos).toBe(0)
    aproximeData(s0.proximaLiberacaoEm, Date.now() + 20 * DIA_MS)


    // Avança o relógio POSITIVAMENTE (liberado_em no passado) — sem fake
    // timers, que quebrariam a subida assíncrona real do Nest/mysql2.
    await pdb
      .update(cuponsCreditos)
      .set({ liberadoEm: new Date(Date.now() - DIA_MS) })
      .where(
        and(
          eq(cuponsCreditos.cupomId, C1_ID),
          eq(cuponsCreditos.pedidoId, P1_ID),
        ),
      )
    const s1 = vitrineCupomSaldoSchema.parse((await saldoApi(tokenDonoA, C1_ID)).body)
    expect(s1.saldoTotalCentavos).toBe(3_500)
    expect(s1.saldoDisponivelCentavos).toBe(3_500)
    expect(s1.saldoAVencerCentavos).toBe(0)
    expect(s1.proximaLiberacaoEm).toBeNull()

    // Extrato detalhado (C6): lançamento por tipo, pedido gerador, liberação.
    const extrato = await request(app.getHttpServer())
      .get("/api/vitrine/cliente/cupons/extrato")
      .set(bearer(tokenDonoA))
      .query({ cupomId: String(C1_ID) })
    expect(extrato.status, JSON.stringify(extrato.body)).toBe(200)
    const ext = vitrineCupomExtratoSchema.parse(extrato.body)
    expect(ext.itens).toHaveLength(2)
    for (const item of ext.itens) {
      expect(Number(item.pedidoId)).toBe(P1_ID)
      expect(item.codigoCupom).toBe(C1_CODIGO)
      expect(item.origem).toBe("venda")
      expect(item.status).toBe("ativo")
      aproximeData(item.liberadoEm, Date.now() - DIA_MS)
    }

    // Minha lista com contadores derivados: 2 usos (P1+P2), saldo materializado só no extrato.
    const minha = await request(app.getHttpServer())
      .get("/api/vitrine/cliente/cupons")
      .set(bearer(tokenDonoA))
    expect(minha.status, JSON.stringify(minha.body)).toBe(200)
    const lista = vitrineCupomMinhaListaSchema.parse(minha.body)
    const itemC1 = lista.itens.find((i) => Number(i.cupomId) === C1_ID)
    expect(itemC1, "C1 ausente da área do dono").toBeDefined()
    expect(Number(itemC1?.usosCount)).toBe(2)
    expect(Number(itemC1?.saldoTotalCentavos)).toBe(3_500)
    expect(Number(itemC1?.saldoDisponivelCentavos)).toBe(3_500)
  }, 120_000)

  // ==========================================================================
  // (b) parcela TOTAL zero ⇒ PSP nunca chamado; venda paga + kick direto
  // ==========================================================================

  it("cupons-6: cupom 100% (parcela zero) pula o PSP e registra venda paga origem 'cupom'; setup 100% + mensalidade parcial cobra só o resto", async () => {
    const zero = await criarCupomAdmin(`ZERO-${sufixo}`, {
      descontoSetupPct: 100,
      descontoMensalidadePct: 100,
      duracaoMeses: 12,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 10,
      redistributionMensalidadePct: 20,
    })
    expect(zero.status).toBe(201)
    C_ZERO_CODIGO = String(zero.body.codigo)

    const pz = await criarPedido({
      email: "comprador-pz@exemplo.test",
      cupom: C_ZERO_CODIGO,
      ciclo: "mensal",
    })
    expect(pz.body.cupom?.aplicado).toBe(true)

    const clientesAntes = clientesCriados.length
    const preAntes = preaprovacoesCriadas.length
    const res = await checkout(pz.token)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const corpo = vitrineCheckoutCupomPagoRespostaSchema.parse(res.body)
    expect(corpo.status).toBe("pago")
    expect(corpo.vendaPagaPorCupom).toBe(true)
    expect(corpo.origemPagamento).toBe("cupom")
    // PSP NUNCA chamado (spy por marcador de contadores).
    expect(clientesCriados).toHaveLength(clientesAntes)
    expect(preaprovacoesCriadas).toHaveLength(preAntes)

    const paga = await linhaPedido(pz.id)
    expect(paga?.status).toBe("pago")
    expect(paga?.origemPagamento).toBe("cupom")
    expect(Number(paga?.cupomId)).toBe(zero.id)
    // C4: plano mês a mês persistido no checkout (antes de marcar pago) —
    // mensal com duracaoMeses=12 linhas, todas zeradas (contrato da recorrência).
    const planoZ = vitrineCupomPlanoPrecosSchema.parse(paga?.planoPrecosMeses)
    expect(planoZ).toHaveLength(12)
    for (const m of planoZ) {
      expect(m.descontoPct).toBe(100)
      expect(m.valorCentavos).toBe(0)
      expect(m.valorOriginalCentavos).toBe(MENSAL_BASE_CENTAVOS)
    }
    // Provisionamento direto: kick do worker capturado (zero rede).
    expect(kicksWorker).toContain(pz.id)
    // Receita efetiva zero ⇒ nenhum crédito (decisão de produto, não bug).
    expect(await creditosDoPedido(pz.id)).toHaveLength(0)

    // Setup 100% + mensalidade parcial ⇒ parcela NÃO-zero cobra somente o resto.
    const parc = await criarCupomAdmin(`PARC-${sufixo}`, {
      descontoSetupPct: 100,
      descontoMensalidadePct: 20,
      duracaoMeses: 2,
      redistributionSetupTipo: "fixo",
      redistributionSetupValor: 1_000,
      redistributionMensalidadePct: 10,
    })
    expect(parc.status).toBe(201)
    const pz2 = await criarPedido({
      email: "comprador-pz2@exemplo.test",
      cupom: String(parc.body.codigo),
      ciclo: "mensal",
    })
    const res2 = await checkout(pz2.token)
    expect(res2.status, JSON.stringify(res2.body)).toBe(201)
    const corpo2 = vitrineCheckoutRespostaSchema.parse(res2.body)
    expect(corpo2.status).toBe("aguardando_pagamento")
    // C4 (mensal parcial): 2 linhas efetivas de 24.000 (setup 100% + 20% off).
    const linhaZ2 = await linhaPedido(pz2.id)
    const planoZ2 = vitrineCupomPlanoPrecosSchema.parse(linhaZ2?.planoPrecosMeses)
    expect(planoZ2.map((m) => m.valorCentavos)).toEqual([24_000, 24_000])
    const inputZ2 = preaprovacoesCriadas.at(-1)!
    expect(inputZ2.firstChargeAmountInCents).toBe(24_000) // implantação zero + mês 1 com 20% off
    expect(inputZ2.externalReference).toBe(`vitrine-pedido:${pz2.id}`)
    const usosParc = await usosDoCupom(parc.id)
    expect(Number(usosParc[0]?.valorDescontadoCentavos)).toBe(16_000) // 10.000 setup + 6.000 mês
  }, 120_000)

  // ==========================================================================
  // (a) esgotado (max_usos) — nunca bloqueia a compra
  // ==========================================================================

  it("cupons-7: max_usos=1 — segundo pedido segue criado, cupom não aplicado, motivo esgotado", async () => {
    const px1 = await criarPedido({
      email: "comprador-esg1@exemplo.test",
      cupom: C_ESGOTADO_CODIGO,
      ciclo: "mensal",
    })
    expect(px1.body.cupom?.aplicado).toBe(true)
    expect(await usosDoCupom(C_ESG_ID)).toHaveLength(1)

    const px2 = await criarPedido({
      email: "comprador-esg2@exemplo.test",
      cupom: C_ESGOTADO_CODIGO,
      ciclo: "mensal",
    })
    // Compra NUNCA bloqueada: 201 sem copom aplicado.
    expect(px2.body.cupom?.aplicado).toBe(false)
    expect(px2.body.cupom?.motivo).toBe("esgotado")
    const linha = await linhaPedido(px2.id)
    expect(linha?.cupomId ?? null).toBeNull()
    expect(await usosDoCupom(C_ESG_ID)).toHaveLength(1)

    // Preview público também reporta esgotado.
    const v = await request(app.getHttpServer())
      .post("/api/vitrine/cupons/validar")
      .send({ codigo: C_ESGOTADO_CODIGO })
    expect(vitrineCupomValidacaoRespostaSchema.parse(v.body).motivo).toBe("esgotado")
  }, 120_000)

  // ==========================================================================
  // (d) auto-cupom barrado nos DOIS canais (e-mail no ato; usuario_id no checkout)
  // ==========================================================================

  it("cupons-8: anti-abuso — e-mail do dono no pedido (motivo auto_cupom, sem uso) e vínculo usuario_id tardio barrado no checkout", async () => {
    const pauto = await criarPedido({
      email: emailDonoA,
      cupom: C_AUTO_CODIGO,
      ciclo: "mensal",
    })
    expect(pauto.body.cupom?.aplicado).toBe(false)
    expect(pauto.body.cupom?.motivo).toBe("auto_cupom")
    const auto = await linhaCupomPorCodigo(C_AUTO_CODIGO)
    if (!auto) throw new Error("cupom auto sumiu")
    expect(await usosDoCupom(Number(auto.id))).toHaveLength(0)

    // Canal usuario_id: vínculo lazy criado DEPOIS da venda (vitrine-pedidos
    // pode associar o usuário autenticado ao pedido). Checkout revalida.
    await pdb.update(pedidos).set({ usuarioId: donoAId }).where(eq(pedidos.id, P2_ID))
    const preAntes = preaprovacoesCriadas.length
    const res = await checkout(P2_TOKEN)
    expect(res.status, JSON.stringify(res.body)).toBe(403)
    expect(JSON.stringify(res.body)).toMatch(/cupom/i)
    expect(preaprovacoesCriadas).toHaveLength(preAntes)
    // E o snapshot do P2 continua intocado pela recusa.
    expect((await linhaPedido(P2_ID))?.status).toBe("criado")
  }, 120_000)

  // ==========================================================================
  // (d)+(e) env de vesting respeitada; webhook de estorno cancela créditos
  // ==========================================================================

  it("cupons-9: VITRINE_CUPOM_VESTING_DIAS=5 muda liberado_em; refund do webhook cancela os créditos e redelivery é idempotente", async () => {
    const c2 = await criarCupomAdmin(`CAMB-${sufixo}`, {
      descontoSetupPct: 50,
      descontoMensalidadePct: 50,
      duracaoMeses: 6,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 10,
      redistributionMensalidadePct: 20,
    })
    expect(c2.status).toBe(201)
    C2_ID = c2.id
    C2_CODIGO = String(c2.body.codigo)

    process.env.VITRINE_CUPOM_VESTING_DIAS = "5"
    try {
      const p4 = await criarPedido({
        email: "comprador-p4@exemplo.test",
        cupom: C2_CODIGO,
        ciclo: "anual",
      })
      expect(p4.body.cupom?.aplicado).toBe(true)
      const resChk = await checkout(p4.token)
      expect(resChk.status).toBe(201)
      PAGAMENTO_P4 = `pay-cupons-p4-${sufixo}`
      pagamentosStub.set(PAGAMENTO_P4, {
        id: PAGAMENTO_P4,
        status: "approved",
        externalReference: `vitrine-pedido:${p4.id}`,
        dateApproved: isoRelativa(0),
      })
      expect((await webhookPagamento(PAGAMENTO_P4)).status).toBe(200)

      // Vesting por env: venda agora ⇒ liberação em agora+5d (não 30).
      const creditos = await creditosDoPedido(p4.id)
      expect(creditos).toHaveLength(2)
      for (const c of creditos) {
        expect(c.status).toBe("ativo")
        aproximeData(c.liberadoEm, Date.now() + 5 * DIA_MS)
      }
      const s0 = vitrineCupomSaldoSchema.parse((await saldoApi(tokenDonoA, C2_ID)).body)
      expect(s0.saldoTotalCentavos).toBe(3_500)
      expect(s0.saldoDisponivelCentavos).toBe(0) // ainda em vesting
      expect(s0.saldoAVencerCentavos).toBe(3_500)

      // Estorno confirmado no PSP: reconfirmação via getPayment + cancelamento.
      pagamentosStub.set(PAGAMENTO_P4, {
        id: PAGAMENTO_P4,
        status: "refunded",
        externalReference: `vitrine-pedido:${p4.id}`,
        dateApproved: isoRelativa(0),
      })
      const refund = await webhookPagamento(PAGAMENTO_P4, "payment.refunded")
      expect(refund.status, JSON.stringify(refund.body)).toBe(200)

      const cancelados = await creditosDoPedido(p4.id)
      expect(cancelados).toHaveLength(2)
      for (const c of cancelados) {
        expect(c.status).toBe("cancelado")
        expect(String(c.motivoCancelamento)).toMatch(/storno/i)
      }
      const s1 = vitrineCupomSaldoSchema.parse((await saldoApi(tokenDonoA, C2_ID)).body)
      expect(s1.saldoTotalCentavos).toBe(0)
      expect(s1.saldoDisponivelCentavos).toBe(0)

      // Redelivery do refund: mesmo resultado, nenhuma linha nova.
      await webhookPagamento(PAGAMENTO_P4, "payment.refunded")
      expect(await creditosDoPedido(p4.id)).toHaveLength(2)
    } finally {
      delete process.env.VITRINE_CUPOM_VESTING_DIAS
    }
  }, 180_000)

  // ==========================================================================
  // (e) ação admin de estorno — admin-only, strict, identidade do token
  // ==========================================================================

  it("cupons-10: estorno via admin cancela créditos liberados; não-admin 403; chaves extras 400; repetição não cancela de novo", async () => {
    const cEst = await criarCupomAdmin(`ESTORNO-${sufixo}`, {
      descontoSetupPct: 50,
      descontoMensalidadePct: 50,
      duracaoMeses: 6,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 10,
      redistributionMensalidadePct: 20,
    })
    expect(cEst.status).toBe(201)
    C_EST_ID = cEst.id
    C_EST_CODIGO = String(cEst.body.codigo)

    const p5 = await criarPedido({
      email: "comprador-p5@exemplo.test",
      cupom: C_EST_CODIGO,
      ciclo: "anual",
    })
    const chk = await checkout(p5.token)
    expect(chk.status).toBe(201)
    PAGAMENTO_P5 = `pay-cupons-p5-${sufixo}`
    pagamentosStub.set(PAGAMENTO_P5, {
      id: PAGAMENTO_P5,
      status: "approved",
      externalReference: `vitrine-pedido:${p5.id}`,
      dateApproved: isoRelativa(-40), // vesting default 30d ⇒ já liberado
    })
    expect((await webhookPagamento(PAGAMENTO_P5)).status).toBe(200)

    const sAntes = vitrineCupomSaldoSchema.parse((await saldoApi(tokenDonoA, C_EST_ID)).body)
    expect(sAntes.saldoDisponivelCentavos).toBe(3_500)

    // Guard: visualizador (dono) não estorna.
    const semPapel = await request(app.getHttpServer())
      .post(`/api/vitrine/admin/pedidos/${String(p5.id)}/estorno`)
      .set(bearer(tokenDonoA))
      .send({})
    expect(semPapel.status).toBe(403)

    // Contrato strict do corpo.
    const foraContrato = await request(app.getHttpServer())
      .post(`/api/vitrine/admin/pedidos/${String(p5.id)}/estorno`)
      .set(bearer(tokenAdmin))
      .send({ motivo: "teste", valorEstornado: 1 })
    expect(foraContrato.status).toBe(400)

    const estorno = await request(app.getHttpServer())
      .post(`/api/vitrine/admin/pedidos/${String(p5.id)}/estorno`)
      .set(bearer(tokenAdmin))
      .send({ motivo: "Desistência atendida pelo suporte" })
    expect(estorno.status, JSON.stringify(estorno.body)).toBe(200)
    expect(estorno.body.ok).toBe(true)
    expect(Number(estorno.body.cancelados)).toBe(2)
    // Identidade SEMPRE do token (C8): motivo auditado com o usuário logado.
    expect(String(estorno.body.motivo)).toMatch(/Desistência atendida pelo suporte/)

    for (const c of await creditosDoPedido(p5.id)) expect(c.status).toBe("cancelado")
    const sDepois = vitrineCupomSaldoSchema.parse((await saldoApi(tokenDonoA, C_EST_ID)).body)
    expect(sDepois.saldoTotalCentavos).toBe(0)

    // Repetição: nada ativo para cancelar (idempotência da ação).
    const deNovo = await request(app.getHttpServer())
      .post(`/api/vitrine/admin/pedidos/${String(p5.id)}/estorno`)
      .set(bearer(tokenAdmin))
      .send({ motivo: "repetição" })
    expect(deNovo.status).toBe(200)
    expect(Number(deNovo.body.cancelados)).toBe(0)
  }, 180_000)

  // ==========================================================================
  // (f) resgate — pendente→aprovado→pago com comprovante; recusa; saldo; corrida
  // ==========================================================================

  it("cupons-11: resgate completo — PIX editável, saldo, corrida serializada, fila admin, aprovar/marcar-pago com asset, recusa sem débito", async () => {
    const cRes = await criarCupomAdmin(`RESGATE-${sufixo}`, {
      descontoSetupPct: 50,
      descontoMensalidadePct: 50,
      duracaoMeses: 6,
      redistributionSetupTipo: "percentual",
      redistributionSetupValor: 10,
      redistributionMensalidadePct: 20,
    })
    expect(cRes.status).toBe(201)
    C_RES_ID = cRes.id

    // Ledger do dono (créditos já vestados; venda simulada pelo pedido P1).
    const lib = new Date(Date.now() - DIA_MS)
    await pdb.insert(cuponsCreditos).values([
      {
        cupomId: C_RES_ID,
        pedidoId: P1_ID,
        tipo: "setup",
        valorCentavos: 5_000,
        origem: "venda",
        status: "ativo",
        liberadoEm: lib,
      },
      {
        cupomId: C_RES_ID,
        pedidoId: P1_ID,
        tipo: "mensalidade",
        mesReferencia: 1,
        valorCentavos: 3_000,
        origem: "venda",
        status: "ativo",
        liberadoEm: lib,
      },
    ])

    const s0 = vitrineCupomSaldoSchema.parse((await saldoApi(tokenDonoA, C_RES_ID)).body)
    expect(s0.saldoTotalCentavos).toBe(8_000)
    expect(s0.saldoDisponivelCentavos).toBe(8_000)

    // Chave PIX: formato básico validado; strict no corpo.
    const pixRuim = await request(app.getHttpServer())
      .put(`/api/vitrine/cliente/cupons/${String(C_RES_ID)}/chave-pix`)
      .set(bearer(tokenDonoA))
      .send({ chavePix: "123" })
    expect(pixRuim.status).toBe(400)
    const pixFora = await request(app.getHttpServer())
      .put(`/api/vitrine/cliente/cupons/${String(C_RES_ID)}/chave-pix`)
      .set(bearer(tokenDonoA))
      .send({ chavePix: "br.gov.bcb.pix", valorExtra: 1 })
    expect(pixFora.status).toBe(400)
    const pixOk = await request(app.getHttpServer())
      .put(`/api/vitrine/cliente/cupons/${String(C_RES_ID)}/chave-pix`)
      .set(bearer(tokenDonoA))
      .send({ chavePix: "br.gov.bcb.pix" })
    expect(pixOk.status, JSON.stringify(pixOk.body)).toBe(200)

    // Resgate sem PIX cadastrado é barrado — cria em cupom separado? Não:
    // validação é por cupom, e a chave já está posta. Contrato strict:
    const resgateFora = await request(app.getHttpServer())
      .post("/api/vitrine/cliente/cupons/resgates")
      .set(bearer(tokenDonoA))
      .send({ cupomId: C_RES_ID, valorCentavos: 1_000, operadorId: 999 })
    expect(resgateFora.status, JSON.stringify(resgateFora.body)).toBe(400)

    // Acima do saldo ⇒ 400.
    const acima = await request(app.getHttpServer())
      .post("/api/vitrine/cliente/cupons/resgates")
      .set(bearer(tokenDonoA))
      .send({ cupomId: C_RES_ID, valorCentavos: 999_999 })
    expect(acima.status).toBe(400)

    // R1 válido (6.000 de 8.000).
    const r1res = await request(app.getHttpServer())
      .post("/api/vitrine/cliente/cupons/resgates")
      .set(bearer(tokenDonoA))
      .send({ cupomId: C_RES_ID, valorCentavos: 6_000 })
    expect(r1res.status, JSON.stringify(r1res.body)).toBe(201)
    const r1 = vitrineCupomResgateItemSchema.parse(r1res.body)
    expect(r1.status).toBe("pendente")
    expect(Number(r1.valorCentavos)).toBe(6_000)
    RESGATE_PAGO_ID = Number(r1.resgateId)

    // Corrida: restam 2.000; dois POSTs de 1.500 simultâneos ⇒ FOR UPDATE
    // serializa e exatamente UM passa (o outro é barrado pelo re-check).
    const corrida = await Promise.all([
      request(app.getHttpServer())
        .post("/api/vitrine/cliente/cupons/resgates")
        .set(bearer(tokenDonoA))
        .send({ cupomId: C_RES_ID, valorCentavos: 1_500 }),
      request(app.getHttpServer())
        .post("/api/vitrine/cliente/cupons/resgates")
        .set(bearer(tokenDonoA))
        .send({ cupomId: C_RES_ID, valorCentavos: 1_500 }),
    ])
    const codigos = corrida.map((r) => r.status).sort()
    expect(codigos).toEqual([201, 400])
    const vencedor = corrida.find((r) => r.status === 201)!
    const resgateVencedor = vitrineCupomResgateItemSchema.parse(vencedor.body)
    RESGATE_RECUSADO_ID = Number(resgateVencedor.resgateId)

    // Fila do admin: só pendentes, estrita no contrato.
    const fila = await request(app.getHttpServer())
      .get("/api/vitrine/admin/cupons/resgates")
      .set(bearer(tokenAdmin))
      .query({ status: "pendente", page: "1", pageSize: "50" })
    expect(fila.status, JSON.stringify(fila.body)).toBe(200)
    const filaCorpo = vitrineCupomResgateFilaSchema.parse(fila.body)
    const idsFila = filaCorpo.itens.map((i) => Number(i.resgateId))
    expect(idsFila).toContain(RESGATE_PAGO_ID)
    expect(idsFila).toContain(RESGATE_RECUSADO_ID)

    // Transições: dono não aprova; admin aprova com operador do TOKEN.
    const aprovarProibido = await request(app.getHttpServer())
      .post("/api/vitrine/admin/cupons/resgates/aprovar")
      .set(bearer(tokenDonoA))
      .send({ resgateId: RESGATE_PAGO_ID })
    expect(aprovarProibido.status).toBe(403)
    const aprovarFora = await request(app.getHttpServer())
      .post("/api/vitrine/admin/cupons/resgates/aprovar")
      .set(bearer(tokenAdmin))
      .send({ resgateId: RESGATE_PAGO_ID, operadorId: 4242 })
    expect(aprovarFora.status).toBe(400)
    const aprovar = await request(app.getHttpServer())
      .post("/api/vitrine/admin/cupons/resgates/aprovar")
      .set(bearer(tokenAdmin))
      .send({ resgateId: RESGATE_PAGO_ID })
    expect(aprovar.status, JSON.stringify(aprovar.body)).toBe(200)
    const aprovado = vitrineCupomResgateItemSchema.parse(aprovar.body)
    expect(aprovado.status).toBe("aprovado")
    // Identidade do token, nunca do payload forjado (C8):
    expect(Number(aprovado.aprovadoPor)).toBe(adminVitrineId)

    // Comprovante via módulo de assets (admin faz o PIX manual e anexa).
    // (url, hash, origem) são campos DE FLUXO — o endpoint CRUD os rejeita por
    // design (transições pertencem ao backend). O E2E semeia a linha já no
    // estado pós-upload no database físico do projeto (mesmo banco que o
    // serviço valida ao anexar o comprovante).
    const hashComprovante = Buffer.from(`comprovante-${sufixo}`, "utf8")
      .toString("hex")
      .padEnd(64, "0")
      .slice(0, 64)
    await pdb
      .insert(assets)
      .values({
        tipo: "outro",
        url: `comprovantes-e2e/${sufixo}/pix-resgate.png`,
        hash: hashComprovante,
        origem: "upload",
        tema: "comprovante resgate e2e",
        mimeType: "image/png",
        nomeOriginal: "pix-resgate.png",
        byteSize: 4242,
      })
    const [linhaAsset] = (await pdb
      .select({ id: assets.id })
      .from(assets)
      .where(eq(assets.url, `comprovantes-e2e/${sufixo}/pix-resgate.png`))
      .limit(1)) as unknown as Array<{ id: number }>
    ASSET_COMPROVANTE_ID = Number(linhaAsset?.id ?? 0)
    expect(ASSET_COMPROVANTE_ID > 0).toBe(true)
    assetIds.push(ASSET_COMPROVANTE_ID)

    const pagoRes = await request(app.getHttpServer())
      .post("/api/vitrine/admin/cupons/resgates/marcar-pago")
      .set(bearer(tokenAdmin))
      .send({ resgateId: RESGATE_PAGO_ID, assetComprovanteId: ASSET_COMPROVANTE_ID })
    expect(pagoRes.status, JSON.stringify(pagoRes.body)).toBe(200)
    const pago = vitrineCupomResgateItemSchema.parse(pagoRes.body)
    expect(pago.status).toBe("pago")
    expect(Number(pago.comprovanteAssetId)).toBe(ASSET_COMPROVANTE_ID)

    // Recusa com motivo (mín. 3 caracteres) — NÃO debita o saldo.
    const recusaCurta = await request(app.getHttpServer())
      .post("/api/vitrine/admin/cupons/resgates/recusar")
      .set(bearer(tokenAdmin))
      .send({ resgateId: RESGATE_RECUSADO_ID, motivo: "ab" })
    expect(recusaCurta.status).toBe(400)
    const recusa = await request(app.getHttpServer())
      .post("/api/vitrine/admin/cupons/resgates/recusar")
      .set(bearer(tokenAdmin))
      .send({ resgateId: RESGATE_RECUSADO_ID, motivo: "Dados insuficientes para o PIX" })
    expect(recusa.status, JSON.stringify(recusa.body)).toBe(200)
    expect(vitrineCupomResgateItemSchema.parse(recusa.body).status).toBe("recusado")

    // Transições inválidas: a máquina de estados responde 409 CONFLICT para
    // estado inesperado (regra do serviço st5 — aprovado já pago não re-
    // aprova; recusado não vira pago). 400 fica reservado ao contrato strict.
    expect(
      (
        await request(app.getHttpServer())
          .post("/api/vitrine/admin/cupons/resgates/aprovar")
          .set(bearer(tokenAdmin))
          .send({ resgateId: RESGATE_PAGO_ID })
      ).status,
    ).toBe(409)
    expect(
      (
        await request(app.getHttpServer())
          .post("/api/vitrine/admin/cupons/resgates/marcar-pago")
          .set(bearer(tokenAdmin))
          .send({ resgateId: RESGATE_RECUSADO_ID, assetComprovanteId: ASSET_COMPROVANTE_ID })
      ).status,
    ).toBe(409)

    // Visão do dono: histórico com valor/data/status/comprovante.
    const hist = await request(app.getHttpServer())
      .get("/api/vitrine/cliente/cupons/resgates")
      .set(bearer(tokenDonoA))
    expect(hist.status, JSON.stringify(hist.body)).toBe(200)
    const historico = vitrineCupomResgateHistoricoSchema.parse(hist.body)
    const itemPago = historico.itens.find((i) => Number(i.resgateId) === RESGATE_PAGO_ID)
    expect(itemPago, "resgate pago ausente do histórico do dono").toBeDefined()
    expect(itemPago?.status).toBe("pago")
    expect(Number(itemPago?.comprovanteAssetId)).toBe(ASSET_COMPROVANTE_ID)
    expect(itemPago?.solicitadoEm).toBeTruthy()
    const itemRecusado = historico.itens.find(
      (i) => Number(i.resgateId) === RESGATE_RECUSADO_ID,
    )
    expect(itemRecusado?.status).toBe("recusado")
    expect(String(itemRecusado?.motivoRecusa)).toMatch(/Dados insuficientes/)

    // Saldo final (fórmula derivada vigente, st5): total = créditos ativos −
    // débitos de resgates {pendente,aprovado,pago}; `recusado` NÃO debita.
    // 8.000 ativos − 6.000 pagos = 2.000 (o recusado de 1.500 fica de fora).
    const sFim = vitrineCupomSaldoSchema.parse((await saldoApi(tokenDonoA, C_RES_ID)).body)
    expect(sFim.saldoTotalCentavos).toBe(2_000)
    expect(sFim.resgatesPendentesCentavos).toBe(0)
    expect(sFim.saldoDisponivelCentavos).toBe(2_000)

    // Fila vazia de pendentes depois das transições.
    const filaFim = vitrineCupomResgateFilaSchema.parse(
      (
        await request(app.getHttpServer())
          .get("/api/vitrine/admin/cupons/resgates")
          .set(bearer(tokenAdmin))
          .query({ status: "pendente" })
      ).body,
    )
    expect(filaFim.itens.map((i) => Number(i.resgateId))).not.toContain(RESGATE_PAGO_ID)
  }, 240_000)

  // ==========================================================================
  // (g)+(p) isolamento projeto_<id> e alcance por papel/token
  // ==========================================================================

  it("cupons-12: isolamento — dono B não alcança cupons de A; admin de outro projeto não alcança a vitrine; database projeto_<id> físico", async () => {
    const cB = await criarCupomAdmin(`DONOB-${sufixo}`, {
      donoUsuarioId: donoBId,
      descontoSetupPct: 5,
      descontoMensalidadePct: 5,
      redistributionSetupTipo: "fixo",
      redistributionSetupValor: 500,
      redistributionMensalidadePct: 5,
    })
    expect(cB.status).toBe(201)
    C_B_ID = cB.id
    C_B_CODIGO = String(cB.body.codigo)
    // O codigo devolvido (normalizado MAIUSCULO pelo hook do escopo) resolve a
    // linha no banco do projeto — prova de leitura pelo contrato, não por id.
    const linhaB = await linhaCupomPorCodigo(C_B_CODIGO)
    expect(Number(linhaB?.id)).toBe(C_B_ID)
    expect(Number(linhaB?.donoUsuarioId)).toBe(donoBId)

    // Cada dono vê apenas os próprios cupons (roleFilter/ownership).
    const listaA = vitrineCupomMinhaListaSchema.parse(
      (await request(app.getHttpServer()).get("/api/vitrine/cliente/cupons").set(bearer(tokenDonoA))).body,
    )
    const listaB = vitrineCupomMinhaListaSchema.parse(
      (await request(app.getHttpServer()).get("/api/vitrine/cliente/cupons").set(bearer(tokenDonoB))).body,
    )
    expect(listaA.itens.map((i) => Number(i.cupomId))).not.toContain(C_B_ID)
    expect(listaA.itens.map((i) => Number(i.cupomId))).toContain(C1_ID)
    expect(listaB.itens.map((i) => Number(i.cupomId))).toEqual([C_B_ID])

    // Endpoints do dono com cupom de OUTRO dono ⇒ 404 (nunca vazamento).
    expect((await saldoApi(tokenDonoB, C1_ID)).status).toBe(404)
    expect(
      (
        await request(app.getHttpServer())
          .put(`/api/vitrine/cliente/cupons/${String(C1_ID)}/chave-pix`)
          .set(bearer(tokenDonoB))
          .send({ chavePix: "br.gov.bcb.pix" })
      ).status,
    ).toBe(404)
    expect(
      (
        await request(app.getHttpServer())
          .post("/api/vitrine/cliente/cupons/resgates")
          .set(bearer(tokenDonoB))
          .send({ cupomId: C1_ID, valorCentavos: 100 })
      ).status,
    ).toBe(404)
    // Extrato também respeita a posse.
    expect(
      (
        await request(app.getHttpServer())
          .get("/api/vitrine/cliente/cupons/extrato")
          .set(bearer(tokenDonoB))
          .query({ cupomId: String(C1_ID) })
      ).status,
    ).toBe(404)

    // Admin de OUTRO projeto: nem o CRUD escopado nem a fila admin da vitrine.
    const crudOutro = await request(app.getHttpServer())
      .get(`/api/${SLUG_VITRINE_IA}/cupons`)
      .set(bearer(tokenOutroProjeto))
    expect([403, 404]).toContain(crudOutro.status)
    const filaOutro = await request(app.getHttpServer())
      .get("/api/vitrine/admin/cupons/resgates")
      .set(bearer(tokenOutroProjeto))
    expect([403, 404]).toContain(filaOutro.status)
    const estornoOutro = await request(app.getHttpServer())
      .post(`/api/vitrine/admin/pedidos/${String(P1_ID)}/estorno`)
      .set(bearer(tokenOutroProjeto))
      .send({ motivo: "tentativa cross-projeto" })
    expect([403, 404]).toContain(estornoOutro.status)

    // Isolamento físico: o database do projeto NÃO é o core, e o core não tem
    // nenhuma tabela de cupons (tudo vive em projeto_<id>).
    function linhasDaExecucao(resultado: unknown): Array<Record<string, unknown>> {
      if (Array.isArray(resultado) && Array.isArray(resultado[0])) {
        return resultado[0] as Array<Record<string, unknown>>
      }
      return resultado as Array<Record<string, unknown>>
    }
    const dbCore = linhasDaExecucao(await coreDb.execute(sql`SELECT DATABASE() AS db`)).at(0)
    const dbProj = linhasDaExecucao(await pdb.execute(sql`SELECT DATABASE() AS db`)).at(0)
    const nomeCore = String(dbCore?.db ?? "")
    const nomeProj = String(dbProj?.db ?? "")
    expect(nomeCore).toBeTruthy()
    expect(nomeProj).toBeTruthy()
    expect(nomeProj).not.toBe(nomeCore)
    expect(nomeProj).toMatch(/projeto/i)
    const tabelasCore = linhasDaExecucao(
      await coreDb.execute(
        sql`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('cupons','cupons_usos','cupons_creditos','cupons_resgates')`,
      ),
    ).at(0)
    expect(Number(tabelasCore?.n)).toBe(0)
    const tabelasProj = linhasDaExecucao(
      await pdb.execute(
        sql`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('cupons','cupons_usos','cupons_creditos','cupons_resgates')`,
      ),
    ).at(0)
    expect(Number(tabelasProj?.n)).toBe(4)
    void outroProjetoSlug
  }, 180_000)
})
