/**
 * Mock backend do GerenteAgentes para testes Playwright — subtarefa 7 do
 * fechamento da tarefa cockpit-v2-migracao-1 ("Mapa de Agentes 2": adotar o
 * layout do cockpit com dados reais).
 *
 * Todo o tráfego HTTP da UI passa por `bundle.http.request` → fetch em
 * `/api/...` (apps/web/src/api/client.ts). Este módulo implementa um backend
 * em memória com os MESMOS contratos vigentes consumidos pela rota real
 * `mapa-agentes` (OperationMapScreen + OperationMapCanvas + CockpitTelemetryBar):
 * - auth: POST /auth/login|refresh, POST /auth/select-project;
 * - mapa: GET /gerenteagentes/tarefas-com-status, /funcionalidades,
 *   /projetos_captados, /motor-state, /motor-activity, /operational-feed,
 *   /timezone, /relatorios/calibracao-revisao;
 * - detalhe: GET /tarefas/:id/{motor-detail,subtarefas,chat,solucoes},
 *   GET /tarefas/:id/subtarefas/:seq/verificacao (task-p2-1379 subtarefa 2 —
 *   rodadas/opiniões da revisão pós-subtarefa; nunca verificação pós-deploy)
 *   e rotas sob demanda (/duracoes etc.) respondendo vazio quando não usadas.
 *
 * Não há servidor real: o Playwright intercepta o glob de `/api/**` via
 * page.route(...) e despacha aqui. O WebSocket realtime NÃO tem equivalente no
 * page.route — a tela fica com o badge "Reconectando…" (degradação honesta do
 * mock); dados iniciais vêm 100% dos payloads REST abaixo.
 */

export interface LinhaMock {
  [chave: string]: unknown
}

const AGORA = "2026-12-25T12:00:00.000Z"

function horasAtras(horas: number): string {
  return new Date(Date.parse(AGORA) - horas * 3_600_000).toISOString()
}

/** Usuário/sessão mock — admin do projeto gerenciado. */
export const USUARIO_MOCK = {
  id: 7,
  nome: "Alexandre",
  username: "alexandre",
  email: "alexandre@global.test",
  telefone: null,
  cpf: null,
}

export const PROJETO_MOCK = { id: 640, nome: "GerenteAgentes", slug: "gerenteagentes", perfil: "admin" as const }

const CAPACITY_WAIT_DEV = { phase: "development", reasonCode: "provider_limit", limitScope: "provider", limitValue: 1, provider: "vllm/qwen4-35b-a3b" }
const ELIGIBLE = { state: "eligible", label: "Elegível para correção automática", reason: "bloqueio sistêmico confirmado pelo monitor" }

/** Base de tarefas cobrindo todos os estágios/estações do radar do cockpit. */
export function criarTarefasMock(): LinhaMock[] {
  return [
    { id: 2372, titulo: "Fechamento — paridade visual e remoção da maquete (cockpit-v2-migracao-1)", status: "running", projetoId: 640, subtaskCount: 7, externalId: "cockpit-v2-migracao-1-s7", createdAt: horasAtras(9), updatedAt: horasAtras(0.2) },
    { id: 2371, titulo: "Camada 2d — barra de telemetria com métricas reais do motor", status: "analyzing", projetoId: 640, subtaskCount: 3, createdAt: horasAtras(30), updatedAt: horasAtras(1) },
    { id: 2370, titulo: "Sub-abas execução/logs/chat religadas aos endpoints reais", status: "motor_fix", projetoId: 640, subtaskCount: 5, recoveryEligibility: ELIGIBLE, createdAt: horasAtras(50), updatedAt: horasAtras(2) },
    { id: 2369, titulo: "Painel secundário do cockpit no detalhe da tarefa", status: "blocked", projetoId: 640, subtaskCount: 4, capacityWait: CAPACITY_WAIT_DEV, recoveryEligibility: ELIGIBLE, createdAt: horasAtras(70), updatedAt: horasAtras(3) },
    { id: 2368, titulo: "Radar/orbs com atividade ao vivo dos heartbeats", status: "ready", projetoId: 640, subtaskCount: 2, createdAt: horasAtras(80), updatedAt: horasAtras(4) },
    { id: 2367, titulo: "Tokens de design extraídos do cockpit (Camada 1)", status: "completed", projetoId: 640, subtaskCount: 6, createdAt: horasAtras(100), updatedAt: horasAtras(6) },
    { id: 2366, titulo: "Inventário das lacunas de recurso (Camada 3)", status: "deployed", projetoId: 640, subtaskCount: 1, createdAt: horasAtras(120), updatedAt: horasAtras(8) },
    { id: 2365, titulo: "Draft de exemplo — tarefa pausada aguardando", status: "paused", projetoId: 640, capacityWait: CAPACITY_WAIT_DEV, createdAt: horasAtras(130), updatedAt: horasAtras(9) },
    { id: 2364, titulo: "Tarefa encerrada sem deploy (exemplo)", status: "closed", projetoId: 640, createdAt: horasAtras(150), updatedAt: horasAtras(12) },
    { id: 2363, titulo: "Tarefa cancelada (exemplo)", status: "cancelled", projetoId: 640, createdAt: horasAtras(160), updatedAt: horasAtras(14) },
    { id: 2362, titulo: "Planejada — aguardando análise do analista", status: "planned", projetoId: 640, createdAt: horasAtras(170), updatedAt: horasAtras(15) },
    { id: 2361, titulo: "Rascunho criado pela Isa (exemplo)", status: "draft", projetoId: 640, createdAt: horasAtras(180), updatedAt: horasAtras(16) },
  ]
}

