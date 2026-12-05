/**
 * ShortlinkService — redirect público do shortlink UTM (macro #11,
 * "Agenda editorial", subtarefa 5; UC-04/REQ-F-025/REQ-I-007).
 *
 * Rota SEM TOKEN: o projeto é resolvido 100% server-side pelo slug fixo
 * `marketingglobal` no core (mesma porta `AGENDA_PROJETOS_LISTEIRO` do
 * agendador da agenda — `ListadorProjetosAgendaCoreDb` já faz o lookup
 * slug→ativo no CORE_DB; id cacheado por instância, padrão
 * `VitrinePublicaService.resolverProjetoId`). Nada que venha na URL seleciona
 * projeto, tabela ou coluna. O banco do projeto vem de `PROJECT_DB_FACTORY`
 * (@Global do CrudModule) — mesmo pool do restante do módulo agenda.
 *
 * Contrato do redirect:
 *  - alvo: `publicacoes.short_code == :code`; em fallback, `p{N}`/`{N}` →
 *    peça N → publicação mais recente NÃO-cancelada (compatibilidade com o
 *    shortlink `{base}/p/{pecaId}` já gravado em `metadados.utm`);
 *  - só publicação COM `url_publicada` redireciona (302). Code desconhecido,
 *    código malformado, projeto ausente ou publicação não-publicada → 404
 *    SEM contagem (decisão: 404 e não "redirect neutro" — um 302 para fora do
 *    funil sem clique contabilizado poluiria a leitura do shortlink);
 *  - as 3 UTMs do redirect saem do MESMO montador do agendamento
 *    (`montarUtmArte`): `utm_source` = slug do canal, `utm_campaign` =
 *    `campanhas.utm_campaign` (vazio/ausente → "organico"), `utm_content` =
 *    pecaId. Parâmetros já presentes na `url_publicada` NÃO são duplicados
 *    nem sobrescritos;
 *  - cliques: +1 atômico APENAS no caminho com redirect, best-effort — falha
 *    de contagem nunca quebra o redirect;
 *  - log: nenhuma mensagem com segredo, PII, code ou URL — no máximo um warn
 *    estático de contagem ignorada (erros de domínio viram HTTP, não log).
 *
 * Fora daqui (deliberadamente): contagem de CONTATOS e métricas (t9), upload
 * automático/OAuth YouTube (t13), qualquer escrita em `pecas`.
 */
import { Inject, Injectable, Logger } from "@nestjs/common"

import { montarUtmArte } from "../orquestrador/pipelines/arte"
import { PROJECT_DB_FACTORY, type ProjectDbFactory } from "../crud/project-db.factory"
import { poolDoDb } from "./agenda.repositorio"
import {
  AGENDA_PROJETOS_LISTEIRO,
  type ListadorDeProjetosAgenda,
} from "./agendador-publicacao.worker"
import { RepositorioShortlinkMySql, type ShortlinkAlvo } from "./shortlink.repositorio"

// ============================================================================
// Helpers puros (exportados para spec)
// ============================================================================

/**
 * `:code` utilizável sem tocar no banco: [A-Za-z0-9_-] de 1..64 (o `varchar`
 * do `short_code` é 64; junk mais longo/estranho é 404 imediato — nada de
 * query por URL de scanner).
 */
export function codeValido(code: string): boolean {
  return code.length >= 1 && code.length <= 64 && /^[A-Za-z0-9_-]+$/.test(code)
}

/**
 * Fallback peça: o segmento do shortlink de `montarUtmArte` é o id numérico
 * (`{base}/p/{pecaId}`) e o `short_code` da st1 é `p{pecaId}` — aceita as duas
 * formas; qualquer outra (ex.: `p12-3` com colisão, que só existe como
 * short_code direto) → `null`.
 */
export function codeParaPecaId(code: string): number | null {
  const m = /^p?(\d+)$/i.exec(code)
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n >= 1 ? n : null
}

/**
 * URL final do 302: `urlPublicada` + as 3 UTMs, SEM duplicar as que já
 * vieram na URL (um `utm_source` colado pelo Alexandre no marcar-publicado
 * vence o derivado — sem sobrescrita). URL ausente, não-parseável ou não
 * http(s) → `null` (controller responde 404 sem contagem).
 */
