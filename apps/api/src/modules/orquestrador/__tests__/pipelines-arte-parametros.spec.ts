// @vitest-environment node
/**
 * Canalização `provedores_modelos.parametros` → `entrada.parametros` (task p17
 * — geração local via ComfyUI travava em "protocolo comfyui exige
 * parametros.workflow").
 *
 * Cobre os critérios da subtarefa:
 *  1. merge de precedência: linha.parametros < campos computados
 *     (size/modelo/tema) < brand kit (paleta do brand kit vence a do row);
 *  2. `workflow`/`noPrompt`/`pollIntervalMs` cadastrados na linha chegam em
 *     `jobs.logs.entrada.parametros` (é daqui que FluxComfyAdapter lê);
 *  3. linha SEM `parametros` = comportamento atual íntegro (mesmas chaves
 *     de antes, sem `workflow` injetado em linhas que não o cadastraram).
 */
import { describe, expect, it } from "vitest"
import type { EntradaGeracao, ImplementacaoProtocolo } from "../adapters/contratos"
import {
  ProvedorRegistry,
  RepositorioProvedoresModelosMemoria,
  type ResolvedorDeCredenciais,
} from "../adapters/registry"
import { EnfileiradorService } from "../enfileirador.service"
import { MemoriaFilaRepositorio } from "../../../common/fila"
import { ResolvedorFilasMemoria } from "../fila-resolvedor"
import {
  RepositorioJobsOrquestradorMemoria,
  ResolvedorJobsMemoria,
} from "../jobs-orquestrador.repositorio"
import {
  PipelineArte,
  mesclarParametrosArte,
  resolvedorArteComMemoria,
  type GravadorArtefato,
} from "../pipelines/arte"
import {
  RepositorioPipelineArteMemoria,
  type BriefArte,
} from "../pipelines/arte.repositorio"

const PROJETO = 77

// ============================================================================
// 1. merge de precedência (função pura)
// ============================================================================

describe("mesclarParametrosArte — precedência linha < computado < brandkit", () => {
  const workflow = {
    "4": { class_type: "CLIPTextEncode", inputs: { text: "old" } },
    "6": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024 } },
    "10": { class_type: "SaveImage", inputs: {} },
  }
  const computados = { size: "1280x720", modelo: "ComfyUI Local (Qwen-Image)", tema: "atendente" }
  const brandkit = { paleta: { primaria: "#0A8F79", contraste: "#F5A623" }, fontes: ["Inter"] }

  it("row é a base: chaves próprias (workflow/noPrompt/clientId/pollIntervalMs/largura/altura) passam", () => {
    const merged = mesclarParametrosArte(
      { workflow, noPrompt: "4", clientId: "painel", pollIntervalMs: 500, largura: 1024, altura: 1536 },
      computados,
      null,
    )
    expect(merged.workflow).toBe(workflow)
    expect(merged).toMatchObject({
      noPrompt: "4",
      clientId: "painel",
      pollIntervalMs: 500,
      largura: 1024,
      altura: 1536,
      size: "1280x720",
      modelo: "ComfyUI Local (Qwen-Image)",
      tema: "atendente",
    })
  })

  it("campos computados vencem o row (size/modelo/tema)", () => {
    const merged = mesclarParametrosArte(
      { size: "9x9", modelo: "nome-antigo-do-row", tema: "tema-do-row" },
      computados,
      null,
    )
    expect(merged).toMatchObject({ size: "1280x720", modelo: "ComfyUI Local (Qwen-Image)", tema: "atendente" })
  })

  it("brand kit vence tudo: paleta do kit substitui a paleta do row", () => {
    const merged = mesclarParametrosArte(
      { workflow, paleta: { primaria: "#FFFFFF" }, brandkit: { fake: true } },
      computados,
      brandkit,
    )
    expect(merged.paleta).toEqual({ primaria: "#0A8F79", contraste: "#F5A623" })
    expect(merged.brandkit).toEqual(brandkit)
    // o resto do row permanece
    expect(merged.workflow).toBe(workflow)
  })

  it("linha sem parametros (null/undefined) = comportamento anterior intacto", () => {
    const esperado = { ...computados }
    expect(mesclarParametrosArte(null, computados, null)).toEqual(esperado)
    expect(mesclarParametrosArte(undefined, computados, undefined)).toEqual(esperado)
  })

  it("parametros malformados (array/string/JSON lixo) são tratados como ausentes", () => {
    expect(mesclarParametrosArte([] as unknown as Record<string, unknown>, computados, null)).toEqual(computados)
    expect(mesclarParametrosArte("workflow" as unknown as Record<string, unknown>, computados, null)).toEqual(
      computados,
    )
  })
})

// ============================================================================
// 2/3. canalização pelo pipeline até jobs.logs.entrada
// ============================================================================

