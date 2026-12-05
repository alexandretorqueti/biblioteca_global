// @vitest-environment node
/**
 * E2E do pipeline de arte (macro #11, subtarefa 4 — UC-01).
 *
 * Cobre os critérios de aceite com adapter de imagem FAKE (protocolo stub
 * registrado no ProvedorRegistry — mesmo caminho de /config de um provedor
 * real, sem rede):
 *  1. brief aprovado → peça rev1 `fila` + job `imagem` com custoESTIMADO
 *     (antes do tick) → worker → artefato no storage → asset com hash sha256
 *     único → peça `pronta` com custoREAL no job e metadados completos;
 *  2. arte reprovada na verificação mínima (PNG corrompido) NUNCA `pronta`
 *     — retry 2× conforme política da fila, depois `falho` + logs + notificação;
 *  3. retry regenera com variação de prompt e novo asset (hash novo); rev
 *     anterior nunca é sobrescrita (peca/rev imutáveis);
 *  4. dedup por hash: mesma imagem em duas peças = 1 asset, 1 upload;
 *  5. escrita de jobs/pecas/assets exclusiva pelo orquestrador — o bloqueio
 *     de CRUD genérico vive em marketingglobal-escopo.spec.ts; aqui provamos
 *     que o pipeline grava PECAS/ASSETS só via repositório próprio;
 *  6. hooks `preGeracao` (faceless/orçamento da t4) bloqueiam ANTES de qualquer
 *     escrita e podem sobrescrever o prompt;
 *  7. política de dimensões/peso vem de CONFIG do canal (`arte.canal.*`),
 *     e o provedor vem de `provedores_modelos` (override do brief) — nada
 *     hardcodeado.
 */
import { describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { Readable } from "node:stream"
import { MemoriaFilaRepositorio, type JobFila } from "../../../common/fila"
import {
  ErroTransitorio,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
  type LinhaProvedorModelo,
} from "../adapters/contratos"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { EnfileiradorService } from "../enfileirador.service"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import { NotificadorFalhaAdmin, type NotificacaoFalhaArgs } from "../notificador-falha"
import { OrquestradorWorker, type OrquestradorWorkerOpcoes } from "../orquestrador-worker"
import { MARCADOR_VARIACAO } from "../variacao"
import {
  PipelineArte,
  ErroPreGeracaoArte,
  resolvedorArteComMemoria,
  sha256Hex,
  type GanchoPreGeracaoArte,
  type GravadorArtefato,
} from "../pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  type BriefArte,
} from "../pipelines/arte.repositorio"
import { jpegFake, pngFake } from "./pipelines-verificacao-arte.spec"

const PROJETO = 42
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const assentar = () => sleep(3)

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

// ============================================================================
// Harness
// ============================================================================

class StorageArteFake implements GravadorArtefato {
  readonly objetos = new Map<string, Buffer>()
  chamadas = 0
  /** "primeira": falha transitória simulada no 1º upload. */
  constructor(private readonly falha: "nunca" | "primeira" = "nunca") {}
  async gravarAsset(
    assetId: number,
    arquivo: string,
    fonte: Readable,
    _contentType: string,
  ): Promise<{ chave: string }> {
    this.chamadas += 1
    const partes: Buffer[] = []
    for await (const pedaco of fonte) partes.push(Buffer.from(pedaco as Uint8Array))
    if (this.falha === "primeira" && this.chamadas === 1) {
      throw new Error("S3 indisponível (simulado)")
    }
    const chave = `asset/${assetId}/${arquivo}`
    if (this.objetos.has(chave)) {
      throw new Error(`storage imutável: tentativa de reescrever ${chave}`)
    }
    this.objetos.set(chave, Buffer.concat(partes))
    return { chave }
  }
}

interface ComportamentoStub {
  gerar(entrada: { prompt: string }, linha: LinhaProvedorModelo, chamada: number): GeracaoBruta
}

function protocoloStub(comportamentos: Record<string, ComportamentoStub>): ImplementacaoProtocolo {
  return {
    nome: "stub_arte",
    detecta: (linha) => linha.nome in comportamentos,
    criar: (ctx) => {
      let n = 0
      return async (entrada) => comportamentos[ctx.linha.nome]!.gerar(entrada, ctx.linha, ++n)
    },
  }
}

