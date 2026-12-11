// @vitest-environment node
/**
 * Testes unitários do VitrineProvisionamentoService (Vitrine IA — macro
 * #10, posição 7/11 — subtarefa 1). Tudo com transporte fake — nenhuma
 * rede real, determinístico.
 *
 * Cobre os critérios da subtarefa:
 * - criação bem-sucedida retorna agentId (body exato do contrato do
 *   console; workspace = raiz do env + subcaminho; model/emoji só de
 *   config/entrada — sem hardcode);
 * - chamada repetida com o mesmo nome NÃO recria: retorna o agentId
 *   existente obtido por GET /api/agents (dedupe por nome exato);
 * - escrita de arquivos respeita o enum de nomes, o limite de 8 arquivos
 *   e os 1.000.000 por arquivo — rejeição local ANTES do HTTP;
 * - falha de contrato (listagem/resposta fora do contrato do console)
 *   vira OpenClawConsoleError tipada, sem swallow;
 * - falha de transporte (transitoria) propaga como está;
 * - módulo compila no Nest e aceita substituição do transporte via DI.
 */
import { describe, expect, it, vi } from "vitest"
import { Test } from "@nestjs/testing"
import { ConfigModule, type ConfigService } from "@nestjs/config"
import { ZodError } from "zod"
import { EnvService } from "../../../config/env.service"
import { VitrineProvisionamentoModule } from "../vitrine-provisionamento.module"
import { VitrineProvisionamentoService, type CriarAgenteEntrada } from "../provisionamento.service"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { USUARIOS_REPOSITORY } from "../../usuarios/usuarios.repository"
import { ForjadorService } from "../../forjador/forjador.service"
import {
  OPENCLAW_CONSOLE_TRANSPORTE,
  OpenClawConsoleError,
  type OpenClawConsoleTransporte,
} from "../provisionamento.tipos"
import type { ArquivosContexto, CriarAgenteRequest } from "../provisionamento.contratos"

function criarEnv(vars: Record<string, string | undefined> = VARS_BASE): EnvService {
  const config = { get: (key: string) => vars[key] } as unknown as ConfigService
  return new EnvService(config)
}

const VARS_BASE: Record<string, string> = {
  OPENCLAW_CONSOLE_URL: "http://console.local",
  OPENCLAW_CONSOLE_TOKEN: "",
  VITRINE_AGENTE_WORKSPACE_ROOT: "/data/agentes",
  VITRINE_AGENTE_MODEL: "",
  // AuthModule (guards da rota administrativa de alertas) — segredo de teste.
  JWT_SECRET: "segredo-de-teste-vitrine-alertas",
}

function fakeTransporte(listagem: unknown = { agents: [] }): OpenClawConsoleTransporte & {
  listarAgentes: ReturnType<typeof vi.fn<() => Promise<unknown>>>
  criarAgente: ReturnType<typeof vi.fn<(body: CriarAgenteRequest) => Promise<unknown>>>
  escreverArquivosContexto: ReturnType<typeof vi.fn<(agentId: string, files: ArquivosContexto) => Promise<unknown>>>
  lerArquivosContexto: ReturnType<typeof vi.fn<(agentId: string) => Promise<unknown>>>
} {
  return {
    listarAgentes: vi.fn<() => Promise<unknown>>().mockResolvedValue(listagem),
    criarAgente: vi.fn<(body: CriarAgenteRequest) => Promise<unknown>>().mockResolvedValue({ ok: true, agentId: "agente-novo" }),
    escreverArquivosContexto: vi
      .fn<(agentId: string, files: ArquivosContexto) => Promise<unknown>>()
      .mockResolvedValue({
        ok: true,
        agentId: "agente-novo",
        workspace: "/data/agentes/demo",
        files: [{ name: "SOUL.md", missing: false, content: "oi" }],
      }),
    // Espelho do GET .../files (tarefa 1268/S6): estado padrão com SOUL.md
    // legível — specs que dependem da leitura sobrescrevem o mock.
    lerArquivosContexto: vi
      .fn<(agentId: string) => Promise<unknown>>()
      .mockResolvedValue({
        agentId: "agente-novo",
        workspace: "/data/agentes/demo",
        files: [{ name: "SOUL.md", missing: false, content: "oi" }],
      }),
  }
}

