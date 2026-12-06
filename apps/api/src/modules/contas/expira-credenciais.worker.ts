/**
 * ExpiraCredenciaisWorker — tick periódico de expiração de credenciais
 * (macro #11, "Contas e canais", subtarefa 3; REQ-F-027/REQ-NF-001).
 *
 * Espelha `agenda/agendador-publicacao.worker.ts` no ciclo de vida:
 * `onModuleInit` → tick imediato + `setInterval(...).unref()`;
 * `onModuleDestroy` → `clearInterval`. Guarda anti-sobreposição (`running`).
 * Intervalo via env `CONTAS_EXPIRACAO_WORKER_INTERVALO_MS` com default
 * conservador de 5 min (o EnvModule é @Global, mas o getter é lido com
 * fallback literal para specs construírem direto, mesma lição do agendador).
 *
 * A cada tick, para cada projeto marketingglobal (listagem no core pelo
 * slug — mesma porta do agendador, token próprio):
 *  1. seleciona contas `status_credencial = 'conectada'` (lote limitado,
 *     ordem por id). Contas `expirada`/`erro`/`desconectada` NÃO são
 *     reprocessadas — a seleção É o filtro (sem estado interno do worker);
 *  2. resolve o ponteiro no cofre via `CofreService.credencialConta`
 *     (falha/ausência colapsa em `null` — nunca ecoa a causa);
 *  3. aplica a MESMA decisão do teste manual: o testador vem do MESMO
 *     registry da subtarefa 2 (`RegistryDeTestadoresConexao`, um por
 *     canalTipo vencendo o curinga). Nenhuma lógica de expiração vive aqui
 *     — a data de expiração no passado → `expirada`, segredo ilegível → `erro`;
 *  4. persiste APENAS mudanças de status (expirada/erro) com
 *     `verificadoEm = agora` via `gravarStatus` (o ponteiro `credencial_ref`
 *     não é tocado). `conectada` permanece intocado — o tick não re-carimba
 *     verificação a cada varredura.
 *
 * Falha em uma conta (testador que lança, status fora do vocabulário, banco
 * que some) é capturada POR CONTA: log estático sem segredo, sem eco da
 * exceção, e o lote segue — a fila nunca trava. Exceção de testador NÃO
 * vira `erro` persistido: instabilidade transitória (rede do futuro OAuth
 * da t13) não deve derrubar credencial que ainda pode ser válida; o próximo
 * tick reavalia. Erro do próprio tick (listador/banco) fica logado e o
 * timer sobrevive (padrão do agendador).
 *
 * O worker NÃO publica nada, não toca em jobs/publicações e não chama
 * nenhuma rota HTTP. Audit append-only só com metadados estáticos
 * (`status_credencial` + `motivo` do vocabulário do testador).
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from "@nestjs/common"
import { and, eq } from "drizzle-orm"

import { projetos } from "../../../../../database/schema"
import { type CoreDb } from "../../database/database.module"
import { EnvService } from "../../config/env.service"
import { SLUG_PROJETO_GUARDRAILS } from "../guardrails/tipos"
import { CofreService } from "../cofre/cofre.service"
import {
  ACAO_CONTA_EXPIRACAO_AUTOMATICA,
  ATOR_WORKER_EXPIRACAO,
  CONTAS_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_CONTAS,
  STATUS_CREDENCIAL_CONECTADA,
  type LinhaConta,
  type ResolvedorDeRepositorioContas,
} from "./contas.repositorio"
import {
  STATUS_TESTE_CONECTADA,
  STATUS_TESTE_VALIDOS,
  RegistryDeTestadoresConexao,
} from "./testadores/testador-conexao"

// ============================================================================
// Tokens e constantes
// ============================================================================

/** Port: ids dos projetos cujas contas este worker varre (slug marketingglobal). */
export const CONTAS_PROJETOS_LISTEIRO = Symbol("CONTAS_PROJETOS_LISTEIRO")

/** Default conservador do tick: 5 min (mesma ordem do reconcile do billing). */
export const INTERVALO_EXPIRACAO_PADRAO_MS = 300_000
/** Contas avaliadas por projeto por tick (lote do `LIMIT`). */
export const LOTE_CONTAS_CONECTADAS = 100

