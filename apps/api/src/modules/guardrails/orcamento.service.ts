/**
 * Serviço de orçamento semanal ISO (macro #11, guard-rails, subtarefa 2 —
 * REQ-F-010 / UC-09).
 *
 * Responsabilidades (nenhuma rota/controller aqui — quem consome é o
 * pipeline de geração e a tela de config):
 *  1. `resolverSituacao(projetoId, semanaIso=agora)` → situação da semana
 *     com gasto DERIVADO por construção:
 *     `SUM(jobs.custo_real_centavos)` dos jobs com `fim` na janela ISO.
 *     `orcamentos.gasto_atual_centavos` permanece coluna derivada
 *     somente-leitura do CRUD; o serviço pode sincronizá-la por escrita
 *     interna idempotente (só quando o valor diverge da soma).
 *  2. Limite: linha `orcamentos` da semana (crud) → fallback
 *     `configuracoes.chave='limite_orcamento_semanal_centavos'` → sem
 *     limite. A lacuna "sem limite" nunca é silenciosa: vira INSERT em
 *     `audit_log` (deduplicado por semana), com a lacuna no payload.
 *  3. Alerta 80%: idempotente por semana via `orcamentos.alertas` (json) +
 *     INSERT `audit_log` + push `RealtimeNotificacoesPort`, reutilizando o
 *     padrão de `notificador-falha.ts` (best-effort: push que falha não
 *     trava a resolução; alvo = Admin via `ORQUESTRADOR_ADMIN_USUARIO_ID`).
 *  4. Estouro previsto (gasto + previsto > limite, gasto < 100%): só passa
 *     com `confirmarEstouro` explícito; confirmar grava
 *     `orcamentos.confirmacao_admin = true` + auditoria com o ator.
 *  5. Esgotado (gasto ≥ 100%): bloqueio absoluto — confirmação não dribla.
 *
 * Falha de leitura/escrita no banco do projeto LANÇA (guard-rail falha
 * fechado: sem dados confiáveis, não se gera). O push é o único passo
 * best-effort.
 *
 * SQL estático com placeholders `?`, mesmo padrão de `cofre-repositorio`,
 * `termos-bloqueados` e `jobs-orquestrador.repositorio`; specs injetam
 * executor fake (sem MySQL).
 */
import { Logger } from "@nestjs/common"
import { executorDoDb, type ExecutorSql } from "../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../crud/project-db.factory"
import {
  resolverAdminUsuarioIdEnv,
  type RealtimeNotificacoesPort,
} from "../orquestrador/notificador-falha"
import { janelaDaSemanaDe, janelaDaSemanaIso, semanaIsoDe } from "./semana-iso"
import {
  ACAO_AUDIT_ALERTA_80,
  ACAO_AUDIT_CONFIRMACAO_ESTOURO,
  ACAO_AUDIT_LACUNA_SEM_LIMITE,
  ATOR_GUARDRAIL_ORCAMENTO,
  CHAVE_CONFIG_LIMITE_ORCAMENTO,
  ENTIDADE_ORCAMENTOS,
  LIMIAR_ALERTA_PERCENTUAL,
  alerta80JaRegistrado,
  comoCentavos,
  centavosParaReaisTexto,
  comporAlertas,
  calcularSituacao,
  decidirGeracao,
  extrairLimiteCentavos,
  paramsJanelaMysql,
  validarCentavos,
  type DecisaoOrcamento,
  type OrigemLimite,
  type RegistroAlerta,
  type SituacaoOrcamento,
} from "./orcamento"
import type { JanelaSemanaIso } from "./tipos"

/** Token Nest para a fase de integração (sem controller nesta subtarefa). */
export const ORCAMENTO_SEMANAL_SERVICE = Symbol("ORCAMENTO_SEMANAL_SERVICE")

// ============================================================================
// SQL estático
// ============================================================================

/** Conferência por construção: o gasto É a soma dos jobs com fim na janela. */
const SQL_SOMA_GASTO = `
  SELECT COALESCE(SUM(custo_real_centavos), 0) AS gasto_centavos
    FROM jobs
   WHERE fim BETWEEN ? AND ?`

const SQL_LINHA_ORCAMENTO = `
  SELECT id, limite_centavos, gasto_atual_centavos, alertas, confirmacao_admin
    FROM orcamentos
   WHERE semana_iso = ?
   LIMIT 1`

const SQL_CONFIG_LIMITE = `
  SELECT valor FROM configuracoes WHERE chave = ? LIMIT 1`

