/**
 * Guard anti-violação de worktree (incidente 2026-12-03 — task 1184,
 * subtarefa 1740, `auditoria-npm-pasta-base-0611`).
 *
 * Perícia (`projects/gerenteagentes/docs/PERICIA-NPM-PASTA-BASE-0611-2026-12-03.md`):
 * o agente DEV criou um symlink `node_modules → <base>/node_modules` dentro do
 * worktree isolado; o `npm ci` LEGÍTIMO do gate de verificação seguiu o symlink
 * e apagou o conteúdo do `node_modules` da pasta base do repositório (mesmo
 * diretório físico dos dois namespaces: `/home/alexandre/codigofonte/...` no
 * host e `/data/workspace/projects/codigofonte/...` no container da API).
 *
 * Este módulo centraliza duas guardas, baratas (apenas syscalls de stat, sem
 * spawn de git/npm), aplicadas ANTES de qualquer invocação de npm pelo motor:
 *
 * 1. `base_repository_cwd` — o diretório-alvo NÃO pode ser a pasta base do
 *    repositório (igualdade de realpath com as bases configuradas, ou um
 *    diretório dentro do checkout principal de uma base configurada —
 *    detectado pelo `.git` diretório; worktrees legítimos têm `.git` arquivo).
 * 2. `node_modules_symlink_escape` — o `node_modules` do diretório-alvo NÃO
 *    pode ser um symlink que resolve para fora do próprio diretório (o vetor
 *    exato do incidente: `npm ci` segue o link e destrói o destino).
 *
 * Violações lançam `WorktreeViolationError` (erro tipado, mensagem acionável,
 * prefixo `WORKTREE_VIOLATION` para detecção em diagnósticos) — nunca silencioso.
 */
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** Motivo tipado da violação (persistível em diagnósticos do gate). */
export type WorktreeViolationReason = 'base_repository_cwd' | 'node_modules_symlink_escape'

/** Marcador estável para logs/diagnósticos (grep-friendly). */
export const WORKTREE_VIOLATION_MARKER = 'WORKTREE_VIOLATION'

/**
 * Erro lançado quando uma operação destrutiva (npm ci/install/run) é dirigida
 * à pasta base do repositório ou a um diretório cujo `node_modules` escapa do
 * isolamento do worktree via symlink.
 */
export class WorktreeViolationError extends Error {
  readonly reasonCode: WorktreeViolationReason
  readonly path: string
  readonly targetPath?: string

  constructor(reasonCode: WorktreeViolationReason, path: string, message: string, targetPath?: string) {
    super(`${WORKTREE_VIOLATION_MARKER} (${reasonCode}): ${message}`)
    this.name = 'WorktreeViolationError'
    this.reasonCode = reasonCode
    this.path = path
    if (targetPath !== undefined) this.targetPath = targetPath
  }
}

/** Detecta uma `WorktreeViolationError` em erro desconhecido (evita `instanceof` entre fronteiras de módulo). */
export function isWorktreeViolation(error: unknown): error is WorktreeViolationError {
  return error instanceof WorktreeViolationError
    || (error instanceof Error && error.name === 'WorktreeViolationError')
}

/**
 * Namespaces da base da Biblioteca Global (mesma fonte de caminhos usada por
 * `GitWorktreePreparer.mapHostRepoPathToContainer`): o host e o container da
 * API enxergam o MESMO diretório físico por caminhos diferentes; a guarda
 * valida ambos para o processo onde roda.
 */
const DEFAULT_BASE_REPOSITORY_PATHS: readonly string[] = [
  '/data/workspace/projects/codigofonte/biblioteca-global',
  '/home/alexandre/codigofonte/biblioteca-global',
]

/** Bases registradas em runtime (repoPath/repoPathHost do contexto de execução, vindo do banco). */
const registeredBasePaths = new Set<string>()

/**
 * Registra um caminho de pasta base conhecido do contexto de execução
 * (ex.: `execution.repoPath` / `execution.repoPathHost`). Idempotente;
 * caminhos vazios/nulos são ignorados.
 */
export function registerBaseRepositoryPath(candidate?: string | null): void {
  const value = String(candidate ?? '').trim()
  if (value) registeredBasePaths.add(resolve(value))
}

/** Remove todos os bases registrados em runtime (higiene de testes). */
export function resetRegisteredBaseRepositoryPaths(): void {
  registeredBasePaths.clear()
}

/** Base efetiva: defaults dos dois namespaces + `MOTOR_BASE_REPO_PATHS` (separador `,` ou `:`) + registrados + extras por chamada. */
export function configuredBaseRepositoryPaths(extra?: (string | null | undefined)[]): string[] {
  const fromEnv = String(process.env.MOTOR_BASE_REPO_PATHS ?? '')
    .split(/[,:]/)
    .map(value => value.trim())
    .filter(Boolean)
  const all = [
    ...DEFAULT_BASE_REPOSITORY_PATHS,
    ...fromEnv,
    ...registeredBasePaths,
    ...(extra ?? []).map(value => String(value ?? '').trim()).filter(Boolean),
  ]
  return [...new Set(all.map(value => resolve(value)))]
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** `child` é o próprio `parent` ou está estritamente dentro dele. */
function isSameOrInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel))
}

