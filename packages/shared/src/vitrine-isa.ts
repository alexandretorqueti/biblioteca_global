/**
 * Vitrine ISA — contrato versionado da ponte ISA→formulário (macro #10,
 * fase 2, posição 11/11 — subtarefa 1; REQ-F-003/012/013/014, RF-13/RF-15).
 *
 * A ISA conduz a compra conversando dentro do iframe e emite blocos de
 * código ```vitrine-isa``` (JSON) nas mensagens do assistente; a página
 * (host do iframe) abre e preenche o formulário de pedido em tempo real.
 * O backend continua sendo a fonte única dos dados do pedido — este
 * contrato só descreve o SINAL iframe→host, nunca um atalho de submissão.
 *
 * Regras (espelham a filosofia de `vitrine-pedidos.ts`):
 * - toda mensagem carrega `versao: 'vitrine-isa/v1'` exata (`.strict()`
 *   reprova ausência/valor diferente — protocolo versionado desde o dia 1);
 * - `preenchimento.campos` é a whitelist EXATA de `vitrinePedidoDadosSchema`
 *   com `consentimentoLgpd` EXCLUÍDO por construção (omissão do shape, o
 *   strict rejeita o campo se presente): checkbox de consentimento continua
 *   manual. Campos de arquivo, `textoLivre`, ids ou chaves de fluxo jamais
 *   entram; maxLengths/regex/trim são os mesmos (mirror por composição, não
 *   por cópia);
 * - todos os campos de `campos` são opcionais (preenchimento incremental);
 * - `extrairBlocosIsa` é pura: detecta blocos ```vitrine-isa``` fechados,
 *   remove-os do texto exibido (válido ou não — conteúdo de protocolo não
 *   é para o usuário), retorna somente payloads válidos e descarta os
 *   inválidos com `console.warn`, sem lançar.
 */
import { z } from "zod"
import { vitrinePedidoDadosSchema } from "./vitrine-pedidos"

/** Versão do protocolo — presente em toda mensagem `vitrine-isa`. */
export const VITRINE_ISA_VERSAO = "vitrine-isa/v1"

/**
 * Whitelist de campos que a ISA pode preencher: espelha
 * `vitrinePedidoDadosSchema` (mesmos trim/maxLength/regex de
 * vitrine-pedidos.ts, incluindo o `refine` de telefone BR), com TUDO
 * opcional (preenchimento incremental) e `consentimentoLgpd` removido por
 * construção. `.strict()` garante rejeição de qualquer chave fora daqui
 * (arquivos, textoLivre, consentimento, ids, chaves de fluxo).
 */
export const vitrineIsaCamposSchema = vitrinePedidoDadosSchema
  .omit({ consentimentoLgpd: true })
  .partial()
  .strict()
export type VitrineIsaCampos = z.infer<typeof vitrineIsaCamposSchema>

/** ISA sinaliza que a conversa de compra começou — host abre/rola até o formulário. */
export const vitrineIsaAbrirFormularioSchema = z
  .object({
    versao: z.literal(VITRINE_ISA_VERSAO),
    tipo: z.literal("abrir_formulario"),
  })
  .strict()
export type VitrineIsaAbrirFormulario = z.infer<typeof vitrineIsaAbrirFormularioSchema>

/** Preenchimento incremental de campos do pedido. `origem` é livre e opcional. */
export const vitrineIsaPreenchimentoSchema = z
  .object({
    versao: z.literal(VITRINE_ISA_VERSAO),
    tipo: z.literal("preenchimento"),
    campos: vitrineIsaCamposSchema,
    /** Campo livre de proveniência (ex.: etapa da conversa) — nunca validado como negócio. */
    origem: z.string().optional(),
  })
  .strict()
export type VitrineIsaPreenchimento = z.infer<typeof vitrineIsaPreenchimentoSchema>

/** Mensagem da ponte ISA→host — união discriminada por `tipo`, estrita. */
export const vitrineIsaMensagemSchema = z.discriminatedUnion("tipo", [
  vitrineIsaAbrirFormularioSchema,
  vitrineIsaPreenchimentoSchema,
])
export type VitrineIsaMensagem = z.infer<typeof vitrineIsaMensagemSchema>

/** Resultado de `extrairBlocosIsa`: payloads válidos + texto sem os blocos. */
export interface ExtrairBlocosIsaResultado {
  mensagens: VitrineIsaMensagem[]
  resto: string
}

/**
 * Bloco de protocolo: cerca de ```vitrine-isa``` com conteúdo até o
 * fechamento. O fechamento engole o newline opcional seguinte para o resto
 * não acumular linhas vazias.
 */
const BLOCO_ISA_REGEX = /```vitrine-isa[ \t]*\r?\n([\s\S]*?)```[ \t]*\r?\n?/g

/**
 * Aviso de descarte portável: `packages/shared` roda com lib apenas
 * ES2022 (sem DOM/Node), então o console é lido de `globalThis` com guard
 * — onde existir console, o descarte é visível; onde não existir, a
 * função continua pura de efeitos e jamais lança.
 */
function alertarDescarte(mensagem: string): void {
  const ambiente = globalThis as {
    console?: { warn?: (...dados: unknown[]) => void }
  }
  if (typeof ambiente.console?.warn === "function") {
    ambiente.console.warn(mensagem)
  }
}

/**
 * Extrai os blocos ```vitrine-isa``` da mensagem do assistente. Blocos
 * REMOVIDOS do texto exibido (inclusive os inválidos, que nunca devem
 * aparecer para o usuário); apenas payloads que passam por
 * `vitrineIsaMensagemSchema` retornam em `mensagens`. JSON malformado ou
 * mensagem fora do contrato são descartados com `console.warn` — a função
 * jamais lança e jamais trava o chat. Texto sem bloco passa intacto.
 */
export function extrairBlocosIsa(
  textoAssistant: string,
): ExtrairBlocosIsaResultado {
  const mensagens: VitrineIsaMensagem[] = []
  const resto = textoAssistant.replace(
    BLOCO_ISA_REGEX,
    (_blocoInteiro, conteudo: string) => {
      let payload: unknown
      try {
        payload = JSON.parse(conteudo)
      } catch {
        alertarDescarte("[vitrine-isa] bloco descartado: JSON malformado")
        return ""
      }
      const resultado = vitrineIsaMensagemSchema.safeParse(payload)
      if (!resultado.success) {
        const motivo =
          resultado.error.issues
            .map((issue) => `${issue.path.join(".") || "(raiz)"}: ${issue.message}`)
            .join("; ") || "contrato inválido"
        alertarDescarte(`[vitrine-isa] bloco descartado: ${motivo}`)
        return ""
      }
      mensagens.push(resultado.data)
      return ""
    },
  )
  return { mensagens, resto }
}
