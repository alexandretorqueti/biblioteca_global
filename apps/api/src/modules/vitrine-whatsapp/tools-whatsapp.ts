/**
 * Compositor do TOOLS.md propagado ao agente (Vitrine IA — macro #10,
 * posição 8/11 — subtarefa 1). REQ-F-019, REQ-I-004.
 *
 * O alcance do WhatsApp vira CONFIGURAÇÃO no OpenClaw: o bloco é escrito
 * no TOOLS.md do agente via `PUT /api/agents/:id/files` (semântica
 * aditiva POR ARQUIVO — os 5 contextos do provisionamento ficam
 * intactos). O conteúdo é determinístico e marcado (`vitrine-whatsapp:
 * alcance:v1`) para que gerações futuras substituam exatamente este bloco.
 */
import {
  normalizarListaNumeros,
  type VitrineWhatsappAlcance,
} from "@biblioteca-global/shared"

/** Nome do arquivo de contexto propagado (enum do OpenClaw Console). */
export const ARQUIVO_TOOLS = "TOOLS.md"

/** Marcador versão 1 do bloco (substituível por leitores futuros). */
export const MARCADOR_BLOCO_ALCANCE = "vitrine-whatsapp:alcance:v1"

/**
 * Monta o conteúdo do TOOLS.md com o bloco de alcance. Números são
 * ordenados e deduplicados (estabilidade do arquivo); lista vazia/ausente
 * no whitelist é responsabilidade da VALIDAÇÃO antes daqui — o compositor
 * apenas não inventa conteúdo.
 */
export function comporToolsWhatsapp(params: {
  alcance: VitrineWhatsappAlcance
  numerosPermitidos: unknown
}): string {
  const linhas: string[] = [
    "# TOOLS.md — ferramentas e canais do agente",
    "",
    `<!-- ${MARCADOR_BLOCO_ALCANCE} -->`,
    "## WhatsApp — alcance de atendimento",
    "",
  ]
  if (params.alcance === "todos") {
    linhas.push(
      "Alcance: **todos** — o agente responde a qualquer número que enviar mensagem no WhatsApp pareado.",
    )
  } else {
    const numeros = [...new Set(normalizarListaNumeros(params.numerosPermitidos) ?? [])].sort()
    linhas.push(
      "Alcance: **whitelist** — o agente responde APENAS aos números abaixo (E.164). Mensagens de outros números não são respondidas.",
      "",
      "Números permitidos:",
      ...(numeros.length > 0
        ? numeros.map((numero) => `- ${numero}`)
        : ["- (nenhum)"]),
    )
  }
  return `${linhas.join("\n")}\n`
}
