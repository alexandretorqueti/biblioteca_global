/**
 * Mecanismo de extensão por projeto do CRUD genérico (tenancy intra-projeto).
 *
 * O CRUD genérico atende todos os projetos; regras de escopo de dados
 * específicas (ex.: filtro row-level por organização no
 * gestao-de-tarefas-global) NÃO podem viver espalhadas no CrudService nem
 * afetar outros slugs. Cada projeto que precisa de regras próprias registra
 * uma `ExtensaoEscopoCrud` no token `CRUD_ESCOPO_EXTENSIONS` (providers do
 * crud.module). O CrudService consulta a extensão pelo slug da sessão:
 * sem extensão registrada → comportamento 100% inalterado.
 *
 * Contratos:
 * - `contextoDaSessao`: traduz o escopo de organização resolvido pelo guard
 *   (req.escopoOrganizacao) no contexto de negócio; lança Forbidden quando a
 *   sessão não pode operar dados do projeto.
 * - `condicaoLeitura`: condição SQL extra aplicada a listar/detalhar
 *   (undefined = sem restrição adicional). Leitura de registro fora do
 *   escopo responde como não encontrada (404) pela ausência natural da linha.
 * - `prepararCorpo`: mutação do corpo (chaves snake_case, pré-Zod) antes da
 *   validação — escrita força o valor de escopo da sessão ignorando o body.
 * - `validarEscrita`: validação de consistência pós-Zod (chaves = props do
 *   Drizzle) com o banco aberto — FKs precisam pertencer ao mesmo escopo.
 * - `operacaoBloqueada`: operações integralmente vetadas para colaboradores
 *   (retorna o motivo → 403). Consultada também com `"read"` em
 *   listar/detalhar — extensões que bloqueiam o resource para QUALQUER
 *   operação (ex.: a tabela `cofre` no marketingglobal) vetam a leitura
 *   pelo CRUD genérico; implementações que só bloqueiam escritas devem
 *   retornar `undefined` para `"read"`.
 * - `condicaoPivotOposto`: escopo da checagem de existência do lado oposto
 *   de pivôs N:N (ex.: tags da tarefa precisam ser da mesma organização).
 * - `posEscrita` (opcional): ação de negócio após o commit de create/update
 *   (ex.: propagação de alcance de WhatsApp ao agente — REQ-D-009).
 * - `transformarPreGravacao` (opcional): transformação dos valores
 *   imediatamente antes do INSERT/UPDATE (ex.: cifra de credenciais na
 *   gravação — REQ-F-024).
 */
import type { Column, SQL } from "drizzle-orm"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { CampoPivot } from "@biblioteca-global/schema-tools"
import type { ProjetoDb } from "../project-db.factory"

/** Contexto de negócio mínimo consumido pelas extensões (já validado). */
export interface ContextoEscopoCrud {
  organizacaoId: number
  colaboradorId: number
  perfil: string
}

export type OperacaoEscopoCrud = "create" | "update" | "delete" | "read"

export interface ExtensaoEscopoCrud {
  /** Slug do projeto ao qual a extensão se aplica (1 extensão por slug). */
  readonly slug: string

  /**
   * Traduz o contexto de organização da request (preenchido pelo guard de
   * tenancy) para o contexto de negócio. Lança `ForbiddenException` quando a
   * sessão não tem acesso a dados de negócio (ex.: master da plataforma).
   *
   * `perfilSessao` é o perfil real da sessão resolvido do token
   * (`ProjetoResumo.perfil`, server-side) — aditivo retrocompatível: extensões
   * que não o consomem mantêm a assinatura de 1 parâmetro. Extensões sem
   * tenancy (vitrine) podem usá-lo para regras por perfil
   * (ex.: condicaoLeitura do visualizador).
   */
  contextoDaSessao(escopoOrganizacao: unknown, perfilSessao?: string): ContextoEscopoCrud

  /** Condição de leitura (listar/detalhar) para o resource; undefined = livre. */
  condicaoLeitura(
    resource: string,
    tabela: MySqlTable,
    ctx: ContextoEscopoCrud,
  ): SQL | undefined

