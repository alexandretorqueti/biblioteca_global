/**
 * Extensão de escopo do CRUD genérico para o projeto
 * `vitrine-ia-loja-de-atendentes-virtuais` (macro #10, subtarefa 3).
 *
 * Diferente do gestao-de-tarefas-global, a Vitrine NÃO tem tenancy
 * organizacional intra-projeto — o guard de escopo não injeta
 * `req.escopoOrganizacao` para este slug e `condicaoLeitura` fica livre.
 * As regras desta extensão são de CAMPO, independentes de perfil:
 *
 * - `credenciaisCifradas` de `integracoes_externas` é WRITE-ONLY
 *   (REQ-F-008/025): aceita gravação no create/update, mas a chave é
 *   removida de TODA resposta serializada (listar/detalhar — e, por
 *   consequência, de criar/atualizar, que releem via detalhar, e do evento
 *   realtime publicado). `hiddenColumns` do config é conveniência do front;
 *   a barreira de verdade é aqui, no backend. Na gravação o valor é cifrado
 *   pelo colaborador `cifrarCredenciais` (hook `transformarPreGravacao` —
 *   REQ-F-024, macro #10 posição 9/11): a coluna só recebe ciphertext
 *   AES-256-GCM decryptável pela chave configurada (idempotente: valor já
 *   cifrado pela mesma chave não é dupla-cifrado); sem colaborador instalado
 *   (instância de teste) a escrita passa como antes.
 * - Campos de fluxo são INGRAVÁVEIS pelo CRUD (REQ-F-005/006/007): corpo com
 *   a chave (create OU update) → 400 claro, antes do Zod e antes de abrir
 *   conexão. As transições pertencem ao backend (pagamento →
 *   provisionamento → pareamento) nas tarefas futuras do plano; o painel só
 *   lê. Mesma regra de `status` do gestao-de-tarefas-global (REQ-F-019),
 *   generalizada por tabela. Campos vetados:
 *     · pedidos: status, pagamento_id, link_agente, script_embed,
 *       usuario_id, assinatura_id, status_assinatura, proxima_cobranca,
 *       meses_pagos, inadimplente_desde, assinatura_cancelada_em
 *     · pagamentos_pedido: todas as colunas de conteúdo (linhas nascem dos
 *       caminhos dedicados — webhook/reconciler/lançamento manual
 *       auditável; o painel só lê; `lancado_por` idem, R7)
 *     · assets: url/hash/origem/mime_type/nome_original/byte_size (escrita
 *       exclusiva do fluxo de upload admin; painel edita tema/tags e lê —
 *       R7)
 *     · documentos: caminho_armazenamento, texto_extraido
 *     · agentes_provisionados: openclaw_agente_id, status, personalidade,
 *       link_acesso, script_embed, tentativas, ultimo_erro
 *     · configuracoes_whatsapp: status_pareamento, ultimo_qr_gerado_em
 * - RBAC de perfil é a regra nativa da plataforma (visualizador só lê):
 *   criação exige admin/gerente/operador no CrudService
 *   (PERFIS_PODEM_CRIAR) e PUT/DELETE têm @Roles no CrudController. A
 *   extensão NÃO libera perfis adicionais (sem `perfilPodeCriar`) — nada é
 *   alterado na plataforma; o aceite é provado por teste.
 *
 * - Tarefa "Ambiente Administrativo do Cliente" (subtarefa 6): o perfil real
 *   da sessão (`ProjetoResumo.perfil`, resolvido do token pelo
 *   ProjectScopeGuard) é exposto em `contextoDaSessao`, e `condicaoLeitura`
 *   fecha a leitura genérica para o visualizador: nenhum resource da API
 *   genérica é de uso do cliente (as telas «Meus Dados»/«Treinamento» falam
 *   exclusivamente com os endpoints dedicados escopados
 *   `/vitrine/cliente/*`), então a condição falsa (`1 = 0`) vale para todos —
 *   listar responde vazio e detalhar responde 404 para pedidos/documentos/
 *   integrais de OUTROS clientes (vazamento emendado). Perfis administrativos
 *   seguem com leitura livre (projeto single-tenant).
 *
 * Registrada em crud.module no token CRUD_ESCOPO_EXTENSIONS — o CrudService
 * só a consulta quando o slug da sessão é
 * `vitrine-ia-loja-de-atendentes-virtuais`; os demais projetos (incluindo o
 * gestao-de-tarefas-global) permanecem intocados.
 *
 * REQ-D-009 (alcance do WhatsApp): `validarEscrita`/`validarAtualizacao`
 * aplicam a MESMA regra do endpoint público (`validarAlcanceWhatsapp`,
 * shared — whitelist sem lista E.164 válida → 400 claro) e `posEscrita`
 * propaga o bloco ao TOOLS.md do agente pelo mesmo caminho do endpoint
 * público (via colaborador resolvido lazy pelo crud.module — sem
 * propagação, o hook falha alto; sem hook — instância de teste — a escrita
 * do painel funciona como antes, apenas sem efeito no agente).
 *
 * REQ-F-024/REQ-I-005 (contrato de cadastro de integrações):
 * `validarEscrita` aplica `validarContratoIntegracao` a
 * `integracoes_externas` — urlBase absoluta http/https, headers objeto plano
 * de strings, limite inteiro >= 1, tipoAutenticacao no enum,
 * `somenteLeitura` ingravável (fase 1) — com 400 nomeando cada campo
 * (`issues`, padrão TransbordoService); credenciais nunca aparecem nas
 * mensagens de erro.
 */
