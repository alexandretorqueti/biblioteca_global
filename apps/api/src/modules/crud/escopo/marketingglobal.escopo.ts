/**
 * Extensão de escopo do CRUD genérico para o projeto `marketingglobal`
 * (macro #11, subtarefa 5 — specs).
 *
 * Assim como a Vitrine IA, o Marketing Global NÃO tem tenancy
 * organizacional intra-projeto: o guard de escopo não injeta
 * `req.escopoOrganizacao` para este slug, `condicaoLeitura` fica livre e o
 * contexto da sessão é neutro. A única regra de backend materializada aqui é
 * a exigida pelos critérios de aceite da tarefa:
 *
 * - `audit_log` é SOMENTE LEITURA (REQ-D-014): `operacaoBloqueada` veta
 *   create/update/delete para QUALQUER perfil, com 403 claro ANTES de abrir
 *   conexão ou passar pelo Zod — espelho do padrão
 *   `gestao-tarefas-global.escopo.ts`/`vitrine-ia.escopo.ts` (barreira de
 *   verdade no backend; os `insertable/editable: false` do config.ts são a
 *   conveniência do front, declarados na subtarefa 4).
 *
 * O que esta extensão NÃO faz (deliberadamente, menor mudança):
 * - não veta campos de fluxo no body (a máquina de estados é transitada por
 *   telas custom/orquestrador, escopo de outras subtarefas do plano);
 * - não libera perfis além da regra nativa da plataforma (sem
 *   `perfilPodeCriar`);
 * - não declara cascata de exclusão nem campos sensíveis de leitura
 *   (segredos vivem apenas como ponteiros `credencialRef`/`chaveRef`, que
 *   são texto-opaco por definição, não segredo).
 *
 * Registrada em crud.module no token CRUD_ESCOPO_EXTENSIONS — o CrudService
 * só a consulta quando o slug da sessão é `marketingglobal`; os demais
 * projetos permanecem 100% inalterados (extensão keyed por slug).
 *
 * Atualização (macro #11, subtarefa 4 — cofre): `operacaoBloqueada` também
 * veta QUALQUER operação do CRUD genérico sobre a tabela infra `cofre` — a
 * coluna `valor_encrypted` é ciphertext e não deve transitar por rotas
 * `:slug/:resource`; a única superfície do cofre é o módulo dedicado
 * `/api/cofre` (gravação admin + listagem de metadados, nunca plaintext).
 *
 * Atualização (macro #11, subtarefa 4 — pipeline de arte): `jobs`, `pecas`
 * e `assets` têm escrita EXCLUSIVA do orquestrador (máquina de estados
 * `fila → gerando → pronta…`, artefatos imutáveis `rev_N` e dedup por hash).
 * O CRUD genérico continua LENDO os três (o painel acompanha produção), mas
 * create/update/delete são vetados para qualquer perfil ANTES de tocar o
 * banco — escrita direta pela API REST corromperia o pipeline (critério de
 * aceite UC-01: "escrita direta pelo CRUD genérico permanece bloqueada").
 */
import { getTableName, type SQL } from "drizzle-orm"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { CampoPivot } from "@biblioteca-global/schema-tools"
import * as schemaMarketingglobal from "../../../../../../projects/marketingglobal/schema"
import type { ProjetoDb } from "../project-db.factory"
import type {
  ContextoEscopoCrud,
  ExtensaoEscopoCrud,
  OperacaoEscopoCrud,
} from "./escopo-crud.extension"

/** Slug do projeto no registry (diretório `projects/marketingglobal`). */
export const SLUG_MARKETINGGLOBAL = "marketingglobal"

export class MarketingglobalEscopo implements ExtensaoEscopoCrud {
  readonly slug = SLUG_MARKETINGGLOBAL

  /** Trilha de auditoria — nome real da tabela no schema (fonte única). */
  private static readonly TABELA_AUDIT_LOG = getTableName(
    schemaMarketingglobal.auditLog,
  )