/** Log estático da falha pontual — NUNCA inclui mensagem da exceção (canary). */
export const MENSAGEM_FALHA_CONTA =
  "conta avaliada no tick de expiração falhou; status mantido (próximo tick reavalia)"

// ============================================================================
// Listador de projetos (produção: core pelo slug marketingglobal)
// ============================================================================

export interface ListadorDeProjetosContas {
  /** Ids ativos dos projetos cujas contas este worker varre. */
  listaProjetos(): Promise<number[]>
}

/** Core DB (drizzle) — mesmo padrão/porta do listador do agendador. */
export class ListadorProjetosContasCoreDb implements ListadorDeProjetosContas {
  constructor(
    private readonly coreDb: CoreDb,
    private readonly slug: string = SLUG_PROJETO_GUARDRAILS,
  ) {}

  async listaProjetos(): Promise<number[]> {
    const linhas = await this.coreDb
      .select({ id: projetos.id })
      .from(projetos)
      .where(and(eq(projetos.slug, this.slug), eq(projetos.ativo, true)))
      .limit(10)
    return linhas
      .map((linha) => Number(linha.id))
      .filter((id) => Number.isSafeInteger(id) && id > 0)
  }
}

export function criarListadorProjetosContasPadrao(
  coreDb: CoreDb,
): ListadorDeProjetosContas {
  return new ListadorProjetosContasCoreDb(coreDb)
}

// ============================================================================
// Worker
// ============================================================================

export interface ExpiraCredenciaisOptions {
  intervalMs?: number
  batchSize?: number
  /** Relógio determinístico para testes (relógio falso no spec). */
  now?: () => Date
}

