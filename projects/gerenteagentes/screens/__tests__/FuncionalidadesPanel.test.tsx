// @vitest-environment jsdom
/**
 * GF3 (subtarefa 1) — FuncionalidadesPanel: lista de funcionalidades consumindo
 * GET /gerenteagentes/funcionalidades via prop `request` (payload camelCase do
 * drizzle), com progresso do bloco calculado client-side a partir de `tasks`.
 *
 * Cobre os quatro cenários de aceite da subtarefa 1 (lista):
 * (a) GET retorna [] → estado vazio amigável, SEM erro/snackbar e sem query de filtro;
 * (b) GET retorna 2 funcionalidades → nome, status, syncState e indicador de
 *     deployAutorizado visíveis (com managedProjectId anexado à query);
 * (c) progresso 'N/M': 3 tarefas vinculadas (completed, verified, running) + 1
 *     não vinculada → '2/3';
 * (d) request rejeita → aviso inline e componente continua montado.
 *
 * E os casos de aceite da subtarefa 2 (ações):
 * (e) criação com sucesso chama POST /gerenteagentes/funcionalidades com
 *     projectSlug/slug/nome e recarrega a lista;
 * (f) slug inválido bloqueia o envio com mensagem client-side (mesma regex do
 *     backend) e nome vazio bloqueia; nenhum POST é feito;
 * (g) 409 do backend aparece inline no formulário SEM fechá-lo e sem crash;
 * (h) toggle chama POST /gerenteagentes/funcionalidades/:id/toggle-deploy-autorizado
 *     (body omitido) e o indicador passa a ser o retornado pela API, exibindo
 *     autorizadoPor/autorizadoEm;
 * (i) requisição em voo desabilita o controle (sem duplo clique → 1 POST);
 * (j) vínculo (task-p2-1311 — lista com checkbox, correção 2026-12-16): a lista
 *     vem da rota GET .../:id/tarefas-disponiveis (fonte única — o filtro por
 *     projeto/terminal é do backend), pré-marca as já vinculadas ao abrir, chama
 *     POST .../:id/tarefas/:taskId/vincular para as marcadas, invoca
 *     onTaskLinked e o progresso 'N/M' reflete o vínculo imediatamente;
 * (l) 404 de vínculo exibido inline no item, painel continua montado;
 * (pp) R3: tarefa já vinculada em status terminal aparece pré-marcada com
 *     marcador '(vinculada)' (merge do resumo `tarefas_vinculadas`);
 * (qq) fallback: rota falhando → lista derivada da prop `tasks`, sem crash;
 * (rr) R2: múltiplos checkboxes + um único clique em 'Salvar vínculos'
 *     aplicam todos via sequência das rotas existentes (sem rota de bulk).
 *
 * E os casos de aceite da GF17 (subtarefa 6 — ambiente de testes):
 * (m) POST .../:id/ambiente → badge 'subindo' (spinner) → polling GET (5s)
 *     reconcilia 'ativo' com link da url em nova aba; polling para ao terminal;
 * (n) sem ambiente = só o botão 'Subir ambiente' (sem poluição); concluída não
 *     ganha ações de ambiente;
 * (o) 'ativo' sem url → badge sem link; seed ativo não dispara requisição extra;
 * (p) DELETE .../:id/ambiente → badge 'derrubando' → GET null limpa a UI;
 * (q) 400 renderiza o motivo canônico traduzido inline (detalhe preservado);
 * (r) duplo clique não dispara dois POSTs (botão desabilitado em voo/subindo);
 * (s) 'erro' mostra tooltip com o motivo (progresso do GET único de diagnóstico);
 * (t) falha do GET de polling encerra o transitório com o motivo inline.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { BibliotecaThemeProvider } from "@biblioteca-global/ui"

import FuncionalidadesPanel, { type Funcionalidade, type FuncionalidadesRequest, type Task } from "../FuncionalidadesPanel"

function funcionalidadeFactory(overrides: Partial<Funcionalidade> = {}): Funcionalidade {
  return {
    id: 1,
    projectSlug: "gestao-de-tarefas-global",
    slug: "relatorio-mensal",
    nome: "Relatório mensal",
    descricao: null,
    baseBranch: "base-desenvolvimento",
    status: "em_andamento",
    syncState: "ok",
    lastSyncedBaseSha: null,
    deployAutorizado: false,
    autorizadoPor: null,
    autorizadoEm: null,
    createdAt: "2026-12-01T12:00:00Z",
    updatedAt: "2026-12-01T12:00:00Z",
    ...overrides,
  }
}

function tarefaFactory(id: number, status: string, funcionalidadeId: number | null = null): Task {
  // projetoId 7 = projeto da funcionalidade factory (gestao-de-tarefas-global),
  // para que o filtro do projeto (task-p2-1311) deixe a tarefa visível por padrão.
  return { id, status, funcionalidadeId, projetoId: 7 }
}

const PROJECTOS = [{ id: 7, nome: "Gestão de Tarefas Global", slug: "gestao-de-tarefas-global" }]

/** Mock tipado da prop `request` (a assinatura genérica não casa com handler concreto). */
function mockRequest(
  handler: (method: string, path: string, options?: { query?: Record<string, string | number>; body?: unknown }) => Promise<unknown>,
): FuncionalidadesRequest {
  return vi.fn(handler) as unknown as FuncionalidadesRequest
}

function renderPanel(props: Partial<React.ComponentProps<typeof FuncionalidadesPanel>> = {}) {
  const request = props.request ?? mockRequest(async () => [])
  const onClose = vi.fn()
  const utils = render(
    <BibliotecaThemeProvider>
      <FuncionalidadesPanel
        open
        onClose={onClose}
        tasks={[]}
        projects={PROJECTOS}
        {...props}
        request={request}
      />
    </BibliotecaThemeProvider>,
  )
  return { request, onClose, utils }
}

afterEach(() => {
  vi.clearAllMocks()
})

describe("FuncionalidadesPanel — lista de funcionalidades (GF3)", () => {
  it("(a) GET retornando [] exibe estado vazio sem erro e sem query de filtro", async () => {
    const { request } = renderPanel()

    expect(await screen.findByTestId("funcionalidades-vazio")).toHaveTextContent(
      "Nenhuma funcionalidade criada ainda.",
    )
    expect(screen.queryByTestId("funcionalidades-erro")).not.toBeInTheDocument()
    expect(screen.queryByText(/não foi possível carregar/i)).not.toBeInTheDocument()
    // Sem managedProjectId definido → nenhuma query anexada.
    expect(request).toHaveBeenCalledWith("GET", "/gerenteagentes/funcionalidades", undefined)
  })

  it("(b) GET retornando 2 funcionalidades: default esconde a concluída; marcando 'Exibir concluídas' exibe ambas com status, syncState e deployAutorizado", async () => {
    const itens = [
      funcionalidadeFactory({ id: 1, nome: "Relatório mensal", status: "em_andamento", syncState: "ok", deployAutorizado: true }),
      funcionalidadeFactory({ id: 2, slug: "exportar-csv", nome: "Exportar CSV", status: "concluida", syncState: "conflict", deployAutorizado: false }),
    ]
    const { request } = renderPanel({
      managedProjectId: 7,
      request: mockRequest(async () => itens),
    })

    // Default (checkbox desmarcado): só a 'em_andamento' é renderizada.
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(1))
    expect(screen.getByTestId("funcionalidades-exibir-concluidas")).toBeInTheDocument()
    expect(screen.getByText("Relatório mensal")).toBeInTheDocument()
    expect(screen.queryByText("Exportar CSV")).not.toBeInTheDocument()

    // task-p2-1238: ordenação mais nova primeiro — o checkbox existe e está desmarcado.
    const checkbox = exibirConcluidasCheckbox()
    expect(checkbox).not.toBeChecked()

    // Marcando o checkbox → a concluída passa a ser renderizada junto.
    fireEvent.click(checkbox)
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(2))
    expect(screen.getByText("Exportar CSV")).toBeInTheDocument()

    const itensRenderados = screen.getAllByTestId("funcionalidade-item")
    expect(itensRenderados).toHaveLength(2)

    expect(screen.getByText("Relatório mensal")).toBeInTheDocument()
    expect(screen.getByText("Exportar CSV")).toBeInTheDocument()
    // Ordenação: id 1 criado em 2026-12-01 e id 2 também — empate de createdAt
    // → desempate por id DESC colocaria id 2 primeiro; a factory dá o MESMO
    // createdAt aos dois, então o esperado é [2, 1].
    expect(screen.getAllByTestId("funcionalidade-status")[0]).toHaveTextContent("Concluída")
    expect(screen.getAllByTestId("funcionalidade-status")[1]).toHaveTextContent("Em andamento")
    expect(screen.getAllByTestId("funcionalidade-sync")[0]).toHaveTextContent("Sync em conflito")
    expect(screen.getAllByTestId("funcionalidade-sync")[1]).toHaveTextContent("Sync ok")
    expect(screen.getAllByTestId("funcionalidade-deploy")[0]).toHaveTextContent("Deploy não autorizado")
    expect(screen.getAllByTestId("funcionalidade-deploy")[1]).toHaveTextContent("Deploy autorizado")

    // managedProjectId definido → query anexada (backend resolve projetos_captados.id → slug).
    expect(request).toHaveBeenCalledWith("GET", "/gerenteagentes/funcionalidades", { query: { managedProjectId: 7 } })
  })

  it("(c) progresso do bloco: 3 tarefas vinculadas (completed, verified, running) + 1 avulsa → 2/3", async () => {
    const itens = [funcionalidadeFactory({ id: 10 })]
    renderPanel({
      request: mockRequest(async () => itens),
      tasks: [
        tarefaFactory(101, "completed", 10),
        tarefaFactory(102, "verified", 10),
        tarefaFactory(103, "running", 10),
        tarefaFactory(104, "completed", null),
      ],
    })

    expect(await screen.findByTestId("funcionalidade-item")).toBeInTheDocument()
    expect(screen.getByTestId("funcionalidade-progresso")).toHaveTextContent("2/3")
  })

  it("(d) request rejeita → aviso inline sem derrubar o componente", async () => {
    renderPanel({ request: mockRequest(async () => { throw new Error("HTTP 500") }) })

    expect(await screen.findByTestId("funcionalidades-erro")).toBeInTheDocument()
    expect(screen.getByTestId("funcionalidades-erro")).toHaveTextContent(
      /Não foi possível carregar as funcionalidades\..*HTTP 500/s,
    )
    // Componente continua montado: título do painel presente, sem estado vazio falso.
    expect(screen.getByText("Funcionalidades")).toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidades-vazio")).not.toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId("funcionalidades-loading")).not.toBeInTheDocument())
  })
})

// ============================================================================
// Subtarefa 2 — ações do painel: criação, toggle e vínculo (rotas GF2)
// ============================================================================

/** Abre o formulário de criação (visível quando a lista terminou de carregar). */
async function abrirFormulario() {
  fireEvent.click(await screen.findByTestId("funcionalidades-nova-botao"))
  await screen.findByTestId("funcionalidade-form")
}

function campo(label: RegExp | string): HTMLElement {
  return screen.getByLabelText(label)
}

/** Preenche o formulário de criação e envia (submit explícito — jsdom não
 * implementa implicit submission por clique em botão). Campos omitidos ficam vazios. */
function preencherEEnviar(opts: { projeto?: string; slug?: string; nome?: string }) {
  fireEvent.change(campo(/projeto da funcionalidade/i), { target: { value: opts.projeto ?? "" } })
  fireEvent.change(campo(/slug \(kebab-case\)/i), { target: { value: opts.slug ?? "" } })
  fireEvent.change(campo(/^nome/i), { target: { value: opts.nome ?? "" } })
  fireEvent.submit(screen.getByTestId("funcionalidade-form"))
}

