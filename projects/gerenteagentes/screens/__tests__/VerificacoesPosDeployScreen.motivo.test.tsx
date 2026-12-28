// @vitest-environment jsdom
/**
 * Testes da seção 'Motivo' do detalhe (task-p2-1380, subtarefa 2):
 * - linhas failed/inconclusive exibem a seção 'Motivo' (Alert com data-testid
 *   'vpd-motivo') com a descrição humana + código/fonte vindos de `motivo`;
 * - parede física mostra rótulo/assinatura/erro/tentativas/modelo;
 * - veredito não parseável mantém o badge existente e mostra o texto do motivo;
 * - verificação manual mostra a instrução;
 * - INCONCLUSIVO sem raw tem texto próprio;
 * - motivo null/ausente → 'Motivo não registrado para esta verificação.';
 * - status consistent/incongruent/pending/running NÃO exibem a seção.
 */
import { describe, expect, it, beforeEach, vi } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "@testing-library/jest-dom/vitest"
import VerificacoesPosDeployScreen from "../VerificacoesPosDeployScreen"

vi.mock("../../../../apps/web/src/hooks/useApi", () => ({
  useApi: () => globalThis.__bundleFalso ?? undefined,
}))

declare global {
  var __bundleFalso: unknown
}

type Chamada = { method: string; path: string }

const tarefaMapa = { id: 1290, external_id: "task-p2-1290", titulo: "Cockpit HTML Mapa de Agentes 2" }

function linhaBase(id: number, status: string) {
  return {
    id,
    batch_id: `batch-20261228-${id}`,
    status,
    retry_count: 1,
    created_at: "2026-12-27T12:00:00.000Z",
    updated_at: "2026-12-27T12:05:00.000Z",
    batch_status: "succeeded",
    batch_started_at: "2026-12-27T11:55:00.000Z",
    batch_finished_at: "2026-12-27T11:58:00.000Z",
    base_branch: "base-desenvolvimento",
    expected_commit: "eccf28c8",
    tarefas: [tarefaMapa],
  }
}

// failed com motivo derivado de evento (fonte 'evento').
const detalheFailedEvento = {
  ...linhaBase(501, "failed"),
  verdict: { status: "INCONGRUENTE", findings: [], raw: "VEREDITO: INCONGRUENTE", parseable: true },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
  motivo: {
    codigo: "verificacao_falhou",
    descricao: "Verificação pós-deploy falhou: timeout do worker.",
    fonte: "evento",
    detalhes: { success: false, attempts: 2, model: "qwen4-35b" },
  },
}

// failed com parede física (label + signature + error + attempts/model).
const detalheParedeFisica = {
  ...linhaBase(502, "failed"),
  verdict: null,
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
  motivo: {
    codigo: "parede_fisica_verificacao",
    descricao: "Verificação atingiu parede física do worker (contexto esgotado) — não é veredito do modelo: context_length_exceeded",
    fonte: "evento",
    detalhes: {
      label: "contexto esgotado",
      signature: "context_compaction",
      error: "context_length_exceeded",
      attempts: 3,
      model: "deepseek-v4-flash",
    },
  },
}

// inconclusive sem NENHUMA fonte de motivo persistida → motivo null.
const detalheInconclusivoSemMotivo = {
  ...linhaBase(503, "inconclusive"),
  verdict: { status: "INCONCLUSIVO", findings: [], raw: "VEREDITO: INCONCLUSIVO", parseable: true },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
  motivo: null,
}

// consistent: não deve ganhar a seção.
const detalheConsistente = {
  ...linhaBase(504, "consistent"),
  verdict: { status: "CONSISTENTE", findings: [], raw: "VEREDITO: CONSISTENTE", parseable: true },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
  motivo: null,
}

// inconclusive com veredito não parseável (badge já existente + texto do motivo).
const detalheNaoParseavel = {
  ...linhaBase(505, "inconclusive"),
  verdict: { status: "INCONCLUSIVO", findings: [], raw: "VER\nEDITO: INCONCLUSIVO", parseable: false },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
  motivo: {
    codigo: "veredito_nao_parseavel",
    descricao: "Resposta do modelo fora do contrato: não foi possível extrair o VEREDITO (parseable=false).",
    fonte: "verdict_json",
    detalhes: { status: "INCONCLUSIVO", parseable: false, rawVazio: false, rawTrecho: "EDITO: INCONCLUSIVO", findings: [] },
  },
}

// failed por verificação manual (instrução humana).
const detalheManual = {
  ...linhaBase(506, "failed"),
  verdict: { status: "MANUAL", manualVerificationRequired: true },
  verdictParseError: false,
  manual: true,
  consoleSession: null,
  mission: null,
  motivo: {
    codigo: "verificacao_manual",
    descricao: "Deploy manual: verificação humana obrigatória — sem evidência automática do motor (conferir logs do host).",
    fonte: "evento",
    detalhes: { instruction: "conferir logs do host e validar /api/health" },
  },
}

