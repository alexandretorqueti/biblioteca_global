/**
 * VitrineClienteCuponsController — área do DONO de cupons (tarefa 1269/S4 —
 * C6). Mesma composição de guards do treinamento do cliente (`JwtAuthGuard` +
 * `ProjectScopeGuard`, SEM `RolesGuard` — o isolamento é por posse: todo
 * where filtra `dono_usuario_id = sub`).
 *
 * Identidade = `authClaims.sub` do token (nunca do payload — os corpos são
 * strict e não possuem campo de identidade). Rotas sob prefixo estático
 * `vitrine/cliente/cupons`, módulo registrado ANTES do CrudModule (mesma
 * lição de ordem da macro #10). Cupom alheio/inexistente responde 404 sem
 * vazar existência; saldo/extrato são derivados dos registros (fórmulas da
 * st3, via service); o resgate passa pela guarda transacional anti-corrida.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common"
import type {
  VitrineCupomExtrato,
  VitrineCupomMeuItem,
  VitrineCupomMinhaLista,
  VitrineCupomResgateHistorico,
  VitrineCupomResgateItem,
  VitrineCupomSaldo,
} from "@biblioteca-global/shared"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import type { ApiRequest } from "../../common/types"
import { VitrineClienteCuponsService } from "./vitrine-cliente-cupons.service"

@Controller("vitrine/cliente/cupons")
@UseGuards(JwtAuthGuard, ProjectScopeGuard)
export class VitrineClienteCuponsController {
  constructor(private readonly service: VitrineClienteCuponsService) {}

  /** GET — meus cupons com usos e saldos derivados (nunca materializados). */
  @Get()
  listarMeusCupons(@Req() request: ApiRequest): Promise<VitrineCupomMinhaLista> {
    return this.service.listarMeusCupons(this.usuarioId(request))
  }

  /**
   * GET — saldo disponível/total/a vencer de um cupom do dono
   * (`?cupomId=N`; 404 para cupom alheio ou id malformado).
   */
  @Get("saldo")
  obterSaldo(
    @Req() request: ApiRequest,
    @Query("cupomId") cupomIdBruto: string | undefined,
  ): Promise<VitrineCupomSaldo> {
    return this.service.obterSaldo(this.usuarioId(request), cupomIdBruto)
  }

  /**
   * GET — extrato paginado dos lançamentos dos meus cupons
   * (`?cupomId=&page=&pageSize=&status=`; ordenado do mais recente ao mais
   * antigo).
   */
  @Get("extrato")
  listarExtrato(
    @Req() request: ApiRequest,
    @Query() query: Record<string, string | undefined>,
  ): Promise<VitrineCupomExtrato> {
    return this.service.listarExtrato(this.usuarioId(request), query ?? {})
  }

  /**
   * GET — histórico de resgates do dono (valor, data, status, motivo quando
   * recusado, `comprovanteAssetId` apenas quando pago — download via
   * `GET /:slug/assets/:id` do módulo de assets).
   */
  @Get("resgates")
  listarResgates(@Req() request: ApiRequest): Promise<VitrineCupomResgateHistorico> {
    return this.service.listarMeusResgates(this.usuarioId(request))
  }

  /**
   * POST — solicita resgate do saldo disponível (`{ cupomId, valorCentavos }`,
   * strict; exige PIX cadastrada; guarda transacional re-check do saldo).
   * 201: a linha `pendente` entra na fila administrativa.
   */
  @Post("resgates")
  solicitarResgate(
    @Req() request: ApiRequest,
    @Body() corpo: unknown,
  ): Promise<VitrineCupomResgateItem> {
    return this.service.solicitarResgate(this.usuarioId(request), corpo)
  }

  /**
   * PUT — atualiza/remove (`null`) a chave PIX de cupom do próprio dono;
   * formato básico validado pelo shared; cupom alheio ⇒ 404.
   */
  @Put(":id/chave-pix")
  atualizarChavePix(
    @Req() request: ApiRequest,
    @Param("id") idBruto: string,
    @Body() corpo: unknown,
  ): Promise<VitrineCupomMeuItem> {
    return this.service.atualizarChavePix(this.usuarioId(request), idBruto, corpo)
  }

  /** Só lê token (nunca body/query/params) — identidade é o `sub`. */
  private usuarioId(request: ApiRequest): number {
    const usuarioId = request.authClaims?.sub
    if (typeof usuarioId !== "number") {
      throw new BadRequestException("Token sem identificação de usuário")
    }
    return usuarioId
  }
}
