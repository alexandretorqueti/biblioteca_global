/**
 * LgpdPedidosService — autodeterminação do titular sobre pedidos da vitrine
 * (macro #10, posição 10/11 — subtarefa 1).
 *
 * Espelha o fluxo do `LgpdService` (autorizar → operar → auditar), com duas
 * adaptações estruturais:
 * - pedidos NÃO têm conta de usuário: a identidade do titular é a posse do
 *   token de acompanhamento (endereço do pedido); a autorização segue o
 *   padrão `autorizar` do LgpdService na ramificação `SLUG_ADMIN_GLOBAL` +
 *   perfil admin (contexto Global opera/decreta sobre o pedido);
 * - os dados vivem no database físico do projeto → repositório próprio
 *   (`LGPD_PEDIDOS_REPOSITORY`), enquanto a auditoria REUSA
 *   `LgpdRepository.registrarAcesso` (tabela core `logs_acesso_dados_sensiveis`,
 *   `tipoDado: "pedido"`, usuário operador = sessão autenticada).
 *
 * Eliminação é anonimização (linha mantida): repetição é no-op idempotente.
 */
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common"
import { ZodError } from "zod"
import {
  pedidoRetificacaoRequestSchema,
  VITRINE_TOKEN_ACOMPANHAMENTO_REGEX,
  type PedidoDadosExport,
  type PedidoExclusaoResponse,
  type PedidoRetificacaoRequest,
} from "@biblioteca-global/shared"
import { SLUG_ADMIN_GLOBAL } from "../../common/guards/global-admin.guard"
import type { ProjectScope } from "../../common/types"
import { LGPD_REPOSITORY, type LgpdRepository } from "./lgpd.repository"
import {
  LGPD_PEDIDOS_REPOSITORY,
  type LgpdPedidosRepository,
} from "./lgpd-pedidos.repository"

const TIPO_DADO_PEDIDO = "pedido"

/** ZodError → 400 com mensagem clara (padrão VitrinePedidosService). */
function descreverErrosZod(erro: ZodError): string {
  return erro.issues
    .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
    .join("; ")
}

@Injectable()
export class LgpdPedidosService {
  constructor(
    @Inject(LGPD_PEDIDOS_REPOSITORY) private readonly repo: LgpdPedidosRepository,
    @Inject(LGPD_REPOSITORY) private readonly auditoria: LgpdRepository,
  ) {}

  async exportar(
    scope: ProjectScope,
    token: string,
    ip: string | null,
  ): Promise<PedidoDadosExport> {
    this.autorizar(scope)
    const dados = await this.repo.exportarDados(this.exigirToken(token))
    if (!dados) throw new NotFoundException("Pedido não encontrado")
    await this.registrar(scope, "exportacao", ip)
    return dados
  }

  async retificar(
    scope: ProjectScope,
    token: string,
    payload: unknown,
    ip: string | null,
  ): Promise<PedidoDadosExport> {
    this.autorizar(scope)
    let dados: PedidoRetificacaoRequest
    try {
      dados = pedidoRetificacaoRequestSchema.parse(payload)
    } catch (erro) {
      if (erro instanceof ZodError) {
        throw new BadRequestException(descreverErrosZod(erro))
      }
      throw erro
    }
    const existente = await this.repo.exportarDados(this.exigirToken(token))
    if (!existente) throw new NotFoundException("Pedido não encontrado")
    await this.repo.retificarDados(token, dados)
    await this.registrar(scope, "retificacao", ip)
    const atualizado = await this.repo.exportarDados(token)
    if (!atualizado) throw new NotFoundException("Pedido não encontrado")
    return atualizado
  }

  async excluir(
    scope: ProjectScope,
    token: string,
    ip: string | null,
  ): Promise<PedidoExclusaoResponse> {
    this.autorizar(scope)
    const resultado = await this.repo.anonimizarDados(this.exigirToken(token))
    if (!resultado) throw new NotFoundException("Pedido não encontrado")
    await this.registrar(scope, "exclusao", ip)
    return {
      ok: true,
      pedido_id: resultado.pedidoId,
      eliminado_em: new Date().toISOString(),
    }
  }

  /**
   * Padrão `autorizar` do LgpdService, ramificação Global: pedidos não têm
   * conta de usuário, então só o contexto admin do projeto
   * `biblioteca-global` (admin Global com o token do titular) opera.
   * Qualquer outro escopo (outro projeto ou perfil não-admin) é estranho →
   * ForbiddenException.
   */
  private autorizar(scope: ProjectScope): void {
    if (
      scope.projeto.slug === SLUG_ADMIN_GLOBAL &&
      scope.projeto.perfil === "admin"
    ) {
      return
    }
    throw new ForbiddenException(
      "Somente o contexto admin global pode operar dados de pedido",
    )
  }

  /** Token malformado nunca vira varredura de banco — 404 direto. */
  private exigirToken(token: string): string {
    if (!VITRINE_TOKEN_ACOMPANHAMENTO_REGEX.test(token ?? "")) {
      throw new NotFoundException("Pedido não encontrado")
    }
    return token
  }

  private async registrar(
    scope: ProjectScope,
    acao: string,
    ip: string | null,
  ): Promise<void> {
    await this.auditoria.registrarAcesso({
      usuarioId: scope.usuario.id,
      tipoDado: TIPO_DADO_PEDIDO,
      acao,
      ip,
    })
  }
}
