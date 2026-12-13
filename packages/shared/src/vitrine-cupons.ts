/**
 * Contratos de cupons de desconto da vitrine (tarefa 1269 — "Vitrine IA —
 * Cupons de desconto com redistribuição e resgate", subtarefa 1).
 * Zod-first e `.strict()` em TODOS os objetos: chaves extras são rejeitadas
 * com o mesmo rigor dos contratos de pedido/assinatura (`vitrine-pedidos.ts`).
 *
 * Espelha os limites de `projects/vitrine-ia-loja-de-atendentes-virtuais/schema.ts`:
 * - percentuais inteiros 0–100; duração do desconto mensal 1–12 (padrão 1);
 *   `redistribution_meses` ≥1 SEM teto (decisão do Alexandre — não inventar cap);
 * - `codigo` normalizado maiúsculo (trim+uppercase) — a normalização vive na
 *   função exportada `normalizarCodigoCupom`, usada pelo backend antes de
 *   persistir/consultar; coluna `codigo` é UNIQUE no schema;
 * - `chave_pix` validada quanto a formato básico (e-mail/CPF/CNPJ/telefone
 *   E.164/EVP `br.gov.bcb.pix/...`/UUID) — sem validar titularidade;
 * - identidade NUNCA vem do payload: `dono_usuario_id`/aprovador são sempre
 *   resolvidos do token pelas camadas de serviço (contrato algum expõe campo
 *   de identidade do chamador).
 *
 * Regras de derivacao (C5/C6 — proibido saldo/contador materializado):
 * `usosCount`, `saldoDisponivelCentavos`, `saldoTotalCentavos` e
 * `resgatesPendentesCentavos` aparecem APENAS em respostas e são sempre
 * calculados pelo backend a partir de `cupons_usos`/`cupons_creditos`/
 * `cupons_resgates`.
 *
 * `vitrineCupomPlanoPrecosSchema` é o contrato C4 gravado em
 * `pedidos.plano_precos_meses`: um item por mês 1..N com valor efetivo após
 * desconto — a tarefa de pagamento recorrente consome esta forma; enquanto a
 * recorrência não existe, o desconto vale na compra atual e o plano fica
 * registrado.
 *
 * `vitrineCupomSnapshotRegrasSchema` é o conteúdo de
 * `cupons_usos.snapshot_regras`: regras vigentes CONGELADAS no momento do uso
 * (edição posterior do cupom jamais reescreve uso antigo).
 */
import { z } from "zod"

// ============================================================================
// Constantes e helpers de formato
// ============================================================================

/** Limites do código de cupom — espelha `cupons.codigo` varchar(64). */
export const VITRINE_CUPOM_CODIGO_MIN = 4
export const VITRINE_CUPOM_CODIGO_MAX = 64

/** Limites de duração do desconto mensal — espelha `cupons.duracao_meses`. */
export const VITRINE_CUPOM_DURACAO_MESES_MIN = 1
export const VITRINE_CUPOM_DURACAO_MESES_MAX = 12

/** Limite de comprimento da chave PIX — espelha `cupons.chave_pix` varchar(200). */
export const VITRINE_CUPOM_CHAVE_PIX_MAX = 200

/**
 * Normalização canônica do código (trim + uppercase). Backend usa antes de
 * consultar/gravar `cupons.codigo` (a coluna é sempre armazenada normalizada).
 */
export function normalizarCodigoCupom(codigo: string): string {
  return codigo.trim().toUpperCase()
}

/**
 * Validação de FORMATO básico de chave PIX (decisão: sem consulta a PSP):
 * e-mail, CPF (11 dígitos), CNPJ (14 dígitos), telefone E.164, EVP
 * `br.gov.bcb.pix[/suporte]` ou UUID aleatória.
 */
export function isValidChavePix(valor: string): boolean {
  const chave = valor.trim()
  if (chave.length === 0 || chave.length > VITRINE_CUPOM_CHAVE_PIX_MAX) {
    return false
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(chave)) return true // e-mail
  if (/^\d{11}$/.test(chave)) return true // CPF (somente dígitos)
  if (/^\d{14}$/.test(chave)) return true // CNPJ (somente dígitos)
  if (/^\+[1-9]\d{7,14}$/.test(chave)) return true // telefone E.164
  if (/^br\.gov\.bcb\.pix(\/[^\s]{1,77})?$/.test(chave)) return true // EVP
  if (
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
      chave,
    )
  ) {
    return true // UUID
  }
  return false
}

