/**
 * EscopoGestaoOrganizacoesPorSlugGuard — aplica o EscopoOrganizacaoGuard
 * (tenancy intra-projeto, macro #2) apenas quando a request diz respeito à
 * gestão de organizações/colaboradores (macro #10, subtarefa 1):
 *
 * - `req.params.slug === 'gestao-de-tarefas-global'` → sessão do projeto
 *   (admin da organização gerencia colaboradores); OU
 * - `req.scope.projeto.slug === 'biblioteca-global'` → sessão MASTER: o
 *   bundle do web antepõe o slug autenticado à rota, então o bootstrap é
 *   chamado em `POST /api/biblioteca-global/admin/organizacoes`.
 *
 * Para qualquer outro slug/sessão o guard é transparente — nenhuma consulta
 * de tenancy é disparada por projetos alheios (mesmo padrão do
 * EscopoFluxoPorSlugGuard).
 */
import { CanActivate, ExecutionContext, Inject, Injectable } from "@nestjs/common"
import { EscopoOrganizacaoGuard } from "../../../../../projects/gestao-de-tarefas-global/src/tenancy/escopo-organizacao.guard"
import { SLUG_MASTER_PLATAFORMA } from "../../../../../projects/gestao-de-tarefas-global/src/tenancy/tipos"
import { SLUG_GESTAO_TAREFAS_GLOBAL } from "../crud/escopo/gestao-tarefas-global.escopo"

@Injectable()
export class EscopoGestaoOrganizacoesPorSlugGuard implements CanActivate {
  // @Inject explícito: DI funcional sem emitDecoratorMetadata (tsx/esbuild).
  constructor(
    @Inject(EscopoOrganizacaoGuard)
    private readonly delegado: EscopoOrganizacaoGuard,
  ) {}

  canActivate(context: ExecutionContext): Promise<boolean> | boolean {
    const req = context.switchToHttp().getRequest<{
      params?: Record<string, string | undefined>
      scope?: { projeto?: { slug?: string } }
    }>()
    const ehRotaDoProjeto = req.params?.slug === SLUG_GESTAO_TAREFAS_GLOBAL
    const ehSessaoMaster = req.scope?.projeto?.slug === SLUG_MASTER_PLATAFORMA
    if (!ehRotaDoProjeto && !ehSessaoMaster) return true
    return this.delegado.canActivate(context)
  }
}
