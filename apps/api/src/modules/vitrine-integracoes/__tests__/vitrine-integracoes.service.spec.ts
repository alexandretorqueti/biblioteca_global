// @vitest-environment node
/**
 * Testes do VitrineIntegracoesService — execução proxy das tools dinâmicas
 * (macro #10, posição 9/11 — subtarefa 3; REQ-F-026, REQ-I-005, REQ-NF-002,
 * RF-26).
 *
 * Estratégia (padrão `vitrine-ingest.service.spec.ts` + s1648/s1650):
 * - db fake encadeável que INTERPRETA as condições drizzle reais e REPROVA
 *   SELECT sem WHERE pedido_id (isolamento provado na estrutura da query);
 * - transporte fake injetável (nenhuma rede real) + relógio fake para a
 *   janela deslizante de rate limit;
 * - fonte de transbordo fake; cipher stub com o MESMO erro limpo do serviço
 *   real.
 *
 * Cobre: sucesso GET com placeholders/query/headers + credencial só em
 * runtime; expurgo de segredo ecoado pela API; bloqueio de método não
 * GET/HEAD; inativa/ausente/outra pedido; validação strict do entradaSchema;
 * rate limit N/min (N+1-ésima sem rede, janela deslizante, independência por
 * integração); fallback RF-26 (transbordo > base de conhecimento > falha
 * limpa) para rede/5xx/timeout/4xx; isolamento da consulta de documentos;
 * credencial ausente/inválida como erros tipados; e a prova final de
 * sanitize: nenhum segredo (claro ou `enc:v1:`) em logs, respostas ou erros.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Logger } from "@nestjs/common"
import { Test } from "@nestjs/testing"
import { ConfigModule } from "@nestjs/config"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  documentos,
  integracoesExternas,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../../crud/project-db.factory"
import type { CredenciaisCipherService } from "../credenciais-cipher.service"
import { VitrineIntegracoesModule } from "../vitrine-integracoes.module"
import { HttpIntegracoesTransporte } from "../integracoes.bridge"
import {
  VITRINE_INTEGRACOES_AGORA,
  VITRINE_INTEGRACOES_DB,
  VITRINE_INTEGRACOES_TRANSBORDO,
  VitrineIntegracoesService,
  criarSchemaEntrada,
  montarUrlFinal,
  type IntegracaoTransbordoInfo,
  type VitrineIntegracoesDb,
  type VitrineIntegracoesTransbordoFonte,
} from "../vitrine-integracoes.service"
import {
  AVISO_BASE_DESATUALIZADO,
  IntegracaoExecucaoError,
  IntegracaoExternaError,
  MARCA_REDIGIDA,
  VITRINE_INTEGRACOES_TRANSPORTE,
  expurgarSegredos,
  type IntegracoesTransporte,
  type PedidoRequisicaoExterna,
  type RespostaExterna,
} from "../execucao-tipos"

type Registro = Record<string, unknown>

const CIFRADO = "enc:v1:QUJDREVGOnRhZzEyMzQ1Njc4OQ==:aW5pdGlhbGRhdGExNg=="
const CLARO = "sk-supersecreta-123"
const NOME_INTEGRACOES = getTableName(integracoesExternas)
const NOME_DOCUMENTOS = getTableName(documentos)

// ============================================================================
// Interpretação de WHERE (eq) — mesma técnica dos specs da vitrine
// ============================================================================

interface Chunk {
  tipo: "coluna" | "igual" | "param" | "outro"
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
    return bruto.value.flatMap(achatar)
  }
  return [{ tipo: "outro" }]
}

type Cond = { coluna: string; valor: unknown }

function extrairEq(cond: unknown): Cond[] {
  const chunks = achatar(cond)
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

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const na = Number(a)
  const nb = Number(b)
  return !Number.isNaN(na) && !Number.isNaN(nb) && na === nb
}

// ============================================================================
// DB Fake — `integracoes_externas` + `documentos`; SELECT exige WHERE
// pedido_id (isolamento estrutural); SELECT de integração exige WHERE id
// ============================================================================

interface Operacao {
  tabela: string
  conds: Cond[]
}

class DbFake {
  integracoes: Registro[] = []
  docs: Registro[] = []
  ops: Operacao[] = []
  falharDocs = false

  seedIntegracao(sobrescrita: Registro = {}): void {
    const linha: Registro = {
      id: 5,
      pedido_id: 7,
      nome: "Estoque Loja",
      url_base: "https://api.cliente.local/v1/produtos/{sku}",
      tipo_autenticacao: "api_key",
      credenciais_cifradas: CIFRADO,
      headers: { "X-Fonte": "vitrine" },
      limite_requisicoes_minuto: null,
      somente_leitura: true,
      ativo: true,
      ...sobrescrita,
    }
    // Semântica de cadastro: regrava a linha de mesmo id (não duplica).
    this.integracoes = this.integracoes.filter((l) => l.id !== linha.id)
    this.integracoes.push(linha)
  }

  seedDoc(pedidoId: number, texto: string | null): void {
    this.docs.push({ id: this.docs.length + 1, pedido_id: pedidoId, texto_extraido: texto })
  }

  build(): ProjetoDb {
    const registrar = (tabela: string, cond: unknown): Cond[] => {
      const conds = extrairEq(cond)
      if (conds.length === 0) throw new Error(`select em ${tabela} sem WHERE interpretável`)
      if (!conds.some((c) => c.coluna === "pedido_id")) {
        throw new Error(`SELECT em ${tabela} sem WHERE pedido_id`)
      }
      this.ops.push({ tabela, conds })
      return conds
    }
    return {
      select: (proj: Record<string, unknown>) => ({
        from: (tabela: unknown) => {
          const nome = getTableName(tabela as never)
          if (nome !== NOME_INTEGRACOES && nome !== NOME_DOCUMENTOS) {
            throw new Error(`executor consultou tabela inesperada: ${nome}`)
          }
          return {
            where: (cond: unknown) => {
              const conds = registrar(nome, cond)
              if (nome === NOME_INTEGRACOES && !conds.some((c) => c.coluna === "id")) {
                throw new Error("SELECT de integração exige WHERE id (não só pedido_id)")
              }
              if (nome === NOME_DOCUMENTOS && this.falharDocs) {
                throw new Error("falha simulada do driver na base de conhecimento")
              }
              const linhas = nome === NOME_INTEGRACOES ? this.integracoes : this.docs
              const casa = (linha: Registro) => conds.every((c) => igual(linha[c.coluna], c.valor))
              const projetadas = linhas.filter(casa).map((l) => {
                const saida: Registro = {}
                for (const [alias, coluna] of Object.entries(proj)) {
                  saida[alias] = l[(coluna as Column).name] ?? null
                }
                return saida
              })
              const promise = Promise.resolve(projetadas) as Promise<Registro[]> & {
                limit: (n: number) => Promise<Registro[]>
              }
              promise.limit = (n: number) => Promise.resolve(projetadas.slice(0, n))
              return promise
            },
          }
        },
      }),
    } as unknown as ProjetoDb
  }
}

// ============================================================================
// Fakes de transporte / transbordo / cipher / relógio
// ============================================================================

class TransporteFake implements IntegracoesTransporte {
  chamadas: PedidoRequisicaoExterna[] = []

  constructor(
    private readonly comportamentos: Array<RespostaExterna | Error> = [
      { status: 200, dados: { ok: true } },
    ],
  ) {}

  async executar(params: PedidoRequisicaoExterna): Promise<RespostaExterna> {
    this.chamadas.push(params)
    const idx = Math.min(this.chamadas.length - 1, this.comportamentos.length - 1)
    const comportamento = this.comportamentos[idx]!
    if (comportamento instanceof Error) throw comportamento
    return comportamento
  }
}

class TransbordoFake implements VitrineIntegracoesTransbordoFonte {
  chamadas: Array<{ pedidoId: number; agora: Date }> = []
  constructor(public info: IntegracaoTransbordoInfo | null = null, public falhar = false) {}
  async verificarParaCliente(pedidoId: number, agora: Date): Promise<IntegracaoTransbordoInfo | null> {
    this.chamadas.push({ pedidoId, agora })
    if (this.falhar) throw new Error("console/core de transbordo fora do ar")
    return this.info
  }
}

function criarCipherStub(mapa: Record<string, string> = { [CIFRADO]: CLARO }): CredenciaisCipherService {
  return {
    decifrar: (cifrado: string): string => {
      const claro = mapa[cifrado]
      if (claro === undefined) {
        throw new Error("Credencial inválida: formato desconhecido ou cifrada com outra chave")
      }
      return claro
    },
  } as unknown as CredenciaisCipherService
}

const ERRO_REDE = new IntegracaoExternaError({
  classe: "transitoria",
  motivo: "rede",
  mensagem: "Falha de rede ao contatar a API externa",
})
const ERRO_TIMEOUT = new IntegracaoExternaError({
  classe: "transitoria",
  motivo: "timeout",
  mensagem: "API externa não respondeu em 30000 ms",
})
const ERRO_5XX = new IntegracaoExternaError({
  classe: "transitoria",
  motivo: "http",
  mensagem: "API externa respondeu HTTP 503",
  status: 503,
})
const ERRO_4XX = new IntegracaoExternaError({
  classe: "permanente",
  motivo: "http",
  mensagem: "API externa respondeu HTTP 404",
  status: 404,
})

// ============================================================================
// Harness
// ============================================================================

let db: DbFake
let transporte: TransporteFake
let transbordo: TransbordoFake
let agoraMs = 1_700_000_000_000
let logsCapturados: string[] = []
let restoreLogger: () => void = () => undefined

function criarServico(cipher: CredenciaisCipherService = criarCipherStub()): VitrineIntegracoesService {
  const resolutor: VitrineIntegracoesDb = { obterDbProjeto: async () => db.build() }
  return new VitrineIntegracoesService(
    cipher,
    resolutor,
    transporte,
    transbordo,
    () => agoraMs,
  )
}

function paramsBase(extra: Record<string, unknown> = {}) {
  return { pedidoId: 7, integracaoId: 5, parametros: { sku: "AB-123" }, ...extra }
}

async function expectExecucao(
  service: VitrineIntegracoesService,
  params: Parameters<VitrineIntegracoesService["executarFerramenta"]>[0],
): Promise<IntegracaoExecucaoError> {
  try {
    await service.executarFerramenta(params)
  } catch (erro) {
    expect(erro).toBeInstanceOf(IntegracaoExecucaoError)
    return erro as IntegracaoExecucaoError
  }
  throw new Error("executarFerramenta deveria ter recusado")
}

beforeEach(() => {
  db = new DbFake()
  db.seedIntegracao()
  transporte = new TransporteFake()
  transbordo = new TransbordoFake()
  agoraMs = 1_700_000_000_000
  logsCapturados = []
  const originais = (["log", "warn", "error", "debug"] as const).map((nivel) => {
    const original = Logger.prototype[nivel]
    Logger.prototype[nivel] = ((...args: unknown[]) => {
      logsCapturados.push(`${nivel.toUpperCase()} ${args.map(String).join(" ")}`)
    }) as never
    return () => {
      Logger.prototype[nivel] = original
    }
  })
  restoreLogger = () => originais.forEach((f) => f())
})

afterEach(() => {
  restoreLogger()
})

/** Nenhum material sensível em lugar nenhum (logs + stringifications). */
function semSegredoEmLugarNenhum(textos: readonly string[]): void {
  for (const texto of textos) {
    expect(texto).not.toContain(CLARO)
    expect(texto).not.toContain(CIFRADO)
    expect(texto).not.toContain("Bearer ")
  }
}

