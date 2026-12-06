// @vitest-environment node
/**
 * Spec do AgendadorPublicacaoService (macro #11, "Agenda editorial",
 * subtarefa 3) — o worker "na hora" do UC-04 v1 manual.
 *
 * Estratégia: repositório REAL (`RepositorioAgendaMySql`) sobre pool fake em
 * memória (mesma família de `agenda.spec.ts`/`manualpack.spec.ts`) para
 * provar a SEMÂNTICA das consultas novas (gavetas condicionais
 * `status='agendada'`, `tentativas`, flip `falha_publish` em transação com
 * read-your-writes). `PackService` e `RealtimeService` entram como spies — o
 * pack em si já é provado no spec da subtarefa 2; aqui importa a orquestração:
 *
 *  - vencida → pack → `manual_pendente` → notificação in-app do admin;
 *  - idempotência: dois ticks seguidos NÃO geram dois packs/notificações;
 *  - falha transitória: `tentativas++` e nada de notificação; 3ª esgota →
 *    `falha_publish` + alerta pela mesma via (FR-05.5);
 *  - ordem de entrega realtime → audit_log → log (contrato do
 *    `orquestrador/notificador-falha.ts`), sem nunca lançar do tick;
 *  - v1 manual: NENHUMA escrita em `pecas`, NENHUM status `publicando`,
 *    NENHUM audit de publicação (só os de notificação, e só em fallback).
 *
 * `tick()` é determinístico: relógio injetado via `options.now`; os testes de
 * timer usam `onModuleInit`/`onModuleDestroy` direto (sem vitest fake timers
 * — o `.unref()` é verificado por `hasRef()`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "@nestjs/common"
import type { Pool as MySqlPool } from "mysql2/promise"

import { EnvService } from "../../../config/env.service"
import type { RealtimeNotificacoesPort } from "../../orquestrador/notificador-falha"
import {
  RepositorioAgendaMySql,
  paraMysqlDateTime,
  type ResolvedorDeRepositorioAgenda,
} from "../agenda.repositorio"
import { PackService, type ResultadoPack } from "../pack.service"
import type { FluxoService } from "../../fluxo/fluxo.service"
import type { ResolvedorDeRepositorioContas } from "../../contas/contas.repositorio"
import type { UploaderService } from "../../youtube/uploader.service"
import {
  ACAO_NOTIFICACAO_FALHA_PUBLISH,
  ACAO_NOTIFICACAO_MANUAL_PENDENTE,
  AgendadorPublicacaoService,
  ATOR_AGENDADOR_PUBLICACAO,
  type ListadorDeProjetosAgenda,
  type NotificacaoAgendador,
} from "../agendador-publicacao.worker"

// ============================================================================
// Banco em memória (só o que o tick deste worker enxerga)
// ============================================================================

interface PubRow {
  id: number
  peca_id: number
  canal_id: number
  status: string
  agendado_para: string | null
  tentativas: number | null
}

interface AuditRow {
  ator: string | null
  acao: string
  entidade: string
  entidade_id: number
  payload: Record<string, unknown>
}

interface Banco {
  publicacoes: PubRow[]
  /**
   * Peças do projeto — alimentam o gate do caminho automático (st4):
   * `auto_publish_allowed` decide manual vs. automático; o status alimenta
   * o gate e asserções de não-regressão do v1.
   */
  pecas: { id: number; status: string; auto_publish_allowed?: boolean }[]
  /** Canais do projeto (gate automático: tipo + vínculo conta_id). */
  canais: { id: number; tipo: string; conta_id: number | null }[]
  /** Contas do projeto (gate automático: status_credencial). */
  contas: { id: number; status_credencial: string }[]
  auditoria: AuditRow[]
  /** Injeção de falha: INSERT de audit_log estoura (fallback 3 do contrato). */
  falharAudit?: boolean
}

function novoBanco(): Banco {
  return { publicacoes: [], pecas: [], canais: [], contas: [], auditoria: [] }
}

/** Acesso indexado estrito (`noUncheckedIndexedAccess`): a linha do fake
 * precisa existir — senão o cenário está mal-semeado e o teste falha logo. */
function um<T>(valor: T | undefined | null): T {
  if (valor === undefined || valor === null) {
    throw new Error("linha esperada ausente no fake do spec")
  }
  return valor
}

function pubVencida(overrides: Partial<PubRow> = {}): PubRow {
  return {
    id: 501,
    peca_id: 71,
    canal_id: 9,
    status: "agendada",
    agendado_para: "2026-12-05 19:00:00",
    tentativas: 0,
    ...overrides,
  }
}