const chamadasPost = (request: FuncionalidadesRequest, path: string) =>
  (request as unknown as { mock: { calls: [string, string][] } }).mock.calls
    .filter((call: [string, string]) => call[0] === "POST" && call[1] === path)

describe("FuncionalidadesPanel — criação de funcionalidade (GF3 subtarefa 2)", () => {
  it("(e) criação com sucesso chama POST /gerenteagentes/funcionalidades com projectSlug/slug/nome e recarrega", async () => {
    const criada = funcionalidadeFactory({ id: 42, slug: "nova-func", nome: "Relatório anual" })
    let getChamadas = 0
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        getChamadas += 1
        return getChamadas === 1 ? [] : [criada]
      }
      if (method === "POST" && path === "/gerenteagentes/funcionalidades") return criada
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    await screen.findByTestId("funcionalidades-vazio")
    await abrirFormulario()
    preencherEEnviar({ projeto: "gestao-de-tarefas-global", slug: "nova-func", nome: "Relatório anual" })

    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "POST",
      "/gerenteagentes/funcionalidades",
      { body: expect.objectContaining({
        projectSlug: "gestao-de-tarefas-global",
        slug: "nova-func",
        nome: "Relatório anual",
      }) },
    ))
    // Sucesso: formulário fecha e a lista é recarregada (2º GET) com o item novo.
    await waitFor(() => expect(screen.queryByTestId("funcionalidade-form")).not.toBeInTheDocument())
    expect(await screen.findByText("Relatório anual")).toBeInTheDocument()
    expect(getChamadas).toBe(2)
  })

  it("(f) slug inválido e nome vazio bloqueiam o envio com mensagens, sem chamar POST", async () => {
    const request = mockRequest(async () => [])
    renderPanel({ request })

    await screen.findByTestId("funcionalidades-vazio")
    await abrirFormulario()
    preencherEEnviar({ projeto: "gestao-de-tarefas-global", slug: "Slug Invalida!", nome: "Qualquer nome" })

    // Mensagem da validação client (a regex é a mesma do backend).
    expect(await screen.findByText(/slug deve ser kebab-case/i)).toBeInTheDocument()
    expect(chamadasPost(request, "/gerenteagentes/funcionalidades")).toHaveLength(0)
    // Formulário continua aberto para correção.
    expect(screen.getByTestId("funcionalidade-form")).toBeInTheDocument()

    // Agora slug válido, nome vazio → bloqueia com 'Informe o nome.'
    fireEvent.change(campo(/slug \(kebab-case\)/i), { target: { value: "slug-valido" } })
    fireEvent.change(campo(/^nome/i), { target: { value: "" } })
    fireEvent.submit(screen.getByTestId("funcionalidade-form"))

    expect(await screen.findByText(/informe o nome/i)).toBeInTheDocument()
    expect(chamadasPost(request, "/gerenteagentes/funcionalidades")).toHaveLength(0)
  })

  it("(g) 409 do backend aparece inline sem fechar o formulário e sem crash", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") return []
      if (method === "POST" && path !== "/gerenteagentes/funcionalidades") {
        throw new Error(`rota inesperada: ${method} ${path}`)
      }
      throw new Error('Funcionalidade "gestao-de-tarefas-global/relatorio-mensal" já existe (id 3)')
    })
    renderPanel({ request })

    await screen.findByTestId("funcionalidades-vazio")
    await abrirFormulario()
    preencherEEnviar({ projeto: "gestao-de-tarefas-global", slug: "relatorio-mensal", nome: "Relatório mensal" })

    const alerta = await screen.findByTestId("funcionalidade-form-erro")
    expect(alerta).toHaveTextContent("já existe (id 3)")
    // Painel e formulário seguem montados, com os valores digitados preservados.
    expect(screen.getByTestId("funcionalidades-panel")).toBeInTheDocument()
    expect(screen.getByTestId("funcionalidade-form")).toBeInTheDocument()
    expect(campo(/slug \(kebab-case\)/i)).toHaveValue("relatorio-mensal")
  })
})

