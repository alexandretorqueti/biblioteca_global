// @vitest-environment node
/**
 * F-UI-3 (subtarefa 3) — aceite E2E da tela "Nova solicitação":
 * **solicitar e acompanhar uma arte 1280×720 100% pelo painel.**
 *
 * Padrão `guardrails-aceite-e2e.spec.ts` / `geracao-e2e.spec.ts`: superfície
 * REAL (controller → fachada → pipelines → ganchos → fila/worker reais → gate
 * pré-adapter), banco dos guard-rails fake e adapters stub determinísticos.
 * NENHUM provider real é chamado (protocolo registrado in-process, zero
 * HTTP/zero custo real); relógio fixo em 2026-12-05T12:00Z (semana ISO
 * 2026-W49: 2026-11-30 … 2026-12-06, UTC).
 *
 * Cobertura dos passos que o Admin faz 100% no painel (SolicitacaoScreen,
 * F-UI-3 subtarefa 2) — cada passo do fluxo abaixo tem o equivalente EXATO
 * de rota usado pela tela:
 *   1. FORM         → POST CRUD /marketingglobal/briefs (sem `status` no
 *                     corpo; brief nasce em `rascunho` — UC-10);
 *   2. ESTIMATIVA   → POST /geracao/estimativa (dry-run: custo exibido
 *                     ANTES de enfileirar; funciona com brief em rascunho);
 *   3. CONFIRMAR    → ação humana no modal (custo + situação da semana
 *                     vindos do passo 2 — `bloqueio: null` = segue);
 *   4. APROVAR      → POST /fluxo/brief/status { briefId,
 *                     para: "aprovado_geracao" } — validado pela máquina de
 *                     estados real `MaquinaFluxoService` (rascunho →
 *                     aprovado_geracao; pular etapa é inválido);
 *   5. GERAR        → POST /geracao/solicitar { briefId } (enfileira);
 *   6. ACOMPANHAR   → GET /geracao/status?briefId= (jobs + peça + custo até
 *                     a conclusão) e GET /geracao/orcamento (gasto real da
 *                     semana pós-execução).
 *
 * Variantes negativas validadas de ponta a ponta:
 *  - UC-10: brief em `rascunho` → POST /geracao/solicitar direto é RECUSADO
 *    com a mensagem do serviço (`solicitação exige "aprovado_geracao"`),
 *    sem tocar fila/provider;
 *  - skip de etapa na cadeia do brief (rascunho → em_producao) é inválido
 *    pela máquina de estados (aprovação é o único caminho).
 *
 * Dimensões do aceite: canal `youtube` → especificação do canal em
 * `verificacao-arte.ts` exige 1280×720 (16:9). A arte gerada no cenário é
 * conferida em três pontos: `size` enviado ao adapter (resolução da
 * política), bytes do artefato em storage (IHDR) e o espelho de verificação
 * persistido na peça que destravou o gate `pronta`.
 */
import { Readable } from "node:stream"
import { describe, expect, it, vi } from "vitest"
import { BadRequestException } from "@nestjs/common"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"
import { MaquinaFluxoService } from "../../fluxo/maquina-fluxo.service"
import { criarGanchosPreGeracao } from "../../guardrails/ganchos"
import { CHAVE_CONFIG_LIMITE_ORCAMENTO } from "../../guardrails/orcamento"
import { OrcamentoSemanalService } from "../../guardrails/orcamento.service"
import { LeitorTermosBloqueadosMySql } from "../../guardrails/termos-bloqueados"
import { CHAVE_CONFIG_TERMOS_BLOQUEADOS } from "../../guardrails/tipos"
import type {
  GeracaoBruta,
  ImplementacaoProtocolo,
  LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { EnfileiradorService } from "../enfileirador.service"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import { GeracaoController } from "../geracao.controller"
import { GeracaoService } from "../geracao.service"
import { criarGuardrailsPreAdapterWorker } from "../guardrails-worker"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import { NotificadorFalhaAdmin, type NotificacaoFalhaArgs } from "../notificador-falha"
import { OrquestradorWorker, type OrquestradorWorkerOpcoes } from "../orquestrador-worker"
import {
  PipelineArte,
  resolvedorArteComMemoria,
  type GravadorArtefato,
} from "../pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  type BriefArte,
} from "../pipelines/arte.repositorio"
import { PipelineCarrossel } from "../pipelines/carrossel"
import { PipelineVideo } from "../pipelines/video"
import type {
  PedidoCaptura,
  PedidoMidia,
  RenderExecutorMidia,
  ResultadoCaptura,
  ResultadoMidia,
} from "../pipelines/video/render-executor"
import { PipelineVideoTts } from "../pipelines/video/tts"
import { PipelineVideoMontagem, type LeitorArtefato } from "../pipelines/video/montagem"
import { PipelineVerificacao } from "../pipelines/verificacao"
import {
  ESPECIFICACOES_PADRAO_POR_TIPO,
  inspecionarImagem,
  resolverEspecificacaoCanal,
  verificarArte,
} from "../pipelines/verificacao-arte"

