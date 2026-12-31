/**
 * task-p2-1429 (subtarefa 3) — ESPELHO FIEL do fluxo canônico de conclusão de
 * setup (`motor-v3/src/setup/ProjectSetupGate.ts` +
 * `SetupCompletionConsumer.ts`) para a rota oficial de re-verificação
 * `POST /gerenteagentes/projetos/:id/setup/reverify`.
 *
 * Doutrina do repo (precedentes: `api/deploy-bloco-motivos.ts`,
 * `api/reversoes-registrada.service.ts`, `api/macro-plan.ts`): a API NestJS roda
 * CommonJS via `@swc-node/register` e **não importa motor-v3 (ESM) em runtime**
 * — a duplicação é deliberada e a paridade é travada por teste
 * (`api/__tests__/setup-reverify-paridade.spec.ts` compara constantes,
 * predicados, parser e gates sobre os MESMOS fixtures). A 1ª tentativa desta
 * subtarefa importou `../motor-v3/src/setup/*.js` diretamente e o carregamento
 * do módulo da API falhou com MODULE_NOT_FOUND (evidência no memory/2026-12-30).
 *
 * Qualquer mudança em motor-v3/src/setup DEVE ser replicada aqui — o teste de
 * paridade falha se as implementações divergirem.
 */
import { access as fsAccess, stat as fsStat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// ---------------------------------------------------------------------------
// Tipos (espelho de ProjectSetupGate.ts)
// ---------------------------------------------------------------------------

export type SetupChecklist = {
  structure: boolean
  configSchemaMigrations: boolean
  registries: boolean
  repoPath: boolean
  agentLink?: boolean
  repoInspected?: boolean
  analystContext?: boolean
  commitPush?: boolean
}

export type SmokeTestEvidence = {
  url: string
  method: string
  status: number
  response_body?: string
  timestamp: string
}

export type SetupEvidence = {
  checklist: SetupChecklist
  smoke_test?: SmokeTestEvidence
  [key: string]: unknown
}

export type SetupGateResult =
  | { ok: true; evidence: SetupEvidence }
  | { ok: false; reasons: string[] }

export type ProjectLayout = 'monorepo' | 'standalone'

/** fs injetável (mesmo contrato de ProjectSetupGate.FsLike). */
export type FsLike = {
  access(path: string): Promise<unknown>
  stat(path: string): Promise<{ isDirectory(): boolean }>
}

const defaultFs: FsLike = {
  access: (path) => fsAccess(path),
  stat: (path) => fsStat(path),
}

// ---------------------------------------------------------------------------
// Constantes (paridade travada por teste)
// ---------------------------------------------------------------------------

export const SETUP_SMOKE_WAIVED_DEPLOY_KIND = 'manual'
export const SETUP_STANDALONE_EVIDENCE_ORIGIN = 'setup_standalone_sem_ambiente'
export const REQUIRED_SETUP_ARTIFACTS: readonly string[] = ['docs/CONTEXTO-ANALISTA.md']
/** Prefixo canônico da tarefa de setup (espelho de SETUP_TASK_PREFIX). */
export const SETUP_TASK_PREFIX = 'setup-'

// ---------------------------------------------------------------------------
// Predicados e gates (espelho byte-a-byte das decisões)
// ---------------------------------------------------------------------------

export function setupSmokeTestWaived(layout: ProjectLayout, deployKind?: string | null): boolean {
  return layout === 'standalone' && String(deployKind ?? '').trim() === SETUP_SMOKE_WAIVED_DEPLOY_KIND
}

export function hasValidStandaloneChecklist(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const checklist = (value as { checklist?: unknown }).checklist
  if (!checklist || typeof checklist !== 'object' || Array.isArray(checklist)) return false
  const c = checklist as Partial<SetupChecklist>
  return c.repoInspected === true && c.analystContext === true && c.commitPush === true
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

export function validateProjectSetupEvidence(
  input: unknown,
  layout: ProjectLayout = 'monorepo',
  deployKind?: string | null,
): SetupGateResult {
  if (!input || typeof input !== 'object') return { ok: false, reasons: ['evidência de setup ausente'] }
  const evidence = input as Partial<SetupEvidence>
  const checklist = evidence.checklist
  const reasons: string[] = []
  const smokeWaived = setupSmokeTestWaived(layout, deployKind)
  if (!checklist || typeof checklist !== 'object') {
    reasons.push('checklist ausente')
  } else {
    const requiredItems = layout === 'standalone'
      ? ['repoInspected', 'analystContext', 'commitPush'] as const
      : ['structure', 'configSchemaMigrations', 'registries', 'repoPath'] as const
    for (const item of requiredItems) {
      if (checklist[item] !== true) reasons.push(`checklist incompleto: ${item}`)
    }
    if ('agentLink' in checklist && checklist.agentLink !== true) reasons.push('checklist incompleto: agentLink')
  }
  const smoke = evidence.smoke_test
  if (!smoke || typeof smoke !== 'object') {
    if (!smokeWaived) reasons.push('evidência smoke_test ausente')
  } else {
    if (typeof smoke.url !== 'string' || !smoke.url) reasons.push('smoke_test.url inválida')
    if (typeof smoke.method !== 'string' || !smoke.method) reasons.push('smoke_test.method inválido')
    if (!Number.isInteger(smoke.status) || smoke.status < 200 || smoke.status >= 300) reasons.push('smoke_test.status não é 2xx')
    if (typeof smoke.timestamp !== 'string' || !smoke.timestamp || Number.isNaN(Date.parse(smoke.timestamp))) reasons.push('smoke_test.timestamp inválido')
  }
  if (reasons.length) return { ok: false, reasons }
  const approved = evidence as SetupEvidence
  if (smokeWaived && (!smoke || typeof smoke !== 'object') && approved.origem === undefined) {
    return { ok: true, evidence: { ...approved, origem: SETUP_STANDALONE_EVIDENCE_ORIGIN } }
  }
  return { ok: true, evidence: approved }
}

export type SetupArtifactResult =
  | { ok: true }
  | { ok: false; reasons: string[] }

export async function validateProjectSetupArtifacts(projectDir: string, fs: FsLike = defaultFs): Promise<SetupArtifactResult> {
  const dir = String(projectDir ?? '').trim()
  if (!dir) return { ok: false, reasons: ['diretório do projeto ausente para validação de artefatos de setup'] }
  const reasons: string[] = []
  try {
    if (!(await fs.stat(resolve(dir))).isDirectory()) {
      reasons.push(`diretório do projeto não é um diretório: ${dir}`)
    }
  } catch {
    reasons.push(`diretório do projeto inexistente ou inacessível: ${dir}`)
  }
  for (const artifact of REQUIRED_SETUP_ARTIFACTS) {
    const artifactPath = resolve(dir, ...artifact.split('/'))
    try {
      await fs.access(artifactPath)
    } catch {
      reasons.push(`artefato obrigatório ausente: ${artifact}`)
    }
  }
  return reasons.length ? { ok: false, reasons } : { ok: true }
}

/** Espelho de `mapHostRepoPathToContainer` (motor-v3/src/execution/GitWorktreePreparer.ts). */
export function mapHostRepoPathToContainer(repoPath: string): string | null {
  const original = resolve(repoPath)
  const hostPrefix = '/home/alexandre/codigofonte/'
  const containerPrefix = '/data/workspace/projects/codigofonte/'
  if (!original.startsWith(hostPrefix)) return null
  return resolve(containerPrefix, original.slice(hostPrefix.length))
}

/** Espelho de `resolveSetupProjectDir` (ProjectSetupGate.ts) — mesma mensagem canônica. */
export async function resolveSetupProjectDir(
  repoPath: string | null,
  projectSlug: string,
  layout: ProjectLayout = 'monorepo',
): Promise<string> {
  const trimmed = String(repoPath ?? '').trim()
  if (!trimmed) {
    throw new Error(`repo_path do projeto ausente para slug '${projectSlug}' — impossível validar artefatos de setup`)
  }
  const original = resolve(trimmed)
  const candidates = [...new Set([original, mapHostRepoPathToContainer(original)].filter((path): path is string => Boolean(path)))]
  for (const repoRoot of candidates) {
    try {
      if ((await fsStat(repoRoot)).isDirectory()) {
        return layout === 'standalone' ? repoRoot : join(repoRoot, 'projects', projectSlug)
      }
    } catch { /* tenta o próximo candidato (host ↔ container) */ }
  }
  throw new Error(
    `repositório inacessível no container do Motor: ${original} — bind ausente no compose ` +
      `(monte o repo_path como volume no container do Motor; ver /data/workspace/INFRA.md)`,
  )
}

/** Espelho de `deriveSetupChecklist` (fatos de disco — checklist monorepo). */
export async function deriveSetupChecklist(projectDir: string, fs: FsLike = defaultFs): Promise<SetupChecklist> {
  const exists = async (path: string): Promise<boolean> => {
    try {
      await fs.access(resolve(path))
      return true
    } catch {
      return false
    }
  }
  const isDir = async (path: string): Promise<boolean> => {
    try {
      return (await fs.stat(resolve(path))).isDirectory()
    } catch {
      return false
    }
  }
  const dir = String(projectDir ?? '').trim()
  const dirOk = dir !== '' && (await isDir(dir))
  const packageOk = dirOk && (await exists(join(dir, 'package.json')))
  const hasConfig = dirOk && ((await exists(join(dir, 'config.ts'))) || (await exists(join(dir, 'config.json'))))
  const hasSchema = dirOk && (await exists(join(dir, 'schema.ts')))
  const hasMigrations = dirOk && (await isDir(join(dir, 'migrations')))
  return {
    structure: packageOk,
    configSchemaMigrations: hasConfig && hasSchema && hasMigrations,
    registries: hasSchema && hasConfig,
    repoPath: dirOk,
  }
}

/** Espelho de `validateSetupCompletion` (validador combinado). */
export async function validateSetupCompletion(input: {
  evidence: unknown
  projectDir: string
  layout?: ProjectLayout
  deployKind?: string | null
  fs?: FsLike
}): Promise<SetupGateResult> {
  const evidenceGate = validateProjectSetupEvidence(input.evidence, input.layout ?? 'monorepo', input.deployKind ?? null)
  const artifactGate = await validateProjectSetupArtifacts(input.projectDir, input.fs)
  if (!evidenceGate.ok && !artifactGate.ok) {
    return { ok: false, reasons: [...evidenceGate.reasons, ...artifactGate.reasons] }
  }
  if (!evidenceGate.ok) return { ok: false, reasons: evidenceGate.reasons }
  if (!artifactGate.ok) return { ok: false, reasons: artifactGate.reasons }
  return { ok: true, evidence: evidenceGate.evidence }
}

// ---------------------------------------------------------------------------
// Extração de candidatos (espelho de SetupCompletionConsumer.ts)
// ---------------------------------------------------------------------------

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

export function isValidSetupEvidenceCandidate(
  parsed: unknown,
  opts: { smokeTestWaived: boolean },
): boolean {
  if (hasValidSmokeTest((parsed as { smoke_test?: unknown }).smoke_test)) return true
  return opts.smokeTestWaived && hasValidStandaloneChecklist(parsed)
}

export function reasonsInvolveSmokeTest(reasons: string[]): boolean {
  return reasons.some(reason => reason.includes('smoke_test'))
}

const SMOKE_TEST_EVIDENCE_SCHEMA_TEXT =
  '{"smoke_test":{"url":"http://localhost:3003/api/<rota>",' +
  '"method":"GET","status":200,"response_body":"<corpo da resposta>","timestamp":"<ISO-8601 ex.: 2026-11-20T21:00:00.000Z>"}}'

export function buildSmokeTestEvidenceGuidance(): string {
  return [
    `Schema JSON EXATO aceito como evidência (bloco literal no resultado FINAL da última subtarefa): ${SMOKE_TEST_EVIDENCE_SCHEMA_TEXT}`,
    'Regras: status HTTP 2xx (200-299) e timestamp ISO-8601 parseável; url e method não vazios.',
    'Atenção: resultado em PROSA (mesmo contendo comandos curl ou prints) REPROVA o setup — sem o bloco JSON acima a evidência não é aceita.',
    'Auto-checagem antes do ::DONE::: jq -e \'.smoke_test.status\' <<< "$RESULTADO" (ou node -e \'JSON.parse(process.argv[1]).smoke_test.status\' "$RESULTADO").',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Orquestração da re-verificação (fiel a reconcileSetupCompletion, sem pool)
// ---------------------------------------------------------------------------

export interface ReverifyAvaliacaoInput {
  /** `subtarefas.resultado` das subtarefas 'verified' da tarefa setup-<slug> (ordem id). */
  resultados: Array<string | null | undefined>
  /** `projetos_captados.setup_evidence` — candidata de segunda ordem (estados legados). */
  evidenciaPersistida?: unknown
  repoPath: string | null
  slug: string
  layout: ProjectLayout
  deployKind?: string | null
  fs?: FsLike
}

export type ReverifyAvaliacao =
  | { ok: true; evidence: Record<string, unknown> }
  | { ok: false; reasons: string[]; setupError: string }

/**
 * Reexecuta a decisão canônica de conclusão do setup para um projeto
 * (mesma sequência de `reconcileSetupCompletion`: candidato JSON → derivada de
 * checklist monorepo → gate combinado com artefatos em disco → reasons
 * canônicas), sem tocar no banco — quem persiste é a camada de serviço.
 *
 * Diferenças deliberadas e documentadas (são o propósito da rota):
 * - `origem_rota: 'setup_reverify'` + `reverified_by`/`reverified_at` na
 *   evidência aprovada (procedência auditável da re-verificação oficial);
 * - a evidência persistida (`setup_evidence`) entra como candidata de segunda
 *   ordem quando não há resultado verified na tarefa (recuperação de estados
 *   heredados — exatamente o caso painel/19 de 30/12/2026);
 * - o `setup_error` reprovado cita a rota (não 'development_flow'), para o
 *   humano distinguir reconciliação automática de re-verificação humana.
 */
export async function avaliarReverifySetup(input: ReverifyAvaliacaoInput): Promise<ReverifyAvaliacao> {
  const layout = input.layout
  const deployKind = input.deployKind ?? null
  const smokeTestWaived = setupSmokeTestWaived(layout, deployKind)

  // (1) Candidato: primeiro JSON válido nas subtarefas verified (mesma regra).
  let candidate: unknown = null
  for (const resultado of input.resultados) {
    for (const parsed of parseJsonObjectCandidates(resultado)) {
      if (isValidSetupEvidenceCandidate(parsed, { smokeTestWaived })) {
        candidate = parsed
        break
      }
    }
    if (candidate !== null) break
  }

  // (2) Persistida só é considerada se tiver forma de candidata (passa pelo
  // MESMO predicado — nunca promova lixo legado por conveniência).
  let evidence: unknown = candidate
  let usandoPersistida = false
  if (candidate === null && input.evidenciaPersistida != null && typeof input.evidenciaPersistida === 'object' && !Array.isArray(input.evidenciaPersistida)
    && isValidSetupEvidenceCandidate(input.evidenciaPersistida, { smokeTestWaived })) {
    evidence = input.evidenciaPersistida
    usandoPersistida = true
  }

  // (3) Gate combinado com derivada monorepo (idêntico ao canônico).
  let gate: SetupGateResult
  try {
    const projectDir = await resolveSetupProjectDir(input.repoPath, input.slug, layout)
    if (
      layout === 'monorepo' &&
      evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence) &&
      hasValidSmokeTest((evidence as { smoke_test?: unknown }).smoke_test)
    ) {
      const recorded = (evidence as { checklist?: unknown }).checklist
      const checklistPresente = typeof recorded === 'object' && recorded !== null && !Array.isArray(recorded)
      const derived = await deriveSetupChecklist(projectDir, input.fs)
      const discoCompleto = derived.structure && derived.configSchemaMigrations && derived.registries && derived.repoPath
      if (!checklistPresente) {
        evidence = { ...evidence, checklist: derived, checklist_source: 'derived_disk_verification' }
      } else if (discoCompleto) {
        evidence = { ...evidence, checklist: derived, checklist_source: 'derived_disk_contradiction' }
      }
    }
    gate = await validateSetupCompletion({
      evidence,
      projectDir,
      layout,
      deployKind,
      fs: input.fs,
    })
  } catch (error) {
    gate = { ok: false, reasons: [error instanceof Error ? error.message : String(error)] }
  }

  if (gate.ok) {
    return {
      ok: true,
      evidence: {
        ...gate.evidence,
        artifacts: [...REQUIRED_SETUP_ARTIFACTS],
        origem_rota: 'setup_reverify',
        ...(usandoPersistida ? { evidence_source: 'setup_evidence_persistida' } : {}),
        reverified_at: new Date().toISOString(),
      },
    }
  }

  const reasons = [...gate.reasons]
  if (evidence === null) {
    reasons.unshift(smokeTestWaived
      ? 'nenhum resultado de subtarefa verified com evidência JSON válida (smoke_test ou checklist standalone) (subtarefas.resultado)'
      : 'nenhum resultado de subtarefa verified com evidência smoke_test JSON válida (subtarefas.resultado)')
  }
  const setupErrorBase = `Setup reprovado na re-verificação oficial (POST /gerenteagentes/projetos/:id/setup/reverify): ${reasons.join('; ')}`
  const setupError = reasonsInvolveSmokeTest(reasons)
    ? `${setupErrorBase}\n${buildSmokeTestEvidenceGuidance()}`
    : setupErrorBase
  return { ok: false, reasons, setupError }
}
