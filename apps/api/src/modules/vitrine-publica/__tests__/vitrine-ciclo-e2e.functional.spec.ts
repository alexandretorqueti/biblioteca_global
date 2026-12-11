// @vitest-environment node
/**
 * SUÍTE E2E DO CICLO COMPLETO DA VITRINE IA (macro #10, posição 10/11 —
 * subtarefa 4; REQ-NF-001/002/003). Orquestra o ciclo real em sandbox —
 * criar pedido (API pública) → checkout → webhook 1ª transição →
 * provisionando (worker) → entregue — sobre Nest bootado + MySQL real do
 * projeto `vitrine-ia-loja-de-atendentes-virtuais` + disco, com os DOIS
 * tokens de transporte externos forjados (`PSP_BILLING_GATEWAY`,
 * `OPENCLAW_CONSOLE_TRANSPORTE`) e a BRIDGE do Forjador forjada
 * (`ForjadorBridgeService`): nenhuma chamada de rede real sai do processo,
 * mas toda a lógica de serviço/persistência exercitada é a real. No padrão
 * de `gestao-tarefas-global-fluxo-e2e.functional.spec` (excluída do
 * `npm test`; rodar separadamente).
 *
 * A cadeia de personalidade é a de PRODUÇÃO, SEM forja do transporte (D3 —
 * 2026-12-07): `VitrinePersonalidadeService` → `PersonalidadeForjadorAdapter`
 * (binding padrão do módulo, nenhum override injetado por esta spec) →
 * `ForjadorService` real, que persiste a persona em `core.personas_forjadas`.
 * A ÚNICA costura forjada é a `ForjadorBridge` (sessão/console do agente
 * `definicao-personalidade-agentes`): `resolveSession` devolve sessão nova,
 * `send` captura o prompt, `describe` devolve status 'idle' e `history`
 * devolve a mensagem do agente com os três blocos delimitados
 * (`<<<SOUL.md>>>` / `<<<IDENTITY.md>>>` / `<<<AGENTS.md>>>`) que o parser
 * determinístico do adapter converte em payload v1. O request ao Forjador é
 * capturado por `vi.spyOn` PASS-THROUGH em `ForjadorService.forjarPersona`
 * (sem `mockImplementation`): `correlationId`, `tenantSlug`, descrição
 * composta (nome do negócio + descrição + texto livre) e arquivos são
 * assertados sobre a chamada real.
 *
 * Cobertura por critério de aceite:
 * 1. e2e criado→pago→provisionado→entregue: cada GET de acompanhamento
 *    reflete o status da etapa; link_agente/script_embed carimbados no pedido
 *    e no agente (barreira strict do acompanhamento mantém os entregas fora
 *    da resposta pública — prova de que o contrato não vaza internos);
 * 2. webhook duplicado NÃO re-dispara ingest nem provisionamento
 *    (`duplicate: true`, contadores de kick e do spy do ingest congelados);
 * 3. saída fora do contrato do provedor de personalidade (blocos do Forjador
 *    válidos para `parseForjadorResponse`, mas IDENTITY.md sem rótulo de nome
 *    → `PersonalidadeContratoError` no parser do adapter) → retry com backoff
 *    exponencial (deadlines 120s → 240s no mapa interno + logs correlacionados)
 *    e, esgotadas as tentativas, pedido `falha` + agente `falha` + alerta
 *    PERSISTIDO em `alertas_falha` (subtarefa 2) + sender chamado exatamente
 *    uma vez; alerta visível à Global via GET `/api/vitrine/admin/alertas`;
 * 4. rastreabilidade pedido↔agente em todas as camadas: linha única em
 *    `agentes_provisionados` por pedido (UNIQUE), nome/workspace do agente no
 *    console carregando o id do pedido, `correlationId`/`tenantSlug` do
 *    request ao Forjador, AGENTS.md/MEMORY.md do agente com o número do pedido,
 *    carimbo `pedidos.linkAgente` e logs do worker citando pedido+agente;
 * 5. esteira de LGPD (subtarefa 1) no caminho feliz: export → retifica →
 *    elimina sobre o pedido entregue, com auditoria core `tipoDado='pedido'`
 *    e anonimização em cascata (pedido/documentos/agente + remoção dos
 *    entregáveis);
 * 6. acesso cruzado: token do pedido B jamais alcança dados do A (404 para
 *    tokens bem-formados não emitidos em acompanhar/checkout/LGPD);
 * 7. e-mails de pedido (tarefa 1158 — subtarefa 3): contagem exata por spy no
 *    serviço de e-mail ao longo do ciclo inteiro — criação→1 confirmação, 1
 *    notificação por transição REAL de status (aguardando_pagamento, pago,
 *    provisionando, entregue), ZERO em webhook duplicado, em N leituras de
 *    acompanhamento e na transição para 'falha' (nunca e-mail ao cliente).
 *
 * Execução ad-hoc (a partir da RAIZ do worktree autorizado):
 *   set -a; source /data/workspace/projects/codigofonte/biblioteca-global/.env; set +a
 *   export MYSQL_HOST=host.docker.internal PSP_PROVIDER=mercadopago
 *   (as variáveis VITRINE_* restantes têm default `??=` nesta spec — o boot
 *    de AppModule exige PSP_PROVIDER por causa do useFactory eager do billing;
 *    NÃO sobrescrever VITRINE_INTEGRACOES_ENCRYPTION_KEY com menos de 64 hex)
 *   npx vitest run --config vitest.ciclo-e2e.tmp.config.ts \
 *     apps/api/src/modules/vitrine-publica/__tests__/vitrine-ciclo-e2e.functional.spec.ts
 *   (config temporária DENTRO da raiz do worktree — /tmp quebra a resolução
 *    `vitest/config` do vite; apagar o config depois para não sujar o gate)
 *
 * O worker de provisionamento do APP é neutralizado (kick capturador sem
 * ciclo de vida → nada de fila real do ambiente compartilhado); a suíte dirige
 * um worker REAL por instância própria, com relógio falso, maxTentativas=3 e
 * intervalo de 120s — determinístico e sem tocar pedidos de outras execuções.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { MockInstance } from "vitest"
import { Test } from "@nestjs/testing"
import { Logger } from "@nestjs/common"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { and, eq, inArray } from "drizzle-orm"
import {
  pedidoDadosExportSchema,
  pedidoExclusaoResponseSchema,
  vitrineCheckoutRespostaSchema,
  vitrinePedidoAcompanhamentoSchema,
  vitrinePedidoCriacaoRespostaSchema,
  VITRINE_TOKEN_ACOMPANHAMENTO_REGEX,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  alertasFalhas,
  documentos,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import {
  logsAcessoDadosSensiveis,
  personasForjadas,
  projetos,
  projetosUsuarios,
  usuarios,
} from "../../../../../../database/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { EnvService } from "../../../config/env.service"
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
import { VitrinePersonalidadeService } from "../../vitrine-personalidade/personalidade.service"
import {
  OPENCLAW_CONSOLE_TRANSPORTE,
  type OpenClawConsoleTransporte,
} from "../../vitrine-provisionamento/provisionamento.tipos"
import type { ArquivosContexto, CriarAgenteRequest } from "../../vitrine-provisionamento/provisionamento.contratos"
import { VitrineProvisionamentoService } from "../../vitrine-provisionamento/provisionamento.service"
import { VitrineProvisionamentoWorker } from "../../vitrine-provisionamento/provisionamento.worker"
import { VitrinePedidosEmailService } from "../vitrine-pedidos-email.service"
import { ForjadorBridgeService } from "../../forjador/forjador.bridge"
import { ForjadorService } from "../../forjador/forjador.service"
import type { ForjadorBridge } from "../../forjador/forjador.types"

const hasMysql = Boolean(process.env.MYSQL_HOST)

// Defaults determinísticos da suíte; `??=` preserva o que o ambiente configurar.
process.env.VITRINE_INTEGRACOES_ENCRYPTION_KEY ??=
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
process.env.VITRINE_INGEST_MAX_CARACTERES ??= "200000"
process.env.VITRINE_INGEST_TIMEOUT_MS ??= "30000"
process.env.VITRINE_PERSONALIDADE_AGENT_ID ??= "e2e-agente-personalidade-fake"
process.env.VITRINE_PERSONALIDADE_TIMEOUT_MS ??= "30000"
process.env.VITRINE_AGENTE_WORKSPACE_ROOT ??= "/tmp/vitrine-e2e-workspaces"
// Forçada (não `??=`): o ConfigModule do AppModule lê o .env da raiz por
// cima do process.env — se o ambiente trouxer VITRINE_WEB_BASE_URL=http://…,
// a guarda HTTPS do checkout MP (bug D2) quebraria o e2e. A base do e2e é
// sempre https determinística; a guarda em si é coberta no spec unitário
// (vitrine-pedidos-checkout-webhook).
process.env.VITRINE_WEB_BASE_URL = "https://vitrine-e2e.example.test"
process.env.VITRINE_DOCUMENTOS_DIR ??= "/tmp/vitrine-e2e-docs"
const DIR_DOCUMENTOS = process.env.VITRINE_DOCUMENTOS_DIR ?? "/tmp/vitrine-e2e-docs"
const BASE_URL = process.env.VITRINE_WEB_BASE_URL ?? "https://vitrine-e2e.example.test"
const RAIZ_WORKSPACE = process.env.VITRINE_AGENTE_WORKSPACE_ROOT ?? "/tmp/vitrine-e2e-workspaces"

/** Segredo compartilhado entre o fake de PSP e as chamadas de webhook. */
const ASSINATURA_E2E = "assinatura-e2e-mp"

