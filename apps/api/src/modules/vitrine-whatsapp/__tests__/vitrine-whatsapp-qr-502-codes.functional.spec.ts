// @vitest-environment node
/**
 * Teste FUNCIONAL (task-p16-1266): os 502 das rotas QR do WhatsApp seguem o
 * contrato ApiError com `code` por causa e mensagem acionável, NA RESPOSTA
 * HTTP real (Nest bootado + MySQL do ambiente + filtro global de exceções).
 * `*.functional.spec.ts` é excluída do `npm test` (rodar separadamente).
 *
 * Execução ad-hoc (a partir da RAIZ do worktree):
 *   set -a; source .env; set +a
 *   export MYSQL_HOST=host.docker.internal
 *   npx vitest run --config vitest.502-codes.tmp.config.ts \
 *     apps/api/src/modules/vitrine-whatsapp/__tests__/vitrine-whatsapp-qr-502-codes.functional.spec.ts
 *   (config temporária DENTRO da raiz — incluir só este arquivo,
 *    `environment: node`, `setupFiles: ["./test/setup.ts"]`; apagar depois)
 *
 * Casos (as três causas exigidas pelos critérios de aceite, nas DUAS rotas
 * do fluxo QR — pública `/api/vitrine/pedidos/:token/whatsapp/qr` e cliente
 * `/api/vitrine/cliente/whatsapp/qr`):
 * 1. VITRINE_WHATSAPP_BFF_UPSTREAM ausente → 502 `WHATSAPP_GATEWAY_CONFIG`
 *    com mensagem citando a variável;
 * 2. gateway inacessível (porta morta → ECONNREFUSED) → 502
 *    `WHATSAPP_GATEWAY_UNAVAILABLE` («tente novamente», SEM citar variável);
 * 3. BFF sem o endpoint (stub HTTP responde 404) → 502
 *    `WHATSAPP_GATEWAY_ENDPOINT_AUSENTE` (diferenciação do transporte 1264).
 * Além disso: nenhum segredo no corpo — o token do BFF (sentinela injetada
 * via getter real do EnvService) jamais aparece no JSON da resposta.
 *
 * A ponte real (`HttpWhatsappVitrineTransporte`) é exercitada de ponta a
 * ponta; só a LEITURA do ambiente é interceptada (getter do EnvService via
 * spy no protótipo — o bridge lê por chamada, RF-22). Higiene: pedido/agente/
 * config e usuários sufixados removidos no afterAll.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { createServer, type Server } from "node:http"
import { randomBytes } from "node:crypto"
import { eq, inArray } from "drizzle-orm"
import { projetos, projetosUsuarios, usuarios } from "../../../../../../database/schema"
import {
  agentesProvisionados,
  configuracoesWhatsapp,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { EnvService } from "../../../config/env.service"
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

const hasMysql = Boolean(process.env.MYSQL_HOST)

const SENTINELA_TOKEN = "***"

describe.skipIf(!hasMysql)(
  "502 das rotas QR do WhatsApp — ApiError {code,message} por causa (E2E real)",
  () => {
    let app: INestApplication
    let coreDb: CoreDb
    let pdb: ProjetoDb
    let projetoId: number
    let stubServer: Server | null = null
    const sufixo = Math.random().toString(36).slice(2, 8)
    const usuariosCriados: Array<{ id: number; username: string }> = []
    const pedidosCriados: number[] = []
    const agentesCriados: number[] = []
    let tokenPublico = ""
    let tokenCliente = ""

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
      app = moduleRef.createNestApplication()
      configureApp(app)
      await app.init()

      coreDb = app.get<CoreDb>(CORE_DB)
      const factory = app.get<ProjectDbFactory>(PROJECT_DB_FACTORY)
      const projeto = (
        await coreDb.select({ id: projetos.id }).from(projetos).where(eq(projetos.slug, SLUG_VITRINE_IA)).limit(1)
      ).at(0)
      if (!projeto) throw new Error(`projeto ${SLUG_VITRINE_IA} ausente no core`)
      projetoId = Number(projeto.id)
      pdb = await factory.obter({ id: projetoId })
      const plano = (await pdb.select({ id: planos.id }).from(planos).limit(1)).at(0)
      if (!plano) throw new Error("nenhum plano seedado no projeto da vitrine")

      // Pedido "entregue" com agente ativo — um para a rota pública (token de
      // acompanhamento) e outro para a rota do cliente autenticado (e-mail casa).
      const seedPedidoComAgente = async (
        token: string,
        email: string,
        rotulo: string,
      ): Promise<void> => {
        await pdb.insert(pedidos).values({
          nomeNegocio: `Negocio 502 ${rotulo} ${sufixo}`,
          nomeContato: "Contato",
          email,
          telefone: "+5511999990000",
          planoId: Number(plano.id),
          ciclo: "mensal",
          status: "entregue",
          consentimentoLgpd: true,
          tokenAcompanhamento: token,
          linkAgente: `https://vitrine.example/agente/${rotulo}-${sufixo}`,
        })
        const linha = (
          await pdb.select({ id: pedidos.id }).from(pedidos).where(eq(pedidos.tokenAcompanhamento, token)).limit(1)
        ).at(0)
        if (!linha) throw new Error(`pedido ${rotulo} não criado`)
        const pedidoId = Number(linha.id)
        pedidosCriados.push(pedidoId)
        await pdb.insert(agentesProvisionados).values({
          pedidoId,
          openclawAgenteId: `oc_502_${rotulo}_${sufixo}`,
          nome: `Agente 502 ${rotulo} ${sufixo}`,
          status: "ativo",
        })
        const agente = (
          await pdb
            .select({ id: agentesProvisionados.id })
            .from(agentesProvisionados)
            .where(eq(agentesProvisionados.pedidoId, pedidoId))
            .limit(1)
        ).at(0)
        if (agente) agentesCriados.push(Number(agente.id))
      }

      tokenPublico = randomBytes(32).toString("hex")
      await seedPedidoComAgente(tokenPublico, `pub_${sufixo}@exemplo.com`, "pub")

      const u1 = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_q502", sufixo)
      await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: u1.id, perfil: "visualizador" })
      tokenCliente = await loginNaApp(app, u1.username, projetoId)
      await seedPedidoComAgente(
        randomBytes(32).toString("hex"),
        `${u1.username}@exemplo.com`,
        "cli",
      )
    })

    afterAll(async () => {
      try {
        if (agentesCriados.length > 0) {
          await pdb.delete(configuracoesWhatsapp).where(inArray(configuracoesWhatsapp.agenteId, agentesCriados))
        }
        if (pedidosCriados.length > 0) {
          await pdb.delete(pedidos).where(inArray(pedidos.id, pedidosCriados)) // cascade nos filhos
        }
        for (const u of usuariosCriados) {
          await coreDb.delete(projetosUsuarios).where(eq(projetosUsuarios.usuarioId, u.id))
          await coreDb.delete(usuarios).where(eq(usuarios.id, u.id))
        }
        if (stubServer) {
          stubServer.closeAllConnections()
          stubServer.close()
          stubServer = null
        }
      } finally {
        await app?.close()
      }
    })

    afterEach(() => {
      vi.restoreAllMocks()
      if (stubServer) {
        stubServer.closeAllConnections()
        stubServer.close()
        stubServer = null
      }
    })

    /** Intercepta apenas a LEITURA do ambiente (bridge real lê por chamada). */
    function simularEnvBff(opts: { upstream?: string; lancador?: "ausente" }): void {
      vi.spyOn(EnvService.prototype, "vitrineWhatsappBffToken", "get").mockReturnValue(SENTINELA_TOKEN)
      if (opts.lancador === "ausente") {
        vi.spyOn(EnvService.prototype, "vitrineWhatsappBffUpstream", "get").mockImplementation(() => {
          throw new Error(
            "Variável de ambiente ausente: VITRINE_WHATSAPP_BFF_UPSTREAM — copie .env.example para .env e ajuste.",
          )
        })
        return
      }
      vi.spyOn(EnvService.prototype, "vitrineWhatsappBffUpstream", "get").mockReturnValue(
        opts.upstream ?? "http://127.0.0.1:59997",
      )
    }

    /** Stub que responde 404 a tudo (BFF sem o endpoint de login). */
    async function upstreamSemEndpoint(): Promise<string> {
      const server = createServer((_req, res) => {
        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "not_found" }))
      })
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      stubServer = server
      const addr = server.address()
      if (addr === null || typeof addr === "string") throw new Error("stub sem porta")
      return `http://127.0.0.1:${addr.port}`
    }

    const qrPublico = () =>
      request(app.getHttpServer()).post(`/api/vitrine/pedidos/${tokenPublico}/whatsapp/qr`)
    const qrCliente = () =>
      request(app.getHttpServer())
        .post("/api/vitrine/cliente/whatsapp/qr")
        .set("Authorization", `Bearer ${tokenCliente}`)

    /**
     * Invariantes comuns a todo 502 do fluxo (contrato ApiError + segredo).
     * `details` pode carregar diagnóstico (stack/response) quando o ambiente
     * liga EXPOSE_REAL_ERRORS fora de produção — comportamento pré-existente
     * do filtro, gated por env. As garantias do contrato valem para os campos
     * SEMPRE presentes (`code`/`message`) e para a ausência do segredo em
     * todo o corpo — o stack jamais contém o token do BFF.
     */
    function assertCorpo502(res: request.Response, code: string): void {
      expect(res.status).toBe(502)
      expect(typeof res.body?.code).toBe("string")
      expect(res.body.code).toBe(code)
      expect(typeof res.body?.message).toBe("string")
      expect(res.body.message.length).toBeGreaterThan(20)
      // Campos do contrato sem internals/segredo:
      const campos = `${res.body.code} ${res.body.message}`
      expect(campos).not.toContain(SENTINELA_TOKEN)
      expect(campos).not.toMatch(/Bearer/i)
      expect(res.body.message).not.toMatch(/\bat\s+\S+\.ts:\d+/)
      // Segredo jamais em QUALQUER parte do corpo (inclusive diagnóstico):
      expect(JSON.stringify(res.body)).not.toContain(SENTINELA_TOKEN)
    }

    describe("POST /api/vitrine/pedidos/:token/whatsapp/qr (rota pública)", () => {
      it("sem VITRINE_WHATSAPP_BFF_UPSTREAM → 502 WHATSAPP_GATEWAY_CONFIG citando a variável", async () => {
        simularEnvBff({ lancador: "ausente" })
        const res = await qrPublico()
        assertCorpo502(res, "WHATSAPP_GATEWAY_CONFIG")
        expect(res.body.message).toMatch(/VITRINE_WHATSAPP_BFF_UPSTREAM/)
      })

      it("gateway inacessível (rede) → 502 WHATSAPP_GATEWAY_UNAVAILABLE, sem citar variável", async () => {
        simularEnvBff({ upstream: "http://127.0.0.1:59997" })
        const res = await qrPublico()
        assertCorpo502(res, "WHATSAPP_GATEWAY_UNAVAILABLE")
        expect(res.body.message).not.toMatch(/VITRINE_WHATSAPP_BFF_UPSTREAM/)
        expect(res.body.message).toMatch(/Tente novamente/)
      })

      it("BFF sem o endpoint (404) → 502 WHATSAPP_GATEWAY_ENDPOINT_AUSENTE", async () => {
        const url = await upstreamSemEndpoint()
        simularEnvBff({ upstream: url })
        const res = await qrPublico()
        assertCorpo502(res, "WHATSAPP_GATEWAY_ENDPOINT_AUSENTE")
        expect(res.body.message).toMatch(/não atende o endpoint/)
      })
    })

    describe("POST /api/vitrine/cliente/whatsapp/qr (rota autenticada)", () => {
      it("sem VITRINE_WHATSAPP_BFF_UPSTREAM → 502 WHATSAPP_GATEWAY_CONFIG citando a variável", async () => {
        simularEnvBff({ lancador: "ausente" })
        const res = await qrCliente()
        assertCorpo502(res, "WHATSAPP_GATEWAY_CONFIG")
        expect(res.body.message).toMatch(/VITRINE_WHATSAPP_BFF_UPSTREAM/)
      })

      it("gateway inacessível (rede) → 502 WHATSAPP_GATEWAY_UNAVAILABLE", async () => {
        simularEnvBff({ upstream: "http://127.0.0.1:59997" })
        const res = await qrCliente()
        assertCorpo502(res, "WHATSAPP_GATEWAY_UNAVAILABLE")
      })

      it("BFF sem o endpoint (404) → 502 WHATSAPP_GATEWAY_ENDPOINT_AUSENTE", async () => {
        const url = await upstreamSemEndpoint()
        simularEnvBff({ upstream: url })
        const res = await qrCliente()
        assertCorpo502(res, "WHATSAPP_GATEWAY_ENDPOINT_AUSENTE")
      })
    })
  },
)