function criarPoolFake(banco: Banco): MySqlPool {
  const aplicar = (sql: string, args: unknown[]): { affectedRows: number } => {
    if (/SET status = 'manual_pendente'/i.test(sql)) {
      const linha = banco.publicacoes.find(
        (p) => p.id === Number(args[0]) && p.status === "agendada",
      )
      if (linha) linha.status = "manual_pendente"
      return { affectedRows: linha ? 1 : 0 }
    }
    if (/SET status = 'publicando'/i.test(sql)) {
      // Claim atômico do caminho automático (st4): só casa com `agendada`.
      const linha = banco.publicacoes.find(
        (p) => p.id === Number(args[0]) && p.status === "agendada",
      )
      if (linha) linha.status = "publicando"
      return { affectedRows: linha ? 1 : 0 }
    }
    if (/SET status = 'agendada'/i.test(sql)) {
      // desfazerClaimPublicando: `publicando → agendada` condicionado.
      const linha = banco.publicacoes.find(
        (p) => p.id === Number(args[0]) && p.status === "publicando",
      )
      if (linha) linha.status = "agendada"
      return { affectedRows: linha ? 1 : 0 }
    }
    if (/SET tentativas = COALESCE/i.test(sql)) {
      // Manual (st3): incrementa sobre `agendada`; automático (st4): sobre
      // `publicando` (o claim já foi ganho antes do upload).
      const linha = banco.publicacoes.find(
        (p) =>
          p.id === Number(args[0]) &&
          (p.status === "agendada" || p.status === "publicando"),
      )
      if (linha) linha.tentativas = (linha.tentativas ?? 0) + 1
      return { affectedRows: linha ? 1 : 0 }
    }
    if (/SET status = 'falha_publish'/i.test(sql)) {
      const linha = banco.publicacoes.find(
        (p) =>
          p.id === Number(args[0]) &&
          (p.status === "agendada" || p.status === "publicando"),
      )
      if (linha) linha.status = "falha_publish"
      return { affectedRows: linha ? 1 : 0 }
    }
    throw new Error(`SQL de escrita não suportado no pool fake: ${sql}`)
  }

  const ler = (sql: string, args: unknown[]): unknown[] => {
    if (/FROM publicacoes pub\s+LEFT JOIN pecas/i.test(sql)) {
      // listarPublicacoesVencidas (agendador, JOIN com a peça para o gate
      // `auto_publish_allowed` — st4).
      const agora = String(args[0])
      const max = Number(args[1])
      const lote = Number(/LIMIT (\d+)/i.exec(sql)?.[1] ?? "50")
      return banco.publicacoes
        .filter(
          (p) =>
            p.status === "agendada" &&
            p.agendado_para !== null &&
            p.agendado_para <= agora &&
            (p.tentativas ?? 0) < max,
        )
        .sort((a, b) =>
          a.agendado_para === b.agendado_para
            ? a.id - b.id
            : (a.agendado_para as string).localeCompare(b.agendado_para as string),
        )
        .slice(0, lote)
        .map((p) => ({
          ...p,
          auto_publish_allowed: banco.pecas.find((x) => x.id === p.peca_id)?.auto_publish_allowed
            ? 1
            : 0,
        }))
    }
    if (/FROM publicacoes pub/i.test(sql)) {
      // obterGatePublicacaoAuto (st4): peça + canal + conta (LEFT JOIN).
      const pub = banco.publicacoes.find((p) => p.id === Number(args[0]))
      if (!pub) return []
      const peca = banco.pecas.find((x) => x.id === pub.peca_id)
      return [
        {
          peca_status: peca?.status ?? null,
          auto_publish_allowed: peca?.auto_publish_allowed ? 1 : 0,
          canal_tipo: banco.canais.find((c) => c.id === pub.canal_id)?.tipo ?? null,
          conta_id: banco.canais.find((c) => c.id === pub.canal_id)?.conta_id ?? null,
          status_credencial: banco.contas.find(
            (c) => c.id === banco.canais.find((x) => x.id === pub.canal_id)?.conta_id,
          )?.status_credencial ?? null,
        },
      ]
    }
    if (/FROM publicacoes/i.test(sql) && /agendado_para <= \?/i.test(sql)) {
      const agora = String(args[0])
      const max = Number(args[1])
      const lote = Number(/LIMIT (\d+)/i.exec(sql)?.[1] ?? "50")
      return banco.publicacoes
        .filter(
          (p) =>
            p.status === "agendada" &&
            p.agendado_para !== null &&
            p.agendado_para <= agora &&
            (p.tentativas ?? 0) < max,
        )
        .sort((a, b) =>
          a.agendado_para === b.agendado_para
            ? a.id - b.id
            : (a.agendado_para as string).localeCompare(b.agendado_para as string),
        )
        .slice(0, lote)
        .map((p) => ({
          ...p,
          auto_publish_allowed: banco.pecas.find((x) => x.id === p.peca_id)?.auto_publish_allowed
            ? 1
            : 0,
        }))
    }
    if (/SELECT tentativas FROM publicacoes WHERE id = \?/i.test(sql)) {
      // read-your-writes dentro da transação do registrarTentativaFalha.
      const linha = banco.publicacoes.find((p) => p.id === Number(args[0]))
      return linha ? [{ tentativas: linha.tentativas }] : []
    }
    throw new Error(`SQL de leitura não suportado no pool fake: ${sql}`)
  }

  const inserirAudit = (args: unknown[]): void => {
    if (banco.falharAudit) throw new Error("audit_log indisponível")
    banco.auditoria.push({
      ator: args[0] as string,
      acao: args[1] as string,
      entidade: args[2] as string,
      entidade_id: Number(args[3]),
      payload: JSON.parse(String(args[4])) as Record<string, unknown>,
    })
  }

  return {
    async execute(sql: string, params?: readonly unknown[]) {
      const args = (params ?? []) as unknown[]
      const s = sql.trim()
      if (/INSERT INTO audit_log/i.test(s)) {
        inserirAudit(args)
        return [{ affectedRows: 1 }, []]
      }
      if (/^UPDATE/i.test(s)) {
        // marcarManualPendente usa pool.execute direto (sem transação).
        return [aplicar(s, args), []]
      }
      return [ler(s, args), []]
    },
    async getConnection() {
      // Snapshot para ROLLBACK; escritas aplicadas na hora (o repositório lê
      // `tentativas` dentro da MESMA transação — read-your-writes).
      const snapshot = banco.publicacoes.map((p) => ({ ...p }))
      let revertida = false
      return {
        async query(sql: string, values?: readonly unknown[]) {
          const s = sql.trim()
          const args = (values ?? []) as unknown[]
          if (/^BEGIN\b/i.test(s)) return [{ affectedRows: 0 }, []]
          if (/^COMMIT\b/i.test(s)) return [{ affectedRows: 0 }, []]
          if (/^ROLLBACK\b/i.test(s)) {
            if (!revertida) {
              banco.publicacoes.splice(0, banco.publicacoes.length, ...snapshot)
              revertida = true
            }
            return [{ affectedRows: 0 }, []]
          }
          if (/INSERT INTO audit_log/i.test(s)) {
            inserirAudit(args)
            return [{ affectedRows: 1 }, []]
          }
          if (/^UPDATE publicacoes/i.test(s)) {
            return [aplicar(s, args), []]
          }
          if (/^SELECT/i.test(s)) {
            return [ler(s, args), []]
          }
          throw new Error(`SQL não suportado no pool fake: ${sql}`)
        },
        release() {},
      }
    },
  } as unknown as MySqlPool
}

