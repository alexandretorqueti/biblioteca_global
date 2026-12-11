// @vitest-environment node
/**
 * Auto-cura do agente ausente no console durante a escrita de arquivos de
 * contexto (task-p16-1271 — subtarefa 2).
 *
 * Cenário real: o agente foi removido do OpenClaw Console após a entrega
 * (ou o agentId gravado ficou órfão). O PUT /api/agents/:id/files responde
 * então com o erro do gateway — `INVALID_REQUEST` + «unknown agent id»
 * (que o console repassa como HTTP 500 com o código no corpo). Com
 * contexto de recriação, o serviço deve: recriar pelo nome canônico
 * (idempotente por nome, payload do worker), re-executar o PUT UMA vez,
 * e — só quando o id mudou — avisar o chamador (`aoRecriar`) para
 * persistir a coluna `openclaw_agente_id`. Recriação ou re-tentativa
 * falhando → erro claro, sem swallow.
 *
 * Tudo com transporte/fetch fake — nenhuma rede real.
 */
import { describe, expect, it, vi } from "vitest"
import type { ConfigService } from "@nestjs/config"
import { EnvService } from "../../../config/env.service"
import { HttpOpenClawConsoleTransporte } from "../provisionamento.bridge"
import { VitrineProvisionamentoService } from "../provisionamento.service"
import {
  OPENCLAW_CONSOLE_TRANSPORTE,
  OpenClawConsoleError,
  erroAgenteAusenteNoConsole,
  type OpenClawConsoleTransporte,
} from "../provisionamento.tipos"
import type { ArquivosContexto, CriarAgenteRequest } from "../provisionamento.contratos"

const VARS_BASE: Record<string, string | undefined> = {
  OPENCLAW_CONSOLE_URL: "http://console.local",
  OPENCLAW_CONSOLE_TOKEN: "",
  VITRINE_AGENTE_WORKSPACE_ROOT: "/data/agentes",
  VITRINE_AGENTE_MODEL: "modelo-do-env",
}

function criarEnv(vars: Record<string, string | undefined> = VARS_BASE): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

/** Erro EXATO que a bridge produz para «unknown agent id» do gateway. */
function erroAgenteDesconhecido(): OpenClawConsoleError {
  return new OpenClawConsoleError({
    classe: "transitoria",
    motivo: "http",
    mensagem: "OpenClaw Console respondeu HTTP 500 em /api/agents/ag-velho/files",
    status: 500,
    codigo: "INVALID_REQUEST",
    mensagemConsole: "unknown agent id",
  })
}

const RESPOSTA_PUT_OK = {
  ok: true,
  agentId: "ag-novo",
  workspace: "/data/agentes/vitrine-ia/pedido-10",
  files: [{ name: "SOUL.md", missing: false, content: "oi" }],
}

const ARQUIVOS = [{ nome: "SOUL.md", conteudo: "oi" }]

function fakeTransporte() {
  return {
    listarAgentes: vi.fn<() => Promise<unknown>>().mockResolvedValue({ agents: [] }),
    criarAgente: vi
      .fn<(body: CriarAgenteRequest) => Promise<unknown>>()
      .mockResolvedValue({ ok: true, agentId: "ag-novo" }),
    escreverArquivosContexto: vi
      .fn<(agentId: string, files: ArquivosContexto) => Promise<unknown>>(),
  }
}

function montarServico(
  fake: ReturnType<typeof fakeTransporte>,
): VitrineProvisionamentoService {
  return new VitrineProvisionamentoService(
    criarEnv(),
    fake as unknown as OpenClawConsoleTransporte,
  )
}

const RECRICAO_BASE = {
  nome: "vitrine-pedido-10",
  subcaminho: "vitrine-ia/pedido-10",
}

