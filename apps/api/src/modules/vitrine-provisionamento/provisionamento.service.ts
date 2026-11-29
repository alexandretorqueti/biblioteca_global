/**
 * VitrineProvisionamentoService — criação idempotente do agente do cliente
 * no OpenClaw Console + escrita dos arquivos de contexto (Vitrine IA —
 * macro #10, posição 7/11 — subtarefa 1). REQ-F-016, REQ-I-002,
 * REQ-NF-001, REQ-NF-003.
 *
 * Fluxo:
 * 1. `criarAgente`: validação local (nome/subcaminho/emoji + body exato do
 *    `CreateAgentRequestSchema` do console) → workspace montado de
 *    `VITRINE_AGENTE_WORKSPACE_ROOT` (env, sem hardcode) + subcaminho →
 *    DESDUPLICACAO prévia por nome exato via GET /api/agents (existe →
 *    devolve o agentId existente, NÃO recria — redelivery não duplica
 *    agente) → POST /api/agents.
 * 2. `escreverArquivosContexto`: rejeição local ANTES do HTTP (restrito ao
 *    enum de nomes do contexto, 1..8 arquivos, content até 1.000.000 —
 *    contrato real do console) → PUT /api/agents/:agentId/files.
 *
 * Toda rejeição é tipada (`OpenClawConsoleError`): classe "transitoria"
 * (5xx/rede/timeout — o chamador pode retry) vs "permanente" (4xx,
 * INVALID_WORKSPACE_PATH, contrato local — falha limpa + alerta). O worker
 * da subtarefa 2 decide o retry pela `classe`; nada aqui engole erro.
 *
 * NÃO ENTRA aqui: worker/orquestração do fluxo 'pago' (subtarefa 2),
 * WhatsApp, tools externas, endpoints — o módulo não registra rotas.
 */
import { Inject, Injectable } from "@nestjs/common"
import { EnvService } from "../../config/env.service"
import {
  agentesListagemRespostaSchema,
  arquivosContextoRequestSchema,
  arquivosContextoRespostaSchema,
  criarAgenteRequestSchema,
  criarAgenteRespostaSchema,
  type ArquivosContextoResposta,
} from "./provisionamento.contratos"
import {
  OPENCLAW_CONSOLE_TRANSPORTE,
  OpenClawConsoleError,
  type OpenClawConsoleTransporte,
} from "./provisionamento.tipos"

/** Entrada da criação do agente. `nome` é a chave da deduplicação. */
export interface CriarAgenteEntrada {
  /** Nome exato do agente (a chave da desduplicação via GET /api/agents). */
  nome: string
  /** Subpasta RELATIVA à raiz de workspaces (ex.: slug do cliente). */
  subcaminho: string
  /** Emoji do agente (opcional; até 32 chars por contrato do console). */
  emoji?: string
}

export interface CriarAgenteResultado {
  /** id retornado pelo console (criado agora ou existente). */
  agentId: string
  /** true = criado agora; false = já existia (dedupe por nome). */
  criado: boolean
  /** Workspace final (raiz do env + subcaminho). */
  workspace: string
}

/** Entrada da escrita dos arquivos de contexto. */
export interface EscreverArquivosContextoEntrada {
  agentId: string
  /** 1..8 arquivos, nomes do enum do console, conteúdo até 1.000.000. */
  arquivos: Array<{ nome: string; conteudo: string }>
}

@Injectable()
export class VitrineProvisionamentoService {
  constructor(
    // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (padrão do repo).
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(OPENCLAW_CONSOLE_TRANSPORTE) private readonly transporte: OpenClawConsoleTransporte,
  ) {}

