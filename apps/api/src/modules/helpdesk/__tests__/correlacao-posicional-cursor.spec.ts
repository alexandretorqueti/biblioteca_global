// @vitest-environment node
// Regressão do incidente 2026-12-07 (helpdesk:640:1): os ids das mensagens do
// console OpenClaw são `randomUUID().slice(0, 8)` — hex ALEATÓRIO, não
// ordenável. A correlação por cursor lexicográfico (`m.id <= cursorId`)
// tornava invisível qualquer resposta com id menor que o cursor persistido
// (cursor `cb140764` × resposta `2eefe1d2`). A correlação agora é POSICIONAL:
// âncora = última pergunta user; cursor só para dedup (igualdade/posição).
import { describe, expect, it } from "vitest"
import {
  correlacionarRespostaNoHistorico,
  MARCADOR_FALHA_GATEWAY,
  MARCADOR_FALHA_STREAM,
  type ConsoleMessage,
} from "../helpdesk.bridge"

describe("correlacionarRespostaNoHistorico — ids aleatórios do console (regressão 2026-12-07)", () => {
  it("incidente real: cursor lexicograficamente MAIOR e ausente do histórico não esconde a resposta", () => {
    const history: ConsoleMessage[] = [
      { id: "1853da13", role: "user", text: "como configuro o frete?" },
      { id: "2eefe1d2", role: "assistant", text: "Para configurar o frete, acesse Configurações → Frete." },
    ]
    // "2eefe1d2" < "cb140764" lexicograficamente — a lógica antiga devolvia undefined.
    expect(correlacionarRespostaNoHistorico(history, "cb140764", "como configuro o frete?")).toBe(
      "Para configurar o frete, acesse Configurações → Frete.",
    )
    // Sem âncora explícita também funciona (última user do histórico).
    expect(correlacionarRespostaNoHistorico(history, "cb140764")).toBe(
      "Para configurar o frete, acesse Configurações → Frete.",
    )
  })

  it("cursor presente no histórico em posição ANTERIOR: resposta com id hex menor é encontrada", () => {
    const history: ConsoleMessage[] = [
      { id: "aa000001", role: "user", text: "pergunta 1" },
      { id: "ff000001", role: "assistant", text: "resposta 1 (já ingerida)" },
      { id: "1853da13", role: "user", text: "pergunta 2" },
      { id: "0a1b2c3d", role: "assistant", text: "resposta 2 (nova)" },
    ]
    // "0a1b2c3d" < "ff000001" lexicograficamente; posicionalmente está DEPOIS do cursor.
    expect(correlacionarRespostaNoHistorico(history, "ff000001", "pergunta 2")).toBe("resposta 2 (nova)")
  })

  it("dedup por igualdade: cursor é a própria resposta → undefined", () => {
    const history: ConsoleMessage[] = [
      { id: "1853da13", role: "user", text: "pergunta" },
      { id: "2eefe1d2", role: "assistant", text: "resposta já ingerida" },
    ]
    expect(correlacionarRespostaNoHistorico(history, "2eefe1d2", "pergunta")).toBeUndefined()
  })

  it("nada depois do cursor: assistants em posição <= cursorPos não são ressuscitadas", () => {
    const history: ConsoleMessage[] = [
      { id: "1853da13", role: "user", text: "pergunta" },
      { id: "0a1b2c3d", role: "assistant", text: "resposta intermediária" },
      { id: "cb140764", role: "assistant", text: "resposta final já ingerida" },
    ]
    expect(correlacionarRespostaNoHistorico(history, "cb140764", "pergunta")).toBeUndefined()
  })

  it("âncora casa por sufixo quando a primeira mensagem viaja com prefixo de instruções", () => {
    const history: ConsoleMessage[] = [
      { id: "1853da13", role: "user", text: "[INSTRUÇÕES DE ATENDIMENTO]\nPROMPT\nREGRAS\n\ncomo configuro o frete?" },
      { id: "2eefe1d2", role: "assistant", text: "resposta da primeira pergunta" },
    ]
    expect(correlacionarRespostaNoHistorico(history, null, "como configuro o frete?")).toBe(
      "resposta da primeira pergunta",
    )
  })

  it("múltiplos turnos com pergunta repetida: âncora é a ÚLTIMA user que casa", () => {
    const history: ConsoleMessage[] = [
      { id: "aa01", role: "user", text: "qual o prazo?" },
      { id: "ff02", role: "assistant", text: "resposta antiga" },
      { id: "bb03", role: "user", text: "qual o prazo?" },
      { id: "0c04", role: "assistant", text: "resposta nova" },
    ]
    expect(correlacionarRespostaNoHistorico(history, "ff02", "qual o prazo?")).toBe("resposta nova")
  })

  it("respostas inválidas são puladas (vazio, (no output), marcadores de falha)", () => {
    const history: ConsoleMessage[] = [
      { id: "1853da13", role: "user", text: "pergunta" },
      { id: "aa01", role: "assistant", text: "(no output)" },
      { id: "aa02", role: "assistant", text: "   " },
      { id: "aa03", role: "assistant", text: MARCADOR_FALHA_GATEWAY },
      { id: "aa04", role: "assistant", text: MARCADOR_FALHA_STREAM },
      { id: "2eefe1d2", role: "assistant", text: "resposta válida" },
    ]
    expect(correlacionarRespostaNoHistorico(history, "cb140764", "pergunta")).toBe("resposta válida")
  })

  it("só respostas inválidas → undefined (nunca devolve placeholder como resposta)", () => {
    const history: ConsoleMessage[] = [
      { id: "1853da13", role: "user", text: "pergunta" },
      { id: "aa01", role: "assistant", text: "(no output)" },
    ]
    expect(correlacionarRespostaNoHistorico(history, null, "pergunta")).toBeUndefined()
  })

  it("sem nenhuma user no histórico: fallback devolve a assistant válida mais recente não coberta", () => {
    const history: ConsoleMessage[] = [
      { id: "aa01", role: "assistant", text: "resposta antiga" },
      { id: "2eefe1d2", role: "assistant", text: "resposta recente" },
    ]
    expect(correlacionarRespostaNoHistorico(history, "cb140764")).toBe("resposta recente")
    expect(correlacionarRespostaNoHistorico(history, "aa01")).toBe("resposta recente")
    expect(correlacionarRespostaNoHistorico(history, "2eefe1d2")).toBeUndefined()
  })

  it("histórico vazio → undefined", () => {
    expect(correlacionarRespostaNoHistorico([], "cb140764", "pergunta")).toBeUndefined()
    expect(correlacionarRespostaNoHistorico([], null)).toBeUndefined()
  })
})
