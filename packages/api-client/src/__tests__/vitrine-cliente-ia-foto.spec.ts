/**
 * Identidade/foto da IA no api-client (tarefa "Melhorias no chat do
 * atendente virtual", subtarefa 3).
 *
 * Diferente das specs de rota antigas deste pacote (que mockam
 * `http.request`), estas specs exercitam o TRANSPORTE REAL —
 * `ApiHttpClient` + stub de fetch — para provar o contrato como ele sai na
 * linha e como ele volta:
 * - `obterIa` (GET /vitrine/cliente/treinamentos/ia), `definirFoto`
 *   (POST /foto multipart com UM campo `arquivo`) e `removerFoto`
 *   (DELETE /foto, sem corpo) — todas `auth: "access"`;
 * - `buscarIdentidadeAgentePublica` (GET /vitrine/agente/:id/identidade) —
 *   `auth: "none"`, nenhum header Authorization sai do cliente;
 * - resposta fora do contrato zod do shared (campo faltando, extra ou de
 *   tipo errado) vira `ApiClientError` INVALID_RESPONSE — nunca dado
 *   inventado chega à UI;
 * - `Blob` pós-crop (sem nome) ganha extensão do próprio MIME declarado —
 *   o backend exige nome com extensão permitida (png/jpg/jpeg/webp).
 *
 * `mockFetchResponse` fabrica uma resposta FRESCA por chamada (corpo
 * consumido uma única vez — lição conhecida do harness) e captura cada
 * requisição para as asserções de transporte.
 */
import { describe, expect, it } from "vitest"
import {
  VITRINE_FOTO_IA_MAX_BYTES,
  type VitrineClienteIa,
} from "@biblioteca-global/shared"
import { ApiClientError } from "../errors"
import { ApiHttpClient } from "../http"
import { VitrineClienteTreinamentoClient } from "../vitrine-cliente-treinamento-client"
import { buscarIdentidadeAgentePublica } from "../vitrine-publica-client"
import type { FetchFn } from "../types"

interface RespostaStub {
  status: number
  body: unknown
}

interface ChamadaCapturada {
  url: string
  method: string
  headers: Record<string, string>
  body?: string | FormData
}

function mockFetchResponse(...respostas: [RespostaStub, ...RespostaStub[]]) {
  const chamadas: ChamadaCapturada[] = []
  let indice = 0
  const fetchImpl: FetchFn = async (url, init) => {
    chamadas.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
    })
    // sempre uma resposta nova por chamada — nunca um corpo já consumido
    const resposta = respostas[Math.min(indice, respostas.length - 1)]!
    indice += 1
    return {
      status: resposta.status,
      json: async () => resposta.body,
      text: async () => JSON.stringify(resposta.body),
    }
  }
  return { chamadas, fetchImpl }
}

function clienteCom(fetchImpl: FetchFn): VitrineClienteTreinamentoClient {
  const http = new ApiHttpClient({
    baseUrl: "http://api.test/api",
    tokens: {
      getAccessToken: () => "access-1",
      getRefreshToken: () => "refresh-1",
      setAccessToken: () => undefined,
      setRefreshToken: () => undefined,
    },
    fetchImpl,
  })
  return new VitrineClienteTreinamentoClient(http)
}

const IA_CONFIGURADA: VitrineClienteIa = {
  nomeAgente: "Isabela",
  fotoDataUrl: "data:image/png;base64,iVBORw0KGgo=",
}