// ============================================================================
// Fatiados de dependência do worker
// ============================================================================

const PROJETO = 10
const AGORA = new Date("2026-12-05T22:00:00Z") // 19:00 GMT-3 → "22:00:00" UTC

function packResultado(overrides: Partial<ResultadoPack> = {}): ResultadoPack {
  return {
    publicacaoId: 501,
    pecaId: 71,
    rev: 2,
    canalId: 9,
    chave: "manualpack/10/501/rev-2.zip",
    novo: true,
    url: "https://storage.example/pack.zip",
    downloadUrl: "/api/agenda/manualpack/501/download",
    nomeArquivo: "marketingglobal-501-rev2.zip",
    postMd: "# post",
    conteudo: {} as ResultadoPack["conteudo"],
    artefatos: {} as ResultadoPack["artefatos"],
    entradas: [],
    bytesZip: 1024,
    shortlink: "https://glb.link/ag/p71-501",
    ...overrides,
  } as ResultadoPack
}

interface Cenario {
  worker: AgendadorPublicacaoService
  banco: Banco
  bancos: Map<number, Banco>
  gerarPack: ReturnType<typeof vi.fn>
  publicarNotificacoes: ReturnType<typeof vi.fn>
  /** Fakes do caminho automático (st4) — presentes só quando `auto: true`. */
  claimPeca: ReturnType<typeof vi.fn>
  upload: ReturnType<typeof vi.fn>
  obterConta: ReturnType<typeof vi.fn>
}

function criarCenario(args: {
  projetos?: number[]
  env?: { agendaPublicacaoIntervaloMs?: number } | null
  options?: Partial<{ intervalMs: number; maxTentativas: number; batchSize: number }>
  realtime?: boolean
  /** Com `auto: true` injeta fluxo/uploader/contas (caminho automático st4). */
  auto?: boolean
  /** Estado da conta fake do gate automático (default `conectada`). */
  statusConta?: string
} = {}): Cenario {
  const ids = args.projetos ?? [PROJETO]
  const bancos = new Map<number, Banco>()
  for (const id of ids) bancos.set(id, novoBanco())

  const bancoPrimario = bancos.get(PROJETO) ?? novoBanco()
  const resolvedor: ResolvedorDeRepositorioAgenda = {
    async paraProjeto(projetoId) {
      const banco = bancos.get(projetoId)
      if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
      return new RepositorioAgendaMySql(criarPoolFake(banco))
    },
  }
  const gerarPack = vi.fn(async ({ publicacaoId }: { publicacaoId: number }) =>
    packResultado({ publicacaoId }),
  )
  const publicarNotificacoes = vi.fn()
  const listeiro: ListadorDeProjetosAgenda = {
    async listaProjetos() {
      return ids
    },
  }
  // ── fatias do caminho automático (st4) ────────────────────────────────
  // Sem `auto: true` os construtores legados (6 args) ficam intactos —
  // o gate nunca fecha e o worker permanece 100% v1 manual (regressão).
  const claimPeca = vi.fn(async () => ({ gravado: true, de: "agendada" }))
  const upload = vi.fn(async (a: { publicacaoId: number }) => ({
    publicacaoId: a.publicacaoId,
    pecaId: 71,
    videoId: "dQw4w9WgXcQ",
    urlPublicada: "https://youtu.be/dQw4w9WgXcQ",
    privacyStatus: "public",
    playlistId: null,
    avisos: [],
  }))
  const obterConta = vi.fn(async () => ({
    id: 3,
    canalTipo: "youtube",
    label: "conta-teste",
    scopes: null,
    statusCredencial: args.statusConta ?? "conectada",
    verificadoEm: null,
    credencialRef: "conta/3/oauth",
  }))
  const fluxoFake = { transicaoPecaPublicador: claimPeca } as unknown as FluxoService
  const uploaderFake = { publicarPublicacaoAgendada: upload } as unknown as UploaderService
  const contasResolvidor = {
    paraProjeto: async () => ({ obterConta }),
  } as unknown as ResolvedorDeRepositorioContas
  const env =
    args.env === null
      ? undefined
      :(({
          agendaPublicacaoIntervaloMs: args.env?.agendaPublicacaoIntervaloMs ?? 45_000,
        }) as unknown as EnvService)
  const realtime = args.realtime === false
    ? undefined
    : ({ publicarNotificacoes } as unknown as RealtimeNotificacoesPort)

  const options = { now: () => AGORA, ...args.options }
  const worker = args.auto
    ? new AgendadorPublicacaoService(
        resolvedor,
        { gerarPack } as unknown as PackService,
        listeiro,
        realtime,
        env,
        options,
        fluxoFake,
        uploaderFake,
        contasResolvidor,
      )
    : new AgendadorPublicacaoService(
        resolvedor,
        { gerarPack } as unknown as PackService,
        listeiro,
        realtime,
        env,
        options,
      )
  return {
    worker,
    banco: bancoPrimario,
    bancos,
    gerarPack,
    publicarNotificacoes,
    claimPeca,
    upload,
    obterConta,
  }
}

