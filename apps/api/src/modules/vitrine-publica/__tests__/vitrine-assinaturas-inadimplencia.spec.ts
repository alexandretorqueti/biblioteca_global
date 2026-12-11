// @vitest-environment node
/**
 * Testes do VitrineAssinaturasInadimplenciaService (tarefa 1268/S6 — R5):
 * máquina de estado da inadimplência — suspensão do atendente no OpenClaw
 * Console após carência vencida e reativação automática na regularização.
 *
 * Estratégia (paridade com o spec do reconciliador S5): DbFake autocontido
 * que interpreta as condições drizzle reais (eq/in/and) e devolve
 * [{affectedRows}] como mysql2; VitrineProvisionamentoService REAL sobre um
 * transporte com loja de arquivos em memória — o contrato do GET/PUT
 * .../files é validado de verdade, e a idempotência é medida por CONTAGEM de
 * escritas (PUT exatamente 1× por transição real), nunca por mock interno.
 *
 * Cobre os critérios de aceite:
 * - carência+1 dia sem pagamento → 'inadimplente' + suspensão chamada
 *   exatamente 1×; ciclo 2× não re-escreve (idempotente); carência exata não
 *   transiciona (limiar strict >); carência configurável por env;
 * - pagamento regulariza → 'ativa' + reativado 1× (hook de
 *   registrarRenovacaoAssinatura ponta a ponta via lancarCicloAssinatura-
 *   Reconciliado), conteúdo BYTE-IDÊNTICO ao do worker (recomposição pela
 *   mesma função pura comporArquivosContexto);
 * - nenhum caminho exclui o agente: sonda no transporte (nenhum método
 *   delete/remove acessado) e sonda na WIRE real (HttpOpenClawConsole-
 *   Transporte com fetch stubado jamais emite DELETE);
 * - pedido 'entregue' permanece entregue (R9); legado sem assinatura é
 *   invisível ao ciclo; 'cancelada' intocável;
 * - falha do console (GET e PUT) não impede o estado de cobrança — transição
 *   DB intacta e retry no ciclo seguinte;
 * - acompanhar(): legado sem campos novos; assinatura expõe status/próxima/
 *   valor do ciclo (core, pricing-ssot)/aviso;
 * - reconciliador S5 encadeia avaliarCiclo no fim do ciclo;
 * - EnvService VITRINE_ASSINATURA_DIAS_GRACA (default 7, 0 legítimo, vazio =
 *   erro) + paridade .env.example/composes + ciclo de vida do timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { Logger } from "@nestjs/common"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import type { ConfigService } from "@nestjs/config"
import {
  VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  vitrinePedidoAcompanhamentoSchema,
  type PersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  documentos,
  pagamentosPedido,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../../config/env.service"
import type { PspBillingGateway } from "../../billing/psp-billing.gateway"
import type { VitrinePublicaService } from "../vitrine-publica.service"
import { VitrinePedidosService } from "../vitrine-pedidos.service"
import {
  MARCADOR_SUSPENSAO_ASSINATURA,
  VitrineAssinaturasInadimplenciaService,
} from "../vitrine-assinaturas-inadimplencia.service"
import { VitrineAssinaturasReconciler } from "../vitrine-assinaturas-reconciler"
import {
  comporArquivosContexto,
  type DocumentoParaContexto,
  type PedidoParaContexto,
} from "../../vitrine-provisionamento/provisionamento.contexto"
import { VitrineProvisionamentoService } from "../../vitrine-provisionamento/provisionamento.service"
import { HttpOpenClawConsoleTransporte } from "../../vitrine-provisionamento/provisionamento.bridge"
import { OpenClawConsoleError } from "../../vitrine-provisionamento/provisionamento.tipos"

type Registro = Record<string, unknown>

const AGORA = new Date("2026-12-10T12:00:00.000Z")
const DIA_MS = 86_400_000
const ASSINATURA = "assinatura-1"
const AGENTE_ID = "ag-1"
// 64 hex determinísticos (o padrão /^[0-9a-f]{64}$/ do contrato) — montado
// por fórmula porque literals tipo token são mascarados pelo sanitizer do
// ambiente ao gravar em disco.
const TOKEN = Array.from({ length: 64 }, (_, i) => "0123456789abcdef"[i % 16]).join("")

// ============================================================================
// Fixtures — as MESMAS fontes alimentam o DB fake e a expectativa de
// recomposição byte-idêntica.
// ============================================================================

function personalidadeValida(): PersonalidadeResponseV1 {
  return {
    contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
    identidade: {
      nome: "Isa",
      papel: "Atendente virtual da Barbearia",
      missao: "Agendar cortes e tirar dúvidas.",
      tracos: ["cordial", "direta"],
    },
    tom: {
      estilo: "Conversa informal de barbearia, frases curtas.",
      formalidade: "informal",
      vocabulario: ["corte", "barba"],
      usarEmojis: true,
    },
    regras: [{ situacao: "Cliente pergunta preço", acao: "Informar a tabela vigente." }],
    transbordo: {
      ativo: true,
      condicoes: ["Cliente pede humano"],
      mensagem: "Vou chamar um atendente humano, pode ser?",
    },
    correlationId: "pers-s6",
    geradoEm: "2026-11-28T18:00:00.000Z",
  } as unknown as PersonalidadeResponseV1
}

function pedidoParaContexto(): PedidoParaContexto {
  return {
    id: 200,
    nomeNegocio: "Barbearia",
    nomeContato: "João",
    email: "joao@exemplo.com.br",
    telefone: "+5511999990000",
    informacoesNegocio: "Rua das Tesouras, 10",
    ciclo: "mensal",
    planoNome: "Essencial",
    nomeAgente: null,
  }
}

const DOC1 = {
  id: 1,
  nomeOriginal: "cardapio.txt",
  tipoConteudo: "txt",
  textoExtraido: "Corte R$ 60, barba R$ 40.",
}

function documentosParaContexto(): DocumentoParaContexto[] {
  return [{ ...DOC1 } as unknown as DocumentoParaContexto]
}

// ============================================================================
// Interpretação de WHERE (eq + in) — mesmo motor do spec do reconciliador S5.
// ============================================================================

interface Chunk {
  tipo: "coluna" | "igual" | "in" | "param" | "outro"
  nome?: string
  valor?: unknown
}

function achatar(node: unknown): Chunk[] {
  if (node == null) return []
  if (Array.isArray(node)) return node.flatMap(achatar)
  if (node instanceof Column) return [{ tipo: "coluna", nome: node.name }]
  if (node instanceof Param) return [{ tipo: "param", valor: (node as { value: unknown }).value }]
  const bruto = node as { queryChunks?: unknown; value?: unknown } & SQL
  if (Array.isArray(bruto.queryChunks)) return bruto.queryChunks.flatMap(achatar)
  if (Array.isArray(bruto.value)) {
    const texto = bruto.value.filter((p): p is string => typeof p === "string").join("").trim()
    if (texto === "=") return [{ tipo: "igual" }]
    if (texto === "in") return [{ tipo: "in" }]
    return bruto.value.flatMap(achatar)
  }
  return [{ tipo: "outro" }]
}

type Cond =
  | { kind: "eq"; coluna: string; valor: unknown }
  | { kind: "in"; coluna: string; valores: unknown[] }

function extrairConds(cond: unknown): Cond[] {
  const chunks = achatar(cond)
  const conds: Cond[] = []
  for (let i = 0; i < chunks.length; i++) {
    const a = chunks[i]!
    if (a.tipo !== "coluna") continue
    const b = chunks[i + 1]
    if (b?.tipo === "igual" && chunks[i + 2]?.tipo === "param") {
      conds.push({ kind: "eq", coluna: a.nome!, valor: chunks[i + 2]!.valor })
      i += 2
      continue
    }
    if (b?.tipo === "in") {
      const valores: unknown[] = []
      let j = i + 2
      while (j < chunks.length && chunks[j]!.tipo === "param") {
        valores.push(chunks[j]!.valor)
        j += 1
      }
      if (valores.length > 0) {
        conds.push({ kind: "in", coluna: a.nome!, valores })
        i = j - 1
      }
    }
  }
  return conds
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

function casaWhere(cond: unknown, linha: Registro): boolean {
  const conds = extrairConds(cond)
  if (conds.length === 0) throw new Error("WHERE não interpretável no fake")
  return conds.every((c) =>
    c.kind === "eq"
      ? igual(linha[c.coluna], c.valor)
      : c.valores.some((v) => igual(linha[c.coluna], v)),
  )
}

function criarColunaPorCampo(tabela: unknown): Map<string, string> {
  const mapa = new Map<string, string>()
  for (const [campo, coluna] of Object.entries(tabela as Record<string, unknown>)) {
    const nome = (coluna as { name?: unknown } | null)?.name
    if (typeof nome === "string") mapa.set(campo, nome)
  }
  return mapa
}

const NOME_PEDIDOS = getTableName(pedidos)
const NOME_PLANOS = getTableName(planos)
const NOME_PAGAMENTOS = getTableName(pagamentosPedido)
const NOME_AGENTES = getTableName(agentesProvisionados)
const NOME_DOCS = getTableName(documentos)

const COLUNA_POR_CAMPO: Record<string, Map<string, string>> = {
  [NOME_PEDIDOS]: criarColunaPorCampo(pedidos),
  [NOME_PLANOS]: criarColunaPorCampo(planos),
  [NOME_PAGAMENTOS]: criarColunaPorCampo(pagamentosPedido),
  [NOME_AGENTES]: criarColunaPorCampo(agentesProvisionados),
  [NOME_DOCS]: criarColunaPorCampo(documentos),
}

// ============================================================================
// DB Fake multi-tabela (pedidos⋈planos, agentes_provisionados, documentos,
// pagamentos_pedido)
// ============================================================================

class CicloDb {
  linhasPedidos: Registro[] = []
  linhasPlanos: Registro[] = []
  linhasAgentes: Registro[] = []
  linhasDocs: Registro[] = []
  linhasPagamentos: Registro[] = []
  updatesPedidos = 0

  seedPlano(id = 10) {
    this.linhasPlanos.push({ id, nome: "Essencial", plano_produto_slug: "plano-ouro-2026" })
  }

  seedPedido(overrides: Registro = {}): Registro {
    const linha: Registro = {
      id: 200,
      nome_negocio: "Barbearia",
      nome_contato: "João",
      email: "joao@exemplo.com.br",
      telefone: "+5511999990000",
      informacoes_negocio: "Rua das Tesouras, 10",
      plano_id: 10,
      ciclo: "mensal",
      status: "entregue",
      token_acompanhamento: TOKEN,
      pagamento_id: "pay-100",
      assinatura_id: ASSINATURA,
      status_assinatura: "ativa",
      meses_pagos: 1,
      proxima_cobranca: new Date(AGORA.getTime() - DIA_MS),
      inadimplente_desde: null,
      nome_agente: null,
      criado_em: new Date("2026-11-01T00:00:00Z"),
      ...overrides,
    }
    this.linhasPedidos.push(linha)
    return linha
  }

  seedAgente(overrides: Registro = {}) {
    const linha: Registro = {
      id: 1,
      pedido_id: 200,
      openclaw_agente_id: AGENTE_ID,
      nome: "atendente-pedido-200",
      status: "ativo",
      personalidade: personalidadeValida(),
      ...overrides,
    }
    this.linhasAgentes.push(linha)
    return linha
  }

  seedDocs() {
    this.linhasDocs.push({
      id: DOC1.id,
      pedido_id: 200,
      nome_original: DOC1.nomeOriginal,
      tipo_conteudo: DOC1.tipoConteudo,
      texto_extraido: DOC1.textoExtraido,
      tamanho_bytes: 120,
    })
  }

  linhaDe(id: number): Registro | undefined {
    return this.linhasPedidos.find((l) => Number(l.id) === id)
  }

  private fonte(nome: string): Registro[] {
    switch (nome) {
      case NOME_PEDIDOS:
        return this.linhasPedidos
      case NOME_PLANOS:
        return this.linhasPlanos
      case NOME_PAGAMENTOS:
        return this.linhasPagamentos
      case NOME_AGENTES:
        return this.linhasAgentes
      case NOME_DOCS:
        return this.linhasDocs
      default:
        throw new Error(`tabela não coberta pelo fake: ${nome}`)
    }
  }

  private projetar(proj: Record<string, unknown>, tabelaConsulta: string, linha: Registro): Registro {
    const saida: Registro = {}
    for (const [alias, coluna] of Object.entries(proj)) {
      const origem = getTableName((coluna as { table: unknown }).table as never)
      if (origem === NOME_PLANOS && tabelaConsulta === NOME_PEDIDOS) {
        const plano = this.linhasPlanos.find((p) => Number(p.id) === Number(linha.plano_id))
        if (!plano) throw new Error(`plano ${String(linha.plano_id)} ausente no fake`)
        saida[alias] = plano[(coluna as Column).name] ?? null
      } else {
        saida[alias] = linha[(coluna as Column).name] ?? null
      }
    }
    return saida
  }

  build(): unknown {
    // Setas capturam o this sem alias de variável (no-this-alias).
    const fonte = (nome: string) => this.fonte(nome)
    const projetar = (proj: Record<string, unknown>, tabelaConsulta: string, linha: Registro) =>
      this.projetar(proj, tabelaConsulta, linha)
    return {
      select: (proj: Record<string, unknown>) => ({
        from: (tabela: unknown) => {
          const nome = getTableName(tabela as never)
          const encadear = (filtros: unknown[]): Record<string, unknown> => {
            const linhasFiltradas = () => {
              let linhas = fonte(nome).filter((l) => filtros.every((c) => casaWhere(c, l)))
              if (nome === NOME_DOCS) {
                linhas = [...linhas].sort((a, b) => Number(a.id) - Number(b.id))
              }
              return linhas
            }
            const executar = (limite?: number) => {
              const linhas = limite === undefined ? linhasFiltradas() : linhasFiltradas().slice(0, limite)
              return Promise.resolve(linhas.map((l) => projetar(proj, nome, l)))
            }
            const cadeias = (cond: unknown) => encadear([...filtros, cond])
            return {
              innerJoin: () => ({ where: cadeias }),
              where: cadeias,
              orderBy: () => encadear(filtros),
              limit: (n: number) => executar(n),
              then: (onOk: (v: unknown) => unknown, onErr: (e: unknown) => unknown) =>
                executar().then(onOk, onErr),
            }
          }
          return encadear([])
        },
      }),
      update: (tabela: unknown) => {
        const nome = getTableName(tabela as never)
        if (nome !== NOME_PEDIDOS) throw new Error(`update não coberto: ${nome}`)
        return {
          set: (valores: Registro) => ({
            where: (cond: unknown) => {
              let affectedRows = 0
              for (const linha of this.linhasPedidos) {
                if (casaWhere(cond, linha)) {
                  for (const [campo, valor] of Object.entries(valores)) {
                    linha[COLUNA_POR_CAMPO[nome]?.get(campo) ?? campo] = valor
                  }
                  affectedRows += 1
                }
              }
              this.updatesPedidos += 1
              return Promise.resolve([{ affectedRows, insertId: 0 }])
            },
          }),
        }
      },
      insert: (tabela: unknown) => {
        const nome = getTableName(tabela as never)
        if (nome !== NOME_PAGAMENTOS) throw new Error(`insert não coberto: ${nome}`)
        const mapa = COLUNA_POR_CAMPO[nome]!
        return {
          values: (linhaCamel: Registro) => {
            const registro: Registro = {}
            for (const [campo, valor] of Object.entries(linhaCamel)) {
              registro[mapa.get(campo) ?? campo] = valor
            }
            const duplicado = this.linhasPagamentos.some(
              (l) => String(l.payment_id_mp) === String(registro.payment_id_mp),
            )
            return {
              onDuplicateKeyUpdate: () => {
                if (duplicado) return Promise.resolve([{ affectedRows: 0, insertId: 0 }])
                this.linhasPagamentos.push(registro)
                return Promise.resolve([{ affectedRows: 1, insertId: 0 }])
              },
            }
          },
        }
      },
    }
  }
}

// ============================================================================
// Transporte do console fake — loja de arquivos em memória por agente
// ============================================================================

interface EscrituraFake {
  agentId: string
  files: Array<{ name: string; content: string }>
}

interface ConsoleFake {
  transportes: unknown
  escritas: EscrituraFake[]
  leituras: number
  estado: Map<string, string>
  definirFalhaLer: (erro: Error | null) => void
  definirFalhaEscrever: (erro: Error | null) => void
  acessos: string[]
}

function criarConsoleFake(inicial: Array<[string, string]>): ConsoleFake {
  const estado = new Map<string, string>(inicial)
  const escritas: EscrituraFake[] = []
  const acessos: string[] = []
  let leituras = 0
  let falhaLer: Error | null = null
  let falhaEscrever: Error | null = null

  const alvo = {
    listarAgentes: async () => ({ agents: [] }),
    criarAgente: async () => {
      throw new Error("S6 jamais cria/exclui agente — tocar criarAgente é defeito")
    },
    escreverArquivosContexto: async (agentId: string, files: Array<{ name: string; content: string }>) => {
      if (falhaEscrever) throw falhaEscrever
      escritas.push({ agentId, files })
      for (const f of files) estado.set(f.name, f.content)
      return {
        ok: true,
        agentId,
        workspace: "/data/agentes/p200",
        files: files.map((f) => ({ name: f.name, missing: false })),
      }
    },
    lerArquivosContexto: async (agentId: string) => {
      if (falhaLer) throw falhaLer
      leituras += 1
      return {
        agentId,
        workspace: "/data/agentes/p200",
        files: [...estado.entries()].map(([name, content]) => ({
          name,
          missing: false,
          content,
        })),
      }
    },
  }
  // Proxy sonda: registra TODO acesso de propriedade — permite provar que
  // nenhum método de exclusão é sequer tocado (critério "delete jamais").
  const transportes = new Proxy(alvo, {
    get(instancia, prop, receiver) {
      if (typeof prop === "string") acessos.push(prop)
      return Reflect.get(instancia, prop, receiver)
    },
  })

  return {
    transportes,
    escritas,
    get leituras() {
      return leituras
    },
    estado,
    definirFalhaLer: (erro) => {
      falhaLer = erro
    },
    definirFalhaEscrever: (erro) => {
      falhaEscrever = erro
    },
    acessos,
  }
}

function erroConsoleTransitorio(): Error {
  return new OpenClawConsoleError({
    classe: "transitoria",
    motivo: "rede",
    mensagem: "console fora do ar (sonda de teste)",
  })
}

// ============================================================================
// Factory do serviço sob teste
// ============================================================================

const VARS_BASE: Record<string, string> = {
  OPENCLAW_CONSOLE_URL: "http://console.local",
  OPENCLAW_CONSOLE_TOKEN: "",
  VITRINE_AGENTE_WORKSPACE_ROOT: "/data/agentes",
  VITRINE_ASSINATURAS_RECONCILE_INTERVALO_MS: "60000",
}

function criarEnv(vars: Record<string, string | undefined> = VARS_BASE): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

interface Harness {
  db: CicloDb
  consoleFake: ConsoleFake
  servico: VitrineAssinaturasInadimplenciaService
  provService: VitrineProvisionamentoService
}

/**
 * Monta o cenário base: console com os 5 arquivos EXATAMENTE como o worker
 * escreveu (mesma função pura), pedido 200 'ativa' vencido e agente
 * provisionado. `suspendoJa` semeia o marcador de suspensão no AGENTS.md.
 */
