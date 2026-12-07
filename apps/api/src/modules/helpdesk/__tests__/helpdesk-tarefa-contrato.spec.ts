// @vitest-environment node
// Spec dedicado do parser do contrato `criar_tarefa` (subtarefa 1 — tarefa
// "HelpDesk: garantir criação de tarefa draft pelo contrato"). Cobre o formato
// canônico (1134) e as tolerâncias de emissão (a)-(e), combinações e negativos,
// com `extrairContratoTarefa` isolada (unidade pura, sem mocks). As garantias
// de integração (persistência, reingestão, anti-duplicidade, falha ruidosa)
// seguem cobertas pelos specs coexistentes do service.
import { describe, expect, it } from "vitest"
import {
  LIMITE_TEXTO_MENSAGEM,
  TOKEN_CONTRATO_TAREFA,
  extrairContratoTarefa,
} from "../helpdesk-tarefa-contrato"

const JSON_CANONICO = '{"titulo":"Exportar relatório em PDF","descricao":"O relatório de investimentos deve ser exportado em PDF"}'
const BLOCO_CANONICO = `${TOKEN_CONTRATO_TAREFA} ${JSON_CANONICO}`

describe("extrairContratoTarefa — formato canônico (linha única exata, 1134)", () => {
  it("aceita o bloco canônico sozinho e remove o bloco do texto visível", () => {
    const resultado = extrairContratoTarefa(BLOCO_CANONICO)
    expect(resultado.tokenPresente).toBe(true)
    expect(resultado.contrato).toEqual({
      titulo: "Exportar relatório em PDF",
      descricao: "O relatório de investimentos deve ser exportado em PDF",
    })
    expect(resultado.textoVisivel).toBe("")
  })

  it("aceita o bloco canônico após texto e preserva o texto visível", () => {
    const resultado = extrairContratoTarefa(`Claro! Vou encaminhar.\n\n${BLOCO_CANONICO}`)
    expect(resultado.contrato).not.toBeNull()
    expect(resultado.textoVisivel).toBe("Claro! Vou encaminhar.")
    expect(resultado.textoVisivel).not.toContain(TOKEN_CONTRATO_TAREFA)
  })

  it("apara espaços internos de titulo/descricao mantendo strings não vazias", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo":"  Ajuste  ","descricao":"  Feito  "}')
    expect(resultado.contrato).toEqual({ titulo: "Ajuste", descricao: "Feito" })
  })
})

describe("tolerância (a) — bloco dentro de code fence", () => {
  it("aceita bloco em fence ``` e remove o fence que só envolve o contrato", () => {
    const texto = `Claro!\n\`\`\`\n${BLOCO_CANONICO}\n\`\`\``
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).not.toBeNull()
    expect(resultado.textoVisivel).toBe("Claro!")
  })

  it("aceita bloco em fence ~~~ (varição de marcador)", () => {
    const texto = `Nota.\n~~~\n${BLOCO_CANONICO}\n~~~`
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).not.toBeNull()
    expect(resultado.textoVisivel).toBe("Nota.")
  })

  it("aceita fence com info string (```json) e contrato indentado dentro dele", () => {
    const texto = `Resposta:\n\`\`\`json\n  ${BLOCO_CANONICO}\n\`\`\``
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).not.toBeNull()
    expect(resultado.textoVisivel).toBe("Resposta:")
  })

  it("mantém o fence quando o bloco divide o code fence com outro conteúdo", () => {
    const texto = `\`\`\`\nObserve as aspas acima:\n${BLOCO_CANONICO}\n\`\`\``
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).not.toBeNull()
    // Só a linha do contrato sai; o fence (com conteúdo restante) permanece.
    expect(resultado.textoVisivel).toContain("Observe as aspas acima:")
    expect(resultado.textoVisivel).toContain("```")
  })

  it("não confunde fechamento de fence de outro trecho com abridor do bloco", () => {
    const texto = `Exemplo:\n\`\`\`js\nconst x = 1\n\`\`\`\n${BLOCO_CANONICO}`
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).not.toBeNull()
    // Remove apenas a linha do contrato; o exemplo (com seu ``` final) fica.
    expect(resultado.textoVisivel).toBe("Exemplo:\n```js\nconst x = 1\n```")
  })

  it("remove fence não fechado (modelo omitiu o fechamento) quando só há o bloco dentro dele", () => {
    const texto = `Pronto.\n\`\`\`\n${BLOCO_CANONICO}`
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).not.toBeNull()
    expect(resultado.textoVisivel).toBe("Pronto.")
  })

  it("fence sem token: nada é extraído e o texto segue inalterado", () => {
    const texto = "```python\nprint('oi')\n```"
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(false)
    expect(resultado.textoVisivel).toBe(texto)
  })
})

