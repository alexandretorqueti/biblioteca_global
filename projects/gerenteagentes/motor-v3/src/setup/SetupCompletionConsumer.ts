import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { TaskEventSink } from '../coordinator/TaskEventRecorder.js'
import { insertDeduplicatedChatMessage } from '../execution/blockerChatAlert.js'
import { chatAlertExists, getSetupAlertHandler, routeSetupAlert } from './setupAlertRouting.js'
import type { QueueMessage } from '../queue/index.js'
import {
  REQUIRED_SETUP_ARTIFACTS,
  deriveSetupChecklist,
  hasValidStandaloneChecklist,
  resolveSetupProjectDir,
  setupSmokeTestWaived,
  validateSetupCompletion,
  type FsLike,
  type SetupGateResult,
  type SmokeTestEvidence,
} from './ProjectSetupGate.js'

/** Tipo de comando consumido por este consumidor (contrato estático). */
export const SETUP_COMPLETION_COMMAND_TYPE = 'TASK_EXECUTION_COMPLETED'

/** Prefixo canônico das tarefas de setup de projeto (external_id `setup-<slug>`). */
export const SETUP_TASK_PREFIX = 'setup-'

/**
 * task-p2-1072 (subtarefa 2) — Reconciliação de `setup_status` na conclusão
 * de tarefa `setup-*` por FLUXO DE DESENVOLVIMENTO.
 *
 * Caso real (2026-11-14): `setup-gestao-de-tarefas-global` (tarefa 1020)
 * terminou completed com 4/4 subtarefas verified, mas `projetos_captados.
 * setup_status` permaneceu 'queued'. Ao reconciliar manualmente, a tarefa
 * dependente (1063) iniciou e falhou no preflight porque o diretório do
 * projeto não continha `docs/CONTEXTO-ANALISTA.md`.
 *
 * O caminho de verificação da ANÁLISE já valida e grava o setup (subtarefa 1,
 * `MySqlTaskCoordinatorRepository.persistAnalysis`). Este consumidor cobre o
 * caminho de CONCLUSÃO POR DESENVOLVIMENTO: ao receber
 * `TASK_EXECUTION_COMPLETED` de tarefa `setup-*`, executa o MESMO validador
 * combinado (evidência JSON + artefatos em disco) e converge
 * `setup_status` para 'verified' ou 'failed' — NUNCA deixa em 'queued'
 * silenciosamente. `SetupCompletionSweeper` reutiliza `reconcileSetupCompletion`
 * como rede de segurança durável para conclusões sem evento (caminhos
 * reconciled/external-resolution e passivo histórico).
 *
 * A liberação das tarefas retidas do projeto alvo continua a cargo do loop de
 * capacity wait já existente (`recordCapacityWait` 'setup_not_verified'
 * re-enfileira e retoma sozinho após verified — ver `setupBlocksTask` em
 * MySqlTaskCoordinatorRepository). Este módulo NÃO cria mecanismo de release.
 *
 * Idempotência (redelivery/reexecução não duplica efeitos):
 * - `setup_status` já 'verified' → no-op auditado (evento, sem UPDATE);
 * - alerta no chat da tarefa com INSERT idempotente por marcador
 *   (padrão `blockerChatAlert`/`insertVerificationChatMessage`);
 * - UPDATE de verified/failed é convergente (reescrita do mesmo estado).
 */
export class SetupCompletionConsumer {
  constructor(
    private readonly pool: Pool,
    private readonly taskEvents?: TaskEventSink,
    private readonly fs?: FsLike,
  ) {}

  async handle(message: QueueMessage): Promise<void> {
    if (message.type !== SETUP_COMPLETION_COMMAND_TYPE) return
    const taskId = String(message.taskId ?? '')
    if (!taskId.startsWith(SETUP_TASK_PREFIX)) return
    const slug = taskId.slice(SETUP_TASK_PREFIX.length).trim()
    if (!slug) return
    // Erros de infraestrutura propagam para o QueueConsumer (retry/DLQ); a
    // reprovação do gate é desfecho normal ('failed') e nunca lança.
    const result = await reconcileSetupCompletion(this.pool, slug, {
      origin: 'task_execution_completed',
      taskEvents: this.taskEvents,
      fs: this.fs,
    })
    console.log(
      `[Motor v3] SetupCompletionConsumer: task=${taskId} slug=${slug} → ${result.outcome}` +
        (result.outcome === 'failed' ? ` (razões: ${result.reasons.join('; ')})` : ''),
    )
  }
}

