// @vitest-environment node
/**
 * Bateria final de aceite ponta a ponta dos guard-rails (macro #11,
 * subtarefa 5 — REQ-F-009 / REQ-F-010 / REQ-F-038 / UC-09).
 *
 * Padrão `geracao-e2e.spec.ts`: superfície REAL (controller → fachada →
 * pipelines → ganchos t4 → fila/worker reais → gate pré-adapter t4), banco
 * dos guard-rails e providers fake determinísticos. Relógio fixo em
 * 2026-12-05T12:00Z (semana ISO 2026-W49: 2026-11-30 … 2026-12-06, UTC).
 *
 * Critérios de aceite demonstrados aqui:
 *  1. UC-09 reproduzido: gasto R$160 + previsto R$90 (limite R$200) →
 *     POST /solicitar 4xx `orcamento_estouro` com {gastoCentavos,
 *     limiteCentavos, previstoCentavos, percentual} (modal sai do contrato);
 *     alerta 80% auditado a R$160; repetição com `confirmarEstouro=true` →
 *     cadeia enfileirada + `orcamentos.confirmacao_admin=true` + auditoria
 *     com ator = usuário da sessão; NENHUM provider chamado antes da
 *     confirmação;
 *  2. Esgotado (100%) → bloqueio absoluto, confirmação não dribla;
 *  3. GET /geracao/orcamento lê a MESMA fonte das decisões do gancho
 *     (SUM de `custo_real` da semana ISO corrente) e confere com a soma dos
 *     jobs reais da fila (gasto_atual = coluna derivada sincronizada);
 *  4. Faceless pré-provider: arte bloqueada no GANCHO (enfileiramento) e
 *     vídeo bloqueado no WORKER (jobs `roteiro` e `tts`), sempre auditado e
 *     com zero chamadas de provider contendo o termo; editar os termos em
 *     /config vale sem deploy (adição, remoção e fallback permanente).
 */
import { Readable } from "node:stream"
import { describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ConflictException,
  HttpException,
  UnprocessableEntityException,
} from "@nestjs/common"
import { GUARDS_METADATA } from "@nestjs/common/constants"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { MemoriaFilaRepositorio } from "../../../common/fila"
import type { ExecutorSql } from "../../cofre/cofre-repositorio"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import {
  ACAO_AUDIT_BLOQUEIO_FACELESS,
  ACAO_AUDIT_BLOQUEIO_ESGOTADO,
  criarGanchosPreGeracao,
} from "../../guardrails/ganchos"
import {
  ACAO_AUDIT_ALERTA_80,
  ACAO_AUDIT_CONFIRMACAO_ESTOURO,
  CHAVE_CONFIG_LIMITE_ORCAMENTO,
} from "../../guardrails/orcamento"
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
import {
  PipelineCarrossel,
  TELAS_MAXIMAS,
  TELAS_MINIMAS,
} from "../pipelines/carrossel"
import { PipelineVideo } from "../pipelines/video"
import {
  pngSolido,
  type PedidoCaptura,
  type PedidoMidia,
  type RenderExecutorMidia,
  type ResultadoCaptura,
  type ResultadoMidia,
} from "../pipelines/video/render-executor"
import { PipelineVideoTts } from "../pipelines/video/tts"
import { PipelineVideoMontagem, type LeitorArtefato } from "../pipelines/video/montagem"
import { PipelineVerificacao } from "../pipelines/verificacao"

const PROJETO = 93
const AGORA = new Date("2026-12-05T12:00:00Z") // sábado da 2026-W49 (2026-11-30 … 2026-12-06, UTC)
const SEMANA = "2026-W49"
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

const MP3_FAKE = Buffer.from("ff-fb-90-00-fake-mp3-para-testes".repeat(3), "utf8")

/** Roteiro video_60s LIMPO (mesma fixture do geracao-e2e). */
const FRASES_60S_LIMPAS = [
  "O telefone da portaria toca e ninguém consegue atender tudo.",
  "Moradores reclamam de espera e o conselho cobra resposta.",
  "A Isa é uma atendente virtual com inteligência artificial.",
  "Ela responde portaria, contas e serviços dos moradores.",
  "Chamados abertos seguem para o responsável com registro.",
  "Veja a própria Isa respondendo na tela do produto.",
  "O atendimento acontece vinte quatro horas por dia.",
  "Os dados ficam no seu servidor, dentro da lei de proteção.",
]

/**
 * Roteiro com o termo bloqueado SOMENTE no beat de demonstração (frase nº 6,
 * `indiceBeatDemo=5` do video_60s): shot `demo` não gera B-roll (captura real
 * da DEMO_URL), então o termo chega apenas ao job `tts` da frase — o ponto
 * exato do aceite "roteiro/tts bloqueados no worker antes do provider".
 */
const FRASES_60S_CONTAMINADAS = FRASES_60S_LIMPAS.map((frase, i) =>
  i === 5 ? "Veja o rosto do fundador na tela do produto." : frase,
)

// ============================================================================
// Helpers de bytes (PNG fake com IHDR válido — mesmos do geracao-e2e)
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

// ============================================================================
// RenderExecutor fake determinístico (captura + ffmpeg/ffprobe emulados)
// ============================================================================

class ExecutorDeterministico implements RenderExecutorMidia {
  readonly transporte = "fake" as const
  readonly capturas: PedidoCaptura[] = []
  readonly midia: PedidoMidia[] = []
  private seq = 0
  private estado: {
    duracaoMs: number
    fps: number
    largura: number
    altura: number
    offsetsMs: number[]
  } | null = null

  async capturar(pedido: PedidoCaptura): Promise<ResultadoCaptura> {
    this.capturas.push(pedido)
    const alvo = pedido.html ?? pedido.url ?? ""
    let semente = 0
    for (const ch of `${pedido.rotulo}|${alvo}`) semente = (semente * 31 + ch.charCodeAt(0)) | 0
    return {
      bytes: pngSolido(pedido.largura, pedido.altura, semente),
      transporte: this.transporte,
      largura: pedido.largura,
      altura: pedido.altura,
      alvo: pedido.html != null ? "html" : "url",
    }
  }

