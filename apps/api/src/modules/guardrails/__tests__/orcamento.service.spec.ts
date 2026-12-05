// @vitest-environment node
/**
 * Spec do serviço de orçamento semanal (macro #11, guard-rails, subtarefa 2 —
 * REQ-F-010 / UC-09). Executor fake sobre `jobs`/`orcamentos`/`configuracoes`/
 * `audit_log` (mesma postura das specs irmãs: cofre/orquestrador/termos),
 * realtime spy para o push e relógio fixo em 2026-12-05 (semana 2026-W49:
 * 2026-11-30 … 2026-12-06, UTC).
 *
 * Cobre os critérios de aceite: UC-09 (alerta 80% uma única vez, bloqueio por
 * estouro sem confirmação, confirmação do Admin auditada, bloqueio absoluto a
 * 100%), conferência do gasto derivado vs. SUM(custo_real_centavos) da janela,
 * fallback de limite em /config e lacuna "sem limite" nunca silenciosa.
 */
import { describe, expect, it, vi } from "vitest"
import {
  OrcamentoSemanalService,
  ResolvedorExecutorOrcamentoProjectDb,
} from "../orcamento.service"
import type { RealtimeNotificacoesPort } from "../../orquestrador/notificador-falha"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"
import {
  ACAO_AUDIT_ALERTA_80,
  ACAO_AUDIT_CONFIRMACAO_ESTOURO,
  ACAO_AUDIT_LACUNA_SEM_LIMITE,
  CHAVE_CONFIG_LIMITE_ORCAMENTO,
} from "../orcamento"

const AGORA = new Date("2026-12-05T12:00:00Z") // sábado da 2026-W49 (2026-11-30 … 2026-12-06, UTC)
const SEMANA = "2026-W49"

interface JobFake {
  fim: string | null
  custo: number | null
}

interface LinhaOrcamentoFake {
  id: number
  semana_iso: string
  limite_centavos: number
  gasto_atual_centavos: number | null
  alertas: unknown
  confirmacao_admin: boolean | null
}

interface AuditoriaFake {
  ator: string | null
  acao: string
  entidade: string | null
  entidade_id: number | null
  payload: Record<string, unknown>
}

function dataParam(valor: string): number {
  // params chegam como "YYYY-MM-DD HH:MM:SS" (UTC naive, TZ=UTC no vitest)
  return Date.parse(valor.replace(" ", "T") + "Z")
}

/**
 * Banco fake: responde o SQL estático do serviço e expõe o estado mutado
 * (linha de orçamento, auditorias, escritas) para as asserções.
 */
