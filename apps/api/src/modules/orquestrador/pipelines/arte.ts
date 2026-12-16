/**
 * PIPELINE DE ARTE — UC-01 (macro #11, subtarefa 4).
 *
 * `brief (formato=arte, aprovado_geracao)` → `pecas` rev=N em `fila` → job
 * `imagem` com custo ESTIMADO via `EnfileiradorService` → worker executa →
 * artefato no storage → `assets` (hash sha256 p/ dedup) → verificação mínima
 * da arte (decodificável + dimensões/peso do canal via config) → só então
 * `pecas.status = pronta`, com custo REAL registrado no job e por etapa em
 * `pecas.metadados`. Qualquer falha segue a política da subtarefa 3: a fila
 * faz retry (máx. 2, variação de prompt determinística) e esgotou → `falho`
 * + notificação; a PEÇA acompanha (fila↔gerando→falho) e nunca é publicada.
 *
 * Pontos de desenho:
 * - **Gravação exclusiva do orquestrador**: o pipeline escreve em
 *   `pecas`/`assets` por este repositório próprio; o CRUD genérico fica
 *   bloqueado para `jobs`/`pecas`/`assets` (marketingglobal.escopo).
 * - **Hook `preGeracao`**: ponto de acoplamento da t4 (validador faceless e
 *   guard-rail de orçamento) SEM alteração deste arquivo — hooks registrados
 *   no token `ORQUESTRADOR_ARTE_GANCHOS` rodam antes de QUALQUER escrita;
 *   bloqueio → nada é criado (nem peça, nem job).
 * - **Sem hardcode**: provedor vem de `brief.modeloOverrides.imagem` ou da
 *   primeira linha ativa `tipo=image` de `provedores_modelos` (`/config`).
 * - **Idempotência**: retomada de job cujo artefato já virou peça `pronta`
 *   no-op; crash entre upload e transição re-executa e o dedup por hash
 *   reaproveita o asset (nada é sobrescrito: chaves `asset/{id}/…` são
 *   imutáveis e peça antiga permanece intacta).
 *
 * O handler assume o `jobs.tipo = "imagem"` no worker via `registrarHandler`
 * (§FR-02.1). Jobs de imagem SEM o marcador de pipeline (`entrada.pipeline`)
 * — ex.: B-roll do pipeline de vídeo — passam pelo caminho padrão de
 * adapter da subtarefa 3, preservados por `repassarAdapter`.
 */
import { createHash } from "node:crypto"
import { Readable } from "node:stream"

import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../common/fila/tipos"
import { classificarErro, erroDeStatusHttp } from "../adapters/contratos"
import type { AdapterGeracao } from "../adapters/contratos"
import { EnfileiradorService } from "../enfileirador.service"
import { OrquestradorWorker } from "../orquestrador-worker"
import type { ContextoExecucaoJob, ResultadoHandlerJob } from "../orquestrador-worker"
import { ProvedorRegistry } from "../adapters/registry"
import {
  RepositorioPipelineArteMemoria,
  urlPendenteAsset,
} from "./arte.repositorio"
import type {
  CampanhaArte,
  CanalArte,
  EventoPipelineArte,
  ResolvedorDeRepositorioArte,
  RepositorioPipelineArte,
} from "./arte.repositorio"
import {
  mimeDaImagem,
  resolverEspecificacaoCanal,
  verificarArte,
} from "./verificacao-arte"
import type { DadosImagem, EspecificacaoArte } from "./verificacao-arte"
import { construirEspelhoChecklist, itensDeResultadoArte } from "./verificacao/contratos"
import { podeMarcarPronta } from "./verificacao/guarda"

const EXT_POR_FORMATO = { png: "png", jpeg: "jpg", webp: "webp" } as const

/** Chave do marcador de pipeline dentro de `jobs.logs.entrada`. */
export const CHAVE_META_PIPELINE = "pipeline"

/** Chave do brand kit em `configuracoes` (mesma gravada pela tela /config). */
export const CHAVE_CONFIG_BRANDKIT = "brandkit"

/**
 * Brand kit de `configuracoes` → parâmetros do adapter (subtarefa 7 —
 * REQ-F-037). Sem brand kit gravado devolve `{}`: comportamento anterior
 * intato. `paleta` espelha o sub-objeto de cores quando existe (é o que
 * flux-comfy lê primeiro em `parametros.paleta`); `brandkit` entrega o kit
 * completo (fontes/tom) a adapters que quiserem.
 */
export function parametrosBrandKit(
  brandkit: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!brandkit || typeof brandkit !== "object" || Array.isArray(brandkit)) return {}
  if (Object.keys(brandkit).length === 0) return {}
  const paletaBruta = brandkit.paleta
  const paleta =
    paletaBruta && typeof paletaBruta === "object" && !Array.isArray(paletaBruta)
      ? (paletaBruta as Record<string, unknown>)
      : brandkit
  return { brandkit, paleta }
}

/**
 * Merge de precedência dos parâmetros do adapter de imagem (task p17 —
 * canalização `provedores_modelos.parametros` → `entrada.parametros`):
 *
 * `linha.parametros` (base: workflow, noPrompt, clientId, pollIntervalMs,
 * largura/altura…) < campos computados do pipeline (`size`, `modelo`, `tema`) <
 * brand kit (`paleta`/`brandkit` da config vencem a paleta do row).
 *
 * Linha sem `parametros` = exatamente o comportamento anterior (base vazia).
 * O merge NÃO filtra chaves: é o cadastro da linha que decide o que viaja —
 * adapters ignoram o que não conhecem (ex.: openai_compat usa só `size`; o
 * `workflow` só aparece em linhas que o cadastraram).
 */