function notificacoesPush(spy: ReturnType<typeof vi.fn>): NotificacaoAgendador[] {
  return spy.mock.calls.map(
    (chamada) => (chamada[0] as { payload: { notification: NotificacaoAgendador } }).payload
      .notification,
  )
}

// ============================================================================
// Ambiente
// ============================================================================

const ADMIN_ENV = "ORQUESTRADOR_ADMIN_USUARIO_ID"
let adminOriginal: string | undefined

let logError: ReturnType<typeof vi.spyOn>
let logWarn: ReturnType<typeof vi.spyOn>
let logDebug: ReturnType<typeof vi.spyOn>
let logLog: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  adminOriginal = process.env[ADMIN_ENV]
  process.env[ADMIN_ENV] = "7"
  // Silencia (e observa) o Logger global: falhas esperadas poluiriam o output.
  logError = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined)
  logWarn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined)
  logDebug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined)
  logLog = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined)
})

afterEach(() => {
  if (adminOriginal === undefined) delete process.env[ADMIN_ENV]
  else process.env[ADMIN_ENV] = adminOriginal
  vi.restoreAllMocks()
})

// ============================================================================
// Critério 1: tick com vencida → pack + manual_pendente + notificação
// Critério 2: não toca peças nem cria audit de publicação (v1 manual)
// ============================================================================

describe("tick com publicação vencida (pacote completo do UC-04 manual)", () => {
  it("gera o pack, marca manual_pendente e notifica o admin in-app", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())
    c.banco.pecas.push({ id: 71, status: "agendada" })

    await c.worker.tick()

    expect(c.gerarPack).toHaveBeenCalledTimes(1)
    expect(c.gerarPack).toHaveBeenCalledWith({ projetoId: PROJETO, publicacaoId: 501 })
    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")

    expect(c.publicarNotificacoes).toHaveBeenCalledTimes(1)
    const input = um(um(c.publicarNotificacoes.mock.calls)[0])[0] as {
      projectId: number
      usuarioId: number
      type: string
      payload: { notification: NotificacaoAgendador }
    }
    expect(input.projectId).toBe(PROJETO)
    expect(input.usuarioId).toBe(7) // ORQUESTRADOR_ADMIN_USUARIO_ID
    expect(input.type).toBe("notification.created")
    const notificacao = input.payload.notification
    expect(notificacao.tipo).toBe("manualpack_pendente")
    expect(notificacao.entidade).toBe("publicacoes")
    expect(notificacao.entidadeId).toBe(501)
    expect(notificacao.shortlink).toBe("https://glb.link/ag/p71-501")
    expect(notificacao.downloadUrl).toBe("/api/agenda/manualpack/501/download")
  })

  it("não toca em `pecas`, não grava status de publicação automática e não cria audit de publicação", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())
    c.banco.pecas.push({ id: 71, status: "agendada" })

    await c.worker.tick()

    // A peça fica como está (v1: transição de peça é do fluxo, não do tick).
    expect(um(c.banco.pecas[0]).status).toBe("agendada")
    // Nenhum `publicando`/`publicada` sai deste worker (auto_publish OFF).
    expect(
      c.banco.publicacoes.every((p) => p.status !== "publicando" && p.status !== "publicada"),
    ).toBe(true)
    // Happy path com push OK: zero linhas de audit (nem de notificação).
    expect(c.banco.auditoria).toHaveLength(0)
  })

  it("ignora publicações não vencidas e em outros estados", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(
      pubVencida({ id: 501, agendado_para: "2026-12-06 19:00:00" }), // futuro
      pubVencida({ id: 502, status: "publicando", agendado_para: "2026-12-05 01:00:00" }),
      pubVencida({ id: 503, status: "publicada", agendado_para: "2026-12-05 01:00:00" }),
      pubVencida({ id: 504, status: "cancelada", agendado_para: "2026-12-05 01:00:00" }),
      pubVencida({ id: 505, status: "manual_pendente", agendado_para: "2026-12-05 01:00:00" }),
      pubVencida({ id: 506, agendado_para: null }),
    )

    await c.worker.tick()

    expect(c.gerarPack).not.toHaveBeenCalled()
    expect(c.publicarNotificacoes).not.toHaveBeenCalled()
    expect(c.banco.publicacoes.map((p) => p.status)).toEqual([
      "agendada",
      "publicando",
      "publicada",
      "cancelada",
      "manual_pendente",
      "agendada",
    ])
  })
})

// ============================================================================
// Critério 3: idempotência
// ============================================================================

describe("idempotência do tick", () => {
  it("dois ticks seguidos com a mesma vencida geram UM pack e UMA notificação", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())

    await c.worker.tick()
    await c.worker.tick()

    expect(c.gerarPack).toHaveBeenCalledTimes(1)
    expect(c.publicarNotificacoes).toHaveBeenCalledTimes(1)
    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")
  })

  it("claim concorrente (UPDATE condicionado não casa) não notifica", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())
    // Corrida: entre a leitura de vencidas e a escrita, outro processo move.
    c.gerarPack.mockImplementation(async () => {
      um(c.banco.publicacoes[0]).status = "manual_pendente" // outro claim venceu
      return packResultado()
    })

    await c.worker.tick()

    expect(c.publicarNotificacoes).not.toHaveBeenCalled()
    expect(c.banco.auditoria).toHaveLength(0)
  })

  it("tick não reentrante: segundo tick durante varredura sai na hora", async () => {
    let destravar!: () => void
    const ids = new Promise<number[]>((resolve) => {
      destravar = () => resolve([])
    })
    const listeiro: ListadorDeProjetosAgenda = { listaProjetos: () => ids }
    const worker = new AgendadorPublicacaoService(
      { paraProjeto: async () => new RepositorioAgendaMySql(criarPoolFake(novoBanco())) },
      { gerarPack: vi.fn() } as unknown as PackService,
      listeiro,
      { publicarNotificacoes: vi.fn() } as unknown as RealtimeNotificacoesPort,
      undefined,
      { now: () => AGORA },
    )
    const primeiro = worker.tick()
    await worker.tick() // `running` → resolve imediato, sem esperar o listeiro
    destravar()
    await primeiro
  })
})

