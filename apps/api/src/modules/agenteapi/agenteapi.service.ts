/**
 * AgenteApiService — regras da facade de agente (macro #11, posição 12/14,
 * subtarefa 2 — UC-10/REQ-F-003).
 *
 * Três superfícies, todas autenticadas/autorizadas pelos guards (aqui não há
 * decisão de acesso, só decisão de domínio):
 *
 * - `criarBrief`: validação pt-BR do payload + FORÇAMENTO estrutural de
 *   `status = rascunho` e `criado_por = agente:<label>`; se o cliente enviou
 *   outro status, ele é ignorado e o response carrega a nota (criterião).
 * - `jobs`: leitura (projeção sem `logs`) e a única escrita permitida —
 *   `gerando → pronto` — que só existe se a MAQUINA-FLUXO validar a aresta
 *   `gerando → pronta` com o guard do checklist §11 lido da peça vinculada.
 *   A transição da peça em si é escrita pelo FluxoService (audit ada na
 *   mesma transação); o job é marcado com guarda de corrida.
 * - `artefatos`: leitura do object storage (listagem/estatísticas) — nunca
 *   upload, nunca URL de escrita.
 *
 * Erros de domínio próprios → o controller faz o mapeamento HTTP (padrão
 * fluxo/aprovacao: código + motivo legível, zero valor de credencial).
 */
import { Inject, Injectable } from "@nestjs/common"
import type { MetaObjeto } from "@biblioteca-global/storage"

import {
  ErroTransicaoRecusada,
  FluxoService,
} from "../fluxo/fluxo.service"
import { MaquinaFluxoService } from "../fluxo/maquina-fluxo.service"
import { StorageService } from "../storage/storage.service"
import {
  ACAO_BRIEF_CRIADO_AGENTE,
  ACAO_JOB_MARCADO_PRONTO,
  AGENTEAPI_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_BRIEFS,
  ENTIDADE_JOBS,
  NOTA_STATUS_IGNORADO,
  PREFIJO_ATOR_APIKEY,
  PREFIJO_CRIADO_POR_AGENTE,
  STATUS_BRIEF_FORCADO,
  type LinhaBriefCriada,
  type LinhaJobPublico,
  type JobPublico,
  type ResolvedorDeRepositorioAgenteApi,
} from "./agenteapi-tipos"

// ============================================================================
// Enums de domínio — MESMOS valores de `projects/marketingglobal/schema.ts`
// (fonte de verdade). O spec pinou a igualdade contra o schema importado.
// ============================================================================

export const OBJETIVOS_BRIEF = ["atrair", "vender", "provar", "educar"] as const
export const FORMATOS_BRIEF = [
  "arte",
  "video_30s",
  "video_60s",
  "short",
  "carrossel",
] as const
export const STATUS_JOB_LEITURA = [
  "fila",
  "gerando",
  "pronto",
  "falho",
  "cancelado",
] as const

const LIMITE_JOBS_PADRAO = 50
const LIMITE_JOBS_MAX = 200
const LIMITE_ARTEFATOS_PADRAO = 100
const LIMITE_ARTEFATOS_MAX = 500
const TEXTOS_MAX = 4000

// ============================================================================
// Erros de domínio
// ============================================================================

export class ErroBriefInvalido extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "ErroBriefInvalido"
  }
}

export class ErroBriefReferenciaInvalida extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "ErroBriefReferenciaInvalida"
  }
}

export class ErroJobNaoEncontrado extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "ErroJobNaoEncontrado"
  }
}

export class ErroObjetoNaoEncontrado extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "ErroObjetoNaoEncontrado"
  }
}

export class ErroFiltroInvalido extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "ErroFiltroInvalido"
  }
}

// ============================================================================
// Resultado
// ============================================================================

export interface ResultadoBriefCriado {
  brief: LinhaBriefCriada
  /** Presente quando o payload pediu status — sempre ignorado (UC-10). */
  nota?: string
}

export interface ResultadoJobPronto {
  jobId: number
  jobStatus: "pronto"
  pecaId: number | null
  pecaStatus: string | null
  rev: number | null
}

// ============================================================================
// Helpers de parsing (o body chega `unknown` — nada ecoa em erro de shape)
// ============================================================================

function textoObrigatorio(v: unknown, campo: string, max = TEXTOS_MAX): string {
  if (typeof v !== "string") {
    throw new ErroBriefInvalido(`${campo} é obrigatório (texto)`)
  }
  const t = v.trim()
  if (!t) throw new ErroBriefInvalido(`${campo} não pode ser vazio`)
  if (t.length > max) throw new ErroBriefInvalido(`${campo} excede ${String(max)} caracteres`)
  return t
}

