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
export const vitrineWhatsappAlcanceSchema = z.enum(["todos", "whitelist", "lista_negra"])
export type VitrineWhatsappAlcance = z.infer<typeof vitrineWhatsappAlcanceSchema>

/**
 * Telefone E.164 canônico: `+`, primeiro dígito não-zero, 7..14 dígitos no
 * total após o sinal. Mesma forma gravada em `numeros_permitidos`
 * (schema.ts) e propagada ao TOOLS.md do agente.
 */
export const VITRINE_E164_REGEX = /^\+[1-9]\d{6,14}$/

/** Máximo de números na whitelist (limite operacional do bloco propagado). */
export const VITRINE_WHATSAPP_WHITELIST_MAX = 100

/** Máximo de números na lista negra (espelho do limite da whitelist). */
export const VITRINE_WHATSAPP_BLACKLIST_MAX = 100

/** Elemento de lista de números E.164 (mesma regra para whitelist e bloqueados). */
const numeroE164Schema = z
  .string()
  .regex(VITRINE_E164_REGEX, "Número inválido: use E.164 (ex.: +5511999998888)")

/** Lista E.164 da whitelist (opcional no request; regra por alcance no refine). */
const numerosPermitidosSchema = z
  .array(numeroE164Schema)
  .max(VITRINE_WHATSAPP_WHITELIST_MAX, `Whitelist aceita no máximo ${VITRINE_WHATSAPP_WHITELIST_MAX} números`)

/** Lista E.164 de números bloqueados (opcional no request; regra por alcance no refine). */
const numerosBloqueadosSchema = z
  .array(numeroE164Schema)
  .max(VITRINE_WHATSAPP_BLACKLIST_MAX, `Lista negra aceita no máximo ${VITRINE_WHATSAPP_BLACKLIST_MAX} números`)

/**
 * Corpo de PUT .../whatsapp/alcance (strict — chaves extras/de fluxo são
 * rejeitadas com 400). `whitelist` exige lista não vazia de permitidos;
 * `lista_negra` exige lista não vazia de bloqueados; `todos` não pode
 * trazer nenhuma das duas listas (estado ambíguo não persiste).
 */
export const vitrineWhatsappAlcanceRequestSchema = z
  .object({
    alcance: vitrineWhatsappAlcanceSchema,
    numerosPermitidos: numerosPermitidosSchema.optional(),
    numerosBloqueados: numerosBloqueadosSchema.optional(),
  })
  .strict()
  .superRefine((valor, ctx) => {
    for (const problema of validarAlcanceWhatsapp(
      valor.alcance,
      valor.numerosPermitidos,
      valor.numerosBloqueados,
    )) {
      ctx.addIssue({ code: "custom", message: problema })
    }
  })
export type VitrineWhatsappAlcanceRequest = z.infer<
  typeof vitrineWhatsappAlcanceRequestSchema
>

/**
 * Resposta de PUT .../whatsapp/alcance — o estado efetivamente gravado.
 * `numerosBloqueados` é opcional no RESPONSE por compatibilidade aditiva:
 * consumidores e persistência que ainda não conhecem a coluna (subtarefa de
 * schema/migration) continuam válidos; quem já conheceu deve sempre emitir
 * o campo (`null` ou a lista).
 */
