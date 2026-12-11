// @vitest-environment node
/**
 * Testes unitários do VitrineWhatsappService (macro #10, posição 8/11 —
 * subtarefa 1). REQ-F-018/019, REQ-I-004, REQ-D-009.
 *
 * Estratégia: db fake encadeável que INTERPRETA as condições drizzle reais
 * (padrão `vitrine-ingest.service.spec.ts`) sobre as 3 tabelas do fluxo
 * (pedidos → agentes_provisionados → configuracoes_whatsapp) + transporte
 * do gateway e bridge do Console como fakes com journal compartilhado — a
 * ORDEM propagação→persistência é provada no journal, não na palavra.
 *
 * Cobre: máquina de estados pendente→qr_gerado→pareado/expirado, regeração
 * após expiração, provision no pareado, validações whitelist/lista_negra/
 * E.164, 404 por token sem vazar forma, nada persistido sem propagação
 * (ordem TOOLS.md → política BFF → persistência provada no journal),
 * falha do BFF com motivo distinguível, poll não-bloqueante com gateway
 * fora do ar e o hook `posEscrita` do painel (`propagarAlcancePorConfig`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common"
import { Column, Param as ParamReal, getTableName } from "drizzle-orm"
import {
  agentesProvisionados,
  configuracoesWhatsapp,
  pedidos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../../crud/project-db.factory"
import { VitrineWhatsappService, derivarAccountIdWhatsapp, CODIGOS_ERRO_WHATSAPP } from "../vitrine-whatsapp.service"
import { WhatsappTransporteError } from "../whatsapp.tipos"

type Registro = Record<string, unknown>

const TOKEN = "a".repeat(64)
const TOKEN_OUTRO = "b".repeat(64)
const OPENCLAW_ID = "ag-loja-77"
const ACCOUNT_ID = `vitrine-${OPENCLAW_ID}`

function isoFutura(ms = 5 * 60_000): string {
  return new Date(Date.now() + ms).toISOString()
}
function isoPassada(): string {
  return new Date(Date.now() - 10_000).toISOString()
}

// ============================================================================
// Interpretação de WHERE (eq/and) — mesma técnica dos specs da vitrine
// ============================================================================

interface Cond {
  coluna: string
  valor: unknown
}

interface Chunk {
  tipo: "coluna" | "igual" | "param" | "outro"
  nome?: string
  valor?: unknown
}

function achatarComParam(node: unknown): Chunk[] {
  if (node == null) return []
  if (Array.isArray(node)) return node.flatMap(achatarComParam)
  if (node instanceof Column) return [{ tipo: "coluna", nome: node.name }]
  if (node instanceof ParamReal) return [{ tipo: "param", valor: (node as { value: unknown }).value }]
  const bruto = node as { queryChunks?: unknown; value?: unknown }
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(achatarComParam)
  if (Array.isArray(bruto.value)) {
    const texto = bruto.value.filter((p): p is string => typeof p === "string").join("").trim()
    if (texto === "=") return [{ tipo: "igual" }]
    return bruto.value.flatMap(achatarComParam)
  }
  return [{ tipo: "outro" }]
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

function extrairEq(cond: unknown): Cond[] {
  const chunks = achatarComParam(cond)
  const conds: Cond[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
    if (b?.tipo === "igual" && chunks[i + 2]?.tipo === "param") {
      conds.push({ coluna: a.nome!, valor: chunks[i + 2]!.valor })
      i += 2
    }
  }
  return conds
}

class DbFake {
  linhas: Registro[] = []
  journal: string[] = []
  seq = 1000

  seed(tabela: string, linha: Registro): void {
    this.linhas.push({ __tabela: tabela, ...linha })
  }

  seedPedido(id: number, token: string): void {
    this.seed(getTableName(pedidos), { id, token_acompanhamento: token })
  }

  seedAgente(opts: { id: number; pedidoId: number; openclawAgenteId: string | null; nome?: string | null }): void {
    this.seed(getTableName(agentesProvisionados), {
      id: opts.id,
      pedido_id: opts.pedidoId,
      openclaw_agente_id: opts.openclawAgenteId,
      nome: opts.nome ?? null,
    })
  }

  seedConfig(opts: {
    id: number
    agenteId: number
    statusPareamento?: string
    alcance?: string
    numerosPermitidos?: unknown
    numerosBloqueados?: unknown
    ultimoQrGeradoEm?: Date | null
  }): void {
    this.seed(getTableName(configuracoesWhatsapp), {
      id: opts.id,
      agente_id: opts.agenteId,
      status_pareamento: opts.statusPareamento ?? "pendente",
      alcance: opts.alcance ?? "todos",
      numeros_permitidos: opts.numerosPermitidos ?? null,
      numeros_bloqueados: opts.numerosBloqueados ?? null,
      ultimo_qr_gerado_em: opts.ultimoQrGeradoEm ?? null,
    })
  }

  config(agenteId: number): Registro {
    const l = this.linhas.find(
      (item) => item.__tabela === getTableName(configuracoesWhatsapp) && item.agente_id === agenteId,
    )
    if (!l) throw new Error(`configuracoes_whatsapp ausente para agente ${agenteId}`)
    return l
  }

  linhasDe(tabela: string): Registro[] {
    return this.linhas.filter((l) => l.__tabela === tabela)
  }

  build(): ProjetoDb {
    const permitidas = new Set([
      getTableName(pedidos),
      getTableName(agentesProvisionados),
      getTableName(configuracoesWhatsapp),
    ])
    const colunaPorCampo = new Map<string, string>()
    for (const tabela of [pedidos, agentesProvisionados, configuracoesWhatsapp]) {
      for (const [campo, coluna] of Object.entries(tabela as unknown as Record<string, unknown>)) {
        const nome = (coluna as { name?: unknown } | null)?.name
        if (typeof nome === "string") colunaPorCampo.set(`${getTableName(tabela)}.${campo}`, nome)
      }
    }
    const casa = (conds: Cond[], linha: Registro): boolean =>
      conds.every((c) => igual(linha[c.coluna], c.valor))

    return {
      select: (proj: Record<string, unknown>) => ({
        from: (tabela: unknown) => {
          const nome = getTableName(tabela as never)
          if (!permitidas.has(nome)) throw new Error(`whatsapp consultou tabela inesperada: ${nome}`)
          return {
            where: (cond: unknown) => {
              const conds = extrairEq(cond)
              return {
                limit: () => {
                  this.journal.push(`select:${nome}`)
                  const saida = this.linhasDe(nome)
                    .filter((l) => casa(conds, l))
                    .map((l) => {
                      const item: Registro = {}
                      for (const [alias, coluna] of Object.entries(proj)) {
                        item[alias] = l[(coluna as Column).name] ?? null
                      }
                      return item
                    })
                  return Promise.resolve(saida)
                },
              }
            },
          }
        },
      }),
      insert: (tabela: unknown) => ({
        values: (valores: Registro) => {
          const nome = getTableName(tabela as never)
          if (nome !== getTableName(configuracoesWhatsapp)) {
            throw new Error(`whatsapp inseriu tabela inesperada: ${nome}`)
          }
          this.journal.push(`insert:${nome}`)
          const linha: Registro = {
            __tabela: nome,
            id: ++this.seq,
            // defaults do schema.ts reproduzidos pelo fake
            status_pareamento: "pendente",
            alcance: "todos",
            numeros_permitidos: null,
            numeros_bloqueados: null,
            ultimo_qr_gerado_em: null,
          }
          for (const [campo, valor] of Object.entries(valores)) {
            linha[colunaPorCampo.get(`${nome}.${campo}`) ?? campo] = valor
          }
          this.linhas.push(linha)
          return Promise.resolve([{ insertId: linha.id }])
        },
      }),
      update: (tabela: unknown) => ({
        set: (valores: Registro) => ({
          where: (cond: unknown) => {
            const nome = getTableName(tabela as never)
            const conds = extrairEq(cond)
            if (nome === getTableName(agentesProvisionados)) {
              // task-p16-1271 (subtarefa 2): persistência da auto-recriação —
              // o fake SÓ aceita o update guardado (WHERE id + openclaw_agente_id)
              // tocando exclusivamente a coluna openclaw_agente_id.
              const temId = conds.some((c) => c.coluna === "id")
              const temColuna = conds.some((c) => c.coluna === "openclaw_agente_id")
              if (!temId || !temColuna) {
                throw new Error("UPDATE de agentes_provisionados exige WHERE id + openclaw_agente_id")
              }
              const campos = Object.keys(valores)
              if (campos.length !== 1 || campos[0] !== "openclawAgenteId") {
                throw new Error(`UPDATE de agentes_provisionados só pode tocar openclaw_agente_id (${campos.join(",")})`)
              }
              this.journal.push(`update:${nome}`)
              let afetadas = 0
              for (const linha of this.linhasDe(nome)) {
                if (!casa(conds, linha)) continue
                linha.openclaw_agente_id = valores.openclawAgenteId
                afetadas += 1
              }
              return Promise.resolve([{ affectedRows: afetadas }])
            }
            if (nome !== getTableName(configuracoesWhatsapp)) {
              throw new Error(`whatsapp alterou tabela inesperada: ${nome}`)
            }
            // barreira do fake: update de config exige WHERE id + agente_id
            // (nada de update por id solto — isolamento provado na query).
            const temId = conds.some((c) => c.coluna === "id")
            const temAgente = conds.some((c) => c.coluna === "agente_id")
            if (!temId || !temAgente) {
              throw new Error("UPDATE de configuracoes_whatsapp exige WHERE id + agente_id")
            }
            this.journal.push(`update:${nome}`)
            let affectedRows = 0
            for (const linha of this.linhasDe(nome)) {
              if (!casa(conds, linha)) continue
              for (const [campo, valor] of Object.entries(valores)) {
                linha[colunaPorCampo.get(`${nome}.${campo}`) ?? campo] = valor
              }
              affectedRows += 1
            }
            return Promise.resolve([{ affectedRows }])
          },
        }),
      }),
    } as unknown as ProjetoDb
  }
}

// ============================================================================
// Fakes de gateway (transporte) e Console (arquivos de contexto)
// ============================================================================

interface TransporteFake {
  chamadas: Array<{ endpoint: string; payload: unknown }>
  loginStart: ReturnType<typeof vi.fn>
  gatewayStatus: ReturnType<typeof vi.fn>
  provision: ReturnType<typeof vi.fn>
  sincronizarPolitica: ReturnType<typeof vi.fn>
}

function montarTransporte(journal: string[]): TransporteFake {
  const chamadas: TransporteFake["chamadas"] = []
  const loginStart = vi.fn(async (accountId: string) => {
    chamadas.push({ endpoint: "login/start", payload: { accountId } })
    return { qr: "data:image/png;base64,QUJDRA==", expiresAt: isoFutura() }
  })
  const gatewayStatus = vi.fn(async () => {
    chamadas.push({ endpoint: "status", payload: undefined })
    return [] as unknown[]
  })
  const provision = vi.fn(async (entrada: unknown) => {
    chamadas.push({ endpoint: "provision", payload: entrada })
    return { ok: true }
  })
  const sincronizarPolitica = vi.fn(async (entrada: unknown) => {
    journal.push("gateway:policy")
    chamadas.push({ endpoint: "policy", payload: entrada })
    return { ok: true }
  })
  return { chamadas, loginStart, gatewayStatus, provision, sincronizarPolitica }
}

interface ConsoleFake {
  escreverArquivosContexto: ReturnType<typeof vi.fn>
  chamadas: Array<{ agentId: string; arquivos: Array<{ nome: string; conteudo: string }> }>
  falhar: boolean
}

function montarConsole(journal: string[]): ConsoleFake {
  const chamadas: ConsoleFake["chamadas"] = []
  let falhar = false
  const escreverArquivosContexto = vi.fn(
    async (entrada: { agentId: string; arquivos: Array<{ nome: string; conteudo: string }> }) => {
      if (falhar) throw new Error("console indisponível (simulado)")
      journal.push("console:files")
      chamadas.push(entrada)
      return {
        ok: true,
        agentId: entrada.agentId,
        workspace: "/workspaces/ag",
        files: entrada.arquivos.map((a) => ({ name: a.nome, missing: false })),
      }
    },
  )
  return {
    escreverArquivosContexto,
    chamadas,
    get falhar() {
      return falhar
    },
    set falhar(v: boolean) {
      falhar = v
    },
  }
}

// ============================================================================
// Harness
// ============================================================================

interface Harness {
  db: DbFake
  transporte: TransporteFake
  console: ConsoleFake
  service: VitrineWhatsappService
  vitrineChamadas: { value: number }
}

function montar(): Harness {
  const db = new DbFake()
  const transporte = montarTransporte(db.journal)
  const consoleBridge = montarConsole(db.journal)
  const vitrineChamadas = { value: 0 }
  const vitrine = {
    obterDbProjeto: async () => {
      vitrineChamadas.value += 1
      return db.build()
    },
  }
  const service = new VitrineWhatsappService(
    vitrine as never,
    consoleBridge as never,
    transporte as never,
  )
  db.seedPedido(10, TOKEN)
  db.seedAgente({ id: 20, pedidoId: 10, openclawAgenteId: OPENCLAW_ID, nome: "Atendente Loja" })
  return { db, transporte, console: consoleBridge, service, vitrineChamadas }
}

// ============================================================================
// POST .../whatsapp/qr
// ============================================================================

describe("gerarQr — linha idempotente + login/start + qr_gerado", () => {
  let h: Harness

  beforeEach(() => {
    h = montar()
  })

  it("cria a linha (unique agente), chama o gateway com accountId estável e persiste qr_gerado", async () => {
    const resposta = await h.service.gerarQr(TOKEN)

    expect(resposta.qr).toMatch(/^data:/)
    expect(resposta.expiresAt).toBeTruthy()
    expect(h.transporte.loginStart).toHaveBeenCalledWith(ACCOUNT_ID)

    const linha = h.db.config(20)
    expect(linha.status_pareamento).toBe("qr_gerado")
    expect(linha.ultimo_qr_gerado_em).toBeInstanceOf(Date)
    // linha criada exatamente uma vez
    expect(h.db.journal.filter((j) => j.startsWith("insert:"))).toHaveLength(1)
  })

  it("reuso da linha existente — segundo POST não duplica insert (idempotência por agente)", async () => {
    await h.service.gerarQr(TOKEN)
    await h.service.gerarQr(TOKEN)
    expect(h.db.journal.filter((j) => j.startsWith("insert:"))).toHaveLength(1)
    expect(h.db.linhasDe(getTableName(configuracoesWhatsapp))).toHaveLength(1)
  })

  it("accountId é derivada do openclaw_agente_id com sanitizer determinístico", () => {
    expect(derivarAccountIdWhatsapp("ag-loja-77")).toBe("vitrine-ag-loja-77")
    expect(derivarAccountIdWhatsapp("a/b c")).toBe("vitrine-a-b-c")
    expect(derivarAccountIdWhatsapp("x".repeat(200)).length).toBeLessThanOrEqual(100)
  })

  it("regeração permitida após 'expirado'", async () => {
    h.db.seedConfig({ id: 5, agenteId: 20, statusPareamento: "expirado" })
    const resposta = await h.service.gerarQr(TOKEN)
    expect(resposta.qr).toMatch(/^data:/)
    expect(h.db.config(20).status_pareamento).toBe("qr_gerado")
    expect(h.transporte.chamadas.filter((c) => c.endpoint === "login/start")).toHaveLength(1)
  })

  it("'pareado' NÃO re-gera (409) — pareamento ativo não é desfeito por QR novo", async () => {
    h.db.seedConfig({ id: 5, agenteId: 20, statusPareamento: "pareado" })
    await expect(h.service.gerarQr(TOKEN)).rejects.toThrow(ConflictException)
    expect(h.transporte.loginStart).not.toHaveBeenCalled()
    expect(h.db.config(20).status_pareamento).toBe("pareado")
  })

  it("agente ainda sem openclaw_agente_id → 409 claro, sem tocar o gateway", async () => {
    h.db.seedPedido(11, TOKEN_OUTRO)
    h.db.seedAgente({ id: 21, pedidoId: 11, openclawAgenteId: null, nome: "Sem OpenClaw" })
    await expect(h.service.gerarQr(TOKEN_OUTRO)).rejects.toThrow(ConflictException)
    expect(h.transporte.loginStart).not.toHaveBeenCalled()
  })

  it("gateway fora do ar → 502 claro e status NÃO migra para qr_gerado", async () => {
    h.transporte.loginStart.mockRejectedValueOnce(
      new WhatsappTransporteError({ motivo: "rede", mensagem: "falha de rede (simulada)" }),
    )
    await expect(h.service.gerarQr(TOKEN)).rejects.toThrow(BadGatewayException)
    expect(h.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
    const linha = h.db.config(20) // linha criada antes da chamada ao gateway
    expect(linha.status_pareamento).toBe("pendente")
  })

  it("resposta do gateway fora do contrato (qr não data URL) → 502 sem cache sujo", async () => {
    h.transporte.loginStart.mockResolvedValueOnce({ qr: "https://exemplo/qr.png", expiresAt: isoFutura() })
    await expect(h.service.gerarQr(TOKEN)).rejects.toThrow(BadGatewayException)
    expect(h.db.config(20).status_pareamento).toBe("pendente")
  })
})

// ============================================================================
// GET .../whatsapp — poll não-bloqueante
// ============================================================================

describe("consultar — poll via status() (nunca login/wait)", () => {
  let h: Harness

  beforeEach(() => {
    h = montar()
  })

  it("sem linha de configuração → 'pendente' (allow-list do contrato, nada interno)", async () => {
    const resposta = await h.service.consultar(TOKEN)
    expect(resposta).toEqual({
      statusPareamento: "pendente",
      qr: null,
      expiresAt: null,
      alcance: "todos",
      numerosPermitidos: null,
      numerosBloqueados: null,
    })
    // Configuração inexistente = pareamento nunca iniciado: nada a refletir
    // do gateway (poll não dispara side-effect para cliente virgem).
    expect(h.transporte.gatewayStatus).not.toHaveBeenCalled()
  })

  it("conectada → provision(accountId→openclaw, nome) e status 'pareado' persistido", async () => {
    h.db.seedConfig({ id: 5, agenteId: 20, statusPareamento: "qr_gerado", ultimoQrGeradoEm: new Date() })
    h.transporte.gatewayStatus.mockResolvedValueOnce([
      { accountId: ACCOUNT_ID, connected: true, phone: "11999998888" },
    ])

    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.statusPareamento).toBe("pareado")
    expect(resposta.qr).toBeNull()
    expect(h.transporte.provision).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      agentId: OPENCLAW_ID,
      displayName: "Atendente Loja",
    })
    expect(h.db.config(20).status_pareamento).toBe("pareado")
    // poll NÃO usa login/wait (transporte não tem o método — critério estrutural)
    expect("loginWait" in h.transporte).toBe(false)
  })

  it("pareado não re-provisiona a cada poll (side-effect único na transição)", async () => {
    h.db.seedConfig({ id: 5, agenteId: 20, statusPareamento: "pareado" })
    h.transporte.gatewayStatus.mockResolvedValue([{
      accountId: ACCOUNT_ID,
      connected: true,
      phone: "11999998888",
    }])
    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.statusPareamento).toBe("pareado")
    expect(h.transporte.provision).not.toHaveBeenCalled()
  })

  it("provision falha → permanece 'qr_gerado', nada persistido como pareado", async () => {
    h.db.seedConfig({ id: 5, agenteId: 20, statusPareamento: "qr_gerado", ultimoQrGeradoEm: new Date() })
    h.transporte.gatewayStatus.mockResolvedValueOnce([
      { accountId: ACCOUNT_ID, connected: true, phone: null },
    ])
    h.transporte.provision.mockRejectedValueOnce(
      new WhatsappTransporteError({ motivo: "http", mensagem: "gateway 500", status: 500 }),
    )

    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.statusPareamento).toBe("qr_gerado")
    expect(h.db.config(20).status_pareamento).toBe("qr_gerado")
  })

  it("não conectada com QR válido em cache → 'qr_gerado' com qr/expiresAt do cache", async () => {
    const respostaQr = await h.service.gerarQr(TOKEN)
    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.statusPareamento).toBe("qr_gerado")
    expect(resposta.qr).toBe(respostaQr.qr)
    expect(resposta.expiresAt).toBe(respostaQr.expiresAt)
  })

  it("expiração ultrapassada (sem cache, ultimo_qr_gerado_em antigo) → 'expirado' persistido", async () => {
    h.db.seedConfig({
      id: 5,
      agenteId: 20,
      statusPareamento: "qr_gerado",
      ultimoQrGeradoEm: new Date(Date.now() - 10 * 60_000),
    })
    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.statusPareamento).toBe("expirado")
    expect(resposta.qr).toBeNull()
    expect(h.db.config(20).status_pareamento).toBe("expirado")
  })

  it("QR vencido anunciado pelo gateway (cache com expiresAt no passado) → 'expirado'", async () => {
    h.transporte.loginStart.mockResolvedValueOnce({ qr: "data:image/png;base64,QUJDRA==", expiresAt: isoPassada() })
    await h.service.gerarQr(TOKEN)

    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.statusPareamento).toBe("expirado")
    expect(h.db.config(20).status_pareamento).toBe("expirado")
  })

  it("expirado → re-regenerável: POST de novo volta para 'qr_gerado'", async () => {
    h.db.seedConfig({
      id: 5,
      agenteId: 20,
      statusPareamento: "qr_gerado",
      ultimoQrGeradoEm: new Date(Date.now() - 10 * 60_000),
    })
    await h.service.consultar(TOKEN)
    expect(h.db.config(20).status_pareamento).toBe("expirado")

    const novo = await h.service.gerarQr(TOKEN)
    expect(novo.qr).toMatch(/^data:/)
    expect(h.db.config(20).status_pareamento).toBe("qr_gerado")
  })

  it("gateway fora do ar NÃO quebra o poll: devolve estado persistido, sem escrever", async () => {
    h.db.seedConfig({ id: 5, agenteId: 20, statusPareamento: "qr_gerado", ultimoQrGeradoEm: new Date() })
    h.transporte.gatewayStatus.mockRejectedValueOnce(
      new WhatsappTransporteError({ motivo: "timeout", mensagem: "gateway silencioso" }),
    )
    const antes = [...h.db.journal]
    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.statusPareamento).toBe("qr_gerado")
    expect(h.db.journal.filter((j) => j.startsWith("update:"))).toEqual(
      antes.filter((j) => j.startsWith("update:")),
    )
  })

  it("numerosPermitidos string JSON no banco sai como lista no poll", async () => {
    h.db.seedConfig({
      id: 5,
      agenteId: 20,
      statusPareamento: "pendente",
      alcance: "whitelist",
      numerosPermitidos: '["+5511999998888"]',
    })
    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.alcance).toBe("whitelist")
    expect(resposta.numerosPermitidos).toEqual(["+5511999998888"])
  })

  it("numerosBloqueados string JSON no banco sai como lista normalizada no poll", async () => {
    h.db.seedConfig({
      id: 5,
      agenteId: 20,
      statusPareamento: "pendente",
      alcance: "lista_negra",
      numerosBloqueados: '["+5521988887777", "+5511999998888"]',
    })
    const resposta = await h.service.consultar(TOKEN)
    expect(resposta.alcance).toBe("lista_negra")
    expect(resposta.numerosBloqueados).toEqual(["+5521988887777", "+5511999998888"])
    expect(resposta.numerosPermitidos).toBeNull()
  })
})

// ============================================================================
// PUT .../whatsapp/alcance
// ============================================================================

describe("definirAlcance — valida → TOOLS.md → política BFF → só então persiste", () => {
  let h: Harness

  beforeEach(() => {
    h = montar()
    h.db.seedConfig({ id: 5, agenteId: 20 })
  })

  it("'todos' propaga o bloco e grava sem lista", async () => {
    const resposta = await h.service.definirAlcance(TOKEN, { alcance: "todos" })
    expect(resposta).toEqual({
      alcance: "todos",
      numerosPermitidos: null,
      numerosBloqueados: null,
    })

    expect(h.console.chamadas).toHaveLength(1)
    const arquivos = h.console.chamadas[0]!.arquivos
    // SOMENTE TOOLS.md — os 5 contextos do provisionamento permanecem
    // (semântica aditiva do PUT por arquivo; nunca enviamos os demais).
    expect(arquivos).toHaveLength(1)
    expect(arquivos[0]!.nome).toBe("TOOLS.md")
    expect(arquivos[0]!.conteudo).toContain("**todos**")
    // BFF ciente da política: fora de lista_negra a lista vai vazia (limpa
    // bloqueios residuais no gateway).
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      bloqueados: [],
      alcance: "todos",
    })

    const linha = h.db.config(20)
    expect(linha.alcance).toBe("todos")
    expect(linha.numeros_permitidos).toBeNull()
    expect(linha.numeros_bloqueados).toBeNull()
  })

  it("agente recriado no console: aoRecriar atualiza só a coluna guardada e a política BFF segue o id EFETIVO (task-p16-1271)", async () => {
    h.console.escreverArquivosContexto.mockImplementation(
      async (
        entrada: {
          agentId: string
          arquivos: Array<{ nome: string; conteudo: string }>
          recriacao?: { aoRecriar?: (novo: string) => Promise<void> }
        },
      ) => {
        // Espelha o serviço auto-curado: PUT falhou por agente ausente,
        // console recriou com id DIFERENTE → callback + resposta com id novo.
        await entrada.recriacao?.aoRecriar?.("oc-NOVO")
        return {
          ok: true,
          agentId: "oc-NOVO",
          workspace: "/workspaces/ag",
          files: entrada.arquivos.map((a) => ({ name: a.nome, missing: false })),
        }
      },
    )

    const resposta = await h.service.definirAlcance(TOKEN, { alcance: "todos" })

    expect(resposta.alcance).toBe("todos")
    // Contexto de auto-cura chegou à escrita (nome persistido + workspace do pedido).
    const primeira = h.console.escreverArquivosContexto.mock.calls[0]![0] as unknown as {
      agentId: string
      recriacao?: { nome?: string; subcaminho?: string }
    }
    expect(primeira.agentId).toBe(OPENCLAW_ID)
    expect(primeira.recriacao).toMatchObject({
      nome: "Atendente Loja",
      subcaminho: "vitrine-ia/pedido-10",
    })
    // Coluna atualizada pelo update GUARDADO (o fake valida o WHERE).
    const agente = h.db.linhasDe(getTableName(agentesProvisionados)).find((l) => l.id === 20)!
    expect(agente.openclaw_agente_id).toBe("oc-NOVO")
    expect(h.db.journal).toContain(`update:${getTableName(agentesProvisionados)}`)
    // Política vai para a conta do id EFETIVO, não para a fantasma.
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: derivarAccountIdWhatsapp("oc-NOVO"),
      bloqueados: [],
      alcance: "todos",
    })
  })

  it("'whitelist' com E.164 propaga números e persiste a lista", async () => {
    const resposta = await h.service.definirAlcance(TOKEN, {
      alcance: "whitelist",
      numerosPermitidos: ["+5521988887777", "+5511999998888"],
    })
    expect(resposta.alcance).toBe("whitelist")
    expect(resposta.numerosPermitidos).toEqual(["+5521988887777", "+5511999998888"])

    const conteudo = h.console.chamadas[0]!.arquivos[0]!.conteudo
    expect(conteudo).toContain("**whitelist**")
    expect(conteudo).toContain("+5511999998888")
    expect(conteudo).toContain("+5521988887777")

    const linha = h.db.config(20)
    expect(linha.alcance).toBe("whitelist")
    expect(linha.numeros_permitidos).toEqual(["+5521988887777", "+5511999998888"])
    expect(linha.numeros_bloqueados).toBeNull()
    expect(resposta.numerosBloqueados).toBeNull()
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      bloqueados: [],
      alcance: "whitelist",
    })
  })

  it("'lista_negra' grava TOOLS.md v2 + política no BFF + as duas colunas", async () => {
    const resposta = await h.service.definirAlcance(TOKEN, {
      alcance: "lista_negra",
      numerosBloqueados: ["+5521988887777", "+5511999998888"],
    })
    expect(resposta).toEqual({
      alcance: "lista_negra",
      numerosPermitidos: null,
      numerosBloqueados: ["+5521988887777", "+5511999998888"],
    })

    const conteudo = h.console.chamadas[0]!.arquivos[0]!.conteudo
    expect(conteudo).toContain("vitrine-whatsapp:alcance:v2")
    expect(conteudo).toContain("**lista_negra**")
    expect(conteudo).toContain("+5511999998888")
    expect(conteudo).toContain("+5521988887777")
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      bloqueados: ["+5521988887777", "+5511999998888"],
      alcance: "lista_negra",
    })

    const linha = h.db.config(20)
    expect(linha.alcance).toBe("lista_negra")
    expect(linha.numeros_bloqueados).toEqual(["+5521988887777", "+5511999998888"])
    expect(linha.numeros_permitidos).toBeNull()
  })

  it("'todos' limpa as duas listas (colunas, TOOLS.md e BFF)", async () => {
    const anterior = h.db.config(20)
    anterior.alcance = "lista_negra"
    anterior.numeros_bloqueados = ["+5511999998888"]
    anterior.numeros_permitidos = ["+5521988887777"]

    const resposta = await h.service.definirAlcance(TOKEN, { alcance: "todos" })
    expect(resposta.numerosPermitidos).toBeNull()
    expect(resposta.numerosBloqueados).toBeNull()
    const linha = h.db.config(20)
    expect(linha.alcance).toBe("todos")
    expect(linha.numeros_permitidos).toBeNull()
    expect(linha.numeros_bloqueados).toBeNull()
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      bloqueados: [],
      alcance: "todos",
    })
  })

  it("ordem provada no journal: console → política BFF → update do banco", async () => {
    await h.service.definirAlcance(TOKEN, { alcance: "todos" })
    const iConsole = h.db.journal.indexOf("console:files")
    const iPolicy = h.db.journal.indexOf("gateway:policy")
    const iUpdate = h.db.journal.findIndex((j) => j.startsWith("update:"))
    expect(iConsole).toBeGreaterThanOrEqual(0)
    expect(iPolicy).toBeGreaterThan(iConsole)
    expect(iUpdate).toBeGreaterThan(iPolicy)
  })

  it("falha do Console → 502 claro, BFF não é chamado e NADA persistido", async () => {
    const anterior = h.db.config(20)
    anterior.alcance = "whitelist"
    anterior.numeros_permitidos = ["+5511999998888"]
    h.console.falhar = true
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "todos" }),
    ).rejects.toThrow(BadGatewayException)
    expect(h.transporte.sincronizarPolitica).not.toHaveBeenCalled()
    const linha = h.db.config(20)
    expect(linha.alcance).toBe("whitelist")
    expect(linha.numeros_permitidos).toEqual(["+5511999998888"])
  })

  it("falha do BFF (indisponível) → 502 com motivo, TOOLS.md feito mas NADA persistido", async () => {
    const anterior = h.db.config(20)
    anterior.alcance = "whitelist"
    anterior.numeros_permitidos = ["+5511999998888"]
    h.transporte.sincronizarPolitica.mockRejectedValueOnce(
      new WhatsappTransporteError({
        motivo: "rede",
        mensagem: "falha de rede ao contatar o gateway WhatsApp (/api/whatsapp/policy)",
      }),
    )
    const erro = await h.service
      .definirAlcance(TOKEN, { alcance: "lista_negra", numerosBloqueados: ["+5521988887777"] })
      .then(() => null, (e: unknown) => e as BadGatewayException)
    expect(erro).toBeInstanceOf(BadGatewayException)
    expect(erro!.message).toMatch(/gateway WhatsApp/)
    expect(erro!.message).toMatch(/Tente novamente/)
    expect(erro!.message).not.toMatch(/VITRINE_WHATSAPP_BFF_UPSTREAM/)
    expect(h.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
    const linha = h.db.config(20)
    expect(linha.alcance).toBe("whitelist")
    expect(linha.numeros_bloqueados ?? null).toBeNull()
  })

  it("BFF sem configuração → 502 distingue configuração de indisponibilidade", async () => {
    h.transporte.sincronizarPolitica.mockRejectedValueOnce(
      new WhatsappTransporteError({
        motivo: "config",
        mensagem:
          "Variável de ambiente ausente: VITRINE_WHATSAPP_BFF_UPSTREAM — copie .env.example para .env e ajuste.",
      }),
    )
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "lista_negra", numerosBloqueados: ["+5521988887777"] }),
    ).rejects.toThrow(/Configuração do gateway WhatsApp ausente.*VITRINE_WHATSAPP_BFF_UPSTREAM/)
    expect(h.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
  })

  it("BFF sem o endpoint de política (404) → 502 com mensagem própria de endpoint", async () => {
    h.transporte.sincronizarPolitica.mockRejectedValueOnce(
      new WhatsappTransporteError({
        motivo: "http",
        mensagem: "Gateway WhatsApp respondeu HTTP 404 em /api/whatsapp/policy",
        status: 404,
      }),
    )
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "lista_negra", numerosBloqueados: ["+5521988887777"] }),
    ).rejects.toThrow(/não atende \/api\/whatsapp\/policy/)
    expect(h.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
  })

  it("whitelist sem números → 400 claro, sem propagação nem escrita", async () => {
    await expect(h.service.definirAlcance(TOKEN, { alcance: "whitelist" })).rejects.toThrow(BadRequestException)
    expect(h.console.chamadas).toHaveLength(0)
    expect(h.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
  })

  it("número inválido → 400 nomeando E.164", async () => {
    const erro = await h.service
      .definirAlcance(TOKEN, { alcance: "whitelist", numerosPermitidos: ["11999998888"] })
      .then(() => null, (e: unknown) => e as BadRequestException)
    expect(erro).toBeInstanceOf(BadRequestException)
    const resposta = (erro as BadRequestException).getResponse() as {
      message: string
      details: Array<{ caminho: string; problema: string }>
    }
    expect(resposta.message).toBe("Configuração de alcance inválida")
    expect(resposta.details.some((d) => /E\.164/.test(d.problema))).toBe(true)
  })

  it("payload com chave de fluxo (statusPareamento) → 400 strict", async () => {
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "todos", statusPareamento: "pareado" }),
    ).rejects.toThrow(BadRequestException)
  })

  it("'todos' com lista → 400 (estado ambíguo não persiste)", async () => {
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "todos", numerosPermitidos: ["+5511999998888"] }),
    ).rejects.toThrow(BadRequestException)
  })

  it("'lista_negra' sem números → 400 claro, sem propagação nem escrita", async () => {
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "lista_negra" }),
    ).rejects.toThrow(BadRequestException)
    expect(h.console.chamadas).toHaveLength(0)
    expect(h.transporte.sincronizarPolitica).not.toHaveBeenCalled()
    expect(h.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
  })

  it("'lista_negra' com número não-E.164 → 400, nada propagado", async () => {
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "lista_negra", numerosBloqueados: ["21988887777"] }),
    ).rejects.toThrow(BadRequestException)
    expect(h.console.chamadas).toHaveLength(0)
  })

  it("'todos' com numerosBloqueados → 400 strict/refine (sem estado ambíguo)", async () => {
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "todos", numerosBloqueados: ["+5511999998888"] }),
    ).rejects.toThrow(BadRequestException)
  })

  it("payload 'db' no corpo jamais seleciona banco (strict + db só do factory)", async () => {
    await expect(
      h.service.definirAlcance(TOKEN, { alcance: "todos", db: "outro_schema" }),
    ).rejects.toThrow(BadRequestException)
    expect(h.vitrineChamadas.value).toBe(0)
  })

  it("agente sem openclaw_agente_id → 409 antes de qualquer propagação", async () => {
    h.db.seedPedido(11, TOKEN_OUTRO)
    h.db.seedAgente({ id: 21, pedidoId: 11, openclawAgenteId: null, nome: "Sem OpenClaw" })
    h.db.seedConfig({ id: 6, agenteId: 21 })
    await expect(h.service.definirAlcance(TOKEN_OUTRO, { alcance: "todos" })).rejects.toThrow(ConflictException)
    expect(h.console.chamadas).toHaveLength(0)
  })
})

// ============================================================================
// Token de acompanhamento — 404 sem vazar formato
// ============================================================================

describe("resolução token→pedido→agente (REQ-I-004)", () => {
  let h: Harness

  beforeEach(() => {
    h = montar()
    h.db.seedConfig({ id: 5, agenteId: 20 })
  })

  for (const operacao of [
    () => h.service.gerarQr("nao-e-hex"),
    () => h.service.consultar("nao-e-hex"),
    () => h.service.definirAlcance("nao-e-hex", { alcance: "todos" }),
  ]) {
    it("token fora do formato → 404 ANTES de abrir conexão", async () => {
      await expect(operacao()).rejects.toThrow(NotFoundException)
      expect(h.vitrineChamadas.value).toBe(0)
    })
  }

  it("token bem-formado de outro pedido → 404 idêntico (não revela existência)", async () => {
    const outro = "c".repeat(64)
    await expect(h.service.consultar(outro)).rejects.toThrow("Pedido não encontrado.")
  })

  it("pedido sem agente provisionado → 404 com mensagem própria, sem gateway", async () => {
    const semAgente = "d".repeat(64)
    h.db.seedPedido(12, semAgente)
    await expect(h.service.gerarQr(semAgente)).rejects.toThrow(NotFoundException)
    expect(h.transporte.loginStart).not.toHaveBeenCalled()
  })
})

// ============================================================================
// Hook do painel — propagarAlcancePorConfig (posEscrita do CRUD)
// ============================================================================

describe("propagarAlcancePorConfig — REQ-D-009 pelo CRUD do painel", () => {
  let h: Harness
  let db: ProjetoDb

  beforeEach(() => {
    h = montar()
    db = h.db.build()
  })

  it("linha whitelist com números válidos → propaga TOOLS.md com alcance + lista", async () => {
    await h.service.propagarAlcancePorConfig(db, {
      id: 5,
      agenteId: 20,
      alcance: "whitelist",
      numerosPermitidos: ["+5511999998888"],
    })
    expect(h.console.chamadas).toHaveLength(1)
    const conteudo = h.console.chamadas[0]!.arquivos[0]!.conteudo
    expect(conteudo).toContain("**whitelist**")
    expect(conteudo).toContain("+5511999998888")
    expect(h.console.chamadas[0]!.agentId).toBe(OPENCLAW_ID)
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      bloqueados: [],
      alcance: "whitelist",
    })
  })

  it("linha lista_negra → TOOLS.md v2 + política no BFF (mesmo caminho do endpoint)", async () => {
    await h.service.propagarAlcancePorConfig(db, {
      id: 5,
      agenteId: 20,
      alcance: "lista_negra",
      numerosBloqueados: ["+5521988887777", "+5511999998888"],
    })
    const conteudo = h.console.chamadas[0]!.arquivos[0]!.conteudo
    expect(conteudo).toContain("vitrine-whatsapp:alcance:v2")
    expect(conteudo).toContain("**lista_negra**")
    expect(conteudo).toContain("+5511999998888")
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      bloqueados: ["+5521988887777", "+5511999998888"],
      alcance: "lista_negra",
    })
    // Hook pós-escrita: o CRUD já comitou — o hook NÃO re-escreve a linha.
    expect(h.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
  })

  it("chaves snake_case (API direta) também funcionam", async () => {
    await h.service.propagarAlcancePorConfig(db, {
      id: 5,
      agente_id: 20,
      alcance: "lista_negra",
      numeros_permitidos: null,
      numeros_bloqueados: '["+5511999998888"]',
    })
    const conteudo = h.console.chamadas[0]!.arquivos[0]!.conteudo
    expect(conteudo).toContain("**lista_negra**")
    expect(conteudo).toContain("+5511999998888")
    expect(h.transporte.sincronizarPolitica).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      bloqueados: ["+5511999998888"],
      alcance: "lista_negra",
    })
  })

  it("update parcial que não tocou alcance → no-op (nada a propagar)", async () => {
    await h.service.propagarAlcancePorConfig(db, { id: 5, agenteId: 20 })
    // Mexeu só nas listas sem tocar o alcance efetivo: também no-op.
    await h.service.propagarAlcancePorConfig(db, {
      id: 5,
      agenteId: 20,
      numeros_bloqueados: ["+5511999998888"],
    })
    expect(h.console.chamadas).toHaveLength(0)
  })

  it("whitelist sem números → 400 (a mesma regra do endpoint público)", async () => {
    await expect(
      h.service.propagarAlcancePorConfig(db, { id: 5, agenteId: 20, alcance: "whitelist" }),
    ).rejects.toThrow(BadRequestException)
    expect(h.console.chamadas).toHaveLength(0)
  })

  it("lista_negra sem números → 400; com inválido → 400 antes de propagar", async () => {
    await expect(
      h.service.propagarAlcancePorConfig(db, { id: 5, agenteId: 20, alcance: "lista_negra" }),
    ).rejects.toThrow(BadRequestException)
    await expect(
      h.service.propagarAlcancePorConfig(db, {
        id: 5,
        agenteId: 20,
        alcance: "lista_negra",
        numerosBloqueados: ["55 21 98888-7777"],
      }),
    ).rejects.toThrow(BadRequestException)
    expect(h.console.chamadas).toHaveLength(0)
    expect(h.transporte.sincronizarPolitica).not.toHaveBeenCalled()
  })

  it("hook: falha do BFF sobe clara (sem swallow), mesmo depois do TOOLS.md", async () => {
    h.transporte.sincronizarPolitica.mockRejectedValueOnce(
      new WhatsappTransporteError({
        motivo: "timeout",
        mensagem: "timeout ao contatar o gateway WhatsApp (/api/whatsapp/policy)",
      }),
    )
    await expect(
      h.service.propagarAlcancePorConfig(db, {
        id: 5,
        agenteId: 20,
        alcance: "lista_negra",
        numerosBloqueados: ["+5511999998888"],
      }),
    ).rejects.toThrow(BadGatewayException)
    expect(h.console.chamadas).toHaveLength(1)
  })

  it("agente inexistente → 404 claro; sem openclaw_agente_id → 409 claro", async () => {
    await expect(
      h.service.propagarAlcancePorConfig(db, { id: 5, agenteId: 999, alcance: "todos" }),
    ).rejects.toThrow(NotFoundException)
    h.db.seedAgente({ id: 22, pedidoId: 10, openclawAgenteId: null, nome: "Sem id" })
    await expect(
      h.service.propagarAlcancePorConfig(db, { id: 5, agenteId: 22, alcance: "todos" }),
    ).rejects.toThrow(ConflictException)
  })
})

// ============================================================================
// Superfície do CLIENTE autenticado (*PorAgente) — subtarefa 4
// ============================================================================

describe("superfície *PorAgente — mesmo núcleo sem token de acompanhamento", () => {
  const AGENTE = { id: 20, openclawAgenteId: OPENCLAW_ID, nome: "Atendente Loja" }
  let h: Harness
  beforeEach(() => {
    h = montar()
  })

  it("consultarPorAgente sem config: pendente com defaults e NENHUMA consulta a pedidos (zero token)", async () => {
    const resposta = await h.service.consultarPorAgente(AGENTE)
    expect(resposta.statusPareamento).toBe("pendente")
    expect(resposta.qr).toBeNull()
    expect(resposta.alcance).toBe("todos")
    expect(resposta.numerosPermitidos).toBeNull()
    expect(resposta.numerosBloqueados).toBeNull()
    expect(h.db.journal.filter((j) => j.startsWith("select:pedidos"))).toHaveLength(0)
  })

  it("consultarPorAgente com config: repassa estado, alcance e as duas listas", async () => {
    h.db.seedConfig({
      id: 5,
      agenteId: 20,
      statusPareamento: "pareado",
      alcance: "lista_negra",
      numerosBloqueados: ["+5511980000001"],
    })
    const resposta = await h.service.consultarPorAgente(AGENTE)
    expect(resposta.statusPareamento).toBe("pareado")
    expect(resposta.alcance).toBe("lista_negra")
    expect(resposta.numerosBloqueados).toEqual(["+5511980000001"])
  })

  it("gerarQrPorAgente: linha idempotente, QR + expiresAt e qr_gerado persistido — sem tocar pedidos", async () => {
    const resposta = await h.service.gerarQrPorAgente(AGENTE)
    expect(resposta.qr).toBe("data:image/png;base64,QUJDRA==")
    expect(typeof resposta.expiresAt).toBe("string")
    expect(h.db.journal.filter((j) => j.startsWith("insert:"))).toHaveLength(1)
    expect(h.db.journal.some((j) => j.startsWith("update:configuracoes_whatsapp"))).toBe(true)
    expect(h.db.journal.filter((j) => j.startsWith("select:pedidos"))).toHaveLength(0)

    // segunda chamada reusa a MESMA linha (idempotência do núcleo)
    await h.service.gerarQrPorAgente(AGENTE)
    expect(h.db.journal.filter((j) => j.startsWith("insert:"))).toHaveLength(1)
  })

  it("gerarQrPorAgente com 'pareado': 409 preservado e nenhum login/start", async () => {
    h.db.seedConfig({ id: 5, agenteId: 20, statusPareamento: "pareado" })
    await expect(h.service.gerarQrPorAgente(AGENTE)).rejects.toBeInstanceOf(ConflictException)
    expect(h.transporte.loginStart).not.toHaveBeenCalled()
  })

  it("definirAlcancePorAgente com corpo inválido: 400 ANTES de abrir db — journal vazio, nada propaga/persiste", async () => {
    await expect(
      h.service.definirAlcancePorAgente(AGENTE, {
        alcance: "todos",
        numerosBloqueados: ["+5511980000001"],
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(h.db.journal).toHaveLength(0)
    expect(h.vitrineChamadas.value).toBe(0)
    expect(h.console.chamadas).toHaveLength(0)
    expect(h.transporte.sincronizarPolitica).not.toHaveBeenCalled()
  })

  it("definirAlcancePorAgente lista_negra: ordem TOOLS.md → política BFF → update, com accountId do agente", async () => {
    const resposta = await h.service.definirAlcancePorAgente(AGENTE, {
      alcance: "lista_negra",
      numerosBloqueados: ["+5511980000001"],
    })
    expect(resposta).toEqual({
      alcance: "lista_negra",
      numerosPermitidos: null,
      numerosBloqueados: ["+5511980000001"],
    })
    const iConsole = h.db.journal.indexOf("console:files")
    const iPolicy = h.db.journal.indexOf("gateway:policy")
    const iUpdate = h.db.journal.findIndex((j) => j.startsWith("update:"))
    expect(iConsole).toBeGreaterThanOrEqual(0)
    expect(iPolicy).toBeGreaterThan(iConsole)
    expect(iUpdate).toBeGreaterThan(iPolicy)
    expect(h.transporte.sincronizarPolitica.mock.calls[0]?.[0]).toEqual({
      accountId: derivarAccountIdWhatsapp(OPENCLAW_ID),
      bloqueados: ["+5511980000001"],
      alcance: "lista_negra",
    })
    // agente sem openclaw id → 409 claro, nada persistido
    const h2 = montar()
    await expect(
      h2.service.definirAlcancePorAgente(
        { id: 21, openclawAgenteId: null, nome: "Sem id" },
        { alcance: "todos" },
      ),
    ).rejects.toBeInstanceOf(ConflictException)
    expect(h2.db.journal.some((j) => j.startsWith("update:"))).toBe(false)
  })
})

// ============================================================================
// task-p16-1266 — 502 do fluxo QR/alcance seguem ApiError com `code` por causa
// ============================================================================

describe("502 com corpo {code,message} por causa (task-p16-1266)", () => {
  let h: Harness
  beforeEach(() => {
    h = montar()
  })

  /** Extração do corpo do BadGatewayException + invariantes do contrato. */
  function corpo502(erro: unknown): { code: string; message: string } {
    expect(erro).toBeInstanceOf(BadGatewayException)
    const e = erro as BadGatewayException
    expect(e.getStatus()).toBe(502)
    const corpo = e.getResponse() as { code?: unknown; message?: unknown }
    expect(typeof corpo.code).toBe("string")
    expect(typeof corpo.message).toBe("string")
    return corpo as { code: string; message: string }
  }

  const gerarQrComFalha = async (erro: unknown): Promise<{ code: string; message: string }> => {
    h.transporte.loginStart.mockRejectedValueOnce(erro)
    const capturado = await h.service.gerarQr(TOKEN).then(() => null, (e: unknown) => e)
    return corpo502(capturado)
  }

  it("QR com config ausente → WHATSAPP_GATEWAY_CONFIG citando a variável", async () => {
    const corpo = await gerarQrComFalha(
      new WhatsappTransporteError({
        motivo: "config",
        mensagem:
          "Variável de ambiente ausente: VITRINE_WHATSAPP_BFF_UPSTREAM — copie .env.example para .env e ajuste.",
      }),
    )
    expect(corpo.code).toBe(CODIGOS_ERRO_WHATSAPP.CONFIG)
    expect(corpo.code).toBe("WHATSAPP_GATEWAY_CONFIG")
    expect(corpo.message).toMatch(/VITRINE_WHATSAPP_BFF_UPSTREAM/)
    expect(corpo.message).toMatch(/configuração do gateway WhatsApp ausente/)
  })

  it("QR com falha de rede → WHATSAPP_GATEWAY_UNAVAILABLE sem citar variável", async () => {
    const corpo = await gerarQrComFalha(
      new WhatsappTransporteError({ motivo: "rede", mensagem: "Falha de rede ao contatar o gateway WhatsApp (/api/whatsapp/login/start)" }),
    )
    expect(corpo.code).toBe("WHATSAPP_GATEWAY_UNAVAILABLE")
    expect(corpo.message).toMatch(/Falha de rede/)
    expect(corpo.message).toMatch(/Tente novamente/)
    expect(corpo.message).not.toMatch(/VITRINE_WHATSAPP_BFF_UPSTREAM/)
  })

  it("QR com timeout → WHATSAPP_GATEWAY_UNAVAILABLE", async () => {
    const corpo = await gerarQrComFalha(
      new WhatsappTransporteError({ motivo: "timeout", mensagem: "Gateway WhatsApp não respondeu em 30000 ms (/api/whatsapp/login/start)" }),
    )
    expect(corpo.code).toBe("WHATSAPP_GATEWAY_UNAVAILABLE")
    expect(corpo.message).toMatch(/30000 ms/)
  })

  it("QR com 404 do BFF → WHATSAPP_GATEWAY_ENDPOINT_AUSENTE (mensagem acionável)", async () => {
    const corpo = await gerarQrComFalha(
      new WhatsappTransporteError({
        motivo: "http",
        mensagem: "Gateway WhatsApp respondeu HTTP 404 em /api/whatsapp/login/start",
        status: 404,
      }),
    )
    expect(corpo.code).toBe("WHATSAPP_GATEWAY_ENDPOINT_AUSENTE")
    expect(corpo.message).toMatch(/não atende o endpoint/)
    expect(corpo.message).toMatch(/404/)
    expect(corpo.message).toMatch(/BFF/)
  })

  it("QR com 5xx do BFF → indisponibilidade (não é endpoint ausente)", async () => {
    const corpo = await gerarQrComFalha(
      new WhatsappTransporteError({
        motivo: "http",
        mensagem: "Gateway WhatsApp respondeu HTTP 502 em /api/whatsapp/login/start",
        status: 502,
      }),
    )
    expect(corpo.code).toBe("WHATSAPP_GATEWAY_UNAVAILABLE")
  })

  it("QR fora do contrato (gateway respondeu lixo) → WHATSAPP_GATEWAY_RESPOSTA_INVALIDA", async () => {
    h.transporte.loginStart.mockResolvedValueOnce({ qr: "https://exemplo/qr.png", expiresAt: isoFutura() })
    const capturado = await h.service.gerarQr(TOKEN).then(() => null, (e: unknown) => e)
    const corpo = corpo502(capturado)
    expect(corpo.code).toBe("WHATSAPP_GATEWAY_RESPOSTA_INVALIDA")
    expect(corpo.message).toMatch(/fora do contrato/)
  })

  it("erro nunca carrega cabeçalho/token: corpo sem «Bearer», «authorization» ou stack", async () => {
    const corpo = await gerarQrComFalha(
      new WhatsappTransporteError({ motivo: "rede", mensagem: "connect ECONNREFUSED 127.0.0.1:6280 (/api/whatsapp/login/start)" }),
    )
    const serial = JSON.stringify(corpo)
    expect(serial).not.toMatch(/Bearer/i)
    expect(serial).not.toMatch(/authorization/i)
    expect(serial).not.toMatch(/at .*\.ts:\d+/)
  })

  it("alcance: config/404/rede na política → codes distintos com mensagens atuais preservadas", async () => {
    const casos: Array<[WhatsappTransporteError, string, RegExp]> = [
      [
        new WhatsappTransporteError({
          motivo: "config",
          mensagem:
            "Variável de ambiente ausente: VITRINE_WHATSAPP_BFF_UPSTREAM — copie .env.example para .env e ajuste.",
        }),
        "WHATSAPP_GATEWAY_CONFIG",
        /Configuração do gateway WhatsApp ausente/,
      ],
      [
        new WhatsappTransporteError({
          motivo: "http",
          mensagem: "Gateway WhatsApp respondeu HTTP 404 em /api/whatsapp/policy",
          status: 404,
        }),
        "WHATSAPP_GATEWAY_ENDPOINT_AUSENTE",
        /não atende \/api\/whatsapp\/policy/,
      ],
      [
        new WhatsappTransporteError({ motivo: "rede", mensagem: "falha de rede ao contatar o gateway WhatsApp (/api/whatsapp/policy)" }),
        "WHATSAPP_GATEWAY_UNAVAILABLE",
        /Falha ao sincronizar a política/,
      ],
    ]
    for (const [erro, code, msgRe] of casos) {
      h.transporte.sincronizarPolitica.mockRejectedValueOnce(erro)
      const capturado = await h.service
        .definirAlcance(TOKEN, { alcance: "whitelist", numerosPermitidos: ["+5511999998888"] })
        .then(() => null, (e: unknown) => e)
      const corpo = corpo502(capturado)
      expect(corpo.code).toBe(code)
      expect(corpo.message).toMatch(msgRe)
    }
  })

  it("falha do Console (TOOLS.md) → WHATSAPP_CONSOLE_INDISPONIVEL, mensagem própria", async () => {
    h.console.falhar = true
    const capturado = await h.service
      .definirAlcance(TOKEN, { alcance: "todos" })
      .then(() => null, (e: unknown) => e)
    const corpo = corpo502(capturado)
    expect(corpo.code).toBe("WHATSAPP_CONSOLE_INDISPONIVEL")
    expect(corpo.message).toMatch(/Falha ao gravar TOOLS.md/)
    expect(h.transporte.sincronizarPolitica).not.toHaveBeenCalled()
  })
})
