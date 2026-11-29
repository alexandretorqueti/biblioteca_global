// @vitest-environment node
/**
 * Unit tests do compositor do bloco TOOLS.md (macro #10, posição 9/11 —
 * subtarefa 2). Espelho do padrão `tools-whatsapp` (marcador versionado,
 * conteúdo determinístico), com bloco delimitado substituível.
 *
 * A propagação real usa o caminho existente (`escreverArquivosContexto` /
 * PUT files do console) — aqui o compositor é testado como função pura:
 * determinismo, substituição idempotente e ausência total de credenciais.
 */
import { describe, expect, it } from "vitest"
import type { ManifestoFerramentasV1 } from "../ferramentas-contrato"
import { montarFerramentas, type LinhaIntegracaoExterna } from "../ferramentas-manifesto"
import {
  ARQUIVO_TOOLS,
  MARCADOR_BLOCO_FERRAMENTAS,
  aplicarBlocoFerramentas,
  comporBlocoFerramentas,
  comporToolsIntegracoes,
} from "../tools-integracoes"

const SEGREDO_CLARO = "sk-live-supersecreto"

const LINHA: LinhaIntegracaoExterna = {
  id: 10,
  nome: "CRM do Cliente",
  urlBase: "https://crm.example.com/pedidos/{pedidoId}",
  headers: { "X-Fonte": "vitrine", Authorization: `Bearer ${SEGREDO_CLARO}` },
  limiteRequisicoesMinuto: 60,
  somenteLeitura: true,
  ativo: true,
  credenciaisCifradas: "enc:v1:QUJD:RERG:U0VDUkVUT",
}

const MANIFESTO: ManifestoFerramentasV1 = montarFerramentas([LINHA])
const MANIFESTO_VAZIO: ManifestoFerramentasV1 = montarFerramentas([])

describe("comporBlocoFerramentas — conteúdo e marcadores", () => {
  it("bloco abre e fecha com o marcador versionado", () => {
    const bloco = comporBlocoFerramentas(MANIFESTO)
    expect(bloco.startsWith(`<!-- ${MARCADOR_BLOCO_FERRAMENTAS} -->`)).toBe(true)
    expect(bloco.trimEnd().endsWith(`<!-- /${MARCADOR_BLOCO_FERRAMENTAS} -->`)).toBe(true)
  })

  it("tool presente: slug, nome, GET, urlBase, limite, header não sensível e parâmetros derivadas", () => {
    const bloco = comporBlocoFerramentas(MANIFESTO)
    expect(bloco).toContain("### crm-do-cliente-10 — CRM do Cliente")
    expect(bloco).toContain("**GET**")
    expect(bloco).toContain("- URL base: https://crm.example.com/pedidos/{pedidoId}")
    expect(bloco).toContain("60 por minuto")
    expect(bloco).toContain("- X-Fonte: vitrine")
    expect(bloco).toContain("pedidoId (string, obrigatório)")
  })

  it("manifesto vazio declara explicitamente nenhuma tool (desativada some na regravação)", () => {
    const bloco = comporBlocoFerramentas(MANIFESTO_VAZIO)
    expect(bloco).toContain("Nenhuma integração ativa")
    expect(bloco).not.toContain("crm-do-cliente-10")
  })

  it("determinístico: mesmas entradas → bytes idênticos", () => {
    expect(comporBlocoFerramentas(montarFerramentas([LINHA]))).toBe(
      comporBlocoFerramentas(montarFerramentas([LINHA])),
    )
  })

  it("bloco NÃO contém credencial, ciphertext, marcador de cifra nem cabeçalho sensível", () => {
    const bloco = comporBlocoFerramentas(MANIFESTO)
    expect(bloco).not.toContain("credenciaisCifradas")
    expect(bloco).not.toContain("enc:v1:")
    expect(bloco).not.toContain(SEGREDO_CLARO)
    expect(bloco).not.toContain("Bearer")
    expect(bloco).not.toContain("Authorization")
  })

  it("sem limite configurado renderiza a afirmação explícita", () => {
    const bloco = comporBlocoFerramentas(
      montarFerramentas([{ ...LINHA, limiteRequisicoesMinuto: null }]),
    )
    expect(bloco).toContain("sem limite configurado")
  })
})