/** Percentual inteiro 0–100 — padrão da vitrine para descontos/redistribuição. */
export const vitrineCupomPercentualSchema = z
  .number()
  .int("Percentual deve ser inteiro")
  .min(0, "Percentual deve ser ≥ 0")
  .max(100, "Percentual deve ser ≤ 100")
export type VitrineCupomPercentual = z.infer<typeof vitrineCupomPercentualSchema>

/** Forma da redistribuição da implantação — espelha enum `redistribution_setup_tipo`. */
export const vitrineCupomSetupTipoSchema = z.enum(["percentual", "fixo"])
export type VitrineCupomSetupTipo = z.infer<typeof vitrineCupomSetupTipoSchema>

/** Status do cupom — espelha enum `cupons.status`. */
export const vitrineCupomStatusSchema = z.enum(["ativo", "inativo"])
export type VitrineCupomStatus = z.infer<typeof vitrineCupomStatusSchema>

/**
 * Motivo enumerado da validação pública de código (C3). `auto_cupom` = o
 * cupom pertence ao próprio comprador (anti-abuso: dono distinto do
 * comprador); `esgotado` = validade vencida OU max_usos atingido;
 * `inativo` = cupom desativado pelo admin.
 */
export const vitrineCupomMotivoValidacaoSchema = z.enum([
  "valido",
  "invalido",
  "inativo",
  "expirado",
  "esgotado",
  "auto_cupom",
])
export type VitrineCupomMotivoValidacao = z.infer<
  typeof vitrineCupomMotivoValidacaoSchema
>

/** Código normalizado e validado (trim+uppercase, [A-Z0-9_-], 4–64). */
export const vitrineCupomCodigoSchema = z
  .string()
  .min(1, "Informe o código do cupom")
  .transform(normalizarCodigoCupom)
  .pipe(
    z
      .string()
      .regex(
        /^[A-Z0-9][A-Z0-9_-]*$/,
        "Código deve começar com letra ou número e conter apenas letras maiúsculas, números, hífen ou underline",
      )
      .min(
        VITRINE_CUPOM_CODIGO_MIN,
        `Código deve ter pelo menos ${VITRINE_CUPOM_CODIGO_MIN} caracteres`,
      )
      .max(
        VITRINE_CUPOM_CODIGO_MAX,
        `Código deve ter no máximo ${VITRINE_CUPOM_CODIGO_MAX} caracteres`,
      ),
  )
export type VitrineCupomCodigo = z.infer<typeof vitrineCupomCodigoSchema>

/** Chave PIX com validação de formato básico. */
export const vitrineCupomChavePixSchema = z
  .string()
  .trim()
  .max(VITRINE_CUPOM_CHAVE_PIX_MAX, "Chave PIX deve ter no máximo 200 caracteres")
  .refine(isValidChavePix, "Chave PIX inválida: use e-mail, CPF, CNPJ, telefone, EVP ou chave aleatória")
export type VitrineCupomChavePix = z.infer<typeof vitrineCupomChavePixSchema>

// ============================================================================
// Admin — criação e edição de cupons (C2/C7)
// ============================================================================

/**
 * Criação/registro de cupom pelo admin. Campos de derivacao (usos, saldos)
 * NÃO existem aqui — strict rejeita. `donoUsuarioId` é o único campo de
 * identidade persistente e é decisão administrativa (core.usuarios.id);
 * rotas do DONO jamais aceitam este campo (ver edicao).
 */
