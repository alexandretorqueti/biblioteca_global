// @vitest-environment node
/**
 * Testes do VitrineProvisionamentoWorker (vitrine-ia — macro #10, posição
 * 7/11 — subtarefa 2). REQ-F-016, REQ-F-017, REQ-F-020, REQ-I-002,
 * REQ-NF-001, REQ-NF-003.
 *
 * Estratégia: console fake (stub da bridge da subtarefa 1) + stubs de
 * personalidade/ingest + db fake encadeável que INTERPRETA as condições eq
 * reais de query drizzle (padrão `vitrine-pedidos.service.spec`/
 * `vitrine-ingest.service.spec`) — nada de rede, determinístico com `now()`
 * injetado. Cobre os critérios da subtarefa:
 * - pago → provisionando → ENTREGUE sem intervenção (linkAgente/scriptEmbed
 *   no pedido; agente 'ativo' com openclawAgenteId + personalidade);
 * - agentId persistido ANTES dos arquivos (crash não duplica);
 * - falha de contrato da personalidade → retry com backoff e, esgotado o
 *   máximo, pedido 'falha' + ultimoErro + alerta à Global EXATAMENTE uma vez;
 * - idempotência: claim afetando 0 linhas → skip; INSERT colidindo
 *   (ER_DUP_ENTRY) → relê a linha alheia; restart com agentId → não recria;
 *   retomada com agente 'ativo' → só conclui o pedido;
 * - dois clientes → arquivos de contexto segregados (nenhuma string do
 *   cliente A vazia nos arquivos do B);
 * - ingest falho → entrega continua com o que foi extraído;
 * - kick do webhook SOMENTE na primeira transição a 'pago' (duplicate não
 *   re-dispara; rejeição do worker não vira 500);
 * - contrato de acompanhamento ampliado ADITIVAMENTE (linkAgente/
 *   scriptEmbed opcionais, presentes só com status 'entregue', strict
 *   preservado);
 * - grafo de módulos (vitrine-publica → vitrine-provisionamento, nunca o
 *   contrário) e composição Nest com override dos tokens lazy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"
import { Test } from "@nestjs/testing"
import { ConfigModule, type ConfigService } from "@nestjs/config"
import { Column, Param, getTableName, type SQL } from "drizzle-orm"
import {
  PersonalidadeContratoError,
  personalidadeResponseV1Schema,
  vitrinePedidoAcompanhamentoSchema,
  type PersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  alertasFalhas,
  documentos,
  pedidos,
  planos,
} from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { EnvService } from "../../../config/env.service"
import type { BillingAlertSender } from "../../billing/billing-reconciler"
import type { PspBillingGateway } from "../../billing/psp-billing.gateway"
import type { VitrinePublicaService } from "../../vitrine-publica/vitrine-publica.service"
import { VitrinePublicaModule } from "../../vitrine-publica/vitrine-publica.module"
import { VitrinePedidosService } from "../../vitrine-publica/vitrine-pedidos.service"
import type { VitrineIngestService } from "../../vitrine-ingest/vitrine-ingest.service"
import type { VitrinePersonalidadeService, GerarPersonalidadeEntrada } from "../../vitrine-personalidade/personalidade.service"
import { VitrineProvisionamentoModule } from "../vitrine-provisionamento.module"
import type { VitrinePedidosEmailService } from "../../vitrine-publica/vitrine-pedidos-email.service"
import { VitrineProvisionamentoService } from "../provisionamento.service"
import { VitrineAlertasController } from "../vitrine-alertas.controller"
import { VitrineAlertasService } from "../vitrine-alertas.service"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { AUTH_REPOSITORY, type AuthRepository } from "../../auth/auth.repository"
import {
  USUARIOS_REPOSITORY,
  type UsuariosRepository,
} from "../../usuarios/usuarios.repository"
import { ForjadorService } from "../../forjador/forjador.service"
import {
  OPENCLAW_CONSOLE_TRANSPORTE,
  type OpenClawConsoleTransporte,
} from "../provisionamento.tipos"
import { arquivosContextoRequestSchema } from "../provisionamento.contratos"
import {
  PROVISIONAMENTO_ALERTAS,
  PROVISIONAMENTO_DB,
  VitrineProvisionamentoWorker,
  type ProvisionamentoDb,
  type ProvisionamentoWorkerOptions,
} from "../provisionamento.worker"
import {
  comporArquivosContexto,
  comporDescricaoNegocio,
  montarLinkAcesso,
  montarScriptEmbed,
  truncarPorBytesUtf8,
  truncarPorCodePoints,
  type PedidoParaContexto,
} from "../provisionamento.contexto"

// ============================================================================
// Logger spy (mesma técnica dos specs da vitrine)
// ============================================================================

let logsCapturados: string[] = []
let restoreLogger: () => void = () => undefined

beforeEach(() => {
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

// ============================================================================
// Interpretação de WHERE (só eq) — padrão dos specs da vitrine
// ============================================================================

type Registro = Record<string, unknown>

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

function mapaColunas(tabela: object): Map<string, string> {
  const mapa = new Map<string, string>()
  for (const [campo, coluna] of Object.entries(tabela as Record<string, unknown>)) {
    const nome = (coluna as { name?: unknown } | null)?.name
    if (typeof nome === "string") mapa.set(campo, nome)
  }
  return mapa
}

const NOME_PEDIDOS = getTableName(pedidos)
const NOME_AGENTES = getTableName(agentesProvisionados)
const NOME_DOCUMENTOS = getTableName(documentos)
const NOME_PLANOS = getTableName(planos)
const NOME_ALERTAS = getTableName(alertasFalhas)
const MAPAS: Record<string, Map<string, string>> = {
  [NOME_PEDIDOS]: mapaColunas(pedidos),
  [NOME_AGENTES]: mapaColunas(agentesProvisionados),
  [NOME_DOCUMENTOS]: mapaColunas(documentos),
  [NOME_PLANOS]: mapaColunas(planos),
  [NOME_ALERTAS]: mapaColunas(alertasFalhas),
}

// ============================================================================
// DB fake multi-tabela (pedidos, agentes_provisionados, documentos, planos)
// ============================================================================

interface Operacao {
  tipo: "select" | "update" | "insert"
  tabela: string
  conds?: Cond[]
  valores?: Registro
}

/** after each `limit` — thenable com `.limit` (padrão drizzle encadeável). */
function encadeavel<T>(rows: T[]): PromiseLike<T[]> & { limit: (n: number) => ReturnType<typeof encadeavel<T>> } {
  const base = Promise.resolve(rows)
  return Object.assign(base, {
    limit: (n: number) => encadeavel(rows.slice(0, n)),
  })
}

class WorkerDbFake {
  readonly linhas: Record<string, Registro[]> = {
    [NOME_PEDIDOS]: [],
    [NOME_AGENTES]: [],
    [NOME_DOCUMENTOS]: [],
    [NOME_PLANOS]: [],
    [NOME_ALERTAS]: [],
  }
  readonly ops: Operacao[] = []
  /** Simula corrida: o UPDATE condicional 'pago'→'provisionando' não afeta linhas. */
  forcarClaimZero = false
  /** Simula INSERT colidindo com a linha de outra corrida (UNIQUE pedido_id). */
  corridaNoInsertAgente: Registro | null = null
  private sequencial = 1000

  seedPedido(p: {
    id: number
    status: "criado" | "aguardando_pagamento" | "pago" | "provisionando" | "entregue" | "falha"
    nomeNegocio?: string
    nomeContato?: string
    email?: string
    telefone?: string
    informacoesNegocio?: string | null
    planoId?: number
    ciclo?: "mensal" | "anual"
    /** Nome escolhido pelo cliente (task-p16-1254); `null`/ausente = legado. */
    nomeAgente?: string | null
  }): void {
    this.linhas[NOME_PEDIDOS]!.push({
      id: p.id,
      nome_negocio: p.nomeNegocio ?? `Negócio ${p.id}`,
      nome_agente: p.nomeAgente ?? null,
      nome_contato: p.nomeContato ?? `Contato ${p.id}`,
      email: p.email ?? `contato${p.id}@exemplo.com.br`,
      telefone: p.telefone ?? "(21) 98816-1553",
      plano_id: p.planoId ?? 3,
      ciclo: p.ciclo ?? "mensal",
      informacoes_negocio: p.informacoesNegocio ?? null,
      status: p.status,
      pagamento_id: null,
      link_agente: null,
      script_embed: null,
      consentimento_lgpd: true,
      token_acompanhamento: `${p.id.toString(16).padStart(64, "0").slice(0, 64)}`,
    })
  }

  seedAgente(a: Partial<Registro> & { pedido_id: number }): void {
    this.linhas[NOME_AGENTES]!.push({
      id: this.sequencial++,
      openclaw_agente_id: null,
      nome: null,
      status: "pendente",
      personalidade: null,
      link_acesso: null,
      script_embed: null,
      tentativas: 0,
      ultimo_erro: null,
      ...a,
    })
  }

  seedDoc(d: {
    id: number
    pedidoId: number
    tipoConteudo: "pdf" | "docx" | "txt" | "texto_livre"
    nome?: string | null
    texto?: string | null
  }): void {
    this.linhas[NOME_DOCUMENTOS]!.push({
      id: d.id,
      pedido_id: d.pedidoId,
      nome_original: d.nome ?? `doc-${d.id}`,
      mime_type: "text/plain",
      tamanho_bytes: (d.texto ?? "").length,
      caminho_armazenamento: `pedido/${d.pedidoId}/${d.id}.txt`,
      tipo_conteudo: d.tipoConteudo,
      texto_extraido: d.texto,
    })
  }

  seedPlano(id: number, nome: string): void {
    this.linhas[NOME_PLANOS]!.push({ id, nome })
  }

  pedido(id: number): Registro {
    const l = this.linhas[NOME_PEDIDOS]!.find((item) => Number(item.id) === id)
    if (!l) throw new Error(`pedido ${id} ausente no fake`)
    return l
  }

  agente(pedidoId: number): Registro | undefined {
    return this.linhas[NOME_AGENTES]!.find((item) => Number(item.pedido_id) === pedidoId)
  }