describe("comporToolsIntegracoes — arquivo do zero", () => {
  it("cabeçalho padrão + bloco; termina com exatamente uma quebra", () => {
    const arquivo = comporToolsIntegracoes(MANIFESTO)
    expect(arquivo.startsWith("# TOOLS.md — ferramentas e canais do agente\n")).toBe(true)
    expect(arquivo).toContain(MARCADOR_BLOCO_FERRAMENTAS)
    expect(arquivo.endsWith("\n")).toBe(true)
    expect(arquivo.endsWith("\n\n")).toBe(false)
  })

  it("nome do arquivo é o do enum do console", () => {
    expect(ARQUIVO_TOOLS).toBe("TOOLS.md")
  })
})

describe("aplicarBlocoFerramentas — mesclagem estável em arquivo existente", () => {
  const conteudoWhatsapp = [
    "# TOOLS.md — ferramentas e canais do agente",
    "",
    "<!-- vitrine-whatsapp:alcance:v1 -->",
    "## WhatsApp — alcance de atendimento",
    "",
    "Alcance: **todos** — o agente responde a qualquer número.",
    "",
  ].join("\n")

  it("acrescenta o bloco quando o arquivo não tinha um, preservando o resto", () => {
    const resultado = aplicarBlocoFerramentas(MANIFESTO, conteudoWhatsapp)
    expect(resultado).toContain("Alcance: **todos**")
    expect(resultado).toContain(MARCADOR_BLOCO_FERRAMENTAS)
    expect(resultado).toContain("crm-do-cliente-10")
  })

  it("substitui apenas o próprio bloco, mantendo os demais byte a byte", () => {
    const comBloco = aplicarBlocoFerramentas(MANIFESTO, conteudoWhatsapp)
    const manifestoNovo = montarFerramentas([{ ...LINHA, nome: "CRM Novo", ativo: true }])
    const atualizado = aplicarBlocoFerramentas(manifestoNovo, comBloco)
    expect(atualizado).toContain("Alcance: **todos**") // bloco whatsapp intacto
    expect(atualizado).toContain("crm-novo-10")
    expect(atualizado).not.toContain("### crm-do-cliente-10") // substituição, não acréscimo
    expect(atualizado.split(`<!-- ${MARCADOR_BLOCO_FERRAMENTAS} -->`).length - 1).toBe(1)
  })

  it("regravar o mesmo manifesto é idempotente (bytes idênticos)", () => {
    const primeira = aplicarBlocoFerramentas(MANIFESTO, conteudoWhatsapp)
    const segunda = aplicarBlocoFerramentas(MANIFESTO, primeira)
    expect(segunda).toBe(primeira)
  })

  it("desativar a integração remove a tool do arquivo na regravação (sem redeploy)", () => {
    const comTool = aplicarBlocoFerramentas(MANIFESTO, conteudoWhatsapp)
    expect(comTool).toContain("crm-do-cliente-10")
    const comDesativada = aplicarBlocoFerramentas(
      montarFerramentas([{ ...LINHA, ativo: false }]),
      comTool,
    )
    expect(comDesativada).toContain("Nenhuma integração ativa")
    expect(comDesativada).not.toContain("crm-do-cliente-10")
    expect(comDesativada).toContain("Alcance: **todos**")
  })

  it("bloco corrompido (sem marcador de fim) é autoreparado sem duplicar", () => {
    const corrompido = `Intro\n\n<!-- ${MARCADOR_BLOCO_FERRAMENTAS} -->\nlixo órfão sem fim`
    const reparado = aplicarBlocoFerramentas(MANIFESTO, corrompido)
    expect(reparado).toContain("Intro")
    expect(reparado).not.toContain("lixo órfão")
    expect(reparado.split(MARCADOR_BLOCO_FERRAMENTAS).length - 1).toBe(2) // só início+fim
  })

  it("conteúdo vazio/null/whitespace gera arquivo novo", () => {
    for (const vazio of [null, undefined, "", "   \n "]) {
      const arquivo = aplicarBlocoFerramentas(MANIFESTO, vazio)
      expect(arquivo.startsWith("# TOOLS.md")).toBe(true)
    }
  })

  it("arquivo resultante não vaza credencial alguma", () => {
    const arquivo = aplicarBlocoFerramentas(MANIFESTO, conteudoWhatsapp)
    expect(arquivo).not.toContain(SEGREDO_CLARO)
    expect(arquivo).not.toContain("enc:v1:")
    expect(arquivo).not.toContain("credenciaisCifradas")
    expect(arquivo).not.toContain("Authorization")
  })
})
