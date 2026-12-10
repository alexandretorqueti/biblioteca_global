/**
 * Contrato do gerador de personalidades da Vitrine IA (macro #10, posição
 * 5/11 — subtarefa 1). REQ-F-022, REQ-F-023, REQ-I-003.
 *
 * Zod-first: são a forma EXATA do JSON de request e response do agente
 * "Definição da Personalidade" — serviço interno contract-first que gera
 * identidade, tom, regras e transbordo de cada agente provisionado
 * (ESPECIFICACAO §Integrações/§RF-22/§RF-23). O agente provedor é
 * selecionável por configuração (RF-22): este arquivo NÃO conhece provedor,
 * endpoint ou prompt — apenas o contrato que qualquer provedor escolhido
 * deve respeitar.
 *
 * O response v1 é o formato de dados gravado pelo pipeline em
 * `agentes_provisionados.personalidade` (json, "contrato de personalidade
 * do agente — JSON versionado pelo pipeline", schema.ts). Nesta subtarefa
 * não há escrita em banco; a compatibilidade é de FORMATO.
 *
 * Versionamento (RF-23):
 * - `contratoVersao` é discriminador literal no request E no response;
 * - `parsePersonalidadeResponseV1(raw)` valida antes de aplicar e NUNCA
 *   lança `ZodError` crua nem devolve `any` — fora do contrato, sempre
 *   `PersonalidadeContratoError` (código, versões esperada/recebida,
 *   problemas e causa Zod);
 * - versão desconhecida/futura é rejeitada com erro tipado (falha limpa —
 *   robustez ESPECIFICACAO §não-funcionais: resposta fora do contrato
 *   gera retry/falha, nunca agente mal-configurado).
 *
 * Limites e estilo espelham `forjador.ts` (precedente de contrato de agente
 * com material + correlationId de idempotência), sem importar nem alterar
 * aquele módulo.
 */
import { z, type ZodIssue } from "zod"
import { VITRINE_NOME_AGENTE_MAX, VITRINE_TEXTO_LIVRE_MAX_CHARS } from "./vitrine-pedidos"

/** Versão atual do contrato do gerador de personalidades. */
export const VITRINE_PERSONALIDADE_CONTRATO_VERSAO = 1

/** Limite mínimo de caracteres da descrição do negócio. */
export const VITRINE_PERSONALIDADE_DESCRICAO_MIN = 10

/** Limite máximo de caracteres da descrição do negócio. */
export const VITRINE_PERSONALIDADE_DESCRICAO_MAX = 5000

/** Máximo de caracteres do nome do negócio (espelha pedidos.nome_negocio). */
export const VITRINE_PERSONALIDADE_NOME_NEGOCIO_MAX = 160

/** Máximo de arquivos enviados como material da personalidade. */
export const VITRINE_PERSONALIDADE_ARQUIVOS_MAX = 10

/** Máximo de bytes (UTF-8) do conteúdo de cada arquivo do material. */
export const VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES = 256 * 1024

/** Máximo de caracteres do nome de arquivo do material. */
export const VITRINE_PERSONALIDADE_ARQUIVO_NOME_MAX = 200

/** Máximo de caracteres da chave de idempotência/retomada. */
export const VITRINE_PERSONALIDADE_CORRELATION_ID_MAX = 100

/** Máximo de regras de conduta no response. */
export const VITRINE_PERSONALIDADE_REGRAS_MAX = 30

/** Máximo de traços de identidade no response. */
export const VITRINE_PERSONALIDADE_TRACOS_MAX = 12

/** Máximo de termos de vocabulário preferencial no response. */
export const VITRINE_PERSONALIDADE_VOCABULARIO_MAX = 20

/** Máximo de condições de transbordo no response. */
export const VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX = 10

/** Arquivo de material enviado ao gerador (conteúdo em texto; limite em bytes UTF-8). */
export const personalidadeArquivoSchema = z
  .object({
    nome: z.string().trim().min(1).max(VITRINE_PERSONALIDADE_ARQUIVO_NOME_MAX),
    conteudo: z
      .string()
      .min(1)
      .max(VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES, {
        message: "conteúdo excede o limite de bytes",
      })
      .refine((valor) => utf8ByteLength(valor) <= VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES, {
        message: "conteúdo excede o limite de bytes",
      }),
  })
  .strict()

export type PersonalidadeArquivo = z.infer<typeof personalidadeArquivoSchema>

/**
 * Request v1 do gerador — dados do negócio + material de conhecimento +
 * chave de idempotência. Estrito: chave fora do contrato reprova; o campo
 * de versão é literal (contrato anterior/seguinte não passa).
 */
