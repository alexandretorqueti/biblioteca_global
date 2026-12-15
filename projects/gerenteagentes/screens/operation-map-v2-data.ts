/**
 * operation-map-v2-data.ts — dados estáticos e estilos semânticos da tela
 * "Mapa de Agentes 2" (cockpit de operação).
 *
 * Port 1:1 do bloco <script> do HTML-fonte
 * (docs/gerente_agentes_cockpit_de_opera_o_orquestra_o_paralela_mapa_de_n_s.html):
 * - `tasks` (linhas ~283-460): base de tarefas usada pelo cockpit;
 * - `STAGE_STYLES` (linhas ~462-533): paleta semântica viva por estágio.
 *
 * Nenhuma regra de negócio: apenas dados de demonstração da tela, exatamente
 * como no HTML-fonte (que também é autocontido com dados estáticos).
 */

export type StageKey =
  | "dev"
  | "analysis"
  | "monitor"
  | "alert"
  | "draft"
  | "deployada"
  | "encerrada"
  | "cancelada"

export interface TaskFileEntry {
  path: string
  tag: string
}

export interface TaskChecklistItem {
  status: "done" | "progress" | "pending"
  text: string
}

export interface TaskLogEntry {
  time: string
  actor: string
  type: "info" | "success" | "raw"
  text: string
}

export interface TaskChatMessage {
  sender: "agent" | "user"
  time: string
  text: string
}

export interface TaskData {
  id: string
  title: string
  subtask?: string
  stage: StageKey
  roleLabel: string
  roleBadge: string
  statusText: string
  progress?: number
  worker: string
  repo: string
  branch: string
  /** Prioridade existe apenas em tarefas vivas e rascunhos (como no HTML-fonte). */
  priority?: string
  paused?: boolean
  diagnosis?: string
  files?: TaskFileEntry[]
  checklist?: TaskChecklistItem[]
  liveOutput?: string
  logs?: TaskLogEntry[]
  chat?: TaskChatMessage[]
  briefing?: string
  updated?: string
}

/** Paleta semântica viva (const STAGE_STYLES do HTML-fonte, linhas 462-533). */
export interface StageStyle {
  orbBg: string
  orbAnim: string
  dot: string
  pill: string
  badge: string
  bar: string
  label: string
}