/** Desfecho de uma passagem de reconciliação (consumidor ou varredura). */
export type SetupReconciliationResult =
  | { outcome: 'verified'; slug: string }
  | { outcome: 'failed'; slug: string; reasons: string[] }
  | { outcome: 'skipped_already_verified'; slug: string }
  | { outcome: 'project_not_found'; slug: string }
  | { outcome: 'setup_task_not_found'; slug: string }

export interface SetupReconciliationOptions {
  /** Quem disparou a reconciliação (auditoria): consumer, boot sweep, etc. */
  origin: string
  taskEvents?: TaskEventSink
  /** fs injetável para testes (padrão: node:fs/promises via ProjectSetupGate). */
  fs?: FsLike
}

/** Marcador de idempotência do alerta de reconciliação no chat da tarefa. */
export function setupReconciliationMarker(slug: string, outcome: 'verified' | 'failed'): string {
  return `[motor-v3:setup-reconciliation:${slug}:${outcome}]`
}

/**
 * Schema JSON EXATO aceito como evidência smoke_test, em texto literal
 * (Incidente 1 — 19/11: smoke test executado e gravado em prosa → setup
 * inteiro reprovado por falta de evidência JSON). Este texto é gravado no
 * `setup_error` e no alerta do chat sempre que a reprovação envolve a
 * evidência smoke_test, para que o DEV corrija o FORMATO sem adivinhar.
 * Mudança apenas textual: não afeta o que o gate aceita (validateProjectSetupEvidence /
 * hasValidSmokeTest continuam com as mesmas regras).
 */
export const SMOKE_TEST_EVIDENCE_SCHEMA_TEXT =
  '{"smoke_test":{"url":"http://localhost:3003/api/<rota>",' +
  '"method":"GET","status":200,"response_body":"<corpo da resposta>","timestamp":"<ISO-8601 ex.: 2026-11-20T21:00:00.000Z>"}}'

/**
 * Bloco de orientação sobre a evidência smoke_test (schema exato + regras +
 * auto-checagem) usado no setup_error e no alerta de reprovação. Regras:
 * status HTTP 2xx e timestamp ISO parseável — prosa (mesmo com comandos ou
 * prints) REPROVA o setup.
 */
export function buildSmokeTestEvidenceGuidance(): string {
  return [
    `Schema JSON EXATO aceito como evidência (bloco literal no resultado FINAL da última subtarefa): ${SMOKE_TEST_EVIDENCE_SCHEMA_TEXT}`,
    'Regras: status HTTP 2xx (200-299) e timestamp ISO-8601 parseável; url e method não vazios.',
    'Atenção: resultado em PROSA (mesmo contendo comandos curl ou prints) REPROVA o setup — sem o bloco JSON acima a evidência não é aceita.',
    'Auto-checagem antes do ::DONE::: jq -e \'.smoke_test.status\' <<< "$RESULTADO" (ou node -e \'JSON.parse(process.argv[1]).smoke_test.status\' "$RESULTADO").',
  ].join('\n')
}

/** true se alguma razão de reprovação envolve a evidência smoke_test (ausente ou inválida). */
export function reasonsInvolveSmokeTest(reasons: string[]): boolean {
  return reasons.some(reason => reason.includes('smoke_test'))
}

/**
 * (b) task-p2-1429: predicado de candidato de evidência aceitável para o gate.
 * Monorepo e standalone COM deploy próprio: primeiro JSON com smoke_test
 * válido (comportamento histórico, byte-a-byte). Standalone com
 * deploy_kind='manual' (smoke dispensado): aceita também evidência com
 * checklist standalone válido e SEM smoke_test — promove o JSON com
 * checklist+gates válido em vez de reprovar por ausência de smoke.
 */
export function isValidSetupEvidenceCandidate(
  parsed: unknown,
  opts: { smokeTestWaived: boolean },
): boolean {
  if (hasValidSmokeTest((parsed as { smoke_test?: unknown }).smoke_test)) return true
  return opts.smokeTestWaived && hasValidStandaloneChecklist(parsed)
}

