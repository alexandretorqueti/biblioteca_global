/**
 * GF17 (§7) — planejamento do ambiente de testes por funcionalidade, função PURA.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 * §7 e §9 GF17.
 *
 * `planejarAmbienteTeste(input)` calcula, sem qualquer I/O (sem pool, sem ssh,
 * sem estado global), o plano de um compose project dedicado
 * (`biblioteca-test-<slug>`) para uma funcionalidade `em_andamento`:
 * - nome do projeto compose (slug sanitizado — mesma ideia dos nomes de
 *   projeto/branch existentes: tudo que não for `[a-z0-9]` vira `-`,
 *   colapsado e sem bordas; compose exige `^[a-z0-9][a-z0-9_-]*$`);
 * - par de portas (API, front) alocado sequencialmente a partir de
 *   `config.basePort` (stride 2: pares (base, base+1), (base+2, base+3), ...),
 *   pulando qualquer porta em `portasReservadas` (portas ativas de outros
 *   ambientes, vindas do banco) ou em `RESERVADAS_PROD`;
 * - prefixo de volumes e URL de acesso (`http://<urlHost>:<portaFront>/`).
 *
 * Recusas (ok=false + motivo):
 * - `limite_ambientes`: nº de ambientes ativos já atinge `config.maxAtivos`
 *   (estimado a partir de `portasReservadas`: cada ambiente ocupa 1 par de
 *   portas, logo ativos = floor(portas únicas / 2));
 * - `sem_porta_livre`: nenhum par livre inteiro dentro de
 *   [`basePort`, `rangeMax`] (inclui faixa malformada, basePort > rangeMax);
 * - `slug_invalido`: slug vazio/sanitizado vazio (degenerado; nunca gera
 *   `biblioteca-test-` solto).
 *
 * NUNCA atribui porta da lista `RESERVADAS_PROD` — o ambiente de teste jamais
 * colide com os slots blue/green de produção ou serviços fixos do host.
 */

/**
 * Portas de produção/serviços fixos da Global — NUNCA atribuíveis a um
 * ambiente de teste (mesmo que `config` aponte a faixa para cima delas).
 * Fonte: INFRA.md / memória do workspace:
 * - 3003 backend_exemplo (Biblioteca) · 3004 slot de API irmão
 * - 3010/3011 slots blue/green do motor (API) — produção
 * - 3306 MySQL padrão · 3308 MySQL mapeado no host
 * - 5174/5175 frontends Vite de desenvolvimento (biblioteca-gera & cia)
 * - 6280 OpenClaw Console · 8080/8084 serviços HTTP expostos
 * (a lista bruta da spec traz 8084 duas vezes; aqui é deduplicada em Set).
 */
export const RESERVADAS_PROD: ReadonlySet<number> = new Set([
  3003, 3004, 3010, 3011, 3308, 5174, 5175, 6280, 8080, 8084, 3306,
])

export interface AmbienteTesteConfig {
  /** Primeira porta da faixa de alocação (default 3200). */
  basePort?: number
  /** Última porta permitida da faixa, inclusivo (default 3299). */
  rangeMax?: number
  /** Host público da URL do ambiente (default 'host.docker.internal'). */
  urlHost?: string
  /** Máximo de ambientes de teste simultâneos; ausente = sem limite. */
  maxAtivos?: number
}

export interface PlanejarAmbienteTesteInput {
  /** Slug da funcionalidade (branch `feat/<slug>`). */
  slug: string
  /** ID numérico da funcionalidade (contexto; não altera o plano). */
  funcionalidadeId?: number | string
  /** Portas já em uso por outros ambientes ativos (vêm do banco). */
  portasReservadas?: readonly number[]
  config?: AmbienteTesteConfig
}

export interface AmbienteTestePlano {
  /** Ex.: `biblioteca-test-gf17-exemplo`. */
  composeProject: string
  portaApi: number | null
  portaFront: number | null
  /** Prefixo dos volumes nomeados do compose project. */
  volumePrefix: string
  /** URL de acesso ao front do ambiente; '' quando sem plano. */
  url: string
  ok: boolean
  motivo?: 'limite_ambientes' | 'sem_porta_livre' | 'slug_invalido'
}

const DEFAULT_BASE_PORT = 3200
const DEFAULT_RANGE_MAX = 3299
const DEFAULT_URL_HOST = 'host.docker.internal'

/**
 * Sanitiza o slug para compor nome de projeto compose, no mesmo espírito dos
 * nomes sanitizados existentes (`replace(/[^a-zA-Z0-9._-]/g, '-')` em
 * branches/paths do motor), porém com a whitelist estrita do compose:
 * minúsculas, letras/dígitos, `-` e `_`; segmentos inválidos viram `-`
 * colapsado; sem `-`/`_` nas bordas; sem borda inicial não-alfanumérica.
 */
export function sanitizarSlugTeste(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[-_]+/, '')
    .replace(/[-_]+$/, '')
}

/**
 * Calcula o plano determinístico do ambiente de testes da funcionalidade.
 * Mesma entrada ⇒ mesma saída; não muta a entrada; não lê estado externo.
 */
export function planejarAmbienteTeste(
  input: PlanejarAmbienteTesteInput,
): AmbienteTestePlano {
  const cfg = input.config ?? {}
  const basePort = Number.isFinite(cfg.basePort) ? Math.trunc(cfg.basePort!) : DEFAULT_BASE_PORT
  const rangeMax = Number.isFinite(cfg.rangeMax) ? Math.trunc(cfg.rangeMax!) : DEFAULT_RANGE_MAX
  const urlHost = typeof cfg.urlHost === 'string' && cfg.urlHost.trim() ? cfg.urlHost.trim() : DEFAULT_URL_HOST
  const maxAtivos = Number.isFinite(cfg.maxAtivos) ? Math.trunc(cfg.maxAtivos!) : undefined

  const slugSanitizado = sanitizarSlugTeste(input.slug)
  const composeProject = `biblioteca-test-${slugSanitizado}`
  const falha = (motivo: AmbienteTestePlano['motivo']): AmbienteTestePlano => ({
    composeProject,
    portaApi: null,
    portaFront: null,
    volumePrefix: composeProject,
    url: '',
    ok: false,
    motivo,
  })

  if (!slugSanitizado) return falha('slug_invalido')

  // Ambiente ativo ocupa 1 par (API, front) ⇒ portas únicas / 2 ≈ ambientes.
  const reservadas = new Set<number>()
  for (const p of input.portasReservadas ?? []) {
    if (Number.isFinite(p)) reservadas.add(Math.trunc(p))
  }
  if (maxAtivos !== undefined) {
    const ativos = Math.floor(reservadas.size / 2)
    if (ativos >= maxAtivos) return falha('limite_ambientes')
  }

  // Alocação sequencial em pares: (base, base+1), (base+2, base+3), ...
  // Um par só é elegível quando AMBAS as portas estão na faixa e livres
  // (não reservadas por ambiente ativo nem em RESERVADAS_PROD).
  for (let api = basePort; api + 1 <= rangeMax; api += 2) {
    const front = api + 1
    if (RESERVADAS_PROD.has(api) || RESERVADAS_PROD.has(front)) continue
    if (reservadas.has(api) || reservadas.has(front)) continue
    return {
      composeProject,
      portaApi: api,
      portaFront: front,
      volumePrefix: composeProject,
      url: `http://${urlHost}:${front}/`,
      ok: true,
    }
  }
  return falha('sem_porta_livre')
}
