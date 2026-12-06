/**
 * FluxoService — transição auditada de peça (§10) e de brief (FR-01.4)
 * (macro #11, "Painel de produção", subtarefa 2).
 *
 * Costura a máquina pura (`MaquinaFluxoService`, seq 1) com a escrita
 * transacional (`RepositorioFluxo`): carrega a entidade no banco do PROJETO
 * DA SESSÃO (tenancy por banco — nunca pelo body), valida a aresta ANTES de
 * qualquer escrita e só então persiste status + `audit_log` na mesma
 * transação. Transição recusada não toca banco nem auditoria (a escrita só
 * acontece após o OK da máquina).
 *
 * Barreira v1 (kanban): entrada em `publicando` é bloqueada NESTE endpoint —
 * o publicador é a subtarefa t7 da macro (agenda/publicação + ManualPack
 * UC-04). A matriz §10 continua valendo para o orquestrador: `agendada` só
 * publica para quem executa a publicação, nunca pelo painel v1.
 *
 * Fora daqui (deliberadamente): recusa de peça permanece EXCLUSIVA de
 * `POST /geracao/revisao` (rev+1 com comentário obrigatório, t8) — este
 * serviço não cria segunda trilha de recusa; aprovação em lote (t6),
 * agenda (t7) e analytics (t9) pertencem a outras subtarefas.
 */
import { Inject, Injectable } from "@nestjs/common"

import { MaquinaFluxoService } from "./maquina-fluxo.service"
import {
  FLUXO_REPOSITORIO_RESOLVEDOR,
  type ResolvedorDeRepositorioFluxo,
} from "./fluxo.repositorio"

// ============================================================================
// Erros de domínio (controller projeta em HTTP: 404 / 409)
// ============================================================================

/** Entidade inexistente no banco do projeto da sessão (inclui out-of-tenant). */
export class ErroFluxoNaoEncontrado extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ErroFluxoNaoEncontrado"
  }
}

export type CodigoRecusaFluxo =
  | "transicao_invalida"
  | "barreira_v1"
  | "estado_concorrente"

/** Transição recusada antes/durante a escrita — sempre com motivo legível. */
export class ErroTransicaoRecusada extends Error {
  constructor(
    readonly codigo: CodigoRecusaFluxo,
    readonly motivo: string,
    readonly de: string | null,
    readonly para: string,
  ) {
    super(motivo)
    this.name = "ErroTransicaoRecusada"
  }
}

/**
 * Barreira v1 do kanban: nenhum estado de origem entra em `publicando` por
 * esta rota — o publicador real (YouTube/ManualPack) é t7. A matriz §10 não
 * é relaxada: a aresta existe, mas quem a percorre é o publicador, não o
 * painel.
 */
export function motivoBarreiraPublicadorV1(de: string): string {
  return (
    `transição "${de}" → "publicando" bloqueada em v1: publicador é t7 — ` +
    'o painel não dispara publicação (UC-04/ManualPack e o agendador de t7 ' +
    'são os únicos caminhos para "publicando")'
  )
}

// ============================================================================
// Serviço
// ============================================================================

export interface ArgsTransicaoPeca {
  projetoId: number
  pecaId: number
  para: string
  /** Motivo opcional digitado pelo usuário (payload da auditoria). */
  motivo?: string | null
  /** Ator textual da sessão (padrão dos demais módulos). */
  ator: string | null
}

export interface ResultadoTransicaoPeca {
  pecaId: number
  de: string
  para: string
  rev: number
  status: string
  custoAcumuladoCentavos: number
}

export interface ArgsTransicaoBrief {
  projetoId: number
  briefId: number
  para: string
  ator: string | null
}

export interface ResultadoTransicaoBrief {
  briefId: number
  de: string
  para: string
  status: string
}

/**
 * Args do caminho interno do publicador (agenda st4, UC-04). Diferente de
 * `ArgsTransicaoPeca` porque NÃO há `para`: o destino da cadeia é fixo
 * (`publicada`) e as arestas intermediárias pertencem à máquina.
 */
export interface ArgsTransicaoPublicador {
  projetoId: number
  pecaId: number
  motivo?: string | null
  ator: string | null
}

/**
 * Resultado DISCRIMINADO do claim (`transicaoPecaPublicador` — macro #13
 * st4): `gravado:false` nunca lança — o worker decide o fallback (ManualPack
 * v1) sem try/catch. `motivo` é texto estático de diagnóstico (log apenas).
 */
