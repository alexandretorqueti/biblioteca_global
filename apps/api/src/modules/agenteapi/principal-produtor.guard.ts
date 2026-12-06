/**
 * PrincipalProdutorGuard — o ProjectScopeGuard do principal virtual
 * (macro #11, posição 12/14, subtarefa 2).
 *
 * O ProjectScopeGuard clássico resolve o escopo pelo pivot
 * `projetos_usuarios` (usuário real ↔ projeto). Uma API key de serviço NÃO é
 * usuário da plataforma: não existe linha em `usuarios` para ela (e criar uma
 * seria invadir território da Biblioteca — "Identidade/usuários/perfis são da
 * Biblioteca, não do Motor"). O equivalente funcional é um PRINCIPAL VIRTUAL:
 * papel "produtor" na API, fixado no projeto `marketingglobal`, com as MESMAS
 * invariantes do guard original:
 *
 * - o escopo é resolvido SEMPRE server-side (slug pinado no código — nunca em
 *   header/body/token), revalidado a cada request (desativar o projeto no
 *   core derruba a API imediatamente);
 * - projeto inexistente/inativo → 403 (vínculo impossível = sem escopo);
 * - o resultado é publicado em `req.scope` com a mesma forma
 *   (`{usuario, projeto}`), então `@CurrentProject()`/`@CurrentUser()` e
 *   qualquer código que consome o escopo funcionam sem especialização.
 *
 * Roda estritamente DEPOIS do ApiKeyGuard (sem principal autenticado → 401).
 * O perfil de plataforma do principal é "operador" (o mais fraco com escrita:
 * "produtor" não existe no enum RBAC da plataforma) — as rotas da facade NÃO
 * usam RolesGuard; o que autoriza cada rota é o escopo da key.
 */
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common"
import type { ApiRequest, ProjectScope } from "../../common/types"
import { PREFIJO_ATOR_APIKEY } from "./agenteapi-tipos"
import { ProjetoFixoService } from "./projeto-fixo.service"

/** Usuário virtual: id 0 nunca colide com ids reais (AUTO_INCREMENT começa em 1). */
export const USUARIO_VIRTUAL_ID = 0

@Injectable()
export class PrincipalProdutorGuard implements CanActivate {
  constructor(private readonly projetos: ProjetoFixoService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ApiRequest>()
    if (!req.apiKey || !req.authClaims) {
      throw new UnauthorizedException("Sem principal de API key autenticado")
    }

    // Revalidação por request (mesma política do ProjectScopeGuard): o
    // binding é com o PROJETO, não apenas com o id guardado nas claims.
    const projeto = await this.projetos.resolver()
    if (!projeto || projeto.id !== req.authClaims.projetoId) {
      throw new ForbiddenException(
        "Vínculo do principal virtual com o projeto indisponível",
      )
    }

    const scope: ProjectScope = {
      usuario: {
        id: USUARIO_VIRTUAL_ID,
        nome: `${PREFIJO_ATOR_APIKEY}${req.apiKey.label}`,
        username: `agente:${req.apiKey.label}`,
        email: null,
        telefone: null,
        cpf: null,
      },
      projeto: {
        id: projeto.id,
        nome: projeto.nome,
        slug: projeto.slug,
        perfil: "operador",
      },
    }
    req.scope = scope
    return true
  }
}
