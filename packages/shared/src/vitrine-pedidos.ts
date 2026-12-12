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
import {
  vitrineCupomCodigoSchema,
  vitrineCupomMotivoValidacaoSchema,
  vitrineCupomPlanoPrecosSchema,
} from "./vitrine-cupons"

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
    /**
     * Código de cupom digitado no formulário (tarefa 1269/S2 — C3/C4).
     * Opcional: ausente ou vazio = compra sem cupom (fluxo legado
     * byte-idêntico). A normalização/validação é do motor de cupons — aqui o
     * campo só tem teto defensivo de tamanho; código inválido NUNCA bloqueia
     * o pedido (ele segue sem desconto e o motivo volta em `cupom` na
     * resposta).
     */
    cupom: z.string().trim().max(80).optional(),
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
    /**
     * Resultado do cupom digitado (tarefa 1269/S2): presente SOMENTE quando
     * o formulário enviou um código. `aplicado=true` ⇒ desconto válido
     * registrado no pedido (uso contado + snapshot congelado das regras);
     * `aplicado=false` ⇒ o pedido seguiu SEM desconto e `motivo`/`mensagem`
     * explicam por quê (compra nunca bloqueada). Ausente = nenhum cupom foi
     * digitado — corpo idêntico ao legado.
     */
    cupom: z
      .object({
        aplicado: z.boolean(),
        motivo: vitrineCupomMotivoValidacaoSchema,
        mensagem: z.string().min(1).max(300),
      })
      .strict()
      .optional(),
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
 * Linha do histórico de cobranças da assinatura (tarefa 1268/S9 — R8,
 * ampliação ADITIVA da resposta de acompanhamento). Espelha as linhas de
 * `pagamentos_pedido` reduzidas ao que interessa ao cliente: ciclo
 * (`instalamento`), competência (`referenciaMes`, YYYY-MM), valor, data e
 * status. Ids internos do razão ficam de fora por construção (strict):
 * `payment_id_mp` nunca aparece (mesma regra da lista admin — nenhum id do
 * PSP atravessa), assim como origem, operador, motivo e comprovante, que são
 * material de auditoria do painel (S8), não da página do cliente.
 */
export const vitrinePedidoCobrancaSchema = z
  .object({
    /** Número do ciclo na assinatura (1 = primeira cobrança). */
    instalamento: z.number().int().positive(),
    /** Competência da cobrança (YYYY-MM — dia irrelevante para o cliente). */
    referenciaMes: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "referenciaMes deve ser YYYY-MM"),
    valorCentavos: z.number().int().nonnegative(),
    /** Data/hora do lançamento (ISO). */
    dataPagamento: z
      .string()
      .min(1, "dataPagamento vazia")
      .refine((v) => !Number.isNaN(Date.parse(v)), "dataPagamento deve ser data ISO"),
    status: z.enum(["aprovado", "recusado", "pendente"]),
  })
  .strict()
export type VitrinePedidoCobranca = z.infer<typeof vitrinePedidoCobrancaSchema>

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
 *
 * `historicoCobrancas` (tarefa 1268/S9 — R8, mesma ampliação aditiva): linhas
 * lançadas em `pagamentos_pedido` (mês, valor, data, status) na ordem dos
 * ciclos. Ausente quando o pedido não tem assinatura OU quando ainda não há
 * lançamento algum — a tela trata "sem histórico" como o comportamento
 * anterior à coluna.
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
    historicoCobrancas: z.array(vitrinePedidoCobrancaSchema).optional(),
    /**
     * Cupom de desconto do pedido (tarefa 1269 — subtarefa 6, ADITIVO):
     * presente SOMENTE quando o pedido foi criado com um código.
     * `aplicado=true` ⇒ desconto vigente registrado (uso congelado no
     * pedido); `aplicado=false` ⇒ o pedido seguiu sem desconto e `motivo`
     * explica por quê. `planoPrecos` (opcional) é o plano mês a mês
     * persistido pelo checkout (`pedidos.plano_precos_meses`) — ausente em
     * pedidos legados e enquanto o checkout não gravou o plano. Pedido sem
     * cupom responde sem NENHUM campo novo — corpo byte-idêntico ao legado.
     */
    cupom: z
      .object({
        codigo: vitrineCupomCodigoSchema,
        aplicado: z.boolean(),
        motivo: vitrineCupomMotivoValidacaoSchema,
        /**
         * Texto claro do motivo (opcional — presente quando o backend o
         * projeta; ausente em respostas legadas). Nunca bloqueia a tela.
         */
        mensagem: z.string().min(1).max(300).optional(),
        planoPrecos: vitrineCupomPlanoPrecosSchema.optional(),
      })
      .strict()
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
      valor.avisoInadimplencia !== undefined ||
      valor.historicoCobrancas !== undefined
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
 * Resposta do checkout quando o cupom zera a parcela (tarefa 1269/S2 —
 * decisão do Alexandre: parcela zero pula o Mercado Pago): SEM `checkoutUrl`
 * (strict rejeita a chave — não há para onde redirecionar) e com a indicação
 * inequívoca de venda paga por cupom. O contrato legado
 * (`vitrineCheckoutRespostaSchema`) permanece intacto: o fluxo com cobrança
 * MP continua respondendo exatamente `checkoutUrl` + `aguardando_pagamento`.
 */