function textoOpcional(v: unknown, campo: string, max = TEXTOS_MAX): string | null {
  if (v === undefined || v === null) return null
  if (typeof v !== "string") {
    throw new ErroBriefInvalido(`${campo} deve ser texto`)
  }
  const t = v.trim()
  if (t.length > max) throw new ErroBriefInvalido(`${campo} excede ${String(max)} caracteres`)
  return t || null
}

function idOpcional(v: unknown, campo: string): number | null {
  if (v === undefined || v === null) return null
  const n = typeof v === "string" ? Number(v) : v
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new ErroBriefInvalido(`${campo} deve ser inteiro >= 1`)
  }
  return n
}

const PRAZO_RE = /^\d{4}-\d{2}-\d{2}$/

function prazoOpcional(v: unknown): string | null {
  if (v === undefined || v === null) return null
  if (typeof v !== "string" || !PRAZO_RE.test(v)) {
    throw new ErroBriefInvalido("prazo deve ser data no formato AAAA-MM-DD")
  }
  return v
}

function objetoCorpo(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new ErroBriefInvalido(
      "Corpo esperado: { titulo, tema, objetivo, formato, campanhaId?, canalId?, prazo?, observacoes?, modeloOverrides? }",
    )
  }
  return v as Record<string, unknown>
}

function limitePedido(v: unknown, padrao: number, max: number, campo: string): number {
  if (v === undefined || v === null || v === "") return padrao
  const n = typeof v === "string" ? Number(v) : v
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new ErroFiltroInvalido(`${campo} deve ser inteiro entre 1 e ${String(max)}`)
  }
  return n
}

// ============================================================================
// Service
// ============================================================================

@Injectable()
export class AgenteApiService {
  constructor(
    private readonly maquina: MaquinaFluxoService,
    private readonly fluxo: FluxoService,
    private readonly storage: StorageService,
    @Inject(AGENTEAPI_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioAgenteApi,
  ) {}

  // ── briefs ───────────────────────────────────────────────────────────────

  /**
   * POST /api/briefs — cria rascunho pelo agente. Status do payload é
   * IGNORADO (o repo só sabe criar `rascunho`); `criado_por` é sempre
   * `agente:<label>` (nunca o que o cliente mandou).
   */
  async criarBrief(args: {
    projetoId: number
    label: string
    corpo: unknown
  }): Promise<ResultadoBriefCriado> {
    const bruto = objetoCorpo(args.corpo)
    const titulo = textoObrigatorio(bruto.titulo, "titulo", 500)
    const tema = textoObrigatorio(bruto.tema, "tema")
    const objetivo = textoObrigatorio(bruto.objetivo, "objetivo", 40)
    if (!OBJETIVOS_BRIEF.includes(objetivo as (typeof OBJETIVOS_BRIEF)[number])) {
      throw new ErroBriefInvalido(
        `objetivo inválido (use: ${OBJETIVOS_BRIEF.join(", ")})`,
      )
    }
    const formato = textoObrigatorio(bruto.formato, "formato", 40)
    if (!FORMATOS_BRIEF.includes(formato as (typeof FORMATOS_BRIEF)[number])) {
      throw new ErroBriefInvalido(
        `formato inválido (use: ${FORMATOS_BRIEF.join(", ")})`,
      )
    }
    const overrides =
      bruto.modeloOverrides === undefined || bruto.modeloOverrides === null
        ? null
        : typeof bruto.modeloOverrides === "object" && !Array.isArray(bruto.modeloOverrides)
          ? (bruto.modeloOverrides as Record<string, unknown>)
          : (() => {
              throw new ErroBriefInvalido("modeloOverrides deve ser objeto")
            })()

    const statusEnviado =
      bruto.status === undefined || bruto.status === null ? null : String(bruto.status)
    const statusDivergente = statusEnviado !== null && statusEnviado !== STATUS_BRIEF_FORCADO

    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    let brief: LinhaBriefCriada
    try {
      brief = await repo.criarBrief({
        titulo,
        tema,
        objetivo,
        formato,
        campanhaId: idOpcional(bruto.campanhaId, "campanhaId"),
        canalId: idOpcional(bruto.canalId, "canalId"),
        prazo: prazoOpcional(bruto.prazo),
        observacoes: textoOpcional(bruto.observacoes, "observacoes"),
        modeloOverrides: overrides,
        status: STATUS_BRIEF_FORCADO,
        criadoPor: `${PREFIJO_CRIADO_POR_AGENTE}${args.label}`,
      })
    } catch (erro) {
      throw referenciaInvalida(erro)
    }

    await this.registrarAudit(repo, args.label, {
      acao: ACAO_BRIEF_CRIADO_AGENTE,
      entidade: ENTIDADE_BRIEFS,
      entidadeId: brief.id,
      payload: {
        titulo,
        objetivo,
        formato,
        status_efetivo: STATUS_BRIEF_FORCADO,
        ...(statusEnviado !== null ? { status_ignorado: statusEnviado } : {}),
        criado_por: brief.criadoPor,
      },
    })

    return statusDivergente ? { brief, nota: NOTA_STATUS_IGNORADO } : { brief }
  }

  // ── jobs ─────────────────────────────────────────────────────────────────

  /** GET /api/jobs — leitura pública (sem `logs`/fila interna). */
  async listarJobs(args: {
    projetoId: number
    status?: unknown
    briefId?: unknown
    limite?: unknown
  }): Promise<JobPublico[]> {
    const status = this.filtroStatus(args.status)
    const briefId = this.filtroBriefId(args.briefId)
    const limite = limitePedido(args.limite, LIMITE_JOBS_PADRAO, LIMITE_JOBS_MAX, "limite")
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const linhas = await repo.listarJobs({
      ...(status !== undefined ? { status } : {}),
      ...(briefId !== undefined ? { briefId } : {}),
      limite,
    })
    return linhas.map(semInternos)
  }

  async obterJob(args: { projetoId: number; id: number }): Promise<JobPublico> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const job = await repo.buscarJob(args.id)
    if (!job) {
      throw new ErroJobNaoEncontrado(`job ${String(args.id)} não existe neste projeto`)
    }
    return semInternos(job)
  }