export const personalidadeRequestV1Schema = z
  .object({
    /** Discriminador de versão do contrato de request. */
    contratoVersao: z.literal(VITRINE_PERSONALIDADE_CONTRATO_VERSAO, {
      error: `contratoVersao do request deve ser ${VITRINE_PERSONALIDADE_CONTRATO_VERSAO}`,
    }),
    nomeNegocio: z
      .string()
      .trim()
      .min(1, "Informe o nome do negócio")
      .max(VITRINE_PERSONALIDADE_NOME_NEGOCIO_MAX),
    /**
     * Nome do agente escolhido pelo cliente (task-p16-1254) — opcional para
     * compatibilidade com pedidos legados sem nome; mesmo teto de
     * `pedidos.nome_agente` (`VITRINE_NOME_AGENTE_MAX`, 60). Quando presente,
     * o provedor deve usá-lo como nome da identidade e o provisionamento o
     * impõe deterministicamente nos arquivos de contexto.
     */
    nomeAgente: z.string().trim().max(VITRINE_NOME_AGENTE_MAX).optional(),
    /** Descrição do negócio — insumo principal da personalidade. */
    descricaoNegocio: z
      .string()
      .trim()
      .min(VITRINE_PERSONALIDADE_DESCRICAO_MIN)
      .max(VITRINE_PERSONALIDADE_DESCRICAO_MAX),
    /** Texto livre do cliente (mesmo limite do formulário de pedido). */
    textoLivre: z.string().trim().max(VITRINE_TEXTO_LIVRE_MAX_CHARS).optional(),
    /** Material complementar (máx. 10 arquivos de até 256 KiB). */
    arquivos: z
      .array(personalidadeArquivoSchema)
      .max(VITRINE_PERSONALIDADE_ARQUIVOS_MAX)
      .optional(),
    /** Chave de idempotência/retomada em caso de falha (RF-23). */
    correlationId: z
      .string()
      .trim()
      .min(1)
      .max(VITRINE_PERSONALIDADE_CORRELATION_ID_MAX)
      .optional(),
  })
  .strict()

export type PersonalidadeRequestV1 = z.infer<typeof personalidadeRequestV1Schema>

/** Identidade do agente: quem ele é e para que existe. */
export const personalidadeIdentidadeSchema = z
  .object({
    nome: z.string().trim().min(1).max(120),
    papel: z.string().trim().min(1).max(300),
    missao: z.string().trim().min(1).max(1000),
    tracos: z
      .array(z.string().trim().min(1).max(120))
      .min(1)
      .max(VITRINE_PERSONALIDADE_TRACOS_MAX),
  })
  .strict()

export type PersonalidadeIdentidade = z.infer<typeof personalidadeIdentidadeSchema>

/** Tom de voz do agente: como ele fala. */
export const personalidadeTomSchema = z
  .object({
    estilo: z.string().trim().min(1).max(500),
    formalidade: z.enum(["informal", "neutro", "formal"]),
    vocabulario: z
      .array(z.string().trim().min(1).max(120))
      .max(VITRINE_PERSONALIDADE_VOCABULARIO_MAX),
    usarEmojis: z.boolean(),
  })
  .strict()

export type PersonalidadeTom = z.infer<typeof personalidadeTomSchema>

/** Regra de conduta: diante de uma situação, o agente age assim. */
export const personalidadeRegraSchema = z
  .object({
    situacao: z.string().trim().min(1).max(500),
    acao: z.string().trim().min(1).max(1000),
  })
  .strict()

export type PersonalidadeRegra = z.infer<typeof personalidadeRegraSchema>

/** Política de transbordo para atendimento humano gerada com a personalidade. */
export const personalidadeTransbordoSchema = z
  .object({
    ativo: z.boolean(),
    condicoes: z
      .array(z.string().trim().min(1).max(500))
      .max(VITRINE_PERSONALIDADE_CONDICOES_TRANSBORDO_MAX),
    mensagem: z.string().trim().min(1).max(1000),
  })
  .strict()

export type PersonalidadeTransbordo = z.infer<typeof personalidadeTransbordoSchema>

/**
 * Response v1 do gerador — exatamente o JSON versionado que o pipeline
 * armazena em `agentes_provisionados.personalidade` (compatibilidade de
 * formato; escrita é de responsabilidade das subtarefas de provisionamento).
 */
export const personalidadeResponseV1Schema = z
  .object({
    /** Discriminador de versão do contrato de response. */
    contratoVersao: z.literal(VITRINE_PERSONALIDADE_CONTRATO_VERSAO, {
      error: `contratoVersao do response deve ser ${VITRINE_PERSONALIDADE_CONTRATO_VERSAO}`,
    }),
    identidade: personalidadeIdentidadeSchema,
    tom: personalidadeTomSchema,
    regras: z
      .array(personalidadeRegraSchema)
      .min(1)
      .max(VITRINE_PERSONALIDADE_REGRAS_MAX),
    transbordo: personalidadeTransbordoSchema,
    /** Eco opcional da chave de idempotência do request. */
    correlationId: z
      .string()
      .trim()
      .min(1)
      .max(VITRINE_PERSONALIDADE_CORRELATION_ID_MAX)
      .optional(),
    /** Carimbo de geração (string opaca; formato fica com o provedor). */
    geradoEm: z.string().trim().min(1).max(64).optional(),
  })
  .strict()

