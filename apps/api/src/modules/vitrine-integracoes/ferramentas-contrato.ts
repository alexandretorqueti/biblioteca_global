/**
 * Contrato versionado da descrição de tool dinâmica (macro #10, posição
 * 9/11 — subtarefa 2; REQ-F-026, REQ-I-005, REQ-NF-002).
 *
 * Estilo contract-first espelhando `vitrine-personalidade` (RF-23):
 * - `contratoVersao` é discriminador literal CARIMBADO por quem monta
 *   (`montarFerramentas`), nunca pelo chamador;
 * - todos os objetos são `.strict()` — campo extra, ausente ou malformado é
 *   rejeitado no parse; não existe campo de credencial no contrato, e a
 *   rigidez estrutural impede acrescentar um por fora (REQ-NF-002:
 *   `credenciaisCifradas` NÃO TEM PARA ONDE ESCORRER num manifesto);
 * - `metodo` é `z.literal("GET")` — expor método de escrita é
 *   estruturalmente impossível, não apenas validado em runtime;
 * - `headersNaoSensiveis` rejeita NOMES sensíveis (authorization, cookie,
 *   token, secret…) no próprio parse: um cabeçalho de autenticação jamais
 *   entra na descrição pública da tool;
 * - `entradaSchema` é o schema de parâmetros/consulta da tool — derivado dos
 *   dados cadastrados de `integracoes_externas` (NÃO é coluna nova).
 *
 * `parseManifestoFerramentasV1` nunca lança `ZodError` crua nem devolve
 * `any`: fora do contrato, sempre `FerramentasContratoError` (código,
 * versões esperada/recebida, problemas e causa Zod) — espelho de
 * `parsePersonalidadeResponseV1`.
 */
import { z, type ZodIssue } from "zod"

/** Versão atual do contrato de ferramentas de integração. */
export const VITRINE_FERRAMENTAS_CONTRATO_VERSAO = 1

/**
 * Palavras-chave (após normalização minúscula alfanumérica) que tornam um
 * cabeçalho SENSÍVEL por nome. A checagem é por contenção deliberadamente
 * ampla: na dúvida, o cabeçalho NÃO é exposto (a tool funciona sem ele — o
 * executor aplica os cabeçalhos de autenticação internamente).
 */
export const PALAVRAS_CABECALHO_SENSIVEL = [
  "authorization",
  "proxyauthorization",
  "cookie",
  "apikey",
  "token",
  "secret",
  "password",
  "credential",
  "credencial",
  "senha",
  "bearer",
  "signature",
  "auth",
] as const

/** Normaliza nome de cabeçalho para comparação (minúsculo, só alfanumérico). */
export function normalizarNomeCabecalho(nome: string): string {
  return nome.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/** Nome de cabeçalho sensível (jamais exposto em tool nem em TOOLS.md)? */
export function ehCabecalhoSensivel(nome: string): boolean {
  const normalizado = normalizarNomeCabecalho(nome)
  return PALAVRAS_CABECALHO_SENSIVEL.some((palavra) => normalizado.includes(palavra))
}

/** Parâmetro de entrada da tool (derivado dos dados cadastrados). */
export const parametroEntradaV1Schema = z
  .object({
    nome: z.string().trim().min(1).max(100),
    tipo: z.enum(["string", "number", "integer", "boolean"]),
    obrigatorio: z.boolean(),
    descricao: z.string().min(1).max(300).optional(),
  })
  .strict()
export type ParametroEntradaV1 = z.infer<typeof parametroEntradaV1Schema>

/**
 * Schema de parâmetros/consulta da tool. Fase 1 é somente-leitura: o único
 * formato é `query` (parâmetros de consulta/path da URL); corpo de requisição
 * não tem representação possível neste contrato.
 */
export const entradaFerramentaV1Schema = z
  .object({
    formato: z.literal("query"),
    parametros: z.array(parametroEntradaV1Schema).max(50),
  })
  .strict()
export type EntradaFerramentaV1 = z.infer<typeof entradaFerramentaV1Schema>

/**
 * Cabeçalhos FIXOS não sensíveis da integração (o que pode ser mostrado na
 * descrição da tool). Nomes sensíveis são rejeitados pelo parse — a
 * autenticação fica no executor, nunca aqui.
 */
export const headersNaoSensiveisSchema = z
  .record(z.string().trim().min(1).max(200), z.string().max(500))
  .superRefine((headers, ctx) => {
    for (const nome of Object.keys(headers)) {
      if (ehCabecalhoSensivel(nome)) {
        ctx.addIssue({
          code: "custom",
          message: `cabeçalho "${nome}" é sensível e não pode ser exposto na tool`,
          path: [nome],
        })
      }
    }
  })
export type HeadersNaoSensiveis = z.infer<typeof headersNaoSensiveisSchema>

/** URL da tool — absoluta e apenas http/https (zod 4 `.url()` aceitaria ftp/javascript, daí o refine). */
const urlBaseSchema = z
  .string()
  .url()
  .max(300)
  .refine((valor) => {
    try {
      const protocolo = new URL(valor).protocol
      return protocolo === "http:" || protocolo === "https:"
    } catch {
      return false
    }
  }, "urlBase deve usar http ou https")

/** Descrição versionada de UMA tool dinâmica derivada de uma integração. */
export const ferramentaIntegracaoV1Schema = z
  .object({
    /** Discriminador de versão — carimbado por `montarFerramentas`. */
    contratoVersao: z.literal(VITRINE_FERRAMENTAS_CONTRATO_VERSAO),
    /** Identificador estável derivado de nome+id (slug de chamada). */
    slug: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "slug deve ser kebab-case [a-z0-9-]")
      .max(160),
    nome: z.string().trim().min(1).max(120),
    descricao: z.string().trim().min(1).max(500),
    urlBase: urlBaseSchema,
    /** Somente leitura POR CONSTRUÇÃO: único valor possível é GET. */
    metodo: z.literal("GET"),
    headersNaoSensiveis: headersNaoSensiveisSchema,
    /** `null` = sem limite configurado (cadastro: inteiro >= 1). */
    limiteRequisicoesMinuto: z.number().int().min(1).nullable(),
    entradaSchema: entradaFerramentaV1Schema,
  })
  .strict()
