/**
 * Contratos públicos do pedido da vitrine (macro #10, posição 3/11 —
 * subtarefa 1). Zod-first: são a forma EXATA de
 *   POST /api/vitrine/pedidos   (criação pública, multipart)
 *   GET  /api/vitrine/pedidos/:token (acompanhamento público)
 *
 * Regras (REQ-F-004/REQ-F-015, ESPEC-CRUD §pedidos/documentos):
 * - o backend é a fonte única do pedido: NADA do payload seleciona projeto,
 *   tabela, `planoId` numérico ou `status` — o contrato de criação é
 *   `.strict()`, então chaves de fluxo (`status`, `pagamentoId`,
 *   `linkAgente`, `scriptEmbed`, `id`, `planoId`) são rejeitadas com 400;
 * - `plano` é resolvido POR NOME (o contrato público não conhece ids);
 * - `consentimentoLgpd` é literal `true` — sem aceite não há pedido;
 * - `telefone` usa a regra da plataforma (`isValidBrPhone`, DDD + número);
 * - maxLengths espelham `schema.ts` (nome_negocio/nome_contato/email 160,
 *   telefone 20, plano 120 — nome do plano, nome_agente 60);
 * - `nomeAgente` é obrigatório e sem default: o cliente dá o nome do próprio
 *   agente e a IA se apresenta com ele (tarefa "Nome da IA");
 * - a resposta de criação carrega SOMENTE o token de acompanhamento e dados
 *   de confirmação; a de acompanhamento somente o pedido do cliente
 *   (dados do negócio, nome do plano, ciclo, status, metadados dos
 *   documentos) — `id`, `pagamentoId`, `caminhoArmazenamento`,
 *   `textoExtraido` jamais atravessam (strict);
 * - `linkAgente`/`scriptEmbed` são entregas finais do provisionamento
 *   (macro #10, posição 7/11 — ampliação ADITIVA do contrato de
 *   acompanhamento): opcionais, presentes SOMENTE quando status='entregue'
 *   (refine dedicado); na criação seguem proibidos pelo strict de `dados`.
 */
import { z } from "zod"
import { isValidBrPhone } from "./canais-whatsapp"

/** Ciclo de cobrança — espelha o enum `ciclo` de pedidos (schema.ts). */
export const vitrinePedidoCicloSchema = z.enum(["mensal", "anual"])
export type VitrinePedidoCiclo = z.infer<typeof vitrinePedidoCicloSchema>

/** Status do pedido — espelha o enum `status` de pedidos (exposição read-only). */
export const vitrinePedidoStatusSchema = z.enum([
  "criado",
  "aguardando_pagamento",
  "pago",
  "provisionando",
  "entregue",
  "falha",
])
export type VitrinePedidoStatus = z.infer<typeof vitrinePedidoStatusSchema>

/**
 * Estado da assinatura recorrente — espelha o enum `status_assinatura` de
 * pedidos (schema.ts, tarefa 1268/S1). Exposição read-only na página de
 * acompanhamento (tarefa 1268/S6 — R5): pedidos legados/avulsos nunca
 * ganham campo (a coluna é NULL e os campos opcionais ficam AUSENTES).
 */
export const vitrineAssinaturaStatusSchema = z.enum([
  "ativa",
  "inadimplente",
  "cancelada",
  "expirada",
])
export type VitrineAssinaturaStatus = z.infer<typeof vitrineAssinaturaStatusSchema>

/** Tipo de conteúdo de documento — espelha o enum `tipo_conteudo` (schema.ts). */
export const vitrineDocumentoTipoConteudoSchema = z.enum([
  "pdf",
  "docx",
  "txt",
  "texto_livre",
])
export type VitrineDocumentoTipoConteudo = z.infer<
  typeof vitrineDocumentoTipoConteudoSchema
>

/** Limite do nome do agente — espelha `pedidos.nome_agente` (schema.ts). */
export const VITRINE_NOME_AGENTE_MAX = 60

/**
 * Corpo do campo `dados` no multipart de criação (JSON). Estrito: chaves de
 * fluxo/internos (status, pagamentoId, linkAgente, scriptEmbed, id, planoId)
 * NÃO existem aqui — presentes, o parse reprova (400).
 */
