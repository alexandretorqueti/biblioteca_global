/**
 * PlanosProdutoAdminService — superfície admin da fonte única de preço
 * (tarefa pricing-ssot, R3 — subtarefa 3).
 *
 * Responsabilidades:
 * 1. CRUD de `core.planos_produto` no CORE_DB (a partir daqui o caminho de
 *    escrita é tipado e validado no contrato Zod compartilhado — o SQL
 *    ad-hoc que causou o incidente de 2026-11-29 deixa de ser necessário);
 * 2. listagem das `planos` da vitrine (database FÍSICO do projeto, resolvido
 *    server-side via VitrinePublicaService — nunca do payload) e PUT do
 *    vínculo lógico `plano_produto_slug`.
 *
 * Guardas (critérios de aceite R3):
 * - NUNCA cria slug duplicado (pré-checagem + colisão de UNIQUE 1062);
 * - NUNCA apaga um plano referenciado por assinaturas ativas do core
 *   (`pending`/`active`/`past_due`/`reembolsavel`) nem por pedidos da
 *   vitrine ainda vivos (todo status exceto `falha` — pedido entregue ainda
 *   referencia o plano comercial do cliente);
 * - renomear slug bloqueado enquanto houver plano da vitrine vinculado ao
 *   slug atual (o vínculo é por slug — renomear silenciosamente quebraria
 *   o preço público);
 * - vínculo exige slug EXISTENTE em `core.planos_produto` (null desvincula;
 *   sem vínculo o card não expõe preço — comportamento R2).
 *
 * Escopo: além de JWT + admin + ProjectScopeGuard (controller), o service
 * exige que o TOKEN pertença ao projeto da vitrine (`SLUG_VITRINE_IA`):
 * `core.planos_produto` é catálogo GLOBAL de preço e só a Global (admin da
 * vitrine) o edita — admin de outro projeto não mexe no preço alheio.
 *
 * Direção de dependências: vitrine-planos-admin → vitrine-publica
 * (reuso de `obterDbProjeto()`/resolução de projeto) — sem ciclo.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common"
import { and, eq, inArray } from "drizzle-orm"
import { z } from "zod"
import {
  atualizarPlanoProdutoInputSchema,
  atualizarVinculoPlanoInputSchema,
  criarPlanoProdutoInputSchema,
  planoProdutoEscritaRespostaSchema,
  planoProdutoListaSchema,
  planoProdutoSchema,
  planoVitrineAdminListaSchema,
  planoVitrineAdminSchema,
  removerPlanoProdutoRespostaSchema,
  atualizarVinculoRespostaSchema,
  type PlanoProduto,
  type PlanoProdutoEscritaResposta,
  type PlanoVitrineAdmin,
  type AtualizarVinculoResposta,
} from "@biblioteca-global/shared"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { assinaturas, planosProduto } from "../../../../../database/schema"
import {
  pedidos,
  planos as planosVitrine,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"

type RegistroDesconhecido = Record<string, unknown>

/** Status de `core.assinaturas` que ainda AMARRAM um plano ao mundo real. */
const ASSINATURAS_VIVAS = ["pending", "active", "past_due", "reembolsavel"] as const

/** Status de `pedidos` da vitrine que ainda referenciam o plano do cliente. */
const PEDIDOS_VIVOS = ["criado", "aguardando_pagamento", "pago", "provisionando", "entregue"] as const

function comoBooleano(valor: unknown): boolean {
  return valor === true || valor === 1 || valor === "1"
}

/** Coluna JSON: aceita objeto pronto (mysql2) ou string JSON; inválido ⇒ {}. */
function comoLimites(valor: unknown): Record<string, unknown> {
  let base: unknown = valor
  if (typeof base === "string") {
    try {
      base = JSON.parse(base)
    } catch {
      return {}
    }
  }
  return base !== null && typeof base === "object" && !Array.isArray(base)
    ? (base as Record<string, unknown>)
    : {}
}

/** Projeta uma linha crua de `core.planos_produto` no contrato de leitura. */
function paraPlanoProduto(linha: RegistroDesconhecido): PlanoProduto {
  return planoProdutoSchema.parse({
    id: Number(linha.id),
    slug: String(linha.slug),
    nome: String(linha.nome),
    precoCentavos: Number(linha.precoCentavos ?? linha.preco_centavos),
    moeda: String(linha.moeda ?? "BRL"),
    ciclo: linha.ciclo === "yearly" ? "yearly" : "monthly",
    limitesCotas: comoLimites(linha.limitesCotas ?? linha.limites_cotas),
    ativo: comoBooleano(linha.ativo),
  })
}

