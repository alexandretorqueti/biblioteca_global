/**
 * Contrato `plan-produto` (tarefa pricing-ssot, R3 — subtarefa 3).
 *
 * Zod-first: é a forma EXATA das trocas da superfície admin de
 * `core.planos_produto` (CRUD) e do vínculo `planos.plano_produto_slug`
 * da vitrine com o projeto. A API valida corpo e resposta contra estes
 * schemas (mesma fonte injetada no api-client); a UI consome apenas os
 * tipos derivados — nenhum fetch cru, nenhum campo além do contrato.
 *
 * Convenções herdadas da tarefa (fonte: POC/prompt da pricing-ssot):
 * - `preco_centavos` é inteiro ≥ 0 em CENTAVOS (moeda fracionária nunca
 *   viaja como float);
 * - `limites_cotas` é um objeto JSON de cotas do plano (ex.:
 *   `conversasPorMes`); a convenção D1 da taxa de instalação é a chave
 *   `setupCentavos` (inteiro ≥ 0; ausente ⇒ plano sem setup);
 * - `ciclo` espelha o enum físico da coluna (`monthly` | `yearly`);
 * - o vínculo da vitrine é por SLUG (tabelas em schemas diferentes —
 *   core × projeto — sem FK física; a API valida a existência).
 */
import { z } from "zod"

/** Ciclo comercial do plano interno (mesmo enum de `core.planos_produto.ciclo`). */
export const planoProdutoCicloSchema = z.enum(["monthly", "yearly"])
export type PlanoProdutoCiclo = z.infer<typeof planoProdutoCicloSchema>

/**
 * Cotas do plano (`core.planos_produto.limites_cotas`): objeto aberto de
 * chaves→valores (consumidores como a Isa leem `conversasPorMes` etc.).
 * Convenção D1: `setupCentavos` (opcional) é inteiro de centavos ≥ 0.
 */
export const planoProdutoLimitesCotasSchema = z
  .record(z.string().min(1), z.unknown())
  .superRefine((val, ctx) => {
    if (!("setupCentavos" in val) || val.setupCentavos === undefined) return
    const n = val.setupCentavos
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      ctx.addIssue({
        code: "custom",
        path: ["setupCentavos"],
        message: "setupCentavos (convenção D1) deve ser inteiro ≥ 0 em centavos",
      })
    }
  })
export type PlanoProdutoLimitesCotas = z.infer<typeof planoProdutoLimitesCotasSchema>

/** `slug` físico: minúsculas, dígitos, hífen/underscore (mesma forma dos vigentes). */
const SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,99}$/

/** Linha de leitura de `core.planos_produto` (superfície admin). */
export const planoProdutoSchema = z
  .object({
    id: z.number().int().positive(),
    slug: z.string(),
    nome: z.string(),
    precoCentavos: z.number().int().min(0),
    moeda: z.string().length(3),
    ciclo: planoProdutoCicloSchema,
    limitesCotas: planoProdutoLimitesCotasSchema,
    ativo: z.boolean(),
  })
  .strict()
export type PlanoProduto = z.infer<typeof planoProdutoSchema>

export const planoProdutoListaSchema = z.array(planoProdutoSchema)

/** CREATE — payload de `POST /vitrine/planos-produto` (id/timestamps nunca do cliente). */
export const criarPlanoProdutoInputSchema = z
  .object({
    slug: z.string().regex(SLUG_REGEX, "slug: minúsculas/dígitos/-/_ , 1–100 chars"),
    nome: z.string().min(1).max(150),
    precoCentavos: z.number().int().min(0),
    moeda: z.string().regex(/^[A-Z]{3}$/, "moeda: 3 letras maiúsculas (ISO 4217)").default("BRL"),
    ciclo: planoProdutoCicloSchema,
    limitesCotas: planoProdutoLimitesCotasSchema.default({}),
    ativo: z.boolean().default(true),
  })
  .strict()
export type CriarPlanoProdutoInput = z.input<typeof criarPlanoProdutoInputSchema>

/** UPDATE — `PUT /vitrine/planos-produto/:id`; parcial, mas ao menos um campo. */
export const atualizarPlanoProdutoInputSchema = z
  .object({
    slug: z.string().regex(SLUG_REGEX, "slug: minúsculas/dígitos/-/_ , 1–100 chars").optional(),
    nome: z.string().min(1).max(150).optional(),
    precoCentavos: z.number().int().min(0).optional(),
    moeda: z.string().regex(/^[A-Z]{3}$/, "moeda: 3 letras maiúsculas (ISO 4217)").optional(),
    ciclo: planoProdutoCicloSchema.optional(),
    limitesCotas: planoProdutoLimitesCotasSchema.optional(),
    ativo: z.boolean().optional(),
  })
  .strict()
  .refine((val) => Object.keys(val).length > 0, { message: "corpo de atualização vazio" })
export type AtualizarPlanoProdutoInput = z.infer<typeof atualizarPlanoProdutoInputSchema>

/** Linha de leitura das `planos` da vitrine na superfície admin (com vínculo). */
export const planoVitrineAdminSchema = z
  .object({
    id: z.number().int().positive(),
    nome: z.string(),
    tagline: z.string().nullable(),
    /** Vínculo lógico com `core.planos_produto.slug` (null ⇒ sem vínculo/preço). */
    planoProdutoSlug: z.string().nullable(),
    ativo: z.boolean(),
    ordem: z.number().int().nullable(),
  })
  .strict()
export type PlanoVitrineAdmin = z.infer<typeof planoVitrineAdminSchema>

export const planoVitrineAdminListaSchema = z.array(planoVitrineAdminSchema)

/**
 * PUT do vínculo — `PUT /vitrine/planos/:id/vinculo`. `null` desvincula
 * (o card passa a não expor preço, comportamento R2); a API exige slug
 * existente em `core.planos_produto` (senão 404).
 */
export const atualizarVinculoPlanoInputSchema = z
  .object({
    planoProdutoSlug: z
      .string()
      .regex(SLUG_REGEX, "slug: minúsculas/dígitos/-/_ , 1–100 chars")
      .nullable(),
  })
  .strict()
export type AtualizarVinculoPlanoInput = z.infer<typeof atualizarVinculoPlanoInputSchema>

/** Respostas de escrita (confirmação mínima — a leitura volta pelas listas). */
export const planoProdutoEscritaRespostaSchema = z
  .object({
    ok: z.literal(true),
    plano: planoProdutoSchema,
  })
  .strict()
export type PlanoProdutoEscritaResposta = z.infer<typeof planoProdutoEscritaRespostaSchema>

export const removerPlanoProdutoRespostaSchema = z
  .object({
    ok: z.literal(true),
    slug: z.string(),
  })
  .strict()
export type RemoverPlanoProdutoResposta = z.infer<typeof removerPlanoProdutoRespostaSchema>

export const atualizarVinculoRespostaSchema = z
  .object({
    ok: z.literal(true),
    plano: planoVitrineAdminSchema,
  })
  .strict()
export type AtualizarVinculoResposta = z.infer<typeof atualizarVinculoRespostaSchema>