export function mesclarParametrosArte(
  linhaParametros: Record<string, unknown> | null | undefined,
  computados: Record<string, unknown>,
  brandkit: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const base =
    linhaParametros && typeof linhaParametros === "object" && !Array.isArray(linhaParametros)
      ? linhaParametros
      : {}
  return { ...base, ...computados, ...parametrosBrandKit(brandkit) }
}

/** Meta gravada no job — identifica o caminho de arte e carrega o contexto. */
export interface MetaPipelineArte {
  origem: "arte"
  pecaId: number
  briefId: number
  rev: number
  canalId: number | null
  campanhaId: number | null
  /** Política de verificação congelada no enfileiramento (retry determinístico). */
  especificacao: EspecificacaoArte
  utm: UtmArte
}

export interface UtmArte {
  source: string
  campaign: string
  content: string
  query: string
  /** URL encurtada rastreadora; null quando `shortlink.base` não configurado. */
  shortlink: string | null
}

// ============================================================================
// Hook pré-geração (ponto de acoplamento da t4: faceless + orçamento)
// ============================================================================

export interface ContextoGanchoPreGeracaoArte {
  projetoId: number
  briefId: number
  rev: number
  prompt: string
  /** Custo estimado do job de imagem (centavos) — já resolvido do /config. */
  custoEstimadoCentavos: number
  canal: CanalArte
  campanha: CampanhaArte | null
  especificacao: EspecificacaoArte
  /**
   * Confirmação UC-09 da sessão (subtarefa 5): `true` somente quando o Admin
   * confirmou o estouro explicitamente no pedido. Aditivo — fakes antigos da
   * t4 simplesmente ignoram o campo (e o gancho trata ausente como `false`).
   */
  confirmarEstouro?: boolean
  /** Autor da confirmação (ator da auditoria `audit_log.ator`). */
  confirmarEstouroAtor?: string
}

export type ResultadoGanchoPreGeracaoArte =
  | void
  | false
  | { bloquearMotivo?: string; prompt?: string }

export type GanchoPreGeracaoArte = (
  ctx: ContextoGanchoPreGeracaoArte,
) => ResultadoGanchoPreGeracaoArte | Promise<ResultadoGanchoPreGeracaoArte>

/** Bloqueio de pré-geração (faceless/orçamento/veto manual) — sem writes. */
export class ErroPreGeracaoArte extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "ErroPreGeracaoArte"
  }
}

// ============================================================================
// Contrato de storage mínimo (StorageService é estruturalmente compatível)
// ============================================================================

export interface GravadorArtefato {
  gravarAsset(
    assetId: number,
    arquivo: string,
    fonte: Readable,
    contentType: string,
    byteSizeDeclarado?: number,
  ): Promise<{ chave: string }>
}

// ============================================================================
// Helpers puros (exportados para specs)
// ============================================================================