  /**
   * PATCH /api/jobs/:id — ÚNICA transição exposta: `gerando → pronto`, e ela
   * só existe se a máquina de estados validar `gerando → pronta` para o job
   * com o contexto da peça vinculada (guard do checklist §11 mantido — sem
   * verificação OK espelhada na peça não há entrada em pronta, nem aqui).
   *
   * Efeitos: peça vinculada (se ainda `gerando`) transita via FluxoService
   * (auditoria própria, ator `apikey:<label>`); o job é marcado `pronto` com
   * guarda de corrida. Repetição após peça já `pronta` só completa o job
   * (replay seguro do passo que falhou entre as duas escritas).
   */
  async marcarJobPronto(args: {
    projetoId: number
    jobId: number
    label: string
    corpo?: unknown
  }): Promise<ResultadoJobPronto> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const job = await repo.buscarJob(args.jobId)
    if (!job) {
      throw new ErroJobNaoEncontrado(`job ${String(args.jobId)} não existe neste projeto`)
    }

    // O body pode carregar o destino ("pronta"/"pronto") — nada mais é aceito.
    const corpo =
      args.corpo === undefined || args.corpo === null
        ? null
        : typeof args.corpo === "object" && !Array.isArray(args.corpo)
          ? (args.corpo as Record<string, unknown>)
          : (() => {
              throw new ErroBriefInvalido("Corpo esperado: { status: \"pronta\" }")
            })()
    if (corpo && corpo.status !== undefined && corpo.status !== null) {
      const alvo = String(corpo.status).trim().toLowerCase()
      if (alvo !== "pronta" && alvo !== "pronto") {
        throw new ErroTransicaoRecusada(
          "transicao_invalida",
          `a facade de agente só expõe a transição gerando → pronta (recebido: "${String(corpo.status)}")`,
          job.status,
          String(corpo.status),
        )
      }
    }

    const peca = await repo.buscarPecaDoJob(job)

    // Gate canônico: máquina de estados + guard do checklist §11.
    const validacao = this.maquina.validarTransicaoPeca(job.status ?? "", "pronta", {
      ...(peca ? { metadados: peca.metadados, rev: peca.rev } : {}),
    })
    if (!validacao.ok) {
      throw new ErroTransicaoRecusada(
        "transicao_invalida",
        validacao.motivo ??
          `transição "${job.status ?? "?"}" → "pronta" inválida na máquina de estados`,
        job.status,
        "pronta",
      )
    }

    // Peça vinculada em `gerando`: transita pela esteira oficial (FluxoService
    // revalida, escreve status e audit a na mesma transação do projeto).
    let pecaStatus = peca?.status ?? null
    if (peca && peca.status === "gerando") {
      await this.fluxo.transicionarPeca({
        projetoId: args.projetoId,
        pecaId: peca.id,
        para: "pronta",
        ator: `${PREFIJO_ATOR_APIKEY}${args.label}`,
      })
      pecaStatus = "pronta"
    }

    const gravado = await repo.marcarJobPronto(args.jobId)
    if (!gravado) {
      throw new ErroTransicaoRecusada(
        "estado_concorrente",
        "o job mudou de estado entre a validação e a escrita — recarregue e tente de novo",
        job.status,
        "pronto",
      )
    }

