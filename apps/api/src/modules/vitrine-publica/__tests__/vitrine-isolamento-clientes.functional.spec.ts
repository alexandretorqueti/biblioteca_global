// @vitest-environment node
/**
 * Teste FUNCIONAL de ISOLAMENTO ENTRE CLIENTES da Vitrine IA (macro #10,
 * posição 10/11 — subtarefa 3; REQ-NF-001). Suíte automatizada que DEMONSTRA
 * o 403/404 (ou não-alcance) de acesso cruzado entre clientes — pedidos/
 * tokens distintos — nas QUATRO dimensões do escopo, sobre a API real
 * (Nest bootado + MySQL `projeto_8509` + disco), no padrão das suítes
 * `*.functional.spec.ts` (excluídas do `npm test`; rodadas separadamente).
 *
 * Execução ad-hoc (a partir da RAIZ do repositório):
 *   set -a; source .env; set +a
 *   export MYSQL_HOST=host.docker.internal PSP_PROVIDER=mercadopago
 *   (as demais variáveis VITRINE_* têm defaults embutidos nesta spec via
 *    `??=`; se sobrescrever VITRINE_INTEGRACOES_ENCRYPTION_KEY, use 64 chars
 *    hex = 32 bytes — o `resolveKey` de common/crypto/generic.ts rejeita
 *    strings mais curtas. Não exportar é o caminho validado (13/13).)
 *   npx vitest run --config vitest.isolamento.tmp.config.ts \
 *     apps/api/src/modules/vitrine-publica/__tests__/vitrine-isolamento-clientes.functional.spec.ts
 *   (config temporária DENTRO da raiz do worktree — vitest/vite resolve
 *    `vitest/config` a partir da localização do config, e /tmp quebra com
 *    "Cannot find module"; incluir só este arquivo, `environment: node`,
 *    `setupFiles: ["./test/setup.ts"]`; apagar o config depois para não
 *    sujar o diff do gate — a config raiz exclui `*.functional.spec.ts`
 *    de propósito)
 *
 * Cobre os critérios que exigem stack real:
 * (1) STORAGE/CONHECIMENTO — GET de acompanhamento e consultas de documentos
 *     só enxergam documentos do próprio `pedido_id`; token do cliente B nunca
 *     alcança o pedido A (404 para id/lixo, conteúdo de B nunca contém A);
 *     arquivos físicos em chaves `pedido/{uuid}/...` distintas com conteúdo
 *     byte-a-byte do próprio cliente; o INGEST não cruza texto entre pedidos
 *     (SELECT/UPDATE WHERE pedido_id — `processarPedido`, o mesmo caminho
 *     disparado pelo webhook);
 * (2) CREDENCIAIS — `integracoes_externas`: `credenciaisCifradas` nunca sai
 *     em GET (POST/listar/detalhar — projeção do CRUD) e a coluna só guarda
 *     ciphertext `enc:v1:` da chave configurada; chave NÃO intercambiável
 *     (cifrado sob uma chave falha limpo ao decifrar sob outra, sem vazar
 *     material); uso via bridge (`executarFerramenta`) só no escopo do
 *     próprio cliente — WHERE id+pedido_id recusa cruzamento ANTES de qualquer
 *     rede, e a credencial descripta jamais trafega para integração alheia;
 * (3) CONFIGS — `configuracoes_whatsapp` e a `personalidade` do agente são
 *     isoladas por pedido: alcance/E.164 gravam e propagam só para o agente
 *     do próprio token (TOOLS.md vai apenas ao `openclaw_agente_id` dono),
 *     poll de B nunca mostra números/QR de A e vice-versa; QR toca apenas a
 *     conta derivada do próprio agente;
 * (4) CRUD ESCOPADO — sessão autenticada em OUTRO projeto não alcança os
 *     resources da vitrine (404 em listar/detalhar/criar/editar/excluir, sem
 *     efeito no banco), sessão da vitrine não alcança resources de outro slug
 *     (403/404), slug inexistente não casa rota do CRUD, e sem token é 401.
 *
 * Os transportes externos (executor de integrações, BFF de WhatsApp e bridge
 * do OpenClaw Console) são substituídos por stubs CAPTURADORES via
 * `overrideProvider` — a barreira de isolamento demonstrada é a do serviço
 * real (queries, projeções, propagações); nenhuma chamada de rede sai do
 * processo. O worker de provisionamento é neutralizado para não interferir
 * com a fila real do ambiente durante a suíte.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { eq, inArray } from "drizzle-orm"
import {
  vitrinePedidoAcompanhamentoSchema,
  vitrinePedidoCriacaoRespostaSchema,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  configuracoesWhatsapp,
  documentos,
  integracoesExternas,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { projetos, projetosUsuarios, usuarios } from "../../../../../../database/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { CORE_DB, type CoreDb } from "../../../database/database.module"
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
import { VitrineIngestService } from "../../vitrine-ingest/vitrine-ingest.service"
import { CredenciaisCipherService } from "../../vitrine-integracoes/credenciais-cipher.service"
import {
  IntegracaoExecucaoError,
  VITRINE_INTEGRACOES_TRANSPORTE,
  type IntegracoesTransporte,
  type PedidoRequisicaoExterna,
} from "../../vitrine-integracoes/execucao-tipos"
import { VitrineIntegracoesService } from "../../vitrine-integracoes/vitrine-integracoes.service"
import {
  WHATSAPP_VITRINE_TRANSPORTE,
  type ProvisionarWhatsappEntrada,
  type SincronizarPoliticaWhatsappEntrada,
  type WhatsappVitrineTransporte,
} from "../../vitrine-whatsapp/whatsapp.tipos"
import { VitrineProvisionamentoService } from "../../vitrine-provisionamento/provisionamento.service"
import { VitrineProvisionamentoWorker } from "../../vitrine-provisionamento/provisionamento.worker"
import { VitrinePedidosEmailService } from "../vitrine-pedidos-email.service"
import type { EnvService } from "../../../config/env.service"

const hasMysql = Boolean(process.env.MYSQL_HOST)

// Determinísticos para a suíte; `??=` preserva o que o ambiente configurar.
process.env.VITRINE_INTEGRACOES_ENCRYPTION_KEY ??=
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
process.env.VITRINE_INGEST_MAX_CARACTERES ??= "200000"
process.env.VITRINE_INGEST_TIMEOUT_MS ??= "30000"
process.env.VITRINE_DOCUMENTOS_DIR ??= "/tmp/vitrine-isolamento-docs"
const DIR_DOCUMENTOS = process.env.VITRINE_DOCUMENTOS_DIR ?? "/tmp/vitrine-isolamento-docs"

/** Segunda chave — material de prova de que cifra não é intercambiável. */
const CHAVE_OUTRA = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899"
const CHAVE_ATUAL = process.env.VITRINE_INTEGRACOES_ENCRYPTION_KEY

