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
import { CODIGO_ERRO_VALIDACAO, erroReportavel, montarEndpointCanonico } from "@biblioteca-global/shared"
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

/**
 * Código por status. O 400 NÃO vira `VALIDATION_ERROR` por padrão (task-p1-815):
 * o CRUD genérico usa o mesmo status tanto para validação da entrada (Zod, com
 * `details` estruturado) quanto para defeitos reais (FK inexistente, coluna
 * desconhecida). Marcar todo 400 como validação esconderia defeito real da
 * política `erroReportavel`, que decide se a ocorrência vira tarefa.
 */
const CODIGOS_POR_STATUS: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  422: CODIGO_ERRO_VALIDACAO,
  429: "RATE_LIMITED",
}

/**
 * Código canônico da resposta (`ApiError.code`). O hint explícito vence: o
 * payload pode trazer `code` próprio (contrato de módulo) ou a forma do
 * ValidationPipe do Nest/Zod — `details`/`message` estruturados como lista de
 * problemas (400/422 apenas). Sem marcador, vale a tabela por status.
 */
function codigoDoErro(status: number, corpo: unknown): string {
  if (corpo !== null && typeof corpo === "object") {
    const objeto = corpo as { code?: unknown; details?: unknown; message?: unknown }
    if (typeof objeto.code === "string" && objeto.code.trim() !== "") {
      return redagirTexto(objeto.code.trim())
    }
    if (
      (status === 400 || status === 422) &&
      (Array.isArray(objeto.details) || Array.isArray(objeto.message))
    ) {
      return CODIGO_ERRO_VALIDACAO
    }
  }
  return CODIGOS_POR_STATUS[status] ?? `HTTP_${status}`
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
      // endpoint) ou a forma do ValidationPipe (lista de problemas em
      // `details`/`message`). Sem marcador, vale a tabela por status.
      const erro: ApiError = {
        code: codigoDoErro(status, corpo),
        message: typeof mensagem === "string" ? redagirTexto(mensagem) : "Erro",
        details: exporDetalhes
          ? {
              response: corpo,
              stack: redagirTexto(exception.stack ?? ""),
            }
          : details,
      }
      response.status(status).json(erro)
      this.registrarTarefa(request, status, erro.code, erro.message, erro.details)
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
    this.registrarTarefa(request, 500, erro.code, erro.message, erro.details)
  }

  private registrarTarefa(
    request: ApiRequest,
    status: number,
    code: string,
    message: string,
    details: unknown,
  ): void {
    // Decisão task-p1-815 (28/09) + política do shared (subtarefa 2): só erro
    // com indício de defeito real vira tarefa. 404/401/403/409/429 e
    // validação de entrada ficam de fora — a mesma fonte única front↔back.
    // O escopo só é preenchido pelo ProjectScopeGuard. Em erros lançados por
    // guards anteriores, o claim já validado ainda identifica o projeto.
    const projetoId = request.scope?.projeto.id ?? request.authClaims?.projetoId
    const method = request.method ?? "HTTP"
    // Caminho efetivamente chamado — a chave canônica precisa ser a MESMA que
    // o front monta (senão a deduplicação por endpoint nunca casa). A URL
    // concreta vence: no CRUD genérico `route.path` é curinga
    // (":slug/:resource") e colapsaria todos os recursos numa só tarefa — o
    // `montarEndpointCanonico` normaliza os ids numéricos/UUID para `:id`.
    const caminho = request.originalUrl ?? request.url ?? request.route?.path
    if (!this.tasksRepository || projetoId === undefined || !caminho) return

    const decisao = erroReportavel({ status, code, origem: { rota: caminho } })
    if (!decisao.reportavel) return

    const endpoint = montarEndpointCanonico({
      method,
      path: caminho,
      slug: request.scope?.projeto.slug,
    })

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
