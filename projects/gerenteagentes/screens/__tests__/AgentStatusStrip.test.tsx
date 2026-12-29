// @vitest-environment jsdom
/**
 * Testes do AgentStatusStrip — exibição de códigos de tarefa/subtarefa por agente
 * e códigos da leva de deploy no Motor.
 *
 * Valida:
 * - Ícone ativo exibe o código da tarefa (#taskId) e subtarefa (·SsubtaskId)
 * - Ícone inativo não exibe código
 * - Motor em qualquer atividade exibe taskIds como chips
 * - Motor ocioso não exibe códigos de tarefa
 */
import React from "react"
import { COCKPIT_AGENT_PANEL } from "../operation-map-tokens"
import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import AgentStatusStrip from "../AgentStatusStrip"

function renderStrip(props: Partial<React.ComponentProps<typeof AgentStatusStrip>> = {}) {
  return render(
    <BibliotecaThemeProvider>
      <AgentStatusStrip
        motorActive
        motorIsRunning={false}
        motorActivity={null}
        workers={[]}
        {...props}
      />
    </BibliotecaThemeProvider>,
  )
}

describe("AgentStatusStrip — códigos de tarefa/subtarefa por agente", () => {
  it("exibe o código da tarefa quando o Analista está ativo", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: true, model: "gpt-5.6-luna", taskId: "886", subtaskId: 905, phase: "executing" },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: false, model: null, taskId: null, subtaskId: null, phase: null },
      ],
    })

    const code = screen.getByTestId("agent-task-code-analyst")
    expect(code).toBeInTheDocument()
    expect(code).toHaveTextContent("#886")
    expect(code).toHaveTextContent("· S905")
  })

  it("exibe apenas o taskId quando não há subtaskId", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "developer", active: true, model: "qwen3.7-max", taskId: "912", subtaskId: null, phase: "worktree" },
        { role: "manager", active: false, model: null, taskId: null, subtaskId: null, phase: null },
      ],
    })

    const code = screen.getByTestId("agent-task-code-developer")
    expect(code).toBeInTheDocument()
    expect(code).toHaveTextContent("#912")
    expect(code).not.toHaveTextContent("· S")
  })

  it("não exibe código quando o agente está inativo", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: false, model: "gpt-5.6-luna", taskId: "886", subtaskId: null, phase: null },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: false, model: null, taskId: null, subtaskId: null, phase: null },
      ],
    })

    expect(screen.queryByTestId("agent-task-code-analyst")).not.toBeInTheDocument()
    expect(screen.queryByTestId("agent-task-code-developer")).not.toBeInTheDocument()
    expect(screen.queryByTestId("agent-task-code-manager")).not.toBeInTheDocument()
  })

  it("Monitor (manager) exibe código da tarefa quando ativo", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: true, model: "qwen3.8-max", taskId: "770", subtaskId: 1228, phase: "deploying" },
      ],
    })

    const code = screen.getByTestId("agent-task-code-manager")
    expect(code).toBeInTheDocument()
    expect(code).toHaveTextContent("#770")
    expect(code).toHaveTextContent("· S1228")
  })
})

describe("AgentStatusStrip — modelo em uso nos cards", () => {
  it("exibe o modelo quando o agente está ativo (working + model visível)", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: true, model: "openai/gpt-5.6-luna", taskId: "886", subtaskId: 905, phase: "executing" },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: false, model: null, taskId: null, subtaskId: null, phase: null },
      ],
    })

    const model = screen.getByTestId("agent-model-analyst")
    expect(model).toBeInTheDocument()
    expect(model).toHaveTextContent("openai/gpt-5.6-luna")
    expect(model).toHaveAttribute("title", "openai/gpt-5.6-luna")
    // o código da tarefa/subtarefa continua exibido junto
    expect(screen.getByTestId("agent-task-code-analyst")).toHaveTextContent("#886 · S905")
  })

  it.each([
    ["analyst"],
    ["developer"],
    ["manager"],
  ] as const)("exibe o modelo no card do %s ativo", (role) => {
    renderStrip({
      workers: [
        { role: "analyst", active: role === "analyst", model: role === "analyst" ? "model-analyst" : null, taskId: role === "analyst" ? "1" : null, subtaskId: null, phase: "executing" },
        { role: "developer", active: role === "developer", model: role === "developer" ? "model-dev" : null, taskId: role === "developer" ? "2" : null, subtaskId: null, phase: "worktree" },
        { role: "manager", active: role === "manager", model: role === "manager" ? "model-mgr" : null, taskId: role === "manager" ? "3" : null, subtaskId: null, phase: "deploying" },
      ],
    })

    const model = screen.getByTestId(`agent-model-${role}`)
    expect(model).toBeInTheDocument()
    expect(model).toHaveTextContent(`model-${role === "analyst" ? "analyst" : role === "developer" ? "dev" : "mgr"}`)
  })

  it("agente ativo sem modelo conhecido mantém tarefa/subtarefa e não exibe 'Inativo'", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: true, model: null, taskId: "886", subtaskId: 905, phase: "executing" },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: false, model: null, taskId: null, subtaskId: null, phase: null },
      ],
    })

    expect(screen.queryByTestId("agent-model-analyst")).not.toBeInTheDocument()
    expect(screen.getByTestId("agent-task-code-analyst")).toHaveTextContent("#886 · S905")
    expect(screen.getByTestId("agent-status-analyst")).not.toHaveTextContent("Inativo")
  })

  it("agente inativo com modelo conhecido continua exibindo o modelo", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: false, model: "gpt-5.6-luna", taskId: null, subtaskId: null, phase: null },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: false, model: null, taskId: null, subtaskId: null, phase: null },
      ],
    })

    expect(screen.getByTestId("agent-status-analyst")).toHaveTextContent("gpt-5.6-luna")
    expect(screen.getByTestId("agent-status-analyst")).not.toHaveTextContent("Inativo")
  })

  it("agente inativo sem modelo continua exibindo 'Inativo'", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: false, model: null, taskId: null, subtaskId: null, phase: null },
      ],
    })

    expect(screen.getByTestId("agent-status-analyst")).toHaveTextContent("Inativo")
  })
})