/** Erro do MySQL para violação de UNIQUE (fallback da pré-checagem de slug). */
function ehDuplicidadeMySQL(erro: unknown): boolean {
  const codigo = (erro as { code?: string } | null)?.code
  return codigo === "ER_DUP_ENTRY"
}

@Injectable()
export class PlanosProdutoAdminService {
  constructor(
    @Inject(CORE_DB) private readonly coreDb: CoreDb,
    private readonly vitrinePublica: VitrinePublicaService,
  ) {}

  /**
   * Guarda de escopo do catálogo global: o token precisa pertencer ao
   * projeto da vitrine (id resolvido server-side — nunca do payload).
   */
  private async garantirProjetoVitrine(projetoIdToken: number): Promise<void> {
    const projetoId = await this.vitrinePublica.obterProjetoId()
    if (projetoId !== projetoIdToken) {
      throw new ForbiddenException(
        "O catálogo de preços é editável apenas pelo admin do projeto da vitrine",
      )
    }
  }

  // ==========================================================================
  // core.planos_produto (CRUD)
  // ==========================================================================

  /** Lista TODOS os planos internos (ativos e inativos — visão admin). */
  async listarPlanosProduto(
    projetoIdToken: number,
  ): Promise<PlanoProduto[]> {
    await this.garantirProjetoVitrine(projetoIdToken)
    const linhas = (await this.coreDb
      .select()
      .from(planosProduto)
      .orderBy(planosProduto.slug)) as RegistroDesconhecido[]
    return planoProdutoListaSchema.parse(linhas.map(paraPlanoProduto))
  }

  /** Cria plano interno — recusa slug duplicado (409) ANTES de escrever. */
  async criarPlanoProduto(
    projetoIdToken: number,
    corpo: unknown,
  ): Promise<PlanoProdutoEscritaResposta> {
    await this.garantirProjetoVitrine(projetoIdToken)
    const input = this.parseCorpo(criarPlanoProdutoInputSchema, corpo)
    await this.recusarSlugDuplicado(input.slug, null)
    try {
      const resultado = await this.coreDb
        .insert(planosProduto)
        .values({
          slug: input.slug,
          nome: input.nome,
          precoCentavos: input.precoCentavos,
          moeda: input.moeda,
          ciclo: input.ciclo,
          limitesCotas: input.limitesCotas,
          ativo: input.ativo,
        })
      const id = Number((resultado as unknown as [{ insertId?: number | string }])[0]?.insertId)
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error("insert sem insertId")
      return planoProdutoEscritaRespostaSchema.parse({ ok: true, plano: await this.obterPlanoPorId(id) })
    } catch (erro) {
      if (ehDuplicidadeMySQL(erro)) {
        throw new ConflictException(`Já existe plano interno com o slug "${input.slug}"`)
      }
      throw erro
    }
  }

  /**
   * Atualiza campos do plano interno. Mudança de SLUG (renomear) exige o
   * mesmo rigo da exclusão: nenhum plano da vitrine pode estar vinculado
   * ao slug atual (o vínculo é por slug — a API não reescreve a tabela do
   * projeto para acompanhar o rename).
   */
  async atualizarPlanoProduto(
    projetoIdToken: number,
    id: number,
    corpo: unknown,
  ): Promise<PlanoProdutoEscritaResposta> {
    await this.garantirProjetoVitrine(projetoIdToken)
    const input = this.parseCorpo(atualizarPlanoProdutoInputSchema, corpo)
    const atual = await this.obterPlanoPorId(id)

    if (input.slug !== undefined && input.slug !== atual.slug) {
      await this.recusarSlugDuplicado(input.slug, id)
      const vinculados = await this.contarPlanosVitrinePorSlug(atual.slug)
      if (vinculados > 0) {
        throw new ConflictException(
          `Slug "${atual.slug}" tem ${vinculados} plano(s) da vitrine vinculado(s) — desvincule antes de renomear`,
        )
      }
    }

    const set: Record<string, unknown> = {}
    for (const campo of ["slug", "nome", "precoCentavos", "moeda", "ciclo", "ativo"] as const) {
      if (input[campo] !== undefined) set[campo] = input[campo]
    }
    if (input.limitesCotas !== undefined) set.limitesCotas = input.limitesCotas
    if (Object.keys(set).length > 0) {
      try {
        await this.coreDb.update(planosProduto).set(set).where(eq(planosProduto.id, id))
      } catch (erro) {
        if (ehDuplicidadeMySQL(erro)) {
          throw new ConflictException(`Já existe plano interno com o slug "${String(set.slug)}"`)
        }
        throw erro
      }
    }
    return planoProdutoEscritaRespostaSchema.parse({ ok: true, plano: await this.obterPlanoPorId(id) })
  }

