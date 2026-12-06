/**
 * ApiKeyGuard — autenticação da API de agentes (macro #11, posição 12/14,
 * subtarefa 2 — UC-10/REQ-NF-007).
 *
 * Cadeia da facade (ordem importada): `ApiKeyGuard` → `PrincipalProdutorGuard`
 * → handler. Este guard faz SÓ a autenticação + autorização por escopo:
 *
 * 1. `x-api-key` ausente/vazia → 401 (criterião "requisição sem key → 401");
 * 2. projeto da facade (slug pinado `marketingglobal`, resolvido server-side)
 *    inexistente/inativo → 403 — sem projeto não há escopo possível;
 * 3. token → SHA-256 (`hashDeToken`) → `api_keys.token_hash` (busca no banco
 *    do projeto pinado; key de outro projeto simplesmente não existe aqui);
 * 4. hash desconhecido, key inativa ou revogada → 401 com MESMA mensagem
 *    (sem oráculo sobre existência/estado de keys);
 * 5. key VÁLIDA sem um escopo exigido (`@EscopoApiKey`) → 403 (criterião
 *    "key válida sem escopo → 403"). Rota sem escopo declarado é recusada
 *    (fail-closed) — a facade inteira passa por aqui;
 * 6. sucesso: publica o principal em `req.apiKey`, fixa `req.authClaims` do
 *    principal virtual (sub 0 = não-usuário; projeto nunca vem do payload),
 *    carimba `ultimo_uso_at` (best-effort) e grava a chamada em `audit_log`
 *    com ator `apikey:<label>` (criterião de rastreabilidade).
 *
 * O valor da key NUNCA aparece em log, erro ou auditoria — só label/id.
 */
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common"
import { Reflector } from "@nestjs/core"

import {
  headerApiKeyDaRequisicao,
  MSG_CHAVE_API_NEGADA,
} from "../../common/guards/chave-api-key-negada.guard"
import type { ApiRequest } from "../../common/types"
import {
  APIKEYS_REPOSITORIO_RESOLVEDOR,
  type ResolvedorDeRepositorioApiKeys,
} from "../apikeys/apikeys.repositorio"
import { hashDeToken } from "../apikeys/apikeys.service"
import { ESCOPO_APIKEY_KEY } from "./apikey.decorator"
import {
  ACAO_APIKEY_CHAMADA,
  ACAO_APIKEY_NEGADA,
  ENTIDADE_API_KEYS,
  PREFIJO_ATOR_APIKEY,
} from "./agenteapi-tipos"
import { ProjetoFixoService } from "./projeto-fixo.service"

export const MSG_SEM_CHAVE = "API key ausente (header x-api-key)"
export const MSG_CHAVE_INVALIDA = "API key inválida"

@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(ApiKeyGuard.name)

  constructor(
    private readonly reflector: Reflector,
    private readonly projetos: ProjetoFixoService,
    @Inject(APIKEYS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioApiKeys,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ApiRequest>()
    const valor = headerApiKeyDaRequisicao(req)
    if (!valor) {
      throw new UnauthorizedException(MSG_SEM_CHAVE)
    }

    const projeto = await this.projetos.resolver()
    if (!projeto) {
      throw new ForbiddenException(
        "Projeto da API de agentes indisponível — chave negada",
      )
    }
    const repo = await this.resolvedor.paraProjeto(projeto.id)
    const contexto = this.contextoDaRequisicao(req)

    const linha = await repo.buscarPorTokenHash(hashDeToken(valor))
    if (!linha || !linha.ativo || linha.revogadoAt) {
      // hash desconhecido/rotacionado/revogado: mesma resposta, sem oráculo.
      // Quando a linha existe, dá para auditar com o label real.
      if (linha) {
        await this.auditar(repo, linha.id, linha.label, ACAO_APIKEY_NEGADA, {
          ...contexto,
          motivo: "key_inativa_ou_revogada",
        })
      }
      throw new UnauthorizedException(MSG_CHAVE_INVALIDA)
    }

    const exigidos = this.escoposExigidos(context)
    if (exigidos.length === 0) {
      // Fail-closed: rota da facade sem @EscopoApiKey é erro de registro.
      await this.auditar(repo, linha.id, linha.label, ACAO_APIKEY_NEGADA, {
        ...contexto,
        motivo: "rota_sem_escopo_declarado",
      })
      throw new ForbiddenException(MSG_CHAVE_API_NEGADA)
    }
    const concedidos = linha.escopos ?? []
    const faltantes = exigidos.filter((e) => !concedidos.includes(e))
    if (faltantes.length > 0) {
      await this.auditar(repo, linha.id, linha.label, ACAO_APIKEY_NEGADA, {
        ...contexto,
        motivo: "escopo_insuficiente",
        faltantes,
      })
      throw new ForbiddenException(`API key sem escopo: ${faltantes.join(", ")}`)
    }

    // Autenticada e autorizada: principal publicado + claims virtuais (o
    // projeto vem SEMPRE daqui, nunca do payload — espelha ProjectScopeGuard).
    req.apiKey = { id: linha.id, label: linha.label, escopos: [...concedidos] }
    req.authClaims = { sub: 0, projetoId: projeto.id, perfil: "produtor" }

    await this.auditar(repo, linha.id, linha.label, ACAO_APIKEY_CHAMADA, {
      ...contexto,
      escopos_exigidos: exigidos,
    })

    // Carimbo de uso (ESPEC-CRUD: "carimbado pela autenticação da API de
    // agentes") — best-effort: falha de métrica nunca derruba a request.
    try {
      await repo.marcarUso(linha.id)
    } catch (erro) {
      this.logger.warn(`apikey: falha ao carimbar ultimo_uso_at: ${String(erro)}`)
    }
    return true
  }

  private escoposExigidos(context: ExecutionContext): string[] {
    const lista = this.reflector.getAllAndMerge<string[]>(ESCOPO_APIKEY_KEY, [
      context.getHandler(),
      context.getClass(),
    ])
    return (Array.isArray(lista) ? lista : [])
      .flat()
      .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      .map((e) => e.trim())
  }

  private contextoDaRequisicao(req: ApiRequest): { metodo: string; rota: string } {
    return {
      metodo: String(req.method ?? "?").toUpperCase(),
      rota: String(req.route?.path ?? req.originalUrl ?? req.url ?? "?"),
    }
  }

  /** Auditoria por ator/ação — nunca token/hash no payload; falha não bloqueia. */
  private async auditar(
    repo: { registrarAudit(evento: { ator: string; acao: string; entidade: string; entidadeId: number; payload?: Record<string, unknown> }): Promise<void> },
    id: number,
    label: string,
    acao: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await repo.registrarAudit({
        ator: `${PREFIJO_ATOR_APIKEY}${label}`,
        acao,
        entidade: ENTIDADE_API_KEYS,
        entidadeId: id,
        payload,
      })
    } catch (erro) {
      this.logger.warn(`apikey: falha de audit_log (${acao}): ${String(erro)}`)
    }
  }
}