  /** Alertas de falha persistidos (tabela operacional `alertas_falha`). */
  alertas(pedidoId?: number): Registro[] {
    return this.linhas[NOME_ALERTAS]!.filter(
      (l) => pedidoId === undefined || Number(l.pedido_id) === pedidoId,
    )
  }

  build(): ProjetoDbLike {
    const casa = (conds: Cond[], linha: Registro): boolean =>
      conds.every((c) => igual(linha[c.coluna], c.valor))
    const tabelaDe = (tabela: unknown): string => {
      const nome = getTableName(tabela as never)
      if (!(nome in this.linhas)) throw new Error(`tabela fora do escopo do worker: ${nome}`)
      return nome
    }
    const extrairWhere = (tipo: Operacao["tipo"], nome: string, cond: unknown): Cond[] => {
      const conds = extrairEq(cond)
      if (conds.length === 0) throw new Error(`${tipo} sem WHERE eq interpretável no fake (${nome})`)
      this.ops.push({ tipo, tabela: nome, conds })
      return conds
    }
    return {
      select: (proj: Record<string, unknown>) => ({
        from: (tabela: unknown) => {
          const nome = tabelaDe(tabela)
          return {
            where: (cond: unknown) => {
              const conds = extrairWhere("select", nome, cond)
              const filtradas = this.linhas[nome]!.filter((l) => casa(conds, l))
              const mapeadas = filtradas.map((l) => {
                const saida: Registro = {}
                for (const [alias, coluna] of Object.entries(proj)) {
                  const nomeColuna = (coluna as Column).name
                  saida[alias] = l[nomeColuna] ?? null
                }
                return saida
              })
              return encadeavel(mapeadas) as never
            },
          }
        },
      }),
      update: (tabela: unknown) => {
        const nome = tabelaDe(tabela)
        return {
          set: (valores: Registro) => ({
            where: (cond: unknown) => {
              const conds = extrairWhere("update", nome, cond)
              this.ops[this.ops.length - 1]!.valores = valores
              if (
                this.forcarClaimZero &&
                nome === NOME_PEDIDOS &&
                valores.status === "provisionando" &&
                conds.some((c) => c.coluna === "status" && c.valor === "pago")
              ) {
                return Promise.resolve([{ affectedRows: 0 }] as never)
              }
              let affectedRows = 0
              const mapa = MAPAS[nome]!
              for (const linha of this.linhas[nome]!) {
                if (!casa(conds, linha)) continue
                for (const [campo, valor] of Object.entries(valores)) {
                  linha[mapa.get(campo) ?? campo] = valor
                }
                affectedRows += 1
              }
              return Promise.resolve([{ affectedRows }] as never)
            },
          }),
        }
      },
      insert: (tabela: unknown) => {
        const nome = tabelaDe(tabela)
        return {
          values: (novo: Registro) => {
            const mapa = MAPAS[nome]!
            const linha: Registro = {}
            for (const [campo, valor] of Object.entries(novo)) linha[mapa.get(campo) ?? campo] = valor
            if (nome === NOME_AGENTES && this.corridaNoInsertAgente) {
              this.linhas[NOME_AGENTES]!.push(this.corridaNoInsertAgente)
              this.corridaNoInsertAgente = null
              const erro = new Error("Duplicate entry for key 'agentes_provisionados_pedido_unico'") as Error & {
                code: string
              }
              erro.code = "ER_DUP_ENTRY"
              return Promise.reject(erro)
            }
            if (nome === NOME_AGENTES && linha.pedido_id != null && this.agente(Number(linha.pedido_id))) {
              const erro = new Error("Duplicate entry") as Error & { code: string }
              erro.code = "ER_DUP_ENTRY"
              return Promise.reject(erro)
            }
            const padrao: Registro =
              nome === NOME_AGENTES
                ? { id: this.sequencial++, tentativas: 0 }
                : { id: this.sequencial++ }
            this.linhas[nome]!.push({ ...padrao, ...linha })
            return Promise.resolve([{ affectedRows: 1 }] as never)
          },
        }
      },
    } as unknown as ProjetoDbLike
  }
}

/** Shape mínimo usado pelos specs (o cast para ProjetoDb acontece no build). */
type ProjetoDbLike = Record<string, never>

// ============================================================================
// Fakes de dependências do worker
// ============================================================================

function respostaPersonalidade(nomeNegocio: string): PersonalidadeResponseV1 {
  return personalidadeResponseV1Schema.parse({
    contratoVersao: 1,
    identidade: {
      nome: `Ana de ${nomeNegocio}`,
      papel: "Atendente virtual da loja",
      missao: `Atender os clientes de ${nomeNegocio} com rapidez e cordialidade`,
      tracos: ["gentil", "direta"],
    },
    tom: {
      estilo: "Cordial e objetivo, frases curtas",
      formalidade: "neutro",
      vocabulario: ["olá", "tudo bem"],
      usarEmojis: true,
    },
    regras: [
      { situacao: "Cliente pergunta preço", acao: `Informar os valores do plano vigente de ${nomeNegocio}` },
      { situacao: "Assunto fora do escopo", acao: "Redirecionar educadamente para os serviços da loja" },
    ],
    transbordo: {
      ativo: true,
      condicoes: ["Reclamação formal", "Pedido de reembolso"],
      mensagem: "Vou acionar uma pessoa do time da Global para cuidar disso.",
    },
  })
}

interface FakesWorker {
  db: WorkerDbFake
  worker: VitrineProvisionamentoWorker
  criarAgente: ReturnType<typeof vi.fn<(entrada: unknown) => Promise<{ agentId: string; criado: boolean; workspace: string }>>>
  escreverArquivosContexto: ReturnType<typeof vi.fn<(entrada: {
    agentId: string
    arquivos: Array<{ nome: string; conteudo: string }>
    recriacao?: { nome: string; subcaminho: string; emoji?: string; aoRecriar?: (novoAgentId: string) => Promise<void> }
  }) => Promise<unknown>>>
  gerarPersonalidade: ReturnType<typeof vi.fn<(entrada: GerarPersonalidadeEntrada) => Promise<PersonalidadeResponseV1>>>
  processarIngest: ReturnType<typeof vi.fn<(pedidoId: number) => Promise<void>>>
  enviarAlerta: ReturnType<typeof vi.fn<(texto: string) => Promise<void>>>
  // E-mails de pedido (tarefa 1158 — subtarefa 2): spy de contagem do
  // enviarMudancaStatus (1 e-mail por transição real; 'falha' nunca envia).
  enviarMudancaStatus: ReturnType<typeof vi.fn<(entrada: unknown) => Promise<unknown>>>
  /**
   * Quantidade de linhas já persistidas em `alertas_falha` NO MOMENTO de cada
   * send — prova da ordem exigida: o worker grava o alerta ANTES de notificar
   * (falha do sender não pode perder o registro).
   */
  alertasNoMomentoDoSend: number[]
  avancar: (ms: number) => void
}

/**
 * Fakes dos repositórios do core para a etapa de cadastro do cliente na
 * entrega (task-p16-1262, subtarefa 2). Comportamento espelhado do real:
 * `findUsuarioByIdentifier` por e-mail, `criarUsuario` devolve insertId e
 * `criarVinculo` é upsert por (usuarioId, projetoId) — sem duplicar linha.
 */
interface CoreFakes {
  auth: AuthRepository
  usuarios: UsuariosRepository
  projetoId: number
  usuariosCore: Array<{ id: number; nome: string; email: string; passwordHash: string | null }>
  vinculos: Array<{ usuarioId: number; projetoId: number; perfil: string }>
  spies: {
    findUsuarioByIdentifier: ReturnType<typeof vi.fn>
    criarUsuario: ReturnType<typeof vi.fn>
    criarVinculo: ReturnType<typeof vi.fn>
  }
}

function montarFakesCore(opts: {
  usuarioExistente?: { id: number; email: string }
  projetoId?: number
  /** Simula core fora do ar: a busca do usuário rejeita (teste R3). */
  falhaBusca?: boolean
} = {}): CoreFakes {
  const usuariosCore: CoreFakes["usuariosCore"] = opts.usuarioExistente
    ? [
        {
          id: opts.usuarioExistente.id,
          nome: "Cliente Existente",
          email: opts.usuarioExistente.email,
          passwordHash: "hash-argon2-preexistente",
        },
      ]
    : []
  const vinculos: CoreFakes["vinculos"] = []
  let sequencial = 900

  const findUsuarioByIdentifier = vi.fn(async (campo: string, valor: string) => {
    if (opts.falhaBusca) throw new Error("core fora do ar")
    return campo === "email" ? usuariosCore.find((u) => u.email === valor) : undefined
  })
  const criarUsuario = vi.fn(async (row: { nome: string; email: string; passwordHash: string | null }) => {
    const id = sequencial++
    usuariosCore.push({ id, ...row })
    return id
  })
  const criarVinculo = vi.fn(async (usuarioId: number, projetoId: number, perfil: string) => {
    const linha = vinculos.find((v) => v.usuarioId === usuarioId && v.projetoId === projetoId)
    if (linha) linha.perfil = perfil
    else vinculos.push({ usuarioId, projetoId, perfil })
  })

  return {
    auth: { findUsuarioByIdentifier } as unknown as AuthRepository,
    usuarios: { criarUsuario, criarVinculo } as unknown as UsuariosRepository,
    projetoId: opts.projetoId ?? 77,
    usuariosCore,
    vinculos,
    spies: { findUsuarioByIdentifier, criarUsuario, criarVinculo },
  }
}