import { BadRequestException, ConflictException } from "@nestjs/common"
import { eq, getTableColumns, getTableName, inArray, sql, type Column, type SQL } from "drizzle-orm"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { CampoPivot } from "@biblioteca-global/schema-tools"
import {
  normalizarCodigoCupom,
  validarAlcanceWhatsapp,
  vitrineCupomCriacaoSchema,
} from "@biblioteca-global/shared"
import { validarContratoIntegracao } from "../../vitrine-integracoes/integracoes-contrato"
import * as schemaVitrine from "../../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../project-db.factory"
import type {
  ContextoEscopoCrud,
  ExtensaoEscopoCrud,
  OperacaoEscopoCrud,
} from "./escopo-crud.extension"

/** Slug do projeto atendido por esta extensão. */
export const SLUG_VITRINE_IA = "vitrine-ia-loja-de-atendentes-virtuais"

/**
 * Colunas de fluxo por tabela (nomes de COLUNA = snake_case, contrato do
 * corpo pré-Zod após `normalizarChaves`). Presença da chave no corpo —
 * create ou update — é recusada, qualquer que seja o valor: o painel nunca
 * move a máquina de estados (mesma semântica de `status` no
 * gestao-de-tarefas-global).
 */
export const CAMPOS_DE_FLUXO_POR_TABELA: Readonly<Record<string, readonly string[]>> = {
  [getTableName(schemaVitrine.pedidos)]: [
    "status",
    "pagamento_id",
    "link_agente",
    "script_embed",
    // Vínculo usuário↔pedido é write exclusivo do backend (GET
    // /vitrine/cliente/me — lazy na primeira resolução por e-mail).
    "usuario_id",
    // Assinatura recorrente (tarefa "Vitrine IA — Pagamento recorrente",
    // 2026-12): estado da cobrança vive só nos caminhos dedicados
    // (checkout/webhook/reconciler/cancelamento) — o painel nunca move a
    // máquina de estados da assinatura (mesma semântica de pagamento_id).
    "assinatura_id",
    "status_assinatura",
    "proxima_cobranca",
    "meses_pagos",
    "inadimplente_desde",
    "assinatura_cancelada_em",
  ],
  [getTableName(schemaVitrine.pagamentosPedido)]: [
    // Lançamento de cobrança (R2/R4/R7): inserido/confirmado pelo webhook,
    // pelo reconciler ou pelo endpoint admin auditável — nunca pelo CRUD
    // genérico (idempotência por payment_id_mp e trilha manual intactas).
    "pedido_id",
    "instalamento",
    "referencia_mes",
    "valor_centavos",
    "moeda",
    "payment_id_mp",
    "origem",
    "status",
    "data_pagamento",
    "motivo",
    "asset_comprovante_id",
    // Trilha de auditoria do lançamento manual (R7): escrita exclusiva do
    // endpoint admin — o painel nunca forja "quem lançou".
    "lancado_por",
  ],
  [getTableName(schemaVitrine.assets)]: [
    // Asset do módulo (comprovantes R7): chave de storage, hash, MIME, nome
    // original e tamanho nascem APENAS do fluxo de upload admin autenticado
    // (POST /vitrine/assinaturas/comprovantes) — o painel edita só os
    // metadados humanos (tema/tags) e lê o resto, como
    // `documentos.caminho_armazenamento`.
    "url",
    "hash",
    "origem",
    "mime_type",
    "nome_original",
    "byte_size",
  ],
  [getTableName(schemaVitrine.documentos)]: [
    "caminho_armazenamento",
    "texto_extraido",
  ],
  [getTableName(schemaVitrine.treinamentosCliente)]: [
    // Conteúdo do treinamento é write exclusivo dos endpoints dedicados
    // (/vitrine/cliente/treinamentos); o push ao agente é o dono de
    // status_sync — o painel nunca forja sincronização nem caminho físico.
    "caminho_armazenamento",
    "status_sync",
  ],
  [getTableName(schemaVitrine.agentesProvisionados)]: [
    "openclaw_agente_id",
    "status",
    "personalidade",
    "link_acesso",
    "script_embed",
    "tentativas",
    "ultimo_erro",
  ],
  [getTableName(schemaVitrine.configuracoesWhatsapp)]: [
    "status_pareamento",
    "ultimo_qr_gerado_em",
  ],
}

