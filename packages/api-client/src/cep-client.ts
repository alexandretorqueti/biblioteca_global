/**
 * Cliente CEP (ViaCEP) — busca automática de endereço (tarefa task-p18-1315,
 * subtarefa 1).
 *
 * Consulta o serviço público https://viacep.com.br/ws/{cep}/json/ SEM
 * autenticação e SEM tocar no backend da plataforma. Contrato tipado
 * `{endereco, bairro, cidade, estado} | null`:
 *
 * - CEP com ou sem máscara (ex.: "01310-100" / "01.310-100") é normalizado
 *   para 8 dígitos ANTES da chamada;
 * - CEP com menos de 8 dígitos NÃO dispara requisição e retorna `null`;
 * - CEP inexistente (ViaCEP responde `{"erro": "true"}` STRING com HTTP 200;
 *   booleano `erro: true` também é aceito por compatibilidade; ou HTTP != 2xx,
 *   incluindo 404) e falhas de rede retornam `null` sem lançar — o formulário
 *   mantém os campos vazios e permite preenchimento manual (decisão da tarefa).
 */
import type { FetchFn } from "./types"

/** Endereço normalizado retornado pelo cliente (contrato da UI). */
export interface EnderecoCep {
  endereco: string
  bairro: string
  cidade: string
  estado: string
}

export interface CepClientOptions {
  /** URL base do serviço (default: ViaCEP público). */
  baseUrl?: string
  /** Injeção de transporte para testes (fetch nativo por padrão). */
  fetchImpl?: FetchFn
}

const URL_BASE_PADRAO = "https://viacep.com.br/ws"

/**
 * Normaliza um CEP para 8 dígitos: remove tudo que não for dígito.
 * `"01310-100"` / `"01.310-100"` → `"01310100"`.
 */
export function normalizarCep(cep: string): string {
  return cep.replace(/\D/g, "")
}

/** Extrai string de um campo whatever do JSON do ViaCEP (ausente → ""). */
function campoTexto(dados: Record<string, unknown>, chave: string): string {
  const valor = dados[chave]
  return typeof valor === "string" ? valor : ""
}

/** Valida a forma da resposta do ViaCEP (somente leitura tipada, sem `any`). */
function mapearResposta(dados: unknown): EnderecoCep | null {
  if (dados === null || typeof dados !== "object" || Array.isArray(dados)) {
    return null
  }
  const registro = dados as Record<string, unknown>
  // ViaCEP real sinaliza CEP inexistente com `{"erro": "true"}` (STRING, HTTP
  // 200); a forma booleana `{ erro: true }` também é aceita por compatibilidade.
  if (registro.erro === true || registro.erro === "true") return null
  return {
    endereco: campoTexto(registro, "logradouro"),
    bairro: campoTexto(registro, "bairro"),
    cidade: campoTexto(registro, "localidade"),
    estado: campoTexto(registro, "uf"),
  }
}

export class CepClient {
  private readonly fetchImpl: FetchFn
  private readonly baseUrl: string

  constructor(options: CepClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? URL_BASE_PADRAO
    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) =>
        fetch(url, init as RequestInit).then((r) => ({
          status: r.status,
          json: () => r.json() as Promise<unknown>,
        })))
    // Auto-bind (fix pós-deploy task-p18-1315, deploy-0dd90fc7): o método é
    // passado como referência em contexts/runtime da UI (ex.: cepLookup do
    // ProjectContext). Em ESM/strict mode a chamada desacoplada perderia `this`
    // e o TypeError em this.fetchImpl seria engolido pelo catch → null
    // silencioso. O bind no construtor torna o método seguro desacoplado, sem
    // alterar a assinatura pública.
    this.buscarPorCep = this.buscarPorCep.bind(this)
  }

  /**
   * Busca o endereço de um CEP. NUNCA lança: CEP incompleto, inexistente
   * (`{"erro": "true"}` string/booleano; HTTP != 2xx) ou falha de rede retornam
   * `null`.
   */
  async buscarPorCep(cep: string): Promise<EnderecoCep | null> {
    const digitos = normalizarCep(cep)
    if (digitos.length < 8) return null

    let resposta: { status: number; json(): Promise<unknown> }
    try {
      resposta = await this.fetchImpl(
        `${this.baseUrl}/${encodeURIComponent(digitos)}/json/`,
        { method: "GET", headers: {} },
      )
    } catch {
      return null // Falha de rede → null, sem lançar.
    }

    if (resposta.status < 200 || resposta.status >= 300) return null

    const dados = await resposta.json().catch(() => undefined)
    return mapearResposta(dados)
  }
}

/** Cria um cliente CEP apontando para o ViaCEP público (sem auth). */
export function createCepClient(options: CepClientOptions = {}): CepClient {
  return new CepClient(options)
}

/** Atalho sem estado: busca um endereço por CEP (null quando não há resultado). */
export async function buscarEnderecoPorCep(
  cep: string,
  options: CepClientOptions = {},
): Promise<EnderecoCep | null> {
  return new CepClient(options).buscarPorCep(cep)
}