function bancoFake(opts: {
  jobs?: JobFake[]
  orcamento?: Omit<LinhaOrcamentoFake, "semana_iso"> | null
  configLimite?: unknown
}) {
  const linha: LinhaOrcamentoFake | null = opts.orcamento
    ? { semana_iso: SEMANA, ...opts.orcamento }
    : null
  const auditorias: AuditoriaFake[] = []
  const escritas: string[] = []

  const executor: ExecutorSql = {
    async execute(sql, params = []) {
      const p = params as unknown[]
      if (sql.includes("FROM jobs") && sql.includes("BETWEEN")) {
        const [inicio, fim] = [dataParam(String(p[0])), dataParam(String(p[1]))]
        const soma = (opts.jobs ?? [])
          .filter((j) => j.fim !== null)
          .reduce((ac, j) => {
            const t = dataParam(String(j.fim))
            return ac + (t >= inicio && t <= fim ? (j.custo ?? 0) : 0)
          }, 0)
        return [[{ gasto_centavos: soma }], []]
      }
      if (sql.includes("FROM orcamentos") && sql.includes("semana_iso = ?")) {
        if (linha && linha.semana_iso === String(p[0])) {
          return [[{ ...linha }], []]
        }
        return [[], []]
      }
      if (sql.includes("FROM configuracoes")) {
        if (String(p[0]) === CHAVE_CONFIG_LIMITE_ORCAMENTO && opts.configLimite !== undefined) {
          return [[{ valor: opts.configLimite }], []]
        }
        return [[], []]
      }
      if (sql.includes("SELECT id FROM audit_log")) {
        const [acao, semanaIso] = [String(p[0]), String(p[1])]
        const achada = auditorias.find(
          (a) => a.acao === acao && a.payload.semanaIso === semanaIso,
        )
        return [achada ? [{ id: 1 }] : [], []]
      }
      if (sql.includes("INSERT INTO audit_log")) {
        auditorias.push({
          ator: p[0] === null ? null : String(p[0]),
          acao: String(p[1]),
          entidade: p[2] === null ? null : String(p[2]),
          entidade_id: p[3] === null ? null : Number(p[3]),
          payload: JSON.parse(String(p[4])) as Record<string, unknown>,
        })
        return [[{ affectedRows: 1 }], []]
      }
      if (sql.includes("UPDATE orcamentos SET gasto_atual_centavos")) {
        escritas.push("gasto_atual")
        if (linha) linha.gasto_atual_centavos = Number(p[0])
        return [[{ affectedRows: linha ? 1 : 0 }], []]
      }
      if (sql.includes("UPDATE orcamentos SET alertas")) {
        escritas.push("alertas")
        if (linha) linha.alertas = String(p[0])
        return [[{ affectedRows: linha ? 1 : 0 }], []]
      }
      if (sql.includes("UPDATE orcamentos SET confirmacao_admin")) {
        escritas.push("confirmacao_admin")
        if (linha) linha.confirmacao_admin = true
        return [[{ affectedRows: linha ? 1 : 0 }], []]
      }
      throw new Error(`SQL inesperado no fake: ${sql}`)
    },
  }

  return { executor, linha, auditorias, escritas }
}

function servicoFake(b: ReturnType<typeof bancoFake>, opts: {
  realtime?: RealtimeNotificacoesPort | null
  usuarioAdminId?: number | null
} = {}) {
  const pushes: unknown[] = []
  const realtime: RealtimeNotificacoesPort | null =
    opts.realtime === undefined
      ? {
          publicarNotificacoes: (input) => {
            pushes.push(input)
          },
        }
      : opts.realtime
  // `null` explícito significa "sem Admin definido" — sem default com `??`.
  const admin = Object.prototype.hasOwnProperty.call(opts, "usuarioAdminId")
    ? opts.usuarioAdminId
    : 5
  const service = new OrcamentoSemanalService({
    resolvedor: { async paraProjeto() { return b.executor } },
    realtime,
    usuarioAdminId: admin,
    agora: () => AGORA,
  })
  return { service, pushes }
}

/** Gasto sintético da 2026-W49 que soma exatamente `total` (distribuição livre). */
function jobsSomando(total: number): JobFake[] {
  const metade = Math.floor(total / 2)
  return [
    { fim: "2026-11-30 12:00:00", custo: metade },
    { fim: "2026-12-05 09:30:00", custo: total - metade },
  ]
}

