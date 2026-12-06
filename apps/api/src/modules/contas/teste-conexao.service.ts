/**
 * TesteConexaoService — POST /api/contas/:id/teste-conexao (macro #11,
 * "Contas e canais", subtarefa 2; REQ-F-027/REQ-F-028/REQ-NF-001).
 *
 * Fluxo (a conta em si nasce do CRUD genérico; conectar/desconectar são da
 * subtarefa 1 — aqui só o TESTE):
 * 1. resolve o segredo server-side via `CofreService.credencialConta` —
 *   nenhum HTTP devolve o valor; qualquer falha de resolução (sem ponteiro,
 *   chave ausente, cifra corrompida) vira `null` e NUNCA é ecoada;
 * 2. escolhe o testador pelo `canalTipo` no registry multi-provider
 *   (t13 pluga o OAuth real sem refatorar nada);
 * 3. SEMPRE grava `statusCredencial` + `verificadoEm = now()` na conta —
 *   inclusive nos resultados `erro` (expiração simulada atualiza exatamente
 *   esse par; critérios da subtarefa) — via `gravarStatus`, que NÃO toca o
 *   ponteiro `credencial_ref`; quando o testador traz diagnóstico de canal
 *   (t13), o texto JSON sem segredo vai para o texto de diagnóstico já
 *   existente da conta — nenhuma coluna nova;
 * 4. responde apenas `{ status, verificadoEm, motivo }` com motivo estático
 *   (+ `canal`/`quotaRestante`/`aviso` quando o testador específico os traz).
 *
 * Exceção do testador, status fora do vocabulário e ausência de testador
 * também viram `erro` persistido — o teste nunca trava a esteira nem deixa a
 * conta com status antigo mentindo para a agenda. Auditoria append-only só
 * com metadados (status + motivo estático), padrão `conta_conectada`.
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { CofreService } from "../cofre/cofre.service"
import {
  ErroContaNaoEncontrada,
  ErroCorridaEstado,
} from "./contas.service"
import {
  ACAO_CONTA_TESTE_CONEXAO,
  CONTAS_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_CONTAS,
  type LinhaConta,
  type ResolvedorDeRepositorioContas,
} from "./contas.repositorio"
import {
  MOTIVO_SEM_TESTADOR,
  STATUS_TESTE_ERRO,
  STATUS_TESTE_VALIDOS,
  type ResultadoTesteConexao,
  type StatusTesteConexao,
  RegistryDeTestadoresConexao,
} from "./testadores/testador-conexao"

/** Status do testador inválido → erro estático (defesa de vocabulário). */
export const MOTIVO_STATUS_INVALIDO = "Resultado inválido do testador de conexão"
/** Exceção dentro do testador → erro estático, sem eco da exceção. */
export const MOTIVO_FALHA_TESTADOR = "Falha interna no teste de conexão"

export interface EntradaTesteConexao {
  projetoId: number
  contaId: number
  ator: string
}

/** Resposta da rota — nunca o segredo, nunca o ponteiro, nunca a conta. */
export interface RespostaTesteConexao {
  status: StatusTesteConexao
  verificadoEm: Date
  motivo: string | null
  /** Canal confirmado pelo testador real (t13) — dados públicos, ausente no curinga. */
  canal?: { id: string; titulo: string; avatar: string | null }
  /** Quota diária restante medida na chamada (t13), em unidades; null = indisponível. */
  quotaRestante?: number | null
  /** Aviso estático que não altera conectividade (t13: "sem quota hoje"). */
  aviso?: string | null
}

@Injectable()
export class TesteConexaoService {
  private readonly logger = new Logger(TesteConexaoService.name)