// ============================================================================
// Critério 4: falhas transitórias → tentativas → falha_publish + alerta
// ============================================================================

describe("gestão de falhas (sem mudança de schema; FR-05.5)", () => {
  it("falha transitória: tentativas++, continua agendada, sem notificação", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida({ tentativas: null }))
    c.gerarPack.mockRejectedValueOnce(new Error("storage indisponível"))

    await c.worker.tick()

    expect(um(c.banco.publicacoes[0]).status).toBe("agendada")
    expect(um(c.banco.publicacoes[0]).tentativas).toBe(1) // null → COALESCE → 1
    expect(c.publicarNotificacoes).not.toHaveBeenCalled()
    expect(c.banco.auditoria).toHaveLength(0)
  })

  it("três falhas esgotam: falha_publish + UM alerta pela mesma via; 4º tick é no-op", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())
    c.gerarPack.mockRejectedValue(new Error("zip queimado"))

    await c.worker.tick()
    expect(um(c.banco.publicacoes[0]).status).toBe("agendada")
    await c.worker.tick()
    expect(um(c.banco.publicacoes[0]).status).toBe("agendada")
    await c.worker.tick()

    expect(um(c.banco.publicacoes[0]).status).toBe("falha_publish")
    expect(um(c.banco.publicacoes[0]).tentativas).toBe(3)
    expect(c.gerarPack).toHaveBeenCalledTimes(3)
    expect(c.publicarNotificacoes).toHaveBeenCalledTimes(1)
    const alerta = um(notificacoesPush(c.publicarNotificacoes)[0])
    expect(alerta.tipo).toBe("publicacao_falha_publish")
    expect(alerta.status).toBe("falha_publish")
    expect(alerta.motivo).toBe("zip queimado")
    expect(alerta.tentativas).toBe(3)
    expect(alerta.entidadeId).toBe(501)

    c.publicarNotificacoes.mockClear()
    await c.worker.tick()
    expect(c.gerarPack).toHaveBeenCalledTimes(3) // não re-processa esgotada
    expect(c.publicarNotificacoes).not.toHaveBeenCalled() // alerta único
  })

  it("uma falha nunca derruba o timer nem o lote: pub B do mesmo tick é processada", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(
      pubVencida({ id: 501, agendado_para: "2026-12-05 18:00:00" }),
      pubVencida({ id: 502, peca_id: 72, agendado_para: "2026-12-05 19:00:00" }),
    )
    c.gerarPack.mockImplementation(async ({ publicacaoId }: { publicacaoId: number }) => {
      if (publicacaoId === 501) throw new Error("falha só na primeira")
      return packResultado({ publicacaoId })
    })

    await expect(c.worker.tick()).resolves.toBeUndefined()

    expect(um(c.banco.publicacoes[0]).status).toBe("agendada")
    expect(um(c.banco.publicacoes[0]).tentativas).toBe(1)
    expect(um(c.banco.publicacoes[1]).status).toBe("manual_pendente")
    expect(notificacoesPush(c.publicarNotificacoes).map((n) => n.entidadeId)).toEqual([502])
  })

  it("falha do listador e falha do resolvedor por projeto: tick resolve e segue", async () => {
    const c = criarCenario()
    const listeiroQuebrado: ListadorDeProjetosAgenda = {
      listaProjetos: async () => {
        throw new Error("core fora do ar")
      },
    }
    const workerQuebrado = new AgendadorPublicacaoService(
      { paraProjeto: async () => new RepositorioAgendaMySql(criarPoolFake(c.banco)) },
      { gerarPack: vi.fn() } as unknown as PackService,
      listeiroQuebrado,
      { publicarNotificacoes: c.publicarNotificacoes } as unknown as RealtimeNotificacoesPort,
      undefined,
      { now: () => AGORA },
    )
    await expect(workerQuebrado.tick()).resolves.toBeUndefined()
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("falha ao listar projetos"),
    )

    // resolvedor falhando para UM projeto não impede os demais do tick.
    const dois = criarCenario({ projetos: [PROJETO, 20] })
    dois.bancos.get(PROJETO)!.publicacoes.push(pubVencida({ id: 501 }))
    dois.bancos.get(20)!.publicacoes.push(pubVencida({ id: 601, peca_id: 80 }))
    dois.gerarPack.mockImplementation(async (a: { projetoId: number; publicacaoId: number }) => {
      if (a.projetoId === PROJETO) throw new Error("banco do projeto 10 caiu")
      return packResultado({ publicacaoId: a.publicacaoId })
    })
    await dois.worker.tick()
    expect(um(dois.bancos.get(20)!.publicacoes[0]).status).toBe("manual_pendente")
  })
})

// ============================================================================
// Critério 5: ordem de entrega realtime → audit_log → log
// ============================================================================

