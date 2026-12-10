/**
 * VitrinePublicaService — conteúdo público read-only da vitrine
 * (macro #10, posição 2/11 — subtarefa 1).
 *
 * Fonte: as 5 tabelas de conteúdo do projeto
 * `vitrine-ia-loja-de-atendentes-virtuais` (planos, itens_faq,
 * metricas_destaque, segmentos, textos_vitrine) no database FÍSICO do
 * projeto. Resolução server-side, nunca do payload:
 *   slug fixo → `projetos` no CORE_DB → ProjectDbFactory.obter({ id }).
 *
 * Garantias de exposição (REQ-F-001 / "sem dados internos expostos"):
 * - SELECT somente com `ativo = true`, ORDER BY `ordem` (id como desempate;
 *   textos_vitrine não tem ordem → id);
 * - PREÇO com fonte única (tarefa pricing-ssot, 2026-11-29): a tabela
 *   `planos` do projeto não guarda preços. Para cada `plano_produto_slug`
 *   válido a API resolve `core.planos_produto` no CORE_DB (lookup
 *   server-side, nunca do payload): `precoMensal = preco_centavos/100` da
 *   linha mensal vinculada; `precoSetup = limites_cotas.setupCentavos/100`
 *   (convenção D1; ausente/inválido ⇒ null). Sem vínculo válido (slug
 *   ausente, inexistente ou plano interno inativo) os dois preços saem
 *   `null` — o card não expõe preço. Slugs contendo "sandbox"/"e2e"
 *   (case-insensitive) são descartados antes de qualquer consulta: plano de
 *   teste jamais aparece como ativo ao cliente (R5);
 * - serialização por allow-list: cada linha passa por um normalizador que
 *   projeta APENAS os campos de exibição do contrato — `id`, `ativo`,
 *   `ordem` e qualquer coluna de outras tabelas (pedidos, documentos,
 *   integracoes_externas/credenciaisCifradas, agentes_provisionados,
 *   configuracoes_whatsapp) são fisicamente descartados;
 * - a resposta agregada é validada por `vitrinePublicaConteudoSchema`
 *   (strict) antes de sair — desvio de forma é erro no servidor, nunca
 *   vazamento.
 *
 * Fase 2 (macro #10, posição 11/11 — subtarefa 2; REQ-F-012/REQ-F-014): o
 * agregado também expõe `isaVendasAgenteId`, lido do env
 * `VITRINE_ISA_VENDAS_AGENT_ID` via `EnvService` (gate de fase: vazio ⇒ a
 * vitrine não monta o widget da ISA de vendas). É o único escalar do
 * contrato — configuração publicada, nunca dado interno de tabela.
 */
