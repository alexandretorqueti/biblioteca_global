// @vitest-environment jsdom
/**
 * Regressão pós-deploy (tarefa postdeploy-0dd90fc7 / task-p18-1315, subtarefa 2):
 * exercita a COSTURA REAL de injeção do CepClient — não apenas `vi.fn()`.
 *
 * O bug implantado: o ProjectContext passava `cepLookup: cepClient.buscarPorCep`
 * como referência DESACOPLADA da instância. Em ESM/strict mode `this` fica
 * `undefined` dentro de `buscarPorCep`, o TypeError em `this.fetchImpl` é
 * engolido pelo catch de falha de rede → `null` silencioso e fetch JAMAIS
 * executado. As specs existentes ficavam verdes porque mockam o lookup com
 * `vi.fn()` (contrato da UI) ou chamam o cliente amarrado à instância.
 *
 * Esta spec monta o ProjectProvider + GeradorSistema REAIS (mesma composição do
 * produto), instrumenta o transporte via stub do fetch global e, no nível
 * unitário, injeta um CepClient real cujo método é extraído por desestruturação
 * (`const { buscarPorCep } = client`) — chamada SEM receiver, exatamente a forma
 * do código implantado pré-fix. Com o bind no construtor (pós-fix) a função segue
 * segura desacoplada; sem ele, os testes ficam VERMELHOS (fetch nunca executa).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"

// ─── Mocks de contorno (auth/registry/bundle HTTP) ──────────────────────────
// O alvo do teste é a costura real CepClient → runtime.cepLookup → DynamicForm;
// auth e registry são contorno estável já exercitado por outras specs.

const mockAuth = vi.hoisted(() => ({
  projeto: { id: 8712, nome: "NicaPetShop", slug: "nicapetshop-demo", perfil: "admin" },
}))

vi.mock("../../auth/AuthContext", () => ({
  useAuth: () => ({
    logout: vi.fn(async () => undefined),
    projeto: mockAuth.projeto,
    projetos: [mockAuth.projeto],
    bundle: { http: { setSessionRecovery: vi.fn(), request: vi.fn(async () => ({})) } },
  }),
}))

/** Config mínima válida (geradorSistemaConfigSchema strict) com tela cadastro
 * replicando os campos de endereço/CEP do nicapetshop (schema.ts). */
const configDemo = {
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
            kind: "cadastro" as const,
            resource: "cliente",
            title: "Clientes",
            fields: [
              { name: "nome", label: "Nome", type: "text" as const, required: true, fullWidth: true },
              { name: "endereco", label: "Endereço", type: "text" as const, fullWidth: true },
              { name: "bairro", label: "Bairro", type: "text" as const },
              { name: "cidade", label: "Cidade", type: "text" as const },
              { name: "estado", label: "Estado", type: "text" as const, maxLength: 2 },
              { name: "cep", label: "CEP", type: "text" as const, mask: "cep" as const, validator: "cep" as const },
            ],
          },
        },
      ],
    },
  ],
}

vi.mock("../../project/registry/projects", () => ({
  getProjectConfig: (slug: string) => (slug === mockAuth.projeto.slug ? configDemo : undefined),
}))

// ─── CepClient REAL com transporte instrumentado ─────────────────────────────
import type { ReactNode } from "react"
import { ThemeProvider, createTheme } from "@mui/material/styles"
import { GeradorSistema } from "@biblioteca-global/ui"
import type { CadastroDataSource } from "@biblioteca-global/shared"
import type { FetchFn } from "@biblioteca-global/api-client"
import { createCepClient } from "@biblioteca-global/api-client"
import { ProjectProvider, useProject } from "../ProjectContext"

/** Resposta ViaCEP real para o CEP 01310-100 (Avenida Paulista/Bela Vista). */
const RESPOSTA_VIACEP_OK = {
  cep: "01310100",
  logradouro: "Avenida Paulista",
  complemento: "de 615 a 1510 - lado par",
  bairro: "Bela Vista",
  localidade: "São Paulo",
  uf: "SP",
  ibge: "3550308",
  ddd: "11",
}

interface ChamadaFetch {
  url: string
}