describe("VitrineClienteTreinamentoClient.obterIa", () => {
  it("usa GET /vitrine/cliente/treinamentos/ia com token de acesso", async () => {
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 200,
      body: IA_CONFIGURADA,
    })
    await expect(clienteCom(fetchImpl).obterIa()).resolves.toEqual(
      IA_CONFIGURADA,
    )
    expect(chamadas).toHaveLength(1)
    const chamada = chamadas[0]!
    expect(chamada.method).toBe("GET")
    expect(chamada.url).toBe(
      "http://api.test/api/vitrine/cliente/treinamentos/ia",
    )
    expect(chamada.headers.Authorization).toBe("Bearer access-1")
    expect(chamada.body).toBeUndefined()
  })

  it("campos null (não configurado) passam como estão — a UI mantém o padrão", async () => {
    const { fetchImpl } = mockFetchResponse({
      status: 200,
      body: { nomeAgente: null, fotoDataUrl: null },
    })
    await expect(clienteCom(fetchImpl).obterIa()).resolves.toEqual({
      nomeAgente: null,
      fotoDataUrl: null,
    })
  })

  it("resposta fora do contrato vira INVALID_RESPONSE (nunca dado inventado)", async () => {
    const { fetchImpl } = mockFetchResponse({
      status: 200,
      body: { nomeAgente: "Isabela" }, // falta fotoDataUrl
    })
    await expect(clienteCom(fetchImpl).obterIa()).rejects.toMatchObject({
      status: 500,
      code: "INVALID_RESPONSE",
    })
  })

  it("schema strict: campo extra no backend não vaza para a UI", async () => {
    const { fetchImpl } = mockFetchResponse({
      status: 200,
      body: { ...IA_CONFIGURADA, emailCliente: "cliente@exemplo.com" },
    })
    await expect(clienteCom(fetchImpl).obterIa()).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    })
  })
})

describe("VitrineClienteTreinamentoClient.definirFoto", () => {
  it("monta multipart POST /foto com UM campo `arquivo` e nome do File preservado", async () => {
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 201,
      body: IA_CONFIGURADA,
    })
    const arquivo = new File(["bytes"], "minha-foto.png", {
      type: "image/png",
    })
    await expect(clienteCom(fetchImpl).definirFoto(arquivo)).resolves.toEqual(
      IA_CONFIGURADA,
    )
    expect(chamadas).toHaveLength(1)
    const chamada = chamadas[0]!
    expect(chamada.method).toBe("POST")
    expect(chamada.url).toBe("http://api.test/api/vitrine/cliente/treinamentos/foto")
    expect(chamada.headers.Authorization).toBe("Bearer access-1")
    // nenhum Content-Type manual — o browser define o boundary do FormData
    expect(chamada.headers["Content-Type"]).toBeUndefined()
    expect(chamada.body).toBeInstanceOf(FormData)
    const form = chamada.body as FormData
    expect([...form.keys()]).toEqual(["arquivo"])
    const enviado = form.get("arquivo") as File
    expect(enviado.name).toBe("minha-foto.png")
    expect(enviado.type).toBe("image/png")
  })

  it("Blob do recorte (sem nome) ganha extensão do próprio MIME declarado", async () => {
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 200,
      body: IA_CONFIGURADA,
    })
    const recorte = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
      type: "image/webp",
    })
    await clienteCom(fetchImpl).definirFoto(recorte)
    const form = chamadas[0]!.body as FormData
    const enviado = form.get("arquivo") as File
    expect(enviado.name).toBe("foto.webp")
  })

  it("File anonimizado como 'blob' também é renomeado pelo MIME", async () => {
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 200,
      body: IA_CONFIGURADA,
    })
    const arquivo = new File(["x"], "blob", { type: "image/jpeg" })
    await clienteCom(fetchImpl).definirFoto(arquivo)
    const form = chamadas[0]!.body as FormData
    expect((form.get("arquivo") as File).name).toBe("foto.jpg")
  })

  it("o transporte não filtra tamanho/MIME (autoridade é o backend); 400 propaga a mensagem canônica", async () => {
    const mensagem =
      "Foto inválida: use PNG, JPEG ou WebP de até 2 MB após o recorte."
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 400,
      body: { code: "BAD_REQUEST", message: mensagem },
    })
    // arquivo acima do teto passa pelo transporte sem checagem local — o
    // backend (multer + validarFotoIa) é a autoridade e devolve 400 canônico
    const grande = new File([new Uint8Array(VITRINE_FOTO_IA_MAX_BYTES + 1)], "gigante.png", {
      type: "image/png",
    })
    await expect(clienteCom(fetchImpl).definirFoto(grande)).rejects.toMatchObject({
      status: 400,
      message: mensagem,
    })
    expect(chamadas).toHaveLength(1)
  })

  it("resposta fora do contrato vira INVALID_RESPONSE, mesmo com 2xx", async () => {
    const { fetchImpl } = mockFetchResponse({
      status: 200,
      body: { ok: true }, // forma de sucesso genérico não é identidade
    })
    await expect(
      clienteCom(fetchImpl).definirFoto(
        new File(["x"], "a.png", { type: "image/png" }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
  })
})

describe("VitrineClienteTreinamentoClient.removerFoto", () => {
  it("usa DELETE /foto sem corpo e devolve a identidade resultante", async () => {
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 200,
      body: { nomeAgente: "Isabela", fotoDataUrl: null },
    })
    await expect(clienteCom(fetchImpl).removerFoto()).resolves.toEqual({
      nomeAgente: "Isabela",
      fotoDataUrl: null,
    })
    const chamada = chamadas[0]!
    expect(chamada.method).toBe("DELETE")
    expect(chamada.url).toBe(
      "http://api.test/api/vitrine/cliente/treinamentos/foto",
    )
    expect(chamada.headers.Authorization).toBe("Bearer access-1")
    expect(chamada.body).toBeUndefined()
  })

  it("resposta fora do contrato vira ApiClientError explícita", async () => {
    const { fetchImpl } = mockFetchResponse({ status: 200, body: null })
    await expect(clienteCom(fetchImpl).removerFoto()).rejects.toBeInstanceOf(
      ApiClientError,
    )
  })
})