export const STAGE_STYLES: Record<StageKey, StageStyle> = {
  dev: {
    orbBg: "bg-gradient-to-br from-sky-400 to-blue-600 text-white",
    orbAnim: "orb-dev",
    dot: "bg-sky-400 shadow-[0_0_8px_#38BDF8]",
    pill: "bg-sky-500/15 border-sky-400/40 text-sky-200 hover:bg-sky-500/25",
    badge: "bg-sky-500/20 text-sky-300 border-sky-400/40",
    bar: "bg-gradient-to-r from-sky-400 to-blue-500",
    label: "Desenvolvedor",
  },
  analysis: {
    orbBg: "bg-gradient-to-br from-violet-400 to-purple-600 text-white",
    orbAnim: "orb-analysis",
    dot: "bg-violet-400 shadow-[0_0_8px_#A855F7]",
    pill: "bg-violet-500/15 border-violet-400/40 text-violet-200 hover:bg-violet-500/25",
    badge: "bg-violet-500/20 text-violet-300 border-violet-400/40",
    bar: "bg-gradient-to-r from-violet-400 to-purple-500",
    label: "Analista",
  },
  monitor: {
    orbBg: "bg-gradient-to-br from-teal-400 to-emerald-600 text-slate-950",
    orbAnim: "orb-monitor",
    dot: "bg-emerald-400 shadow-[0_0_8px_#10B981]",
    pill: "bg-emerald-500/15 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/25",
    badge: "bg-emerald-500/20 text-emerald-300 border-emerald-400/40",
    bar: "bg-gradient-to-r from-teal-400 to-emerald-500",
    label: "Monitor",
  },
  alert: {
    orbBg: "bg-gradient-to-br from-amber-400 to-rose-600 text-white",
    orbAnim: "orb-alert",
    dot: "bg-rose-400 shadow-[0_0_8px_#F43F5E]",
    pill: "bg-rose-500/20 border-rose-400/50 text-rose-200 hover:bg-rose-500/30",
    badge: "bg-rose-500/20 text-rose-300 border-rose-400/50",
    bar: "bg-gradient-to-r from-amber-400 to-rose-500",
    label: "Precisa de Atenção",
  },
  draft: {
    orbBg: "bg-gradient-to-br from-blue-400/90 to-indigo-500/90 text-white",
    orbAnim: "",
    dot: "bg-blue-400",
    pill: "bg-blue-500/15 border-blue-400/35 text-blue-200",
    badge: "bg-blue-500/20 text-blue-300 border-blue-400/40",
    bar: "bg-blue-400",
    label: "Rascunho",
  },
  deployada: {
    orbBg: "bg-emerald-500/90 hover:bg-emerald-400 text-slate-950",
    orbAnim: "",
    dot: "bg-emerald-400",
    pill: "bg-emerald-500/15 border-emerald-400/30 text-emerald-300",
    badge: "bg-emerald-500/20 text-emerald-300 border-emerald-400/40",
    bar: "bg-emerald-500",
    label: "Deployada",
  },
  encerrada: {
    orbBg: "bg-slate-600/90 hover:bg-slate-500 text-white",
    orbAnim: "",
    dot: "bg-slate-400",
    pill: "bg-slate-700/40 border-slate-500/40 text-slate-300",
    badge: "bg-slate-700/50 text-slate-300 border-slate-500/40",
    bar: "bg-slate-500",
    label: "Encerrada",
  },
  cancelada: {
    orbBg: "bg-rose-500/80 hover:bg-rose-400 text-white",
    orbAnim: "",
    dot: "bg-rose-400",
    pill: "bg-rose-500/15 border-rose-400/35 text-rose-300",
    badge: "bg-rose-500/20 text-rose-300 border-rose-400/50",
    bar: "bg-rose-500",
    label: "Cancelada",
  },
}

