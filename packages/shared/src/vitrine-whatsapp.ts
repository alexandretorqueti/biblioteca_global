/**
 * Contratos públicos do canal WhatsApp da vitrine (macro #10, posição 8/11 —
 * subtarefa 1). Zod-first: são a forma EXATA de
 *   POST /api/vitrine/pedidos/:token/whatsapp/qr      (gerar/regerar QR)
 *   GET  /api/vitrine/pedidos/:token/whatsapp         (poll não-bloqueante)
 *   PUT  /api/vitrine/pedidos/:token/whatsapp/alcance (alcance + propagação)
 *
 * Regras (REQ-F-018, REQ-F-019, REQ-I-004, REQ-D-009, ESPEC-CRUD
 * §configuracoes_whatsapp):
 * - `statusPareamentoSchema` espelha o enum `status_pareamento` de
 *   `schema.ts` (pendente → qr_gerado → pareado|expirado) e
 *   `alcanceSchema` espelha `alcance` (todos|whitelist); a máquina de
 *   estados transiciona SÓ no backend (campos de fluxo barrados no CRUD —
 *   barreira `CAMPOS_DE_FLUXO_POR_TABELA` preservada);
 * - token de acompanhamento: mesmo formato hex-64 de `vitrine-pedidos`
 *   (reuso da regex canônica — nada de segundo formato de token);
 * - `numerosPermitidos`: somente E.164 (`+` seguido de dígitos, sem
 *   espaços); whitelist exige lista não vazia, `todos` não usa a lista
 *   (presente com números → 400 claro, `validarAlcanceWhatsapp`);
 * - respostas strict: nenhum id interno, accountId do gateway ou campo de
 *   outra tabela atravessa; a string do QR vive APENAS na resposta e no
 *   cache efêmero do serviço (a tabela-fonte não tem coluna para ela e não
 *   ganha uma);
 * - o contrato de transporte do BFF (login/start|wait|status|provision) já
 *   existe em `canais-whatsapp.ts` e NÃO é duplicado aqui — este arquivo
 *   cobre apenas a superfície pública da vitrine.
 */
import { z } from "zod"
import { VITRINE_TOKEN_ACOMPANHAMENTO_REGEX } from "./vitrine-pedidos"

/** Enum `status_pareamento` de `configuracoes_whatsapp` (schema.ts). */
export const vitrineWhatsappStatusPareamentoSchema = z.enum([
  "pendente",
  "qr_gerado",
  "pareado",
  "expirado",
])
export type VitrineWhatsappStatusPareamento = z.infer<
  typeof vitrineWhatsappStatusPareamentoSchema
>

/** Enum `alcance` de `configuracoes_whatsapp` (schema.ts). */
export const vitrineWhatsappAlcanceSchema = z.enum(["todos", "whitelist"])
export type VitrineWhatsappAlcance = z.infer<typeof vitrineWhatsappAlcanceSchema>

/**
 * Telefone E.164 canônico: `+`, primeiro dígito não-zero, 7..14 dígitos no
 * total após o sinal. Mesma forma gravada em `numeros_permitidos`
 * (schema.ts) e propagada ao TOOLS.md do agente.
 */
export const VITRINE_E164_REGEX = /^\+[1-9]\d{6,14}$/

/** Máximo de números na whitelist (limite operacional do bloco propagado). */
export const VITRINE_WHATSAPP_WHITELIST_MAX = 100

/** Lista E.164 da whitelist (opcional no request; regra por alcance no refine). */
const numerosPermitidosSchema = z
  .array(z.string().regex(VITRINE_E164_REGEX, "Número inválido: use E.164 (ex.: +5511999998888)"))
  .max(VITRINE_WHATSAPP_WHITELIST_MAX, `Whitelist aceita no máximo ${VITRINE_WHATSAPP_WHITELIST_MAX} números`)

/**
 * Corpo de PUT .../whatsapp/alcance (strict — chaves extras/de fluxo são
 * rejeitadas com 400). `whitelist` exige lista não vazia; `todos` não pode
 * trazer números (estado ambíguo não persiste).
 */
export const vitrineWhatsappAlcanceRequestSchema = z
  .object({
    alcance: vitrineWhatsappAlcanceSchema,
    numerosPermitidos: numerosPermitidosSchema.optional(),
  })
  .strict()
  .superRefine((valor, ctx) => {
    for (const problema of validarAlcanceWhatsapp(valor.alcance, valor.numerosPermitidos)) {
      ctx.addIssue({ code: "custom", message: problema })
    }
  })
export type VitrineWhatsappAlcanceRequest = z.infer<
  typeof vitrineWhatsappAlcanceRequestSchema
>