  /**
   * Cria o agente no console de forma IDEMPOTENTE: se já existe um agente
   * com o nome exato, devolve o agentId existente sem recriar.
   */
  async criarAgente(entrada: CriarAgenteEntrada): Promise<CriarAgenteResultado> {
    // Validação local antes de qualquer HTTP: workspace = raiz (env) +
    // subcaminho relativo (sem caminho absoluto, '..' ou null byte).
    const workspace = this.resolverWorkspace(entrada.subcaminho)

    const body = {
      name: entrada.nome,
      workspace,
      // RF-22: modelo vem exclusivamente de config (ausente → campo ausente).
      ...(this.env.vitrineAgenteModel ? { model: this.env.vitrineAgenteModel } : {}),
      ...(entrada.emoji ? { emoji: entrada.emoji } : {}),
    }
    const validado = criarAgenteRequestSchema.safeParse(body)
    if (!validado.success) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "Solicitação de criação de agente fora do contrato do OpenClaw Console",
        causa: validado.error,
      })
    }

    // Deduplicação prévia por nome exato (o nome validado é o canônico:
    // o console aplica trim no schema).
    const listagem = this.parseListagem(await this.transporte.listarAgentes())
    const existente = listagem.agents.find((agente) => agente.name === validado.data.name)
    if (existente) {
      return { agentId: existente.id, criado: false, workspace }
    }

    const resposta = criarAgenteRespostaSchema.safeParse(await this.transporte.criarAgente(validado.data))
    if (!resposta.success) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "Resposta do OpenClaw Console fora do contrato (criação de agente)",
        causa: resposta.error,
      })
    }
    return { agentId: resposta.data.agentId, criado: true, workspace }
  }

  /**
   * Escreve os arquivos de contexto do agente. Rejeição local ANTES do
   * HTTP (enum de nomes, 1..8 arquivos, 1.000.000 por arquivo).
   */
  async escreverArquivosContexto(entrada: EscreverArquivosContextoEntrada): Promise<ArquivosContextoResposta> {
    if (!entrada.agentId.trim()) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "agentId ausente na escrita de arquivos de contexto",
      })
    }
    const validado = arquivosContextoRequestSchema.safeParse({
      files: entrada.arquivos.map((arquivo) => ({ name: arquivo.nome, content: arquivo.conteudo })),
    })
    if (!validado.success) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "Arquivos de contexto fora do contrato do OpenClaw Console",
        causa: validado.error,
      })
    }

    const resposta = arquivosContextoRespostaSchema.safeParse(
      await this.transporte.escreverArquivosContexto(entrada.agentId, validado.data.files),
    )
    if (!resposta.success) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "Resposta do OpenClaw Console fora do contrato (arquivos de contexto)",
        causa: resposta.error,
      })
    }
    return resposta.data
  }

  /** Workspace final = raiz do env (sem barra final) + subcaminho relativo validado. */
  private resolverWorkspace(subcaminho: string): string {
    const raiz = this.env.vitrineAgenteWorkspaceRoot.trim().replace(/\/+$/, "")
    if (!raiz) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "VITRINE_AGENTE_WORKSPACE_ROOT configurado sem valor útil",
      })
    }
    const relativo = subcaminho.trim()
    if (
      !relativo ||
      relativo.startsWith("/") ||
      relativo.includes("\0") ||
      relativo.split("/").some((segmento) => segmento === "..")
    ) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "subcaminho do workspace deve ser relativo à raiz (sem caminho absoluto, '..' ou null byte)",
      })
    }
    return `${raiz}/${relativo}`
  }

  /** Parse da listagem com o espelho do contrato — fora do contrato, erro tipado (sem swallow). */
  private parseListagem(bruto: unknown): { agents: Array<{ id: string; name: string }> } {
    const parsed = agentesListagemRespostaSchema.safeParse(bruto)
    if (!parsed.success) {
      throw new OpenClawConsoleError({
        classe: "permanente",
        motivo: "contrato",
        mensagem: "Listagem do OpenClaw Console fora do contrato (GET /api/agents)",
        causa: parsed.error,
      })
    }
    return parsed.data
  }
}
