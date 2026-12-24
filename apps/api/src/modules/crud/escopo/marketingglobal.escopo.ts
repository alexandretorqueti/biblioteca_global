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
 * - não veta campos de fluxo no body ALÉM dos de credencial de conta (a
 *   máquina de estados é transitada por telas custom/orquestrador, escopo de
 *   outras subtarefas do plano; credencial_ref/status_credencial/verificado_em
 *   de `contas` entraram na barreira via "Contas e canais", st4, abaixo);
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
 * Atualização (macro #11, subtarefa 1 — chaves de provedor): o CRUD
 * genérico também NÃO escreve plaintext em `provedores_modelos.chave_ref`
 * (barreira abaixo) e NÃO lê a tabela `cofre` nem no GET (hook
 * `operacaoBloqueada` agora é consultado com `"read"` por listar/detalhar
 * — 403 antes de abrir conexão). A única superfície da chave é
 * `/api/cofre` (gravar/rotacionar admin + metadados, incluindo o GET fino
 * `GET /api/cofre/provedores/:id/chave` → `{existe, versao, atualizadoEm}`).
 *
 * Atualização (macro #11, subtarefa 4 — cofre): `operacaoBloqueada` também
 * veta QUALQUER operação do CRUD genérico sobre a tabela infra `cofre` — a
 * coluna `valor_encrypted` é ciphertext e não deve transitar por rotas
 * `:slug/:resource`; a única superfície do cofre é o módulo dedicado
 * `/api/cofre` (gravação admin + listagem de metadados, nunca plaintext).
 *
 * Atualização (macro #11, posição 12/14, subtarefa 1 — api_keys): o MESMO
 * veto completo vale para `api_keys` (16ª entidade, lacuna registrada na
 * ESPEC-CRUD — UC-10/REQ-NF-007): nem a leitura genérica expõe linhas
 * (`token_hash` não transita por `:slug/:resource`), nem a escrita
 * genérica cria/altera/revoga keys fora do fluxo auditado — a única
 * superfície de gestão é o módulo dedicado `/api/apikeys` (token exibido
 * uma única vez; toda operação gera audit_log).
 *
 * Atualização (macro #11, subtarefa 4 — pipeline de arte): `jobs`, `pecas`
 * e `assets` têm escrita EXCLUSIVA do orquestrador (máquina de estados
 * `fila → gerando → pronta…`, artefatos imutáveis `rev_N` e dedup por hash).
 * O CRUD genérico continua LENDO os três (o painel acompanha produção), mas
 * create/update/delete são vetados para qualquer perfil ANTES de tocar o
 * banco — escrita direta pela API REST corromperia o pipeline (critério de
 * aceite UC-01: "escrita direta pelo CRUD genérico permanece bloqueada").
 *
 * Atualização (macro #11, "Contas e canais", subtarefa 4 — regras duras no
 * backend): a fonte de verdade é o servidor, não o front — os
 * `insertable/editable: false` da config para `credencialRef`/
 * `statusCredencial`/`verificadoEm` de `contas` são só conveniência da tela
 * (mesmo princípio documentado do `audit_log` acima). Portanto:
 *
 * - `rejeitarEscritaDeCamposSensiveis` veta qualquer create/update do CRUD
 *   genérico que traga um dos três campos de credencial de `contas` no body
 *   (400 claro "gerenciado pelo fluxo /contas"), para QUALQUER perfil — a
 *   única superfície de escrita desses campos é o módulo `/api/contas`
 *   (conectar/desconectar/teste-conexao/worker de expiração, seq 1–3);
 * - `motivoBloqueioExclusao` recusa DELETE de conta COM canais vinculados
 *   (409 com motivo — integridade do vínculo conta↔canal; excluir a conta
 *   deixaria canais órfãos). Conta sem vínculo continua excluível;
 * - `validarEscrita`/`validarAtualizacao` aplicam a regra de tipagem do
 *   vínculo: `canais.contaId` só pode apontar conta com
 *   `canalTipo === canais.tipo` (impede canal YouTube vinculado a conta
 *   Instagram), no create e no update (estado final mesclado).
 *
 * O vínculo peça→canal na agenda (`canal_diferente_da_peca`) é enforceado
 * no próprio `AgendaService` — mesma filosofia de barreira server-side.
 */
import { eq, getTableColumns, getTableName, type SQL } from "drizzle-orm"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import { BadRequestException } from "@nestjs/common"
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

  /** API keys de serviço (macro #11, pos. 12/14) — vetado no CRUD genérico. */
  private static readonly TABELA_API_KEYS = getTableName(
    schemaMarketingglobal.apiKeys,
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

  /** Tabelas do domínio contas/canais (vínculo e credencial — st4). */
  private static readonly TABELA_CONTAS = getTableName(
    schemaMarketingglobal.contas,
  )

  private static readonly TABELA_CANAIS = getTableName(
    schemaMarketingglobal.canais,
  )

  /** Briefs — estado inicial da cadeia FR-01.4 (create nasce `rascunho`). */
  private static readonly TABELA_BRIEFS = getTableName(
    schemaMarketingglobal.briefs,
  )

  /** Provedores/modelos (chave de API só como ponteiro do cofre — st1). */
  private static readonly TABELA_PROVEDORES = getTableName(
    schemaMarketingglobal.provedoresModelos,
  )

  /**
   * Formato canônico do ponteiro de chave de provedor no cofre
   * (`CofreService.chaveProvedorModelo`): `provedor/<id>/chave`. Só esse
   * texto vale como `chave_ref`; qualquer outro valor é tratado como
   * segredo em plaintext e é rejeitado na escrita.
   */
  private static readonly PONTEIRO_CHAVE_PROVEDOR = /^provedor\/([1-9][0-9]*)\/chave$/

  /**
   * Campos de credencial de `contas` — escrita EXCLUSIVA do fluxo
   * `/api/contas` (seq 1–3): ponteiro do cofre, status e verificação nunca
   * se tocam pelo CRUD genérico (REQ-F-027/REQ-NF-001). Nomes = colunas
   * reais do schema (fonte única, sem hard-code de string).
   */
  private static readonly CAMPOS_CREDENCIAL_CONTAS: ReadonlySet<string> =
    new Set<string>([
      schemaMarketingglobal.contas.credencialRef.name,
      schemaMarketingglobal.contas.statusCredencial.name,
      schemaMarketingglobal.contas.verificadoEm.name,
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

  /**
   * FR-01.4 — o brief SEMPRE nasce em `rascunho`: no create de `briefs`,
   * `status` ausente ou NULL no body é decidido pelo servidor (injeção
   * pré-Zod, chaves = nomes de coluna). É a correção da causa raiz do erro
   * 'estado atual "" não existe na cadeia do brief': o CRUD genérico criava
   * a linha com `status` NULL e a transição `NULL → aprovado_geracao` era
   * recusada. Status explícito válido vindo no body é respeitado (o Zod
   * valida o enum na sequência); `update` nunca é tocado aqui — transições
   * de status ocorrem somente via fluxo custom (`/api/fluxo`), e esta
   * injeção não altera TRANSICOES_BRIEF nem os guards do orquestrador.
   */
  prepararCorpo(
    tabela: MySqlTable,
    corpo: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void {
    void ctx
    if (operacao !== "create") return
    if (getTableName(tabela) !== MarketingglobalEscopo.TABELA_BRIEFS) return
    if (corpo.status === undefined || corpo.status === null) {
      corpo.status = "rascunho"
    }
  }

  /**
   * Regra dura do vínculo canal↔conta (st4): `canais.contaId` precisa
   * apontar conta EXISTENTE e do MESMO tipo do canal (`contas.canalTipo ===
   * canais.tipo`) — create. No update a regra mesclada (campos enviados +
   * linha atual) roda em `validarAtualizacao`; aqui só o par completo
   * enviado explicitamente. `contaId` ausente/nulo é vínculo opcional —
   * nada a validar (Zod garante o enum de `tipo` antes de chegar aqui).
   */
  async validarEscrita(
    db: ProjetoDb,
    tabela: MySqlTable,
    valores: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): Promise<void> {
    void ctx
    if (getTableName(tabela) !== MarketingglobalEscopo.TABELA_CANAIS) return
    if (operacao === "update" && !("contaId" in valores && "tipo" in valores)) {
      return
    }
    await this.validarVinculoContaCanal(db, valores.tipo, valores.contaId)
  }

  /**
   * Update de canal com a linha atual em mãos: verifica o estado FINAL
   * mesclado (`tipo` e `contaId` podem mudar em updates separados — trocar
   * o tipo de canal vinculado a conta de outro tipo é a mesma violação).
   * Update que não toca o vínculo nem o tipo não é revalidado (não corrompe
   * dados anteriores à regra; nada é escrito neste fluxo).
   */
  async validarAtualizacao(
    db: ProjetoDb,
    tabela: MySqlTable,
    campos: Record<string, unknown>,
    linhaAtual: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
  ): Promise<void> {
    void ctx
    if (getTableName(tabela) !== MarketingglobalEscopo.TABELA_CANAIS) return
    if (!("contaId" in campos) && !("tipo" in campos)) return
    const tipoFinal = "tipo" in campos ? campos.tipo : linhaAtual.tipo
    const contaIdFinal =
      "contaId" in campos ? campos.contaId : linhaAtual.contaId
    await this.validarVinculoContaCanal(db, tipoFinal, contaIdFinal)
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
  /**
   * `audit_log` é somente leitura (REQ-D-014): nenhuma ESCRITA — create,
   * update e delete são vetados para todos os perfis, antes de tocar o
   * banco; a LEITURA segue livre (a tela mostra a trilha). `cofre` é vetado
   * por completo, LEITURA incluída (subtarefa 4 + subtarefa 1 — chaves de
   * provedor): segredos cifrados só se manipulam pelo módulo dedicado
   * `/api/cofre`, que nunca expõe plaintext nem cifra. `jobs`/`pecas`/`assets`
   * seguem a mesma lógica de barreira para ESCRITA (subtarefa 4 — pipeline
   * de arte): quem transiciona estado e grava artefatos é exclusivamente o
   * orquestrador; a leitura segue livre para o painel. Demais resources
   * seguem a regra nativa da plataforma.
   */
  operacaoBloqueada(
    resource: string,
    operacao: OperacaoEscopoCrud,
  ): string | undefined {
    if (resource === MarketingglobalEscopo.TABELA_COFRE) {
      return `${MarketingglobalEscopo.TABELA_COFRE} é gerenciado pelo módulo dedicado do cofre: o CRUD genérico não lê nem escreve segredos`
    }
    if (resource === MarketingglobalEscopo.TABELA_API_KEYS) {
      return `${MarketingglobalEscopo.TABELA_API_KEYS} é gerenciado pelo módulo dedicado /api/apikeys: o CRUD genérico não lê nem escreve API keys (hash e ponteiro do cofre só transitam pelo fluxo auditado)`
    }
    // Daqui para baixo as barreiras são de ESCRITA; `read` (consultado por
    // listar/detalhar) segue a regra nativa da plataforma.
    if (operacao === "read") return undefined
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

  /**
   * Barreira de ESCRITA da credencial de conta (st4) e da chave de
   * provedor (st1): QUALQUER perfil — admin incluído — que enviar
   * `credencial_ref`/`status_credencial`/`verificado_em` (ou os nomes de
   * propriedade camel) no body de create ou update de `contas` recebe 400
   * claro. ANTES do Zod e antes do banco: a única superfície desses campos
   * é o fluxo `/api/contas` (conectar, desconectar, teste-conexao, worker
   * de expiração). Ausência dos campos é neutra: as demais colunas de
   * conta gravam normalmente.
   *
   * Em `provedores_modelos` (macro #11, subtarefa 1): `chave_ref` presente
   * no body só aceita `null` (desvincular) ou ponteiro canônico do cofre
   * (`provedor/<id>/chave`); qualquer outro valor — chave de API em
   * plaintext, cifra, texto solto — é rejeitado com 400 que NÃO ecoa o
   * valor tentado. A gravação do segredo é exclusiva de
   * `POST /api/cofre/segredos` (admin, aes-256-gcm, versao+1).
   */
  rejeitarEscritaDeCamposSensiveis(
    tabela: MySqlTable,
    corpo: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void {
    void ctx
    if (getTableName(tabela) === MarketingglobalEscopo.TABELA_PROVEDORES) {
      this.rejeitarPlaintextEmChaveRef(tabela, corpo, operacao)
      return
    }
    if (getTableName(tabela) !== MarketingglobalEscopo.TABELA_CONTAS) return
    const vetados: string[] = []
    for (const [prop, coluna] of Object.entries(getTableColumns(tabela))) {
      if (!MarketingglobalEscopo.CAMPOS_CREDENCIAL_CONTAS.has(coluna.name)) {
        continue
      }
      if (coluna.name in corpo || prop in corpo) vetados.push(coluna.name)
    }
    if (vetados.length === 0) return
    throw new BadRequestException(
      `contas.${vetados.join(", ")} é gerenciado pelo fluxo /contas: ` +
        `o CRUD genérico não ${operacao === "create" ? "cadastra" : "altera"} campos de credencial ` +
        "(ponteiro do cofre, status e verificação vivem apenas via /api/contas — conectar, " +
        "desconectar, teste-conexao, worker de expiração)",
    )
  }

  /**
   * Checagem do ponteiro `provedores_modelos.chave_ref` (st1): aceita
   * ausência (campo não enviado), `null` (provedor sem chave) e string no
   * formato canônico `provedor/<id>/chave`. Qualquer outro valor presente
   * — plaintext, cifra, número — vira 400 com mensagem estática que não
   * ecoa o valor tentado (a mensagem não pode virar canal de vazamento).
   */
  private rejeitarPlaintextEmChaveRef(
    tabela: MySqlTable,
    corpo: Record<string, unknown>,
    operacao: "create" | "update",
  ): void {
    for (const [prop, coluna] of Object.entries(getTableColumns(tabela))) {
      if (
        coluna.name !==
        schemaMarketingglobal.provedoresModelos.chaveRef.name
      ) {
        continue
      }
      const presente = prop in corpo || coluna.name in corpo
      if (!presente) continue
      const bruto = prop in corpo ? corpo[prop] : corpo[coluna.name]
      if (bruto === null) continue
      if (
        typeof bruto === "string" &&
        MarketingglobalEscopo.PONTEIRO_CHAVE_PROVEDOR.test(bruto.trim())
      ) {
        continue
      }
      throw new BadRequestException(
        `provedores_modelos.${coluna.name} é ponteiro do cofre e o CRUD genérico não ${
          operacao === "create" ? "cadastra" : "altera"
        } segredo em texto puro: grave a chave via POST /api/cofre/segredos com a chave canônica "provedor/<id>/chave" e referencie apenas esse ponteiro`,
      )
    }
  }

  /**
   * Integridade do vínculo conta↔canal no DELETE (st4): conta com canais
   * vinculados NÃO se exclui pelo CRUD genérico — motivo → 409 (hook
   * opcional novo do contrato de escopo, chamado por `CrudService.remover`
   * antes de qualquer remoção). Conta sem vínculo segue excluível.
   */
  async motivoBloqueioExclusao(
    db: ProjetoDb,
    tabela: MySqlTable,
    linhaAtual: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
  ): Promise<string | undefined> {
    void ctx
    if (getTableName(tabela) !== MarketingglobalEscopo.TABELA_CONTAS) {
      return undefined
    }
    const id = Number(linhaAtual.id)
    if (!Number.isSafeInteger(id) || id <= 0) return undefined
    const vinculados = await db
      .select({ id: schemaMarketingglobal.canais.id })
      .from(schemaMarketingglobal.canais)
      .where(eq(schemaMarketingglobal.canais.contaId as never, id as never))
      .limit(1)
    if ((vinculados as unknown[]).length === 0) return undefined
    return (
      `a conta ${String(id)} tem canais vinculados — integridade do vínculo ` +
      "conta↔canal: desvincule ou remova os canais antes de excluir a conta " +
      "(o vínculo é gerenciado pelo fluxo /contas)"
    )
  }

  /** Checagem única do vínculo: conta existe E é do mesmo tipo do canal. */
  private async validarVinculoContaCanal(
    db: ProjetoDb,
    tipo: unknown,
    contaId: unknown,
  ): Promise<void> {
    if (contaId === undefined || contaId === null) return
    const id = Number(contaId)
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BadRequestException(
        "canais.contaId: valor inválido — esperado um id positivo.",
      )
    }
    const linhas = await db
      .select({
        id: schemaMarketingglobal.contas.id,
        canalTipo: schemaMarketingglobal.contas.canalTipo,
      })
      .from(schemaMarketingglobal.contas)
      .where(eq(schemaMarketingglobal.contas.id as never, id as never))
      .limit(1)
    const conta = (linhas as Array<{ canalTipo?: string | null }>)[0]
    if (!conta) {
      throw new BadRequestException(
        `canais.contaId: a conta ${String(id)} não existe — o vínculo canal↔conta exige conta cadastrada (fluxo /contas).`,
      )
    }
    if (conta.canalTipo !== tipo) {
      throw new BadRequestException(
        `canais.contaId: a conta ${String(id)} é do tipo "${String(
          conta.canalTipo ?? "—",
        )}", mas o canal é do tipo "${String(tipo)}" — um canal só pode referenciar conta do MESMO tipo (vínculo gerenciado pelo fluxo /contas).`,
      )
    }
  }
}