/** Resposta de PUT .../whatsapp/alcance — o estado efetivamente gravado. */
export const vitrineWhatsappAlcanceRespostaSchema = z
  .object({
    alcance: vitrineWhatsappAlcanceSchema,
    numerosPermitidos: z.array(z.string()).nullable(),
  })
  .strict()
export type VitrineWhatsappAlcanceResposta = z.infer<
  typeof vitrineWhatsappAlcanceRespostaSchema
>

/** Resposta de POST .../whatsapp/qr — QR em data URL + expiração ISO. */
export const vitrineWhatsappQrRespostaSchema = z
  .object({
    qr: z.string().startsWith("data:", "QR deve vir como data URL"),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict()
export type VitrineWhatsappQrResposta = z.infer<typeof vitrineWhatsappQrRespostaSchema>

/**
 * Resposta de GET .../whatsapp (poll). `qr`/`expiresAt` vêm do cache
 * efêmero enquanto o QR é válido — ausentes após restart do processo ou
 * pareamento; `alcance`/`numerosPermitidos` acompanham para a tela de
 * acompanhamento refletir o estado em uma única chamada.
 */
export const vitrineWhatsappPollRespostaSchema = z
  .object({
    statusPareamento: vitrineWhatsappStatusPareamentoSchema,
    qr: z.string().startsWith("data:", "QR deve vir como data URL").nullable(),
    expiresAt: z.string().datetime({ offset: true }).nullable(),
    alcance: vitrineWhatsappAlcanceSchema,
    numerosPermitidos: z.array(z.string()).nullable(),
  })
  .strict()
export type VitrineWhatsappPollResposta = z.infer<
  typeof vitrineWhatsappPollRespostaSchema
>

/** Token de acompanhamento no formato canônico da vitrine (hex-64). */
export function isVitrineTokenAcompanhamento(token: unknown): token is string {
  return typeof token === "string" && VITRINE_TOKEN_ACOMPANHAMENTO_REGEX.test(token)
}

/** Número é E.164 válido no formato da whitelist. */
export function isE164(valor: unknown): valor is string {
  return typeof valor === "string" && VITRINE_E164_REGEX.test(valor)
}

/**
 * Regra de consistência do alcance (REQ-D-009) — fonte única para o
 * endpoint público (via schema acima) e para o CRUD do painel (via
 * `VitrineIaEscopo.validarEscrita`/`validarAtualizacao`). Devolve a lista
 * de problemas (vazia = válido); nunca lança.
 *
 * Aceita a lista já parseada OU string JSON (coluna `numeros_permitidos`
 * pode chegar dos dois modos conforme o driver).
 */
export function validarAlcanceWhatsapp(
  alcance: unknown,
  numeros: unknown,
): string[] {
  const problemas: string[] = []
  if (alcance !== "todos" && alcance !== "whitelist") {
    problemas.push("alcance deve ser 'todos' ou 'whitelist'")
    return problemas
  }
  const lista = normalizarListaNumeros(numeros)
  if (alcance === "whitelist") {
    if (!lista) {
      problemas.push(
        "whitelist exige numerosPermitidos: lista não vazia de números E.164 (ex.: +5511999998888)",
      )
    } else if (lista.length === 0) {
      problemas.push(
        "whitelist exige ao menos um número em numerosPermitidos",
      )
    } else if (lista.length > VITRINE_WHATSAPP_WHITELIST_MAX) {
      problemas.push(
        `whitelist aceita no máximo ${VITRINE_WHATSAPP_WHITELIST_MAX} números`,
      )
    } else {
      const invalidos = lista.filter((n) => !isE164(n))
      if (invalidos.length > 0) {
        problemas.push(
          `números fora do formato E.164: ${invalidos.join(", ")} (use +DDD número, ex.: +5511999998888)`,
        )
      }
    }
  } else if (lista && lista.length > 0) {
    problemas.push(
      "alcance 'todos' não usa numerosPermitidos — remova a lista ou troque o alcance para 'whitelist'",
    )
  }
  return problemas
}

/**
 * Converte o valor da coluna/payload para lista de strings, ou `undefined`
 * quando ausente/null. String JSON é aceita (driver MySQL pode devolver o
 * texto cru); qualquer outra forma não é lista utilizável → `undefined`.
 */
export function normalizarListaNumeros(valor: unknown): string[] | undefined {
  if (valor === undefined || valor === null) return undefined
  let base: unknown = valor
  if (typeof base === "string") {
    const texto = base.trim()
    if (!texto) return undefined
    try {
      base = JSON.parse(texto) as unknown
    } catch {
      return undefined
    }
  }
  if (!Array.isArray(base)) return undefined
  return base.filter((item): item is string => typeof item === "string")
}