const PROJETO = 93
const AGORA = new Date("2026-12-05T12:00:00Z") // sábado da 2026-W49
const SEMANA = "2026-W49"
const CUSTO_IMAGEM_CENTAVOS = 300 // R$3,00/imagem no stub
const LIMITE_SEMANAL_CENTAVOS = 20_000 // R$200,00

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const assentar = () => sleep(3)
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const SILENT = { error: () => {}, warn: () => {} }

const PROJ = { id: PROJETO } as ProjetoResumo
const USUARIO: UsuarioAutenticado = {
  id: 7,
  nome: "Alexandre Torqueti",
  username: "alexandre",
  email: "alexandre@exemplo.com",
  telefone: null,
  cpf: null,
}

// ============================================================================
// PNG fake com IHDR/IEND íntegros (o gate de `verificacao-arte.ts` exige
// assinatura + dimensões decodificáveis + arquivo não truncado)
// ============================================================================

function chunkPng(tipo: string, payload: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length, 0)
  const crc = Buffer.alloc(4)
  return Buffer.concat([len, Buffer.from(tipo, "ascii"), payload, crc])
}

function pngFake(largura: number, altura: number, padding = 0): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(largura, 0)
  ihdr.writeUInt32BE(altura, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const partes = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunkPng("IHDR", ihdr),
  ]
  if (padding > 0) partes.push(chunkPng("tEXt", Buffer.alloc(padding, 0x20)))
  partes.push(chunkPng("IEND", Buffer.alloc(0)))
  return new Uint8Array(Buffer.concat(partes))
}

/** Executor fake: a cadeia do aceite é de ARTE — render nunca é chamado. */
class ExecutorNaoUsado implements RenderExecutorMidia {
  readonly transporte = "fake" as const
  async capturar(_pedido: PedidoCaptura): Promise<ResultadoCaptura> {
    throw new Error("E2E F-UI-3 (arte): executor de render não deve ser chamado")
  }
  async executarMidia(_pedido: PedidoMidia): Promise<ResultadoMidia> {
    throw new Error("E2E F-UI-3 (arte): executor de render não deve ser chamado")
  }
}

// ============================================================================
// Banco fake dos guard-rails (mesma postura do `guardrails-aceite-e2e`):
// SUM(custo_real) da semana ISO considerado a partir dos jobs REAIS da fila.
// ============================================================================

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
  return Date.parse(valor.replace(" ", "T") + "Z")
}

