import { Inject, Injectable, Logger } from "@nestjs/common"
import { and, desc, eq, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/mysql-core"
import { tituloTarefaErro } from "@biblioteca-global/shared"
import {
  projetosCaptados,
  tarefaEventos,
  tarefas,
} from "../../../../../projects/gerenteagentes/schema"
import {
  PROJECT_DB_FACTORY,
  type ProjectDbFactory,
} from "./project-db.factory"
import { GESTAO_GLOBAL_TASKS_REPOSITORY } from "../../common/types"

/** O schema de tarefas do GestaoGlobal vive no projeto gerenteagentes. */
export const GESTAO_GLOBAL_PROJECT_ID = 640

export interface ApiErrorTaskInput {
  /**
   * ID do projeto da PLATAFORMA (escopo do token — PoC §5.3). Nunca é usado
   * como `tarefas.projeto_id`: o repositório traduz para o cadastro captado
   * do catálogo do Gerente de Agentes (ver `resolverProjetoCaptado`).
   */
  projetoId: number
  /** Chave canônica do endpoint (`montarEndpointCanonico`, subtarefa 2). */
  endpoint: string
  /**
   * Método HTTP. Redundante com a chave canônica — permanece apenas como
   * rede de proteção para chamadas que enviem o caminho sem método.
   */
  method?: string
  status?: number
  message: string
  details?: unknown
}

/** Projeto captado no catálogo do Gerente de Agentes (fonte de `tarefas`). */
export interface ProjetoCaptadoResumo {
  id: number
  nome: string
  slug: string
}

export interface ApiErrorTask {
  id: number
  /** ID do projeto no catálogo do Gerente de Agentes (`projetos_captados.id`). */
  projetoId: number
  titulo: string
  descricao: string | null
}

/**
 * Estes estados encerram a ocorrência. Uma nova falha do mesmo endpoint pode
 * abrir outra tarefa depois que a tarefa anterior chegou a um deles.
 * `deployada` e `finalizada` são valores legados ainda presentes na base.
 *
 * A regra canônica de status derivado (`motor-v3/src/status/DerivedTaskStatus.ts`)
 * também trata `completed` como terminal — porém, para o dedupe por endpoint,
 * `completed` só fecha a ocorrência quando é veredito puro: verificação sem
 * subtarefa alguma (caso 1347 — defeito confirmado, nada corrigido). Verificação
 * com subtarefas já virou correção em andamento; aí quem decide o fechamento é
 * o desfecho dela (terminal_status/subtarefas/deploy/integração), não o status.
 */
const STATUS_TERMINAIS = ["cancelled", "failed", "motor_fix"] as const

/**
 * Desfechos que ENCERRAM a tarefa de CORREÇÃO para o efeito de reincidência
 * (subtarefa 4 — "verificacao-confirmada-gera-correcao-1"). Diferem de
 * `STATUS_TERMINAIS` (ocorrência de verificação) porque uma correção
 * `completed` já é desfecho terminal (código concluído/integrado): tarefa
 * concluída/encerrada NUNCA recebe reincidência — o erro seguinte abre nova
 * detecção (regressão). `deploy succeeded` e `integração confirmada com todas
 * as subtarefas verificadas` completam o predicado (espelho canônico de
 * `DerivedTaskStatus`/`encontrarPorEndpoint`).
 */
const DESFECHOS_TERMINAIS_CORRECAO = ["cancelled", "failed", "motor_fix", "completed"] as const

/** Evento de reincidência gravado em `tarefa_eventos` (varchar(40) OK). */
export const EVENTO_REINCIDENCIA_VERIFICACAO = "verification_recurrence"

/** Evento que ancora o vínculo verificação→correção (`applyVerificationRouting`). */
const EVENTO_VERIFICATION_ROUTING = "verification_routing"

/** Autoria do registro automático de reincidência (monitor de erros da API). */
const ATOR_REINCIDENCIA = "api-error-monitor"

/** Persistência das tarefas de erro no schema do GestaoGlobal. */
@Injectable()
export class GestaoGlobalTasksRepository {
  private readonly logger = new Logger(GestaoGlobalTasksRepository.name)

  constructor(
    @Inject(PROJECT_DB_FACTORY) private readonly factory: ProjectDbFactory,
  ) {}

  private async db() {
    // A seleção do database é fixa e feita pela fábrica; nunca vem do request.
    return this.factory.obter({ id: GESTAO_GLOBAL_PROJECT_ID })
  }

  /**
   * Mapeamento de projeto: o request carrega o ID do projeto da plataforma
   * (ex.: TaQui = 6611), mas `tarefas` e `projetos_captados` vivem no catálogo
   * do Gerente de Agentes (projeto_640) e `tarefas.projeto_id` referencia
   * `projetos_captados.id`. Sem esta tradução o insert viola a FK e a
   * deduplicação nunca casa (compararia o id errado).
   *
   * Mesmo vínculo usado pelo HelpDesk (`plataforma_projeto_id`).
   */
  async resolverProjetoCaptado(
    plataformaProjetoId: number,
  ): Promise<ProjetoCaptadoResumo | undefined> {
    const [projeto] = await (await this.db())
      .select({
        id: projetosCaptados.id,
        nome: projetosCaptados.nome,
        slug: projetosCaptados.slug,
      })
      .from(projetosCaptados)
      .where(eq(projetosCaptados.plataformaProjetoId, plataformaProjetoId))
      .limit(1)
    return projeto
  }

  /**
   * Chave canônica pronta para o título e a deduplicação. O endpoint já vem
   * canônico do filtro/relato; o método só é prefixado quando o chamador
   * envia o caminho cru (defesa contra título e dedup divergentes).
   */
  private endpointCanonico(input: ApiErrorTaskInput): string {
    const endpoint = input.endpoint.trim()
    const metodo = (input.method ?? "").trim().toUpperCase()
    if (metodo === "" || endpoint.toUpperCase().startsWith(`${metodo} `)) {
      return endpoint
    }
    return `${metodo} ${endpoint}`
  }

  private descricaoDoErro(
    input: ApiErrorTaskInput,
    endpoint: string,
    projeto: ProjetoCaptadoResumo,
  ): string {
    return [
      `Projeto: ${projeto.nome} (#${projeto.id}, plataforma #${input.projetoId})`,
      `Endpoint: ${endpoint}`,
      input.status === undefined ? undefined : `Status HTTP: ${input.status}`,
      `Mensagem: ${input.message}`,
      input.details === undefined ? undefined : `Detalhes: ${JSON.stringify(input.details)}`,
    ].filter((parte): parte is string => parte !== undefined).join("\n")
  }

  /**
   * Consulta somente uma ocorrência ainda ativa no projeto informado
   * (`projetos_captados.id`).
   *
   * Deduplicação por deploy: a ocorrência deixa de bloquear novas tarefas do
   * mesmo endpoint quando o defeito já foi publicado — fato registrado em
   * `deploy_requests` (`status = 'succeeded'`), que é o mesmo critério usado
   * pelo gate de promoção do Motor. Enquanto não há deploy, a primeira tarefa
   * criada continua representando o endpoint; sem ela, cada requisição
   * falhando abriria uma tarefa nova.
   *
   * Veredito puro também encerra (tarefa "verificacao-confirmada-gera-correcao-1",
   * subtarefa 3): verificação com `terminal_status='completed'` e ZERO
   * subtarefas fecha como status derivado `closed` (regra canônica de
   * DerivedTaskStatus) — ou seja, terminou SEM gerar correção alguma (caso real
   * 1347). Ela NÃO pode continuar silenciando novos erros do mesmo endpoint:
   * reincidência deve abrir NOVA detecção. Critérios antigos permanecem intactos;
   * verificação `completed` COM subtarefas continua ativa até seu próprio desfecho.
   */
  async encontrarPorEndpoint(endpoint: string, projetoId: number) {
    const titulo = tituloTarefaErro(endpoint)
    const resultado = await (await this.db())
      .select({
        id: tarefas.id,
        projetoId: tarefas.projetoId,
        titulo: tarefas.titulo,
        descricao: tarefas.descricao,
      })
      .from(tarefas)
      .where(and(
        eq(tarefas.projetoId, projetoId),
        eq(tarefas.titulo, titulo),
        // O status materializado foi removido de `tarefas`. A tarefa ativa é
        // identificada pelos fatos operacionais, que são a fonte de verdade.
        sql`NOT EXISTS (
          SELECT 1 FROM task_runtime_facts f
          WHERE f.tarefa_id = ${tarefas.id}
            AND (
              f.terminal_status IN (${sql.join(STATUS_TERMINAIS.map((status) => sql`${status}`), sql`, `)})
              OR (
                f.integration_confirmed_at IS NOT NULL
                AND EXISTS (SELECT 1 FROM subtarefas s WHERE s.tarefa_id = ${tarefas.id})
                AND NOT EXISTS (
                  SELECT 1 FROM subtarefas s
                  WHERE s.tarefa_id = ${tarefas.id}
                    AND s.status NOT IN ('verified', 'superseded')
                )
              )
              OR (
                f.terminal_status = 'completed'
                AND NOT EXISTS (SELECT 1 FROM subtarefas s WHERE s.tarefa_id = ${tarefas.id})
              )
              OR EXISTS (SELECT 1 FROM deploy_requests d WHERE d.tarefa_id = ${tarefas.id} AND d.status = 'succeeded')
            )
        )`,
      ))
      .limit(1)
    return resultado[0]
  }

  /**
   * Correção em aberto vinculada a uma detecção do endpoint (subtarefa 4).
   *
   * O achado segue o VÍNCULO em `tarefa_eventos` (evento `verification_routing`
   * gravado por `applyVerificationRouting`, payload com `routedTaskExternalId`
   * determinístico) e NÃO por matching de título: a tarefa roteada tem título
   * próprio (`buildRoutedTaskTitle`). A correção pode estar em OUTRO projeto
   * (roteamento cross-project) — o vínculo é a única fonte.
   *
   * "Em aberto" = nenhum desfecho terminal: sem `terminal_status` terminal,
   * sem deploy succeeded e sem integração confirmada com subtarefas todas
   * verificadas. Cobrem os estados pausada/pending/running/bloqueada/
   * aguardando deploy (a correção roteada nasce pausada, sem linha em
   * `task_runtime_facts`).
   */
  private async buscarCorrecaoEmAberto(
    titulo: string,
    projetoId: number,
  ): Promise<{
    ocorrenciaId: number
    ocorrenciaExternalId: string | null
    correcaoId: number
    correcaoExternalId: string | null
    correcaoProjetoId: number
    correcaoTitulo: string
    correcaoDescricao: string | null
  } | undefined> {
    const ocorrencia = alias(tarefas, "ocorrencia_reincidencia")
    const correcao = alias(tarefas, "correcao_reincidencia")
    const linhas = await (await this.db())
      .select({
        ocorrenciaId: ocorrencia.id,
        ocorrenciaExternalId: ocorrencia.externalId,
        correcaoId: correcao.id,
        correcaoExternalId: correcao.externalId,
        correcaoProjetoId: correcao.projetoId,
        correcaoTitulo: correcao.titulo,
        correcaoDescricao: correcao.descricao,
      })
      .from(ocorrencia)
      .innerJoin(
        tarefaEventos,
        and(
          eq(tarefaEventos.tarefaId, ocorrencia.id),
          eq(tarefaEventos.evento, EVENTO_VERIFICATION_ROUTING),
        ),
      )
      .innerJoin(
        correcao,
        sql`correcao_reincidencia.external_id = JSON_UNQUOTE(JSON_EXTRACT(${tarefaEventos.payload}, '$.routedTaskExternalId'))`,
      )
      .where(and(
        eq(ocorrencia.projetoId, projetoId),
        eq(ocorrencia.titulo, titulo),
        sql`NOT EXISTS (
          SELECT 1 FROM task_runtime_facts f
          WHERE f.tarefa_id = correcao_reincidencia.id
            AND f.terminal_status IN (${sql.join(
              DESFECHOS_TERMINAIS_CORRECAO.map((status) => sql`${status}`),
              sql`, `,
            )})
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM deploy_requests d
          WHERE d.tarefa_id = correcao_reincidencia.id AND d.status = 'succeeded'
        )`,
        sql`NOT (
          EXISTS (
            SELECT 1 FROM task_runtime_facts f
            WHERE f.tarefa_id = correcao_reincidencia.id
              AND f.integration_confirmed_at IS NOT NULL
          )
          AND EXISTS (SELECT 1 FROM subtarefas s WHERE s.tarefa_id = correcao_reincidencia.id)
          AND NOT EXISTS (
            SELECT 1 FROM subtarefas s
            WHERE s.tarefa_id = correcao_reincidencia.id
              AND s.status NOT IN ('verified', 'superseded')
          )
        )`,
      ))
      .orderBy(desc(ocorrencia.id), desc(tarefaEventos.id))
      .limit(1)
    return linhas[0]
  }

  /**
   * Reincidência enquanto a correção está em aberto (subtarefa 4 — parte 3 da
   * tarefa "verificacao-confirmada-gera-correcao-1").
   *
   * Chamada por `criarTarefaErro` somente quando NÃO há ocorrência ativa para o
   * endpoint (a verificação já fechou — caso 1347 pós-subtarefa 3). Se existir
   * correção vinculada ainda não terminada, o novo erro NÃO abre verificação nem
   * correção nova: grava reincidência em `tarefa_eventos` VINCULADA À CORREÇÃO
   * (tarefa_id da correção; a ocorrência original é terminal e nunca recebe
   * reincidência), com âncora determinística `(correção, ocorrência)` e
   * contagem incrementada no próprio payload. Idempotência no padrão do
   * código: UPDATE atômico quando o evento canônico existe; INSERT
   * `... SELECT ... WHERE NOT EXISTS` na primeira reincidência (reprocesso não
   * duplica). Formato do evento documentado em
   * `projects/gerenteagentes/docs/SEMANTICA-CLOSED-E-VEREDITO-CROSS-PROJECT.md` §6.
   *
   * Retorna a tarefa de correção (a ocorrência "vive" nela) quando absorveu,
   * ou `undefined` quando não há correção em aberto — e a criação de nova
   * detecção segue o fluxo normal.
   */
  private async registrarReincidencia(input: {
    endpoint: string
    titulo: string
    projetoId: number
    status?: number
    message: string
  }): Promise<ApiErrorTask | undefined> {
    const alvo = await this.buscarCorrecaoEmAberto(input.titulo, input.projetoId)
    if (!alvo) return undefined

    const agora = new Date().toISOString()
    const mensagem = input.message.trim().slice(0, 300)
    const db = await this.db()

    // 1) Incremento do evento canônico (o mais antigo para o par
    // correção↔ocorrência) em SQL atômico — JSON_SET evita read-modify-write
    // e UPDATE ... ORDER BY id LIMIT 1 mantém UMA única linha canônica mesmo
    // se uma corrida antiga tenha duplicado o evento.
    const [update] = await db
      .update(tarefaEventos)
      .set({
        payload: sql`JSON_SET(
          ${tarefaEventos.payload},
          '$.contagem', CAST(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${tarefaEventos.payload}, '$.contagem')), '0') AS UNSIGNED) + 1,
          '$.ultimaReincidenciaEm', ${agora},
          '$.ultimoErro', JSON_OBJECT('status', ${input.status ?? null}, 'mensagem', ${mensagem})
        )`,
      })
      .where(and(
        eq(tarefaEventos.tarefaId, alvo.correcaoId),
        eq(tarefaEventos.evento, EVENTO_REINCIDENCIA_VERIFICACAO),
        sql`JSON_EXTRACT(${tarefaEventos.payload}, '$.origemTarefaId') = ${alvo.ocorrenciaId}`,
      ))
      .orderBy(tarefaEventos.id)
      .limit(1)
    const impactadas = Number((update as { affectedRows?: number } | undefined)?.affectedRows ?? 0)

    if (impactadas === 0) {
      // 2) Primeira reincidência: INSERT idempotente no padrão canônico de
      // `applyVerificationRouting` (`INSERT ... SELECT ... WHERE NOT EXISTS` — a
      // âncora determinística é reavaliada no momento da escrita; reprocesso não
      // duplica). Colunas nomeadas à mão: `id` é auto-incremento.
      const payloadInicial = {
        correcaoExternalId: alvo.correcaoExternalId,
        origemTarefaId: alvo.ocorrenciaId,
        origemTarefaExternalId: alvo.ocorrenciaExternalId,
        ocorrenciaProjetoId: input.projetoId,
        endpoint: input.endpoint,
        contagem: 1,
        primeiraReincidenciaEm: agora,
        ultimaReincidenciaEm: agora,
        ultimoErro: { status: input.status ?? null, mensagem },
      }
      await db.execute(sql`
        INSERT INTO tarefa_eventos
          (tarefa_id, tarefa_external_id, evento, ator, origem, payload, created_at)
        SELECT ${alvo.correcaoId}, ${alvo.correcaoExternalId},
               ${EVENTO_REINCIDENCIA_VERIFICACAO}, ${ATOR_REINCIDENCIA}, 'motor',
               ${JSON.stringify(payloadInicial)}, NOW()
        FROM DUAL
        WHERE EXISTS (SELECT 1 FROM tarefas o WHERE o.id = ${alvo.ocorrenciaId})
          AND NOT EXISTS (
            SELECT 1 FROM tarefa_eventos x
            WHERE x.tarefa_id = ${alvo.correcaoId}
              AND x.evento = ${EVENTO_REINCIDENCIA_VERIFICACAO}
              AND JSON_EXTRACT(x.payload, '$.origemTarefaId') = ${alvo.ocorrenciaId}
          )`)
    }

    this.logger.debug(
      `Reincidência absorvida pela correção ${alvo.correcaoExternalId ?? alvo.correcaoId} (endpoint ${input.endpoint}) — nenhuma tarefa nova criada`,
    )
    return {
      id: alvo.correcaoId,
      projetoId: alvo.correcaoProjetoId,
      titulo: alvo.correcaoTitulo,
      descricao: alvo.correcaoDescricao,
    }
  }

  /**
   * Cria uma tarefa para a ocorrência, mantendo uma única ocorrência ativa por
   * endpoint e projeto. Ocorrências concluídas (inclusive por deploy) não
   * bloqueiam novas criações — EXCETO enquanto houver correção vinculada em
   * aberto (subtarefa 4): nesse caso a reincidência é absorvida (evento
   * `verification_recurrence` na correção) e nenhuma tarefa nova nasce.
   *
   * Retorna `undefined` quando o projeto da plataforma ainda não foi captado
   * no catálogo — sem `projetos_captados` não há FK válida para `tarefas`.
   */
  async criarTarefaErro(input: ApiErrorTaskInput): Promise<ApiErrorTask | undefined> {
    const projeto = await this.resolverProjetoCaptado(input.projetoId)
    if (!projeto) {
      this.logger.warn(
        `Projeto da plataforma ${input.projetoId} não está cadastrado em projetos_captados; a ocorrência não virou tarefa`,
      )
      return undefined
    }

    const endpoint = this.endpointCanonico(input)
    const titulo = tituloTarefaErro(endpoint)
    const existente = await this.encontrarPorEndpoint(endpoint, projeto.id)
    if (existente) return existente

    const reincidencia = await this.registrarReincidencia({
      endpoint,
      titulo,
      projetoId: projeto.id,
      status: input.status,
      message: input.message,
    })
    if (reincidencia) return reincidencia

    const descricao = this.descricaoDoErro(input, endpoint, projeto)

    // Detecção automática de erro (task-p1-1365 / task-p1-1370): a tarefa nasce
    // INICIADA e com auto-start. `autoStart: true` é o que o motor lê para
    // despachar sem ação humana (o default do schema, false, deixaria a tarefa
    // eternamente dependente do botão Iniciar) e `pausedAt: null` é o estado de
    // quem já foi iniciada — explicitar a coluna protege contra mudança de
    // default. O tipo passou de "verificacao" para "desenvolvimento"
    // (task-p1-1370, subtarefa 2405): toda ocorrência nova da detecção automática
    // vira tarefa de DESENVOLVIMENTO, não mais de verificação; 'desenvolvimento'
    // é valor válido no mysqlEnum tarefas.tipo (inclusive o default do schema).
    const inserida = await (await this.db())
      .insert(tarefas)
      .values({
        projetoId: projeto.id,
        titulo,
        descricao,
        tipo: "desenvolvimento",
        autoStart: true,
        pausedAt: null,
      })
      .$returningId()
    const id = inserida[0]?.id
    if (id === undefined) return undefined
    return { id, projetoId: projeto.id, titulo, descricao }
  }

  // Alias semântico para consumidores que tratam o método como upsert idempotente.
  async registrarErro(input: ApiErrorTaskInput): Promise<ApiErrorTask | undefined> {
    return this.criarTarefaErro(input)
  }
}

export { GESTAO_GLOBAL_TASKS_REPOSITORY }
