// @vitest-environment node
/**
 * Regressão do bind de `executorDoDbParaAssets` (assets, produção 2026-12-15).
 *
 * Bug: o `execute` do pool mysql2 era extraído do client e chamado SOLTO
 * (`exec(sql, params)`), perdendo o `this` do pool → toda busca de assets
 * quebrava com "Cannot read properties of undefined (reading 'pool')" → 500 em
 * GET /api/marketingglobal/assets/busca → tela Assets sem listagem.
 * Mesmo padrão do bug do cofre (produção 2026-12-12); a versão canônica com
 * bind vive em `cofre-repositorio.ts` — este arquivo é a espelho fiel para o
 * caminho dos assets (a duplicação proposital das funções está documentada em
 * `assets.repositorio.ts`).
 *
 * Mock fiel ao `Pool` do mysql2: método `execute` que lê `this.pool` e falha
 * exatamente como o driver quando chamado sem receptor.
 */
import { describe, expect, it } from "vitest"
import { executorDoDbParaAssets } from "../assets.repositorio"

/** Mock fiel ao Pool do mysql2: `execute` é método que depende de `this.pool`. */
interface PoolMysql2Fake {
  pool: { nome: string }
  execute(
    this: PoolMysql2Fake | undefined,
    sql: string,
    params?: readonly unknown[],
  ): Promise<[unknown[], unknown]>
}

function criarPoolFake(registro: { sql: string; params: readonly unknown[] }[]): PoolMysql2Fake {
  return {
    pool: { nome: "projeto_8709" },
    async execute(this: PoolMysql2Fake | undefined, sql, params) {
      // Reproduz a falha do driver: sem `this` (chamada solta), acessar a
      // propriedade `pool` estoura o TypeError visto em produção.
      if (!this) {
        throw new TypeError("Cannot read properties of undefined (reading 'pool')")
      }
      registro.push({ sql, params: params ?? [] })
      return [[], this.pool.nome] as [unknown[], unknown]
    },
  }
}

describe("executorDoDbParaAssets — bind do client.execute (regressão assets 2026-12-15)", () => {
  it("prova que o mock é fiel: chamada solta do execute quebra com o erro de produção", async () => {
    const vistos: { sql: string; params: readonly unknown[] }[] = []
    const client = criarPoolFake(vistos)

    // Extração solta (padrão exato do bug): sem `this`, o pool não existe.
    const solto = client.execute as (
      sql: string,
      params?: readonly unknown[],
    ) => Promise<[unknown[], unknown]>
    await expect(solto("SELECT 1", [])).rejects.toThrow(
      "Cannot read properties of undefined (reading 'pool')",
    )
    expect(vistos).toHaveLength(0)
  })

  it("executorDoDbParaAssets devolve executor cujo execute preserva o `this` do client", async () => {
    const vistos: { sql: string; params: readonly unknown[] }[] = []
    const client = criarPoolFake(vistos)
    const db = { $client: client }

    const exec = executorDoDbParaAssets(db)
    // Com o bug (call solto), isto rejeitaria com o TypeError acima.
    const resultado = await exec.execute(
      "SELECT * FROM assets WHERE projeto_id = ? LIMIT 1",
      [8709],
    )
    expect(vistos).toHaveLength(1)
    expect(vistos[0]?.sql).toBe("SELECT * FROM assets WHERE projeto_id = ? LIMIT 1")
    expect(vistos[0]?.params).toEqual([8709])
    // `this` correto chegou ao método: retorno carrega o nome do pool.
    expect((resultado as [unknown[], unknown])[1]).toBe("projeto_8709")
  })

  it("executorDoDbParaAssets normaliza params ausentes para [] mantendo o bind", async () => {
    const vistos: { sql: string; params: readonly unknown[] }[] = []
    const exec = executorDoDbParaAssets({ $client: criarPoolFake(vistos) })

    await exec.execute("SELECT 1")
    expect(vistos).toEqual([{ sql: "SELECT 1", params: [] }])
  })

  it("fallback: db sem $client mas com query — bind preservado no ramo query", async () => {
    const vistos: { sql: string; params: readonly unknown[] }[] = []
    // Fallback drizzle-sem-getter: método `query` que também depende de `this`
    // (mesmo comportamento de receptor do pool mysql2).
    const bruto = {
      pool: { nome: "projeto_8709" },
      async query(
        this: { pool: { nome: string } } | undefined,
        sql: string,
        params?: readonly unknown[],
      ): Promise<[unknown[], unknown]> {
        if (!this) {
          throw new TypeError("Cannot read properties of undefined (reading 'pool')")
        }
        vistos.push({ sql, params: params ?? [] })
        return [[], this.pool.nome] as [unknown[], unknown]
      },
    }
    const exec = executorDoDbParaAssets(bruto)
    const resultado = await exec.execute("SELECT 1 FROM assets LIMIT 1")
    expect(vistos).toEqual([{ sql: "SELECT 1 FROM assets LIMIT 1", params: [] }])
    expect((resultado as [unknown[], unknown])[1]).toBe("projeto_8709")
  })

  it("db sem superfície SQL executável lança erro explícito (invariante preservado)", () => {
    expect(() => executorDoDbParaAssets({})).toThrow(
      "Conexão do projeto sem superfície SQL executável para a biblioteca de assets",
    )
  })
})