export const vitrineCupomCriacaoSchema = z
  .object({
    codigo: vitrineCupomCodigoSchema,
    donoUsuarioId: z
      .number()
      .int("donoUsuarioId deve ser inteiro")
      .positive("donoUsuarioId deve ser positivo"),
    descontoSetupPct: vitrineCupomPercentualSchema,
    descontoMensalidadePct: vitrineCupomPercentualSchema,
    duracaoMeses: z
      .number()
      .int()
      .min(
        VITRINE_CUPOM_DURACAO_MESES_MIN,
        `Duração deve ser entre ${VITRINE_CUPOM_DURACAO_MESES_MIN} e ${VITRINE_CUPOM_DURACAO_MESES_MAX} meses`,
      )
      .max(
        VITRINE_CUPOM_DURACAO_MESES_MAX,
        `Duração deve ser entre ${VITRINE_CUPOM_DURACAO_MESES_MIN} e ${VITRINE_CUPOM_DURACAO_MESES_MAX} meses`,
      )
      .default(VITRINE_CUPOM_DURACAO_MESES_MIN),
    redistributionSetupTipo: vitrineCupomSetupTipoSchema,
    /** % (0–100) quando tipo='percentual'; CENTAVOS (≥0) quando tipo='fixo'. */
    redistributionSetupValor: z
      .number()
      .int("redistributionSetupValor deve ser inteiro")
      .nonnegative("redistributionSetupValor deve ser ≥ 0"),
    redistributionMensalidadePct: vitrineCupomPercentualSchema,
    /** Meses de redistribuição da mensalidade — ≥1, SEM teto (decisão). */
    redistributionMeses: z
      .number()
      .int()
      .min(1, "redistributionMeses deve ser ≥ 1")
      .default(1),
    chavePix: vitrineCupomChavePixSchema.nullable().optional(),
    /** ISO datetime (offset permitido); null/ausente = cupom sem validade. */
    validade: z
      .string()
      .datetime({ offset: true })
      .nullable()
      .optional(),
    /** null/ausente = sem limite de usos; vale o que acabar primeiro. */
    maxUsos: z
      .number()
      .int()
      .min(1, "maxUsos deve ser ≥ 1")
      .nullable()
      .optional(),
    status: vitrineCupomStatusSchema.default("ativo"),
  })
  .strict()
  .superRefine((dados, ctx) => {
    if (
      dados.redistributionSetupTipo === "percentual" &&
      dados.redistributionSetupValor > 100
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["redistributionSetupValor"],
        message: "redistributionSetupValor deve ser 0–100 quando o tipo é percentual",
      })
    }
  })
export type VitrineCupomCriacao = z.infer<typeof vitrineCupomCriacaoSchema>

/**
 * Edição de cupom pelo admin (PATCH semântico): `id` obrigatório, demais
 * campos opcionais — enviados substituem; `chavePix`/`validade`/`maxUsos`
 * aceitam `null` explícito para remover. Regras:
 * - `codigo` é re-normalizado e re-validado (trocar código exige UNIQUE —
 *   verificação de colisão é do serviço);
 * - ao alterar a redistribuição da implantação, `redistributionSetupTipo` e
 *   `redistributionSetupValor` andam JUNTOS (par obrigatório — evita estado
 *   inconsistente entre coluna de forma e coluna de valor);
 * - ledger/usos são imutáveis: nenhum campo de valor de lançamento existe aqui.
 */
