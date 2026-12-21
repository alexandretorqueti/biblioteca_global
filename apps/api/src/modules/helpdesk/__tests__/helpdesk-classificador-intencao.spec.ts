// @vitest-environment node
// Subtarefa 1 (tarefa 1258 — vereditor LLM do fallback sem perda): specs do
// módulo classificador de intenção. Fetch mockado — SEM LLM real em CI.
// Cobre os modos de falha (saída fora do protocolo, HTTP 500,
// timeout/abort, exceção de rede ⇒ `indisponivel`) e os casos sem HTTP
// (url vazia/apenas espaços ⇒ `desligado` — task
// helpdesk-classificador-desligado-1, separado de falha transiente;
// texto vazio ⇒ `nao`). A função nunca lança e o contrato de saída é
// sempre um dos quatro valores: sim | nao | indisponivel | desligado.
import { describe, expect, it, vi } from "vitest"
import {
  PROMPT_CLASSIFICADOR_INTENCAO,
  classificarIntencaoAlteracaoLlm,
} from "../helpdesk-classificador-intencao"

const URL_TESTE = "http://classifier.local/v1"

/** fetch mockado que responde com um corpo OpenAI-compat `content` dado. */
function fetchResposta(content: string, status = 200): typeof fetch {
  return vi.fn(async () => {
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status,
      headers: { "content-type": "application/json" },
    })
  }) as unknown as typeof fetch
}

/** fetch mockado que responde com HTTP puro (sem corpo útil). */
function fetchStatus(status: number): typeof fetch {
  return vi.fn(async () => {
    return new Response("erro interno", { status })
  }) as unknown as typeof fetch
}

describe("classificarIntencaoAlteracaoLlm — vereditos SIM/NAO", () => {
  const opts = { url: URL_TESTE, model: "modelo-teste", timeoutMs: 3000 }

  it("'SIM' → sim", async () => {
    const fetchImpl = fetchResposta("SIM")
    await expect(classificarIntencaoAlteracaoLlm("bug na tela", { ...opts, fetchImpl })).resolves.toBe("sim")
  })

  it("'SIM.' (pontuação) → sim", async () => {
    const fetchImpl = fetchResposta("SIM.")
    await expect(classificarIntencaoAlteracaoLlm("bug na tela", { ...opts, fetchImpl })).resolves.toBe("sim")
  })

  it("'Não!' com acento e exclamação → nao", async () => {
    const fetchImpl = fetchResposta("Não!")
    await expect(classificarIntencaoAlteracaoLlm("como faço para ver pedidos?", { ...opts, fetchImpl })).resolves.toBe("nao")
  })

  it("'Nao' sem acento, minúsculas → nao", async () => {
    const fetchImpl = fetchResposta("nao")
    await expect(classificarIntencaoAlteracaoLlm("qual e a tabela de precos?", { ...opts, fetchImpl })).resolves.toBe("nao")
  })

  it("'sim' minúsculo → sim (case-insensitive)", async () => {
    const fetchImpl = fetchResposta("sim")
    await expect(classificarIntencaoAlteracaoLlm("parou de salvar", { ...opts, fetchImpl })).resolves.toBe("sim")
  })

  it("resposta 'Sim, encaminhe' começa com sim → sim", async () => {
    const fetchImpl = fetchResposta("Sim, encaminhe ao time.")
    await expect(classificarIntencaoAlteracaoLlm("ficou vazio o formulário", { ...opts, fetchImpl })).resolves.toBe("sim")
  })
})

describe("classificarIntencaoAlteracaoLlm — modos de falha ⇒ indisponivel (nunca lança)", () => {
  const opts = { url: URL_TESTE, model: "modelo-teste", timeoutMs: 3000 }

  it("saída fora do protocolo ('talvez') → indisponivel", async () => {
    const fetchImpl = fetchResposta("Talvez seja uma dúvida.")
    await expect(classificarIntencaoAlteracaoLlm("texto", { ...opts, fetchImpl })).resolves.toBe("indisponivel")
  })

  it("resposta sem choices → indisponivel", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ error: "modelo não encontrado" }), { status: 200 })
    }) as unknown as typeof fetch
    await expect(classificarIntencaoAlteracaoLlm("texto", { ...opts, fetchImpl })).resolves.toBe("indisponivel")
  })

  it("JSON malformado → indisponivel", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response("{não é json", { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    await expect(classificarIntencaoAlteracaoLlm("texto", { ...opts, fetchImpl })).resolves.toBe("indisponivel")
  })

  it("HTTP 500 → indisponivel", async () => {
    const fetchImpl = fetchStatus(500)
    await expect(classificarIntencaoAlteracaoLlm("texto", { ...opts, fetchImpl })).resolves.toBe("indisponivel")
  })

  it("timeout/abort (AbortSignal.timeout) → indisponivel", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
      const sinal = init?.signal
      await new Promise((_resolve, reject) => {
        sinal?.addEventListener("abort", () => reject(sinal.reason ?? new Error("abortado")), { once: true })
      })
      throw new Error("inacessível")
    }) as unknown as typeof fetch
    await expect(
      classificarIntencaoAlteracaoLlm("texto", { ...opts, timeoutMs: 20, fetchImpl }),
    ).resolves.toBe("indisponivel")
  })

  it("exceção de rede (fetch rejeita) → indisponivel", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed")
    }) as unknown as typeof fetch
    await expect(classificarIntencaoAlteracaoLlm("texto", { ...opts, fetchImpl })).resolves.toBe("indisponivel")
  })
})

