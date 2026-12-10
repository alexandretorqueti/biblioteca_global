// @vitest-environment node
/**
 * Testes unitários do PersonalidadeForjadorAdapter (D3 — GAP DE ARQUITETURA
 * do E2E 2026-12-07; subtarefa 2 da tarefa feat-vitrine-personalidade-
 * adapter-forjador-1). `ForjadorService` mockado (captura do
 * `ForjarPersonaRequest`): nenhuma rede real, determinístico.
 *
 * Cobre os critérios de aceite:
 * - nenhum fetch/HTTP no adapter — o Forjador é chamado por injeção;
 * - `ForjarPersonaRequest` capturado sempre válido para
 *   `forjarPersonaRequestSchema` (nome dobrado na descrição, ≤5000 com ≥10,
 *   tenantSlug ok, correlationId repassado, arquivos 1:1);
 * - truncagem da cauda >5000 preservando nome+descrição;
 * - timeout por `Promise.race` respeitando `params.timeoutMs` sem timer
 *   órfão (vi.useFakeTimers → sem handles pendentes);
 * - cada mapeamento de falha do Forjador vira `PersonalidadeTransporteError`
 *   com motivo certo, citando 'Forjador' e causa encadeada (nunca Error crua);
 * - caso feliz: saída JSON passa pela barreira REAL
 *   `parsePersonalidadeResponseV1` (contrato shared).
 */
import { describe, expect, it, vi, afterEach } from "vitest"
import { BadRequestException, GatewayTimeoutException, InternalServerErrorException } from "@nestjs/common"
import type { ConfigService } from "@nestjs/config"
import {
  FORJAR_PERSONA_DESCRICAO_MAX,
  forjarPersonaRequestSchema,
  parsePersonalidadeResponseV1,
  VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  type ForjarPersonaRequest,
  type ForjarPersonaResponse,
} from "@biblioteca-global/shared"
import { EnvService } from "../../../config/env.service"
import { ForjadorService } from "../../forjador/forjador.service"
import { PersonalidadeForjadorAdapter, truncarCauda } from "../personalidade.forjador.adapter"
import {
  PersonalidadeTransporteError,
  type PersonalidadeTransporteParams,
} from "../personalidade.tipos"

// ── Helpers ────────────────────────────────────────────────────────────────

function criarEnv(vars: Record<string, string | undefined> = {}): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

/** Forjador mockado que captura o request e devolve persona de exemplo. */
class ForjadorStub {
  readonly chamadas: ForjarPersonaRequest[] = []
  private readonly resposta: ForjarPersonaResponse
  private readonly falha?: unknown

  constructor(resposta?: ForjarPersonaResponse, falha?: unknown) {
    this.resposta = resposta ?? RESPOSTA_FORJADOR
    this.falha = falha
  }

  /** Assinatura compatível com ForjadorService.forjarPersona. */
  async forjarPersona(raw: ForjarPersonaRequest): Promise<ForjarPersonaResponse> {
    this.chamadas.push(raw)
    if (this.falha !== undefined) throw this.falha
    return this.resposta
  }

  get ultimo(): ForjarPersonaRequest | undefined {
    return this.chamadas[this.chamadas.length - 1]
  }
}

const SOUL = `# SOUL.md — Persona da Doceria

## Estilo

Tom informal e caloroso, como a própria dona da loja.

## Vocabulário

- delicioso
- sob encomenda

## Formalidade

informal

## Emojis

uso emojis com moderação.
`

const IDENTITY = `# Identidade
Nome: Ana Bot
Papel: Atendente virtual da Doceria da Ana
Missão: Tirar dúvidas do cardápio e registrar encomendas.
## Traços
- simpática
- objetiva
`

const AGENTS = `# Regras de Conduta
Situação: Cliente pede preço fora do cardápio
Ação: Explicar que orçamentos sob medida são confirmados pela equipe.
Situação: Cliente solicita cancelamento
Ação: Registrar solicitação e encaminhar ao setor responsável.
# Transbordo
Ativo: sim
- Cliente solicita atendimento humano
- Reclamação de pedido já entregue
Mensagem: Vou chamar alguém do time para continuar com você!
`

