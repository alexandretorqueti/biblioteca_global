/**
 * Tipos e DTOs de autenticação/sessão (PoC §5).
 *
 * Regra central: o escopo vem do TOKEN (claims { sub, projetoId, perfil }),
 * nunca do body/query/header. `projetoId` jamais é enviado pelo cliente.
 */
import { z } from "zod"

/** Identificadores aceitos pelo AuthPanel (PoC §4.2 — regra de identificador). */
export const loginIdentifierTypeSchema = z.enum([
  "email",
  "username",
  "phone",
  "cpf",
  "document",
])

export type LoginIdentifierType = z.infer<typeof loginIdentifierTypeSchema>

/** Nunca expõe CPF em claro em respostas de autenticação. */
export function mascararCpf(cpf: string | null | undefined): string | null {
  return cpf ? "***.***.***-**" : null
}

/** Perfil do usuário DENTRO de um projeto (pivot projetos_usuarios). */
export const perfilSchema = z.enum([
  "admin",
  "gerente",
  "operador",
  "visualizador",
])

export type Perfil = z.infer<typeof perfilSchema>

export const loginRequestSchema = z
  .object({
    identifier: z.string().min(1),
    password: z.string().min(1),
    identifierType: loginIdentifierTypeSchema,
    /** Obrigatório no primeiro consentimento; opcional para contas existentes. */
    consentimentoAceito: z.boolean().optional(),
  })
  .strict()

export type LoginRequest = z.infer<typeof loginRequestSchema>

export const selectProjectRequestSchema = z
  .object({
    projetoId: z.number().int().positive(),
  })
  .strict()

export type SelectProjectRequest = z.infer<typeof selectProjectRequestSchema>

export const changePasswordRequestSchema = z
  .object({
    senhaAtual: z.string().min(1),
    novaSenha: z.string().min(8),
  })
  .strict()

export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>

/**
 * POST /auth/reset-password — redefine (ou define, em conta sem senha)
 * a senha do usuário AUTENTICADO usando código de e-mail já pedido via
 * request-code. O e-mail alvo NUNCA faz parte do payload — o backend o
 * resolve no core pelo `sub` do token (D4/LGPD). Strict: `usuarioId`,
 * `email` e quaisquer outros campos são rejeitados.
 */
export const resetPasswordRequestSchema = z
  .object({
    codigo: z.string().length(6),
    novaSenha: z.string().min(8),
  })
  .strict()

export type ResetPasswordRequest = z.infer<typeof resetPasswordRequestSchema>

export interface ResetPasswordResponse {
  ok: true
}

// ── Auth por código (passwordless — auth única, 2026-08-15) ────────────

/** POST /auth/request-code — pedido de código por e-mail. */
export const requestCodeRequestSchema = z
  .object({
    email: z.string().email(),
  })
  .strict()

export type RequestCodeRequest = z.infer<typeof requestCodeRequestSchema>

/** POST /auth/verify-code — valida o código recebido. */
export const verifyCodeRequestSchema = z
  .object({
    email: z.string().email(),
    code: z.string().length(6),
    consentimentoAceito: z.boolean().optional(),
  })
  .strict()

export type VerifyCodeRequest = z.infer<typeof verifyCodeRequestSchema>

/** POST /auth/set-password — define senha na 1ª vez (autenticado pelo token efêmero). */
export const setPasswordRequestSchema = z
  .object({
    verificationToken: z.string().min(1),
    novaSenha: z.string().min(8),
  })
  .strict()

export type SetPasswordRequest = z.infer<typeof setPasswordRequestSchema>

// ── Self-service «Meus Dados» (GET/PATCH /auth/perfil) ─────────────────

/**
 * PATCH /auth/perfil — edição do próprio perfil pelo usuário autenticado.
 * Único editável: nome, telefone, e-mail. Senha, cpf, ativo, perfil e id
 * NÃO existem no DTO (strict): alteração deles por esta rota é impossível
 * estruturalmente, e o destinatário vem sempre do `sub` do token.
 */
export const perfilAtualizacaoRequestSchema = z
  .object({
    nome: z.string().trim().min(1).max(150).optional(),
    telefone: z.string().trim().min(1).max(30).optional(),
    email: z.string().trim().email().max(255).optional(),
  })
  .strict()

export type PerfilAtualizacaoRequest = z.infer<typeof perfilAtualizacaoRequestSchema>