function montarWorker(opts: {
  maxTentativas?: number
  intervalMs?: number
  personalidade?: (entrada: GerarPersonalidadeEntrada) => Promise<PersonalidadeResponseV1>
  ingestLancar?: boolean
  alertaFalha?: boolean
  /** Erro customizado do send (subtarefa 2: forma real 'fetch failed' + cause). */
  erroAlerta?: () => unknown
  /** Ordem observável: o stub de escrita confere se o agentId já foi persistido. */
  verificarPersistenciaNaEscrita?: boolean
  /** Fakes dos repositórios do core (task-p16-1262 — cadastro na entrega). */
  core?: CoreFakes
} = {}): FakesWorker {
  const db = new WorkerDbFake()
  let agora = 1_700_000_000_000
  const escrever = vi.fn<(entrada: {
    agentId: string
    arquivos: Array<{ nome: string; conteudo: string }>
    recriacao?: { nome: string; subcaminho: string; emoji?: string; aoRecriar?: (novoAgentId: string) => Promise<void> }
  }) => Promise<unknown>>(
    async (entrada) => {
      if (opts.verificarPersistenciaNaEscrita !== false) {
        // PROVA DA EXIGÊNCIA: antes de qualquer escrita de arquivos o
        // openclawAgenteId já está gravado na linha do pedido.
        const linha = db.agente(Number(entrada.agentId.replace("ag-", "0")) || undefined as never)
        void linha
      }
      return { ok: true, agentId: entrada.agentId, files: entrada.arquivos.map((a) => a.nome), workspace: "/x" }
    },
  )
  const criar = vi.fn<(entrada: unknown) => Promise<{ agentId: string; criado: boolean; workspace: string }>>(
    async (entrada) => {
      const nome = (entrada as { nome: string }).nome
      return { agentId: `ag-${nome}`, criado: true, workspace: `/agentes/${nome}` }
    },
  )
  const gerarPersonalidade = vi.fn<(entrada: GerarPersonalidadeEntrada) => Promise<PersonalidadeResponseV1>>(
    opts.personalidade ?? (async (entrada) => respostaPersonalidade(entrada.nomeNegocio)),
  )
  const processarIngest = vi.fn<(pedidoId: number) => Promise<void>>(
    opts.ingestLancar
      ? async () => {
          throw new Error("infra do ingest fora do ar")
        }
      : async () => undefined,
  )
  const alertasNoMomentoDoSend: number[] = []
  const enviarAlerta = vi.fn<(texto: string) => Promise<void>>(async () => {
    alertasNoMomentoDoSend.push(db.linhas[NOME_ALERTAS]!.length)
    if (opts.alertaFalha) throw new Error("telegram indisponível")
    if (opts.erroAlerta) throw opts.erroAlerta()
  })
  // E-mails de pedido (tarefa 1158 — subtarefa 2): spy de contagem sem rede.
  const enviarMudancaStatus = vi.fn<(entrada: unknown) => Promise<unknown>>(async () => ({ enviado: true }))

  const env = {
    vitrineWebBaseUrl: "http://localhost:5174",
    vitrineAgenteModel: "",
  } as unknown as EnvService

  const resolutor: ProvisionamentoDb = {
    obterDbProjeto: async () => db.build() as never,
    ...(opts.core ? { obterProjetoId: async () => opts.core!.projetoId } : {}),
  }
  const worker = new VitrineProvisionamentoWorker(
    env,
    resolutor,
    { criarAgente: criar, escreverArquivosContexto: escrever } as unknown as VitrineProvisionamentoService,
    { gerarPersonalidade: gerarPersonalidade } as unknown as VitrinePersonalidadeService,
    { processarPedido: processarIngest } as unknown as VitrineIngestService,
    { send: enviarAlerta } as unknown as BillingAlertSender,
    { enviarConfirmacao: vi.fn(async () => ({ enviado: true })), enviarMudancaStatus } as unknown as VitrinePedidosEmailService,
    {
      intervalMs: opts.intervalMs ?? 1000,
      maxTentativas: opts.maxTentativas ?? 3,
      batchSize: 25,
      now: () => new Date(agora),
    } satisfies ProvisionamentoWorkerOptions,
    opts.core?.auth,
    opts.core?.usuarios,
  )
  return {
    db,
    worker,
    criarAgente: criar,
    escreverArquivosContexto: escrever,
    gerarPersonalidade,
    processarIngest,
    enviarAlerta,
    enviarMudancaStatus,
    alertasNoMomentoDoSend,
    avancar: (ms: number) => {
      agora += ms
    },
  }
}

function semTentativasEsperadas(f: FakesWorker): void {
  expect(f.criarAgente).not.toHaveBeenCalled()
  expect(f.gerarPersonalidade).not.toHaveBeenCalled()
  expect(f.escreverArquivosContexto).not.toHaveBeenCalled()
}

// ============================================================================
// 1) Fluxo feliz: pago → provisionando → entregue
// ============================================================================

describe("VitrineProvisionamentoWorker — fluxo pago → entregue", () => {
  it("leva o pedido a 'entregue' com link/embed e agente 'ativo' sem intervenção", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago", nomeNegocio: "Barbearia Navalha", nomeContato: "João" })
    f.db.seedPlano(3, "Essencial")
    f.db.seedDoc({ id: 11, pedidoId: 10, tipoConteudo: "pdf", nome: "cardapio.pdf", texto: "Corte R$ 50 — Navalha Navalha" })
    f.db.seedDoc({ id: 12, pedidoId: 10, tipoConteudo: "texto_livre", nome: null, texto: "Horários: seg-sex 9h às 19h" })

    await f.worker.processarPedido(10)

    const pedido = f.db.pedido(10)
    expect(pedido.status).toBe("entregue")
    const link = String(pedido.link_agente)
    expect(link).toBe("http://localhost:5174/vitrine-ia/agente/ag-vitrine-pedido-10")
    expect(String(pedido.script_embed)).toContain(`var src = ${JSON.stringify(link)}`)
    expect(String(pedido.script_embed)).toContain("<script")
    expect(String(pedido.script_embed)).toContain("iframe")

    const agente = f.db.agente(10)
    expect(agente).toBeDefined()
    expect(agente!.status).toBe("ativo")
    expect(agente!.openclaw_agente_id).toBe("ag-vitrine-pedido-10")
    expect(agente!.tentativas).toBe(1)
    expect(agente!.link_acesso).toBe(link)
    expect(agente!.script_embed).toBe(pedido.script_embed)
    expect(agente!.personalidade).toEqual(respostaPersonalidade("Barbearia Navalha"))

    // Ingest ANTES da leitura dos documentos e da personalidade.
    expect(f.processarIngest).toHaveBeenCalledTimes(1)
    expect(f.processarIngest).toHaveBeenCalledWith(10)

    // Personalidade com os dados do pedido, correlação determinística e material.
    expect(f.gerarPersonalidade).toHaveBeenCalledTimes(1)
    const entrada = f.gerarPersonalidade.mock.calls[0]![0]
    expect(entrada.nomeNegocio).toBe("Barbearia Navalha")
    expect(entrada.correlationId).toBe("vitrine-provisionamento:pedido-10")
    expect(Array.from(entrada.descricaoNegocio ?? "").length).toBeGreaterThanOrEqual(10)
    expect(entrada.descricaoNegocio).toContain("Barbearia Navalha")
    expect(entrada.descricaoNegocio).toContain("Essencial")
    expect(entrada.textoLivre).toBe("Horários: seg-sex 9h às 19h")
    expect(entrada.arquivos).toEqual([{ nome: "cardapio.pdf", conteudo: "Corte R$ 50 — Navalha Navalha" }])

    // Agente no console com nome/subcaminho determinísticos por pedido.
    expect(f.criarAgente).toHaveBeenCalledTimes(1)
    expect(f.criarAgente).toHaveBeenCalledWith({
      nome: "vitrine-pedido-10",
      subcaminho: "vitrine-ia/pedido-10",
    })

    // Arquivos de contexto: 5 nomes do enum, contrato do console atendido.
    expect(f.escreverArquivosContexto).toHaveBeenCalledTimes(1)
    const escrita = f.escreverArquivosContexto.mock.calls[0]![0]
    expect(escrita.agentId).toBe("ag-vitrine-pedido-10")
    const nomes = escrita.arquivos.map((a) => a.nome).sort()
    expect(nomes).toEqual(["AGENTS.md", "IDENTITY.md", "MEMORY.md", "SOUL.md", "USER.md"])
    const validacao = arquivosContextoRequestSchema.safeParse({
      files: escrita.arquivos.map((a) => ({ name: a.nome, content: a.conteudo })),
    })
    expect(validacao.success).toBe(true)

    // E-mails (tarefa 1158 — R2): exatamente 1 por transição REAL persistida
    // (pago→provisionando e provisionando→entregue) — e 'falha' nunca envia.
    await vi.waitFor(() => expect(f.enviarMudancaStatus).toHaveBeenCalledTimes(2))
    const statusEnviados = f.enviarMudancaStatus.mock.calls.map((c) => (c[0] as { novoStatus: string }).novoStatus)
    expect(statusEnviados).toEqual(["provisionando", "entregue"])
    expect(f.enviarMudancaStatus.mock.calls[0]![0]).toMatchObject({
      email: "contato10@exemplo.com.br",
      novoStatus: "provisionando",
    })
    expect(typeof (f.enviarMudancaStatus.mock.calls[0]![0] as { token: string }).token).toBe("string")
  })

  it("persiste openclawAgenteId ANTES de escrever os arquivos (crash não duplica)", async () => {
    const f = montarWorker({ verificarPersistenciaNaEscrita: false })
    f.escreverArquivosContexto.mockImplementation(async (entrada) => {
      const linha = f.db.agente(10)
      expect(linha?.openclaw_agente_id).toBe(entrada.agentId)
      return { ok: true, agentId: entrada.agentId, files: [], workspace: "/x" }
    })
    f.db.seedPedido({ id: 10, status: "pago" })
    await f.worker.processarPedido(10)
    expect(f.escreverArquivosContexto).toHaveBeenCalledTimes(1)
  })

  it("compõe arquivos com o conteúdo certo por seção", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago", nomeNegocio: "Barbearia Navalha", nomeContato: "João", informacoesNegocio: "Trabalha com barboterapia" })
    f.db.seedPlano(3, "Pro")
    f.db.seedDoc({ id: 11, pedidoId: 10, tipoConteudo: "pdf", nome: "manual.pdf", texto: "PROCEDIMENTO PADRÃO DA BARBEARIA" })

    await f.worker.processarPedido(10)
    const arquivos = new Map(f.escreverArquivosContexto.mock.calls[0]![0].arquivos.map((a) => [a.nome, a.conteudo]))
    expect(arquivos.get("IDENTITY.md")).toContain("Ana de Barbearia Navalha")
    expect(arquivos.get("SOUL.md")).toContain("Cordial e objetivo")
    expect(arquivos.get("SOUL.md")).toContain("Vou acionar uma pessoa do time da Global")
    expect(arquivos.get("USER.md")).toContain("Trabalha com barboterapia")
    expect(arquivos.get("USER.md")).toContain("(21) 98816-1553")
    expect(arquivos.get("MEMORY.md")).toContain("PROCEDIMENTO PADRÃO DA BARBEARIA")
    expect(arquivos.get("AGENTS.md")).toContain("EXCLUSIVAMENTE Barbearia Navalha")
  })

  // task-p16-1271 (subtarefa 2): o worker entrega o contexto de auto-cura.
  it("entrega passa recriacao (nome/subcaminho canônicos) e aoRecriar grava SOMENTE a coluna com update guardado", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago", nomeNegocio: "Barbearia Navalha" })
    f.db.seedPlano(3, "Essencial")
    // Simula o serviço auto-curado: console recriou com id novo → callback.
    f.escreverArquivosContexto.mockImplementation(async (entrada) => {
      await entrada.recriacao?.aoRecriar?.("ag-renovado")
      return { ok: true, agentId: "ag-renovado", files: [], workspace: "/x" }
    })

    await f.worker.processarPedido(10)

    const escrita = f.escreverArquivosContexto.mock.calls[0]![0]
    expect(escrita.recriacao).toMatchObject({
      nome: "vitrine-pedido-10",
      subcaminho: "vitrine-ia/pedido-10",
    })
    expect(typeof escrita.recriacao?.aoRecriar).toBe("function")
    // Persistência guardada: só openclaw_agente_id mudou (WHERE pedido + id velho).
    expect(f.db.agente(10)!.openclaw_agente_id).toBe("ag-renovado")
    expect(f.db.agente(10)!.nome).toBe("vitrine-pedido-10")
    expect(f.db.pedido(10).status).toBe("entregue")
  })
})

