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
}