const SQL_ATUALIZAR_GASTO = `
  UPDATE orcamentos SET gasto_atual_centavos = ? WHERE id = ?`

const SQL_ATUALIZAR_ALERTAS = `
  UPDATE orcamentos SET alertas = ? WHERE id = ?`

const SQL_ATUALIZAR_CONFIRMACAO = `
  UPDATE orcamentos SET confirmacao_admin = 1 WHERE id = ?`

const SQL_INSERIR_AUDIT = `
  INSERT INTO audit_log (ator, acao, entidade, entidade_id, payload)
  VALUES (?, ?, ?, ?, ?)`

/**
 * Deduplicação quando não há linha `orcamentos` da semana: o próprio
 * `audit_log` responde se a semana já foi registrada (`payload.semanaIso`
 * é sempre preenchido por este serviço).
 */
const SQL_AUDIT_DA_SEMANA = `
  SELECT id FROM audit_log
   WHERE acao = ?
     AND entidade = 'orcamentos'
     AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.semanaIso')) = ?
   LIMIT 1`

// ============================================================================
// Contratos
// ============================================================================

/** Resolvedor executor→banco do projeto (produção: ProjectDbFactory). */
export interface ResolvedorExecutorOrcamento {
  paraProjeto(projetoId: number): Promise<ExecutorSql>
}

export interface DependenciasOrcamentoSemanal {
  resolvedor: ResolvedorExecutorOrcamento
  /** Push do alerta 80% — mesmo port de `notificador-falha.ts`; best-effort. */
  realtime?: RealtimeNotificacoesPort | null
  /** Admin-alvo do push; null/indisponível → só audit_log (padrão irmão). */
  usuarioAdminId?: number | null | (() => number | null | Promise<number | null>)
  /** Relógio injetável (specs determinísticas); default `new Date()`. */
  agora?: () => Date
  logger?: Pick<Logger, "error" | "warn">
}

export interface LinhaOrcamento {
  id: number
  limiteCentavos: number
  gastoAtualCentavos: number | null
  alertas: unknown
  confirmacaoAdmin: boolean | null
}

interface ContextoSemana {
  projetoId: number
  executor: ExecutorSql
  janela: JanelaSemanaIso
  linha: LinhaOrcamento | null
  situacao: SituacaoOrcamento
}

export interface EntradaAvaliacaoGeracao {
  /** Custo previsto da geração solicitada (centavos, inteiro ≥ 0). */
  previstoCentavos: number
  /** Confirmação explícita do Admin para estouro previsto (UC-09). */
  confirmarEstouro?: boolean
  /** Autor da confirmação (registrado em `audit_log.ator`). */
  ator?: string
  /** Semana ISO explícita (`AAAA-WSS`) ou `Date` (default: semana de `agora()`). */
  semanaIso?: string | Date
}

export interface ResultadoAvaliacaoGeracao extends DecisaoOrcamento {
  situacao: SituacaoOrcamento
  /** `true` quando a confirmação aceita foi registrada em audit_log. */
  confirmacaoRegistrada: boolean
  /** `true` quando `orcamentos.confirmacao_admin` foi escrito nesta chamada. */
  confirmacaoAdminNaLinha: boolean
}

// ============================================================================
// Serviço
// ============================================================================

export class OrcamentoSemanalService {
  private readonly logger = new Logger(OrcamentoSemanalService.name)

  constructor(private readonly deps: DependenciasOrcamentoSemanal) {}

  /**
   * Situação da semana (default: semana ISO de `agora()`). Aceita
   * `semanaIso` canônica (`AAAA-WSS`) ou uma `Date` (resolve a semana dela).
   *
   * Efeitos colaterais idempotentes aplicados a cada resolução:
   * sincroniza `gasto_atual_centavos` da linha, emite o alerta de 80% uma
   * única vez por semana e registra a lacuna "sem limite" uma única vez.
   */
  async resolverSituacao(
    projetoId: number,
    semanaIso?: string | Date,
    opts: { previstoCentavos?: number | null } = {},
  ): Promise<SituacaoOrcamento> {
    const contexto = await this.carregarSemana(projetoId, semanaIso, opts.previstoCentavos)
    await this.aplicarPoliticas(contexto)
    return contexto.situacao
  }