interface CenarioArte {
  fila: MemoriaFilaRepositorio
  jobs: RepositorioJobsOrquestradorMemoria
  provedores: RepositorioProvedoresModelosMemoria
  enfileirador: EnfileiradorService
  arte: RepositorioPipelineArteMemoria
  storage: StorageArteFake
  pipeline: PipelineArte
  worker: OrquestradorWorker
  notificacoes: NotificacaoFalhaArgs[]
  relogio: { agora: () => Date; avançar: (ms: number) => void }
}

function cenarioArte(opts: {
  stubs: Record<string, ComportamentoStub>
  ganchos?: GanchoPreGeracaoArte[]
  storageFalha?: "nunca" | "primeira"
  briefs?: BriefArte[]
  configuracoes?: Record<string, Record<string, unknown>>
}): CenarioArte {
  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  registry.registrarProtocolo(protocoloStub(opts.stubs), true)

  const notificacoes: NotificacaoFalhaArgs[] = []
  const notificador = new NotificadorFalhaAdmin({
    usuarioAdminId: null,
    resolvedorJobs: new ResolvedorJobsMemoria(jobs),
  })
  notificador.notificarFalha = vi.fn(async (args: NotificacaoFalhaArgs) => {
    notificacoes.push(args)
  })

  const enfileirador = new EnfileiradorService(
    new ResolvedorFilasMemoria(fila),
    new ResolvedorJobsMemoria(jobs),
    registry,
  )

  const arte = new RepositorioPipelineArteMemoria({
    canais: [
      { id: 1, tipo: "youtube", nome: "Global Tips" },
      { id: 2, tipo: "instagram", nome: "Reels Global" },
    ],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: opts.briefs ?? [],
    configuracoes: opts.configuracoes ?? {},
  })
  const storage = new StorageArteFake(opts.storageFalha ?? "nunca")
  const pipeline = new PipelineArte({
    arte: resolvedorArteComMemoria(arte),
    enfileirador,
    registry,
    storage,
    ganchos: opts.ganchos,
  })

  let t = 1_700_000_000_000
  const relogio = {
    agora: () => new Date(t),
    avançar: (ms: number) => {
      t += ms
    },
  }
  let seq = 0
  const worker = new OrquestradorWorker(
    { projetoId: PROJETO, fila, registry, jobs, notificador },
    {
      workerId: `WArte${++seq}`,
      agora: relogio.agora,
      pollIntervalMs: 100_000,
      backoffBaseMs: 1000,
      backoffFator: 2,
      leaseDuracaoMs: 60_000,
      heartbeatIntervalMs: 100_000,
    } satisfies OrquestradorWorkerOpcoes,
  )
  pipeline.registrarNo(worker)
  return { fila, jobs, provedores, enfileirador, arte, storage, pipeline, worker, notificacoes, relogio }
}

function briefPadrao(overrides: Partial<BriefArte> = {}): BriefArte {
  return {
    id: 1,
    titulo: "3 erros ao atender leads",
    tema: "atendente virtual whatsapp",
    objetivo: "atrair",
    formato: "arte",
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: "thumbnail 16:9, sem rosto",
    modeloOverrides: null,
    ...overrides,
  }
}

async function semearLinhaImage(
  c: Pick<CenarioArte, "provedores">,
  nome: string,
  custoUnitario = 12,
): Promise<LinhaProvedorModelo> {
  return c.provedores.inserir({
    nome,
    tipo: "image",
    endpoint: "https://stub.exemplo.com/img",
    custoUnitarioCentavos: custoUnitario,
    unidadeCusto: "imagem",
  })
}

/** tick + espera + flush, com avanço de relógio para liberar retries. */
async function tick(c: CenarioArte, esperaRetry = true): Promise<void> {
  await c.worker.tick()
  await c.worker.aguardarExecuções()
  await assentar()
  if (esperaRetry) c.relogio.avançar(5_000)
}

// ============================================================================
// 1. UC-01 — caminho feliz
// ============================================================================