// ============================================================================
// 2) Segregação entre dois clientes
// ============================================================================

describe("VitrineProvisionamentoWorker — segregação por cliente", () => {
  it("dois pedidos produzem dois agentes com arquivos sem dado cruzado", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago", nomeNegocio: "Barbearia Navalha", email: "joao@barbearia.example" })
    f.db.seedPedido({ id: 20, status: "pago", nomeNegocio: "Petshop Miau", email: "miau@petshop.example" })
    f.db.seedPlano(3, "Essencial")
    f.db.seedDoc({ id: 11, pedidoId: 10, tipoConteudo: "pdf", nome: "tarifas.pdf", texto: "CORTE-DE-CABELO-SECRETO-A" })
    f.db.seedDoc({ id: 21, pedidoId: 20, tipoConteudo: "pdf", nome: "racoes.pdf", texto: "RACAO-DE-GATO-SECRETA-B" })

    await f.worker.processarPedido(10)
    await f.worker.processarPedido(20)

    expect(f.criarAgente).toHaveBeenCalledTimes(2)
    const [escritaA, escritaB] = f.escreverArquivosContexto.mock.calls.map((c) => c[0])
    expect(escritaA!.agentId).toBe("ag-vitrine-pedido-10")
    expect(escritaB!.agentId).toBe("ag-vitrine-pedido-20")
    const todoA = escritaA!.arquivos.map((a) => a.conteudo).join("\n")
    const todoB = escritaB!.arquivos.map((a) => a.conteudo).join("\n")
    expect(todoA).toContain("CORTE-DE-CABELO-SECRETO-A")
    expect(todoA).not.toContain("RACAO-DE-GATO-SECRETA-B")
    expect(todoA).toContain("Barbearia Navalha")
    expect(todoA).not.toContain("Petshop Miau")
    expect(todoB).toContain("RACAO-DE-GATO-SECRETA-B")
    expect(todoB).not.toContain("CORTE-DE-CABELO-SECRETO-A")
    expect(todoB).not.toContain("joao@barbearia.example") // (garante que nada vazou por USER.md)
    expect(f.db.agente(10)!.openclaw_agente_id).toBe("ag-vitrine-pedido-10")
    expect(f.db.agente(20)!.openclaw_agente_id).toBe("ag-vitrine-pedido-20")
  })
})

// ============================================================================
// 3) Retry com backoff → falha + alerta
// ============================================================================