export interface WorktreeGuardOptions {
  /** Rótulo do comando protegido (aparece na mensagem; ex.: `npm ci`). */
  command?: string
  /**
   * Caminhos de base adicionais para esta chamada (ex.: `repoPath` do contexto
   * de execução — mesma fonte do `GitWorktreePreparer`), sem depender de registro global.
   */
  extraBasePaths?: (string | null | undefined)[]
  /**
   * Modo urgente (2026-12-12): o workspace autorizado É o diretório-base da
   * tarefa (sem worktree), sob a lock única `urgente-<taskId>`. Neste regime os
   * controles 1 e 2 (`base_repository_cwd`) não protegem nada — são o próprio
   * workspace — e travariam a execução em loop (incidente da subtarefa 2143:
   * 3 modelos queimados no gate de build). O controle 3 (symlink escapando do
   * workspace) permanece ativo: continuar protegido contra node_modules
   * simbólico fora do diretório de trabalho.
   */
  allowBaseWorkspace?: boolean
}

/**
 * Valida que `directory` é um alvo seguro para comandos destrutivos de
 * instalação/build (npm ci, npm install, npm run build/test) ANTES do spawn.
 *
 * Lança `WorktreeViolationError` quando:
 * - o realpath de `directory` coincide com o realpath de uma base configurada, ou
 *   `directory` está dentro do checkout PRINCIPAL de uma base configurada
 *   (`.git` diretório); worktrees legítimos têm `.git` arquivo e são aceitos;
 * - `<directory>/node_modules` é symlink que resolve para fora de `directory`
 *   (vetor do incidente de 2026-12-03).
 *
 * Custo: apenas lstat/realpath (sem subprocessos). Diretórios que não existem
 * são recusados com `base_repository_cwd`? Não: são ignorados (nada a proteger —
 * o próprio chamador falharia no spawn); a igualdade com a base ainda vale
 * quando a base existe.
 */
export async function assertSafeNpmDirectory(directory: string, options: WorktreeGuardOptions = {}): Promise<void> {
  const command = options.command ?? 'npm'
  const resolved = resolve(directory)
  const realDir = await realpathOrSelf(resolved)

  // Realpaths das bases que existem neste namespace (host OU container).
  const realBases: string[] = []
  for (const base of configuredBaseRepositoryPaths(options.extraBasePaths)) {
    if (base === resolved || base.startsWith(realDir) || realDir.startsWith(base) || await exists(base)) {
      const realBase = await realpathOrSelf(base)
      if (!realBases.includes(realBase)) realBases.push(realBase)
    }
  }

  // 1) Igualdade direta com a pasta base (qualquer namespace).
  // No regime urgente (allowBaseWorkspace) o workspace É a base:_checks 1 e 2
  // são structuralmente insatisfazíveis e o caller declara a exceção — ela só
  // deve ser passada quando worktreePath === repoPath e a lock `urgente-*` está
  // adquirida.
  if (!options.allowBaseWorkspace) {
  for (const realBase of realBases) {
    if (realDir === realBase) {
      throw new WorktreeViolationError(
        'base_repository_cwd',
        resolved,
        `\`${command}\` foi dirigido à PASTA BASE do repositório (${realBase}). ` +
        'Instalações/builds só podem rodar no worktree isolado autorizado; o npm ci na base apaga o ' +
        'node_modules compartilhado (incidente 2026-12-03, subtarefa 1740). ' +
        `Worktree esperado: um diretório fora de ${realBase} (ex.: ${realBase}/.motor-v3-worktrees/<tarefa>/<subtarefa>/<tentativa>).`,
        realBase,
      )
    }
  }

  // 2) Subdirectório do checkout PRINCIPAL de uma base (.git é diretório).
  //    Worktree vinculado legítimo tem .git como ARQUIVO "gitdir: ..." e é aceito.
  let current = realDir
  for (;;) {
    let gitEntry: Awaited<ReturnType<typeof lstat>> | null = null
    try {
      gitEntry = await lstat(join(current, '.git'))
    } catch {
      gitEntry = null
    }
    if (gitEntry) {
      if (gitEntry.isDirectory() && realBases.includes(current)) {
        throw new WorktreeViolationError(
          'base_repository_cwd',
          resolved,
          `\`${command}\` rodaria dentro da PASTA BASE do repositório (${current}), em "${resolved}". ` +
          'Somente o worktree isolado da execução pode receber instalações; nunca execute npm no checkout principal. ' +
          `Worktree esperado: fora de ${current} (ex.: ${current}/.motor-v3-worktrees/<tarefa>/<subtarefa>/<tentativa>).`,
          current,
        )
      }
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
    }
  }

  // 3) node_modules simbólico escapando do isolamento (vetor exato do incidente).
  const nodeModulesPath = join(realDir, 'node_modules')
  let nodeModulesEntry: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    nodeModulesEntry = await lstat(nodeModulesPath)
  } catch {
    nodeModulesEntry = null
  }
  if (nodeModulesEntry?.isSymbolicLink()) {
    const realTarget = await realpathOrSelf(nodeModulesPath)
    if (!isSameOrInside(realTarget, realDir)) {
      const baseHit = realBases.find(base => isSameOrInside(realTarget, base))
      throw new WorktreeViolationError(
        'node_modules_symlink_escape',
        resolved,
        `O "node_modules" de "${resolved}" é um symlink para "${realTarget}", FORA do worktree autorizado. ` +
        `\`${command}\` seguiria o link e apagaria o conteúdo do destino (npm ci remove o alvo do node_modules). ` +
        (baseHit ? `O destino está dentro da PASTA BASE (${baseHit}) — exatamente o vetor do incidente de 2026-12-03. ` : '') +
        'Ação: remova o symlink/cópia do node_modules e deixe o Motor instalar as dependências no próprio worktree; nunca aponte node_modules para outro diretório.',
        realTarget,
      )
    }
  }
}

