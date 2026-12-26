// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { tituloTarefaErro } from "@biblioteca-global/shared"
import { GestaoGlobalTasksRepository } from "../gestao-global-tasks.repository"
import type { ProjectDbFactory } from "../project-db.factory"

interface ProjetoCaptado {
  id: number
  nome: string
  slug: string
}

interface TarefaExistente {
  id: number
  projetoId: number
  titulo: string
  descricao: string | null
}

/** Linha devolvida por `buscarCorrecaoEmAberto` (join tarefa↔evento↔correção). */
interface CorrecaoEmAberto {
  ocorrenciaId: number
  ocorrenciaExternalId: string | null
  correcaoId: number
  correcaoExternalId: string | null
  correcaoProjetoId: number
  correcaoTitulo: string
  correcaoDescricao: string | null
}

interface Cenario {
  projeto?: ProjetoCaptado
  existente?: TarefaExistente
  /** undefined/sem linha = nenhuma correção vinculada em aberto. */
  correcaoEmAberto?: CorrecaoEmAberto
  /** affectedRows do UPDATE do evento canônico (0 = primeira reincidência). */
  updateAffectedRows?: number
  idInserido?: number
}

/**
 * Fábrica falsa com o mínimo das cadeias do drizzle usadas pelo repositório:
 * três selects encadeáveis (projeto captado, ocorrência ativa e o join
 * correção-em-aberto com `innerJoin`), o `update().set().where().orderBy().limit()`
 * da contagem (resolve em `[{ affectedRows }]`), o `insert().values().$returningId()`
 * da detecção e o `execute(sql)` do INSERT...SELECT idempotente do evento de
 * reincidência.
 */
function criarCenario(cenario: Cenario) {
  const selecoes: unknown[][] = [
    [cenario.projeto],
    [cenario.existente],
    cenario.correcaoEmAberto === undefined ? [] : [cenario.correcaoEmAberto],
  ]
  const atualizacoes: Array<Record<string, unknown>> = []
  const executados: unknown[] = []
  const inseridos: Array<Record<string, unknown>> = []

  /** Cadeia select genérica: resolve (uma única vez) no primeiro await/then. */
  const cadeiaSelect = () => {
    let promessa: Promise<unknown[]> | null = null
    const resolver = () => (promessa ??= Promise.resolve(selecoes.shift() ?? []))
    const obj: Record<string, unknown> = {
      then: (
        resolve: (valor: unknown[]) => void,
        rejeitar?: (erro: unknown) => void,
      ) => resolver().then(resolve, rejeitar),
    }
    for (const passo of ["from", "innerJoin", "where", "orderBy", "limit"]) {
      obj[passo] = () => obj
    }
    return obj
  }

  const db = {
    select: () => cadeiaSelect(),
    update: () => {
      let valores: Record<string, unknown> = {}
      const obj: Record<string, unknown> = {
        set: (novo: Record<string, unknown>) => {
          valores = novo
          return obj
        },
        then: (
          resolve: (valor: unknown[]) => void,
          rejeitar?: (erro: unknown) => void,
        ) => {
          atualizacoes.push(valores)
          return Promise.resolve([
            { affectedRows: cenario.updateAffectedRows ?? 0 },
          ]).then(resolve, rejeitar)
        },
      }
      for (const passo of ["where", "orderBy", "limit"]) obj[passo] = () => obj
      return obj
    },
    insert: () => ({
      values: (valores: Record<string, unknown>) => {
        inseridos.push(valores)
        return {
          $returningId: async () =>
            cenario.idInserido === undefined ? [] : [{ id: cenario.idInserido }],
        }
      },
    }),
    execute: async (consulta: unknown) => {
      executados.push(consulta)
      return [{ affectedRows: 1 }]
    },
  }

  const factory = { obter: vi.fn(async () => db) }
  return {
    repository: new GestaoGlobalTasksRepository(
      factory as unknown as ProjectDbFactory,
    ),
    obter: factory.obter,
    inseridos,
    executados,
    atualizacoes,
  }
}

const PROJETO_TAQUI: ProjetoCaptado = { id: 7, nome: "TaQui", slug: "taqui" }