  /**
   * Exclui plano interno — guardas R3: assinaturas VIVAS no core e pedidos
   * VIVOS da vitrine (via vínculo de slug nos planos publicados) travam a
   * exclusão com 409. Para aposentar um plano sem apagar histórico, use
   * `ativo=false` (o card da vitrine deixa de expor preço — R2).
   */
  async removerPlanoProduto(
    projetoIdToken: number,
    id: number,
  ): Promise<{ ok: true; slug: string }> {
    await this.garantirProjetoVitrine(projetoIdToken)
    const plano = await this.obterPlanoPorId(id)

    const assinaturasVivas = await this.coreDb
      .select({ id: assinaturas.id })
      .from(assinaturas)
      .where(and(eq(assinaturas.planoProdutoId, id), inArray(assinaturas.status, ASSINATURAS_VIVAS)))
      .limit(1)
    if (assinaturasVivas.length > 0) {
      throw new ConflictException(
        `Plano "${plano.slug}" tem assinaturas ativas no billing — desative-o (ativo=false) em vez de apagar`,
      )
    }

    const dbProjeto = await this.vitrinePublica.obterDbProjeto()
    const pedidosVivos = await dbProjeto
      .select({ id: pedidos.id })
      .from(pedidos)
      .innerJoin(planosVitrine, eq(pedidos.planoId, planosVitrine.id))
      .where(and(eq(planosVitrine.planoProdutoSlug, plano.slug), inArray(pedidos.status, PEDIDOS_VIVOS)))
      .limit(1)
    if (pedidosVivos.length > 0) {
      throw new ConflictException(
        `Plano "${plano.slug}" ainda é referenciado por pedidos da vitrine — desative-o (ativo=false) em vez de apagar`,
      )
    }

    await this.coreDb.delete(planosProduto).where(eq(planosProduto.id, id))
    return removerPlanoProdutoRespostaSchema.parse({ ok: true, slug: plano.slug })
  }

  // ==========================================================================
  // planos da vitrine + vínculo lógico
  // ==========================================================================

  /** Lista as `planos` do projeto da vitrine com o vínculo atual. */
  async listarPlanosVitrine(projetoIdToken: number): Promise<PlanoVitrineAdmin[]> {
    await this.garantirProjetoVitrine(projetoIdToken)
    const db = await this.vitrinePublica.obterDbProjeto()
    const linhas = (await db
      .select({
        id: planosVitrine.id,
        nome: planosVitrine.nome,
        tagline: planosVitrine.tagline,
        planoProdutoSlug: planosVitrine.planoProdutoSlug,
        ativo: planosVitrine.ativo,
        ordem: planosVitrine.ordem,
      })
      .from(planosVitrine)
      .orderBy(planosVitrine.ordem, planosVitrine.id)) as RegistroDesconhecido[]
    return planoVitrineAdminListaSchema.parse(
      linhas.map((linha) => ({
        id: Number(linha.id),
        nome: String(linha.nome),
        tagline: linha.tagline === null || linha.tagline === undefined ? null : String(linha.tagline),
        planoProdutoSlug:
          linha.planoProdutoSlug === null || linha.planoProdutoSlug === undefined
            ? null
            : String(linha.planoProdutoSlug),
        ativo: comoBooleano(linha.ativo),
        ordem: linha.ordem === null || linha.ordem === undefined ? null : Number(linha.ordem),
      })),
    )
  }