interface CenarioCanal {
  provedores: RepositorioProvedoresModelosMemoria
  jobs: RepositorioJobsOrquestradorMemoria
  pipeline: PipelineArte
}

async function cenarioCanal(opts: {
  linhaParametros: Record<string, unknown> | null
  brandkit?: Record<string, unknown>
}): Promise<CenarioCanal> {
  const provedores = new RepositorioProvedoresModelosMemoria()
  const cofre: ResolvedorDeCredenciais = { resolverPonteiro: async () => "stub-sem-cofre" }
  const registry = new ProvedorRegistry({ paraProjeto: async () => provedores }, cofre)
  const stub: ImplementacaoProtocolo = {
    nome: "stub_canal",
    detecta: (linha) => linha.tipo === "image",
    criar: () => async () => ({ artefato: "stub" }),
  }
  registry.registrarProtocolo(stub, true)

  const fila = new MemoriaFilaRepositorio()
  const jobs = new RepositorioJobsOrquestradorMemoria()
  const enfileirador = new EnfileiradorService(new ResolvedorFilasMemoria(fila), new ResolvedorJobsMemoria(jobs), registry)

  const brief: BriefArte = {
    id: 1,
    titulo: "3 erros ao atender leads",
    tema: "atendente virtual whatsapp",
    objetivo: "atrair",
    formato: "arte",
    status: "aprovado_geracao",
    campanhaId: 1,
    canalId: 1,
    observacoes: null,
    modeloOverrides: null,
  }
  const arte = new RepositorioPipelineArteMemoria({
    canais: [{ id: 1, tipo: "youtube", nome: "Global Tips" }],
    campanhas: [{ id: 1, nome: "Atendente Virtual", utmCampaign: "atendente-virtual" }],
    briefs: [brief],
    configuracoes: opts.brandkit ? { brandkit: opts.brandkit } : {},
  })
  const storage: GravadorArtefato = { gravarAsset: async () => ({ chave: "stub" }) }
  const pipeline = new PipelineArte({
    arte: resolvedorArteComMemoria(arte),
    enfileirador,
    registry,
    storage,
  })

  await provedores.inserir({
    nome: "ComfyUI Local (Qwen-Image)",
    tipo: "image",
    endpoint: "http://172.17.0.1:8189/prompt",
    custoUnitarioCentavos: 0,
    unidadeCusto: "imagem",
    ...(opts.linhaParametros === null ? {} : { parametros: opts.linhaParametros }),
  })

  return { provedores, jobs, pipeline }
}

describe("PipelineArte — linha.parametros canalizada até a entrada do job", () => {
  const workflow = {
    "4": { class_type: "CLIPTextEncode", inputs: { text: "placeholder" } },
    "6": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024 } },
    "10": { class_type: "SaveImage", inputs: {} },
  }

  it("workflow do row chega em logs.entrada.parametros com precedência correta", async () => {
    const c = await cenarioCanal({
      linhaParametros: {
        workflow,
        noPrompt: "4",
        pollIntervalMs: 500,
        size: "9x9",
        paleta: { primaria: "#FFFFFF" },
      },
      brandkit: { paleta: { primaria: "#0A8F79" } },
    })

    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    const detalhe = await c.jobs.obterDetalhe(inicio.jobId)
    const entrada = detalhe?.entrada as (Omit<EntradaGeracao, "prompt"> & { prompt?: string }) | null
    const parametros = entrada?.parametros as Record<string, unknown>

    // o elo que faltava: o adapter comfyui lê `parametros.workflow` — agora vem do row
    expect(parametros.workflow).toBe(workflow)
    expect(parametros.noPrompt).toBe("4")
    expect(parametros.pollIntervalMs).toBe(500)
    // computados vencem o row
    expect(parametros.size).toBe("1280x720")
    expect(parametros.modelo).toBe("ComfyUI Local (Qwen-Image)")
    expect(parametros.tema).toBe("atendente virtual whatsapp")
    // brand kit vence a paleta do row
    expect(parametros.paleta).toEqual({ primaria: "#0A8F79" })
    expect(inicio.custoEstimadoCentavos).toBe(0)
  })

  it("linha sem parametros: entrada idêntica ao comportamento atual (sem workflow)", async () => {
    const c = await cenarioCanal({ linhaParametros: null })

    const inicio = await c.pipeline.iniciar({ projetoId: PROJETO, briefId: 1 })
    const detalhe = await c.jobs.obterDetalhe(inicio.jobId)
    const entrada = detalhe?.entrada as (Omit<EntradaGeracao, "prompt"> & { prompt?: string }) | null
    const parametros = entrada?.parametros as Record<string, unknown>

    expect(parametros.workflow).toBeUndefined()
    expect(Object.keys(parametros).sort()).toEqual(["modelo", "size", "tema"])
  })
})
