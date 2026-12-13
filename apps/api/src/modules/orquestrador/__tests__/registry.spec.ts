// @vitest-environment node
/**
 * ProvedorRegistry — registry dinâmico lido de `provedores_modelos`
 * (macro #11, subtarefa 1). Critérios de aceite comprovados aqui:
 * - adapter para linha criada SÓ via config (insert no repositório), sem
 *   nome/URL de provider em código-fonte (grep negativo nos próprios
 *   arquivos do módulo);
 * - MODELO novo de tipo suportado = apenas INSERT (sem tocar no registry);
 * - credencial resolvida via ponte do cofre em tempo de execução, e nenhuma
 *   resposta do registry contém o segredo;
 * - custo estimado antes + custo real depois em toda geração.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { ErroPermanente, type ImplementacaoProtocolo } from "../adapters/contratos"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  RepositorioProvedoresModelosMySql,
  ResolvedorRepositorioProvedoresProjectDb,
  type ExecutorSqlProvedores,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"

const SEGREDO = "SK-…9f3e"
const PROJETO = 7

function cenario() {
  const repo = new RepositorioProvedoresModelosMemoria()
  const chamadasCofre: Array<{ projetoId: number; ponteiro: unknown }> = []
  const cofre: ResolvedorDeCredenciais = {
    resolverPonteiro: async (projetoId, ponteiro) => {
      chamadasCofre.push({ projetoId, ponteiro })
      return SEGREDO
    },
  }
  const registry = new ProvedorRegistry(
    { paraProjeto: async () => repo },
    cofre,
  )
  return { repo, registry, chamadasCofre }
}

/** fetch fake: captura chamadas e responde JSON fixo. */
function fakeFetch(dados: unknown, init: { status?: number; contentType?: string } = {}) {
  const chamadas: Array<{ url: string; init?: RequestInit }> = []
  const fn = vi.fn(async (url: string | URL, requestInit?: RequestInit) => {
    chamadas.push({ url: String(url), init: requestInit })
    const corpo = typeof dados === "string" ? dados : JSON.stringify(dados)
    return {
      ok: (init.status ?? 200) < 400,
      status: init.status ?? 200,
      headers: {
        get: (nome: string) =>
          nome.toLowerCase() === "content-type"
            ? (init.contentType ?? "application/json")
            : null,
      },
      text: async () => corpo,
      arrayBuffer: async () => new TextEncoder().encode(corpo).buffer,
    }
  })
  vi.stubGlobal("fetch", fn)
  return { chamadas, fn }
}

