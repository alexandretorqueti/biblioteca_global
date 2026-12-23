/**
 * ContasService — conectar/desconectar conta de publicação com o segredo
 * SOMENTE no cofre (macro #11, "Contas e canais", subtarefa 1 —
 * REQ-F-027/REQ-F-028/REQ-NF-001).
 *
 * Invariantes:
 * - O valor da credencial (JSON OAuth manual / token da fase v1 — sem OAuth
 *   real, que é t13) NUNCA toca a tabela `contas`, uma resposta HTTP, um log
 *   ou uma linha de `audit_log`. Ele é cifrado via
 *   `CofreService.colocar(projetoId, chaveCredencialConta(id))` e a conta
 *   recebe apenas o PONTEIRO `credencialRef = "conta/<id>/oauth"` (convenção
 *   existente do cofre — REQ-D-010/REQ-I-006).
 * - `verificadoEm` é sempre carimbado pelo servidor (now()), nas duas pontas
 *   do fluxo — é a base do status de credencial (expiração simulada da
 *   subtarefa 2 atualiza exatamente este par statusCredencial+verificadoEm).
 * - Desconectar APAGA o segredo do cofre (dívida "expurgo = t13" fechada
 *   aqui): `desconectar` expurga a cifra após zerar o ponteiro; se o cofre
 *   falhar, a auditoria registra a chave órfã (`chave_orfa`) — rastreável,
 *   nunca um segredo.
 * - Mensagens de erro são estáticas: nenhum eco de body/credencial (padrão
 *   `corpoSegredos` do cofre.controller).
 * - `conectar` RECUSA credencial manual para canalTipo=youtube (guard-rail
 *   H1, tarefa p17-1350): a única via de credencial para YouTube é o fluxo
 *   OAuth (`concluirAutorizacao`, que escreve cofre/repositorio direto e NÃO
 *   passa por aqui). Credencial digitada à mão nunca mais pode virar
 *   "conectada" falsa derrubada a "expirada" pelo testador/worker.
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import type { MetadadoSegredo } from "../cofre/cofre-tipos"
import { CofreService } from "../cofre/cofre.service"
import {
  ACAO_CONTA_CONECTADA,
  ACAO_CONTA_DESCONECTADA,
  CONTAS_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_CONTAS,
  STATUS_CREDENCIAL_CONECTADA,
  STATUS_CREDENCIAL_DESCONECTADA,
  type LinhaConta,
  type ResolvedorDeRepositorioContas,
} from "./contas.repositorio"

// ── erros de domínio (mensagens estáticas — zero eco de segredo) ───────────

export class ErroContaNaoEncontrada extends Error {
  constructor() {
    super("Conta não encontrada")
    this.name = "ErroContaNaoEncontrada"
  }
}

export class ErroCredencialInvalida extends Error {
  constructor() {
    super("Corpo esperado: { credencial } com token não-vazio ou JSON OAuth")
    this.name = "ErroCredencialInvalida"
  }
}

export class ErroCorridaEstado extends Error {
  constructor() {
    super("A conta mudou durante a operação; nada foi aplicado")
    this.name = "ErroCorridaEstado"
  }
}

/**
 * Guard-rail H1 (tarefa p17-1350): conta YouTube conecta somente via OAuth.
 * Mensagem estática — nunca ecoa a credencial recebida.
 */
export class ErroConexaoManualYouTube extends Error {
  constructor() {
    super("Conta YouTube conecta somente via OAuth")
    this.name = "ErroConexaoManualYouTube"
  }
}

/** Canais cuja conexão é exclusivamente OAuth (credencial manual proibida). */
function canalSomenteOAuth(canalTipo: string): boolean {
  return canalTipo.trim().toLowerCase() === "youtube"
}

/** Projeção pública da conta — o segredo não é campo, nunca sai daqui. */
export interface ContaPublica {
  id: number
  canalTipo: string
  label: string
  scopes: string | null
  statusCredencial: string | null
  verificadoEm: Date | null
  /** Ponteiro do cofre (`conta/<id>/oauth`) ou null — nunca o valor. */
  credencialRef: string | null
}

export interface ResultadoConexao {
  conta: ContaPublica
  /** Metadados do segredo recém-cifrado (chave/algoritmo/versão/datas). */
  segredo: MetadadoSegredo
}

export interface EntradaConexao {
  projetoId: number
  contaId: number
  ator: string
  /** Body `credencial`: string (token) ou objeto JSON OAuth — fase v1 manual. */
  credencial: unknown
}

export interface EntradaDesconexao {
  projetoId: number
  contaId: number
  ator: string
}

/**
 * Normaliza a credencial para o texto que entra no cofre (o `valor` do cofre
 * é string por contrato). Sem eco: qualquer shape inválido vira a MESMA
 * mensagem estática.
 */
function credencialParaTexto(bruto: unknown): string {
  if (typeof bruto === "string") {
    const texto = bruto.trim()
    if (texto.length === 0) throw new ErroCredencialInvalida()
    return texto
  }
  // JSON OAuth manual (access_token/refresh_token/...): objeto plano vira
  // string canônica — o cofre cifra, a conta guarda só o ponteiro.
  if (bruto && typeof bruto === "object" && !Array.isArray(bruto)) {
    const chaves = Object.keys(bruto as Record<string, unknown>)
    if (chaves.length === 0) throw new ErroCredencialInvalida()
    try {
      return JSON.stringify(bruto)
    } catch {
      throw new ErroCredencialInvalida()
    }
  }
  throw new ErroCredencialInvalida()
}

function comoPublica(conta: LinhaConta): ContaPublica {
  return {
    id: conta.id,
    canalTipo: conta.canalTipo,
    label: conta.label,
    scopes: conta.scopes,
    statusCredencial: conta.statusCredencial,
    verificadoEm: conta.verificadoEm,
    credencialRef: conta.credencialRef,
  }
}

