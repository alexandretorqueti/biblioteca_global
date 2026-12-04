/**
 * GF14 (task-p2-1173, subtarefa 1) — purezas da tarefa de correção de conflito
 * da varredura base→feat (§8.1 passos 2–5).
 *
 * Módulo 100% puro: zero I/O (sem pool, sem git, sem fs, sem relógio). Entrega:
 * 1. `externalIdTarefaCorrecaoSync(funcionalidadeId, baseSha)` — external_id
 *    canônico `syncfix-<funcId>-<baseSha truncado determinístico>`, idempotente
 *    por (funcionalidade, SHA da base) e dentro do comprimento da coluna
 *    `tarefas.external_id` (varchar(64), `schema.ts`);
 * 2. `isTarefaCorrecaoExternalId(externalId)` — reconhece as duas famílias de
 *    tarefa de correção da funcionalidade: `syncfix-` (GF14, conflito §8.1) e
 *    `deployfix-` (GF12, falha de deploy §8.2 — `externalIdTarefaCorrecaoDeploy`
 *    em `deploy/block-failure.ts`; reuso na regra R6);
 * 3. `buildFeatureSyncFixBriefing(...)` — briefing da tarefa de correção com
 *    arquivos em conflito (limite 30 + reticências honestas, padrão
 *    `feature-sync-alert`), LADO DA BASE (`<base_branch> @ <baseSha>`), LADO DA
 *    FEAT (`feat/<slug> @ <featSha>`) e instruções canônicas §8.1 (linhagem GF6,
 *    reproduzir `git merge <baseSha>`, manter a intenção dos dois lados, NÃO
 *    reverter a base, NÃO force-push, gate diferencial + revisão do analista,
 *    próxima varredura sincroniza ao integrar);
 * 4. Predicado canônico "tarefa aberta" — `TERMINAL_STATUSES_TAREFA` +
 *    `clausulaTarefaAberta(alias)` (fragmento SQL reutilizável) +
 *    `isTarefaAbertaPorTerminalStatus(valor)` (espelho puro para testes).
 *
 * Fundamentação do predicado (verificado contra schema/writers, não inventado):
 * - `task_runtime_facts.terminal_status` é varchar(30) nullable (`schema.ts:510`);
 *   o status da tarefa É DERIVADO — `tarefas.status` materializado foi REMOVIDO
 *   (`schema.ts:377-379`, fonte canônica `status/DerivedTaskStatus.ts`).
 * - Valores TERMINAIS gravados por writer real: `'completed'`
 *   (`db/ensureTriggers.ts:85`, `coordinator/MySqlTaskCoordinatorRepository.ts:538`,
 *   `execution/DevelopmentExecutionRepository.ts:815/1618/1832`,
 *   `monitor/ExternalResolutionHandler.ts:227`) e `'cancelled'`
 *   (`coordinator/TaskCancelConsumer.ts:143`). Nenhum writer grava
 *   `'failed'`/outro valor terminal — a falha é derivada de subtarefa sem fato
 *   terminal (`shared/capacityWait.ts:17-21`).
 * - Referência existente da negação (tarefa "terminada"):
 *   `f.terminal_status IN ('completed','cancelled')` em
 *   `deploy/DeployRepository.ts:1583` (gate de drenagem de deploy). O predicado
 *   "aberta" é exatamente a negação, com guarda de NULL (em MySQL
 *   `NOT IN` sobre NULL é NULL, não TRUE — a cláusula precisa tratar a
 *   ausência de linha de facts via LEFT JOIN).
 *
 * Este módulo NÃO toca em nenhum arquivo existente e NÃO executa nada com
 * efeito colateral — a criação da tarefa, o gate de "máximo 1 aberta" e o
 * evento de catálogo pertencem às demais subtarefas da GF14.
 */