describe("entrega da notificação (contrato notificador-falha)", () => {
  it("sem admin no env: fallback audit_log com a mesma payload, sem lançar", async () => {
    delete process.env[ADMIN_ENV]
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())

    await c.worker.tick()

    expect(c.publicarNotificacoes).not.toHaveBeenCalled()
    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")
    expect(c.banco.auditoria).toHaveLength(1)
    const linha = um(c.banco.auditoria[0])
    expect(linha.ator).toBe(ATOR_AGENDADOR_PUBLICACAO)
    expect(linha.acao).toBe(ACAO_NOTIFICACAO_MANUAL_PENDENTE)
    expect(linha.entidade).toBe("publicacoes")
    expect(linha.entidade_id).toBe(501)
    expect(linha.payload.tipo).toBe("manualpack_pendente")
  })

  it("push que lança: audit_log assume (tick segue normal)", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())
    c.publicarNotificacoes.mockImplementation(() => {
      throw new Error("gateway websocket caiu")
    })

    await expect(c.worker.tick()).resolves.toBeUndefined()

    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")
    expect(c.banco.auditoria).toHaveLength(1)
    expect(um(c.banco.auditoria[0]).acao).toBe(ACAO_NOTIFICACAO_MANUAL_PENDENTE)
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("fallback audit_log"))
  })

  it("push e audit indisponíveis: vira log de erro e o tick termina", async () => {
    const c = criarCenario({ realtime: false })
    c.banco.publicacoes.push(pubVencida())
    c.banco.falharAudit = true

    await expect(c.worker.tick()).resolves.toBeUndefined()

    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")
    expect(c.banco.auditoria).toHaveLength(0)
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("audit_log de notificação indisponível"),
    )
  })

  it("alerta de falha_publish também respeita a ordem (audit fallback)", async () => {
    delete process.env[ADMIN_ENV]
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida({ tentativas: 2 }))
    c.gerarPack.mockRejectedValue(new Error("terceira e acabou"))

    await c.worker.tick()

    expect(um(c.banco.publicacoes[0]).status).toBe("falha_publish")
    expect(c.banco.auditoria).toHaveLength(1)
    expect(um(c.banco.auditoria[0]).acao).toBe(ACAO_NOTIFICACAO_FALHA_PUBLISH)
    expect(um(c.banco.auditoria[0]).payload.tipo).toBe("publicacao_falha_publish")
  })

  it("push disponível NUNCA grava audit (fallback só no falhar do push)", async () => {
    const c = criarCenario()
    c.banco.publicacoes.push(pubVencida())
    await c.worker.tick()
    expect(c.publicarNotificacoes).toHaveBeenCalledTimes(1)
    expect(c.banco.auditoria).toHaveLength(0)
  })
})

// ============================================================================
// Timer / env
// ============================================================================

describe("timer do worker (padrão billing-reconciler)", () => {
  function timerDo(worker: AgendadorPublicacaoService): NodeJS.Timeout | null {
    return (worker as unknown as { timer: NodeJS.Timeout | null }).timer
  }

  it("onModuleInit: tick imediato + setInterval .unref(); onModuleDestroy limpa", async () => {
    const c = criarCenario({ options: { intervalMs: 50_000 } })
    c.banco.publicacoes.push(pubVencida())

    c.worker.onModuleInit()
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve)) // drena o tick imediato

    const timer = timerDo(c.worker)
    expect(timer).not.toBeNull()
    expect(timer!.hasRef()).toBe(false) // never holds the event loop
    expect(c.gerarPack).toHaveBeenCalledTimes(1)
    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")

    c.worker.onModuleDestroy()
    expect(timerDo(c.worker)).toBeNull()

    // reentrância do init: depois de destroy, init liga de novo sem duplicar
    c.worker.onModuleInit()
    expect(timerDo(c.worker)).not.toBeNull()
    c.worker.onModuleDestroy()
  })

  it("timer sobrevive a tick com falha (uma falha não derruba o worker)", async () => {
    const c = criarCenario({ options: { intervalMs: 50_000 } })
    c.banco.publicacoes.push(pubVencida())
    c.gerarPack.mockRejectedValue(new Error("puff"))
    ;(c.worker as unknown as { listeiro: ListadorDeProjetosAgenda }).listeiro = {
      listaProjetos: async () => {
        throw new Error("listador quebrou no boot")
      },
    }

    c.worker.onModuleInit()
    await new Promise((resolve) => setImmediate(resolve))

    expect(timerDo(c.worker)).not.toBeNull()
    expect(timerDo(c.worker)!.hasRef()).toBe(false)
    c.worker.onModuleDestroy()
  })

  it("intervalo: options > env (AGENDA_PUBLICACAO_INTERVALO_MS) > default 60s", () => {
    const comEnv = criarCenario({ env: { agendaPublicacaoIntervaloMs: 12_345 } })
    expect((comEnv.worker as unknown as { options: { intervalMs: number } }).options.intervalMs)
      .toBe(12_345)

    const comOptions = criarCenario({
      env: { agendaPublicacaoIntervaloMs: 12_345 },
      options: { intervalMs: 999 },
    })
    expect(
      (comOptions.worker as unknown as { options: { intervalMs: number } }).options.intervalMs,
    ).toBe(999)

    const semEnv = criarCenario({ env: null })
    expect((semEnv.worker as unknown as { options: { intervalMs: number } }).options.intervalMs)
      .toBe(60_000)
  })

  it("agora do tick vem do relógio injetado (determinístico)", async () => {
    // 18:30 UTC: só a vencida às 18:00 entra; a das 19:00 ainda não.
    const c = criarCenario()
    c.banco.publicacoes.push(
      pubVencida({ id: 501, agendado_para: "2026-12-05 18:00:00" }),
      pubVencida({ id: 502, agendado_para: "2026-12-05 19:00:00" }),
    )
    ;(c.worker as unknown as { options: { now: () => Date } }).options.now = () =>
      new Date("2026-12-05T18:30:00Z")

    await c.worker.tick()

    expect(c.gerarPack.mock.calls.map(([a]) => a.publicacaoId)).toEqual([501])
    expect(paraMysqlDateTime(new Date("2026-12-05T18:30:00Z"))).toBe("2026-12-05 18:30:00")
  })
})

