/**
 * AssetsReusoService — "usar como referência" e "remixar" com cadeia de
 * origem (macro #11, "Biblioteca de assets", subtarefa 4 — REQ-F-034).
 *
 * Regras de negócio (nenhuma aqui toca provider, fila ou geração):
 *
 *  - REFERENCIAR (`POST :slug/assets/:id/referenciar`, corpo opcional
 *    `{briefId}`): devolve o contexto reutilizável do asset (url, tipo,
 *    tema, tags e `promptFinal` do job de origem quando houver) e, com
 *    `briefId`, ANEXA `{assetId, em}` a `briefs.modeloOverrides.referencias[]`
 *    — merge que preserva todas as demais chaves do JSON, brief em qualquer
 *    status, SEM criar job e SEM disparar geração (UC-10: geração só entra
 *    pelo fluxo aprovado do brief). JSON do brief que não seja objeto (ou
 *    `referencias` que não seja lista) → 409: nunca se sobrescreve dado
 *    degenerado às cegas. Sempre auditado (`asset_referenciado`).
 *
 *  - REMIXAR (`POST :slug/assets/:id/remixar`): cria asset derivado com
 *    `assetOrigemId` = asset de origem; `url` obrigatória (artefato do
 *    remix); `tema`/`tags`/`campanhaId` editáveis (ausentes herdam da
 *    origem); `pecaOrigemId` do corpo ou herdada; `tipo`/`origem` herdados;
 *    `jobId` NULL e `hash` NULL — NUNCA cria job/peça nem chama provider
 *    (geração é t3/fora de escopo; o INSERT é o MESMO caminho da criação,
 *    subtarefa 3). Remix de asset de peça publicada é permitido: o original
 *    não é tocado. Auditado (`asset_remixado`).
 *
 *  - CADEIA (`GET :slug/assets/:id/cadeia`): caminhada por `assetOrigemId`
 *    de volta à origem, com guarda de ciclo (ids visitados) e teto de
 *    `CADEIA_TETO_SALTOS` saltos; resposta `origem→...→asset` com ids, urls
 *    e vínculos de peça, sinalizando `ciclo`/`truncada` quando a caminhada
 *    foi interrompida (dado corrompido nunca trava a request).
 *
 * Perfis: as três rotas exigem admin/gerente/operador (controller) — a
 * biblioteca é o fluxo de trabalho do produtor; visualizador não remixar nem
 * referencia. `slug` fora do projeto ou ≠ marketingglobal → 404 (mesma
 * validação da busca, AssetsController).
 */
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common"

import { ENTIDADE_ASSETS, type NovoAssetEscrita } from "./assets.escrita"
import { projecaHttp, type AssetNaBiblioteca } from "./assets.service"
import { type LinhaAsset } from "./assets.repositorio"
import {
  ASSETS_REUSO_RESOLVEDOR,
  CADEIA_TETO_SALTOS,
  ACAO_ASSET_REFERENCIADO,
  ACAO_ASSET_REMIXADO,
  type ResolvedorDeReusoAssets,
} from "./assets.reuso"

// ============================================================================
// Validação pura de corpo (mesma família de mensagens de `montarNovoAsset`)
// ============================================================================

/** Chaves aceitas no body de remix — whitelist fechado (400 fora dela). */
export const CAMPOS_DE_REMIX_ASSETS = [
  "url",
  "tema",
  "tags",
  "campanhaId",
  "pecaOrigemId",
] as const

/** Chaves aceitas no body de referenciar. */
export const CAMPOS_DE_REFERENCIA_ASSETS = ["briefId"] as const

export interface CorpoRemixAssets {
  url: string
  tema: string | null
  tags: string[] | null
  campanhaId: number | null
  pecaOrigemId: number | null
}

function exigirObjeto(bruto: unknown): Record<string, unknown> {
  if (bruto === undefined || bruto === null) return {}
  if (typeof bruto !== "object" || Array.isArray(bruto)) {
    throw new BadRequestException("Corpo da requisição deve ser um objeto")
  }
  return bruto as Record<string, unknown>
}

function validarWhitelist(bruto: Record<string, unknown>, campos: readonly string[]): void {
  for (const chave of Object.keys(bruto)) {
    if (!campos.includes(chave)) {
      throw new BadRequestException(`Campo inválido: ${chave}`)
    }
  }
}