// inconclusive sem raw (resposta vazia do modelo).
const detalheInconclusivoSemRaw = {
  ...linhaBase(507, "inconclusive"),
  verdict: { status: "INCONCLUSIVO", findings: [], raw: "", parseable: true },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
  motivo: {
    codigo: "inconclusivo_sem_resposta",
    descricao: "Verificação retornou INCONCLUSIVO com resposta vazia — parede física, não veredito do modelo: empty response",
    fonte: "evento",
    detalhes: { error: "empty response", attempts: 2, model: "qwen3.8-flash" },
  },
}

// incongruent: status fora do contrato da seção.
const detalheIncongruente = {
  ...linhaBase(508, "incongruent"),
  verdict: { status: "INCONGRUENTE", findings: [], raw: "VEREDITO: INCONGRUENTE", parseable: true },
  verdictParseError: false,
  manual: false,
  consoleSession: null,
  mission: null,
  motivo: null,
}

const DETALHES: Record<string, Record<string, unknown>> = {
  "501": detalheFailedEvento,
  "502": detalheParedeFisica,
  "503": detalheInconclusivoSemMotivo,
  "504": detalheConsistente,
  "505": detalheNaoParseavel,
  "506": detalheManual,
  "507": detalheInconclusivoSemRaw,
  "508": detalheIncongruente,
}

let chamadas: Chamada[] = []

function bundleFalso() {
  return {
    http: {
      request: (method: string, path: string) => {
        chamadas.push({ method, path })
        if (method === "GET" && path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy") {
          return Promise.resolve({ items: [], total: 0, page: 1, pageSize: 20 })
        }
        const detalhe = Object.entries(DETALHES).find(([id]) => path === `/gerenteagentes/motor-v3/verificacoes-pos-deploy/${id}`)
        if (detalhe) return Promise.resolve(detalhe[1])
        return Promise.resolve({})
      },
    },
  } as never
}

/** Clica na linha do id informado (empurrada como item extra da listagem). */
async function abrirDetalhe(id: number, detalhe: Record<string, unknown>) {
  const user = userEvent.setup()
  globalThis.__bundleFalso = {
    http: {
      request: (method: string, path: string) => {
        chamadas.push({ method, path })
        if (method === "GET" && path === "/gerenteagentes/motor-v3/verificacoes-pos-deploy") {
          return Promise.resolve({ items: [detalhe], total: 1, page: 1, pageSize: 20 })
        }
        if (method === "GET" && path === `/gerenteagentes/motor-v3/verificacoes-pos-deploy/${id}`) {
          return Promise.resolve(detalhe)
        }
        return Promise.resolve({})
      },
    },
  } as never
  render(<VerificacoesPosDeployScreen />)
  await user.click(await screen.findByTestId(`vpd-linha-${id}`))
  const detalheBox = await screen.findByTestId("vpd-detalhe")
  await waitFor(() => {
    expect(chamadas.some(c => c.path === `/gerenteagentes/motor-v3/verificacoes-pos-deploy/${id}`)).toBe(true)
  })
  return detalheBox
}

beforeEach(() => {
  chamadas = []
  globalThis.__bundleFalso = bundleFalso()
})

