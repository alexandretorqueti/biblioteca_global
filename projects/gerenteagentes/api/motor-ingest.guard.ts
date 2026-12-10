/**
 * MotorTaskIngestGuard — token de serviço para criação de tarefas via ingest
 * (task-p2-1267). Padrão ProvisionGuard/TenantIngestGuard
 * (apps/api/src/modules/provision/provision.guard.ts), com uma diferença
 * deliberada: quando MOTOR_TASK_INGEST_TOKEN não está configurado a rota
 * responde 503 (ServiceUnavailableException) — nunca aceita requisições sem
 * chave configurada. Comparação com safeCompare (tempo constante); o token e
 * o cabeçalho Authorization nunca são logados nem ecoados em mensagens.
 */
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common"
import type { ApiRequest } from "../../../apps/api/src/common/types"
import { EnvService } from "../../../apps/api/src/config/env.service"
import { safeCompare } from "../../../apps/api/src/modules/auth/verification"

const BEARER_PREFIX = "Bearer "

@Injectable()
export class MotorTaskIngestGuard implements CanActivate {
  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  canActivate(context: ExecutionContext): boolean {
    // Env primeiro: sem chave configurada a rota está indisponível,
    // independentemente do cabeçalho (503, nunca 401 "aceitante").
    const esperado = this.env.motorTaskIngestToken
    if (!esperado) {
      throw new ServiceUnavailableException(
        "Ingest de tarefas indisponível: token de serviço não configurado",
      )
    }

    const req = context.switchToHttp().getRequest<ApiRequest>()
    const header = req.headers.authorization
    const presented =
      typeof header === "string" && header.startsWith(BEARER_PREFIX)
        ? header.slice(BEARER_PREFIX.length)
        : ""

    if (!presented || !safeCompare(presented, esperado)) {
      throw new UnauthorizedException("Token de serviço inválido")
    }
    return true
  }
}