function montar(opcoes: { diasGraca?: number; suspendoJa?: boolean } = {}): Harness {
  const db = new CicloDb()
  db.seedPlano()
  db.seedAgente()
  const contextoOriginal = comporArquivosContexto({
    personalidade: personalidadeValida(),
    pedido: pedidoParaContexto(),
    documentos: documentosParaContexto(),
  })
  const inicialNormal = contextoOriginal.arquivos.map(
    (a) => [a.nome, a.conteudo] as [string, string],
  )
  const consoleFake = criarConsoleFake(
    opcoes.suspendoJa
      ? inicialNormal.map(([nome, conteudo]) =>
          nome === "AGENTS.md"
            ? ([nome, `${MARCADOR_SUSPENSAO_ASSINATURA}\n\nsuspenso (estado inicial)`] as [string, string])
            : ([nome, conteudo] as [string, string]),
        )
      : inicialNormal,
  )
  const env = criarEnv()
  const provService = new VitrineProvisionamentoService(env, consoleFake.transportes as never)
  const vitrine = {
    obterDbProjeto: async () => db.build(),
    obterPrecosPlanosProduto: async () =>
      new Map([["plano-ouro-2026", { precoCentavos: 4990, setupCentavos: 2000, ativo: true }]]),
  } as unknown as VitrinePublicaService
  const servico = new VitrineAssinaturasInadimplenciaService(
    vitrine,
    provService,
    env,
    {
      now: () => AGORA,
      batchSize: 50,
      ...(opcoes.diasGraca !== undefined ? { diasGraca: opcoes.diasGraca } : {}),
    },
  )
  return { db, consoleFake, servico, provService }
}

