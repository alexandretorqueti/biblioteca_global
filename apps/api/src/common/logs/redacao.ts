/**
 * Redação global de logs (macro #11 "Fundação", subtarefa 4 — REQ-NF-005).
 *
 * Duas camadas, deliberadamente independentes (defesa em profundidade):
 *
 * 1. **Por nome de campo** — valores de campos sensíveis (`valor`,
 *    `valor_encrypted`, `senha`, `password`, `token`, `secret`, `authorization`,
 *    chaves de criptografia etc.) são mascarados em texto serializado (JSON ou
 *    `util.inspect`). O nome do campo permanece visível (metadado é útil em log;
 *    o valor não).
 *
 * 2. **Por valor conhecido** — segredos que o processo MANUSEIOU (plaintext
 *    devolvido pelo cofre e material de chave da cifra) são registrados numa
 *    tabela limitada (`registrarSegredoConhecido`) e toda ocorrência literal
 *    deles em qualquer log/erro é substituída. Assim, mesmo um `console.log`
 *    descuidoso de outro módulo vaza no máximo `[REDACTED]`.
 *
 * `RedactingLogger` é o LoggerService global (ligado em `bootstrap.ts` via
 * `app.useLogger`): tudo que passa pelo logger do Nest sai redigido. O
 * `ApiExceptionFilter` usa `redagirValor`/`redagirTexto` diretamente para que
 * NUNCA serialize payload do cofre em resposta, log ou registro de erro.
 *
 * Não há front nesta área: a redação protege apenas a superfície do servidor.
 */
import { ConsoleLogger, type LoggerService } from "@nestjs/common"

// Nota de ambiente: sem builtins `node:*` aqui — `common/logs` entra na cadeia
// de import do filtro/bootstrap, exercitados por specs que rodam em jsdom
// (vitest environment padrão do monorepo). A serialização é própria.

/** Marca única de valor mascarado — estável para testes e leitura humana. */
export const MARCA_REDACTED = "[REDACTED]"

/**
 * Nomes de campo sensíveis (normalizados: minúsculas, sem `_`/`-`/`.`).
 * `chave` NÃO entra: no contexto do cofre é ponteiro/metadata (nome do
 * segredo), não segredo. `credencial_ref`/`chave_ref` idem (ponteiros).
 */
const CAMPOS_SENSIVEIS: ReadonlySet<string> = new Set([
  "valor",
  "valorencrypted",
  "valordecifrado",
  "senha",
  "password",
  "passwd",
  "secret",
  "segredo",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "authorization",
  "apikey",
  "accesskey",
  "secretkey",
  "clientsecret",
  "credential",
  "credenciais",
  "cpfcriptografado",
  "dbpasswordcriptografado",
  "cofreencryptionkey",
  "dbcredentialsencryptionkey",
  "cpfencryptionkey",
  "vitrineintegracoesencryptionkey",
  "privatekey",
  "privkey",
])

/** Comprimento mínimo para registro por-valor (evita mascarar texto comum). */
const MIN_SEGREGISTRO = 6

/** Limite da tabela de segredos conhecidos (FIFO; memória acotelada). */
const MAX_SEGREDOS_REGISTRADOS = 512

const segredosRegistrados = new Set<string>()
const ordemRegistro: string[] = []

/**
 * Registra um valor que o processo manipula como segredo (plaintext do cofre,
 * material de chave). A partir daí nenhuma ocorrência literal dele aparece em
 * log/erro redigido. Valores curtos demais são ignorados (ruidos de mask).
 */
export function registrarSegredoConhecido(valor: string): void {
  if (typeof valor !== "string" || valor.length < MIN_SEGREGISTRO) return
  if (segredosRegistrados.has(valor)) return
  segredosRegistrados.add(valor)
  ordemRegistro.push(valor)
  while (ordemRegistro.length > MAX_SEGREDOS_REGISTRADOS) {
    const antigo = ordemRegistro.shift()
    if (antigo !== undefined) segredosRegistrados.delete(antigo)
  }
  // Variante hex maiúscula/minúscula da mesma string (chaves em hex):
  if (/^[0-9a-f]+$/i.test(valor)) {
    const outra = valor === valor.toLowerCase() ? valor.toUpperCase() : valor.toLowerCase()
    if (outra !== valor && !segredosRegistrados.has(outra)) {
      segredosRegistrados.add(outra)
      ordemRegistro.push(outra)
    }
  }
}

/** Limpa a tabela de segredos por-valor (somente testes). */
export function limparSegredosRegistrados(): void {
  segredosRegistrados.clear()
  ordemRegistro.length = 0
}

function normalizarNome(campo: string): string {
  return campo.toLowerCase().replace(/[^a-z0-9]/g, "")
}

function ehCampoSensivel(campo: string): boolean {
  return CAMPOS_SENSIVEIS.has(normalizarNome(campo))
}