/** Predicado de smoke_test válido (mesma regra do gate de evidência). */
export function hasValidSmokeTest(value: unknown): value is SmokeTestEvidence {
  if (!value || typeof value !== 'object') return false
  const smoke = value as Partial<SmokeTestEvidence>
  return (
    typeof smoke.url === 'string' && smoke.url.length > 0 &&
    typeof smoke.method === 'string' && smoke.method.length > 0 &&
    Number.isInteger(smoke.status) && (smoke.status as number) >= 200 && (smoke.status as number) < 300 &&
    typeof smoke.timestamp === 'string' && smoke.timestamp.length > 0 && !Number.isNaN(Date.parse(smoke.timestamp))
  )
}

/**
 * Função ÚNICA de reconciliação de `setup_status` para o projeto alvo de uma
 * tarefa `setup-<slug>` concluída. Usada pelo consumidor (evento
 * TASK_EXECUTION_COMPLETED) e pela varredura durável (boot + periódica).
 *
 * Fluxo:
 * 1. idempotência — `setup_status` já 'verified' → no-op auditado;
 * 2. coleta evidência smoke_test varrendo `subtarefas.resultado` (text) das
 *    subtarefas verified, aceitando o primeiro JSON com smoke_test válido;
 * 3. roda o validador combinado da subtarefa 1 (evidência + artefatos em
 *    disco, `<repoRoot>/projects/<slug>` via repo_path com mapeamento
 *    cross-container);
 * 4. aprovação → verified com `setup_evidence` (smoke_test + artefatos +
 *    origem 'development_flow'); reprovação → failed com `setup_error`
 *    explícito (razões do gate) — nunca 'queued' silencioso;
 * 5. auditoria em `tarefa_eventos` + alerta legível idempotente no chat da
 *    tarefa de setup em ambos os desfechos.
 */
