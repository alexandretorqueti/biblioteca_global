/**
 * Plano da migração NicaPetShop — roteador do plano macro
 * (tarefa roteador-macro-executor-projeto-20261215, subtarefa 4; incidente
 * NicaPetShop 2026-12-16 02:04-02:38 UTC, geracoes_projeto #12).
 *
 * O materializador do plano macro alocou as 10 macros + a tarefa de setup do
 * projeto captado nicapetshop (projetos_captados id=18) no projeto
 * biblioteca-global (id=1). Este módulo é a FONTE ÚNICA de verdade do plano de
 * migração: o script auditado `scripts/migrar-nicapetshop-projeto18.cjs`
 * consome estas funções para montar o plano e executar a migração de forma
 * idempotente (a segunda aplicação não altera nada), e os testes do harness de
 * ambiente exercitam o mesmo plano contra MySQL real.
 *
 * Regras do plano:
 * - macros `macro-nicapetshop-1..10`: projeto_id 1 → 18 E origem_projeto_id=18;
 * - setup `setup-nicapetshop`: projeto_id PERMANECE 1 (o monorepo continua
 *   sendo o executor do setup) e recebe apenas origem_projeto_id=18;
 * - guardas abortam ANTES de qualquer escrita quando as tarefas-alvo têm
 *   execução ativa (`motor_active_executions` ou `subtarefas` em `running`);
 * - `tarefa_chats`/`projeto_chats` das tarefas movidas são APENAS REPORTADOS
 *   (não são reapontados — decisão registrada no relatório antes/depois);
 * - toda linha alterada ganha um evento em `tarefa_eventos` (trilha imutável,
 *   schema.ts) com justificativa e o id da geração (#12);
 * - o script roda uma única transação: qualquer falha reverte tudo.
 */

export interface NicaPetShopMigrationOptions {
  /** Projeto executor/biblioteca-global (id esperado do projeto 1). */
  projetoExecutorId: number
  /** Slug do projeto executor/biblioteca-global (validação por slug). */
  projetoExecutorSlug: string
  /** Projeto de origem/nicapetshop (id esperado do projeto 18). */
  projetoOrigemId: number
  /** Slug do projeto de origem (nicapetshop). */
  projetoOrigemSlug: string
  /** Id da geração do plano que materializou as tarefas (geracoes_projeto). */
  geracaoId: number
  /** Slug do projeto captado (nicapetshop) — usado nos external_id. */
  projetoOrigemSlugParaExternalId: string
}

export const NICAPETSHOP_MIGRATION_DEFAULTS: Readonly<NicaPetShopMigrationOptions> = Object.freeze({
  projetoExecutorId: 1,
  projetoExecutorSlug: 'biblioteca-global',
  projetoOrigemId: 18,
  projetoOrigemSlug: 'nicapetshop',
  geracaoId: 12,
  projetoOrigemSlugParaExternalId: 'nicapetshop',
})

/** external_id das macros materializadas pela geração #12 (1-based, canônico). */
export function externalIdsMacros(slug: string, quantidade: number = 10): string[] {
  return Array.from({ length: quantidade }, (_, i) => `macro-${slug}-${i + 1}`)
}

/** external_id da tarefa de setup (fonte canônica: dispararMissaoSetup). */
export function externalIdSetup(slug: string): string {
  return `setup-${slug}`
}

export interface PlanoItem {
  externalId: string
  /** Projeto em que a tarefa vive ANTES da migração (esperado). */
  projetoAtualEsperado: number
  /** Projeto em que a tarefa vive DEPOIS (18 para as macros; 1 para o setup). */
  projetoDepois: number
  /** origem_projeto_id gravado (18 nas 11 tarefas). */
  origemDepois: number
  /** true quando a migração move projeto_id; false quando só grava origem. */
  moveProjeto: boolean
}

export interface PlanoNicaPetShop {
  /** 10 macros: movem projeto_id e recebem origem_projeto_id=18. */
  macros: PlanoItem[]
  /** 1 setup: permanece no executor (projeto 1) e recebe só origem_projeto_id=18. */
  setup: PlanoItem
  /** Todos os external_id tocados (11), na ordem canônica. */
  todosExternalIds: string[]
  /** Justificativa registrada no payload de cada evento `tarefa_eventos`. */
  justificativa: string
}