  async executarMidia(pedido: PedidoMidia): Promise<ResultadoMidia> {
    this.midia.push(pedido)
    const saidas: string[] = []
    for (const cmd of pedido.comandos) {
      const texto = cmd.args.join(" ")
      if (cmd.binaria === "ffprobe") {
        if (texto.includes("csv=p=0")) {
          saidas.push("2.400")
          continue
        }
        saidas.push(this.probeJson())
        continue
      }
      if (texto.includes("astats")) {
        saidas.push("[Parsed_ametadata_0 @ 0x0] lavfi.astats.Overall.RMS_level=-23.5")
        continue
      }
      if (texto.includes("select=") && texto.includes("metadata=print")) {
        saidas.push(
          (this.estado?.offsetsMs ?? [])
            .map((ms) => `frame:0    pts:${ms}    pts_time:${(ms / 1000).toFixed(3)}`)
            .join("\n"),
        )
        continue
      }
      const iT = cmd.args.indexOf("-t")
      if (iT >= 0 && cmd.args[iT + 1] !== undefined) {
        const total = Number(String(cmd.args[iT + 1]).replace(",", "."))
        const fpsBruto = texto.match(/fps=(\d+(?:[.,]\d+)?)/)?.[1]?.replace(",", ".")
        const fps = fpsBruto === undefined ? 25 : Number(fpsBruto)
        const res = texto.match(/s=(\d+)x(\d+)/)
        const offsets = [...texto.matchAll(/xfade=transition=fade:duration=[\d.,]+:offset=(\d+(?:[.,]\d+)?)/g)].map(
          (m) => Math.round(Number(m[1]!.replace(",", ".")) * 1000),
        )
        this.estado = {
          duracaoMs: Number.isFinite(total) ? Math.round(total * 1000) : 60_000,
          fps: Number.isFinite(fps) ? fps : 25,
          largura: res ? Number(res[1]) : 1920,
          altura: res ? Number(res[2]) : 1080,
          offsetsMs: offsets,
        }
      }
      saidas.push("")
    }
    const arquivos: Record<string, Uint8Array> = {}
    for (const nome of pedido.capturar ?? []) {
      this.seq += 1
      arquivos[nome] = nome.endsWith(".mp4") ? this.mp4Fake(this.seq) : this.jpgFake(this.seq)
    }
    return { transporte: this.transporte, saidas, arquivos }
  }

  private probeJson(): string {
    const e = this.estado ?? { duracaoMs: 60_000, fps: 25, largura: 1920, altura: 1080 }
    const seg = (e.duracaoMs / 1000).toFixed(3)
    return JSON.stringify({
      streams: [
        {
          codec_type: "video",
          codec_name: "h264",
          width: e.largura,
          height: e.altura,
          pix_fmt: "yuv420p",
          avg_frame_rate: `${e.fps}/1`,
          r_frame_rate: `${e.fps}/1`,
          duration: seg,
        },
        { codec_type: "audio", codec_name: "aac", duration: seg },
      ],
      format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: seg },
    })
  }

  private mp4Fake(seq: number): Uint8Array {
    const box = (tipo: string, payload: Uint8Array) => {
      const cab = Buffer.alloc(8)
      cab.writeUInt32BE(8 + payload.length, 0)
      cab.write(tipo, 4, "ascii")
      return Buffer.concat([cab, Buffer.from(payload)])
    }
    const ruido = Buffer.alloc(16, (seq * 37) % 251)
    return new Uint8Array(
      Buffer.concat([
        box("ftyp", Buffer.from("isom", "ascii")),
        box("moov", ruido),
        box("mdat", Buffer.concat([ruido, Buffer.from(String(seq), "utf8")])),
      ]),
    )
  }

  private jpgFake(seq: number): Uint8Array {
    return new Uint8Array(
      Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.alloc(24, (seq * 53) % 251),
        Buffer.from([0xff, 0xd9]),
      ]),
    )
  }
}

// ============================================================================
// Banco fake dos guard-rails (mesma postura de orcamento.service.spec /
// guardrails-worker.spec) — com duas costuras de e2e:
//  - `FROM jobs … BETWEEN` soma o histórico SINTÉTICO **mais os jobs REAIS da
//    fila em memória** (gasto = SUM(custo_real) da semana, mesma fonte do
//    gancho, do gate do worker e do GET /geracao/orcamento);
//  - `configuracoes.termos_bloqueados` é MUTÁVEL em tempo de teste — editar
//    o catálogo vale sem deploy (leitura fresca a cada checagem).
// ============================================================================

interface JobHistorico {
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
  return Date.parse(valor.replace(" ", "T") + "Z")
}