  /**
   * SET/UNSET do vínculo `plano_produto_slug` de um plano da vitrine.
   * Slug precisa EXISTIR no core (qualquer status — inexistente é 404);
   * `null` desvincula. A resposta é a linha de vínculo já no contrato
   * (a tela re-renderiza a partir dela, sem segundo GET).
   */
  async atualizarVinculoPlano(
    projetoIdToken: number,
    planoId: number,
    corpo: unknown,
  ): Promise<AtualizarVinculoResposta> {
    await this.garantirProjetoVitrine(projetoIdToken)
    const input = this.parseCorpo(atualizarVinculoPlanoInputSchema, corpo)
    const db = await this.vitrinePublica.obterDbProjeto()

    const linha = (await db
      .select({ id: planosVitrine.id })
      .from(planosVitrine)
      .where(eq(planosVitrine.id, planoId))
      .limit(1)) as RegistroDesconhecido[]
    if (linha.length === 0) throw new NotFoundException("Plano da vitrine não encontrado")

    if (input.planoProdutoSlug !== null) {
      const interno = await this.coreDb
        .select({ id: planosProduto.id })
        .from(planosProduto)
        .where(eq(planosProduto.slug, input.planoProdutoSlug))
        .limit(1)
      if (interno.length === 0) {
        throw new NotFoundException(
          `Slug "${input.planoProdutoSlug}" não existe em core.planos_produto — vincule apenas planos internos existentes`,
        )
      }
    }

    await db
      .update(planosVitrine)
      .set({ planoProdutoSlug: input.planoProdutoSlug })
      .where(eq(planosVitrine.id, planoId))

    const atualizado = (await db
      .select({
        id: planosVitrine.id,
        nome: planosVitrine.nome,
        tagline: planosVitrine.tagline,
        planoProdutoSlug: planosVitrine.planoProdutoSlug,
        ativo: planosVitrine.ativo,
        ordem: planosVitrine.ordem,
      })
      .from(planosVitrine)
      .where(eq(planosVitrine.id, planoId))
      .limit(1)) as RegistroDesconhecido[]
    const linhaAtual = atualizado[0]
    if (!linhaAtual) throw new NotFoundException("Plano da vitrine não encontrado")
    return atualizarVinculoRespostaSchema.parse({
      ok: true,
      plano: planoVitrineAdminSchema.parse({
        id: Number(linhaAtual.id),
        nome: String(linhaAtual.nome),
        tagline: linhaAtual.tagline ?? null,
        planoProdutoSlug: linhaAtual.planoProdutoSlug ?? null,
        ativo: comoBooleano(linhaAtual.ativo),
        ordem: linhaAtual.ordem === null || linhaAtual.ordem === undefined ? null : Number(linhaAtual.ordem),
      }),
    })
  }

  // ==========================================================================
  // helpers internos
  // ==========================================================================

  /** Valida o corpo contra o schema do contrato; desvio ⇒ 400 com detalhes. */
  private parseCorpo<T>(schema: z.ZodType<T>, corpo: unknown): T {
    const resultado = schema.safeParse(corpo)
    if (!resultado.success) {
      throw new BadRequestException(
        `Payload fora do contrato plan-produto: ${resultado.error.issues
          .map((issue) => `${String(issue.path.join("."))}: ${issue.message}`)
          .join("; ")}`,
      )
    }
    return resultado.data
  }

  /** Pré-checagem de UNIQUE de slug (case-insensitive como a colação do MySQL). */
  private async recusarSlugDuplicado(slug: string, excetoId: number | null): Promise<void> {
    const linhas = (await this.coreDb
      .select({ id: planosProduto.id })
      .from(planosProduto)
      .where(eq(planosProduto.slug, slug))) as Array<{ id: unknown }>
    const colidente = linhas.find((l) => Number(l.id) !== excetoId)
    if (colidente) {
      throw new ConflictException(`Já existe plano interno com o slug "${slug}"`)
    }
  }

  /** Lê a linha recém-escrita pelo id (pós-insert/update). */
  private async obterPlanoPorId(id: number): Promise<PlanoProduto> {
    const linhas = (await this.coreDb
      .select()
      .from(planosProduto)
      .where(eq(planosProduto.id, id))
      .limit(1)) as RegistroDesconhecido[]
    const linha = linhas[0]
    if (!linha) throw new NotFoundException("Plano interno não encontrado")
    return paraPlanoProduto(linha)
  }

  /** Quantos planos da vitrine apontam para o slug (em qualquer status). */
  private async contarPlanosVitrinePorSlug(slug: string): Promise<number> {
    const db = await this.vitrinePublica.obterDbProjeto()
    const linhas = (await db
      .select({ id: planosVitrine.id })
      .from(planosVitrine)
      .where(eq(planosVitrine.planoProdutoSlug, slug))) as unknown[]
    return linhas.length
  }
}