describe("GestaoGlobalTasksRepository — tarefas de erro", () => {
  it("mapeia o projeto da plataforma para o cadastro captado ao gravar", async () => {
    const { repository, obter, inseridos } = criarCenario({
      projeto: PROJETO_TAQUI,
      idInserido: 99,
    })

    const tarefa = await repository.criarTarefaErro({
      projetoId: 6611,
      endpoint: "GET /api/taqui/clientes/:id",
      method: "get",
      status: 500,
      message: "Falha inesperada",
    })

    // O catálogo do Gerente de Agentes é o único database acessado — o id da
    // plataforma nunca vira database nem `tarefas.projeto_id`.
    expect(obter).toHaveBeenCalledWith({ id: 640 })
    expect(obter).not.toHaveBeenCalledWith({ id: 6611 })
    expect(inseridos).toHaveLength(1)
    expect(inseridos[0]).toMatchObject({
      projetoId: 7,
      titulo: tituloTarefaErro("GET /api/taqui/clientes/:id"),
      tipo: "desenvolvimento",
    })
    expect(tarefa).toMatchObject({ id: 99, projetoId: 7 })
  })

  it("grava o título canônico do endpoint e não repete o método na descrição", async () => {
    const { repository, inseridos } = criarCenario({
      projeto: PROJETO_TAQUI,
      idInserido: 5,
    })

    await repository.criarTarefaErro({
      projetoId: 6611,
      endpoint: "POST /api/taqui/clientes",
      method: "post",
      status: 400,
      message: "Coluna desconhecida: foo",
    })

    const gravado = inseridos[0] ?? {}
    expect(gravado.titulo).toBe("Detecção automática de Erro: POST /api/taqui/clientes")
    const descricao = String(gravado.descricao)
    expect(descricao).toContain("Endpoint: POST /api/taqui/clientes")
    expect(descricao).not.toContain("POST POST")
    expect(descricao).toContain("Status HTTP: 400")
    expect(descricao).toContain("Projeto: TaQui (#7, plataforma #6611)")
  })

  it("prefixa o método quando o chamador envia apenas o caminho", async () => {
    const { repository, inseridos } = criarCenario({
      projeto: PROJETO_TAQUI,
      idInserido: 6,
    })

    await repository.criarTarefaErro({
      projetoId: 6611,
      endpoint: "/api/taqui/clientes",
      method: "post",
      message: "Falha",
    })

    const gravado = inseridos[0] ?? {}
    expect(gravado.titulo).toBe("Detecção automática de Erro: POST /api/taqui/clientes")
    expect(String(gravado.descricao)).toContain("Endpoint: POST /api/taqui/clientes")
  })

  it("nasce iniciada e com auto-start (task-p1-1365): autoStart=true e pausedAt=null", async () => {
    const { repository, inseridos } = criarCenario({
      projeto: PROJETO_TAQUI,
      idInserido: 11,
    })

    await repository.criarTarefaErro({
      projetoId: 6611,
      endpoint: "GET /api/taqui/clientes/:id",
      method: "get",
      status: 500,
      message: "Falha inesperada",
    })

    // Sem `autoStart` a tarefa fica dependendo do botão Iniciar; sem
    // `pausedAt` explícito ela herdaria a pausa do default/criador humano.
    const gravado = inseridos[0] ?? {}
    expect(gravado.autoStart).toBe(true)
    expect(gravado.pausedAt ?? null).toBeNull()
  })

  it("reaproveita a ocorrência ativa do mesmo endpoint (deduplicação por deploy)", async () => {
    const existente: TarefaExistente = {
      id: 42,
      projetoId: 7,
      titulo: tituloTarefaErro("GET /api/taqui/clientes/:id"),
      descricao: "Projeto: TaQui (#7, plataforma #6611)",
    }
    const { repository, inseridos } = criarCenario({
      projeto: PROJETO_TAQUI,
      existente,
    })

    const tarefa = await repository.criarTarefaErro({
      projetoId: 6611,
      endpoint: "GET /api/taqui/clientes/:id",
      method: "get",
      status: 500,
      message: "Falha repetida",
    })

    expect(tarefa).toEqual(existente)
    expect(inseridos).toHaveLength(0)
  })

  it("não cria tarefa quando o projeto da plataforma ainda não foi captado", async () => {
    const { repository, inseridos } = criarCenario({ projeto: undefined })

    const tarefa = await repository.criarTarefaErro({
      projetoId: 6611,
      endpoint: "GET /api/taqui/clientes",
      method: "get",
      status: 500,
      message: "Falha",
    })

    expect(tarefa).toBeUndefined()
    expect(inseridos).toHaveLength(0)
  })

  it("trunca o título no limite de tarefas.titulo", async () => {
    const endpoint = `GET /api/taqui/${"recurso-muito-longo/".repeat(20)}:id`
    const { repository, inseridos } = criarCenario({
      projeto: PROJETO_TAQUI,
      idInserido: 8,
    })

    await repository.criarTarefaErro({
      projetoId: 6611,
      endpoint,
      method: "get",
      message: "Falha",
    })

    const titulo = String((inseridos[0] ?? {}).titulo)
    expect(titulo.length).toBeLessThanOrEqual(200)
    expect(titulo.startsWith("Detecção automática de Erro: GET /api/taqui/")).toBe(true)
  })
})