export const vitrineCupomEdicaoSchema = z
  .object({
    id: z.number().int().positive(),
    codigo: vitrineCupomCodigoSchema.optional(),
    descontoSetupPct: vitrineCupomPercentualSchema.optional(),
    descontoMensalidadePct: vitrineCupomPercentualSchema.optional(),
    duracaoMeses: z
      .number()
      .int()
      .min(
        VITRINE_CUPOM_DURACAO_MESES_MIN,
        `Duração deve ser entre ${VITRINE_CUPOM_DURACAO_MESES_MIN} e ${VITRINE_CUPOM_DURACAO_MESES_MAX} meses`,
      )
      .max(
        VITRINE_CUPOM_DURACAO_MESES_MAX,
        `Duração deve ser entre ${VITRINE_CUPOM_DURACAO_MESES_MIN} e ${VITRINE_CUPOM_DURACAO_MESES_MAX} meses`,
      )
      .optional(),
    redistributionSetupTipo: vitrineCupomSetupTipoSchema.optional(),
    redistributionSetupValor: z
      .number()
      .int()
      .nonnegative("redistributionSetupValor deve ser ≥ 0")
      .optional(),
    redistributionMensalidadePct: vitrineCupomPercentualSchema.optional(),
    redistributionMeses: z
      .number()
      .int()
      .min(1, "redistributionMeses deve ser ≥ 1")
      .optional(),
    chavePix: vitrineCupomChavePixSchema.nullable().optional(),
    validade: z
      .string()
      .datetime({ offset: true })
      .nullable()
      .optional(),
    maxUsos: z
      .number()
      .int()
      .min(1, "maxUsos deve ser ≥ 1")
      .nullable()
      .optional(),
    status: vitrineCupomStatusSchema.optional(),
  })
  .strict()
  .superRefine((dados, ctx) => {
    const temTipo = dados.redistributionSetupTipo !== undefined
    const temValor = dados.redistributionSetupValor !== undefined
    if (temTipo !== temValor) {
      ctx.addIssue({
        code: "custom",
        path: ["redistributionSetupTipo"],
        message:
          "redistributionSetupTipo e redistributionSetupValor devem ser enviados juntos na edição",
      })
    }
    if (temTipo && temValor && dados.redistributionSetupTipo === "percentual" &&
      (dados.redistributionSetupValor ?? 0) > 100) {
      ctx.addIssue({
        code: "custom",
        path: ["redistributionSetupValor"],
        message: "redistributionSetupValor deve ser 0–100 quando o tipo é percentual",
      })
    }
  })
export type VitrineCupomEdicao = z.infer<typeof vitrineCupomEdicaoSchema>

// ============================================================================
// C4 — plano de preços por mês (persistido em pedidos.plano_precos_meses)
// ============================================================================

/** Um mês do plano de preços efetivos após descontos do cupom. */
export const vitrineCupomPlanoPrecosMesSchema = z
  .object({
    /** Número do ciclo na vigência (1 = primeiro mês cobrado). */
    mes: z.number().int().positive(),
    /** Valor cheio do ciclo antes do desconto (centavos; referência). */
    valorOriginalCentavos: z.number().int().nonnegative(),
    /** % aplicado neste mês (0 quando fora da vigência do desconto). */
    descontoPct: vitrineCupomPercentualSchema,
    /** Valor efetivo a pagar neste mês (centavos; 0 ⇒ parcela pula o PSP). */
    valorCentavos: z.number().int().nonnegative(),
  })
  .strict()
export type VitrineCupomPlanoPrecosMes = z.infer<
  typeof vitrineCupomPlanoPrecosMesSchema
>

/**
 * Plano completo mês 1..N (C4). Refine estrutural: numeração contínua a
 * partir de 1 sem duplicidades, e valor efetivo nunca acima do original
 * (desconto não gera acréscimo). Arredondamento específico (ex.: centavos
 * de 33%) é responsabilidade do backend ao compor o plano.
 */
export const vitrineCupomPlanoPrecosSchema = z
  .array(vitrineCupomPlanoPrecosMesSchema)
  .min(1, "plano_precos_meses deve ter ao menos um mês")
  .superRefine((meses, ctx) => {
    meses.forEach((m, i) => {
      if (m.mes !== i + 1) {
        ctx.addIssue({
          code: "custom",
          path: [i, "mes"],
          message: `plano_precos_meses deve ser contínuo a partir de 1 (esperado ${i + 1}, recebido ${m.mes})`,
        })
      }
      if (m.valorCentavos > m.valorOriginalCentavos) {
        ctx.addIssue({
          code: "custom",
          path: [i, "valorCentavos"],
          message: "valorCentavos não pode exceder valorOriginalCentavos",
        })
      }
    })
  })
export type VitrineCupomPlanoPrecos = z.infer<typeof vitrineCupomPlanoPrecosSchema>

// ============================================================================
// Snapshot de regras no uso (cupons_usos.snapshot_regras)
// ============================================================================

/**
 * Regras do cupom CONGELADAS no momento do uso. Persistido pelo checkout;
 * leitura de auditoria para admin/dono (edição posterior do cupom não
 * altera uso antigo).
 */