export const vitrineCheckoutCupomPagoRespostaSchema = z
  .object({
    status: z.literal("pago"),
    /** Selo da origem: o PSP jamais foi chamado para este pedido. */
    vendaPagaPorCupom: z.literal(true),
    origemPagamento: z.literal("cupom"),
    mensagem: z.string().min(1).max(300),
  })
  .strict()
export type VitrineCheckoutCupomPagoResposta = z.infer<
  typeof vitrineCheckoutCupomPagoRespostaSchema
>

/**
 * Resposta do estorno administrativo da venda (tarefa 1269/S3/S5 —
 * `POST /vitrine/admin/pedidos/:id/estorno`): créditos da venda marcados
 * como cancelados (trilha preservada — a linha nunca é apagada). Idempotente:
 * segunda chamada responde `cancelados: 0`. Resgate já PAGO não é revertido
 * automaticamente (decisão registrada — devolução é manual).
 */
export const vitrineCupomEstornoRespostaSchema = z
  .object({
    ok: z.literal(true),
    pedidoId: z.number().int().positive(),
    cancelados: z.number().int().nonnegative(),
    motivo: z.string().min(1).max(400),
  })
  .strict()
export type VitrineCupomEstornoResposta = z.infer<
  typeof vitrineCupomEstornoRespostaSchema
>

/**
 * União das respostas possíveis de `POST /vitrine/pedidos/:token/checkout`
 * (disponibilizador discriminável pelo `status`): fluxo MP normal ou parcela
 * zero paga por cupom. Consumidores devem tratar `status === "pago"` sem
 * redirecionar (a venda já está paga e o provisionamento assume).
 */
export type VitrineCheckoutRespostaPossivel =
  | VitrineCheckoutResposta
  | VitrineCheckoutCupomPagoResposta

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

/**
 * ── Tela admin de assinaturas (tarefa 1268/S8 — R7) ──────────────────────
 * Contratos da superfície `/api/vitrine/assinaturas*` (JWT + ProjectScope +
 * Roles('admin')): lista paginada, lançamento manual de pagamento (PIX
 * avulso) e comprovante anexado via módulo de assets.
 *
 * Regras de forma: strict em entrada E saída (nada interno vaza — o
 * `token_acompanhamento` e os ids do PSP jamais aparecem na lista; preço é
 * EXIBIDO do core, nunca regravado aqui). Datas saem em ISO string.
 */

/** Linha da lista admin de assinaturas (pedido com assinatura/lançamentos). */
export const vitrineAssinaturaAdminItemSchema = z
  .object({
    pedidoId: z.number().int().positive(),
    nomeNegocio: z.string(),
    nomeContato: z.string(),
    email: z.string(),
    /** Ciclo escolhido na compra (mensal|anual) — define a recorrência. */
    ciclo: vitrinePedidoCicloSchema,
    /** Status do pedido (provisionamento) — nunca derivado da assinatura. */
    statusPedido: vitrinePedidoStatusSchema,
    /** Nome do plano da vitrine (join `planos` do projeto). */
    planoNome: z.string(),
    /** Slug do plano interno (core) para o preço exibido; null sem vínculo. */
    planoProdutoSlug: z.string().nullable(),
    /** Estado da assinatura (null = checkout criado, 1º ciclo não aprovado). */
    statusAssinatura: vitrineAssinaturaStatusSchema.nullable(),
    /** ISO da próxima cobrança prevista (null enquanto desconhecida). */
    proximaCobranca: z.string().nullable(),
    /** Ciclos aprovados lançados no razão (R2/R3). */
    mesesPagos: z.number().int().nonnegative(),
    /** true quando 'inadimplente' OU 'ativa' com cobrança vencida (R7). */
    atrasada: z.boolean(),
    /**
     * Valor do ciclo em centavos lido do core PARA EXIBIÇÃO (pricing-ssot —
     * join só leitura; null quando o plano não tem vínculo/preço).
     */
    valorCicloCentavos: z.number().int().nonnegative().nullable(),
    /** Devido agora em centavos (0 quando não atrasada; exibição). */
    valorDevidoCentavos: z.number().int().nonnegative(),
  })
  .strict()
