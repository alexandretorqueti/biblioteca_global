/**
 * Espelho dos contratos do OpenClaw Console (Vitrine IA — macro #10,
 * posição 7/11 — subtarefa 1).
 *
 * VERIFICADO contra `openclaw-console/packages/contracts/src/index.ts`
 * (CreateAgentRequestSchema, AgentsResponseSchema/AgentSchema,
 * UpdateAgentContextFilesRequestSchema, UpdateAgentContextFilesResponseSchema
 * e AgentContextFileNameSchema). Este monorepo não depende do repositório
 * do console — a API fala com ele por HTTP — então o espelho vive aqui e é
 * usado como:
 *  1. barreira local ANTES do HTTP (rejeitar entrada fora do contrato sem
 *     tocar a rede), e
 *  2. parse das respostas (falha barulhenta se o console desviar do
 *     contrato, em vez de derivação silenciosa).
 *
 * Se o contrato do console mudar, este espelho e os testes mudam junto.
 */
import { z } from "zod"

const nonEmpty = z.string().trim().min(1)

/**
 * AgentContextFileNameSchema — os ÚNICOS nomes de arquivo de contexto
 * aceitos pelo console em PUT /api/agents/:agentId/files.
 */
export const agenteContextoArquivoNomeSchema = z.enum([
  "AGENTS.md",
  "SOUL.md",
  "TOOLS.md",
  "IDENTITY.md",
  "USER.md",
  "HEARTBEAT.md",
  "BOOTSTRAP.md",
  "MEMORY.md",
])
export type AgenteContextoArquivoNome = z.infer<typeof agenteContextoArquivoNomeSchema>

/** Limite de caracteres por arquivo de contexto (contrato do console: 1.000.000). */
export const ARQUIVO_CONTEXTO_MAX = 1_000_000

/** Limite de arquivos por chamada de PUT /api/agents/:agentId/files (contrato do console). */
export const ARQUIVOS_CONTEXTO_MAX = 8

/**
 * CriarAgenteRequestSchema — corpo EXATO de POST /api/agents (strict;
 * campos extras são rejeitados pelo console).
 */
export const criarAgenteRequestSchema = z
  .object({
    name: nonEmpty.max(120),
    workspace: nonEmpty.max(1000),
    model: z.string().trim().min(1).max(300).optional(),
    emoji: z.string().max(32).optional(),
    avatar: z.string().max(500_000).optional(),
  })
  .strict()
export type CriarAgenteRequest = z.infer<typeof criarAgenteRequestSchema>

/** AgentMutationResponseSchema — resposta de POST /api/agents. */
export const criarAgenteRespostaSchema = z
  .object({ ok: z.literal(true), agentId: nonEmpty })
  .strict()
export type CriarAgenteResposta = z.infer<typeof criarAgenteRespostaSchema>

/** AgentSchema — o agente como o console lista (strict). */
const agenteSchema = z
  .object({
    id: nonEmpty,
    name: nonEmpty,
    role: z.string().optional(),
    emoji: z.string().optional(),
    avatar: z.string().optional(),
    model: z.string().optional(),
    workspace: z.string().optional(),
    status: z.enum(["online", "busy", "offline", "unknown"]).default("unknown"),
    isDefault: z.boolean().default(false),
  })
  .strict()

/** AgentsResponseSchema — resposta de GET /api/agents. */
export const agentesListagemRespostaSchema = z
  .object({
    agents: z.array(agenteSchema),
    defaultAgentId: z.string().optional(),
    mainSessionKey: z.string().optional(),
  })
  .strict()
export type AgentesListagemResposta = z.infer<typeof agentesListagemRespostaSchema>

/** Arquivo de contexto do request (name + content, strict). */
export const arquivoContextoSchema = z
  .object({ name: agenteContextoArquivoNomeSchema, content: z.string().max(ARQUIVO_CONTEXTO_MAX) })
  .strict()
export type ArquivoContexto = z.infer<typeof arquivoContextoSchema>

/** Arquivos do request: 1..8, cada um com nome do enum e content até o limite. */
export type ArquivosContexto = z.infer<typeof arquivosContextoRequestSchema>["files"]

/**
 * UpdateAgentContextFilesRequestSchema — o que viaja em
 * PUT /api/agents/:agentId/files. A rota do console injeta o `agentId` do
 * parâmetro de URL (o próprio client do console envia só `{ files }`), por
 * isso o espelho cobre o corpo que NÓS enviamos: apenas `files`.
 */
export const arquivosContextoRequestSchema = z
  .object({ files: z.array(arquivoContextoSchema).min(1).max(ARQUIVOS_CONTEXTO_MAX) })
  .strict()

/** AgentContextFileSchema — arquivo listado na resposta de arquivos. */
const arquivoContextoRespostaSchema = z
  .object({
    name: agenteContextoArquivoNomeSchema,
    missing: z.boolean(),
    size: z.number().int().nonnegative().optional(),
    updatedAtMs: z.number().int().nonnegative().optional(),
    content: z.string().optional(),
  })
  .strict()

/** UpdateAgentContextFilesResponseSchema — resposta de PUT .../files. */
export const arquivosContextoRespostaSchema = z
  .object({
    ok: z.literal(true),
    agentId: nonEmpty,
    workspace: nonEmpty,
    files: z.array(arquivoContextoRespostaSchema),
  })
  .strict()
export type ArquivosContextoResposta = z.infer<typeof arquivosContextoRespostaSchema>

/**
 * AgentContextFilesResponseSchema — resposta de GET /api/agents/:agentId/files
 * (VERIFICADO contra `openclaw-console/packages/contracts/src/index.ts`:
 * `{ agentId, workspace, files }` strict, sem `ok`; `content` presente quando
 * o arquivo existe). Espelho usado pela leitura de suspensão/reativação da
 * inadimplência (tarefa 1268/S6 — R5): é a operação que consulta o estado
 * real do agente antes de escrever — nenhuma exclusão existe no contrato.
 */
export const arquivosContextoLeituraRespostaSchema = z
  .object({
    agentId: nonEmpty,
    workspace: nonEmpty,
    files: z.array(arquivoContextoRespostaSchema),
  })
  .strict()
export type ArquivosContextoLeituraResposta = z.infer<
  typeof arquivosContextoLeituraRespostaSchema
>

/**
 * Código de erro do console para workspace fora da raiz do gateway. O
 * console mapeia códigos desconhecidos para HTTP 500, então
 * INVALID_WORKSPACE_PATH chega com status 500 — e ainda assim é PERMANENTE
 * (retry não corrige caminho; o código no corpo é a fonte).
 */
export const CODIGO_INVALID_WORKSPACE_PATH = "INVALID_WORKSPACE_PATH"
