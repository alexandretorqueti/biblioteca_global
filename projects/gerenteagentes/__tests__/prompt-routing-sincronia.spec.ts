import { describe, expect, it } from "vitest"
import { AGENT_PROMPT_CATALOG } from "../src/prompts/prompt-catalog"
import { BUNDLED_PROMPT_DEFAULTS } from "../src/prompts/prompt-defaults.generated"

// Teste de sincronia (padrão `toBe` do helpdesk_atendimento): garante que o texto dos prompts do analista no catálogo hardcoded e os defaults bundled — caminho usado pelo prompt gerenciado no banco quando a tabela está vazia / bootstrap idempotente — ensinam routing da MESMA forma. Qualquer divergência entre catálogo e bundle falha aqui.

const SITUACOES_ROUTING = ["analista.primeira_rodada_tarefa", "analista.retomada_apos_clarificacao"] as const

// Parágrafo canônico extraído do valor real de AGENT_PROMPT_CATALOG (fonte única); o teste compara contra os DOIS caminhos hardcoded/bundled byte-a-byte.
const PARAGRAFO_ROTING_CANONICO = "Roteamento quando o veredito confirma defeito: quando a verificação CONFIRMAR um defeito real, preencha SEMPRE o campo opcional \"routing\" no veredito verification: {\"kind\":\"verification\",\"verdict\":\"...\",\"summary\":\"...\",\"evidence\":[\"...\"],\"routing\":{\"target_project_slug\":\"<slug do projeto de destino>\",\"recommended_title\":\"<título sugerido>\",\"diagnosis\":\"<diagnóstico resumido>\"}}. Exemplo (caso real task-p6-1029): \"o problema não é do Admin; é da Biblioteca Global — packages/ui\" → routing {\"target_project_slug\":\"biblioteca-global\",\"recommended_title\":\"Corrigir renderização do cartão em packages/ui\",\"diagnosis\":\"O defeito está no componente da Biblioteca Global (packages/ui), não no Admin.\"}(defeito de OUTRO projeto); se o defeito confirmado fosse do próprio projeto, target_project_slug seria o slug deste mesmo projeto. Inclua routing mesmo quando o defeito é do PROJETO ATUAL — use nesse caso o slug do próprio projeto da tarefa de origem; a correção criada nasce PAUSADA e quem inicia é ação humana. Só NÃO preencha routing quando o veredito for \"não é defeito / comportamento esperado\"."

function promptDoCatalogo(key: string): string {
  const entry = AGENT_PROMPT_CATALOG.find((candidate) => candidate.key === key)
  if (!entry) throw new Error(`chave ausente do catálogo: ${key}`)
  return entry.prompt
}

describe("roteamento de veredito confirmado — sincronia catálogo × bundled", () => {
  it.each(SITUACOES_ROUTING)("catálogo %s ensina routing sempre que o veredito confirma defeito", (key) => {
    const texto = promptDoCatalogo(key)
    expect(texto).toContain(PARAGRAFO_ROTING_CANONICO)
    // Regra antiga removida: nunca mais dizer para omitir routing no projeto atual.
    expect(texto).not.toContain("NÃO inclua routing")
    expect(texto).not.toContain("cross-project:")
    // Exemplo coerente com o caso real task-p6-1029 + nota de mesma origem.
    expect(texto).toContain("task-p6-1029")
    expect(texto).toContain('se o defeito confirmado fosse do próprio projeto, target_project_slug seria o slug deste mesmo projeto')
  })

  it.each(SITUACOES_ROUTING)("bundled %s contém exatamente o parágrafo canônico do catálogo", (key) => {
    const bundled = BUNDLED_PROMPT_DEFAULTS[key]?.text ?? ""
    const catalogo = promptDoCatalogo(key)
    const inicioCanal = "Roteamento quando o veredito confirma defeito:"
    // Fim do parágrafo no valor já DECODIFICADO em runtime: quebra de linha real + marcador CONTRATOSAIDA.
    const fimCanal = "\n\n**CONTRATOSAIDA**"
    const canalInicio = bundled.indexOf(inicioCanal)
    const catalogoInicio = catalogo.indexOf(inicioCanal)
    expect(canalInicio).toBeGreaterThanOrEqual(0)
    expect(catalogoInicio).toBeGreaterThanOrEqual(0)
    const fimBundled = bundled.indexOf(fimCanal, canalInicio)
    const fimCatalogo = catalogo.indexOf(fimCanal, catalogoInicio)
    expect(fimBundled).toBeGreaterThan(canalInicio)
    expect(fimCatalogo).toBeGreaterThan(catalogoInicio)
    // Comparação byte-a-byte do parágrafo inteiro, não só de trechos.
    expect(bundled.slice(canalInicio, fimBundled)).toBe(catalogo.slice(catalogoInicio, fimCatalogo))
  })

  it("nenhum dos dois caminhos aplica mais a instrução antiga de omitir routing no projeto atual", () => {
    for (const key of SITUACOES_ROUTING) {
      const texto = promptDoCatalogo(key)
      const bundled = BUNDLED_PROMPT_DEFAULTS[key]?.text ?? ""
      for (const fonte of [texto, bundled]) {
        expect(fonte).not.toContain("NÃO inclua routing")
        expect(fonte).toContain('Só NÃO preencha routing quando o veredito for')
      }
    }
  })
})