  /**
   * Prepara o corpo da escrita ANTES do Zod (chaves snake_case = nome de
   * coluna): força os campos de escopo da sessão ignorando valores do body.
   * `create` sempre garante o campo de escopo presente; `update` apenas
   * sobrescreve quando o campo veio no body.
   */
  prepararCorpo(
    tabela: MySqlTable,
    corpo: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void

  /**
   * Valida a escrita com o banco aberto (valores pós-Zod, chaves = props do
   * Drizzle). FKs apontando para fora do escopo → erro claro (400).
   */
  validarEscrita(
    db: ProjetoDb,
    tabela: MySqlTable,
    valores: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): Promise<void>

  /** Motivo do bloqueio total da operação para o resource; undefined = permitida. */
  operacaoBloqueada(
    resource: string,
    operacao: OperacaoEscopoCrud,
  ): string | undefined

  /**
   * Liberação de CRIAÇÃO além da regra padrão da plataforma
   * (admin/gerente/operador). `true` abre o resource ao perfil da sessão
   * (ex.: "qualquer usuário cria tarefa" no gestao-de-tarefas-global —
   * inclui operador/visualizador autenticados no escopo). undefined/false
   * mantém a regra padrão — outros projetos/perfis ficam inalterados.
   */
  perfilPodeCriar?(resource: string, perfil: string): boolean

  /**
   * Motivo de bloqueio da ATUALIZAÇÃO de um registro específico, avaliado com
   * o registro atual em mãos (depois do 404 de escopo, antes da gravação) —
   * `CrudService` converte o motivo em 409 (ConflictException). Regras por
   * estado do registro (ex.: tarefa fechada só evolui pela máquina de
   * estados) pertencem aqui, não ao CrudService. undefined = permitida.
   */
  motivoBloqueioAtualizacao?(
    resource: string,
    tabela: MySqlTable,
    linhaAtual: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
  ): string | undefined

  /**
   * Validação de domínio da ATUALIZAÇÃO com a linha atual em mãos (após o 404
   * de escopo e a regra por estado, antes de `validarEscrita`): permite regras
   * sobre o estado FINAL mesclado — campos enviados + linha atual (ex.: tarefa
   * sem prazo proíbe lembrete — setar lembrete em tarefa sem prazo, ou zerar o
   * prazo mantendo o lembrete, violam a regra; limpar o lembrete junto é válido).
   * Deve lançar `BadRequestException` com erro claro ao violar a regra.
   * Opcional: extensões sem regra não alteram o fluxo de update (demais
   * projetos permanecem intocados).
   */
  validarAtualizacao?(
    db: ProjetoDb,
    tabela: MySqlTable,
    campos: Record<string, unknown>,
    linhaAtual: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
  ): Promise<void> | void

  /**
   * Transformação dos valores IMEDIATAMENTE antes do INSERT/UPDATE
   * (chaves = props do Drizzle, pós-Zod e pós-`validarEscrita`/
   * `validarAtualizacao`): permite à extensão reescrever campos na gravação
   * (ex.: cifrar `credenciaisCifradas` de integrações — REQ-F-024). Muta
   * `valores` in-place. Opcional: extensões sem o hook mantêm o fluxo do
   * CrudService 100% inalterado (aditivo — nenhum projeto existente é
   * afetado; no-op default).
   */
  transformarPreGravacao?(
    tabela: MySqlTable,
    valores: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void

  /** Condição de escopo para a checagem de existência do lado oposto de pivot. */
  condicaoPivotOposto(
    campo: CampoPivot,
    ctx: ContextoEscopoCrud,
  ): SQL | undefined

  /**
   * Campos sensíveis a REMOVER da resposta (barreira de leitura por perfil).
   * Retorna as chaves da linha serializada (props do schema Drizzle) que não
   * podem ser entregues ao perfil da sessão. undefined/vazio = nada a ocultar.
   * Opcional: extensões sem regra de campo não alteram a resposta.
   */
  camposSensiveisNaLeitura?(
    resource: string,
    tabela: MySqlTable,
    ctx: ContextoEscopoCrud,
  ): string[]

  /**
   * Campos DERIVADOS readOnly acrescentados à linha serializada em
   * listar/detalhar (tarefa 1269/S5 — C7: contadores de uso e saldos de
   * cupons, que NÃO existem como colunas no schema). Muta `linhas` in-place
   * acrescentando chaves calculadas a partir do banco — jamais valores
   * graváveis: o Zod strict derivado do Drizzle rejeita as mesmas chaves em
   * create/update (nunca editáveis). Recebe o db do projeto já aberto.
   * Opcional: extensões sem o hook mantêm o fluxo do CrudService 100%
   * inalterado (aditivo — nenhum projeto existente é afetado; no-op default).
   */
  camposDerivadosNaLeitura?(
    db: ProjetoDb,
    tabela: MySqlTable,
    linhas: Record<string, unknown>[],
    ctx: ContextoEscopoCrud,
  ): Promise<void>

  /**
   * Cascata de exclusão para o resource: lista de [tabela, coluna-filho →
   * id do pai] que a extensão deve remover ANTES do DELETE da linha-mãe
   * (ordem = ordem de remoção). Vazia/undefined = sem filhos; o DELETE do
   * `CrudService` continua simples e idempotente. Opcional: extensões sem o
   * hook mantêm o fluxo do CrudService 100% inalterado (no-op default).
   * O DELETE do filho usa a própria condição FK da tabela-filha (o id do pai
   * é o valor que a FK referencia), de modo que `foreign_key_checks=0` e
   * `=1` removem exatamente as mesmas linhas (comportamento idem ao schema
   * com ON DELETE CASCADE). Ex.: `pedidos` da Vitrine IA remove
   * documentos, agentes_provisionados, integracoes_externas e
   * configuracoes_whatsapp (via agente) na ordem da dependência.
   */
  exclusaoCascata?(tabela: MySqlTable): ReadonlyArray<readonly [MySqlTable, Column]> | undefined

  /**
   * Motivo de bloqueio da EXCLUSÃO de um registro específico, avaliado com o
   * registro atual em mãos e o banco aberto (depois do 404 de escopo, ANTES
   * da `exclusaoCascata` e do DELETE) — o `CrudService` converte o motivo em
   * 409 (ConflictException). Regras de integridade de vínculo sobre o registro
   * (ex.: conta com canais vinculados não se exclui pelo CRUD genérico) pertencem
   * aqui, não ao `CrudService`. undefined = permitida. Opcional: extensões sem o
   * hook mantêm o fluxo de DELETE do CrudService 100% inalterado (aditivo —
   * nenhum projeto existente é afetado; no-op default).
   */
  motivoBloqueioExclusao?(
    db: ProjetoDb,
    tabela: MySqlTable,
    linhaAtual: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
  ): Promise<string | undefined> | string | undefined

  /**
   * Rejeição de campos sensíveis no corpo de escrita ANTES do Zod
   * (chaves snake_case = nome de coluna). Deve lançar `BadRequestException`
   * com erro claro quando o perfil da sessão não pode gravar esses campos.
   * Opcional: extensões sem regra de campo não validam nada.
   */
  rejeitarEscritaDeCamposSensiveis?(
    tabela: MySqlTable,
    corpo: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void

  /**
   * Ação de negócio APÓS o commit de create/update (linha final serializada
   * pelo `detalhar`, com o `db` do projeto em mãos). Ex.: propagar ao agente
   * a mudança de alcance de `configuracoes_whatsapp` feita pelo painel
   * (REQ-D-009) com o MESMO efeito do endpoint público. Opcional: extensões
   * sem hook mantêm o fluxo do CrudService 100% inalterado (aditivo —
   * nenhum projeto existente é afetado). Exceção aqui falha alto: a linha já
   * está gravada, mas o chamador recebe o motivo da propagação não aplicada.
   */
  posEscrita?(
    db: ProjetoDb,
    tabela: MySqlTable,
    linha: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): Promise<void> | void
}

/** Token DI da lista de extensões registradas (crud.module). */
export const CRUD_ESCOPO_EXTENSIONS = Symbol("CRUD_ESCOPO_EXTENSIONS")