function bancoGuardrails(opts: {
  fila: MemoriaFilaRepositorio
  historico?: JobHistorico[]
  orcamento?: Omit<LinhaOrcamentoFake, "semana_iso"> | null
  termos?: string[] | null
  configLimite?: unknown
}) {
  const linha: LinhaOrcamentoFake | null = opts.orcamento
    ? { semana_iso: SEMANA, ...opts.orcamento }
    : null
  const estado = { termos: opts.termos === undefined ? null : opts.termos }
  const auditorias: AuditoriaFake[] = []

  const executor: ExecutorSql = {
    async execute(sql, params = []) {
      const p = params as unknown[]
      if (sql.includes("FROM jobs") && sql.includes("BETWEEN")) {
        const [inicio, fim] = [dataParam(String(p[0])), dataParam(String(p[1]))]
        const naJanela = (t: number) => t >= inicio && t <= fim
        let soma = (opts.historico ?? [])
          .filter((j) => j.fim !== null && naJanela(dataParam(String(j.fim))))
          .reduce((ac, j) => ac + (j.custo ?? 0), 0)
        // Costura de e2e: os jobs REAIS da fila (custo gravado pelo worker,
        // `fim` pelo relógio do cenário) compõem o SUM(custo_real) da semana.
        for (const j of opts.fila.listar()) {
          if (j.fim instanceof Date && j.custoRealCentavos != null && naJanela(j.fim.getTime())) {
            soma += j.custoRealCentavos
          }
        }
        return [[{ gasto_centavos: soma }], []]
      }
      if (sql.includes("FROM orcamentos") && sql.includes("semana_iso = ?")) {
        if (linha && linha.semana_iso === String(p[0])) return [[{ ...linha }], []]
        return [[], []]
      }
      if (sql.includes("FROM configuracoes")) {
        const chave = String(p[0])
        if (chave === CHAVE_CONFIG_TERMOS_BLOQUEADOS) {
          if (estado.termos === null) return [[], []]
          return [[{ valor: estado.termos }], []]
        }
        if (chave === CHAVE_CONFIG_LIMITE_ORCAMENTO && opts.configLimite !== undefined) {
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
        if (linha) linha.gasto_atual_centavos = Number(p[0])
        return [[{ affectedRows: linha ? 1 : 0 }], []]
      }
      if (sql.includes("UPDATE orcamentos SET alertas")) {
        if (linha) linha.alertas = String(p[0])
        return [[{ affectedRows: linha ? 1 : 0 }], []]
      }
      if (sql.includes("UPDATE orcamentos SET confirmacao_admin")) {
        if (linha) linha.confirmacao_admin = true
        return [[{ affectedRows: linha ? 1 : 0 }], []]
      }
      throw new Error(`SQL inesperado no fake dos guard-rails: ${sql}`)
    },
  }

  return { executor, linha, estado, auditorias }
}

// ============================================================================
// Harness (padrão geracao-e2e.spec.ts + guard-rails reais costurados)
// ============================================================================

class StorageAceite implements GravadorArtefato, LeitorArtefato {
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

interface ComportamentoStub {
  gerar(entrada: { prompt: string }, linha: LinhaProvedorModelo, chamada: number): GeracaoBruta
}

function protocoloStub(comportamentos: Record<string, ComportamentoStub>): ImplementacaoProtocolo {
  return {
    nome: "stub_aceite_guardrails",
    detecta: (linha) => linha.nome in comportamentos,
    criar: (ctx) => {
      let n = 0
      return async (entrada) => comportamentos[ctx.linha.nome]!.gerar(entrada, ctx.linha, ++n)
    },
  }
}

interface Chamadas {
  imagens: Array<{ linha: LinhaProvedorModelo; prompt: string }>
  llmPrompts: string[]
  ttsPrompts: string[]
}

interface CenarioAceite {
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
  provedores: RepositorioProvedoresModelosMemoria
  arte: RepositorioPipelineArteMemoria
  service: GeracaoService
  controller: GeracaoController
  worker: OrquestradorWorker
  banco: ReturnType<typeof bancoGuardrails>
  orcamento: OrcamentoSemanalService
  chamadas: Chamadas
  relogio: { agora: () => Date; avancar: (ms: number) => void }
}

function cenarioAceite(
  opts: {
    briefs?: BriefArte[]
    historico?: JobHistorico[]
    orcamento?: Omit<LinhaOrcamentoFake, "semana_iso"> | null
    termos?: string[] | null
    configLimite?: unknown
    custoImagem?: number
    roteiro?: string
  } = {},
): CenarioAceite {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)

  const chamadas: Chamadas = { imagens: [], llmPrompts: [], ttsPrompts: [] }
  const imagemStub: ComportamentoStub = {
    gerar: (entrada) => {
      chamadas.imagens.push({ linha: entrada as never, prompt: entrada.prompt })
      const dims = entrada.prompt.includes("carrossel tela") ? [1080, 1350] : [1280, 720]
      return { artefato: b64(pngFake(dims[0]!, dims[1]!, 64)) }
    },
  }
  registry.registrarProtocolo(
    protocoloStub({
      "stub-llm": {
        gerar: (entrada) => {
          chamadas.llmPrompts.push(entrada.prompt)
          return { artefato: opts.roteiro ?? FRASES_60S_LIMPAS.join("\n") }
        },
      },
      "stub-img": imagemStub,
      "stub-img-b": imagemStub,
      "stub-img-c": imagemStub,
      "stub-broll": {
        gerar: (entrada) => {
          chamadas.imagens.push({ linha: entrada as never, prompt: entrada.prompt })
          let seed = 0
          for (const ch of entrada.prompt) seed = (seed * 33 + ch.charCodeAt(0)) | 0
          return { artefato: [b64(pngSolido(1024, 1024, seed))] }
        },
      },
      "stub-tts": {
        gerar: (entrada) => {
          chamadas.ttsPrompts.push(entrada.prompt)
          return { artefato: b64(MP3_FAKE), duracaoSegundos: 2.4 }
        },
      },
    }),
    true,
  )

  // ── banco fake dos guard-rails + serviços REAIS de t1/t2 ─────────────────
  const banco = bancoGuardrails({
    fila,
    historico: opts.historico ?? [],
    orcamento: opts.orcamento === undefined ? null : opts.orcamento,
    termos: opts.termos === undefined ? null : opts.termos,
    configLimite: opts.configLimite,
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
    briefs: opts.briefs ?? [],
    configuracoes: { voz_tts_padrao: { voz: "Estentor" } },
  })
  const storage = new StorageAceite()
  const executor = new ExecutorDeterministico()
  const env = { RENDER_TRANSPORT: "fake", DEMO_URL: "https://app.exemplo.com/demo" }
  const resolvedorArte = resolvedorArteComMemoria(arte)
  const criarExecutor = () => executor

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
    undefined, // workers (OrquestradorWorkerService) — não usado no cenário
    undefined, // storage — não usado na estimativa
    enfileirador, // F-UI-3: estimativa dry-run usa o MESMO enfileirador
  )
  const controller = new GeracaoController(service)

  // Relógio do worker DENTRO da janela 2026-W49: os `fim` dos jobs reais
  // caem na semana ISO corrente (a mesma lida pelo orçamento).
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
      workerId: "WAceiteGuardrails",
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
    jobs,
    provedores,
    arte,
    service,
    controller,
    worker,
    banco,
    orcamento,
    chamadas,
    relogio,
  }
}