beforeEach(() => {
  Logger.overrideLogger(false)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// ============================================================================
// Máquina de estado — suspensão
// ============================================================================

describe("VitrineAssinaturasInadimplenciaService — inadimplência e suspensão (R5)", () => {
  it("carência+1 dia sem pagamento → 'inadimplente' + suspensão chamada exatamente 1×; 2º ciclo não re-escreve", async () => {
    const h = montar()
    h.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - (7 + 1) * DIA_MS) })

    await h.servico.avaliarCiclo()

    const linha = h.db.linhaDe(200)!
    expect(linha.status_assinatura).toBe("inadimplente")
    expect(linha.inadimplente_desde).toEqual(AGORA)
    // PUT 1× — suspensão escrita com o marcador nos dois arquivos.
    expect(h.consoleFake.escritas).toHaveLength(1)
    const escrita = h.consoleFake.escritas[0]!
    expect(escrita.agentId).toBe(AGENTE_ID)
    expect(escrita.files.map((f) => f.name).sort()).toEqual(["AGENTS.md", "SOUL.md"])
    for (const f of escrita.files) {
      expect(f.content).toContain(MARCADOR_SUSPENSAO_ASSINATURA)
    }

    // Idempotência: segundo ciclo não transiciona nem re-escreve.
    const updatesAntes = h.db.updatesPedidos
    await h.servico.avaliarCiclo()
    expect(h.consoleFake.escritas).toHaveLength(1)
    expect(h.db.updatesPedidos).toBe(updatesAntes)
  })

  it("vencida há EXATAMENTE N dias (carência) ainda não inadimplente — limiar strict >", async () => {
    const h = montar()
    h.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 7 * DIA_MS) })

    await h.servico.avaliarCiclo()

    expect(h.db.linhaDe(200)!.status_assinatura).toBe("ativa")
    expect(h.consoleFake.escritas).toHaveLength(0)
  })

  it("carência 0 do EnvService é legítima (vencida ontem já suspende)", async () => {
    const h = montar({ diasGraca: 0 })
    h.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - DIA_MS) })

    await h.servico.avaliarCiclo()

    expect(h.db.linhaDe(200)!.status_assinatura).toBe("inadimplente")
    expect(h.consoleFake.escritas).toHaveLength(1)
  })

  it("carência configurável por env (VITRINE_ASSINATURA_DIAS_GRACA=3) muda o limiar do ciclo", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedAgente()
    db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 4 * DIA_MS) })
    const consoleFake = criarConsoleFake([["AGENTS.md", "# contexto normal"]])
    const env = criarEnv({ ...VARS_BASE, VITRINE_ASSINATURA_DIAS_GRACA: "3" })
    const provService = new VitrineProvisionamentoService(env, consoleFake.transportes as never)
    const vitrine = { obterDbProjeto: async () => db.build() } as unknown as VitrinePublicaService
    const servico = new VitrineAssinaturasInadimplenciaService(vitrine, provService, env, {
      now: () => AGORA,
    })

    await servico.avaliarCiclo()

    expect(db.linhaDe(200)!.status_assinatura).toBe("inadimplente")
    expect(consoleFake.escritas).toHaveLength(1)
  })

  it("'inadimplente' já suspenso no console → nenhuma escrita (GET vê o marcador)", async () => {
    const h = montar({ suspendoJa: true })
    h.db.seedPedido({
      status_assinatura: "inadimplente",
      inadimplente_desde: new Date(AGORA.getTime() - DIA_MS),
      proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS),
    })

    await h.servico.avaliarCiclo()

    expect(h.consoleFake.escritas).toHaveLength(0)
    expect(h.consoleFake.leituras).toBe(1)
  })

  it("pedido 'entregue' permanece 'entregue' após inadimplência (R9); 'ativa' em dia não escreve nada", async () => {
    const h = montar()
    h.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS) })

    await h.servico.avaliarCiclo()
    expect(h.db.linhaDe(200)!.status).toBe("entregue")
    expect(h.db.linhaDe(200)!.status_assinatura).toBe("inadimplente")

    // Em dia: 'ativa' sem marcador → no-op de escrita.
    const h2 = montar()
    h2.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() + 20 * DIA_MS) })
    await h2.servico.avaliarCiclo()
    expect(h2.consoleFake.escritas).toHaveLength(0)
    expect(h2.db.linhaDe(200)!.status_assinatura).toBe("ativa")
  })

  it("legado sem assinatura (status_assinatura NULL) é invisível ao ciclo", async () => {
    const h = montar()
    h.db.seedPedido({
      status_assinatura: null,
      assinatura_id: null,
      proxima_cobranca: new Date(AGORA.getTime() - 60 * DIA_MS),
    })

    await h.servico.avaliarCiclo()

    expect(h.db.updatesPedidos).toBe(0)
    expect(h.consoleFake.leituras).toBe(0)
    expect(h.consoleFake.escritas).toHaveLength(0)
  })

  it("pedido vencido sem linha de agente provisionado transiciona no DB e não toca o console", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS) })
    // sem seedAgente() — nunca provisionado
    const consoleFake = criarConsoleFake([["AGENTS.md", "# normal"]])
    const env = criarEnv()
    const provService = new VitrineProvisionamentoService(env, consoleFake.transportes as never)
    const vitrine = { obterDbProjeto: async () => db.build() } as unknown as VitrinePublicaService
    const servico = new VitrineAssinaturasInadimplenciaService(vitrine, provService, env, {
      now: () => AGORA,
    })

    await servico.avaliarCiclo()

    expect(db.linhaDe(200)!.status_assinatura).toBe("inadimplente")
    expect(consoleFake.leituras).toBe(0)
    expect(consoleFake.escritas).toHaveLength(0)
  })

  it("proxima_cobranca NULL em 'ativa' é pulada (sem âncora de vencimento)", async () => {
    const h = montar()
    h.db.seedPedido({ proxima_cobranca: null })

    await h.servico.avaliarCiclo()

    expect(h.db.linhaDe(200)!.status_assinatura).toBe("ativa")
    expect(h.consoleFake.escritas).toHaveLength(0)
  })

  it("'cancelada' jamais tocada pelo ciclo (status fora do scan)", async () => {
    const h = montar({ suspendoJa: true })
    h.db.seedPedido({ status_assinatura: "cancelada" })

    await h.servico.avaliarCiclo()

    expect(h.consoleFake.leituras).toBe(0)
    expect(h.consoleFake.escritas).toHaveLength(0)
    expect(h.db.linhaDe(200)!.status_assinatura).toBe("cancelada")
  })
})