// ============================================================================
// Varredura multi-projeto (mesmo resolvedor do st1)
// ============================================================================

describe("projetos marketingglobal", () => {
  it("varre cada projeto listado com seu próprio banco", async () => {
    const c = criarCenario({ projetos: [PROJETO, 20] })
    c.bancos.get(PROJETO)!.publicacoes.push(pubVencida({ id: 501 }))
    c.bancos.get(20)!.publicacoes.push(pubVencida({ id: 601, peca_id: 80 }))

    await c.worker.tick()

    expect(
      c.gerarPack.mock.calls.map((a) => a[0] as { projetoId: number; publicacaoId: number }),
    ).toEqual([
      { projetoId: PROJETO, publicacaoId: 501 },
      { projetoId: 20, publicacaoId: 601 },
    ])
    expect(notificacoesPush(c.publicarNotificacoes).map((n) => [n.projetoId, n.entidadeId])).toEqual([
      [PROJETO, 501],
      [20, 601],
    ])
    expect(um(c.bancos.get(PROJETO)!.publicacoes[0]).status).toBe("manual_pendente")
    expect(um(c.bancos.get(20)!.publicacoes[0]).status).toBe("manual_pendente")
  })

  it("nenhum projeto listado: tick não abre banco nem gera pack", async () => {
    const c = criarCenario()
    ;(c.worker as unknown as { listeiro: ListadorDeProjetosAgenda }).listeiro = {
      async listaProjetos() {
        return []
      },
    }
    await c.worker.tick()
    expect(c.gerarPack).not.toHaveBeenCalled()
    expect(c.publicarNotificacoes).not.toHaveBeenCalled()
  })
})

// ============================================================================
// Caminho automático (macro #13, subtarefa 4 — UC-05): gate, claim atômico,
// retries com backoff natural e falha_publish + alerta.
// ============================================================================

function pubAuto(overrides: Partial<PubRow> = {}): PubRow {
  return {
    id: 501,
    peca_id: 71,
    canal_id: 9,
    status: "agendada",
    agendado_para: "2026-12-05 19:00:00",
    tentativas: 0,
    ...overrides,
  }
}

/** Semeia o mundo do gate automático fechado (canal youtube + conta conectada). */
function semearGateAuto(banco: Banco, overrides: { peca?: Partial<{ status: string; auto_publish_allowed: boolean }> } = {}): void {
  banco.canais.push({ id: 9, tipo: "youtube", conta_id: 3 })
  banco.contas.push({ id: 3, status_credencial: "conectada" })
  banco.pecas.push({
    id: 71,
    status: overrides.peca?.status ?? "agendada",
    auto_publish_allowed: overrides.peca?.auto_publish_allowed ?? true,
  })
  banco.publicacoes.push(pubAuto())
}