describe("AgentStatusStrip — card Pós Deploy (task-p2-1397/2491)", () => {
  it("renderiza o card 'Pós Deploy' ao lado dos demais, com layout consistente", () => {
    renderStrip()

    const strip = screen.getByTestId("agent-status-strip")
    // Presente na mesma faixa dos três cards existentes.
    expect(screen.getByTestId("agent-status-analyst")).toBeInTheDocument()
    expect(screen.getByTestId("agent-status-developer")).toBeInTheDocument()
    expect(screen.getByTestId("agent-status-manager")).toBeInTheDocument()
    const postdeploy = screen.getByTestId("agent-status-postdeploy")
    expect(postdeploy).toBeInTheDocument()
    expect(strip).toContainElement(postdeploy)
    // Mesmo token de raio dos cards de agente (COCKPIT_AGENT_PANEL.cardRadius) —
    // valor vivo importado do módulo de tokens, sem hardcode no teste.
    expect(COCKPIT_AGENT_PANEL.cardRadius).toBeGreaterThan(0)
    expect(postdeploy).toHaveStyle({ borderRadius: `${COCKPIT_AGENT_PANEL.cardRadius}px` })
  })

  it("estado vazio normal exibe 'sem tarefas pendentes'", () => {
    renderStrip({ postDeploy: null })

    const idle = screen.getByTestId("postdeploy-idle-message")
    expect(idle).toHaveTextContent("sem tarefas pendentes")
    expect(screen.queryByTestId("postdeploy-waiting-message")).not.toBeInTheDocument()
  })

  it("payload ausente (undefined) degrada para o estado vazio normal", () => {
    renderStrip()
    expect(screen.getByTestId("postdeploy-idle-message")).toHaveTextContent("sem tarefas pendentes")
  })

  it("state idle explícito do payload também exibe 'sem tarefas pendentes'", () => {
    renderStrip({ postDeploy: { state: "idle", taskId: null } })
    expect(screen.getByTestId("postdeploy-idle-message")).toHaveTextContent("sem tarefas pendentes")
  })

  it("working exibe a tarefa corrente em verificação", () => {
    renderStrip({ postDeploy: { state: "working", taskId: "1397", batchId: "b-1", titulo: "Mapa de Agentes - Feedback" } })

    const card = screen.getByTestId("agent-status-postdeploy")
    expect(card).toHaveAttribute("data-state", "working")
    const code = screen.getByTestId("agent-task-code-postdeploy")
    expect(code).toBeInTheDocument()
    expect(code).toHaveTextContent("#1397")
    // Estado normal (não chamativo): sem a frase de espera.
    expect(screen.queryByTestId("postdeploy-waiting-message")).not.toBeInTheDocument()
  })

  it("waiting_motor exibe cor chamativa + a próxima tarefa + a frase EXATA 'aguardando repouso do motor'", () => {
    renderStrip({ postDeploy: { state: "waiting_motor", taskId: "1401", batchId: "b-2", titulo: "Outra tarefa" } })

    const card = screen.getByTestId("agent-status-postdeploy")
    expect(card).toHaveAttribute("data-state", "waiting_motor")
    // Cor chamativa derivada do token COCKPIT_AGENT_PANEL.postDeployWaiting.
    expect(card).toHaveStyle({ borderColor: "#FFB300", backgroundColor: "rgba(255, 179, 0, 0.16)" })
    // A PRÓXIMA tarefa visível no card.
    expect(screen.getByTestId("agent-task-code-postdeploy")).toHaveTextContent("#1401")
    // Frase exata exigida pelo critério de aceite.
    const waiting = screen.getByTestId("postdeploy-waiting-message")
    expect(waiting.textContent).toBe("aguardando repouso do motor")
  })

  it("label acessível (aria-label) descreve o estado de espera e a próxima tarefa", () => {
    renderStrip({ postDeploy: { state: "waiting_motor", taskId: "1401" } })

    const label = screen.getByTestId("agent-status-postdeploy").getAttribute("aria-label") ?? ""
    expect(label.startsWith("Pós Deploy — ")).toBe(true)
    expect(label).toContain("aguardando repouso do motor")
    // A próxima tarefa é citada no rótulo acessível.
    expect(label).toMatch(/tarefa\s+1401|#1401/)
  })

  it("reflete transições início/fim/pausa via payload — sem estado local que envelheça", () => {
    const view = render(
      <BibliotecaThemeProvider>
        <AgentStatusStrip motorActive motorIsRunning={false} motorActivity={null} workers={[]} postDeploy={{ state: "working", taskId: "900" }} />
      </BibliotecaThemeProvider>,
    )
    // working → waiting_motor (pausa pelo yield do motor): muda cor + frase.
    view.rerender(
      <BibliotecaThemeProvider>
        <AgentStatusStrip motorActive motorIsRunning={true} motorActivity={null} workers={[]} postDeploy={{ state: "waiting_motor", taskId: "901" }} />
      </BibliotecaThemeProvider>,
    )
    expect(screen.getByTestId("agent-status-postdeploy")).toHaveAttribute("data-state", "waiting_motor")
    expect(screen.getByTestId("postdeploy-waiting-message")).toHaveTextContent("aguardando repouso do motor")
    expect(screen.getByTestId("agent-task-code-postdeploy")).toHaveTextContent("#901")

    // waiting_motor → idle (fim da pendência): some a espera, volta o vazio normal.
    view.rerender(
      <BibliotecaThemeProvider>
        <AgentStatusStrip motorActive motorIsRunning={false} motorActivity={null} workers={[]} postDeploy={{ state: "idle", taskId: null }} />
      </BibliotecaThemeProvider>,
    )
    expect(screen.getByTestId("agent-status-postdeploy")).toHaveAttribute("data-state", "idle")
    expect(screen.queryByTestId("postdeploy-waiting-message")).not.toBeInTheDocument()
    expect(screen.getByTestId("postdeploy-idle-message")).toHaveTextContent("sem tarefas pendentes")
  })
})

describe("AgentStatusStrip — Motor: leva de deploy", () => {
  it("exibe múltiplos taskIds como chips quando o motor está em deploy", () => {
    renderStrip({
      motorActive: true,
      motorIsRunning: true,
      motorActivity: {
        kind: "deploying",
        message: "fazendo deploy das tarefas 886, 912",
        taskIds: ["886", "912"],
      },
      workers: [],
    })

    expect(screen.getByTestId("motor-deploy-task-886")).toBeInTheDocument()
    expect(screen.getByTestId("motor-deploy-task-886")).toHaveTextContent("#886")
    expect(screen.getByTestId("motor-deploy-task-912")).toBeInTheDocument()
    expect(screen.getByTestId("motor-deploy-task-912")).toHaveTextContent("#912")
  })

  it("não exibe chips de taskId quando o motor está ocioso", () => {
    renderStrip({
      motorActive: true,
      motorIsRunning: false,
      motorActivity: null,
      workers: [],
    })

    expect(screen.queryByTestId("motor-deploy-task-886")).not.toBeInTheDocument()
    expect(screen.queryByTestId("motor-deploy-task-912")).not.toBeInTheDocument()
  })

  it("exibe chips de taskId quando o motor está executando", () => {
    renderStrip({
      motorActive: true,
      motorIsRunning: true,
      motorActivity: {
        kind: "executing",
        message: "motor executando tarefa 886",
        taskIds: ["886"],
      },
      workers: [],
    })

    expect(screen.getByTestId("motor-executing-task-886")).toBeInTheDocument()
  })

  it("exibe 'Motor pausado' quando motorActive é false", () => {
    renderStrip({
      motorActive: false,
      motorIsRunning: false,
      motorActivity: null,
      workers: [],
    })

    expect(screen.getByTestId("motor-state-box")).toHaveTextContent("Motor pausado")
  })

  it.each([
    ["deploying", "Realizando deploy"],
    ["worktree", "Criando worktree"],
    ["git", "Realizando operações git"],
    ["testing", "Testando trabalho do desenvolvedor"],
    ["executing", "Executando tarefa"],
  ] as const)("exibe o rótulo específico para %s", (kind, label) => {
    renderStrip({
      motorIsRunning: true,
      motorActivity: { kind, message: "atividade", taskIds: ["909"] },
    })

    expect(screen.getByTestId("motor-state-box")).toHaveTextContent(label)
  })
})
