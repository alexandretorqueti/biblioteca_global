// @vitest-environment node
/**
 * Teste FUNCIONAL da superfície admin do pricing (pricing-ssot R3 —
 * subtarefa 3) contra stack real (Nest bootado + MySQL do ambiente), no
 * padrão das suítes `*.functional.spec.ts` (excluídas do `npm test`).
 * Execução ad-hoc:
 *   set -a; source <raiz>/.env; set +a
 *   export MYSQL_HOST=host.docker.internal PSP_PROVIDER=mercadopago \
 *          PSP_ACCESS_TOKEN=*** PSP_WEBHOOK_SECRET=***
 *   npx vitest run --config <config temporária com include p/ este arquivo>
 *
 * Critério de aceite coberto (E2E): admin altera o VÍNCULO de um plano da
 * vitrine e `GET /api/vitrine/conteudo` reflete o PREÇO do core (fonte
 * única efetiva); mudar o preço interno reflete no público sem tocar na
 * tabela do projeto; guardas administradas respondem:
 * - 403 para perfil não-admin e para token de projeto que não é o da
 *   vitrine (catálogo global);
 * - 409 para slug duplicado e para exclusão de plano com assinatura viva;
 * - 404 para vínculo com slug inexistente.
 *
 * Higiene do ambiente compartilhado: todo dado criado é sufixado e TODO
 * resíduo é removido no afterAll (plano interno, assinatura, vínculo
 * original restaurado, usuários/pivots).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { eq } from "drizzle-orm"
import { vitrinePublicaConteudoSchema } from "@biblioteca-global/shared"
import {
  assinaturas,
  projetos,
  projetosUsuarios,
  planosProduto,
  usuarios,
} from "../../../../../../database/schema"
import { planos } from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { CORE_DB, type CoreDb } from "../../../database/database.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory, type ProjetoDb } from "../../crud/project-db.factory"
import { SLUG_VITRINE_IA } from "../../crud/escopo/vitrine-ia.escopo"
import {
  criarUsuarioCore,
  loginNaApp,
} from "../../crud/__tests__/fixtures/matriz-perfis.fixture"

const hasMysql = Boolean(process.env.MYSQL_HOST)

describe.skipIf(!hasMysql)(
  "Superfície admin plan-produto — vínculo reflete no conteúdo público (R3 E2E)",
  () => {
    let app: INestApplication
    let coreDb: CoreDb
    let pdb: ProjetoDb
    let projetoId: number
    let tokenAdmin = ""
    let tokenLeitor = ""
    let tokenOutroProjeto = ""
    const sufixo = Math.random().toString(36).slice(2, 8)
    const slugTemp = `temp-ssot-${sufixo}`
    const usuariosCriados: Array<{ id: number; username: string }> = []

    let planoInternoTempId: number | null = null
    let planoVitrineProId: number | null = null
    let vinculoOriginalPro: string | null = null
    let assinaturaTempId: number | null = null

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
      app = moduleRef.createNestApplication()
      configureApp(app)
      await app.init()

      coreDb = app.get<CoreDb>(CORE_DB)
      const factory = app.get<ProjectDbFactory>(PROJECT_DB_FACTORY)
      const projeto = (
        await coreDb.select({ id: projetos.id }).from(projetos).where(eq(projetos.slug, SLUG_VITRINE_IA))
      ).at(0)
      if (!projeto) throw new Error(`projeto ${SLUG_VITRINE_IA} ausente no core`)
      projetoId = Number(projeto.id)
      pdb = await factory.obter({ id: projetoId })

      // Admin DO projeto da vitrine (token com escopo correto).
      const admin = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_adjv", sufixo)
      await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: admin.id, perfil: "admin" })
      tokenAdmin = await loginNaApp(app, admin.username, projetoId)

      // Leitor (visualizador) no mesmo projeto ⇒ 403 pelas guardas admin.
      const leitor = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_ldrv", sufixo)
      await coreDb.insert(projetosUsuarios).values({ projetoId, usuarioId: leitor.id, perfil: "visualizador" })
      tokenLeitor = await loginNaApp(app, leitor.username, projetoId)

      // Admin de OUTRO projeto (se existir `biblioteca-global`) ⇒ 403 pela
      // guarda de escopo do catálogo (o token não é da vitrine).
      const outro = (
        await coreDb
          .select({ id: projetos.id })
          .from(projetos)
          .where(eq(projetos.slug, "biblioteca-global"))
          .limit(1)
      ).at(0)
      if (outro && Number(outro.id) !== projetoId) {
        const admOutro = await criarUsuarioCore(coreDb, usuariosCriados, "e2e_adoy", sufixo)
        await coreDb
          .insert(projetosUsuarios)
          .values({ projetoId: Number(outro.id), usuarioId: admOutro.id, perfil: "admin" })
        tokenOutroProjeto = await loginNaApp(app, admOutro.username, Number(outro.id))
      }

      // Estado do plano "Pro" publicado na vitrine (vínculo a ser restaurado).
      const pro = (await pdb.select({ id: planos.id, slug: planos.planoProdutoSlug }).from(planos).where(eq(planos.nome, "Pro")).limit(1)).at(0)
      if (!pro) throw new Error("plano 'Pro' ausente no projeto da vitrine — seed necessário")
      planoVitrineProId = Number(pro.id)
      vinculoOriginalPro = pro.slug ?? null
    })

    afterAll(async () => {
      try {
        // Restaurar vínculo original do Pro (fonte: antes do teste).
        if (planoVitrineProId !== null && pdb) {
          await pdb.update(planos).set({ planoProdutoSlug: vinculoOriginalPro }).where(eq(planos.id, planoVitrineProId))
        }
        if (coreDb) {
          if (assinaturaTempId !== null) {
            await coreDb.delete(assinaturas).where(eq(assinaturas.id, assinaturaTempId))
          }
          if (planoInternoTempId !== null) {
            await coreDb.delete(planosProduto).where(eq(planosProduto.id, planoInternoTempId))
          }
          // Higiene: slug órfão de corrida anterior com este sufixo.
          await coreDb.delete(planosProduto).where(eq(planosProduto.slug, slugTemp))
          for (const u of usuariosCriados) {
            await coreDb.delete(projetosUsuarios).where(eq(projetosUsuarios.usuarioId, u.id))
            await coreDb.delete(usuarios).where(eq(usuarios.id, u.id))
          }
        }
      } finally {
        await app?.close()
      }
    })

    // ==========================================================================
    it("GET /vitrine/planos-produto exige admin do projeto da vitrine", async () => {
      const anonimo = await request(app.getHttpServer()).get("/api/vitrine/planos-produto")
      expect(anonimo.status).toBeGreaterThanOrEqual(401)

      const leitor = await request(app.getHttpServer())
        .get("/api/vitrine/planos-produto")
        .set("Authorization", `Bearer ${tokenLeitor}`)
      expect(leitor.status).toBe(403)

      if (tokenOutroProjeto) {
        const outro = await request(app.getHttpServer())
          .get("/api/vitrine/planos-produto")
          .set("Authorization", `Bearer ${tokenOutroProjeto}`)
        expect(outro.status).toBe(403)
      }

      const admin = await request(app.getHttpServer())
        .get("/api/vitrine/planos-produto")
        .set("Authorization", `Bearer ${tokenAdmin}`)
      expect(admin.status).toBe(200)
      // Catálogo vigente preservado (decisão da tarefa): starter/pro/enterprise ativos.
      const slugs = (admin.body as Array<{ slug: string; ativo: boolean }>)
        .filter((p) => p.ativo)
        .map((p) => p.slug)
      for (const vigente of ["starter", "pro", "enterprise"]) {
        expect(slugs, `plano vigente ${vigente} deve continuar ativo`).toContain(vigente)
      }
      // sandbox-e2e permanece INATIVO (nunca some da visão admin, mas não vende).
      const sandbox = (admin.body as Array<{ slug: string; ativo: boolean }>).find((p) => p.slug === "sandbox-e2e")
      if (sandbox) expect(sandbox.ativo).toBe(false)
    })

    it("POST cria plano interno; slug duplicado ⇒ 409; payload fora do contrato ⇒ 400", async () => {
      const criado = await request(app.getHttpServer())
        .post("/api/vitrine/planos-produto")
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ slug: slugTemp, nome: `Temp SSOT ${sufixo}`, precoCentavos: 12345, ciclo: "monthly" })
      expect(criado.status, JSON.stringify(criado.body)).toBe(201)
      expect(criado.body).toMatchObject({ ok: true })
      expect(criado.body.plano).toMatchObject({ slug: slugTemp, precoCentavos: 12345, moeda: "BRL", ativo: true })
      planoInternoTempId = Number(criado.body.plano.id)

      const duplicado = await request(app.getHttpServer())
        .post("/api/vitrine/planos-produto")
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ slug: slugTemp, nome: "Cópia", precoCentavos: 1, ciclo: "monthly" })
      expect(duplicado.status).toBe(409)

      const invalido = await request(app.getHttpServer())
        .post("/api/vitrine/planos-produto")
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ slug: "SEM-ESPAÇO-NEM-MAIÚSCULA", nome: "X", precoCentavos: -1, ciclo: "vitalicio" })
      expect(invalido.status).toBe(400)
    })

    it("E2E R3: vínculo do plano da vitrine → preço público vem do core (fonte única)", async () => {
      expect(planoInternoTempId, "POST do plano interno deve ter rodado antes").not.toBeNull()

      const vinculo = await request(app.getHttpServer())
        .put(`/api/vitrine/planos/${planoVitrineProId}/vinculo`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ planoProdutoSlug: slugTemp })
      expect(vinculo.status, JSON.stringify(vinculo.body)).toBe(200)
      expect(vinculo.body.plano).toMatchObject({ id: planoVitrineProId, planoProdutoSlug: slugTemp })

      const publico = await request(app.getHttpServer()).get("/api/vitrine/conteudo")
      expect(publico.status).toBe(200)
      const corpo = vitrinePublicaConteudoSchema.parse(publico.body)
      const pro = corpo.planos.find((p) => p.nome === "Pro")
      expect(pro, "Pro continua publicado").toBeTruthy()
      expect(pro?.precoMensal, "preço público = preço do plano interno vinculado").toBe(123.45)

      // Mudar o preço no core (sem tocar na tabela do projeto) reflete na hora.
      const remarcado = await request(app.getHttpServer())
        .put(`/api/vitrine/planos-produto/${planoInternoTempId}`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ precoCentavos: 9999, limitesCotas: { setupCentavos: 150000 } })
      expect(remarcado.status).toBe(200)

      const publicoDepois = await request(app.getHttpServer()).get("/api/vitrine/conteudo")
      const proDepois = vitrinePublicaConteudoSchema.parse(publicoDepois.body).planos.find((p) => p.nome === "Pro")
      expect(proDepois?.precoMensal).toBe(99.99)
      // Convenção D1: setup também viaja por limites_cotas.
      expect(proDepois?.precoSetup).toBe(1500)

      // null desvincula ⇒ card sem preço (nunca preço velho).
      const desvinculado = await request(app.getHttpServer())
        .put(`/api/vitrine/planos/${planoVitrineProId}/vinculo`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ planoProdutoSlug: null })
      expect(desvinculado.status).toBe(200)
      const publicoSemVinculo = await request(app.getHttpServer()).get("/api/vitrine/conteudo")
      const proSemVinculo = vitrinePublicaConteudoSchema.parse(publicoSemVinculo.body).planos.find(
        (p) => p.nome === "Pro",
      )
      expect(proSemVinculo?.precoMensal ?? null).toBeNull()
    })

    it("vínculo com slug inexistente ⇒ 404; renomear slug vinculado ⇒ 409", async () => {
      const fantasma = await request(app.getHttpServer())
        .put(`/api/vitrine/planos/${planoVitrineProId}/vinculo`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ planoProdutoSlug: "nao-existe-9x" })
      expect(fantasma.status).toBe(404)

      // Re-vincula o temp para exercitar o bloqueio de rename via API.
      const relink = await request(app.getHttpServer())
        .put(`/api/vitrine/planos/${planoVitrineProId}/vinculo`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ planoProdutoSlug: slugTemp })
      expect(relink.status).toBe(200)
      const renomear = await request(app.getHttpServer())
        .put(`/api/vitrine/planos-produto/${planoInternoTempId}`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ slug: `${slugTemp}-v2` })
      expect(renomear.status).toBe(409)

      // desvincula de novo (estado limpo para a guarda de assinatura)
      await request(app.getHttpServer())
        .put(`/api/vitrine/planos/${planoVitrineProId}/vinculo`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ planoProdutoSlug: null })
    })

    it("DELETE de plano com assinatura viva ⇒ 409; sem referência ⇒ 200 e some do catálogo", async () => {
      // Amarra uma assinatura viva ao plano temporário (dado sintético,
      // sufixado; removida no afterAll mesmo se o teste falhar no meio).
      const insercao = (await coreDb
        .insert(assinaturas)
        .values({
          tenantSlug: `e2e-ssot-${sufixo}`,
          planoProdutoId: planoInternoTempId!,
          status: "pending",
          ciclo: "monthly",
        })) as unknown as [{ insertId?: number }]
      assinaturaTempId = Number(insercao[0]?.insertId ?? 0) || null
      if (assinaturaTempId === null) {
        const linha = (await coreDb.select({ id: assinaturas.id }).from(assinaturas).where(eq(assinaturas.planoProdutoId, planoInternoTempId!)).limit(1)).at(0)
        assinaturaTempId = Number(linha?.id)
      }

      const bloqueado = await request(app.getHttpServer())
        .delete(`/api/vitrine/planos-produto/${planoInternoTempId}`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
      expect(bloqueado.status).toBe(409)

      await coreDb.delete(assinaturas).where(eq(assinaturas.id, assinaturaTempId!))
      assinaturaTempId = null

      const removido = await request(app.getHttpServer())
        .delete(`/api/vitrine/planos-produto/${planoInternoTempId}`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
      expect(removido.status).toBe(200)
      expect(removido.body).toMatchObject({ ok: true, slug: slugTemp })
      planoInternoTempId = null

      const lista = await request(app.getHttpServer())
        .get("/api/vitrine/planos-produto")
        .set("Authorization", `Bearer ${tokenAdmin}`)
      expect((lista.body as Array<{ slug: string }>).some((p) => p.slug === slugTemp)).toBe(false)
    })

    it("vínculo restaurado pelo admin via API volta a valer no conteúdo público", async () => {
      // A suíte deixou o Pro desvinculado; o RESTORE pelo caminho admin (a
      // tela) precisa refletir o preço original no /conteudo (fonte única).
      const restaurar = await request(app.getHttpServer())
        .put(`/api/vitrine/planos/${planoVitrineProId}/vinculo`)
        .set("Authorization", `Bearer ${tokenAdmin}`)
        .send({ planoProdutoSlug: vinculoOriginalPro })
      expect(restaurar.status, JSON.stringify(restaurar.body)).toBe(200)
      expect(restaurar.body.plano.planoProdutoSlug).toBe(vinculoOriginalPro)

      const res = await request(app.getHttpServer())
        .get("/api/vitrine/planos")
        .set("Authorization", `Bearer ${tokenAdmin}`)
      expect(res.status).toBe(200)
      const pro = (res.body as Array<{ nome: string; planoProdutoSlug: string | null }>).find(
        (p) => p.nome === "Pro",
      )
      expect(pro?.planoProdutoSlug).toBe(vinculoOriginalPro)

      if (vinculoOriginalPro) {
        const publico = await request(app.getHttpServer()).get("/api/vitrine/conteudo")
        const corpo = vitrinePublicaConteudoSchema.parse(publico.body)
        const proPublico = corpo.planos.find((p) => p.nome === "Pro")
        const interno = (await coreDb
          .select({ preco: planosProduto.precoCentavos })
          .from(planosProduto)
          .where(eq(planosProduto.slug, vinculoOriginalPro))
          .limit(1)) as unknown as Array<{ preco: number }>
        if (interno[0]) {
          expect(proPublico?.precoMensal).toBe(Number(interno[0].preco) / 100)
        }
      }
    })
  },
)
