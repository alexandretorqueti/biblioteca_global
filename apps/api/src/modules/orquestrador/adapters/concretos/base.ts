/**
 * Base dos adapters concretos (macro #11, subtarefa 2).
 *
 * Um adapter concreto conhece a LINGUAGEM de um provedor (rotas, campos de
 * corpo, forma de reportar tokens/duração), jamais a instância: endpoint,
 * porta, preço, unidade, modelo e credencial vêm da linha de
 * `provedores_modelos` + cofre (contrato da subtarefa 1). Por isso:
 * - `estimarCusto`/custo real usam exatamente as mesmas funções de custo do
 *   registry (`custoEmCentavos` × `quantidadeEstimada`/`quantidadeReal`),
 *   em centavos inteiros — o contrato de custo por job não muda aqui;
 * - `gerar` é sempre timeoutado e lança erros já classificados
 *   (`transitorio`/`permanente`) via helpers de `protocolos/comum.ts`, para
 *   que a política de retry do executor (máx. 2) funcione igual para todos;
 * - cada classe também expõe uma ponte `ImplementacaoProtocolo` (detecção por
 *   FORMA de rota), registrada no `ProvedorRegistry` via
 *   `registrarAdaptersConcretos` — adicionar um MODELO novo continua sendo
 *   apenas INSERT em `provedores_modelos`.
 */
import {
  ErroPermanente,
  custoEmCentavos,
  quantidadeEstimada,
  quantidadeReal,
  type AdapterGeracao,
  type ContextoProtocolo,
  type EntradaGeracao,
  type EstimativaCusto,
  type GeracaoBruta,
  type LinhaProvedorModelo,
  type ResultadoGeracao,
  type TipoAdapter,
} from "../contratos"

/** Prompt é obrigatório em todo adapter — mesma regra do registry. */
export function exigirEntrada(entrada: EntradaGeracao): EntradaGeracao {
  if (!entrada || typeof entrada.prompt !== "string" || !entrada.prompt.trim()) {
    throw new ErroPermanente("entrada de geração sem prompt")
  }
  return entrada
}

export function numeroPositivo(valor: unknown): number | undefined {
  if (typeof valor === "number" && Number.isFinite(valor) && valor > 0) return valor
  // Provedores reportam grandeszas como string (ex.: seconds: "12").
  if (typeof valor === "string" && valor.trim()) {
    const n = Number(valor)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

/**
 * `parametros` → campos extras do corpo do provedor, removendo chaves de
 * controle do orquestrador (cabecalhos, seleção de nó/workflow etc.).
 * Chaves bloqueadas por política (ex.: `speed` no TTS) são tratadas pelo
 * próprio adapter ANTES daqui — nunca chegam ao corpo.
 */
export function extrasDoBody(
  entrada: EntradaGeracao,
  omitir: readonly string[] = [],
): Record<string, unknown> {
  const bloqueadas = new Set(
    ["cabecalhos", "clientId", "pollIntervalMs", ...omitir.map((c) => c.toLowerCase())],
  )
  const saida: Record<string, unknown> = {}
  for (const [chave, valor] of Object.entries(entrada.parametros ?? {})) {
    if (!bloqueadas.has(chave.toLowerCase())) saida[chave] = valor
  }
  return saida
}

/** Valor textual de um `parametros.<chave>` (ignora não-strings/vazios). */
export function parametroTexto(
  entrada: EntradaGeracao,
  ...chaves: string[]
): string | undefined {
  for (const chave of chaves) {
    const bruto = entrada.parametros?.[chave]
    if (typeof bruto === "string" && bruto.trim()) return bruto.trim()
  }
  return undefined
}

/**
 * Adapter concreto = contrato `AdapterGeracao` completo (estimar antes, real
 * depois, em centavos inteiros) sobre uma função de chamada crua do provedor.
 * A montagem espelha `ProvedorRegistry.montarAdapter` — mesma matemática,
 * mesma semântica de `promptFinal`/fallback de duração.
 */
export abstract class AdapterConcreto implements AdapterGeracao {
  constructor(protected readonly ctx: ContextoProtocolo) {}

  get tipo(): TipoAdapter {
    return this.ctx.linha.tipo
  }

  get provedorId(): number {
    return this.ctx.linha.id
  }

  protected get linha(): LinhaProvedorModelo {
    return this.ctx.linha
  }

  /** Chamada ao provedor sem contabilidade (usada pelo registry ao envolver). */
  abstract gerarBruto(entrada: EntradaGeracao): Promise<GeracaoBruta>

  estimarCusto(entrada: EntradaGeracao): EstimativaCusto {
    const valida = exigirEntrada(entrada)
    return custoEmCentavos(
      this.linha.custoUnitarioCentavos,
      quantidadeEstimada(this.linha, valida),
    )
  }

  async gerar(entrada: EntradaGeracao): Promise<ResultadoGeracao> {
    const valida = exigirEntrada(entrada)
    const estimada = quantidadeEstimada(this.linha, valida)
    const bruto = await this.gerarBruto(valida)
    const real = quantidadeReal(this.linha, bruto, valida, estimada)
    return {
      artefato: bruto.artefato,
      ...(bruto.tokensUsados !== undefined ? { tokensUsados: bruto.tokensUsados } : {}),
      ...(bruto.duracaoSegundos !== undefined
        ? { duracaoSegundos: bruto.duracaoSegundos }
        : valida.duracaoSegundos !== undefined
          ? { duracaoSegundos: valida.duracaoSegundos }
          : {}),
      custoReal: custoEmCentavos(this.linha.custoUnitarioCentavos, real),
      promptFinal:
        typeof bruto.promptFinal === "string" && bruto.promptFinal
          ? bruto.promptFinal
          : valida.prompt,
    }
  }
}