describe("tolerância (b) — JSON multi-linha com o token na linha inicial", () => {
  it("aceita pretty-print começando na linha do token e remove todo o bloco", () => {
    const texto = [
      "Vou registrar a solicitação.",
      'criar_tarefa {',
      '  "titulo": "Exportar em PDF",',
      '  "descricao": "Relatório deve sair em PDF"',
      '}',
      "Posso ajudar em algo mais?",
    ].join("\n")
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toEqual({
      titulo: "Exportar em PDF",
      descricao: "Relatório deve sair em PDF",
    })
    expect(resultado.textoVisivel).toBe("Vou registrar a solicitação.\nPosso ajudar em algo mais?")
  })

  it("aceita token sozinho na linha com o JSON iniciando na linha seguinte", () => {
    const texto = [
      "Vou registrar.",
      "criar_tarefa",
      '{"titulo":"X","descricao":"Y"}',
      "Alguma dúvida?",
    ].join("\n")
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toEqual({ titulo: "X", descricao: "Y" })
    expect(resultado.textoVisivel).toBe("Vou registrar.\nAlguma dúvida?")
  })

  it("aceita JSON multi-linha dentro de code fence (combinação a+b)", () => {
    const texto = [
      "Claro!",
      "```",
      "criar_tarefa {",
      '  "titulo": "Exportar em PDF",',
      '  "descricao": "Relatório em PDF"',
      "}",
      "```",
    ].join("\n")
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toEqual({ titulo: "Exportar em PDF", descricao: "Relatório em PDF" })
    expect(resultado.textoVisivel).toBe("Claro!")
  })
})

describe("tolerância (c) — aspas curvas normalizadas antes do parse", () => {
  it("aceita estrutura com aspas curvas (“ ”) nas chaves e valores", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {“titulo”:“Exportar PDF”,”descricao”:“Relatório em PDF”}')
    expect(resultado.contrato).toEqual({ titulo: "Exportar PDF", descricao: "Relatório em PDF" })
    expect(resultado.tokenPresente).toBe(true)
  })

  it("preserva aspas curvas legítimas dentro de valores (parse as-is tem prioridade)", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo":"clique em “Aceitar”","descricao":"ok"}')
    expect(resultado.contrato).toEqual({ titulo: "clique em “Aceitar”", descricao: "ok" })
  })

  it("preserva apóstrofo curvo em valor de texto válido", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo":"Ajustar fluxo d’exportação","descricao":"ok"}')
    expect(resultado.contrato).toEqual({ titulo: "Ajustar fluxo d’exportação", descricao: "ok" })
  })
})

describe("tolerância (d) — texto colado após o JSON", () => {
  it("ignora prosa após o fechamento balanceado da chave", () => {
    const resultado = extrairContratoTarefa(`${BLOCO_CANONICO} — solicitação registrada com sucesso!`)
    expect(resultado.contrato).not.toBeNull()
    expect(resultado.contrato?.titulo).toBe("Exportar relatório em PDF")
  })

  it("ignora um segundo objeto JSON após o contrato (primeiro vence)", () => {
    const resultado = extrairContratoTarefa(`criar_tarefa {"titulo":"a","descricao":"b"} {"extra":true}`)
    expect(resultado.contrato).toEqual({ titulo: "a", descricao: "b" })
  })

  it("aceita marcador de fence colado após o fechamento da chave na mesma linha", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo":"a","descricao":"b"}```')
    expect(resultado.contrato).toEqual({ titulo: "a", descricao: "b" })
  })
})

describe("tolerância (e) — capitalização do token", () => {
  it.each(["CRIAR_TAREFA", "Criar_Tarefa", "criar_Tarefa"])("aceita token %s", (token) => {
    const resultado = extrairContratoTarefa(`${token} {"titulo":"a","descricao":"b"}`)
    expect(resultado.contrato).toEqual({ titulo: "a", descricao: "b" })
    expect(resultado.tokenPresente).toBe(true)
  })

  it("rejeita token colado a outro texto (criar_tarefaXYZ não é o token)", () => {
    const resultado = extrairContratoTarefa('criar_tarefaXYZ {"titulo":"a","descricao":"b"}')
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(false)
  })

  it("rejeita token iniciado no meio da linha (linha precisa começar com o token)", () => {
    const resultado = extrairContratoTarefa(`Veja: ${BLOCO_CANONICO}`)
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(false)
  })
})

