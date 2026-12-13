// @vitest-environment node
/**
 * Regressão do bind de `executorDoDb` (cofre, produção 2026-12-12).
 *
 * Bug: o `execute` do pool mysql2 era extraído do client e chamado SOLTO
 * (`exec(sql, params)`), perdendo o `this` do pool → todo acesso ao cofre
 * quebrava com "Cannot read properties of undefined (reading 'pool')" (500).
 * A spec irmã (`cofre.service.spec.ts`) não pegava o bug porque seu mock de
 * `execute` não depende de `this`.
 *
 * Este arquivo usa um mock fiel ao `Pool` do mysql2: método `execute` que lê
 * `this.pool` e falha exatamente como o driver quando chamado sem receptor.
 * Cobre o critério de aceite: o executor devolvido por `executorDoDb` preserva
 * o `this` do client (caso solto quebraria).
 */
import { describe, expect, it } from "vitest"
import { executorDoDb } from "../cofre-repositorio"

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

describe("executorDoDb — bind do client.execute (regressão cofre 2026-12-12)", () => {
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

  it("executorDoDb devolve executor cujo execute preserva o `this` do client", async () => {
    const vistos: { sql: string; params: readonly unknown[] }[] = []
    const client = criarPoolFake(vistos)
    const db = { $client: client }

    const exec = executorDoDb(db)
    // Com o bug (call solto), isto rejeitaria com o TypeError acima.
    const resultado = await exec.execute("SELECT chave FROM cofre LIMIT 1", ["k"])
    expect(vistos).toHaveLength(1)
    expect(vistos[0]?.sql).toBe("SELECT chave FROM cofre LIMIT 1")
    expect(vistos[0]?.params).toEqual(["k"])
    // `this` correto chegou ao método: retorno carrega o nome do pool.
    expect((resultado as [unknown[], unknown])[1]).toBe("projeto_8709")
  })

  it("executorDoDb normaliza params ausentes para [] mantendo o bind", async () => {
    const vistos: { sql: string; params: readonly unknown[] }[] = []
    const exec = executorDoDb({ $client: criarPoolFake(vistos) })

    await exec.execute("SELECT 1")
    expect(vistos).toEqual([{ sql: "SELECT 1", params: [] }])
  })
})