beforeEach(() => {
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("registry resolve adapter só de linha de config (insert em teste)", () => {
  it("adapterPorId atende linha criada exclusivamente via inserir()", async () => {
    const { repo, registry } = cenario()
    const linha = await repo.inserir({
      nome: "modelo-alfa-imagem",
      tipo: "image",
      endpoint: "https://api.exemplo.com/v1",
      ativo: true,
      custoUnitarioCentavos: 25,
      unidadeCusto: "imagem",
      chaveRef: "provedor/1/chave",
    })

    fakeFetch({ data: [{ b64_json: "QUJD" }] })

    const adapter = await registry.adapterPorId(PROJETO, linha.id)
    expect(adapter.tipo).toBe("image")
    expect(adapter.provedorId).toBe(linha.id)

    const saida = await adapter.gerar({ prompt: "arte de teste", quantidade: 1 })
    expect(saida.artefato).toBe("QUJD")
    expect(saida.custoReal).toBe(25)
    expect(saida.promptFinal).toBe("arte de teste")
  })

  it("cada tipo suportado (llm/image/video/tts) resolve sem hardcode", async () => {
    const { repo, registry } = cenario()
    const llm = await repo.inserir({ nome: "m-llm", tipo: "llm", endpoint: "https://x.exemplo.com/v1", custoUnitarioCentavos: 1, unidadeCusto: "token" })
    const image = await repo.inserir({ nome: "m-image", tipo: "image", endpoint: "https://x.exemplo.com/v1", custoUnitarioCentavos: 10, unidadeCusto: "imagem" })
    const video = await repo.inserir({ nome: "m-video", tipo: "video", endpoint: "https://worker.exemplo.com/gerar-video", custoUnitarioCentavos: 30, unidadeCusto: "segundo" })
    const tts = await repo.inserir({ nome: "m-tts", tipo: "tts", endpoint: "https://x.exemplo.com/v1", custoUnitarioCentavos: 2, unidadeCusto: "caractere" })

    fakeFetch({})
    for (const linha of [llm, image, video, tts]) {
      const adapter = await registry.adapterPorId(PROJETO, linha.id)
      expect(adapter.tipo).toBe(linha.tipo)
      expect(adapter.provedorId).toBe(linha.id)
    }
  })

  it("MODELO novo de tipo já suportado exige apenas INSERT — mesmo registry vivo", async () => {
    const { repo, registry } = cenario()
    const primeira = await repo.inserir({
      nome: "modelo-beta",
      tipo: "llm",
      endpoint: "https://um.exemplo.com/v1",
      custoUnitarioCentavos: 1,
      unidadeCusto: "token",
    })

    fakeFetch({ choices: [{ message: { content: "oi" } }], usage: { total_tokens: 10 } })
    const a1 = await registry.adapterPorId(PROJETO, primeira.id)
    expect(a1.provedorId).toBe(primeira.id)

    // Sem reconstruir registry, sem tocar em código: só o INSERT.
    const segunda = await repo.inserir({
      nome: "modelo-gamma",
      tipo: "llm",
      endpoint: "https://dois.exemplo.com/v1",
      custoUnitarioCentavos: 4,
      unidadeCusto: "token",
    })
    const a2 = await registry.adapterPorId(PROJETO, segunda.id)
    expect(a2.provedorId).toBe(segunda.id)
    // preço e endpoint novos já valem na estimativa e na chamada
    expect(a2.estimarCusto({ prompt: "p", tokensEstimados: 50 })).toBe(200)
    await a2.gerar({ prompt: "p" })
    expect(fakeChamadasUrl("/v1/chat/completions")).toContain("https://dois.exemplo.com")
  })

  function fakeChamadasUrl(sufixo: string): string {
    const chamada = fetchMockCalls().find((c) => c.url.endsWith(sufixo))
    return chamada?.url ?? ""
  }
  function fetchMockCalls() {
    const fn = vi.mocked(globalThis.fetch)
    return fn.mock.calls.map((call) => ({ url: String(call[0]) }))
  }
})

describe("nenhum nome/URL de provider em código-fonte", () => {
  const ARQUIVOS_DO_CONTRATO = [
    "adapters/contratos.ts",
    "adapters/registry.ts",
    "adapters/protocolos/index.ts",
    "adapters/protocolos/comum.ts",
    "adapters/protocolos/http-json.ts",
    "orquestrador.module.ts",
  ]

  it("grep negativo: nomes de provider bloqueados não aparecem no registry/contrato", () => {
    // montado em fragmentos para que este próprio spec não viole o grep
    const proibido = new RegExp(
      ["gpt" + "-image", "oll" + "ama", "s" + "ora", "phon" + "on"].join("|"),
      "i",
    )
    for (const relativo of ARQUIVOS_DO_CONTRATO) {
      // mesma convenção das specs irmãs: cwd = raiz do repo (npm test).
      const caminho = resolve(
        process.cwd(),
        "apps/api/src/modules/orquestrador",
        relativo,
      )
      const fonte = readFileSync(caminho, "utf8")
      expect(proibido.test(fonte), `proibido em ${relativo}`).toBe(false)
    }
  })
})

describe("credencial via ponte do cofre, nunca exposta", () => {
  it("resolverPonteiro é chamado em tempo de execução com a chaveRef da linha", async () => {
    const { repo, registry, chamadasCofre } = cenario()
    const linha = await repo.inserir({
      nome: "modelo-.delta",
      tipo: "llm",
      endpoint: "https://delta.exemplo.com/v1",
      custoUnitarioCentavos: 1,
      unidadeCusto: "token",
      chaveRef: "provedor/9/chave",
    })
    const { chamadas } = fakeFetch({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 3 } })

    const adapter = await registry.adapterPorId(PROJETO, linha.id)
    // só de resolver o adapter a chave NÃO foi buscada (lazy, em execução)
    expect(chamadasCofre).toHaveLength(0)

    await adapter.gerar({ prompt: "oi" })
    expect(chamadasCofre).toEqual([{ projetoId: PROJETO, ponteiro: "provedor/9/chave" }])
    const headers = chamadas[0]?.init?.headers as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${SEGREDO}`)
  })

  it("nenhuma resposta do registry contém o segredo", async () => {
    const { repo, registry } = cenario()
    await repo.inserir({
      nome: "eco-1",
      tipo: "image",
      endpoint: "https://eco.exemplo.com/v1",
      custoUnitarioCentavos: 5,
      unidadeCusto: "imagem",
      chaveRef: "provedor/3/chave",
    })
    fakeFetch({ data: [{ url: "https://img.exemplo.com/a.png" }] })

    const resumos = await registry.listarResumos(PROJETO)
    expect(resumos).toHaveLength(1)
    expect(JSON.stringify(resumos)).not.toContain(SEGREDO)
    expect(resumos[0]?.chaveRef).toBe("provedor/3/chave") // ponteiro pode; valor não

    const resumo = await registry.resumoPorId(PROJETO, 1)
    expect(JSON.stringify(resumo)).not.toContain(SEGREDO)

    const adapter = await registry.adapterPorId(PROJETO, 1)
    expect(JSON.stringify({ ...adapter })).not.toContain(SEGREDO)
  })

  it("linha sem chaveRef gera sem tocar no cofre (endpoint público/local)", async () => {
    const { repo, registry, chamadasCofre } = cenario()
    const linha = await repo.inserir({
      nome: "local-1",
      tipo: "llm",
      endpoint: "http://localhost:1234/v1",
      custoUnitarioCentavos: 0,
      unidadeCusto: "token",
    })
    fakeFetch({ choices: [{ message: { content: "local" } }] })
    const adapter = await registry.adapterPorId(PROJETO, linha.id)
    const saida = await adapter.gerar({ prompt: "p" })
    expect(saida.artefato).toBe("local")
    expect(chamadasCofre).toHaveLength(0)
    expect(saida.custoReal).toBe(0)
  })
})

describe("estados inválidos viram ErroPermanente tipado", () => {
  it("linha inexistente, inativa ou sem endpoint falha antes de chamar provider", async () => {
    const { repo, registry } = cenario()
    await expect(registry.adapterPorId(PROJETO, 999)).rejects.toBeInstanceOf(ErroPermanente)

    const inativa = await repo.inserir({ nome: "dormindo", tipo: "llm", endpoint: "https://x.exemplo.com/v1", ativo: false })
    await expect(registry.adapterPorId(PROJETO, inativa.id)).rejects.toBeInstanceOf(ErroPermanente)

    const semEndpoint = await repo.inserir({ nome: "fantasma", tipo: "llm" })
    await expect(registry.adapterPorId(PROJETO, semEndpoint.id)).rejects.toBeInstanceOf(ErroPermanente)

    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    await expect(registry.adapterPorId(PROJETO, 999)).rejects.toThrow(/n.o existe/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("adapterPorTipo exige linha ativa do tipo; nome refina", async () => {
    const { repo, registry } = cenario()
    await expect(registry.adapterPorTipo(PROJETO, "video")).rejects.toBeInstanceOf(ErroPermanente)

    fakeFetch({})
    const a = await repo.inserir({ nome: "vid-a", tipo: "video", endpoint: "https://a.exemplo.com/workflow/prompt", custoUnitarioCentavos: 1, unidadeCusto: "segundo" })
    await repo.inserir({ nome: "vid-b", tipo: "video", endpoint: "https://b.exemplo.com/workflow/prompt", custoUnitarioCentavos: 2, unidadeCusto: "segundo" })

    const primeiro = await registry.adapterPorTipo(PROJETO, "video")
    expect(primeiro.provedorId).toBe(a.id) // determinístico: menor id ativo

    const porNome = await registry.adapterPorTipo(PROJETO, "video", "vid-b")
    expect(porNome.provedorId).not.toBe(a.id)
    await expect(registry.adapterPorTipo(PROJETO, "video", "inexistente")).rejects.toBeInstanceOf(ErroPermanente)
  })
})

describe("custo: estimado antes, real depois", () => {
  it("llm token: estimativa usa tokensEstimados, real usa usage reportado", async () => {
    const { repo, registry } = cenario()
    const linha = await repo.inserir({
      nome: "preco-1",
      tipo: "llm",
      endpoint: "https://p.exemplo.com/v1",
      custoUnitarioCentavos: 2,
      unidadeCusto: "token",
    })
    fakeFetch({ choices: [{ message: { content: "resposta" } }], usage: { total_tokens: 1000 } })

    const adapter = await registry.adapterPorId(PROJETO, linha.id)
    expect(adapter.estimarCusto({ prompt: "p", tokensEstimados: 100 })).toBe(200)

    const saida = await adapter.gerar({ prompt: "p", tokensEstimados: 100 })
    expect(saida.tokensUsados).toBe(1000)
    expect(saida.custoReal).toBe(2000)
    expect(saida.custoReal).toBeGreaterThan(adapter.estimarCusto({ prompt: "p", tokensEstimados: 100 }))
  })

  it("segundo (vídeo http_json): duração reportada vira custo real", async () => {
    const { repo, registry } = cenario()
    const linha = await repo.inserir({
      nome: "vid-worker",
      tipo: "video",
      endpoint: "https://worker.exemplo.com/gerar",
      custoUnitarioCentavos: 10,
      unidadeCusto: "segundo",
    })
    fakeFetch({ url: "https://cdn.exemplo.com/v.mp4", duracao_segundos: 61 })

    const adapter = await registry.adapterPorId(PROJETO, linha.id)
    expect(adapter.estimarCusto({ prompt: "roteiro", duracaoSegundos: 60 })).toBe(600)
    const saida = await adapter.gerar({ prompt: "roteiro", duracaoSegundos: 60 })
    expect(saida.duracaoSegundos).toBe(61)
    expect(saida.custoReal).toBe(610)
  })
})

describe("repositório MySQL: SQL estático parametrizado", () => {
  function executorFake(linhas: Array<Record<string, unknown>> = []): ExecutorSqlProvedores & {
    historico: Array<{ sql: string; params?: readonly unknown[] }>
  } {
    const historico: Array<{ sql: string; params?: readonly unknown[] }> = []
    return {
      historico,
      execute: async (sql: string, params?: readonly unknown[]) => {
        historico.push({ sql, params })
        // mysql2: INSERT devolve ResultSetHeader; SELECT devolve linhas.
        if (sql.trimStart().startsWith("INSERT")) return [{ insertId: 6 }, []]
        if (sql.includes("WHERE id = ?")) {
          const alvo = Number(params?.[0])
          return [linhas.filter((l) => Number(l.id) === alvo), []]
        }
        return [linhas, []]
      },
    }
  }

  it("buscar/listar/insert usam apenas placeholders ?; valores viajam como params", async () => {
    const executor = executorFake([
      {
        id: 5,
        nome: "sql-um",
        tipo: "llm",
        endpoint: "https://s.exemplo.com/v1",
        ativo: 1,
        custo_unitario_centavos: 3,
        unidade_custo: "token",
        chave_ref: "provedor/5/chave",
      },
      {
        id: 6,
        nome: "sql-dois",
        tipo: "image",
        endpoint: "https://s2.exemplo.com/v1",
        ativo: 1,
        custo_unitario_centavos: 40,
        unidade_custo: "imagem",
        chave_ref: "provedor/6/chave",
      },
    ])
    const repo = new RepositorioProvedoresModelosMySql(executor)

    const linha = await repo.buscarPorId(5)
    expect(linha).toMatchObject({ id: 5, nome: "sql-um", ativo: true, custoUnitarioCentavos: 3 })
    expect(executor.historico[0]?.sql).toContain("id = ?")
    expect(executor.historico[0]?.params).toEqual([5])

    await repo.listarAtivos()
    expect(executor.historico[1]?.sql).toContain("ativo = 1")

    await repo.inserir({
      nome: "sql-dois",
      tipo: "image",
      endpoint: "https://s2.exemplo.com/v1",
      custoUnitarioCentavos: 40,
      unidadeCusto: "imagem",
      chaveRef: "provedor/6/chave",
    })
    const insert = executor.historico.filter((h) => h.sql.startsWith("INSERT")).at(-1)
    expect(insert?.sql).toContain("(?, ?, ?, ?, ?, ?, ?, ?)")
    expect(insert?.sql).not.toContain("sql-dois")
    expect(insert?.params).toEqual([
      "sql-dois",
      "image",
      "https://s2.exemplo.com/v1",
      1,
      40,
      "imagem",
      "provedor/6/chave",
      null,
    ])
  })

  it("parametros: coluna json viaja na leitura e no insert (canal do workflow comfyui)", async () => {
    // mysql2 pode devolver a coluna `json` já parseada (objeto) ou serializada
    // (string) — o repo normaliza para objeto plano nos dois casos.
    const executor = executorFake([
      {
        id: 6,
        nome: "comfy-local",
        tipo: "image",
        endpoint: "http://172.17.0.1:8189/prompt",
        ativo: 1,
        custo_unitario_centavos: 0,
        unidade_custo: "imagem",
        chave_ref: null,
        parametros: '{"workflow":{"4":{"class_type":"CLIPTextEncode"}},"noPrompt":"4"}',
      },
      {
        id: 7,
        nome: "comfy-objeto",
        tipo: "image",
        endpoint: "http://172.17.0.1:8189/prompt",
        ativo: 1,
        custo_unitario_centavos: 0,
        unidade_custo: "imagem",
        chave_ref: null,
        parametros: { workflow: { "10": { class_type: "SaveImage" } } },
      },
      {
        id: 8,
        nome: "sem-parametros",
        tipo: "image",
        endpoint: "https://s3.exemplo.com/v1",
        ativo: 1,
        custo_unitario_centavos: 0,
        unidade_custo: "imagem",
        chave_ref: null,
        parametros: null,
      },
      {
        id: 9,
        nome: "parametros-lixo",
        tipo: "image",
        endpoint: "https://s4.exemplo.com/v1",
        ativo: 1,
        custo_unitario_centavos: 0,
        unidade_custo: "imagem",
        chave_ref: null,
        parametros: "nao-e-json{",
      },
    ])
    const repo = new RepositorioProvedoresModelosMySql(executor)

    expect((await repo.buscarPorId(6))?.parametros).toEqual({
      workflow: { "4": { class_type: "CLIPTextEncode" } },
      noPrompt: "4",
    })
    expect((await repo.buscarPorId(7))?.parametros).toEqual({
      workflow: { "10": { class_type: "SaveImage" } },
    })
    expect((await repo.buscarPorId(8))?.parametros).toBeNull()
    expect((await repo.buscarPorId(9))?.parametros).toBeNull()

    await repo.inserir({
      nome: "comfy-local",
      tipo: "image",
      endpoint: "http://172.17.0.1:8189/prompt",
      parametros: { workflow: { "4": { class_type: "CLIPTextEncode" } }, noPrompt: "4" },
    })
    const insert = executor.historico.filter((h) => h.sql.startsWith("INSERT")).at(-1)
    expect(insert?.params?.[7]).toEqual(
      JSON.stringify({ workflow: { "4": { class_type: "CLIPTextEncode" } }, noPrompt: "4" }),
    )
  })

  it("linhas com tipo fora do enum ou ativo NULL não viram adapters", async () => {
    const executor = executorFake([
      { id: 1, nome: "ok", tipo: "llm", endpoint: "https://a.exemplo.com/v1", ativo: 1, custo_unitario_centavos: 1, unidade_custo: "token", chave_ref: null },
      { id: 2, nome: "ruim", tipo: "musica", endpoint: "https://b.exemplo.com", ativo: 1, custo_unitario_centavos: 1, unidade_custo: null, chave_ref: null },
      { id: 3, nome: "nulo", tipo: "llm", endpoint: "https://c.exemplo.com/v1", ativo: null, custo_unitario_centavos: 0, unidade_custo: null, chave_ref: null },
    ])
    const repo = new RepositorioProvedoresModelosMySql(executor)
    const ativos = await repo.listarAtivos()
    expect(ativos.map((l) => l.id)).toEqual([1])
    expect(await repo.buscarPorId(3)).toMatchObject({ ativo: false })
  })

  it("resolvedor por projeto usa a factory do CRUD (executorDoDb)", async () => {
    const executor = executorFake([])
    let obtido: unknown
    const resolvedor = new ResolvedorRepositorioProvedoresProjectDb({
      obter: async (projeto) => {
        obtido = projeto
        // `$client` é o pool mysql2 — mesma forma do módulo cofre.
        return { $client: executor }
      },
    })
    const repo = await resolvedor.paraProjeto(42)
    expect(obtido).toEqual({ id: 42 })
    expect(await repo.listarAtivos()).toEqual([])
  })
})

describe("extensão por protocolo (sem hardcode no registry)", () => {
  it("registry aceita implementar um protocolo novo via registrarProtocolo", async () => {
    const { repo, registry } = cenario()
    const linha = await repo.inserir({
      nome: "exotico-1",
      tipo: "image",
      endpoint: "ws://algo-exotico.exemplo.com",
      custoUnitarioCentavos: 3,
      unidadeCusto: "imagem",
    })
    const marcador: ImplementacaoProtocolo = {
      nome: "exotico",
      detecta: (l) => l.endpoint.startsWith("ws://"),
      criar: () => async () => ({ artefato: "feito-por-protocolo-novo" }),
    }
    registry.registrarProtocolo(marcador)
    const adapter = await registry.adapterPorId(PROJETO, linha.id)
    const saida = await adapter.gerar({ prompt: "p" })
    expect(saida.artefato).toBe("feito-por-protocolo-novo")
    expect(saida.custoReal).toBe(3)
  })
})