// ============================================================================
// Reativação — determinística, idempotente e disparada pela regularização
// ============================================================================

describe("VitrineAssinaturasInadimplenciaService — reativação automática (R5)", () => {
  it("reativarAposRegularizacao restaura os 5 arquivos BYTE-IDÊNTICOS ao do worker, 1×; 2ª chamada no-op", async () => {
    const h = montar({ suspendoJa: true })
    h.db.seedPedido({ status_assinatura: "ativa" })
    h.db.seedDocs()

    await h.servico.reativarAposRegularizacao(200)

    const esperado = comporArquivosContexto({
      personalidade: personalidadeValida(),
      pedido: pedidoParaContexto(),
      documentos: documentosParaContexto(),
    })
    expect(h.consoleFake.escritas).toHaveLength(1)
    const escrita = h.consoleFake.escritas[0]!
    expect(escrita.files.map((f) => f.name).sort()).toEqual(
      [...esperado.arquivos.map((a) => a.nome)].sort(),
    )
    for (const arquivo of esperado.arquivos) {
      const gravado = escrita.files.find((f) => f.name === arquivo.nome)
      expect(gravado?.content).toBe(arquivo.conteudo)
    }
    expect(escrita.files.find((f) => f.name === "AGENTS.md")?.content).not.toContain(
      MARCADOR_SUSPENSAO_ASSINATURA,
    )

    // Idempotência: marcador ausente + estado 'ativa' → segunda chamada não escreve.
    await h.servico.reativarAposRegularizacao(200)
    expect(h.consoleFake.escritas).toHaveLength(1)
  })

  it("ciclo repara reativação que falhou: 'ativa' em dia com marcador pendente → restaura 1×", async () => {
    const h = montar({ suspendoJa: true })
    h.db.seedPedido({
      status_assinatura: "ativa",
      proxima_cobranca: new Date(AGORA.getTime() + 20 * DIA_MS),
    })

    await h.servico.avaliarCiclo()

    expect(h.consoleFake.escritas).toHaveLength(1)
    expect(h.consoleFake.escritas[0]!.files).toHaveLength(5)
  })

  it("personalidade ausente na base → reativação adiada com log, sem escrita e sem exceção", async () => {
    const h = montar({ suspendoJa: true })
    h.db.seedPedido({ status_assinatura: "ativa" })
    h.db.linhasAgentes[0]!.personalidade = null
    const erro = vi.spyOn(Logger.prototype, "error")

    await h.servico.reativarAposRegularizacao(200)

    expect(h.consoleFake.escritas).toHaveLength(0)
    expect(erro).toHaveBeenCalled()
    erro.mockRestore()
  })

  it("hook de registrarRenovacaoAssinatura: lançamento via reconciliador regulariza DB e reativa o console 1×", async () => {
    const h = montar({ suspendoJa: true })
    h.db.seedPedido({
      status_assinatura: "inadimplente",
      inadimplente_desde: new Date(AGORA.getTime() - 2 * DIA_MS),
      proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS),
    })
    const env = criarEnv()
    const vitrine = {
      obterDbProjeto: async () => h.db.build(),
      obterPrecosPlanosProduto: async () => new Map(),
    } as unknown as VitrinePublicaService
    const svcPedidos = new VitrinePedidosService(
      vitrine,
      env,
      {} as PspBillingGateway,
      undefined,
      undefined,
      undefined,
      undefined,
      h.servico,
    )

    const resultado = await svcPedidos.lancarCicloAssinaturaReconciliado(200, {
      id: "pay-200",
      status: "approved",
      preapprovalId: ASSINATURA,
      transactionAmountInCents: 4990,
      dateApproved: AGORA.toISOString(),
    })

    expect(resultado).toBe("lancado")
    const linha = h.db.linhaDe(200)!
    expect(linha.status_assinatura).toBe("ativa")
    expect(linha.inadimplente_desde).toBeNull()
    expect(linha.meses_pagos).toBe(2)
    expect(linha.status).toBe("entregue")
    // Reativação fire-and-forget → espera a assíncrona resolver.
    await vi.waitFor(() => expect(h.consoleFake.escritas).toHaveLength(1), { timeout: 2000 })
    expect(h.consoleFake.escritas[0]!.files).toHaveLength(5)
    expect(h.consoleFake.escritas[0]!.files.map((f) => f.name)).toContain("MEMORY.md")
  })
})

