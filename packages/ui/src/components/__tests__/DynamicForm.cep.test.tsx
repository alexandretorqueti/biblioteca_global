// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import DynamicForm from "../DynamicForm"
import type { DynamicField } from "../../types"
import type { CepLookupResult } from "../../utils/cepLookup"

// vitest roda com globals:false — sem auto-cleanup do RTL.
afterEach(cleanup)

/**
 * Réplica da declaração dos campos de endereço/CEP do nicapetshop
 * (projects/nicapetshop/schema.ts): logradouro, bairro, cidade, uf, cep
 * (mask+validator "cep"), numero e observacoes — campos que NUNCA podem ser
 * tocados pelo auto-preenchimento (regra d).
 */
const campoCep: DynamicField = {
  name: "cep",
  label: "CEP",
  type: "text",
  mask: "cep",
  validator: "cep",
}
const camposEndereco: DynamicField[] = [
  { name: "logradouro", label: "Logradouro", type: "text" },
  { name: "bairro", label: "Bairro", type: "text" },
  { name: "cidade", label: "Cidade", type: "text" },
  { name: "uf", label: "UF", type: "text" },
  campoCep,
  { name: "numero", label: "Número", type: "text" },
  { name: "observacoes", label: "Observações", type: "textarea" },
]

const resultadoViaCep: CepLookupResult = {
  endereco: "Rua das Flores",
  bairro: "Centro",
  cidade: "São Paulo",
  estado: "SP",
}

/**
 * Drena os microtasks do lookup (a busca é sempre Promise, mesmo com
 * mockResolvedValue — o await dentro de executarBuscaCep precisa de turnos).
 */