// ============================================================================
// 1) Sucesso — credencial só em runtime, GET na urlBase com headers cadastrados
// ============================================================================

describe("executarFerramenta — sucesso", () => {
  it("GET na urlBase com placeholder preenchido e cabeçalhos cadastrados + authorization Bearer", async () => {
    transporte = new TransporteFake([{ status: 200, dados: { estoque: 5 } }])
    const service = criarServico()

    const veredito = await service.executarFerramenta(
      paramsBase({ parametros: { sku: "AB 123" } }),
    )

    expect(veredito).toEqual({ ok: true, fonte: "api", status: 200, dados: { estoque: 5 } })
    expect(transporte.chamadas).toHaveLength(1)
    const chamada = transporte.chamadas[0]!
    expect(chamada.metodo).toBe("GET")
    expect(chamada.url).toBe("https://api.cliente.local/v1/produtos/AB%20123")
    expect(chamada.headers["authorization"]).toBe(`Bearer ${CLARO}`)
    expect(chamada.headers["X-Fonte"]).toBe("vitrine")
    expect(chamada.headers["accept"]).toBe("application/json")
  })

  it("HEAD é propagado; a resposta não ecoa credencial clara nem ciphertext (expurgo)", async () => {
    transporte = new TransporteFake([
      {
        status: 200,
        dados: { ecoClaro: CLARO, ecoCifrado: CIFRADO, nested: [{ [CLARO]: "chave ecoada" }], ok: 1 },
      },
    ])
    const service = criarServico()

    const veredito = await service.executarFerramenta(paramsBase({ metodo: "head" }))

    expect(veredito.ok).toBe(true)
    if (!veredito.ok || veredito.fonte !== "api") throw new Error("veredito inesperado")
    expect(veredito.dados).toEqual({
      ecoClaro: MARCA_REDIGIDA,
      ecoCifrado: MARCA_REDIGIDA,
      nested: [{ [MARCA_REDIGIDA]: "chave ecoada" }],
      ok: 1,
    })
    expect(JSON.stringify(veredito)).not.toContain(CLARO)
    expect(JSON.stringify(veredito)).not.toContain(CIFRADO)
    expect(transporte.chamadas[0]!.metodo).toBe("HEAD")
  })

  it("sem limite configurado: 10 execuções seguem para a rede", async () => {
    const service = criarServico()
    for (let i = 0; i < 10; i++) {
      const veredito = await service.executarFerramenta(paramsBase())
      expect(veredito.ok).toBe(true)
    }
    expect(transporte.chamadas).toHaveLength(10)
  })
})