  /**
   * Gate de geração (consumido pelo pipeline — t3): resolve a situação com
   * o custo previsto, decide pelo puro `decidirGeracao` e, aceita que seja a
   * confirmação do Admin, persiste `confirmacao_admin` + auditoria com ator.
   */
  async avaliarGeracao(
    projetoId: number,
    entrada: EntradaAvaliacaoGeracao,
  ): Promise<ResultadoAvaliacaoGeracao> {
    const previsto = validarCentavos("previstoCentavos", entrada.previstoCentavos)
    const contexto = await this.carregarSemana(projetoId, entrada.semanaIso, previsto)
    await this.aplicarPoliticas(contexto)

    const decisao = decidirGeracao(contexto.situacao, entrada.confirmarEstouro === true)
    let confirmacaoRegistrada = false
    let confirmacaoAdminNaLinha = false

    if (decisao.decisao === "permitido_com_confirmacao") {
      const registro = await this.registrarConfirmacaoEstouro(
        contexto,
        entrada.ator ?? "admin",
      )
      confirmacaoRegistrada = registro.audit
      confirmacaoAdminNaLinha = registro.linha
    }

    return {
      ...decisao,
      situacao: contexto.situacao,
      confirmacaoRegistrada,
      confirmacaoAdminNaLinha,
    }
  }

  // --------------------------------------------------------------------------
  // Leitura da semana (jobs + orcamentos + fallback config)
  // --------------------------------------------------------------------------

  private async carregarSemana(
    projetoId: number,
    semanaIso: string | Date | undefined,
    previstoCentavos?: number | null,
  ): Promise<ContextoSemana> {
    const executor = await this.deps.resolvedor.paraProjeto(projetoId)
    const janela = this.resolverJanela(semanaIso)

    // Gasto por construção: a soma dos jobs É o gasto da semana.
    const [linhasGasto] = await executor.execute(
      SQL_SOMA_GASTO,
      paramsJanelaMysql(janela),
    )
    const gastoCentavos =
      comoCentavos((linhasGasto as { gasto_centavos?: unknown }[])[0]?.gasto_centavos) ?? 0

    const [linhasOrcamento] = await executor.execute(SQL_LINHA_ORCAMENTO, [
      janela.semanaIso,
    ])
    const linha = this.comoLinhaOrcamento(
      (linhasOrcamento as Record<string, unknown>[])[0],
    )

    let limiteCentavos: number | null = linha?.limiteCentavos ?? null
    let origemLimite: OrigemLimite = linha ? "linha_orcamentos" : "nenhuma"

    if (limiteCentavos === null) {
      // Fallback configurável — lido na hora, sem cache: editar /config
      // vale sem deploy (mesma postura de `termos-bloqueados.ts`).
      const [linhasConfig] = await executor.execute(SQL_CONFIG_LIMITE, [
        CHAVE_CONFIG_LIMITE_ORCAMENTO,
      ])
      const valorConfig = (linhasConfig as { valor?: unknown }[])[0]?.valor
      limiteCentavos = extrairLimiteCentavos(valorConfig)
      if (limiteCentavos !== null) origemLimite = "configuracoes"
    }

    return {
      projetoId,
      executor,
      janela,
      linha,
      situacao: {
        ...calcularSituacao({
          semanaIso: janela.semanaIso,
          limiteCentavos,
          gastoCentavos,
          previstoCentavos,
        }),
        origemLimite,
      },
    }
  }

  private resolverJanela(semanaIso?: string | Date): JanelaSemanaIso {
    if (semanaIso instanceof Date) return janelaDaSemanaDe(semanaIso)
    if (typeof semanaIso === "string" && semanaIso.trim()) {
      return janelaDaSemanaIso(semanaIso.trim())
    }
    const agora = this.deps.agora?.() ?? new Date()
    return janelaDaSemanaIso(semanaIsoDe(agora))
  }

  private comoLinhaOrcamento(
    raw: Record<string, unknown> | undefined,
  ): LinhaOrcamento | null {
    if (!raw) return null
    const id = comoCentavos(raw.id)
    const limite = comoCentavos(raw.limite_centavos)
    if (id === null || limite === null) return null
    const confirmacao = raw.confirmacao_admin
    return {
      id,
      limiteCentavos: limite,
      gastoAtualCentavos: comoCentavos(raw.gasto_atual_centavos),
      alertas: raw.alertas ?? null,
      confirmacaoAdmin:
        confirmacao === null || confirmacao === undefined ? null : Boolean(confirmacao),
    }
  }

  // --------------------------------------------------------------------------
  // Políticas com efeito (sync derivado, alerta 80%, lacuna sem limite)
  // --------------------------------------------------------------------------