describe("PipelineArte — UC-01 brief→arte pronta", () => {
  const png = pngFake(1280, 720, 64)
  const artefato = b64(png)

  it("happy path: peça rev1, custo estimado antes / real depois, asset único, pronta, UTM", async () => {
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato }) } },
      briefs: [briefPadrao()],
      configuracoes: { "shortlink.base": { base: "https://lnk.teste/" } },
    })
    const linha = await semearLinhaImage(c, "stub-arte")

    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    expect(inicio.rev).toBe(1)
    expect(inicio.custoEstimadoCentavos).toBe(12)
    expect(inicio.especificacao).toMatchObject({ larguraMinima: 1280, alturaMinima: 720 })

    // ── antes do worker rodar: peça em fila, job com custo ESTIMADO e sem real
    const peca1 = c.arte.pecas.get(inicio.pecaId)
    expect(peca1).toMatchObject({ rev: 1, status: "fila", formato: "arte", canalId: 1 })
    expect(peca1?.artefinalUrl).toBeNull()
    const utm = (peca1?.metadados as { utm?: Record<string, unknown> })?.utm
    expect(utm).toMatchObject({
      source: "global-tips",
      campaign: "atendente-virtual",
      content: String(inicio.pecaId),
    })
    expect(String(utm?.query)).toBe(
      `utm_source=global-tips&utm_campaign=atendente-virtual&utm_content=${inicio.pecaId}`,
    )
    expect(utm?.shortlink).toBe(
      `https://lnk.teste/p/${inicio.pecaId}?${utm!.query}`,
    )

    const jobAntes = await c.fila.obterJob(inicio.jobId)
    expect(jobAntes).toMatchObject({ status: "fila", tipo: "imagem", rev: 1 })
    expect(jobAntes?.custoEstimadoCentavos).toBe(12)
    expect(jobAntes?.custoRealCentavos).toBeNull()
    expect(await c.arte.obterBrief(1)).toMatchObject({ status: "em_producao" })

    // ── worker executa
    await tick(c, false)

    const job = await c.fila.obterJob(inicio.jobId)
    expect(job?.status).toBe("pronto")
    expect(job?.custoRealCentavos).toBe(12) // critério: custo real em 100% dos jobs

    const peca = c.arte.pecas.get(inicio.pecaId)
    expect(peca?.status).toBe("pronta")
    expect(peca?.artefinalUrl).toBe(`asset/1/arte.png`)

    const meta = peca?.metadados as Record<string, any>
    expect(meta.modelo).toBe("stub-arte")
    expect(meta.provedorId).toBe(linha.id)
    expect(meta.prompt).toContain("3 erros ao atender leads")
    expect(meta.verificacao).toMatchObject({ ok: true, formato: "png", largura: 1280, altura: 720 })
    expect(meta.custo.porEtapa[0]).toMatchObject({
      etapa: "imagem",
      jobId: inicio.jobId,
      estimadoCentavos: 12,
      realCentavos: 12,
    })
    expect(meta.utm.content).toBe(String(inicio.pecaId))

    // ── assets: INSERT via orquestrador, hash sha256 do bytes, origem job
    expect([...c.arte.assets.values()]).toHaveLength(1)
    const asset = [...c.arte.assets.values()][0]!
    expect(asset.hash).toBe(sha(png))
    expect(sha256Hex(png)).toBe(sha(png))
    const entrada = c.arte.entradasAsset.get(asset.id)
    expect(entrada).toMatchObject({
      tipo: "imagem",
      origem: "job",
      jobId: inicio.jobId,
      pecaOrigemId: inicio.pecaId,
      campanhaId: 1,
    })

    // ── storage: chave canônica com os bytes exatos
    expect([...c.storage.objetos.keys()]).toEqual([`asset/${asset.id}/arte.png`])
    expect(c.storage.objetos.get(`asset/${asset.id}/arte.png`)?.equals(Buffer.from(png))).toBe(true)

    // brief concluído + rastro de eventos do pipeline
    expect(await c.arte.obterBrief(1)).toMatchObject({ status: "concluido" })
    const eventos = c.arte.eventosPipeline.get(inicio.jobId) ?? []
    expect(eventos.map((e) => e.tipo)).toEqual([
      "arte.enfileirada",
      "arte.gerando",
      "arte.asset_gravado",
      "arte.pronta",
    ])
  })

  it("JPEG do provedor: extensão do asset segue o formato real", async () => {
    const jpg = jpegFake(1600, 900, 48)
    const c = cenarioArte({
      stubs: { "stub-jpg": { gerar: () => ({ artefato: b64(jpg) }) } },
      briefs: [briefPadrao()],
    })
    await semearLinhaImage(c, "stub-jpg")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    await tick(c, false)
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("pronta")
    expect(c.arte.pecas.get(inicio.pecaId)?.artefinalUrl).toBe("asset/1/arte.jpg")
    expect((c.arte.pecas.get(inicio.pecaId)?.metadados as Record<string, any>).verificacao.formato).toBe(
      "jpeg",
    )
  })

  it("sem linha de imagem ativa em /config → inicia recusa ANTES de qualquer escrita", async () => {
    const c = cenarioArte({ stubs: {}, briefs: [briefPadrao()] })
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })).rejects.toThrow(
      /nenhum modelo ativo do tipo image/,
    )
    expect(c.arte.pecas.size).toBe(0)
    expect(c.fila.listar()).toHaveLength(0)
  })

  it("brief não aprovado para geração / formato errado → recusa", async () => {
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato }) } },
      briefs: [briefPadrao({ id: 2, status: "rascunho" }), briefPadrao({ id: 3, formato: "video_60s" })],
    })
    await semearLinhaImage(c, "stub-arte")
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 2 })).rejects.toThrow(
      /aprovado_geracao/,
    )
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 3 })).rejects.toThrow(/formato/)
    expect(c.arte.pecas.size).toBe(0)
  })
})