/**
 * Variante do briefing de restrição para o MODO URGENTE (workspace === base,
 * lock única `urgente-<taskId>`). Mantém o cabeçalho estável
 * `RESTRICAO ABSOLUTA DE CAMINHO` (o template dev.primeira_rodada_tarefa o
 * procura), mas troca a proibição de escrever na base pelas regras do regime
 * urgente: editar só dentro dela, nunca destruir o ambiente compartilhado,
 * nunca publicar (push pertence ao Motor).
 */
export function buildUrgentPathRestrictionBriefing(workspacePath: string, basePaths: (string | null | undefined)[]): string {
  const bases = [...new Set(basePaths.map(value => String(value ?? '').trim()).filter(Boolean))]
  const baseList = bases.length > 0 ? bases.join(' e ') : workspacePath
  return [
    'RESTRICAO ABSOLUTA DE CAMINHO (modo urgente — workspace e base sao o mesmo diretorio):',
    `- Este trabalho ocorre diretamente no diretorio-base \`${workspacePath}\` (equivalentes: ${baseList}). Todo o trabalho (leitura, edicao, git, npm, install, build, testes) acontece SOMENTE aqui; nada de criar worktree ou branch nova.`,
    '- Proibido DENTRO da base: `rm -rf node_modules`, `npm cache clean`, apagar artefatos de build compartilhados, reverter/limpar mudancas de terceiros (git checkout/restore/reset), `git push` (quem publica e o Motor no final).',
    '- Proibido FORA da base: editar qualquer outro projeto, pasta ou arquivo fora de ' + baseList + '.',
    '- Instalacoes de dependencia (npm ci/install) sao permitidas neste regime, mas prefira os node_modules ja presentes; nunca aponte node_modules para fora do diretorio de trabalho.',
    '- Mudancas pre-existentas no dirty tree fazem parte da entrega: preserve-as e trabalhe por cima.',
  ].join('\n')
}

/**
 * Bloco de restrição absoluta de caminho para o briefing/prompt do programador
 * (padrão da restrição do commit bb13c2a do motor-v2, estendido ao vetor do
 * incidente 2026-12-03: npm/build na base e symlink de node_modules).
 */
export function buildPathRestrictionBriefing(workspacePath: string, basePaths: (string | null | undefined)[]): string {
  const bases = [...new Set(basePaths.map(value => String(value ?? '').trim()).filter(Boolean))]
  const baseList = bases.length > 0 ? bases.join(' e ') : 'a pasta base do repositório'
  return [
    'RESTRICAO ABSOLUTA DE CAMINHO (incidente 2026-12-03):',
    `- Todo trabalho (leitura, edicao, git, npm, install, build, testes) deve acontecer SOMENTE dentro do Workspace autorizado: ${workspacePath}.`,
    `- A pasta base (${baseList}) e todos os caminhos equivalentes a ela (nomes de host e de container do mesmo diretorio fisico) sao SOMENTE-LEITURA: proibido editar, escrever, commitear, rodar npm install/npm ci/npm run ou qualquer instalador nelas.`,
    '- NUNCA crie symlink ou copia de node_modules de outro diretorio (ex.: `ln -s <base>/node_modules node_modules` no worktree). O gate do Motor recusa worktree com node_modules fora do proprio caminho e o npm ci do gate destruiria o destino do link.',
    '- Se faltar node_modules no worktree, o Motor instala o ambiente antes dos gates; nunca improvide apontando para a base. Se mesmo assim um comando falhar por ambiente ausente, responda blocked_environment com o erro exato.',
  ].join('\n')
}