  constructor(
    // @Inject explícito em tudo: funciona mesmo sem emitDecoratorMetadata
    // (tsx/esbuild) — mesma lição do ContasService (subtarefa 1).
    @Inject(CofreService) private readonly cofre: CofreService,
    @Inject(CONTAS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioContas,
    @Inject(RegistryDeTestadoresConexao)
    private readonly registry: RegistryDeTestadoresConexao,
  ) {}

  async testaConta(entrada: EntradaTesteConexao): Promise<RespostaTesteConexao> {
    const repo = await this.resolvedor.paraProjeto(entrada.projetoId)
    const conta = await repo.obterConta(entrada.contaId)
    if (!conta) throw new ErroContaNaoEncontrada()

    const credencialPlana = await this.resolverSegredo(entrada.projetoId, conta)
    const resultado = await this.executarTestador(conta, credencialPlana, entrada.projetoId)

    // SEMPRE persiste — inclusive em `erro` (critério da subtarefa). O
    // UPDATE condicional protege de corrida de estado (conta sumiu no meio).
    const agora = new Date()
    const gravado = await repo.gravarStatus({
      contaId: conta.id,
      statusCredencial: resultado.status,
      verificadoEm: agora,
      // Diagnóstico do testador real (canal + quota, JSON sem segredo) vai
      // para o texto de diagnóstico já existente — sem coluna nova.
      ...(typeof resultado.diagnostico === "string" && resultado.diagnostico.length > 0
        ? { diagnostico: resultado.diagnostico }
        : {}),
    })
    if (!gravado) throw new ErroCorridaEstado()

    await repo.registrarAudit({
      ator: entrada.ator,
      acao: ACAO_CONTA_TESTE_CONEXAO,
      entidade: ENTIDADE_CONTAS,
      entidadeId: conta.id,
      // Só metadados: status + motivo estático do vocabulário do testador.
      payload: {
        status_credencial: resultado.status,
        ...(resultado.motivo ? { motivo: resultado.motivo } : {}),
      },
    })

    // Log de metadado apenas (padrão do cofre/contas): nenhum conteúdo.
    this.logger.log(
      `contas: teste-conexao conta ${String(conta.id)} status=${resultado.status}`,
    )

    return {
      status: resultado.status,
      verificadoEm: agora,
      motivo: resultado.motivo ?? null,
      ...(resultado.canal ? { canal: resultado.canal } : {}),
      ...(resultado.quota ? { quotaRestante: resultado.quota.restante } : {}),
      ...(resultado.aviso ? { aviso: resultado.aviso } : {}),
    }
  }

  /**
   * Resolução server-side do segredo (REQ-I-006): `null` quando a conta não
   * tem ponteiro; qualquer falha do cofre (ausente/corrompido/chave inválida
   * /indisponível) colapsa em `null` — o teste persiste `erro` sem ecoar a
   * causa interna (padrão de mensagens estáticas do módulo).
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

  /** Testador por canalTipo; exceção/status inválido → `erro` estático. */
  private async executarTestador(
    conta: LinhaConta,
    credencialPlana: string | null,
    projetoId: number,
  ): Promise<ResultadoTesteConexao> {
    const testador = this.registry.paraTipo(conta.canalTipo)
    if (!testador) {
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_SEM_TESTADOR }
    }
    let resultado: ResultadoTesteConexao
    try {
      resultado = await testador.testar(conta, credencialPlana, { projetoId })
    } catch {
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_FALHA_TESTADOR }
    }
    if (!resultado || !STATUS_TESTE_VALIDOS.includes(resultado.status)) {
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_STATUS_INVALIDO }
    }
    return {
      status: resultado.status,
      ...(typeof resultado.motivo === "string" && resultado.motivo.length > 0
        ? { motivo: resultado.motivo }
        : {}),
      ...(resultado.canal ? { canal: resultado.canal } : {}),
      ...(resultado.quota ? { quota: resultado.quota } : {}),
      ...(typeof resultado.aviso === "string" && resultado.aviso.length > 0
        ? { aviso: resultado.aviso }
        : {}),
      ...(typeof resultado.diagnostico === "string" && resultado.diagnostico.length > 0
        ? { diagnostico: resultado.diagnostico }
        : {}),
    }
  }
}