export const vitrineCupomSnapshotRegrasSchema = z
  .object({
    codigo: vitrineCupomCodigoSchema,
    descontoSetupPct: vitrineCupomPercentualSchema,
    descontoMensalidadePct: vitrineCupomPercentualSchema,
    duracaoMeses: z.number().int().min(1),
    redistributionSetupTipo: vitrineCupomSetupTipoSchema,
    redistributionSetupValor: z.number().int().nonnegative(),
    redistributionMensalidadePct: vitrineCupomPercentualSchema,
    redistributionMeses: z.number().int().min(1),
    validade: z.string().nullable(),
    maxUsos: z.number().int().nullable(),
    /** ISO do momento da captura (uso). */
    capturadoEm: z.string(),
  })
  .strict()
export type VitrineCupomSnapshotRegras = z.infer<
  typeof vitrineCupomSnapshotRegrasSchema
>

// ============================================================================
// C3 — validação pública do código no formulário do pedido
// ============================================================================

/**
 * Entrada da validação pública: o código digitado (+ contexto opcional do
 * formulário — tarefa 1269/S2). `email` habilita o preview anti-abuso
 * (auto_cupom pelo canal de e-mail); `plano`+`ciclo` habilitam o total
 * resultante do preview. Os três são opcionais por design: sem eles a
 * resposta permanece o contrato original de `codigo` — a barreira
 * definitiva de identidade continua na criação do pedido e no checkout.
 */
export const vitrineCupomValidacaoInputSchema = z
  .object({
    codigo: z.string().min(1, "Informe o código do cupom").max(80),
    email: z
      .string()
      .trim()
      .email("E-mail inválido")
      .max(160, "E-mail deve ter no máximo 160 caracteres")
      .optional(),
    plano: z
      .string()
      .trim()
      .min(1, "Selecione um plano")
      .max(120, "Nome do plano deve ter no máximo 120 caracteres")
      .optional(),
    ciclo: z.enum(["mensal", "anual"]).optional(),
  })
  .strict()
export type VitrineCupomValidacaoInput = z.infer<
  typeof vitrineCupomValidacaoInputSchema
>

/**
 * Resposta da validação pública do código. `motivo` é enumerado (nunca
 * texto livre) e a mensagem é para exibição direta no formulário. Quando
 * `valido=false` os campos de desconto vêm `null` — o formulário NÃO bloqueia
 * a compra sem cupom. Nenhum dado do dono (nome, usuário, saldo) atravessa
 * este contrato público.
 */
export const vitrineCupomValidacaoRespostaSchema = z
  .object({
    valido: z.boolean(),
    motivo: vitrineCupomMotivoValidacaoSchema,
    mensagem: z.string().min(1).max(300),
    /** Preview aplicado quando valido=true (null caso contrário). */
    descontoSetupPct: vitrineCupomPercentualSchema.nullable(),
    descontoMensalidadePct: vitrineCupomPercentualSchema.nullable(),
    duracaoMeses: z.number().int().min(1).nullable(),
    /**
     * Preview monetário (tarefa 1269/S2): presente SOMENTE quando a entrada
     * traz `plano`+`ciclo` e o preço-base resolve em core.planos_produto
     * (pricing-ssot — nunca na tabela do projeto). `totalComDescontoCentavos`
     * é a parcela cobrada AGORA (setup efetivo + mensalidades vigentes do
     * ciclo); 0 ⇒ o checkout pula o PSP. `planoPrecos` é o plano mês a mês
     * (C4) que a tarefa de recorrência consome. Sem contexto/preço, campos
     * ficam ausentes (contrato original intacto).
     */
    precoSetupCentavos: z.number().int().nonnegative().nullable().optional(),
    precoMensalCentavos: z.number().int().nonnegative().nullable().optional(),
    totalOriginalCentavos: z.number().int().nonnegative().nullable().optional(),
    totalComDescontoCentavos: z.number().int().nonnegative().nullable().optional(),
    descontoTotalCentavos: z.number().int().nonnegative().nullable().optional(),
    planoPrecos: vitrineCupomPlanoPrecosSchema.nullable().optional(),
  })
  .strict()