export async function reconcileSetupCompletion(
  pool: Pool,
  slug: string,
  options: SetupReconciliationOptions,
): Promise<SetupReconciliationResult> {
  const externalId = `${SETUP_TASK_PREFIX}${slug}`
  const [projectRows] = await pool.query<Array<RowDataPacket & { id: number; setup_status: string }>>(
    'SELECT id, setup_status FROM projetos_captados WHERE slug = ? LIMIT 1',
    [slug],
  )
  const project = projectRows[0]
  if (!project) {
    console.warn(`[Motor v3] reconcileSetupCompletion: projeto '${slug}' não existe em projetos_captados — nada a reconciliar.`)
    return { outcome: 'project_not_found', slug }
  }
  if (String(project.setup_status) === 'verified') {
    // No-op auditado: redelivery da mensagem ou reexecução da varredura não
    // duplica efeitos quando o setup já está verificado.
    await recordSetupEvent(options.taskEvents, externalId, 'setup_reconciliation_skipped', {
      outcome: 'skipped_already_verified', slug, origin: options.origin,
    })
    return { outcome: 'skipped_already_verified', slug }
  }

  const [taskRows] = await pool.query<Array<RowDataPacket & { id: number; external_id: string | null; repo_path: string | null; project_layout: 'monorepo' | 'standalone' | null; deploy_kind: string | null }>>(
    `SELECT t.id, t.external_id, pmc.repo_path, pmc.project_layout, pmc.deploy_kind
       FROM tarefas t
       LEFT JOIN projeto_motor_config pmc ON pmc.projeto_id = t.projeto_id
      WHERE t.external_id = ?
      LIMIT 1`,
    [externalId],
  )
  const task = taskRows[0]
  if (!task) {
    console.warn(`[Motor v3] reconcileSetupCompletion: tarefa '${externalId}' não existe — impossível reconciliar o setup do projeto '${slug}'.`)
    return { outcome: 'setup_task_not_found', slug }
  }
  const databaseTaskId = Number(task.id)

  // (2) Evidência smoke_test: primeiro JSON válido em subtarefas.resultado
  // (coluna text) das subtarefas verified da tarefa. task-p2-1429: quando o
  // gate dispensa smoke (standalone deploy_kind='manual'), um JSON com
  // checklist standalone válido também é candidato.
  const smokeTestWaived = setupSmokeTestWaived(task.project_layout ?? 'monorepo', task.deploy_kind ?? null)
  const [evidenceRows] = await pool.query<Array<RowDataPacket & { resultado: string | null }>>(
    `SELECT s.resultado
       FROM subtarefas s
      WHERE s.tarefa_id = ? AND s.status = 'verified' AND s.resultado IS NOT NULL
      ORDER BY s.id`,
    [databaseTaskId],
  )
  let candidate: unknown = null
  for (const row of evidenceRows) {
    for (const parsed of parseJsonObjectCandidates(row.resultado)) {
      if (isValidSetupEvidenceCandidate(parsed, { smokeTestWaived })) {
        candidate = parsed
        break
      }
    }
    if (candidate !== null) break
  }

  // (3) Validador combinado da subtarefa 1: evidência JSON + artefatos em
  // disco (<repoRoot>/projects/<slug> via repo_path com mapeamento
  // cross-container). Falha de resolução de caminho vira razão explícita.
  //
  // CHECKLIST DERIVADO (incidente 2026-11-23): evidências históricas com
  // smoke_test válido mas SEM checklist (missões concluídas antes de 3936d637
  // exigir o checklist no JSON) nunca convergiriam — a tarefa está completed,
  // nada gera evidência nova e o re-disparo é no-op. Como os itens do
  // checklist monorepo são fatos de disco, derivamo-los deterministicamente
  // (deriveSetupChecklist) com procedência auditável (`checklist_source`).
  // O smoke_test NUNCA é derivado: sem evidência HTTP 2xx real do DEV,
  // continua reprovando. Layout standalone não é derivável (itens são
  // julgamento do agente) — mantém a reprovação honesta.
  //
  // RE-DERIVAÇÃO QUANDO O DISCO CONTRADIZ (incidente 2026-12-16, NicaPetShop):
  // evidência com checklist PRESENTE mas com item falso (ex.: registries:false
  // gravado antes dos arquivos serem commitados) reprova em loop permanente —
  // a tarefa está completed, nada gera evidência nova e o gate ignora que o
  // disco mudou. Como os itens do checklist monorepo são fatos de disco, se a
  // derivação determinística retornar TODOS os itens true (o disco prova que a
  // autodeclaração está desatualizada), re-derivamos com procedência
  // (`checklist_source: 'derived_disk_contradiction'`). Se a derivação NÃO
  // confirmar tudo (disco realmente incompleto), a autodeclaração falsa
  // permanece e o gate reprova honestamente — não há como "adivinhar" o que
  // o dev esqueceu de registrar. Smoke_test nunca é derivado.
  let gate: SetupGateResult
  try {
    const layout = task.project_layout ?? 'monorepo'
    const projectDir = await resolveSetupProjectDir(task.repo_path ?? null, slug, layout)
    let evidence: unknown = candidate
    if (
      layout === 'monorepo' &&
      candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate) &&
      hasValidSmokeTest((candidate as { smoke_test?: unknown }).smoke_test)
    ) {
      const recorded = (candidate as { checklist?: unknown }).checklist
      const checklistPresente = typeof recorded === 'object' && recorded !== null && !Array.isArray(recorded)
      const derived = await deriveSetupChecklist(projectDir, options.fs)
      const discoCompleto = derived.structure && derived.configSchemaMigrations && derived.registries && derived.repoPath
      if (!checklistPresente) {
        // Incidente 2026-11-23: evidência histórica sem checklist.
        evidence = { ...candidate, checklist: derived, checklist_source: 'derived_disk_verification' }
        console.warn(
          `[Motor v3] reconcileSetupCompletion: checklist derivado do disco para '${slug}' (evidência histórica sem checklist): ${JSON.stringify(derived)}`,
        )
      } else if (discoCompleto) {
        // Incidente 2026-12-16 (NicaPetShop): checklist presente mas com item
        // falso — o disco contradiz a autodeclaração (todos os fatos de disco
        // presentes). Re-deriva com procedência auditável.
        evidence = { ...candidate, checklist: derived, checklist_source: 'derived_disk_contradiction' }
        console.warn(
          `[Motor v3] reconcileSetupCompletion: checklist re-derivado do disco para '${slug}' (evidência com checklist contradito pelo disco): gravado=${JSON.stringify(recorded)} derivado=${JSON.stringify(derived)}`,
        )
      }
    }
    gate = await validateSetupCompletion({
      evidence,
      projectDir,
      layout,
      deployKind: task.deploy_kind ?? null,
      fs: options.fs,
    })
  } catch (error) {
    gate = { ok: false, reasons: [error instanceof Error ? error.message : String(error)] }
  }
  const reasons = [...gate.ok ? [] : gate.reasons]
  if (!gate.ok && candidate === null) {
    reasons.unshift(smokeTestWaived
      ? 'nenhum resultado de subtarefa verified com evidência JSON válida (smoke_test ou checklist standalone) (subtarefas.resultado)'
      : 'nenhum resultado de subtarefa verified com evidência smoke_test JSON válida (subtarefas.resultado)')
  }

  // (4) Convergência explícita: verified ou failed — nunca 'queued' silencioso.
  if (gate.ok) {
    const setupEvidence = {
      ...gate.evidence,
      artifacts: [...REQUIRED_SETUP_ARTIFACTS],
      origin: 'development_flow',
      reconciled_by: options.origin,
      reconciled_at: new Date().toISOString(),
    }
    await pool.query(
      `UPDATE projetos_captados SET setup_status='verified', setup_error=NULL,
              setup_verified_at=NOW(), setup_evidence=?, updated_at=NOW()
        WHERE slug = ?`,
      [JSON.stringify(setupEvidence), slug],
    )
  } else {
    const setupError = `Setup reprovado na reconciliação de conclusão (development_flow): ${reasons.join('; ')}`
    const fullSetupError = reasonsInvolveSmokeTest(reasons)
      ? `${setupError}\n${buildSmokeTestEvidenceGuidance()}`
      : setupError
    await pool.query(
      `UPDATE projetos_captados SET setup_status='failed', setup_error=?, updated_at=NOW()
        WHERE slug = ?`,
      [fullSetupError, slug],
    )
  }

  // (5) Auditoria + alerta legível idempotente no chat da tarefa de setup.
  const outcome = gate.ok ? 'verified' : 'failed'
  await recordSetupEvent(options.taskEvents, externalId, 'setup_reconciled', {
    outcome, slug, origin: options.origin, ...(gate.ok ? {} : { reasons }),
  })
  await insertSetupReconciliationChatAlert(pool, databaseTaskId, slug, outcome, reasons)

  if (!gate.ok) {
    console.warn(`[Motor v3] reconcileSetupCompletion: setup do projeto '${slug}' REPROVADO → failed. Razões: ${reasons.join('; ')}`)
    return { outcome: 'failed', slug, reasons }
  }
  console.log(`[Motor v3] reconcileSetupCompletion: setup do projeto '${slug}' aprovado → verified (origin=${options.origin}).`)
  return { outcome: 'verified', slug }
}