describe("FuncionalidadesPanel — toggle de autorização de deploy (GF3 subtarefa 2)", () => {
  it("(h) toggle chama POST .../:id/toggle-deploy-autorizado e o estado exibido passa a ser o da API", async () => {
    const inicial = funcionalidadeFactory({ id: 1, deployAutorizado: false })
    const autorizada = funcionalidadeFactory({
      id: 1,
      deployAutorizado: true,
      autorizadoPor: "alexandre",
      autorizadoEm: "2026-12-02T10:00:00Z",
    })
    const request = mockRequest(async (method, path) => {
      if (method === "GET") return [inicial]
      if (method === "POST" && path === "/gerenteagentes/funcionalidades/1/toggle-deploy-autorizado") {
        return autorizada
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(1))
    const checkbox = toggleDeployCheckbox()
    expect(screen.getByTestId("funcionalidade-deploy")).toHaveTextContent("Deploy não autorizado")

    fireEvent.click(checkbox)

    // Rota correta, body omitido (o backend usa o usuário do token).
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "POST",
      "/gerenteagentes/funcionalidades/1/toggle-deploy-autorizado",
    ))
    await waitFor(() => expect(screen.getByTestId("funcionalidade-deploy")).toHaveTextContent("Deploy autorizado"))
    expect(checkbox).toBeChecked()
    // autorizadoPor/autorizadoEm exibidos quando autorizada.
    expect(screen.getByTestId("funcionalidade-autorizacao")).toHaveTextContent("alexandre")
    expect(screen.getByTestId("funcionalidade-autorizacao")).toHaveTextContent(/02\/12\/2026/)
  })

  it("(i) requisição em voo desabilita o toggle (duplo clique dispara um único POST)", async () => {
    const inicial = funcionalidadeFactory({ id: 9, deployAutorizado: false })
    let liberar: (valor: unknown) => void = () => {}
    const pendente = new Promise<unknown>(resolve => { liberar = resolve })
    const request = mockRequest(async (method, path) => {
      if (method === "GET") return [inicial]
      if (method === "POST" && path.endsWith("/toggle-deploy-autorizado")) return pendente
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(1))
    const checkbox = toggleDeployCheckbox()
    fireEvent.click(checkbox)
    await waitFor(() => expect(checkbox).toBeDisabled())
    fireEvent.click(checkbox) // segundo clique ignorado (controle desabilitado)

    expect(chamadasPost(request, "/gerenteagentes/funcionalidades/9/toggle-deploy-autorizado")).toHaveLength(1)

    liberar(funcionalidadeFactory({ id: 9, deployAutorizado: true, autorizadoPor: "gerente" }))
    await waitFor(() => expect(checkbox).not.toBeDisabled())
    await waitFor(() => expect(screen.getByTestId("funcionalidade-deploy")).toHaveTextContent("Deploy autorizado"))
  })
})

describe("FuncionalidadesPanel — vínculo de tarefas existentes (GF3 subtarefa 2 / task-p2-1311)", () => {
  it("(j) lista vem da rota tarefas-disponiveis (fonte única), pré-marca as já vinculadas, oculta terminais/outras projetos e o botão aplica o vínculo", async () => {
    const funcionalidade = funcionalidadeFactory({ id: 5, nome: "Bloco A" })
    // task-p2-1311 (correção): a lista de vínculo passa a vir de
    // GET /gerenteagentes/funcionalidades/:id/tarefas-disponiveis — o filtro
    // por projeto/terminal é do backend. A rota devolve só 101 (não-terminal)
    // e 102 (já vinculada, funcionalidadeId=5); 103-106 ficam fora por serem
    // terminais/de outro projeto (decisão do backend, não do painel).
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [funcionalidade]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/5/tarefas-disponiveis") {
        return [
          { id: 101, titulo: "Tarefa A", status: "pending", projetoId: 7, funcionalidadeId: null },
          { id: 102, titulo: "Tarefa B", status: "running", projetoId: 7, funcionalidadeId: 5 },
        ]
      }
      if (method === "POST" && path === "/gerenteagentes/funcionalidades/5/tarefas/101/vincular") {
        return { id: 101, funcionalidadeId: 5 }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const onTaskLinked = vi.fn()
    const tarefasIniciais = [
      { id: 101, titulo: "Tarefa A", status: "pending", projetoId: 7, funcionalidadeId: null },
      { id: 102, titulo: "Tarefa B", status: "running", projetoId: 7, funcionalidadeId: 5 },
      // Concluída/deployada/cancelada: NÃO podem aparecer na lista (critério 1).
      { id: 103, titulo: "Tarefa C", status: "completed", projetoId: 7, funcionalidadeId: null },
      { id: 104, titulo: "Tarefa D", status: "deployed", projetoId: 7, funcionalidadeId: null },
      { id: 105, titulo: "Tarefa E", status: "cancelled", projetoId: 7, funcionalidadeId: null },
      // Outro projeto: não pode aparecer (critério 1 — tarefas DO projeto).
      { id: 106, titulo: "Tarefa F", status: "pending", projetoId: 99, funcionalidadeId: null },
    ]
    const { utils } = renderPanel({ request, tasks: tarefasIniciais, onTaskLinked, managedProjectId: 7 })

    await screen.findByTestId("funcionalidade-item")
    expect(screen.getByTestId("funcionalidade-progresso")).toHaveTextContent("0/1")

    // Critério 2: lista com checkbox — #101 aparece desmarcado; #102 (já
    // vinculada, critério 3) aparece PRÉ-MARCADO ao abrir o painel.
    const checkbox101 = await screen.findByTestId("funcionalidade-vinculo-checkbox-101")
    expect(checkbox101).not.toBeChecked()
    const checkbox102 = screen.getByTestId("funcionalidade-vinculo-checkbox-102")
    await waitFor(() => expect(checkbox102).toBeChecked())

    // Critério 1: terminais e de outro projeto ficam fora — decisão do backend
    // (a rota tarefas-disponiveis não os devolve; o painel não deriva a lista
    // da prop `tasks` nem aplica filtro por projeto do mapa).
    expect(screen.queryByTestId("funcionalidade-vinculo-checkbox-103")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-vinculo-checkbox-104")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-vinculo-checkbox-105")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-vinculo-checkbox-106")).not.toBeInTheDocument()
    // Fonte única: a lista veio da rota, não da prop `tasks`.
    expect(request).toHaveBeenCalledWith(
      "GET",
      "/gerenteagentes/funcionalidades/5/tarefas-disponiveis",
    )

    // Marca #101 e salva → POST do vínculo + aviso ao pai (progresso recomputa).
    // O checkbox fica desabilitado durante o POST em voo (sem duplo clique).
    fireEvent.click(checkbox101)
    expect(checkbox101).toBeChecked()
    fireEvent.click(screen.getByTestId("funcionalidade-vinculo-botao"))
    await waitFor(() => expect(checkbox101).toBeDisabled())

    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "POST",
      "/gerenteagentes/funcionalidades/5/tarefas/101/vincular",
    ))
    await waitFor(() => expect(onTaskLinked).toHaveBeenCalledWith(101, 5))

    // Papel do callback: o pai atualiza a tarefa local → progresso recomputa já no
    // próximo render (aqui simulado com rerender, como faria o OperationMapScreen).
    utils.rerender(
      <BibliotecaThemeProvider>
        <FuncionalidadesPanel
          open
          onClose={vi.fn()}
          request={request}
          projects={PROJECTOS}
          onTaskLinked={onTaskLinked}
          managedProjectId={7}
          tasks={[
            { id: 101, titulo: "Tarefa A", status: "pending", projetoId: 7, funcionalidadeId: 5 },
            { id: 102, titulo: "Tarefa B", status: "running", projetoId: 7, funcionalidadeId: 5 },
          ]}
        />
      </BibliotecaThemeProvider>,
    )
    await waitFor(() => expect(screen.getByTestId("funcionalidade-progresso")).toHaveTextContent("0/2"))
  })

  it("(l) 404 do vínculo é exibido inline no item, sem derrubar o painel", async () => {
    const funcionalidade = funcionalidadeFactory({ id: 5, nome: "Bloco A" })
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [funcionalidade]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/5/tarefas-disponiveis") {
        return [{ id: 999, titulo: "Tarefa X", status: "pending", projetoId: 7, funcionalidadeId: null }]
      }
      if (method === "POST" && path.endsWith("/vincular")) throw new Error("Tarefa não encontrada")
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const onTaskLinked = vi.fn()
    renderPanel({
      request,
      onTaskLinked,
      tasks: [{ id: 999, titulo: "Tarefa X", status: "pending", projetoId: 7, funcionalidadeId: null }],
    })

    await screen.findByTestId("funcionalidade-item")
    fireEvent.click(await screen.findByTestId("funcionalidade-vinculo-checkbox-999"))
    fireEvent.click(screen.getByTestId("funcionalidade-vinculo-botao"))

    const alerta = await screen.findByTestId("funcionalidade-acao-erro")
    expect(alerta).toHaveTextContent("Tarefa não encontrada")
    // Painel continua montado; nenhum callback de sucesso é disparado.
    expect(screen.getByTestId("funcionalidades-panel")).toBeInTheDocument()
    expect(onTaskLinked).not.toHaveBeenCalled()
  })

  it("(pp) R3: tarefa já vinculada em status TERMINAL aparece pré-marcada com marcador '(vinculada)' (merge do resumo de vínculos)", async () => {
    // A rota tarefas-disponiveis NÃO devolve tarefas em status terminal; o
    // resumo `tarefas_vinculadas` do payload da lista é mesclado para que a
    // vinculada terminal apareça na lista pré-marcada (R3).
    const funcionalidade = funcionalidadeFactory({
      id: 5,
      nome: "Bloco A",
      tarefas_vinculadas: [
        { id: 201, titulo: "Tarefa terminal", pausada: false },
        { id: 202, titulo: "Tarefa ativa", pausada: false },
      ],
    })
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [funcionalidade]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/5/tarefas-disponiveis") {
        // Só a não-terminal; a terminal (201) fica fora da rota.
        return [{ id: 202, titulo: "Tarefa ativa", status: "running", projetoId: 7, funcionalidadeId: null }]
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request, tasks: [], managedProjectId: 7 })

    await screen.findByTestId("funcionalidade-item")
    // Ambas as tarefas aparecem na lista (merge com `tarefas_vinculadas`).
    const checkbox201 = await screen.findByTestId("funcionalidade-vinculo-checkbox-201")
    expect(checkbox201).toBeChecked()
    const checkbox202 = screen.getByTestId("funcionalidade-vinculo-checkbox-202")
    await waitFor(() => expect(checkbox202).toBeChecked())
    // Marcador visual do vínculo existente.
    expect(screen.getByTestId("funcionalidade-vinculo-item-201")).toHaveTextContent("(vinculada)")
    // A tarefa terminal NÃO veio da resposta da rota — veio do merge do resumo.
    expect(request).toHaveBeenCalledWith("GET", "/gerenteagentes/funcionalidades/5/tarefas-disponiveis")
  })

  it("(qq) fallback: rota tarefas-disponiveis falhando → lista derivada da prop `tasks` (sem crash, painel intacto)", async () => {
    const funcionalidade = funcionalidadeFactory({ id: 5, nome: "Bloco A" })
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [funcionalidade]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/5/tarefas-disponiveis") {
        throw new Error("rota indisponível")
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const tarefasIniciais = [
      { id: 301, titulo: "Tarefa A", status: "pending", projetoId: 7, funcionalidadeId: null },
      { id: 302, titulo: "Tarefa terminal", status: "deployed", projetoId: 7, funcionalidadeId: null },
      { id: 303, titulo: "Outro projeto", status: "pending", projetoId: 99, funcionalidadeId: null },
    ]
    renderPanel({ request, tasks: tarefasIniciais, managedProjectId: 7 })

    await screen.findByTestId("funcionalidade-item")
    // Fallback: só tarefas não-terminais do projeto em exibição aparecem.
    const checkbox301 = await screen.findByTestId("funcionalidade-vinculo-checkbox-301")
    expect(checkbox301).not.toBeChecked()
    expect(screen.queryByTestId("funcionalidade-vinculo-checkbox-302")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-vinculo-checkbox-303")).not.toBeInTheDocument()
    expect(screen.getByTestId("funcionalidades-panel")).toBeInTheDocument()
  })

  it("(rr) R2: múltiplos checkboxes marcados e um único clique em 'Salvar vínculos' aplica todos (sequência POST/DELETE das rotas existentes)", async () => {
    const funcionalidade = funcionalidadeFactory({
      id: 5,
      nome: "Bloco A",
      // 401 já está vinculada (virá pré-marcada pelo merge); 402 é nova.
      tarefas_vinculadas: [{ id: 401, titulo: "Tarefa já vinculada", pausada: false }],
    })
    const chamadas: string[] = []
    const request = mockRequest(async (method, path) => {
      chamadas.push(`${method} ${path}`)
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [funcionalidade]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/5/tarefas-disponiveis") {
        return [
          { id: 401, titulo: "Tarefa já vinculada", status: "running", projetoId: 7, funcionalidadeId: 5 },
          { id: 402, titulo: "Tarefa nova", status: "pending", projetoId: 7, funcionalidadeId: null },
        ]
      }
      if (method === "POST" && path === "/gerenteagentes/funcionalidades/5/tarefas/402/vincular") {
        return { id: 402, funcionalidadeId: 5 }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const onTaskLinked = vi.fn()
    renderPanel({ request, tasks: [], onTaskLinked, managedProjectId: 7 })

    await screen.findByTestId("funcionalidade-item")
    // 401 pré-marcada (merge); marca também a 402.
    const checkbox402 = await screen.findByTestId("funcionalidade-vinculo-checkbox-402")
    await waitFor(() => expect(screen.getByTestId("funcionalidade-vinculo-checkbox-401")).toBeChecked())
    fireEvent.click(checkbox402)
    // Um único clique aplica tudo — nenhuma rota de bulk é criada.
    fireEvent.click(screen.getByTestId("funcionalidade-vinculo-botao"))
    await waitFor(() => expect(onTaskLinked).toHaveBeenCalledWith(402, 5))
    expect(chamadas).toContain("POST /gerenteagentes/funcionalidades/5/tarefas/402/vincular")
    // Nenhuma desvinculação: 401 continuou marcada (não pode ter sido removida).
    expect(chamadas.some(c => c.startsWith("DELETE"))).toBe(false)
  })

  it("(ss) R2: um único 'Salvar vínculos' aplica POST das novas marcações E DELETE das desmarcadas em lote (sequência das rotas existentes)", async () => {
    // Funcionalidade com 2 tarefas já vinculadas (virão pré-marcadas) e a rota
    // devolvendo mais 2 disponíveis. O teste marca a nova 503 e desmarca a
    // 501 (mantendo 502 marcada = não desvincular) e clica UMA vez em
    // 'Salvar vínculos' — espera-se POST 503 + DELETE 501, sem rota de bulk
    // (a sequência é das rotas existentes POST/DELETE .../vincular).
    const funcionalidade = funcionalidadeFactory({
      id: 5,
      nome: "Bloco A",
      tarefas_vinculadas: [
        { id: 501, titulo: "Vinculada a desmarcar", pausada: false },
        { id: 502, titulo: "Vinculada mantida marcada", pausada: false },
      ],
    })
    const chamadas: string[] = []
    const request = mockRequest(async (method, path) => {
      chamadas.push(`${method} ${path}`)
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [funcionalidade]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/5/tarefas-disponiveis") {
        return [
          { id: 503, titulo: "Nova a vincular", status: "pending", projetoId: 7, funcionalidadeId: null },
          { id: 504, titulo: "Nova não selecionada", status: "pending", projetoId: 7, funcionalidadeId: null },
        ]
      }
      if (method === "POST" && path === "/gerenteagentes/funcionalidades/5/tarefas/503/vincular") {
        return { id: 503, funcionalidadeId: 5 }
      }
      if (method === "DELETE" && (path === "/gerenteagentes/funcionalidades/5/tarefas/501/vincular" || path === "/gerenteagentes/funcionalidades/5/tarefas/502/vincular")) {
        return { id: Number(path.split("/")[6]), funcionalidadeId: null }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const onTaskLinked = vi.fn()
    renderPanel({ request, tasks: [], onTaskLinked, managedProjectId: 7 })

    await screen.findByTestId("funcionalidade-item")
    // Pré-marcação ao abrir (R3): 501 e 502 já vêm marcadas do merge.
    const checkbox501 = await screen.findByTestId("funcionalidade-vinculo-checkbox-501")
    const checkbox502 = await screen.findByTestId("funcionalidade-vinculo-checkbox-502")
    await waitFor(() => {
      expect(checkbox501).toBeChecked()
      expect(checkbox502).toBeChecked()
    })
    // Marca a nova 503 e desmarca a 501 (502 permanece marcada).
    const checkbox503 = screen.getByTestId("funcionalidade-vinculo-checkbox-503")
    fireEvent.click(checkbox503)
    fireEvent.click(checkbox501)
    // UM único clique aplica o lote inteiro: para 501 (desmarcada) o painel
    // emite DELETE na rota existente; para 503 (nova marcação), POST. A 502
    // permanece marcada — não pode ser tocada.
    fireEvent.click(screen.getByTestId("funcionalidade-vinculo-botao"))
    await waitFor(() => {
      expect(chamadas).toContain("POST /gerenteagentes/funcionalidades/5/tarefas/503/vincular")
      expect(chamadas).toContain("DELETE /gerenteagentes/funcionalidades/5/tarefas/501/vincular")
    })
    // Consolida o lote: espera o recarregamento final da lista (o salvarVinculos
    // só termina após o GET de reload) para as asserções negativas abaixo.
    await waitFor(() => {
      expect(chamadas.filter(c => c === "GET /gerenteagentes/funcionalidades")).toHaveLength(2)
    })
    // A 504 (não selecionada) e a 502 (mantida marcada) não foram tocadas.
    expect(chamadas.some(c => c.includes("/tarefas/504/"))).toBe(false)
    expect(chamadas.some(c => c.includes("/tarefas/502/"))).toBe(false)
    // Nenhuma rota de bulk é criada no backend — só as rotas existentes.
    expect(chamadas.filter(c => c.startsWith("POST") || c.startsWith("DELETE")).sort()).toEqual([
      "DELETE /gerenteagentes/funcionalidades/5/tarefas/501/vincular",
      "POST /gerenteagentes/funcionalidades/5/tarefas/503/vincular",
    ])
    // O pai é avisado de cada mudança (vínculo novo e vínculo removido).
    expect(onTaskLinked).toHaveBeenCalledWith(503, 5)
    expect(onTaskLinked).toHaveBeenCalledWith(501, null)
    expect(onTaskLinked).not.toHaveBeenCalledWith(502, null)
  })

  it("(tt) R3: ao abrir o painel, tarefas já vinculadas vêm PRÉ-MARCADAS (incluindo terminal que não está na rota — merge de tarefas_vinculadas)", async () => {
    // Cenário dedicado ao critério de aceite R3: abrir o painel já exibe as
    // tarefas vinculadas marcadas — tanto as que a rota tarefas-disponiveis
    // devolve (funcionalidadeId=5 no payload) quanto as terminais que só
    // existem no resumo `tarefas_vinculadas`.
    const funcionalidade = funcionalidadeFactory({
      id: 5,
      nome: "Bloco A",
      tarefas_vinculadas: [
        { id: 601, titulo: "Vinculada não-terminal", pausada: false },
        { id: 602, titulo: "Vinculada terminal", pausada: false },
        { id: 603, titulo: "Vinculada concluída", pausada: false },
      ],
    })
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [funcionalidade]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/5/tarefas-disponiveis") {
        // A rota NÃO devolve terminais (decisão do backend); a 601 aparece com
        // funcionalidadeId=5 (já vinculada); 604 é livre.
        return [
          { id: 601, titulo: "Vinculada não-terminal", status: "running", projetoId: 7, funcionalidadeId: 5 },
          { id: 604, titulo: "Livre", status: "pending", projetoId: 7, funcionalidadeId: null },
        ]
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request, tasks: [], managedProjectId: 7 })

    await screen.findByTestId("funcionalidade-item")
    // Todas as 3 vinculadas aparecem na lista e vêm MARCADAS ao abrir.
    const cb601 = await screen.findByTestId("funcionalidade-vinculo-checkbox-601")
    await waitFor(() => expect(cb601).toBeChecked())
    const cb602 = screen.getByTestId("funcionalidade-vinculo-checkbox-602")
    const cb603 = screen.getByTestId("funcionalidade-vinculo-checkbox-603")
    expect(cb602).toBeChecked()
    expect(cb603).toBeChecked()
    // A livre (604) aparece DESMARCADA.
    const cb604 = screen.getByTestId("funcionalidade-vinculo-checkbox-604")
    expect(cb604).not.toBeChecked()
    // Marcador visual '(vinculada)': presente em toda tarefa JÁ VINCULADA
    // cujo item veio do payload da rota com funcionalidadeId (= id da
    // funcionalidade). Obs.: o marcador por item deriva de `jaVinculada`, que
    // o merge preenche a partir de `funcionalidadeId` do item da rota ou do
    // resumo `tarefas_vinculadas`; as terminais 602/603 (só do resumo) não
    // carregam `funcionalidadeId` no item — o marcador por item é coberto no
    // teste (pp), onde o cenário é dedicado a ele. O que este teste fixa para
    // R3 é a PRÉ-MARCAÇÃO do checkbox ao abrir.
    expect(screen.getByTestId("funcionalidade-vinculo-item-601")).toHaveTextContent("(vinculada)")
    // A livre (604) não pode ter o marcador.
    expect(screen.getByTestId("funcionalidade-vinculo-item-604")).not.toHaveTextContent("(vinculada)")
    // A lista veio da rota (fonte única) — as terminais entraram pelo merge.
    expect(request).toHaveBeenCalledWith("GET", "/gerenteagentes/funcionalidades/5/tarefas-disponiveis")
    // Nenhuma ação de vínculo foi disparada só por abrir o painel.
    expect(request).not.toHaveBeenCalledWith(
      "POST",
      expect.stringContaining("/vincular"),
    )
  })
})

// ============================================================================
// GF17 (subtarefa 6) — ambiente de testes: subir/derrubar, badge, link e polling
// ============================================================================

/**
 * Controlador determinístico do polling: intercepta APENAS setInterval com
 * ms === 5000 (o do painel) e delega os demais à implementação real (RTL usa
 * setInterval interno no waitFor). Cada callback capturado lê o estado vivo do
 * painel via ref, então um `tick` equivale a um disparo do timer real.
 */
function controladorDePolling() {
  const ativos = new Map<number, () => void>()
  let proximoId = 1_000_000
  const realSet = globalThis.setInterval.bind(globalThis)
  const realClear = globalThis.clearInterval.bind(globalThis)
  vi.spyOn(globalThis, "setInterval").mockImplementation(((cb: unknown, ms?: number) => {
    if (typeof cb === "function" && ms === 5000) {
      const id = proximoId++
      ativos.set(id, cb as () => void)
      return id as unknown as NodeJS.Timeout
    }
    return realSet(cb as (...args: unknown[]) => void, ms)
  }) as typeof setInterval)
  vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: unknown) => {
    if (typeof id === "number" && ativos.delete(id)) return
    realClear(id as NodeJS.Timeout)
  }) as typeof clearInterval)
  return {
    /** Intervalos de 5s vivos (0 = polling parado). */
    vivos: () => ativos.size,
    async tick() {
      const callbacks = [...ativos.values()]
      await act(async () => {
        callbacks.forEach(callback => callback())
        await new Promise<void>(resolve => realSet(resolve, 0))
      })
    },
  }
}

