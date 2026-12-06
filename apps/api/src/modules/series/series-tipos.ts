/**
 * Tipos e tokens do módulo de séries programáticas (UC-06 — macro #11
 * pos. 12/14, subtarefa 4).
 *
 * Contrato central: `POST /api/series` recebe tema-mestre + N (2..50) + brief
 * de origem, chama o adapter LLM vigente do orquestrador para gerar N
 * variações de tema e materializa N briefs `rascunho` numerados (prefixo da
 * série + `i/N` visível no kanban) vinculados à série via `briefs.serie_id`
 * (lacuna registrada na ESPEC-CRUD — migration 0004). Nada é enfileirado:
 * enfileiramento continua condicionado à aprovação Admin pelo fluxo
 * existente (`/api/fluxo`). O custo da geração de variações é registrado em
 * `jobs` (tipo `roteiro`, status `pronto`) SEM EXCEÇÃO — inclusive quando o
 * parse das variações falha depois da chamada já cobrada.
 */
import type { AdapterGeracao } from "../orquestrador/adapters/contratos"

// ============================================================================
// Tokens de injeção (sobrescritos em teste — nenhum MySQL/LLM na suíte)
// ============================================================================

/** Resolvedor do repositório de séries por projeto (PROJECT_DB_FACTORY em prod). */
export const SERIES_REPOSITORIO_RESOLVEDOR = Symbol("SERIES_REPOSITORIO_RESOLVEDOR")

/** Porta LLM do serviço de série (fake seedada nos testes — custo zero). */
export const SERIES_LLM_PORTA = Symbol("SERIES_LLM_PORTA")

// ============================================================================
// Vocabulário canônico
// ============================================================================

/** Entidade nas colunas ENUM/audit_log (mesmo nome da tabela no schema). */
export const ENTIDADE_SERIES = "series"

/** Ação de auditoria da geração de variações (audit_log.acao é texto livre). */
export const ACAO_SERIE_VARIACOES_GERADAS = "serie_variacoes_geradas"

/** Limite inferior de briefs por série (ESPEC-CRUD: nBriefs min 2). */
export const N_BRIEFS_MINIMO = 2
/** Limite superior de briefs por série (ESPEC-CRUD: nBriefs max 50). */
export const N_BRIEFS_MAXIMO = 50

/**
 * Prefixo canônico do título numerado — é o indicativo `i/N` que o kanban
 * exibe sem nenhum processamento extra (UC-06). Ex.:
 * `[Série 7 · 3/10] Ganchos de 5 segundos para automação de atendimento`.
 */
export function tituloDaSerie(serieId: number, i: number, n: number, titulo: string): string {
  return `[Série ${serieId} · ${i}/${n}] ${titulo}`
}

/** Forma canônica do indicativo numérico (retornado na resposta da API). */
export function indicativoSerie(i: number, n: number): string {
  return `${i}/${n}`
}

// ============================================================================
// Contratos de dados (linhas que atravessam service ↔ repositório)
// ============================================================================

/** Projeção mínima do brief de origem (fornece formato/canal/campanha/objetivo). */
export interface LinhaBriefOrigem {
  id: number
  titulo: string
  tema: string
  objetivo: string
  formato: string
  campanhaId: number | null
  canalId: number | null
}

/** Row de `series` como o módulo a conhece durante a criação. */
export interface LinhaSerie {
  id: number
  temaMestre: string
  nBriefs: number
  briefOrigemId: number
  status: "rascunho" | "gerada" | "concluida"
}

/** Brief novo a ser materializado dentro da série (input da transação). */
export interface NovaBriefSerie {
  titulo: string
  tema: string
  objetivo: string
  formato: string
  campanhaId: number | null
  canalId: number | null
  serieId: number
  criadoPor: string
}

/** Brief criado (projeção da resposta da transação). */
export interface BriefSerieCriado {
  id: number
  titulo: string
  tema: string
  status: string
}

/**
 * Input de registro do job de custo das variações. Espelha o formato que o
 * pipeline de vídeo usa para jobs de roteiro: `provider` = id da linha de
 * configuração (`String(linha.id)`), `modelo` = nome do modelo na linha.
 */
export interface RegistroJobVariacoes {
  /** NULL em jobs de etapa; aqui o job é de pré-brief (sem brief próprio). */
  briefId: number | null
  provider: string
  modelo: string
  prompt: string
  promptFinal: string
  status: "pronto" | "falho"
  custoEstimadoCentavos: number
  custoRealCentavos: number
  tokensUsados: number | null
  duracaoSegundos: number | null
  /** Janela da chamada ao provedor (vira jobs.inicio/jobs.fim). */
  inicio: Date
  fim: Date
  logs: Record<string, unknown>
}

/** Variação produzida pelo LLM (parse de `serie-variacoes.ts`). */
export interface VariacaoTema {
  titulo: string
  tema: string
}

// ============================================================================
// Portas (implementações: MySQL real + memória para spec)
// ============================================================================

/**
 * Repositório de séries. `materializarSerie` é a única escrita atômica:
 * N INSERTs em briefs + `UPDATE series SET status='gerada' WHERE status=
 * 'rascunho'` (affectedRows ≠ 1 ⇒ ROLLBACK — a série já foi gerada por
 * outra requisição) + audit_log.
 */
export interface RepositorioSeries {
  buscarBriefOrigem(briefId: number): Promise<LinhaBriefOrigem | null>
  criarSerie(args: {
    temaMestre: string
    nBriefs: number
    briefOrigemId: number
  }): Promise<{ id: number }>
  registrarJobVariacoes(job: RegistroJobVariacoes): Promise<{ id: number }>
  /** Transação final; lança `SerieJaGeradaError` se o guard de status falhar. */
  materializarSerie(args: {
    serieId: number
    ator: string
    briefs: NovaBriefSerie[]
    payloadAuditoria: Record<string, unknown>
  }): Promise<BriefSerieCriado[]>
}

export class SerieJaGeradaError extends Error {
  constructor(serieId: number) {
    super(`Série ${serieId} já foi gerada (status != rascunho) — nada foi escrito`)
    this.name = "SerieJaGeradaError"
  }
}

/** Resolvedor por projeto (interface canônica dos módulos com PROJECT_DB_FACTORY). */
export interface ResolvedorDeRepositorioSeries {
  paraProjeto(projetoId: number): Promise<RepositorioSeries>
}

/**
 * Porta LLM: entrega o adapter vigente do projeto + a linha de config
 * (para `provider`/`modelo` do job de custo). Em produção é implementada
 * sobre `ProvedorRegistry`; em teste, um fake seedado devolve variações
 * determinísticas com custo zero.
 */
export interface PortaLlmSerie {
  llmVigente(projetoId: number): Promise<{
    adapter: AdapterGeracao
    linha: { id: number; nome: string }
  }>
}