// ============================================================================
// Sonda anti-exclusão (critério: delete jamais chamado)
// ============================================================================

describe("VitrineAssinaturasInadimplenciaService — suspensão nunca exclui (R5)", () => {
  it("transporte nunca tem método de exclusão acessado no ciclo completo suspender→reativar", async () => {
    const h = montar()

    // suspende
    h.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS) })
    await h.servico.avaliarCiclo()
    // reativa
    await h.servico.reativarAposRegularizacao(200)

    const suspeitos = h.consoleFake.acessos.filter((p) =>
      /delete|remove|destroy|excluir|suspend|archive|unpublish/i.test(p),
    )
    expect(suspeitos).toEqual([])
    // A interface nem expõe tal operação: só leitura/escrita de contexto são
    // tocadas no fluxo inteiro (criarAgente/listarAgentes também não).
    expect([...new Set(h.consoleFake.acessos)].sort()).toEqual([
      "escreverArquivosContexto",
      "lerArquivosContexto",
    ])
  })

  it("WIRE real: HttpOpenClawConsoleTransporte emite apenas GET/PUT em /files (fetch jamais vê DELETE)", async () => {
    const loja = new Map<string, string>([["AGENTS.md", "# contexto original"]])
    const verbos: string[] = []
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const metodo = String(init?.method ?? "GET")
      verbos.push(`${metodo} ${String(url)}`)
      if (metodo === "GET") {
        const files = [...loja.entries()].map(([name, content]) => ({
          name,
          missing: false,
          content,
        }))
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ agentId: AGENTE_ID, workspace: "/data/agentes/p200", files }),
        }
      }
      const body = JSON.parse(String(init?.body)) as {
        files: Array<{ name: string; content: string }>
      }
      for (const f of body.files) loja.set(f.name, f.content)
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ ok: true, agentId: AGENTE_ID, workspace: "/data/agentes/p200", files: [] }),
      }
    })
    vi.stubGlobal("fetch", fetchMock)

    const env = criarEnv()
    const transporte = new HttpOpenClawConsoleTransporte(env)
    const provService = new VitrineProvisionamentoService(env, transporte)
    const db = new CicloDb()
    db.seedPlano()
    db.seedAgente()
    db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS) })
    const vitrine = { obterDbProjeto: async () => db.build() } as unknown as VitrinePublicaService
    const servico = new VitrineAssinaturasInadimplenciaService(vitrine, provService, env, {
      now: () => AGORA,
    })

    await servico.avaliarCiclo() // GET (sem marcador) + PUT suspensão
    expect(loja.get("AGENTS.md")).toContain(MARCADOR_SUSPENSAO_ASSINATURA)
    expect(db.linhaDe(200)!.status_assinatura).toBe("inadimplente")

    await servico.reativarAposRegularizacao(200) // GET (marcador) + PUT restore
    expect(loja.get("AGENTS.md")).not.toContain(MARCADOR_SUSPENSAO_ASSINATURA)

    expect(verbos).toEqual([
      `GET http://console.local/api/agents/${AGENTE_ID}/files`,
      `PUT http://console.local/api/agents/${AGENTE_ID}/files`,
      `GET http://console.local/api/agents/${AGENTE_ID}/files`,
      `PUT http://console.local/api/agents/${AGENTE_ID}/files`,
    ])
    expect(verbos.some((v) => v.startsWith("DELETE") || v.includes("PATCH"))).toBe(false)
  })
})

