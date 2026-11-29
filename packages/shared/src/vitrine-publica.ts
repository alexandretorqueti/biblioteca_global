/**
 * Contrato público da vitrine (macro #10, posição 2/11 — subtarefa 1).
 *
 * Zod-first: é a forma EXATA da resposta de `GET /api/vitrine/conteudo`
 * (endpoint público read-only, sem autenticação). A API serializa por
 * allow-list e valida contra este schema antes de responder; o front da
 * vitrine consome exclusivamente estes tipos.
 *
 * Regras de exposição (ESPEC-CRUD §observações / REQ-F-001):
 * - somente as 5 tabelas de conteúdo (planos, itens_faq, metricas_destaque,
 *   segmentos, textos_vitrine), somente linhas `ativo = true`;
 * - PREÇO tem fonte única (tarefa pricing-ssot, 2026-11-29): a tabela
 *   `planos` do projeto não guarda preços — `precoMensal`/`precoSetup` são
 *   lidos pela API de `core.planos_produto` via `plano_produto_slug`
 *   (mensal = `preco_centavos`; setup = `limites_cotas.setupCentavos`,
 *   convenção D1). Plano SEM vínculo válido (slug ausente, inexistente ou
 *   plano interno inativo) vem com os dois preços `null` — o card não expõe
 *   preço; planos vinculados a slug contendo "sandbox"/"e2e" são filtrados
 *   no service e jamais aparecem aqui como ativos;
 * - NENHUM campo interno (id, ativo, ordem, pedidos, documentos,
 *   integracoes_externas/credenciaisCifradas, agentes_provisionados,
 *   configuracoes_whatsapp) faz parte do contrato — os objetos são
 *   `.strict()`, então chave não listada reprova o parse em qualquer ponta;
 * - `textos` inclui a chave `whatsapp_link` (WhatsApp centralizado — RF-9);
 * - `isaVendasAgenteId` é o ÚNICO escalar permitido: id do agente de vendas
 *   publicado por env (`VITRINE_ISA_VENDAS_AGENT_ID`) para o widget da fase 2
 *   (macro #10, posição 11/11 — subtarefa 2; REQ-F-012/REQ-F-014). Não é
 *   coluna de tabela — é configuração de gate de fase: `""` ⇒ a vitrine não
 *   monta o widget; opcional no input com default `""` no output.
 */
import { z } from "zod"

/** Seções editáveis de texto — espelha o enum `secao` de textos_vitrine (schema.ts). */
export const vitrinePublicaSecaoSchema = z.enum([
  "hero",
  "dores",
  "beneficios",
  "como_funciona",
  "cta",
  "contato",
])
export type VitrinePublicaSecao = z.infer<typeof vitrinePublicaSecaoSchema>

/** Texto livre da vitrine por chave única (hero_titulo, whatsapp_link…). */
export const vitrinePublicaTextoSchema = z
  .object({
    chave: z.string().min(1),
    secao: vitrinePublicaSecaoSchema.nullable(),
    conteudo: z.string(),
  })
  .strict()
export type VitrinePublicaTexto = z.infer<typeof vitrinePublicaTextoSchema>

/**
 * Plano comercial exibido no card da vitrine (sem id — seleção é por nome).
 * Preços vêm de `core.planos_produto` (fonte única); `null` = sem vínculo
 * válido com a tabela interna (o card não deve exibir preço).
 */
export const vitrinePublicaPlanoSchema = z
  .object({
    nome: z.string().min(1),
    tagline: z.string().nullable(),
    precoMensal: z.number().nullable(),
    precoSetup: z.number().nullable(),
    beneficios: z.array(z.string()),
    textoBotao: z.string().nullable(),
    maisPopular: z.boolean(),
  })
  .strict()
export type VitrinePublicaPlano = z.infer<typeof vitrinePublicaPlanoSchema>

/** Par pergunta/resposta do FAQ. */
export const vitrinePublicaFaqSchema = z
  .object({
    pergunta: z.string().min(1),
    resposta: z.string(),
  })
  .strict()
export type VitrinePublicaFaq = z.infer<typeof vitrinePublicaFaqSchema>

/** Métrica de destaque (ex.: "24/7"). */
export const vitrinePublicaMetricaSchema = z
  .object({
    valor: z.string().min(1),
    rotulo: z.string().nullable(),
  })
  .strict()
export type VitrinePublicaMetrica = z.infer<typeof vitrinePublicaMetricaSchema>

/** Card de segmento de atendimento. */
export const vitrinePublicaSegmentoSchema = z
  .object({
    titulo: z.string().min(1),
    descricao: z.string().nullable(),
    icone: z.string().nullable(),
  })
  .strict()
export type VitrinePublicaSegmento = z.infer<typeof vitrinePublicaSegmentoSchema>

/** Resposta agregada de `GET /api/vitrine/conteudo` (somente conteúdo ativo). */
export const vitrinePublicaConteudoSchema = z
  .object({
    textos: z.array(vitrinePublicaTextoSchema),
    planos: z.array(vitrinePublicaPlanoSchema),
    metricas: z.array(vitrinePublicaMetricaSchema),
    faq: z.array(vitrinePublicaFaqSchema),
    segmentos: z.array(vitrinePublicaSegmentoSchema),
    /** Id do agente de vendas para o widget ISA da fase 2 (env; "" ⇒ sem widget). */
    isaVendasAgenteId: z.string().default(""),
  })
  .strict()
export type VitrinePublicaConteudo = z.infer<typeof vitrinePublicaConteudoSchema>