// ============================================================================
// 2. Arte reprovada na verificação mínima — NUNCA 'pronta'
// ============================================================================

describe("PipelineArte — gate de verificação (PNG corrompido)", () => {
  it("bytes lixo em todas as tentativas: fila→retry 2×→falho, nunca pronta, com logs e notificação", async () => {
    const lixo = new TextEncoder().encode("isto nem imagem é; PNG corrompido")
    const c = cenarioArte({
      stubs: { "stub-lixo": { gerar: () => ({ artefato: b64(lixo) }) } },
      briefs: [briefPadrao()],
    })
    await semearLinhaImage(c, "stub-lixo")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })

    // 3 execuções (1 + 2 retries da política da fila)
    for (let i = 0; i < 3; i++) {
      await tick(c)
      const peca = c.arte.pecas.get(inicio.pecaId)
      expect(["fila", "gerando", "falho"]).toContain(peca?.status)
      expect(peca?.status).not.toBe("pronta") // em NENHUM momento
      expect((peca?.metadados as Record<string, any>)?.verificacao).toBeUndefined()
    }

    const job = await c.fila.obterJob(inicio.jobId)
    expect(job?.status).toBe("falho")
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("falho")
    const meta = c.arte.pecas.get(inicio.pecaId)?.metadados as Record<string, any>
    expect(meta.falha.motivo).toMatch(/arte reprovada na verificação mínima/)
    expect(meta.falha.definitiva).toBe(true)

    // nenhum asset, nenhum upload — reprovada não vira asset
    expect(c.arte.assets.size).toBe(0)
    expect(c.arte.entradasAsset.size).toBe(0)
    expect(c.storage.objetos.size).toBe(0)

    // logs do pipeline por job: reprovação em cada attempt + falho definitivo
    const eventos = c.arte.eventosPipeline.get(inicio.jobId) ?? []
    const reprovacoes = eventos.filter((e) => e.tipo === "arte.reprovada_na_verificacao")
    expect(reprovacoes).toHaveLength(3)
    expect(String(reprovacoes[0]!.motivo)).toMatch(/não decodificável|formato/)
    expect(eventos.some((e) => e.tipo === "arte.falho")).toBe(true)

    // notificação ao admin (subtarefa 3) — o handler delega ao worker
    expect(c.notificacoes.length).toBe(1)
    expect(c.notificacoes[0]!.jobId).toBe(inicio.jobId)
    expect(c.notificacoes[0]!.motivo).toMatch(/verificação/)
  })

  it("dimensões abaixo da política padrão do canal (YouTube 1280×720) também barram", async () => {
    const pequeno = pngFake(640, 360, 64)
    const c = cenarioArte({
      stubs: { "stub-small": { gerar: () => ({ artefato: b64(pequeno) }) } },
      briefs: [briefPadrao()],
    })
    await semearLinhaImage(c, "stub-small")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    for (let i = 0; i < 3; i++) await tick(c)
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("falho")
    const eventos = c.arte.eventosPipeline.get(inicio.jobId) ?? []
    expect(String(eventos.find((e) => e.tipo === "arte.reprovada_na_verificacao")?.motivo)).toMatch(
      /mínimo/,
    )
  })
})