export type VitrineCupomValidacaoResposta = z.infer<
  typeof vitrineCupomValidacaoRespostaSchema
>

// ============================================================================
// C6/C7 — resgates (solicitação do dono + fila e ações do admin)
// ============================================================================

/**
 * Solicitação de resgate pelo dono (área autenticada). A identidade do dono
 * e a titularidade do cupom são do TOKEN — o payload traz apenas cupom e
 * valor; a trava "valor ≤ saldo disponível" é do serviço (o contrato só
 * garante forma positiva).
 */
export const vitrineCupomResgateSolicitacaoSchema = z
  .object({
    cupomId: z.number().int().positive(),
    valorCentavos: z
      .number()
      .int("valorCentavos deve ser inteiro")
      .positive("Valor do resgate deve ser positivo"),
  })
  .strict()
export type VitrineCupomResgateSolicitacao = z.infer<
  typeof vitrineCupomResgateSolicitacaoSchema
>

/** Status do resgate — espelha enum `cupons_resgates.status`. */
export const vitrineCupomResgateStatusSchema = z.enum([
  "pendente",
  "aprovado",
  "pago",
  "recusado",
])
export type VitrineCupomResgateStatus = z.infer<
  typeof vitrineCupomResgateStatusSchema
>

/** Aprovação do resgate pelo admin (PIX ainda será feito manualmente). */
export const vitrineCupomResgateAprovacaoSchema = z
  .object({
    resgateId: z.number().int().positive(),
  })
  .strict()
export type VitrineCupomResgateAprovacao = z.infer<
  typeof vitrineCupomResgateAprovacaoSchema
>

/** Recusa do resgate pelo admin — motivo OBRIGATÓRIO (visível ao dono). */
export const vitrineCupomResgateRecusaSchema = z
  .object({
    resgateId: z.number().int().positive(),
    motivo: z
      .string()
      .trim()
      .min(3, "Motivo da recusa é obrigatório")
      .max(255, "Motivo da recusa deve ter no máximo 255 caracteres"),
  })
  .strict()
export type VitrineCupomResgateRecusa = z.infer<
  typeof vitrineCupomResgateRecusaSchema
>

/**
 * Marcar resgate como PAGO pelo admin — anexa o comprovante do PIX manual
 * (asset criado pela rota de upload do módulo de assets; `assetComprovanteId`
 * OBRIGATÓRIO).
 */
export const vitrineCupomResgatePagamentoSchema = z
  .object({
    resgateId: z.number().int().positive(),
    assetComprovanteId: z
      .number()
      .int()
      .positive("assetComprovanteId é obrigatório para marcar como pago"),
  })
  .strict()
export type VitrineCupomResgatePagamento = z.infer<
  typeof vitrineCupomResgatePagamentoSchema
>

/**
 * Linha do histórico do dono e da fila do admin. `aprovadoPor` (sub do
 * token do admin) só aparece na fila administrativa; na visão do dono o
 * serviço projeta sem a coluna. `comprovanteAssetId` presente quando pago.
 */
export const vitrineCupomResgateItemSchema = z
  .object({
    resgateId: z.number().int().positive(),
    cupomId: z.number().int().positive(),
    codigoCupom: vitrineCupomCodigoSchema,
    valorCentavos: z.number().int().positive(),
    status: vitrineCupomResgateStatusSchema,
    solicitadoEm: z.string(),
    atualizadoEm: z.string(),
    aprovadoPor: z.number().int().nullable(),
    comprovanteAssetId: z.number().int().nullable(),
    motivoRecusa: z.string().nullable(),
  })
  .strict()
export type VitrineCupomResgateItem = z.infer<
  typeof vitrineCupomResgateItemSchema
>

