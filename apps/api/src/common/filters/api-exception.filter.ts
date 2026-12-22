/**
 * Filtro global de exceções → resposta ApiError padronizada
 * (contrato ApiError do packages/shared; PoC §6.1).
 */
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Optional,
  Inject,
} from "@nestjs/common"
import type { ApiError } from "@biblioteca-global/shared"
import { EnvService } from "../../config/env.service"
import { redagirTexto, redagirValor } from "../logs"
import { GESTAO_GLOBAL_TASKS_REPOSITORY } from "../types"
import type { ApiRequest } from "../types"

interface ErrorTaskRegistrar {
  criarTarefaErro(input: {
    projetoId: number
    endpoint: string
    method?: string
    status?: number
    message: string
    details?: unknown
  }): Promise<unknown>
}

interface HttpResponse {
  status(code: number): HttpResponse
  json(body: unknown): HttpResponse
}

const CODIGOS_POR_STATUS: Record<number, string> = {
  400: "VALIDATION_ERROR",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  429: "RATE_LIMITED",
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  constructor(
    private readonly env: EnvService,
    @Optional() @Inject(GESTAO_GLOBAL_TASKS_REPOSITORY)
    private readonly tasksRepository?: ErrorTaskRegistrar,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp()
    const response = http.getResponse<HttpResponse>()
    const request = http.getRequest<ApiRequest>()

    // Hardening: em produção (NODE_ENV=production) nunca expor stack trace ou
    // detalhes internos, mesmo com API_EXPOSE_REAL_ERRORS=true. O gate primário
    // está em EnvService.exposeRealErrors; esta checagem adicional protege a
    // resposta por defesa em profundidade.
    const exporDetalhes = this.env.exposeRealErrors && !this.env.isProduction

    if (exception instanceof HttpException) {
      const status = exception.getStatus()
      // Redação preventiva: o payload de erro NUNCA pode serializar conteúdo
      // do cofre (body de POST `cofre/segredos`, mensagens de cifra, segredos
      // registrados em runtime). Campos/valores sensíveis viram [REDACTED].
      const corpo = redagirValor(exception.getResponse())
      const mensagem =
        typeof corpo === "string"
          ? corpo
          : typeof corpo === "object" && corpo !== null && "message" in corpo
            ? (corpo as { message: unknown }).message
            : (exception.message ?? "Erro")
      const details =
        typeof corpo === "object" && corpo !== null && "details" in corpo
          ? (corpo as { details: unknown }).details
          : typeof corpo === "string"
            ? corpo
            : typeof corpo === "object" && corpo !== null
              ? "message" in corpo
                ? (corpo as { message: unknown }).message
                : exception.message
              : exception.message

      // A exceção pode trazer `code` específico no próprio corpo (contrato de
      // módulo — ex.: 502 do gateway WhatsApp distingue config/indisponibilidade/
      // endpoint). Quando presente e não vazio, vence a tabela por status;
      // ausente, o comportamento é idêntico ao anterior (nenhum lançador hoje
      // usa a chave `code` em corpo de HttpException).
      const codeDoCorpo =
        typeof corpo === "object" && corpo !== null && "code" in corpo
          ? (corpo as { code: unknown }).code
          : undefined
      const erro: ApiError = {
        code:
          typeof codeDoCorpo === "string" && codeDoCorpo.trim() !== ""
            ? redagirTexto(codeDoCorpo)
            : CODIGOS_POR_STATUS[status] ?? `HTTP_${status}`,
        message: typeof mensagem === "string" ? redagirTexto(mensagem) : "Erro",
        details: exporDetalhes
          ? {
              response: corpo,
              stack: redagirTexto(exception.stack ?? ""),
            }
          : details,
      }
      response.status(status).json(erro)
      this.registrarTarefa(request, status, erro.message, erro.details)
      return
    }

    console.error("Exceção não tratada:", redagirValor(exception))
    const mensagemReal = redagirTexto(
      exception instanceof Error ? exception.message : String(exception),
    )
    const detalhesReais = exception instanceof Error
      ? {
          name: exception.name,
          message: mensagemReal,
          stack: redagirTexto(exception.stack ?? ""),
        }
      : { value: redagirTexto(String(exception)) }
    const erro: ApiError = {
      code: "INTERNAL_ERROR",
      message: exporDetalhes
        ? mensagemReal
        : "Erro interno do servidor",
      details: exporDetalhes ? detalhesReais : undefined,
    }
    response.status(500).json(erro)
    this.registrarTarefa(request, 500, erro.message, erro.details)
  }

  private registrarTarefa(request: ApiRequest, status: number, message: string, details: unknown): void {
    // Decisão registrada (task-p1-815, 28/09): 404 NÃO abre tarefa — é erro de
    // cliente (URL/resource inexistente), não defeito do sistema gerado.
    if (status === 404) return
    // O scope só é preenchido pelo ProjectScopeGuard. Em erros lançados por
    // guards anteriores, o claim já validado ainda identifica o projeto.
    const projetoId = request.scope?.projeto.id ?? request.authClaims?.projetoId
    const endpoint = request.route?.path ?? request.originalUrl ?? request.url
    if (!this.tasksRepository || projetoId === undefined || !endpoint) return

    // Promise.resolve().then também captura uma exceção síncrona de um mock ou
    // implementação defeituosa do repositório. O registro é deliberadamente
    // assíncrono e nunca pode alterar a resposta já enviada ao cliente.
    void Promise.resolve()
      .then(() => this.tasksRepository?.criarTarefaErro({
        projetoId,
        endpoint,
        method: request.method ?? "HTTP",
        status,
        message,
        details,
      }))
      .catch((erro: unknown) => {
        console.error("Falha ao registrar tarefa de erro da API:", erro)
      })
  }
}
