/**
 * Tipos, tokens e erros do cofre cifrado server-side (macro #11 "Fundação",
 * subtarefa 4 — REQ-NF-005/REQ-I-006/REQ-F-027).
 *
 * Invariante do módulo: a tabela `cofre` (projects/marketingglobal/schema.ts)
 * guarda APENAS ciphertext aes-256-gcm serializado como `iv:tag:ciphertext`
 * em base64 (formato de `common/crypto/generic.ts`). Plaintext existe só em
 * memória, só dentro do service, e NUNCA em rota HTTP, log ou mensagem de
 * erro. Os erros desta área carregam mensagens estáticas — sem valor, sem
 * material criptográfico, sem detalhes de cifra.
 */

/** Token DI: resolvedor de repositório por projeto (testável sem MySQL). */
export const COFRE_REPOSITORIO_RESOLVER = Symbol("COFRE_REPOSITORIO_RESOLVER")

/** Algoritmo gravado na coluna `algoritmo` (fonte: schema/migration 0001). */
export const ALGORITMO_COFRE = "aes-256-gcm"

/** Máximo de caracteres da coluna `chave` (varchar 128). */
export const CHAVE_MAX = 128

/** Limite defensivo do segredo (a coluna é TEXT; 1 MiB cobre OAuth/API keys). */
export const VALOR_MAX = 1_048_576

/** Metadado de um segredo — única forma que sai por rota HTTP. */
export interface MetadadoSegredo {
  chave: string
  algoritmo: string
  versao: number
  criadoEm: Date
  atualizadoEm: Date
}

/**
 * Status fino de uma chave para telas de configuração (macro #11, subtarefa
 * 1): existe/versão/atualizadoEm — nunca valor, nunca cifra, nunca
 * `valorEncrypted`. Chave ausente responde `existe: false` (sem 404), para
 * a tela do provedor distinguir "sem chave" de erro.
 */
export interface StatusChaveCofre {
  existe: boolean
  versao?: number
  atualizadoEm?: Date
}

/** Linha lida da tabela `cofre` (valor_encrypted é ciphertext, nunca plaintext). */
export interface LinhaCofre {
  chave: string
  valorEncrypted: string
  algoritmo: string
  versao: number
  criadoEm: Date
  atualizadoEm: Date
}

/** Persistência da tabela `cofre` — implementações: MySQL (raw SQL) e memória. */
export interface RepositorioCofre {
  buscar(chave: string): Promise<LinhaCofre | undefined>
  /** SOMENTE metadados, sem `valor_encrypted` (listagem nunca move cifra). */
  listarMetadados(): Promise<MetadadoSegredo[]>
  /**
   * Upsert por `chave` (UNIQUE): grava ciphertext + versao. Parâmetros
   * sempre via placeholder — valor algum no texto SQL.
   */
  gravar(input: {
    chave: string
    valorEncrypted: string
    algoritmo: string
    versao: number
  }): Promise<LinhaCofre>
  /**
   * DELETE físico por `chave` (expurgo — t13): `true` quando uma cifra foi
   * removida, `false` quando não havia nada a apagar. Idiempotente.
   */
  expurgar(chave: string): Promise<boolean>
}

/** Mapeia um projeto para o repositório do seu banco (ProjectDbFactory). */
export interface ResolvedorRepositorioCofre {
  paraProjeto(projetoId: number): Promise<RepositorioCofre>
}

/** Segredo inexistente para a `chave` pedida. */
export class SegredoNaoEncontradoError extends Error {
  constructor() {
    super("Segredo não encontrado no cofre")
    this.name = "SegredoNaoEncontradoError"
  }
}

/**
 * Cifra inválida/corrompida ou falha de autenticação GCM. A mensagem é
 * estática de propósito: nem plaintext, nem IV/tag, nem detalhes do
 * material criptográfico aparecem aqui (critério "erro não vaza").
 */
export class SegredoCorrompidoError extends Error {
  constructor() {
    super("Não foi possível autenticar o valor cifrado do cofre")
    this.name = "SegredoCorrompidoError"
  }
}

/** Chave de criptografia ausente/malformada no ambiente (sem ecoar material). */
export class ChaveCofreConfigError extends Error {
  constructor() {
    super("COFRE_ENCRYPTION_KEY ausente ou inválida (esperado: 32 bytes em hex)")
    this.name = "ChaveCofreConfigError"
  }
}

/** `chave` do segredo fora do formato/coluna (não ecoa o valor recebido). */
export class ChaveSegredoInvalidaError extends Error {
  constructor() {
    super("Chave do segredo inválida (texto, 1 a 128 caracteres)")
    this.name = "ChaveSegredoInvalidaError"
  }
}

/** `valor` fora do formato/tamanho (não ecoa o valor recebido, óbvio). */
export class ValorSegredoInvalidoError extends Error {
  constructor() {
    super("Valor do segredo inválido (texto não vazio até 1 MiB)")
    this.name = "ValorSegredoInvalidoError"
  }
}