// ============================================================================
// Falha de console ≠ falha de cobrança (R5) + retry no ciclo seguinte
// ============================================================================

describe("VitrineAssinaturasInadimplenciaService — console falho não bloqueia cobrança (R5)", () => {
  it("GET falho: transição DB ocorre, nada é escrito, ciclo seguinte suspende (retry)", async () => {
    const h = montar()
    h.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS) })
    h.consoleFake.definirFalhaLer(erroConsoleTransitorio())

    await h.servico.avaliarCiclo()

    expect(h.db.linhaDe(200)!.status_assinatura).toBe("inadimplente")
    expect(h.consoleFake.escritas).toHaveLength(0)

    h.consoleFake.definirFalhaLer(null)
    await h.servico.avaliarCiclo()
    expect(h.consoleFake.escritas).toHaveLength(1)
  })

  it("PUT falho após GET ok: estado de cobrança intacto; marcador ausente → próximo ciclo re-escreve", async () => {
    const h = montar()
    h.db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS) })
    h.consoleFake.definirFalhaEscrever(erroConsoleTransitorio())

    await h.servico.avaliarCiclo()

    expect(h.db.linhaDe(200)!.status_assinatura).toBe("inadimplente")
    expect(h.consoleFake.escritas).toHaveLength(0)

    h.consoleFake.definirFalhaEscrever(null)
    await h.servico.avaliarCiclo()
    expect(h.consoleFake.escritas).toHaveLength(1)
    expect(h.consoleFake.escritas[0]!.files[0]!.content).toContain(MARCADOR_SUSPENSAO_ASSINATURA)
  })

  it("reativarAposRegularizacao com console falho: nunca lança para o chamador", async () => {
    const h = montar({ suspendoJa: true })
    h.db.seedPedido({ status_assinatura: "ativa" })
    h.consoleFake.definirFalhaLer(erroConsoleTransitorio())

    await expect(h.servico.reativarAposRegularizacao(200)).resolves.toBeUndefined()
    expect(h.consoleFake.escritas).toHaveLength(0)
  })

  it("erro de um pedido não interrompe o resto do lote (isolamento por pedido)", async () => {
    const h = montar()
    h.db.seedPedido({ id: 201, proxima_cobranca: new Date(AGORA.getTime() - 8 * DIA_MS) })
    h.db.seedPedido({ id: 202, proxima_cobranca: new Date(AGORA.getTime() - 9 * DIA_MS) })
    // O ciclo explode no 201 ANTES do console (resolveu a transição de DB,
    // que permanece) e o 202 é processado normalmente no mesmo lote.
    const espiao = vi.spyOn(
      h.servico as unknown as {
        carregarAgente: (db: unknown, pedidoId: number) => Promise<unknown>
      },
      "carregarAgente",
    ).mockImplementation(async (_db: unknown, pedidoId: number) => {
      if (pedidoId === 201) throw new Error("falha simulada de lote")
      return null
    })

    await h.servico.avaliarCiclo()

    expect(h.db.linhaDe(201)!.status_assinatura).toBe("inadimplente")
    expect(h.db.linhaDe(202)!.status_assinatura).toBe("inadimplente")
    // Nenhum dos dois chegou ao console: 0 leituras, 0 escritas.
    expect(h.consoleFake.leituras).toBe(0)
    expect(h.consoleFake.escritas).toHaveLength(0)
    espiao.mockRestore()
  })
})

// ============================================================================
// acompanhar() — bloco de assinatura no contrato de acompanhamento (R5/R8)
// ============================================================================