describe("buscarIdentidadeAgentePublica", () => {
  function httpCom(fetchImpl: FetchFn): ApiHttpClient {
    return new ApiHttpClient({
      baseUrl: "http://api.test/api",
      tokens: {
        getAccessToken: () => "access-que-nao-deve-sair",
        getRefreshToken: () => "refresh-1",
        setAccessToken: () => undefined,
        setRefreshToken: () => undefined,
      },
      fetchImpl,
    })
  }

  it("GET /vitrine/agente/:id/identidade sem Authorization (rota pública)", async () => {
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 200,
      body: { nome: "Isabela", fotoDataUrl: "data:image/webp;base64,AAA=" },
    })
    await expect(
      buscarIdentidadeAgentePublica(httpCom(fetchImpl), "ag-7"),
    ).resolves.toEqual({
      nome: "Isabela",
      fotoDataUrl: "data:image/webp;base64,AAA=",
    })
    const chamada = chamadas[0]!
    expect(chamada.method).toBe("GET")
    expect(chamada.url).toBe(
      "http://api.test/api/vitrine/agente/ag-7/identidade",
    )
    expect(chamada.headers.Authorization).toBeUndefined()
  })

  it("agenteId é codificado no path (nenhuma injeção de rota)", async () => {
    const { chamadas, fetchImpl } = mockFetchResponse({
      status: 200,
      body: { nome: null, fotoDataUrl: null },
    })
    await buscarIdentidadeAgentePublica(httpCom(fetchImpl), "a/b c")
    expect(chamadas[0]!.url).toBe(
      "http://api.test/api/vitrine/agente/a%2Fb%20c/identidade",
    )
  })

  it("agente desconhecido: 200 com campos null passa como 'não configurado'", async () => {
    const { fetchImpl } = mockFetchResponse({
      status: 200,
      body: { nome: null, fotoDataUrl: null },
    })
    await expect(
      buscarIdentidadeAgentePublica(httpCom(fetchImpl), "nao-existe"),
    ).resolves.toEqual({ nome: null, fotoDataUrl: null })
  })

  it("resposta fora do contrato vira INVALID_RESPONSE (strict, sem campo extra)", async () => {
    const { fetchImpl } = mockFetchResponse({
      status: 200,
      body: { nome: "Isabela", fotoDataUrl: null, pedidoId: 12 },
    })
    await expect(
      buscarIdentidadeAgentePublica(httpCom(fetchImpl), "ag-7"),
    ).rejects.toMatchObject({ status: 500, code: "INVALID_RESPONSE" })
  })
})
