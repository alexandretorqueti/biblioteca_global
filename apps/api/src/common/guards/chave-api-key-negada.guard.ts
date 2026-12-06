/**
 * ChaveApiKeyNegadaGuard — barreira de superfície (macro #11, posição 12/14,
 * subtarefa 2 — UC-10/REQ-NF-007): rotas que o PAPEL PRODUTOR da API key de
 * agente NÃO podem tocar (gatilho de geração, aprovação, publicação).
 *
 * Comportamento: se a requisição traz o header `x-api-key` (qualquer valor
 * não vazio), a resposta é 403 — ANTES do JwtAuthGuard, que responderia 401
 * e faria a key "sumir" atrás de um erro de sessão. Sem header, o guard é
 * nulo (passa): usuários JWT normais seguem o fluxo de sempre, inalterado.
 *
 * Por que 403 e não 401: a credencial de serviço foi APRESENTADA — o que
 * falta não é autenticação, é autorização. O critério da subtarefa é explícito:
 * "Agente com key não consegue disparar geração nem aprovar (403 em
 * geracao/aprovacao/publicacao)".
 *
 * Este guard NÃO valida a key (isso é do ApiKeyGuard da facade): a recusa é
 * incondicional para quem se apresenta com credencial de agente, válida ou
 * não — uma key inválida também não ganha acesso às rotas humanas.
 */
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common"
import type { ApiRequest } from "../types"

/** Header de autenticação da API de agentes (canônico, único aceito). */
export const HEADER_API_KEY = "x-api-key"

/** Mensagem estática — nunca ecoa o valor da key (padrão apikeys/canário). */
export const MSG_CHAVE_API_NEGADA =
  "API key de agente não autoriza esta rota (gatilho de geração, aprovação e publicação são humanos)"

/** Extrai o header como string (ou null quando ausente/vazio). */
export function headerApiKeyDaRequisicao(req: ApiRequest | undefined): string | null {
  const bruto = req?.headers?.[HEADER_API_KEY]
  const valor = Array.isArray(bruto) ? bruto[0] : bruto
  if (typeof valor !== "string") return null
  const trim = valor.trim()
  return trim ? trim : null
}

@Injectable()
export class ChaveApiKeyNegadaGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<ApiRequest>()
    if (headerApiKeyDaRequisicao(req)) {
      throw new ForbiddenException(MSG_CHAVE_API_NEGADA)
    }
    return true
  }
}