function novoServico(fake: OpenClawConsoleTransporte, vars: Record<string, string | undefined> = VARS_BASE): VitrineProvisionamentoService {
  return new VitrineProvisionamentoService(criarEnv(vars), fake)
}

const ENTRADA: CriarAgenteEntrada = { nome: "Atendente Pizzaria", subcaminho: "pizzaria" }

function erroPermanenteContrato(promise: Promise<unknown>): Promise<OpenClawConsoleError> {
  return promise.catch((e: unknown) => e) as Promise<OpenClawConsoleError>
}

describe("VitrineProvisionamentoService — criarAgente (idempotente)", () => {
  it("criação bem-sucedida retorna agentId com body exato e workspace raiz+subcaminho", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const resultado = await servico.criarAgente(ENTRADA)

    expect(resultado).toEqual({ agentId: "agente-novo", criado: true, workspace: "/data/agentes/pizzaria" })
    expect(fake.listarAgentes).toHaveBeenCalledTimes(1)
    expect(fake.criarAgente).toHaveBeenCalledTimes(1)
    // Body exato do CreateAgentRequestSchema (model ausente quando env vazio).
    expect(fake.criarAgente.mock.calls[0]?.[0]).toEqual<CriarAgenteRequest>({
      name: "Atendente Pizzaria",
      workspace: "/data/agentes/pizzaria",
    })
  })

  it("segunda chamada com o mesmo nome NÃO recria: devolve o agentId existente da listagem", async () => {
    const fake = fakeTransporte({
      agents: [{ id: "agente-existente", name: "Atendente Pizzaria", status: "online", isDefault: false }],
    })
    const servico = novoServico(fake)

    const primeiro = await servico.criarAgente(ENTRADA)

    expect(primeiro).toEqual({ agentId: "agente-existente", criado: false, workspace: "/data/agentes/pizzaria" })
    expect(fake.listarAgentes).toHaveBeenCalledTimes(1)
    expect(fake.criarAgente).not.toHaveBeenCalled()
  })

  it("dedupe compara o nome canônico (trim do schema): nome com espaços bate com o existente", async () => {
    const fake = fakeTransporte({
      agents: [{ id: "agente-existente", name: "Atendente Pizzaria", status: "online", isDefault: false }],
    })
    const servico = novoServico(fake)

    const resultado = await servico.criarAgente({ ...ENTRADA, nome: "  Atendente Pizzaria  " })

    expect(resultado).toMatchObject({ agentId: "agente-existente", criado: false })
    expect(fake.criarAgente).not.toHaveBeenCalled()
  })

  it("model vem exclusivamente de config (VITRINE_AGENTE_MODEL) e emoji da entrada — sem literal no código", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake, { ...VARS_BASE, VITRINE_AGENTE_MODEL: "qwen3.8-27b" })

    await servico.criarAgente({ ...ENTRADA, emoji: "🍕" })

    expect(fake.criarAgente.mock.calls[0]?.[0]).toEqual<CriarAgenteRequest>({
      name: "Atendente Pizzaria",
      workspace: "/data/agentes/pizzaria",
      model: "qwen3.8-27b",
      emoji: "🍕",
    })
  })

  it("subcaminho com barra final na raiz não duplica a barra no workspace final", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake, { ...VARS_BASE, VITRINE_AGENTE_WORKSPACE_ROOT: "/data/agentes/" })

    const resultado = await servico.criarAgente(ENTRADA)

    expect(resultado.workspace).toBe("/data/agentes/pizzaria")
  })

  it("subcaminho absoluto é rejeitado localmente, sem tocar a rede", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(
      servico.criarAgente({ ...ENTRADA, subcaminho: "/etc/passwd" }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(fake.listarAgentes).not.toHaveBeenCalled()
    expect(fake.criarAgente).not.toHaveBeenCalled()
  })

  it("subcaminho com traversal ('..') é rejeitado localmente, sem tocar a rede", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(servico.criarAgente({ ...ENTRADA, subcaminho: "../fora" }))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(fake.listarAgentes).not.toHaveBeenCalled()
    expect(fake.criarAgente).not.toHaveBeenCalled()
  })

  it("nome acima de 120 caracteres (contrato do console) é rejeitado localmente", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(
      servico.criarAgente({ ...ENTRADA, nome: "A".repeat(121) }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(erro.cause).toBeInstanceOf(ZodError)
    expect(fake.listarAgentes).not.toHaveBeenCalled()
  })

  it("listagem fora do contrato do console vira erro tipado (sem swallow)", async () => {
    const fake = fakeTransporte({ agents: null })
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(servico.criarAgente(ENTRADA))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(erro.cause).toBeInstanceOf(ZodError)
    expect(fake.criarAgente).not.toHaveBeenCalled()
  })

  it("resposta de criação fora do contrato do console vira erro tipado (sem swallow)", async () => {
    const fake = fakeTransporte()
    fake.criarAgente.mockResolvedValue({ ok: true }) // agentId ausente
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(servico.criarAgente(ENTRADA))

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
  })

  it("falha transitória do transporte propaga como está (sem swallow, sem reclassificação)", async () => {
    const fake = fakeTransporte()
    const falha = new OpenClawConsoleError({
      classe: "transitoria",
      motivo: "rede",
      mensagem: "Falha de rede ao contatar o OpenClaw Console (/api/agents)",
    })
    fake.listarAgentes.mockRejectedValue(falha)
    const servico = novoServico(fake)

    await expect(servico.criarAgente(ENTRADA)).rejects.toBe(falha)
  })
})