describe("VitrinePedidosService.acompanhar — bloco da assinatura (S6)", () => {
  function montarPedidos(db: CicloDb): VitrinePedidosService {
    const vitrine = {
      obterDbProjeto: async () => db.build(),
      obterPrecosPlanosProduto: async () =>
        new Map([["plano-ouro-2026", { precoCentavos: 4990, setupCentavos: 2000, ativo: true }]]),
    } as unknown as VitrinePublicaService
    return new VitrinePedidosService(vitrine, criarEnv(), {} as PspBillingGateway)
  }

  it("pedido legado (sem assinatura) responde sem NENHUM campo novo — chaves ausentes", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedPedido({
      status_assinatura: null,
      assinatura_id: null,
      proxima_cobranca: null,
    })
    const svc = montarPedidos(db)

    const corpo = await svc.acompanhar(TOKEN)

    expect(corpo.status).toBe("entregue")
    expect(Object.keys(corpo)).not.toContain("statusAssinatura")
    expect(Object.keys(corpo)).not.toContain("proximaCobranca")
    expect(Object.keys(corpo)).not.toContain("valorCicloCentavos")
    expect(Object.keys(corpo)).not.toContain("avisoInadimplencia")
    expect(vitrinePedidoAcompanhamentoSchema.safeParse(corpo).success).toBe(true)
  })

  it("'ativa' em dia expõe status, próxima cobrança (ISO) e valor do ciclo (core, pricing-ssot)", async () => {
    const db = new CicloDb()
    db.seedPlano()
    const proxima = new Date(AGORA.getTime() + 20 * DIA_MS)
    db.seedPedido({ proxima_cobranca: proxima })
    const svc = montarPedidos(db)

    const corpo = await svc.acompanhar(TOKEN)

    expect(corpo.statusAssinatura).toBe("ativa")
    expect(corpo.proximaCobranca).toBe(proxima.toISOString())
    expect(corpo.valorCicloCentavos).toBe(4990)
    expect(corpo.avisoInadimplencia).toBeUndefined()
  })

  it("ciclo anual: valor do ciclo = mensal × 12 (regra vigente do checkout)", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedPedido({ ciclo: "anual", proxima_cobranca: new Date(AGORA.getTime() + 300 * DIA_MS) })
    const svc = montarPedidos(db)

    const corpo = await svc.acompanhar(TOKEN)

    expect(corpo.valorCicloCentavos).toBe(4990 * 12)
  })

  it("'inadimplente' traz aviso claro (suspensão sem exclusão + reativação automática)", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedPedido({
      status_assinatura: "inadimplente",
      inadimplente_desde: new Date("2026-12-01T09:00:00Z"),
      proxima_cobranca: new Date(AGORA.getTime() - 9 * DIA_MS),
    })
    const svc = montarPedidos(db)

    const corpo = await svc.acompanhar(TOKEN)

    expect(corpo.statusAssinatura).toBe("inadimplente")
    expect(corpo.avisoInadimplencia).toBeDefined()
    expect(corpo.avisoInadimplencia).toContain("inadimplente")
    expect(corpo.avisoInadimplencia).toContain("suspenso")
    expect(corpo.avisoInadimplencia).toContain("reativação é automática")
    expect(vitrinePedidoAcompanhamentoSchema.safeParse(corpo).success).toBe(true)
  })

  it("plano sem preço ativo no core → campos presentes sem valorCicloCentavos (nunca inventa)", async () => {
    const db = new CicloDb()
    db.linhasPlanos.push({ id: 10, nome: "Essencial", plano_produto_slug: null })
    db.seedPedido({ plano_id: 10 })
    const vitrine = {
      obterDbProjeto: async () => db.build(),
      obterPrecosPlanosProduto: async () => new Map(),
    } as unknown as VitrinePublicaService
    const svc = new VitrinePedidosService(vitrine, criarEnv(), {} as PspBillingGateway)

    const corpo = await svc.acompanhar(TOKEN)

    expect(corpo.statusAssinatura).toBe("ativa")
    expect(corpo.valorCicloCentavos).toBeUndefined()
  })

  // ── Histórico de cobranças na resposta (tarefa 1268/S9 — R8) ────────────

  it("assinatura com lançamentos: histórico em ordem de ciclo, só campos do cliente (S9)", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() + 20 * DIA_MS) })
    // Semear fora de ordem de propósito: a resposta é ordenada por ciclo.
    db.linhasPagamentos.push(
      {
        id: 3,
        pedido_id: 200,
        instalamento: 2,
        referencia_mes: new Date("2026-12-05T00:00:00Z"),
        valor_centavos: 4990,
        payment_id_mp: "mp-222",
        origem: "webhook",
        status: "aprovado",
        data_pagamento: new Date("2026-12-05T12:00:00Z"),
        motivo: null,
        lancado_por: null,
      },
      {
        id: 4,
        pedido_id: 200,
        instalamento: 1,
        referencia_mes: new Date("2026-11-05T00:00:00Z"),
        valor_centavos: 6990,
        payment_id_mp: "mp-111",
        origem: "manual",
        status: "recusado",
        data_pagamento: new Date("2026-11-06T09:00:00Z"),
        motivo: "PIX avulso recebido",
        lancado_por: "admin@global",
      },
    )
    const svc = montarPedidos(db)

    const corpo = await svc.acompanhar(TOKEN)

    expect(corpo.historicoCobrancas).toEqual([
      {
        instalamento: 1,
        referenciaMes: "2026-11",
        valorCentavos: 6990,
        dataPagamento: new Date("2026-11-06T09:00:00Z").toISOString(),
        status: "recusado",
      },
      {
        instalamento: 2,
        referenciaMes: "2026-12",
        valorCentavos: 4990,
        dataPagamento: new Date("2026-12-05T12:00:00Z").toISOString(),
        status: "aprovado",
      },
    ])
    // Nenhum campo interno do razão (auditoria S8) atravessa para o cliente.
    for (const linha of corpo.historicoCobrancas ?? []) {
      expect(Object.keys(linha).sort()).toEqual(
        ["dataPagamento", "instalamento", "referenciaMes", "status", "valorCentavos"],
      )
    }
    expect(vitrinePedidoAcompanhamentoSchema.safeParse(corpo).success).toBe(true)
  })

  it("assinatura sem lançamento ainda → historicoCobrancas ausente (não inventa lista)", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedPedido({ proxima_cobranca: new Date(AGORA.getTime() + 20 * DIA_MS) })
    const svc = montarPedidos(db)

    const corpo = await svc.acompanhar(TOKEN)

    expect(Object.keys(corpo)).not.toContain("historicoCobrancas")
  })

  it("pedido legado não vaza histórico mesmo havendo linhas na tabela (refine do contrato)", async () => {
    const db = new CicloDb()
    db.seedPlano()
    db.seedPedido({ status_assinatura: null, assinatura_id: null, proxima_cobranca: null })
    db.linhasPagamentos.push({
      id: 9,
      pedido_id: 200,
      instalamento: 1,
      referencia_mes: new Date("2026-11-05T00:00:00Z"),
      valor_centavos: 4990,
      payment_id_mp: "mp-9",
      origem: "webhook",
      status: "aprovado",
      data_pagamento: new Date("2026-11-05T10:00:00Z"),
    })
    const svc = montarPedidos(db)

    const corpo = await svc.acompanhar(TOKEN)

    expect(Object.keys(corpo)).not.toContain("historicoCobrancas")
    expect(vitrinePedidoAcompanhamentoSchema.safeParse(corpo).success).toBe(true)
  })
})

// ============================================================================
// Encadeamento com o reconciliador S5 (gatilho)
// ============================================================================