@Injectable()
export class ExpiraCredenciaisWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExpiraCredenciaisWorkerService.name)
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly options: Required<ExpiraCredenciaisOptions>

  constructor(
    // @Inject explícito em tudo: funciona sem emitDecoratorMetadata (tsx/
    // esbuild) — mesma lição do ContasService/TesteConexaoService.
    @Inject(CONTAS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioContas,
    @Inject(CofreService) private readonly cofre: CofreService,
    @Inject(RegistryDeTestadoresConexao)
    private readonly registry: RegistryDeTestadoresConexao,
    @Inject(CONTAS_PROJETOS_LISTEIRO)
    private readonly listeiro: ListadorDeProjetosContas,
    // env @Optional: specs constroem direto sem ConfigModule; em produção o
    // EnvService (@Global) resolve e o env define o intervalo.
    @Optional() @Inject(EnvService)
    private readonly env?: EnvService | null,
    @Optional() optionsInput: ExpiraCredenciaisOptions = {},
  ) {
    this.options = {
      intervalMs:
        optionsInput.intervalMs ??
        this.env?.contasExpiracaoIntervaloMs ??
        INTERVALO_EXPIRACAO_PADRAO_MS,
      batchSize: optionsInput.batchSize ?? LOTE_CONTAS_CONECTADAS,
      now: optionsInput.now ?? (() => new Date()),
    }
  }

  onModuleInit(): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => {
      void this.tick()
    }, this.options.intervalMs)
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Ciclo completo do tick. Nunca rejeita: falha de listagem, de banco por
   * projeto ou de uma conta fica logada e o próximo tick retoma — uma falha
   * nunca derruba o timer nem interrompe o lote.
   */
  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const agora = this.options.now()
      let projetoIds: number[]
      try {
        projetoIds = await this.listeiro.listaProjetos()
      } catch {
        // Log estático: a mensagem da exceção do listador não é ecoada.
        this.logger.error("expira-credenciais: falha ao listar projetos")
        return
      }
      for (const projetoId of projetoIds) {
        try {
          await this.tickProjeto(projetoId, agora)
        } catch {
          this.logger.error(
            `expira-credenciais: projeto ${String(projetoId)} falhou; próximo tick reavalia`,
          )
        }
      }
    } finally {
      this.running = false
    }
  }

  private async tickProjeto(projetoId: number, agora: Date): Promise<void> {
    const repo = await this.resolvedor.paraProjeto(projetoId)
    // Só `conectada`: expirada/erro/desconectada jamais são reprocessadas
    // (o filtro de seleção é a regra — sem estado no worker).
    const conectadas = await repo.listarContasComStatusCredencial(
      STATUS_CREDENCIAL_CONECTADA,
      this.options.batchSize,
    )
    for (const conta of conectadas) {
      try {
        await this.avaliarConta(repo, projetoId, conta, agora)
      } catch {
        // Falha pontual (banco, cofre indísponível além do colapso, etc.):
        // log SEM segredo e SEM mensagem da exceção; o lote continua.
        this.logger.warn(
          `expira-credenciais: conta ${String(conta.id)} — ${MENSAGEM_FALHA_CONTA}`,
        )
      }
    }
  }

  /**
   * Decisão delegada ao MESMO registry da subtarefa 2 (zero lógica de
   * expiração duplicada aqui). Sem testador, exceção ou status fora do
   * vocabulário → mantém a conta como está (tick não deriva verdade de uma
   * falha transitória). `expirada`/`erro` → persiste o par
   * statusCredencial+verificadoEm sem tocar no ponteiro.
   */
  private async avaliarConta(
    repo: Awaited<ReturnType<ResolvedorDeRepositorioContas["paraProjeto"]>>,
    projetoId: number,
    conta: LinhaConta,
    agora: Date,
  ): Promise<void> {
    const testador = this.registry.paraTipo(conta.canalTipo)
    if (!testador) return

    const credencialPlana = await this.resolverSegredo(projetoId, conta)

    let status: string
    let motivo: string | null
    try {
      const resultado = await testador.testar(conta, credencialPlana, { projetoId })
      if (!resultado || !STATUS_TESTE_VALIDOS.includes(resultado.status)) {
        this.logger.warn(
          `expira-credenciais: conta ${String(conta.id)} — resultado inválido do testador; status mantido`,
        )
        return
      }
      status = resultado.status
      motivo = typeof resultado.motivo === "string" && resultado.motivo.length > 0
        ? resultado.motivo
        : null
    } catch {
      // Exceção do testador NUNCA vira `erro` persistido nem é ecoada no log
      // (mensagem de exceção pode carregar fragmento do segredo).
      this.logger.warn(
        `expira-credenciais: conta ${String(conta.id)} — ${MENSAGEM_FALHA_CONTA}`,
      )
      return
    }

    // `conectada` ainda válida: nada a gravar (o tick não re-carimba).
    if (status === STATUS_TESTE_CONECTADA) return

    const gravado = await repo.gravarStatus({
      contaId: conta.id,
      statusCredencial: status,
      verificadoEm: agora,
    })
    if (!gravado) {
      // Corrida (conta sumiu/mudou em paralelo): sem audit, sem drama.
      this.logger.debug(
        `expira-credenciais: conta ${String(conta.id)} mudou em paralelo; nada gravado`,
      )
      return
    }

    await repo.registrarAudit({
      ator: ATOR_WORKER_EXPIRACAO,
      acao: ACAO_CONTA_EXPIRACAO_AUTOMATICA,
      entidade: ENTIDADE_CONTAS,
      entidadeId: conta.id,
      // Só metadados do vocabulário estático do testador — nunca o segredo.
      payload: {
        status_credencial: status,
        ...(motivo ? { motivo } : {}),
      },
    })

    // Log de metadado apenas (padrão cofre/contas): nem valor, nem motivo.
    this.logger.log(
      `expira-credenciais: conta ${String(conta.id)} status=${status}`,
    )
  }

  /**
   * Resolução server-side do segredo (REQ-I-006/REQ-NF-001): `null` quando a
   * conta não tem ponteiro; qualquer falha do cofre colapsa em `null` sem
   * ecoar a causa — o testador decide `erro` (mesma regra do teste manual).
   */
  private async resolverSegredo(
    projetoId: number,
    conta: LinhaConta,
  ): Promise<string | null> {
    if (conta.credencialRef === null) return null
    try {
      return await this.cofre.credencialConta(projetoId, conta.id)
    } catch {
      return null
    }
  }
}