/** Lê o marcador de pipeline arte de uma `entrada` de job; null = job comum. */
export function lerMetaPipelineArte(
  entrada: Record<string, unknown> | null | undefined,
): MetaPipelineArte | null {
  const bruto = entrada?.[CHAVE_META_PIPELINE]
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null
  const meta = bruto as Record<string, unknown>
  if (meta.origem !== "arte" || typeof meta.pecaId !== "number") return null
  if (!meta.especificacao || typeof meta.especificacao !== "object") return null
  return meta as unknown as MetaPipelineArte
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function slugCanal(nome: string, tipo: string): string {
  const slug = nome
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug || tipo || "canal"
}

/** `utm_source=<canal>&utm_campaign=<campanha>&utm_content=<pecaId>`. */
export function montarUtmArte(
  canal: CanalArte,
  campanha: CampanhaArte | null,
  pecaId: number,
  shortlinkBase: string | null,
): UtmArte {
  const source = slugCanal(canal.nome, canal.tipo)
  const campaign = campanha?.utmCampaign?.trim() || "organico"
  const content = String(pecaId)
  const query = `utm_source=${encodeURIComponent(source)}&utm_campaign=${encodeURIComponent(
    campaign,
  )}&utm_content=${encodeURIComponent(content)}`
  const base = shortlinkBase?.trim().replace(/\/+$/, "")
  const shortlink = base ? `${base}/p/${content}?${query}` : null
  return { source, campaign, content, query, shortlink }
}

/** Prompt padrão do brief (override explícito do brief/pedinte vence). */
export function montarPromptArte(brief: {
  titulo: string
  tema: string
  objetivo: string | null
  observacoes: string | null
}): string {
  const partes = [
    brief.titulo.trim(),
    `Tema: ${brief.tema.trim()}`,
    brief.objetivo ? `Objetivo da peça: ${brief.objetivo}` : null,
    brief.observacoes?.trim() ? `Observações: ${brief.observacoes.trim()}` : null,
  ].filter((p): p is string => Boolean(p && p.trim()))
  return partes.join("\n")
}

/**
 * Prompt efetivo do pedido no formato arte/carrossel (extraído do `iniciar`
 * sem mudança de comportamento): prompt explícito > prompt do override
 * `modeloOverrides.imagem` > template do brief. Usado pelo `iniciar` e pela
 * estimativa dry-run (POST /geracao/estimativa) — MESMA resolução, zero drift.
 */
export function promptDoPedido(
  brief: { modeloOverrides?: Record<string, unknown> | null },
  promptExplicito?: string | null,
): string {
  return (
    promptExplicito?.trim() ||
    (typeof (brief.modeloOverrides?.imagem as Record<string, unknown> | undefined)?.prompt ===
    "string"
      ? String((brief.modeloOverrides!.imagem as Record<string, unknown>).prompt).trim()
      : "") ||
    ""
  )
}

/**
 * Resolução da linha de imagem SEM hardcode (extraída do `iniciar` sem
 * mudança de comportamento): override do brief (`providerId` | `modelo`) >
 * default do agente (`preferido`) > 1ª linha image ativa. A estimativa
 * dry-run (POST /geracao/estimativa) usa a MESMA precedência do enfileiramento.
 */
export async function resolverLinhaImagemArte(
  registry: ProvedorRegistry,
  projetoId: number,
  brief: { modeloOverrides: Record<string, unknown> | null },
  preferido?: number | null,
  prefixoErro = "PipelineArte",
) {
  const override = (brief.modeloOverrides?.imagem ?? null) as Record<string, unknown> | null
  const providerId = override?.providerId
  const todos = await registry.listarResumos(projetoId)
  if (providerId != null) {
    const alvo = todos.find((l) => l.id === Number(providerId))
    if (!alvo || !alvo.ativo || alvo.tipo !== "image") {
      throw new Error(
        `${prefixoErro}: provedor ${String(providerId)} do brief não é um modelo de imagem ativo em /config`,
      )
    }
    return alvo
  }
  const porNome = override?.modelo
    ? todos.find(
        (l) =>
          l.ativo &&
          l.tipo === "image" &&
          l.nome.trim().toLowerCase() === String(override.modelo).trim().toLowerCase(),
      )
    : undefined
  if (porNome) return porNome
  // Default do agente (t8): só vale se a linha existir ativa e for image;
  // caso contrário cai no resolvedor padrão (1ª ativa) sem quebrar a fila.
  if (preferido != null) {
    const pref = todos.find(
      (l) => l.id === Number(preferido) && l.ativo && l.tipo === "image",
    )
    if (pref) return pref
  }
  const alvo = todos.find((l) => l.ativo && l.tipo === "image")
  if (!alvo) {
    throw new Error(
      `${prefixoErro}: nenhum modelo ativo do tipo image em provedores_modelos (/config)`,
    )
  }
  return alvo
}

/**
 * Entrada base do job de imagem (extraída do `iniciar` sem mudança de
 * comportamento) — usada pelo `iniciar` e pela estimativa dry-run.
 */
export function montarEntradaArte(
  brief: { tema: string },
  linha: { nome: string; parametros?: Record<string, unknown> | null },
  especificacao: EspecificacaoArte,
  prompt: string,
  brandkit?: Record<string, unknown> | null,
) {
  const tamanho = `${especificacao.larguraMinima}x${especificacao.alturaMinima}`
  return {
    prompt,
    quantidade: 1,
    unidadesEstimadas: 1,
    // Precedência (mesclarParametrosArte): linha.parametros < computados <
    // brandkit. É assim que o `workflow` cadastrado no provedor chega ao
    // adapter comfyui sem que nenhum host/graph seja hardcoded.
    parametros: mesclarParametrosArte(
      linha.parametros,
      { size: tamanho, modelo: linha.nome, tema: brief.tema },
      brandkit,
    ),
  }
}

type FetchFn = (input: string, init?: { signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}>

/**
 * Artefato do adapter (`b64_json` | data URL | URL http(s) | bytes | objeto
 * `{b64_json|url|bytes}` | lista) → `Uint8Array`. Resposta sem conteúdo útil
 * é falha PERMANENTE (retry não resolve payload inexistente).
 */
export async function bytesDoArtefato(
  artefato: unknown,
  signal?: AbortSignal,
  fetchFn: typeof fetch | FetchFn = fetch,
): Promise<Uint8Array> {
  if (artefato == null) {
    throw new FalhaPermanenteError("resposta do provedor de imagem sem artefato")
  }
  if (artefato instanceof Uint8Array) {
    if (artefato.length === 0) throw new FalhaPermanenteError("artefato de imagem vazio")
    return artefato
  }
  if (Array.isArray(artefato)) {
    if (artefato.length === 0) throw new FalhaPermanenteError("lista de artefatos vazia")
    return bytesDoArtefato(artefato[0], signal, fetchFn)
  }
  if (typeof artefato === "object") {
    const bruto = artefato as Record<string, unknown>
    const candidato = bruto.b64_json ?? bruto.base64 ?? bruto.bytes ?? bruto.data ?? bruto.url
    if (candidato === undefined) {
      throw new FalhaPermanenteError("artefato de imagem sem conteúdo reconhecível")
    }
    return bytesDoArtefato(candidato, signal, fetchFn)
  }
  if (typeof artefato !== "string" || !artefato.trim()) {
    throw new FalhaPermanenteError("artefato de imagem sem conteúdo reconhecível")
  }
  const texto = artefato.trim()
  if (texto.startsWith("data:")) {
    const virgula = texto.indexOf(",")
    const payload = virgula >= 0 ? texto.slice(virgula + 1) : ""
    const bytes = Uint8Array.from(Buffer.from(payload, "base64"))
    if (bytes.length === 0) throw new FalhaPermanenteError("data URL de imagem vazia")
    return bytes
  }
  if (/^https?:\/\//i.test(texto)) {
    let resposta: Awaited<ReturnType<FetchFn>>
    try {
      resposta = await fetchFn(texto, { signal })
    } catch (erro) {
      throw new FalhaTransitoriaError(
        `download do artefato do provedor falhou: ${erro instanceof Error ? erro.message : String(erro)}`,
        { cause: erro },
      )
    }
    if (!resposta.ok) {
      const corpo = await resposta.text().catch(() => "")
      throw erroDeStatusHttp(resposta.status, corpo)
    }
    const bytes = new Uint8Array(await resposta.arrayBuffer())
    if (bytes.length === 0) throw new FalhaPermanenteError("download do artefato voltou vazio")
    return bytes
  }
  // base64 puro (OpenAI `b64_json`): leniente por natureza — a verificação de
  // bytes (assinatura de imagem) é o gate real logo abaixo.
  const bytes = Uint8Array.from(Buffer.from(texto, "base64"))
  if (bytes.length === 0) throw new FalhaPermanenteError("artefato de imagem não é base64 válido")
  return bytes
}

// ============================================================================
// Pipeline
// ============================================================================

export interface PipelineArteDeps {
  arte: ResolvedorDeRepositorioArte
  enfileirador: EnfileiradorService
  registry: ProvedorRegistry
  storage: GravadorArtefato
  ganchos?: GanchoPreGeracaoArte[]
}

export interface IniciarArteArgs {
  projetoId: number
  briefId: number
  /** Revisão (default 1). Rev nova NUNCA sobrescreve a peça anterior. */
  rev?: number
  /** Peça da qual esta revisão deriva (UC de recusa → rev+1). */
  pecaOrigemId?: number | null
  /** Prompt explícito do pedido (vence sobre brief/prompt do override). */
  prompt?: string
  /**
   * Linha de imagem preferida (default do agente na fachada de geração, t8).
   * Precedência: `briefs.modeloOverrides.imagem` > preferido > 1ª ativa.
   */
  provedorPreferido?: number | null
  /**
   * Confirmação UC-09 (subtarefa 5): viaja do body da request até o contexto
   * dos ganchos; `true` libera o estouro previsto com auditoria do ator.
   */
  confirmarEstouro?: boolean
  /** Usuário da sessão que confirmou (ator da auditoria). */
  confirmarEstouroAtor?: string
}

export interface ResultadoInicioArte {
  pecaId: number
  jobId: number
  rev: number
  custoEstimadoCentavos: number
  utm: UtmArte
  especificacao: EspecificacaoArte
}

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro)
}