function criarFetchFake(respostas?: Array<{ status?: number; body?: unknown; falhaRede?: boolean }>) {
  const chamadas: ChamadaFetch[] = []
  const fila = [...(respostas ?? [])]
  const impl = async (url: string) => {
    chamadas.push({ url })
    const proxima = fila.shift()
    if (!proxima) throw new Error("fetch fake sem resposta enfileirada")
    if (proxima.falhaRede) throw new Error("network failure simulada")
    return { status: proxima.status ?? 200, json: async () => proxima.body }
  }
  return { chamadas, impl } as const
}

/** Constrói um CepClient real com transporte instrumentado e devolve o método na
 * forma EXATA do código implantado pré-fix — referência desacoplada via
 * desestruturação (`const { buscarPorCep } = client`), chamada sem receiver. É o
 * mesmo formato que o ProjectContext usava antes do fix (`cepLookup:\n * cepClient.buscarPorCep`). Com o bind no construtor (pós-fix) a função segue segura
 * desacoplada; sem ele, `this` é undefined dentro de buscarPorCep, o TypeError em
 * this.fetchImpl cai no catch de rede → null silencioso + contador de fetch em zero. */
function montarReferenciaDesacoplada(respostas?: Array<{ status?: number; body?: unknown; falhaRede?: boolean }>) {
  const fake = criarFetchFake(respostas)
  const client = createCepClient({ fetchImpl: fake.impl })
  // Forma exata do bug implantado (referência solta, chamada sem receiver):
  const { buscarPorCep } = client
  return { buscarPorCep, chamadas: fake.chamadas }
}

// ─── Harness de UI real ──────────────────────────────────────────────────────

const dataSourceVazio = (): CadastroDataSource<Record<string, unknown>> => ({
  list: async () => [],
  create: async (values) => ({ id: 1, ...values }),
  update: async (row, values) => ({ ...row, ...values }),
  remove: async () => undefined,
  getRowId: (row) => Number(row.id),
})

interface RuntimeCapturado {
  config: ReturnType<typeof useProject>["config"]
  runtime: NonNullable<ReturnType<typeof useProject>["runtime"]> | undefined
}
let ctxCapturado: RuntimeCapturado | null = null

function ConsumidorRuntime(): ReactNode {
  const ctx = useProject()
  // Sobrescreve o getDataSource do runtime com fake vazio — a costura sob teste é
  // o cepLookup; o CRUD HTTP não pertence a esta spec (o bundle mockado responde {}
  // e o RestEntityClient real quebraria na listagem). O resto do runtime (incluindo
  // cepLookup montado pelo ProjectProvider) passa INTACTO para o GeradorSistema.
  const runtime = ctx.runtime ? { ...ctx.runtime, getDataSource: () => dataSourceVazio() } : undefined
  ctxCapturado = { config: ctx.config, runtime }
  if (!ctx.config || !runtime) return null
  return <GeradorSistema config={ctx.config} runtime={runtime} />
}

// O ProjectProvider cria o CepClient internamente via `createCepClient()` SEM
// fetchImpl → transporte padrão usa `fetch` global. Instrumentamos o fetch global
// por stub (padrão das specs de auth deste pacote) para contar as chamadas da
// costura REAL de ponta a ponta.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const flushBusca = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

function renderCosturaReal() {
  return render(
    <ThemeProvider theme={createTheme()}>
      <ProjectProvider>
        <ConsumidorRuntime />
      </ProjectProvider>
    </ThemeProvider>,
  )
}

// Contador próprio da spec (independente de `.mock.calls`): cada chamada ao
// transporte real incrementa `chamadasAtuais`, exatamente como o requisito pede.
let chamadasAtuais: ChamadaFetch[] = []
let stubAtivo: ((...args: Parameters<FetchFn>) => Promise<unknown>) | undefined

function instalarFetchFake(respostas?: Array<{ status?: number; body?: unknown; falhaRede?: boolean }>) {
  const fake = criarFetchFake(respostas)
  chamadasAtuais = fake.chamadas
  stubAtivo = fake.impl as (...args: Parameters<FetchFn>) => Promise<unknown>
  vi.stubGlobal("fetch", stubAtivo)
}