const RESPOSTA_FORJADOR: ForjarPersonaResponse = {
  personaId: 1,
  versao: 1,
  tenantSlug: "vitrine-ia-loja-de-atendentes-virtuais",
  soul: SOUL,
  identity: IDENTITY,
  agents: AGENTS,
  status: "completed",
}

const REQUEST_BASE = {
  contratoVersao: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
  nomeNegocio: "Doceria da Ana",
  descricaoNegocio:
    "Doceria artesanal que produz bolos sob encomenda e atende clientes pelo WhatsApp em horário comercial.",
} as const

function params(parciais: Partial<PersonalidadeTransporteParams> = {}): PersonalidadeTransporteParams {
  return {
    agentId: "agente-configurado-no-env",
    request: { ...REQUEST_BASE },
    timeoutMs: 60_000,
    ...parciais,
  }
}

function criarAdapter(falha?: unknown, vars: Record<string, string | undefined> = {}) {
  const forjador = new ForjadorStub(undefined, falha)
  const adapter = new PersonalidadeForjadorAdapter(forjador as unknown as ForjadorService, criarEnv(vars))
  return { adapter, forjador }
}

afterEach(() => {
  vi.useRealTimers()
})

// ── Montagem do ForjarPersonaRequest ───────────────────────────────────────

