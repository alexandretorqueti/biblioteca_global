/**
 * Decorators da facade de agente (macro #11, posição 12/14, subtarefa 2).
 *
 * `@EscopoApiKey(...)`: declara o(s) escopo(s) exigidos pela rota — o
 * ApiKeyGuard lê via Reflector e responde 403 quando a key válida não os
 * possui (criterião "key válida sem escopo → 403"). Rota sem decorator é
 * recusada por segurança (fail-closed): toda rota da facade precisa declarar
 * escopo explicitamente.
 *
 * `@CurrentApiKey()`: injeta o principal autenticado (id/label/escopos) que o
 * guard publicou em `req.apiKey` — fonte do `criado_por = agente:<label>` e
 * do ator de auditoria `apikey:<label>`.
 */
import {
  createParamDecorator,
  ExecutionContext,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common"

import type { ApiRequest } from "../../common/types"
import type { PrincipalApiKey } from "./agenteapi-tipos"

export const ESCOPO_APIKEY_KEY = "agenteapi:escopo_exigido"

/** Metadado de escopo exigido (lista não-vazia; ALL-of — todas exigidas). */
export const EscopoApiKey = (...escopos: string[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ESCOPO_APIKEY_KEY, escopos)

/** Principal da API key anexado pelo ApiKeyGuard (401 se ausente). */
export const CurrentApiKey = createParamDecorator(
  (_dados: unknown, ctx: ExecutionContext): PrincipalApiKey => {
    const req = ctx.switchToHttp().getRequest<ApiRequest>()
    if (!req.apiKey) {
      throw new UnauthorizedException("Requisição sem API key autenticada")
    }
    return req.apiKey
  },
)
