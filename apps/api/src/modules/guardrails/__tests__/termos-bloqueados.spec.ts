// @vitest-environment node
/**
 * Spec do resolvedor de termos bloqueados (macro #11, guard-rails,
 * subtarefa 1). Conexão injetada (sem MySQL real), no padrão das specs
 * irmãs (cofre/orquestrador): executor fake sobre `configuracoes`.
 *
 * Critério central: o resolvedor retorna o VALOR ATUAL do registro a cada
 * chamada — sem cache em módulo — testado trocando o valor entre duas
 * validações (REQ-F-038: editar /config vale sem deploy).
 */
import { describe, expect, it } from "vitest"
import {
  LeitorTermosBloqueadosMySql,
  ResolvedorTermosBloqueadosProjectDb,
  extrairTermosBloqueados,
  validarPromptContraTermosConfig,
} from "../termos-bloqueados"
import { CHAVE_CONFIG_TERMOS_BLOQUEADOS, SLUG_PROJETO_GUARDRAILS } from "../tipos"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"

/** Executor fake com uma linha mutável em `configuracoes`. */
function executorFake(initial: { valor?: unknown } | null) {
  let registro = initial
  const chamadas: { sql: string; params: readonly unknown[] }[] = []
  const executor: ExecutorSql = {
    async execute(sql, params = []) {
      chamadas.push({ sql, params })
      if (!registro) return [[], []]
      return [[{ valor: registro.valor }], []]
    },
  }
  return {
    executor,
    chamadas,
    trocarValor(valor: unknown) {
      registro = { valor }
    },
    apagar() {
      registro = null
    },
  }
}

describe("extrairTermosBloqueados (valor json)", () => {
  it("aceita array pronto e string json (mysql2 varia entre os dois)", () => {
    expect(extrairTermosBloqueados(["fundador", "rosto"])).toEqual(["fundador", "rosto"])
    expect(extrairTermosBloqueados('["fundador"," voz "]')).toEqual(["fundador", "voz"])
  })

  it("filtra itens não-string e em branco; array vazio é lista vazia (não null)", () => {
    expect(extrairTermosBloqueados(["", "  ", 7, null, " voz "])).toEqual(["voz"])
    expect(extrairTermosBloqueados([])).toEqual([])
  })

  it("null para ausente/inválido/não-array", () => {
    expect(extrairTermosBloqueados(null)).toBeNull()
    expect(extrairTermosBloqueados(undefined)).toBeNull()
    expect(extrairTermosBloqueados("json quebrado {")).toBeNull()
    expect(extrairTermosBloqueados({ fundidor: true })).toBeNull()
  })
})

describe("LeitorTermosBloqueadosMySql", () => {
  it("lê configuracoes.chave='termos_bloqueados' e devolve o array atual", async () => {
    const f = executorFake({ valor: ["fundador"] })
    const leitor = new LeitorTermosBloqueadosMySql(f.executor)
    await expect(leitor.ler()).resolves.toEqual(["fundador"])
    expect(f.chamadas[0]?.sql).toContain("configuracoes")
    expect(f.chamadas[0]?.params).toEqual([CHAVE_CONFIG_TERMOS_BLOQUEADOS])
  })

  it("registro ausente → null (validator cai no fallback documentado)", async () => {
    const f = executorFake(null)
    const leitor = new LeitorTermosBloqueadosMySql(f.executor)
    await expect(leitor.ler()).resolves.toBeNull()
    f.trocarValor(null) // coluna NULL
    await expect(leitor.ler()).resolves.toBeNull()
  })

  it("SEM CACHE: duas chamadas leem duas vezes; valor trocado vale na hora", async () => {
    const f = executorFake({ valor: ["fundador"] })
    const leitor = new LeitorTermosBloqueadosMySql(f.executor)
    await expect(leitor.ler()).resolves.toEqual(["fundador"])
    f.trocarValor(["apenas-este-termo-novo"])
    await expect(leitor.ler()).resolves.toEqual(["apenas-este-termo-novo"])
    expect(f.chamadas).toHaveLength(2)
  })
})

describe("ResolvedorTermosBloqueadosProjectDb (factory + slug injetados)", () => {
  function resolverFake(opts?: {
    valor?: unknown
    projetoId?: number | null
  }) {
    const f = executorFake(
      opts && "valor" in opts ? { valor: opts.valor } : { valor: ["fundador"] },
    )
    const obterChamadas: number[] = []
    const slugChamadas: string[] = []
    const resolvedor = new ResolvedorTermosBloqueadosProjectDb({
      factory: {
        async obter({ id }) {
          obterChamadas.push(id)
          // superfície $client.execute que `executorDoDb` consome
          return { $client: { execute: f.executor.execute } }
        },
      },
      async obterProjetoIdPorSlug(slug) {
        slugChamadas.push(slug)
        return opts && "projetoId" in opts ? (opts.projetoId ?? null) : 77
      },
    })
    return { f, resolvedor, obterChamadas, slugChamadas }
  }

  it("slug default = marketingglobal; id vai para a factory", async () => {
    const { resolvedor, slugChamadas, obterChamadas } = resolverFake()
    const leitor = await resolvedor.paraProjeto()
    expect(slugChamadas).toEqual([SLUG_PROJETO_GUARDRAILS])
    expect(obterChamadas).toEqual([77])
    await expect(leitor.ler()).resolves.toEqual(["fundador"])
  })

  it("projeto não provisionado → erro claro (sem leitura silenciosa)", async () => {
    const { resolvedor } = resolverFake({ projetoId: null })
    await expect(resolvedor.paraProjeto("marketingglobal")).rejects.toThrow(
      /não provisionado/,
    )
  })

  it("fim a fim: trocar o registro entre duas validações muda o veredito (REQ-F-038)", async () => {
    const { f, resolvedor } = resolverFake({ valor: ["fundador"] })
    const leitor = await resolvedor.paraProjeto()

    const primeira = await validarPromptContraTermosConfig(
      "close no FUNDADOR acenando",
      leitor,
    )
    expect(primeira.bloqueado).toBe(true)
    expect(primeira.termosEncontrados).toEqual(["fundador"])

    // Admin edita /config (sem deploy): o termo sai de cena.
    f.trocarValor(["dJIbNE-nOvA"])
    const segunda = await validarPromptContraTermosConfig(
      "close no FUNDADOR acenando",
      leitor,
    )
    expect(segunda.bloqueado).toBe(false)

    // Mas o fallback faceless continua valendo mesmo com lista trocada:
    const terceira = await validarPromptContraTermosConfig(
      "mostra o rosto do fundador e a voz do alexandre",
      leitor,
    )
    expect(terceira.bloqueado).toBe(true)
    expect(terceira.termosEncontrados).toEqual([
      "rosto do fundador",
      "voz do Alexandre",
    ])

    // Registro apagado de /config → ausente → só fallback ainda bloqueia.
    f.apagar()
    const quarta = await validarPromptContraTermosConfig("slide de tipografia", leitor)
    expect(quarta.bloqueado).toBe(false)
  })
})