function detalheMock(idade?: number): LinhaMock | null {
  const tarefa = criarTarefasMock().find((t) => t.id === idade)
  if (!tarefa) return null
  return {
    exists: true,
    motorId: `motor-${String(tarefa.id)}`,
    task: { status: tarefa.status, title: tarefa.titulo, descricao: "Descrição de exemplo para o painel secundário do cockpit.", tipo: "dev" },
    subtasks: [
      // task-p2-1379 subtarefa 2: `reviewCount > 0` sinaliza a presença de
      // reviews persistidas na revisão pós-subtarefa (motor_subtask_reviews);
      // o botão "Ver resultado da verificação" só aparece com esse marcador.
      { seq: 1, title: "Preparar ambiente e worktree", status: "verified", reviewCount: 2, currentModel: "vllm/qwen4-35b-a3b", modelHistory: [{ id: 1, model: "vllm/qwen4-35b-a3b", purpose: "dev", status: "closed", openedAt: horasAtras(9), lastActivityAt: horasAtras(7), closedAt: horasAtras(7) }] },
      { seq: 2, title: "Implementar mudança mínima no escopo", status: "running", currentModel: "deepseek/deepseek-v4-pro" },
      { seq: 3, title: "Validar gates (build + suíte)", status: "pending" },
    ],
    currentSubTask: { seq: 2, title: "Implementar mudança mínima no escopo", status: "running", currentModel: "deepseek/deepseek-v4-pro" },
    events: [
      { at: horasAtras(2), type: "task.started" },
      { at: horasAtras(1.5), type: "subtask.completed" },
      { at: horasAtras(0.5), type: "motor.activity.updated" },
    ],
    blockInfo: tarefa.status === "blocked" ? { kind: "provider_limit", excerpt: "Provider saturado — aguardando cota de desenvolvimento.", blockedAt: horasAtras(3), subtaskId: 2 } : null,
    recoveryEligibility: tarefa.recoveryEligibility ?? null,
    capacityWait: tarefa.capacityWait ?? null,
  }
}

/**
 * Rodadas/opiniões da revisão pós-subtarefa — espelha o contrato do módulo
 * projects/gerenteagentes/api/subtask-verificacao.ts (GET .../verificacao).
 * Subtarefas sem reviews registram array vazio ⇒ estado vazio da UI.
 */