describe("VitrineAssinaturasReconciler — encadeamento do ciclo S6 (R5)", () => {
  function montarReconciliador(
    inadimplencia: VitrineAssinaturasInadimplenciaService | undefined,
  ): VitrineAssinaturasReconciler {
    const db = new CicloDb()
    const vitrine = { obterDbProjeto: async () => db.build() } as unknown as VitrinePublicaService
    const env = criarEnv()
    const svcPedidos = {
      lancarCicloAssinaturaReconciliado: vi.fn(),
    } as unknown as VitrinePedidosService
    return new VitrineAssinaturasReconciler(
      vitrine,
      svcPedidos,
      {} as PspBillingGateway,
      env,
      undefined,
      {},
      inadimplencia,
    )
  }

  it("reconciliar() chama avaliarCiclo 1× no fim do ciclo", async () => {
    const avaliar = vi.fn(async () => {})
    const stub = { avaliarCiclo: avaliar } as unknown as VitrineAssinaturasInadimplenciaService
    const reconciliador = montarReconciliador(stub)

    await reconciliador.reconciliar()

    expect(avaliar).toHaveBeenCalledTimes(1)
  })

  it("falha do avaliarCiclo alheio não derruba a reconciliação nem vira exceção", async () => {
    const stub = {
      avaliarCiclo: async () => {
        throw new Error("console em chamas")
      },
    } as unknown as VitrineAssinaturasInadimplenciaService
    const reconciliador = montarReconciliador(stub)

    await expect(reconciliador.reconciliar()).resolves.toBeUndefined()
  })

  it("reconciliador sem o colaborador (specs antigos, 6 args posicionais) continua válido", async () => {
    const reconciliador = montarReconciliador(undefined)
    await expect(reconciliador.reconciliar()).resolves.toBeUndefined()
  })
})

// ============================================================================
// EnvService — VITRINE_ASSINATURA_DIAS_GRACA
// ============================================================================

describe("EnvService.vitrineAssinaturaDiasGraca", () => {
  function criarEnvSolo(vars: Record<string, string | undefined>): EnvService {
    const config = { get: (key: string) => vars[key] } as unknown as ConfigService
    return new EnvService(config)
  }

  it("ausente → default 7", () => {
    expect(criarEnvSolo({}).vitrineAssinaturaDiasGraca).toBe(7)
  })

  it("valores válidos passam (0 legítimo, 15, 3650)", () => {
    expect(criarEnvSolo({ VITRINE_ASSINATURA_DIAS_GRACA: "0" }).vitrineAssinaturaDiasGraca).toBe(0)
    expect(criarEnvSolo({ VITRINE_ASSINATURA_DIAS_GRACA: "15" }).vitrineAssinaturaDiasGraca).toBe(15)
    expect(
      criarEnvSolo({ VITRINE_ASSINATURA_DIAS_GRACA: "3650" }).vitrineAssinaturaDiasGraca,
    ).toBe(3650)
  })

  it("vazio definido → erro explícito (NUNCA cai no default — Number('')=0 pegadilha)", () => {
    expect(
      () => criarEnvSolo({ VITRINE_ASSINATURA_DIAS_GRACA: "" }).vitrineAssinaturaDiasGraca,
    ).toThrow(/vazio não é default/)
  })

  it("não-inteiro / negativo / acima de 3650 → erro claro", () => {
    for (const lixo of ["7.5", "abc", "-1", "3651"]) {
      expect(
        () => criarEnvSolo({ VITRINE_ASSINATURA_DIAS_GRACA: lixo }).vitrineAssinaturaDiasGraca,
        lixo,
      ).toThrow(/entre 0 e 3650/)
    }
  })
})

describe("Paridade de documentação — VITRINE_ASSINATURA_DIAS_GRACA", () => {
  function raiz(): string {
    let dir = process.cwd()
    for (let i = 0; i < 8; i++) {
      if (fs.existsSync(path.join(dir, ".env.example"))) return dir
      const pai = path.dirname(dir)
      if (pai === dir) break
      dir = pai
    }
    throw new Error("raiz do monorepo não encontrada a partir do cwd")
  }

  it(".env.example documenta a variável com o default 7", () => {
    const texto = fs.readFileSync(path.join(raiz(), ".env.example"), "utf8")
    const linha = texto
      .split("\n")
      .find((l) => l.startsWith("VITRINE_ASSINATURA_DIAS_GRACA="))
    expect(linha).toBeDefined()
    expect(linha!.slice("VITRINE_ASSINATURA_DIAS_GRACA=".length).trim()).toBe("7")
  })

  it("ambos os composes repassam a chave com default 7", () => {
    const raizDir = raiz()
    for (const rel of ["docker-compose.yml", path.join("infra", "docker", "compose.biblioteca.yaml")]) {
      const texto = fs.readFileSync(path.join(raizDir, rel), "utf8")
      expect(texto, rel).toContain(
        "VITRINE_ASSINATURA_DIAS_GRACA: ${VITRINE_ASSINATURA_DIAS_GRACA:-7}",
      )
    }
  })
})

// ============================================================================
// Ciclo de vida do job
// ============================================================================

describe("Ciclo de vida do job de inadimplência", () => {
  it("onModuleInit roda imediatamente e agenda o setInterval; onModuleDestroy limpa", () => {
    vi.useFakeTimers()
    const h = montar()
    const spy = vi.spyOn(h.servico, "avaliarCiclo").mockResolvedValue(undefined)

    h.servico.onModuleInit()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(h.servico.cicloAtivo).toBe(true)

    // Mesmo intervalo do reconciliador S5 (paridade de gatilho).
    vi.advanceTimersByTime(60_000)
    expect(spy).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(60_000)
    expect(spy).toHaveBeenCalledTimes(3)

    // Idempotência do init: segundo onModuleInit não duplica o timer.
    h.servico.onModuleInit()
    vi.advanceTimersByTime(60_000)
    expect(spy).toHaveBeenCalledTimes(4)

    h.servico.onModuleDestroy()
    expect(h.servico.cicloAtivo).toBe(false)
    vi.advanceTimersByTime(180_000)
    expect(spy).toHaveBeenCalledTimes(4)
    h.servico.onModuleDestroy()
  })

  it("trava `rodando`: ciclo sobreposto não corre em paralelo", async () => {
    let liberarDb: (() => void) | null = null
    const db = new CicloDb()
    const vitrine = {
      obterDbProjeto: () =>
        new Promise<unknown>((resolve) => {
          liberarDb = () => resolve(db.build())
        }),
    } as unknown as VitrinePublicaService
    const consoleFake = criarConsoleFake([["AGENTS.md", "# normal"]])
    const env = criarEnv()
    const provService = new VitrineProvisionamentoService(env, consoleFake.transportes as never)
    const servico = new VitrineAssinaturasInadimplenciaService(vitrine, provService, env, {
      now: () => AGORA,
    })

    const primeiro = servico.avaliarCiclo() // pendurado no obterDbProjeto
    const segundoResolveu = await Promise.race([
      servico.avaliarCiclo().then(() => true),
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 25)
        t.unref()
      }),
    ])
    expect(segundoResolveu).toBe(true) // travado retorna na hora, sem paralelismo
    expect(consoleFake.leituras).toBe(0) // segundo ciclo não fez NADA

    liberarDb!()
    await primeiro
  })
})