/**
 * Resposta do GET/PATCH /auth/perfil — dados próprios do usuário.
 * `cpf` é somente leitura e sempre mascarado (nunca em claro, §D4/LGPD);
 * `createdAt` informational. `temSenha` informa se a conta já possui
 * senha (senhaHash não-nulo no core) — a tela usa para escolher entre
 * "redefinir senha" e "definir senha" sem expor o hash.
 */
export interface PerfilProprioResponse {
  nome: string
  username: string | null
  email: string | null
  telefone: string | null
  cpf: string | null
  createdAt: Date
  temSenha: boolean
}

/** Resposta sempre igual do request-code — não revela se a conta existe (D4). */
export interface RequestCodeResponse {
  ok: true
}

/**
 * Resposta do verify-code:
 * - 1ª vez (sem senha): token efêmero p/ autorizar o set-password.
 * - Com senha: login completo (mesmo formato do login por senha).
 */
export type VerifyCodeResponse =
  | { primeiraVez: true; verificationToken: string }
  | {
      primeiraVez: false
      refreshToken: string
      usuario: UsuarioAutenticado
      projetos: ProjetoResumo[]
    }

export interface SetPasswordResponse {
  ok: true
}

/** POST /provision/project — chamado pelo GerenteAgentes (token de serviço). */
export interface ProvisionProjectRequest {
  email: string
  nome?: string
  projetoNome: string
  projetoSlug?: string
  /** Usuários adicionais vinculados como admin ao projeto (ex.: dono da plataforma). */
  extraAdminUserIds?: number[]
}

export interface ProvisionProjectResponse {
  usuarioId: number
  projetoId: number
  perfil: "admin"
  /** true se o usuário foi criado agora (não existia). */
  criado: boolean
}

/** Projeto com o perfil do usuário logado (lista entregue no login). */
export interface ProjetoResumo {
  id: number
  nome: string
  slug: string
  perfil: Perfil
}

export interface LoginResponse {
  /** Refresh token global (sem escopo de projeto) — revogável no logout. */
  refreshToken: string
  usuario: UsuarioAutenticado
  projetos: ProjetoResumo[]
}

export interface SelectProjectResponse {
  /** Access token curto (~15 min) com claims { sub, projetoId, perfil }. */
  accessToken: string
  projeto: ProjetoResumo
}

export interface RefreshResponse {
  refreshToken: string
  usuario: UsuarioAutenticado
  projetos: ProjetoResumo[]
}

/** Claims do access token — escopo do projeto vem SEMPRE daqui. */
export interface AccessTokenClaims {
  /** id do usuário. */
  sub: number
  projetoId: number
  perfil: Perfil
}

export type AuthTokenClaims = AccessTokenClaims

/** Usuário retornado pela API — nunca inclui password_hash. */
export interface UsuarioAutenticado {
  id: number
  nome: string
  username: string | null
  email: string | null
  telefone: string | null
  cpf: string | null
}

/** Sessão no front: token em memória/Context (+ localStorage opcional). */
export interface SessionInfo {
  usuario: UsuarioAutenticado
  projeto: ProjetoResumo | null
  accessToken: string | null
  /** true somente no projeto biblioteca-global (admin global — PoC §8). */
  globalAdmin: boolean
}

/** Resposta do GET /auth/me. */
export interface MeResponse {
  usuario: UsuarioAutenticado
  projeto: ProjetoResumo | null
  perfil: Perfil | null
}

// ── Token de acesso para IA (tarefa task-p1-1368) ────────────────────────

/** POST /auth/ia-token — troca o token estático de env por JWT por projeto. */
export const trocarIaTokenRequestSchema = z
  .object({
    /** Slug do projeto alvo (projects/<slug>/). */
    projetoSlug: z.string().min(1),
  })
  .strict()

export type TrocarIaTokenRequest = z.infer<typeof trocarIaTokenRequestSchema>

export interface IaTokenProjetoInfo {
  id: number
  slug: string
  nome: string
}

export interface IaTokenResponse {
  /** Access JWT { sub, projetoId, perfil } — usável como Bearer nas rotas CRUD. */
  accessToken: string
  tokenType: "Bearer"
  /** Instante de expiração (ISO 8601) derivado do payload do próprio JWT. */
  expiraEm: string
  projeto: IaTokenProjetoInfo
}