export const vitrinePedidoDadosSchema = z
  .object({
    nomeNegocio: z
      .string()
      .trim()
      .min(1, "Informe o nome do negócio")
      .max(160, "Nome do negócio deve ter no máximo 160 caracteres"),
    nomeContato: z
      .string()
      .trim()
      .min(1, "Informe o nome do contato")
      .max(160, "Nome do contato deve ter no máximo 160 caracteres"),
    /**
     * Nome escolhido pelo cliente para o próprio agente (obrigatório, sem
     * default) — a IA se apresenta com este nome.
     */
    nomeAgente: z
      .string({ error: "Informe o nome do seu agente" })
      .trim()
      .min(2, "Informe o nome do seu agente")
      .max(
        VITRINE_NOME_AGENTE_MAX,
        `Nome do agente deve ter no máximo ${VITRINE_NOME_AGENTE_MAX} caracteres`,
      ),
    email: z
      .string()
      .trim()
      .email("E-mail inválido")
      .max(160, "E-mail deve ter no máximo 160 caracteres"),
    telefone: z
      .string()
      .trim()
      .min(1, "Informe o telefone")
      .max(20, "Telefone deve ter no máximo 20 caracteres")
      .refine(isValidBrPhone, "Telefone BR inválido: informe DDD e número"),
    /** Nome do plano (o contrato público não expõe ids). */
    plano: z
      .string()
      .trim()
      .min(1, "Selecione um plano")
      .max(120, "Nome do plano deve ter no máximo 120 caracteres"),
    ciclo: vitrinePedidoCicloSchema,
    /** `text` no schema — sem maxLength; trim defensivo. */
    informacoesNegocio: z.string().trim().max(50_000).optional(),
    consentimentoLgpd: z.literal(true, {
      error: "O consentimento LGPD é obrigatório para enviar o pedido",
    }),
  })
  .strict()
export type VitrinePedidoDados = z.infer<typeof vitrinePedidoDadosSchema>

/**
 * Limite do texto livre enviado no formulário (campo `textoLivre` do
 * multipart). Vira documento `texto_livre` com o texto gravado no banco.
 */
export const VITRINE_TEXTO_LIVRE_MAX_CHARS = 50_000

export const vitrinePedidoTextoLivreSchema = z
  .string()
  .trim()
  .max(
    VITRINE_TEXTO_LIVRE_MAX_CHARS,
    `Texto livre deve ter no máximo ${VITRINE_TEXTO_LIVRE_MAX_CHARS} caracteres`,
  )

/** Token de acompanhamento: 32 bytes aleatórios em hex (64 caracteres). */
export const VITRINE_TOKEN_ACOMPANHAMENTO_REGEX = /^[0-9a-f]{64}$/

/** Resposta de POST /api/vitrine/pedidos — somente token + confirmação. */
export const vitrinePedidoCriacaoRespostaSchema = z
  .object({
    /** Único meio de acompanhar o pedido (nunca o id interno). */
    tokenAcompanhamento: z
      .string()
      .regex(
        VITRINE_TOKEN_ACOMPANHAMENTO_REGEX,
        "Token de acompanhamento malformado",
      ),
    status: z.literal("criado"),
    criadoEm: z.string().min(1),
    mensagem: z.string().min(1),
  })
  .strict()
export type VitrinePedidoCriacaoResposta = z.infer<
  typeof vitrinePedidoCriacaoRespostaSchema
>

/** Metadados de documento expostos no acompanhamento (allow-list). */
export const vitrinePedidoDocumentoSchema = z
  .object({
    nomeOriginal: z.string().nullable(),
    tipoConteudo: vitrineDocumentoTipoConteudoSchema,
    tamanhoBytes: z.number().int().nonnegative().nullable(),
  })
  .strict()
export type VitrinePedidoDocumento = z.infer<
  typeof vitrinePedidoDocumentoSchema
>

/**
 * Resposta de GET /api/vitrine/pedidos/:token — exclusivamente o pedido do
 * token: dados do negócio, nome do plano, ciclo, status e metadados dos
 * documentos. Nenhum id interno, caminho de armazenamento, texto extraído
 * ou campo de fluxo (pagamentoId) faz parte.
 *
 * `linkAgente`/`scriptEmbed` (ampliação aditiva — macro #10, posição 7/11):
 * opcionais no shape, mas o refine abaixo os REJEITA em qualquer status que
 * não seja 'entregue' — o cliente só recebe as entregas finais quando o
 * agente existe em produção (REQ-F-017/REQ-F-020). Maxlengths espelham
 * `schema.ts` (link_agente varchar 300).
 *
 * Campos da assinatura (tarefa 1268/S6 — R5/R8, ampliação ADITIVA):
 * `statusAssinatura`, `proximaCobranca`, `valorCicloCentavos` (recorrência
 * do ciclo lida de core.planos_produto — pricing-ssot; nunca da tabela do
 * projeto) e `avisoInadimplencia` (texto claro exibido enquanto a assinatura
 * está inadimplente — atendimento suspenso, NUNCA excluído). Todos
 * OPCIONAIS: pedido legado/avulso (status_assinatura NULL) responde sem
 * nenhum deles, exatamente como antes. O refine trava consistência: nada de
 * assinatura aparece sem `statusAssinatura`, e o aviso só existe com
 * status 'inadimplente'.
 */