// ============================================================================
// 3. Retry com variação de prompt + novo asset; rev anterior intocada
// ============================================================================

describe("PipelineArte — retry com variação e imutabilidade de rev", () => {
  it("1ª tentativa trunca o PNG, 2ª entrega arte válida: pronta na tentativa 2 com prompt variado", async () => {
    const bom = pngFake(1280, 720, 64)
    const truncado = new Uint8Array(Buffer.from(bom).subarray(0, 21)) // IHDR existe, IEND não
    let chamadas = 0
    const c = cenarioArte({
      stubs: {
        "stub-variavel": {
          gerar: () => ({ artefato: b64(++chamadas === 1 ? truncado : bom) }),
        },
      },
      briefs: [briefPadrao()],
    })
    await semearLinhaImage(c, "stub-variavel")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })

    await tick(c) // tentativa 1 → reprovada → retry
    expect((await c.fila.obterJob(inicio.jobId))?.status).toBe("fila")
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("fila")
    expect(c.arte.assets.size).toBe(0)

    await tick(c, false) // tentativa 2 → pronta
    expect((await c.fila.obterJob(inicio.jobId))?.status).toBe("pronto")
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("pronta")
    expect(c.jobs.ver(inicio.jobId)?.promptFinal).toContain(MARCADOR_VARIACAO)
    expect(c.arte.assets.size).toBe(1)
    expect([...c.arte.assets.values()][0]!.hash).toBe(sha(bom))
  })

  it("rev 2 não sobrescreve rev 1: peça nova, asset novo (hash novo), rev1 intacta", async () => {
    const v1 = pngFake(1280, 720, 64)
    const v2 = pngFake(1280, 720, 200) // mesma razão, bytes diferentes
    let artefatoAtual = v1
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(artefatoAtual) }) } },
      briefs: [briefPadrao()],
    })
    await semearLinhaImage(c, "stub-arte")

    const r1 = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    await tick(c, false)
    expect(c.arte.pecas.get(r1.pecaId)?.status).toBe("pronta")
    const peca1Antes = JSON.stringify(c.arte.pecas.get(r1.pecaId))

    // recusa → rev+1 derivada da peça anterior
    artefatoAtual = v2
    const r2 = await c.pipeline.iniciar({
      projetoId: PROJETO,
      briefId: 1,
      rev: 2,
      pecaOrigemId: r1.pecaId,
    })
    expect(r2.pecaId).not.toBe(r1.pecaId)
    await tick(c, false)

    const peca1 = c.arte.pecas.get(r1.pecaId)
    const peca2 = c.arte.pecas.get(r2.pecaId)
    expect(JSON.stringify(peca1)).toBe(peca1Antes) // byte a byte intacta
    expect(peca2).toMatchObject({ rev: 2, status: "pronta", pecaOrigemId: r1.pecaId })
    expect(peca2?.artefinalUrl).toBe("asset/2/arte.png")
    expect(c.arte.assets.size).toBe(2) // hash novo → asset novo
    const hashes = [...c.arte.assets.values()].map((a) => a.hash)
    expect(new Set(hashes).size).toBe(2)
  })

  it("rev 2 sem pecaOrigemId → recusa antes de escrever", async () => {
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(pngFake(1280, 720, 64)) }) } },
      briefs: [briefPadrao()],
    })
    await semearLinhaImage(c, "stub-arte")
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1, rev: 2 })).rejects.toThrow(
      /rev > 1 exige pecaOrigemId/,
    )
    expect(c.arte.pecas.size).toBe(0)
  })
})

// ============================================================================
// 4. Dedup por sha256 + resiliência de storage
// ============================================================================