export type FerramentaIntegracaoV1 = z.infer<typeof ferramentaIntegracaoV1Schema>

/** Manifesto de ferramentas de um cliente/pedido (resolvido por chamada). */
export const manifestoFerramentasV1Schema = z
  .object({
    contratoVersao: z.literal(VITRINE_FERRAMENTAS_CONTRATO_VERSAO),
    ferramentas: z.array(ferramentaIntegracaoV1Schema),
  })
  .strict()
export type ManifestoFerramentasV1 = z.infer<typeof manifestoFerramentasV1Schema>

/** Códigos de falha do contrato de ferramentas (espelho de personalidade). */
export type FerramentasContratoCodigo = "versao_invalida" | "contrato_violado"

/**
 * Falha tipada do contrato — a mensagem NUNCA contém material sensível
 * (valores de credenciais, ciphertext); `causa` guarda o erro original.
 */
export class FerramentasContratoError extends Error {
  readonly codigo: FerramentasContratoCodigo
  readonly versaoEsperada: number
  readonly versaoRecebida: unknown
  readonly problemas: readonly ZodIssue[]

  constructor(params: {
    codigo: FerramentasContratoCodigo
    mensagem: string
    versaoEsperada: number
    versaoRecebida?: unknown
    problemas?: readonly ZodIssue[]
    causa?: unknown
  }) {
    super(params.mensagem, { cause: params.causa })
    this.name = "FerramentasContratoError"
    this.codigo = params.codigo
    this.versaoEsperada = params.versaoEsperada
    this.versaoRecebida = params.versaoRecebida
    this.problemas = params.problemas ?? []
  }
}

/**
 * Parse strict do manifesto: versão divergente → `versao_invalida`; fora da
 * forma (extra/ausente/malformado) → `contrato_violado` com problemas
 * nomeados. Nunca lança `ZodError` crua; nunca devolve `any`.
 */
export function parseManifestoFerramentasV1(raw: unknown): ManifestoFerramentasV1 {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new FerramentasContratoError({
      codigo: "contrato_violado",
      mensagem: "Manifesto de ferramentas fora do contrato: espera-se um objeto JSON",
      versaoEsperada: VITRINE_FERRAMENTAS_CONTRATO_VERSAO,
    })
  }
  const versaoRecebida = (raw as { contratoVersao?: unknown }).contratoVersao
  if (versaoRecebida !== VITRINE_FERRAMENTAS_CONTRATO_VERSAO) {
    throw new FerramentasContratoError({
      codigo: "versao_invalida",
      mensagem:
        `Versão de contrato de ferramentas incompatível: esperada ` +
        `"${String(VITRINE_FERRAMENTAS_CONTRATO_VERSAO)}", recebida "${String(versaoRecebida)}"`,
      versaoEsperada: VITRINE_FERRAMENTAS_CONTRATO_VERSAO,
      versaoRecebida,
    })
  }
  const resultado = manifestoFerramentasV1Schema.safeParse(raw)
  if (!resultado.success) {
    throw new FerramentasContratoError({
      codigo: "contrato_violado",
      mensagem: "Manifesto de ferramentas fora do contrato v1",
      versaoEsperada: VITRINE_FERRAMENTAS_CONTRATO_VERSAO,
      versaoRecebida,
      problemas: resultado.error.issues,
      causa: resultado.error,
    })
  }
  return resultado.data
}
