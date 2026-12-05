/**
 * `FluxComfyAdapter` — FLUX via ComfyUI (macro #11, subtarefa 2).
 *
 * Enfileira o workflow JSON (POST `{base}/prompt` + polling `/history`) na
 * porta/endpoint definidos na linha de `provedores_modelos` — nenhum host,
 * porta ou chave em código. Sobre o protocolo `comfyui` genérico (subtarefa
 * 1), este adapter acrescenta as regras do Manual Global:
 * - §3a — prompt final SEMPRE em inglês, montado sobre template com
 *   placeholders `{prompt}` e `{paleta}`; a paleta corporativa vem da config
 *   (registro `brandkit` de `configuracoes`, entregue pelo pipeline em
 *   `parametros.paleta`) e entra no template;
 * - regra de conteúdo genérico/sintético (faceless): personagens sintéticos,
 *   sem pessoas reais/reconhecíveis, sem logos de terceiros — sempre
 *   anexada ao prompt final;
 * - short 9:16 exige dimensões válidas: somente 1024×1536 ou 1080×1920
 *   (`parametros.largura`/`altura`, ou as do próprio workflow); prompt vazio
 *   é recusado antes de qualquer HTTP.
 */
import {
  ErroPermanente,
  type EntradaGeracao,
  type GeracaoBruta,
  type ImplementacaoProtocolo,
} from "../contratos"
import { endpointPareceComfy, protocoloComfyui } from "../protocolos/comfyui"
import { AdapterConcreto, numeroPositivo, parametroTexto } from "./base"

/** Pares (largura×altura) aceitos para short 9:16. */
export const DIMENSOES_SHORT_916: ReadonlyArray<readonly [number, number]> = [
  [1024, 1536],
  [1080, 1920],
]

/** Template padrão (§3a): inglês, paleta da config, conteúdo sintético. */
export const TEMPLATE_PADRAO_FLUX =
  "{prompt}, corporate color palette: {paleta}, " +
  "style: clean flat vector illustration, modern tech marketing, high contrast, " +
  "generic synthetic characters only, no real people, no recognizable faces, " +
  "no third-party logos or trademarks"

const CLAUSE_PALETTE = /\bcorporate color palette:\s*[,]?\s*/i
const REGRAS_CONTEUDO = /no real people|no recognizable faces|generic synthetic/i

/** `parametros.paleta`/`brandkit` (string, lista ou objeto) → "hex, hex, …". */
export function normalizarPaleta(bruto: unknown): string {
  const coletados: string[] = []
  const empilhar = (valor: unknown, profundidade: number): void => {
    if (profundidade > 3 || valor === null || valor === undefined) return
    if (typeof valor === "string") {
      for (const parte of valor.split(/[,;]/)) {
        const t = parte.trim()
        if (t) coletados.push(t)
      }
      return
    }
    if (Array.isArray(valor)) {
      for (const item of valor) empilhar(item, profundidade + 1)
      return
    }
    if (typeof valor === "object") {
      for (const item of Object.values(valor as Record<string, unknown>)) {
        empilhar(item, profundidade + 1)
      }
    }
  }
  empilhar(bruto, 0)
  return Array.from(new Set(coletados)).join(", ")
}

/** Monta o prompt final §3a a partir da entrada + paleta da config. */
export function montarPromptFlux(entrada: EntradaGeracao): string {
  const base = entrada.prompt.trim()
  if (!base) throw new ErroPermanente("flux: prompt vazio")

  const paleta = normalizarPaleta(entrada.parametros?.paleta ?? entrada.parametros?.brandkit)
  const template = parametroTexto(entrada, "templatePrompt", "templatePromptFlux") ?? TEMPLATE_PADRAO_FLUX

  let prompt = template.replaceAll("{prompt}", base)
  if (prompt.includes("{paleta}")) {
    prompt = prompt.replaceAll("{paleta}", paleta)
    if (!paleta) prompt = prompt.replace(CLAUSE_PALETTE, "")
  } else if (paleta && !CLAUSE_PALETTE.test(prompt)) {
    prompt = `${prompt}, corporate color palette: ${paleta}`
  }

  // Regra de conteúdo genérico/sintético é política, não opção.
  if (!REGRAS_CONTEUDO.test(prompt)) {
    prompt += ", generic synthetic characters only, no real people, no recognizable faces"
  }

  return prompt.replace(/,\s*(,)+/g, ",").replace(/\s+/g, " ").trim()
}

interface Dimensoes {
  largura: number
  altura: number
}

function dimsDoWorkflow(workflow: Record<string, unknown>): Dimensoes | undefined {
  for (const node of Object.values(workflow)) {
    if (!node || typeof node !== "object") continue
    const bruto = node as { class_type?: unknown; inputs?: unknown }
    if (typeof bruto.class_type !== "string") continue
    if (!/emptyimage|emptylatent/i.test(bruto.class_type)) continue
    const inputs = bruto.inputs as Record<string, unknown> | undefined
    const largura = numeroPositivo(inputs?.width)
    const altura = numeroPositivo(inputs?.height)
    if (largura && altura) return { largura, altura }
  }
  return undefined
}