/** Texto legível do alerta de reconciliação no chat da tarefa de setup. */
export function buildSetupReconciliationChatText(
  slug: string,
  outcome: 'verified' | 'failed',
  reasons: string[],
): string {
  const header = outcome === 'verified'
    ? '✅ **Setup do projeto verificado — conclusão por fluxo de desenvolvimento**'
    : '🚨 **Setup reprovado na reconciliação de conclusão — projeto NÃO liberado**'
  const lines = [
    header,
    '',
    `**Projeto:** ${slug}`,
    `**Tarefa de setup:** ${SETUP_TASK_PREFIX}${slug}`,
  ]
  if (outcome === 'verified') {
    lines.push(
      `**Validação:** evidência smoke_test 2xx + artefatos em disco (${REQUIRED_SETUP_ARTIFACTS.join(', ')})`,
      '**Efeito:** `projetos_captados.setup_status=verified` com `setup_evidence` (origem development_flow).',
      '',
      'As tarefas do projeto retidas pelo gate de setup serão retomadas automaticamente pelo loop de capacity wait.',
    )
  } else {
    lines.push(
      '**Motivo (razões do gate):**',
      ...reasons.map(reason => `- ${reason}`),
      '',
      '**Efeito:** `projetos_captados.setup_status=failed` com `setup_error` explícito. As tarefas do projeto continuam retidas pelo gate de setup.',
      '**Próximo passo:** corrigir as pendências (artefatos/evidência) e reexecutar/concluir o setup; a reconciliação converge o status automaticamente.',
    )
    if (reasonsInvolveSmokeTest(reasons)) {
      lines.push('', '**Evidência smoke_test — formato obrigatório:**', buildSmokeTestEvidenceGuidance())
    }
  }
  lines.push('', setupReconciliationMarker(slug, outcome))
  return lines.join('\n')
}

/**
 * INSERT idempotente por marcador (padrão blockerChatAlert); best-effort.
 * Exportado para regressão de paridade D6 (subtarefa 2152).
 */