export function verificacaoSubtaskMock(tarefaId: number, seq: number): LinhaMock[] {
  // task-p2-1379 subtarefa 1 é a única com reviews persistidas no mock
  // (reviewCount > 0 em detalheMock); as demais casam array vazio ⇒
  // estado vazio da UI.
  if (Number.isFinite(Number(seq)) && Number(seq) !== 1) return []
  const roundBase = [
    {
      id: tarefaId * 100 + seq * 10 + 1,
      subtarefa_id: tarefaId * 100 + seq,
      execution_id: `exec-${tarefaId}-${seq}-r1`,
      round: 1,
      opinion_index: 1,
      model: "deepseek/deepseek-v4-pro",
      verdict: "aprovado",
      confidence: 86,
      confidence_effective: 86,
      summary: "Entrega cobre o escopo; gates verdes no worktree.",
      reasons: ["Escopo atendido", "Testes presentes"],
      guidance: null,
      effective_verdict: "aprovado",
      confidence_effective: null,
      divergent: false,
      outcome: "survived",
      created_at: horasAtras(5),
    },
    {
      id: tarefaId * 100 + seq * 10 + 2,
      subtarefa_id: tarefaId * 100 + seq,
      execution_id: `exec-${tarefaId}-${seq}-r1`,
      round: 1,
      opinion_index: 2,
      model: "alibaba/qwen3.8-flash",
      verdict: "reprovado",
      confidence: 74,
      confidence_effective: 69,
      summary: "Cobertura de testes abaixo do esperado para o critério 2.",
      reasons: ["Critério 2 sem teste dedicado"],
      guidance: "Adicionar teste unitário cobrindo o critério 2 antes da integração.",
      // Coluna NULL na opinião não-final; só a última linha da rodada carrega
      // o veredito efetivo (espelha motor_subtask_reviews.effective_verdict).
      effective_verdict: null,
      divergent: true,
      outcome: null,
      created_at: horasAtras(4.9),
    },
    {
      // Rodada 2 — opinion final com veredito efetivo estável pós-correção.
      id: tarefaId * 100 + seq * 10 + 3,
      subtarefa_id: tarefaId * 100 + seq,
      execution_id: `exec-${tarefaId}-${seq}-r2`,
      round: 2,
      opinion_index: 1,
      model: "deepseek/deepseek-v4-pro",
      verdict: "aprovado",
      confidence: 91,
      confidence_effective: 91,
      summary: "Correção aplicada na rodada corretiva; veredito estável.",
      reasons: ["Pendência da rodada anterior resolvida"],
      guidance: null,
      effective_verdict: "aprova",
      divergent: false,
      outcome: "survived",
      created_at: horasAtras(3),
    },
  ]
  return roundBase
}

function chatMock(idade?: number): LinhaMock[] {
  const tid = idade ?? 2372
  return [
    { id: tid * 10 + 1, tarefaId: tid, role: "user", texto: "Pode seguir com a subtarefa?", createdAt: horasAtras(5), deliveryId: tid * 10 + 91, deliveryState: "delivered", deliveryError: null },
    { id: tid * 10 + 2, tarefaId: tid, role: "assistant", texto: "Sim — ambiente preparado e gates rodando. Entrego o resumo ao final.", createdAt: horasAtras(4.8), deliveryId: tid * 10 + 92, deliveryState: "pending", deliveryError: null },
    { id: tid * 10 + 3, tarefaId: tid, role: "analyst", texto: "Análise concluída; completion_kind=code_change confirmado.", createdAt: horasAtras(4), deliveryId: tid * 10 + 93, deliveryState: "failed", deliveryError: "sessão indisponível" },
  ]
}

function operacoesMock(idade?: number): LinhaMock[] {
  const tid = idade ?? 2372
  return [
    { operationId: `op-${tid}-1`, sequence: 1, phase: "development", outcome: "ok", messageType: "subtask.completed", commandCode: null, actionCode: null, primitiveCode: null, durationMs: 84_000, createdAt: horasAtras(2) },
    { operationId: `op-${tid}-2`, sequence: 2, phase: "development", outcome: "running", messageType: "motor.activity.updated", commandCode: null, actionCode: null, primitiveCode: null, durationMs: null, createdAt: horasAtras(1) },
    { operationId: `op-${tid}-3`, sequence: 3, phase: "verification", outcome: "pending", messageType: "gate.pre_deploy", commandCode: "vitest run", actionCode: null, primitiveCode: null, durationMs: null, createdAt: horasAtras(0.5) },
  ]
}

/** Feed operacional (mesma forma do snapshot REST de projects/gerenteagentes/api/operational-feed.ts). */
function feedMock(): LinhaMock {
  return {
    items: [
      { id: "message:fresh-1", type: "message", projectId: 640, taskId: 2372, taskTitle: "Fechamento — paridade visual e remoção da maquete", agentId: "biblioteca-global", state: "delivered", role: "assistant", text: "Barra de telemetria no ar com dados reais.", occurredAt: horasAtras(0.4), updatedAt: horasAtras(0.4) },
      { id: "event:fresh-2", type: "event", projectId: 640, taskId: 2371, taskTitle: "Camada 2d — barra de telemetria", agentId: "motor-v3", phase: "development", event: "subtask.started", description: "Subtarefa iniciada em deepseek-v4-pro", occurredAt: horasAtras(1) },
      { id: "action:fresh-3", type: "pending_action", projectId: 640, taskId: 2369, taskTitle: "Painel secundário do cockpit", actionType: "unlock_required", description: "Desbloqueio necessário (provider saturado)", priority: 2, state: "open", reason: "provider_limit", occurredAt: horasAtras(3) },
    ],
    nextCursor: null,
    hasMore: false,
    replay: { channel: "project-feed", lastSequence: null, reloadRequired: false },
  }
}

export interface RotaRespondida { status: number; body: unknown }