describe("GestaoGlobalTasksRepository — reincidência enquanto a correção está em aberto (subtarefa 4)", () => {
  const CORRECAO: CorrecaoEmAberto = {
    ocorrenciaId: 1347,
    ocorrenciaExternalId: null,
    correcaoId: 9001,
    correcaoExternalId: "task-p7-via-task-1347",
    correcaoProjetoId: 7,
    correcaoTitulo: "Corrigir 400 em GET /api/gerenteagentes/prompts",
    correcaoDescricao: "Tarefa de correção criada automaticamente pelo Motor",
  }

  const ENTRADA = {
    projetoId: 6611,
    endpoint: "GET /api/gerenteagentes/prompts",
    method: "get",
    status: 400,
    message: "linha fora do catálogo no catálogo de prompts",
  }

  it("absorve a reincidência na correção em aberto sem criar nenhuma tarefa", async () => {
    const { repository, inseridos, executados, atualizacoes } = criarCenario({
      projeto: PROJETO_TAQUI,
      correcaoEmAberto: CORRECAO,
      updateAffectedRows: 1,
    })

    const tarefa = await repository.criarTarefaErro(ENTRADA)

    // Nenhuma tarefa nova (detecção nem correção) — nem INSERT do evento
    // (o evento canônico já existia e foi incrementado pelo UPDATE).
    expect(inseridos).toHaveLength(0)
    expect(executados).toHaveLength(0)
    expect(atualizacoes).toHaveLength(1)
    // A ocorrência "vive" na correção: retorno aponta para ela.
    expect(tarefa).toEqual({
      id: CORRECAO.correcaoId,
      projetoId: CORRECAO.correcaoProjetoId,
      titulo: CORRECAO.correcaoTitulo,
      descricao: CORRECAO.correcaoDescricao,
    })
  })

  it("primeira reincidência registra o evento via INSERT idempotente (update sem linhas)", async () => {
    const { repository, inseridos, executados, atualizacoes } = criarCenario({
      projeto: PROJETO_TAQUI,
      correcaoEmAberto: CORRECAO,
      updateAffectedRows: 0,
    })

    const tarefa = await repository.criarTarefaErro(ENTRADA)

    expect(inseridos).toHaveLength(0) // nenhuma TAREFA nova
    expect(atualizacoes).toHaveLength(1) // tentativa de incremento
    expect(executados).toHaveLength(1) // INSERT ... SELECT ... WHERE NOT EXISTS
    expect(tarefa?.id).toBe(CORRECAO.correcaoId)
  })

  it("sem correção vinculada em aberto, a criação de nova detecção segue normal", async () => {
    const { repository, inseridos, atualizacoes } = criarCenario({
      projeto: PROJETO_TAQUI,
      correcaoEmAberto: undefined,
      idInserido: 77,
    })

    const tarefa = await repository.criarTarefaErro(ENTRADA)

    expect(atualizacoes).toHaveLength(0)
    expect(inseridos).toHaveLength(1)
    expect(inseridos[0]).toMatchObject({
      projetoId: 7,
      titulo: tituloTarefaErro("GET /api/gerenteagentes/prompts"),
      tipo: "desenvolvimento",
    })
    expect(tarefa?.id).toBe(77)
  })

  it("ocorrência ainda ativa deduplica antes de qualquer checagem de reincidência", async () => {
    const existente: TarefaExistente = {
      id: 42,
      projetoId: 7,
      titulo: tituloTarefaErro("GET /api/gerenteagentes/prompts"),
      descricao: "ocorrência em aberto",
    }
    const { repository, inseridos, atualizacoes, executados } = criarCenario({
      projeto: PROJETO_TAQUI,
      existente,
      correcaoEmAberto: CORRECAO,
      updateAffectedRows: 1,
    })

    const tarefa = await repository.criarTarefaErro(ENTRADA)

    // Com verificação ativa, o comportamento vigente é preservado: dedup para a
    // ocorrência — a correção NÃO recebe reincidência nesta etapa.
    expect(tarefa).toEqual(existente)
    expect(inseridos).toHaveLength(0)
    expect(atualizacoes).toHaveLength(0)
    expect(executados).toHaveLength(0)
  })
})
