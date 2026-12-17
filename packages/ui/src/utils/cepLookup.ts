/**
 * Mecanismo genérico de auto-preenchimento por CEP (task-p18-1315, subtarefa 2).
 *
 * A UI continua SEM HTTP: a busca é injetada pelo consumidor via prop
 * `cepLookup` do DynamicForm. Este módulo contém apenas a lógica pura de
 * aplicação do resultado, sem dependência de React ou rede.
 *
 * Regras de borda (implementadas em `aplicarResultadoCep`):
 * (a) só preenche campos atualmente vazios;
 * (b) campos com valor pré-existente nunca são sobrescritos aqui — quando o
 *     formulário era edição com dados prévios, o DynamicForm exige confirmação
 *     via diálogo MUI antes de aplicar (decisão do consumidor);
 * (c) resultado null/undefined apenas ignora;
 * (d) campos fora do mapeamento (ex.: numero, observacoes) nunca são tocados.
 */
import { onlyDigits } from "./masks"

/**
 * Resultado de uma busca de CEP. Todas as chaves são opcionais: o serviço
 * pode não retornar alguma parte do endereço (ex.: complemento em CEP de
 * ramal). Campos ausentes/nulos/vazios simplesmente não são preenchidos.
 */
export interface CepLookupResult {
  endereco?: string
  bairro?: string
  cidade?: string
  estado?: string
}

/**
 * Normaliza o CEP para 8 dígitos (remove máscara). Retorna null quando o
 * valor não contém exatamente 8 dígitos — CEP incompleto não dispara busca.
 */
export function normalizarCep(valor: unknown): string | null {
  if (typeof valor !== "string" && typeof valor !== "number") {
    return null
  }
  const digitos = onlyDigits(String(valor))
  return digitos.length === 8 ? digitos : null
}

/** Campos intocáveis por regra (d) — numero e observacoes nunca recebem valor. */
const CAMPOS_PROTEGIDOS = new Set(["numero", "observacoes", "complemento"])

/**
 * Aplica o resultado da busca de CEP ao formulário sob regras de borda.
 *
 * @param values valores atuais do formulário
 * @param mapeamento nomeDoCampo → chave do resultado (ex.: { logradouro: "endereco", uf: "estado" })
 * @param resultado retorno do cepLookup (null/undefined = busca vazia ou falha)
 * @returns novos valores (mesma referência quando nada a aplicar) e nomes dos
 *          campos preenchidos; campos com valor pré-existente são preservados
 *          (nunca sobrescritos) e reportados em `preservados` para o diálogo
 *          de confirmação quando o consumidor optar por oferecer sobrescrita.
 */
export function aplicarResultadoCep(
  values: Record<string, string | number | boolean | Array<string | number>>,
  mapeamento: Readonly<Record<string, keyof CepLookupResult>>,
  resultado: CepLookupResult | null | undefined,
): { values: Record<string, string | number | boolean | Array<string | number>>; preenchidos: string[]; preservados: string[] } {
  if (!resultado) {
    return { values, preenchidos: [], preservados: [] }
  }

  const preenchidos: string[] = []
  const preservados: string[] = []
  let alterado = false
  const next = { ...values }

  for (const [nomeCampo, chave] of Object.entries(mapeamento)) {
    if (CAMPOS_PROTEGIDOS.has(nomeCampo)) {
      continue
    }
    const valor = resultado[chave]
    if (typeof valor !== "string" || valor.length === 0) {
      continue
    }
    const atual = next[nomeCampo]
    const vazio =
      atual === undefined ||
      atual === null ||
      atual === "" ||
      (typeof atual === "string" && atual.trim().length === 0)

    if (vazio) {
      // (a) preenche somente campo vazio
      next[nomeCampo] = valor
      preenchidos.push(nomeCampo)
      alterado = true
    } else {
      // (b) valor pré-existente é preservado — nunca sobrescrito
      preservados.push(nomeCampo)
    }
  }

  return { values: alterado ? next : values, preenchidos, preservados }
}

/**
 * Infere o mapeamento padrão campo→chave do resultado a partir dos campos do
 * formulário: casa pelo nome (normalizado: minúsculo, sem acento) do campo ou
 * do rótulo. Sinônimos comuns: logradouro/rua → endereco; bairro → bairro;
 * cidade/municipio → cidade; uf/estado → estado.
 *
 * Usado quando o consumidor não passa `cepFieldMapping` explicitamente.
 */
export function inferirMapeamentoCep(
  campos: ReadonlyArray<{ name: string; label?: string }>,
): Record<string, keyof CepLookupResult> {
  const semAcento = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")

  const mapeamento: Record<string, keyof CepLookupResult> = {}

  for (const campo of campos) {
    const alvos = [semAcento(campo.name), campo.label ? semAcento(campo.label) : ""]
    const casa = (
      ...termos: string[]
    ): boolean => termos.some((t) => alvos.includes(t))

    if (casa("logradouro", "rua", "endereco", "endereço")) {
      mapeamento[campo.name] = "endereco"
    } else if (casa("bairro")) {
      mapeamento[campo.name] = "bairro"
    } else if (casa("cidade", "municipio", "município")) {
      mapeamento[campo.name] = "cidade"
    } else if (casa("uf", "estado")) {
      mapeamento[campo.name] = "estado"
    }
  }

  return mapeamento
}
