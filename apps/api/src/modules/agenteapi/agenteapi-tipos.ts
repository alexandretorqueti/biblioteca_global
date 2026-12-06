/**
 * Tipos e vocabulário da facade de agente (macro #11, posição 12/14,
 * subtarefa 2 — UC-10/REQ-F-003/REQ-NF-007).
 *
 * Vive separado do repositório para que guards, decorators e specs importem
 * vocabulário (escopos, ator, status forçado) sem arrastar SQL.
 */
import type { EventoAuditoriaLog } from "../../common/logs/audit-sql"

/** Token DI: resolvedor do repositório da facade (banco do projeto). */
export const AGENTEAPI_REPOSITORIO_RESOLVEDOR = Symbol("AGENTEAPI_REPOSITORIO_RESOLVEDOR")

// ============================================================================
// Vocabulário de escopos da API key (a tabela guarda strings livres — a
// validação de FORMA é do apikeys.service; os VALORES semânticos são daqui)
// ============================================================================

export const ESCOPO_BRIEFS_CRIAR = "briefs:criar"
export const ESCOPO_JOBS_LER = "jobs:ler"
export const ESCOPO_JOBS_TRANSICIONAR = "jobs:transicionar"
export const ESCOPO_ARTEFATOS_LER = "artefatos:ler"

/** Auditoria: ator `apikey:<label>` (formato exigido pelo critério). */
export const PREFIJO_ATOR_APIKEY = "apikey:"
/** Briefs criados por agente: `criado_por = agente:<label>`. */
export const PREFIJO_CRIADO_POR_AGENTE = "agente:"

/** Único status efetivo de brief criado por agente (UC-10 — rascunho). */
export const STATUS_BRIEF_FORCADO = "rascunho" as const

/** Superfície de auditoria das chamadas autenticadas por key. */
export const ENTIDADE_API_KEYS = "api_keys"
export const ACAO_APIKEY_CHAMADA = "apikey_chamada"
export const ACAO_APIKEY_NEGADA = "apikey_acesso_negado"
export const ENTIDADE_BRIEFS = "briefs"
export const ACAO_BRIEF_CRIADO_AGENTE = "brief_criado_por_agente"
export const ENTIDADE_JOBS = "jobs"
export const ACAO_JOB_MARCADO_PRONTO = "job_marcado_pronto"

/** Nota do response quando o status enviado pelo cliente foi ignorado. */
export const NOTA_STATUS_IGNORADO =
  `status enviado pelo cliente ignorado: briefs de agente nascem como "${STATUS_BRIEF_FORCADO}" ` +
  "(mudança de status só via aprovação humana com sessão JWT)"

// ============================================================================
// Projeções públicas (a facade nunca expõe colunas internas da fila)
// ============================================================================

export interface PrincipalApiKey {
  id: number
  label: string
  escopos: string[]
}

/** Payload de criação de brief (já validado/normalizado pelo service). */
export interface NovaBriefAgente {
  titulo: string
  tema: string
  objetivo: string
  formato: string
  campanhaId: number | null
  canalId: number | null
  prazo: string | null
  observacoes: string | null
  modeloOverrides: Record<string, unknown> | null
  /** Sempre "rascunho" — o repositório não aceita outro valor. */
  status: typeof STATUS_BRIEF_FORCADO
  criadoPor: string
}

export interface LinhaBriefCriada {
  id: number
  titulo: string
  tema: string
  objetivo: string
  formato: string
  campanhaId: number | null
  canalId: number | null
  prazo: string | null
  observacoes: string | null
  status: string
  criadoPor: string
}

/** Job em modo leitura — sem `logs`, lease e idempotency (internos da fila). */
export interface LinhaJobPublico {
  id: number
  briefId: number | null
  tipo: string | null
  provider: string | null
  modelo: string | null
  prompt: string | null
  promptFinal: string | null
  status: string | null
  attempt: number | null
  rev: number | null
  custoEstimadoCentavos: number | null
  custoRealCentavos: number | null
  tokensUsados: number | null
  duracaoSegundos: number | null
  inicio: Date | string | null
  fim: Date | string | null
  logs: Record<string, unknown> | null
}

/** Projeção pública de job: `logs` (interno do orquestrador) removido. */
export type JobPublico = Omit<LinhaJobPublico, "logs">

/** Espelho mínimo da peça para o gate do PATCH (lido do banco do projeto). */
export interface EspelhoPecaAgente {
  id: number
  briefId: number | null
  status: string
  rev: number
  metadados: Record<string, unknown> | null
}

// ============================================================================
// Porta do repositório
// ============================================================================

export interface RepositorioAgenteApi {
  criarBrief(input: NovaBriefAgente): Promise<LinhaBriefCriada>
  listarJobs(filtro: {
    status?: string
    briefId?: number
    limite: number
  }): Promise<LinhaJobPublico[]>
  buscarJob(id: number): Promise<LinhaJobPublico | null>
  /** Peça vinculada ao job: `logs.entrada.pipeline.pecaId` → `logs.entrada.pecaId` → brief+rev. */
  buscarPecaDoJob(job: LinhaJobPublico): Promise<EspelhoPecaAgente | null>
  /** UPDATE guardado `WHERE id = ? AND status = 'gerando'` — false = corrida. */
  marcarJobPronto(id: number): Promise<boolean>
  registrarAudit(evento: EventoAuditoriaLog): Promise<void>
}

export interface ResolvedorDeRepositorioAgenteApi {
  paraProjeto(projetoId: number): Promise<RepositorioAgenteApi>
}