/** Intervalo/backoff do worker dirigido pela suíte (120s → 240s no 2º retry). */
const INTERVALO_WORKER_MS = 120_000
const MAX_TENTATIVAS = 3

/**
 * Tenant com que o adapter carimba o request ao Forjador (default de
 * `EnvService.vitrinePersonalidadeTenantSlug`, o mesmo do `.env.example`).
 */
const TENANT_SLUG_VITRINE = "vitrine-ia-loja-de-atendentes-virtuais"

// ── Documentos que a bridge forjada devolve ao Forjador ────────────────────
// Blocos VÁLIDOS para o parser do adapter: IDENTITY.md com Nome/Papel/Missão
// rotulados, SOUL.md com estilo/formalidade/vocabulário e AGENTS.md com
// regras + transbordo. Conteúdo determinístico (sem datas/aleatoriedade).
const SOUL_E2E = `# SOUL.md — Persona E2E

## Estilo

Atendimento cordial e direto, focado em resolver o que o cliente precisa.

## Vocabulario

- agenda
- cliente

## Formalidade

neutro

## Emojis

nao
`
const IDENTITY_E2E = `# Identidade
Nome: Atendente E2e
Papel: atendente virtual do negocio
Missao: atender clientes e registrar pedidos.
## Tracos
- cordial
- objetiva
`
// Fora do contrato SEMÂNTICO do v1: os blocos são válidos para
// `parseForjadorResponse`, mas falta o rótulo de nome → o parser do adapter
// lança `PersonalidadeContratoError`.
const IDENTITY_SEM_NOME_E2E = `# Identidade
Papel: atendente virtual do negocio
Missao: atender clientes e registrar pedidos.
## Tracos
- cordial
- objetiva
`
const AGENTS_E2E = `# Regras de Conduta
Situacao: Cliente pergunta preco
Acao: Informar a tabela oficial do negocio.
# Transbordo
Ativo: sim
- Cliente pede atendimento humano
Mensagem: Vou chamar uma pessoa do time.
`

/** Resposta bruta do agente do Forjador nos três blocos delimitados. */
function blocosForjador(modo: "valido" | "fora-contrato"): string {
  const identity = modo === "fora-contrato" ? IDENTITY_SEM_NOME_E2E : IDENTITY_E2E
  return [
    `<<<SOUL.md>>>\n${SOUL_E2E}\n<<<END SOUL.md>>>`,
    `<<<IDENTITY.md>>>\n${identity}\n<<<END IDENTITY.md>>>`,
    `<<<AGENTS.md>>>\n${AGENTS_E2E}\n<<<END AGENTS.md>>>`,
  ].join("\n")
}