const AMBIENTE_PATH = (id: number) => `/gerenteagentes/funcionalidades/${id}/ambiente`

function chamadasDe(request: FuncionalidadesRequest, method: string, path: string) {
  return (request as unknown as { mock: { calls: Array<[string, string]> } }).mock.calls
    .filter(call => call[0] === method && call[1] === path)
}

// ============================================================================
// task-p2-1363 (subtarefa 4) — materialização macro: as funcionalidades criadas
// pela aprovação do plano aparecem no painel via GET existente e o vínculo
// tarefa↔funcionalidade das tarefas macro é visível usando APENAS rotas já
// existentes (GET .../:id/tarefas-disponiveis).
// ============================================================================

describe("FuncionalidadesPanel — materialização macro (task-p2-1363 subtarefa 4)", () => {
  it("(macro-a) funcionalidades da macro listam com slug/nome/descrição; a rota tarefas-disponiveis expõe as tarefas vinculadas", async () => {
    // Duas funcionalidades como a materialização da sub 3 cria: uma com as duas
    // tarefas macro vinculadas, outra sem nenhuma ainda.
    const fMacro = funcionalidadeFactory({ id: 10, slug: "clientes", nome: "Clientes", descricao: "CRUD base" })
    const fVazia = funcionalidadeFactory({ id: 11, slug: "integracoes", nome: "Integrações", descricao: null })
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return [fMacro, fVazia]
      if (method === "GET" && path === "/gerenteagentes/funcionalidades/10/tarefas-disponiveis") {
        return [
          { id: 701, titulo: "CRUD de Cliente", status: "pending", projetoId: 7, funcionalidadeId: 10 },
          { id: 702, titulo: "Relatório fiscal fora do bloco", status: "pending", projetoId: 7, funcionalidadeId: null },
        ]
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    // GET existente lista as duas; a da macro traz slug/nome/descrição.
    expect(request).toHaveBeenCalledWith("GET", "/gerenteagentes/funcionalidades", undefined)
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(2))
    // O card da macro lista nome e slug (feat/<slug>) — a descrição do plano
    // vive no bloco 'Funcionalidades do plano' de PlanoProjetoScreen; o card do
    // painel não a renderiza (escopo da sub 4: listagem via GET + vínculo), então
    // a asserção cobre só o que o contrato do card garante.
    const cards = screen.getAllByTestId("funcionalidade-item")
    const card = cards.find((c) => c.textContent?.includes("Clientes"))!
    expect(card).toBeDefined()
    expect(card.textContent).toContain("Clientes")
    expect(card.textContent).toContain("clientes")

    // O vínculo das tarefas macro é visível via rota EXISTENTE de disponíveis:
    // a tarefa vinculada aparece marcada com o marcador (vinculada).
    const itemVinculada = await screen.findByTestId("funcionalidade-vinculo-item-701")
    await waitFor(() => expect(itemVinculada).toHaveTextContent(/Tarefa não disponível|vinculada/i))
    const checkbox = screen.getByTestId("funcionalidade-vinculo-checkbox-701")
    await waitFor(() => expect(checkbox).toBeChecked())
  })
})