/** Monta o plano de migração a partir das opções (função pura). */
export function buildNicaPetShopPlano(opts: NicaPetShopMigrationOptions): PlanoNicaPetShop {
  const slug = opts.projetoOrigemSlugParaExternalId
  const macros: PlanoItem[] = externalIdsMacros(slug).map((externalId) => ({
    externalId,
    projetoAtualEsperado: opts.projetoExecutorId,
    projetoDepois: opts.projetoOrigemId,
    origemDepois: opts.projetoOrigemId,
    moveProjeto: true,
  }))
  const setup: PlanoItem = {
    externalId: externalIdSetup(slug),
    projetoAtualEsperado: opts.projetoExecutorId,
    projetoDepois: opts.projetoExecutorId,
    origemDepois: opts.projetoOrigemId,
    moveProjeto: false,
  }
  return {
    macros,
    setup,
    todosExternalIds: [...macros.map((m) => m.externalId), setup.externalId],
    justificativa:
      `Migração NicaPetShop (roteador do plano macro, tarefa roteador-macro-executor-projeto-20261215): ` +
      `plano materializado pela geração ${opts.geracaoId} com executor '${opts.projetoExecutorSlug}' para ` +
      `todas as tarefas; projeto de origem '${opts.projetoOrigemSlug}' (id ${opts.projetoOrigemId}) ficou sem ` +
      `tarefas visíveis. ${setup.moveProjeto ? '' : ''}` +
      `Origem preservada em tarefas.origem_projeto_id; as 10 macros voltam ao projeto de origem ` +
      `(projeto_id ${opts.projetoExecutorId} → ${opts.projetoOrigemId}); a tarefa de setup permanece no ` +
      `executor (regra monorepo) e registra apenas a origem.`,
  }
}

// ---------------------------------------------------------------------------
// SQL puro (montado com placeholders; o runner executa via mysql2 com valores)
// ---------------------------------------------------------------------------

export interface GuardasAtivas {
  motorAtivas: number
  subtarefasRunning: number
}

/**
 * Conta execuções ativas (`motor_active_executions`) e subtarefas `running`
 * das 11 tarefas-alvo. Quando o total > 0, a migração ABORTA com erro claro
 * (nenhuma escrita foi feita — o runner chama isto antes de qualquer UPDATE).
 */
export function contarAtivasGuardasSql(): string {
  return (
    'SELECT ' +
    '(SELECT COUNT(*) FROM `motor_active_executions` mae JOIN `tarefas` t ON t.`id` = mae.`tarefa_id` ' +
    '  WHERE t.`external_id` IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)) AS motor_ativas, ' +
    '(SELECT COUNT(*) FROM `subtarefas` s JOIN `tarefas` t ON t.`id` = s.`tarefa_id` ' +
    '  WHERE t.`external_id` IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AND s.`status` = \'running\') AS subtarefas_running'
  )
}

/** INSERT de evento auditável em `tarefa_eventos` (trilha imutável). */
export function insertEventoSql(): { texto: string } {
  return {
    texto:
      'INSERT INTO `tarefa_eventos` (`tarefa_id`, `tarefa_external_id`, `evento`, `ator`, `origem`, `payload`) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
  }
}

// ---------------------------------------------------------------------------
// Runner (executa o plano sobre um Pool mysql2 — transação única)
// ---------------------------------------------------------------------------

export interface RelatorioItem {
  externalId: string
  projetoAntes: number | null
  projetoDepois: number
  origemAntes: number | null
  origemDepois: number
  alterada: boolean
}

export interface RelatorioNicaPetShop {
  dryRun: boolean
  candidatas: string[]
  gravacaoOrigem: string[]
  /** Linhas que teriam sido alteradas (dry-run) ou foram (apply). */
  alteradas: RelatorioItem[]
  /** Contagens por projeto antes/depois (tarefas-alvo). */
  contagensAntes: Record<string, number>
  contagensDepois: Record<string, number>
  /** Chats das tarefas movidas — APENAS reportados, nunca reapontados. */
  chats: { tarefaExternalId: string; tarefaChats: number; projetoChats: number }[]
  abortado: boolean
  motivoAborto: string | null
  /** Total de linhas alteradas no apply (0 quando dry-run ou nada a fazer). */
  totalAlterado: number
}

export interface RunnerDeps {
  pool: {
    query: (sql: string, values?: unknown[]) => Promise<unknown>
    getConnection: () => Promise<{
      query: (sql: string, values?: unknown[]) => Promise<unknown>
      beginTransaction: () => Promise<void>
      commit: () => Promise<void>
      rollback: () => Promise<void>
      release: () => void
    }>
  }
}

