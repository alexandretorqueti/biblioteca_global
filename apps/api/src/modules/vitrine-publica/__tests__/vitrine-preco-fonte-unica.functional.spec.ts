// @vitest-environment node
/**
 * REGRESSÃO R5 — preço da vitrine com FONTE ÚNICA (tarefa pricing-ssot,
 * 2026-11-29; subtarefa 4). Valida contra o ambiente real (Nest bootado +
 * MySQL `core` + `projeto_8509`) que:
 *
 * 1. para CADA plano devolvido por `GET /api/vitrine/conteudo`,
 *    `precoMensal` == `core.planos_produto.preco_centavos / 100` do plano
 *    interno VINCULADO (resolve o vínculo direto no banco, sem confiar no
 *    service — o teste é a barreira do "duas fontes divergem"); plano sem
 *    vínculo válido (slug ausente, inexistente ou interno inativo) vem SEM
 *    preço (`precoMensal == null`) — não falha por ausência de preço;
 * 2. NENHUM plano devolvido está vinculado a slug contendo "sandbox" ou
 *    "e2e" (case-insensitive) como ativo — o incidente 2026-11-29 (Isa
 *    cobrou R$ 49,90 do plano de teste enquanto a página mostrava os planos
 *    reais) não pode se repetir;
 * 3. `GET /api/vendas/planos` (funil da Isa) continua respondendo 200 e o
 *    preço de cada plano é idêntico ao da vitrine para o mesmo slug — as
 *    duas superfícies leem a mesma fonte `core.planos_produto`;
 * 4. o billing usa o valor do core (setup + mensal × ciclos) — a
 *    consistência valor↔fonte é cobrada pela spec de unidade
 *    `vitrine-pedidos-checkout-webhook.spec.ts` (regressão D1: Pro mensal =
 *    59700 + 250000 = 309700 centavos) e pela suíte E2E do ciclo
 *    `vitrine-ciclo-e2e.functional.spec.ts` (checkout → webhook →
 *    provisionamento com `amountInCents` derivado do plano no banco); esta
 *    spec garante que a FONTE que alimenta o billing é a mesma que alimenta
 *    a vitrine (corte transversal: qualquer plano interno ativo exposto pela
 *    vitrine tem exatamente o mesmo `preco_centavos` no core que o funil da
 *    Isa devolve).
 *
 * Execução ad-hoc (a partir da RAIZ do worktree autorizado):
 *   set -a; source /data/workspace/projects/codigofonte/biblioteca-global/.env; set +a
 *   export MYSQL_HOST=host.docker.internal PSP_PROVIDER=mercadopago \
 *          PSP_ACCESS_TOKEN=*** PSP_WEBHOOK_SECRET=***
 *   npx vitest run --config vitest.preco-r5.tmp.config.ts \
 *     apps/api/src/modules/vitrine-publica/__tests__/vitrine-preco-fonte-unica.functional.spec.ts
 *   (a config raiz exclui `*.functional.spec.ts` de propósito; o config
 *    temporário fica DENTRO do worktree e é apagado ao fim — /tmp quebra a
 *    resolução `vitest/config` do vite)
 *
 * Sem escrita em banco: a suíte só lê (select) `core.planos_produto`,
 * `core.projetos` e `projeto_8509.planos` — nenhum mutador, nenhum cleanup.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import request from "supertest"
import { eq } from "drizzle-orm"
import { vitrinePublicaConteudoSchema } from "@biblioteca-global/shared"
import { planos } from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { planosProduto, projetos } from "../../../../../../database/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { CORE_DB, type CoreDb } from "../../../database/database.module"
import {
  PROJECT_DB_FACTORY,
  type ProjectDbFactory,
  type ProjetoDb,
} from "../../crud/project-db.factory"
import { SLUG_VITRINE_IA } from "../../crud/escopo/vitrine-ia.escopo"

const hasMysql = Boolean(process.env.MYSQL_HOST)

/** Forma mínima do plano interno lida nesta spec (fonte: `core.planos_produto`). */
type PlanoProdutoLido = {
  slug: string
  nome: string
  precoCentavos: number
  moeda: string
  ciclo: "monthly" | "yearly"
  limitesCotas: unknown
  ativo: boolean
}

/**
 * Espelha o guard R5 do service (`ehSlugDeTeste`): slug de plano interno de
 * teste jamais é exposto ao cliente. O teste re-implementa a regra em vez de
 * importar o helper — a spec é a asserção do requisito, não uma confirmação
 * da implementação (circularidade).
 */