    await this.registrarAudit(repo, args.label, {
      acao: ACAO_JOB_MARCADO_PRONTO,
      entidade: ENTIDADE_JOBS,
      entidadeId: args.jobId,
      payload: {
        de: job.status,
        para: "pronto",
        peca_id: peca?.id ?? null,
        peca_status: pecaStatus,
        rev: peca?.rev ?? job.rev,
      },
    })

    return {
      jobId: args.jobId,
      jobStatus: "pronto",
      pecaId: peca?.id ?? null,
      pecaStatus,
      rev: peca?.rev ?? job.rev ?? null,
    }
  }

  // ── artefatos (storage — somente leitura) ────────────────────────────────

  /** GET /api/artefatos — listagem por prefixo (chaves `peca/{id}/rev/{n}/…`). */
  async listarArtefatos(args: {
    prefixo?: unknown
    limite?: unknown
  }): Promise<ArtefatoPublicado[]> {
    const prefixo =
      args.prefixo === undefined || args.prefixo === null
        ? ""
        : typeof args.prefixo === "string"
          ? args.prefixo
          : (() => {
              throw new ErroFiltroInvalido("prefixo deve ser texto")
            })()
    const limite = limitePedido(
      args.limite,
      LIMITE_ARTEFATOS_PADRAO,
      LIMITE_ARTEFATOS_MAX,
      "limite",
    )
    const objetos = await this.storage.listar(prefixo, limite)
    return objetos.map(semInternosObjeto)
  }

  /** GET /api/artefatos/stat — metadados de um objeto; 404 se não existe. */
  async estatisticasArtefato(chave: string): Promise<ArtefatoPublicado> {
    if (!chave || !chave.trim()) {
      throw new ErroFiltroInvalido("chave é obrigatória (query ?chave=)")
    }
    const meta = await this.storage.estatisticas(chave.trim())
    if (!meta) {
      throw new ErroObjetoNaoEncontrado(`objeto "${chave.trim()}" não existe no storage`)
    }
    return semInternosObjeto(meta)
  }

  // ── internos ─────────────────────────────────────────────────────────────

  private filtroStatus(v: unknown): string | undefined {
    if (v === undefined || v === null || v === "") return undefined
    const s = String(v)
    if (!STATUS_JOB_LEITURA.includes(s as (typeof STATUS_JOB_LEITURA)[number])) {
      throw new ErroFiltroInvalido(
        `status inválido (use: ${STATUS_JOB_LEITURA.join(", ")})`,
      )
    }
    return s
  }

  private filtroBriefId(v: unknown): number | undefined {
    if (v === undefined || v === null || v === "") return undefined
    const n = typeof v === "string" ? Number(v) : v
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
      throw new ErroFiltroInvalido("briefId deve ser inteiro >= 1")
    }
    return n
  }

  /** Auditoria defensiva — domínio registrou, falha de trilha não derruba. */
  private async registrarAudit(
    repo: { registrarAudit(e: { ator: string; acao: string; entidade: string; entidadeId: number; payload?: Record<string, unknown> }): Promise<void> },
    label: string,
    evento: { acao: string; entidade: string; entidadeId: number; payload?: Record<string, unknown> },
  ): Promise<void> {
    try {
      await repo.registrarAudit({
        ator: `${PREFIJO_ATOR_APIKEY}${label}`,
        ...evento,
      })
    } catch {
      // o ApiKeyGuard já deixou a chamada de rastreamento registrada; aqui é
      // redundante e best-effort por design.
    }
  }
}

// ============================================================================
// Projeções públicas
// ============================================================================

export interface ArtefatoPublicado {
  chave: string
  byteSize: number
  contentType: string
  ultimoModificado: string
}

/** Job público: `logs` é interno do orquestrador (prompt cru fica visível —
 *  é registro de custo/criação, REQ-F-005). */
function semInternos(job: LinhaJobPublico): JobPublico {
  const { logs: _logs, ...resto } = job
  void _logs
  return resto
}

function semInternosObjeto(meta: MetaObjeto): ArtefatoPublicado {
  return {
    chave: meta.chave,
    byteSize: meta.byteSize,
    contentType: meta.contentType,
    ultimoModificado: meta.ultimoModificado,
  }
}

/** Erro de FK do MySQL (child row) vira 400 de domínio; resto propaga. */
function referenciaInvalida(erro: unknown): unknown {
  const codigo = (erro as { code?: string } | null)?.code
  if (codigo === "ER_NO_REFERENCED_ROW_2" || codigo === "ER_NO_REFERENCED_ROW") {
    return new ErroBriefReferenciaInvalida(
      "campanhaId/canalId informados não existem neste projeto",
    )
  }
  return erro
}