export type VitrineAssinaturaAdminItem = z.infer<
  typeof vitrineAssinaturaAdminItemSchema
>

/** Resposta da lista paginada de assinaturas do admin. */
export const vitrineAssinaturaAdminListaSchema = z
  .object({
    itens: z.array(vitrineAssinaturaAdminItemSchema),
    /** Total de assinaturas que passam pelo filtro (antes da paginação). */
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  })
  .strict()
export type VitrineAssinaturaAdminLista = z.infer<
  typeof vitrineAssinaturaAdminListaSchema
>

/**
 * Entrada do lançamento manual (PIX avulso recebido, R7). `instalamento`
 * é OPCIONAL — sem ele o service usa o ciclo em aberto (máximo lançado + 1);
 * quando enviado, precisa casar com ele (trava do razão). `referenciaMes`
 * (YYYY-MM) é a competência; ausente, cai no mês da `dataPagamento`.
 * `assetComprovanteId` vem da rota de upload de comprovante (assets).
 */
export const vitrineLancamentoManualInputSchema = z
  .object({
    pedidoId: z.number().int().positive(),
    instalamento: z.number().int().positive().optional(),
    referenciaMes: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "referenciaMes deve ser YYYY-MM")
      .optional(),
    valorCentavos: z.number().int().positive(),
    /** ISO datetime da data do PIX; ausente = agora. */
    dataPagamento: z.string().datetime().optional(),
    /** Justificativa auditável (coluna `motivo`) — obrigatória no manual. */
    motivo: z.string().trim().min(3).max(255),
    assetComprovanteId: z.number().int().positive().optional(),
  })
  .strict()
export type VitrineLancamentoManualInput = z.infer<
  typeof vitrineLancamentoManualInputSchema
>

/** Resposta do lançamento manual (estado efetivo após a escrita). */
export const vitrineLancamentoManualRespostaSchema = z
  .object({
    pagamentoId: z.number().int().positive(),
    pedidoId: z.number().int().positive(),
    /** Ciclo efetivamente lançado no razão. */
    instalamento: z.number().int().positive(),
    /** Competência gravada (ISO date UTC). */
    referenciaMes: z.string(),
    valorCentavos: z.number().int().positive(),
    /** Estado da assinatura APÓS o lançamento ('cancelada' jamais figura aqui). */
    statusAssinatura: vitrineAssinaturaStatusSchema,
    /**
     * true quando o lançamento partiu de 'inadimplente' e a reativação do
     * console foi ACIONADA (fire-and-forget — o ciclo S6 re-tenta se o
     * console falhar; nenhuma chamada ao PSP é feita no caminho manual).
     */
    reativacaoAcionada: z.boolean(),
    /** Asset anexado, quando informado e válido. */
    assetComprovanteId: z.number().int().positive().nullable(),
    mensagem: z.string().min(1).max(600),
  })
  .strict()
export type VitrineLancamentoManualResposta = z.infer<
  typeof vitrineLancamentoManualRespostaSchema
>

/**
 * Comprovante anexado a um lançamento manual — metadados do asset criado
 * pela rota `POST /api/vitrine/assinaturas/comprovantes` (multipart). A
 * `chave` é o endereço canônico no módulo de storage da plataforma
 * (`asset/<id>/<arquivo>`); o binário nunca trafega por aqui.
 */
export const vitrineComprovanteAssetSchema = z
  .object({
    assetId: z.number().int().positive(),
    tipo: z.enum(["imagem", "video", "audio", "roteiro", "slide_html", "outro"]),
    mime: z.string(),
    nomeOriginal: z.string(),
    byteSize: z.number().int().nonnegative(),
    chave: z.string(),
  })
  .strict()
export type VitrineComprovanteAsset = z.infer<
  typeof vitrineComprovanteAssetSchema
>

/**
 * Leitura do comprovante pelo admin (preview): metadados + conteúdo em
 * base64. A rota exige a trilogia admin; o conteúdo vem do storage da
 * plataforma pela chave gravada no upload.
 */
export const vitrineComprovanteConteudoSchema = z
  .object({
    asset: vitrineComprovanteAssetSchema,
    conteudoBase64: z.string(),
  })
  .strict()
export type VitrineComprovanteConteudo = z.infer<
  typeof vitrineComprovanteConteudoSchema
>