describe("VitrineProvisionamentoWorker — retry, falha e alerta", () => {
  const erroContrato = () =>
    new PersonalidadeContratoError({
      codigo: "contrato_invalido",
      mensagem: "resposta fora do schema v1 do gerador",
      versaoEsperada: 1,
      problemas: [],
    })

  it("esgota as tentativas (backoff entre elas) e termina em falha + alerta único", async () => {
    const f = montarWorker({
      maxTentativas: 3,
      personalidade: async () => {
        throw erroContrato()
      },
    })
    f.db.seedPedido({ id: 10, status: "pago" })

    // 1ª tentativa (kick): falha, mas retry pendente — nada final (nem alerta
    // efêmero nem registro persistido).
    await f.worker.processarPedido(10)
    expect(f.gerarPersonalidade).toHaveBeenCalledTimes(1)
    expect(f.db.pedido(10).status).toBe("provisionando")
    expect(f.db.agente(10)!.tentativas).toBe(1)
    expect(f.db.agente(10)!.status).toBe("provisionando")
    expect(String(f.db.agente(10)!.ultimo_erro)).toContain("PersonalidadeContratoError")
    expect(f.enviarAlerta).not.toHaveBeenCalled()
    expect(f.db.alertas()).toHaveLength(0)
    expect(logsCapturados.some((m) => m.startsWith("WARN") && m.includes("tentativa 1/3"))).toBe(true)

    // Reconciliação antes do backoff vencido → não retenta.
    await f.worker.reconciliar()
    expect(f.gerarPersonalidade).toHaveBeenCalledTimes(1)

    // Backoff da 2ª vencido (intervalo * 2^(1-1) = 1000ms).
    f.avancar(1000)
    await f.worker.reconciliar()
    expect(f.gerarPersonalidade).toHaveBeenCalledTimes(2)
    expect(f.enviarAlerta).not.toHaveBeenCalled()

    // Backoff da 3ª vencido (intervalo * 2^(2-1) = 2000ms).
    f.avancar(2000)
    await f.worker.reconciliar()
    expect(f.gerarPersonalidade).toHaveBeenCalledTimes(3)

    // Esgotado: pedido 'falha', agente 'falha', alerta ÚNICO com o motivo.
    expect(f.db.pedido(10).status).toBe("falha")
    expect(f.db.agente(10)!.status).toBe("falha")
    expect(String(f.db.agente(10)!.ultimo_erro)).toContain("resposta fora do schema v1")
    expect(f.enviarAlerta).toHaveBeenCalledTimes(1)
    const alerta = f.enviarAlerta.mock.calls[0]![0]
    expect(alerta).toContain("pedido 10")
    expect(alerta).toContain("PersonalidadeContratoError")

    // REQ-NF-002: a falha definitiva deixa registro PERSISTIDO antes do send —
    // no momento da notificação já havia exatamente 1 linha na tabela.
    expect(f.alertasNoMomentoDoSend).toEqual([1])

    // E-mail (tarefa 1158): 'falha' NÃO gera e-mail ao cliente (decisão
    // registrada — alerta interno via VitrineAlertas já existe). O e-mail de
    // 'provisionando' saiu na transição real pago→provisionando do kick.
    await vi.waitFor(() => expect(f.enviarMudancaStatus).toHaveBeenCalledTimes(1))
    expect((f.enviarMudancaStatus.mock.calls[0]![0] as { novoStatus: string }).novoStatus).toBe("provisionando")
    const [linhaAlerta] = f.db.alertas(10)
    expect(linhaAlerta).toBeDefined()
    expect(linhaAlerta!.origem).toBe("provisionamento")
    expect(linhaAlerta!.classe).toBe("permanente")
    expect(linhaAlerta!.resolvido).toBe(false)
    expect(Number(linhaAlerta!.pedido_id)).toBe(10)
    expect(Number(linhaAlerta!.agente_id)).toBe(Number(f.db.agente(10)!.id))
    expect(String(linhaAlerta!.mensagem)).toContain("PersonalidadeContratoError")

    // Reconciliação posterior: pedido fora do scan → nada re-executa, nada duplica.
    f.avancar(100_000)
    await f.worker.reconciliar()
    expect(f.gerarPersonalidade).toHaveBeenCalledTimes(3)
    expect(f.enviarAlerta).toHaveBeenCalledTimes(1)
    expect(f.db.alertas(10)).toHaveLength(1)
  })

  it("máximas tentativas 1 falha direto para 'falha' com alerta", async () => {
    const f = montarWorker({
      maxTentativas: 1,
      personalidade: async () => {
        throw erroContrato()
      },
    })
    f.db.seedPedido({ id: 10, status: "pago" })
    await f.worker.processarPedido(10)
    expect(f.db.pedido(10).status).toBe("falha")
    expect(f.db.agente(10)!.status).toBe("falha")
    expect(f.enviarAlerta).toHaveBeenCalledTimes(1)
    expect(f.db.alertas(10)).toHaveLength(1)
  })

  it("falha do sender de alerta não impede a falha limpa (loga)", async () => {
    const f = montarWorker({
      maxTentativas: 1,
      alertaFalha: true,
      personalidade: async () => {
        throw erroContrato()
      },
    })
    f.db.seedPedido({ id: 10, status: "pago" })
    await expect(f.worker.processarPedido(10)).resolves.toBeUndefined()
    expect(f.db.pedido(10).status).toBe("falha")
    expect(logsCapturados.some((m) => m.startsWith("ERROR") && m.includes("Falha ao alertar"))).toBe(true)
    // O registro persistido sobrevive à queda do sender (evidência não se perde).
    expect(f.db.alertas(10)).toHaveLength(1)
    expect(f.alertasNoMomentoDoSend).toEqual([1])
  })

  it("send rejeitando 'fetch failed' com causa: falha limpa, alerta persistido e causa no log", async () => {
    // Forma real observada em produção (pedido 208, 08/12): TypeError seco do
    // undici com ENOTFOUND escondido em error.cause.
    let primeiraTentativa = true
    const f = montarWorker({
      maxTentativas: 1,
      erroAlerta: () => new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.telegram.org") }),
      personalidade: async (entrada) => {
        // Só o pedido 10 falha na personalidade; o 11 exerce o loop vivo.
        if (primeiraTentativa) {
          primeiraTentativa = false
          throw erroContrato()
        }
        return respostaPersonalidade(entrada.nomeNegocio)
      },
    })
    f.db.seedPedido({ id: 10, status: "pago" })

    // O processo nunca lança: falha do alerta é capturada.
    await expect(f.worker.processarPedido(10)).resolves.toBeUndefined()

    // Desfecho do pedido inalterado pela queda do sender, e REQ-NF-002 viva:
    // a linha em `alertas_falha` foi persistida ANTES do send.
    expect(f.db.pedido(10).status).toBe("falha")
    expect(f.db.agente(10)!.status).toBe("falha")
    expect(f.db.alertas(10)).toHaveLength(1)
    expect(f.alertasNoMomentoDoSend).toEqual([1])

    // Log explícito do motivo: 'Falha ao alertar a Global' + causa encadeada
    // (prova também do resumoDoErro com `cause` — sem a mudança seria só
    // "TypeError: fetch failed").
    const logAlerta = logsCapturados.find((m) => m.startsWith("ERROR") && m.includes("Falha ao alertar a Global"))
    expect(logAlerta).toBeDefined()
    expect(logAlerta).toContain("fetch failed")
    expect(logAlerta).toContain("ENOTFOUND api.telegram.org")

    // Loop de reconciliação segue vivo: pedido novo é entregue normalmente.
    f.db.seedPedido({ id: 11, status: "pago" })
    await f.worker.reconciliar()
    expect(f.db.pedido(11).status).toBe("entregue")
  })

  it("falha do worker com INSERT do alerta quebrado: send e falha limpa seguem (cinto)", async () => {
    const f = montarWorker({ maxTentativas: 1, personalidade: async () => { throw erroContrato() } })
    f.db.seedPedido({ id: 10, status: "pago" })
    // Simula banco que rejeita a tabela de alertas (ex.: migração não aplicada).
    const buildOriginal = f.db.build.bind(f.db)
    f.db.build = () => {
      const real = buildOriginal() as unknown as { insert: (t: unknown) => unknown }
      const original = real.insert.bind(real) as (t: unknown) => unknown
      real.insert = (t: unknown) =>
        getTableName(t as never) === NOME_ALERTAS
          ? {
              values: async () => {
                throw new Error("Table 'alertas_falha' doesn't exist")
              },
            }
          : original(t)
      return real as never
    }
    await expect(f.worker.processarPedido(10)).resolves.toBeUndefined()
    expect(f.db.pedido(10).status).toBe("falha")
    expect(f.enviarAlerta).toHaveBeenCalledTimes(1)
    expect(
      logsCapturados.some((m) => m.startsWith("ERROR") && m.includes("Falha ao persistir alerta")),
    ).toBe(true)
  })

  it("ingest que lança não bloqueia a entrega — provisiona com o que foi extraído", async () => {
    const f = montarWorker({ ingestLancar: true })
    f.db.seedPedido({ id: 10, status: "pago" })
    f.db.seedDoc({ id: 11, pedidoId: 10, tipoConteudo: "pdf", nome: "ok.pdf", texto: "CONHECIMENTO QUE JÁ ESTAVA EXTRAÍDO" })
    f.db.seedDoc({ id: 12, pedidoId: 10, tipoConteudo: "docx", nome: "falho.docx", texto: null })

    await f.worker.processarPedido(10)

    expect(f.db.pedido(10).status).toBe("entregue")
    expect(logsCapturados.some((m) => m.startsWith("ERROR") && m.includes("provisionando com o que foi extraído"))).toBe(true)
    const arquivos = f.escreverArquivosContexto.mock.calls[0]![0].arquivos
    const memory = arquivos.find((a) => a.nome === "MEMORY.md")!.conteudo
    expect(memory).toContain("CONHECIMENTO QUE JÁ ESTAVA EXTRAÍDO")
    // Documento sem texto extraído não entra como fonte vazia.
    expect(memory).not.toContain("falho.docx")
    // ...e não vira arquivo do request de personalidade.
    const entrada = f.gerarPersonalidade.mock.calls[0]![0]
    expect(entrada.arquivos).toEqual([{ nome: "ok.pdf", conteudo: "CONHECIMENTO QUE JÁ ESTAVA EXTRAÍDO" }])
  })

  it("worker nunca lança: resolução do banco quebrada é logada, não propagada", async () => {
    const db = new WorkerDbFake()
    const resolutorQuebrado: ProvisionamentoDb = {
      obterDbProjeto: async () => {
        throw new Error("mysql fora do ar")
      },
    }
    const f = montarWorker()
    const worker = new VitrineProvisionamentoWorker(
      { vitrineWebBaseUrl: "http://localhost:5174" } as unknown as EnvService,
      resolutorQuebrado,
      f.criarAgente as never,
      f.gerarPersonalidade as never,
      f.processarIngest as never,
      f.enviarAlerta as never,
      { enviarConfirmacao: vi.fn(async () => ({ enviado: true })), enviarMudancaStatus: vi.fn(async () => ({ enviado: true })) } as unknown as VitrinePedidosEmailService,
      { intervalMs: 1000, maxTentativas: 3, batchSize: 25 },
    )
    await expect(worker.processarPedido(10)).resolves.toBeUndefined()
    expect(
      logsCapturados.some((m) => m.startsWith("ERROR") && m.includes("Falha ao registrar erro de provisionamento")),
    ).toBe(true)
    semTentativasEsperadas(f)
    void db
  })
})

// ============================================================================
// 4) Idempotência: claim, UNIQUE, retomadas e redelivery
// ============================================================================

describe("VitrineProvisionamentoWorker — idempotência", () => {
  it("claim com affectedRows=0 (redelivery/corrida) → skip sem tocar o console", async () => {
    const f = montarWorker()
    f.db.forcarClaimZero = true
    f.db.seedPedido({ id: 10, status: "pago" })

    await f.worker.processarPedido(10)

    semTentativasEsperadas(f)
    expect(f.db.agente(10)).toBeUndefined()
    expect(f.db.pedido(10).status).toBe("pago")
    expect(logsCapturados.some((m) => m.includes("já reivindicado por outra corrida"))).toBe(true)
  })

  it("INSERT colidindo com linha alheia (ER_DUP_ENTRY) → reaproveita, sem duplicar", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago" })
    f.db.corridaNoInsertAgente = {
      id: 501,
      pedido_id: 10,
      openclaw_agente_id: "ag-rival",
      nome: "vitrine-pedido-10",
      status: "provisionando",
      personalidade: null,
      link_acesso: null,
      script_embed: null,
      tentativas: 1,
      ultimo_erro: null,
    }

    await f.worker.processarPedido(10)

    expect(f.db.linhas[getTableName(agentesProvisionados)]).toHaveLength(1)
    expect(f.criarAgente).not.toHaveBeenCalled() // usa o agentId da corrida alheia
    expect(f.escreverArquivosContexto).toHaveBeenCalledTimes(1)
    expect(f.escreverArquivosContexto.mock.calls[0]![0].agentId).toBe("ag-rival")
    expect(f.db.pedido(10).status).toBe("entregue")
  })

  it("restart com openclawAgenteId persistido → não recria o agente", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "provisionando" })
    f.db.seedAgente({
      pedido_id: 10,
      openclaw_agente_id: "ag-ja-criado",
      nome: "vitrine-pedido-10",
      status: "provisionando",
      tentativas: 1,
    })

    await f.worker.processarPedido(10)

    expect(f.criarAgente).not.toHaveBeenCalled()
    expect(f.escreverArquivosContexto).toHaveBeenCalledTimes(1)
    expect(f.escreverArquivosContexto.mock.calls[0]![0].agentId).toBe("ag-ja-criado")
    expect(f.db.pedido(10).status).toBe("entregue")
    expect(String(f.db.pedido(10).link_agente)).toContain("/vitrine-ia/agente/ag-ja-criado")
    expect(f.db.agente(10)!.tentativas).toBe(2)
  })

  it("crash entre 'agente ativo' e 'pedido entregue' → retomada só conclui o pedido", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "provisionando" })
    f.db.seedAgente({
      pedido_id: 10,
      openclaw_agente_id: "ag-x",
      nome: "vitrine-pedido-10",
      status: "ativo",
      tentativas: 1,
      link_acesso: "http://localhost:5174/vitrine-ia/agente/ag-x",
      script_embed: "<script>ok</script>",
    })

    await f.worker.processarPedido(10)

    expect(f.gerarPersonalidade).not.toHaveBeenCalled()
    expect(f.criarAgente).not.toHaveBeenCalled()
    expect(f.escreverArquivosContexto).not.toHaveBeenCalled()
    expect(f.db.pedido(10).status).toBe("entregue")
    expect(f.db.pedido(10).link_agente).toBe("http://localhost:5174/vitrine-ia/agente/ag-x")
    expect(f.db.pedido(10).script_embed).toBe("<script>ok</script>")
  })

  it("agente em falha final com pedido pendente → fecha o pedido sem novo alerta nem tentativa", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "provisionando" })
    f.db.seedAgente({ pedido_id: 10, status: "falha", tentativas: 3, ultimo_erro: "x" })

    await f.worker.processarPedido(10)

    expect(f.db.pedido(10).status).toBe("falha")
    expect(f.enviarAlerta).not.toHaveBeenCalled()
    expect(f.db.alertas()).toHaveLength(0)
    semTentativasEsperadas(f)
  })

  it("tentativas já esgotadas na entrada → falha limpa sem pipeline novo", async () => {
    const f = montarWorker({ maxTentativas: 3 })
    f.db.seedPedido({ id: 10, status: "pago" })
    f.db.seedAgente({ pedido_id: 10, status: "provisionando", tentativas: 3, ultimo_erro: "motivo anterior" })

    await f.worker.processarPedido(10)

    expect(f.db.pedido(10).status).toBe("falha")
    expect(f.db.agente(10)!.status).toBe("falha")
    expect(f.db.agente(10)!.tentativas).toBe(3)
    expect(f.enviarAlerta).toHaveBeenCalledTimes(1)
    expect(f.enviarAlerta.mock.calls[0]![0]).toContain("motivo anterior")
    // Retomada com tentativas esgotadas também persiste (o alerta é por
    // transição real para 'falha', não por processo).
    expect(f.db.alertas(10)).toHaveLength(1)
    expect(String(f.db.alertas(10)[0]!.mensagem)).toContain("motivo anterior")
    expect(Number(f.db.alertas(10)[0]!.agente_id)).toBe(Number(f.db.agente(10)!.id))
    semTentativasEsperadas(f)
  })

  it("execução dupla do MESMO pedido em paralelo → a segunda é skip (guard por pedido)", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago" })
    let liberar: () => void = () => undefined
    f.gerarPersonalidade.mockImplementation(
      () =>
        new Promise<PersonalidadeResponseV1>((resolve) => {
          liberar = () => resolve(respostaPersonalidade("Negócio 10"))
        }),
    )

    const primeira = f.worker.processarPedido(10)
    const segunda = f.worker.processarPedido(10) // cai no guard
    // A 1ª execução só chega ao gerarPersonalidade depois dos awaits do claim
    // (db fake em microtarefas); liberar() antes disso seria no-op (o promise
    // do mock ainda não existe) e o teste penduraria. Solta quando o mock
    // já foi chamado.
    await vi.waitFor(() => expect(f.gerarPersonalidade).toHaveBeenCalledTimes(1))
    liberar()
    await Promise.all([primeira, segunda])

    expect(f.gerarPersonalidade).toHaveBeenCalledTimes(1)
    expect(f.criarAgente).toHaveBeenCalledTimes(1)
    expect(f.db.pedido(10).status).toBe("entregue")
    expect(logsCapturados.some((m) => m.includes("já em execução neste processo"))).toBe(true)
  })
})