/**
 * Propriedades Drizzle (chaves da linha serializada) write-only por tabela:
 * aceitas na escrita, removidas de toda resposta de leitura para QUALQUER
 * perfil.
 */
export const CAMPOS_WRITE_ONLY_POR_TABELA: Readonly<Record<string, readonly string[]>> = {
  [getTableName(schemaVitrine.integracoesExternas)]: ["credenciaisCifradas"],
}

function colunas(tabela: MySqlTable): Record<string, Column> {
  return getTableColumns(tabela) as Record<string, Column>
}

/**
 * Garantias server-side do CRUD genérico da Vitrine IA.
 * Sem estado próprio: instanciada no crud.module (com o colaborador de
 * propagação resolvido lazy) ou diretamente em teste (sem colaborador —
 * propagação não aplicada, validações intactas).
 */
export class VitrineIaEscopo implements ExtensaoEscopoCrud {
  readonly slug = SLUG_VITRINE_IA

  /**
   * Colaborador opcional da propagação de alcance (REQ-D-009): resolve o
   * `VitrineWhatsappService` no momento da chamada (lazy — sem import
   * estático CrudModule → vitrine-whatsapp, mesmo padrão dos proxies
   * `VITRINE_INGEST_DB`/`PROVISIONAMENTO_DB`).
   *
   * `cifrarCredenciais` (REQ-F-024): resolve `CredenciaisCipherService`
   * lazy pelo mesmo caminho (crud.module) — cifra o valor de
   * `credenciaisCifradas` no momento da gravação.
   */
  constructor(
    private readonly propagarAlcance?: (
      db: ProjetoDb,
      linha: Record<string, unknown>,
    ) => Promise<void>,
    private readonly cifrarCredenciais?: (valor: string) => string,
    private readonly obterSaldoCupom?: (
      db: ProjetoDb,
      cupomId: number,
    ) => Promise<{ saldoTotalCentavos: number; saldoDisponivelCentavos: number } | null>,
  ) {}

  /** Tabela de configuração do canal WhatsApp (nome real de tabela). */
  private static readonly TABELA_CONFIG_WA = getTableName(schemaVitrine.configuracoesWhatsapp)

  /** Tabela de integrações externas (nome real de tabela). */
  private static readonly TABELA_INTEGRACOES = getTableName(schemaVitrine.integracoesExternas)