export function montarUrlRedirect(
  urlPublicada: string | null,
  utm: { source: string; campaign: string; content: string },
): string | null {
  const bruta = urlPublicada?.trim()
  if (!bruta) return null
  let url: URL
  try {
    url = new URL(bruta)
  } catch {
    return null
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  const pares = [
    ["utm_source", utm.source],
    ["utm_campaign", utm.campaign],
    ["utm_content", utm.content],
  ] as const
  for (const [chave, valor] of pares) {
    if (!url.searchParams.has(chave)) url.searchParams.set(chave, valor)
  }
  return url.toString()
}

/** Insumos do redirect (alvo já resolvido pelo repositório). */
export function utmDoAlvo(alvo: ShortlinkAlvo): {
  source: string
  campaign: string
  content: string
} {
  // MESMO montador do agendamento/pipelines (REQ-F-025): canal → slug,
  // campanha → utm_campaign (vazio/ausente = "organico"), conteúdo = pecaId.
  const utm = montarUtmArte(
    { id: alvo.canalId, tipo: alvo.canalTipo, nome: alvo.canalNome },
    alvo.utmCampaign === null ? null : { id: 0, nome: "", utmCampaign: alvo.utmCampaign },
    alvo.pecaId,
    null,
  )
  return { source: utm.source, campaign: utm.campaign, content: utm.content }
}

// ============================================================================
// Resultado do serviço (controller projeta em HTTP)
// ============================================================================

export type ResultadoShortlink =
  | { tipo: "redirecionar"; url: string; publicacaoId: number }
  | { tipo: "nao-encontrado" }

// ============================================================================
// Serviço
// ============================================================================

@Injectable()
export class ShortlinkService {
  private readonly logger = new Logger(ShortlinkService.name)
  /** cache do id do projeto marketingglobal no core (slug fixo por instância) */
  private projetoIdCache: number | null = null

  constructor(
    @Inject(AGENDA_PROJETOS_LISTEIRO)
    private readonly listeiro: ListadorDeProjetosAgenda,
    @Inject(PROJECT_DB_FACTORY) private readonly factory: ProjectDbFactory,
  ) {}

  /**
   * Resolve o redirect do code. Toda recusa de domínio (code inválido,
   * projeto não provisionado, publicação desconhecida ou sem URL) vira
   * `nao-encontrado` — o 404 não distingue os casos na resposta pública.
   */
  async resolver(codeBruto: string): Promise<ResultadoShortlink> {
    const code = codeBruto.trim()
    if (!codeValido(code)) return { tipo: "nao-encontrado" }
    const repo = await this.obterRepositorio()
    if (!repo) return { tipo: "nao-encontrado" }

    let alvo = await repo.porShortCode(code)
    if (!alvo) {
      const pecaId = codeParaPecaId(code)
      if (pecaId !== null) alvo = await repo.porPeca(pecaId)
    }
    if (!alvo) return { tipo: "nao-encontrado" }

    const url = montarUrlRedirect(alvo.urlPublicada, utmDoAlvo(alvo))
    if (!url) return { tipo: "nao-encontrado" }
    return { tipo: "redirecionar", url, publicacaoId: alvo.publicacaoId }
  }

  /**
   * +1 clique best-effort: qualquer falha (conexão, timeout, linha sumida) é
   * engolida aqui — o redirect do controller segue intacto. Log estático, sem
   * code/URL/mensagem de driver (nenhum segredo ou PII).
   */
  async contarClique(publicacaoId: number): Promise<void> {
    try {
      const repo = await this.obterRepositorio()
      if (repo) await repo.contarClique(publicacaoId)
    } catch {
      this.logger.warn("shortlink: contagem de cliques ignorada (best-effort)")
    }
  }

  /** Projeto no core (slug fixo, cacheado) → banco do projeto → repositório. */
  private async obterRepositorio(): Promise<RepositorioShortlinkMySql | null> {
    const projetoId = await this.resolverProjetoId()
    if (projetoId === null) return null
    const db = await this.factory.obter({ id: projetoId })
    return new RepositorioShortlinkMySql(poolDoDb(db))
  }

  /** `null` = projeto `marketingglobal` não provisionado/ativo no core. */
  private async resolverProjetoId(): Promise<number | null> {
    if (this.projetoIdCache !== null) return this.projetoIdCache
    const ids = await this.listeiro.listaProjetos()
    const id = ids[0]
    if (id === undefined) return null
    this.projetoIdCache = id
    return id
  }
}