  private async aplicarPoliticas(contexto: ContextoSemana): Promise<void> {
    const { executor, linha, situacao } = contexto

    // 1) gasto_atual: coluna derivada somente-leitura do CRUD — sincronizada
    //    por escrita interna IDEMPOTENTE (só quando diverge da soma).
    if (linha && linha.gastoAtualCentavos !== situacao.gastoCentavos) {
      await executor.execute(SQL_ATUALIZAR_GASTO, [situacao.gastoCentavos, linha.id])
      linha.gastoAtualCentavos = situacao.gastoCentavos
    }

    // 2) Lacuna "sem limite": nunca silenciosa — um audit_log por semana.
    if (situacao.semLimite) {
      await this.registrarLacunaSemLimite(contexto)
    }

    // 3) Alerta de 80%: exatamente uma emissão por semana
    //    (audit_log + orcamentos.alertas + push best-effort).
    if (situacao.alerta80 && !(await this.alerta80JaEmitido(contexto))) {
      await this.emitirAlerta80(contexto)
    }
  }

  private async alerta80JaEmitido(contexto: ContextoSemana): Promise<boolean> {
    const { executor, linha, janela } = contexto
    if (linha) return alerta80JaRegistrado(linha.alertas)
    // Sem linha da semana: o estado vive só em audit_log (o serviço não
    // cria registro de CRUD alheio).
    const [linhas] = await executor.execute(SQL_AUDIT_DA_SEMANA, [
      ACAO_AUDIT_ALERTA_80,
      janela.semanaIso,
    ])
    return (linhas as unknown[]).length > 0
  }

  private async emitirAlerta80(contexto: ContextoSemana): Promise<void> {
    const { executor, linha, janela, situacao } = contexto
    const em = (this.deps.agora?.() ?? new Date()).toISOString()

    // Auditoria primeiro: é o rastro canônico da emissão.
    await this.inserirAudit(executor, {
      ator: ATOR_GUARDRAIL_ORCAMENTO,
      acao: ACAO_AUDIT_ALERTA_80,
      entidade: ENTIDADE_ORCAMENTOS,
      entidadeId: linha?.id ?? null,
      payload: {
        semanaIso: janela.semanaIso,
        gastoCentavos: situacao.gastoCentavos,
        limiteCentavos: situacao.limiteCentavos,
        percentual: situacao.percentual,
        origemLimite: situacao.origemLimite,
        em,
      },
    })

    // Estado idempotente na linha da semana (quando existe).
    if (linha) {
      const registro: RegistroAlerta = {
        tipo: ACAO_AUDIT_ALERTA_80,
        semanaIso: janela.semanaIso,
        em,
        percentual: situacao.percentual,
        gastoCentavos: situacao.gastoCentavos,
        limiteCentavos: situacao.limiteCentavos,
      }
      const alertasJson = JSON.stringify(comporAlertas(linha.alertas, registro))
      await executor.execute(SQL_ATUALIZAR_ALERTAS, [alertasJson, linha.id])
      linha.alertas = alertasJson
    }

    // Push best-effort — padrão `notificador-falha.ts`: falha só loga.
    await this.pusharAlerta80(contexto)
  }

  private async pusharAlerta80(contexto: ContextoSemana): Promise<void> {
    const log = this.deps.logger ?? this.logger
    try {
      const usuarioId = await this.resolverAdminUsuarioId()
      if (!this.deps.realtime || usuarioId === null) return
      const { situacao, janela } = contexto
      const percentual = situacao.percentual ?? LIMIAR_ALERTA_PERCENTUAL
      const limiteTexto =
        situacao.limiteCentavos === null
          ? "sem limite"
          : centavosParaReaisTexto(situacao.limiteCentavos)
      this.deps.realtime.publicarNotificacoes({
        projectId: contexto.projetoId,
        usuarioId,
        type: "notification.created",
        payload: {
          notification: {
            titulo: `Orçamento semanal em ${percentual}% (semana ${janela.semanaIso})`,
            corpo:
              `Gasto ${centavosParaReaisTexto(situacao.gastoCentavos)} de ${limiteTexto} ` +
              `— alerta de ${LIMIAR_ALERTA_PERCENTUAL}% do limite semanal.`,
            entidade: ENTIDADE_ORCAMENTOS,
            entidadeId: contexto.linha?.id ?? null,
            semanaIso: janela.semanaIso,
            percentual,
            gastoCentavos: situacao.gastoCentavos,
            limiteCentavos: situacao.limiteCentavos,
            tipo: ACAO_AUDIT_ALERTA_80,
          },
        },
      })
    } catch (erro) {
      log.warn(
        `push de alerta 80% indisponível (semana ${contexto.janela.semanaIso}): ${
          erro instanceof Error ? erro.message : String(erro)
        }`,
      )
    }
  }