  /** Cofre de segredos (infra da macro #11) — vetado no CRUD genérico. */
  private static readonly TABELA_COFRE = getTableName(
    schemaMarketingglobal.cofre,
  )

  /**
   * Recursos de escrita exclusiva do orquestrador (pipeline §FR-02.1):
   * nomes reais do schema — `jobs` (estado/custo da fila), `pecas` (máquina
   * de estados kanban) e `assets` (artefatos dedup-por-hash imutáveis).
   */
  private static readonly RECURSOS_ORQUESTRADOR: ReadonlySet<string> = new Set<string>([
    getTableName(schemaMarketingglobal.jobs),
    getTableName(schemaMarketingglobal.pecas),
    getTableName(schemaMarketingglobal.assets),
  ])

  /**
   * Sem tenancy organizacional: `escopoOrganizacao` chega indefinido e nenhum
   * hook desta extensão consulta o contexto (padrão Vitrine IA). O contexto
   * devolvido é neutro.
   */
  contextoDaSessao(escopoOrganizacao: unknown): ContextoEscopoCrud {
    void escopoOrganizacao
    return { organizacaoId: 0, colaboradorId: 0, perfil: "sessao" }
  }

  /** Sem restrição row-level (projeto single-tenant). */
  condicaoLeitura(
    resource: string,
    tabela: MySqlTable,
    ctx: ContextoEscopoCrud,
  ): SQL | undefined {
    void resource
    void tabela
    void ctx
    return undefined
  }

  /** Sem campo forçado pela sessão (não há organização no corpo deste projeto). */
  prepararCorpo(
    tabela: MySqlTable,
    corpo: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void {
    void tabela
    void corpo
    void ctx
    void operacao
  }

  /** Sem FKs de escopo a validar (single-tenant). */
  async validarEscrita(
    db: ProjetoDb,
    tabela: MySqlTable,
    valores: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): Promise<void> {
    void db
    void tabela
    void valores
    void ctx
    void operacao
  }

  /**
   * `audit_log` é somente leitura (REQ-D-014): nenhuma escrita — create,
   * update e delete são vetados para todos os perfis, antes de tocar o
   * banco. `cofre` é vetado por completo (subtarefa 4): segredos cifrados só
   * se manipulam pelo módulo dedicado `/api/cofre`, que nunca expõe
   * plaintext. `jobs`/`pecas`/`assets` seguem a mesma lógica de barreira
   * para ESCRITA (subtarefa 4 — pipeline de arte): quem transiciona estado
   * e grava artefatos é exclusivamente o orquestrador; a leitura segue
   * livre para o painel. Demais resources seguem a regra nativa da
   * plataforma.
   */
  operacaoBloqueada(
    resource: string,
    operacao: OperacaoEscopoCrud,
  ): string | undefined {
    if (resource === MarketingglobalEscopo.TABELA_COFRE) {
      return `${MarketingglobalEscopo.TABELA_COFRE} é gerenciado pelo módulo dedicado do cofre: o CRUD genérico não lê nem escreve segredos`
    }
    if (MarketingglobalEscopo.RECURSOS_ORQUESTRADOR.has(resource)) {
      const acao =
        operacao === "create"
          ? "criar registros"
          : operacao === "update"
            ? "alterar registros"
            : "excluir registros"
      return `${resource} é escrita exclusiva do orquestrador (pipeline §FR-02.1): o CRUD genérico não pode ${acao} — a leitura segue liberada`
    }
    if (resource !== MarketingglobalEscopo.TABELA_AUDIT_LOG) return undefined
    const acao =
      operacao === "create"
        ? "criar registros"
        : operacao === "update"
          ? "alterar registros"
          : "excluir registros"
    return `${MarketingglobalEscopo.TABELA_AUDIT_LOG} é somente leitura: o CRUD não pode ${acao} da trilha de auditoria`
  }

  /** Sem N:N neste projeto; sem lado oposto para escopar. */
  condicaoPivotOposto(
    campo: CampoPivot,
    ctx: ContextoEscopoCrud,
  ): SQL | undefined {
    void campo
    void ctx
    return undefined
  }
}