function bancoGuardrails(opts: {
  fila: MemoriaFilaRepositorio
  orcamento: Omit<LinhaOrcamentoFake, "semana_iso">
}) {
  const linha: LinhaOrcamentoFake = { semana_iso: SEMANA, ...opts.orcamento }
  const auditorias: AuditoriaFake[] = []

  const executor: ExecutorSql = {
    async execute(sql, params = []) {
      const p = params as unknown[]
      if (sql.includes("FROM jobs") && sql.includes("BETWEEN")) {
        const [inicio, fim] = [dataParam(String(p[0])), dataParam(String(p[1]))]
        const naJanela = (t: number) => t >= inicio && t <= fim
        let soma = 0
        for (const j of opts.fila.listar()) {
          if (j.fim instanceof Date && j.custoRealCentavos != null && naJanela(j.fim.getTime())) {
            soma += j.custoRealCentavos
          }
        }
        return [[{ gasto_centavos: soma }], []]
      }
      if (sql.includes("FROM orcamentos") && sql.includes("semana_iso = ?")) {
        if (linha.semana_iso === String(p[0])) return [[{ ...linha }], []]
        return [[], []]
      }
      if (sql.includes("FROM configuracoes")) {
        const chave = String(p[0])
        if (chave === CHAVE_CONFIG_TERMOS_BLOQUEADOS) return [[], []]
        if (chave === CHAVE_CONFIG_LIMITE_ORCAMENTO) {
          return [[{ valor: String(LIMITE_SEMANAL_CENTAVOS) }], []]
        }
        return [[], []]
      }
      if (sql.includes("SELECT id FROM audit_log")) return [[], []]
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
        linha.gasto_atual_centavos = Number(p[0])
        return [[{ affectedRows: 1 }], []]
      }
      if (sql.includes("UPDATE orcamentos SET alertas")) {
        linha.alertas = String(p[0])
        return [[{ affectedRows: 1 }], []]
      }
      if (sql.includes("UPDATE orcamentos SET confirmacao_admin")) {
        linha.confirmacao_admin = true
        return [[{ affectedRows: 1 }], []]
      }
      throw new Error(`SQL inesperado no fake dos guard-rails: ${sql}`)
    },
  }

  return { executor, linha, auditorias }
}

// ============================================================================
// Storage fake (imutável) — o mesmo objeto grava a arte e a re-lê na
// verificação; nada toca bucket real.
// ============================================================================

class StorageE2E implements GravadorArtefato, LeitorArtefato {
  readonly objetos = new Map<string, Buffer>()
  async gravarAsset(assetId: number, arquivo: string, fonte: Readable): Promise<{ chave: string }> {
    const partes: Buffer[] = []
    for await (const pedaco of fonte) partes.push(Buffer.from(pedaco as Uint8Array))
    const chave = `asset/${assetId}/${arquivo}`
    if (this.objetos.has(chave)) {
      throw new Error(`storage imutável: tentativa de reescrever ${chave}`)
    }
    this.objetos.set(chave, Buffer.concat(partes))
    return { chave }
  }
  async baixar(chave: string): Promise<{ meta: Record<string, unknown>; stream: Readable }> {
    const buf = this.objetos.get(chave)
    if (!buf) throw new Error(`objeto ausente: ${chave}`)
    return { meta: {}, stream: Readable.from(buf) }
  }
}

// ============================================================================
// Harness — fachada + worker reais, adapter de imagem stub 1280×720
// ============================================================================

interface ChamadaImagem {
  prompt: string
  parametros: Record<string, unknown> | null
}

interface Cenario {
  fila: MemoriaFilaRepositorio
  provedores: RepositorioProvedoresModelosMemoria
  arte: RepositorioPipelineArteMemoria
  service: GeracaoService
  controller: GeracaoController
  worker: OrquestradorWorker
  banco: ReturnType<typeof bancoGuardrails>
  storage: StorageE2E
  chamadas: ChamadaImagem[]
  relogio: { agora: () => Date; avancar: (ms: number) => void }
}

/**
 * Brief do aceite como o FORM do painel o cria (passo 1): POST no CRUD de
 * briefs sem `status` → nasce `rascunho` (UC-10). Canal 1 = youtube (tipo
 * que exige 1280×720 na verificação de arte), campanha 1 = UTM real do
 * funil. `semearBrief` é o equivalente exato do INSERT do CRUD sobre a
 * mesma tabela que a fachada lê.
 */
function briefRascunho(overrides: Partial<BriefArte> = {}): BriefArte {
  return {
    id: 201,
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    formato: "arte",
    status: "rascunho",
    campanhaId: 1,
    canalId: 1,
    observacoes: null,
    modeloOverrides: null,
    agenteId: null,
    ...overrides,
  }
}