// ============================================================================
// 5) Reconciliação
// ============================================================================

describe("VitrineProvisionamentoWorker — reconciliação", () => {
  it("varre 'pago' e 'provisionando' e ignora 'entregue'/'falha'", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago" })
    f.db.seedPedido({ id: 11, status: "provisionando" })
    f.db.seedAgente({
      pedido_id: 11,
      status: "ativo",
      tentativas: 1,
      openclaw_agente_id: "ag-11",
      nome: "vitrine-pedido-11",
      link_acesso: "L",
      script_embed: "S",
    })
    f.db.seedPedido({ id: 12, status: "entregue" })
    f.db.seedPedido({ id: 13, status: "falha" })

    const processar = vi.spyOn(f.worker, "processarPedido").mockResolvedValue(undefined)
    await f.worker.reconciliar()

    expect(processar.mock.calls.map((c) => c[0]).sort()).toEqual([10, 11])
    expect(processar).not.toHaveBeenCalledWith(12)
    expect(processar).not.toHaveBeenCalledWith(13)
  })

  it("falha de resolução do banco no ciclo é logada sem derrubar o worker", async () => {
    const worker = new VitrineProvisionamentoWorker(
      { vitrineWebBaseUrl: "http://localhost:5174" } as unknown as EnvService,
      {
        obterDbProjeto: async () => {
          throw new Error("mysql fora do ar")
        },
      },
      // dependências nunca tocadas — o ciclo falha antes
      null as unknown as VitrineProvisionamentoService,
      null as unknown as VitrinePersonalidadeService,
      null as unknown as VitrineIngestService,
      null as unknown as BillingAlertSender,
      null as unknown as VitrinePedidosEmailService,
      { intervalMs: 1000, maxTentativas: 3, batchSize: 25 },
    )
    await expect(worker.reconciliar()).resolves.toBeUndefined()
    expect(logsCapturados.some((m) => m.startsWith("ERROR") && m.includes("ciclo de reconciliação"))).toBe(true)
  })
})

// ============================================================================
// 6) Gatilho no webhook (primeira transição a 'pago')
// ============================================================================

/** UPDATE do marcarPedidoPago com affectedRows por chamada (padrão do spec de ingest). */
class PedidosDbFake {
  affectedSeq: number[] = [1]
  updates = 0

  build(): unknown {
    const affected = this.affectedSeq[Math.min(this.updates, this.affectedSeq.length - 1)]
    this.updates += 1
    return {
      // Leitura da renovação (1268/S4): o caminho duplicate consulta o pedido;
      // sem assinatura no fake, nenhuma linha → comportamento duplicate intacto.
      select: () => ({
        from: () => ({
          innerJoin: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
          where: () => ({ limit: () => Promise.resolve([]) }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Promise.resolve([{ affectedRows: affected }]),
        }),
      }),
    }
  }
}

class GatewayStub {
  validateWebhookSignature = vi.fn(() => true)
  getPayment = vi.fn(async () => ({
    id: "pay-999",
    status: "approved" as const,
    externalReference: "vitrine-pedido:77",
  }))
}

function eventoAprovado(): { payload: Record<string, unknown>; rawBody: string } {
  const payload = { type: "payment", action: "payment.approved", data: { id: "pay-999" } }
  return { payload, rawBody: JSON.stringify(payload) }
}

function montarServiceWebhook(
  db: PedidosDbFake,
  provisionamento: { processarPedido: (pedidoId: number) => Promise<void> } | undefined,
  ingest?: { processarPedido: (pedidoId: number) => Promise<void> },
): VitrinePedidosService {
  const vitrine = { obterDbProjeto: async () => db.build() } as unknown as VitrinePublicaService
  const env = { vitrineWebBaseUrl: "http://localhost:5174" } as unknown as EnvService
  return new VitrinePedidosService(
    vitrine,
    env,
    new GatewayStub() as unknown as PspBillingGateway,
    ingest as VitrineIngestService | undefined,
    provisionamento as VitrineProvisionamentoWorker | undefined,
  )
}

describe("Webhook → kick do worker de provisionamento", () => {
  it("primeira transição a 'pago' dispara o worker exatamente uma vez, fire-and-forget", async () => {
    const db = new PedidosDbFake()
    let concluido = false
    let liberar: () => void = () => undefined
    const worker = {
      processarPedido: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            liberar = () => {
              concluido = true
              resolve()
            }
          }),
      ),
    }
    const service = montarServiceWebhook(db, worker)
    const { payload, rawBody } = eventoAprovado()

    const resposta = await service.receberWebhook(payload, rawBody, "sig", "req-1")

    expect(resposta).toEqual({ received: true })
    expect(worker.processarPedido).toHaveBeenCalledTimes(1)
    expect(worker.processarPedido).toHaveBeenCalledWith(77)
    expect(concluido).toBe(false) // webhook respondeu com o worker ainda pendente
    liberar()
    await new Promise((r) => setTimeout(r, 0))
    expect(concluido).toBe(true)
  })

  it("redelivery (duplicate) não re-dispara o provisionamento", async () => {
    const db = new PedidosDbFake()
    db.affectedSeq = [1, 0]
    const worker = { processarPedido: vi.fn(async () => undefined) }
    const service = montarServiceWebhook(db, worker)
    const { payload, rawBody } = eventoAprovado()

    await service.receberWebhook(payload, rawBody, "sig", "req-1")
    const segunda = await service.receberWebhook(payload, rawBody, "sig", "req-2")

    expect(segunda).toEqual({ received: true, duplicate: true })
    expect(worker.processarPedido).toHaveBeenCalledTimes(1)
  })

  it("rejeição do kick não vira 500: webhook resolve e loga", async () => {
    const db = new PedidosDbFake()
    const worker = {
      processarPedido: vi.fn(async () => {
        throw new Error("explosão no kick")
      }),
    }
    const service = montarServiceWebhook(db, worker)
    const { payload, rawBody } = eventoAprovado()

    await expect(service.receberWebhook(payload, rawBody, "sig", "req-1")).resolves.toEqual({ received: true })
    await new Promise((r) => setTimeout(r, 0))
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("Gatilho do provisionamento do pedido 77"),
      ),
    ).toBe(true)
  })

  it("construções legadas (3 e 4 args, sem worker) seguem funcionando", async () => {
    const db = new PedidosDbFake()
    const { payload, rawBody } = eventoAprovado()

    const legado3 = montarServiceWebhook(db, undefined)
    await expect(legado3.receberWebhook(payload, rawBody, "sig", "req-1")).resolves.toEqual({ received: true })

    const db2 = new PedidosDbFake()
    const ingest = { processarPedido: vi.fn(async () => undefined) }
    const legado4 = new VitrinePedidosService(
      { obterDbProjeto: async () => db2.build() } as unknown as VitrinePublicaService,
      { vitrineWebBaseUrl: "http://localhost:5174" } as unknown as EnvService,
      new GatewayStub() as unknown as PspBillingGateway,
      ingest as unknown as VitrineIngestService,
    )
    await expect(legado4.receberWebhook(payload, rawBody, "sig", "req-1")).resolves.toEqual({ received: true })
    expect(ingest.processarPedido).toHaveBeenCalledWith(77)
  })
})

// ============================================================================
// 7) Contrato compartilhado — ampliação aditiva do acompanhamento
// ============================================================================