/**
 * Executa (ou simula, dryRun=true) a migração.
 *
 * - dry-run: nenhuma escrita; lista candidatas e o que seria gravado;
 * - apply: transação única — guardas, UPDATEs, INSERTs de evento; qualquer
 *   falha reverte tudo e relança o erro.
 * - Aborta (sem escrever) quando há execução ativa nas tarefas-alvo.
 * - Idempotente: segunda aplicação = 0 linhas alteradas.
 */
export async function runNicaPetShopMigration(
  deps: RunnerDeps,
  opts: NicaPetShopMigrationOptions,
  dryRun: boolean,
): Promise<RelatorioNicaPetShop> {
  const plano = buildNicaPetShopPlano(opts)
  const placeholders = new Array(11).fill('?').join(', ')

  // --- Leitura do estado atual (sempre fora da transação de escrita) --------
  const [linhas] = (await deps.pool.query(
    `SELECT \`id\`, \`external_id\`, \`projeto_id\`, \`origem_projeto_id\` FROM \`tarefas\`
      WHERE \`external_id\` IN (${placeholders})`,
    plano.todosExternalIds,
  )) as [Array<{ id: number; external_id: string; projeto_id: number; origem_projeto_id: number | null }>]

  const porExternalId = new Map(linhas.map((l) => [l.external_id, l]))
  const candidatas: string[] = []
  const gravacaoOrigem: string[] = []
  const alteradas: RelatorioItem[] = []
  const chatsReport: RelatorioNicaPetShop['chats'] = []

  // Guardas: execução ativa nas tarefas-alvo (motor_active_executions / subtarefas running).
  const [guardasRows] = (await deps.pool.query(contarAtivasGuardasSql(), [
    ...plano.todosExternalIds,
    ...plano.todosExternalIds,
  ])) as [Array<{ motor_ativas: number; subtarefas_running: number }>]
  const guardas = guardasRows[0] ?? { motor_ativas: 0, subtarefas_running: 0 }
  if (guardas.motor_ativas > 0 || guardas.subtarefas_running > 0) {
    return {
      dryRun,
      candidatas: [],
      gravacaoOrigem: [],
      alteradas: [],
      contagensAntes: {},
      contagensDepois: {},
      chats: [],
      abortado: true,
      totalAlterado: 0,
      motivoAborto:
        `ABORTADO: execução ativa nas tarefas-alvo da migração NicaPetShop — ` +
        `motor_active_executions=${guardas.motor_ativas}, subtarefas running=${guardas.subtarefas_running}. ` +
        `Aguarde o motor drenar (ou finalize as execuções) e rode de novo.`,
    }
  }

  for (const item of plano.macros) {
    const linha = porExternalId.get(item.externalId)
    if (!linha) continue
    const move = linha.projeto_id === opts.projetoExecutorId
    if (move) candidatas.push(item.externalId)
    const origemAlterada = linha.origem_projeto_id !== item.origemDepois
    if (move || origemAlterada) {
      alteradas.push({
        externalId: item.externalId,
        projetoAntes: linha.projeto_id,
        projetoDepois: item.projetoDepois,
        origemAntes: linha.origem_projeto_id,
        origemDepois: item.origemDepois,
        alterada: true,
      })
    }
  }
  const linhaSetup = porExternalId.get(plano.setup.externalId)
  if (linhaSetup) {
    const origemAlterada = linhaSetup.origem_projeto_id !== plano.setup.origemDepois
    if (origemAlterada) {
      gravacaoOrigem.push(plano.setup.externalId)
      alteradas.push({
        externalId: plano.setup.externalId,
        projetoAntes: linhaSetup.projeto_id,
        projetoDepois: plano.setup.projetoDepois,
        origemAntes: linhaSetup.origem_projeto_id,
        origemDepois: plano.setup.origemDepois,
        alterada: true,
      })
    }
  }

  const contarPorProjeto = (lista: Array<{ projeto_id: number }>): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const l of lista) out[String(l.projeto_id)] = (out[String(l.projeto_id)] ?? 0) + 1
    return out
  }
  const contagensAntes = contarPorProjeto(linhas)
  const contagensDepois = { ...contagensAntes }
  for (const item of plano.macros) {
    if (porExternalId.get(item.externalId)?.projeto_id === opts.projetoExecutorId) {
      contagensDepois[String(opts.projetoExecutorId)] = Math.max(
        0,
        (contagensDepois[String(opts.projetoExecutorId)] ?? 0) - 1,
      )
      contagensDepois[String(opts.projetoOrigemId)] = (contagensDepois[String(opts.projetoOrigemId)] ?? 0) + 1
    }
  }

  // Chats das tarefas movidas (e do setup) — APENAS reportados.
  const [chatsRows] = (await deps.pool.query(
    `SELECT t.\`external_id\` AS external_id,
            (SELECT COUNT(*) FROM \`tarefa_chats\` tc WHERE tc.\`tarefa_id\` = t.\`id\`) AS tarefa_chats,
            (SELECT COUNT(*) FROM \`projeto_chats\` pc WHERE pc.\`projeto_id\` = t.\`projeto_id\`) AS projeto_chats
       FROM \`tarefas\` t
      WHERE t.\`external_id\` IN (${placeholders})`,
    plano.todosExternalIds,
  )) as [Array<{ external_id: string; tarefa_chats: number; projeto_chats: number }>]
  for (const c of chatsRows) {
    chatsReport.push({ tarefaExternalId: c.external_id, tarefaChats: Number(c.tarefa_chats), projetoChats: Number(c.projeto_chats) })
  }

  if (dryRun) {
    return {
      dryRun: true,
      candidatas,
      gravacaoOrigem,
      alteradas,
      contagensAntes,
      contagensDepois,
      chats: chatsReport,
      abortado: false,
      totalAlterado: alteradas.length,
      motivoAborto: null,
    }
  }

  // --- APPLY: transação única ----------------------------------------------
  const conn = await deps.pool.getConnection()
  try {
    await conn.beginTransaction()
    let totalAlterado = 0
    for (const item of plano.macros) {
      const linha = porExternalId.get(item.externalId)
      if (!linha || linha.projeto_id !== opts.projetoExecutorId) continue
      const [res] = (await conn.query(
        'UPDATE `tarefas` SET `origem_projeto_id` = ?, `projeto_id` = ? WHERE `external_id` = ? AND `projeto_id` = ?',
        [opts.projetoOrigemId, opts.projetoOrigemId, item.externalId, opts.projetoExecutorId],
      )) as [unknown]
      const affected = (res as { affectedRows?: number })?.affectedRows ?? 0
      totalAlterado += affected
      if (affected > 0) {
        await conn.query(insertEventoSql().texto, [
          linha.id,
          item.externalId,
          'migracao_origem_projeto',
          'script:migrar-nicapetshop-projeto18',
          'motor',
          JSON.stringify({
            justificativa: plano.justificativa,
            geracao_id: opts.geracaoId,
            projeto_de: opts.projetoExecutorId,
            projeto_para: opts.projetoOrigemId,
            origem_projeto_id: opts.projetoOrigemId,
          }),
        ])
      }
    }
    if (linhaSetup) {
      const [resSetup] = (await conn.query(
        'UPDATE `tarefas` SET `origem_projeto_id` = ? WHERE `external_id` = ? AND `projeto_id` = ? ' +
          'AND (`origem_projeto_id` IS NULL OR `origem_projeto_id` <> ?)',
        [opts.projetoOrigemId, plano.setup.externalId, opts.projetoExecutorId, opts.projetoOrigemId],
      )) as [unknown]
      const affectedSetup = (resSetup as { affectedRows?: number })?.affectedRows ?? 0
      totalAlterado += affectedSetup
      if (affectedSetup > 0) {
        await conn.query(insertEventoSql().texto, [
          linhaSetup.id,
          plano.setup.externalId,
          'migracao_origem_projeto',
          'script:migrar-nicapetshop-projeto18',
          'motor',
          JSON.stringify({
            justificativa:
              `Setup NicaPetShop permanece no executor '${opts.projetoExecutorSlug}' (regra monorepo); ` +
              `apenas origem preservada. ` + plano.justificativa,
            geracao_id: opts.geracaoId,
            projeto_de: opts.projetoExecutorId,
            projeto_para: opts.projetoExecutorId,
            origem_projeto_id: opts.projetoOrigemId,
          }),
        ])
      }
    }
    await conn.commit()
    return {
      dryRun: false,
      candidatas,
      gravacaoOrigem,
      alteradas,
      contagensAntes,
      contagensDepois,
      chats: chatsReport,
      abortado: false,
      totalAlterado,
      motivoAborto: null,
    }
  } catch (error) {
    await conn.rollback().catch(() => undefined)
    throw error
  } finally {
    conn.release()
  }
}
