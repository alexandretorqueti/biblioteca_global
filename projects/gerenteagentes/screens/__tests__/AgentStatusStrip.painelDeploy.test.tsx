// @vitest-environment jsdom
/**
 * Subtarefa 2390 — Painel de agentes: pulso contido, truncate com reticências
 * e faixa de deploy com nome completo.
 *
 * Valida:
 * - O contêiner do painel (`agent-status-strip`) tem overflow hidden e padding
 *   interno de 20px (pulso verde do Monitor não vaza para fora da borda).
 * - O nome da tarefa no card do agente é truncado por ellipsis (nowrap +
 *   overflow hidden + text-overflow ellipsis + min-width:0 no flex) e o title
 *   traz o nome completo.
 * - A faixa de deploy (`agent-deploy-banner`) fica abaixo dos cards e exibe o
 *   nome COMPLETO da tarefa em deploy (slug monoespaçado, sem truncamento) e a
 *   descrição legível.
 * - Os estados Analista/Desenvolvedor/Monitor (idle/working/deploying) seguem
 *   com os mesmos dados (sem mudança de API).
 */
import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import AgentStatusStrip from "../AgentStatusStrip"

const SLUG = "gate-rework-dedupe-por-diff-do-worktree-1"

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

describe("AgentStatusStrip — painel de agentes (2390)", () => {
  it("contém o pulso: contêiner do painel tem overflow hidden e padding de 20px", () => {
    renderStrip()

    const strip = screen.getByTestId("agent-status-strip")
    expect(strip).toHaveStyle({ overflow: "hidden", padding: "20px" })
  })

  it("trunca o nome longo da tarefa com reticências e expõe o nome completo no title", () => {
    renderStrip({
      workers: [
        { role: "analyst", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: true, model: "qwen3.8-max", taskId: SLUG, subtaskId: 1228, phase: "deploying" },
      ],
    })

    const card = screen.getByTestId("agent-status-manager")
    expect(card).toHaveStyle({ minWidth: "0px" })

    const code = screen.getByTestId("agent-task-code-manager")
    expect(code).toHaveTextContent(`#${SLUG}`)
    expect(code).toHaveStyle({
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    })
    // title sempre com o texto completo (o CSS é quem corta visualmente)
    expect(code).toHaveAttribute("title", `#${SLUG} · S1228`)
  })

  it("exibe a faixa de deploy abaixo dos cards com o nome completo e a descrição", () => {
    renderStrip({
      motorActive: true,
      motorIsRunning: true,
      motorActivity: {
        kind: "deploying",
        message: `fazendo deploy das tarefas ${SLUG}`,
        taskIds: [SLUG],
      },
      workers: [
        { role: "analyst", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: true, model: "qwen3.8-max", taskId: SLUG, subtaskId: 1228, phase: "deploying" },
      ],
    })

    const banner = screen.getByTestId("agent-deploy-banner")
    expect(banner).toHaveTextContent("Realizando deploy")
    expect(banner).toHaveTextContent(`Fazendo deploy das tarefas ${SLUG}`)

    const slug = screen.getByTestId(`motor-deploy-task-${SLUG}`)
    expect(slug).toHaveTextContent(`#${SLUG}`)
    // nome completo na faixa: não usa ellipsis
    expect(slug).not.toHaveStyle({ textOverflow: "ellipsis" })
    expect(slug).toHaveStyle({ whiteSpace: "normal" })
    expect(slug).toHaveAttribute("title", `#${SLUG}`)
  })

  it("não exibe faixa de deploy fora de deploying e mantém os chips inline nos demais kinds", () => {
    renderStrip({
      motorActive: true,
      motorIsRunning: true,
      motorActivity: { kind: "executing", message: "motor executando tarefa 886", taskIds: ["886"] },
    })

    expect(screen.queryByTestId("agent-deploy-banner")).not.toBeInTheDocument()
    expect(screen.getByTestId("motor-executing-task-886")).toHaveTextContent("#886")
    expect(screen.getByTestId("motor-state-box")).toHaveTextContent("Executando tarefa")
  })

  it("mantém os estados Analista/Desenvolvedor/Monitor (idle/working/deploying)", () => {
    renderStrip({
      motorIsRunning: true,
      motorActivity: { kind: "deploying", message: "fazendo deploy das tarefas 770", taskIds: ["770"] },
      workers: [
        { role: "analyst", active: true, model: "gpt-5.6-luna", taskId: "886", subtaskId: 905, phase: "executing" },
        { role: "developer", active: false, model: null, taskId: null, subtaskId: null, phase: null },
        { role: "manager", active: true, model: "qwen3.8-max", taskId: "770", subtaskId: 1228, phase: "deploying" },
      ],
    })

    expect(screen.getByTestId("agent-status-analyst")).toHaveTextContent("Analista")
    expect(screen.getByTestId("agent-status-analyst")).toHaveTextContent("#886 · S905")
    expect(screen.getByTestId("agent-status-developer")).toHaveTextContent("Inativo")
    expect(screen.getByTestId("agent-status-manager")).toHaveTextContent("Monitor")
    expect(screen.getByTestId("agent-status-manager")).toHaveTextContent("#770 · S1228")
    expect(screen.getByTestId("motor-state-box")).toHaveTextContent("Realizando deploy")
    expect(screen.getByTestId("agent-deploy-banner")).toHaveTextContent("Fazendo deploy das tarefas 770")
  })
})