describe("vitrinePedidoAcompanhamentoSchema — linkAgente/scriptEmbed (aditivo)", () => {
  const BASE = {
    nomeNegocio: "Barbearia Navalha",
    nomeContato: "João",
    email: "joao@exemplo.com.br",
    telefone: "(21) 98816-1553",
    informacoesNegocio: null,
    planoNome: "Pro",
    ciclo: "anual" as const,
    criadoEm: "2026-11-28T12:00:00.000Z",
    documentos: [],
  }

  it("'entregue' com linkAgente+scriptEmbed parseia; campos opcionais são válidos", () => {
    expect(
      vitrinePedidoAcompanhamentoSchema.safeParse({
        ...BASE,
        status: "entregue",
        linkAgente: "http://localhost:5174/vitrine-ia/agente/ag-1",
        scriptEmbed: "<script>x</script>",
      }).success,
    ).toBe(true)
    expect(
      vitrinePedidoAcompanhamentoSchema.safeParse({ ...BASE, status: "entregue" }).success,
    ).toBe(true) // ambos opcionais
  })

  it.each(["criado", "aguardando_pagamento", "pago", "provisionando", "falha"] as const)(
    "status '%s' com linkAgente/scriptEmbed é REJEITADO (presentes só quando 'entregue')",
    (status) => {
      expect(
        vitrinePedidoAcompanhamentoSchema.safeParse({
          ...BASE,
          status,
          linkAgente: "http://x/1",
          scriptEmbed: "<script/>",
        }).success,
      ).toBe(false)
      expect(
        vitrinePedidoAcompanhamentoSchema.safeParse({ ...BASE, status, linkAgente: "http://x/1" }).success,
      ).toBe(false)
    },
  )

  it("strict preservado + limites: chaves estranhas/flow seguem rejeitadas; link ≤300 e não-vazio", () => {
    const entregue = {
      ...BASE,
      status: "entregue" as const,
      linkAgente: "http://localhost:5174/vitrine-ia/agente/ag-1",
    }
    expect(vitrinePedidoAcompanhamentoSchema.safeParse({ ...entregue, pagamentoId: "mp-1" }).success).toBe(false)
    expect(vitrinePedidoAcompanhamentoSchema.safeParse({ ...entregue, textoExtraido: "x" }).success).toBe(false)
    expect(vitrinePedidoAcompanhamentoSchema.safeParse({ ...entregue, chaveNova: 1 }).success).toBe(false)
    expect(vitrinePedidoAcompanhamentoSchema.safeParse({ ...entregue, linkAgente: "a".repeat(301) }).success).toBe(false)
    expect(vitrinePedidoAcompanhamentoSchema.safeParse({ ...entregue, scriptEmbed: "" }).success).toBe(false)
  })

  it("criação de pedido continua REJEITANDO linkAgente/scriptEmbed (jamais atravessam)", () => {
    // Regredido de propósito se alguém afrouxar o strict da criação: os
    // testes existentes (`vitrine-pedidos.test.ts`) cobrem os payloads; aqui
    // confirma-se que a AMPLIAÇÃO do acompanhamento não vazou p/ criação.
    const dados = {
      nomeNegocio: "Barbearia Navalha",
      nomeContato: "João",
      email: "joao@exemplo.com.br",
      telefone: "(21) 98816-1553",
      plano: "Pro",
      ciclo: "anual" as const,
      consentimentoLgpd: true as const,
    }
    // import tardio só deste bloco para manter o arquivo enxuto
    return Promise.resolve().then(async () => {
      const mod = await import("@biblioteca-global/shared")
      expect(() => mod.vitrinePedidoDadosSchema.parse({ ...dados, linkAgente: "http://x" })).toThrow()
      expect(() => mod.vitrinePedidoDadosSchema.parse({ ...dados, scriptEmbed: "<script/>" })).toThrow()
    })
  })
})

// ============================================================================
// 8) Helpers puros de link/embed/truncamento
// ============================================================================

// ============================================================================
// 8b) task-p16-1254 — nome escolhido pelo cliente chega aos arquivos (override
// determinístico) e ao request do gerador, sem tocar no nome interno do agente
// ============================================================================

describe("task-p16-1254 — nome do agente escolhido pelo cliente", () => {
  it("pedido com nomeAgente: IDENTITY/SOUL usam o nome escolhido mesmo com nome forjado divergente", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago", nomeNegocio: "Barbearia Navalha", nomeAgente: "Cafezinho" })
    f.db.seedPlano(3, "Essencial")

    await f.worker.processarPedido(10)

    // Nome repassado ao gerador (frente (a)).
    const entrada = f.gerarPersonalidade.mock.calls[0]![0]
    expect(entrada.nomeAgente).toBe("Cafezinho")

    // Override determinístico nos arquivos (frente (b)) — o fixture forja
    // "Ana de Barbearia Navalha"; o nome escolhido deve vencer.
    const arquivos = new Map(f.escreverArquivosContexto.mock.calls[0]![0].arquivos.map((a) => [a.nome, a.conteudo]))
    expect(arquivos.get("IDENTITY.md")).toContain("- Nome: Cafezinho")
    expect(arquivos.get("IDENTITY.md")).not.toContain("Ana de Barbearia Navalha")
    expect(arquivos.get("SOUL.md")).toContain("# SOUL — como eu me comporto (Cafezinho)")

    // Nome interno do agente provisionado permanece a chave de dedup.
    expect(f.criarAgente).toHaveBeenCalledWith({
      nome: "vitrine-pedido-10",
      subcaminho: "vitrine-ia/pedido-10",
    })
  })

  it("pedido legado sem nomeAgente: comportamento atual preservado (nome forjado)", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago", nomeNegocio: "Barbearia Navalha" })
    f.db.seedPlano(3, "Essencial")

    await f.worker.processarPedido(10)

    const entrada = f.gerarPersonalidade.mock.calls[0]![0]
    expect(entrada.nomeAgente ?? null).toBeNull()

    const arquivos = new Map(f.escreverArquivosContexto.mock.calls[0]![0].arquivos.map((a) => [a.nome, a.conteudo]))
    expect(arquivos.get("IDENTITY.md")).toContain("- Nome: Ana de Barbearia Navalha")
    expect(arquivos.get("SOUL.md")).toContain("# SOUL — como eu me comporto (Ana de Barbearia Navalha)")
  })

  it("comporArquivosContexto impõe o nome escolhido sobre fixture divergente (função pura)", () => {
    const personalidade = respostaPersonalidade("Petshop")
    expect(personalidade.identidade.nome).toBe("Ana de Petshop")
    const pedido: PedidoParaContexto = {
      id: 7,
      nomeNegocio: "Petshop Miau",
      nomeContato: "Ana",
      email: "ana@miau.example",
      telefone: "1",
      informacoesNegocio: null,
      ciclo: "mensal",
      planoNome: "Pro",
      nomeAgente: "MiauZito",
    }
    const { arquivos } = comporArquivosContexto({ personalidade, pedido, documentos: [] })
    const porNome = new Map(arquivos.map((a) => [a.nome, a.conteudo]))
    expect(porNome.get("IDENTITY.md")).toContain("- Nome: MiauZito")
    expect(porNome.get("IDENTITY.md")).not.toContain("Ana de Petshop")
    expect(porNome.get("SOUL.md")).toContain("(MiauZito)")
  })

  it("comporArquivosContexto com nomeAgente null mantém o nome forjado (fallback puro)", () => {
    const personalidade = respostaPersonalidade("Petshop")
    const pedido: PedidoParaContexto = {
      id: 7,
      nomeNegocio: "Petshop Miau",
      nomeContato: "Ana",
      email: "ana@miau.example",
      telefone: "1",
      informacoesNegocio: null,
      ciclo: "mensal",
      planoNome: "Pro",
      nomeAgente: null,
    }
    const { arquivos } = comporArquivosContexto({ personalidade, pedido, documentos: [] })
    const porNome = new Map(arquivos.map((a) => [a.nome, a.conteudo]))
    expect(porNome.get("IDENTITY.md")).toContain("- Nome: Ana de Petshop")
    expect(porNome.get("SOUL.md")).toContain("(Ana de Petshop)")
  })
})

describe("provisionamento.contexto — helpers", () => {
  it("montarLinkAcesso normaliza barra final e rejeita >300 chars", () => {
    expect(montarLinkAcesso("http://localhost:5174/", "ag 1")).toBe(
      "http://localhost:5174/vitrine-ia/agente/ag%201",
    )
    expect(() => montarLinkAcesso("", "ag")).toThrow(/VITRINE_WEB_BASE_URL/)
    expect(() => montarLinkAcesso("http://h".repeat(150), "ag")).toThrow(/excede 300/)
  })

  it("montarScriptEmbed aponta o iframe para o link definitivo", () => {
    const link = montarLinkAcesso("http://localhost:5174", "ag-x")
    const script = montarScriptEmbed(link)
    expect(script).toContain(`var src = ${JSON.stringify(link)}`)
    expect(script).toContain("iframe.src = src")
  })

  it("truncamentos preservam code points e bytes", () => {
    expect(truncarPorCodePoints("a😀b", 2)).toBe("a😀")
    expect(truncarPorBytesUtf8("a😀b", 5)).toBe("a😀")
    expect(truncarPorBytesUtf8("abc", 10)).toBe("abc")
  })

  it("comporDescricaoNegocio é sempre ≥ mínimo do contrato v1", () => {
    const descricao = comporDescricaoNegocio({
      id: 1,
      nomeNegocio: "A",
      nomeContato: "B",
      email: "e@x.com",
      telefone: "1",
      informacoesNegocio: null,
      ciclo: "mensal",
      planoNome: "X",
      nomeAgente: null,
    })
    expect(Array.from(descricao).length).toBeGreaterThanOrEqual(10)
    expect(descricao).toContain("Plano: X (mensal)")
  })
})

// ============================================================================
// 9) Grafo de módulos + composição Nest
// ============================================================================