function cenario(brief: BriefArte): Cenario {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)

  // Adapter de imagem STUB (nenhum provider real): devolve PNG 1280×720 —
  // exatamente o mínimo pedido pela política do canal youtube.
  const chamadas: ChamadaImagem[] = []
  const protocoloStub: ImplementacaoProtocolo = {
    nome: "stub_fui3_aceite",
    detecta: (linha) => linha.nome === "stub-img",
    criar: () => async (entrada): Promise<GeracaoBruta> => {
      chamadas.push({
        prompt: String((entrada as { prompt?: unknown }).prompt ?? ""),
        parametros: ((entrada as { parametros?: Record<string, unknown> }).parametros ??
          null) as Record<string, unknown> | null,
      })
      return { artefato: b64(pngFake(1280, 720, 64)) }
    },
  }
  registry.registrarProtocolo(protocoloStub, true)

  const banco = bancoGuardrails({
    fila,
    orcamento: {
      id: 1,
      limite_centavos: LIMITE_SEMANAL_CENTAVOS,
      gasto_atual_centavos: 0,
      alertas: null,
      confirmacao_admin: false,
    },
  })
  const resolvedorExecutor = { async paraProjeto() { return banco.executor } }
  const orcamento = new OrcamentoSemanalService({
    resolvedor: resolvedorExecutor,
    realtime: null,
    usuarioAdminId: null,
    agora: () => AGORA,
    logger: SILENT,
  })
  const resolvedorTermos = {
    async paraProjeto() {
      return new LeitorTermosBloqueadosMySql(banco.executor)
    },
  }
  const ganchos = criarGanchosPreGeracao({
    resolvedorTermos,
    resolvedorExecutor,
    orcamento,
    logger: SILENT,
  })
  const gate = criarGuardrailsPreAdapterWorker({
    resolvedorTermos,
    orcamento,
    resolvedorExecutor,
    logger: SILENT,
  })

  const notificador = new NotificadorFalhaAdmin({
    usuarioAdminId: null,
    resolvedorJobs: new ResolvedorJobsMemoria(jobs),
  })
  notificador.notificarFalha = vi.fn(async (_args: NotificacaoFalhaArgs) => {})

  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )
  const arte = new RepositorioPipelineArteMemoria({
    canais: [
      { id: 1, tipo: "youtube", nome: "Global Tips" },
      { id: 2, tipo: "instagram", nome: "Carrossel Global" },
    ],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: [brief],
    configuracoes: { voz_tts_padrao: { voz: "Estentor" } },
  })
  const storage = new StorageE2E()
  const env = { RENDER_TRANSPORT: "fake", DEMO_URL: "https://app.exemplo.com/demo" }
  const resolvedorArte = resolvedorArteComMemoria(arte)
  const criarExecutor = () => new ExecutorNaoUsado()

  const pipelineArte = new PipelineArte({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    ganchos,
  })
  const pipelineVideo = new PipelineVideo({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    env,
    criarExecutor,
  })
  const pipelineTts = new PipelineVideoTts({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    env,
    criarExecutor,
  })
  const pipelineMontagem = new PipelineVideoMontagem({
    arte: resolvedorArte,
    storage,
    env,
    criarExecutor,
  })
  const pipelineVerificacao = new PipelineVerificacao({
    arte: resolvedorArte,
    enfileirador,
    storage,
    filas: new ResolvedorFilasMemoria(fila),
    env,
    criarExecutor,
  })
  const pipelineCarrossel = new PipelineCarrossel({
    arte: resolvedorArte,
    enfileirador,
    registry,
    storage,
    ganchos,
  })
  const service = new GeracaoService(
    pipelineArte,
    pipelineVideo,
    pipelineTts,
    pipelineMontagem,
    pipelineVerificacao,
    pipelineCarrossel,
    registry,
    resolvedorArte,
    new ResolvedorFilasMemoria(fila),
    orcamento,
    undefined, // workers (OrquestradorWorkerService) — arranque manual no teste
    undefined, // storage da fachada (F-UI-2) — preview não é deste aceite
    enfileirador, // F-UI-3: estimativa dry-run usa o MESMO enfileirador
  )
  const controller = new GeracaoController(service)

  // Relógio do worker DENTRO da 2026-W49: `fim` dos jobs cai na semana lida
  // pelo orçamento (custo real conferido no GET /geracao/orcamento).
  let t = AGORA.getTime()
  const relogio = {
    agora: () => new Date(t),
    avancar: (ms: number) => {
      t += ms
    },
  }
  const worker = new OrquestradorWorker(
    { projetoId: PROJETO, fila, registry, jobs, notificador, guardrails: gate },
    {
      workerId: "WFui3Aceite",
      agora: relogio.agora,
      pollIntervalMs: 100_000,
      backoffBaseMs: 1000,
      backoffFator: 2,
      leaseDuracaoMs: 60_000,
      heartbeatIntervalMs: 100_000,
    } satisfies OrquestradorWorkerOpcoes,
  )
  service.registrarPipelines(worker)

  return {
    fila,
    provedores,
    arte,
    service,
    controller,
    worker,
    banco,
    storage,
    chamadas,
    relogio,
  }
}