describe("escreverArquivosContexto — auto-cura do agente ausente (subtarefa 2/1271)", () => {
  it("unknown agent id → recria pelo nome canônico → re-tenta o PUT uma vez com o id novo → persiste via aoRecriar", async () => {
    const fake = fakeTransporte()
    fake.escreverArquivosContexto
      .mockRejectedValueOnce(erroAgenteDesconhecido())
      .mockResolvedValueOnce(RESPOSTA_PUT_OK)
    const aoRecriar = vi.fn<(novoAgentId: string) => Promise<void>>(async () => undefined)
    const servico = montarServico(fake)

    const resposta = await servico.escreverArquivosContexto({
      agentId: "ag-velho",
      arquivos: ARQUIVOS,
      recriacao: { ...RECRICAO_BASE, aoRecriar },
    })

    expect(resposta).toMatchObject({ ok: true, agentId: "ag-novo" })
    // PUT re-executado UMA única vez, com o id devolvido pela recriação.
    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(2)
    expect(fake.escreverArquivosContexto.mock.calls[1]?.[0]).toBe("ag-novo")
    // Payload canônico do worker: nome do pedido + workspace do pedido + model do env.
    expect(fake.listarAgentes).toHaveBeenCalledTimes(1)
    expect(fake.criarAgente).toHaveBeenCalledTimes(1)
    expect(fake.criarAgente.mock.calls[0]?.[0]).toEqual<CriarAgenteRequest>({
      name: "vitrine-pedido-10",
      workspace: "/data/agentes/vitrine-ia/pedido-10",
      model: "modelo-do-env",
    })
    // Id diferente do gravado → callback chamado exatamente uma vez, com o id novo.
    expect(aoRecriar).toHaveBeenCalledTimes(1)
    expect(aoRecriar).toHaveBeenCalledWith("ag-novo")
  })

  it("emoji informado viaja no POST de recriação (paridade com o worker)", async () => {
    const fake = fakeTransporte()
    fake.escreverArquivosContexto
      .mockRejectedValueOnce(erroAgenteDesconhecido())
      .mockResolvedValueOnce(RESPOSTA_PUT_OK)
    const servico = montarServico(fake)

    await servico.escreverArquivosContexto({
      agentId: "ag-velho",
      arquivos: ARQUIVOS,
      recriacao: { ...RECRICAO_BASE, emoji: "🍕" },
    })

    expect(fake.criarAgente.mock.calls[0]?.[0]).toMatchObject({ emoji: "🍕" })
  })

  it("dedupe por nome devolve o MESMO agentId gravado → re-tenta o PUT mas nenhuma escrita supérflua (sem aoRecriar)", async () => {
    const fake = fakeTransporte()
    fake.listarAgentes.mockResolvedValue({
      agents: [{ id: "ag-velho", name: "vitrine-pedido-10", status: "online", isDefault: false }],
    })
    fake.escreverArquivosContexto
      .mockRejectedValueOnce(erroAgenteDesconhecido())
      .mockResolvedValueOnce({ ...RESPOSTA_PUT_OK, agentId: "ag-velho" })
    const aoRecriar = vi.fn<(novoAgentId: string) => Promise<void>>(async () => undefined)
    const servico = montarServico(fake)

    const resposta = await servico.escreverArquivosContexto({
      agentId: "ag-velho",
      arquivos: ARQUIVOS,
      recriacao: { ...RECRICAO_BASE, aoRecriar },
    })

    expect(resposta.agentId).toBe("ag-velho")
    expect(fake.criarAgente).not.toHaveBeenCalled() // dedupe achou pelo nome: nenhum POST
    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(2)
    expect(aoRecriar).not.toHaveBeenCalled()
  })

  it("caminho feliz (PUT OK de primeira): NENHUM GET/POST /api/agents — zero regressão", async () => {
    const fake = fakeTransporte()
    fake.escreverArquivosContexto.mockResolvedValue(RESPOSTA_PUT_OK)
    const aoRecriar = vi.fn<(novoAgentId: string) => Promise<void>>(async () => undefined)
    const servico = montarServico(fake)

    await servico.escreverArquivosContexto({
      agentId: "ag-novo",
      arquivos: ARQUIVOS,
      recriacao: { ...RECRICAO_BASE, aoRecriar },
    })

    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(1)
    expect(fake.listarAgentes).not.toHaveBeenCalled()
    expect(fake.criarAgente).not.toHaveBeenCalled()
    expect(aoRecriar).not.toHaveBeenCalled()
  })

  it("recriação falha (POST rejeitado) → erro claro citando a recriação, PUT não é re-tentado", async () => {
    const fake = fakeTransporte()
    fake.escreverArquivosContexto.mockRejectedValueOnce(erroAgenteDesconhecido())
    fake.criarAgente.mockRejectedValueOnce(
      new OpenClawConsoleError({
        classe: "permanente",
        motivo: "http",
        mensagem: "OpenClaw Console respondeu HTTP 400 em /api/agents",
        status: 400,
        codigo: "INVALID_WORKSPACE_PATH",
      }),
    )
    const aoRecriar = vi.fn<(novoAgentId: string) => Promise<void>>(async () => undefined)
    const servico = montarServico(fake)

    const erro = await servico
      .escreverArquivosContexto({
        agentId: "ag-velho",
        arquivos: ARQUIVOS,
        recriacao: { ...RECRICAO_BASE, aoRecriar },
      })
      .catch((e: unknown) => e)

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "http", status: 400 })
    expect((erro as Error).message).toContain('recriar o agente "vitrine-pedido-10"')
    expect((erro as Error).cause).toBeInstanceOf(OpenClawConsoleError)
    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(1) // nenhum re-tentativo
    expect(aoRecriar).not.toHaveBeenCalled()
  })

  it("segundo PUT falha → erro claro citando a recriação e o id novo, preservando a classificação da causa", async () => {
    const fake = fakeTransporte()
    fake.escreverArquivosContexto
      .mockRejectedValueOnce(erroAgenteDesconhecido())
      .mockRejectedValueOnce(
        new OpenClawConsoleError({
          classe: "transitoria",
          motivo: "rede",
          mensagem: "Falha de rede ao contatar o OpenClaw Console (/api/agents/ag-novo/files)",
        }),
      )
    const servico = montarServico(fake)

    const erro = await servico
      .escreverArquivosContexto({ agentId: "ag-velho", arquivos: ARQUIVOS, recriacao: RECRICAO_BASE })
      .catch((e: unknown) => e)

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "transitoria", motivo: "rede" })
    expect((erro as Error).message).toContain("mesmo após recriar o agente")
    expect((erro as Error).message).toContain("ag-novo")
    // Uma recriação, dois PUTs no total (nunca mais que um re-tentativo).
    expect(fake.criarAgente).toHaveBeenCalledTimes(1)
    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(2)
  })

  it("falha que NÃO é agente ausente (unsupported file) propaga intacta, sem recriação", async () => {
    const fake = fakeTransporte()
    const original = new OpenClawConsoleError({
      classe: "permanente",
      motivo: "http",
      mensagem: "OpenClaw Console respondeu HTTP 500 em /api/agents/ag-velho/files",
      status: 500,
      codigo: "INVALID_REQUEST",
      mensagemConsole: 'unsupported file "NOTAS.md"',
    })
    fake.escreverArquivosContexto.mockRejectedValueOnce(original)
    const servico = montarServico(fake)

    const erro = await servico
      .escreverArquivosContexto({ agentId: "ag-velho", arquivos: ARQUIVOS, recriacao: RECRICAO_BASE })
      .catch((e: unknown) => e)

    expect(erro).toBe(original)
    expect(fake.listarAgentes).not.toHaveBeenCalled()
    expect(fake.criarAgente).not.toHaveBeenCalled()
    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(1)
  })

  it("sem contexto de recriação → comportamento histórico: erro propaga, nenhum GET/POST", async () => {
    const fake = fakeTransporte()
    const original = erroAgenteDesconhecido()
    fake.escreverArquivosContexto.mockRejectedValueOnce(original)
    const servico = montarServico(fake)

    const erro = await servico
      .escreverArquivosContexto({ agentId: "ag-velho", arquivos: ARQUIVOS })
      .catch((e: unknown) => e)

    expect(erro).toBe(original)
    expect(fake.listarAgentes).not.toHaveBeenCalled()
    expect(fake.criarAgente).not.toHaveBeenCalled()
    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(1)
  })

  it("falha de contrato local (nome fora do enum) não dispara recriação mesmo com contexto", async () => {
    const fake = fakeTransporte()
    const servico = montarServico(fake)

    const erro = await servico
      .escreverArquivosContexto({
        agentId: "ag-velho",
        arquivos: [{ nome: "NOTAS.md", conteudo: "x" }],
        recriacao: RECRICAO_BASE,
      })
      .catch((e: unknown) => e)

    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(fake.escreverArquivosContexto).not.toHaveBeenCalled()
    expect(fake.criarAgente).not.toHaveBeenCalled()
  })
})