describe("classificarIntencaoAlteracaoLlm — desligado / texto vazio (sem HTTP)", () => {
  const opts = { url: URL_TESTE, model: "modelo-teste", timeoutMs: 3000 }

  it("url vazia → desligado SEM invocar fetch", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(classificarIntencaoAlteracaoLlm("bug na tela", { ...opts, url: "", fetchImpl })).resolves.toBe("desligado")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("url apenas espaços → desligado SEM invocar fetch", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(classificarIntencaoAlteracaoLlm("bug na tela", { ...opts, url: "   ", fetchImpl })).resolves.toBe("desligado")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("texto vazio → nao SEM invocar fetch", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(classificarIntencaoAlteracaoLlm("", { ...opts, fetchImpl })).resolves.toBe("nao")
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe("classificarIntencaoAlteracaoLlm — corpo da requisição (stateless, sem tools)", () => {
  const opts = { url: URL_TESTE, model: "helpdesk-classifier-intencao-llm-1", timeoutMs: 3000 }

  it("POST em ${base}/chat/completions com model/messages/temperature/max_tokens e SEM 'tools'", async () => {
    let urlChamada = ""
    let corpoChamada: Record<string, unknown> | undefined
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urlChamada = String(url)
      corpoChamada = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return new Response(JSON.stringify({ choices: [{ message: { content: "SIM" } }] }), { status: 200 })
    }) as unknown as typeof fetch

    await expect(
      classificarIntencaoAlteracaoLlm("bug na tela agente do pedido", { ...opts, fetchImpl }),
    ).resolves.toBe("sim")

    expect(urlChamada).toBe(`${URL_TESTE}/chat/completions`)
    expect(corpoChamada?.model).toBe("helpdesk-classifier-intencao-llm-1")
    expect(corpoChamada?.temperature).toBe(0)
    // 64 (era 8 em 1258): modelos raciocinadores truncavam com content vazio.
    expect(corpoChamada?.max_tokens).toBe(64)
    expect(corpoChamada).not.toHaveProperty("tools")
    const mensagens = corpoChamada?.messages as Array<{ role: string; content: string }>
    expect(mensagens).toHaveLength(1)
    expect(mensagens[0]?.role).toBe("user")
    expect(mensagens[0]?.content).toContain(PROMPT_CLASSIFICADOR_INTENCAO)
    expect(mensagens[0]?.content).toContain("bug na tela agente do pedido")
    // Sem persona de atendimento: o corpo não menciona papéis/personas.
    expect(mensagens[0]?.content?.toLowerCase()).not.toContain("persona")
    expect(mensagens[0]?.content?.toLowerCase()).not.toContain("system")
  })

  it("trunca o texto do usuário a 1500 chars", async () => {
    let conteudo = ""
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const corpo = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> }
      conteudo = corpo.messages[0]?.content ?? ""
      return new Response(JSON.stringify({ choices: [{ message: { content: "NAO" } }] }), { status: 200 })
    }) as unknown as typeof fetch

    const textoLongo = "x".repeat(2000)
    await expect(classificarIntencaoAlteracaoLlm(textoLongo, { ...opts, fetchImpl })).resolves.toBe("nao")
    // O conteúdo carrega o prompt fixo + o texto truncado — nunca os 2000 chars.
    expect(conteudo).toContain("x".repeat(1500))
    expect(conteudo).not.toContain("x".repeat(1501))
  })

  it("URL base já com /chat/completions não duplica o sufixo", async () => {
    let urlChamada = ""
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      urlChamada = String(url)
      return new Response(JSON.stringify({ choices: [{ message: { content: "SIM" } }] }), { status: 200 })
    }) as unknown as typeof fetch

    await expect(
      classificarIntencaoAlteracaoLlm("deu erro", { ...opts, url: `${URL_TESTE}/chat/completions`, fetchImpl }),
    ).resolves.toBe("sim")
    expect(urlChamada).toBe(`${URL_TESTE}/chat/completions`)
  })
})