export async function insertSetupReconciliationChatAlert(
  pool: Pool,
  databaseTaskId: number,
  slug: string,
  outcome: 'verified' | 'failed',
  reasons: string[],
): Promise<void> {
  try {
    const texto = buildSetupReconciliationChatText(slug, outcome, reasons)
    const marker = setupReconciliationMarker(slug, outcome)
    // D6 (2152): alerta roteável (verified→E72_SETUP_RECONCILED / failed→
    // E71_SETUP_BLOCKED; flag governed_failure_setup_reconciled). Pré-checagem
    // espelha o no-op de dedup legado (marcador estável por slug+outcome); sem
    // handler/flag desligada o INSERT abaixo continua o único caminho.
    if (getSetupAlertHandler() && (await chatAlertExists(pool, databaseTaskId, marker))) {
      console.log(`[Motor v3] reconcileSetupCompletion: alerta de setup (${outcome}) já existente no chat da tarefa ${databaseTaskId} — deduplicado.`)
      return
    }
    const routed = await routeSetupAlert({
      point: 'setup_reconciled',
      code: outcome === 'verified' ? 'SETUP_RECONCILED' : 'SETUP_BLOCKED',
      message: `Reconciliacao de conclusao do setup '${slug}' -> ${outcome}.`,
      pool,
      databaseTaskId,
      taskId: `${SETUP_TASK_PREFIX}${slug}`,
      marker,
      texto,
    })
    if (routed) return
    const created = await insertDeduplicatedChatMessage(pool, databaseTaskId, marker, texto)
    if (!created) {
      console.log(`[Motor v3] reconcileSetupCompletion: alerta de setup (${outcome}) já existente no chat da tarefa ${databaseTaskId} — deduplicado.`)
    }
  } catch (error) {
    console.warn(
      `[Motor v3] reconcileSetupCompletion: falha ao gravar alerta de setup no chat da tarefa ${databaseTaskId}:`,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/** Auditoria best-effort em `tarefa_eventos` (nunca derruba a reconciliação). */
async function recordSetupEvent(
  taskEvents: TaskEventSink | undefined,
  externalId: string,
  evento: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!taskEvents) return
  try {
    await taskEvents.record(externalId, evento, 'motor', payload)
  } catch (error) {
    console.warn(
      `[Motor v3] reconcileSetupCompletion: falha ao registrar evento ${evento} da tarefa ${externalId}:`,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/** JSON.parse defensivo: retorna objeto (não-array) ou null. */
/**
 * Extrai candidatos a objeto JSON de um resultado de subtarefa (ordem de
 * aparição, sem duplicar o texto integral quando ele próprio é JSON puro).
 *
 * Histórico (incidente b3517 — setup-calculadora-de-investimentos-gabriel,
 * 2026-11-20): a última subtarefa de uma tarefa `setup-*` é
 * `external_operation`, e o WorkerLauncher EXIGE evidência rotulada
 * ("O que foi feito:"/"Como verificar:") + marcador ::DONE:: — logo
 * `subtarefas.resultado` (a resposta final bruta) NUNCA é JSON puro nesse
 * fluxo. A reconciliação antiga fazia JSON.parse do texto integral e
 * reprovava setups cujo DEV seguiu o protocolo de conclusão corretamente
 * (caso real: setup-gerenteagentes, subtarefa 1553 → setup_status='failed'
 * com o smoke test de fato executado). Catch-22: prosa rotulada com JSON
 * embutido passava no WorkerLauncher e reprovava aqui; JSON puro (sem
 * rótulos) era recusado pelo WorkerLauncher e nem chegava aqui.
 *
 * Regra atual (ADITIVA — JSON puro continua aceito):
 * 1. texto integral parseável → único candidato;
 * 2. senão, blocos `{...}` balanceados (scanner ciente de strings/escapes)
 *    são tentados em ordem de aparição, com teto de tentativas para não
 *    degradar em texto grande.
 * O chamador escolhe o primeiro candidato com `smoke_test` VÁLIDO — bloco
 * inválido não é promovido por acidente.
 */
export function parseJsonObjectCandidates(value: string | null | undefined): unknown[] {
  const text = String(value ?? '').trim()
  if (!text) return []
  const candidates: unknown[] = []
  const pushObject = (raw: string): boolean => {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        candidates.push(parsed)
        return true
      }
    } catch {
      // não é JSON válido — candidato ignorado
    }
    return false
  }
  if (pushObject(text)) return candidates

  const MAX_STARTS = 50
  const MAX_CANDIDATES = 20
  let startsTried = 0
  for (let start = text.indexOf('{'); start !== -1 && startsTried < MAX_STARTS && candidates.length < MAX_CANDIDATES; start = text.indexOf('{', start + 1)) {
    startsTried++
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          pushObject(text.slice(start, i + 1))
          break
        }
      }
    }
  }
  return candidates
}