describe("VerificacoesPosDeployScreen — seção Motivo", () => {
  it("exibe seção 'Motivo' para failed com o texto humano + código/fonte do evento", async () => {
    const detalhe = await abrirDetalhe(501, detalheFailedEvento)

    expect(within(detalhe).getByTestId("vpd-motivo-titulo")).toHaveTextContent("Motivo")
    const alerta = within(detalhe).getByTestId("vpd-motivo")
    expect(alerta).toHaveClass("MuiAlert-standardError")
    expect(within(alerta).getByTestId("vpd-motivo-descricao")).toHaveTextContent(
      "Verificação pós-deploy falhou: timeout do worker.",
    )
    expect(within(alerta).getByTestId("vpd-motivo-origem")).toHaveTextContent("verificacao_falhou")
    expect(within(alerta).getByTestId("vpd-motivo-origem")).toHaveTextContent("evento")
    // status failed ⇒ alerta de erro
    expect(within(detalhe).getByTestId("vpd-status-failed")).toBeInTheDocument()
  })

  it("parede física mostra rótulo, assinatura, erro, tentativas e modelo", async () => {
    const detalhe = await abrirDetalhe(502, detalheParedeFisica)

    const alerta = within(detalhe).getByTestId("vpd-motivo")
    expect(alerta).toHaveClass("MuiAlert-standardError")
    const bloco = within(alerta).getByTestId("vpd-motivo-parede-fisica")
    expect(within(bloco).getByTestId("vpd-motivo-label")).toHaveTextContent("contexto esgotado")
    expect(within(bloco).getByTestId("vpd-motivo-signature")).toHaveTextContent("context_compaction")
    expect(within(bloco).getByTestId("vpd-motivo-error")).toHaveTextContent("context_length_exceeded")
    expect(within(bloco).getByTestId("vpd-motivo-attempts")).toHaveTextContent("3")
    expect(within(bloco).getByTestId("vpd-motivo-model")).toHaveTextContent("deepseek-v4-flash")
  })

  it("motivo null em inconclusive exibe fallback explícito (nunca seção vazia)", async () => {
    const detalhe = await abrirDetalhe(503, detalheInconclusivoSemMotivo)

    const alerta = within(detalhe).getByTestId("vpd-motivo")
    expect(alerta).toHaveClass("MuiAlert-standardWarning")
    expect(within(alerta).getByTestId("vpd-motivo-fallback")).toHaveTextContent(
      "Motivo não registrado para esta verificação.",
    )
    expect(within(alerta).queryByTestId("vpd-motivo-descricao")).not.toBeInTheDocument()
    expect(alerta.textContent?.trim().length).toBeGreaterThan(0)
  })

  it("status consistent NÃO exibe a seção 'Motivo' (layout atual preservado)", async () => {
    const detalhe = await abrirDetalhe(504, detalheConsistente)

    expect(within(detalhe).queryByTestId("vpd-motivo")).not.toBeInTheDocument()
    expect(within(detalhe).queryByTestId("vpd-motivo-secao")).not.toBeInTheDocument()
    expect(within(detalhe).queryByTestId("vpd-motivo-titulo")).not.toBeInTheDocument()
    // conteúdo normal do detalhe segue presente
    expect(within(detalhe).getByTestId("vpd-raw")).toBeInTheDocument()
  })

  it("status incongruent também NÃO exibe a seção 'Motivo'", async () => {
    const detalhe = await abrirDetalhe(508, detalheIncongruente)
    expect(within(detalhe).queryByTestId("vpd-motivo")).not.toBeInTheDocument()
  })

  it("veredito não parseável: mantém o badge existente e mostra o texto do motivo", async () => {
    const detalhe = await abrirDetalhe(505, detalheNaoParseavel)

    expect(within(detalhe).getByTestId("vpd-badge-nao-parseavel")).toBeInTheDocument()
    const alerta = within(detalhe).getByTestId("vpd-motivo")
    expect(alerta).toHaveClass("MuiAlert-standardWarning")
    expect(within(alerta).getByTestId("vpd-motivo-descricao")).toHaveTextContent(
      "Resposta do modelo fora do contrato",
    )
    expect(within(alerta).getByTestId("vpd-motivo-origem")).toHaveTextContent("veredito_nao_parseavel")
    expect(within(alerta).getByTestId("vpd-motivo-origem")).toHaveTextContent("verdict_json")
  })

  it("verificação manual: exibe texto próprio e a instrução registrada", async () => {
    const detalhe = await abrirDetalhe(506, detalheManual)

    expect(within(detalhe).getByTestId("vpd-chip-manual")).toBeInTheDocument()
    const alerta = within(detalhe).getByTestId("vpd-motivo")
    expect(alerta).toHaveClass("MuiAlert-standardError")
    const bloco = within(alerta).getByTestId("vpd-motivo-manual")
    expect(within(bloco).getByTestId("vpd-motivo-manual-texto")).toHaveTextContent("verificação humana obrigatória")
    expect(within(bloco).getByTestId("vpd-motivo-instruction")).toHaveTextContent(
      "conferir logs do host e validar /api/health",
    )
  })

  it("INCONCLUSIVO sem raw: mostra texto próprio e os detalhes do evento", async () => {
    const detalhe = await abrirDetalhe(507, detalheInconclusivoSemRaw)

    const alerta = within(detalhe).getByTestId("vpd-motivo")
    expect(alerta).toHaveClass("MuiAlert-standardWarning")
    expect(within(alerta).getByTestId("vpd-motivo-origem")).toHaveTextContent("inconclusivo_sem_resposta")
    const bloco = within(alerta).getByTestId("vpd-motivo-inconclusivo-sem-resposta")
    expect(within(bloco).getByTestId("vpd-motivo-inconclusivo-texto")).toHaveTextContent(
      "INCONCLUSIVO sem resposta bruta do modelo",
    )
    expect(within(bloco).getByTestId("vpd-motivo-inconclusivo-error")).toHaveTextContent("empty response")
    expect(within(bloco).getByTestId("vpd-motivo-inconclusivo-attempts")).toHaveTextContent("2")
    expect(within(bloco).getByTestId("vpd-motivo-inconclusivo-model")).toHaveTextContent("qwen3.8-flash")
  })
})