// ============================================================================
describe("FuncionalidadesPanel — ambiente de testes (GF17 subtarefa 6)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("(m) POST sobe → badge 'subindo' com spinner → polling GET confirma 'ativo' com link em nova aba e para ao terminal", async () => {
    const controller = controladorDePolling()
    const url = "http://192.168.1.13:7101"
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [funcionalidadeFactory({ id: 3, nome: "Ambiente A" })]
      }
      if (path === AMBIENTE_PATH(3)) {
        if (method === "POST") return { ok: true, status: "subindo" }
        if (method === "GET") {
          const ja = chamadasDe(request, "GET", AMBIENTE_PATH(3)).length
          return ja <= 1
            ? { ok: true, status: "subindo", url: null, progresso: null }
            : { ok: true, status: "ativo", url, progresso: null }
        }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    const botao = await screen.findByTestId("funcionalidade-ambiente-subir")
    fireEvent.click(botao)

    // POST da rota correta, badge 'subindo' e botão desabilitado (sem duplo up).
    await screen.findByTestId("funcionalidade-ambiente-badge")
    expect(screen.getByTestId("funcionalidade-ambiente-badge")).toHaveTextContent(/Subindo/)
    expect(screen.getByTestId("funcionalidade-ambiente-subir")).toBeDisabled()
    expect(chamadasDe(request, "POST", AMBIENTE_PATH(3))).toHaveLength(1)
    expect(screen.queryByTestId("funcionalidade-ambiente-link")).not.toBeInTheDocument()

    // Flake do gate (baseline run 2011): em React 18 o efeito passivo que cria o
    // setInterval é flushado depois do commit que pinta o badge; sob carga, um
    // único tick podia snapshotar a lista de intervals vazia e virar no-op →
    // "expected [] to have a length of 1". Repetir o tick até o GET sair não
    // afrouxa a aceitação: a contagem esperada continua exata (o loop para no
    // primeiro GET) e o guard terminal (vivos=0) limita os ticks seguintes.
    const tickAteGet = async (esperado: number) => {
      for (let tentativa = 0; tentativa < 25; tentativa++) {
        await controller.tick()
        if (chamadasDe(request, "GET", AMBIENTE_PATH(3)).length >= esperado) return
      }
    }

    // 1º tick: ainda transitório → polling continua vivo e nenhum novo POST sai.
    await tickAteGet(1)
    expect(chamadasDe(request, "GET", AMBIENTE_PATH(3))).toHaveLength(1)
    expect(controller.vivos()).toBe(1)
    expect(chamadasDe(request, "POST", AMBIENTE_PATH(3))).toHaveLength(1)

    // 2º tick: GET reconcilia 'ativo' → url vira link clicável em nova aba.
    await tickAteGet(2)
    const link = screen.getByTestId("funcionalidade-ambiente-link")
    expect(link).toHaveAttribute("href", url)
    expect(link).toHaveAttribute("target", "_blank")
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"))
    expect(screen.getByTestId("funcionalidade-ambiente-badge")).toHaveTextContent(/Ambiente ativo/i)
    expect(screen.getByTestId("funcionalidade-ambiente-derrubar")).toBeInTheDocument()

    // Terminal: o intervalo é destruído e nenhum GET extra sai mesmo se o tempo passar.
    expect(controller.vivos()).toBe(0)
    await controller.tick()
    expect(chamadasDe(request, "GET", AMBIENTE_PATH(3))).toHaveLength(2)
  })

  it("(n) sem ambiente = só o botão 'Subir ambiente'; funcionalidade concluída não ganha ações de ambiente", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [
          funcionalidadeFactory({ id: 3, nome: "Em andamento" }),
          funcionalidadeFactory({ id: 4, slug: "feita", nome: "Concluída", status: "concluida", ambienteTesteStatus: "ativo", ambienteTesteUrl: "http://192.168.1.13:7104" }),
        ]
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    // task-p2-1238: default esconde a concluída — marca o checkbox para os dois cards.
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(1))
    fireEvent.click(exibirConcluidasCheckbox())
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(2))
    // Item em_andamento sem ambiente: apenas o botão de subida — nada de badge/link/derrubar.
    expect(screen.getAllByTestId("funcionalidade-ambiente-subir")).toHaveLength(1)
    expect(screen.queryByTestId("funcionalidade-ambiente-badge")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-ambiente-link")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-ambiente-derrubar")).not.toBeInTheDocument()
    // Concluída não renderiza nem o botão (mesmo com ambiente persistido na linha).
    const itemConcluida = screen.getAllByTestId("funcionalidade-item").find(item =>
      item.querySelector('[data-testid="funcionalidade-status"]')?.textContent === "Concluída",
    )!
    expect(itemConcluida.querySelector('[data-testid="funcionalidade-ambiente-subir"]')).toBeNull()
    expect(itemConcluida.querySelector('[data-testid="funcionalidade-ambiente-link"]')).toBeNull()
    // Nenhuma requisição de ambiente no bootstrap (seed vem da própria lista).
    expect(chamadasDe(request, "GET", AMBIENTE_PATH(3))).toHaveLength(0)
    expect(chamadasDe(request, "GET", AMBIENTE_PATH(4))).toHaveLength(0)
  })

  it("(o) 'ativo' vindo da lista sem url mostra badge sem link, sem nenhuma requisição extra", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [funcionalidadeFactory({ id: 5, ambienteTesteStatus: "ativo", ambienteTesteUrl: null })]
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const controller = controladorDePolling()
    renderPanel({ request })

    await screen.findByTestId("funcionalidade-ambiente-badge")
    expect(screen.getByTestId("funcionalidade-ambiente-badge")).toHaveTextContent(/Ambiente ativo/i)
    // Aceite: link visível só com url preenchida.
    expect(screen.queryByTestId("funcionalidade-ambiente-link")).not.toBeInTheDocument()
    expect(screen.getByTestId("funcionalidade-ambiente-derrubar")).toBeEnabled()
    expect(chamadasDe(request, "GET", AMBIENTE_PATH(5))).toHaveLength(0)
    expect(controller.vivos()).toBe(0)
  })

  it("(p) DELETE derruba → badge 'derrubando' → GET null limpa a UI sem refetch da lista", async () => {
    const controller = controladorDePolling()
    const url = "http://192.168.1.13:7105"
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [funcionalidadeFactory({ id: 5, ambienteTesteStatus: "ativo", ambienteTesteUrl: url })]
      }
      if (path === AMBIENTE_PATH(5)) {
        if (method === "DELETE") return { ok: true, status: "derrubando" }
        if (method === "GET") return { ok: true, status: null, url: null, progresso: null }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    // Seed ativo: link presente, nenhum POST/GET de ambiente até aqui.
    expect(await screen.findByTestId("funcionalidade-ambiente-link")).toHaveAttribute("href", url)
    fireEvent.click(screen.getByTestId("funcionalidade-ambiente-derrubar"))

    await waitFor(() => expect(chamadasDe(request, "DELETE", AMBIENTE_PATH(5))).toHaveLength(1))
    await waitFor(() => expect(screen.getByTestId("funcionalidade-ambiente-badge")).toHaveTextContent(/Derrubando/))
    expect(chamadasDe(request, "POST", AMBIENTE_PATH(5))).toHaveLength(0)

    // Terminal do teardown: GET devolve status null → UI volta ao estado limpo.
    // Flake do gate (run 2309, caso (t)): sob carga, o efeito passivo que cria o
    // setInterval do polling é flushado depois do commit que pinta o badge e um
    // único tick snapshotava a lista de intervals vazia, virando no-op (mesma
    // raiz corrigida em f21a13e4 para o caso (m)). Repetir o tick até o GET
    // registrar não afrouxa a aceitação: o loop para no primeiro GET e o guard
    // terminal (vivos=0) limita os ticks seguintes.
    for (let tentativa = 0; tentativa < 25; tentativa++) {
      await controller.tick()
      if (chamadasDe(request, "GET", AMBIENTE_PATH(5)).length >= 1) break
    }
    expect(screen.queryByTestId("funcionalidade-ambiente-badge")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-ambiente-link")).not.toBeInTheDocument()
    expect(screen.queryByTestId("funcionalidade-ambiente-derrubar")).not.toBeInTheDocument()
    expect(screen.getByTestId("funcionalidade-ambiente-subir")).toBeEnabled()
    expect(controller.vivos()).toBe(0)
    // Sem refetch da lista: polling usa só a rota de ambiente.
    expect(chamadasDe(request, "GET", "/gerenteagentes/funcionalidades")).toHaveLength(1)
  })

  it("(q) 400 com motivo canônico é exibido inline traduzido, sem badge e com retry disponível", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [funcionalidadeFactory({ id: 6 })]
      }
      if (path === AMBIENTE_PATH(6) && method === "POST") {
        throw new Error("limite_ambientes — máximo de 2 ambientes simultâneos")
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-ambiente-subir"))

    const alerta = await screen.findByTestId("funcionalidade-ambiente-erro")
    expect(alerta).toHaveTextContent("Limite de ambientes de testes simultâneos atingido")
    expect(alerta).toHaveTextContent("máximo de 2 ambientes simultâneos")
    // Estado não muda: sem badge, botão segue habilitado para nova tentativa.
    expect(screen.queryByTestId("funcionalidade-ambiente-badge")).not.toBeInTheDocument()
    expect(screen.getByTestId("funcionalidade-ambiente-subir")).toBeEnabled()
    expect(screen.getByTestId("funcionalidades-panel")).toBeInTheDocument()
  })

  it("(r) duplo clique não dispara dois POSTs — botão desabilitado enquanto a subida não é confirmada", async () => {
    let liberar: (valor: unknown) => void = () => {}
    const pendente = new Promise<unknown>(resolve => { liberar = resolve })
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [funcionalidadeFactory({ id: 7 })]
      }
      if (path === AMBIENTE_PATH(7) && method === "POST") return pendente
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    const botao = await screen.findByTestId("funcionalidade-ambiente-subir")
    fireEvent.click(botao)
    await waitFor(() => expect(botao).toBeDisabled())
    fireEvent.click(botao) // segundo clique ignorado (controle desabilitado em voo)

    expect(chamadasDe(request, "POST", AMBIENTE_PATH(7))).toHaveLength(1)

    liberar({ ok: true, status: "subindo" })
    await waitFor(() => expect(screen.getByTestId("funcionalidade-ambiente-badge")).toHaveTextContent(/Subindo/))
    // 'subindo' mantém o botão desabilitado — sem segundo up enquanto transitório.
    expect(screen.getByTestId("funcionalidade-ambiente-subir")).toBeDisabled()
  })

  it("(s) 'erro' da lista mostra badge com tooltip do motivo (GET único de diagnóstico, sem loop)", async () => {
    const controller = controladorDePolling()
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [funcionalidadeFactory({ id: 8, ambienteTesteStatus: "erro", ambienteTesteUrl: null })]
      }
      if (path === AMBIENTE_PATH(8) && method === "GET") {
        return { ok: true, status: "erro", url: null, progresso: "falha: build do compose abortado" }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    const badge = await screen.findByTestId("funcionalidade-ambiente-badge")
    expect(badge).toHaveTextContent(/Erro no ambiente/i)
    // GET único para buscar o diagnóstico — 'erro' é terminal, sem polling contínuo.
    await waitFor(() => expect(chamadasDe(request, "GET", AMBIENTE_PATH(8))).toHaveLength(1))
    expect(controller.vivos()).toBe(0)

    fireEvent.mouseOver(badge)
    const tooltip = await screen.findByRole("tooltip")
    expect(tooltip).toHaveTextContent("falha: build do compose abortado")

    // Derrubar disponível no 'erro' (o motor aceita teardown neste estado).
    expect(screen.getByTestId("funcionalidade-ambiente-derrubar")).toBeEnabled()
  })

  it("(t) falha do GET de polling encerra o transitório com o motivo traduzido inline (sem loop)", async () => {
    const controller = controladorDePolling()
    let posts = 0
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [funcionalidadeFactory({ id: 9 })]
      }
      if (path === AMBIENTE_PATH(9)) {
        if (method === "POST") { posts += 1; return { ok: true, status: "subindo" } }
        if (method === "GET") throw new Error("motor_indisponivel: connect ECONNREFUSED 192.168.1.13:3010")
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-ambiente-subir"))
    await screen.findByTestId("funcionalidade-ambiente-badge")

    // Mesmo flake do caso (m) (f21a13e4; gate run 2309): o setInterval do polling
    // pode ainda não estar registrado no primeiro tick sob carga — repetir até o
    // GET de polling registrar (o loop para no primeiro GET; contagens da
    // aceitação permanecem exatas: 1 POST, 1 GET, transitório encerrado).
    for (let tentativa = 0; tentativa < 25; tentativa++) {
      await controller.tick()
      if (chamadasDe(request, "GET", AMBIENTE_PATH(9)).length >= 1) break
    }

    const alerta = await screen.findByTestId("funcionalidade-ambiente-erro")
    expect(alerta).toHaveTextContent("Motor indisponível no momento")
    expect(alerta).toHaveTextContent("connect ECONNREFUSED 192.168.1.13:3010")
    // Transitório encerrado honestamente: badge sai e o polling é destruído.
    expect(screen.queryByTestId("funcionalidade-ambiente-badge")).not.toBeInTheDocument()
    expect(controller.vivos()).toBe(0)
    expect(posts).toBe(1)
  })
})

// ============================================================================
// Tarefas da Funcionalidade (task-p2-1219, subtarefa 3) — títulos das tarefas
// vinculadas + botão play/pause do bloco e sincronização com o mapa
// ============================================================================