  /** Tabela de cupons de desconto (tarefa 1269/S5 — C7). */
  private static readonly TABELA_CUPONS = getTableName(schemaVitrine.cupons)

  /**
   * A Vitrine não resolve tenancy organizacional: `escopoOrganizacao` chega
   * indefinido e nenhuma regra de campo desta extensão depende de perfil de
   * colaborador (barreiras de campo valem para todos; o RBAC de escrita é a
   * regra nativa da plataforma, avaliada no CrudService/CrudController).
   * O perfil real da sessão (`perfilSessao`, do token via ProjectScopeGuard)
   * é exposto no contexto para as regras de leitura por perfil
   * (`condicaoLeitura`); sem o parâmetro (chamada legada/direta), o contexto
   * cai no valor neutro `"sessao"`, que não ativa nenhuma regra.
   */
  contextoDaSessao(escopoOrganizacao: unknown, perfilSessao?: string): ContextoEscopoCrud {
    void escopoOrganizacao
    return { organizacaoId: 0, colaboradorId: 0, perfil: perfilSessao ?? "sessao" }
  }

  /**
   * Resources de uso do cliente (visualizador) pela API GENÉRICA: nenhum —
   * as telas «Meus Dados» e «Treinamento» consomem apenas os endpoints
   * dedicados escopados (`/vitrine/cliente/*`, módulos vitrine-cliente /
   * vitrine-cliente-treinamento). O conjunto existe como ponto único de
   * extensão futura caso alguma tela passe a ler um resource próprio.
   */
  private static readonly RESOURCES_USO_CLIENTE: ReadonlySet<string> = new Set<string>()

  /**
   * Sem restrição row-level para perfis administrativos (projeto
   * single-tenant). Visualizador (cliente da vitrine): condição FALSA para
   * todo resource não listado em `RESOURCES_USO_CLIENTE` — pela API
   * genérica ele não ver pedidos/documentos/integrações de outros clientes
   * (tarefa "Ambiente Administrativo do Cliente", subtarefa 6).
   */
  condicaoLeitura(
    resource: string,
    tabela: MySqlTable,
    ctx: ContextoEscopoCrud,
  ): SQL | undefined {
    void tabela
    if (
      ctx.perfil === "visualizador" &&
      !VitrineIaEscopo.RESOURCES_USO_CLIENTE.has(resource)
    ) {
      return sql`1 = 0`
    }
    return undefined
  }