// ============================================================================
// 2) Bloqueios locais — antes de qualquer rede
// ============================================================================

describe("executarFerramenta — bloqueios de contrato", () => {
  it("método não GET/HEAD é bloqueado sem tocar a rede", async () => {
    const service = criarServico()
    const erro = await expectExecucao(service, paramsBase({ metodo: "POST" }))
    expect(erro.motivo).toBe("metodo_bloqueado")
    expect(transporte.chamadas).toHaveLength(0)
  })

  it("integração de outro pedido não é encontrada (WHERE id + pedido_id estruturais)", async () => {
    const service = criarServico()
    const erro = await expectExecucao(service, paramsBase({ pedidoId: 999 }))
    expect(erro.motivo).toBe("integracao_nao_encontrada")
    expect(transporte.chamadas).toHaveLength(0)
    const ops = db.ops.filter((o) => o.tabela === NOME_INTEGRACOES)
    expect(ops).toHaveLength(1)
    expect(ops[0]!.conds).toEqual(
      expect.arrayContaining([
        { coluna: "id", valor: 5 },
        { coluna: "pedido_id", valor: 999 },
      ]),
    )
  })

  it("integração desativada → integracao_inativa (a tool sumiu do manifesto)", async () => {
    db.seedIntegracao({ id: 6, ativo: false })
    const service = criarServico()
    const erro = await expectExecucao(service, paramsBase({ integracaoId: 6 }))
    expect(erro.motivo).toBe("integracao_inativa")
    expect(transporte.chamadas).toHaveLength(0)
  })

  it("linha com somenteLeitura=false é bloqueada na fase 1 mesmo para GET", async () => {
    db.seedIntegracao({ somente_leitura: false })
    const service = criarServico()
    const erro = await expectExecucao(service, paramsBase())
    expect(erro.motivo).toBe("escrita_bloqueada")
    expect(transporte.chamadas).toHaveLength(0)
  })

  it("parâmetro obrigatório ausente e parâmetro não declarado são recusados (strict)", async () => {
    const service = criarServico()
    const semSku = await expectExecucao(service, paramsBase({ parametros: {} }))
    expect(semSku.motivo).toBe("parametros_invalidos")
    expect(semSku.problemas.some((p) => p.path.includes("sku"))).toBe(true)

    const extracom = await expectExecucao(
      service,
      paramsBase({ parametros: { sku: "X", segredoQuery: "sim" } }),
    )
    expect(extracom.motivo).toBe("parametros_invalidos")
    expect(transporte.chamadas).toHaveLength(0)
  })

  it("api_key sem credencial cadastrada → credencial_ausente, sem rede", async () => {
    db.seedIntegracao({ credenciais_cifradas: null })
    const service = criarServico()
    const erro = await expectExecucao(service, paramsBase())
    expect(erro.motivo).toBe("credencial_ausente")
    expect(erro.message).not.toContain(CLARO)
    expect(transporte.chamadas).toHaveLength(0)
  })

  it("decifração que falha → credencial_invalida tipada, mensagem sem material", async () => {
    const service = criarServico(criarCipherStub({}))
    const erro = await expectExecucao(service, paramsBase())
    expect(erro.motivo).toBe("credencial_invalida")
    expect(erro.message).toBe(
      "credencial da integração não pôde ser decifrada com a chave atual",
    )
    expect(transporte.chamadas).toHaveLength(0)
  })

  it("urlBase fora do contrato → configuracao_invalida (revalidação pelo manifesto v1)", async () => {
    db.seedIntegracao({ url_base: "isso-não-é-uma-url" })
    const service = criarServico()
    const erro = await expectExecucao(service, paramsBase())
    expect(erro.motivo).toBe("configuracao_invalida")
    expect(transporte.chamadas).toHaveLength(0)
  })

  it("ids inválidos são recusados antes de qualquer resolução", async () => {
    const service = criarServico()
    const erro = await expectExecucao(service, { pedidoId: 0, integracaoId: 5 })
    expect(erro.motivo).toBe("parametros_invalidos")
    expect(db.ops).toHaveLength(0)
  })
})