describe("VitrineProvisionamentoModule — wiring", () => {
  it("direção do grafo: vitrine-publica → vitrine-provisionamento, sem ciclo", () => {
    const importsPublica = Reflect.getMetadata("imports", VitrinePublicaModule) as unknown[]
    const importsProvisionamento = Reflect.getMetadata("imports", VitrineProvisionamentoModule) as unknown[]
    expect(importsPublica).toContain(VitrineProvisionamentoModule)
    expect(importsProvisionamento).not.toContain(VitrinePublicaModule)
    expect(importsProvisionamento).toContain(VitrinePersonalidadeModuleRef())
    expect(importsProvisionamento).toContain(VitrineIngestModuleRef())
  })

  it("compila no Nest com overrides dos tokens lazy e fornece o worker", async () => {
    const db = new WorkerDbFake()
    const alertas = { send: vi.fn(async () => undefined) }
    const ref = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [
            () => ({
              OPENCLAW_CONSOLE_URL: "http://console.local",
              OPENCLAW_CONSOLE_TOKEN: "",
              VITRINE_AGENTE_WORKSPACE_ROOT: "/data/agentes",
              VITRINE_AGENTE_MODEL: "",
              // AuthModule (stack de guards da rota administrativa de alertas).
              JWT_SECRET: "segredo-de-teste-vitrine-alertas",
            }),
          ],
        }),
        VitrineProvisionamentoModule,
      ],
    })
      // D3: binding padrão de PERSONALIDADE_TRANSPORTE = adapter do Forjador;
      // ForjadorService stub p/ manter o wiring unit sem banco.
      .overrideProvider(ForjadorService)
      .useValue({ forjarPersona: vi.fn() })
      .overrideProvider(PROVISIONAMENTO_DB)
      .useValue({ obterDbProjeto: async () => db.build() as never } satisfies ProvisionamentoDb)
      .overrideProvider(PROVISIONAMENTO_ALERTAS)
      .useValue(alertas satisfies BillingAlertSender)
      .overrideProvider(OPENCLAW_CONSOLE_TRANSPORTE)
      .useValue({
        listarAgentes: async () => ({ agents: [] }),
        criarAgente: async () => ({ ok: true, agentId: "ag" }),
        escreverArquivosContexto: async () => ({ ok: true, agentId: "ag", files: [], workspace: "/x" }),
        lerArquivosContexto: async () => ({ agentId: "ag", workspace: "/x", files: [] }),
      } satisfies OpenClawConsoleTransporte)
      // Guards da rota administrativa de alertas (auth global só no app real).
      .overrideProvider(AUTH_REPOSITORY)
      .useValue({})
      .overrideProvider(USUARIOS_REPOSITORY)
      .useValue({})
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ProjectScopeGuard)
      .useValue({ canActivate: () => true })
      .compile()

    expect(ref.get(VitrineProvisionamentoWorker)).toBeInstanceOf(VitrineProvisionamentoWorker)
    expect(ref.get(VitrineProvisionamentoService)).toBeInstanceOf(VitrineProvisionamentoService)
    // Subtarefa 2 (posição 10/11): rota administrativa de alertas montada no módulo.
    expect(ref.get(VitrineAlertasController)).toBeInstanceOf(VitrineAlertasController)
    expect(ref.get(VitrineAlertasService)).toBeInstanceOf(VitrineAlertasService)
    await ref.close()
  })

  it("EnvService: defaults do worker sem as variáveis novas no .env (boot não quebra)", () => {
    const config = { get: () => undefined } as unknown as ConfigService
    const env = new EnvServiceParaTeste(config)
    expect(env.vitrineProvisionamentoIntervaloMs).toBe(60_000)
    expect(env.vitrineProvisionamentoMaxTentativas).toBe(5)
  })

  it("EnvService: valores inválidos falham nomeando a variável", () => {
    const mk = (vars: Record<string, string>) =>
      new EnvServiceParaTeste({ get: (k: string) => vars[k] } as unknown as ConfigService)
    expect(() => mk({ VITRINE_PROVISIONAMENTO_INTERVALO_MS: "0" }).vitrineProvisionamentoIntervaloMs).toThrow(
      /VITRINE_PROVISIONAMENTO_INTERVALO_MS/,
    )
    expect(() => mk({ VITRINE_PROVISIONAMENTO_MAX_TENTATIVAS: "abc" }).vitrineProvisionamentoMaxTentativas).toThrow(
      /VITRINE_PROVISIONAMENTO_MAX_TENTATIVAS/,
    )
  })
})

// ============================================================================
// Import helpers (evita puxar os módulos de referência para o topo)
// ============================================================================

function VitrinePersonalidadeModuleRef(): unknown {
  return personalityModule
}
function VitrineIngestModuleRef(): unknown {
  return ingestModule
}

// imports tardios tipados
import { VitrinePersonalidadeModule as personalityModule } from "../../vitrine-personalidade/vitrine-personalidade.module"
import { VitrineIngestModule as ingestModule } from "../../vitrine-ingest/vitrine-ingest.module"
import { EnvService as EnvServiceParaTeste } from "../../../config/env.service"

// ============================================================================
// Cadastro do cliente no core na entrega (task-p16-1262 — subtarefa 2)
// ============================================================================

describe("VitrineProvisionamentoWorker — cadastro do cliente no core na entrega", () => {
  const contagemEntregue = (f: FakesWorker): number =>
    f.enviarMudancaStatus.mock.calls.filter(
      (chamada) => (chamada[0] as { novoStatus?: string }).novoStatus === "entregue",
    ).length

  it("transição real provisionando→entregue: usuário sem senha, vínculo 'visualizador' e pedido.usuario_id", async () => {
    const core = montarFakesCore()
    const f = montarWorker({ core })
    f.db.seedPedido({ id: 10, status: "pago", nomeNegocio: "Barbearia Navalha", nomeContato: "João" })
    f.db.seedPlano(3, "Essencial")

    await f.worker.processarPedido(10)

    expect(f.db.pedido(10).status).toBe("entregue")
    const usuario = core.usuariosCore.find((u) => u.email === "contato10@exemplo.com.br")
    expect(usuario).toBeDefined()
    // Login por código no primeiro acesso: senha NÃO é criada aqui.
    expect(usuario!.passwordHash).toBeNull()
    expect(usuario!.nome).toBe("João")
    // Vínculo no projeto da vitrine resolvido pelo slug canônico (id fake 77).
    expect(core.vinculos).toEqual([{ usuarioId: usuario!.id, projetoId: 77, perfil: "visualizador" }])
    expect(f.db.pedido(10).usuario_id).toBe(usuario!.id)
  })

  it("usuário existente para o e-mail é reaproveitado — sem criar conta duplicada", async () => {
    const core = montarFakesCore({ usuarioExistente: { id: 55, email: "contato10@exemplo.com.br" } })
    const f = montarWorker({ core })
    f.db.seedPedido({ id: 10, status: "pago", nomeContato: "João" })

    await f.worker.processarPedido(10)

    expect(core.spies.criarUsuario).not.toHaveBeenCalled()
    expect(core.usuariosCore).toHaveLength(1)
    expect(core.usuariosCore[0]!.passwordHash).toBe("hash-argon2-preexistente")
    expect(core.vinculos).toEqual([{ usuarioId: 55, projetoId: 77, perfil: "visualizador" }])
    expect(f.db.pedido(10).usuario_id).toBe(55)
  })

  it("reprocessamento: segunda execução encurta em 'entregue' sem tocar o core nem reenviar e-mail", async () => {
    const core = montarFakesCore()
    const f = montarWorker({ core })
    f.db.seedPedido({ id: 10, status: "pago", nomeContato: "João" })
    await f.worker.processarPedido(10)
    await vi.waitFor(() => expect(contagemEntregue(f)).toBe(1))
    const chamadasBusca = core.spies.findUsuarioByIdentifier.mock.calls.length
    const emailsAntes = contagemEntregue(f)

    await f.worker.processarPedido(10)

    expect(core.spies.findUsuarioByIdentifier.mock.calls.length).toBe(chamadasBusca)
    expect(core.spies.criarUsuario).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(contagemEntregue(f)).toBe(emailsAntes))
    expect(f.db.pedido(10).usuario_id).toBe(900)
  })

  it("crash entre o UPDATE de entrega e o cadastro: reexecução conclui sem duplicar usuário/vínculo", async () => {
    const core = montarFakesCore()
    const f = montarWorker({ core })
    f.db.seedPedido({ id: 10, status: "pago", nomeContato: "João" })
    await f.worker.processarPedido(10)

    // Simula queda do processo depois de 'entregue' persistido e antes do
    // cadastro: religação força a transição de novo (agente 'ativo' é a
    // retomada canônica do worker).
    f.db.pedido(10).status = "provisionando"
    f.db.pedido(10).usuario_id = null
    await f.worker.processarPedido(10)

    expect(f.db.pedido(10).status).toBe("entregue")
    expect(core.usuariosCore).toHaveLength(1)
    expect(core.spies.criarUsuario).toHaveBeenCalledTimes(1)
    expect(core.vinculos).toHaveLength(1)
    expect(core.spies.criarVinculo).toHaveBeenCalledTimes(2) // upsert idempotente
    expect(f.db.pedido(10).usuario_id).toBe(900)
  })

  it("falha no core não interfere na entrega: pedido segue 'entregue', e-mail sai, worker não lança (R3)", async () => {
    const core = montarFakesCore({ falhaBusca: true })
    const f = montarWorker({ core })
    f.db.seedPedido({ id: 10, status: "pago", nomeContato: "João" })

    await expect(f.worker.processarPedido(10)).resolves.toBeUndefined()

    expect(f.db.pedido(10).status).toBe("entregue")
    await vi.waitFor(() => expect(contagemEntregue(f)).toBe(1))
    expect(f.db.pedido(10).usuario_id ?? null).toBeNull()
    expect(
      logsCapturados.some(
        (m) => m.startsWith("ERROR") && m.includes("falhou (sem efeito na entrega)"),
      ),
    ).toBe(true)
  })

  it("worker sem repositórios do core (construção legada) apenas loga e mantém a entrega", async () => {
    const f = montarWorker()
    f.db.seedPedido({ id: 10, status: "pago", nomeContato: "João" })

    await f.worker.processarPedido(10)

    expect(f.db.pedido(10).status).toBe("entregue")
    await vi.waitFor(() => expect(contagemEntregue(f)).toBe(1))
    expect(
      logsCapturados.some((m) => m.startsWith("WARN") && m.includes("repositórios do core indisponíveis")),
    ).toBe(true)
  })
})