describe("PersonalidadeForjadorAdapter — montagem do ForjarPersonaRequest", () => {
  it("compõe descrição com nome dobrado + descrição + textoLivre e valida no schema shared", async () => {
    const { adapter, forjador } = criarAdapter()
    await adapter.enviar(
      params({
        request: {
          ...REQUEST_BASE,
          textoLivre: "Quero um atendente simpático que fale como a Ana.",
        },
      }),
    )
    const dto = forjador.ultimo!
    expect(dto.descricaoNegocio).toContain("Negócio: Doceria da Ana")
    expect(dto.descricaoNegocio).toContain(REQUEST_BASE.descricaoNegocio)
    expect(dto.descricaoNegocio).toContain("Texto livre:")
    expect(dto.descricaoNegocio).toContain("fale como a Ana")
    // Sempre válido para o contrato do Forjador.
    expect(forjarPersonaRequestSchema.safeParse(dto).success).toBe(true)
    expect(dto.tenantSlug).toBe("vitrine-ia-loja-de-atendentes-virtuais")
    expect(dto.correlationId).toBeUndefined()
    expect(dto.arquivos).toBeUndefined()
  })

  it("repassa correlationId e mapeia arquivos 1:1 (nomes e conteúdos idênticos)", async () => {
    const { adapter, forjador } = criarAdapter()
    const arquivos = [{ nome: "cardapio.txt", conteudo: "Bolo de cenoura R$ 60" }]
    await adapter.enviar(
      params({ request: { ...REQUEST_BASE, correlationId: "pedido-0001", arquivos } }),
    )
    const dto = forjador.ultimo!
    expect(dto.correlationId).toBe("pedido-0001")
    expect(dto.arquivos).toEqual(arquivos)
    expect(forjarPersonaRequestSchema.safeParse(dto).success).toBe(true)
  })

  it("nomeAgente informado: instrução determinística entra no descricaoNegocio (task-p16-1254)", async () => {
    const { adapter, forjador } = criarAdapter()
    await adapter.enviar(params({ request: { ...REQUEST_BASE, nomeAgente: "Cafezinho" } }))
    const dto = forjador.ultimo!
    expect(dto.descricaoNegocio).toContain(
      "Nome do agente escolhido pelo cliente: Cafezinho. A identidade deve usar exatamente este nome.",
    )
    expect(forjarPersonaRequestSchema.safeParse(dto).success).toBe(true)
  })

  it("sem nomeAgente: nenhuma instrução de nome é emitida (comportamento legado preservado)", async () => {
    const { adapter, forjador } = criarAdapter()
    await adapter.enviar(params())
    expect(forjador.ultimo!.descricaoNegocio).not.toContain("Nome do agente escolhido pelo cliente")
  })

  it("instrução de nome sobrevive à truncagem: fica no prefixo, resultado ≤ MAX e ≥ MIN", async () => {
    const descricaoLonga = "x".repeat(6000)
    const { adapter, forjador } = criarAdapter()
    await adapter.enviar(
      params({ request: { ...REQUEST_BASE, nomeAgente: "Beltrano", descricaoNegocio: descricaoLonga } }),
    )
    const dto = forjador.ultimo!
    const length = Array.from(dto.descricaoNegocio).length
    expect(length).toBeLessThanOrEqual(FORJAR_PERSONA_DESCRICAO_MAX)
    expect(length).toBeGreaterThanOrEqual(10)
    expect(dto.descricaoNegocio).toContain(
      "Nome do agente escolhido pelo cliente: Beltrano. A identidade deve usar exatamente este nome.",
    )
    expect(forjarPersonaRequestSchema.safeParse(dto).success).toBe(true)
  })

  it("usa tenantSlug configurado (VITRINE_PERSONALIDADE_TENANT_SLUG) no lugar do default", async () => {
    const { adapter, forjador } = criarAdapter(undefined, {
      VITRINE_PERSONALIDADE_TENANT_SLUG: "minha-loja-teste",
    })
    await adapter.enviar(params())
    expect(forjador.ultimo?.tenantSlug).toBe("minha-loja-teste")
  })

  it("agentId do contrato NÃO é usado — não há nenhum campo de agente no dto do Forjador", async () => {
    const { adapter, forjador } = criarAdapter()
    await adapter.enviar(params({ agentId: "agente-que-nao-deve-vazar" }))
    const dto = forjador.ultimo as unknown as Record<string, unknown>
    expect(dto["agentId"]).toBeUndefined()
    expect(JSON.stringify(dto)).not.toContain("agente-que-nao-deve-vazar")
  })

  it("trunca acima de 5000 chars pela cauda, preservando nome+descrição e ≥10 chars", async () => {
    const descricaoLonga = "x".repeat(6000)
    const { adapter, forjador } = criarAdapter()
    await adapter.enviar(
      params({
        request: {
          ...REQUEST_BASE,
          descricaoNegocio: descricaoLonga.slice(0, 4900),
          textoLivre: "y".repeat(50_000),
        },
      }),
    )
    const dto = forjador.ultimo!
    expect(dto.descricaoNegocio.length).toBeLessThanOrEqual(5000)
    expect(dto.descricaoNegocio.length).toBeGreaterThanOrEqual(10)
    expect(dto.descricaoNegocio).toContain("Negócio: Doceria da Ana")
    expect(dto.descricaoNegocio.startsWith("Negócio: Doceria da Ana")).toBe(true)
    // A cauda (textoLivre gigante) é o que foi cortado.
    expect(dto.descricaoNegocio).not.toContain("yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy")
    expect(forjarPersonaRequestSchema.safeParse(dto).success).toBe(true)
  })

  it("truncarCauda é pura: dentro do limite não corta; acima corta no limite exato", () => {
    expect(truncarCauda("abc", 10, 5)).toBe("abc")
    expect(truncarCauda("a".repeat(12), 10, 5)).toBe("a".repeat(10))
    expect(truncarCauda("a".repeat(5000), 5000, 10).length).toBe(5000)
  })
})

// ── Sucesso: conversão para v1 aceito pela barreira real ───────────────────