function sufixoUnico(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

async function esperar(
  condicao: () => Promise<boolean>,
  timeoutMs = 15_000,
  passoMs = 100,
): Promise<void> {
  const inicio = Date.now()
  while (!(await condicao())) {
    if (Date.now() - inicio > timeoutMs) {
      throw new Error("condição esperada não se materializou a tempo")
    }
    await new Promise((resolve) => setTimeout(resolve, passoMs))
  }
}

describe.skipIf(!hasMysql)(
  "E2E do ciclo completo da Vitrine IA — compra→pago→provisionamento→entrega + LGPD + alertas (macro #10, 10/11, subtarefa 4)",
  () => {
    let app: INestApplication
    let coreDb: CoreDb
    let pdb: ProjetoDb
    let projetoId: number
    let usuarioGlobalAdminId = 0
    let tokenAdminVitrine = ""
    let tokenGlobalAdmin = ""
    let sufixo = ""
    let relogioMs = Date.now()

    const usuariosCriados: Array<{ id: number; username: string }> = []
    /** Chaves lógicas (`pedido/{uuid}/{uuid}.ext`) gravadas por esta suíte. */
    const chavesArquivosE2e: string[] = []

    // ── estado compartilhado entre os `it` (execução sequencial) ──
    const pedidoA = {
      nomeNegocio: "Barbearia Ciclo E2e",
      emailOriginal: `alfa.${Date.now()}@ciclo-e2e.example`,
      emailRetificado: "alfa.retificado@ciclo-e2e.example",
      telefoneOriginal: "(21) 98816-1553",
      telefoneRetificado: "(11) 97777-0002",
      marcadorTxt: `CONHECIMENTO-E2E-${sufixoUnico()}`,
      marcadorTextoLivre: `TEXTO-LIVRE-E2E-${sufixoUnico()}`,
      token: "",
      id: 0,
      agenteId: 0,
      agentConsoleId: "",
    }
    const pedidoB = {
      nomeNegocio: "Pet Shop Ciclo E2e",
      emailOriginal: `beta.${Date.now()}@ciclo-e2e.example`,
      marcadorTxt: `CONHECIMENTO-E2E-B-${sufixoUnico()}`,
      token: "",
      id: 0,
      agenteId: 0,
    }

    // ── captures dos fakes ──
    const pagamentosStub = new Map<string, BillingPayment>()
    const subscriptionsCriadas: BillingPreapprovalInput[] = []
    const kicksWorker: number[] = []
    // E-mails de pedido (tarefa 1158 — subtarefa 3): spy de contagem do ciclo
    // completo. O serviço real é substituído por este mock (zero SMTP), mas os
    // PONTOS de disparo são os reais (criar/checkout/webhook/worker) — a
    // contagem prova 1 e-mail por evento de escrita e 0 em leituras/repetições.
    // Sem clearMocks no vitest: contagens são cumulativas na ordem dos testes,
    // e cada checkpoint afirma o total exato esperado até ali.
    const emailsSpy = {
      enviarConfirmacao: vi
        .fn<(dados: DisparoEmailFake) => Promise<{ enviado: boolean }>>()
        .mockResolvedValue({ enviado: true }),
      enviarMudancaStatus: vi
        .fn<(dados: DisparoEmailFake) => Promise<{ enviado: boolean }>>()
        .mockResolvedValue({ enviado: true }),
    }
    type DisparoEmailFake = {
      email: string
      token: string
      nomeContato?: string
      planoNome?: string
      novoStatus?: string
    }
    const statusEmails = () =>
      emailsSpy.enviarMudancaStatus.mock.calls.map((c) => `${c[0].email}|${c[0].novoStatus}`)
    const alertasEnviados: string[] = []
    const linhasLog: string[] = []
    const consoleState = {
      agents: [] as Array<{ id: string; name: string; workspace: string }>,
      seq: 0,
      criacoes: [] as CriarAgenteRequest[],
      escritas: [] as Array<{ agentId: string; files: ArquivosContexto }>,
    }
    // Estado do Forjador (transporte de personalidade 100% real): a bridge é
    // a única costura forjada — guarda os prompts recebidos e alterna o modo
    // da resposta entre blocos válidos e fora do contrato semântico do v1.
    const forjadorState = {
      prompts: [] as string[],
      sessoes: 0,
      modo: "valido" as "valido" | "fora-contrato",
    }

    const gatewayStub: PspBillingGateway = {
      async createCustomer() {
        return { id: "cus-e2e-1" }
      },
      async createSubscription(input) {
        void input
        throw new Error("createSubscription (preference) não deve ser chamado pelo checkout da vitrine")
      },
      async createPreapproval(input) {
        subscriptionsCriadas.push(input)
        const n = subscriptionsCriadas.length
        return {
          preapprovalId: `sub-e2e-${n}`,
          checkoutUrl: `https://mp-sandbox.fake/checkout/sub-e2e-${n}`,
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

    const consoleTransporteStub: OpenClawConsoleTransporte = {
      async listarAgentes() {
        return {
          agents: consoleState.agents.map((agente) => ({
            id: agente.id,
            name: agente.name,
            workspace: agente.workspace,
            status: "unknown",
            isDefault: false,
          })),
        }
      },
      async criarAgente(body) {
        consoleState.seq += 1
        const agentId = `oc-${consoleState.seq}`
        consoleState.agents.push({ id: agentId, name: body.name, workspace: body.workspace })
        consoleState.criacoes.push(body)
        return { ok: true, agentId }
      },
      async escreverArquivosContexto(agentId, files) {
        consoleState.escritas.push({ agentId, files })
        return {
          ok: true,
          agentId,
          workspace: consoleState.agents.find((a) => a.id === agentId)?.workspace ?? "",
          files: files.map((file) => ({ name: file.name, missing: false })),
        }
      },
      // GET .../files (tarefa 1268/S6): espelho do último estado escrito —
      // nenhuma exclusão existe no stub (a interface não expõe delete).
      async lerArquivosContexto(agentId) {
        const ultima = [...consoleState.escritas].reverse().find((e) => e.agentId === agentId)
        return {
          agentId,
          workspace: consoleState.agents.find((a) => a.id === agentId)?.workspace ?? "",
          files: (ultima?.files ?? []).map((file) => ({
            name: file.name,
            missing: false,
            content: file.content,
          })),
        }
      },
    }

    // Bridge do Forjador forjada (única costura fake do caminho de
    // personalidade): o `ForjadorService` real roda inteiro — resolve sessão,
    // envia o prompt (capturado), espera ficar 'idle' e lê o histórico com os
    // três blocos delimitados. A persona é persistida em `core.personas_forjadas`
    // e o adapter real a converte em payload v1.
    const forjadorBridgeStub: ForjadorBridge = {
      async resolveSession(input) {
        forjadorState.sessoes += 1
        return { sessionKey: input.sessionKey, existing: false }
      },
      async send(input) {
        forjadorState.prompts.push(input.text)
      },
      async describe() {
        return { status: "idle", hasActiveRun: false }
      },
      async history() {
        return [{ role: "agent", text: blocosForjador(forjadorState.modo) }]
      },
    }

    // Rede proibida: os transportes que a suíte NÃO exercita viram bombas —
    // qualquer chamada acidental falha o teste em vez de tocar a rede.
    const transporteProibidoIntegracoes = {
      async executar() {
        throw new Error("REDE PROIBIDA no e2e — transporte de integrações chamado")
      },
    } as unknown as IntegracoesTransporte
    const transporteProibidoWhatsapp = {
      async loginStart() {
        throw new Error("REDE PROIBIDA no e2e — transporte WhatsApp chamado")
      },
      async gatewayStatus() {
        throw new Error("REDE PROIBIDA no e2e — transporte WhatsApp chamado")
      },
      async provision() {
        throw new Error("REDE PROIBIDA no e2e — transporte WhatsApp chamado")
      },
    } as unknown as WhatsappVitrineTransporte

    // ── worker real dirigido pela suíte (relógio falso + sender capturador) ──
    let worker: VitrineProvisionamentoWorker
    let backoffInterno: Map<number, number>
    let ingestSpy: { mock: { calls: unknown[] } }
    /**
     * Spy PASS-THROUGH (sem `mockImplementation`) no método real do
     * `ForjadorService` obtido do módulo — captura o `ForjarPersonaRequest`
     * montado pelo adapter (correlationId/tenantSlug/descrição/arquivos).
     */
    let forjarPersonaSpy: MockInstance<ForjadorService["forjarPersona"]>

    // ═════════════════════════════════ helpers de fluxo ═════════════════════

    async function criarPedidoPublico(args: {
      nomeNegocio: string
      email: string
      telefone: string
      marcadorTxt: string
      marcadorTextoLivre: string
      informacoesNegocio: string
    }): Promise<{ token: string; id: number }> {
      const res = await request(app.getHttpServer())
        .post("/api/vitrine/pedidos")
        .field(
          "dados",
          JSON.stringify({
            nomeNegocio: args.nomeNegocio,
            nomeContato: "Contato Original",
            email: args.email,
            telefone: args.telefone,
            plano: "Pro",
            ciclo: "mensal",
            informacoesNegocio: args.informacoesNegocio,
            consentimentoLgpd: true,
          }),
        )
        .field("textoLivre", args.marcadorTextoLivre)
        .attach("arquivos", Buffer.from(args.marcadorTxt, "utf8"), {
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
      ).at(0)!
      return { token: corpo.tokenAcompanhamento, id: Number(linha.id) }
    }

    function webhookPagamento(paymentId: string) {
      const corpo = { type: "payment", action: "payment.approved", data: { id: paymentId } }
      return request(app.getHttpServer())
        .post("/api/vitrine/pagamentos/webhook")
        .set("x-signature", ASSINATURA_E2E)
        .set("x-request-id", `req-${paymentId}`)
        .send(corpo)
    }

    async function linhaPedido(pedidoId: number) {
      return (
        await pdb
          .select({
            id: pedidos.id,
            status: pedidos.status,
            nomeNegocio: pedidos.nomeNegocio,
            nomeContato: pedidos.nomeContato,
            email: pedidos.email,
            telefone: pedidos.telefone,
            pagamentoId: pedidos.pagamentoId,
            assinaturaId: pedidos.assinaturaId,
            linkAgente: pedidos.linkAgente,
            scriptEmbed: pedidos.scriptEmbed,
          })
          .from(pedidos)
          .where(eq(pedidos.id, pedidoId))
          .limit(1)
      ).at(0)
    }

    async function linhaAgente(pedidoId: number) {
      return (
        await pdb
          .select({
            id: agentesProvisionados.id,
            pedidoId: agentesProvisionados.pedidoId,
            status: agentesProvisionados.status,
            nome: agentesProvisionados.nome,
            openclawAgenteId: agentesProvisionados.openclawAgenteId,
            personalidade: agentesProvisionados.personalidade,
            linkAcesso: agentesProvisionados.linkAcesso,
            scriptEmbed: agentesProvisionados.scriptEmbed,
            tentativas: agentesProvisionados.tentativas,
            ultimoErro: agentesProvisionados.ultimoErro,
          })
          .from(agentesProvisionados)
          .where(eq(agentesProvisionados.pedidoId, pedidoId))
          .limit(1)
      ).at(0)
    }

    async function acompanhar(token: string) {
      const res = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${token}`)
      return res
    }

    // ═════════════════════════════════ boot ═════════════════════════════════

    beforeAll(async () => {
      sufixo = `e2e-${Date.now()}`
      await mkdir(DIR_DOCUMENTOS, { recursive: true })

      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(PSP_BILLING_GATEWAY)
        .useValue(gatewayStub)
        .overrideProvider(OPENCLAW_CONSOLE_TRANSPORTE)
        .useValue(consoleTransporteStub)
        // Personalidade: NENHUM override do transporte — o binding padrão do
        // módulo (`PersonalidadeForjadorAdapter`) roda de verdade; a única
        // costura é a bridge do Forjador abaixo.
        .overrideProvider(ForjadorBridgeService)
        .useValue(forjadorBridgeStub)
        .overrideProvider(VITRINE_INTEGRACOES_TRANSPORTE)
        .useValue(transporteProibidoIntegracoes)
        .overrideProvider(WHATSAPP_VITRINE_TRANSPORTE)
        .useValue(transporteProibidoWhatsapp)
        // E-mails de pedido (tarefa 1158): transporte mockado — zero rede no
        // ambiente funcional; contagem por spy (1 e-mail por evento de escrita).
        .overrideProvider(VitrinePedidosEmailService)
        .useValue(emailsSpy)
        // O worker do APP vira capturador de kick (sem onModuleInit → nenhum
        // timer toca a fila real do ambiente compartilhado). A suíte dirige um
        // worker real por instância própria com relógio falso.
        .overrideProvider(VitrineProvisionamentoWorker)
        .useValue({
          processarPedido: (pedidoId: number) => {
            kicksWorker.push(pedidoId)
            return Promise.resolve()
          },
        })
        .compile()
      // `rawBody: true` — o webhook autentica a assinatura sobre o corpo bruto
      // (mesma opção do main.ts de produção).
      app = moduleRef.createNestApplication({ rawBody: true })
      configureApp(app)
      await app.init()

      coreDb = app.get<CoreDb>(CORE_DB)
      const factory = app.get<ProjectDbFactory>(PROJECT_DB_FACTORY)
      const projeto = (
        await coreDb.select({ id: projetos.id }).from(projetos).where(eq(projetos.slug, SLUG_VITRINE_IA))
      ).at(0)
      if (!projeto) throw new Error(`projeto ${SLUG_VITRINE_IA} ausente no core — ambiente de integração necessário`)
      projetoId = Number(projeto.id)
      pdb = await factory.obter({ id: projetoId })
      const pro = (await pdb.select({ id: planos.id }).from(planos).where(eq(planos.nome, "Pro")).limit(1)).at(0)
      if (!pro) throw new Error("plano 'Pro' ausente — seed necessário")

      const projetoGlobal = (
        await coreDb
          .select({ id: projetos.id })
          .from(projetos)
          .where(eq(projetos.slug, SLUG_ADMIN_GLOBAL))
          .limit(1)
      ).at(0)
      if (!projetoGlobal) throw new Error(`projeto ${SLUG_ADMIN_GLOBAL} ausente no core — LGPD exige contexto admin Global`)

      // Admin do projeto da vitrine (GET admin de alertas — subtarefa 2).
      const adminVitrine = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_admv", sufixo)
      await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: adminVitrine.id, perfil: "admin" })
      tokenAdminVitrine = await loginNaApp(app, adminVitrine.username, projetoId)

      // Admin GLOBAL (esteira LGPD de pedidos — autorização da subtarefa 1).
      const adminGlobal = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_admg", sufixo)
      usuarioGlobalAdminId = adminGlobal.id
      await coreDb
        .insert(projetosUsuarios)
        .values({ projetoId: Number(projetoGlobal.id), usuarioId: adminGlobal.id, perfil: "admin" })
      tokenGlobalAdmin = await loginNaApp(app, adminGlobal.username, Number(projetoGlobal.id))

      // Worker real com dependências reais do app (serviços com transportes
      // forjados) — banco resolvido direto no `pdb` desta suíte.
      worker = new VitrineProvisionamentoWorker(
        app.get(EnvService),
        { obterDbProjeto: async () => pdb },
        app.get(VitrineProvisionamentoService, { strict: false }),
        app.get(VitrinePersonalidadeService, { strict: false }),
        app.get(VitrineIngestService, { strict: false }),
        { send: async (texto: string) => { alertasEnviados.push(texto) } },
        // E-mails de pedido (tarefa 1158 — subtarefa 2): serviço mockado do
        // app (overrideProvider sem rede) entra como 7º arg — antes do options.
        app.get(VitrinePedidosEmailService, { strict: false }),
        {
          intervalMs: INTERVALO_WORKER_MS,
          maxTentativas: MAX_TENTATIVAS,
          batchSize: 25,
          now: () => new Date(relogioMs),
        },
      )
      backoffInterno = (worker as unknown as { backoff: Map<number, number> }).backoff
      ingestSpy = vi.spyOn(app.get(VitrineIngestService, { strict: false }), "processarPedido")
      // Pass-through: o adapter chama esta instância real por DI; o Forjador
      // persiste em core.personas_forjadas e a bridge forjada responde.
      forjarPersonaSpy = vi.spyOn(app.get(ForjadorService, { strict: false }), "forjarPersona")

      // Captura dos logs do pipeline (rastreabilidade pedido↔agente).
      for (const nivel of ["log", "warn", "error"] as const) {
        vi.spyOn(Logger.prototype, nivel).mockImplementation(((mensagem: unknown) => {
          linhasLog.push(String(mensagem))
        }) as never)
      }
    }, 300_000)

    afterAll(async () => {
      vi.restoreAllMocks()
      if (app) {
        if (pdb) {
          const meusPedidos = [pedidoA.id, pedidoB.id].filter((id) => id > 0)
          if (meusPedidos.length > 0) {
            await pdb
              .delete(alertasFalhas)
              .where(inArray(alertasFalhas.pedidoId, meusPedidos))
              .catch(() => undefined)
            await pdb
              .delete(agentesProvisionados)
              .where(inArray(agentesProvisionados.pedidoId, meusPedidos))
              .catch(() => undefined)
            await pdb.delete(documentos).where(inArray(documentos.pedidoId, meusPedidos)).catch(() => undefined)
            await pdb.delete(pedidos).where(inArray(pedidos.id, meusPedidos)).catch(() => undefined)
          }
        }
        if (coreDb) {
          // Personas persistidas pelo Forjador REAL nesta suíte (core) — sem
          // isso a execução deixaria material do e2e no Forjador.
          const correlacoes = [pedidoA.id, pedidoB.id]
            .filter((id) => id > 0)
            .map((id) => `vitrine-provisionamento:pedido-${id}`)
          if (correlacoes.length > 0) {
            await coreDb
              .delete(personasForjadas)
              .where(inArray(personasForjadas.correlationId, correlacoes))
              .catch(() => undefined)
          }
          for (const u of usuariosCriados) {
            await coreDb.delete(projetosUsuarios).where(eq(projetosUsuarios.usuarioId, u.id))
            await coreDb.delete(usuarios).where(eq(usuarios.id, u.id))
          }
        }
        await app.close()
      }
      // Arquivos físicos desta suíte (chaves capturadas ANTES da anonimização).
      for (const chave of chavesArquivosE2e) {
        await rm(join(DIR_DOCUMENTOS, ...chave.split("/")), { force: true }).catch(() => undefined)
      }
    }, 180_000)

    // ==========================================================================
    // CAMINHO FELIZ — API pública → checkout → webhook → worker → entrega
    // ==========================================================================

    it("e2e-1: pedido criado pela API pública reflete 'criado' no acompanhamento", async () => {
      const criado = await criarPedidoPublico({
        nomeNegocio: pedidoA.nomeNegocio,
        email: pedidoA.emailOriginal,
        telefone: pedidoA.telefoneOriginal,
        marcadorTxt: pedidoA.marcadorTxt,
        marcadorTextoLivre: pedidoA.marcadorTextoLivre,
        informacoesNegocio: "corte social de seg a sab",
      })
      pedidoA.token = criado.token
      pedidoA.id = criado.id
      expect(criado.token).toMatch(VITRINE_TOKEN_ACOMPANHAMENTO_REGEX)

      const linha = await linhaPedido(pedidoA.id)
      expect(linha?.status).toBe("criado")
      expect(Number(linha?.id)).toBe(pedidoA.id)

      // Documentos da criação: arquivo txt (conteúdo aguarda ingest) + texto
      // livre gravado direto na fonte única.
      const docs = await pdb
        .select({
          tipoConteudo: documentos.tipoConteudo,
          textoExtraido: documentos.textoExtraido,
          caminhoArmazenamento: documentos.caminhoArmazenamento,
        })
        .from(documentos)
        .where(eq(documentos.pedidoId, pedidoA.id))
      expect(docs).toHaveLength(2)
      const txt = docs.find((d) => d.tipoConteudo === "txt")!
      const textoLivre = docs.find((d) => d.tipoConteudo === "texto_livre")!
      expect(txt.textoExtraido, "txt aguarda o ingest pós-pagamento").toBeNull()
      expect(textoLivre.textoExtraido).toBe(pedidoA.marcadorTextoLivre)
      if (typeof txt.caminhoArmazenamento === "string") {
        chavesArquivosE2e.push(txt.caminhoArmazenamento)
      }

      const res = await acompanhar(pedidoA.token)
      expect(res.status).toBe(200)
      const acompanhamento = vitrinePedidoAcompanhamentoSchema.parse(res.body)
      expect(acompanhamento.status).toBe("criado")
      expect(acompanhamento.nomeNegocio).toBe(pedidoA.nomeNegocio)
      expect(acompanhamento.planoNome).toBe("Pro")
      // Barreira strict: nada interno atravessa a resposta pública.
      expect(res.body).not.toHaveProperty("id")
      expect(res.body).not.toHaveProperty("tokenAcompanhamento")
      expect(res.body).not.toHaveProperty("pagamentoId")
      expect(res.body).not.toHaveProperty("linkAgente")

      // E-mails (tarefa 1158 — R1/R2): criação → EXATAMENTE 1 confirmação com
      // os dados do pedido; a leitura de acompanhamento acima não dispara nada.
      await vi.waitFor(() => expect(emailsSpy.enviarConfirmacao).toHaveBeenCalledTimes(1))
      expect(emailsSpy.enviarConfirmacao.mock.calls[0]![0]).toMatchObject({
        email: pedidoA.emailOriginal,
        token: pedidoA.token,
        planoNome: "Pro",
      })
      expect(statusEmails()).toEqual([])
    }, 120_000)

    it("e2e-2: checkout forjado move para 'aguardando_pagamento' com external_reference do pedido", async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/vitrine/pedidos/${pedidoA.token}/checkout`)
        .send()
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      const corpo = vitrineCheckoutRespostaSchema.parse(res.body)
      expect(corpo.status).toBe("aguardando_pagamento")
      expect(corpo.checkoutUrl.startsWith("https://")).toBe(true)

      // O external_reference carrega o id do pedido (âncora da rastreabilidade
      // PSP↔pedido) e o valor vem do plano no banco (Pro mensal).
      expect(subscriptionsCriadas).toHaveLength(1)
      const sub = subscriptionsCriadas[0]!
      expect(sub.externalReference).toBe(`vitrine-pedido:${pedidoA.id}`)
      expect(sub.cycle).toBe("monthly")
      // Assinatura recorrente real (1268/S3): primeira cobrança e recorrência
      // positivas — recorrência exclui o setup do plano.
      expect(sub.firstChargeAmountInCents).toBeGreaterThan(0)
      expect(sub.recurringAmountInCents).toBeGreaterThan(0)
      expect(sub.checkoutSuccessUrl).toContain(`/vitrine-ia/pedido/${pedidoA.token}`)

      const linha = await linhaPedido(pedidoA.id)
      expect(linha?.status).toBe("aguardando_pagamento")
      expect(linha?.pagamentoId).toBe("sub-e2e-1")
      expect(linha?.assinaturaId).toBe("sub-e2e-1")

      const acompanharRes = await acompanhar(pedidoA.token)
      expect(vitrinePedidoAcompanhamentoSchema.parse(acompanharRes.body).status).toBe(
        "aguardando_pagamento",
      )

      // E-mails (tarefa 1158): checkout → 1 notificação 'aguardando_pagamento'.
      await vi.waitFor(() =>
        expect(statusEmails()).toEqual([`${pedidoA.emailOriginal}|aguardando_pagamento`]),
      )
    }, 120_000)

    it("e2e-3: webhook aprovado na 1ª transição → 'pago', kick único do worker e ingest disparado", async () => {
      pagamentosStub.set("pay-e2e-A", {
        id: "pay-e2e-A",
        status: "approved",
        externalReference: `vitrine-pedido:${pedidoA.id}`,
      })
      const res = await webhookPagamento("pay-e2e-A")
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body).toEqual({ received: true })

      // O worker do app é o capturador: exatamente um kick para o pedido.
      expect(kicksWorker).toEqual([pedidoA.id])

      // Transição + pagamento reconfirmado server-side carimbado.
      let linha = await linhaPedido(pedidoA.id)
      expect(linha?.status).toBe("pago")
      expect(linha?.pagamentoId).toBe("pay-e2e-A")

      // Ingest fire-and-forget disparado na PRIMEIRA transição (spy do serviço
      // real — o webhook chamou processarPedido sem await explícito).
      expect(ingestSpy.mock.calls.length).toBeGreaterThanOrEqual(1)

      // O txt sai do NULL e ganha o marcador byte a byte.
      await esperar(async () => {
        const doc = (
          await pdb
            .select({ textoExtraido: documentos.textoExtraido })
            .from(documentos)
            .where(
              inArray(documentos.pedidoId, [pedidoA.id]),
            )
        ).find((d) => d.textoExtraido != null && String(d.textoExtraido).includes(pedidoA.marcadorTxt))
        return doc !== undefined
      })
      linha = await linhaPedido(pedidoA.id)
      expect(linha?.status).toBe("pago")

      const acompanharRes = await acompanhar(pedidoA.token)
      expect(vitrinePedidoAcompanhamentoSchema.parse(acompanharRes.body).status).toBe("pago")

      // E-mails (tarefa 1158 — R2): 1ª transição real → 1 notificação 'pago'.
      await vi.waitFor(() =>
        expect(statusEmails()).toEqual([
          `${pedidoA.emailOriginal}|aguardando_pagamento`,
          `${pedidoA.emailOriginal}|pago`,
        ]),
      )
    }, 120_000)

    it("e2e-4: webhook duplicado responde duplicate:true e NÃO re-dispara ingest/provisionamento", async () => {
      const kicksAntes = kicksWorker.length
      const ingestAntes = ingestSpy.mock.calls.length
      const res = await webhookPagamento("pay-e2e-A")
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ received: true, duplicate: true })

      // Sem nova transição, sem re-kick do worker e sem re-disparo do ingest.
      expect(kicksWorker.length).toBe(kicksAntes)
      const linha = await linhaPedido(pedidoA.id)
      expect(linha?.status).toBe("pago")
      expect(linha?.pagamentoId).toBe("pay-e2e-A")
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(kicksWorker.length).toBe(kicksAntes)
      expect(ingestSpy.mock.calls.length, "webhook duplicado não re-dispara o ingest")
        .toBe(ingestAntes)

      // E-mails (tarefa 1158 — R2): redelivery NÃO reenvia 'pago' e N leituras
      // de acompanhamento NÃO disparam nada (o disparo é no evento de escrita).
      await vi.waitFor(() => expect(emailsSpy.enviarMudancaStatus).toHaveBeenCalledTimes(2))
      for (let i = 0; i < 5; i += 1) {
        expect((await acompanhar(pedidoA.token)).status).toBe(200)
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(emailsSpy.enviarMudancaStatus, "5 acompanhar + webhook duplicado → 0 e-mails novos")
        .toHaveBeenCalledTimes(2)
      expect(emailsSpy.enviarConfirmacao).toHaveBeenCalledTimes(1)
    }, 60_000)

    it("e2e-5: worker entrega o pedido com correlação pedido↔agente em todas as camadas", async () => {
      const escritasAntes = consoleState.escritas.length
      await worker.processarPedido(pedidoA.id)
      relogioMs += 1_000

      // ── console (bridge real + transporte forjado) ──
      expect(consoleState.criacoes).toHaveLength(1)
      const criacao = consoleState.criacoes[0]!
      expect(criacao.name).toBe(`vitrine-pedido-${pedidoA.id}`)
      expect(criacao.workspace).toBe(`${RAIZ_WORKSPACE}/vitrine-ia/pedido-${pedidoA.id}`)
      expect(consoleState.escritas).toHaveLength(escritasAntes + 1)
      const escrita = consoleState.escritas[escritasAntes]!
      expect(escrita.agentId).toBe("oc-1")
      const nomes = escrita.files.map((f) => f.name).sort()
      expect(nomes).toEqual(["AGENTS.md", "IDENTITY.md", "MEMORY.md", "SOUL.md", "USER.md"])
      const arquivo = (nome: string) => escrita.files.find((f) => f.name === nome)!.content
      // Rastreabilidade dentro do próprio agente provisionado: o número do
      // pedido aparece no escopo (AGENTS.md) e no cabeçalho da memória.
      expect(arquivo("AGENTS.md")).toContain(`pedido ${pedidoA.id}`)
      expect(arquivo("MEMORY.md")).toContain(pedidoA.marcadorTxt)
      expect(arquivo("USER.md")).toContain(pedidoA.nomeNegocio)

      // ── personalidade: cadeia de PRODUÇÃO (adapter do Forjador real) ──
      // Nenhum override do transporte: o adapter é o binding padrão do módulo,
      // chama o Forjador por DI e a bridge forjada devolve os três blocos.
      expect(forjarPersonaSpy.mock.calls, "uma chamada real ao Forjador por pedido").toHaveLength(1)
      const reqForjador = forjarPersonaSpy.mock.calls[0]![0]
      expect(reqForjador.correlationId).toBe(`vitrine-provisionamento:pedido-${pedidoA.id}`)
      expect(reqForjador.tenantSlug).toBe(TENANT_SLUG_VITRINE)
      // nomeNegocio + texto livre são dobrados em descricaoNegocio pelo adapter.
      expect(reqForjador.descricaoNegocio).toContain(`Negócio: ${pedidoA.nomeNegocio}`)
      expect(reqForjador.descricaoNegocio).toContain(pedidoA.marcadorTextoLivre)
      expect(reqForjador.arquivos?.[0]?.conteudo).toContain(pedidoA.marcadorTxt)
      // O Forjador abriu UMA sessão e recebeu o prompt com o material do pedido.
      expect(forjadorState.sessoes).toBe(1)
      expect(forjadorState.prompts).toHaveLength(1)
      expect(forjadorState.prompts[0]).toContain(pedidoA.nomeNegocio)
      expect(forjadorState.prompts[0]).toContain(pedidoA.marcadorTxt)

      // ── banco: agente único, ativo, com entregas ──
      const agentes = await pdb
        .select({ id: agentesProvisionados.id })
        .from(agentesProvisionados)
        .where(eq(agentesProvisionados.pedidoId, pedidoA.id))
      expect(agentes, "UNIQUE pedido_id — exatamente um agente por pedido").toHaveLength(1)
      const agente = await linhaAgente(pedidoA.id)
      expect(agente?.status).toBe("ativo")
      expect(Number(agente?.tentativas)).toBe(1)
      expect(agente?.openclawAgenteId).toBe("oc-1")
      expect(agente?.nome).toBe(`vitrine-pedido-${pedidoA.id}`)
      pedidoA.agentConsoleId = String(agente?.openclawAgenteId)
      pedidoA.agenteId = Number(agente?.id)
      const linkEsperado = `${BASE_URL}/vitrine-ia/agente/oc-1`
      expect(agente?.linkAcesso).toBe(linkEsperado)
      expect(String(agente?.scriptEmbed)).toContain(linkEsperado)
      expect(agente?.personalidade).not.toBeNull()

      // ── pedido: entregue com os entregáveis carimbados ──
      const linha = await linhaPedido(pedidoA.id)
      expect(linha?.status).toBe("entregue")
      expect(linha?.linkAgente).toBe(linkEsperado)
      expect(linha?.scriptEmbed).toBe(agente?.scriptEmbed)

      // ── acompanhamento público reflete 'entregue' sem vazar as entregas ──
      const acompanharRes = await acompanhar(pedidoA.token)
      expect(acompanharRes.status).toBe(200)
      const acompanhamento = vitrinePedidoAcompanhamentoSchema.parse(acompanharRes.body)
      expect(acompanhamento.status).toBe("entregue")
      expect(acompanharRes.body).not.toHaveProperty("linkAgente")
      expect(acompanharRes.body).not.toHaveProperty("scriptEmbed")

      // ── logs correlacionáveis do worker (pedido + agente na MESMA linha) ──
      expect(
        linhasLog.some(
          (linhaLog) =>
            linhaLog.includes(`Pedido ${pedidoA.id} provisionado`) &&
            linhaLog.includes(`agente ${pedidoA.agentConsoleId}`),
        ),
        "log de entrega citando pedido↔agente na mesma linha",
      ).toBe(true)

      // Caminho feliz não gera alerta.
      const alertasA = await pdb
        .select({ id: alertasFalhas.id })
        .from(alertasFalhas)
        .where(eq(alertasFalhas.pedidoId, pedidoA.id))
      expect(alertasA).toHaveLength(0)
      expect(alertasEnviados).toHaveLength(0)

      // E-mails do ciclo completo de A (tarefa 1158 — R2): exatamente 1 por
      // transição real, na ordem persistida — criação confirmada 1×.
      await vi.waitFor(() =>
        expect(statusEmails()).toEqual([
          `${pedidoA.emailOriginal}|aguardando_pagamento`,
          `${pedidoA.emailOriginal}|pago`,
          `${pedidoA.emailOriginal}|provisionando`,
          `${pedidoA.emailOriginal}|entregue`,
        ]),
      )
      expect(emailsSpy.enviarConfirmacao).toHaveBeenCalledTimes(1)
    }, 120_000)

    it("e2e-6: esteira LGPD no pedido entregue — export → retifica → elimina (com auditoria)", async () => {
      // Snapshot das chaves ANTES da anonimização zerar caminhoArmazenamento.
      const docsAntes = await pdb
        .select({ caminho: documentos.caminhoArmazenamento })
        .from(documentos)
        .where(eq(documentos.pedidoId, pedidoA.id))
      for (const doc of docsAntes) {
        if (typeof doc.caminho === "string" && !chavesArquivosE2e.includes(doc.caminho)) {
          chavesArquivosE2e.push(doc.caminho)
        }
      }

      // ── EXPORT ──
      const exportRes = await request(app.getHttpServer())
        .get(`/api/lgpd/pedidos/${pedidoA.token}/export`)
        .set("Authorization", `Bearer ${tokenGlobalAdmin}`)
      expect(exportRes.status, JSON.stringify(exportRes.body)).toBe(200)
      const exportado = pedidoDadosExportSchema.parse(exportRes.body)
      expect(exportado.status).toBe("entregue")
      expect(exportado.email).toBe(pedidoA.emailOriginal)
      expect(exportado.telefone).toBe(pedidoA.telefoneOriginal)
      expect(exportado.documentos.some((doc) => (doc.textoExtraido ?? "").includes(pedidoA.marcadorTxt))).toBe(true)
      expect(exportado.agente).not.toBeNull()
      expect(exportado.agente?.status).toBe("ativo")
      expect(exportado.agente?.linkAcesso).toBe(`${BASE_URL}/vitrine-ia/agente/oc-1`)
      expect(exportado.agente?.personalidade).not.toBeNull()
      expect(exportRes.body).not.toHaveProperty("tokenAcompanhamento")

      // ── RETIFICA ──
      const retificaRes = await request(app.getHttpServer())
        .put(`/api/lgpd/pedidos/${pedidoA.token}/dados`)
        .set("Authorization", `Bearer ${tokenGlobalAdmin}`)
        .send({ nomeContato: "Contato Retificado", email: pedidoA.emailRetificado, telefone: pedidoA.telefoneRetificado })
      expect(retificaRes.status, JSON.stringify(retificaRes.body)).toBe(200)
      const retificado = pedidoDadosExportSchema.parse(retificaRes.body)
      expect(retificado.nomeContato).toBe("Contato Retificado")
      expect(retificado.email).toBe(pedidoA.emailRetificado)
      const linhaRetificada = await linhaPedido(pedidoA.id)
      expect(linhaRetificada?.email).toBe(pedidoA.emailRetificado)
      expect(linhaRetificada?.telefone).toBe(pedidoA.telefoneRetificado)

      // Chaves de fluxo são rejeitadas pela allow-list strict (400).
      const retificaProibida = await request(app.getHttpServer())
        .put(`/api/lgpd/pedidos/${pedidoA.token}/dados`)
        .set("Authorization", `Bearer ${tokenGlobalAdmin}`)
        .send({ status: "criado" })
      expect(retificaProibida.status).toBe(400)

      // ── ELIMINA (anonimização em cascata; linha mantida) ──
      const excluiRes = await request(app.getHttpServer())
        .delete(`/api/lgpd/pedidos/${pedidoA.token}/dados`)
        .set("Authorization", `Bearer ${tokenGlobalAdmin}`)
      expect(excluiRes.status, JSON.stringify(excluiRes.body)).toBe(200)
      const exclusao = pedidoExclusaoResponseSchema.parse(excluiRes.body)
      expect(exclusao.pedido_id).toBe(pedidoA.id)

      const linhaAnonimizada = await linhaPedido(pedidoA.id)
      expect(Number(linhaAnonimizada?.id), "eliminação anonimiza, não apaga").toBe(pedidoA.id)
      expect(linhaAnonimizada?.nomeNegocio).toBe("Negócio Removido")
      expect(linhaAnonimizada?.nomeContato).toBe("Titular Removido")
      expect(String(linhaAnonimizada?.email).endsWith("@anon.invalid")).toBe(true)
      expect(linhaAnonimizada?.linkAgente).toBeNull()
      expect(linhaAnonimizada?.scriptEmbed).toBeNull()

      const docsDepois = await pdb
        .select({
          textoExtraido: documentos.textoExtraido,
          caminho: documentos.caminhoArmazenamento,
          nomeOriginal: documentos.nomeOriginal,
        })
        .from(documentos)
        .where(eq(documentos.pedidoId, pedidoA.id))
      expect(docsDepois.every((d) => d.textoExtraido === null && d.caminho === null && d.nomeOriginal === null)).toBe(true)

      const agenteDepois = await linhaAgente(pedidoA.id)
      expect(agenteDepois?.nome).toBeNull()
      expect(agenteDepois?.personalidade).toBeNull()
      expect(agenteDepois?.linkAcesso).toBeNull()
      expect(agenteDepois?.status, "status de fluxo preservado para rastreabilidade").toBe("ativo")

      // Repetição é no-op idempotente (200 de novo).
      const excluiDeNovo = await request(app.getHttpServer())
        .delete(`/api/lgpd/pedidos/${pedidoA.token}/dados`)
        .set("Authorization", `Bearer ${tokenGlobalAdmin}`)
      expect(excluiDeNovo.status).toBe(200)

      // ── auditoria core: três operações do titular registradas para 'pedido'
      // pelo operador Global desta suíte (não por sessões alheias) ──
      const auditoria = await coreDb
        .select({ acao: logsAcessoDadosSensiveis.acao })
        .from(logsAcessoDadosSensiveis)
        .where(
          and(
            eq(logsAcessoDadosSensiveis.tipoDado, "pedido"),
            eq(logsAcessoDadosSensiveis.usuarioId, usuarioGlobalAdminId),
          ),
        )
      const acoes = new Set(auditoria.map((r) => r.acao))
      expect(acoes.has("exportacao"), `exportacao em ${[...acoes].join(",")}`).toBe(true)
      expect(acoes.has("retificacao")).toBe(true)
      expect(acoes.has("exclusao")).toBe(true)

      // Acompanhamento continua funcionando (status de fluxo intacto, dados zerados).
      const acompanharRes = await acompanhar(pedidoA.token)
      expect(acompanharRes.status).toBe(200)
      const acompanhamento = vitrinePedidoAcompanhamentoSchema.parse(acompanharRes.body)
      expect(acompanhamento.status).toBe("entregue")
      expect(acompanhamento.nomeContato).toBe("Titular Removido")

      // Esteira LGPD não muda status do pedido → nenhum e-mail novo (a
      // anonimização posterior não reescreve disparos já registrados).
      expect(emailsSpy.enviarMudancaStatus).toHaveBeenCalledTimes(4)
      expect(emailsSpy.enviarConfirmacao).toHaveBeenCalledTimes(1)
    }, 120_000)

    it("e2e-7: acesso cruzado — token do pedido B não alcança o A; token não emitido é 404", async () => {
      const criado = await criarPedidoPublico({
        nomeNegocio: pedidoB.nomeNegocio,
        email: pedidoB.emailOriginal,
        telefone: "(11) 96666-0003",
        marcadorTxt: pedidoB.marcadorTxt,
        marcadorTextoLivre: `TEXTO-LIVRE-B-${sufixoUnico()}`,
        informacoesNegocio: "banho e tosa",
      })
      pedidoB.token = criado.token
      pedidoB.id = criado.id

      // B criado → 2ª confirmação (1 por criação; A permanece 1)
      await vi.waitFor(() => expect(emailsSpy.enviarConfirmacao).toHaveBeenCalledTimes(2))
      expect(emailsSpy.enviarConfirmacao.mock.calls[1]![0]).toMatchObject({
        email: pedidoB.emailOriginal,
        token: pedidoB.token,
      })
      const docsB = await pdb
        .select({ caminho: documentos.caminhoArmazenamento })
        .from(documentos)
        .where(eq(documentos.pedidoId, pedidoB.id))
      for (const doc of docsB) {
        if (typeof doc.caminho === "string") chavesArquivosE2e.push(doc.caminho)
      }

      // Token válido de B jamais revela algo de A.
      const resB = await acompanhar(pedidoB.token)
      expect(resB.status).toBe(200)
      const acompanhamentoB = vitrinePedidoAcompanhamentoSchema.parse(resB.body)
      expect(acompanhamentoB.nomeNegocio).toBe(pedidoB.nomeNegocio)
      expect(JSON.stringify(resB.body)).not.toContain("Barbearia")
      expect(JSON.stringify(resB.body)).not.toContain(pedidoA.marcadorTxt)

      // LGPD de B: pacote próprio, sem material de A (e sem agente — B ainda não
      // foi provisionado neste ponto).
      const exportB = await request(app.getHttpServer())
        .get(`/api/lgpd/pedidos/${pedidoB.token}/export`)
        .set("Authorization", `Bearer ${tokenGlobalAdmin}`)
      expect(exportB.status).toBe(200)
      const pacoteB = pedidoDadosExportSchema.parse(exportB.body)
      expect(pacoteB.nomeNegocio).toBe(pedidoB.nomeNegocio)
      expect(JSON.stringify(exportB.body)).not.toContain(pedidoA.marcadorTxt)
      expect(pacoteB.agente).toBeNull()

      // Token bem-formado NUNCA emitido → 404 nas três superfícies.
      const tokenInexistente = "f".repeat(64)
      expect((await acompanhar(tokenInexistente)).status).toBe(404)
      expect(
        (await request(app.getHttpServer()).post(`/api/vitrine/pedidos/${tokenInexistente}/checkout`).send())
          .status,
      ).toBe(404)
      expect(
        (await request(app.getHttpServer())
          .get(`/api/lgpd/pedidos/${tokenInexistente}/export`)
          .set("Authorization", `Bearer ${tokenGlobalAdmin}`))
          .status,
      ).toBe(404)

      // B segue o fluxo próprio: checkout + webhook aprovado.
      const checkoutB = await request(app.getHttpServer())
        .post(`/api/vitrine/pedidos/${pedidoB.token}/checkout`)
        .send()
      expect(checkoutB.status).toBe(201)
      pagamentosStub.set("pay-e2e-B", {
        id: "pay-e2e-B",
        status: "approved",
        externalReference: `vitrine-pedido:${pedidoB.id}`,
      })
      const webhookB = await webhookPagamento("pay-e2e-B")
      expect(webhookB.status).toBe(200)
      expect(webhookB.body).toEqual({ received: true })
      expect(kicksWorker).toEqual([pedidoA.id, pedidoB.id])
      const linhaB = await linhaPedido(pedidoB.id)
      expect(linhaB?.status).toBe("pago")

      // Assinatura inválida → 400 sem tocar no banco (autenticação do PSP).
      const webhookInvalido = await request(app.getHttpServer())
        .post("/api/vitrine/pagamentos/webhook")
        .set("x-signature", "assinatura-falsa")
        .send({ type: "payment", action: "payment.approved", data: { id: "pay-e2e-B" } })
      expect(webhookInvalido.status).toBe(400)
      expect((await linhaPedido(pedidoB.id))?.status).toBe("pago")

      // E-mails (tarefa 1158): ciclo de B até aqui = aguardando + pago (1 cada);
      // assinatura inválida (400 antes de qualquer escrita) não disparou nada.
      await vi.waitFor(() =>
        expect(statusEmails()).toEqual([
          `${pedidoA.emailOriginal}|aguardando_pagamento`,
          `${pedidoA.emailOriginal}|pago`,
          `${pedidoA.emailOriginal}|provisionando`,
          `${pedidoA.emailOriginal}|entregue`,
          `${pedidoB.emailOriginal}|aguardando_pagamento`,
          `${pedidoB.emailOriginal}|pago`,
        ]),
      )
    }, 120_000)

    it("e2e-8: Forjador fora do contrato v1 → backoff exponencial; esgotado → pedido+agente 'falha', alerta persistido e sender único", async () => {
      // A bridge passa a devolver blocos VÁLIDOS para `parseForjadorResponse`
      // (a persona fica 'completed' em core.personas_forjadas), mas o
      // IDENTITY.md sem rótulo de nome é semanticamente inválido para o v1 →
      // `PersonalidadeContratoError` no parser determinístico do adapter.
      forjadorState.modo = "fora-contrato"
      relogioMs = Date.now()

      // ── tentativa 1 ──
      await worker.processarPedido(pedidoB.id)
      let agente = await linhaAgente(pedidoB.id)
      let linha = await linhaPedido(pedidoB.id)
      expect(linha?.status).toBe("provisionando")
      expect(Number(agente?.tentativas)).toBe(1)
      expect(String(agente?.ultimoErro)).toContain("PersonalidadeContratoError")
      expect(agente?.status).toBe("provisionando")
      // Nenhum agente no console: a personalidade falha ANTES da criação.
      expect(consoleState.criacoes).toHaveLength(1)
      expect(consoleState.criacoes.some((c) => c.name === `vitrine-pedido-${pedidoB.id}`)).toBe(false)
      // A falha é do CONTRATO v1 (não do transporte): o Forjador respondeu,
      // persistiu a persona 'completed' sem o rótulo de nome no IDENTITY.md.
      expect(forjarPersonaSpy.mock.calls).toHaveLength(2) // A + tentativa 1 de B
      expect(forjadorState.sessoes).toBe(2)
      expect(forjadorState.prompts).toHaveLength(2)
      const personaForaDoContrato = (
        await coreDb
          .select({ status: personasForjadas.status, identityMd: personasForjadas.identityMd })
          .from(personasForjadas)
          .where(eq(personasForjadas.correlationId, `vitrine-provisionamento:pedido-${pedidoB.id}`))
          .limit(1)
      ).at(0)
      expect(personaForaDoContrato?.status).toBe("completed")
      expect(String(personaForaDoContrato?.identityMd)).not.toContain("Nome:")
      // Backoff agendado (1º retry em 1 intervalo) e nada de alerta ainda.
      expect(backoffInterno.get(pedidoB.id)).toBe(relogioMs + INTERVALO_WORKER_MS)
      expect(
        linhasLog.some(
          (l) =>
            l.includes(`pedido ${pedidoB.id} falhou (tentativa 1/${String(MAX_TENTATIVAS)}`) &&
            l.includes(`nova tentativa em ${String(INTERVALO_WORKER_MS)}ms`),
        ),
        "log de retry com backoff citando o pedido",
      ).toBe(true)
      expect((await pdb.select({ id: alertasFalhas.id }).from(alertasFalhas).where(eq(alertasFalhas.pedidoId, pedidoB.id)))).toHaveLength(0)
      expect(alertasEnviados).toHaveLength(0)

      // E-mail de 'provisionando' de B: 1 notificação na transição real (7ª no
      // total). As tentativas 2/3 não retransicionam pago→provisionando → 0 novos.
      await vi.waitFor(() =>
        expect(statusEmails()).toEqual([
          `${pedidoA.emailOriginal}|aguardando_pagamento`,
          `${pedidoA.emailOriginal}|pago`,
          `${pedidoA.emailOriginal}|provisionando`,
          `${pedidoA.emailOriginal}|entregue`,
          `${pedidoB.emailOriginal}|aguardando_pagamento`,
          `${pedidoB.emailOriginal}|pago`,
          `${pedidoB.emailOriginal}|provisionando`,
        ]),
      )

      // Gating do reconciliador só quando a fila do ambiente é só desta suíte
      // (nunca varrer pedidos reais de outras execuções num ambiente compartilhado).
      const pendentes = (
        await pdb
          .select({ id: pedidos.id, status: pedidos.status })
          .from(pedidos)
          .where(inArray(pedidos.status, ["pago", "provisionando"]))
      ).map((p) => Number(p.id))
      const filaExclusiva = pendentes.every((id) => id === pedidoA.id || id === pedidoB.id)
      if (filaExclusiva) {
        await worker.reconciliar()
        agente = await linhaAgente(pedidoB.id)
        expect(Number(agente?.tentativas), "dentro da janela de backoff o reconciliador segura a retry")
          .toBe(1)
      }

      // ── tentativa 2 (após o deadline do 1º backoff) ──
      relogioMs += INTERVALO_WORKER_MS + 1
      await worker.processarPedido(pedidoB.id)
      agente = await linhaAgente(pedidoB.id)
      expect(Number(agente?.tentativas)).toBe(2)
      // Backoff EXPONENCIAL: 2º retry agendado para o dobro do intervalo.
      expect(backoffInterno.get(pedidoB.id)).toBe(relogioMs + INTERVALO_WORKER_MS * 2)
      expect(
        linhasLog.some(
          (l) =>
            l.includes(`pedido ${pedidoB.id} falhou (tentativa 2/${String(MAX_TENTATIVAS)}`) &&
            l.includes(`nova tentativa em ${String(INTERVALO_WORKER_MS * 2)}ms`),
        ),
      ).toBe(true)
      expect(alertasEnviados).toHaveLength(0)

      // ── tentativa 3 → esgotou: falha definitiva ──
      relogioMs += INTERVALO_WORKER_MS * 2 + 1
      await worker.processarPedido(pedidoB.id)
      linha = await linhaPedido(pedidoB.id)
      agente = await linhaAgente(pedidoB.id)
      pedidoB.agenteId = Number(agente?.id)
      expect(linha?.status).toBe("falha")
      expect(agente?.status).toBe("falha")
      expect(Number(agente?.tentativas)).toBe(3)
      expect(backoffInterno.has(pedidoB.id), "falha definitiva limpa o backoff").toBe(false)

      // Alerta PERSISTIDO (subtarefa 2) com correlação pedido↔agente.
      const alertas = await pdb
        .select({
          id: alertasFalhas.id,
          pedidoId: alertasFalhas.pedidoId,
          agenteId: alertasFalhas.agenteId,
          origem: alertasFalhas.origem,
          classe: alertasFalhas.classe,
          mensagem: alertasFalhas.mensagem,
          resolvido: alertasFalhas.resolvido,
        })
        .from(alertasFalhas)
        .where(eq(alertasFalhas.pedidoId, pedidoB.id))
      expect(alertas).toHaveLength(1)
      expect(Number(alertas[0]!.agenteId)).toBe(pedidoB.agenteId)
      expect(alertas[0]!.origem).toBe("provisionamento")
      expect(alertas[0]!.classe).toBe("permanente")
      expect(alertas[0]!.resolvido).toBe(false)
      expect(String(alertas[0]!.mensagem)).toContain("PersonalidadeContratoError")

      // Sender à Global EXATAMENTE uma vez, mensagem citando o pedido.
      expect(alertasEnviados).toHaveLength(1)
      expect(alertasEnviados[0]).toContain(`pedido ${pedidoB.id}`)
      expect(alertasEnviados[0]).toContain("FALHOU")

      // Log de esgotamento correlacionável (cita o pedido na linha de falha
      // definitiva; a contagem de tentativas fica na mensagem do sender).
      expect(
        linhasLog.some((l) => l.includes(`Provisionamento do pedido ${pedidoB.id} esgotou`)),
      ).toBe(true)

      // Acompanhamento público reflete 'falha' sem entregáveis.
      const acompanharRes = await acompanhar(pedidoB.token)
      expect(acompanharRes.status).toBe(200)
      expect(vitrinePedidoAcompanhamentoSchema.parse(acompanharRes.body).status).toBe("falha")
      expect(acompanharRes.body).not.toHaveProperty("linkAgente")

      // Redelivery do PSP depois da falha definitiva não re-regressa o pedido.
      const webhookTarde = await webhookPagamento("pay-e2e-B")
      expect(webhookTarde.status).toBe(200)
      expect(webhookTarde.body).toEqual({ received: true, duplicate: true })
      expect((await linhaPedido(pedidoB.id))?.status).toBe("falha")
      expect(kicksWorker).toHaveLength(2)

      // 'falha' JAMAIS vira e-mail ao cliente (decisão da tarefa — o alerta é
      // só da Global): nenhuma chamada com novoStatus 'falha', contagem
      // congelada desde o 'provisionando' de B, e o redelivery tardio do PSP
      // (duplicate) também não reenvia.
      expect(statusEmails().filter((s) => s.endsWith("|falha"))).toEqual([])
      expect(emailsSpy.enviarMudancaStatus).toHaveBeenCalledTimes(7)
      expect(emailsSpy.enviarConfirmacao).toHaveBeenCalledTimes(2)
      expect(statusEmails()[6]).toBe(`${pedidoB.emailOriginal}|provisionando`)

      // Retries 2/3 reusaram a persona 'completed' (idempotência do Forjador
      // por correlationId+tenantSlug): o método real é chamado 3× para B, mas
      // NENHUMA sessão/prompt novo vai ao console — o número de tentativas
      // assertado acima (3) permanece determinístico, com o mesmo payload.
      expect(forjarPersonaSpy.mock.calls).toHaveLength(4) // A + 3 tentativas de B
      expect(forjadorState.sessoes).toBe(2)
      expect(forjadorState.prompts).toHaveLength(2)
      const correlacoesForjador = forjarPersonaSpy.mock.calls.map((c) => c[0].correlationId)
      expect(correlacoesForjador.slice(1)).toEqual([
        `vitrine-provisionamento:pedido-${pedidoB.id}`,
        `vitrine-provisionamento:pedido-${pedidoB.id}`,
        `vitrine-provisionamento:pedido-${pedidoB.id}`,
      ])
    }, 120_000)

    it("e2e-9: alerta de falha visível à Global via GET administrativo", async () => {
      const res = await request(app.getHttpServer())
        .get("/api/vitrine/admin/alertas")
        .query({ resolvido: "false", limite: "50" })
        .set("Authorization", `Bearer ${tokenAdminVitrine}`)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      const itens = (res.body as { itens: Array<Record<string, unknown>> }).itens
      const meu = itens.find((item) => Number(item.pedidoId) === pedidoB.id)
      expect(meu, "alerta do pedido B listado para a Global").toBeDefined()
      expect(meu?.origem).toBe("provisionamento")
      expect(meu?.classe).toBe("permanente")
      expect(meu?.resolvido).toBe(false)
      expect(Number(meu?.agenteId)).toBe(pedidoB.agenteId)
      expect(String(meu?.mensagem)).toContain("PersonalidadeContratoError")
      // A correlação pedido↔agente no alerta é estrutural (colunas da linha)
      // e textual na notificação à Global (assertiva em e2e-8).
      expect(itens.length).toBeGreaterThanOrEqual(1)

      // Sem token → 401 (a superfície é autenticada).
      const semToken = await request(app.getHttpServer()).get("/api/vitrine/admin/alertas")
      expect(semToken.status).toBe(401)

      // Parâmetro inválido é 400 (não chute).
      const limiteRuim = await request(app.getHttpServer())
        .get("/api/vitrine/admin/alertas")
        .query({ limite: "99999" })
        .set("Authorization", `Bearer ${tokenAdminVitrine}`)
      expect(limiteRuim.status).toBe(400)
    }, 60_000)
  },
)