function textoObrigatorioRemix(bruto: Record<string, unknown>): string {
  const valor = bruto["url"]
  if (valor === undefined || valor === null) {
    throw new BadRequestException("url é obrigatória")
  }
  if (typeof valor !== "string" || valor.trim().length === 0) {
    throw new BadRequestException("Valor inválido para url: use texto")
  }
  return valor.trim()
}

function temaOpcional(bruto: Record<string, unknown>): string | null {
  const valor = bruto["tema"]
  if (valor === undefined || valor === null) return null
  if (typeof valor !== "string") {
    throw new BadRequestException("Valor inválido para tema: use texto")
  }
  return valor.trim().length > 0 ? valor.trim() : null
}

/** `tags` aceita lista ou CSV — normalização idêntica à criação (t3). */
function tagsRemix(bruto: Record<string, unknown>): string[] | null {
  const valor = bruto["tags"]
  if (valor === undefined || valor === null) return null
  if (Array.isArray(valor)) {
    if (valor.some((t) => typeof t !== "string")) {
      throw new BadRequestException("Valor inválido para tags: use lista de textos")
    }
    const limpas = valor
      .map((t) => (t as string).trim())
      .filter((t) => t.length > 0)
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

function fkOpcional(
  bruto: Record<string, unknown>,
  campo: string,
  coluna: string,
): number | null {
  const valor = bruto[campo]
  if (valor === undefined || valor === null) return null
  const numero = typeof valor === "number" ? valor : Number(String(valor).trim())
  if (
    !Number.isSafeInteger(numero) ||
    numero <= 0 ||
    (typeof valor === "string" && !/^\d+$/.test(valor.trim()))
  ) {
    throw new BadRequestException(`Valor inválido para ${coluna}: use inteiro positivo`)
  }
  return numero
}

/** Body de remix → `CorpoRemixAssets` ou 400 (mensagens da família t3). */
export function montarCorpoRemix(corpo: unknown): CorpoRemixAssets {
  const bruto = exigirObjeto(corpo)
  validarWhitelist(bruto, CAMPOS_DE_REMIX_ASSETS)
  return {
    url: textoObrigatorioRemix(bruto),
    tema: temaOpcional(bruto),
    tags: tagsRemix(bruto),
    campanhaId: fkOpcional(bruto, "campanhaId", "campanha_id"),
    pecaOrigemId: fkOpcional(bruto, "pecaOrigemId", "peca_origem_id"),
  }
}

/** Body de referenciar → `briefId` ou null (corpo ausente/vazio = só contexto). */
export function montarBriefReferencia(corpo: unknown): number | null {
  if (corpo === undefined || corpo === null) return null
  const bruto = exigirObjeto(corpo)
  validarWhitelist(bruto, CAMPOS_DE_REFERENCIA_ASSETS)
  return fkOpcional(bruto, "briefId", "brief_id")
}

// ============================================================================
// Merge de `briefs.modeloOverrides.referencias[]` (função pura)
// ============================================================================

export interface ResultadoMergeReferencias {
  /** JSON completo a gravar (demais chaves preservadas). */
  overrides: Record<string, unknown>
  /** Entrada anexada (`em` = ISO-8601 do anexo). */
  referencia: { assetId: number; em: string }
}

/**
 * Anexa `{assetId, em}` a `referencias[]` preservando TODAS as demais chaves
 * do JSON e as referências já existentes (anexar, nunca substituir — cada
 * uso é um evento com timestamp próprio). Dado degenerado (overrides não
 * objeto / `referencias` não lista) → 409: merge seguro é impossível e
 * sobrescrever perderia informação.
 */
export function mesclarReferenciasBrief(
  atual: unknown,
  assetId: number,
  em: string,
): ResultadoMergeReferencias {
  let base: Record<string, unknown>
  if (atual === undefined || atual === null) {
    base = {}
  } else if (typeof atual === "object" && !Array.isArray(atual)) {
    base = { ...(atual as Record<string, unknown>) }
  } else {
    throw new ConflictException(
      "briefs.modeloOverrides não é um objeto — merge de referências impossível",
    )
  }

  const refs = base["referencias"]
  let lista: unknown[]
  if (refs === undefined || refs === null) {
    lista = []
  } else if (Array.isArray(refs)) {
    lista = [...refs]
  } else {
    throw new ConflictException(
      "briefs.modeloOverrides.referencias não é uma lista — merge de referências impossível",
    )
  }

  const referencia = { assetId, em }
  lista.push(referencia)
  base["referencias"] = lista
  return { overrides: base, referencia }
}

// ============================================================================
// Cadeia de origem (caminhada pura sobre um loader)
// ============================================================================

/** Elo da cadeia: identidade + url + vínculos de peça/job (REQ-F-034). */
export interface EloCadeiaAsset {
  id: number
  url: string
  tipo: string | null
  /** Vínculos de peça: job de origem e peça da qual o asset é origem. */
  jobId: number | null
  pecaOrigemId: number | null
  /** Próximo elo rumo à origem (null = raiz). */
  assetOrigemId: number | null
  criadoEm: string | null
}

export interface ResultadoCadeiaAssets {
  /** Ordem origem→...→asset (topológica de criação). */
  itens: EloCadeiaAsset[]
  total: number
  /** true se a caminhada parou por ciclo (dado corrompido). */
  ciclo: boolean
  /** true se parou por teto de saltos ou elo apontando para asset inexistente. */
  truncada: boolean
  teto: number
}

export function projetarEloCadeia(linha: LinhaAsset): EloCadeiaAsset {
  return {
    id: linha.id,
    url: linha.url,
    tipo: linha.tipo,
    jobId: linha.jobId,
    pecaOrigemId: linha.pecaOrigemId,
    assetOrigemId: linha.assetOrigemId,
    criadoEm: linha.criadoEm,
  }
}

/**
 * Caminha `assetOrigemId` de `primeiro` até a raiz. Guarda de ciclo: ids já
 * visitados encerram a caminhada com `ciclo: true` (apontar para si mesmo ou
 * para um ancestral é o mesmo caso). Teto: no máximo `teto` saltos
 * (parada com `truncada: true`); elo que aponta para asset inexistente
 * também truncada (ponteira órfã é dado corrompido, não 500). O resultado é
 * invertido no fim: origem primeiro, asset consultado por último.
 */
export async function caminharCadeiaAssets(
  primeiro: LinhaAsset,
  obter: (id: number) => Promise<LinhaAsset | null>,
  teto: number = CADEIA_TETO_SALTOS,
): Promise<ResultadoCadeiaAssets> {
  const visitados = new Set<number>([primeiro.id])
  const elos: EloCadeiaAsset[] = [projetarEloCadeia(primeiro)]
  let atual = primeiro
  let ciclo = false
  let truncada = false
  let saltos = 0

  while (atual.assetOrigemId !== null && atual.assetOrigemId !== undefined) {
    const origemId = atual.assetOrigemId
    if (visitados.has(origemId)) {
      ciclo = true
      break
    }
    if (saltos >= teto) {
      truncada = true
      break
    }
    const proximo = await obter(origemId)
    if (proximo === null) {
      truncada = true
      break
    }
    visitados.add(proximo.id)
    elos.push(projetarEloCadeia(proximo))
    atual = proximo
    saltos += 1
  }

  elos.reverse()
  return { itens: elos, total: elos.length, ciclo, truncada, teto }
}

// ============================================================================
// Service
// ============================================================================

export interface ContextoReferencia {
  projetoId: number
  ator: string
  assetId: number
  corpo: unknown
}

export interface ContextoRemix {
  projetoId: number
  ator: string
  assetId: number
  corpo: unknown
}

export interface ContextoCadeia {
  projetoId: number
  assetId: number
}

export interface ContextoReusoAsset {
  assetId: number
  url: string
  tipo: string | null
  tema: string | null
  tags: string[] | null
  campanhaId: number | null
  /** Job de origem do asset (null em upload sem vínculo). */
  jobId: number | null
  /** `jobs.prompt_final` do job de origem quando houver. */
  promptFinal: string | null
  /** Brief anexado (null quando o corpo não traz briefId). */
  briefId: number | null
  /** Entrada anexada a `modeloOverrides.referencias[]` (null sem briefId). */
  referencia: { assetId: number; em: string } | null
}

@Injectable()
export class AssetsReusoService {
  constructor(
    @Inject(ASSETS_REUSO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeReusoAssets,
  ) {}

  /**
   * "Usar como referência": contexto reutilizável + anexo opcional ao brief.
   * Nenhuma escrita em jobs/pecas, nenhuma chamada a provider — o brief
   * continua em qualquer status e a geração segue sob responsabilidade do
   * orquestrador.
   */
  async referenciar(ctx: ContextoReferencia): Promise<ContextoReusoAsset> {
    const reuso = await this.resolvedor.paraProjeto(ctx.projetoId)
    const asset = await reuso.obterAsset(ctx.assetId)
    if (asset === null) {
      throw new NotFoundException("Registro não encontrado")
    }
    const promptFinal =
      asset.jobId !== null ? await reuso.promptFinalDoJob(asset.jobId) : null

    const briefId = montarBriefReferencia(ctx.corpo)
    let referencia: { assetId: number; em: string } | null = null
    if (briefId !== null) {
      const brief = await reuso.obterBrief(briefId)
      if (brief === null) {
        throw new NotFoundException("Registro não encontrado")
      }
      const em = new Date().toISOString()
      const mesclado = mesclarReferenciasBrief(brief.modeloOverrides, asset.id, em)
      const atualizado = await reuso.atualizarModeloOverridesBrief(
        briefId,
        mesclado.overrides,
      )
      if (!atualizado) {
        // Corrida: brief removido entre a leitura e o UPDATE — nada foi
        // gravado e nada é auditado como sucesso.
        throw new NotFoundException("Registro não encontrado")
      }
      referencia = mesclado.referencia
    }

    await reuso.registrarAudit({
      ator: ctx.ator,
      acao: ACAO_ASSET_REFERENCIADO,
      entidade: ENTIDADE_ASSETS,
      entidadeId: asset.id,
      payload: {
        assetId: asset.id,
        briefId,
        url: asset.url,
        tipo: asset.tipo,
        em: referencia?.em ?? null,
      },
    })

    return {
      assetId: asset.id,
      url: asset.url,
      tipo: asset.tipo,
      tema: asset.tema,
      tags: asset.tags,
      campanhaId: asset.campanhaId,
      jobId: asset.jobId,
      promptFinal,
      briefId,
      referencia,
    }
  }

  /**
   * "Remixar": cria o asset derivado apontando a origem. Não cria job nem
   * peça, não chama provider, não toca o asset de origem (inclusive quando
   * ele é origem de peça publicada — permitido por especificação).
   */
  async remixar(ctx: ContextoRemix): Promise<AssetNaBiblioteca> {
    const reuso = await this.resolvedor.paraProjeto(ctx.projetoId)
    const origem = await reuso.obterAsset(ctx.assetId)
    if (origem === null) {
      throw new NotFoundException("Registro não encontrado")
    }
    const corpo = montarCorpoRemix(ctx.corpo)

    const novo: NovoAssetEscrita = {
      // Não editáveis no remix (escopo da subtarefa): tipo e natureza de
      // origem são herdados; hash fica NULL (dedup é da criação, t3) e
      // jobId NULL — nenhum job é criado.
      tipo: origem.tipo,
      origem: origem.origem,
      url: corpo.url,
      hash: null,
      jobId: null,
      tema: corpo.tema ?? origem.tema,
      tags: corpo.tags ?? origem.tags,
      campanhaId: corpo.campanhaId ?? origem.campanhaId,
      // Vínculos de rastreabilidade (REQ-F-034):
      assetOrigemId: origem.id,
      pecaOrigemId: corpo.pecaOrigemId ?? origem.pecaOrigemId,
    }

    const resultado = await reuso.inserirAsset(novo)
    if (resultado.linha === null) {
      throw new InternalServerErrorException("asset criado sem linha recuperável")
    }
    const derivado = resultado.linha

    await reuso.registrarAudit({
      ator: ctx.ator,
      acao: ACAO_ASSET_REMIXADO,
      entidade: ENTIDADE_ASSETS,
      entidadeId: derivado.id,
      payload: {
        assetOrigemId: origem.id,
        url: derivado.url,
        pecaOrigemId: derivado.pecaOrigemId,
        tema: derivado.tema,
        tags: derivado.tags,
        campanhaId: derivado.campanhaId,
      },
    })

    return projecaHttp(derivado)
  }

  /** Cadeia de origem (origem→...→asset) com guarda de ciclo e teto. */
  async cadeia(ctx: ContextoCadeia): Promise<ResultadoCadeiaAssets> {
    const reuso = await this.resolvedor.paraProjeto(ctx.projetoId)
    const primeiro = await reuso.obterAsset(ctx.assetId)
    if (primeiro === null) {
      throw new NotFoundException("Registro não encontrado")
    }
    return caminharCadeiaAssets(primeiro, (id) => reuso.obterAsset(id))
  }
}