export const vitrineWhatsappAlcanceRespostaSchema = z
  .object({
    alcance: vitrineWhatsappAlcanceSchema,
    numerosPermitidos: z.array(z.string()).nullable(),
    numerosBloqueados: z.array(z.string()).nullable().optional(),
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
 * pareamento; `alcance`/`numerosPermitidos`/`numerosBloqueados` acompanham
 * para a tela de acompanhamento refletir o estado em uma única chamada.
 * `numerosBloqueados` é opcional no response (mesmo padrão do contrato de
 * alcance: aditivo até a coluna `numeros_bloqueados` existir).
 */
export const vitrineWhatsappPollRespostaSchema = z
  .object({
    statusPareamento: vitrineWhatsappStatusPareamentoSchema,
    qr: z.string().startsWith("data:", "QR deve vir como data URL").nullable(),
    expiresAt: z.string().datetime({ offset: true }).nullable(),
    alcance: vitrineWhatsappAlcanceSchema,
    numerosPermitidos: z.array(z.string()).nullable(),
    numerosBloqueados: z.array(z.string()).nullable().optional(),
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
 * Regras por alcance:
 * - `whitelist`: exige `numerosPermitidos` não vazio, E.164, no máximo
 *   `VITRINE_WHATSAPP_WHITELIST_MAX`; não aceita lista negra.
 * - `lista_negra`: exige `numerosBloqueados` não vazio, E.164, no máximo
 *   `VITRINE_WHATSAPP_BLACKLIST_MAX`; não aceita whitelist.
 * - `todos`: não aceita NENHUMA das duas listas.
 *
 * Cada lista pode chegar já parseada OU como string JSON (colunas
 * `numeros_permitidos`/`numeros_bloqueados` podem chegar dos dois modos
 * conforme o driver). Chamadores legados de 2 argumentos
 * (`validarAlcanceWhatsapp(alcance, numeros)`) continuam válidos — o
 * terceiro parâmetro (lista negra) é opcional.
 */
export function validarAlcanceWhatsapp(
  alcance: unknown,
  numeros?: unknown,
  numerosBloqueados?: unknown,
): string[] {
  const problemas: string[] = []
  if (
    alcance !== "todos" &&
    alcance !== "whitelist" &&
    alcance !== "lista_negra"
  ) {
    problemas.push("alcance deve ser 'todos', 'whitelist' ou 'lista_negra'")
    return problemas
  }
  const listaPermitidos = normalizarListaNumeros(numeros)
  const listaBloqueados = normalizarListaNumeros(numerosBloqueados)

  if (alcance === "whitelist") {
    if (!listaPermitidos) {
      problemas.push(
        "whitelist exige numerosPermitidos: lista não vazia de números E.164 (ex.: +5511999998888)",
      )
    } else if (listaPermitidos.length === 0) {
      problemas.push(
        "whitelist exige ao menos um número em numerosPermitidos",
      )
    } else if (listaPermitidos.length > VITRINE_WHATSAPP_WHITELIST_MAX) {
      problemas.push(
        `whitelist aceita no máximo ${VITRINE_WHATSAPP_WHITELIST_MAX} números`,
      )
    } else {
      const invalidos = listaPermitidos.filter((n) => !isE164(n))
      if (invalidos.length > 0) {
        problemas.push(
          `números fora do formato E.164: ${invalidos.join(", ")} (use +DDD número, ex.: +5511999998888)`,
        )
      }
    }
    if (listaBloqueados && listaBloqueados.length > 0) {
      problemas.push(
        "alcance 'whitelist' não usa numerosBloqueados — remova a lista ou troque o alcance para 'lista_negra'",
      )
    }
  } else if (alcance === "lista_negra") {
    if (!listaBloqueados) {
      problemas.push(
        "lista_negra exige numerosBloqueados: lista não vazia de números E.164 bloqueados (ex.: +5511999998888)",
      )
    } else if (listaBloqueados.length === 0) {
      problemas.push(
        "lista_negra exige ao menos um número em numerosBloqueados",
      )
    } else if (listaBloqueados.length > VITRINE_WHATSAPP_BLACKLIST_MAX) {
      problemas.push(
        `lista_negra aceita no máximo ${VITRINE_WHATSAPP_BLACKLIST_MAX} números`,
      )
    } else {
      const invalidos = listaBloqueados.filter((n) => !isE164(n))
      if (invalidos.length > 0) {
        problemas.push(
          `números fora do formato E.164: ${invalidos.join(", ")} (use +DDD número, ex.: +5511999998888)`,
        )
      }
    }
    if (listaPermitidos && listaPermitidos.length > 0) {
      problemas.push(
        "alcance 'lista_negra' não usa numerosPermitidos — remova a lista ou troque o alcance para 'whitelist'",
      )
    }
  } else {
    // 'todos': nenhuma lista é aceita.
    if (listaPermitidos && listaPermitidos.length > 0) {
      problemas.push(
        "alcance 'todos' não usa numerosPermitidos — remova a lista ou troque o alcance para 'whitelist'",
      )
    }
    if (listaBloqueados && listaBloqueados.length > 0) {
      problemas.push(
        "alcance 'todos' não usa numerosBloqueados — remova a lista ou troque o alcance para 'lista_negra'",
      )
    }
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