/** Despacha uma requisição mockada. pathname chega SEM o prefixo /api. */
export function despachar(method: string, pathnameRaw: string): RotaRespondida | null {
  const m = method.toUpperCase()
  // Aceita "/gerenteagentes/..." e formas absolutas; remove prefixo /api E a
  // querystring (o chamador passa pathname+search concatenados — ex. a URL real
  // `tarefas-com-status?pageSize=100` do loadTasks do V1 sem isto caía no
  // default e devolvia 404, deixando a coleção de tarefas vazia no e2e).
  const pathname = pathnameRaw.replace(/^\/api/, "").split("?")[0]

  if (pathname === "/auth/login" || pathname === "/auth/refresh") {
    return { status: 200, body: { refreshToken: "mock-refresh", usuario: USUARIO_MOCK, projetos: [PROJETO_MOCK] } }
  }
  if (pathname === "/auth/select-project") {
    return { status: 200, body: { accessToken: "mock-access", projeto: PROJETO_MOCK } }
  }
  if (pathname === "/auth/me" || pathname === "/auth/perfil") {
    return { status: 200, body: { usuario: USUARIO_MOCK, projetos: [PROJETO_MOCK] } }
  }

  if (!pathname.startsWith("/gerenteagentes")) return null

  switch (pathname) {
    case "/gerenteagentes/tarefas-com-status":
      return { status: 200, body: criarTarefasMock() }
    case "/gerenteagentes/funcionalidades":
      return { status: 200, body: [{ id: 1, nome: "Mapa de Agentes", status: "ativo" }, { id: 2, nome: "Motor de tarefas", status: "ativo" }] }
    case "/gerenteagentes/projetos_captados":
      return { status: 200, body: { items: [{ id: 640, nome: "GerenteAgentes", slug: "gerenteagentes" }], total: 1, page: 1, pageSize: 100 } }
    case "/gerenteagentes/motor-state":
      return { status: 200, body: { active: true, monitorActive: true } }
    case "/gerenteagentes/motor-activity":
      return {
        status: 200,
        body: {
          motor: { isActive: true, isRunning: true, activity: { kind: "executing", message: "DEV executando subtarefa em deepseek-v4-pro", taskIds: ["2372"] } },
          workers: [
            { role: "developer", active: true, model: "deepseek/deepseek-v4-pro", taskId: "2372", subtaskId: 2, phase: "development" },
            { role: "analyst", active: false, model: null, taskId: null },
            { role: "manager", active: true, model: "vllm/qwen4-35b-a3b", taskId: "2371" },
          ],
        },
      }
    case "/gerenteagentes/operational-feed":
      return { status: 200, body: feedMock() }
    case "/gerenteagentes/timezone":
      return { status: 200, body: { timezone: "America/Sao_Paulo", persistido: true } }
    case "/gerenteagentes/relatorios/calibracao-revisao":
      return { status: 200, body: { itens: [], distribuicaoRodadas: [] } }
    default:
      break
  }

  // Rotas por tarefa.
  let match = pathname.match(/^\/gerenteagentes\/tarefas\/(\d+)\/motor-detail$/)
  if (match) return { status: 200, body: detalheMock(Number(match[1])) ?? { exists: false, message: "tarefa não encontrada no mock" } }
  match = pathname.match(/^\/gerenteagentes\/tarefas\/(\d+)\/subtarefas$/)
  if (match) {
    const d = detalheMock(Number(match[1]))
    return { status: 200, body: Array.isArray(d?.subtasks) ? d.subtasks : [] }
  }
  // task-p2-1379 subtarefa 2 — resultado da verificação pós-subtarefa por seq.
  match = pathname.match(/^\/gerenteagentes\/tarefas\/(\d+)\/subtarefas\/(\d+)\/verificacao$/)
  if (match) return { status: 200, body: verificacaoSubtaskMock(Number(match[1]), Number(match[2])) }
  match = pathname.match(/^\/gerenteagentes\/tarefas\/(\d+)\/chat$/)
  if (match) return { status: 200, body: chatMock(Number(match[1])) }
  match = pathname.match(/^\/gerenteagentes\/tarefas\/(\d+)\/operacoes-motor$/)
  if (match) return { status: 200, body: operacoesMock(Number(match[1])) }
  match = pathname.match(/^\/gerenteagentes\/motor-v3\/tarefas\/(\d+)\/solucoes$/)
  if (match) return { status: 200, body: { items: [], total: 0 } }

  // POSTs de ação (envio de chat etc.) — ecoam sucesso para a UI não travar.
  if (m === "POST" && /^\/gerenteagentes\//.test(pathname)) {
    return { status: 200, body: { ok: true } }
  }

  return null
}