/** Base de tarefas do cockpit (const tasks do HTML-fonte, linhas 283-460). */
export function createInitialTasks(): Record<string, TaskData> {
  return {
    "1287": {
      id: "1287",
      title: "Parede ::DONE:: da verificação pós-deploy",
      subtask: "#2182 — Ensino canônico de ::DONE:: no caminho analysis do pós-deploy",
      stage: "dev",
      roleLabel: "Dev",
      roleBadge: "D",
      statusText: "aplicando guard em PostDeployPromptResolver.ts",
      progress: 68,
      worker: "qwen4-35b-a3b",
      repo: "gerenteagentes",
      branch: "base-desenvolvimento (worktree #1287)",
      priority: "Alta",
      paused: false,
      diagnosis:
        "A chave real do template em produção é `monitorverificacao_pos_deploy` (versão ativa id 58, v1). Ela contém `VEREDITO`, mas NÃO contém `::DONE::`. Como `PostDeployVerifier.runVerification` envia o prompt direto ao worker e o guard só atua no caminho DEV, o `parseReply` rejeita respostas válidas do Monitor.",
      files: [
        { path: "motor-v3/src/shared/completionKindBriefing.ts", tag: "MOD" },
        { path: "motor-v3/src/monitor/PostDeployPromptResolver.ts", tag: "MOD" },
        { path: "motor-v3/src/monitor/PostDeployVerifier.ts", tag: "READ" },
        { path: "migrations/0137_postdeploy_done_marker.sql", tag: "NEW" },
      ],
      checklist: [
        {
          status: "done",
          text: "Adicionar briefing canônico do monitor pós-deploy em completionKindBriefing.ts (missão somente leitura + contrato VEREDITO + ::DONE::).",
        },
        {
          status: "progress",
          text: "Aplicar postDeployProtocolGuard em PostDeployPromptResolver.resolve antes do INSERT/UPDATE de auditoria.",
        },
        {
          status: "pending",
          text: "Validar prompt_final em prompts_execucoes e rodar testes em motor-v3/test/.",
        },
      ],
      liveOutput:
        "[15:21:04] Editando motor-v3/src/monitor/PostDeployPromptResolver.ts\n[15:21:19] Guard conservador aplicado: anexa ::DONE:: somente se ausente.\n[15:21:42] Executando vitest em motor-v3/test/postDeployPromptResolver.spec.ts...",
      logs: [
        { time: "15:21:42", actor: "Dev", type: "info", text: "Aplicando postDeployProtocolGuard em PostDeployPromptResolver.ts." },
        { time: "15:21:15", actor: "Motor v3", type: "raw", text: 'motor.activity.updated { taskId: 1287, worker: "qwen4-35b-a3b", state: "running" }' },
        { time: "15:20:30", actor: "Dev", type: "success", text: "Briefing canônico exportado em completionKindBriefing.ts." },
        { time: "15:19:58", actor: "Motor v3", type: "raw", text: "motor.activity.updated { taskId: 1287, heartbeat: 44 }" },
        { time: "15:18:20", actor: "Analista", type: "info", text: "Diagnóstico SQL confirmado no stack blue: template id 58 sem ::DONE::." },
      ],
      chat: [
        {
          sender: "agent",
          time: "15:20",
          text: "Concluí o briefing em completionKindBriefing.ts. Agora estou aplicando o guard no PostDeployPromptResolver.ts antes da auditoria.",
        },
      ],
    },
    "1289": {
      id: "1289",
      title: "Migração de fila assíncrona no Motor v3",
      subtask: "#2184 — WorkerPool não-bloqueante para execução paralela",
      stage: "dev",
      roleLabel: "Dev",
      roleBadge: "D",
      statusText: "rodando testes concorrentes em motor-v3/test/",
      progress: 82,
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "feat/async-queue (worktree #1289)",
      priority: "Alta",
      paused: false,
      diagnosis:
        "O loop síncrono de despacho bloqueia workers paralelos em rajadas acima de 5 subtarefas. A migração introduz WorkerPool com concorrência configurável por papel.",
      files: [
        { path: "motor-v3/src/execution/TaskQueue.ts", tag: "MOD" },
        { path: "motor-v3/src/execution/WorkerPool.ts", tag: "NEW" },
        { path: "motor-v3/test/taskQueue.spec.ts", tag: "NEW" },
      ],
      checklist: [
        { status: "done", text: "Implementar WorkerPool com limite configurável por tipo de agente." },
        { status: "done", text: "Migrar consumidores de subtarefas para despacho assíncrono." },
        { status: "progress", text: "Executar suíte de stress concurrency (4 workers simultâneos)." },
      ],
      liveOutput:
        "[15:21:11] PASS motor-v3/test/workerPool.spec.ts (8 tests)\n[15:21:38] RUN  motor-v3/test/taskQueue.spec.ts (concurrency 4x)...",
      logs: [
        { time: "15:21:38", actor: "Dev", type: "info", text: "Executando testes de concorrência em motor-v3/test/taskQueue.spec.ts." },
        { time: "15:21:02", actor: "Motor v3", type: "raw", text: 'motor.activity.updated { taskId: 1289, worker: "qwen4-35b-a3b" }' },
        { time: "15:19:40", actor: "Dev", type: "success", text: "WorkerPool.ts compilado sem erros de tipagem." },
      ],
      chat: [
        { sender: "agent", time: "15:21", text: "Os 8 testes do WorkerPool passaram. Validando agora o cenário de 4 workers simultâneos." },
      ],
    },
    "1290": {
      id: "1290",
      title: "Refatorar parser de vereditos com fallback",
      subtask: "#2185 — Classificação segura para INCONCLUSIVO",
      stage: "analysis",
      roleLabel: "Analista",
      roleBadge: "A",
      statusText: "quebrando escopo em subtarefas",
      progress: 45,
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "base-desenvolvimento (somente leitura)",
      priority: "Média",
      paused: false,
      diagnosis:
        "Quando modelos retornam seções `## Findings` fora da ordem esperada, o `PostDeployVerdictParser` lança exceção genérica em vez de classificar como `INCONCLUSIVO`.",
      files: [
        { path: "motor-v3/src/monitor/PostDeployVerdictParser.ts", tag: "READ" },
        { path: "motor-v3/test/verdictParser.spec.ts", tag: "READ" },
      ],
      checklist: [
        { status: "done", text: "Mapear todos os pontos de chamada do PostDeployVerdictParser." },
        { status: "progress", text: "Quebrar implementação em subtarefas atômicas com testes de regressão." },
        { status: "pending", text: "Enviar plano aprovado para a fila do Desenvolvedor." },
      ],
      liveOutput: "[15:21:20] Analisando 14 casos de borda no PostDeployVerdictParser.ts\n[15:21:48] Estruturando subtarefa #2185...",
      logs: [
        { time: "15:21:48", actor: "Analista", type: "info", text: "Quebrando escopo em subtarefas e definindo critérios de aceite." },
        { time: "15:20:55", actor: "Motor v3", type: "raw", text: 'motor.activity.updated { taskId: 1290, stage: "analysis" }' },
      ],
      chat: [
        { sender: "agent", time: "15:21", text: "Mapeados 3 formatos divergentes de veredito nos logs antigos. Incluindo todos na suíte de regressão." },
      ],
    },
    "1286": {
      id: "1286",
      title: "#postdeploy-done-marker-preservar-veredito",
      subtask: "Verificação pós-deploy em modo somente leitura (stack blue)",
      stage: "monitor",
      roleLabel: "Monitor",
      roleBadge: "M",
      statusText: "validando veredito CONSISTENTE",
      progress: 76,
      worker: "qwen4-35b-a3b",
      repo: "gerenteagentes",
      branch: "stack-blue (somente leitura)",
      priority: "Alta",
      paused: false,
      diagnosis:
        "Verificação pós-deploy em modo somente leitura para garantir preservação do veredito e presença do marcador `::DONE::` no ambiente blue.",
      files: [
        { path: "motor-v3/src/monitor/PostDeployVerifier.ts", tag: "READ" },
        { path: "prompts_execucoes (DB Audit)", tag: "AUDIT" },
      ],
      checklist: [
        { status: "done", text: "Confirmar integridade do deploy no stack blue." },
        { status: "progress", text: "Validar contrato VEREDITO: CONSISTENTE e ::DONE:: na última linha." },
        { status: "pending", text: "Emitir parecer final e promover para Deployada." },
      ],
      liveOutput:
        "[15:21:15] Verificando logs pós-deploy no stack blue...\n[15:21:44] VEREDITO parcial: CONSISTENTE (0 findings críticos).",
      logs: [
        { time: "15:21:44", actor: "Monitor", type: "success", text: "Veredito parcial CONSISTENTE sem findings críticos." },
        { time: "15:21:12", actor: "Motor v3", type: "raw", text: 'motor.activity.updated { taskId: 1286, stage: "monitor" }' },
        { time: "15:20:01", actor: "Monitor", type: "info", text: "Iniciada verificação pós-deploy em modo somente leitura." },
      ],
      chat: [
        { sender: "agent", time: "15:21", text: "Nenhuma incongruência encontrada no stack blue. Finalizando checagem do marcador ::DONE::." },
      ],
    },
    // Rascunhos
    "1291": {
      id: "1291",
      title: "Migração cache Redis",
      stage: "draft",
      roleLabel: "Rascunho",
      roleBadge: "R",
      statusText: "aguardando revisão do briefing",
      worker: "—",
      repo: "motor-v3",
      branch: "base-desenvolvimento",
      priority: "Alta",
      briefing:
        "Migrar o cache em memória de sessões ativas do Motor v3 para Redis com TTL configurável, garantindo resiliência em reinicializações e suporte a múltiplas instâncias.",
    },
    "1292": {
      id: "1292",
      title: "Novo webhook de auditoria",
      stage: "draft",
      roleLabel: "Rascunho",
      roleBadge: "R",
      statusText: "aguardando revisão do briefing",
      worker: "—",
      repo: "gerenteagentes",
      branch: "base-desenvolvimento",
      priority: "Média",
      briefing:
        "Disparar webhook assíncrono assinado (HMAC) sempre que uma tarefa mudar para Precisa de Atenção ou concluir verificação no Monitor pós-deploy.",
    },
    // Histórico (Clusters clicáveis)
    "1285": {
      id: "1285",
      title: "Fallback de timeout no PostDeployVerifier",
      stage: "deployada",
      roleLabel: "Deployada",
      roleBadge: "✓",
      statusText: "em produção",
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "main",
      updated: "15/12 14:18",
      diagnosis: "Timeout configurável adicionado ao verifier evitando travamento de sessão.",
      files: [{ path: "motor-v3/src/monitor/PostDeployVerifier.ts", tag: "MOD" }],
      checklist: [{ status: "done", text: "Validado em produção." }],
      liveOutput: "Deploy concluído com sucesso.",
      logs: [{ time: "14:18", actor: "Monitor", type: "success", text: "Promovida para Deployada." }],
      chat: [],
    },
    "1284": {
      id: "1284",
      title: "Normalizar veredito INCONCLUSIVO no parser",
      stage: "deployada",
      roleLabel: "Deployada",
      roleBadge: "✓",
      statusText: "em produção",
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "main",
      updated: "15/12 13:45",
      diagnosis: "Normalização de casing aplicada no parser de vereditos.",
      files: [{ path: "motor-v3/src/monitor/PostDeployVerdictParser.ts", tag: "MOD" }],
      checklist: [{ status: "done", text: "Deploy validado pelo Monitor." }],
      liveOutput: "Deploy concluído com sucesso.",
      logs: [{ time: "13:45", actor: "Monitor", type: "success", text: "Promovida para Deployada." }],
      chat: [],
    },
    "1283": {
      id: "1283",
      title: "Auditoria de prompts_execucoes antes do worker",
      stage: "deployada",
      roleLabel: "Deployada",
      roleBadge: "✓",
      statusText: "em produção",
      worker: "qwen4-35b-a3b",
      repo: "gerenteagentes",
      branch: "main",
      updated: "15/12 12:56",
      diagnosis: "Persistência de prompt_final garantida antes do envio.",
      files: [{ path: "motor-v3/src/monitor/PostDeployPromptResolver.ts", tag: "MOD" }],
      checklist: [{ status: "done", text: "Auditoria validada em SQL." }],
      liveOutput: "Deploy concluído com sucesso.",
      logs: [{ time: "12:56", actor: "Monitor", type: "success", text: "Promovida para Deployada." }],
      chat: [],
    },
    "1282": {
      id: "1282",
      title: "Limpeza de worktrees órfãos pós-deploy",
      stage: "deployada",
      roleLabel: "Deployada",
      roleBadge: "✓",
      statusText: "em produção",
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "main",
      updated: "15/12 11:20",
      diagnosis: "Rotina automática de prune de worktrees inativos há mais de 12h.",
      files: [],
      checklist: [{ status: "done", text: "Validado em produção." }],
      liveOutput: "Deploy concluído.",
      logs: [{ time: "11:20", actor: "Monitor", type: "success", text: "Promovida para Deployada." }],
      chat: [],
    },
    "1281": {
      id: "1281",
      title: "Telemetria de latência por modelo",
      stage: "deployada",
      roleLabel: "Deployada",
      roleBadge: "✓",
      statusText: "em produção",
      worker: "qwen4-35b-a3b",
      repo: "gerenteagentes",
      branch: "main",
      updated: "15/12 10:05",
      diagnosis: "Métricas p50/p95 de resposta gravadas por execução.",
      files: [],
      checklist: [{ status: "done", text: "Validado em produção." }],
      liveOutput: "Deploy concluído.",
      logs: [{ time: "10:05", actor: "Monitor", type: "success", text: "Promovida para Deployada." }],
      chat: [],
    },
    "1183": {
      id: "1183",
      title: "Refatoração legada do adaptador v2",
      stage: "encerrada",
      roleLabel: "Encerrada",
      roleBadge: "•",
      statusText: "finalizada sem deploy",
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "legacy-v2",
      updated: "14/12 19:10",
      diagnosis: "Encerrada após migração completa para o Motor v3.",
      files: [],
      checklist: [],
      liveOutput: "Tarefa encerrada.",
      logs: [{ time: "19:10", actor: "Motor v3", type: "info", text: "Encerrada manualmente." }],
      chat: [],
    },
    "1159": {
      id: "1159",
      title: "Spike de compressão de logs JSONL",
      stage: "encerrada",
      roleLabel: "Encerrada",
      roleBadge: "•",
      statusText: "finalizada sem deploy",
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "spike/logs",
      updated: "14/12 17:02",
      diagnosis: "Estudo concluído e documentado.",
      files: [],
      checklist: [],
      liveOutput: "Tarefa encerrada.",
      logs: [],
      chat: [],
    },
    "1113": {
      id: "1113",
      title: "Teste de benchmark Qwen vs Llama",
      stage: "encerrada",
      roleLabel: "Encerrada",
      roleBadge: "•",
      statusText: "finalizada sem deploy",
      worker: "qwen4-35b-a3b",
      repo: "gerenteagentes",
      branch: "bench",
      updated: "13/12 15:40",
      diagnosis: "Benchmark concluído.",
      files: [],
      checklist: [],
      liveOutput: "Tarefa encerrada.",
      logs: [],
      chat: [],
    },
    "1178": {
      id: "1178",
      title: "Experimento de fila RabbitMQ",
      stage: "cancelada",
      roleLabel: "Cancelada",
      roleBadge: "×",
      statusText: "abortada",
      worker: "qwen4-35b-a3b",
      repo: "motor-v3",
      branch: "exp/rmq",
      updated: "14/12 16:30",
      diagnosis: "Cancelada para priorizar fila nativa assíncrona.",
      files: [],
      checklist: [],
      liveOutput: "Cancelada pelo operador.",
      logs: [],
      chat: [],
    },
    "1136": {
      id: "1136",
      title: "Parser XML de relatórios antigos",
      stage: "cancelada",
      roleLabel: "Cancelada",
      roleBadge: "×",
      statusText: "abortada",
      worker: "qwen4-35b-a3b",
      repo: "gerenteagentes",
      branch: "exp/xml",
      updated: "13/12 11:15",
      diagnosis: "Descontinuada.",
      files: [],
      checklist: [],
      liveOutput: "Cancelada.",
      logs: [],
      chat: [],
    },
  }
}