const flushBusca = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe("DynamicForm — auto-preenchimento por CEP (task-p18-1315)", () => {
  it("preenche logradouro/bairro/cidade/uf automaticamente ao digitar 8 dígitos no CEP", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockResolvedValue(resultadoViaCep)
    const onSubmit = vi.fn()
    render(
      <DynamicForm
        fields={camposEndereco}
        cepLookup={cepLookup}
        onSubmit={onSubmit}
      />,
    )

    const inputCep = screen.getByLabelText(/CEP/) as HTMLInputElement
    await user.type(inputCep, "01310100")

    await waitFor(() => expect(cepLookup).toHaveBeenCalledWith("01310100"))
    await flushBusca()

    expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("Rua das Flores")
    expect((screen.getByLabelText(/Bairro/) as HTMLInputElement).value).toBe("Centro")
    expect((screen.getByLabelText(/Cidade/) as HTMLInputElement).value).toBe("São Paulo")
    expect((screen.getByLabelText(/UF/) as HTMLInputElement).value).toBe("SP")
    // Regra (d): numero e observacoes nunca tocados.
    expect((screen.getByLabelText(/Número/) as HTMLInputElement).value).toBe("")
    expect(screen.getByLabelText(/Observações/)).toHaveValue("")
  })

  it("não sobrescreve campos vazios quando o valor já foi editado pelo usuário antes da busca", async () => {
    const user = userEvent.setup()
    let resolver!: (r: CepLookupResult) => void
    const cepLookup = vi.fn().mockImplementation(
      () => new Promise<CepLookupResult>((res) => (resolver = res)),
    )
    render(
      <DynamicForm
        fields={camposEndereco}
        cepLookup={cepLookup}
        onSubmit={vi.fn()}
      />,
    )

    const inputBairro = screen.getByLabelText(/Bairro/) as HTMLInputElement
    const inputCep = screen.getByLabelText(/CEP/) as HTMLInputElement

    // Usuário edita o bairro antes do CEP ficar completo.
    await user.type(inputBairro, "Meu Bairro")
    await user.type(inputCep, "01310100")

    await waitFor(() => expect(cepLookup).toHaveBeenCalled())
    resolver(resultadoViaCep)
    await flushBusca()
    await waitFor(() =>
      expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("Rua das Flores"),
    )

    // Bairro editado manualmente é preservado; campo vazio é preenchido.
    expect(inputBairro.value).toBe("Meu Bairro")
  })

  it("CEP incompleto não dispara busca", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockResolvedValue(resultadoViaCep)
    render(
      <DynamicForm
        fields={camposEndereco}
        cepLookup={cepLookup}
        onSubmit={vi.fn()}
      />,
    )

    const inputCep = screen.getByLabelText(/CEP/) as HTMLInputElement
    await user.type(inputCep, "01310")

    await flushBusca()
    expect(cepLookup).not.toHaveBeenCalled()
    expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("")
  })

  it("busca nula não altera o formulário e não bloqueia submissão", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockResolvedValue(null)
    const onSubmit = vi.fn()
    render(
      <DynamicForm
        fields={[campoCep, { name: "nome", label: "Nome", type: "text", required: true }]}
        cepLookup={cepLookup}
        onSubmit={onSubmit}
      />,
    )

    const inputCep = screen.getByLabelText(/CEP/) as HTMLInputElement
    await user.type(inputCep, "99999999")
    await waitFor(() => expect(cepLookup).toHaveBeenCalled())
    await flushBusca()

    // Formulário inalterado; submit funciona normalmente (CEP 8 dígitos passa
    // na validação; número não é obrigatório).
    await user.type(screen.getByLabelText(/Nome/) as HTMLInputElement, "Ana")
    await user.click(screen.getByRole("button", { name: /Enviar/ }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const valoresSubmit = onSubmit.mock.calls[0]?.[0]
    expect(valoresSubmit).toMatchObject({ cep: "99999-999", nome: "Ana" })
    expect(valoresSubmit).not.toHaveProperty("logradouro")
  })

  it("erro na busca apenas ignora (campos seguem editáveis)", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockRejectedValue(new Error("rede fora"))
    render(
      <DynamicForm
        fields={camposEndereco}
        cepLookup={cepLookup}
        onSubmit={vi.fn()}
      />,
    )

    await user.type(screen.getByLabelText(/CEP/), "01310100")
    await waitFor(() => expect(cepLookup).toHaveBeenCalled())
    await flushBusca()

    expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("")
    // Campo continua editável manualmente.
    await user.type(screen.getByLabelText(/Logradouro/) as HTMLInputElement, "Rua X")
    expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("Rua X")
  })

  it("edição com initialValues: sobrescrita exige confirmação via diálogo", async () => {
    const user = userEvent.setup()
    const cepLookup = vi.fn().mockResolvedValue(resultadoViaCep)
    render(
      <DynamicForm
        fields={camposEndereco}
        initialValues={{ logradouro: "Rua Antiga", bairro: "Bairro Antigo" }}
        cepLookup={cepLookup}
        onSubmit={vi.fn()}
      />,
    )

    await user.type(screen.getByLabelText(/CEP/), "01310100")
    await waitFor(() => expect(cepLookup).toHaveBeenCalled())
    await flushBusca()

    // Sem confirmação: valores prévios preservados.
    expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("Rua Antiga")

    // Diálogo de confirmação aparece.
    const botaoSobrescrever = await screen.findByRole("button", { name: /Sobrescrever/ })
    void botaoSobrescrever

    // "Manter valores": nada muda.
    await user.click(screen.getByRole("button", { name: /Manter valores/ }))
    await waitFor(() => expect(botaoSobrescrever).not.toBeInTheDocument())
    expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("Rua Antiga")

    // Nova busca (mesmo CEP não repete; digita CEP diferente).
    const inputCep = screen.getByLabelText(/CEP/) as HTMLInputElement
    await user.clear(inputCep)
    await user.type(inputCep, "20040020")
    await waitFor(() => expect(cepLookup).toHaveBeenCalledTimes(2))
    await flushBusca()
    await user.click(await screen.findByRole("button", { name: /Sobrescrever/ }))
    await waitFor(() =>
      expect((screen.getByLabelText(/Logradouro/) as HTMLInputElement).value).toBe("Rua das Flores"),
    )
    expect((screen.getByLabelText(/Bairro/) as HTMLInputElement).value).toBe("Centro")
    // Cidade/UF estavam vazios → preenchidos sem diálogo extra.
    expect((screen.getByLabelText(/Cidade/) as HTMLInputElement).value).toBe("São Paulo")
    expect((screen.getByLabelText(/UF/) as HTMLInputElement).value).toBe("SP")
  })
})