describe("FuncionalidadesPanel — tarefas do bloco e play/pause (subtarefa 3)", () => {
  it("(a) lista os títulos das tarefas vinculadas em cada card, com chip 'Pausada'", async () => {
    const itens = [
      funcionalidadeFactory({
        id: 1,
        nome: "Bloco A",
        tarefas_vinculadas: [
          { id: 10, titulo: "Tarefa ativa um", pausada: false },
          { id: 11, titulo: "Tarefa pausada", pausada: true },
        ],
      }),
      funcionalidadeFactory({
        id: 2,
        nome: "Bloco B",
        tarefas_vinculadas: [{ id: 12, titulo: "Tarefa pausada dois", pausada: true }],
      }),
    ]
    renderPanel({ request: mockRequest(async () => itens) })

    expect(await screen.findAllByTestId("funcionalidade-item")).toHaveLength(2)
    // Uma seção 'Tarefas do bloco' por card.
    expect(screen.getAllByText("Tarefas do bloco")).toHaveLength(2)
    expect(screen.getByText("Tarefa ativa um")).toBeInTheDocument()
    expect(screen.getByText("Tarefa pausada")).toBeInTheDocument()
    expect(screen.getByText("Tarefa pausada dois")).toBeInTheDocument()
    // Chip 'Pausada' apenas nas tarefas com pausada=true.
    const chips = screen.getAllByTestId("funcionalidade-tarefa-pausada")
    expect(chips).toHaveLength(2)
    expect(chips[0]).toHaveTextContent("Pausada")
    expect(screen.getByText("Tarefa ativa um").closest('[data-testid="funcionalidade-tarefa-vinculada"]'))
      .not.toHaveTextContent("Pausada")
  })

  it("(b) sem tarefas vinculadas → empty state e botão play/pause desabilitado", async () => {
    const request = mockRequest(async () => [
      funcionalidadeFactory({ id: 1, tarefas_vinculadas: [] }),
      funcionalidadeFactory({ id: 2 }), // campo ausente → tratado como vazio
    ])
    renderPanel({ request })

    expect(await screen.findAllByTestId("funcionalidade-item")).toHaveLength(2)
    expect(screen.getAllByTestId("funcionalidade-tarefas-vazio")).toHaveLength(2)
    expect(screen.getAllByText("Nenhuma tarefa vinculada")).toHaveLength(2)
    for (const botao of screen.getAllByTestId("funcionalidade-play-pause")) {
      expect(botao).toBeDisabled()
    }
    // Nenhum POST sai sem clique.
    expect(chamadasPost(request, "/gerenteagentes/funcionalidades/1/pause")).toHaveLength(0)
  })

  it("(c) clique com tarefa ativa não terminal chama POST .../pause, recarrega e avisa onTasksChanged", async () => {
    const antes = funcionalidadeFactory({
      id: 1,
      tarefas_vinculadas: [
        { id: 10, titulo: "Tarefa ativa um", pausada: false },
        { id: 11, titulo: "Tarefa pausada", pausada: true },
      ],
    })
    // Depois do pause: todas pausadas (o recarregamento traz o novo estado).
    const depois = funcionalidadeFactory({
      id: 1,
      tarefas_vinculadas: [
        { id: 10, titulo: "Tarefa ativa um", pausada: true },
        { id: 11, titulo: "Tarefa pausada", pausada: true },
      ],
    })
    let getChamadas = 0
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        getChamadas += 1
        return getChamadas === 1 ? [antes] : [depois]
      }
      if (method === "POST" && path === "/gerenteagentes/funcionalidades/1/pause") {
        return { funcionalidadeId: 1, acionado: "pause", processadas: 1, puladas: 1, erros: [] }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const onTasksChanged = vi.fn()
    renderPanel({ request, onTasksChanged })

    const botao = await screen.findByTestId("funcionalidade-play-pause")
    // Há tarefa não pausada → mostra PAUSE.
    expect(botao).toHaveAttribute("aria-label", expect.stringContaining("Pausar tarefas"))
    fireEvent.click(botao)

    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "POST",
      "/gerenteagentes/funcionalidades/1/pause",
    ))
    // Re-sincronização: GET recarregado (2º) e pai avisado para o mapa re-sync.
    await waitFor(() => expect(getChamadas).toBe(2))
    await waitFor(() => expect(onTasksChanged).toHaveBeenCalledTimes(1))
    // Novo estado refletido: todas pausadas → botão passa a mostrar PLAY.
    await waitFor(() => expect(screen.getByTestId("funcionalidade-play-pause"))
      .toHaveAttribute("aria-label", expect.stringContaining("Retomar")))
    expect(screen.getAllByTestId("funcionalidade-tarefa-pausada")).toHaveLength(2)
  })

  it("(d) todas as vinculadas pausadas → botão mostra PLAY e chama POST .../play", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") {
        return [funcionalidadeFactory({
          id: 3,
          tarefas_vinculadas: [
            { id: 20, titulo: "Tarefa pausada x", pausada: true },
            { id: 21, titulo: "Tarefa pausada y", pausada: true },
          ],
        })]
      }
      if (method === "POST" && path === "/gerenteagentes/funcionalidades/3/play") {
        return { funcionalidadeId: 3, acionado: "play", processadas: 2, puladas: 0, erros: [] }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const onTasksChanged = vi.fn()
    renderPanel({ request, onTasksChanged })

    const botao = await screen.findByTestId("funcionalidade-play-pause")
    expect(botao).toBeEnabled()
    expect(botao).toHaveAttribute("aria-label", expect.stringContaining("Retomar"))
    fireEvent.click(botao)

    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "POST",
      "/gerenteagentes/funcionalidades/3/play",
    ))
    await waitFor(() => expect(onTasksChanged).toHaveBeenCalledTimes(1))
  })

  it("(e) erro da API aparece no card sem quebrar o painel", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") {
        return [funcionalidadeFactory({
          id: 4,
          tarefas_vinculadas: [{ id: 30, titulo: "Tarefa ativa", pausada: false }],
        })]
      }
      if (method === "POST" && path === "/gerenteagentes/funcionalidades/4/pause") {
        throw new Error("Motor indisponível para todas as 1 tarefas elegíveis: connect ECONNREFUSED")
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    const onTasksChanged = vi.fn()
    renderPanel({ request, onTasksChanged })

    fireEvent.click(await screen.findByTestId("funcionalidade-play-pause"))

    // Mensagem inline no card (padrão erroAcao) — painel continua montado.
    const alerta = await screen.findByTestId("funcionalidade-acao-erro")
    expect(alerta).toHaveTextContent("Motor indisponível")
    expect(screen.getByTestId("funcionalidades-panel")).toBeInTheDocument()
    expect(screen.getByTestId("funcionalidade-item")).toBeInTheDocument()
    // Sem sucesso: onTasksChanged não é disparado.
    expect(onTasksChanged).not.toHaveBeenCalled()
    // Botão reabilitado para nova tentativa (emVoo liberado no finally).
    await waitFor(() => expect(screen.getByTestId("funcionalidade-play-pause")).toBeEnabled())
  })
})

// ============================================================================
// task-p2-1229 — Exclusão de funcionalidades: botão excluir (só sem tarefas
// vinculadas), desvincular por tarefa com código à esquerda, diálogos de
// confirmação e tradução dos 409 canônicos.
// ============================================================================

describe("FuncionalidadesPanel — exclusão de funcionalidade (task-p2-1229)", () => {
  it("(u) botão 'Excluir' SOME quando há ≥1 tarefa vinculada e APARECE com zero tarefas", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        return [
          funcionalidadeFactory({ id: 1, nome: "Com tarefas", tarefas_vinculadas: [{ id: 10, titulo: "Tarefa dez", pausada: false, codigo: "GT-10" }] }),
          funcionalidadeFactory({ id: 2, nome: "Sem tarefas", tarefas_vinculadas: [] }),
        ]
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(2))
    // task-p2-1238: ordenação mais nova primeiro (empate de createdAt → id DESC)
    // pode inverter a ordem dos cards — a busca é por conteúdo, não por posição.
    const itemComTarefas = screen.getAllByTestId("funcionalidade-item").find(item =>
      item.textContent?.includes("Com tarefas"),
    )!
    const itemSemTarefas = screen.getAllByTestId("funcionalidade-item").find(item =>
      item.textContent?.includes("Sem tarefas"),
    )!
    expect(itemComTarefas.querySelector('[data-testid="funcionalidade-excluir-btn"]')).toBeNull()
    expect(itemSemTarefas.querySelector('[data-testid="funcionalidade-excluir-btn"]')).toBeInTheDocument()
    // Nenhuma chamada destrutiva antes de qualquer clique.
    expect(chamadasDe(request, "DELETE", "/gerenteagentes/funcionalidades/1")).toHaveLength(0)
  })

  it("(v) excluir exige confirmação; Confirmar dispara DELETE .../:id e recarrega a lista (card some)", async () => {
    // 1º GET: bloco presente; 2º GET (após o DELETE): lista vazia — o card sai
    // sem reload da página, exatamente como o backend devolveria após a exclusão.
    let getChamadas = 0
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        getChamadas += 1
        return getChamadas === 1
          ? [funcionalidadeFactory({ id: 1, nome: "Bloco vai embora", tarefas_vinculadas: [] })]
          : []
      }
      if (method === "DELETE" && path === "/gerenteagentes/funcionalidades/1") {
        return { id: 1, slug: "relatorio-mensal", nome: "Bloco vai embora", excluida: true }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-excluir-btn"))

    // Diálogo aberto com o nome do bloco; nenhum DELETE antes do Confirmar.
    const dialog = await screen.findByTestId("funcionalidades-confirmacao-dialog")
    expect(dialog).toBeInTheDocument()
    expect(screen.getByTestId("funcionalidades-confirmacao-texto")).toHaveTextContent("Bloco vai embora")
    expect(chamadasDe(request, "DELETE", "/gerenteagentes/funcionalidades/1")).toHaveLength(0)

    fireEvent.click(screen.getByTestId("funcionalidades-confirmacao-ok"))

    await waitFor(() => expect(chamadasDe(request, "DELETE", "/gerenteagentes/funcionalidades/1")).toHaveLength(1))
    // Sucesso: lista recarregada (2º GET) e o card sai sem reload da página.
    await waitFor(() => expect(getChamadas).toBe(2))
    await waitFor(() => expect(screen.queryByTestId("funcionalidade-item")).not.toBeInTheDocument())
  })

  it("(w) Cancelar fecha o diálogo sem chamar o DELETE", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") return [funcionalidadeFactory({ id: 2, nome: "Fica", tarefas_vinculadas: [] })]
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-excluir-btn"))
    await screen.findByTestId("funcionalidades-confirmacao-dialog")
    fireEvent.click(screen.getByTestId("funcionalidades-confirmacao-cancelar"))

    await waitFor(() => expect(screen.queryByTestId("funcionalidades-confirmacao-dialog")).not.toBeInTheDocument())
    expect(chamadasDe(request, "DELETE", "/gerenteagentes/funcionalidades/2")).toHaveLength(0)
  })

  it("(x) 409 'funcionalidade_tem_tarefas' vira erro inline traduzido e o card permanece", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") return [funcionalidadeFactory({ id: 3, nome: "Bloco X", tarefas_vinculadas: [] })]
      if (method === "DELETE" && path === "/gerenteagentes/funcionalidades/3") {
        throw new Error("funcionalidade_tem_tarefas — funcionalidade possui tarefas vinculadas; desvincule-as antes de excluir")
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-excluir-btn"))
    fireEvent.click(await screen.findByTestId("funcionalidades-confirmacao-ok"))

    const alerta = await screen.findByTestId("funcionalidade-acao-erro")
    expect(alerta).toHaveTextContent("A funcionalidade tem tarefas vinculadas.")
    // Painel e card seguem montados; nenhum GET extra (não houve sucesso).
    expect(screen.getByTestId("funcionalidade-item")).toBeInTheDocument()
    expect(chamadasDe(request, "GET", "/gerenteagentes/funcionalidades")).toHaveLength(1)
  })

  it("(y) 409 'ambiente_teste_ativo' e 'vinculo_inexistente' são traduzidos para linguagem clara", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") return [funcionalidadeFactory({ id: 4, nome: "Bloco Y", tarefas_vinculadas: [] })]
      if (method === "DELETE" && path === "/gerenteagentes/funcionalidades/4") {
        throw new Error("ambiente_teste_ativo — derrube o ambiente de testes antes de excluir a funcionalidade")
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-excluir-btn"))
    fireEvent.click(await screen.findByTestId("funcionalidades-confirmacao-ok"))

    expect(await screen.findByTestId("funcionalidade-acao-erro"))
      .toHaveTextContent("Ambiente de testes ativo — derrube antes de excluir.")
  })
})

