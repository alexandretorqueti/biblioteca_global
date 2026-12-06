/**
 * AssetsEscritaService — dedup por hash na criação e exclusão segura
 * (macro #11, "Biblioteca de assets", subtarefa 3 — REQ-F-035).
 *
 * Delegação (preserva comportamento vigente — requisito da subtarefa):
 *  - `projeto.slug !== "marketingglobal"` → `CrudService.criar/remover` com
 *    `resource = "assets"`, `req.escopoOrganizacao` e corpo ORIGINAIS: nada
 *    aqui valida, filtra ou reordena nada para os demais projetos; a rota
 *    sombreada só troca o QUE já acontecia por exatamente a mesma chamada.
 *  - `marketingglobal` → regras desta subtarefa:
 *
 * Criação com dedup:
 *  1. valida o body contra o whitelist do schema (400 nas mesmas famílias de
 *     mensagem do CrudService: `Campo inválido:`, `Valor inválido para`);
 *  2. hash ausente + conteúdo acessível via storage → SHA-256 do objeto
 *     (`LeitorDeConteudoAssets`; inacessível segue sem hash — nunca bloqueia
 *     upload por storage fora do ar);
 *  3. busca por hash ANTES do INSERT → colisão: não cria, devolve o
 *     existente com HTTP 200 e `deduplicado: true`;
 *  4. INSERT captura `ER_DUP_ENTRY` (corrida) e rebusca — mesmo
 *     comportamento do pipeline de arte (`arte.repositorio.ts`), que já
 *     dedup por hash no mesmo unique `assets_hash_unico`.
 *  Sucesso: HTTP 201 com `deduplicado: false`.
 *
 * Exclusão segura (ordem fixa: auditar SEMPRE, apagar só quando livre):
 *  1. asset inexistente → 404 (nada a auditar — não houve tentativa);
 *  2. vínculo com peça publicada por (a) `peca_origem_id` direto ou
 *     (b) `job_id → jobs.brief_id → pecas.brief_id` → audit
 *     `asset_exclusao_bloqueada` + HTTP 409 com motivo legível. Arquivo de
 *     storage NUNCA é tocado (o driver não expõe delete — decisão do
 *     projeto; aqui basta não apagar a linha);
 *     Herança NÃO bloqueia: asset DERIVADO (`asset_origem_id` apontando para
 *     asset protegido) é excluível — a blindagem é da origem (escopo da
 *     subtarefa).
 *  3. livre → apaga a LINHA e auditaa `asset_excluido` com snapshot
 *     (url/hash/vínculos) antes da remoção.
 *
 * Regra de perfil da criação (marketingglobal): a mesma da plataforma —
 * `PERFIS_PODEM_CRIAR` do CrudService (`admin|gerente|operador`, mensagem
 * 403 idêntica). Não uso `@Roles` na rota porque no caminho de delegação a
 * regra pertence ao CrudService (extensões por projeto/slugs podem liberar
 * criação a outros perfis — ex.: tarefas no gestao-de-tarefas-global); no
 * caminho marketingglobal vale o default da plataforma.
 *
 * UPDATE com hash fica FORA desta subtarefa (PUT genérico segue intocado).
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common"
import type { ProjetoResumo } from "@biblioteca-global/shared"
import type { RequisicaoComEscopoOrganizacao } from "../../../../../projects/gestao-de-tarefas-global/src/tenancy/tipos"

import { CrudService } from "../crud/crud.service"
import { SLUG_BIBLIOTECA } from "./assets.controller"
import { projecaHttp } from "./assets.service"
import {
  ACAO_ASSET_EXCLUSAO_BLOQUEADA,
  ACAO_ASSET_EXCLUIDO,
  ASSETS_ESCRITA_RESOLVEDOR,
  ASSETS_LEITOR_CONTEUDO,
  CAMPOS_DE_CRIACAO_ASSETS,
  ENTIDADE_ASSETS,
  type EscritaAssets,
  type LeitorDeConteudoAssets,
  type NovoAssetEscrita,
  type ResolvedorDeEscritaAssets,
} from "./assets.escrita"
import { TIPOS_ASSET } from "./assets.repositorio"

/**
 * Default da plataforma (espelho literal de `PERFIS_PODEM_CRIAR` em
 * `crud.service.ts` — constante local de propósito, mesma lição de
 * `assets.repositorio.ts` sobre `ORDER_BY_VALUES_LAST_MAX`).
 */
const PERFIS_PODEM_CRIAR: readonly string[] = ["admin", "gerente", "operador"]

const HASH_SHA256_HEX = /^[0-9a-fA-F]{64}$/