// ============================================================================
// 3) Rate limit — janela deslizante por minuto, sem tocar a rede
// ============================================================================

describe("executarFerramenta — rate limit", () => {
  const JANELA_ESPERADA = 60_000 // retryAfterMs com relógio parado em t

  function comLimite(limite: number, id = 5) {
    db.integracoes.length = 0
    db.seedIntegracao({ id, limite_requisicoes_minuto: limite })
  }

  it("N permitidas, N+1-ésima recusada SEM chamada externa, com retryAfterMs", async () => {
    comLimite(3)
    const service = criarServico()
    for (let i = 0; i < 3; i++) {
      expect((await service.executarFerramenta(paramsBase())).ok).toBe(true)
    }
    const erro = await expectExecucao(service, paramsBase())
    expect(erro.motivo).toBe("limite_excedido")
    expect(erro.retryAfterMs).toBe(JANELA_ESPERADA)
    expect(transporte.chamadas).toHaveLength(3) // só as três permitidas
  })

  it("janela deslizante: +30 s continua bloqueado; quando a mais antiga sai da janela, libera", async () => {
    comLimite(2)
    const service = criarServico()
    await service.executarFerramenta(paramsBase()) // t=0
    agoraMs += 30_000
    await service.executarFerramenta(paramsBase()) // t=30s
    expect(transporte.chamadas).toHaveLength(2)

    agoraMs += 20_000 // t=50s — a de t=0 ainda está na janela
    const bloqueado = await expectExecucao(service, paramsBase())
    expect(bloqueado.motivo).toBe("limite_excedido")
    expect(bloqueado.retryAfterMs).toBe(10_000)
    expect(transporte.chamadas).toHaveLength(2)

    agoraMs += 11_000 // t=61s — janela tem só a de t=30s
    expect((await service.executarFerramenta(paramsBase())).ok).toBe(true)
    expect(transporte.chamadas).toHaveLength(3)
  })

  it("limites são independentes por integração", async () => {
    comLimite(1, 5)
    db.seedIntegracao({ id: 8, limite_requisicoes_minuto: 1 })
    const service = criarServico()
    expect((await service.executarFerramenta(paramsBase())).ok).toBe(true)
    expect((await service.executarFerramenta(paramsBase({ integracaoId: 8 }))).ok).toBe(true)
    const erro = await expectExecucao(service, paramsBase()) // 2ª da id 5 → bloqueada
    expect(erro.motivo).toBe("limite_excedido")
    expect(transporte.chamadas).toHaveLength(2)
  })
})