function briefBase(overrides: Partial<BriefArte> = {}): BriefArte {
  return {
    id: 10,
    titulo: "A portaria que nunca dorme",
    tema: "atendente virtual para condomínios",
    objetivo: "atrair",
    formato: "arte",
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: null,
    modeloOverrides: null,
    agenteId: null,
    ...overrides,
  }
}

async function semear(
  c: Pick<CenarioAceite, "provedores">,
  opts: { imagens?: number; llm?: boolean; tts?: boolean; custoImagem?: number } = {},
): Promise<void> {
  if (opts.llm) {
    await c.provedores.inserir({
      nome: "stub-llm",
      tipo: "llm",
      endpoint: "https://stub.exemplo.com/chat",
      custoUnitarioCentavos: 40,
      unidadeCusto: "chamada",
    })
  }
  const nomes = ["stub-img", "stub-img-b", "stub-img-c"].slice(0, opts.imagens ?? 1)
  for (const nome of nomes) {
    await c.provedores.inserir({
      nome,
      tipo: "image",
      endpoint: "https://stub.exemplo.com/img",
      custoUnitarioCentavos: opts.custoImagem ?? 12,
      unidadeCusto: "imagem",
    })
  }
  if (opts.tts) {
    await c.provedores.inserir({
      nome: "stub-tts",
      tipo: "tts",
      endpoint: "https://stub.exemplo.com/tts",
      custoUnitarioCentavos: 8,
      unidadeCusto: "frase",
    })
  }
}

const TERMINAIS = new Set(["pronto", "falho", "cancelado"])