// ────────────────────────────────────────────────────────────────────────────
// 1. external_id canônico (coluna `tarefas.external_id` varchar(64) UNIQUE)
// ────────────────────────────────────────────────────────────────────────────

/** Comprimento máximo da coluna `tarefas.external_id` (`schema.ts:365`). */
export const EXTERNAL_ID_MAX_LEN = 64

/** Prefixo canônico da tarefa de correção de conflito da varredura (GF14, §8.1). */
export const PREFIXO_EXTERNAL_ID_SYNC_FIX = 'syncfix-'

/** Prefixo canônico da tarefa de correção de falha de deploy do bloco (GF12, §8.2). */
export const PREFIXO_EXTERNAL_ID_DEPLOY_FIX = 'deployfix-'

/**
 * Base SHA → parte hex determinística do external_id: minúsculas, apenas
 * `[0-9a-f]`, truncada ao orçamento informado. Truncar prefixo de SHA é
 * estável (mesma entrada → mesma saída) e collide apenas por prefixo comum,
 * o mesmo risco do SHA completo abreviado usado em todo o projeto.
 */
function parteShaBase(baseSha: string, orcamento: number): string {
  if (orcamento <= 0) return ''
  const hex = String(baseSha ?? '').trim().toLowerCase().replace(/[^0-9a-f]/g, '')
  return hex.slice(0, orcamento)
}

/**
 * `external_id` da tarefa de correção de conflito (§8.1 passo 2):
 * `syncfix-<funcionalidadeId>-<baseSha truncado determinístico>`.
 *
 * Idempotência por par (funcionalidade, SHA da base): o mesmo conflito
 * reprocessado gera sempre o mesmo external_id — a checagem "máximo 1 aberta"
 * e o INSERT `WHERE NOT EXISTS` das demais subtarefas usam exatamente esta
 * chave. O SHA é truncado para caber em `tarefas.external_id` (varchar(64));
 * com ids de `funcionalidades` até 20 dígitos (bigint unsigned) ainda sobram
 * ≥35 caracteres de SHA. Guarda final: o resultado nunca excede 64.
 */
export function externalIdTarefaCorrecaoSync(funcionalidadeId: number | string, baseSha: string): string {
  const funcId = String(funcionalidadeId ?? '').trim()
  const cabeca = `${PREFIXO_EXTERNAL_ID_SYNC_FIX}${funcId}-`
  const orcamento = EXTERNAL_ID_MAX_LEN - cabeca.length
  return `${cabeca}${parteShaBase(baseSha, orcamento)}`.slice(0, EXTERNAL_ID_MAX_LEN)
}

/**
 * A tarefa é uma correção da funcionalidade (famílias `syncfix-`/`deployfix-`)?
 * Reconhecimento puro para reuso na regra R6 (e na checagem "máximo 1 aberta"
 * por funcionalidade da GF14). Null/undefined/vazio → false; sem trim interno:
 * o external_id é armazenado como digitado e prefixo com espaço não é canônico.
 */
export function isTarefaCorrecaoExternalId(externalId: unknown): boolean {
  if (typeof externalId !== 'string') return false
  return externalId.startsWith(PREFIXO_EXTERNAL_ID_SYNC_FIX) || externalId.startsWith(PREFIXO_EXTERNAL_ID_DEPLOY_FIX)
}

// ────────────────────────────────────────────────────────────────────────────
// 2. Briefing da tarefa de correção (§8.1 passo 2: arquivos + lados + SHAs)
// ────────────────────────────────────────────────────────────────────────────

/** Máximo de arquivos listados no briefing (reticências honestas — padrão `feature-sync-alert.ts`). */
export const MAX_ARQUIVOS_LISTADOS = 30