// ============================================================================
// 4) Fallback RF-26 — transbordo > base de conhecimento > falha limpa
// ============================================================================

describe("executarFerramenta — fallback (RF-26)", () => {
    for (const [nome, erro] of [
      ["rede", ERRO_REDE],
      ["timeout", ERRO_TIMEOUT],
      ["5xx", ERRO_5XX],
      ["4xx permanente", ERRO_4XX],
    ] as const) {
      it(`API falha (${nome}) → veredito tipado, nunca exceção crua`, async () => {
        transporte = new TransporteFake([erro])
        transbordo = new TransbordoFake({ atendente: "Ana", destinoTipo: "email" })
        const service = criarServico()

        const veredito = await service.executarFerramenta(paramsBase())

        expect(veredito.ok).toBe(false)
        expect(veredito.fonte).toBe("fallback")
        if (veredito.fonte !== "fallback") throw new Error("veredito inesperado")
        expect(veredito.modo).toBe("transbordo")
        expect(veredito.classeFalha).toBe(erro.classe)
      expect(JSON.stringify(veredito)).not.toContain(CLARO)
      expect(JSON.stringify(veredito)).not.toContain(CIFRADO)
    })
  }

  it("transbordo configurado tem prioridade sobre a base de conhecimento", async () => {
    transporte = new TransporteFake([ERRO_5XX])
    db.seedDoc(7, "manual completo da loja")
    transbordo = new TransbordoFake({ atendente: "Bruno", destinoTipo: "whatsapp" })
    const service = criarServico()

    const veredito = await service.executarFerramenta(paramsBase())

    expect(veredito).toMatchObject({
      ok: false,
      fonte: "fallback",
      modo: "transbordo",
      atendente: "Bruno",
      classeFalha: "transitoria",
      detalhe: "API externa respondeu HTTP 503",
    })
    expect(transbordo.chamadas[0]!.pedidoId).toBe(7)
  })

  it("sem transbordo, com documentos extraídos → degradação para base de conhecimento com aviso", async () => {
    transporte = new TransporteFake([ERRO_REDE])
    db.seedDoc(7, null)
    db.seedDoc(7, "tabela de preços vigente")
    const service = criarServico()

    const veredito = await service.executarFerramenta(paramsBase())

    expect(veredito).toMatchObject({
      ok: false,
      fonte: "fallback",
      modo: "base_conhecimento",
      aviso: AVISO_BASE_DESATUALIZADO,
      classeFalha: "transitoria",
    })
  })

  it("sem transbordo e sem base → falha limpa tipada sem_fallback (nunca stack)", async () => {
    transporte = new TransporteFake([ERRO_TIMEOUT])
    const service = criarServico()

    const veredito = await service.executarFerramenta(paramsBase())

    expect(veredito).toEqual({
      ok: false,
      fonte: "nenhuma",
      motivo: "sem_fallback",
      mensagem:
        "API externa indisponível e nenhum fallback configurado para o cliente (API externa não respondeu em 30000 ms).",
      classeFalha: "transitoria",
    })
    expect(JSON.stringify(veredito)).not.toMatch(/at .*:\d+:\d+/) // nada de stack
  })

  it("base de conhecimento de OUTRO pedido não vale (isolamento)", async () => {
    transporte = new TransporteFake([ERRO_5XX])
    db.seedDoc(8, "manual de outro cliente")
    const service = criarServico()

    const veredito = await service.executarFerramenta(paramsBase())
    expect(veredito.fonte).toBe("nenhuma")
    const opsDocs = db.ops.filter((o) => o.tabela === NOME_DOCUMENTOS)
    expect(opsDocs).toHaveLength(1)
    expect(opsDocs[0]!.conds).toEqual([{ coluna: "pedido_id", valor: 7 }])
  })

  it("fonte de transbordo que EXPLORA falha → degrada para o próximo nível sem exceção crua", async () => {
    transporte = new TransporteFake([ERRO_REDE])
    db.seedDoc(7, "conhecimento existe")
    transbordo = new TransbordoFake(null, true)
    const service = criarServico()

    const veredito = await service.executarFerramenta(paramsBase())
    expect(veredito).toMatchObject({ fonte: "fallback", modo: "base_conhecimento" })
  })

  it("consulta de documentos que falha → sem_fallback limpo (nunca propaga o erro do driver)", async () => {
    transporte = new TransporteFake([ERRO_REDE])
    db.falharDocs = true
    const service = criarServico()

    const veredito = await service.executarFerramenta(paramsBase())
    expect(veredito).toMatchObject({ fonte: "nenhuma", motivo: "sem_fallback" })
  })
})