/**
 * Classificação NA LÍNGUA DA FILA: `Falha{Transitoria,Permanente}` passam
 * direto — o `classificarErro` do contrato enxerga esses erros como unknown e
 * cai no default `permanente`, o que engoliria o retry da peça (bug pegado
 * pelo E2E da subtarefa 4). Qualquer outro erro segue o classificador do
 * contrato (adapter/status/cause).
 */
function classeDaFalha(erro: unknown): "transitorio" | "permanente" {
  if (erro instanceof FalhaTransitoriaError) return "transitorio"
  if (erro instanceof FalhaPermanenteError) return "permanente"
  return classificarErro(erro)
}

/** Falha DEFINITIVA para a peça (sem retry pendente na fila). */
function classifiqueDefinitiva(erro: unknown): boolean {
  return classeDaFalha(erro) === "permanente"
}

export class PipelineArte {
  constructor(private readonly deps: PipelineArteDeps) {}

  // ── UC-01: brief aprovado → peça + job em fila ───────────────────────────

  /**
   * Cria `pecas` (rev, status=fila) e enfileira o job `imagem` com custo
   * estimado. Pré-condições: brief `formato=arte` e `status=aprovado_geracao`
   * (geração nunca é decidida aqui), canal destino presente, provedor de
   * imagem resolvível em `/config`. Hooks `preGeracao` rodam ANTES de
   * qualquer escrita — bloqueio não deixa rastro.
   */
  async iniciar(args: IniciarArteArgs): Promise<ResultadoInicioArte> {
    const repo = await this.deps.arte.paraProjeto(args.projetoId)
    const rev = args.rev ?? 1
    if (!Number.isSafeInteger(rev) || rev < 1) {
      throw new Error(`PipelineArte: rev inválida ${String(args.rev)}`)
    }
    if (rev > 1 && args.pecaOrigemId == null) {
      throw new Error("PipelineArte: rev > 1 exige pecaOrigemId (linha de revisão)")
    }

    const brief = await repo.obterBrief(args.briefId)
    if (!brief) throw new Error(`PipelineArte: brief ${args.briefId} não existe`)
    if (brief.formato !== "arte") {
      throw new Error(`PipelineArte: brief ${brief.id} é de formato "${brief.formato}", não "arte"`)
    }
    if (brief.status !== "aprovado_geracao") {
      // rev+1 (correção de recusa) nasce de brief que o pipeline já consumiu:
      // `em_producao`/`concluido` são reentráveis SOMENTE com linha de revisão
      // explícita — geração nova continua exigindo aprovação formal.
      const reentrada =
        rev > 1 &&
        args.pecaOrigemId != null &&
        (brief.status === "em_producao" || brief.status === "concluido")
      if (!reentrada) {
        throw new Error(
          `PipelineArte: brief ${brief.id} está "${brief.status}"; geração exige "aprovado_geracao"`,
        )
      }
    }
    if (rev > 1) {
      const origem = await repo.obterPeca(args.pecaOrigemId as number)
      if (!origem || origem.briefId !== brief.id) {
        throw new Error(`PipelineArte: pecaOrigemId ${String(args.pecaOrigemId)} inválida para o brief`)
      }
    }
    if (brief.canalId == null) {
      throw new Error(`PipelineArte: brief ${brief.id} sem canal destino — sem política de dimensões`)
    }
    const canal = await repo.obterCanal(brief.canalId)
    if (!canal) throw new Error(`PipelineArte: canal ${String(brief.canalId)} não existe`)
    const campanha = await repo.obterCampanha(brief.campanhaId)
    // FR-01.2/REQ-F-037: brand kit ativo em /config viaja nos parâmetros do
    // adapter de imagem (flux-comfy consome `paleta`/`brandkit`). Ausente =
    // comportamento inalterado.
    const brandkit = await repo.obterConfiguracao(CHAVE_CONFIG_BRANDKIT)

    // Provedor/modelo SEM hardcode: override do brief → 1ª linha image ativa.
    const linha = await resolverLinhaImagemArte(
      this.deps.registry, args.projetoId, brief, args.provedorPreferido ?? null, "PipelineArte",
    )
    const especificacao = await resolverEspecificacaoCanal(canal, (chave) =>
      repo.obterConfiguracao(chave),
    )

    let prompt = promptDoPedido(brief, args.prompt) || montarPromptArte(brief)

    const entradaBase = montarEntradaArte(brief, linha, especificacao, prompt, brandkit)
    const custoEstimadoCentavos = await this.deps.enfileirador.custoEstimadoParaJob(args.projetoId, {
      tipo: "imagem",
      briefId: brief.id,
      provider: String(linha.id),
      modelo: linha.nome,
      prompt,
      rev,
      entrada: entradaBase,
    })

    // ── ganchos pré-geração (faceless/orçamento — t4) ──────────────────────
    for (const gancho of this.deps.ganchos ?? []) {
      let resultado: ResultadoGanchoPreGeracaoArte
      try {
        resultado = await gancho({
          projetoId: args.projetoId,
          briefId: brief.id,
          rev,
          prompt,
          custoEstimadoCentavos,
          canal,
          campanha,
          especificacao,
          confirmarEstouro: args.confirmarEstouro === true,
          confirmarEstouroAtor: args.confirmarEstouroAtor,
        })
      } catch (erro) {
        if (erro instanceof ErroPreGeracaoArte) throw erro
        throw new ErroPreGeracaoArte(`gancho pré-geração vetou a arte: ${mensagemDe(erro)}`, {
          cause: erro,
        })
      }
      if (resultado === false) {
        throw new ErroPreGeracaoArte("gancho pré-geração vetou a arte sem motivo")
      }
      if (resultado && typeof resultado === "object") {
        if (resultado.bloquearMotivo?.trim()) {
          throw new ErroPreGeracaoArte(
            `gancho pré-geração vetou a arte: ${resultado.bloquearMotivo.trim()}`,
          )
        }
        if (typeof resultado.prompt === "string" && resultado.prompt.trim()) {
          prompt = resultado.prompt.trim()
        }
      }
    }

    // ── peça (fila) + UTM + job ────────────────────────────────────────────
    const pecaId = await repo.criarPeca({
      briefId: brief.id,
      rev,
      formato: "arte",
      status: "fila",
      canalId: canal.id,
      pecaOrigemId: args.pecaOrigemId ?? null,
      metadados: { pipeline: "arte", rev, provedor: { id: linha.id, modelo: linha.nome } },
    })
    const baseShortlink = (await repo.obterConfiguracao("shortlink.base"))?.base
    const utm = montarUtmArte(
      canal,
      campanha,
      pecaId,
      typeof baseShortlink === "string" ? baseShortlink : null,
    )
    await repo.transicionarPeca(pecaId, {
      de: ["fila"],
      para: "fila",
      metadadosPatch: { utm },
    })

    const meta: MetaPipelineArte = {
      origem: "arte",
      pecaId,
      briefId: brief.id,
      rev,
      canalId: canal.id,
      campanhaId: brief.campanhaId,
      especificacao,
      utm,
    }
    const entrada = {
      ...montarEntradaArte(brief, linha, especificacao, prompt, brandkit),
      [CHAVE_META_PIPELINE]: meta,
      // UC-09 (t5): a confirmação explícita viaja REGISTRADA no job — o gate
      // do worker (`lerGuardrailsDoJob`) e a trilha de auditoria lêem daqui.
      // Ausente = não confirmado (contract da t4).
      ...(args.confirmarEstouro === true ? { guardrails: { confirmarEstouro: true } } : {}),
    } as NonNullable<Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"]>
    let jobId: number
    try {
      const enfileirado = await this.deps.enfileirador.enfileirarJob(args.projetoId, {
        tipo: "imagem",
        briefId: brief.id,
        provider: String(linha.id),
        modelo: linha.nome,
        prompt,
        rev,
        entrada,
      })
      jobId = enfileirado.job.id
    } catch (erro) {
      // Enfileiramento abortado: peça nunca chegou a rodar → falho explícito.
      await repo
        .transicionarPeca(pecaId, {
          de: ["fila"],
          para: "falho",
          metadadosPatch: { falha: { motivo: `enfileiramento falhou: ${mensagemDe(erro)}`, etapa: "enfileirar" } },
        })
        .catch(() => false)
      throw erro
    }

    await repo.marcarBriefEmProducao(brief.id)
    await this.anexarEvento(repo, jobId, {
      tipo: "arte.enfileirada",
      pecaId,
      rev,
      status: "fila",
      dados: { provedorId: linha.id, modelo: linha.nome, custoEstimadoCentavos },
    })
    return { pecaId, jobId, rev, custoEstimadoCentavos, utm, especificacao }
  }