async function ateAcabar(c: CenarioAceite, max = 80): Promise<void> {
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

async function capturarBloqueio(
  promessa: Promise<unknown>,
): Promise<{ erro: HttpException; corpo: Record<string, any> }> {
  try {
    await promessa
  } catch (erro) {
    if (erro instanceof HttpException) {
      return { erro, corpo: erro.getResponse() as Record<string, any> }
    }
    throw erro
  }
  throw new Error("esperava bloqueio HttpException, mas a chamada passou")
}

const pecaUnica = async (c: CenarioAceite, briefId: number) => {
  const pecas = await c.arte.listarPecasPorBrief(briefId)
  if (pecas.length < 1) throw new Error(`esperava peça p/ brief ${briefId}`)
  return pecas[0]!
}

/** Cenário-padrão UC-09 do aceite: limite R$200, gasto R$160, imagem R$90. */
function cenarioUc09(briefIds: number[], custoImagem = 9_000) {
  return cenarioAceite({
    briefs: briefIds.map((id) => briefBase({ id })),
    historico: [{ fim: "2026-12-01 10:00:00", custo: 16_000 }],
    orcamento: {
      id: 1,
      limite_centavos: 20_000,
      gasto_atual_centavos: 16_000,
      alertas: null,
      confirmacao_admin: false,
    },
  })
}

// ============================================================================
// UC-09 — estouro exige confirmação explícita do Admin da sessão
// ============================================================================

describe("UC-09 e2e — POST /geracao/solicitar sem confirmação (gasto R$160 + previsto R$90, limite R$200)", () => {
  it("4xx com codigo 'orcamento_estouro' e payload do modal; zero provider; alerta 80% auditado", async () => {
    const c = cenarioUc09([21])
    await semear(c, { imagens: 1, custoImagem: 9_000 })

    const { erro, corpo } = await capturarBloqueio(
      c.controller.solicitar(PROJ, USUARIO, { briefId: 21 }),
    )
    expect(erro).toBeInstanceOf(ConflictException)
    expect(erro.getStatus()).toBeGreaterThanOrEqual(400)
    expect(erro.getStatus()).toBeLessThan(500)
    expect(corpo.codigo).toBe("orcamento_estouro")
    // O modal UC-09 é reproduzível SÓ do contrato de erro:
    expect(corpo.details).toMatchObject({
      codigo: "orcamento_estouro",
      motivo: "orcamento_estouro",
      briefId: 21,
      semanaIso: SEMANA,
      gastoCentavos: 16_000,
      limiteCentavos: 20_000,
      previstoCentavos: 9_000,
      percentual: 80,
      absoluto: false,
    })

    // Nada enfileirado, nenhum provider chamado, nenhuma confirmação gravada.
    expect(c.fila.listar()).toHaveLength(0)
    expect(c.chamadas.imagens).toHaveLength(0)
    expect(c.banco.linha!.confirmacao_admin).toBeFalsy()
    // Alerta a R$160 = 80% do limite: emitido UMA vez (audit_log + alertas).
    const alertas = c.banco.auditorias.filter((a) => a.acao === ACAO_AUDIT_ALERTA_80)
    expect(alertas).toHaveLength(1)
    expect(alertas[0]!.payload).toMatchObject({
      semanaIso: SEMANA,
      gastoCentavos: 16_000,
      limiteCentavos: 20_000,
      percentual: 80,
    })
    expect(c.banco.auditorias.some((a) => a.acao === ACAO_AUDIT_CONFIRMACAO_ESTOURO)).toBe(false)
  })

  it("repetição com confirmarEstouro=true → cadeia enfileirada, confirmacao_admin=true, auditoria com ator da sessão", async () => {
    const c = cenarioUc09([22])
    await semear(c, { imagens: 1, custoImagem: 9_000 })

    // 1º pedido SEM confirmação → bloqueado; nenhum provider roda.
    const { corpo } = await capturarBloqueio(
      c.controller.solicitar(PROJ, USUARIO, { briefId: 22 }),
    )
    expect(corpo.codigo).toBe("orcamento_estouro")
    expect(c.chamadas.imagens).toHaveLength(0)
    expect(c.fila.listar()).toHaveLength(0)

    // Confirmação ambígua nunca libera gasto: booleano estrito.
    await expect(
      c.controller.solicitar(PROJ, USUARIO, { briefId: 22, confirmarEstouro: "true" as never }),
    ).rejects.toThrow(BadRequestException)
    expect(c.fila.listar()).toHaveLength(0)

    // Repetição do MESMO brief com confirmarEstouro=true → libera.
    const r = await c.controller.solicitar(PROJ, USUARIO, {
      briefId: 22,
      confirmarEstouro: true,
    })
    expect(r.jobIds).toHaveLength(1)
    expect(c.fila.listar().map((j) => j.tipo)).toEqual(["imagem"])

    // A confirmação É do Admin da sessão: linha da semana + auditoria com ator.
    expect(c.banco.linha!.confirmacao_admin).toBe(true)
    const confirmacoes = c.banco.auditorias.filter(
      (a) => a.acao === ACAO_AUDIT_CONFIRMACAO_ESTOURO,
    )
    expect(confirmacoes).toHaveLength(1)
    expect(confirmacoes[0]!.ator).toBe("Alexandre Torqueti")

    // Nenhum provider foi chamado antes da confirmação (worker nem rodou).
    expect(c.chamadas.imagens).toHaveLength(0)
    expect(c.fila.listar()[0]!.status).toBe("fila")
    // A confirmação viaja REGISTRADA no job (entrada.guardrails — o gate do
    // worker lê daqui; ausente = não confirmado).
    const detalhe = await c.jobs.obterDetalhe(r.jobIds[0]!)
    expect(detalhe!.entrada).toMatchObject({ guardrails: { confirmarEstouro: true } })
  })
})

describe("UC-09 e2e — esgotado (gasto ≥ 100% do limite) é bloqueio absoluto", () => {
  it("confirmarEstouro=true NÃO dribla esgotamento: 4xx 'orcamento_esgotado', zero fila/provider", async () => {
    const c = cenarioAceite({
      briefs: [briefBase({ id: 31 })],
      historico: [{ fim: "2026-12-02 09:00:00", custo: 20_000 }],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 20_000,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { imagens: 1, custoImagem: 9_000 })

    const { erro, corpo } = await capturarBloqueio(
      c.controller.solicitar(PROJ, USUARIO, { briefId: 31, confirmarEstouro: true }),
    )
    expect(erro).toBeInstanceOf(ConflictException)
    expect(corpo.codigo).toBe("orcamento_esgotado")
    expect(corpo.details).toMatchObject({
      codigo: "orcamento_esgotado",
      semanaIso: SEMANA,
      gastoCentavos: 20_000,
      limiteCentavos: 20_000,
      percentual: 100,
      absoluto: true,
    })
    expect(c.fila.listar()).toHaveLength(0)
    expect(c.chamadas.imagens).toHaveLength(0)
    expect(c.banco.linha!.confirmacao_admin).toBeFalsy()
  })
})

// ============================================================================
// GET /geracao/orcamento — mesma fonte das decisões do gancho + conferência
// ============================================================================

describe("GET /geracao/orcamento — situação da semana corrente (mesma fonte: SUM custo_real)", () => {
  it("reflete o gancho, sincroniza gasto_atual derivado e confere com a soma dos jobs reais após a cadeia", async () => {
    const c = cenarioAceite({
      briefs: [briefBase({ id: 41 })],
      historico: [{ fim: "2026-12-01 08:00:00", custo: 10_000 }],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        // valor divergente de propósito: coluna derivada deve ser sincronizada.
        gasto_atual_centavos: 9_999,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { imagens: 1, custoImagem: 3_000 })

    const antes = await c.controller.orcamento(PROJ)
    expect(antes).toMatchObject({
      semanaIso: SEMANA,
      limiteCentavos: 20_000,
      gastoCentavos: 10_000,
      previstoCentavos: 0,
      percentual: 50,
      alerta80: false,
      estouroPrevisto: false,
      esgotado: false,
    })
    // gasto_atual é derivada somente-leitura do CRUD: sincronizada na leitura.
    expect(c.banco.linha!.gasto_atual_centavos).toBe(10_000)

    // Geração permitida (10.000 + 3.000 < 20.000) → cadeia completa real.
    const r = await c.controller.solicitar(PROJ, USUARIO, { briefId: 41 })
    expect(r.jobIds).toHaveLength(1)
    await ateAcabar(c)
    const peca = await pecaUnica(c, 41)
    expect(peca.status).toBe("pronta")

    // Conferência: gasto == SUM(custo_real) dos jobs REAIS com fim na janela.
    const somaFila = c.fila
      .listar()
      .reduce((ac, j) => ac + (j.custoRealCentavos ?? 0), 0)
    expect(somaFila).toBeGreaterThan(0)
    const depois = await c.controller.orcamento(PROJ)
    expect(depois.gastoCentavos).toBe(10_000 + somaFila)
    expect(c.banco.linha!.gasto_atual_centavos).toBe(depois.gastoCentavos)
  })

  it("herda os guards do controller (JwtAuthGuard/ProjectScopeGuard) e exige o serviço de orçamento", async () => {
    const guards = (Reflect.getMetadata(GUARDS_METADATA, GeracaoController) ?? []) as unknown[]
    expect(guards).toContain(JwtAuthGuard)
    expect(guards).toContain(ProjectScopeGuard)

    // Fachada sem OrcamentoSemanalService → leitura falha explícita (nunca
    // inventa número): mesma regra do @Optional() do DI.
    const semOrcamento = Object.create(GeracaoService.prototype) as GeracaoService
    const controllerSem = new GeracaoController(semOrcamento)
    await expect(controllerSem.orcamento(PROJ)).rejects.toThrow(/OrcamentoSemanalService/)
  })
})

// ============================================================================
// F-UI-3 (subtarefa 1) — POST /geracao/estimativa (dry-run)
// ============================================================================

describe("POST /geracao/estimativa — dry-run: zero job na fila e zero mudança de status", () => {
  it("sem criar job e sem alterar status do brief; custo = soma dos estimarCusto", async () => {
    const c = cenarioAceite({
      briefs: [briefBase({ id: 91 })],
      historico: [{ fim: "2026-12-01 09:00:00", custo: 1_000 }],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 1_000,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { imagens: 1, custoImagem: 3_000 })

    const antes = await c.arte.obterBrief(91)
    expect(antes!.status).toBe("aprovado_geracao")

    const r = await c.controller.estimativa(PROJ, { briefId: 91 })

    // Invariante de dry-run: NENHUM job na fila, NENHUM status alterado.
    expect(c.fila.listar()).toHaveLength(0)
    const depois = await c.arte.obterBrief(91)
    expect(depois!.status).toBe("aprovado_geracao")

    // A estimativa bate com o custo do job que /solicitar criaria no mesmo cenário.
    await c.controller.solicitar(PROJ, USUARIO, { briefId: 91 })
    const jobSolicited = c.fila.listar().find((j) => j.tipo === "imagem")!
    expect(jobSolicited.custoEstimadoCentavos).toBe(r.custoEstimadoCentavos)
    expect(r.jobs).toHaveLength(1)
    expect(r.jobs[0]).toMatchObject({
      tipo: "imagem",
      provider: expect.any(String),
      modelo: "stub-img",
      custoEstimadoCentavos: 3_000,
    })

    // Situação da semana: MESMA fonte do GET /orcamento, previsto = soma estimado.
    expect(r.situacaoOrcamento).toMatchObject({
      semanaIso: SEMANA,
      limiteCentavos: 20_000,
      gastoCentavos: 1_000,
      previstoCentavos: 3_000,
      estouroPrevisto: false,
      esgotado: false,
    })
    // Sem bloqueio: corpo padronizado traz `bloqueio: null`.
    expect(r.bloqueio).toBeNull()
  })

  it("carrossel: N telas = N jobs simulados, custo = N × estimarCusto", async () => {
    const c = cenarioAceite({
      briefs: [briefBase({ id: 92, formato: "carrossel" })],
      historico: [{ fim: "2026-12-01 10:00:00", custo: 500 }],
      orcamento: {
        id: 1,
        limite_centavos: 50_000,
        gasto_atual_centavos: 500,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { imagens: 1, custoImagem: 3_000 })

    const r = await c.controller.estimativa(PROJ, { briefId: 92, totalTelas: 4 })
    expect(c.fila.listar()).toHaveLength(0)
    expect(r.jobs).toHaveLength(4)
    expect(r.custoEstimadoCentavos).toBe(4 * 3_000)
    for (const job of r.jobs) {
      expect(job.tipo).toBe("imagem")
      expect(job.custoEstimadoCentavos).toBe(3_000)
    }
  })

  it("precedência: modeloOverrides.imagem do brief vence a 1ª ativa — MESMA resolução do enfileiramento", async () => {
    const c = cenarioAceite({
      briefs: [briefBase({ id: 96, modeloOverrides: { imagem: { modelo: "stub-img-b" } } })],
      historico: [],
    })
    await semear(c, { imagens: 2, custoImagem: 3_000 })
    const linhaB = (await c.provedores.listarAtivos()).find((l) => l.nome === "stub-img-b")!

    const r = await c.controller.estimativa(PROJ, { briefId: 96 })
    expect(c.fila.listar()).toHaveLength(0)
    expect(r.jobs).toHaveLength(1)
    expect(r.jobs[0]).toMatchObject({
      provider: String(linhaB.id),
      modelo: "stub-img-b",
      custoEstimadoCentavos: 3_000,
    })

    // O job realmente enfileirado por /solicitar resolve a MESMA linha (zero drift).
    await c.controller.solicitar(PROJ, USUARIO, { briefId: 96 })
    const job = c.fila.listar().find((j) => j.tipo === "imagem")!
    const detalhe = await c.jobs.obterDetalhe(job.id)
    expect(detalhe).toMatchObject({ provider: String(linhaB.id), modelo: "stub-img-b" })
    expect(job.custoEstimadoCentavos).toBe(r.custoEstimadoCentavos)
  })

  it("sem brief (fluxo nova solicitação): formato obrigatório, canalId/tema/objetivo simulam a linha", async () => {
    const c = cenarioAceite({
      briefs: [],
      historico: [{ fim: "2026-12-01 11:00:00", custo: 0 }],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 0,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { imagens: 1, custoImagem: 3_000 })

    // Sem formato → BadRequestException (validação estrita).
    await expect(c.controller.estimativa(PROJ, {})).rejects.toThrow(BadRequestException)

    const r = await c.controller.estimativa(PROJ, {
      formato: "arte",
      canalId: 1,
      tema: "atendente virtual para condomínios",
    })
    expect(c.fila.listar()).toHaveLength(0)
    expect(r.custoEstimadoCentavos).toBe(3_000)
    expect(r.jobs[0]).toMatchObject({ tipo: "imagem", modelo: "stub-img" })
  })
})

describe("POST /geracao/estimativa — UC-09: estouro reportado sem criar nada", () => {
  it("gasto + previsto > limite: situacaoOrcamento.estouroPrevisto=true, zero fila", async () => {
    // Mesma situação do cenário UC-09: gasto R$160, limite R$200, imagem R$90.
    const c = cenarioUc09([93])
    await semear(c, { imagens: 1, custoImagem: 9_000 })

    const r = await c.controller.estimativa(PROJ, { briefId: 93 })

    // Dry-run: o bloqueio NÃO é lançado — volta no corpo para a tela exibir o modal.
    expect(r.situacaoOrcamento).toMatchObject({
      semanaIso: SEMANA,
      gastoCentavos: 16_000,
      limiteCentavos: 20_000,
      previstoCentavos: 9_000,
      estouroPrevisto: true,
      esgotado: false,
      percentual: 80,
    })
    // Invariante: nada criado.
    expect(c.fila.listar()).toHaveLength(0)
    expect(c.chamadas.imagens).toHaveLength(0)
    const brief = await c.arte.obterBrief(93)
    expect(brief!.status).toBe("aprovado_geracao")

    // Corpo padronizado: MESMA estrutura do ErroPreGeracaoGuardrail
    // (`details.codigo`), para a tela abrir o modal antes da solicitação real.
    expect(r.bloqueio).toMatchObject({
      codigo: "orcamento_estouro",
      details: {
        codigo: "orcamento_estouro",
        motivo: "orcamento_estouro",
        briefId: 93,
        rev: 1,
        semanaIso: SEMANA,
        gastoCentavos: 16_000,
        limiteCentavos: 20_000,
        previstoCentavos: 9_000,
        percentual: 80,
        absoluto: false,
      },
    })
  })

  it("esgotado (gasto ≥ 100%): situacaoOrcamento.esgotado=true, zero fila", async () => {
    const c = cenarioAceite({
      briefs: [briefBase({ id: 94 })],
      historico: [{ fim: "2026-12-02 09:00:00", custo: 20_000 }],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 20_000,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { imagens: 1, custoImagem: 9_000 })

    const r = await c.controller.estimativa(PROJ, { briefId: 94 })
    expect(r.situacaoOrcamento.esgotado).toBe(true)
    expect(r.situacaoOrcamento.estouroPrevisto).toBe(false)
    expect(r.bloqueio).toMatchObject({
      codigo: "orcamento_esgotado",
      details: { codigo: "orcamento_esgotado", absoluto: true },
    })
    expect(c.fila.listar()).toHaveLength(0)
  })
})

describe("POST /geracao/estimativa — validação de campos (mesmo padrão do POST /solicitar)", () => {
  it("totalTelas fora da faixa 4–6 → BadRequestException", async () => {
    const c = cenarioAceite({ briefs: [briefBase({ id: 95, formato: "carrossel" })] })
    await semear(c, { imagens: 1 })

    await expect(
      c.controller.estimativa(PROJ, { briefId: 95, totalTelas: TELAS_MINIMAS - 1 }),
    ).rejects.toThrow(BadRequestException)
    await expect(
      c.controller.estimativa(PROJ, { briefId: 95, totalTelas: TELAS_MAXIMAS + 1 }),
    ).rejects.toThrow(BadRequestException)
  })

  it("formato inválido → BadRequestException", async () => {
    const c = cenarioAceite({ briefs: [] })
    await expect(
      c.controller.estimativa(PROJ, { formato: "podcast" }),
    ).rejects.toThrow(BadRequestException)
  })

  it("briefId inexistente → BadRequestException", async () => {
    const c = cenarioAceite({ briefs: [] })
    await expect(
      c.controller.estimativa(PROJ, { briefId: 999 }),
    ).rejects.toThrow(BadRequestException)
  })

  it("briefId não inteiro → BadRequestException", async () => {
    const c = cenarioAceite({ briefs: [] })
    await expect(
      c.controller.estimativa(PROJ, { briefId: "abc" }),
    ).rejects.toThrow(BadRequestException)
  })
})

// ============================================================================
// Faceless — arte pré-provider (gancho) + termos editáveis sem deploy
// ============================================================================

describe("Faceless e2e — arte bloqueada no GANCHO antes do provider, com auditoria", () => {
  it("termo do /config rejeita com 422 'faceless_termo'; editar o catálogo vale sem deploy; fallback é permanente", async () => {
    const c = cenarioAceite({
      briefs: [
        briefBase({ id: 51, tema: "depoimento com voz clonada do cliente" }),
        briefBase({ id: 52, tema: "bastidores: o produtor aparece na câmera" }),
        briefBase({ id: 54, tema: "vídeo com o rosto do fundador falando" }),
      ],
      termos: ["voz clonada do cliente"],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 0,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { imagens: 1 })

    // 1) termo do /config → 422 com detalhes estruturados, zero provider.
    const { erro, corpo } = await capturarBloqueio(
      c.controller.solicitar(PROJ, USUARIO, { briefId: 51 }),
    )
    expect(erro).toBeInstanceOf(UnprocessableEntityException)
    expect(corpo.codigo).toBe("faceless_termo")
    expect(corpo.details).toMatchObject({
      codigo: "faceless_termo",
      motivo: "faceless",
      briefId: 51,
    })
    expect(corpo.details.termosEncontrados).toContain("voz clonada do cliente")
    expect(c.fila.listar()).toHaveLength(0)
    expect(c.chamadas.imagens).toHaveLength(0)

    // Bloqueio auditado (entidade briefs, trechos MASCARADOS — sem o texto
    // integral do prompt no log).
    const auditoria = c.banco.auditorias.find(
      (a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS,
    )!
    expect(auditoria).toBeDefined()
    expect(auditoria.entidade).toBe("briefs")
    expect(auditoria.entidade_id).toBe(51)
    expect(auditoria.payload.termosEncontrados).toContain("voz clonada do cliente")
    const trechos = auditoria.payload.trechosMasqueados as string[]
    expect(trechos.length).toBeGreaterThan(0)
    expect(trechos.every((t) => t.includes("*"))).toBe(true)

    // 2) editar /config vale SEM deploy: termo novo bloqueia na hora.
    c.banco.estado.termos = ["aparece na câmera"]
    const bloqueio52 = await capturarBloqueio(
      c.controller.solicitar(PROJ, USUARIO, { briefId: 52 }),
    )
    expect(bloqueio52.corpo.codigo).toBe("faceless_termo")
    expect(bloqueio52.corpo.details.termosEncontrados).toContain("aparece na câmera")
    expect(c.chamadas.imagens).toHaveLength(0)

    // …e o termo REMOVIDO do catálogo para de bloquear (mesmo brief 51).
    const r51 = await c.controller.solicitar(PROJ, USUARIO, { briefId: 51 })
    expect(r51.jobIds).toHaveLength(1)

    // 3) fallback documentado é regra de código: vale mesmo com /config vazio.
    c.banco.estado.termos = []
    const bloqueio54 = await capturarBloqueio(
      c.controller.solicitar(PROJ, USUARIO, { briefId: 54 }),
    )
    expect(bloqueio54.corpo.codigo).toBe("faceless_termo")
    expect(bloqueio54.corpo.details.termosEncontrados).toContain("rosto do fundador")
    expect(c.chamadas.imagens).toHaveLength(0)
  })
})

// ============================================================================
// Faceless — vídeo pré-provider (gate do worker): roteiro E tts
// ============================================================================

describe("Faceless e2e — vídeo bloqueado no WORKER antes do provider (roteiro e tts)", () => {
  it("job 'roteiro' com termo bloqueado: zero chamadas de LLM, job falho, auditoria worker_pre_adapter", async () => {
    const c = cenarioAceite({
      briefs: [
        briefBase({
          id: 61,
          formato: "video_60s",
          tema: "apresentação com o rosto do fundador na abertura",
          observacoes: "mostrar o rosto do fundador sorrindo",
        }),
      ],
      termos: [],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 0,
        alertas: null,
        confirmacao_admin: false,
      },
    })
    await semear(c, { llm: true, imagens: 1, tts: true })

    // Vídeo NÃO tem gancho de enfileiramento: a cadeia entra e o gate do
    // worker barra ANTES do adapter (contrato da t4).
    const r = await c.controller.solicitar(PROJ, USUARIO, { briefId: 61 })
    expect(r.jobIds).toHaveLength(1)
    await ateAcabar(c)

    expect(c.chamadas.llmPrompts).toHaveLength(0)
    const roteiro = c.fila.listar().find((j) => j.tipo === "roteiro")!
    expect(roteiro.status).toBe("falho")

    const auditoria = c.banco.auditorias.find(
      (a) =>
        a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS &&
        a.payload.jobTipo === "roteiro",
    )!
    expect(auditoria).toBeDefined()
    expect(auditoria.payload).toMatchObject({
      origem: "worker_pre_adapter",
      jobTipo: "roteiro",
    })
    expect(auditoria.payload.termosEncontrados).toContain("rosto do fundador")
    expect(auditoria.entidade).toBe("briefs")
    expect(auditoria.entidade_id).toBe(61)
  })

  it("job 'tts' com termo vindo do roteiro: nenhum provider TTS recebe o termo, job falho, auditoria", async () => {
    const c = cenarioAceite({
      briefs: [briefBase({ id: 71, formato: "video_60s" })],
      termos: [],
      orcamento: {
        id: 1,
        limite_centavos: 20_000,
        gasto_atual_centavos: 0,
        alertas: null,
        confirmacao_admin: false,
      },
      // LLM devolve roteiro com o termo SOMENTE no beat de demo (frase 6):
      // o shot demo não gera B-roll, então o termo só aparece no job tts.
      roteiro: FRASES_60S_CONTAMINADAS.join("\n"),
    })
    await semear(c, { llm: true, imagens: 1, tts: true })

    const r = await c.controller.solicitar(PROJ, USUARIO, { briefId: 71 })
    expect(r.jobIds).toHaveLength(1)
    await ateAcabar(c)

    // O roteiro limpo passou pelo gate e o LLM foi chamado UMA vez.
    expect(c.chamadas.llmPrompts).toHaveLength(1)
    expect(
      c.banco.auditorias.some(
        (a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS && a.payload.jobTipo === "roteiro",
      ),
    ).toBe(false)

    // NENHUM provider (tts ou imagem/B-roll) recebeu o termo bloqueado.
    expect(
      c.chamadas.ttsPrompts.some((p) => p.includes("rosto do fundador")),
    ).toBe(false)
    expect(
      c.chamadas.imagens.some((x) => x.prompt.includes("rosto do fundador")),
    ).toBe(false)

    const ttsBloqueado = c.fila
      .listar()
      .find((j) => j.tipo === "tts" && j.status === "falho")!
    expect(ttsBloqueado).toBeDefined()
    const detalheTts = await c.jobs.obterDetalhe(ttsBloqueado.id)
    expect(String(detalheTts!.entrada?.prompt ?? "")).toContain("rosto do fundador")

    const auditoria = c.banco.auditorias.find(
      (a) => a.acao === ACAO_AUDIT_BLOQUEIO_FACELESS && a.payload.jobTipo === "tts",
    )!
    expect(auditoria).toBeDefined()
    expect(auditoria.payload).toMatchObject({ origem: "worker_pre_adapter", jobTipo: "tts" })
    expect(auditoria.payload.termosEncontrados).toContain("rosto do fundador")
  })
})

// ============================================================================
// Esgotado também barra no worker (bloqueio absoluto pós-execuções)
// ============================================================================

describe("Esgotado (100%) no worker — bloqueio absoluto não é driblado por confirmação no job", () => {
  it("estouro confirmado enfileira e roda; ao cruzar 100%, jobs seguintes da cadeia são barrados e auditados", async () => {
    const c = cenarioUc09([81])
    await semear(c, { imagens: 1, custoImagem: 9_000 })

    const r = await c.controller.solicitar(PROJ, USUARIO, {
      briefId: 81,
      confirmarEstouro: true,
    })
    expect(r.jobIds).toHaveLength(1)
    await ateAcabar(c)

    // O job de imagem (meta de pipeline gated) roda: 16.000 + 9.000 = 25.000.
    const imagem = c.fila.listar().find((j) => j.tipo === "imagem")!
    expect(imagem.status).toBe("pronto")
    const situacao = await c.controller.orcamento(PROJ)
    expect(situacao.gastoCentavos).toBe(25_000)
    expect(situacao.esgotado).toBe(true)

    // A cadeia de arte enfileira a verificação; com a semana esgotada o gate
    // do worker barra ABSOLUTAMENTE (sem confirmação possível) e audita.
    const verificacao = c.fila.listar().find((j) => j.tipo === "verificacao")
    if (verificacao) {
      expect(verificacao.status).toBe("falho")
      expect(
        c.banco.auditorias.some(
          (a) =>
            a.acao === ACAO_AUDIT_BLOQUEIO_ESGOTADO &&
            a.payload.origem === "worker_pre_adapter",
        ),
      ).toBe(true)
    }
  })
})