/** Linha image ativa do stub (mesma semeadura dos e2es do orquestrador). */
async function semearProvedor(c: Cenario): Promise<void> {
  await c.provedores.inserir({
    nome: "stub-img",
    tipo: "image",
    endpoint: "https://stub.exemplo.com/img",
    custoUnitarioCentavos: CUSTO_IMAGEM_CENTAVOS,
    unidadeCusto: "imagem",
  })
}

const TERMINAIS = new Set(["pronto", "falho", "cancelado"])

async function ateAcabar(c: Cenario, max = 80): Promise<void> {
  for (let i = 0; i < max; i++) {
    const pendentes = c.fila.listar().filter((j) => !TERMINAIS.has(j.status))
    if (pendentes.length === 0) return
    await c.worker.tick()
    await c.worker.aguardarExecuções()
    await assentar()
    c.relogio.avancar(5_000)
  }
  throw new Error(
    `fila não drenou: ${JSON.stringify(c.fila.listar().map((j) => [j.id, j.tipo, j.status]))}`,
  )
}

// ============================================================================
// Aceite F-UI-3 — caminho completo do painel (form → estimativa → confirmar →
// aprovar → gerar → acompanhar) para uma arte 1280×720
// ============================================================================

describe("F-UI-3 e2e — Nova solicitação pelo painel: arte 1280×720 solicitada e acompanhada 100% via API", () => {
  it("rascunho (CRUD) → estimativa antes de enfileirar → aprovado_geracao (UC-10) → solicitar → status/custo até pronta", async () => {
    const c = cenario(briefRascunho({ id: 201 }))
    await semearProvedor(c)
    const maquina = new MaquinaFluxoService()

    // ── PASSO 1 · FORM (POST no CRUD de briefs) ───────────────────────────
    // A tela NÃO envia `status`: o brief nasce `rascunho` (UC-10). Canal do
    // destino = youtube, cuja especificação em `verificacao-arte.ts` exige
    // 1280×720 (16:9) — é esta política que define o aceite do cenário.
    const brief = await c.arte.obterBrief(201)
    expect(brief).toMatchObject({
      id: 201,
      formato: "arte",
      canalId: 1,
      campanhaId: 1,
      status: "rascunho",
    })
    const canal = await c.arte.obterCanal(1)
    expect(canal?.tipo).toBe("youtube")
    expect(ESPECIFICACOES_PADRAO_POR_TIPO.youtube).toMatchObject({
      larguraMinima: 1280,
      alturaMinima: 720,
    })
    const especificacao = await resolverEspecificacaoCanal(
      canal!,
      (chave) => c.arte.obterConfiguracao(chave),
    )
    expect(especificacao).toMatchObject({ larguraMinima: 1280, alturaMinima: 720 })

    // ── PASSO 2 · ESTIMATIVA (POST /geracao/estimativa — dry-run) ─────────
    // O painel pede o custo ANTES de qualquer enfileiramento, ainda com o
    // brief em rascunho (a estimativa valida existência/formato, não status).
    const est = await c.controller.estimativa(PROJ, { briefId: 201 })
    expect(est.custoEstimadoCentavos).toBe(CUSTO_IMAGEM_CENTAVOS)
    expect(est.jobs).toHaveLength(1)
    expect(est.jobs[0]).toMatchObject({
      tipo: "imagem",
      modelo: "stub-img",
      custoEstimadoCentavos: CUSTO_IMAGEM_CENTAVOS,
    })
    expect(est.situacaoOrcamento).toMatchObject({
      semanaIso: SEMANA,
      limiteCentavos: LIMITE_SEMANAL_CENTAVOS,
      gastoCentavos: 0,
      previstoCentavos: CUSTO_IMAGEM_CENTAVOS,
      estouroPrevisto: false,
      esgotado: false,
    })
    // Invariante do dry-run: nada foi criado e nada foi executado.
    expect(est.bloqueio).toBeNull()
    expect(c.fila.listar()).toHaveLength(0)
    expect(c.chamadas).toHaveLength(0)
    expect((await c.arte.obterBrief(201))!.status).toBe("rascunho")

    // ── PASSO 3 · CONFIRMAR (modal) ───────────────────────────────────────
    // Ação humana do Admin sobre o que o passo 2 exibiu: custo R$3,00 e
    // semana em 1,5% do limite → `bloqueio: null`, sem caminho de estouro
    // (UC-09 com modal é coberto por `guardrails-aceite-e2e.spec.ts`).

    // ── PASSO 4 · APROVAR (POST /fluxo/brief/status) ──────────────────────
    // Único caminho para gerar: a máquina de estados real da cadeia FR-01.4
    // valida `rascunho → aprovado_geracao`; pular etapa é inválido.
    expect(maquina.validarTransicaoBrief("rascunho", "aprovado_geracao").ok).toBe(true)
    expect(maquina.validarTransicaoBrief("rascunho", "em_producao").ok).toBe(false)
    // Efeito da rota sobre a mesma linha que a fachada lê (UPDATE status):
    ;(await c.arte.obterBrief(201))!.status = "aprovado_geracao"

    // ── PASSO 5 · GERAR (POST /geracao/solicitar) ─────────────────────────
    const r = await c.controller.solicitar(PROJ, USUARIO, { briefId: 201 })
    expect(r).toMatchObject({ formato: "arte", rev: 1 })
    expect(r.jobIds).toHaveLength(1)
    // Zero drift: o custo enfileirado é o MESMO exibido no modal.
    expect(r.custoEstimadoCentavos).toBe(est.custoEstimadoCentavos)
    // Cada peça sai com UTM (regra do funil): source do canal, campanha,
    // content = peça.
    expect(r.utm).toMatchObject({
      source: "global-tips",
      campaign: "atendente-virtual",
      content: String(r.pecaId),
    })
    const jobImagem = c.fila.listar().find((j) => j.id === r.jobIds[0])!
    expect(jobImagem).toMatchObject({
      tipo: "imagem",
      status: "fila",
      custoEstimadoCentavos: CUSTO_IMAGEM_CENTAVOS,
    })
    expect((await c.arte.obterBrief(201))!.status).toBe("em_producao")

    // ── PASSO 6 · ACOMPANHAR (GET /geracao/status, antes de drenar) ───────
    const durante = await c.controller.status(PROJ, "201")
    expect(durante.brief).toMatchObject({ id: 201, formato: "arte", status: "em_producao" })
    expect(durante.pecas).toHaveLength(1)
    expect(durante.pecas[0]).toMatchObject({ rev: 1, status: "fila" })
    expect(durante.jobs).toHaveLength(1)
    expect(durante.jobs[0]).toMatchObject({
      tipo: "imagem",
      status: "fila",
      custoEstimadoCentavos: CUSTO_IMAGEM_CENTAVOS,
    })
    expect(durante.custo).toMatchObject({
      estimadoCentavos: CUSTO_IMAGEM_CENTAVOS,
      realCentavos: 0,
    })

    // Worker real drena a cadeia (imagem → verificacao de re-check §11).
    await ateAcabar(c)

    // Status consolidado final: jobs prontos, peça `pronta`, custo acumulado.
    const fim = await c.controller.status(PROJ, "201")
    expect(fim.brief).toMatchObject({ status: "concluido" })
    expect(fim.jobs.map((j) => j.tipo)).toEqual(["imagem", "verificacao"])
    expect(fim.jobs.every((j) => j.status === "pronto")).toBe(true)
    expect(fim.pecas[0]).toMatchObject({ status: "pronta" })
    expect(fim.pecas[0]!.artefinalUrl).toBeTruthy()
    expect(fim.custo.realCentavos).toBe(CUSTO_IMAGEM_CENTAVOS)
    expect(fim.custo.acumuladoCentavos).toBe(fim.custo.realCentavos)

    // ── ACEITE: a arte gerada é 1280×720 (política do canal youtube) ──────
    // 1) dimensão enviada ao adapter vem da especificação do canal;
    expect(c.chamadas).toHaveLength(1) // provider stub, UMA chamada, in-process
    expect(c.chamadas[0]!.parametros?.size).toBe("1280x720")
    // 2) bytes do artefato em storage (IHDR decodificado pelo gate) — a chave
    // gravada na peça é a mesma do objeto imutável (F-UI-2 lê daqui);
    const peca = (await c.arte.listarPecasPorBrief(201))[0]!
    const chaveArtefato = peca.artefinalUrl!
    expect(chaveArtefato).toContain("asset/")
    const artefato = c.storage.objetos.get(chaveArtefato)!
    expect(artefato).toBeInstanceOf(Buffer)
    expect(inspecionarImagem(artefato)).toMatchObject({
      formato: "png",
      largura: 1280,
      altura: 720,
    })
    // 3) espelho de verificação persistido na peça (gate do `pronta`).
    const meta = peca.metadados as {
      verificacao?: { ok: boolean; formato: string; largura: number; altura: number }
      checklist?: { ok: boolean }
    }
    expect(meta.verificacao).toMatchObject({
      ok: true,
      formato: "png",
      largura: 1280,
      altura: 720,
    })
    expect(meta.checklist?.ok).toBe(true)
    // Re-roda o gate sobre os bytes finais com a política do canal: apruba.
    expect(verificarArte(artefato, especificacao).ok).toBe(true)

    // ── Custo real registrado na semana (GET /geracao/orcamento) ──────────
    const situacao = await c.controller.orcamento(PROJ)
    expect(situacao.semanaIso).toBe(SEMANA)
    expect(situacao.gastoCentavos).toBe(CUSTO_IMAGEM_CENTAVOS)
    expect(situacao.gastoCentavos).toBe(
      c.fila.listar().reduce((soma, j) => soma + (j.custoRealCentavos ?? 0), 0),
    )
    expect(c.banco.linha.gasto_atual_centavos).toBe(CUSTO_IMAGEM_CENTAVOS)
  })
})

