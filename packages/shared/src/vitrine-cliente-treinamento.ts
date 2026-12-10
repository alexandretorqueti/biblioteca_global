/**
 * Contratos do ambiente administrativo do CLIENTE da vitrine — tela
 * «Treinamento» (tarefa "Ambiente Administrativo do Cliente", subtarefa 5;
 * backend na subtarefa 4). Zod-first: são a forma EXATA de
 *   GET  /api/vitrine/cliente/treinamentos            (lista dos meus itens)
 *   POST /api/vitrine/cliente/treinamentos            (texto livre, JSON)
 *   POST /api/vitrine/cliente/treinamentos/upload     (um arquivo .txt)
 *   POST /api/vitrine/cliente/treinamentos/sincronizar (retry agradado)
 *
 * Regras (espelho do serviço `vitrine-cliente-treinamento.service.ts`):
 * - o destinatário é sempre o `sub` do token + escopo do projeto; NENHUM
 *   `pedidoId`/e-mail sai do cliente — o corpo do POST texto carrega apenas
 *   `conteudo` (`.strict()`: campos extras são rejeitados antes de sair);
 * - `tipoConteudo`/`statusSync` espelham os enums da tabela
 *   `treinamentos_cliente` (schema.ts do projeto vitrine);
 * - a resposta de qualquer mutação é a lista completa (`itens`), sempre
 *   validada antes de chegar à UI — desvio de forma vira erro explícito no
 *   api-client, nunca dado inventado.
 */
import { z } from "zod"
import { VITRINE_TEXTO_LIVRE_MAX_CHARS } from "./vitrine-pedidos"

/** Conteúdo de um treinamento: texto livre ou arquivo .txt (whitelist). */
export const vitrineTreinamentoTipoConteudoSchema = z.enum([
  "texto_livre",
  "txt",
])
export type VitrineTreinamentoTipoConteudo = z.infer<
  typeof vitrineTreinamentoTipoConteudoSchema
>

/** Estado da recomposição dos arquivos do agente para o item. */
export const vitrineTreinamentoStatusSyncSchema = z.enum([
  "pendente",
  "sincronizado",
  "falha",
])
export type VitrineTreinamentoStatusSync = z.infer<
  typeof vitrineTreinamentoStatusSyncSchema
>

/** Item projetado para o cliente (conteúdo incluído — é dado do próprio cliente). */
export const vitrineClienteTreinamentoItemSchema = z
  .object({
    id: z.number().int(),
    pedidoId: z.number().int(),
    tipoConteudo: vitrineTreinamentoTipoConteudoSchema,
    conteudo: z.string(),
    nomeOriginal: z.string().nullable(),
    statusSync: vitrineTreinamentoStatusSyncSchema,
    createdAt: z.string(),
  })
  .strict()
export type VitrineClienteTreinamentoItem = z.infer<
  typeof vitrineClienteTreinamentoItemSchema
>

/** Resposta das quatro rotas: a lista completa dos meus treinamentos. */
export const vitrineClienteTreinamentoRespostaSchema = z
  .object({
    itens: z.array(vitrineClienteTreinamentoItemSchema),
  })
  .strict()
export type VitrineClienteTreinamentoResposta = z.infer<
  typeof vitrineClienteTreinamentoRespostaSchema
>

/**
 * Corpo de POST /api/vitrine/cliente/treinamentos — único campo `conteudo`.
 * Non-empty e limite espelhando o backend (`MAX_CARACTERES_TEXTO_LIVRE`); a
 * autoridade continua server-side.
 */
export const vitrineClienteTreinamentoTextoRequestSchema = z
  .object({
    conteudo: z
      .string()
      .trim()
      .min(1, "O treinamento não pode ser texto vazio.")
      .max(
        VITRINE_TEXTO_LIVRE_MAX_CHARS,
        `Texto excede o máximo de ${VITRINE_TEXTO_LIVRE_MAX_CHARS} caracteres.`,
      ),
  })
  // `.strict()` barra `pedidoId` e qualquer outra chave: nenhum
  // identificador de pedido sai do cliente — o escopo vem do token.
  .strict()
export type VitrineClienteTreinamentoTextoRequest = z.infer<
  typeof vitrineClienteTreinamentoTextoRequestSchema
>

// ----------------------------------------------------------------------------
// Identidade da IA na tela «Treinamento» (tarefa "Melhorias no chat do
// atendente virtual", subtarefa 1) — nome + foto que o cliente configura para
// o próprio agente. A foto é enviada como data URL base64 já pós-crop; a
// autoridade final (tamanho/MIME) continua server-side, mas o contrato shared
// fixa os limites para que front e back discordem cedo, em tipos.
// ----------------------------------------------------------------------------

/** MIMEs finais aceitos para a foto da IA (após recodificação do crop). */
export const vitrineFotoIaMimeSchema = z.enum([
  "image/png",
  "image/jpeg",
  "image/webp",
])
export type VitrineFotoIaMime = z.infer<typeof vitrineFotoIaMimeSchema>

/** Lista dos MIMEs finais aceitos (mesma fonte do enum acima). */
export const VITRINE_FOTO_IA_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const

/** Tamanho máximo da foto da IA: 2 MB após o recorte (bytes decodificados). */
export const VITRINE_FOTO_IA_MAX_BYTES = 2 * 1024 * 1024

/**
 * Data URL base64 de imagem permitida: prefixo `data:image/(png|jpeg|webp);
 * base64,` + corpo base64 não-vazio. Serve de trip-wire sintático no contrato;
 * a conferência de bytes/MIME reais é do backend.
 */
export const VITRINE_FOTO_IA_DATA_URL_REGEX =
  /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/

/**
 * Identidade atual da IA projetada para o cliente na tela «Treinamento»
 * (nome + foto). `null` em qualquer campo = não configurado (a UI mantém o
 * padrão); a fonte é `pedidos.nome_agente`/`pedidos.foto_ia`.
 */
export const vitrineClienteIaSchema = z
  .object({
    nomeAgente: z.string().nullable(),
    fotoDataUrl: z.string().nullable(),
  })
  .strict()
export type VitrineClienteIa = z.infer<typeof vitrineClienteIaSchema>
