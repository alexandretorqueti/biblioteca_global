// @vitest-environment node
/**
 * Spec de integração tela ↔ resolvedor (macro #11, subtarefa 5 —
 * REQ-F-037/REQ-F-039): "editar termos_bloqueados na tela e rodar a
 * validação guardrails na mesma sessão altera o resultado sem restart".
 *
 * A tela (ConfiguracoesScreen) serializa a lista de chips com
 * `montarTermosBloqueados` de `projects/marketingglobal/screens/lib-configuracoes.ts`
 * e envia o array já parseado no corpo (coluna json). Aqui o mesmo payload
 * escrito pela tela cai numa tabela `configuracoes` fake e o veredito vem da
 * superfície REAL do validador: `LeitorTermosBloqueadosMySql` (executor SQL
 * fake) + `validarPromptContraTermosConfig`, sem reiniciar nada entre a
 * gravação e a validação — o resolvedor não cacheia (uma query por leitura).
 *
 * Cobre também o contrato entre as duas pontas:
 * - a chave que a tela trata como canônica é exatamente a que o resolvedor
 *   consulta (CHAVE_CONFIG_TERMOS_BLOQUEADOS === "termos_bloqueados");
 * - lista vazia salva pela tela mantém o fallback documentado (a geração não
 *   quebra — o bloqueio nunca desliga);
 * - registro ausente (exclusão na grade) = fallback apenas;
 * - string json direto da coluna (mysql2) é tolerada pelo leitor;
 * - o form nunca entrega strings vazias/duplicadas (o banco recebe só a
 *   lista limpa que `montarTermosBloqueados` aprova).
 */
import { describe, expect, it } from "vitest"
import {
  LeitorTermosBloqueadosMySql,
  validarPromptContraTermosConfig,
} from "../termos-bloqueados"
import {
  CHAVE_CONFIG_TERMOS_BLOQUEADOS,
  TERMOS_FACELESS_FALLBACK,
} from "../tipos"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"
import {
  classeDeChave,
  montarTermosBloqueados,
} from "../../../../../../projects/marketingglobal/screens/lib-configuracoes"

// ---------------------------------------------------------------------------
// "Banco" fake: tabela configuracoes viva (chave → valor json), uma query por
// leitura — espelho do comportamento do CRUD genérico que a tela usa.
// ---------------------------------------------------------------------------

interface LinhaConfigFake {
  chave: string
  valor: unknown
}

function criarDbFake(linhas: LinhaConfigFake[]) {
  let leituras = 0
  const executor: ExecutorSql = {
    async execute(sql, params = []) {
      if (!sql.startsWith("SELECT valor FROM configuracoes")) {
        throw new Error(`SQL inesperado no resolvedor: ${sql}`)
      }
      leituras += 1
      const chave = String(params[0])
      const linha = linhas.find((l) => l.chave === chave)
      return linha ? [[{ valor: linha.valor }], []] : [[], []]
    },
  }
  return { executor, leituras: () => leituras }
}

/** O que a tela manda no corpo POST/PUT depois de `montarTermosBloqueados`. */
function payloadDaTela(chips: readonly string[]): { ok: true; valor: string[] } | { ok: false } {
  const r = montarTermosBloqueados(chips)
  return r.ok ? { ok: true as const, valor: r.valor ?? [] } : { ok: false as const }
}

/** Salva na tabela como o CRUD genérico faria (coluna json recebe o valor parseado). */
function gravarPelaTela(linhas: LinhaConfigFake[], chips: readonly string[]): void {
  const corpo = payloadDaTela(chips)
  if (!corpo.ok) throw new Error("tela não salvaria isto — validação do form barrou")
  const i = linhas.findIndex((l) => l.chave === CHAVE_CONFIG_TERMOS_BLOQUEADOS)
  const linha = { chave: CHAVE_CONFIG_TERMOS_BLOQUEADOS, valor: corpo.valor }
  if (i >= 0) linhas.splice(i, 1, linha)
  else linhas.push(linha)
}

// ---------------------------------------------------------------------------