function textoObrigatorio(
  corpo: Record<string, unknown>,
  campo: string,
  mensagemAusente?: string,
): string {
  const valor = corpo[campo]
  if (typeof valor !== "string" || valor.trim().length === 0) {
    if (valor === undefined || valor === null) {
      throw new BadRequestException(mensagemAusente ?? `${campo} é obrigatório`)
    }
    throw new BadRequestException(`Valor inválido para ${campo}: use texto`)
  }
  return valor.trim()
}

function textoOpcional(
  corpo: Record<string, unknown>,
  campo: string,
): string | null {
  const valor = corpo[campo]
  if (valor === undefined || valor === null) return null
  if (typeof valor !== "string") {
    throw new BadRequestException(`Valor inválido para ${campo}: use texto`)
  }
  return valor.trim().length > 0 ? valor.trim() : null
}

/** Id de FK: inteiro positivo seguro (número ou string numérica limpa). */
function inteiroOpcional(
  corpo: Record<string, unknown>,
  campo: string,
  coluna: string,
): number | null {
  const valor = corpo[campo]
  if (valor === undefined || valor === null) return null
  const numero =
    typeof valor === "number" ? valor : Number(String(valor).trim())
  if (
    !Number.isSafeInteger(numero) ||
    numero <= 0 ||
    (typeof valor === "string" && !/^\d+$/.test(valor.trim()))
  ) {
    throw new BadRequestException(`Valor inválido para ${coluna}: use inteiro positivo`)
  }
  return numero
}

function tagsOpcionais(
  corpo: Record<string, unknown>,
): string[] | null {
  const valor = corpo["tags"]
  if (valor === undefined || valor === null) return null
  if (Array.isArray(valor)) {
    if (valor.some((t) => typeof t !== "string")) {
      throw new BadRequestException("Valor inválido para tags: use lista de textos")
    }
    const limpas = valor.map((t) => (t as string).trim()).filter((t) => t.length > 0)
    return limpas.length > 0 ? [...new Set(limpas)] : null
  }
  if (typeof valor === "string") {
    const partes = valor
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
    return partes.length > 0 ? [...new Set(partes)] : null
  }
  throw new BadRequestException("Valor inválido para tags: use lista de textos")
}

/**
 * Validação pura do body de criação (testável isolada). Chaves fora do
 * whitelist → 400 `Campo inválido:` (mesma família de mensagens do
 * CrudService.normalizarChaves).
 */
export function montarNovoAsset(corpo: unknown): NovoAssetEscrita {
  if (corpo === null || typeof corpo !== "object" || Array.isArray(corpo)) {
    throw new BadRequestException("Corpo da requisição deve ser um objeto")
  }
  const bruto = corpo as Record<string, unknown>
  for (const chave of Object.keys(bruto)) {
    if (!(CAMPOS_DE_CRIACAO_ASSETS as readonly string[]).includes(chave)) {
      throw new BadRequestException(`Campo inválido: ${chave}`)
    }
  }

  const url = textoObrigatorio(bruto, "url", "url é obrigatória")

  const hashBruto = bruto["hash"]
  let hash: string | null = null
  if (hashBruto !== undefined && hashBruto !== null) {
    if (typeof hashBruto !== "string" || !HASH_SHA256_HEX.test(hashBruto.trim())) {
      throw new BadRequestException(
        "Valor inválido para hash: use sha256 em hexadecimal (64 caracteres)",
      )
    }
    hash = hashBruto.trim().toLowerCase()
  }

  const tipo = textoOpcional(bruto, "tipo")
  if (tipo !== null && !(TIPOS_ASSET as readonly string[]).includes(tipo)) {
    throw new BadRequestException(
      `Valor inválido para tipo: use um de: ${TIPOS_ASSET.join(", ")}`,
    )
  }

  const origem = textoOpcional(bruto, "origem")
  if (origem !== null && origem !== "job" && origem !== "upload") {
    throw new BadRequestException("Valor inválido para origem: use um de: job, upload")
  }

  return {
    tipo,
    url,
    hash,
    tags: tagsOpcionais(bruto),
    origem,
    jobId: inteiroOpcional(bruto, "jobId", "job_id"),
    pecaOrigemId: inteiroOpcional(bruto, "pecaOrigemId", "peca_origem_id"),
    tema: textoOpcional(bruto, "tema"),
    campanhaId: inteiroOpcional(bruto, "campanhaId", "campanha_id"),
    assetOrigemId: inteiroOpcional(bruto, "assetOrigemId", "asset_origem_id"),
  }
}

export interface ContextoCriacaoAssets {
  projeto: ProjetoResumo
  /** Identificador do ator para audit_log (ex.: `usuario:12`). */
  ator: string
  corpo: unknown
  escopoOrganizacao?: RequisicaoComEscopoOrganizacao["escopoOrganizacao"]
}

export interface ContextoExclusaoAssets {
  projeto: ProjetoResumo
  ator: string
  id: number
  escopoOrganizacao?: RequisicaoComEscopoOrganizacao["escopoOrganizacao"]
}