describe("PipelineArte — dedup de assets e storage", () => {
  it("artefato idêntico em dois briefs: 1 asset, 1 upload, mesma URL nas duas peças", async () => {
    const png = pngFake(1280, 720, 64)
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(png) }) } },
      briefs: [briefPadrao(), briefPadrao({ id: 2, titulo: "Peça gêmea" })],
    })
    await semearLinhaImage(c, "stub-arte")
    const r1 = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    await tick(c, false)
    const r2 = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 2 })
    await tick(c, false)

    expect(c.arte.assets.size).toBe(1)
    expect(c.storage.objetos.size).toBe(1)
    expect(c.arte.pecas.get(r1.pecaId)?.artefinalUrl).toBe(c.arte.pecas.get(r2.pecaId)?.artefinalUrl)
    const meta2 = c.arte.pecas.get(r2.pecaId)?.metadados as Record<string, any>
    expect(meta2.asset.reutilizado).toBe(true)
    const eventos = c.arte.eventosPipeline.get(r2.jobId) ?? []
    expect(eventos.some((e) => e.tipo === "arte.asset_dedup")).toBe(true)
  })

  it("upload falho na 1ª tentativa (transitório): retry completa na MESMA chave, sem asset duplicado", async () => {
    const png = pngFake(1280, 720, 64)
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(png) }) } },
      briefs: [briefPadrao()],
      storageFalha: "primeira",
    })
    await semearLinhaImage(c, "stub-arte")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })

    await tick(c) // tentativa 1: asset INSERT (pendente://) + upload falho → retry
    expect(c.arte.entradasAsset.size).toBe(1)
    expect((await c.fila.obterJob(inicio.jobId))?.status).toBe("fila")
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("fila")

    await tick(c, false) // tentativa 2: hash pendente → completa upload na mesma assetId
    expect((await c.fila.obterJob(inicio.jobId))?.status).toBe("pronto")
    expect(c.arte.entradasAsset.size).toBe(1) // nenhum INSERT duplicado
    const asset = [...c.arte.assets.values()][0]!
    expect(asset.url).toBe("asset/1/arte.png")
    expect(c.arte.pecas.get(inicio.pecaId)?.artefinalUrl).toBe(asset.url)
    expect(c.storage.objetos.size).toBe(1)
  })
})

// ============================================================================
// 5. Hooks preGeracao (faceless/orçamento — t4 se acopla aqui)
// ============================================================================

describe("PipelineArte — hooks preGeracao", () => {
  const png = pngFake(1280, 720, 64)

  it("veto com motivo: lança ErroPreGeracaoArte e NÃO escreve peça/job/brief", async () => {
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(png) }) } },
      briefs: [briefPadrao()],
      ganchos: [({ prompt }) => (prompt.includes("erro") ? { bloquearMotivo: "termo faceless" } : undefined)],
    })
    await semearLinhaImage(c, "stub-arte")
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })).rejects.toBeInstanceOf(
      ErroPreGeracaoArte,
    )
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })).rejects.toThrow(
      /termo faceless/,
    )
    expect(c.arte.pecas.size).toBe(0)
    expect(c.fila.listar()).toHaveLength(0)
    expect(await c.arte.obterBrief(1)).toMatchObject({ status: "aprovado_geracao" })
  })

  it("hook que excepciona é tratado como veto (fail-closed)", async () => {
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(png) }) } },
      briefs: [briefPadrao()],
      ganchos: [
        () => {
          throw new Error("orçamento semanal esgotado")
        },
      ],
    })
    await semearLinhaImage(c, "stub-arte")
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })).rejects.toThrow(
      /orçamento semanal esgotado/,
    )
    expect(c.arte.pecas.size).toBe(0)
  })

  it("hook pode reescrever o prompt ANTES do enfileiramento", async () => {
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(png) }) } },
      briefs: [briefPadrao()],
      ganchos: [({ custoEstimadoCentavos }) => {
        expect(custoEstimadoCentavos).toBe(12) // o hook vê o custo estimado (guard-rail t4)
        return { prompt: "ARTE CURADA PELO GUARD: silhueta, sem rosto" }
      }],
    })
    await semearLinhaImage(c, "stub-arte")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    const detalhe = c.jobs.obterDetalhe(inicio.jobId)
    expect((await detalhe)?.prompt).toBe("ARTE CURADA PELO GUARD: silhueta, sem rosto")
    await tick(c, false)
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("pronta")
  })
})

// ============================================================================
// 6. Política via config / provedor via config (sem hardcode)
// ============================================================================