export interface FeatureSyncFixBriefingInput {
  /** Id numérico de `funcionalidades` (aparece no título/descrição). */
  funcionalidadeId: number | string
  /** Slug validado da funcionalidade (branch canônica `feat/<slug>`). */
  slug: string
  /** Branch de referência da funcionalidade (`base_branch` de `funcionalidades`). */
  baseBranch: string
  /** Branch da feat onde o DEV trabalha (normalmente `feat/<slug>`; vazio → derivado do slug). */
  branch: string
  /** SHA da base no momento do conflito (HEAD `base→feat` que não mergeia). */
  baseSha: string
  /** SHA atual da feat no momento do conflito. */
  featSha: string
  /** Arquivos em conflito (`diff --name-only --diff-filter=U` do executor GF8). */
  arquivos: readonly string[]
}

/**
 * Briefing canônico da tarefa de correção de conflito (§8.1 passos 2–3).
 * Defensivo como `buildFeatureFixBriefing` (GF12/GF13): entradas vazias
 * viram placeholders honestos, nunca `undefined`; slug vazio cai para
 * `#<id>` (mesma normalização do call-site da GF13). Título limitado a 200
 * (coluna `tarefas.titulo` varchar(200)).
 */
export function buildFeatureSyncFixBriefing(input: FeatureSyncFixBriefingInput): { titulo: string; descricao: string } {
  const funcionalidadeId = String(input?.funcionalidadeId ?? '').trim()
  const slug = String(input?.slug ?? '').trim() || `#${funcionalidadeId}`
  const baseBranch = String(input?.baseBranch ?? '').trim() || '—'
  const branch = String(input?.branch ?? '').trim() || `feat/${slug}`
  const baseSha = String(input?.baseSha ?? '').trim() || '(sha da base não registrado)'
  const featSha = String(input?.featSha ?? '').trim() || '(sha da feat não registrado)'
  const arquivos = Array.isArray(input?.arquivos)
    ? input.arquivos.map((f) => String(f ?? '').trim()).filter((f) => f !== '')
    : []

  const listados = arquivos.slice(0, MAX_ARQUIVOS_LISTADOS)
  const lista = listados.map((file) => `- ${file}`)
  if (arquivos.length > listados.length) {
    lista.push(`- … e mais ${arquivos.length - listados.length} arquivo(s)`)
  }

  const descricao = [
    `## Correção do conflito da sincronização base→feat (GF14, §8.1)`,
    ``,
    `**Funcionalidade:** \`${slug}\` (id ${funcionalidadeId}) · **Base:** ${baseBranch} · **Feat:** ${branch}`,
    `A varredura pós-deploy tentou o merge \`base→feat\`, encontrou conflito e abortou (\`merge --abort\`): a feat está intacta no ponto anterior e a funcionalidade ficou marcada com \`sync_state='conflict'\`.`,
    ``,
    `### Arquivos em conflito`,
    ...(lista.length > 0 ? lista : ['- (lista indisponível — reproduza o merge abaixo para obtê-la)']),
    ``,
    `### Lado da base`,
    `\`${baseBranch}\` @ \`${baseSha}\``,
    ``,
    `### Lado da feat`,
    `\`${branch}\` @ \`${featSha}\``,
    ``,
    `### Instruções`,
    `1. Esta tarefa pertence à funcionalidade: o ramo herdado pela linhagem GF6 é \`${branch}\` — o DEV trabalha nele (worktree derivado), não na base.`,
    `2. Reproduza o conflito: em \`${branch}\`, execute \`git merge ${baseSha}\`.`,
    `3. Resolva mantendo a intenção dos DOIS lados (base e feat); descartar um dos lados não é resolver.`,
    `4. NÃO reverta nada na base: a base é a verdade integrada (fix-forward, §8.2.4) — o merge da base nunca é desfeito por tarefa de correção.`,
    `5. NÃO faça force-push na feat: reescrever histórico quebra a linhagem GF6 e o vínculo dos commits integrados.`,
    `6. A resolução é validada pelo gate diferencial (build+testes) e auditada pela camada de revisão do analista (§8.1 item 3).`,
    `7. Ao integrar a correção, não sincronize manualmente: a próxima varredura pós-deploy aplica \`base→feat\` e devolve a funcionalidade a \`sync_state='ok'\` (§8.1 item 4).`,
    ``,
    `**Chave canônica (external_id da tarefa):** \`${externalIdTarefaCorrecaoSync(funcionalidadeId, baseSha)}\``,
  ].join('\n')

  return {
    titulo: `Correção de conflito base→feat: ${slug} (base ${baseSha.slice(0, 12)})`.slice(0, 200),
    descricao,
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 3. Predicado canônico "tarefa aberta" (§8.1 passo 2: máx. 1 aberta/func.)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Status TERMINAIS do fato `task_runtime_facts.terminal_status` — conjunto
 * verificado contra `schema.ts` e todos os writers reais (cabeçalho do módulo):
 * somente `'completed'` e `'cancelled'` são gravados como terminal. Derivados
 * como `closed`/`deployed`/`failed` NÃO ampliam este conjunto: são projeções de
 * status (`DerivedTaskStatus.ts`) sobre os mesmos fatos, e `'failed'` não tem
 * writer de fato (§ shared/capacityWait). Manter em sincronia com a negação
 * canônica existente em `DeployRepository.ts:1583`.
 */
export const TERMINAL_STATUSES_TAREFA = ['completed', 'cancelled'] as const

export type TerminalStatusTarefa = (typeof TERMINAL_STATUSES_TAREFA)[number]

/** Alias SQL válido (identificador simples) para a cláusula reutilizável. */
const ALIAS_SQL_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Cláusula SQL reutilizável "tarefa aberta" (não-terminal), pronta para
 * `LEFT JOIN task_runtime_facts <alias> ON <alias>.tarefa_id = t.id`:
 *
 * `(<alias>.terminal_status IS NULL OR <alias>.terminal_status NOT IN ('completed','cancelled'))`
 *
 * - `IS NULL` cobre tarefa SEM linha de facts (nunca terminou) e também a
 *   linha com `terminal_status NULL` em andamento — sem ela, `NOT IN` sobre
 *   NULL avaliaria NULL e a tarefa "desapareceria" do conjunto de abertas.
 * - A lista terminal vem de `TERMINAL_STATUSES_TAREFA` (fonte única).
 * - Alias precisa ser identificador simples; caso contrário lança (erro de
 *   programação, não de dados — o fragmento vai embutido em SQL).
 */
export function clausulaTarefaAberta(alias = 'f'): string {
  const alvo = ALIAS_SQL_RE.test(alias) ? alias : 'f'
  if (alvo !== alias) {
    throw new Error(`clausulaTarefaAberta: alias SQL inválido "${alias}" (esperado identificador simples)`)
  }
  const lista = TERMINAL_STATUSES_TAREFA.map((s) => `'${s}'`).join(',')
  return `(${alvo}.terminal_status IS NULL OR ${alvo}.terminal_status NOT IN (${lista}))`
}

/** Forma pronta da cláusula com o alias canônico do motor (`f`), para concatenação em queries. */
export const CLAUSULA_SQL_TAREFA_ABERTA = clausulaTarefaAberta('f')

/**
 * Espelho puro do predicado para avaliação em memória/testes de tabela:
 * `true` ⇔ o valor de `task_runtime_facts.terminal_status` representa tarefa
 * aberta. Normaliza trim+minúsculas (mesma tolerância dos guards
 * `CancelTerminalGuard`/`ResumeTerminalGuard`); `null`/`undefined`/`''`
 * (sem fato terminal) são abertos por definição.
 */
export function isTarefaAbertaPorTerminalStatus(terminalStatus: unknown): boolean {
  if (terminalStatus === null || terminalStatus === undefined) return true
  const raw = String(terminalStatus).trim().toLowerCase()
  if (raw === '') return true
  return !TERMINAL_STATUSES_TAREFA.some((s) => s === raw)
}