export interface ResultadoClaimPecaPublicando {
  gravado: boolean
  /** Estado de origem lido no claim (presente quando `gravado`). */
  de?: string
  /** Diagnóstico estático quando `gravado:false` (ex.: `estado_concorrente`). */
  motivo?: string
  custoAcumuladoCentavos?: number
}

@Injectable()
export class FluxoService {
  constructor(
    private readonly maquina: MaquinaFluxoService,
    @Inject(FLUXO_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioFluxo,
  ) {}

  async transicionarPeca(args: ArgsTransicaoPeca): Promise<ResultadoTransicaoPeca> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const peca = await repo.obterPeca(args.pecaId)
    if (!peca) {
      throw new ErroFluxoNaoEncontrado(
        `peça ${String(args.pecaId)} não existe no escopo deste projeto`,
      )
    }

    // Máquina (seq 1) com o contexto do guard §11: metadados + rev correntes.
    const validacao = this.maquina.validarTransicaoPeca(peca.status, args.para, {
      metadados: peca.metadados,
      rev: peca.rev,
    })
    if (!validacao.ok) {
      throw new ErroTransicaoRecusada(
        "transicao_invalida",
        validacao.motivo ?? `transição "${peca.status}" → "${args.para}" inválida`,
        peca.status,
        args.para,
      )
    }

    // Barreira v1: a aresta legal `→ publicando` pertence ao publicador (t7).
    if (args.para === "publicando") {
      throw new ErroTransicaoRecusada(
        "barreira_v1",
        motivoBarreiraPublicadorV1(peca.status),
        peca.status,
        args.para,
      )
    }

    const escrita = await repo.aplicarTransicaoPeca({
      pecaId: peca.id,
      de: peca.status,
      para: args.para,
      ator: args.ator,
      motivo: args.motivo ?? null,
      briefId: peca.briefId,
      rev: peca.rev,
    })
    if (!escrita.gravado) {
      throw new ErroTransicaoRecusada(
        "estado_concorrente",
        `estado da peça mudou entre a validação e a escrita — recarregue o ` +
          `kanban e tente novamente (tentou-se "${peca.status}" → "${args.para}")`,
        peca.status,
        args.para,
      )
    }

    return {
      pecaId: peca.id,
      de: peca.status,
      para: args.para,
      rev: peca.rev,
      status: args.para,
      custoAcumuladoCentavos: escrita.custoAcumuladoCentavos ?? 0,
    }
  }

  async transicionarBrief(args: ArgsTransicaoBrief): Promise<ResultadoTransicaoBrief> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const brief = await repo.obterBrief(args.briefId)
    if (!brief) {
      throw new ErroFluxoNaoEncontrado(
        `brief ${String(args.briefId)} não existe no escopo deste projeto`,
      )
    }

    const validacao = this.maquina.validarTransicaoBrief(brief.status, args.para)
    if (!validacao.ok) {
      throw new ErroTransicaoRecusada(
        "transicao_invalida",
        validacao.motivo ?? `transição "${brief.status}" → "${args.para}" inválida`,
        brief.status,
        args.para,
      )
    }

    const escrita = await repo.aplicarTransicaoBrief({
      briefId: brief.id,
      de: brief.status,
      para: args.para,
      ator: args.ator,
    })
    if (!escrita.gravado) {
      throw new ErroTransicaoRecusada(
        "estado_concorrente",
        `estado do brief mudou entre a validação e a escrita — recarregue e ` +
          `tente novamente (tentou-se "${brief.status}" → "${args.para}")`,
        brief.status,
        args.para,
      )
    }

