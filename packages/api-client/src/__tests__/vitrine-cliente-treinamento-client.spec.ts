/**
 * VitrineClienteTreinamentoClient (tarefa "Ambiente Administrativo do
 * Cliente", subtarefa 5).
 *
 * Prova o contrato de transporte das quatro rotas self-service do
 * treinamento (`/vitrine/cliente/treinamentos[...]`, todas `auth: "access"`):
 * - request de texto validado LOCALMENTE contra o DTO strict (vazio/limite
 *   nunca viram requisição; `pedidoId` não existe na superfície);
 * - upload sai como multipart com UM campo `arquivo` — sem filtro de
 *   extensão no transporte (a autoridade é o backend), e a rejeição 400 do
 *   servidor (pdf contornando a UI) chega como `ApiClientError` com a
 *   mensagem canônica;
 * - resposta fora do contrato zod vira `ApiClientError` INVALID_RESPONSE —
 *   a UI nunca recebe dado inventado.
 */
import { describe, expect, it, vi } from "vitest"
import { ApiClientError } from "../errors"
import { VitrineClienteTreinamentoClient } from "../vitrine-cliente-treinamento-client"
import { VITRINE_TEXTO_LIVRE_MAX_CHARS } from "@biblioteca-global/shared"

const RESPOSTA_VAZIA = { itens: [] }
const MENSAGEM_TXT_ONLY =
  "Tipo de arquivo não permitido. Aceito: TXT (texto puro, extensão .txt)."

function clienteCom(request: ReturnType<typeof vi.fn>) {
  return new VitrineClienteTreinamentoClient({ request } as never)
}

describe("VitrineClienteTreinamentoClient.listar", () => {
  it("usa GET /vitrine/cliente/treinamentos com token de acesso", async () => {
    const request = vi.fn().mockResolvedValue(RESPOSTA_VAZIA)
    await expect(clienteCom(request).listar()).resolves.toEqual(RESPOSTA_VAZIA)
    expect(request).toHaveBeenCalledWith("GET", "/vitrine/cliente/treinamentos", {
      auth: "access",
    })
  })

  it("resposta fora do contrato vira INVALID_RESPONSE (nunca dado inventado)", async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ itens: [{ id: 1 }] }) // shape incompleto
    await expect(clienteCom(request).listar()).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })
})

describe("VitrineClienteTreinamentoClient.criarTexto", () => {
  it("usa POST com body restrito a { conteudo } (DTO strict)", async () => {
    const request = vi.fn().mockResolvedValue(RESPOSTA_VAZIA)
    await clienteCom(request).criarTexto("  horário 9h às 18h  ")
    expect(request).toHaveBeenCalledWith("POST", "/vitrine/cliente/treinamentos", {
      body: { conteudo: "horário 9h às 18h" },
      auth: "access",
    })
  })

  it("texto vazio é barrado ANTES de sair (nenhuma requisição)", async () => {
    const request = vi.fn()
    await expect(clienteCom(request).criarTexto("   ")).rejects.toMatchObject({
      status: 400,
      code: "INVALID_REQUEST",
    })
    expect(request).not.toHaveBeenCalled()
  })

  it("limite de caracteres espelha o backend e barra localmente", async () => {
    const request = vi.fn()
    await expect(
      clienteCom(request).criarTexto("x".repeat(VITRINE_TEXTO_LIVRE_MAX_CHARS + 1)),
    ).rejects.toBeInstanceOf(ApiClientError)
    expect(request).not.toHaveBeenCalled()
  })

  it("lista confirmada do servidor é devolvida validada", async () => {
    const resposta = {
      itens: [
        {
          id: 3,
          pedidoId: 77,
          tipoConteudo: "texto_livre",
          conteudo: "regra nova",
          nomeOriginal: null,
          statusSync: "pendente",
          createdAt: "2026-12-10T12:00:00.000Z",
        },
      ],
    }
    const request = vi.fn().mockResolvedValue(resposta)
    await expect(clienteCom(request).criarTexto("regra nova")).resolves.toEqual(resposta)
  })
})

describe("VitrineClienteTreinamentoClient.criarUpload", () => {
  it("monta multipart com UM campo `arquivo` e auth access (sem Content-Type manual)", async () => {
    const request = vi.fn().mockResolvedValue(RESPOSTA_VAZIA)
    const arquivo = new File(["conteúdo do arquivo"], "notas.txt", {
      type: "text/plain",
    })
    await clienteCom(request).criarUpload(arquivo)

    expect(request).toHaveBeenCalledTimes(1)
    const [method, path, opts] = request.mock.calls[0] as [
      string,
      string,
      { body: FormData; auth: string },
    ]
    expect(method).toBe("POST")
    expect(path).toBe("/vitrine/cliente/treinamentos/upload")
    expect(opts.auth).toBe("access")
    expect(opts.body).toBeInstanceOf(FormData)
    const enviado = opts.body.get("arquivo")
    expect(enviado).toBeInstanceOf(File)
    expect((enviado as File).name).toBe("notas.txt")
  })

  it("rejeição server-side de não-.txt (UI contornada) propaga a mensagem canônica", async () => {
    const request = vi
      .fn()
      .mockRejectedValue(new ApiClientError(400, "HTTP_400", MENSAGEM_TXT_ONLY))
    const pdf = new File(["%PDF"], "contrato.pdf", { type: "application/pdf" })
    // O transporte NÃO filtra extensão (autoridade é o backend): a requisição
    // sai e o 400 do servidor volta como ApiClientError com a mensagem clara.
    await expect(clienteCom(request).criarUpload(pdf)).rejects.toMatchObject({
      status: 400,
      message: MENSAGEM_TXT_ONLY,
    })
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe("VitrineClienteTreinamentoClient.sincronizar", () => {
  it("usa POST /sincronizar sem body e devolve a lista com status final", async () => {
    const resposta = {
      itens: [
        {
          id: 1,
          pedidoId: 77,
          tipoConteudo: "txt",
          conteudo: "texto extraído",
          nomeOriginal: "notas.txt",
          statusSync: "sincronizado",
          createdAt: "2026-12-10T12:00:00.000Z",
        },
      ],
    }
    const request = vi.fn().mockResolvedValue(resposta)
    await expect(clienteCom(request).sincronizar()).resolves.toEqual(resposta)
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/vitrine/cliente/treinamentos/sincronizar",
      { auth: "access" },
    )
  })
})