describe("PersonalidadeForjadorAdapter — sucesso via Forjador (sem HTTP)", () => {
  it("devolve JSON string que passa pela barreira real parsePersonalidadeResponseV1", async () => {
    const { adapter, forjador } = criarAdapter()
    const bruto = await adapter.enviar(params({ request: { ...REQUEST_BASE, correlationId: "pedido-0001" } }))
    expect(typeof bruto).toBe("string")
    const payload = parsePersonalidadeResponseV1(bruto)
    expect(payload.contratoVersao).toBe(VITRINE_PERSONALIDADE_CONTRATO_VERSAO)
    expect(payload.correlationId).toBe("pedido-0001")
    expect(payload.identidade.nome.length).toBeGreaterThan(0)
    expect(payload.identidade.papel.length).toBeGreaterThan(0)
    expect(payload.identidade.missao.length).toBeGreaterThan(0)
    expect(payload.tom.estilo.length).toBeGreaterThan(0)
    expect(payload.regras.length).toBeGreaterThanOrEqual(1)
    expect(payload.transbordo).toBeDefined()
    // O Forjador foi chamado exatamente uma vez, por injeção (sem fetch).
    expect(forjador.chamadas).toHaveLength(1)
  })

  it("não faz nenhuma chamada HTTP: fetch não é tocado em caso de sucesso", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const { adapter } = criarAdapter()
    await adapter.enviar(params())
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("persona não parseável vira PersonalidadeContratoError propagado (falha de contrato, não de transporte)", async () => {
    // Forjador devolve docs sem nenhuma seção parseável → o parser da
    // subtarefa 1 rejeita com PersonalidadeContratoError, que propaga.
    const forjador = new ForjadorStub({ ...RESPOSTA_FORJADOR, identity: "sem seções", soul: "", agents: "" })
    const adapter = new PersonalidadeForjadorAdapter(forjador as unknown as ForjadorService, criarEnv())
    await expect(adapter.enviar(params())).rejects.toMatchObject({
      name: "PersonalidadeContratoError",
    })
  })

  it("template OpenClaw sem rótulo Missão: descricaoNegocio do request vira o fallback (c)", async () => {
    // Regressão fix-parser-identity-missao-1 (E2E pedido 208): o forjador
    // devolve IDENTITY.md no template padrão do OpenClaw (bullets, sem
    // "Missão", sem seção Projeto) — a descricao_negocio do request
    // validado deve resolver a missão via adapter, sem re-forjar.
    const identityOpenClaw = [
      "# IDENTITY.md - Who Am I?",
      "",
      "- Name: Amigo Fiel",
      "- Creature: recepcionista digital de pet shop",
      "- Vibe: caloroso, objetivo",
      "- Emoji: 🐶",
    ].join("\n")
    const forjador = new ForjadorStub({ ...RESPOSTA_FORJADOR, identity: identityOpenClaw })
    const adapter = new PersonalidadeForjadorAdapter(forjador as unknown as ForjadorService, criarEnv())
    const bruto = await adapter.enviar(params())
    const payload = parsePersonalidadeResponseV1(bruto)
    expect(payload.identidade.nome).toBe("Amigo Fiel")
    expect(payload.identidade.papel).toBe("recepcionista digital de pet shop")
    expect(payload.identidade.missao).toBe(REQUEST_BASE.descricaoNegocio)
    expect(payload.identidade.tracos).toEqual(["caloroso", "objetivo"])
  })

  it("com '**Objetivo do projeto:**' no documento, o fallback do request NÃO sobrepõe (ordem dos fallbacks)", async () => {
    const identityOpenClaw = [
      "- Name: Amigo Fiel",
      "- Creature: recepcionista",
      "",
      "## Projeto",
      "",
      "**Objetivo do projeto:** informar e agendar pelo WhatsApp.",
    ].join("\n")
    const forjador = new ForjadorStub({ ...RESPOSTA_FORJADOR, identity: identityOpenClaw })
    const adapter = new PersonalidadeForjadorAdapter(forjador as unknown as ForjadorService, criarEnv())
    const bruto = await adapter.enviar(params())
    const payload = parsePersonalidadeResponseV1(bruto)
    expect(payload.identidade.missao).toBe("informar e agendar pelo WhatsApp.")
  })
})

// ── Timeout por Promise.race sem timer órfão ───────────────────────────────

describe("PersonalidadeForjadorAdapter — timeout por Promise.race", () => {
  it("responde motivo='timeout' quando o Forjador excede params.timeoutMs e não deixa timer pendente", async () => {
    vi.useFakeTimers()
    const forjador = new ForjadorStub()
    // Promessa que nunca resolve — simula Forjador travado.
    let resolvida!: (v: ForjarPersonaResponse) => void
    const pendente = new Promise<ForjarPersonaResponse>((r) => {
      resolvida = r
    })
    forjador.forjarPersona = () => pendente
    const adapter = new PersonalidadeForjadorAdapter(forjador as unknown as ForjadorService, criarEnv())

    const chamada = adapter.enviar(params({ timeoutMs: 5_000 }))
    // Handler anexado ANTES de avançar o clock (sem unhandled rejection).
    const captura = chamada.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(5_000)
    const erro = await captura
    expect(erro).toBeInstanceOf(PersonalidadeTransporteError)
    expect(erro).toMatchObject({ motivo: "timeout" })
    expect((erro as PersonalidadeTransporteError).message).toContain("Forjador")
    expect((erro as PersonalidadeTransporteError).cause).toBeDefined()
    // Sem timer órfão: o clock fake volta sem handles pendentes.
    expect(vi.getTimerCount()).toBe(0)
    // A promessa pendente original é liberada para não vazar (defensiva).
    resolvida(RESPOSTA_FORJADOR)
  })

  it("Forjador lento mas dentro do prazo resolve normalmente (sem falso timeout)", async () => {
    vi.useFakeTimers()
    const forjador = new ForjadorStub()
    const adapter = new PersonalidadeForjadorAdapter(forjador as unknown as ForjadorService, criarEnv())
    const chamada = adapter.enviar(params({ timeoutMs: 60_000 }))
    await vi.advanceTimersByTimeAsync(30_000)
    const bruto = await chamada
    expect(typeof bruto).toBe("string")
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ── Mapeamento de falhas do ForjadorService ────────────────────────────────

describe("PersonalidadeForjadorAdapter — falhas mapeadas para PersonalidadeTransporteError", () => {
  it("GatewayTimeoutException → motivo 'timeout'", async () => {
    const { adapter } = criarAdapter(new GatewayTimeoutException("Tempo limite do Forjador excedido"))
    const erro = await adapter.enviar(params()).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(PersonalidadeTransporteError)
    expect(erro).toMatchObject({ motivo: "timeout" })
    expect((erro as PersonalidadeTransporteError).message).toContain("Forjador")
    expect((erro as PersonalidadeTransporteError).cause).toBeInstanceOf(GatewayTimeoutException)
  })
  it("BadRequestException → motivo 'http'", async () => {
    const { adapter } = criarAdapter(new BadRequestException([{ path: [], message: "inválido" } as never]))
    const erro = await adapter.enviar(params()).catch((e: unknown) => e)
    expect(erro).toMatchObject({ motivo: "http" })
    expect((erro as PersonalidadeTransporteError).message).toContain("Forjador")
  })

  it("InternalServerErrorException → motivo 'http'", async () => {
    const { adapter } = criarAdapter(new InternalServerErrorException("Falha ao persistir persona pendente"))
    const erro = await adapter.enviar(params()).catch((e: unknown) => e)
    expect(erro).toMatchObject({ motivo: "http" })
    expect((erro as PersonalidadeTransporteError).message).toContain("Forjador")
  })

  it("demais erros (ex.: rede do console) → motivo 'rede'", async () => {
    const causa = new Error("connect ECONNREFUSED 127.0.0.1:6280")
    const { adapter } = criarAdapter(causa)
    const erro = await adapter.enviar(params()).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(PersonalidadeTransporteError)
    expect(erro).toMatchObject({ motivo: "rede" })
    expect((erro as PersonalidadeTransporteError).message).toContain("Forjador")
    expect((erro as PersonalidadeTransporteError).cause).toBe(causa)
  })

  it("nunca propaga Error crua do Forjador", async () => {
    const { adapter } = criarAdapter(new Error("boom bruto"))
    const erro = await adapter.enviar(params()).catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(PersonalidadeTransporteError)
    expect((erro as PersonalidadeTransporteError).name).toBe("PersonalidadeTransporteError")
    expect((erro as PersonalidadeTransporteError).message).toContain("boom bruto")
  })

  it("tenantSlug inválido no env falha nomeando a variável antes de chamar o Forjador", async () => {
    const { adapter, forjador } = criarAdapter(undefined, {
      VITRINE_PERSONALIDADE_TENANT_SLUG: "Slug INVálido!!",
    })
    await expect(adapter.enviar(params())).rejects.toThrow(/VITRINE_PERSONALIDADE_TENANT_SLUG/)
    expect(forjador.chamadas).toHaveLength(0)
  })
})