describe("combinações de tolerâncias", () => {
  it("token em maiúsculas + fence + prosa colada após o JSON", () => {
    const texto = `Seguimos assim.\n~~~\nCRIAR_TAREFA {"titulo":"a","descricao":"b"} (em breve mais detalhes)\n~~~`
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toEqual({ titulo: "a", descricao: "b" })
    expect(resultado.textoVisivel).toBe("Seguimos assim.")
  })

  it("JSON multi-linha com aspas curvas na estrutura", () => {
    const texto = [
      "Resposta:",
      "criar_tarefa {",
      "  “titulo”: “Exportar”,",
      '  "descricao": "com aspas curvas"',
      "}",
    ].join("\n")
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toEqual({ titulo: "Exportar", descricao: "com aspas curvas" })
    expect(resultado.textoVisivel).toBe("Resposta:")
  })

  it("primeiro bloco inválido + segundo bloco válido: o válido vence e o inválido fica visível", () => {
    const texto = [
      "Tentei:",
      'criar_tarefa {"titulo":"","descricao":"y"}',
      "Texto do meio.",
      'criar_tarefa {"titulo":"Valido","descricao":"Sim"}',
    ].join("\n")
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toEqual({ titulo: "Valido", descricao: "Sim" })
    expect(resultado.textoVisivel).toContain('criar_tarefa {"titulo":"","descricao":"y"}')
    expect(resultado.textoVisivel).not.toContain('"Valido"')
  })
})

describe("negativos — sem contrato reconhecido (regra atual preservada)", () => {
  it("token + JSON truncado: contrato null, tokenPresente true, texto inalterado", () => {
    const texto = `Vou encaminhar.\ncriar_tarefa {"titulo":"quebrado"`
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(true)
    expect(resultado.textoVisivel).toBe(texto)
  })

  it("token + JSON malformado mesmo após normalização: null com tokenPresente true", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo": "a", "descricao": b}')
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(true)
  })

  it("token + JSON sem chaves balanceadas recuperáveis: null com tokenPresente true", () => {
    const resultado = extrairContratoTarefa("criar_tarefa titulo e descricao perdidos")
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(true)
  })

  it("titulo vazio (ou só espaços) desqualifica o contrato", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo":"   ","descricao":"y"}')
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(true)
  })

  it("descricao ausente desqualifica o contrato", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo":"x"}')
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(true)
  })

  it("campos não-string desqualificam o contrato", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"titulo":123,"descricao":true}')
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(true)
  })

  it("chaves com capitalização diferente (Titulo/DESCRICAO) não são aceitas", () => {
    const resultado = extrairContratoTarefa('criar_tarefa {"Titulo":"A","DESCRICAO":"B"}')
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(true)
  })

  it("texto sem token: contrato null e tokenPresente false", () => {
    const resultado = extrairContratoTarefa("Você pode exportar em Menu > Relatórios > Exportar.")
    expect(resultado.contrato).toBeNull()
    expect(resultado.tokenPresente).toBe(false)
  })

  it("entrada vazia devolve resultado vazio", () => {
    const resultado = extrairContratoTarefa("   \n  ")
    expect(resultado).toEqual({ textoVisivel: "", contrato: null, tokenPresente: false })
  })
})

describe("sanitização do texto visível (comportamento atual preservado)", () => {
  it("sem contrato: colapsa três ou mais linhas em branco e aparas as pontas", () => {
    const resultado = extrairContratoTarefa("  primeira\n\n\n\núltima  ")
    expect(resultado.textoVisivel).toBe("primeira\n\núltima")
  })

  it("sem contrato: trunca no limite da coluna text", () => {
    const resultado = extrairContratoTarefa("x".repeat(LIMITE_TEXTO_MENSAGEM + 50))
    expect(resultado.textoVisivel.length).toBe(LIMITE_TEXTO_MENSAGEM)
  })

  it("com contrato: normaliza as linhas em branco deixadas pela remoção do bloco", () => {
    const texto = `Antes\n\n\n${BLOCO_CANONICO}\n\nDepois`
    const resultado = extrairContratoTarefa(texto)
    expect(resultado.contrato).not.toBeNull()
    expect(resultado.textoVisivel).toBe("Antes\n\nDepois")
  })
})