export interface RespostaCriacaoAssets {
  /** 200 = colisão de hash (nada criado); 201 = registro novo. */
  status: 200 | 201
  corpo: Record<string, unknown>
}

@Injectable()
export class AssetsEscritaService {
  constructor(
    @Inject(CrudService) private readonly crud: CrudService,
    @Inject(ASSETS_ESCRITA_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeEscritaAssets,
    @Inject(ASSETS_LEITOR_CONTEUDO)
    private readonly leitorConteudo: LeitorDeConteudoAssets,
  ) {}

  private async escritaDo(
    projeto: ProjetoResumo,
  ): Promise<EscritaAssets> {
    return this.resolvedor.paraProjeto(projeto.id)
  }

  async criar(ctx: ContextoCriacaoAssets): Promise<RespostaCriacaoAssets> {
    // Delegação LITERAL para os demais projetos — comportamento vigente
    // intacto (validações, extensão de escopo, auditoria do CRUD).
    if (ctx.projeto.slug !== SLUG_BIBLIOTECA) {
      const linha = await this.crud.criar(
        ctx.projeto,
        "assets",
        ctx.corpo,
        ctx.escopoOrganizacao,
      )
      return { status: 201, corpo: linha }
    }

    if (!PERFIS_PODEM_CRIAR.includes(ctx.projeto.perfil)) {
      throw new ForbiddenException("Perfil insuficiente para esta operação")
    }

    const novo = montarNovoAsset(ctx.corpo)
    const escrita = await this.escritaDo(ctx.projeto)

    // Hash ausente + conteúdo acessível → sha256 do objeto (armazenado em
    // lowercase; o schema usa `utf8mb4_bin` — igualdade é case-sensitive).
    let hash = novo.hash
    if (hash === null) {
      const calculado = await this.leitorConteudo.sha256DaUrl(novo.url)
      if (calculado !== null && !HASH_SHA256_HEX.test(calculado)) {
        throw new InternalServerErrorException(
          "falha ao calcular hash do conteúdo",
        )
      }
      hash = calculado !== null ? calculado.toLowerCase() : null
    }

    if (hash !== null) {
      const existente = await escrita.buscarPorHash(hash)
      if (existente) {
        return {
          status: 200,
          corpo: { ...projecaHttp(existente), deduplicado: true },
        }
      }
    }

    const resultado = await escrita.inserir({ ...novo, hash })
    if (resultado.duplicado) {
      if (resultado.linha === null) {
        // Corrida com DELETE entre o INSERT e a rebusca — o registro do
        // concorrente sumiu; não recriamos às cegas (500 explícito).
        throw new ConflictException("Registro duplicado")
      }
      return {
        status: 200,
        corpo: { ...projecaHttp(resultado.linha), deduplicado: true },
      }
    }
    if (resultado.linha === null) {
      throw new InternalServerErrorException(
        "asset criado sem linha recuperável",
      )
    }
    return {
      status: 201,
      corpo: { ...projecaHttp(resultado.linha), deduplicado: false },
    }
  }

  async excluir(ctx: ContextoExclusaoAssets): Promise<{ ok: boolean }> {
    if (ctx.projeto.slug !== SLUG_BIBLIOTECA) {
      await this.crud.remover(
        ctx.projeto,
        "assets",
        ctx.id,
        ctx.escopoOrganizacao,
      )
      return { ok: true }
    }

    const escrita = await this.escritaDo(ctx.projeto)
    const linha = await escrita.obterPorId(ctx.id)
    if (linha === null) {
      throw new NotFoundException("Registro não encontrado")
    }

    const bloqueio = await escrita.motivoBloqueioExclusao(ctx.id)
    if (bloqueio !== null) {
      await escrita.registrarAudit({
        ator: ctx.ator,
        acao: ACAO_ASSET_EXCLUSAO_BLOQUEADA,
        entidade: ENTIDADE_ASSETS,
        entidadeId: ctx.id,
        payload: {
          motivo: bloqueio.motivo,
          pecaId: bloqueio.pecaId,
          caminho: bloqueio.caminho,
          url: linha.url,
          hash: linha.hash,
        },
      })
      throw new ConflictException(bloqueio.motivo)
    }

    const removida = await escrita.excluir(ctx.id)
    if (!removida) {
      // Corrida: outro pedido excluiu entre a checagem e o DELETE.
      throw new NotFoundException("Registro não encontrado")
    }
    await escrita.registrarAudit({
      ator: ctx.ator,
      acao: ACAO_ASSET_EXCLUIDO,
      entidade: ENTIDADE_ASSETS,
      entidadeId: ctx.id,
      payload: {
        url: linha.url,
        hash: linha.hash,
        jobId: linha.jobId,
        pecaOrigemId: linha.pecaOrigemId,
        assetOrigemId: linha.assetOrigemId,
      },
    })
    return { ok: true }
  }
}