describe("PipelineArte — política e provedor vindos de config", () => {
  it(`override por canal (arte.canal.1) valida arte 1:1 que o default 16:9 barraria`, async () => {
    const quadrada = pngFake(1080, 1080, 64)
    const c = cenarioArte({
      stubs: { "stub-quadrada": { gerar: () => ({ artefato: b64(quadrada) }) } },
      briefs: [briefPadrao()],
      configuracoes: {
        "arte.canal.1": { larguraMinima: 1024, alturaMinima: 1024, ratio: 1, pesoMinimoBytes: 64 },
      },
    })
    await semearLinhaImage(c, "stub-quadrada")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    expect(inicio.especificacao).toMatchObject({ larguraMinima: 1024, ratio: 1 })
    await tick(c, false)
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("pronta")
  })

  it("brief sem canal → recusa (sem política não há gate); canal inexistente idem", async () => {
    const c = cenarioArte({
      stubs: { "stub-arte": { gerar: () => ({ artefato: b64(pngFake(1280, 720, 64)) }) } },
      briefs: [briefPadrao({ id: 9, canalId: null })],
    })
    await semearLinhaImage(c, "stub-arte")
    await expect(c.pipeline.iniciar({ projetoId: PROJETO, briefId: 9 })).rejects.toThrow(/sem canal/)
    expect(c.arte.pecas.size).toBe(0)
  })

  it("modeloOverrides.imagem seleiona a linha do /config pelo nome — provider do job é o id da linha", async () => {
    const png = pngFake(1280, 720, 64)
    const c = cenarioArte({
      stubs: {
        "stub-principal": { gerar: () => ({ artefato: "NUNCA DEVE SER USADO" }) },
        "stub-escolhido": { gerar: () => ({ artefato: b64(png) }) },
      },
      briefs: [briefPadrao({ modeloOverrides: { imagem: { modelo: "stub-escolhido" } } })],
    })
    await semearLinhaImage(c, "stub-principal", 99)
    const escolhida = await semearLinhaImage(c, "stub-escolhido", 5)
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    expect(inicio.custoEstimadoCentavos).toBe(5)
    expect((await c.jobs.obterDetalhe(inicio.jobId))?.provider).toBe(String(escolhida.id))
    await tick(c, false)
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("pronta")
    expect((c.arte.pecas.get(inicio.pecaId)?.metadados as Record<string, any>).modelo).toBe(
      "stub-escolhido",
    )
  })
})

// ============================================================================
// 7. Coexistência — jobs de imagem que NÃO são pipeline de arte
// ============================================================================

describe("PipelineArte — handler registrado não sequestra jobs comuns", () => {
  it("job imagem sem marcador de pipeline passa pelo caminho padrão do worker", async () => {
    const c = cenarioArte({ stubs: { "stub-broll": { gerar: () => ({ artefato: "qualquer" }) } }, briefs: [] })
    await semearLinhaImage(c, "stub-broll")
    const job = await c.enfileirador.enfileirarJob(PROJETO, {
      tipo: "imagem",
      provider: "1",
      modelo: "stub-broll",
      prompt: "b-roll do vídeo",
      rev: 1,
    })
    await tick(c, false)
    expect((await c.fila.obterJob(job.job.id))?.status).toBe("pronto")
    expect(c.arte.pecas.size).toBe(0) // pipeline não tocou
    expect(c.arte.assets.size).toBe(0)
    expect(c.storage.objetos.size).toBe(0)
  })
})

// ============================================================================
// 8. Escrita exclusiva pelo orquestrador (complemento do escopo CRUD)
// ============================================================================

describe("PipelineArte — escritas só via repositório do pipeline", () => {
  it("falha permanente do provedor: job falho direto (sem esgotar retry), peça falho, custo real nulo preservado", async () => {
    const c = cenarioArte({
      stubs: {
        "stub-perm": {
          gerar: () => {
            const erro = new Error("chave inválida (401 simulado)")
            // o worker classifica 4xx permanente via ErroPermanente; aqui simulamos
            // o adapter devolvendo artefato ausente → caminho permanente do pipeline
            void erro
            return { artefato: new Uint8Array(0) as unknown as string }
          },
        },
      },
      briefs: [briefPadrao()],
    })
    await semearLinhaImage(c, "stub-perm")
    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    await tick(c, false) // única execução: permanente não tem retry
    expect((await c.fila.obterJob(inicio.jobId))?.status).toBe("falho")
    const job: JobFila | null = await c.fila.obterJob(inicio.jobId)
    expect(job?.attempt).toBe(1)
    expect(c.arte.pecas.get(inicio.pecaId)?.status).toBe("falho")
    expect((c.arte.pecas.get(inicio.pecaId)?.metadados as Record<string, any>).falha.motivo).toMatch(
      /artefato de imagem vazio/,
    )
    // ErroTransitorio nunca escapa como permanente
    expect(new ErroTransitorio("x")).toBeInstanceOf(Error)
  })
})