/** Substitui ocorrências literais de segredos registrados. */
function mascararPorValor(texto: string): string {
  let saida = texto
  for (const segredo of segredosRegistrados) {
    if (saida.includes(segredo)) {
      saida = saida.split(segredo).join(MARCA_REDACTED)
    }
  }
  return saida
}

// `"valor": "..."` / `"valor":"x"` (JSON serializado)
const RE_JSON_CAMPO =
  /("(?:[^"\\]|\\.)*")(\s*:\s*)("(?:[^"\\]|\\.)*"|\d+(?:\.\d+)?|true|false|null)/g
// `valor: 'x'` / `senha=x` (util.inspect / key=value)
const RE_KV_CAMPO =
  /\b([A-Za-z_][A-Za-z0-9_.-]*)\s*[:=]\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|(?!\s)[^\s,;}\]]+)/g

/** Redige uma string: campos sensíveis serializados + segredos por valor. */
export function redagirTexto(texto: string): string {
  if (typeof texto !== "string" || texto.length === 0) return texto
  let saida = texto.replace(RE_JSON_CAMPO, (m, campo: string, sep: string) =>
    ehCampoSensivel(campo.slice(1, -1))
      ? `${campo}${sep}"${MARCA_REDACTED}"`
      : m,
  )
  saida = saida.replace(RE_KV_CAMPO, (m, chave: string) =>
    ehCampoSensivel(chave) ? `${chave}=${MARCA_REDACTED}` : m,
  )
  // hex/base64 nus de chaves de 32 bytes em texto livre (64 hex seguidos)
  saida = saida.replace(/\b[0-9a-f]{64}\b/gi, (hex) =>
    segredosRegistrados.has(hex) || segredosRegistrados.has(hex.toLowerCase())
      ? MARCA_REDACTED
      : hex,
  )
  return mascararPorValor(saida)
}

/**
 * Redige um valor arbitrário (objeto/erro/array) para uso seguro em log,
 * resposta de erro ou registro de tarefa: estrutura preservada, campos
 * sensíveis mascarados; `Error` vira descrição textual já redigida.
 */
export function redagirValor(valor: unknown, profundidade = 0): unknown {
  if (valor === null || valor === undefined) return valor
  if (typeof valor === "string") return redagirTexto(valor)
  if (typeof valor === "number" || typeof valor === "boolean") return valor
  if (valor instanceof Error) {
    const descricao = valor.stack ?? `${valor.name}: ${valor.message}`
    return { name: valor.name, message: redagirTexto(valor.message), stack: redagirTexto(descricao) }
  }
  if (profundidade > 6) return MARCA_REDACTED
  if (Array.isArray(valor)) return valor.map((item) => redagirValor(item, profundidade + 1))
  if (typeof valor === "object") {
    const saida: Record<string, unknown> = {}
    for (const [chave, item] of Object.entries(valor as Record<string, unknown>)) {
      saida[chave] = ehCampoSensivel(chave) ? MARCA_REDACTED : redagirValor(item, profundidade + 1)
    }
    return saida
  }
  return redagirTexto(String(valor))
}

/** Serializa para linha de log um valor já redigido (JSON; fallback String). */
function textoDoValor(valor: unknown): string {
  try {
    const json = JSON.stringify(valor)
    return json !== undefined ? json : String(valor)
  } catch {
    return String(valor)
  }
}

/** Serializa qualquer argumento para linha de log já redigida. */
function fragmentoSeguro(arg: unknown): string {
  if (typeof arg === "string") return redagirTexto(arg)
  return textoDoValor(redagirValor(arg))
}

/**
 * LoggerService global com redação — embrulha um destino (default
 * ConsoleLogger). Todo texto que sai daqui passou por `redagirTexto`.
 */
export class RedactingLogger implements LoggerService {
  private readonly destino: LoggerService

  constructor(destino: LoggerService = new ConsoleLogger()) {
    this.destino = destino
  }

  log(message: unknown, ...optional: unknown[]): void {
    this.encaminhar("log", message, optional)
  }
  error(message: unknown, ...optional: unknown[]): void {
    this.encaminhar("error", message, optional)
  }
  warn(message: unknown, ...optional: unknown[]): void {
    this.encaminhar("warn", message, optional)
  }
  debug?(message: unknown, ...optional: unknown[]): void {
    this.encaminhar("debug", message, optional)
  }
  verbose?(message: unknown, ...optional: unknown[]): void {
    this.encaminhar("verbose", message, optional)
  }

  private encaminhar(nivel: string, message: unknown, optional: unknown[]): void {
    const texto = fragmentoSeguro(message)
    const extras = optional.map((item) => fragmentoSeguro(item))
    const fn = (this.destino as unknown as Record<string, unknown>)[nivel]
    if (typeof fn === "function") {
      (fn as (m: string, ...o: string[]) => void).call(this.destino, texto, ...extras)
    } else {
      this.destino.log(texto, ...extras)
    }
  }
}