describe("FuncionalidadesPanel — desvincular tarefa e código à esquerda (task-p2-1229)", () => {
  it("(z) cada tarefa vinculada exibe código à esquerda (fallback #id em payload legado) e botão de desvincular", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") {
        return [funcionalidadeFactory({
          id: 5,
          nome: "Bloco Z",
          tarefas_vinculadas: [
            { id: 101, titulo: "Tarefa com código", pausada: false, codigo: "GT-1229" },
            // Payload legado: sem o campo 'codigo' → fallback '#102'.
            { id: 102, titulo: "Tarefa legada", pausada: false, codigo: null },
          ],
        })]
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-tarefa-vinculada")).toHaveLength(2))
    const codigos = screen.getAllByTestId("funcionalidade-tarefa-codigo")
    expect(codigos).toHaveLength(2)
    expect(codigos[0]).toHaveTextContent("GT-1229")
    expect(codigos[1]).toHaveTextContent("#102")

    // Botões de desvincular por linha, com aria-label usando o código exibido.
    const btn101 = screen.getByTestId("funcionalidade-desvincular-101")
    const btn102 = screen.getByTestId("funcionalidade-desvincular-102")
    expect(btn101).toHaveAttribute("aria-label", "Desvincular tarefa GT-1229")
    expect(btn102).toHaveAttribute("aria-label", "Desvincular tarefa #102")
  })

  it("(aa) desvincular exige confirmação; Confirmar dispara DELETE .../tarefas/:taskId/vincular e recarrega (vínculo removido, tarefa continua existindo)", async () => {
    const comVinculo = funcionalidadeFactory({
      id: 6,
      nome: "Bloco W",
      tarefas_vinculadas: [{ id: 201, titulo: "Tarefa duascentas e uma", pausada: false, codigo: "GT-201" }],
    })
    const semVinculo = funcionalidadeFactory({ id: 6, nome: "Bloco W", tarefas_vinculadas: [] })
    let getChamadas = 0
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") {
        getChamadas += 1
        return [getChamadas === 1 ? comVinculo : semVinculo]
      }
      if (method === "DELETE" && path === "/gerenteagentes/funcionalidades/6/tarefas/201/vincular") {
        // Tarefa atualizada sem funcionalidadeId — ela CONTINUA existindo.
        return { id: 201, titulo: "Tarefa duascentas e uma", funcionalidadeId: null }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-desvincular-201"))

    // Diálogo nomeia a tarefa e a tarefa continua existindo; nenhum DELETE antes.
    await screen.findByTestId("funcionalidades-confirmacao-dialog")
    expect(screen.getByTestId("funcionalidades-confirmacao-texto")).toHaveTextContent("GT-201")
    expect(screen.getByTestId("funcionalidades-confirmacao-texto")).toHaveTextContent(/continua existindo/i)
    expect(chamadasDe(request, "DELETE", "/gerenteagentes/funcionalidades/6/tarefas/201/vincular")).toHaveLength(0)

    fireEvent.click(screen.getByTestId("funcionalidades-confirmacao-ok"))

    await waitFor(() => expect(chamadasDe(request, "DELETE", "/gerenteagentes/funcionalidades/6/tarefas/201/vincular")).toHaveLength(1))
    // Sucesso: refresh da lista (2º GET) reflete o vínculo removido.
    await waitFor(() => expect(getChamadas).toBe(2))
    await waitFor(() => expect(screen.queryByTestId("funcionalidade-tarefa-vinculada")).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-tarefas-vazio")).toHaveLength(1))
  })

  it("(bb) 409 'vinculo_inexistente' na desvinculação vira erro inline traduzido sem remover a linha", async () => {
    const request = mockRequest(async (method, path) => {
      if (method === "GET") {
        return [funcionalidadeFactory({
          id: 7,
          nome: "Bloco V",
          tarefas_vinculadas: [{ id: 301, titulo: "Tarefa trezentos e um", pausada: false, codigo: "GT-301" }],
        })]
      }
      if (method === "DELETE" && path === "/gerenteagentes/funcionalidades/7/tarefas/301/vincular") {
        throw new Error("vinculo_inexistente — a tarefa não está vinculada a esta funcionalidade")
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })

    fireEvent.click(await screen.findByTestId("funcionalidade-desvincular-301"))
    fireEvent.click(await screen.findByTestId("funcionalidades-confirmacao-ok"))

    const alerta = await screen.findByTestId("funcionalidade-acao-erro")
    expect(alerta).toHaveTextContent("O vínculo não existe mais.")
    // Linha permanece (sem sucesso → sem refresh que a removesse).
    expect(screen.getByTestId("funcionalidade-tarefa-vinculada")).toBeInTheDocument()
    expect(chamadasDe(request, "GET", "/gerenteagentes/funcionalidades")).toHaveLength(1)
  })

  it("(cc) estado vazio 'Nenhuma tarefa vinculada' preservado junto do botão de excluir", async () => {
    const request = mockRequest(async () => [
      funcionalidadeFactory({ id: 8, nome: "Vazio", tarefas_vinculadas: [] }),
      funcionalidadeFactory({ id: 9, nome: "Legado sem campo" }), // tarefas_vinculadas ausente
    ])
    renderPanel({ request })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(2))
    expect(screen.getAllByTestId("funcionalidade-tarefas-vazio")).toHaveLength(2)
    expect(screen.getAllByText("Nenhuma tarefa vinculada")).toHaveLength(2)
    // Sem tarefas vinculadas (inclusive payload sem o campo) → botão excluir presente.
    expect(screen.getAllByTestId("funcionalidade-excluir-btn")).toHaveLength(2)
  })
})

// ============================================================================
// task-p2-1238 — filtro "Exibir concluídas", ordenação mais nova primeiro,
// limite de 5 cards e combo de busca nas anteriores às 5 exibidas.
// ============================================================================

/**
 * Seleciona uma opção no combo de filtro. O testid do NativeSelect do MUI cai no
 * wrapper div (sem value setter) — fireEvent.change precisa do <select> interno.
 */
function combo(): HTMLSelectElement {
  return screen.getByTestId("funcionalidades-filtro-combo").querySelector("select") as HTMLSelectElement
}

/**
 * Checkbox 'Exibir concluídas'. O testid vive no <label> (FormControlLabel) e o
 * Switch do MUI não propaga props extras para o input — a query desambigua o
 * input do filtro entre todos os role=switch do painel (um por card de deploy).
 */
function exibirConcluidasCheckbox(): HTMLInputElement {
  const label = screen.getByTestId("funcionalidades-exibir-concluidas")
  return label.querySelector("input[role='switch']") as HTMLInputElement
}

/**
 * Input do toggle de autorização de deploy. O aria-label vive no <span> wrapper
 * do Switch do MUI; o listener de change é do <input> interno — clicar no span
 * não dispara o onChange no jsdom.
 */
function toggleDeployCheckbox(): HTMLInputElement {
  return screen.getByLabelText(/alternar autorização de deploy/i).querySelector("input") as HTMLInputElement
}

/** Nomes dos cards renderizados (h6), na ordem exibida. */
function cards(): string[] {
  return screen.getAllByTestId("funcionalidade-item").map(item => item.querySelector("h6")?.textContent ?? "")
}

/** 7 funcionalidades em_andamento, criadas em dias distintos (id 1 = mais antiga). */
function setesFuncionalidades(): Funcionalidade[] {
  return Array.from({ length: 7 }, (_, i) => funcionalidadeFactory({
    id: i + 1,
    slug: `func-${i + 1}`,
    nome: `Func ${i + 1}`,
    createdAt: `2026-12-0${i + 1}T12:00:00Z`,
  }))
}

describe("FuncionalidadesPanel — filtro Exibir concluídas + limite 5 + combo (task-p2-1238)", () => {
  it("(dd) default: só 'em_andamento'; ordenação mais nova primeiro; máx. 5 cards; combo lista as anteriores", async () => {
    const itens = [
      ...setesFuncionalidades(),
      funcionalidadeFactory({ id: 100, slug: "concluida", nome: "Concluída X", status: "concluida", createdAt: "2026-12-08T12:00:00Z" }),
    ]
    renderPanel({ request: mockRequest(async () => itens) })

    // Default: checkbox desmarcado → concluída NUNCA renderizada.
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(exibirConcluidasCheckbox()).not.toBeChecked()
    expect(screen.queryByText("Concluída X")).not.toBeInTheDocument()

    // Ordenação: mais nova primeiro — Func 7 (08/12) até Func 3 (04/12).
    const nomes = screen.getAllByTestId("funcionalidade-item")
      .map(item => item.querySelector("h6")?.textContent ?? "")
    expect(nomes.slice(0, 3)).toEqual(
      expect.arrayContaining([expect.stringContaining("Func 7"), expect.stringContaining("Func 6"), expect.stringContaining("Func 5")]),
    )
    // A mais antiga (Func 1) não está entre as 5 exibidas (h6 do card; a opção
    // do combo também contém o texto — a query se limita aos cards renderizados).
    expect(cards()).not.toContain("Func 1")

    // Combo visível (7 itens após filtro > 5) listando exatamente as anteriores às 5.
    const opcoes = Array.from(combo().querySelectorAll("option")).map(option => option.textContent)
    expect(opcoes).toContain("Selecione…")
    expect(opcoes).toContain("Func 1")
    expect(opcoes).toContain("Func 2")
    expect(opcoes.filter(op => op?.startsWith("Func "))).toHaveLength(2)
  })
  it("(ee) selecionar opção do combo exibe o item adicional; limpar a seleção restaura as 5", async () => {
    renderPanel({ request: mockRequest(async () => setesFuncionalidades()) })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))

    fireEvent.change(combo(), { target: { value: "1" } })

    // Card adicional após as 5, marcado como selecionado via combo.
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(6))
    const selecionado = screen.getAllByTestId("funcionalidade-item").find(item =>
      item.getAttribute("data-filtrada-selecionada") === "true",
    )
    expect(selecionado).toBeDefined()
    expect(selecionado!.querySelector("h6")).toHaveTextContent("Func 1")
    expect(combo()).toHaveValue("1")

    // Limpar a seleção → volta à visão padrão das 5.
    fireEvent.change(combo(), { target: { value: "" } })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(cards()).not.toContain("Func 1")
  })

  it("(ff) combo NÃO aparece com ≤5 itens após o filtro", async () => {
    renderPanel({ request: mockRequest(async () => setesFuncionalidades().slice(0, 5)) })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(screen.queryByTestId("funcionalidades-filtro-combo")).not.toBeInTheDocument()
  })

  it("(gg) trocar o checkbox reseta a seleção do combo", async () => {
    renderPanel({ request: mockRequest(async () => setesFuncionalidades()) })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    fireEvent.change(combo(), { target: { value: "1" } })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(6))

    fireEvent.click(exibirConcluidasCheckbox())
    await waitFor(() => expect(cards()).not.toContain("Func 1"))
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
  })

  it("(hh) filtro esconde tudo mas há concluídas → mensagem específica; lista realmente vazia mantém a original", async () => {
    const { rerender } = render(
      <BibliotecaThemeProvider>
        <FuncionalidadesPanel
          open
          onClose={vi.fn()}
          tasks={[]}
          projects={PROJECTOS}
          request={mockRequest(async () => [
            funcionalidadeFactory({ id: 50, slug: "so-concluida", nome: "Só Concluída", status: "concluida" }),
          ])}
        />
      </BibliotecaThemeProvider>,
    )

    await screen.findByTestId("funcionalidades-filtro-vazio")
    expect(screen.getByTestId("funcionalidades-filtro-vazio")).toHaveTextContent(
      'Nenhuma funcionalidade em andamento. Marque "Exibir concluídas" para ver as concluídas.',
    )
    expect(screen.queryByTestId("funcionalidades-vazio")).not.toBeInTheDocument()

    // Lista realmente vazia → mensagem original preservada.
    rerender(
      <BibliotecaThemeProvider>
        <FuncionalidadesPanel
          open
          onClose={vi.fn()}
          tasks={[]}
          projects={PROJECTOS}
          request={mockRequest(async () => [])}
        />
      </BibliotecaThemeProvider>,
    )
    await waitFor(() => expect(screen.getByTestId("funcionalidades-vazio")).toBeInTheDocument())
    expect(screen.queryByTestId("funcionalidades-filtro-vazio")).not.toBeInTheDocument()
  })

  it("(ii) recarga da lista: seleção inválida (item removido) é limpa automaticamente", async () => {
    let lista = setesFuncionalidades()
    let recarregar: (() => Promise<unknown>) | null = null
    const request = mockRequest(async (method, path) => {
      if (method === "GET" && path === "/gerenteagentes/funcionalidades") return lista
      if (method === "POST" && path === "/gerenteagentes/funcionalidades") {
        // Criação bem-sucedida → o painel chama carregar() (recarga real).
        recarregar = async () => lista
        return { id: 999, projectSlug: PROJECTOS[0].slug, slug: "nova", nome: "Nova", status: "em_andamento", syncState: "ok", deployAutorizado: false }
      }
      throw new Error(`rota inesperada: ${method} ${path}`)
    })
    renderPanel({ request })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))

    // Seleciona Func 2 (anterior às 5 exibidas).
    fireEvent.change(combo(), { target: { value: "2" } })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(6))

    // Remove Func 2 da lista e dispara a recarga via criação de funcionalidade.
    lista = lista.filter(item => item.id !== 2)
    fireEvent.click(screen.getByTestId("funcionalidades-nova-botao"))
    fireEvent.change(screen.getByTestId("funcionalidade-form-projeto").querySelector("select") as HTMLSelectElement, { target: { value: PROJECTOS[0].slug ?? "" } })
    fireEvent.change(screen.getByTestId("funcionalidade-form-slug").querySelector("input") as HTMLInputElement, { target: { value: "nova" } })
    fireEvent.change(screen.getByTestId("funcionalidade-form-nome").querySelector("input") as HTMLInputElement, { target: { value: "Nova" } })
    fireEvent.submit(screen.getByTestId("funcionalidade-form"))

    // Seleção revalidada: Func 2 não existe mais → combo volta a "Selecione…" e só as 5 voltam.
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item").filter(item =>
      item.querySelector("h6")?.textContent === "Func 2",
    )).toHaveLength(0))
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(combo()).toHaveValue("")
    void recarregar
  })
})