// ============================================================================
// 5) Sanitize — nenhum segredo em logs, respostas ou erros
// ============================================================================

describe("sanitize — credenciais fora de logs/saídas", () => {
  it("matriz de fluxos não produz CLARO, ciphertext ou 'Bearer ' em lugar nenhum", async () => {
    transporte = new TransporteFake([
      { status: 200, dados: { eco: `${CLARO} e ${CIFRADO}` } },
      ERRO_5XX,
    ])
    db.seedDoc(7, "base existe")
    const service = criarServico()

    const saidas: string[] = []
    saidas.push(JSON.stringify(await service.executarFerramenta(paramsBase()))) // sucesso (eco expurgado)
    saidas.push(JSON.stringify(await service.executarFerramenta(paramsBase()))) // fallback (2ª chamada → 5xx)

    const limite = criarServico()
    db.integracoes.length = 0
    db.seedIntegracao({ limite_requisicoes_minuto: 1 })
    await limite.executarFerramenta(paramsBase())
    try {
      await limite.executarFerramenta(paramsBase())
    } catch (erro) {
      saidas.push(String((erro as Error).message))
    }

    db.seedIntegracao({ id: 9, credenciais_cifradas: "enc:v1:lixo:lixo:lixo" })
    const cipherReal = criarCipherStub({}) // nada decifrável
    try {
      await criarServico(cipherReal).executarFerramenta(paramsBase({ integracaoId: 9 }))
    } catch (erro) {
      saidas.push(String((erro as Error).message))
    }

    semSegredoEmLugarNenhum([...saidas, ...logsCapturados])
  })
})