    return { briefId: brief.id, de: brief.status, para: args.para, status: args.para }
  }

  /**
   * MÉTODO INTERNO DO PUBLICADOR (agenda st4, UC-04) — não tem rota HTTP.
   *
   * Percorre a cadeia `origem → publicando → publicada` na MESMA transação
   * do repositório, com `MaquinaFluxoService` como DONA das arestas: a
   * barreira v1 (`motivoBarreiraPublicadorV1`) vive só no caminho do kanban
   * (`transicionarPeca`, rota `POST /fluxo/peca/transicao`) — ela NÃO é
   * relaxada aqui; este método é a via autorizada que a própria matriz §10
   * reserva ao publicador. Origens aceitas = as que a máquina liga a
   * `publicando` (`agendada` na publicação normal; `falha_publish` se o
   * publicador marcar falha — retry sem violar a matriz).
   */
  async transicaoPublicador(args: ArgsTransicaoPublicador): Promise<ResultadoTransicaoPeca> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const peca = await repo.obterPeca(args.pecaId)
    if (!peca) {
      throw new ErroFluxoNaoEncontrado(
        `peça ${String(args.pecaId)} não existe no escopo deste projeto`,
      )
    }

    // Aresta 1: origem → publicando — validada na máquina, não aqui.
    const primeira = this.maquina.validarTransicaoPeca(peca.status, "publicando", {
      metadados: peca.metadados,
      rev: peca.rev,
    })
    if (!primeira.ok) {
      throw new ErroTransicaoRecusada(
        "transicao_invalida",
        primeira.motivo ?? `transição "${peca.status}" → "publicando" inválida`,
        peca.status,
        "publicando",
      )
    }

    // Aresta 2: publicando → publicada — também da máquina (defesa contra
    // regressão da matriz §10 antes de abrir transação).
    const segunda = this.maquina.validarTransicaoPeca("publicando", "publicada", {
      metadados: peca.metadados,
      rev: peca.rev,
    })
    if (!segunda.ok) {
      throw new ErroTransicaoRecusada(
        "transicao_invalida",
        segunda.motivo ?? 'transição "publicando" → "publicada" inválida',
        "publicando",
        "publicada",
      )
    }

    const escrita = await repo.aplicarTransicaoPublicador({
      pecaId: peca.id,
      de: peca.status,
      ator: args.ator,
      motivo: args.motivo ?? null,
      briefId: peca.briefId,
      rev: peca.rev,
    })
    if (!escrita.gravado) {
      throw new ErroTransicaoRecusada(
        "estado_concorrente",
        `estado da peça mudou entre a validação e a escrita do publicador — ` +
          `nenhuma transição foi gravada (tentou-se "${peca.status}" → "publicada")`,
        peca.status,
        "publicada",
      )
    }

    return {
      pecaId: peca.id,
      de: peca.status,
      para: "publicada",
      rev: peca.rev,
      status: "publicada",
      custoAcumuladoCentavos: escrita.custoAcumuladoCentavos ?? 0,
    }
  }

  /**
   * CLAIM do publicador (macro #13, subtarefa 4 — UC-05): percorre SÓ a
   * primeira aresta (`agendada → publicando`) na MESMA transação do
   * repositório, com a máquina §10 como dona da validação. Diferente de
   * `transicaoPublicador` (que anda a cadeia inteira até `publicada`),
   * aqui o agendador marca a peça ANTES de chamar o uploader — o upload
   * (st3) conclui depois com `publicando → publicada`.
   *
   * Retorno DISCRIMINADO (não lança): `gravado:false` = estado mudou em
   * paralelo (corrida de tick) OU a peça não está claimável (`agendada`);
   * o worker decide o fallback (ManualPack v1) sem try/catch.
   */
  async transicaoPecaPublicador(args: ArgsTransicaoPublicador): Promise<ResultadoClaimPecaPublicando> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const peca = await repo.obterPeca(args.pecaId)
    if (!peca) {
      return { gravado: false, motivo: "peca_inexistente" }
    }
    if (peca.status === "publicando") {
      // Idempotência: claim anterior sobrevivente (crash entre claim e
      // upload) — trata como já claimado; o retry do tick conclui.
      return { gravado: true, de: peca.status, motivo: "ja_claimada" }
    }

    const valida = this.maquina.validarTransicaoPeca(peca.status, "publicando", {
      metadados: peca.metadados,
      rev: peca.rev,
    })
    if (!valida.ok) {
      return {
        gravado: false,
        motivo: valida.motivo ?? `transição "${peca.status}" → "publicando" inválida`,
      }
    }

    const escrita = await repo.claimPublicando({
      pecaId: peca.id,
      de: peca.status,
      ator: args.ator,
      motivo: args.motivo ?? null,
      briefId: peca.briefId,
      rev: peca.rev,
    })
    if (!escrita.gravado) {
      return { gravado: false, motivo: "estado_concorrente" }
    }
    return {
      gravado: true,
      de: peca.status,
      custoAcumuladoCentavos: escrita.custoAcumuladoCentavos ?? 0,
    }
  }
}