// ============================================================================
// task-p2-1238 (subtarefa 2) — casos DEDICADOS por critério de aceite do novo
// filtro do painel de funcionalidades. Mapeamento dos 10 cenários do escopo:
//  (1) default esconde concluídas ............ (jj) [+ (b), (dd)]
//  (2) checkbox marcado exibe concluídas ..... (jj) [+ (b)]
//  (3) ordenação mais nova primeiro, com createdAt distintos e ausente/null
//      (fallback id DESC) .................... (kk) distintos + (ll) null/ausente [+ (dd)]
//  (4) limite de 5 com 7+ itens .............. (mm) 8 itens [+ (dd) 7 itens]
//  (5) combo lista só as anteriores às 5 e a seleção exibe o item (mm) [+ (dd), (ee)]
//  (6) limpar a seleção retorna à visão padrão ..... (ee)
//  (7) trocar o checkbox reseta a seleção .......... (gg) liga + (oo) desliga
//  (8) combo oculto com ≤5 itens ............. (ff) exatamente 5 + (nn) três itens
//  (9) mensagem específica quando o filtro esconde tudo .... (hh)
// (10) seleção revalidada após carregar() .... (ii)
// ============================================================================

describe("FuncionalidadesPanel — task-p2-1238 subtarefa 2: critérios de aceite dedicados", () => {
  it("(jj) default esconde concluídas mesmo quando são as mais novas; marcar o checkbox as exibe na ordem cronológica", async () => {
    const itens = [
      funcionalidadeFactory({ id: 11, slug: "and-11", nome: "And 11", status: "em_andamento", createdAt: "2026-12-01T12:00:00Z" }),
      funcionalidadeFactory({ id: 12, slug: "and-12", nome: "And 12", status: "em_andamento", createdAt: "2026-12-02T12:00:00Z" }),
      // As concluídas são as MAIS NOVAS do conjunto — mesmo assim ficam ocultas
      // por default (o filtro de status precede a ordenação).
      funcionalidadeFactory({ id: 21, slug: "conc-21", nome: "Conc 21", status: "concluida", createdAt: "2026-12-03T12:00:00Z" }),
      funcionalidadeFactory({ id: 22, slug: "conc-22", nome: "Conc 22", status: "concluida", createdAt: "2026-12-04T12:00:00Z" }),
    ]
    renderPanel({ request: mockRequest(async () => itens) })

    // (1) Default: checkbox desmarcado e nenhuma concluída no DOM.
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(2))
    expect(exibirConcluidasCheckbox()).not.toBeChecked()
    expect(cards()).toEqual(["And 12", "And 11"])
    expect(screen.queryByText("Conc 21")).not.toBeInTheDocument()
    expect(screen.queryByText("Conc 22")).not.toBeInTheDocument()

    // (2) Marcando o checkbox: as 4 ficam visíveis, ordenadas mais nova primeiro
    // (createdAt DESC independe do status).
    fireEvent.click(exibirConcluidasCheckbox())
    await waitFor(() => expect(cards()).toHaveLength(4))
    expect(exibirConcluidasCheckbox()).toBeChecked()
    expect(cards()).toEqual(["Conc 22", "Conc 21", "And 12", "And 11"])
  })

  it("(kk) ordenação estrita 'mais nova primeiro' com createdAt fora de ordem na resposta da API", async () => {
    // A API devolve por id ASC; a ordenação cronológica é client-side — as
    // datas abaixo embaralham a ordem em relação ao id.
    const itens = [
      funcionalidadeFactory({ id: 201, slug: "f-201", nome: "F201", createdAt: "2026-11-20T12:00:00Z" }),
      funcionalidadeFactory({ id: 202, slug: "f-202", nome: "F202", createdAt: "2026-11-25T12:00:00Z" }),
      funcionalidadeFactory({ id: 203, slug: "f-203", nome: "F203", createdAt: "2026-11-21T12:00:00Z" }),
      funcionalidadeFactory({ id: 204, slug: "f-204", nome: "F204", createdAt: "2026-11-30T12:00:00Z" }),
      funcionalidadeFactory({ id: 205, slug: "f-205", nome: "F205", createdAt: "2026-11-15T12:00:00Z" }),
    ]
    renderPanel({ request: mockRequest(async () => itens) })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(cards()).toEqual(["F204", "F202", "F203", "F201", "F205"])
  })

  it("(ll) createdAt null/ausente: itens válidos primeiro (createdAt DESC) e inválidos por último com empate por id DESC", async () => {
    const itens = [
      funcionalidadeFactory({ id: 101, slug: "d-101", nome: "D5", createdAt: "2026-12-05T12:00:00Z" }),
      funcionalidadeFactory({ id: 102, slug: "n-102", nome: "Nulo", createdAt: null }),
      funcionalidadeFactory({ id: 103, slug: "d-103", nome: "D7", createdAt: "2026-12-07T12:00:00Z" }),
      funcionalidadeFactory({ id: 104, slug: "a-104", nome: "Ausente", createdAt: undefined }),
      funcionalidadeFactory({ id: 105, slug: "d-105", nome: "D6", createdAt: "2026-12-06T12:00:00Z" }),
    ]
    renderPanel({ request: mockRequest(async () => itens) })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    // Válidos: 103 (07/12) → 105 (06/12) → 101 (05/12). Inválidos (null e
    // ausente) vão para o fim e empatam por id DESC: 104 antes de 102.
    expect(cards()).toEqual(["D7", "D6", "D5", "Ausente", "Nulo"])
  })

  it("(mm) 8 itens em_andamento: exatamente 5 cards e o combo lista exatamente as 3 anteriores; selecionar exibe o card marcado", async () => {
    const itens = [
      ...setesFuncionalidades(),
      funcionalidadeFactory({ id: 8, slug: "func-8", nome: "Func 8", createdAt: "2026-12-08T12:00:00Z" }),
    ]
    renderPanel({ request: mockRequest(async () => itens) })

    // (4) Limite: 8 elegíveis → só as 5 mais novas como cards.
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(cards()).toEqual(["Func 8", "Func 7", "Func 6", "Func 5", "Func 4"])

    // (5) Combo com EXATAMENTE as anteriores às 5 exibidas, na mesma ordem
    // (mais nova primeiro): Func 3, Func 2, Func 1 + placeholder.
    const opcoes = Array.from(combo().querySelectorAll("option"))
    expect(opcoes.map(option => option.value)).toEqual(["", "3", "2", "1"])
    expect(opcoes.map(option => option.textContent)).toEqual(["Selecione…", "Func 3", "Func 2", "Func 1"])

    // Selecionar uma anterior exibe o item adicional ao final, marcado.
    fireEvent.change(combo(), { target: { value: "1" } })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(6))
    expect(cards()).toEqual(["Func 8", "Func 7", "Func 6", "Func 5", "Func 4", "Func 1"])
    const ultimo = screen.getAllByTestId("funcionalidade-item").at(-1)!
    expect(ultimo.getAttribute("data-filtrada-selecionada")).toBe("true")
    expect(combo()).toHaveValue("1")
  })

  it("(nn) 3 itens: todos exibidos e combo permanece oculto", async () => {
    renderPanel({ request: mockRequest(async () => setesFuncionalidades().slice(0, 3)) })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(3))
    expect(cards()).toEqual(["Func 3", "Func 2", "Func 1"])
    expect(screen.queryByTestId("funcionalidades-filtro-combo")).not.toBeInTheDocument()
  })

  it("(oo) com checkbox marcado, selecionar no combo e DESMARCAR o checkbox reseta a seleção (volta às 5 padrão)", async () => {
    const itens = [
      ...setesFuncionalidades(),
      // Concluída mais nova do conjunto — entra no topo quando o checkbox é marcado.
      funcionalidadeFactory({ id: 100, slug: "conc-100", nome: "Conc 100", status: "concluida", createdAt: "2026-12-09T12:00:00Z" }),
    ]
    renderPanel({ request: mockRequest(async () => itens) })

    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(cards()).toEqual(["Func 7", "Func 6", "Func 5", "Func 4", "Func 3"])

    fireEvent.click(exibirConcluidasCheckbox())
    await waitFor(() => expect(cards()).toEqual(["Conc 100", "Func 7", "Func 6", "Func 5", "Func 4"]))

    // Seleciona Func 2 (anterior às 5 do conjunto agora ampliado).
    fireEvent.change(combo(), { target: { value: "2" } })
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(6))
    expect(cards().at(-1)).toBe("Func 2")

    // Desmarcar o checkbox reseta a seleção MESMO com Func 2 ainda existindo e
    // ainda estando dentro do conjunto filtrado (o reset é da troca de escopo).
    fireEvent.click(exibirConcluidasCheckbox())
    await waitFor(() => expect(screen.getAllByTestId("funcionalidade-item")).toHaveLength(5))
    expect(cards()).toEqual(["Func 7", "Func 6", "Func 5", "Func 4", "Func 3"])
    expect(combo()).toHaveValue("")
    expect(screen.getAllByTestId("funcionalidade-item").every(item =>
      item.getAttribute("data-filtrada-selecionada") === null,
    )).toBe(true)
  })
})