@Injectable()
export class ContasService {
  private readonly logger = new Logger(ContasService.name)

  constructor(
    // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (tsx/esbuild).
    @Inject(CofreService) private readonly cofre: CofreService,
    @Inject(CONTAS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioContas,
  ) {}

  /**
   * CONECTAR: segredo → cofre (cifra AES-256-GCM, chave `conta/<id>/oauth`);
   * conta → ponteiro + status `conectada` + `verificadoEm` now. Resposta são
   * os metadados do segredo e a conta SEM o segredo.
   */
  async conectar(entrada: EntradaConexao): Promise<ResultadoConexao> {
    const repo = await this.resolvedor.paraProjeto(entrada.projetoId)
    const atual = await repo.obterConta(entrada.contaId)
    if (!atual) throw new ErroContaNaoEncontrada()

    // H1 (p17-1350): youtube não aceita credencial manual por nenhuma via —
    // recusa ANTES de cifrar/gravar (nenhum efeito colateral no cofre,
    // na conta ou na auditoria). A conexão legítima é OAuth (t13).
    if (canalSomenteOAuth(atual.canalTipo)) throw new ErroConexaoManualYouTube()

    // Valida antes de cifrar: nada é gravado com credencial inválida.
    const valor = credencialParaTexto(entrada.credencial)
    const chave = CofreService.chaveCredencialConta(atual.id)

    // Ordem: cofre primeiro (fonte do ponteiro), depois a conta aponta.
    const segredo = await this.cofre.colocar(entrada.projetoId, chave, valor)

    const agora = new Date()
    const gravado = await repo.gravarCredencial({
      contaId: atual.id,
      statusCredencial: STATUS_CREDENCIAL_CONECTADA,
      credencialRef: segredo.chave, // ponteiro — nunca `valor`
      verificadoEm: agora,
    })
    if (!gravado) {
      // Corrida (conta sumiu entre a leitura e o UPDATE): a entrada órfã no
      // cofre permanece — expurgo é do fluxo OAuth (t13), decisão registrada.
      throw new ErroCorridaEstado()
    }

    await repo.registrarAudit({
      ator: entrada.ator,
      acao: ACAO_CONTA_CONECTADA,
      entidade: ENTIDADE_CONTAS,
      entidadeId: atual.id,
      // Só metadados: ponteiro + estado + o que o cofre devolve (sem valor).
      payload: {
        credencial_ref: segredo.chave,
        status_credencial: STATUS_CREDENCIAL_CONECTADA,
        algoritmo: segredo.algoritmo,
        versao: segredo.versao,
      },
    })

    // Log de metadado apenas (padrão do cofre): nem valor, nem cifra.
    this.logger.log(
      `contas: conta ${String(atual.id)} conectada chave=${segredo.chave} versao=${String(segredo.versao)}`,
    )

    const conta = await repo.obterConta(atual.id)
    if (!conta) throw new ErroCorridaEstado()
    return { conta: comoPublica(conta), segredo }
  }

  /**
   * DESCONECTAR: status `desconectada`, `credencialRef` null,
   * `verificadoEm` now + EXPURGO da cifra no cofre (data da t13 — a dívida
   * "expurgo = t13" morre aqui): depois do UPDATE da linha, a chave é
   * apagada fisicamente e o segredo deixa de existir (`obter` da chave vira
   * `SegredoNaoEncontradoError` para sempre). Se o cofre falhar, a linha
   * segue desconectada e a auditoria registra `chave_orfa` — o órfão fica
   * rastreável para expurgo manual, nunca o segredo.
   */
  async desconectar(entrada: EntradaDesconexao): Promise<{ conta: ContaPublica }> {
    const repo = await this.resolvedor.paraProjeto(entrada.projetoId)
    const atual = await repo.obterConta(entrada.contaId)
    if (!atual) throw new ErroContaNaoEncontrada()

    const agora = new Date()
    const gravado = await repo.gravarCredencial({
      contaId: atual.id,
      statusCredencial: STATUS_CREDENCIAL_DESCONECTADA,
      credencialRef: null,
      verificadoEm: agora,
    })
    if (!gravado) throw new ErroCorridaEstado()

    // Expurgo best-effort: a desconexão da conta não pode falhar porque o
    // cofre está indisponível — nesse caso a cifra sobrevive e a auditoria
    // marca o órfão (comportamento documentado acima).
    let expurgoFalhou = false
    if (atual.credencialRef) {
      try {
        await this.cofre.expurgar(entrada.projetoId, atual.credencialRef)
      } catch {
        expurgoFalhou = true
      }
    }

    await repo.registrarAudit({
      ator: entrada.ator,
      acao: ACAO_CONTA_DESCONECTADA,
      entidade: ENTIDADE_CONTAS,
      entidadeId: atual.id,
      payload: {
        credencial_ref: null,
        status_credencial: STATUS_CREDENCIAL_DESCONECTADA,
        // Sem segredo no payload: só a chave (ponteiro). `chave_orfa` aparece
        // quando o expurgo não conseguiu apagar a cifra (cofre indisponível).
        ...(atual.credencialRef
          ? expurgoFalhou
            ? { chave_orfa: atual.credencialRef }
            : { chave_expurgada: atual.credencialRef }
          : {}),
      },
    })

    this.logger.log(
      `contas: conta ${String(atual.id)} desconectada (expurgo=${expurgoFalhou ? "pendente" : "feito"})`,
    )

    const conta = await repo.obterConta(atual.id)
    if (!conta) throw new ErroCorridaEstado()
    return { conta: comoPublica(conta) }
  }
}