/** Tarefa simulada criada por `toggleSimulateAlert()` (HTML-fonte, linhas ~1319-1350). */
export function createSimulatedAlertTask(): TaskData {
  return {
    id: "1288",
    title: "Conflito na migration 0137_*.sql",
    subtask: "Colisão de prefixo SQL detectada no worktree",
    stage: "alert",
    roleLabel: "Atenção",
    roleBadge: "!",
    statusText: "aguardando decisão humana",
    progress: 60,
    worker: "qwen4-35b-a3b",
    repo: "motor-v3",
    branch: "worktree #1288",
    priority: "Alta",
    paused: false,
    diagnosis:
      "O Desenvolvedor detectou conflito na migration `0137_*.sql` com a tarefa paralela #1287 e bloqueou o commit aguardando decisão.",
    files: [{ path: "migrations/0137_audit_index.sql", tag: "CONFLICT" }],
    checklist: [
      { status: "done", text: "Gerar índice SQL de auditoria." },
      { status: "progress", text: "Resolver conflito de migration 0137 → 0138." },
    ],
    liveOutput: "[ALERTA] Conflito na migration 0137_*.sql.\nAguardando decisão do operador...",
    logs: [
      { time: "Agora", actor: "Dev", type: "info", text: "Execução bloqueada por conflito em 0137_*.sql." },
      { time: "Agora", actor: "Motor v3", type: "raw", text: 'motor.activity.updated { taskId: 1288, state: "needs_attention" }' },
    ],
    chat: [
      { sender: "agent", time: "Agora", text: "Detectei conflito na migration 0137_*.sql com a #1287. Posso fazer o merge automático renomeando para 0138?" },
    ],
  }
}
