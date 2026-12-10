// @vitest-environment node
/**
 * Teste FUNCIONAL do `GET /api/vitrine/cliente/me` (tarefa "Ambiente
 * Administrativo do Cliente" — subtarefa 1) contra stack real (Nest bootado +
 * MySQL do ambiente), no padrão das suítes `*.functional.spec.ts` (excluídas
 * do `npm test`). Execução ad-hoc:
 *   set -a; source <raiz>/.env; set +a
 *   export MYSQL_HOST=host.docker.internal
 *   npx vitest run --config <config temporária com include p/ este arquivo>
 *
 * Critérios de aceite cobertos (banco de projeto REAL — projeto da vitrine):
 * - e-mail do usuário casa com pedido `entregue`/agente `ativo` → retornado e
 *   `pedidos.usuario_id` PERSISTIDO na primeira resolução (lazy);
 * - e-mail do usuário alterado no core → mesma chamada continua resolvendo o
 *   MESMO pedido (vínculo persistido vence o matching);
 * - payload enviado (query/body forjando usuarioId/email/projetoId) não muda
 *   a resolução: nem puxa pedido de outro usuário, nem vaza o pedido alheio;
 * - sem token → 401; usuário sem pedidos → lista vazia.
 *
 * Higiene do ambiente compartilhado: dados sufixados e removidos no afterAll
 * (pedidos em cascata nos filhos, pivots, usuários). Nenhum plano é tocado.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { randomBytes } from "node:crypto"
import { eq, inArray } from "drizzle-orm"
import { projetos, projetosUsuarios, usuarios } from "../../../../../../database/schema"
import {
  agentesProvisionados,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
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

const hasMysql = Boolean(process.env.MYSQL_HOST)

describe.skipIf(!hasMysql)("GET /api/vitrine/cliente/me — vínculo usuário↔pedido (E2E real)", () => {
  let app: INestApplication
  let coreDb: CoreDb
  let pdb: ProjetoDb
  let projetoId: number
  const sufixo = Math.random().toString(36).slice(2, 8)
  const usuariosCriados: Array<{ id: number; username: string }> = []
  const pedidosCriados: number[] = []
  const tokens: { u1: string; u2: string; u3: string } = { u1: "", u2: "", u3: "" }

  let emailUsuario1 = ""
  let emailUsuario2 = ""
  let pedidoMatchId = 0
  let pedidoVitimadoId = 0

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

    // u1: cliente com pedido "entregue" + agente ativo cujo e-mail casa.
    const u1 = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_clie", sufixo)
    emailUsuario1 = `${u1.username}@exemplo.com`
    await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: u1.id, perfil: "visualizador" })
    tokens.u1 = await loginNaApp(app, u1.username, projetoId)

    // u2: dono do pedido "vitimado" (e-mail usado só na tentativa de payload forjado).
    const u2 = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_vitn", sufixo)
    emailUsuario2 = `${u2.username}@exemplo.com`
    await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: u2.id, perfil: "visualizador" })
    tokens.u2 = await loginNaApp(app, u2.username, projetoId)

    // u3: sem pedidos ⇒ lista vazia.
    const u3 = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_semp", sufixo)
    await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: u3.id, perfil: "visualizador" })
    tokens.u3 = await loginNaApp(app, u3.username, projetoId)

    const inserirPedidoComAgente = async (email: string, rotulo: string): Promise<number> => {
      const token = randomBytes(32).toString("hex")
      await pdb.insert(pedidos).values({
        nomeNegocio: `Negocio ${rotulo} ${sufixo}`,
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
        openclawAgenteId: `oc_${rotulo}_${sufixo}`,
        nome: `Agente ${rotulo} ${sufixo}`,
        status: "ativo",
      })
      return pedidoId
    }

    pedidoMatchId = await inserirPedidoComAgente(emailUsuario1, "alvo")
    pedidoVitimadoId = await inserirPedidoComAgente(emailUsuario2, "vitm")
  })

  afterAll(async () => {
    try {
      if (pedidosCriados.length > 0) {
        await pdb.delete(pedidos).where(inArray(pedidos.id, pedidosCriados)) // cascade nos filhos
      }
      for (const u of usuariosCriados) {
        await coreDb.delete(projetosUsuarios).where(eq(projetosUsuarios.usuarioId, u.id))
        await coreDb.delete(usuarios).where(eq(usuarios.id, u.id))
      }
    } finally {
      await app?.close()
    }
  })

  const me = (token: string, query = "") =>
    request(app.getHttpServer())
      .get(`/api/vitrine/cliente/me${query}`)
      .set("Authorization", `Bearer ${token}`)

  it("casa o e-mail do usuário com o pedido entregue/ativo e persiste usuario_id (lazy)", async () => {
    const antes = (
      await pdb.select({ usuarioId: pedidos.usuarioId }).from(pedidos).where(eq(pedidos.id, pedidoMatchId)).limit(1)
    ).at(0)
    expect(antes?.usuarioId ?? null).toBeNull()

    const res = await me(tokens.u1)
    expect(res.status).toBe(200)
    const alvo = res.body.pedidos.find((p: { pedidoId: number }) => p.pedidoId === pedidoMatchId)
    expect(alvo).toEqual({
      pedidoId: pedidoMatchId,
      nomeNegocio: `Negocio alvo ${sufixo}`,
      agente: {
        openclawAgenteId: `oc_alvo_${sufixo}`,
        nome: `Agente alvo ${sufixo}`,
        linkAgente: `https://vitrine.example/agente/alvo-${sufixo}`,
      },
    })
    expect(res.body.pedidos.map((p: { pedidoId: number }) => p.pedidoId)).not.toContain(pedidoVitimadoId)

    // Persistência comprovada no banco de projeto real.
    const depois = (
      await pdb.select({ usuarioId: pedidos.usuarioId }).from(pedidos).where(eq(pedidos.id, pedidoMatchId)).limit(1)
    ).at(0)
    const u1 = usuariosCriados.find((u) => u.username.startsWith("e2e_clie"))
    expect(depois?.usuarioId).toBe(u1?.id)
  })

  it("segunda chamada com e-mail alterado no core resolve o MESMO pedido (link vence)", async () => {
    const u1 = usuariosCriados.find((u) => u.username.startsWith("e2e_clie"))!
    await coreDb.update(usuarios).set({ email: `novo_${sufixo}@exemplo.com` }).where(eq(usuarios.id, u1.id))

    const res = await me(tokens.u1)
    expect(res.status).toBe(200)
    expect(res.body.pedidos.map((p: { pedidoId: number }) => p.pedidoId)).toContain(pedidoMatchId)
  })

  it("payload forjado (query/body) não influencia resolução nem vaza pedido alheio", async () => {
    const res = await request(app.getHttpServer())
      .get(
        `/api/vitrine/cliente/me?usuarioId=${pedidoVitimadoId + 999999}&email=${encodeURIComponent(emailUsuario2)}&projetoId=${projetoId + 1}`,
      )
      .set("Authorization", `Bearer ${tokens.u1}`)
      .send({ usuarioId: 999999, email: emailUsuario2 })
    expect(res.status).toBe(200)
    const ids = res.body.pedidos.map((p: { pedidoId: number }) => p.pedidoId)
    expect(ids).toContain(pedidoMatchId) // vínculo persistido continua respondendo
    expect(ids).not.toContain(pedidoVitimadoId) // e-mail do payload não arrasta pedido alheio
    const vitima = (
      await pdb.select({ usuarioId: pedidos.usuarioId }).from(pedidos).where(eq(pedidos.id, pedidoVitimadoId)).limit(1)
    ).at(0)
    expect(vitima?.usuarioId ?? null).toBeNull() // nem vinculou
  })

  it("dono legítimo do pedido vitimado casa por e-mail e vincula na própria chamada", async () => {
    const res = await me(tokens.u2)
    expect(res.status).toBe(200)
    expect(res.body.pedidos.map((p: { pedidoId: number }) => p.pedidoId)).toEqual([pedidoVitimadoId])
    const linha = (
      await pdb.select({ usuarioId: pedidos.usuarioId }).from(pedidos).where(eq(pedidos.id, pedidoVitimadoId)).limit(1)
    ).at(0)
    const u2 = usuariosCriados.find((u) => u.username.startsWith("e2e_vitn"))
    expect(linha?.usuarioId).toBe(u2?.id)
  })

  it("usuário sem pedidos → lista vazia; sem token → 401", async () => {
    const vazio = await me(tokens.u3)
    expect(vazio.status).toBe(200)
    expect(vazio.body.pedidos).toEqual([])

    const anonimo = await request(app.getHttpServer()).get("/api/vitrine/cliente/me")
    expect(anonimo.status).toBe(401)
  })
})
