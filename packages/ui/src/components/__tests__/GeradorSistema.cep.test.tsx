// @vitest-environment jsdom
/**
 * GeradorSistema — liga o `cepLookup` do runtime (injetado por apps/web via
 * ProjectContext, conectado ao CepClient do api-client) ao DynamicForm do
 * formulário de cadastro/edição (task-p18-1315, subtarefa 3).
 *
 * Réplica da declaração dos campos de endereço/CEP do nicapetshop
 * (projects/nicapetshop/schema.ts): endereco, numero, bairro, cidade, estado
 * e cep (mask+validator "cep"). O lookup é injetado como função pura — a UI
 * continua sem HTTP; o transporte (ViaCEP) pertence ao api-client.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"
import { ThemeProvider, createTheme } from "@mui/material/styles"
import GeradorSistema from "../GeradorSistema"
import type { GeradorSistemaRuntime } from "../../types"
import type { CadastroDataSource } from "@biblioteca-global/shared"
import type { CepLookupResult } from "../../utils/cepLookup"

// vitest roda com globals:false — sem auto-cleanup do RTL.
afterEach(cleanup)

const config: GeradorSistemaConfig = {
  app: { name: "NicaPetShop Demo", logo: "dashboard" },
  groups: [
    {
      id: "cadastros",
      label: "Cadastros",
      items: [
        {
          id: "clientes-list",
          label: "Clientes",
          path: "/clientes",
          icon: "table",
          screen: {
            kind: "cadastro",
            resource: "cliente",
            title: "Clientes",
            // Réplica dos campos de endereço do cliente nicapetshop.
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, fullWidth: true },
              { name: "telefone", label: "Telefone", type: "text", mask: "telefone", validator: "telefone" },
              { name: "email", label: "E-mail", type: "email", fullWidth: true },
              { name: "endereco", label: "Endereço", type: "text", fullWidth: true },
              { name: "numero", label: "Número", type: "text" },
              { name: "bairro", label: "Bairro", type: "text" },
              { name: "cidade", label: "Cidade", type: "text" },
              { name: "estado", label: "Estado", type: "text", maxLength: 2 },
              { name: "cep", label: "CEP", type: "text", mask: "cep", validator: "cep" },
              { name: "observacoes", label: "Observações", type: "textarea", fullWidth: true },
            ],
          },
        },
      ],
    },
  ],
}

function dataSourceFake(
  rows: Array<Record<string, string | number | boolean>> = [],
): CadastroDataSource<Record<string, unknown>> {
  return {
    list: async () => rows,
    create: async (values) => ({ id: rows.length + 1, ...values }),
    update: async (row, values) => ({ ...row, ...values }),
    remove: async () => undefined,
    getRowId: (row) => Number(row.id),
  }
}

function renderClientes(runtime: Partial<GeradorSistemaRuntime> = {}, rows: Array<Record<string, string | number | boolean>> = []) {
  return render(
    <ThemeProvider theme={createTheme()}>
      <GeradorSistema
        config={config}
        runtime={{
          getDataSource: () => dataSourceFake(rows),
          ...runtime,
        }}
      />
    </ThemeProvider>,
  )
}

/** Abre o formulário de novo registro (botão "Novo registro"). */
async function abrirNovoFormulario(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /Novo registro/i }))
  // Aguarda o dialog montar o formulário.
  await screen.findByLabelText(/Nome/)
}

const resultadoViaCep: CepLookupResult = {
  endereco: "Rua das Flores",
  bairro: "Centro",
  cidade: "São Paulo",
  estado: "SP",
}

const flushBusca = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe("GeradorSistema — cepLookup do runtime ligado ao DynamicForm (task-p18-1315)", () => {
  it("CEP válido digita preenchendo endereco/bairro/cidade/estado; numero permanece manual", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockResolvedValue(resultadoViaCep)
    renderClientes({ cepLookup })
    await abrirNovoFormulario(user)

    await user.type(screen.getByLabelText(/CEP/), "01310100")

    await waitFor(() => expect(cepLookup).toHaveBeenCalledWith("01310100"))
    await flushBusca()

    expect((screen.getByLabelText(/Endereço/) as HTMLInputElement).value).toBe("Rua das Flores")
    expect((screen.getByLabelText(/Bairro/) as HTMLInputElement).value).toBe("Centro")
    expect((screen.getByLabelText(/Cidade/) as HTMLInputElement).value).toBe("São Paulo")
    expect((screen.getByLabelText(/Estado/) as HTMLInputElement).value).toBe("SP")
    // Regra (d): numero e observacoes nunca tocados.
    expect((screen.getByLabelText(/Número/) as HTMLInputElement).value).toBe("")
    expect(screen.getByLabelText(/Observações/)).toHaveValue("")
  })

  it("CEP inexistente (lookup null) mantém campos vazios e editáveis", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockResolvedValue(null)
    renderClientes({ cepLookup })
    await abrirNovoFormulario(user)

    await user.type(screen.getByLabelText(/CEP/), "99999999")
    await waitFor(() => expect(cepLookup).toHaveBeenCalled())
    await flushBusca()

    expect((screen.getByLabelText(/Endereço/) as HTMLInputElement).value).toBe("")
    // Campos seguem editáveis manualmente.
    await user.type(screen.getByLabelText(/Endereço/) as HTMLInputElement, "Rua Manual")
    expect((screen.getByLabelText(/Endereço/) as HTMLInputElement).value).toBe("Rua Manual")
  })

  it("edição com dados prévios: sobrescrita exige confirmação via diálogo", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockResolvedValue(resultadoViaCep)
    renderClientes({ cepLookup }, [
      { id: 1, nome: "Ana", endereco: "Rua Antiga", bairro: "Bairro Antigo", cidade: "", estado: "", cep: "01310-100" },
    ])

    // Abre a edição do registro existente.
    await user.click(await screen.findByRole("button", { name: /Editar/i }))
    await screen.findByLabelText(/Nome/)

    await user.type(screen.getByLabelText(/CEP/), "20040020")
    await waitFor(() => expect(cepLookup).toHaveBeenCalledTimes(1))
    await flushBusca()

    // O diálogo de confirmação para os campos já preenchidos aparece.
    const botaoSobrescrever = await screen.findByRole("button", { name: /Sobrescrever/ })
    void botaoSobrescrever

    // Sem confirmação: valores prévios preservados (o diálogo ainda está
    // aberto — o título "Endereço já preenchido" colide com o label do
    // formulário; o formulário vem primeiro no DOM → getAll[0]).
    expect((screen.getAllByLabelText(/Endereço/)[0] as HTMLInputElement).value).toBe("Rua Antiga")
    // Com a busca ainda não confirmada, campos vazios (cidade/estado) não são
    // preenchidos — sobrescrita parcial só acontece após o "Sobrescrever".

    await user.click(botaoSobrescrever)
    await waitFor(() =>
      expect((screen.getAllByLabelText(/Endereço/)[0] as HTMLInputElement).value).toBe("Rua das Flores"),
    )
    expect((screen.getAllByLabelText(/Bairro/)[0] as HTMLInputElement).value).toBe("Centro")
  })

  it("sem cepLookup no runtime: digitar CEP não dispara busca nem preenche nada", async () => {
    const user = userEvent.setup()
    renderClientes({})
    await abrirNovoFormulario(user)

    await user.type(screen.getByLabelText(/CEP/), "01310100")
    await flushBusca()

    expect((screen.getByLabelText(/Endereço/) as HTMLInputElement).value).toBe("")
  })
})