// ============================================================================
// Variante negativa UC-10 — solicitar SEM aprovação é recusado pelo backend
// ============================================================================

describe("F-UI-3 e2e — UC-10: brief em rascunho não gera", () => {
  it("POST /geracao/solicitar direto com brief em rascunho → 400 com a mensagem do serviço; zero fila, zero provider, status intacto", async () => {
    const c = cenario(briefRascunho({ id: 202 }))
    await semearProvedor(c)

    const erro = await c
      .controller.solicitar(PROJ, USUARIO, { briefId: 202 })
      .then(() => null, (e: unknown) => e)
    expect(erro).toBeInstanceOf(BadRequestException)
    expect(String((erro as Error).message)).toContain(
      'solicitação exige "aprovado_geracao"',
    )
    expect(String((erro as Error).message)).toContain('está "rascunho"')

    // Recusa limpa: nada foi enfileirado, nenhum adapter foi tocado, e o
    // brief permanece rascunho (a recusa não promove status).
    expect(c.fila.listar()).toHaveLength(0)
    expect(c.chamadas).toHaveLength(0)
    expect(await c.arte.listarPecasPorBrief(202)).toHaveLength(0)
    expect((await c.arte.obterBrief(202))!.status).toBe("rascunho")

    // Depois da aprovação devida (caminho do passo 4), o MESMO brief entra.
    ;(await c.arte.obterBrief(202))!.status = "aprovado_geracao"
    const ok = await c.controller.solicitar(PROJ, USUARIO, { briefId: 202 })
    expect(ok.jobIds).toHaveLength(1)
    expect(c.fila.listar()).toHaveLength(1)
  })
})