// ============================================================================
// 6) Funções puras do executor
// ============================================================================

describe("montarUrlFinal", () => {
  it("preenche placeholders (com encodeURIComponent) e acrescenta query preservando a existente", () => {
    expect(montarUrlFinal("https://a.b/p/{id}/x?camada=2", { id: "42/1", filtro: "nome go" })).toBe(
      "https://a.b/p/42%2F1/x?camada=2&filtro=nome+go",
    )
  })
  it("recusa credencial embutida na URL (user:pass@)", () => {
    expect(() => montarUrlFinal("https://u:***@a.b/x", {})).toThrow(/credencial/)
  })
  it("recusa placeholder sem parâmetro", () => {
    expect(() => montarUrlFinal("https://a.b/x/{faltando}", {})).toThrow(/placeholder/)
  })
})

describe("criarSchemaEntrada", () => {
  const entrada = {
    formato: "query" as const,
    parametros: [
      { nome: "q", tipo: "string" as const, obrigatorio: true },
      { nome: "pag", tipo: "integer" as const, obrigatorio: false },
      { nome: "ativo", tipo: "boolean" as const, obrigatorio: false },
    ],
  }
  it("valida tipos e obrigatoriedade; rejeita extra (strict)", () => {
    const schema = criarSchemaEntrada(entrada)
    expect(schema.safeParse({ q: "x" }).success).toBe(true)
    expect(schema.safeParse({ pag: 2, ativo: true }).success).toBe(false) // falta q
    expect(schema.safeParse({ q: "x", pag: "2" }).success).toBe(false) // integer não aceita string
    expect(schema.safeParse({ q: "x", extra: 1 }).success).toBe(false)
  })
})

