/**
 * VitrineAlertasController — rota administrativa de alertas de falha da
 * Vitrine IA (macro #10, posição 10/11 — subtarefa 2; REQ-NF-002/REQ-NF-003).
 *
 * `GET /api/vitrine/admin/alertas?resolvido=true|false&limite=<1..200>` —
 * listagem para a Global com filtro por status de resolução (sem filtro =
 * todos), mais recentes primeiro.
 *
 * Guarda: mesma stack administrativa do padrão da plataforma
 * (`JwtAuthGuard` + `ProjectScopeGuard` + `RolesGuard` com `@Roles("admin")`
 * — referência `RetencaoController`/CRUD escopado). O banco consultado é o do
 * projeto da vitrine, resolvido server-side pelo service — o perfil admin da
 * sessão é o Administrador (Global Tecnologia) que opera o painel da vitrine.
 * 401 sem token válido (JwtAuthGuard); 403 para perfil sem acesso
 * (RolesGuard). Somente leitura: resolução/criação de alerta são fluxos do
 * backend, sem rota de escrita aqui.
 *
 * Sem colisão de rota: prefixo estático `vitrine/` registrado antes do
 * CrudModule (`/api/:slug/:resource`) — VitrineProvisionamentoModule é
 * importado pelo VitrinePublicaModule, o primeiro do AppModule (ordem
 * verificada; mesma lição das rotas públicas e do `lgpd/` estático).
 */
import { BadRequestException, Controller, Get, Query, UseGuards } from "@nestjs/common"
import { Roles } from "../../common/decorators/roles.decorator"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import {
  ALERTAS_LIMITE_MAXIMO,
  ALERTAS_LIMITE_PADRAO,
  VitrineAlertasService,
} from "./vitrine-alertas.service"

@Controller("vitrine/admin")
@UseGuards(JwtAuthGuard, ProjectScopeGuard, RolesGuard)
export class VitrineAlertasController {
  constructor(private readonly service: VitrineAlertasService) {}

  @Get("alertas")
  @Roles("admin")
  async listar(
    @Query("resolvido") resolvidoRaw?: string,
    @Query("limite") limiteRaw?: string,
  ) {
    return this.service.listar({
      resolvido: parseResolvido(resolvidoRaw),
      limite: parseLimite(limiteRaw),
    })
  }
}

/** `resolvido` só aceita true/false (vazio = sem filtro); qualquer outro valor é 400. */
export function parseResolvido(valor: string | undefined): boolean | undefined {
  if (valor === undefined || valor === "") return undefined
  if (valor === "true") return true
  if (valor === "false") return false
  throw new BadRequestException("Parâmetro 'resolvido' deve ser 'true' ou 'false'")
}

/** `limite` inteiro em [1, 200]; ausente → 50. Inválido é 400 (não chute). */
export function parseLimite(valor: string | undefined): number {
  if (valor === undefined || valor === "") return ALERTAS_LIMITE_PADRAO
  const numero = Number(valor)
  if (!Number.isSafeInteger(numero) || numero < 1 || numero > ALERTAS_LIMITE_MAXIMO) {
    throw new BadRequestException(
      `Parâmetro 'limite' deve ser inteiro entre 1 e ${String(ALERTAS_LIMITE_MAXIMO)}`,
    )
  }
  return numero
}