  // ── registro no worker (§FR-02.1) ────────────────────────────────────────

  /** Assume `jobs.tipo = "imagem"`; jobs sem marcador arte caem no adapter padrão. */
  registrarNo(worker: OrquestradorWorker): void {
    worker.registrarHandler("imagem", (ctx) => this.executar(ctx))
  }

  private async executar(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const meta = lerMetaPipelineArte(ctx.entradaBase)
    if (!meta) return this.repassarAdapter(ctx)
    const repo = await this.deps.arte.paraProjeto(ctx.projetoId)
    try {
      return await this.processarArte(ctx, meta, repo)
    } catch (erro) {
      await this.tratarFalhaArte(ctx, meta, repo, erro)
      throw erro
    }
  }

  // ── caminho de arte ──────────────────────────────────────────────────────

  private async processarArte(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineArte,
    repo: RepositorioPipelineArte,
  ): Promise<ResultadoHandlerJob> {
    const peca = await repo.obterPeca(meta.pecaId)
    if (!peca) {
      throw new FalhaPermanenteError(`peça ${meta.pecaId} do pipeline de arte não existe`)
    }
    if (peca.status === "pronta" || peca.status === "aprovada") {
      // Retomada pós-crash: artifact já entregue; custo é re-persistido no-op.
      return {
        custoRealCentavos: ctx.job.custoRealCentavos ?? ctx.job.custoEstimadoCentavos ?? 0,
        promptFinal: null,
      }
    }
    if (!["fila", "gerando", "em_revisao"].includes(peca.status)) {
      throw new FalhaPermanenteError(
        `peça ${peca.id} está em "${peca.status}" — pipeline de arte só age em fila/gerando`,
      )
    }
    await repo.transicionarPeca(peca.id, { de: [peca.status], para: "gerando" })
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "arte.gerando",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      status: "gerando",
    })

    const adapter = ctx.adapter
    if (!adapter) {
      throw new FalhaPermanenteError(
        `nenhum adapter de imagem ativo em provedores_modelos para o job ${ctx.job.id}`,
      )
    }

    const { [CHAVE_META_PIPELINE]: _meta, ...entradaSemMeta } = ctx.entradaBase
    void _meta
    const r = await this.gerarComContabilidade(adapter, {
      ...entradaSemMeta,
      prompt: ctx.promptVariado,
    } as Parameters<AdapterGeracao["gerar"]>[0], ctx)

    const bytes = await bytesDoArtefato(r.artefato, ctx.signal)

    // Gate obrigatório: arte reprovada NUNCA chega a 'pronta'.
    const verificacao = verificarArte(bytes, meta.especificacao)
    const dados = verificacao.dados
    if (!verificacao.ok || !dados) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "arte.reprovada_na_verificacao",
        pecaId: peca.id,
        rev: meta.rev,
        attempt: ctx.attempt,
        motivo: verificacao.motivos.join("; "),
        dados: verificacao.dados ? { ...verificacao.dados } : undefined,
      })
      throw new FalhaTransitoriaError(
        `arte reprovada na verificação mínima: ${verificacao.motivos.join("; ")}`,
      )
    }

    // Espelho §11 (subtarefa 7): a verificação inline da arte é registrada na
    // peça (rev + timestamp + origem) ANTES do `pronta` — o gate lê estado
    // persistido, não memória. Itens por critério ficam no próprio espelho; o
    // log por-item em jobs.logs é do job `verificacao` (re-check isolado), para
    // não alterar a trilha de eventos do UC-01 (subtarefa 4).
    const itensChecklist = itensDeResultadoArte(verificacao)
    const espelhoChecklist = construirEspelhoChecklist({
      pecaRev: peca.rev,
      origem: "inline_arte",
      jobId: ctx.job.id,
      formato: peca.formato,
      itens: itensChecklist,
    })
    await repo.transicionarPeca(peca.id, {
      de: ["fila", "gerando", "em_revisao"],
      para: "gerando",
      metadadosPatch: {
        checklist: espelhoChecklist,
        verificacao: {
          ok: true,
          verificadoEm: new Date().toISOString(),
          formato: dados.formato,
          largura: dados.largura,
          altura: dados.altura,
          bytes: dados.bytes,
        },
      },
    })
    const gatePronta = await podeMarcarPronta({ repo }, peca.id, peca.rev, {
      jobEmExecucaoId: ctx.job.id,
    })
    if (!gatePronta.ok) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "verificacao.gate_bloqueou",
        pecaId: peca.id,
        rev: meta.rev,
        attempt: ctx.attempt,
        motivo: gatePronta.motivos.join("; "),
      })
      throw new FalhaPermanenteError(
        `gate 'pronta' bloqueou a arte ${peca.id}: ${gatePronta.motivos.join("; ")}`,
      )
    }

    const asset = await this.persistirAsset(ctx, meta, repo, bytes, dados)

    await repo.transicionarPeca(peca.id, {
      de: ["gerando", "fila"],
      para: "pronta",
      artefinalUrl: asset.url,
      metadadosPatch: {
        pipeline: "arte",
        modelo: ctx.detalhe?.modelo ?? null,
        provedorId: adapter.provedorId,
        prompt: ctx.promptBase,
        promptFinal: r.promptFinal ?? ctx.promptVariado,
        attempt: ctx.attempt,
        custo: {
          estimadoCentavos: ctx.job.custoEstimadoCentavos,
          realCentavos: r.custoReal,
          porEtapa: [
            {
              etapa: "imagem",
              jobId: ctx.job.id,
              provedorId: adapter.provedorId,
              modelo: ctx.detalhe?.modelo ?? null,
              estimadoCentavos: ctx.job.custoEstimadoCentavos,
              realCentavos: r.custoReal,
              tokensUsados: r.tokensUsados ?? null,
            },
          ],
        },
        verificacao: {
          ok: true,
          verificadoEm: new Date().toISOString(),
          formato: dados.formato,
          largura: dados.largura,
          altura: dados.altura,
          bytes: dados.bytes,
        },
        asset: { id: asset.id, hash: asset.hash, url: asset.url, reutilizado: asset.reutilizado },
        utm: meta.utm,
      },
    })
    await repo.marcarBriefConcluido(meta.briefId)
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "arte.pronta",
      pecaId: peca.id,
      rev: meta.rev,
      attempt: ctx.attempt,
      status: "pronta",
      dados: { assetId: asset.id, hash: asset.hash, url: asset.url, custoRealCentavos: r.custoReal },
    })

    return {
      custoRealCentavos: r.custoReal,
      tokensUsados: r.tokensUsados ?? null,
      duracaoSegundos: r.duracaoSegundos ?? null,
      promptFinal: typeof r.promptFinal === "string" && r.promptFinal.trim() ? r.promptFinal : ctx.promptVariado,
    }
  }

  /** `adapter.gerar` com contabilidade de despesa incorrida em falha (FR-02). */
  private async gerarComContabilidade(
    adapter: AdapterGeracao,
    entrada: Parameters<AdapterGeracao["gerar"]>[0],
    ctx: ContextoExecucaoJob,
  ): Promise<Awaited<ReturnType<AdapterGeracao["gerar"]>>> {
    try {
      return await adapter.gerar(entrada)
    } catch (erro) {
      const cobrado = (erro as { custoRealCentavos?: unknown } | null)?.custoRealCentavos
      if (typeof cobrado === "number" && Number.isInteger(cobrado) && cobrado >= 0) {
        await ctx.registrarCusto({ custoRealCentavos: cobrado }).catch(() => "no-op")
      }
      throw classeDaFalha(erro) === "transitorio"
        ? new FalhaTransitoriaError(mensagemDe(erro), { cause: erro })
        : new FalhaPermanenteError(mensagemDe(erro), { cause: erro })
    }
  }

  /**
   * Dedup por sha256: hash existente e íntegro → reutiliza (nenhum upload,
   * nenhuma escrita nova); hash pendente (crash entre INSERT e upload) →
   * completa o upload na MESMA chave canônica; ausente → INSERT + upload.
   * Chaves de storage são imutáveis: artefato gravado nunca é sobrescrito.
   */
  private async persistirAsset(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineArte,
    repo: RepositorioPipelineArte,
    bytes: Uint8Array,
    dados: DadosImagem,
  ): Promise<{ id: number; url: string; hash: string; reutilizado: boolean }> {
    const hash = sha256Hex(bytes)
    const arquivo = `arte.${EXT_POR_FORMATO[dados.formato]}`
    const mime = mimeDaImagem(dados.formato)
    const existente = await repo.buscarAssetPorHash(hash)
    if (existente && !existente.url.startsWith("pendente://")) {
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "arte.asset_dedup",
        pecaId: meta.pecaId,
        dados: { assetId: existente.id, hash },
      })
      return { id: existente.id, url: existente.url, hash, reutilizado: true }
    }
    let assetId: number
    if (existente) {
      assetId = existente.id
    } else {
      const criado = await repo.inserirAsset({
        tipo: "imagem",
        url: urlPendenteAsset(hash),
        hash,
        origem: "job",
        jobId: ctx.job.id,
        pecaOrigemId: meta.pecaId,
        tema: `arte peca ${meta.pecaId} rev ${meta.rev}`,
        campanhaId: meta.campanhaId,
        tags: ["arte", `peca:${meta.pecaId}`, `rev:${meta.rev}`],
      })
      if (!criado) {
        throw new FalhaTransitoriaError(`falha ao registrar asset de arte (hash ${hash.slice(0, 8)}…)`)
      }
      assetId = criado.id
    }
    const gravado = await this.gravarComClassificacao(assetId, arquivo, bytes, mime)
    await repo.definirUrlAsset(assetId, gravado.chave)
    await this.anexarEvento(repo, ctx.job.id, {
      tipo: "arte.asset_gravado",
      pecaId: meta.pecaId,
      dados: { assetId, hash, chave: gravado.chave, byteSize: bytes.length },
    })
    return { id: assetId, url: gravado.chave, hash, reutilizado: false }
  }

  private async gravarComClassificacao(
    assetId: number,
    arquivo: string,
    bytes: Uint8Array,
    mime: string,
  ): Promise<{ chave: string }> {
    try {
      return await this.deps.storage.gravarAsset(
        assetId,
        arquivo,
        // Readable.from(Uint8Array) emitiria UM CHUNK POR BYTE (números) —
        // entrega o artefato como chunk binário único.
        Readable.from([Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]),
        mime,
        bytes.length,
      )
    } catch (erro) {
      if (erro instanceof FalhaPermanenteError) throw erro
      // Upload é reexperimentável por construção: chave imutável + asset
      // `pendente://` completado pelo dedup na próxima tentativa. Falha de
      // infra de storage vira transitoria (retry não duplica asset).
      throw new FalhaTransitoriaError(`upload do artefato falhou: ${mensagemDe(erro)}`, {
        cause: erro,
      })
    }
  }

  /**
   * A peça acompanha a política de retry da fila: tentativa com retry
   * disponível volta para `fila`; tentativa final (permanente ou esgotada)
   * vai para `falho` com motivo registrado (peca.metadados.falha + log do
   * job). A notificação ao Admin é do worker (subtarefa 3).
   */
  private async tratarFalhaArte(
    ctx: ContextoExecucaoJob,
    meta: MetaPipelineArte,
    repo: RepositorioPipelineArte,
    erro: unknown,
  ): Promise<void> {
    const maxAttempts = ctx.job.maxAttempts ?? 2
    const retriesUsados = Math.max((ctx.job.attempt ?? ctx.attempt) - 1, 0)
    const permanente =
      classifiqueDefinitiva(erro)
    const definitiva = permanente || retriesUsados >= maxAttempts
    const motivo = mensagemDe(erro)
    try {
      if (definitiva) {
        const mudou = await repo.transicionarPeca(meta.pecaId, {
          de: ["fila", "gerando"],
          para: "falho",
          metadadosPatch: {
            falha: { motivo, attempt: ctx.attempt, definitiva: true, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "arte.falho",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: mudou ? "falho" : null,
          motivo,
          dados: { classe: permanente ? "permanente" : "transitorio_esgotado" },
        })
      } else {
        await repo.transicionarPeca(meta.pecaId, {
          de: ["gerando", "fila"],
          para: "fila",
          metadadosPatch: {
            falha: { motivo, attempt: ctx.attempt, definitiva: false, em: new Date().toISOString() },
          },
        })
        await this.anexarEvento(repo, ctx.job.id, {
          tipo: "arte.retry_agendado",
          pecaId: meta.pecaId,
          rev: meta.rev,
          attempt: ctx.attempt,
          status: "fila",
          motivo,
        })
      }
    } catch (erroRepo) {
      // Tracejar falha de tracejamento nunca segura a fila.
      await this.anexarEvento(repo, ctx.job.id, {
        tipo: "arte.erro_de_estado",
        pecaId: meta.pecaId,
        motivo: `falha ao atualizar estado da peça: ${mensagemDe(erroRepo)}`,
      }).catch(() => undefined)
    }
  }

  // ── jobs de imagem que NÃO são pipeline de arte ─────────────────────────

  /** Repassa ao caminho padrão do worker (subtarefa 3) — B-roll etc. */
  private async repassarAdapter(ctx: ContextoExecucaoJob): Promise<ResultadoHandlerJob> {
    const { [CHAVE_META_PIPELINE]: _meta, ...entradaSemMeta } = ctx.entradaBase
    void _meta
    if (!ctx.adapter) {
      throw new FalhaPermanenteError(
        `nenhum adapter/executor para o tipo "${ctx.job.tipo ?? "?"}" do job ${ctx.job.id} ` +
          `(linha sem provider/modelo ativo em provedores_modelos)`,
      )
    }
    const entrada = { ...entradaSemMeta, prompt: ctx.promptVariado } as Parameters<
      AdapterGeracao["gerar"]
    >[0]
    try {
      const r = await ctx.adapter.gerar(entrada)
      return {
        custoRealCentavos: r.custoReal,
        tokensUsados: r.tokensUsados,
        duracaoSegundos: r.duracaoSegundos,
        promptFinal:
          typeof r.promptFinal === "string" && r.promptFinal.trim() ? r.promptFinal : ctx.promptVariado,
      }
    } catch (erro) {
      const cobrado = (erro as { custoRealCentavos?: unknown } | null)?.custoRealCentavos
      if (typeof cobrado === "number" && Number.isInteger(cobrado) && cobrado >= 0) {
        await ctx.registrarCusto({ custoRealCentavos: cobrado }).catch(() => "no-op")
      }
      throw classeDaFalha(erro) === "transitorio"
        ? new FalhaTransitoriaError(mensagemDe(erro), { cause: erro })
        : new FalhaPermanenteError(mensagemDe(erro), { cause: erro })
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async resolverLinhaImagem(
    projetoId: number,
    brief: { modeloOverrides: Record<string, unknown> | null },
    preferido?: number | null,
  ) {
    return resolverLinhaImagemArte(this.deps.registry, projetoId, brief, preferido, "PipelineArte")
  }

  private montarEntrada(
    brief: { tema: string },
    linha: { nome: string; parametros?: Record<string, unknown> | null },
    especificacao: EspecificacaoArte,
    prompt: string,
    brandkit?: Record<string, unknown> | null,
  ) {
    return montarEntradaArte(brief, linha, especificacao, prompt, brandkit)
  }

  private async anexarEvento(
    repo: RepositorioPipelineArte,
    jobId: number,
    evento: EventoPipelineArte,
  ): Promise<void> {
    try {
      await repo.anexarEventoPipeline(jobId, { ...evento, em: new Date().toISOString() })
    } catch {
      /* log de pipeline nunca trava a esteira */
    }
  }
}

/** Espelho direto do resolvedor em memória para specs fora do Nest. */
export function resolvedorArteComMemoria(memoria: RepositorioPipelineArteMemoria) {
  return { paraProjeto: async () => memoria }
}