export const vitrinePedidoAcompanhamentoSchema = z
  .object({
    nomeNegocio: z.string(),
    nomeContato: z.string(),
    email: z.string(),
    telefone: z.string(),
    informacoesNegocio: z.string().nullable(),
    planoNome: z.string(),
    ciclo: vitrinePedidoCicloSchema,
    status: vitrinePedidoStatusSchema,
    criadoEm: z.string().min(1),
    documentos: z.array(vitrinePedidoDocumentoSchema),
    linkAgente: z
      .string()
      .trim()
      .min(1, "linkAgente vazio")
      .max(300, "linkAgente excede o limite")
      .optional(),
    scriptEmbed: z.string().min(1, "scriptEmbed vazio").optional(),
    statusAssinatura: vitrineAssinaturaStatusSchema.optional(),
    proximaCobranca: z
      .string()
      .min(1, "proximaCobranca vazia")
      .refine((v) => !Number.isNaN(Date.parse(v)), "proximaCobranca deve ser data ISO")
      .optional(),
    valorCicloCentavos: z.number().int().nonnegative().optional(),
    avisoInadimplencia: z
      .string()
      .min(1, "avisoInadimplencia vazio")
      .max(600, "avisoInadimplencia excede o limite")
      .optional(),
  })
  .strict()
  .superRefine((valor, ctx) => {
    if (
      valor.status !== "entregue" &&
      (valor.linkAgente !== undefined || valor.scriptEmbed !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "linkAgente/scriptEmbed só acompanham pedidos com status 'entregue'",
      })
    }
    // Consistência da assinatura (S6): os demais campos de cobrança nunca
    // aparecem sozinhos — sem `statusAssinatura` (legado/avulso), nenhum
    // outro campo de assinatura pode vir no response.
    const temExtras =
      valor.proximaCobranca !== undefined ||
      valor.valorCicloCentavos !== undefined ||
      valor.avisoInadimplencia !== undefined
    if (temExtras && valor.statusAssinatura === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "campos de assinatura exigem statusAssinatura (pedido legado/avulso não os tem)",
      })
    }
    if (valor.avisoInadimplencia !== undefined && valor.statusAssinatura !== "inadimplente") {
      ctx.addIssue({
        code: "custom",
        message: "avisoInadimplencia só acompanha assinatura com status 'inadimplente'",
      })
    }
  })
export type VitrinePedidoAcompanhamento = z.infer<
  typeof vitrinePedidoAcompanhamentoSchema
>

/**
 * Resposta de POST /api/vitrine/pedidos/:token/checkout — somente a URL do
 * checkout e o status. Nenhum id interno, credencial MP ou campo de fluxo
 * atravessa (strict). O cliente redireciona para `checkoutUrl`.
 */
export const vitrineCheckoutRespostaSchema = z
  .object({
    /** URL pública do checkout Mercado Pago (sempre https) — redirecionar. */
    checkoutUrl: z
      .string()
      .url("URL de checkout inválida")
      .refine((url) => url.startsWith("https://"), "URL de checkout deve ser https"),
    status: z.literal("aguardando_pagamento"),
  })
  .strict()
export type VitrineCheckoutResposta = z.infer<typeof vitrineCheckoutRespostaSchema>

/**
 * Resposta do cancelamento da assinatura recorrente (tarefa 1268/S7 — R6).
 * Mesmo corpo para o cliente (rota pública por token
 * `POST /api/vitrine/pedidos/:token/assinatura/cancelar`) e para o painel
 * (`POST /api/vitrine/assinaturas/:pedidoId/cancelar`, admin).
 *
 * Só sai daqui o estado terminal de cobrança — nenhum id do PSP, valor ou
 * campo interno do pedido atravessa (strict). A `mensagem` documenta a regra
 * do cancelamento: renovações cessam, pagamentos já confirmados NÃO são
 * estornados (devolução é manual no admin, R6).
 */
export const vitrineAssinaturaCancelarRespostaSchema = z
  .object({
    /** Estado gravado após confirmação do cancelamento no PSP. */
    statusAssinatura: z.literal("cancelada"),
    /** Data/hora ISO do cancelamento (mesmo valor gravado em `pedidos`). */
    assinaturaCanceladaEm: z.string().datetime(),
    /** Texto claro ao cliente sobre estorno e lançamentos existentes (R6). */
    mensagem: z.string().min(1).max(600),
  })
  .strict()
export type VitrineAssinaturaCancelarResposta = z.infer<
  typeof vitrineAssinaturaCancelarRespostaSchema
>