describe("pipeline bridge → serviço (stub HTTP do console, aceite 「unknown agent id」 real)", () => {
  it("PUT 500 {error:{code:INVALID_REQUEST,message:'unknown agent id'}} → POST cria → PUT re-tentado → sincroniza", async () => {
    const chamadas: Array<{ method: string; url: string }> = []
    const fetchMock = vi.fn(async (url: string, init: { method?: string }) => {
      const method = init.method ?? "GET"
      chamadas.push({ method, url })
      if (method === "PUT" && url.includes("/agents/ag-velho/files")) {
        return {
          ok: false,
          status: 500,
          text: async () => JSON.stringify({ error: { code: "INVALID_REQUEST", message: "unknown agent id" } }),
        }
      }
      if (method === "GET" && url.endsWith("/api/agents")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ agents: [] }) }
      }
      if (method === "POST" && url.endsWith("/api/agents")) {
        return { ok: true, status: 201, text: async () => JSON.stringify({ ok: true, agentId: "ag-novo" }) }
      }
      if (method === "PUT" && url.includes("/agents/ag-novo/files")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ok: true,
              agentId: "ag-novo",
              workspace: "/data/agentes/vitrine-ia/pedido-10",
              files: [{ name: "SOUL.md", missing: false }],
            }),
        }
      }
      throw new Error(`chamada inesperada ao stub: ${method} ${url}`)
    })
    vi.stubGlobal("fetch", fetchMock)
    try {
      const transporte = new HttpOpenClawConsoleTransporte(criarEnv())
      // sanidade da classificação na origem (bridge preserva a mensagem do corpo):
      const erroBridge = await transporte
        .escreverArquivosContexto("ag-velho", [{ name: "SOUL.md", content: "oi" }])
        .catch((e: unknown) => e)
      expect(erroBridge).toBeInstanceOf(OpenClawConsoleError)
      expect((erroBridge as OpenClawConsoleError).mensagemConsole).toBe("unknown agent id")
      expect(erroAgenteAusenteNoConsole(erroBridge)).toBe(true)

      const aoRecriar = vi.fn<(novoAgentId: string) => Promise<void>>(async () => undefined)
      const servico = new VitrineProvisionamentoService(criarEnv(), transporte)
      const resposta = await servico.escreverArquivosContexto({
        agentId: "ag-velho",
        arquivos: ARQUIVOS,
        recriacao: { ...RECRICAO_BASE, aoRecriar },
      })

      expect(resposta).toMatchObject({ ok: true, agentId: "ag-novo" })
      expect(aoRecriar).toHaveBeenCalledWith("ag-novo")
      // Ordem exata: PUT(velho) → PUT(velho, sanidade) → GET → POST → PUT(novo).
      const metodos = chamadas.map((c) => `${c.method} ${c.url.endsWith("/api/agents") ? c.url : c.url.split("/api/")[1]}`)
      expect(metodos.filter((m) => m.startsWith("POST"))).toHaveLength(1)
      expect(metodos.some((m) => m.startsWith("PUT") && m.includes("ag-novo"))).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("erroAgenteAusenteNoConsole (predicado da classificação)", () => {
  const http = (params: Partial<OpenClawConsoleError> & { mensagemConsole?: string }) =>
    new OpenClawConsoleError({
      classe: "transitoria",
      motivo: "http",
      mensagem: "bridge",
      ...params,
    })

  it("500 + INVALID_REQUEST + 「unknown agent id」 → true (formato real do gateway)", () => {
    expect(
      erroAgenteAusenteNoConsole(http({ status: 500, codigo: "INVALID_REQUEST", mensagemConsole: "unknown agent id" })),
    ).toBe(true)
  })

  it('「agent "x" not found」 → true', () => {
    expect(erroAgenteAusenteNoConsole(http({ status: 500, codigo: "INVALID_REQUEST", mensagemConsole: 'agent "abc" not found' }))).toBe(true)
  })

  it("404 em rota de agente → true", () => {
    expect(erroAgenteAusenteNoConsole(http({ status: 404 }))).toBe(true)
  })

  it("NOT_FOUND/AGENT_NOT_FOUND no código → true", () => {
    expect(erroAgenteAusenteNoConsole(http({ status: 500, codigo: "NOT_FOUND" }))).toBe(true)
    expect(erroAgenteAusenteNoConsole(http({ status: 500, codigo: "AGENT_NOT_FOUND" }))).toBe(true)
  })

  it("INVALID_REQUEST sem mensagem útil ou de outro assunto → false", () => {
    expect(erroAgenteAusenteNoConsole(http({ status: 500, codigo: "INVALID_REQUEST" }))).toBe(false)
    expect(
      erroAgenteAusenteNoConsole(http({ status: 500, codigo: "INVALID_REQUEST", mensagemConsole: 'unsupported file "X"' })),
    ).toBe(false)
  })

  it("motivo não-http (rede/timeout/contrato) e erros comuns → false", () => {
    expect(
      erroAgenteAusenteNoConsole(
        new OpenClawConsoleError({ classe: "transitoria", motivo: "rede", mensagem: "rede", mensagemConsole: "unknown agent id" }),
      ),
    ).toBe(false)
    expect(
      erroAgenteAusenteNoConsole(
        new OpenClawConsoleError({ classe: "permanente", motivo: "contrato", mensagem: "contrato" }),
      ),
    ).toBe(false)
    expect(erroAgenteAusenteNoConsole(new Error("unknown agent id"))).toBe(false)
    expect(erroAgenteAusenteNoConsole(undefined)).toBe(false)
  })
})

/** O token de DI continua exportado (módus operandi do módulo não muda). */
it("token de DI permanece o mesmo símbolo do módulo", () => {
  expect(typeof OPENCLAW_CONSOLE_TRANSPORTE).toBe("symbol")
})