  private async registrarLacunaSemLimite(contexto: ContextoSemana): Promise<void> {
    const { executor, janela, situacao } = contexto
    const [linhas] = await executor.execute(SQL_AUDIT_DA_SEMANA, [
      ACAO_AUDIT_LACUNA_SEM_LIMITE,
      janela.semanaIso,
    ])
    if ((linhas as unknown[]).length > 0) return
    await this.inserirAudit(executor, {
      ator: ATOR_GUARDRAIL_ORCAMENTO,
      acao: ACAO_AUDIT_LACUNA_SEM_LIMITE,
      entidade: ENTIDADE_ORCAMENTOS,
      entidadeId: null,
      payload: {
        semanaIso: janela.semanaIso,
        // A lacuna registrada no payload de auditoria — nunca silenciosa.
        lacuna:
          `limite de orçamento não definido para a semana ` +
          `(sem linha em orcamentos e sem configuracoes.chave='${CHAVE_CONFIG_LIMITE_ORCAMENTO}')`,
        gastoCentavos: situacao.gastoCentavos,
        origemLimite: situacao.origemLimite,
      },
    })
  }

  private async registrarConfirmacaoEstouro(
    contexto: ContextoSemana,
    ator: string,
  ): Promise<{ audit: boolean; linha: boolean }> {
    const { executor, linha, situacao } = contexto
    let linhaAtualizada = false
    if (linha && linha.confirmacaoAdmin !== true) {
      await executor.execute(SQL_ATUALIZAR_CONFIRMACAO, [linha.id])
      linha.confirmacaoAdmin = true
      linhaAtualizada = true
    }
    await this.inserirAudit(executor, {
      ator,
      acao: ACAO_AUDIT_CONFIRMACAO_ESTOURO,
      entidade: ENTIDADE_ORCAMENTOS,
      entidadeId: linha?.id ?? null,
      payload: {
        semanaIso: situacao.semanaIso,
        gastoCentavos: situacao.gastoCentavos,
        limiteCentavos: situacao.limiteCentavos,
        previstoCentavos: situacao.previstoCentavos,
        percentual: situacao.percentual,
        origemLimite: situacao.origemLimite,
        linhaOrcamentoAusente: linha === null,
      },
    })
    return { audit: true, linha: linhaAtualizada }
  }

  private async inserirAudit(
    executor: ExecutorSql,
    evento: {
      ator: string
      acao: string
      entidade: string
      entidadeId: number | null
      payload: Record<string, unknown>
    },
  ): Promise<void> {
    await executor.execute(SQL_INSERIR_AUDIT, [
      evento.ator,
      evento.acao,
      evento.entidade,
      evento.entidadeId,
      JSON.stringify(evento.payload),
    ])
  }

  private async resolverAdminUsuarioId(): Promise<number | null> {
    const alvo = this.deps.usuarioAdminId ?? resolverAdminUsuarioIdEnv()
    const valor = typeof alvo === "function" ? await alvo() : alvo
    return Number.isSafeInteger(valor) && (valor as number) > 0 ? (valor as number) : null
  }
}

// ============================================================================
// Wiring de produção (sem controller/module aqui — fase de integração)
// ============================================================================

/**
 * Resolvedor de produção: `projetoId` → banco do projeto (factory do CRUD),
 * mesmo padrão de `ResolvedorJobsOrquestradorProjectDb`.
 */
export class ResolvedorExecutorOrcamentoProjectDb implements ResolvedorExecutorOrcamento {
  constructor(private readonly factory: { obter(projeto: { id: number }): Promise<unknown> }) {}

  async paraProjeto(projetoId: number): Promise<ExecutorSql> {
    if (!Number.isSafeInteger(projetoId) || projetoId <= 0) {
      throw new Error(`projetoId inválido para orçamento: ${String(projetoId)}`)
    }
    const db = await this.factory.obter({ id: projetoId })
    return executorDoDb(db)
  }
}

export function criarOrcamentoSemanalPadrao(
  factory: ProjectDbFactory,
  opts: {
    realtime?: RealtimeNotificacoesPort | null
    usuarioAdminId?: number | null | (() => number | null | Promise<number | null>)
  } = {},
): OrcamentoSemanalService {
  return new OrcamentoSemanalService({
    resolvedor: new ResolvedorExecutorOrcamentoProjectDb(
      factory as unknown as { obter(projeto: { id: number }): Promise<unknown> },
    ),
    realtime: opts.realtime ?? null,
    usuarioAdminId: opts.usuarioAdminId,
  })
}