/**
 * Validação de formato: pedido 9:16/short sem dimensões (nem nos parâmetros,
 * nem no workflow) ou fora do conjunto permitido → erro PERMANENTE.
 */
export function validarDimensoes(
  entrada: EntradaGeracao,
  workflow: Record<string, unknown>,
): Dimensoes | undefined {
  const aspecto = (parametroTexto(entrada, "aspecto", "aspect") ?? "").replace(/\s/g, "")
  const formato = (parametroTexto(entrada, "formato", "format") ?? "").toLowerCase()
  const pedido916 = aspecto === "9:16" || formato === "short"

  const paramLargura = numeroPositivo(entrada.parametros?.largura)
  const paramAltura = numeroPositivo(entrada.parametros?.altura)
  const dims =
    paramLargura && paramAltura
      ? { largura: paramLargura, altura: paramAltura }
      : dimsDoWorkflow(workflow)

  if (!pedido916) return dims

  if (!dims) {
    throw new ErroPermanente(
      "flux: short 9:16 exige dimensões — informe largura×altura (1024×1536 ou 1080×1920)",
    )
  }
  const permitida = DIMENSOES_SHORT_916.some(
    ([l, a]) => l === dims.largura && a === dims.altura,
  )
  if (!permitida) {
    throw new ErroPermanente(
      `flux: dimensões ${dims.largura}×${dims.altura} inválidas para short 9:16 ` +
        `(permitidas: ${DIMENSOES_SHORT_916.map(([l, a]) => `${l}×${a}`).join(" ou ")})`,
    )
  }
  return dims
}

type NoWorkflow = { class_type?: string; inputs?: Record<string, unknown> }

/** Injeta prompt final e dimensões nos nós do workflow (clone, sem mutar). */
export function aplicarNoWorkflow(
  workflow: Record<string, unknown>,
  promptFinal: string,
  dims: Dimensoes | undefined,
  noPrompt?: string,
): Record<string, unknown> {
  const alvo = JSON.parse(JSON.stringify(workflow)) as Record<string, unknown>
  const ids = Object.keys(alvo).sort((a, b) => {
    const na = Number(a)
    const nb = Number(b)
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb
    return a < b ? -1 : a > b ? 1 : 0
  })

  let aplicado = false
  for (const id of ids) {
    const no = alvo[id] as NoWorkflow | undefined
    const inputs = no?.inputs
    if (!inputs || typeof no?.class_type !== "string") continue

    if (!aplicado) {
      if (noPrompt !== undefined && id !== String(noPrompt)) continue
      const ehNoTexto =
        noPrompt !== undefined ||
        /cliptextencode|prompt|textencode/i.test(no.class_type) ||
        (typeof inputs.text === "string" && inputs.text.includes("{prompt}"))
      if (ehNoTexto && (typeof inputs.text === "string" || noPrompt !== undefined)) {
        inputs.text = noPrompt !== undefined || !String(inputs.text ?? "").includes("{prompt}")
          ? promptFinal
          : String(inputs.text).replaceAll("{prompt}", promptFinal)
        aplicado = true
      }
    }

    if (dims && /emptyimage|emptylatent/i.test(no.class_type)) {
      if (typeof inputs.width === "number") inputs.width = dims.largura
      if (typeof inputs.height === "number") inputs.height = dims.altura
    }
  }
  return alvo
}

export class FluxComfyAdapter extends AdapterConcreto {
  async gerarBruto(entrada: EntradaGeracao): Promise<GeracaoBruta> {
    const workflow = entrada.parametros?.workflow
    if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) {
      throw new ErroPermanente(
        `modelo ${this.provedorId}: protocolo comfyui exige parametros.workflow`,
      )
    }

    const promptFinal = montarPromptFlux(entrada)
    const dims = validarDimensoes(entrada, workflow as Record<string, unknown>)
    const workflowFinal = aplicarNoWorkflow(
      workflow as Record<string, unknown>,
      promptFinal,
      dims,
      parametroTexto(entrada, "noPrompt"),
    )

    // Wire (enqueue + polling /history + URLs de mídia) é o protocolo comfyui
    // genérico — o adapter concreto só acrescenta as regras de prompt/shape.
    const bruto = await protocoloComfyui.criar(this.ctx)({
      ...entrada,
      prompt: promptFinal,
      parametros: { ...(entrada.parametros ?? {}), workflow: workflowFinal },
    })
    return { ...bruto, promptFinal }
  }
}

/** Ponte para o registry: linhas image com forma de rota ComfyUI. */
export const protocoloFluxComfy: ImplementacaoProtocolo = {
  nome: "flux_comfy",
  detecta: (linha) => linha.tipo === "image" && endpointPareceComfy(linha.endpoint),
  criar: (ctx) => (entrada) => new FluxComfyAdapter(ctx).gerarBruto(entrada),
}