function ehSlugDeTesteLocal(slug: string | null | undefined): boolean {
  return typeof slug === "string" && slug.length > 0 && /sandbox|e2e/i.test(slug)
}

describe.skipIf(!hasMysql)(
  "R5 — preço da vitrine: fonte única core.planos_produto + funil da Isa consistente",
  () => {
    let app: INestApplication
    let coreDb: CoreDb
    let pdb: ProjetoDb

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
      app = moduleRef.createNestApplication()
      configureApp(app)
      await app.init()
      coreDb = app.get<CoreDb>(CORE_DB)
      const factory = app.get<ProjectDbFactory>(PROJECT_DB_FACTORY)
      const projeto = (
        await coreDb
          .select({ id: projetos.id })
          .from(projetos)
          .where(eq(projetos.slug, SLUG_VITRINE_IA))
          .limit(1)
      ).at(0)
      if (!projeto) throw new Error(`projeto ${SLUG_VITRINE_IA} ausente no core — ambiente de integração necessário`)
      pdb = await factory.obter({ id: Number(projeto.id) })
    }, 120_000)

    afterAll(async () => {
      await app?.close()
    }, 60_000)

    /** Snapshot da fonte única direto no banco (sem passar pelo service). */
    async function planosInternosDoCore(): Promise<Map<string, PlanoProdutoLido>> {
      const linhas = (await coreDb.select().from(planosProduto)) as PlanoProdutoLido[]
      return new Map(linhas.map((l) => [l.slug, l]))
    }

    /** Vínculos declarados na tabela de cliente `projeto_8509.planos` (raw: o
     *   service resolve as linhas pelo nome de COLUNA; o teste faz o mesmo para
     *   não depender do shape da seleção tipada do Drizzle). */
    async function vinculosDoCliente(): Promise<Map<string, string | null>> {
      const rows = (
        await pdb
          .select({ nome: planos.nome, slug: planos.planoProdutoSlug })
          .from(planos)
          .where(eq(planos.ativo, true))
      ) as Array<Record<string, unknown>>
      // O shape real da seleção (nome de coluna vs. chave camelCase) varia
      // conforme o Drizzle resolve o alias — aceitar as duas formas.
      const valorSlug = (r: Record<string, unknown>): string | null => {
        const v = (r.plano_produto_slug ?? r.slug ?? null) as string | null
        return v === null ? null : String(v)
      }
      return new Map(rows.map((r) => [String(r.nome), valorSlug(r)]))
    }

    it("R5.1: para CADA plano devolvido, precoMensal == core.planos_produto.preco_centavos/100 do plano vinculado (sem vínculo ⇒ sem preço)", async () => {
      const res = await request(app.getHttpServer()).get("/api/vitrine/conteudo")
      expect(res.status).toBe(200)
      const corpo = vitrinePublicaConteudoSchema.parse(res.body)
      expect(corpo.planos.length).toBeGreaterThan(0)

      const fonte = await planosInternosDoCore()
      const vinculos = await vinculosDoCliente()

      for (const plano of corpo.planos) {
        const slug = vinculos.get(plano.nome) ?? null
        expect(ehSlugDeTesteLocal(slug), `plano '${plano.nome}' exposto vincula a slug de teste`).toBe(false)

        if (slug === null) {
          // Sem vínculo: o card não expõe preço — ausência é válida, não falha.
          expect(plano.precoMensal, `plano '${plano.nome}' sem vínculo expõe preço`).toBeNull()
          continue
        }

        const interno = fonte.get(slug)
        expect(interno, `plano '${plano.nome}' vincula a slug inexistente no core: '${slug}'`).toBeDefined()
        if (!interno) continue
        if (!interno.ativo) {
          // Vínculo para plano interno INATIVO: sem preço (regra do service).
          expect(plano.precoMensal, `plano '${plano.nome}' vinculado a interno inativo '${slug}' expõe preço`).toBeNull()
          continue
        }

        // Fonte única: o valor exibido ao cliente É o valor do core (D1:
        // mensal direto em centavos; setup via limites_cotas.setupCentavos).
        const esperadoMensal = Number(interno.precoCentavos) / 100
        const limites = (interno.limitesCotas ?? {}) as { setupCentavos?: unknown }
        const esperadoSetup =
          typeof limites.setupCentavos === "number" && Number.isFinite(limites.setupCentavos)
            ? limites.setupCentavos / 100
            : null
        expect(
          plano.precoMensal,
          `plano '${plano.nome}' (${slug}): precoMensal ${plano.precoMensal} ≠ core ${esperadoMensal}`,
        ).toBe(esperadoMensal)
        expect(
          plano.precoSetup,
          `plano '${plano.nome}' (${slug}): precoSetup diverge de limites_cotas.setupCentavos`,
        ).toBe(esperadoSetup)
      }
    })

    it("R5.2: NENHUM plano devolvido está vinculado a slug 'sandbox'/'e2e' (case-insensitive) como ativo", async () => {
      const res = await request(app.getHttpServer()).get("/api/vitrine/conteudo")
      expect(res.status).toBe(200)
      const corpo = vitrinePublicaConteudoSchema.parse(res.body)

      // Corte 1 — o que a API devolveu: nenhum plano exposto pode ter origem
      // em slug de teste (resolvido pelos vínculos reais do banco do cliente).
      const vinculos = await vinculosDoCliente()
      const slugsDeTesteExpostos = corpo.planos
        .map((p) => ({ nome: p.nome, slug: vinculos.get(p.nome) ?? null }))
        .filter(({ slug }) => ehSlugDeTesteLocal(slug))
      expect(slugsDeTesteExpostos).toEqual([])

      // Corte 2 — o banco inteiro: qualquer linha ativa de `planos` apontando
      // para slug de teste já é violação (a filtragem do service é
      // defensiva, o estado do banco é a causa raiz do incidente 2026-11-29).
      const violacoes = [...vinculos.values()].filter((slug) => ehSlugDeTesteLocal(slug))
      expect(violacoes, "linhas ativas de planos com slug de teste no banco do cliente").toEqual([])

      // Corte 3 — o core não pode ter plano de teste ATIVO: se houvesse, o
      // funil da Isa (`listarPlanosAtivos`) o exporia para a Isa cotar.
      const internos = await planosInternosDoCore()
      const internosAtivosDeTeste = [...internos.values()]
        .filter((p) => p.ativo && ehSlugDeTesteLocal(p.slug))
        .map((p) => p.slug)
      expect(internosAtivosDeTeste, "plano de teste ATIVO no core.planos_produto").toEqual([])
    })

    it("R5.3: GET /api/vendas/planos (funil da Isa) responde e é consistente com a vitrine (mesma fonte core.planos_produto)", async () => {
      const vitrine = await request(app.getHttpServer()).get("/api/vitrine/conteudo")
      expect(vitrine.status).toBe(200)
      const corpoVitrine = vitrinePublicaConteudoSchema.parse(vitrine.body)

      const funil = await request(app.getHttpServer()).get("/api/vendas/planos")
      expect(funil.status, JSON.stringify(funil.body)).toBe(200)
      const funilPlanos = funil.body as Array<{
        slug: string
        nome: string
        precoCentavos: number
        moeda: string
        ciclo: string
      }>
      expect(Array.isArray(funilPlanos)).toBe(true)
      expect(funilPlanos.length).toBeGreaterThan(0)

      const fonte = await planosInternosDoCore()
      const vinculos = await vinculosDoCliente()

      // Cada plano do funil é um plano interno ATIVO com o preço EXATO do
      // core — nada de valor fora da fonte única.
      for (const planoFunil of funilPlanos) {
        const interno = fonte.get(planoFunil.slug)
        expect(interno, `funil devolve slug inexistente no core: '${planoFunil.slug}'`).toBeDefined()
        if (!interno) continue
        expect(interno.ativo, `funil expõe plano interno inativo: '${planoFunil.slug}'`).toBe(true)
        expect(ehSlugDeTesteLocal(planoFunil.slug)).toBe(false)
        expect(
          Number(planoFunil.precoCentavos),
          `funil '${planoFunil.slug}': preço difere do core.planos_produto`,
        ).toBe(Number(interno.precoCentavos))
      }

      // Consistência vitrine↔funil: todo plano da vitrine com vínculo para
      // plano interno ATIVO tem preço idêntico ao do funil para o MESMO slug.
      for (const planoVitrine of corpoVitrine.planos) {
        const slug = vinculos.get(planoVitrine.nome) ?? null
        if (slug === null) continue
        const interno = fonte.get(slug)
        if (!interno || !interno.ativo) continue
        const noFunil = funilPlanos.find((p) => p.slug === slug)
        expect(noFunil, `plano da vitrine '${planoVitrine.nome}' (${slug}) ausente do funil da Isa`).toBeDefined()
        expect(
          planoVitrine.precoMensal,
          `vitrine '${planoVitrine.nome}' ≠ funil '${slug}' (mesma fonte core)`,
        ).toBe(Number(noFunil!.precoCentavos) / 100)
      }
    })
  },
)
