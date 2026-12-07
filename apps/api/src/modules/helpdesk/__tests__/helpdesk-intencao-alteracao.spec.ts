// @vitest-environment node
// Subtarefa 2 (task helpdesk-contrato-garantias): detector CONSERVADOR de
// solicitação de alteração aplicada à última pergunta do usuário. Positivos:
// verbos de ação em forma de pedido e locuções de vontade/defeito.
// Contrapositivos: quadros de consulta pura ("como faço para consultar",
// "o que é", "onde vejo") — não podem marcar intenção (consulta informativa
// não gera tarefa nem retry).
import { describe, expect, it } from "vitest"
import { ehSolicitacaoAlteracao } from "../helpdesk-intencao-alteracao"

describe("ehSolicitacaoAlteracao — positivos (solicitação de alteração)", () => {
  const positivos = [
    "adicione um botão de exportação em CSV",
    "Adicione, por favor, um campo de CNPJ",
    "corrija o total do relatório mensal",
    "mude a cor do botão salvar",
    "crie uma tela de produtos",
    "cadastre o cliente ACME",
    "remova a coluna de observações",
    "atualize o logo da empresa",
    "implemente a fila de impressão",
    "ajuste o cálculo de impostos",
    "exclua os registros duplicados",
    "configure o SMTP do servidor",
    "quero que o sistema envie e-mail ao concluir",
    "preciso que o relatório saia até sexta",
    "gostaria que corrigissem o menu lateral",
    "não está funcionando o backup noturno",
    "nao esta funcionando o login (sem acento)",
    "NÃO ESTÁ FUNCIONANDO o export (maiúsculas)",
    "o botão de salvar não funciona",
    "deu erro ao importar a planilha",
    "está com erro o cálculo do ICMS",
    "adicione um botão para consultar clientes",
    "renomeie a aba de vendas para comercial",
    "substitua o ícone atual por um vetor",
  ]
  for (const pergunta of positivos) {
    it(`detecta: "${pergunta}"`, () => {
      expect(ehSolicitacaoAlteracao(pergunta)).toBe(true)
    })
  }
})

describe("ehSolicitacaoAlteracao — contrapositivos (consulta pura / sem pedido)", () => {
  const contrapositivos = [
    "como faço para consultar clientes?",
    "Como faço pra consultar o saldo?",
    "o que é o módulo de relatórios?",
    "onde vejo as tarefas criadas?",
    "qual é a senha padrão do sistema?",
    "por que o sistema é dividido em projetos?",
    "como funciona a sincronização com o motor?",
    "me explique o erro 500 que apareceu ontem",
    "para que serve a tela de_capture?",
    "Obrigado!",
    "",
    "   ",
    "pode me dizer quantos usuários temos?",
    "criar backups é automático?",
    "onde vejo quanto tempo demora para o sistema atualizar os dados?",
    "o que acontece quando a fila enche?",
    "existe documentação da API?",
  ]
  for (const pergunta of contrapositivos) {
    it(`não detecta: "${pergunta}"`, () => {
      expect(ehSolicitacaoAlteracao(pergunta)).toBe(false)
    })
  }
})

describe("ehSolicitacaoAlteracao — limites do detector", () => {
  it("infinitivo solto não vira pedido mesmo sem quadro interrogativo", () => {
    // "adicionar" descreve, não pede (lista canônica usa forma de pedido).
    expect(ehSolicitacaoAlteracao("adicionar mais campos ao formulário é possível?")).toBe(false)
  })

  it("verbo de ação não é reconhecido dentro de outra palavra", () => {
    // Fronteira de palavra: "criei" (narrativa passada) não dispara "crie".
    expect(ehSolicitacaoAlteracao("ontem eu criei um usuário novo e testei o acesso")).toBe(false)
  })

  it("não lança com entrada não-string ou estranha", () => {
    expect(ehSolicitacaoAlteracao(undefined as unknown as string)).toBe(false)
    expect(ehSolicitacaoAlteracao(null as unknown as string)).toBe(false)
    expect(ehSolicitacaoAlteracao("\n\t  \n")).toBe(false)
  })

  it("pedido iniciado por verbo de ação mantém a detecção mesmo citando consulta", () => {
    // O quadro de consulta contrapõe apenas na ABERTURA da frase.
    expect(ehSolicitacaoAlteracao("adicione um menu, sem precisar consultar a documentação toda vez")).toBe(true)
  })
})