/** Fila paginada de resgates do admin. */
export const vitrineCupomResgateFilaSchema = z
  .object({
    itens: z.array(vitrineCupomResgateItemSchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  })
  .strict()
export type VitrineCupomResgateFila = z.infer<typeof vitrineCupomResgateFilaSchema>

// ============================================================================
// C6 — área do dono: meus cupons, saldo derivado e extrato do ledger
// ============================================================================

/** Tipo de lançamento do ledger — espelha enum `cupons_creditos.tipo`. */
export const vitrineCupomCreditoTipoSchema = z.enum(["setup", "mensalidade"])
export type VitrineCupomCreditoTipo = z.infer<
  typeof vitrineCupomCreditoTipoSchema
>

/** Origem do lançamento — espelha enum `cupons_creditos.origem`. */
export const vitrineCupomCreditoOrigemSchema = z.enum(["venda", "renovacao"])
export type VitrineCupomCreditoOrigem = z.infer<
  typeof vitrineCupomCreditoOrigemSchema
>

/** Estado do lançamento — espelha enum `cupons_creditos.status`. */
export const vitrineCupomCreditoStatusSchema = z.enum(["ativo", "cancelado"])
export type VitrineCupomCreditoStatus = z.infer<
  typeof vitrineCupomCreditoStatusSchema
>

/** Linha do extrato (ledger) — venda geradora, tipo, mês, valor, liberação. */
export const vitrineCupomExtratoItemSchema = z
  .object({
    creditoId: z.number().int().positive(),
    cupomId: z.number().int().positive(),
    codigoCupom: vitrineCupomCodigoSchema,
    pedidoId: z.number().int().positive(),
    tipo: vitrineCupomCreditoTipoSchema,
    /** Ciclo de referência (1 = 1ª mensalidade); null em lançamento setup. */
    mesReferencia: z.number().int().nullable(),
    valorCentavos: z.number().int(),
    origem: vitrineCupomCreditoOrigemSchema,
    status: vitrineCupomCreditoStatusSchema,
    /** ISO datetime do lançamento (data da venda/renovação que gerou). */
    criadoEm: z.string(),
    /** ISO datetime da liberação (venda + vesting). */
    liberadoEm: z.string(),
    motivoCancelamento: z.string().nullable(),
  })
  .strict()
export type VitrineCupomExtratoItem = z.infer<typeof vitrineCupomExtratoItemSchema>

/** Extrato paginado do ledger de créditos de um cupom do dono. */
export const vitrineCupomExtratoSchema = z
  .object({
    itens: z.array(vitrineCupomExtratoItemSchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  })
  .strict()
export type VitrineCupomExtrato = z.infer<typeof vitrineCupomExtratoSchema>

/**
 * Saldo DERIVADO do cupom (nunca coluna): total = créditos ativos;
 * disponivel = ativos com `liberado_em` já vencido; `aVencer` = o resto;
 * pendentes = resgates `pendente`/`aprovado` somando consumo futuro.
 */
export const vitrineCupomSaldoSchema = z
  .object({
    cupomId: z.number().int().positive(),
    codigoCupom: vitrineCupomCodigoSchema,
    saldoTotalCentavos: z.number().int().nonnegative(),
    saldoDisponivelCentavos: z.number().int().nonnegative(),
    saldoAVencerCentavos: z.number().int().nonnegative(),
    resgatesPendentesCentavos: z.number().int().nonnegative(),
    /** ISO da próxima liberação prevista (null quando nada a vencer). */
    proximaLiberacaoEm: z.string().nullable(),
    chavePix: z.string().nullable(),
  })
  .strict()
export type VitrineCupomSaldo = z.infer<typeof vitrineCupomSaldoSchema>

/**
 * Item da lista "meus cupons" (área do dono): regras + contadores DERIVADOS
 * (usosCount vem de cupons_usos; saldos de cupons_creditos/cupons_resgates).
 */
export const vitrineCupomMeuItemSchema = z
  .object({
    cupomId: z.number().int().positive(),
    codigo: vitrineCupomCodigoSchema,
    status: vitrineCupomStatusSchema,
    descontoSetupPct: vitrineCupomPercentualSchema,
    descontoMensalidadePct: vitrineCupomPercentualSchema,
    duracaoMeses: z.number().int().min(1),
    redistributionSetupTipo: vitrineCupomSetupTipoSchema,
    redistributionSetupValor: z.number().int().nonnegative(),
    redistributionMensalidadePct: vitrineCupomPercentualSchema,
    redistributionMeses: z.number().int().min(1),
    chavePix: z.string().nullable(),
    validade: z.string().nullable(),
    maxUsos: z.number().int().nullable(),
    /** Derivado de cupons_usos (contador materializado é proibido). */
    usosCount: z.number().int().nonnegative(),
    saldoDisponivelCentavos: z.number().int().nonnegative(),
    saldoTotalCentavos: z.number().int().nonnegative(),
    criadoEm: z.string(),
  })
  .strict()
export type VitrineCupomMeuItem = z.infer<typeof vitrineCupomMeuItemSchema>

/** Lista "meus cupons" do dono. */
export const vitrineCupomMinhaListaSchema = z
  .object({
    itens: z.array(vitrineCupomMeuItemSchema),
    total: z.number().int().nonnegative(),
  })
  .strict()
export type VitrineCupomMinhaLista = z.infer<typeof vitrineCupomMinhaListaSchema>

/**
 * Corpo da atualização da chave PIX pelo DONO
 * (`PUT /vitrine/cliente/cupons/:id/chave-pix`, subtarefa 4): só a chave,
 * validada quanto a formato básico; `null` remove a cadastrada. Nenhum campo
 * de identidade existe no corpo — dono e cupom são do TOKEN, e cupom alheio
 * responde 404 no serviço (sem vazar existência).
 */
export const vitrineCupomChavePixAtualizacaoSchema = z
  .object({
    chavePix: vitrineCupomChavePixSchema.nullable(),
  })
  .strict()
export type VitrineCupomChavePixAtualizacao = z.infer<
  typeof vitrineCupomChavePixAtualizacaoSchema
>

/**
 * Histórico de resgates do dono (`GET /vitrine/cliente/cupons/resgates`,
 * subtarefa 4). Mesma linha da fila administrativa, mas o serviço projeta
 * `aprovadoPor` como `null` na visão do dono (identidade do admin não é
 * exposta) e `comprovanteAssetId` apenas quando `status='pago'` (download
 * pelo módulo de assets do projeto — `GET /:slug/assets/:id`).
 */
export const vitrineCupomResgateHistoricoSchema = z
  .object({
    itens: z.array(vitrineCupomResgateItemSchema),
    total: z.number().int().nonnegative(),
  })
  .strict()
export type VitrineCupomResgateHistorico = z.infer<
  typeof vitrineCupomResgateHistoricoSchema
>

// ============================================================================
// C7 — visão de usos por cupom (admin)
// ============================================================================

/**
 * Status do pedido na visão de usos (1269/S5 — C7). Espelha o enum
 * `pedidos.status` do schema do projeto; `optional()` porque é coluna de
 * JOIN (o uso em si nunca depende dela) — consumidores antigos do contrato
 * permanecem byte-compatíveis.
 */
export const vitrineCupomUsoStatusPedidoSchema = z.enum([
  "criado",
  "aguardando_pagamento",
  "pago",
  "provisionando",
  "entregue",
  "falha",
])
export type VitrineCupomUsoStatusPedido = z.infer<
  typeof vitrineCupomUsoStatusPedidoSchema
>

/** Linha da visão de usos de um cupom (admin). */
export const vitrineCupomUsoItemSchema = z
  .object({
    usoId: z.number().int().positive(),
    cupomId: z.number().int().positive(),
    pedidoId: z.number().int().positive(),
    valorDescontadoCentavos: z.number().int().nonnegative(),
    snapshotRegras: vitrineCupomSnapshotRegrasSchema,
    criadoEm: z.string(),
    /** `cupons_usos ⋈ pedidos` (1269/S5): status atual do pedido consumidor. */
    statusPedido: vitrineCupomUsoStatusPedidoSchema.optional(),
  })
  .strict()
export type VitrineCupomUsoItem = z.infer<typeof vitrineCupomUsoItemSchema>

/** Lista paginada de usos de um cupom (admin). */
export const vitrineCupomUsoListaSchema = z
  .object({
    itens: z.array(vitrineCupomUsoItemSchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  })
  .strict()
export type VitrineCupomUsoLista = z.infer<typeof vitrineCupomUsoListaSchema>