describe("ProjectContext — costura REAL do CepClient (regressão pós-deploy deploy-0dd90fc7)", () => {
  beforeEach(() => {
    ctxCapturado = null
    instalarFetchFake([{ body: RESPOSTA_VIACEP_OK }])
  })

  it("(a)+(b) CEP válido digitado → fetch executado exatamente 1x e campos preenchidos via ViaCEP→EnderecoCep", async () => {
    const user = userEvent.setup()
    renderCosturaReal()

    // Abre o formulário de novo registro e digita o CEP COM máscara.
    await user.click(await screen.findByRole("button", { name: /Novo registro/i }))
    await screen.findByLabelText(/Nome/)
    await user.type(screen.getByLabelText(/CEP/), "01310-100")

    // A busca é assíncrona; aguarda o transporte real (stub do fetch global).
    await waitFor(() => expect(chamadasAtuais.length).toBeGreaterThanOrEqual(1))
    await flushBusca()

    // (a) Exactly-once: um único GET ao serviço, URL com os 8 dígitos normalizados.
    expect(chamadasAtuais).toHaveLength(1)
    expect(String(chamadasAtuais[0]?.url)).toContain("/01310100/json/")

    // (b) Mapeamento ViaCEP→EnderecoCep aplicado aos campos inferidos pelo DynamicForm.
    await waitFor(() => {
      expect((screen.getByLabelText(/Endereço/) as HTMLInputElement).value).toBe("Avenida Paulista")
    })
    expect((screen.getByLabelText(/Bairro/) as HTMLInputElement).value).toBe("Bela Vista")
    expect((screen.getByLabelText(/Cidade/) as HTMLInputElement).value).toBe("São Paulo")
    expect((screen.getByLabelText(/Estado/) as HTMLInputElement).value).toBe("SP")
  })

  it("(a-controle) runtime.cepLookup exposto pelo ProjectProvider executa o fetch ao ser chamado sem receiver", async () => {
    renderCosturaReal()

    await screen.findByRole("button", { name: /Novo registro/i })
    const lookup = ctxCapturado?.runtime?.cepLookup
    expect(typeof lookup).toBe("function")

    let resultado: unknown = "indefinido"
    await act(async () => {
      // Chamada direta na função extraída do contexto — se a costura perdesse o
      // `this` (pré-fix), o TypeError cairia no catch e retornaria null com fetch==0.
      resultado = await lookup?.("01310-100")
    })

    expect(chamadasAtuais.length).toBe(1) // pré-fix: 0 chamadas → VERMELHO.
    expect(resultado).toEqual({
      endereco: "Avenida Paulista",
      bairro: "Bela Vista",
      cidade: "São Paulo",
      estado: "SP",
    }) // pré-fix: null → VERMELHO.
  })

  it("(c-borda) CEP incompleto não dispara requisição nem pelo caminho desacoplado", async () => {
    const { buscarPorCep, chamadas } = montarReferenciaDesacoplada([{ body: RESPOSTA_VIACEP_OK }])

    let resultadoIncompleto: unknown = "indefinido"
    await act(async () => {
      resultadoIncompleto = await buscarPorCep("013")
    })

    expect(resultadoIncompleto).toBeNull() // <8 dígitos → null SEM tocar no transporte.
    expect(chamadas).toHaveLength(0)

    // Completo em seguida → exatamente 1 chamada (contrato preservado com o método desacoplado).
    let resultadoCompleto: unknown = "indefinido"
    await act(async () => {
      resultadoCompleto = await buscarPorCep("01310-100")
    })
    expect(chamadas).toHaveLength(1)
    expect((resultadoCompleto as { endereco?: string }).endereco).toBe("Avenida Paulista")
  })

  it("(d-borda) falha de rede degrada para null sem lançamento e SEM engolir chamada não-feita", async () => {
    instalarFetchFake([{ falhaRede: true }])

    renderCosturaReal()

    await screen.findByRole("button", { name: /Novo registro/i })
    let resultado: unknown = "indefinido"
    let lancou = false
    try {
      await act(async () => {
        resultado = await ctxCapturado?.runtime?.cepLookup?.("01310-100")
      })
    } catch {
      lancou = true
    }

    // Distinção crucial pós-fix vs pré-fix: o transporte FOI tentado (contador ≥1),
    // apenas a resposta falhou. Pré-fix, `this.fetchImpl` nunca seria alcançado → contador 0.
    expect(lancou).toBe(false) // cliente NUNCA lança — regra documentada.
    expect(chamadasAtuais.length).toBe(1) // transporte tentado; pré-fix: 0 chamadas → VERMELHO.
    expect(resultado).toBeNull() // degradação silenciosa intencional (rede caiu), não o bug de binding.
  })
})
