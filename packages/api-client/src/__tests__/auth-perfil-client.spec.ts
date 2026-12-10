/**
 * AuthClient — self-service «Meus Dados» (tarefa "Ambiente Administrativo do
 * Cliente", subtarefa 3).
 *
 * Prova o contrato de transporte: GET/PATCH `/auth/perfil` com o access
 * token do projeto e body restrito à whitelist do DTO strict (nome/telefone/
 * email) — sem cpf/senha/perfil/id, que não existem na superfície.
 */
import { describe, expect, it, vi } from "vitest"
import type { PerfilProprioResponse } from "@biblioteca-global/shared"
import { AuthClient } from "../auth-client"

const perfil: PerfilProprioResponse = {
  nome: "Ana Souza",
  username: null,
  email: "ana@exemplo.com",
  telefone: "(11) 97777-1234",
  cpf: "***.456.789-**",
  createdAt: new Date("2026-12-01T12:00:00.000Z"),
  temSenha: true,
}

describe("AuthClient.getPerfil", () => {
  it("usa GET /auth/perfil com token de acesso e devolve o perfil", async () => {
    const request = vi.fn().mockResolvedValue(perfil)
    const client = new AuthClient({ request } as never)

    await expect(client.getPerfil()).resolves.toEqual(perfil)
    expect(request).toHaveBeenCalledWith("GET", "/auth/perfil", {
      auth: "access",
    })
  })
})

describe("AuthClient.updatePerfil", () => {
  it("usa PATCH /auth/perfil enviando apenas a whitelist do DTO strict", async () => {
    const atualizado: PerfilProprioResponse = { ...perfil, nome: "Ana S. Pinto" }
    const request = vi.fn().mockResolvedValue(atualizado)
    const client = new AuthClient({ request } as never)

    await expect(
      client.updatePerfil({ nome: "Ana S. Pinto", email: "ana.pinto@exemplo.com" }),
    ).resolves.toEqual(atualizado)
    expect(request).toHaveBeenCalledWith("PATCH", "/auth/perfil", {
      body: { nome: "Ana S. Pinto", email: "ana.pinto@exemplo.com" },
      auth: "access",
    })
  })

  it("omite telefone vazio sem inventar campo (patch parcial)", async () => {
    const request = vi.fn().mockResolvedValue(perfil)
    const client = new AuthClient({ request } as never)

    await client.updatePerfil({ nome: "Ana" })
    expect(request).toHaveBeenCalledWith(
      "PATCH",
      "/auth/perfil",
      expect.objectContaining({ body: { nome: "Ana" } }),
    )
    const body = request.mock.calls[0]?.[2] as { body: Record<string, unknown> }
    expect(body.body).not.toHaveProperty("cpf")
    expect(body.body).not.toHaveProperty("telefone")
  })

  it("devolve temSenha:false para conta provisionada sem senha (contrato)", async () => {
    const semSenha: PerfilProprioResponse = { ...perfil, temSenha: false }
    const request = vi.fn().mockResolvedValue(semSenha)
    const client = new AuthClient({ request } as never)

    await expect(client.getPerfil()).resolves.toMatchObject({ temSenha: false })
  })
})

describe("AuthClient.resetPassword", () => {
  it("usa POST /auth/reset-password com access token e body só codigo/novaSenha", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true })
    const client = new AuthClient({ request } as never)

    await expect(
      client.resetPassword({ codigo: "123456", novaSenha: "nova-senha-123" }),
    ).resolves.toEqual({ ok: true })
    expect(request).toHaveBeenCalledWith("POST", "/auth/reset-password", {
      body: { codigo: "123456", novaSenha: "nova-senha-123" },
      auth: "access",
    })
    // Nada de e-mail/usuarioId no transporte — destinatário é o sub do token.
    const body = request.mock.calls[0]?.[2] as { body: Record<string, unknown> }
    expect(body.body).not.toHaveProperty("email")
    expect(body.body).not.toHaveProperty("usuarioId")
  })
})