  /**
   * Barreira de ESCRITA dos campos de fluxo (antes do Zod, chaves = nome de
   * coluna): create/update com a chave no corpo → 400 claro nomeando o
   * campo. Ausência da chave = escrita normal (update parcial intacto).
   */
  prepararCorpo(
    tabela: MySqlTable,
    corpo: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void {
    void ctx
    // Cupons (1269/S5): código normalizado (trim+uppercase) ANTES do Zod e
    // da checagem UNIQUE — «promo10» e «PROMO10» são o mesmo cupom.
    if (
      getTableName(tabela) === VitrineIaEscopo.TABELA_CUPONS &&
      typeof corpo.codigo === "string"
    ) {
      corpo.codigo = normalizarCodigoCupom(corpo.codigo)
    }
    const vetados = CAMPOS_DE_FLUXO_POR_TABELA[getTableName(tabela)]
    if (!vetados) return
    const nomes = new Set(
      Object.values(colunas(tabela)).map((coluna) => coluna.name),
    )
    const enviados = vetados.filter((campo) => nomes.has(campo) && campo in corpo)
    if (enviados.length === 0) return
    throw new BadRequestException(
      `Os campos (${enviados.join(", ")}) de "${getTableName(tabela)}" são de fluxo ` +
        `e não podem ser ${operacao === "create" ? "cadastrados" : "alterados"} pelo CRUD — ` +
        `as transições pertencem ao backend (pagamento/provisionamento/pareamento). ` +
        `Envie o registro sem esses campos.`,
    )
  }

  /** Regra de alcance do WhatsApp na escrita do painel (REQ-D-009): a
   * MESMA validação do endpoint público (`validarAlcanceWhatsapp`, shared).
   * - `create`: valores completos — whitelist sem lista E.164 válida → 400;
   *   'todos' com lista → 400.
   * - `update` com o par no payload: mesma checagem direta.
   * - `update` parcial (só `alcance` OU só `numerosPermitidos`): o estado
   *   efetivo é o mesclado com a linha atual — regra em
   *   `validarAtualizacao` abaixo.
   *
   * Contrato de cadastro de `integracoes_externas` (REQ-F-024/REQ-I-005):
   * `validarContratoIntegracao` sobre os campos presentes — violação → 400
   * com `issues` por campo, sem ecoar credenciais. */
  async validarEscrita(
    db: ProjetoDb,
    tabela: MySqlTable,
    valores: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): Promise<void> {
    void ctx
    if (getTableName(tabela) === VitrineIaEscopo.TABELA_CUPONS) {
      await this.validarEscritaCupom(db, valores, operacao)
      return
    }
    void db
    if (getTableName(tabela) === VitrineIaEscopo.TABELA_INTEGRACOES) {
      const problemas = validarContratoIntegracao(valores)
      if (problemas.length > 0) {
        throw new BadRequestException({
          message: "Cadastro de integração inválido: corrija os campos indicados.",
          issues: problemas,
        })
      }
      return
    }
    if (getTableName(tabela) !== VitrineIaEscopo.TABELA_CONFIG_WA) return
    const temAlcance = "alcance" in valores
    const temNumeros = "numerosPermitidos" in valores || "numeros_permitidos" in valores
    if (operacao === "update" && !(temAlcance && temNumeros)) return
    const problemas = validarAlcanceWhatsapp(
      temAlcance ? valores.alcance : "todos",
      valores.numerosPermitidos ?? valores.numeros_permitidos,
    )
    if (problemas.length > 0) {
      throw new BadRequestException(
        `Configuração de alcance inválida: ${problemas.join("; ")}`,
      )
    }
  }

  /**
   * Update com a linha atual em mãos: valida o estado FINAL mesclado do
   * par alcance/numerosPermitidos (ex.: trocar só `alcance` para 'whitelist'
   * numa linha sem números → 400; limpar `numerosPermitidos` numa linha
   * whitelist → 400). Chaves camel ou snake (payload do formulário ou da
   * API direta). */
  async validarAtualizacao(
    db: ProjetoDb,
    tabela: MySqlTable,
    campos: Record<string, unknown>,
    linhaAtual: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
  ): Promise<void> {
    void ctx
    if (getTableName(tabela) === VitrineIaEscopo.TABELA_CUPONS) {
      await this.validarAtualizacaoCupom(db, campos, linhaAtual)
      return
    }
    void db
    if (getTableName(tabela) !== VitrineIaEscopo.TABELA_CONFIG_WA) return
    if (!("alcance" in campos) && !("numerosPermitidos" in campos) && !("numeros_permitidos" in campos)) {
      return
    }
    const merged = { ...linhaAtual, ...campos }
    const problemas = validarAlcanceWhatsapp(
      merged.alcance,
      merged.numerosPermitidos ?? merged.numeros_permitidos,
    )
    if (problemas.length > 0) {
      throw new BadRequestException(
        `Configuração de alcance inválida: ${problemas.join("; ")}`,
      )
    }
  }

  /** Nenhuma operação vetada por resource — RBAC segue a regra nativa. */
  operacaoBloqueada(
    resource: string,
    operacao: OperacaoEscopoCrud,
  ): string | undefined {
    void resource
    void operacao
    return undefined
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
   * Cascata de exclusão de `pedidos` (botão excluir da lista de pedidos —
   * subtarefa do caso HelpDesk 2026-11-29): o CRUD genérico removia a linha
   * mãe com um DELETE simples, mas as FKs de `documentos`/
   * `agentes_provisionados`/`integracoes_externas` (e `configuracoes_whatsapp`
   * via agente) não têm ON DELETE CASCADE no schema → o MySQL rejeitava o
   * DELETE (ER 1451) e o botão nunca excluía. Aqui a extensão declara a
   * ordem exata de remoção dos filhos (ordem da dependência: o nível mais
   * profundo primeiro), e o `CrudService` executa cada DELETE antes do da
   * linha-mãe — idempotente, sem tocar em nenhuma outra tabela do projeto e
   * sem alterar o CRUD genérico dos demais slugs (hook opcional, keyed por
   * tabela). Sem filhos → sem DELETE extra (delete permanece simples).
   */
  exclusaoCascata(tabela: MySqlTable): ReadonlyArray<readonly [MySqlTable, Column]> | undefined {
    if (getTableName(tabela) !== getTableName(schemaVitrine.pedidos)) return undefined
    return [
      [schemaVitrine.configuracoesWhatsapp, schemaVitrine.configuracoesWhatsapp.agenteId],
      [schemaVitrine.documentos, schemaVitrine.documentos.pedidoId],
      [schemaVitrine.integracoesExternas, schemaVitrine.integracoesExternas.pedidoId],
      [schemaVitrine.agentesProvisionados, schemaVitrine.agentesProvisionados.pedidoId],
    ]
  }

  /**
   * Barreira de LEITURA (write-only): `credenciaisCifradas` sai da linha
   * serializada em listar/detalhar — e, por consequência, nas respostas de
   * criar/atualizar e no evento realtime — para QUALQUER perfil. A escrita
   * do campo segue aceita (a gravação é validada em `prepararCorpo`, que
   * NÃO veta credenciais).
   */
  camposSensiveisNaLeitura(
    resource: string,
    tabela: MySqlTable,
    ctx: ContextoEscopoCrud,
  ): string[] {
    void resource
    void ctx
    const writeOnly = CAMPOS_WRITE_ONLY_POR_TABELA[getTableName(tabela)]
    if (!writeOnly) return []
    const props = new Set(Object.keys(colunas(tabela)))
    return writeOnly.filter((prop) => props.has(prop))
  }

  /**
   * Cifra na gravação (REQ-F-024): `credenciaisCifradas` de
   * `integracoes_externas` sai do CRUD SEMPRE como ciphertext AES-256-GCM
   * decryptável (`cifrarCredenciais` é idempotente — valor já cifrado pela
   * mesma chave não é dupla-cifrado). No-op para as demais tabelas, para
   * valores não-string ou vazios (null/"" limpam a coluna — não carregam
   * material) e sem colaborador instalado
   * (instância de teste: a escrita segue como antes).
   */
  transformarPreGravacao(
    tabela: MySqlTable,
    valores: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): void {
    void ctx
    void operacao
    if (getTableName(tabela) === VitrineIaEscopo.TABELA_CUPONS) {
      // Defesa em profundidade: prepararCorpo já normalizou; update parcial
      // que chegou por outro caminho também sai normalizado.
      if (typeof valores.codigo === "string") {
        valores.codigo = normalizarCodigoCupom(valores.codigo)
      }
      // `validade` chega como string ISO (contrato shared) e a coluna
      // `datetime` do Drizzle exige Date — sem esta conversão o INSERT/UPDATE
      // morre em mapToDriverValue (valor não-Date) com HTTP 500. Descoberto
      // pelo E2E da jornada de cupons (1269/S7). String inválida (impossível
      // pelo contrato Zod) permanece intacta para o erro explícito do driver.
      if (typeof valores.validade === "string") {
        const data = new Date(valores.validade)
        if (!Number.isNaN(data.getTime())) valores.validade = data
      }
      return
    }
    if (getTableName(tabela) !== VitrineIaEscopo.TABELA_INTEGRACOES) return
    if (!this.cifrarCredenciais) return
    const valor = valores.credenciaisCifradas
    if (typeof valor === "string" && valor !== "") {
      valores.credenciaisCifradas = this.cifrarCredenciais(valor)
    }
  }

  /**
   * Pós-commit de create/update (REQ-D-009): alteração de alcance pelo
   * painel propaga ao TOOLS.md do agente pelo MESMO caminho do endpoint
   * público (`VitrineWhatsappService.propagarAlcancePorConfig`). No-op para
   * as demais tabelas; sem colaborador instalado (instância de teste) nada
   * propagar — a barreira de validação acima continua valendo.
   */
  async posEscrita(
    db: ProjetoDb,
    tabela: MySqlTable,
    linha: Record<string, unknown>,
    ctx: ContextoEscopoCrud,
    operacao: "create" | "update",
  ): Promise<void> {
    void ctx
    void operacao
    if (getTableName(tabela) !== VitrineIaEscopo.TABELA_CONFIG_WA) return
    if (!this.propagarAlcance) return
    await this.propagarAlcance(db, linha)
  }

  // ==========================================================================
  // Cupons (tarefa 1269/S5 — C7): CRUD admin pelo resource genérico
  // ==========================================================================

  /**
   * Escrita de cupom espelhando o contrato shared (`vitrineCupomCriacaoSchema`
   * — percentuais 0–100, duração 1–12, par tipo+valor da redistribuição,
   * código/PIX/validade/maxUsos). Create: valores completos pós-Zod Drizzle;
   * o estado FINAL mesclado do update é validado em `validarAtualizacaoCupom`.
   * UNIQUE de código: colisão (case-insensitive pela normalização) → 409
   * claro nomeando o código, ANTES do INSERT.
   */
  private async validarEscritaCupom(
    db: ProjetoDb,
    valores: Record<string, unknown>,
    operacao: "create" | "update",
  ): Promise<void> {
    if (operacao === "create") {
      const candidato = candidatoContratoCupom(valores)
      const parse = vitrineCupomCriacaoSchema.safeParse(candidato)
      if (!parse.success) {
        throw new BadRequestException({
          message: "Cupom inválido: corrija os campos indicados.",
          issues: parse.error.issues.map((issue) => ({
            caminho: issue.path.join("."),
            problema: issue.message,
          })),
        })
      }
      const codigo = String(valores.codigo ?? "")
      const existentes = (await db
        .select({ id: schemaVitrine.cupons.id })
        .from(schemaVitrine.cupons)
        .where(eq(schemaVitrine.cupons.codigo, codigo))
        .limit(1)) as unknown as Array<Record<string, unknown>>
      if (existentes.length > 0) {
        throw new ConflictException(
          `Já existe um cupom com o código "${codigo}" — o código é único.`,
        )
      }
    }
  }

  /**
   * Update de cupom com a linha atual em mãos:
   * - par `redistributionSetupTipo`+`redistributionSetupValor` anda JUNTO
   *   (regra do `vitrineCupomEdicaoSchema` — enviar só um → 400);
   * - estado FINAL mesclado validado contra o contrato de criação (os
   *   percentuais/durações valem sobre o resultado, não só sobre o enviado);
   * - UNIQUE do código ignorando a própria linha (trocar para código de
   *   outro cupom → 409 claro).
   */
  private async validarAtualizacaoCupom(
    db: ProjetoDb,
    campos: Record<string, unknown>,
    linhaAtual: Record<string, unknown>,
  ): Promise<void> {
    const temTipo = "redistributionSetupTipo" in campos
    const temValor = "redistributionSetupValor" in campos
    if (temTipo !== temValor) {
      throw new BadRequestException(
        "redistributionSetupTipo e redistributionSetupValor devem ser enviados juntos na edição",
      )
    }
    const merged = { ...linhaAtual, ...campos }
    const parse = vitrineCupomCriacaoSchema.safeParse(candidatoContratoCupom(merged))
    if (!parse.success) {
      throw new BadRequestException({
        message: "Cupom inválido: corrija os campos indicados.",
        issues: parse.error.issues.map((issue) => ({
          caminho: issue.path.join("."),
          problema: issue.message,
        })),
      })
    }
    if ("codigo" in campos) {
      const codigo = normalizarCodigoCupom(String(campos.codigo ?? ""))
      const idAtual = Number(linhaAtual.id)
      const existentes = (await db
        .select({ id: schemaVitrine.cupons.id })
        .from(schemaVitrine.cupons)
        .where(eq(schemaVitrine.cupons.codigo, codigo))
        .limit(2)) as unknown as Array<Record<string, unknown>>
      const colisao = existentes.some((linha) => Number(linha.id) !== idAtual)
      if (colisao) {
        throw new ConflictException(
          `Já existe um cupom com o código "${codigo}" — o código é único.`,
        )
      }
    }
  }

  /**
   * Campos derivados readOnly de cupons (C7): `usosCount` (COUNT de
   * `cupons_usos`, uma query agrupada para a página) e saldos do ledger pela
   * MESMA fórmula da st3 (`VitrineCuponsCreditoService.obterSaldoCupom`, via
   * colaborador lazy do crud.module — nenhuma fórmula duplicada aqui).
   * Nada é materializado: as chaves não existem como colunas e o Zod strict
   * derivado do Drizzle as rejeita em create/update (nunca editáveis).
   * Sem colaborador instalado (instância de teste) → no-op.
   */
  async camposDerivadosNaLeitura(
    db: ProjetoDb,
    tabela: MySqlTable,
    linhas: Record<string, unknown>[],
    ctx: ContextoEscopoCrud,
  ): Promise<void> {
    void ctx
    if (getTableName(tabela) !== VitrineIaEscopo.TABELA_CUPONS) return
    if (!this.obterSaldoCupom || linhas.length === 0) return
    const ids = linhas
      .map((linha) => Number(linha.id))
      .filter((id) => Number.isSafeInteger(id) && id >= 1)
    if (ids.length === 0) return
    const contagens = (await db
      .select({
        cupomId: schemaVitrine.cuponsUsos.cupomId,
        quantidade: sql<number>`count(*)`,
      })
      .from(schemaVitrine.cuponsUsos)
      .where(inArray(schemaVitrine.cuponsUsos.cupomId, ids))
      .groupBy(schemaVitrine.cuponsUsos.cupomId)) as unknown as Array<Record<string, unknown>>
    const usosPorCupom = new Map<number, number>()
    for (const linha of contagens) {
      usosPorCupom.set(Number(linha.cupomId), Number(linha.quantidade ?? 0))
    }
    // Sequencial (não Promise.all): página admin ≤ 100 linhas; evita rajada
    // de conexões no pool do projeto.
    for (const linha of linhas) {
      const id = Number(linha.id)
      if (!Number.isSafeInteger(id) || id < 1) continue
      const saldo = await this.obterSaldoCupom(db, id)
      linha.usosCount = usosPorCupom.get(id) ?? 0
      linha.saldoTotalCentavos = saldo?.saldoTotalCentavos ?? 0
      linha.saldoDisponivelCentavos = saldo?.saldoDisponivelCentavos ?? 0
    }
  }
}

/** Chaves do contrato de criação/edição de cupom (shared) — o candidato
 * descarta colunas de sistema (id/criadoEm/emAtualizacao) e campos derivados
 * que o strict do shared jamais aceita. */
const CAMPOS_CONTRATO_CUPOM = [
  "codigo",
  "donoUsuarioId",
  "descontoSetupPct",
  "descontoMensalidadePct",
  "duracaoMeses",
  "redistributionSetupTipo",
  "redistributionSetupValor",
  "redistributionMensalidadePct",
  "redistributionMeses",
  "chavePix",
  "validade",
  "maxUsos",
  "status",
] as const

/** `validade` chega Date (driver) ou string — o contrato shared exige ISO. */
function candidatoContratoCupom(fonte: Record<string, unknown>): Record<string, unknown> {
  const saida: Record<string, unknown> = {}
  for (const chave of CAMPOS_CONTRATO_CUPOM) {
    if (!(chave in fonte)) continue
    const valor = fonte[chave]
    if (chave === "validade" && valor != null) {
      const data = valor instanceof Date ? valor : new Date(String(valor))
      saida[chave] = Number.isNaN(data.getTime()) ? valor : data.toISOString()
      continue
    }
    saida[chave] = valor
  }
  return saida
}
