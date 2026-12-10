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
})