describe("expurgarSegredos", () => {
  it("substitui ocorrências em strings, chaves e estruturas aninhadas", () => {
    const saida = expurgarSegredos(
      { a: "tem sk-1 dentro", ["sk-1"]: 2, lista: [{ b: "sk-1 e sk-1" }, "nada"] },
      ["sk-1"],
    )
    expect(saida).toEqual({ a: `tem ${MARCA_REDIGIDA} dentro`, [MARCA_REDIGIDA]: 2, lista: [{ b: `${MARCA_REDIGIDA} e ${MARCA_REDIGIDA}` }, "nada"] })
  })
})

// ============================================================================
// 7) Módulo Nest — wiring e grafo acíclico
// ============================================================================

describe("VitrineIntegracoesModule", () => {
  it("compila com override dos tokens do executor e default de transporte", async () => {
    const ref = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [() => ({ VITRINE_INTEGRACOES_ENCRYPTION_KEY: "a".repeat(64) })],
        }),
        VitrineIntegracoesModule,
      ],
    })
      .overrideProvider(VITRINE_INTEGRACOES_DB)
      .useValue({ obterDbProjeto: async () => undefined as unknown as ProjetoDb } satisfies VitrineIntegracoesDb)
      .overrideProvider(VITRINE_INTEGRACOES_TRANSBORDO)
      .useValue({ verificarParaCliente: async () => null } satisfies VitrineIntegracoesTransbordoFonte)
      .overrideProvider(VITRINE_INTEGRACOES_AGORA)
      .useValue(() => 0)
      .compile()

    expect(ref.get(VitrineIntegracoesService)).toBeInstanceOf(VitrineIntegracoesService)
    expect(ref.get(VITRINE_INTEGRACOES_TRANSPORTE)).toBeInstanceOf(HttpIntegracoesTransporte)
    await ref.close()
  })

  it("direção do grafo: sem import estático de VitrinePublicaModule nem TransbordoModule (proxies lazy)", () => {
    const imports = Reflect.getMetadata("imports", VitrineIntegracoesModule) as unknown[]
    expect(imports).toBeDefined()
    const nomes = imports.map((m) => (m as { name?: string }).name)
    expect(nomes).not.toContain("VitrinePublicaModule")
    expect(nomes).not.toContain("TransbordoModule")
  })
})