describe("resolverSituacao — gasto derivado e conferência (critério de conferência)", () => {
  it("gasto retornado == SUM(custo_real_centavos) dos jobs com fim na janela ISO", async () => {
    const b = bancoFake({
      jobs: [
        { fim: "2026-11-30 00:00:00", custo: 5_000 }, // borda inicial (inclusiva)
        { fim: "2026-12-06 23:59:59", custo: 4_000 }, // borda final (inclusiva)
        { fim: "2026-12-03 15:00:00", custo: 7_000 }, // meio da semana
        { fim: "2026-12-03 16:00:00", custo: null },  // custo NULL → 0 na soma
        { fim: "2026-11-29 23:59:59", custo: 99_000 }, // semana anterior — fora
        { fim: "2026-12-07 00:00:00", custo: 88_000 }, // semana seguinte — fora
        { fim: null, custo: 77_000 },                  // job sem fim — fora
      ],
      orcamento: {
        id: 11,
        limite_centavos: 20_000,
        gasto_atual_centavos: 0,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const { service } = servicoFake(b)

    const s = await service.resolverSituacao(9)
    expect(s.gastoCentavos).toBe(5_000 + 4_000 + 7_000) // = 16000, R$160,00
    expect(s.semanaIso).toBe(SEMANA)

    // Conferência: gasto_atual sincronizado com a soma (escrita interna).
    expect(b.linha?.gasto_atual_centavos).toBe(16_000)
    expect(b.escritas.filter((e) => e === "gasto_atual")).toHaveLength(1)
  })

  it("sincronização idempotente: segunda chamada não re-escreve gasto_atual", async () => {
    const b = bancoFake({
      jobs: jobsSomando(3_000),
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 0,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const { service } = servicoFake(b)
    await service.resolverSituacao(9)
    await service.resolverSituacao(9)
    expect(b.escritas.filter((e) => e === "gasto_atual")).toHaveLength(1)
  })

  it("sem linha de orçamento na semana → limite cai em configuracoes (fallback lido na hora)", async () => {
    const b = bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: null,
      configLimite: "20000",
    })
    const { service } = servicoFake(b)
    const s = await service.resolverSituacao(9)
    expect(s.limiteCentavos).toBe(20_000)
    expect(s.origemLimite).toBe("configuracoes")
    expect(s.alerta80).toBe(true)
  })

  it("linha da semana tem precedência sobre configuracoes", async () => {
    const b = bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: {
        id: 3,
        limite_centavos: 50_000,
        gasto_atual_centavos: null,
        alertas: null,
        confirmacao_admin: null,
      },
      configLimite: 20_000,
    })
    const { service } = servicoFake(b)
    const s = await service.resolverSituacao(9)
    expect(s.limiteCentavos).toBe(50_000)
    expect(s.alerta80).toBe(false) // 32% de 50000
    expect(s.origemLimite).toBe("linha_orcamentos")
  })

  it("fallback lido SEM CACHE: trocar o valor em /config muda a decisão na hora", async () => {
    let configAtual: unknown = 50_000 // 16000/50000 = 32% → sem estouro
    const executor: ExecutorSql = {
      async execute(sql) {
        if (sql.includes("FROM jobs")) return [[{ gasto_centavos: 16_000 }], []]
        if (sql.includes("FROM orcamentos")) return [[], []] // sem linha da semana
        if (sql.includes("FROM configuracoes")) return [[{ valor: configAtual }], []]
        if (sql.includes("SELECT id FROM audit_log")) return [[], []]
        if (sql.includes("INSERT INTO audit_log")) return [[{ affectedRows: 1 }], []]
        throw new Error(`SQL inesperado no fake: ${sql}`)
      },
    }
    const service = new OrcamentoSemanalService({
      resolvedor: { async paraProjeto() { return executor } },
      realtime: null,
      agora: () => AGORA,
    })
    const antes = await service.avaliarGeracao(9, { previstoCentavos: 9_000 })
    expect(antes.decisao).toBe("permitido")

    configAtual = 20_000 // Admin edita /config sem deploy
    const depois = await service.avaliarGeracao(9, { previstoCentavos: 9_000 })
    expect(depois.decisao).toBe("bloqueado")
    expect(depois.codigo).toBe("orcamento_estouro")
  })

  it("falha fechado: resolvedor sem banco → rejeita (não gera às cegas)", async () => {
    const service = new OrcamentoSemanalService({
      resolvedor: {
        async paraProjeto() {
          throw new Error("banco do projeto indisponível")
        },
      },
      agora: () => AGORA,
    })
    await expect(service.resolverSituacao(9)).rejects.toThrow(/indisponível/)
  })
})

describe("UC-09 — alerta de 80% exatamente uma vez por semana", () => {
  it("gasto R$160,00 / limite R$200,00 → alerta80 true; push+audit+alertas uma única vez", async () => {
    const b = bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: {
        id: 7,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const { service, pushes } = servicoFake(b)

    const primeira = await service.resolverSituacao(9)
    expect(primeira.alerta80).toBe(true)
    expect(primeira.percentual).toBe(80)

    // segunda e terceira resoluções na MESMA semana: nada re-emite.
    const segunda = await service.resolverSituacao(9)
    await service.avaliarGeracao(9, { previstoCentavos: 1_000 })
    expect(segunda.alerta80).toBe(true)

    expect(pushes).toHaveLength(1)
    const push = pushes[0] as {
      projectId: number
      usuarioId: number
      type: string
      payload: { notification: Record<string, unknown> }
    }
    expect(push).toMatchObject({
      projectId: 9,
      usuarioId: 5,
      type: "notification.created",
    })
    expect(push.payload.notification).toMatchObject({
      entidade: "orcamentos",
      entidadeId: 7,
      semanaIso: SEMANA,
      percentual: 80,
      tipo: ACAO_AUDIT_ALERTA_80,
    })
    expect(String(push.payload.notification.corpo)).toContain("R$ 160,00")

    // audit_log exatamente 1 alerta; alertas json exatamente 1 entrada.
    const auditsAlerta = b.auditorias.filter((a) => a.acao === ACAO_AUDIT_ALERTA_80)
    expect(auditsAlerta).toHaveLength(1)
    expect(auditsAlerta[0]?.payload).toMatchObject({
      semanaIso: SEMANA,
      gastoCentavos: 16_000,
      limiteCentavos: 20_000,
      percentual: 80,
    })
    const alertas = JSON.parse(String(b.linha?.alertas)) as { tipo: string }[]
    expect(alertas.filter((r) => r.tipo === ACAO_AUDIT_ALERTA_80)).toHaveLength(1)
    expect(b.escritas.filter((e) => e === "alertas")).toHaveLength(1)
  })

  it("abaixo de 80% não alerta", async () => {
    const b = bancoFake({
      jobs: jobsSomando(15_999),
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const { service, pushes } = servicoFake(b)
    const s = await service.resolverSituacao(9)
    expect(s.alerta80).toBe(false)
    expect(pushes).toHaveLength(0)
    expect(b.auditorias.filter((a) => a.acao === ACAO_AUDIT_ALERTA_80)).toHaveLength(0)
  })

  it("push que explode não trava a resolução (best-effort): audit e alertas já gravados", async () => {
    const b = bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const realtime: RealtimeNotificacoesPort = {
      publicarNotificacoes: () => {
        throw new Error("gateway websocket fora do ar")
      },
    }
    const { service } = servicoFake(b, { realtime })
    const s = await service.resolverSituacao(9)
    expect(s.alerta80).toBe(true)
    expect(b.auditorias.filter((a) => a.acao === ACAO_AUDIT_ALERTA_80)).toHaveLength(1)
    expect(b.escritas).toContain("alertas")
  })

  it("sem Admin alvo → degrada para audit_log (nenhum push, alerta ainda registrado)", async () => {
    vi.stubEnv("ORQUESTRADOR_ADMIN_USUARIO_ID", "") // fallback de env desligado
    const b = bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const { service, pushes } = servicoFake(b, { usuarioAdminId: null })
    await service.resolverSituacao(9)
    expect(pushes).toHaveLength(0)
    expect(b.auditorias.filter((a) => a.acao === ACAO_AUDIT_ALERTA_80)).toHaveLength(1)
  })
})

describe("UC-09 — estouro previsto exige confirmação do Admin", () => {
  function cenarioEstouro() {
    return bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: {
        id: 7,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: [],
        confirmacao_admin: null,
      },
    })
  }

  it("gasto 16000 + previsto 9000 → estouroPrevisto true e bloqueio 'orcamento_estouro' sem confirmação", async () => {
    const b = cenarioEstouro()
    const { service } = servicoFake(b)
    const r = await service.avaliarGeracao(9, { previstoCentavos: 9_000 })
    expect(r.situacao.estouroPrevisto).toBe(true)
    expect(r.decisao).toBe("bloqueado")
    expect(r.codigo).toBe("orcamento_estouro")
    expect(r.confirmacaoRegistrada).toBe(false)
    expect(b.linha?.confirmacao_admin).toBeNull() // nada driblado
    expect(b.auditorias.filter((a) => a.acao === ACAO_AUDIT_CONFIRMACAO_ESTOURO)).toHaveLength(0)
  })

  it("confirmarEstouro=true com gasto<100% → permitido_com_confirmacao + confirmacao_admin + auditoria com ator", async () => {
    const b = cenarioEstouro()
    const { service } = servicoFake(b)
    const r = await service.avaliarGeracao(9, {
      previstoCentavos: 9_000,
      confirmarEstouro: true,
      ator: "alexandre",
    })
    expect(r.decisao).toBe("permitido_com_confirmacao")
    expect(r.codigo).toBeNull()
    expect(r.confirmacaoRegistrada).toBe(true)
    expect(r.confirmacaoAdminNaLinha).toBe(true)
    expect(b.linha?.confirmacao_admin).toBe(true)
    expect(b.escritas).toContain("confirmacao_admin")

    const audit = b.auditorias.find(
      (a) => a.acao === ACAO_AUDIT_CONFIRMACAO_ESTOURO,
    )
    expect(audit).toBeDefined()
    expect(audit?.ator).toBe("alexandre")
    expect(audit?.entidade).toBe("orcamentos")
    expect(audit?.entidade_id).toBe(7)
    expect(audit?.payload).toMatchObject({
      semanaIso: SEMANA,
      gastoCentavos: 16_000,
      limiteCentavos: 20_000,
      previstoCentavos: 9_000,
    })
  })

  it("re-confirmação na mesma semana não re-escreve confirmacao_admin, mas auditra de novo", async () => {
    const b = cenarioEstouro()
    const { service } = servicoFake(b)
    await service.avaliarGeracao(9, { previstoCentavos: 9_000, confirmarEstouro: true, ator: "alexandre" })
    const r = await service.avaliarGeracao(9, { previstoCentavos: 9_000, confirmarEstouro: true, ator: "alexandre" })
    expect(r.decisao).toBe("permitido_com_confirmacao")
    expect(r.confirmacaoAdminNaLinha).toBe(false) // segunda vez: já estava true
    expect(b.escritas.filter((e) => e === "confirmacao_admin")).toHaveLength(1)
    expect(
      b.auditorias.filter((a) => a.acao === ACAO_AUDIT_CONFIRMACAO_ESTOURO),
    ).toHaveLength(2)
  })

  it("previsto que não cruza o limite → permitido sem ritual de confirmação", async () => {
    const b = cenarioEstouro()
    const { service } = servicoFake(b)
    const r = await service.avaliarGeracao(9, { previstoCentavos: 4_000 })
    expect(r.decisao).toBe("permitido")
    expect(b.linha?.confirmacao_admin).toBeNull()
  })
})

describe("UC-09 — gasto ≥ 100% é bloqueio absoluto", () => {
  it("'orcamento_esgotado' mesmo com confirmarEstouro=true; nada é escrito como confirmação", async () => {
    const b = bancoFake({
      jobs: jobsSomando(20_000),
      orcamento: {
        id: 7,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const { service } = servicoFake(b)
    const r = await service.avaliarGeracao(9, {
      previstoCentavos: 9_000,
      confirmarEstouro: true,
      ator: "alexandre",
    })
    expect(r.decisao).toBe("bloqueado")
    expect(r.codigo).toBe("orcamento_esgotado")
    expect(r.confirmacaoRegistrada).toBe(false)
    expect(b.linha?.confirmacao_admin).toBeNull()
    expect(b.escritas).not.toContain("confirmacao_admin")
    // esgotado também dispara o alerta de 80% (≥100% implica ≥80%)
    expect(r.situacao.alerta80).toBe(true)
    expect(r.situacao.esgotado).toBe(true)
  })

  it("gasto acima do limite (jobs estouraram a semana) continua bloqueado", async () => {
    const b = bancoFake({
      jobs: jobsSomando(23_400),
      orcamento: {
        id: 7,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: null,
        confirmacao_admin: null,
      },
    })
    const { service } = servicoFake(b)
    const s = await service.resolverSituacao(9)
    expect(s.esgotado).toBe(true)
    expect(s.percentual).toBe(117)
  })
})

describe("lacuna 'sem limite' nunca silenciosa", () => {
  it("sem linha e sem config → permitido, mas audit_log registra a lacuna 1x na semana", async () => {
    const b = bancoFake({ jobs: jobsSomando(16_000), orcamento: null, configLimite: undefined })
    const { service } = servicoFake(b)

    const s = await service.resolverSituacao(9)
    expect(s.semLimite).toBe(true)
    expect(s.origemLimite).toBe("nenhuma")

    const r = await service.avaliarGeracao(9, { previstoCentavos: 90_000 })
    expect(r.decisao).toBe("permitido")

    const lacunas = b.auditorias.filter((a) => a.acao === ACAO_AUDIT_LACUNA_SEM_LIMITE)
    expect(lacunas).toHaveLength(1) // dedup por semana, mesmo sem linha orcamentos
    expect(String(lacunas[0]?.payload.lacuna)).toContain(CHAVE_CONFIG_LIMITE_ORCAMENTO)
    expect(lacunas[0]?.payload).toMatchObject({ semanaIso: SEMANA, gastoCentavos: 16_000 })
  })

  it("config com valor inválido conta como lacuna (não vira limite 0 silencioso)", async () => {
    const b = bancoFake({ jobs: jobsSomando(1_000), orcamento: null, configLimite: "R$ 200" })
    const { service } = servicoFake(b)
    const s = await service.resolverSituacao(9)
    expect(s.limiteCentavos).toBeNull()
    expect(s.semLimite).toBe(true)
    expect(b.auditorias.filter((a) => a.acao === ACAO_AUDIT_LACUNA_SEM_LIMITE)).toHaveLength(1)
  })

  it("sem linha da semana, alerta 80% via config: dedup pelo audit_log (push 1x)", async () => {
    const b = bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: null,
      configLimite: 20_000,
    })
    const { service, pushes } = servicoFake(b)
    await service.resolverSituacao(9)
    await service.resolverSituacao(9)
    await service.resolverSituacao(9)
    expect(pushes).toHaveLength(1)
    expect(b.auditorias.filter((a) => a.acao === ACAO_AUDIT_ALERTA_80)).toHaveLength(1)
    expect(b.escritas).not.toContain("alertas") // não há linha para escrever
  })
})

describe("ResolvedorExecutorOrcamentoProjectDb (wiring de produção)", () => {
  it("projetoId inválido → erro claro; válido → executor do banco do projeto", async () => {
    const chamadas: number[] = []
    const resolvedor = new ResolvedorExecutorOrcamentoProjectDb({
      async obter({ id }) {
        chamadas.push(id)
        return { $client: { execute: async () => [[{ gasto_centavos: 0 }], []] } }
      },
    })
    await expect(resolvedor.paraProjeto(0)).rejects.toThrow(/projetoId inválido/)
    await expect(resolvedor.paraProjeto(Number.NaN)).rejects.toThrow(/projetoId inválido/)
    const executor = await resolvedor.paraProjeto(42)
    expect(chamadas).toEqual([42])
    const [linhas] = await executor.execute("SELECT 1", [])
    expect(linhas).toEqual([{ gasto_centavos: 0 }])
  })
})

describe("semana explícita e default", () => {
  it("semanaIso 'AAAA-WSS' e Date são aceitas; default é a semana de agora()", async () => {
    const b = bancoFake({
      jobs: jobsSomando(16_000),
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: null,
        alertas: [],
        confirmacao_admin: null,
      },
    })
    const { service } = servicoFake(b)
    expect((await service.resolverSituacao(9, SEMANA)).semanaIso).toBe(SEMANA)
    expect((await service.resolverSituacao(9, new Date("2026-12-06T10:00:00Z"))).semanaIso).toBe(SEMANA)
    expect((await service.resolverSituacao(9)).semanaIso).toBe(SEMANA) // default = agora
  })

  it("semana ISO inválida → erro (sem consulta silenciosa)", async () => {
    const b = bancoFake({ jobs: [], orcamento: null })
    const { service } = servicoFake(b)
    await expect(service.resolverSituacao(9, "2026-W99")).rejects.toThrow(/Semana ISO/)
  })
})