export type PersonalidadeResponseV1 = z.infer<typeof personalidadeResponseV1Schema>

/** Classificação do motivo de rejeição pela barreira de contrato. */
export type PersonalidadeContratoCodigo =
  | "json_invalido"
  | "versao_desconhecida"
  | "contrato_invalido"

/**
 * Erro tipado do contrato de personalidade — ÚNICO tipo de falha que
 * `parsePersonalidadeResponseV1` lança para o consumidor (nunca `ZodError`
 * crua). Carrega código, versões esperada/recebida, problemas estruturais
 * e a causa Zod quando houve validação de forma.
 */
export class PersonalidadeContratoError extends Error {
  readonly codigo: PersonalidadeContratoCodigo
  readonly versaoEsperada: number
  readonly versaoRecebida: unknown
  readonly problemas: readonly ZodIssue[]

  constructor(params: {
    codigo: PersonalidadeContratoCodigo
    mensagem: string
    versaoEsperada: number
    versaoRecebida?: unknown
    problemas?: readonly ZodIssue[]
    causa?: unknown
  }) {
    super(params.mensagem, { cause: params.causa })
    this.name = "PersonalidadeContratoError"
    this.codigo = params.codigo
    this.versaoEsperada = params.versaoEsperada
    this.versaoRecebida = params.versaoRecebida
    this.problemas = params.problemas ?? []
  }
}

/**
 * Barreira de contrato do response v1 (RF-23: "validado antes de aplicar").
 * Aceita objeto ou string JSON. Rejeita:
 * - JSON malformado → `json_invalido` (causa: SyntaxError);
 * - `contratoVersao` presente e diferente da suportada (passada ou futura)
 *   → `versao_desconhecida` com a versão recebida;
 * - qualquer outra resposta fora da forma estrita → `contrato_invalido`
 *   com os problemas Zod (a `ZodError` original fica em `cause`, nunca é
 *   propagada crua).
 */
export function parsePersonalidadeResponseV1(raw: unknown): PersonalidadeResponseV1 {
  let candidato = raw

  if (typeof candidato === "string") {
    try {
      candidato = JSON.parse(candidato)
    } catch (erro) {
      throw new PersonalidadeContratoError({
        codigo: "json_invalido",
        mensagem: "Resposta do gerador de personalidades não é JSON válido",
        versaoEsperada: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
        versaoRecebida: undefined,
        causa: erro,
      })
    }
  }

  let versaoRecebida: unknown
  if (typeof candidato === "object" && candidato !== null && !Array.isArray(candidato)) {
    const registro = candidato as Record<string, unknown>
    if ("contratoVersao" in registro) {
      versaoRecebida = registro["contratoVersao"]
      if (versaoRecebida !== VITRINE_PERSONALIDADE_CONTRATO_VERSAO) {
        throw new PersonalidadeContratoError({
          codigo: "versao_desconhecida",
          mensagem: `Versão do contrato de personalidade não suportada: esperada ${VITRINE_PERSONALIDADE_CONTRATO_VERSAO}, recebida ${String(versaoRecebida)}`,
          versaoEsperada: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
          versaoRecebida,
        })
      }
    }
  }

  const resultado = personalidadeResponseV1Schema.safeParse(candidato)
  if (!resultado.success) {
    throw new PersonalidadeContratoError({
      codigo: "contrato_invalido",
      mensagem: "Resposta do gerador de personalidades fora do contrato v1",
      versaoEsperada: VITRINE_PERSONALIDADE_CONTRATO_VERSAO,
      versaoRecebida,
      problemas: resultado.error.issues,
      causa: resultado.error,
    })
  }
  return resultado.data
}

/**
 * Comprimento em bytes UTF-8 — o limite de material é medido em bytes, não
 * em caracteres UTF-16. Implementação pura (sem TextEncoder/Buffer) para
 * manter `packages/shared` agnóstico de ambiente (lib ES2022, browser e Node).
 */
function utf8ByteLength(valor: string): number {
  let bytes = 0
  for (const caractere of valor) {
    const codePoint = caractere.codePointAt(0) ?? 0
    if (codePoint <= 0x7f) bytes += 1
    else if (codePoint <= 0x7ff) bytes += 2
    else if (codePoint <= 0xffff) bytes += 3
    else bytes += 4
  }
  return bytes
}