const SLUG_GESTAO = "gestao-de-tarefas-global"

/** Marcadores únicos por cliente — a prova de não-cruzamento em toda camada. */
function sufixoUnico(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

interface CodigoCapturado {
  url: string
  metodo: string
  headers: Record<string, string>
}

describe.skipIf(!hasMysql)(
  "Isolamento entre clientes da Vitrine IA — 4 dimensões (macro #10, posição 10/11, subtarefa 3)",
  () => {
    let app: INestApplication
    let coreDb: CoreDb
    let pdb: ProjetoDb
    let projetoId: number
    let sufixo: string
    const usuariosCriados: Array<{ id: number; username: string }> = []
    let tokenAdminVitrine = ""
    let tokenOutroProjeto = ""

    // ── stubs capturadores (nenhuma rede; a barreira demonstrada é do serviço) ──
    const chamadasIntegracoes: CodigoCapturado[] = []
    const loginStartContas: string[] = []
    const gatewayStatusChamadas: number[] = []
    const provisionamentos: ProvisionarWhatsappEntrada[] = []
    const politicaSincronizada: Array<SincronizarPoliticaWhatsappEntrada> = []
    const propagacoesTools: Array<{ agentId: string; arquivos: Array<{ nome: string; conteudo: string }> }> = []

    const transporteIntegracoesStub: IntegracoesTransporte = {
      async executar(params: PedidoRequisicaoExterna) {
        chamadasIntegracoes.push({
          url: params.url,
          metodo: params.metodo,
          headers: { ...params.headers },
        })
        return { status: 200, dados: { ok: true } }
      },
    }

    const transporteWhatsappStub: WhatsappVitrineTransporte = {
      async loginStart(accountId: string) {
        loginStartContas.push(accountId)
        return {
          qr: `data:image/png;base64,QR-${accountId}`,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString().replace("Z", "+00:00"),
        }
      },
      async gatewayStatus() {
        gatewayStatusChamadas.push(Date.now())
        return [] // nenhuma conta conectada — o poll devolve o estado persistido
      },
      async provision(entrada: ProvisionarWhatsappEntrada) {
        provisionamentos.push(entrada)
        return { ok: true }
      },
      async sincronizarPolitica(entrada: SincronizarPoliticaWhatsappEntrada) {
        politicaSincronizada.push(entrada)
        return { ok: true }
      },
    }

    const consoleBridgeStub = {
      async escreverArquivosContexto(entrada: {
        agentId: string
        arquivos: Array<{ nome: string; conteudo: string }>
      }) {
        propagacoesTools.push({ agentId: entrada.agentId, arquivos: entrada.arquivos })
        return { ok: true, arquivosGravados: entrada.arquivos.length }
      },
      async criarAgente() {
        return { created: false, agentId: "stub" }
      },
    } as unknown as VitrineProvisionamentoService

    // estado compartilhado entre os `it` (execução sequencial dentro do describe)
    const clienteA = {
      nome: "Barbearia Alfa Isolada",
      email: `alfa.${Date.now()}@isolamento.example`,
      marcador: `CONHECIMENTO-EXCLUSIVO-ALFA-${sufixoUnico()}`,
      numero: "+5521988880001",
      credencial: `SEGREDО-CLIENTE-ALFA-${sufixoUnico()}`,
      token: "",
      pedidoId: 0,
      integracaoId: 0,
      agenteId: 0,
    }
    const clienteB = {
      nome: "Pet Shop Beta Isolado",
      email: `beta.${Date.now()}@isolamento.example`,
      marcador: `CONHECIMENTO-EXCLUSIVO-BETA-${sufixoUnico()}`,
      numero: "+5511977770002",
      credencial: `SEGREDО-CLIENTE-BETA-${sufixoUnico()}`,
      token: "",
      pedidoId: 0,
      integracaoId: 0,
      agenteId: 0,
    }

    const idsParaLimpar = {
      pedidoA: 0,
      pedidoB: 0,
      integracaoA: 0,
      integracaoB: 0,
      agenteA: 0,
      agenteB: 0,
    }

    async function criarPedidoPublico(
      nome: string,
      email: string,
      marcador: string,
    ): Promise<{ token: string; pedidoId: number }> {
      const res = await request(app.getHttpServer())
        .post("/api/vitrine/pedidos")
        .field(
          "dados",
          JSON.stringify({
            nomeNegocio: nome,
            nomeContato: "Responsável",
            email,
            telefone: "(21) 98816-1553",
            plano: "Pro",
            ciclo: "mensal",
            informacoesNegocio: `cliente de teste de isolamento ${sufixo}`,
            consentimentoLgpd: true,
          }),
        )
        .field("textoLivre", `texto livre ${marcador}`)
        .attach("arquivos", Buffer.from(marcador, "utf8"), {
          filename: "conhecimento.txt",
          contentType: "text/plain",
        })
      expect(res.status).toBe(201)
      const corpo = vitrinePedidoCriacaoRespostaSchema.parse(res.body)
      const linha = (
        await pdb
          .select({ id: pedidos.id })
          .from(pedidos)
          .where(eq(pedidos.tokenAcompanhamento, corpo.tokenAcompanhamento))
          .limit(1)
      ).at(0)!
      return { token: corpo.tokenAcompanhamento, pedidoId: Number(linha.id) }
    }

    function httpVitrine(
      method: "get" | "post" | "put" | "delete",
      path: string,
      token: string,
      body?: Record<string, unknown>,
    ) {
      const req = request(app.getHttpServer())[method](`/api/${SLUG_VITRINE_IA}/${path}`)
      const autenticado = req.set("Authorization", `Bearer ${token}`)
      return body !== undefined ? autenticado.send(body) : autenticado
    }

    beforeAll(async () => {
      sufixo = `iso-${Date.now()}`
      await mkdir(DIR_DOCUMENTOS, { recursive: true })

      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(VITRINE_INTEGRACOES_TRANSPORTE)
        .useValue(transporteIntegracoesStub)
        .overrideProvider(WHATSAPP_VITRINE_TRANSPORTE)
        .useValue(transporteWhatsappStub)
        .overrideProvider(VitrineProvisionamentoService)
        .useValue(consoleBridgeStub)
        // Worker neutralizado: a suíte não pode disparar provisionamento real
        // contra a fila de outros testes do ambiente compartilhado.
        .overrideProvider(VitrineProvisionamentoWorker)
        .useValue({})
        // E-mails de pedido (tarefa 1158): mock sem rede (gate env off nos
        // specs funcionais; 1 e-mail por evento de escrita — spy de contagem).
        .overrideProvider(VitrinePedidosEmailService)
        .useValue({
          enviarConfirmacao: vi.fn(async () => ({ enviado: true })),
          enviarMudancaStatus: vi.fn(async () => ({ enviado: true })),
        })
        .compile()
      app = moduleRef.createNestApplication()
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

      // Admin do projeto da vitrine (superfície CRUD da dimensão 2).
      const admin = await criarUsuarioCore(coreDb, usuariosCriados, "iso_vadmin", sufixo)
      await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: admin.id, perfil: "admin" })
      tokenAdminVitrine = await loginNaApp(app, admin.username, projetoId)

      // Usuário de OUTRO projeto (dimensão 4) — vínculo só com gestao-de-tarefas-global.
      const gestao = (
        await coreDb.select({ id: projetos.id }).from(projetos).where(eq(projetos.slug, SLUG_GESTAO))
      ).at(0)
      if (!gestao) throw new Error(`projeto ${SLUG_GESTAO} ausente no core — necessário à dimensão 4`)
      const intruso = await criarUsuarioCore(coreDb, usuariosCriados, "iso_outro", sufixo)
      await coreDb
        .insert(projetosUsuarios)
        .values({ projetoId: Number(gestao.id), usuarioId: intruso.id, perfil: "admin" })
      tokenOutroProjeto = await loginNaApp(app, intruso.username, Number(gestao.id))
    }, 300_000)

    afterAll(async () => {
      if (app) {
        if (pdb) {
          for (const id of [idsParaLimpar.integracaoA, idsParaLimpar.integracaoB]) {
            if (id) await pdb.delete(integracoesExternas).where(eq(integracoesExternas.id, id))
          }
          for (const pedidoId of [idsParaLimpar.pedidoA, idsParaLimpar.pedidoB]) {
            if (!pedidoId) continue
            const meusAgentes = (
              await pdb
                .select({ id: agentesProvisionados.id })
                .from(agentesProvisionados)
                .where(eq(agentesProvisionados.pedidoId, pedidoId))
            ).map((r) => Number(r.id))
            if (meusAgentes.length > 0) {
              await pdb
                .delete(configuracoesWhatsapp)
                .where(inArray(configuracoesWhatsapp.agenteId, meusAgentes))
            }
            await pdb.delete(agentesProvisionados).where(eq(agentesProvisionados.pedidoId, pedidoId))
            await pdb.delete(documentos).where(eq(documentos.pedidoId, pedidoId))
            await pdb.delete(pedidos).where(eq(pedidos.id, pedidoId))
          }
        }
        if (coreDb) {
          for (const u of usuariosCriados) {
            await coreDb.delete(projetosUsuarios).where(eq(projetosUsuarios.usuarioId, u.id))
            await coreDb.delete(usuarios).where(eq(usuarios.id, u.id))
          }
        }
        await app.close()
      }
      // Arquivos físicos desta suíte (chaves `pedido/{uuid}` gravadas nos dois
      // clientes) — removidas do diretório de documentos.
      if (pdb) {
        for (const cliente of [clienteA, clienteB]) {
          if (!cliente.pedidoId) continue
          const docs = await pdb
            .select({ caminho: documentos.caminhoArmazenamento })
            .from(documentos)
            .where(eq(documentos.pedidoId, cliente.pedidoId))
            .catch(() => [] as Array<{ caminho: string | null }>)
          for (const d of docs) {
            if (typeof d.caminho === "string") {
              await rm(join(DIR_DOCUMENTOS, ...d.caminho.split("/")), { force: true }).catch(() => undefined)
            }
          }
        }
      }
    }, 180_000)

    // ==========================================================================
    // DIMENSÃO 1 — storage / conhecimento
    // ==========================================================================

    it("pedidos A e B criados pela API pública (base das 4 dimensões)", async () => {
      const a = await criarPedidoPublico(clienteA.nome, clienteA.email, clienteA.marcador)
      const b = await criarPedidoPublico(clienteB.nome, clienteB.email, clienteB.marcador)
      clienteA.token = a.token
      clienteA.pedidoId = a.pedidoId
      clienteB.token = b.token
      clienteB.pedidoId = b.pedidoId
      idsParaLimpar.pedidoA = a.pedidoId
      idsParaLimpar.pedidoB = b.pedidoId
      expect(clienteA.token).not.toBe(clienteB.token)
      expect(clienteA.pedidoId).not.toBe(clienteB.pedidoId)
    })

    it("acompanhamento e consultas de documentos só enxergam o próprio pedido_id", async () => {
      const resA = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteA.token}`)
      expect(resA.status).toBe(200)
      const corpoA = vitrinePedidoAcompanhamentoSchema.parse(resA.body)
      expect(corpoA.nomeNegocio).toBe(clienteA.nome)
      expect(corpoA.documentos).toHaveLength(2) // txt anexado + texto_livre

      // Banco: os documentos do A têm pedido_id = A, e os do B = B — os
      // conjuntos são disjuntos (a consulta por pedido_id nunca mistura).
      const docsA = await pdb.select().from(documentos).where(eq(documentos.pedidoId, clienteA.pedidoId))
      const docsB = await pdb.select().from(documentos).where(eq(documentos.pedidoId, clienteB.pedidoId))
      expect(docsA.every((d) => Number(d.pedidoId) === clienteA.pedidoId)).toBe(true)
      expect(docsB.every((d) => Number(d.pedidoId) === clienteB.pedidoId)).toBe(true)
      const idsA = new Set(docsA.map((d) => Number(d.id)))
      expect(docsB.every((d) => !idsA.has(Number(d.id)))).toBe(true)

      // Chaves de armazenamento distintas e arquivo físico só com o conteúdo
      // do próprio cliente (storage nunca cruza byte).
      const caminhoTxtA = docsA.find((d) => d.tipoConteudo === "txt")!.caminhoArmazenamento!
      const caminhoTxtB = docsB.find((d) => d.tipoConteudo === "txt")!.caminhoArmazenamento!
      expect(caminhoTxtA).toMatch(/^pedido\/[0-9a-f-]+\//)
      expect(caminhoTxtB).toMatch(/^pedido\/[0-9a-f-]+\//)
      expect(caminhoTxtA).not.toBe(caminhoTxtB)
      expect((await readFile(join(DIR_DOCUMENTOS, ...caminhoTxtA.split("/")))).toString("utf8")).toBe(clienteA.marcador)
      expect((await readFile(join(DIR_DOCUMENTOS, ...caminhoTxtB.split("/")))).toString("utf8")).toBe(clienteB.marcador)

      // O payload de A nunca menciona B (nem vice-versa).
      const jsonA = JSON.stringify(resA.body)
      expect(jsonA).not.toContain(clienteB.nome)
      expect(jsonA).not.toContain(clienteB.marcador)
      const resB = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteB.token}`)
      expect(JSON.stringify(resB.body)).not.toContain(clienteA.nome)
      expect(JSON.stringify(resB.body)).not.toContain(clienteA.marcador)
    })

    it("token do cliente B no pedido A → 404/não-alcance: B nunca resolve A", async () => {
      // token válido do B jamais devolve o pedido A (o token é a única chave —
      // não existe caminho por id de pedido na superfície pública).
      const resB = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteB.token}`)
      expect(resB.status).toBe(200)
      expect(resB.body.nomeNegocio).toBe(clienteB.nome)
      expect(JSON.stringify(resB.body)).not.toContain(clienteA.nome)

      // tentar endereçar o pedido A por id numérico / token inexistente /
      // malformado → 404 (sem revelar existência nem formato).
      expect((await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteA.pedidoId}`)).status).toBe(404)
      expect((await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${"f".repeat(64)}`)).status).toBe(404)
      expect((await request(app.getHttpServer()).get("/api/vitrine/pedidos/nao-e-um-token")).status).toBe(404)

      // e as rotas escopadas por token não aceitam material de outro cliente:
      // antes dos agentes existirem, NENHUMA config de WhatsApp existe — e o
      // poll com o token válido do B morre em 404 próprio ("atendente ainda
      // não disponível"), sem jamais alcançar o pedido/config do A.
      const pollB = await request(app.getHttpServer())
        .get(`/api/vitrine/pedidos/${clienteB.token}/whatsapp`)
      expect(pollB.status).toBe(404)
      expect(JSON.stringify(pollB.body)).not.toContain(clienteA.nome)
      const agentesAeB = await pdb
        .select({ id: agentesProvisionados.id })
        .from(agentesProvisionados)
        .where(inArray(agentesProvisionados.pedidoId, [clienteA.pedidoId, clienteB.pedidoId]))
      expect(agentesAeB).toHaveLength(0)
      const cfgA = await pdb
        .select({ id: configuracoesWhatsapp.id })
        .from(configuracoesWhatsapp)
        .where(inArray(configuracoesWhatsapp.agenteId, agentesAeB.map((a) => Number(a.id))))
      expect(cfgA).toHaveLength(0)
    })

    it("ingest não cruza texto entre pedidos (processarPedido por pedido_id)", async () => {
      const ingest = app.get(VitrineIngestService, { strict: false })

      // ingest do A: só documentos do A recebem texto extraído;
      await ingest.processarPedido(clienteA.pedidoId)
      const docsA1 = await pdb.select().from(documentos).where(eq(documentos.pedidoId, clienteA.pedidoId))
      const docsB1 = await pdb.select().from(documentos).where(eq(documentos.pedidoId, clienteB.pedidoId))
      const txtA = docsA1.find((d) => d.tipoConteudo === "txt")!
      expect(String(txtA.textoExtraido)).toContain(clienteA.marcador)
      // B intocado: o txt do B segue sem texto extraído e o texto_livre do B
      // continua sendo o texto do próprio B.
      const txtB = docsB1.find((d) => d.tipoConteudo === "txt")!
      const livreB = docsB1.find((d) => d.tipoConteudo === "texto_livre")!
      expect(txtB.textoExtraido).toBeNull()
      expect(String(livreB.textoExtraido)).toContain(clienteB.marcador)
      expect(String(livreB.textoExtraido)).not.toContain(clienteA.marcador)

      // ingest do B: agora sim, com marca exclusiva do B — e A permanece só com A.
      await ingest.processarPedido(clienteB.pedidoId)
      const docsA2 = await pdb.select().from(documentos).where(eq(documentos.pedidoId, clienteA.pedidoId))
      const docsB2 = await pdb.select().from(documentos).where(eq(documentos.pedidoId, clienteB.pedidoId))
      const txtB2 = docsB2.find((d) => d.tipoConteudo === "txt")!
      expect(String(txtB2.textoExtraido)).toContain(clienteB.marcador)
      expect(String(txtB2.textoExtraido)).not.toContain(clienteA.marcador)
      for (const d of docsA2) {
        expect(String(d.textoExtraido ?? "")).not.toContain(clienteB.marcador)
      }
      // pedido nunca é tocado pelo ingest (status segue 'criado').
      const pA = (await pdb.select({ status: pedidos.status }).from(pedidos).where(eq(pedidos.id, clienteA.pedidoId)).limit(1)).at(0)!
      expect(pA.status).toBe("criado")
    })

    // ==========================================================================
    // DIMENSÃO 2 — credenciais de integrações externas
    // ==========================================================================

    it("credenciaisCifradas nunca sai em GET e coluna só guarda ciphertext próprio", async () => {
      const cria = async (pedidoId: number, nome: string, urlBase: string, credencial: string) => {
        const res = await httpVitrine("post", "integracoes_externas", tokenAdminVitrine, {
          pedidoId,
          nome,
          urlBase,
          tipoAutenticacao: "api_key",
          credenciaisCifradas: credencial,
        })
        expect(res.status).toBe(201)
        return Number(res.body.id)
      }
      clienteA.integracaoId = await cria(idsParaLimpar.pedidoA, `CRM Alfa ${sufixo}`, "https://crm-alfa.example.com/api/clientes", clienteA.credencial)
      clienteB.integracaoId = await cria(idsParaLimpar.pedidoB, `CRM Beta ${sufixo}`, "https://crm-beta.example.com/api/clientes", clienteB.credencial)
      idsParaLimpar.integracaoA = clienteA.integracaoId
      idsParaLimpar.integracaoB = clienteB.integracaoId

      // nenhuma resposta (create/listar/detalhar) traz a chave nem o claro.
      const detalheA = await httpVitrine("get", `integracoes_externas/${clienteA.integracaoId}`, tokenAdminVitrine)
      const detalheB = await httpVitrine("get", `integracoes_externas/${clienteB.integracaoId}`, tokenAdminVitrine)
      expect(detalheA.status).toBe(200)
      expect(detalheB.status).toBe(200)
      for (const res of [detalheA, detalheB]) {
        expect(res.body).not.toHaveProperty("credenciaisCifradas")
        expect(JSON.stringify(res.body)).not.toContain(clienteA.credencial)
        expect(JSON.stringify(res.body)).not.toContain(clienteB.credencial)
      }
      const listaA = await httpVitrine("get", `integracoes_externas?pedidoId=${clienteA.pedidoId}`, tokenAdminVitrine)
      expect(listaA.status).toBe(200)
      expect(listaA.body.items).toHaveLength(1)
      const listaB = await httpVitrine("get", `integracoes_externas?pedidoId=${clienteB.pedidoId}`, tokenAdminVitrine)
      expect(listaB.status).toBe(200)
      expect(listaB.body.items).toHaveLength(1)
      for (const lista of [listaA, listaB]) {
        expect((lista.body.items as Array<Record<string, unknown>>).every((i) => !("credenciaisCifradas" in i))).toBe(true)
        expect(JSON.stringify(lista.body)).not.toContain(clienteA.credencial)
        expect(JSON.stringify(lista.body)).not.toContain(clienteB.credencial)
      }

      // banco: dois ciphertexts `enc:v1:` DISTINTOS, cada um decryptável só
      // pela chave configurada e cada um preso ao próprio pedido_id.
      const brutas = await pdb
        .select({
          id: integracoesExternas.id,
          pedidoId: integracoesExternas.pedidoId,
          credenciais: integracoesExternas.credenciaisCifradas,
        })
        .from(integracoesExternas)
        .where(inArray(integracoesExternas.id, [clienteA.integracaoId, clienteB.integracaoId]))
      expect(brutas).toHaveLength(2)
      const porId = Object.fromEntries(brutas.map((b) => [Number(b.id), b]))
      const blobA = String(porId[clienteA.integracaoId]!.credenciais)
      const blobB = String(porId[clienteB.integracaoId]!.credenciais)
      expect(blobA).toMatch(/^enc:v1:/)
      expect(blobB).toMatch(/^enc:v1:/)
      expect(blobA).not.toBe(blobB)
      expect(Number(porId[clienteA.integracaoId]!.pedidoId)).toBe(clienteA.pedidoId)
      expect(Number(porId[clienteB.integracaoId]!.pedidoId)).toBe(clienteB.pedidoId)
      const cipher = app.get(CredenciaisCipherService, { strict: false })
      expect(cipher.decifrar(blobA)).toBe(clienteA.credencial)
      expect(cipher.decifrar(blobB)).toBe(clienteB.credencial)
    })

    it("chave de cifra não intercambiável entre pedidos: decifrar sob outra chave falha limpo", async () => {
      const brutas = await pdb
        .select({
          id: integracoesExternas.id,
          credenciais: integracoesExternas.credenciaisCifradas,
        })
        .from(integracoesExternas)
        .where(inArray(integracoesExternas.id, [clienteA.integracaoId, clienteB.integracaoId]))
      const porId = Object.fromEntries(brutas.map((b) => [Number(b.id), b]))
      const blobA = String(porId[clienteA.integracaoId]!.credenciais)

      // instância com OUTRA chave (simula outro contexto de cifra): o blob do
      // cliente A é ilegível — falha limpa, sem vazar material em nenhum lugar.
      const outraChave = new CredenciaisCipherService({
        vitrineIntegracoesEncryptionKey: CHAVE_OUTRA,
      } as unknown as EnvService)
      expect(CHAVE_OUTRA).not.toBe(CHAVE_ATUAL)
      let mensagem = ""
      try {
        outraChave.decifrar(blobA)
      } catch (erro) {
        mensagem = (erro as Error).message
      }
      expect(mensagem).toMatch(/chave|formato/i)
      expect(mensagem).not.toContain(clienteA.credencial)
      expect(mensagem).not.toContain(blobA)
      expect(outraChave.pareceCifrado(blobA)).toBe(true) // formato ok — a barreira é a chave

      // e o recíproco: texto cifrado sob a outra chave nunca abre pela atual
      // (material de um cliente não atravessa para o serviço do outro projeto de cifra).
      const blobFora = outraChave.cifrar(clienteB.credencial)
      const cipherReal = app.get(CredenciaisCipherService, { strict: false })
      expect(() => cipherReal.decifrar(blobFora)).toThrow(/Credencial inválida/)
    })

    it("bridge executa só no escopo do próprio cliente: WHERE id+pedido_id antes de qualquer rede", async () => {
      const executor = app.get(VitrineIntegracoesService, { strict: false })
      const chamadasAntes = chamadasIntegracoes.length

      // positivo: A executa a integração de A → 1 chamada de rede com a
      // credencial do PRÓPRIO A descripta no header.
      const okA = await executor.executarFerramenta({ pedidoId: clienteA.pedidoId, integracaoId: clienteA.integracaoId })
      expect(okA.ok).toBe(true)
      expect(chamadasIntegracoes.length).toBe(chamadasAntes + 1)
      const chamadaA = chamadasIntegracoes[chamadasIntegracoes.length - 1]!
      expect(chamadaA.url).toContain("crm-alfa.example.com")
      expect(chamadaA.headers.authorization).toBe(`Bearer ${clienteA.credencial}`)

      // cruzado B→(integração do A): recusa ANTES da rede — nenhuma chamada
      // nova, nenhuma credencial trafega, mensagem sem material sensível.
      const chamadasPosA = chamadasIntegracoes.length
      await expect(
        executor.executarFerramenta({ pedidoId: clienteB.pedidoId, integracaoId: clienteA.integracaoId }),
      ).rejects.toThrow(IntegracaoExecucaoError)
      let erro1 = ""
      try {
        await executor.executarFerramenta({ pedidoId: clienteB.pedidoId, integracaoId: clienteA.integracaoId })
      } catch (erro) {
        erro1 = (erro as Error).message
      }
      expect(erro1).toMatch(/não pertence ao pedido/)
      expect(chamadasIntegracoes.length).toBe(chamadasPosA)
      expect(erro1).not.toContain(clienteA.credencial)
      expect(erro1).not.toContain("enc:v1:")

      // cruzado A→(integração do B): mesma recusa.
      await expect(
        executor.executarFerramenta({ pedidoId: clienteA.pedidoId, integracaoId: clienteB.integracaoId }),
      ).rejects.toThrow(/não pertence ao pedido/)
      expect(chamadasIntegracoes.length).toBe(chamadasPosA)

      // positivo espelhado: B executa a integração de B com a credencial do B.
      const okB = await executor.executarFerramenta({ pedidoId: clienteB.pedidoId, integracaoId: clienteB.integracaoId })
      expect(okB.ok).toBe(true)
      const chamadaB = chamadasIntegracoes[chamadasIntegracoes.length - 1]!
      expect(chamadaB.url).toContain("crm-beta.example.com")
      expect(chamadaB.headers.authorization).toBe(`Bearer ${clienteB.credencial}`)

      // nenhuma chamada de rede levou credencial trocada (prova estrutural).
      const comCredA = chamadasIntegracoes.filter((c) => c.headers.authorization === `Bearer ${clienteA.credencial}`)
      const comCredB = chamadasIntegracoes.filter((c) => c.headers.authorization === `Bearer ${clienteB.credencial}`)
      expect(comCredA.every((c) => c.url.includes("crm-alfa"))).toBe(true)
      expect(comCredB.every((c) => c.url.includes("crm-beta"))).toBe(true)
    })

    // ==========================================================================
    // DIMENSÃO 3 — configs (configuracoes_whatsapp + personalidade)
    // ==========================================================================

    it("personalidade do agente é isolada por pedido (row própria; nada vaza no público)", async () => {
      // Os agentes são gravados pelo pipeline backend (worker) — semeia as
      // duas linhas com personalidades marcadas, como a entrega faria.
      const criaAgente = async (pedidoId: number, openclawId: string, nome: string, marcador: string) => {
        await pdb.insert(agentesProvisionados).values({
          pedidoId,
          openclawAgenteId: openclawId,
          nome,
          status: "ativo",
          personalidade: { contratoVersao: "v1", identidade: { nome: marcador } },
        })
        const linha = (
          await pdb
            .select({ id: agentesProvisionados.id })
            .from(agentesProvisionados)
            .where(eq(agentesProvisionados.openclawAgenteId, openclawId))
            .limit(1)
        ).at(0)!
        return Number(linha.id)
      }
      clienteA.agenteId = await criaAgente(clienteA.pedidoId, `ocw-${sufixo}-alfa`, `Atendente Alfa ${sufixo}`, clienteA.marcador)
      clienteB.agenteId = await criaAgente(clienteB.pedidoId, `ocw-${sufixo}-beta`, `Atendente Beta ${sufixo}`, clienteB.marcador)
      idsParaLimpar.agenteA = clienteA.agenteId
      idsParaLimpar.agenteB = clienteB.agenteId

      // CRUD (painel da Global): detalhar a linha do A devolve SÓ a
      // personalidade do A; idem B — as linhas não se misturam.
      const agenteA = await httpVitrine("get", `agentes_provisionados/${clienteA.agenteId}`, tokenAdminVitrine)
      const agenteB = await httpVitrine("get", `agentes_provisionados/${clienteB.agenteId}`, tokenAdminVitrine)
      expect(agenteA.status).toBe(200)
      expect(Number(agenteA.body.pedidoId ?? agenteA.body.pedido_id)).toBe(clienteA.pedidoId)
      expect(JSON.stringify(agenteA.body)).toContain(clienteA.marcador)
      expect(JSON.stringify(agenteA.body)).not.toContain(clienteB.marcador)
      expect(JSON.stringify(agenteB.body)).toContain(clienteB.marcador)
      expect(JSON.stringify(agenteB.body)).not.toContain(clienteA.marcador)

      // Público (cliente): o acompanhamento nunca menciona personalidade.
      const resA = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteA.token}`)
      expect(JSON.stringify(resA.body)).not.toContain("personalidade")
      expect(JSON.stringify(resA.body)).not.toContain("contratoVersao")
    })

    it("configuracoes_whatsapp: alcance grava e propaga SÓ para o agente do próprio pedido", async () => {
      const resA = await request(app.getHttpServer())
        .put(`/api/vitrine/pedidos/${clienteA.token}/whatsapp/alcance`)
        .send({ alcance: "whitelist", numerosPermitidos: [clienteA.numero] })
      expect(resA.status).toBe(200)
      expect(resA.body.numerosPermitidos).toEqual([clienteA.numero])
      expect(propagacoesTools).toHaveLength(1)
      expect(propagacoesTools[0]!.agentId).toBe(`ocw-${sufixo}-alfa`)

      // linha criada presa ao agente do A (WHERE id+agente_id).
      const cfgA = (
        await pdb
          .select()
          .from(configuracoesWhatsapp)
          .where(eq(configuracoesWhatsapp.agenteId, clienteA.agenteId))
          .limit(1)
      ).at(0)!
      expect(Number(cfgA.agenteId)).toBe(clienteA.agenteId)
      expect(cfgA.alcance).toBe("whitelist")
      expect(JSON.stringify(cfgA.numerosPermitidos)).toContain(clienteA.numero)

      // B ainda não tem NENHUMA config — e o poll de B mostra o estado inicial
      // do B, jamais o whitelist do A.
      const cfgB = await pdb
        .select({ id: configuracoesWhatsapp.id })
        .from(configuracoesWhatsapp)
        .where(eq(configuracoesWhatsapp.agenteId, clienteB.agenteId))
      expect(cfgB).toHaveLength(0)
      const pollB = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteB.token}/whatsapp`)
      expect(pollB.status).toBe(200)
      expect(pollB.body.alcance).toBe("todos")
      expect(pollB.body.numerosPermitidos).toBeNull()
      expect(JSON.stringify(pollB.body)).not.toContain(clienteA.numero)

      // alcance do B só toca o agente do B.
      const resB = await request(app.getHttpServer())
        .put(`/api/vitrine/pedidos/${clienteB.token}/whatsapp/alcance`)
        .send({ alcance: "whitelist", numerosPermitidos: [clienteB.numero] })
      expect(resB.status).toBe(200)
      expect(propagacoesTools).toHaveLength(2)
      expect(propagacoesTools[1]!.agentId).toBe(`ocw-${sufixo}-beta`)

      // A política no BFF segue o mesmo isolamento: uma chamada por
      // cliente, sempre na conta derivada do próprio pedido.
      expect(politicaSincronizada.map((p) => p.accountId)).toEqual([
        `vitrine-ocw-${sufixo}-alfa`,
        `vitrine-ocw-${sufixo}-beta`,
      ])
      expect(politicaSincronizada.every((p) => p.alcance === "whitelist" && p.bloqueados.length === 0)).toBe(true)

      // polls definitivos: cada cliente vê SOMENTE os próprios números.
      const pollA2 = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteA.token}/whatsapp`)
      const pollB2 = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteB.token}/whatsapp`)
      expect(pollA2.body.numerosPermitidos).toEqual([clienteA.numero])
      expect(pollB2.body.numerosPermitidos).toEqual([clienteB.numero])
      expect(JSON.stringify(pollA2.body)).not.toContain(clienteB.numero)
      expect(JSON.stringify(pollB2.body)).not.toContain(clienteA.numero)
    })

    it("QR de pareamento toca apenas a conta derivada do próprio cliente", async () => {
      const qrA = await request(app.getHttpServer()).post(`/api/vitrine/pedidos/${clienteA.token}/whatsapp/qr`)
      expect(qrA.status).toBe(201)
      const qrB = await request(app.getHttpServer()).post(`/api/vitrine/pedidos/${clienteB.token}/whatsapp/qr`)
      expect(qrB.status).toBe(201)

      expect(loginStartContas).toEqual([
        `vitrine-ocw-${sufixo}-alfa`,
        `vitrine-ocw-${sufixo}-beta`,
      ])
      expect(qrA.body.qr).toContain(`vitrine-ocw-${sufixo}-alfa`)
      expect(qrA.body.qr).not.toContain(`vitrine-ocw-${sufixo}-beta`)
      expect(qrB.body.qr).toContain(`vitrine-ocw-${sufixo}-beta`)
      expect(qrB.body.qr).not.toContain(`vitrine-ocw-${sufixo}-alfa`)

      // o QR do A nunca aparece no poll do B (cache é por config.id do próprio agente).
      const pollB = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteB.token}/whatsapp`)
      expect(JSON.stringify(pollB.body)).not.toContain(qrA.body.qr)
      expect(pollB.body.qr).toContain(`vitrine-ocw-${sufixo}-beta`)

      // pedido do vizinho sem token válido não gera QR em conta alheia.
      const intruso = await request(app.getHttpServer()).post(`/api/vitrine/pedidos/${"e".repeat(64)}/whatsapp/qr`)
      expect(intruso.status).toBe(404)
      expect(loginStartContas).toHaveLength(2) // nenhuma chamada nova
    })

    // ==========================================================================
    // DIMENSÃO 4 — CRUD escopado por projeto/slug
    // ==========================================================================

    it("sessão de OUTRO projeto não alcança os resources da vitrine (404, sem efeito no banco)", async () => {
      const antes = (
        await pdb.select({ id: planos.id }).from(planos).where(eq(planos.nome, `Plano Intruso ${sufixo}`))
      ).length

      const listar = await httpVitrine("get", "pedidos", tokenOutroProjeto)
      expect(listar.status).toBe(404)

      const detalhar = await httpVitrine("get", `pedidos/${clienteA.pedidoId}`, tokenOutroProjeto)
      expect(detalhar.status).toBe(404)

      const criar = await httpVitrine("post", "planos", tokenOutroProjeto, {
        nome: `Plano Intruso ${sufixo}`,
        planoProdutoSlug: "pro",
      })
      expect(criar.status).toBe(404)
      const depois = (
        await pdb.select({ id: planos.id }).from(planos).where(eq(planos.nome, `Plano Intruso ${sufixo}`))
      ).length
      expect(depois).toBe(antes) // nada persistido

      const editar = await httpVitrine(
        "put",
        `pedidos/${clienteA.pedidoId}`,
        tokenOutroProjeto,
        { telefone: "(21) 97777-0000" },
      )
      expect(editar.status).toBe(404)

      const excluir = await httpVitrine("delete", `pedidos/${clienteA.pedidoId}`, tokenOutroProjeto)
      expect(excluir.status).toBe(404)

      // o pedido do cliente A permanece íntegro (nenhum efeito lateral):
      const linhaA = (
        await pdb.select({ telefone: pedidos.telefone }).from(pedidos).where(eq(pedidos.id, clienteA.pedidoId)).limit(1)
      ).at(0)!
      expect(linhaA.telefone).toBe("(21) 98816-1553")
    })

    it("sessão da vitrine não alcança resources de outro slug; sem token é 401; slug inexistente não casa CRUD", async () => {
      // token do projeto vitrine → resources de gestao-de-tarefas-global:
      // nunca 200 (403/404 — barreira de tenancy/escopo do outro projeto).
      const cross = await request(app.getHttpServer())
        .get(`/api/${SLUG_GESTAO}/tarefas`)
        .set("Authorization", `Bearer ${tokenAdminVitrine}`)
      expect([401, 403, 404]).toContain(cross.status)

      // sem token: as rotas do CRUD exigem auth.
      const anonimo = await request(app.getHttpServer()).get(`/api/${SLUG_VITRINE_IA}/pedidos`)
      expect(anonimo.status).toBe(401)

      // slug falso na frente de rota do CRUD nunca lista documentos
      // de pedido nenhum (`vitrine` não é slug registrado — o da vitrine é
      // `vitrine-ia-loja-de-atendentes-virtuais`).
      const slugFalso = await request(app.getHttpServer())
        .get("/api/vitrine/documentos")
        .set("Authorization", `Bearer ${tokenAdminVitrine}`)
      expect([401, 403, 404]).toContain(slugFalso.status)

      // controle positivo: o admin da vitrine enxerga os próprios resources
      // (a barreira acima é escopo, não CRUD quebrado).
      const okA = await httpVitrine("get", `pedidos?id=${clienteA.pedidoId}`, tokenAdminVitrine)
      expect(okA.status).toBe(200)
      expect((okA.body.items as Array<Record<string, unknown>>).map((i) => Number(i.id))).toContain(clienteA.pedidoId)
      const okB = await httpVitrine("get", `pedidos?id=${clienteB.pedidoId}`, tokenAdminVitrine)
      expect(okB.status).toBe(200)
      expect((okB.body.items as Array<Record<string, unknown>>).map((i) => Number(i.id))).toContain(clienteB.pedidoId)
    })

    it("evidência cirúrgica final: nenhum GET público/admin devolve material sensível do outro cliente", async () => {
      // varredura nas superfícies de ambos os clientes com a marca do vizinho.
      const alvos: Array<() => Promise<{ status: number; body: unknown }>> = [
        () => request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteA.token}`),
        () => request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteB.token}`),
        () => request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteA.token}/whatsapp`),
        () => request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteB.token}/whatsapp`),
        () => httpVitrine("get", `pedidos?id=${clienteA.pedidoId}`, tokenAdminVitrine),
        () => httpVitrine("get", `pedidos?id=${clienteB.pedidoId}`, tokenAdminVitrine),
        () => httpVitrine("get", `documentos?pedidoId=${clienteA.pedidoId}`, tokenAdminVitrine),
        () => httpVitrine("get", `documentos?pedidoId=${clienteB.pedidoId}`, tokenAdminVitrine),
        () => httpVitrine("get", `integracoes_externas?pedidoId=${clienteA.pedidoId}`, tokenAdminVitrine),
        () => httpVitrine("get", `integracoes_externas?pedidoId=${clienteB.pedidoId}`, tokenAdminVitrine),
        () => httpVitrine("get", `agentes_provisionados?pedidoId=${clienteA.pedidoId}`, tokenAdminVitrine),
        () => httpVitrine("get", `agentes_provisionados?pedidoId=${clienteB.pedidoId}`, tokenAdminVitrine),
      ]
      for (const chamada of alvos) {
        const res = await chamada()
        expect(res.status).toBe(200)
        const json = JSON.stringify(res.body)
        expect(json).not.toContain("credenciaisCifradas")
        expect(json).not.toContain(clienteA.credencial)
        expect(json).not.toContain(clienteB.credencial)
        expect(json).not.toContain("enc:v1:")
      }
      // cruzamento de identidade: nada do A no response do B e vice-versa nos
      // payloads escopados por token (as listas admin são do painel Global —
      // lá vale a projeção write-only, já assertida acima).
      const acompanhaA = await request(app.getHttpServer()).get(`/api/vitrine/pedidos/${clienteA.token}`)
      expect(JSON.stringify(acompanhaA.body)).not.toContain(clienteB.token)
      expect(JSON.stringify(acompanhaA.body)).not.toContain(clienteB.marcador)
    })
  },
)