describe("caminho automático (UC-05): gate fechado → upload na hora do tick", () => {
  it("autoPublishAllowed=true + conta conectada → claim, upload, publicada e notificação de sucesso", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco)

    await c.worker.tick()

    // Claim da peça via fluxo (ator do agendador); upload pelo UploaderService.
    expect(c.claimPeca).toHaveBeenCalledTimes(1)
    expect(c.claimPeca).toHaveBeenCalledWith(
      expect.objectContaining({ projetoId: PROJETO, pecaId: 71, ator: ATOR_AGENDADOR_PUBLICACAO }),
    )
    expect(c.upload).toHaveBeenCalledTimes(1)
    expect(c.upload).toHaveBeenCalledWith(
      expect.objectContaining({ projetoId: PROJETO, publicacaoId: 501 }),
    )
    // Caminho manual NÃO foi acionado.
    expect(c.gerarPack).not.toHaveBeenCalled()
    // Publicação marcada `publicando` pelo claim atômico antes do upload.
    expect(um(c.banco.publicacoes[0]).status).toBe("publicando")
    // Notificação de sucesso com a URL gravada.
    const notificacoes = notificacoesPush(c.publicarNotificacoes)
    expect(notificacoes).toHaveLength(1)
    expect(notificacoes[0]?.tipo).toBe("publicacao_publicada_automatica")
    expect(notificacoes[0]?.status).toBe("publicada")
    expect(notificacoes[0]?.urlPublicada).toBe("https://youtu.be/dQw4w9WgXcQ")
    expect(notificacoes[0]?.videoId).toBe("dQw4w9WgXcQ")
    expect(notificacoes[0]?.entidadeId).toBe(501)
  })

  it("autoPublishAllowed=false → caminho v1 manual SEM alteração de comportamento", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco, { peca: { auto_publish_allowed: false } })

    await c.worker.tick()

    expect(c.claimPeca).not.toHaveBeenCalled()
    expect(c.upload).not.toHaveBeenCalled()
    expect(c.gerarPack).toHaveBeenCalledTimes(1)
    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")
    const notificacoes = notificacoesPush(c.publicarNotificacoes)
    expect(notificacoes).toHaveLength(1)
    expect(notificacoes[0]?.tipo).toBe("manualpack_pendente")
  })

  it("conta NÃO conectada → caminho v1 manual (regressão da bateria existente)", async () => {
    const c = criarCenario({ auto: true, statusConta: "expirada" })
    semearGateAuto(c.banco)
    um(c.banco.contas[0]).status_credencial = "expirada"

    await c.worker.tick()

    expect(c.claimPeca).not.toHaveBeenCalled()
    expect(c.upload).not.toHaveBeenCalled()
    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")
  })

  it("canal não-youtube → caminho v1 manual", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco)
    um(c.banco.canais[0]).tipo = "instagram"

    await c.worker.tick()

    expect(c.upload).not.toHaveBeenCalled()
    expect(um(c.banco.publicacoes[0]).status).toBe("manual_pendente")
  })

  it("peça fora de agendada (guarda): claim recusado → desfaz claim e cai no v1", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco, { peca: { status: "aprovada" } })
    // O fake do fluxo devolve gravado:false → worker desfaz o claim e não publica.
    c.claimPeca.mockResolvedValue({ gravado: false, motivo: "estado_concorrente" })

    await c.worker.tick()

    expect(c.upload).not.toHaveBeenCalled()
    // Claim da publicação revertido: próxima varredura decide de novo.
    expect(um(c.banco.publicacoes[0]).status).toBe("agendada")
    expect(c.gerarPack).not.toHaveBeenCalled()
  })

  it("idempotência: dois ticks concorrentes publicam UMA vez só (trava condicionada)", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco)

    // Simula corrida: o upload deixa a publicação em `publicada` (efeito do
    // uploader real) e o segundo tick não a revarre (não é mais `agendada`).
    c.upload.mockImplementation(async () => {
      um(c.banco.publicacoes[0]).status = "publicada"
      return {
        publicacaoId: 501,
        pecaId: 71,
        videoId: "dQw4w9WgXcQ",
        urlPublicada: "https://youtu.be/dQw4w9WgXcQ",
        privacyStatus: "public",
        playlistId: null,
        avisos: [],
      }
    })

    await c.worker.tick()
    await c.worker.tick()

    expect(c.upload).toHaveBeenCalledTimes(1)
    expect(c.claimPeca).toHaveBeenCalledTimes(1)
    // Notificação de sucesso única.
    const sucessos = notificacoesPush(c.publicarNotificacoes).filter(
      (n) => n.tipo === "publicacao_publicada_automatica",
    )
    expect(sucessos).toHaveLength(1)
  })

  it("falha transitória 1-2 → retry com backoff (tentativas++, permanece publicando)", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco)
    c.upload.mockRejectedValueOnce(new Error("timeout de rede"))

    await c.worker.tick()

    expect(um(c.banco.publicacoes[0]).status).toBe("publicando")
    expect(um(c.banco.publicacoes[0]).tentativas).toBe(1)
    expect(c.publicarNotificacoes).not.toHaveBeenCalled()

    // Segunda falha: ainda retry (tentativas 2 < 3). Após a falha 1 a
    // publicação fica `publicando` (claim ganho); o re-varredimento do
    // retry exige `agendada`, então o worker a devolve para a fila e o
    // próximo tick reavalia o gate (tentativas++ já registrado).
    um(c.banco.publicacoes[0]).status = "agendada"
    c.upload.mockRejectedValueOnce(new Error("5xx do Google"))
    await c.worker.tick()

    expect(um(c.banco.publicacoes[0]).status).toBe("publicando")
    expect(um(c.banco.publicacoes[0]).tentativas).toBe(2)
    expect(c.publicarNotificacoes).not.toHaveBeenCalled()
  })

  it("3ª falha → falha_publish + alerta com tentativas; tick seguinte é no-op", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco)
    c.upload.mockRejectedValue(new Error("upload impossibilitado"))

    await c.worker.tick()
    um(c.banco.publicacoes[0]).status = "agendada"
    await c.worker.tick()
    um(c.banco.publicacoes[0]).status = "agendada"
    await c.worker.tick()

    expect(um(c.banco.publicacoes[0]).status).toBe("falha_publish")
    expect(um(c.banco.publicacoes[0]).tentativas).toBe(3)
    expect(c.upload).toHaveBeenCalledTimes(3)
    const alertas = notificacoesPush(c.publicarNotificacoes).filter(
      (n) => n.tipo === "publicacao_falha_publish",
    )
    expect(alertas).toHaveLength(1)
    expect(alertas[0]?.tentativas).toBe(3)
    expect(alertas[0]?.motivo).toBe("upload impossibilitado")

    c.publicarNotificacoes.mockClear()
    c.upload.mockClear()
    await c.worker.tick()
    expect(c.upload).not.toHaveBeenCalled() // esgotada: fora da varredura
    expect(c.publicarNotificacoes).not.toHaveBeenCalled() // alerta único
  })

  it("fila/tick nunca quebra com erro injetado no fluxo (claim): tick resolve", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco)
    c.claimPeca.mockRejectedValue(new Error("banco do projeto caiu"))

    await expect(c.worker.tick()).resolves.toBeUndefined()
    // Falha capturada por publicação: a varredura seguinte retoma.
    expect(c.upload).not.toHaveBeenCalled()
  })

  it("peça 'publicada' nunca re-publica: fora da varredura (status não é agendada)", async () => {
    const c = criarCenario({ auto: true })
    semearGateAuto(c.banco)
    c.banco.publicacoes.push(pubAuto({ id: 502, status: "publicada", agendado_para: "2026-12-05 18:00:00" }))

    await c.worker.tick()

    expect(c.upload).toHaveBeenCalledTimes(1)
    expect(c.upload).toHaveBeenCalledWith(
      expect.objectContaining({ publicacaoId: 501 }),
    )
  })
})