import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common"
import { asc, eq, inArray } from "drizzle-orm"
import {
  agenteIdentidadePublicaSchema,
  vitrinePublicaConteudoSchema,
  type AgenteIdentidadePublica,
  type VitrinePublicaConteudo,
  type VitrinePublicaFaq,
  type VitrinePublicaMetrica,
  type VitrinePublicaPlano,
  type VitrinePublicaSegmento,
  type VitrinePublicaTexto,
} from "@biblioteca-global/shared"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { EnvService } from "../../config/env.service"
import { planosProduto, projetos } from "../../../../../database/schema"
import {
  agentesProvisionados,
  itensFaq,
  metricasDestaque,
  pedidos as pedidosTable,
  planos as planosTable,
  segmentos,
  textosVitrine,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { PROJECT_DB_FACTORY, type ProjectDbFactory, type ProjetoDb } from "../crud/project-db.factory"
import { SLUG_VITRINE_IA } from "../crud/escopo/vitrine-ia.escopo"

type RegistroDesconhecido = Record<string, unknown>

/** Converte valor de coluna booleana (mysql2 devolve true/false ou 1/0). */
function comoBooleano(valor: unknown): boolean {
  return valor === true || valor === 1
}

/** String de exibição ou null (colunas opcionais). */
function comoTexto(valor: unknown): string | null {
  return typeof valor === "string" ? valor : null
}

/** Inteiro positivo de centavos (coluna int ou string do driver); ausente/inválido ⇒ null. */
function comoCentavos(valor: unknown): number | null {
  if (valor === null || valor === undefined || valor === "") return null
  const n = typeof valor === "number" ? valor : Number(valor)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

/**
 * Guard R5: slug de plano interno de teste jamais é exposto ao cliente —
 * "sandbox" ou "e2e" (case-insensitive) no `plano_produto_slug` descarta o
 * card inteiro da resposta pública.
 */
export function ehSlugDeTeste(slug: string | null): boolean {
  return slug !== null && /sandbox|e2e/i.test(slug)
}

/** Coluna JSON: aceita objeto pronto (mysql2) ou string JSON; inválido ⇒ null. */
function comoRegistro(valor: unknown): RegistroDesconhecido | null {
  let base: unknown = valor
  if (typeof base === "string") {
    try {
      base = JSON.parse(base)
    } catch {
      return null
    }
  }
  return base !== null && typeof base === "object" && !Array.isArray(base)
    ? (base as RegistroDesconhecido)
    : null
}

/** Coluna JSON `beneficios`: aceita array pronto (mysql2) ou string JSON. */
function comoListaStrings(valor: unknown): string[] {
  let base: unknown = valor
  if (typeof base === "string") {
    try {
      base = JSON.parse(base)
    } catch {
      return []
    }
  }
  return Array.isArray(base) ? base.filter((item): item is string => typeof item === "string") : []
}

/**
 * Plano interno (`core.planos_produto`) resolvido para precificação —
 * único formato compartilhado entre o conteúdo público e o checkout.
 * `setupCentavos` = convenção D1 em `limites_cotas.setupCentavos`.
 */
export interface PrecoPlanoProduto {
  precoCentavos: number
  setupCentavos: number | null
  moeda: string
  ciclo: "monthly" | "yearly"
  ativo: boolean
}

/**
 * allow-list: planos → { nome, tagline, beneficios, textoBotao, maisPopular }
 * + preços resolvidos no core. `preco = null` (ou sem `precoCentavos`) ⇒
 * `precoMensal`/`precoSetup` nulos — plano sem vínculo válido não expõe preço.
 * O preço NUNCA vem da linha do projeto (colunas removidas na migração 0003).
 */
export function normalizarPlano(
  linha: RegistroDesconhecido,
  preco?: PrecoPlanoProduto | null,
): VitrinePublicaPlano {
  // Válido = vínculo apontando para plano interno ATIVO (senão: sem preço).
  const valido = Boolean(preco?.ativo)
  const centavosMensal = valido ? comoCentavos(preco?.precoCentavos) : null
  const centavosSetup = valido ? comoCentavos(preco?.setupCentavos) : null
  return {
    nome: typeof linha.nome === "string" ? linha.nome : String(linha.nome ?? ""),
    tagline: comoTexto(linha.tagline),
    precoMensal: centavosMensal === null ? null : centavosMensal / 100,
    precoSetup: centavosSetup === null ? null : centavosSetup / 100,
    beneficios: comoListaStrings(linha.beneficios),
    textoBotao: comoTexto(linha.textoBotao ?? linha.texto_botao),
    maisPopular: comoBooleano(linha.maisPopular ?? linha.mais_popular),
  }
}

/** allow-list: itens_faq → { pergunta, resposta }. */
export function normalizarFaq(linha: RegistroDesconhecido): VitrinePublicaFaq {
  return {
    pergunta: typeof linha.pergunta === "string" ? linha.pergunta : String(linha.pergunta ?? ""),
    resposta: typeof linha.resposta === "string" ? linha.resposta : String(linha.resposta ?? ""),
  }
}

/** allow-list: metricas_destaque → { valor, rotulo }. */
export function normalizarMetrica(linha: RegistroDesconhecido): VitrinePublicaMetrica {
  return {
    valor: typeof linha.valor === "string" ? linha.valor : String(linha.valor ?? ""),
    rotulo: comoTexto(linha.rotulo),
  }
}

/** allow-list: segmentos → { titulo, descricao, icone }. */
export function normalizarSegmento(linha: RegistroDesconhecido): VitrinePublicaSegmento {
  return {
    titulo: typeof linha.titulo === "string" ? linha.titulo : String(linha.titulo ?? ""),
    descricao: comoTexto(linha.descricao),
    icone: comoTexto(linha.icone),
  }
}

/** allow-list: textos_vitrine → { chave, secao, conteudo } (whatsapp_link incluso). */
export function normalizarTexto(linha: RegistroDesconhecido): VitrinePublicaTexto {
  const secao = linha.secao
  return {
    chave: typeof linha.chave === "string" ? linha.chave : String(linha.chave ?? ""),
    secao:
      secao === "hero" || secao === "dores" || secao === "beneficios" ||
      secao === "como_funciona" || secao === "cta" || secao === "contato"
        ? secao
        : null,
    conteudo: typeof linha.conteudo === "string" ? linha.conteudo : String(linha.conteudo ?? ""),
  }
}

@Injectable()
export class VitrinePublicaService {
  private readonly logger = new Logger(VitrinePublicaService.name)
  /** cache do id do projeto no core (slug é fixo por instância — padrão gestao-organizacoes) */
  private projetoIdCache: number | null = null

  constructor(
    @Inject(CORE_DB) private readonly coreDb: CoreDb,
    @Inject(PROJECT_DB_FACTORY) private readonly factory: ProjectDbFactory,
    private readonly env: EnvService,
  ) {}

  /** Conteúdo ativo da vitrine, no formato do contrato compartilhado. */
  async obterConteudo(): Promise<VitrinePublicaConteudo> {
    const db = await this.obterDbProjeto()

    // WHERE ativo = true + ORDER BY ordem/id resolvidos pelo banco (a
    // coluna `ordem` não existe em textos_vitrine → desempate por id).
    const [linhasTextos, linhasPlanos, linhasMetricas, linhasFaq, linhasSegmentos] = await Promise.all([
      db
        .select()
        .from(textosVitrine)
        .where(eq(textosVitrine.ativo, true))
        .orderBy(asc(textosVitrine.id)),
      db
        .select()
        .from(planosTable)
        .where(eq(planosTable.ativo, true))
        .orderBy(asc(planosTable.ordem), asc(planosTable.id)),
      db
        .select()
        .from(metricasDestaque)
        .where(eq(metricasDestaque.ativo, true))
        .orderBy(asc(metricasDestaque.ordem), asc(metricasDestaque.id)),
      db
        .select()
        .from(itensFaq)
        .where(eq(itensFaq.ativo, true))
        .orderBy(asc(itensFaq.ordem), asc(itensFaq.id)),
      db
        .select()
        .from(segmentos)
        .where(eq(segmentos.ativo, true))
        .orderBy(asc(segmentos.ordem), asc(segmentos.id)),
    ])

    // Planos: R5 filtra slug de teste ANTES de consultar o core; os demais
    // têm preço resolvido em core.planos_produto (fonte única).
    const planosAtivosNaoTeste = (linhasPlanos as RegistroDesconhecido[])
      .map((linha) => ({
        linha,
        slug: comoTexto(linha.planoProdutoSlug ?? linha.plano_produto_slug),
      }))
      .filter(({ slug }) => !ehSlugDeTeste(slug))
    const precos = await this.obterPrecosPlanosProduto(
      planosAtivosNaoTeste.map(({ slug }) => slug).filter((s): s is string => s !== null),
    )

    const conteudo: VitrinePublicaConteudo = {
      textos: (linhasTextos as RegistroDesconhecido[]).map(normalizarTexto),
      planos: planosAtivosNaoTeste.map(({ linha, slug }) =>
        normalizarPlano(linha, slug === null ? null : precos.get(slug) ?? null),
      ),
      metricas: (linhasMetricas as RegistroDesconhecido[]).map(normalizarMetrica),
      faq: (linhasFaq as RegistroDesconhecido[]).map(normalizarFaq),
      segmentos: (linhasSegmentos as RegistroDesconhecido[]).map(normalizarSegmento),
      // Gate de fase da ponte ISA (subtarefa 2): env publicado, nunca tabela.
      isaVendasAgenteId: this.env.vitrineIsaVendasAgentId,
    }
    // Barreira final: a resposta SÓ sai se couber no contrato strict (nenhuma
    // chave extra sobrevivente a uma eventual regressão de mapeamento).
    return vitrinePublicaConteudoSchema.parse(conteudo)
  }

  /**
   * Resolve preços internos (`core.planos_produto`) para os slugs dados —
   * lookup server-side no core, única fonte de preço da vitrine (tarefa
   * pricing-ssot). Retorna inclusive linhas INATIVAS (flag `ativo`), para o
   * consumidor decidir; slugs de teste (R5) nunca devem chegar aqui — quem
   * chama filtra antes. Publico: reutilizado pelo checkout
   * (`VitrinePedidosService`) — preço do checkout é o mesmo do card.
   */
  async obterPrecosPlanosProduto(slugs: readonly string[]): Promise<Map<string, PrecoPlanoProduto>> {
    const unicos = [...new Set(slugs.filter((s) => s.length > 0))]
    if (unicos.length === 0) return new Map()
    const linhas = await this.coreDb
      .select({
        slug: planosProduto.slug,
        precoCentavos: planosProduto.precoCentavos,
        moeda: planosProduto.moeda,
        ciclo: planosProduto.ciclo,
        ativo: planosProduto.ativo,
        limitesCotas: planosProduto.limitesCotas,
      })
      .from(planosProduto)
      .where(inArray(planosProduto.slug, unicos))
    const mapa = new Map<string, PrecoPlanoProduto>()
    for (const linha of linhas as RegistroDesconhecido[]) {
      // Aliases da projeção drizzle chegam camelCase; fakes/legado podem
      // trazer o nome físico da coluna — tolera ambos (padrão do arquivo).
      const limites = comoRegistro(linha.limitesCotas ?? linha.limites_cotas)
      mapa.set(String(linha.slug), {
        precoCentavos: comoCentavos(linha.precoCentavos ?? linha.preco_centavos) ?? Number.NaN,
        setupCentavos: comoCentavos(limites?.setupCentavos),
        moeda: String(linha.moeda ?? "BRL"),
        ciclo: linha.ciclo === "yearly" ? "yearly" : "monthly",
        ativo: comoBooleano(linha.ativo),
      })
    }
    return mapa
  }

  /**
   * Identidade pública do agente (tarefa "Melhorias no chat do atendente
   * virtual", subtarefa 2) — APENAS nome e foto com os quais a IA se
   * apresenta no chat. Resolução 100% server-side: `agentes_provisionados.
   * openclaw_agente_id` → JOIN `pedidos` no database físico do projeto.
   * Allow-list por construção: a projeção SELECT carrega só as 3 colunas de
   * exibição (`nome_agente`, `foto_ia`, `nome` do agente) — nenhum dado de
   * cliente (e-mail, negócio, telefone) sai, e a resposta é validada no zod
   * strict `agenteIdentidadePublicaSchema` antes de voltar.
   *
   * Agente desconhecido/param vazio responde 200 com campos `null` (o widget
   * mantém o padrão) — nunca 404 enumerável: a rota não confirma nem nega a
   * existência de um agentId.
   */
  async obterIdentidadeAgente(agenteId: string | undefined): Promise<AgenteIdentidadePublica> {
    const identidadeVazia: AgenteIdentidadePublica = { nome: null, fotoDataUrl: null }
    const id = typeof agenteId === "string" ? agenteId.trim() : ""
    if (id === "") return identidadeVazia

    const db = await this.obterDbProjeto()
    const linhas = (await db
      .select({
        nomeAgente: pedidosTable.nomeAgente,
        fotoIa: pedidosTable.fotoIa,
        nomeProvisionado: agentesProvisionados.nome,
      })
      .from(agentesProvisionados)
      .leftJoin(pedidosTable, eq(pedidosTable.id, agentesProvisionados.pedidoId))
      .where(eq(agentesProvisionados.openclawAgenteId, id))
      .limit(1)) as Array<Record<string, unknown>>

    const linha = linhas.at(0)
    if (!linha) return identidadeVazia
    const identidade: AgenteIdentidadePublica = {
      // Preferência do contrato: nome escolhido pelo cliente > nome do
      // provisionamento > null (robô genérico do widget).
      nome: comoTexto(linha.nomeAgente) ?? comoTexto(linha.nomeProvisionado),
      fotoDataUrl: comoTexto(linha.fotoIa),
    }
    return agenteIdentidadePublicaSchema.parse(identidade)
  }

  /**
   * Database físico do projeto da vitrine — id resolvido no core, nunca no
   * payload. Público para reuso pelo `VitrinePedidosService` (mesma
   * resolução server-side do endpoint de conteúdo).
   */
  async obterDbProjeto(): Promise<ProjetoDb> {
    const projetoId = await this.resolverProjetoId()
    return this.factory.obter({ id: projetoId })
  }

  /**
   * Id do projeto da vitrine resolvido no core (cacheado) — exposto para
   * guarda de escopo de superfície admin (pricing-ssot R3: o catálogo de
   * preços é global; só o admin DO projeto da vitrine o edita).
   */
  async obterProjetoId(): Promise<number> {
    return this.resolverProjetoId()
  }

  /** Resolve (e cacheia) o id do projeto `vitrine-ia-loja-de-atendentes-virtuais` no core. */
  private async resolverProjetoId(): Promise<number> {
    if (this.projetoIdCache !== null) return this.projetoIdCache
    const linha = (
      await this.coreDb
        .select({ id: projetos.id })
        .from(projetos)
        .where(eq(projetos.slug, SLUG_VITRINE_IA))
        .limit(1)
    ).at(0)
    if (!linha) {
      throw new NotFoundException(
        `Projeto "${SLUG_VITRINE_IA}" não provisionado no core — vitrine pública indisponível.`,
      )
    }
    const id = Number(linha.id)
    this.logger.log(`Vitrine pública — projeto ${id} (${SLUG_VITRINE_IA})`)
    this.projetoIdCache = id
    return id
  }
}