describe("tela de Parâmetros ↔ resolvedor de termos (sem restart, mesma sessão)", () => {
  it("a chave canônica da tela é a chave que o resolvedor consulta", () => {
    expect(classeDeChave(CHAVE_CONFIG_TERMOS_BLOQUEADOS)).toBe("termos_bloqueados")
    expect(CHAVE_CONFIG_TERMOS_BLOQUEADOS).toBe("termos_bloqueados")
  })

  it("editar termos na tela muda o veredito da validação imediatamente, sem restart", async () => {
    const linhas: LinhaConfigFake[] = [
      { chave: CHAVE_CONFIG_TERMOS_BLOQUEADOS, valor: ["clone de rosto"] },
    ]
    const db = criarDbFake(linhas)
    const leitor = new LeitorTermosBloqueadosMySql(db.executor)

    const promptNovo = "criar thumbnail com marca d'água do canal no canto"
    const antes = await validarPromptContraTermosConfig(promptNovo, leitor)
    expect(antes.bloqueado).toBe(false) // o termo ainda não existe na lista

    // edição na tela: chip "marca d'água" adicionado e salvo (PUT no mesmo processo)
    gravarPelaTela(linhas, ["clone de rosto", "marca d'água"])

    const depois = await validarPromptContraTermosConfig(promptNovo, leitor)
    expect(depois.bloqueado).toBe(true)
    expect(depois.termosEncontrados).toEqual(["marca d'água"])
    expect(depois.correspondencias[0]?.trecho).toContain("marca d")

    // sem cache: cada validação relê o registro (o MESMO leitor instance viu
    // os dois estados)
    expect(db.leituras()).toBe(2)
  })

  it("lista salva vazia mantém o fallback documentado sem quebrar a geração", async () => {
    const linhas: LinhaConfigFake[] = [
      { chave: CHAVE_CONFIG_TERMOS_BLOQUEADOS, valor: ["clone de rosto"] },
    ]
    const db = criarDbFake(linhas)
    const leitor = new LeitorTermosBloqueadosMySql(db.executor)

    // a tela permite salvar a lista vazia (estado válido, aviso na UI)
    expect(payloadDaTela([])).toEqual({ ok: true, valor: [] })
    gravarPelaTela(linhas, [])

    // prompt que só o termo próprio bloquearia volta a passar — geração não quebra
    const ok = await validarPromptContraTermosConfig("mostrar o clone de rosto do apresentador", leitor)
    expect(ok.bloqueado).toBe(false)

    // o fallback do validador segue ativo mesmo com a lista vazia
    const ruim = await validarPromptContraTermosConfig("narração com a voz do Alexandre no início", leitor)
    expect(ruim.bloqueado).toBe(true)
    expect(ruim.termosEncontrados).toEqual(["voz do Alexandre"])
    expect(db.leituras()).toBe(2)
  })

  it("registro ausente (exclusão na grade) = fallback apenas, sem erro", async () => {
    const linhas: LinhaConfigFake[] = []
    const db = criarDbFake(linhas)
    const leitor = new LeitorTermosBloqueadosMySql(db.executor)

    const bom = await validarPromptContraTermosConfig("slide animado explicando o funil", leitor)
    expect(bom.bloqueado).toBe(false)

    const ruim = await validarPromptContraTermosConfig("inserir rosto do fundador na abertura", leitor)
    expect(ruim.bloqueado).toBe(true)
    expect(ruim.termosEncontrados).toEqual([TERMOS_FACELESS_FALLBACK[0]])
    expect(db.leituras()).toBe(2)
  })

  it("coluna entregue como string json (mysql2) é lida pelo resolvedor", async () => {
    const linhas: LinhaConfigFake[] = [
      { chave: CHAVE_CONFIG_TERMOS_BLOQUEADOS, valor: '["sotaque estrangeiro"]' },
    ]
    const leitor = new LeitorTermosBloqueadosMySql(criarDbFake(linhas).executor)
    const r = await validarPromptContraTermosConfig("vídeo com sotaque estrangeiro no narrador", leitor)
    expect(r.bloqueado).toBe(true)
    expect(r.termosEncontrados).toEqual(["sotaque estrangeiro"])
  })

  it("o form da tela nunca entrega lista com vazios/duplicados (contrato do serializer)", () => {
    // vazio/branco → bloqueado no editor (jamais chega ao banco pela tela)
    expect(payloadDaTela(["   "]).ok).toBe(false)
    // duplicado normalizado (caixa/acentos) → bloqueado
    expect(payloadDaTela(["Clone de Rosto", "clone de rosto"]).ok).toBe(false)
    // caso legítimo: trim e ordem preservados
    expect(payloadDaTela(["  marca d'água ", "sotaque"])).toEqual({
      ok: true,
      valor: ["marca d'água", "sotaque"],
    })
  })
})