describe("VitrineProvisionamentoService — escreverArquivosContexto", () => {
  const ARQUIVOS_OK = [
    { nome: "SOUL.md", conteudo: "Sou o atendente da pizzaria." },
    { nome: "MEMORY.md", conteudo: "" },
  ]

  it("arquivos válidos viajam com o body exato e a resposta é parseada pelo contrato", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const resposta = await servico.escreverArquivosContexto({ agentId: "agente-novo", arquivos: ARQUIVOS_OK })

    expect(fake.escreverArquivosContexto).toHaveBeenCalledTimes(1)
    expect(fake.escreverArquivosContexto.mock.calls[0]?.[0]).toBe("agente-novo")
    expect(fake.escreverArquivosContexto.mock.calls[0]?.[1]).toEqual<ArquivosContexto>([
      { name: "SOUL.md", content: "Sou o atendente da pizzaria." },
      { name: "MEMORY.md", content: "" },
    ])
    expect(resposta).toMatchObject({ ok: true, agentId: "agente-novo", workspace: "/data/agentes/demo" })
  })

  it("nome fora do enum (AGENTS.md..MEMORY.md) é rejeitado localmente, sem HTTP", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(
      servico.escreverArquivosContexto({
        agentId: "a1",
        arquivos: [{ nome: "NOTAS.md", conteudo: "x" }],
      }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(erro.cause).toBeInstanceOf(ZodError)
    expect(fake.escreverArquivosContexto).not.toHaveBeenCalled()
  })

  it("acima de 8 arquivos é rejeitado localmente, sem HTTP", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)
    const muitos = Array.from({ length: 9 }, (_, i) => ({ nome: "SOUL.md", conteudo: `x${i}` }))

    const erro = await erroPermanenteContrato(
      servico.escreverArquivosContexto({ agentId: "a1", arquivos: muitos }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(fake.escreverArquivosContexto).not.toHaveBeenCalled()
  })

  it("conteúdo acima de 1.000.000 é rejeitado localmente, sem HTTP", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(
      servico.escreverArquivosContexto({
        agentId: "a1",
        arquivos: [{ nome: "SOUL.md", conteudo: "x".repeat(1_000_001) }],
      }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(fake.escreverArquivosContexto).not.toHaveBeenCalled()
  })

  it("lista vazia (mínimo 1 arquivo) é rejeitada localmente, sem HTTP", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(
      servico.escreverArquivosContexto({ agentId: "a1", arquivos: [] }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(fake.escreverArquivosContexto).not.toHaveBeenCalled()
  })

  it("agentId ausente é rejeitado localmente, sem HTTP", async () => {
    const fake = fakeTransporte()
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(
      servico.escreverArquivosContexto({ agentId: "  ", arquivos: ARQUIVOS_OK }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
    expect(fake.escreverArquivosContexto).not.toHaveBeenCalled()
  })

  it("resposta do console fora do contrato vira erro tipado (sem swallow)", async () => {
    const fake = fakeTransporte()
    fake.escreverArquivosContexto.mockResolvedValue({ ok: true, agentId: "a1" }) // workspace/files ausentes
    const servico = novoServico(fake)

    const erro = await erroPermanenteContrato(
      servico.escreverArquivosContexto({ agentId: "a1", arquivos: ARQUIVOS_OK }),
    )

    expect(erro).toBeInstanceOf(OpenClawConsoleError)
    expect(erro).toMatchObject({ classe: "permanente", motivo: "contrato" })
  })
})

describe("VitrineProvisionamentoModule — composição Nest", () => {
  function configTeste() {
    return ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      ignoreEnvVars: true,
      load: [() => ({ ...VARS_BASE })],
    })
  }

  it("compila sozinho e fornece o serviço com o transporte padrão (adapter do Forjador, D3)", async () => {
    const ref = await Test.createTestingModule({
      imports: [configTeste(), VitrineProvisionamentoModule],
    })
      // D3: o binding padrão de PERSONALIDADE_TRANSPORTE agora é o
      // PersonalidadeForjadorAdapter — ForjadorService stub p/ manter o
      // teste unit sem banco (o adapter real é coberto no spec dedicado).
      .overrideProvider(ForjadorService)
      .useValue({ forjarPersona: vi.fn() })
      // Guards da rota administrativa de alertas — auth global só no app real.
      .overrideProvider(AUTH_REPOSITORY)
      .useValue({})
      // Cadastro do cliente na entrega (task-p16-1262): USUARIOS_REPOSITORY
      // real exige CORE_DB — indisponível no grafo isolado deste teste.
      .overrideProvider(USUARIOS_REPOSITORY)
      .useValue({})
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ProjectScopeGuard)
      .useValue({ canActivate: () => true })
      .compile()
    expect(ref.get(VitrineProvisionamentoService)).toBeInstanceOf(VitrineProvisionamentoService)
    expect(ref.get(OPENCLAW_CONSOLE_TRANSPORTE)).toBeDefined()
    await ref.close()
  })

  it("aceita substituição do transporte via DI (padrão de teste sem rede)", async () => {
    const fake = fakeTransporte()
    const ref = await Test.createTestingModule({
      imports: [configTeste(), VitrineProvisionamentoModule],
    })
      .overrideProvider(ForjadorService)
      .useValue({ forjarPersona: vi.fn() })
      .overrideProvider(OPENCLAW_CONSOLE_TRANSPORTE)
      .useValue(fake satisfies OpenClawConsoleTransporte)
      .overrideProvider(AUTH_REPOSITORY)
      .useValue({})
      .overrideProvider(USUARIOS_REPOSITORY)
      .useValue({})
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ProjectScopeGuard)
      .useValue({ canActivate: () => true })
      .compile()

    const servico = ref.get(VitrineProvisionamentoService)
    const resultado = await servico.criarAgente(ENTRADA)
    expect(resultado).toMatchObject({ agentId: "agente-novo", criado: true })
    expect(fake.criarAgente).toHaveBeenCalledTimes(1)
    await ref.close()
  })
})
