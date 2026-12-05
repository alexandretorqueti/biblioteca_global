/**
 * AgendaService — agendar/reagendar peça aprovada, lote da próxima janela
 * (macro #11, "Agenda editorial", subtarefa 1; UC-04/FR-05.1/FR-05.2) e
 * marcar-publicado (subtarefa 4; UC-04/FR-05.4/FR-05.5).
 *
 * Costura a máquina pura (`MaquinaFluxoService`, reaproveitada do módulo
 * fluxo — a aresta §10 `aprovada → agendada` é a única porta de entrada em
 * `agendada`) com a escrita transacional do `RepositorioAgenda`: publicação
 * `agendada` + transição da peça + `audit_log` na MESMA transação. A
 * barreira v1 do kanban permanece: `agendada → publicando` continua
 * exclusiva do publicador (t13/ManualPack), nunca deste módulo.
 *
 * Validações server-side (função, não confiança):
 *  - peça precisa EXISTIR no banco do projeto da sessão (tenancy por banco,
 *    nunca pelo body) e estar `aprovada` — senão 409 com motivo legível da
 *    máquina §10, SEM escrita e SEM auditoria (a validação precede a
 *    transação, como em `FluxoService`);
 *  - `agendadoPara` omitido ⇒ próxima janela do canal (`canais.janela_padrao`,
 *    parser em `janela.ts`); canal sem janela configurada exige data
 *    explícita (400); data no passado ⇒ 409;
 *  - `short_code` único na forma `p{pecaId}`, sufixo `-{canalId}` em
 *    colisão; `shortlink` derivado de `configuracoes('shortlink.base')`
 *    com o MESMO montador do pipeline de arte (`montarUtmArte` →
 *    `{base}/p/{pecaId}?utm_source=&utm_campaign=&utm_content=`);
 *  - reagendar só aceita publicação `agendada` (a peça permanece
 *    `agendada` — nenhuma escrita em `pecas`);
 *  - vínculo peça→canal (Contas e canais, st4): peça com `canalId` definido
 *    só agenda NO SEU canal — `/agendar` em outro canal é recusado
 *    (`canal_diferente_da_peca`, ANTES de abrir transação); no lote
 *    (`proxima-janela`) peça de outro canal vinculado é IGNORADA do lote com
 *    registro no resultado (`falhas`). Peça sem vínculo (`canalId` null)
 *    agenda em qualquer canal — o vínculo é opcional até a peça ser
 *    direcionada;
 *  - lote (`proxima-janela`) agenda todas as peças `aprovadas` do canal na
 *    próxima janela, idempotente por peça: peça com publicação ativa do
 *    mesmo canal é ignorada (não duplica); peça de OUTRO canal vinculado é
 *    ignorada com registro em `falhas` (`canal_diferente_da_peca`).
 *
 * Fora daqui (deliberadamente): ZIP/ManualPack, notificação in-app, worker
 * de publicação e OAuth YouTube (t13), métricas/cliques (t9).
 */
import { Inject, Injectable } from "@nestjs/common"

import { montarUtmArte } from "../orquestrador/pipelines/arte"
import { MaquinaFluxoService } from "../fluxo/maquina-fluxo.service"
import { ErroTransicaoRecusada, FluxoService } from "../fluxo/fluxo.service"
import {
  AGENDA_REPOSITORIO_RESOLVEDOR,
  STATUS_PUBLICACAO_MARCAVEL,
  type CanalAgenda,
  type PecaAgenda,
  type RepositorioAgenda,
  type ResolvedorDeRepositorioAgenda,
} from "./agenda.repositorio"
import { parseJanela, proximaJanela } from "./janela"

// ============================================================================
// Erros de domínio (controller projeta em HTTP: 404 / 400 / 409)
// ============================================================================

/** Entidade inexistente no banco do projeto da sessão (inclui out-of-tenant). */
export class ErroAgendaNaoEncontrado extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ErroAgendaNaoEncontrado"
  }
}

/** Canal sem `janelaPadrao` utilizável e sem data explícita → 400. */
export class ErroAgendaSemJanela extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ErroAgendaSemJanela"
  }
}

export type CodigoRecusaAgenda =
  | "peca_nao_aprovada"
  | "data_passada"
  | "publicacao_nao_reagendavel"
  | "estado_concorrente"
  | "short_code_esgotado"
  // ManualPack (subtarefa 2):
  | "rev_diferente_aprovada"
  | "artefato_ausente"
  | "publicacao_nao_embalavel"
  | "manualpack_esgotado"
  // Marcar-publicado (subtarefa 4):
  | "publicacao_imutavel"
  | "publicacao_nao_publicavel"
  | "peca_nao_agendada"
  // Vínculo peça→canal (Contas e canais, st4):
  | "canal_diferente_da_peca"

/** Agendamento recusado antes/durante a escrita — sempre com motivo legível. */
export class ErroAgendaRecusada extends Error {
  constructor(
    readonly codigo: CodigoRecusaAgenda,
    readonly motivo: string,
    readonly detalhes: Record<string, unknown> = {},
  ) {
    super(motivo)
    this.name = "ErroAgendaRecusada"
  }
}

// ============================================================================
// Contratos de entrada/saída
// ============================================================================

export interface ArgsAgendar {
  projetoId: number
  pecaId: number
  canalId: number
  /** Ausente ⇒ próxima janela do canal; presente ⇒ já validado pelo controller. */
  agendadoPara?: Date | null
  ator: string | null
}

export interface ResultadoAgendar {
  publicacaoId: number | null
  pecaId: number
  canalId: number
  agendadoPara: string
  status: "agendada"
  shortCode: string
  shortlink: string | null
}

export interface ArgsReagendar {
  projetoId: number
  publicacaoId: number
  agendadoPara: Date
  ator: string | null
}

export interface ResultadoReagendar {
  publicacaoId: number
  pecaId: number
  canalId: number
  agendadoParaAnterior: string | null
  agendadoPara: string
  status: "agendada"
}

export interface ArgsMarcarPublicado {
  projetoId: number
  publicacaoId: number
  /** URL pública já validada pelo controller (http/https). */
  urlPublicada: string
  ator: string | null
}

export interface ResultadoMarcarPublicado {
  publicacaoId: number
  pecaId: number
  canalId: number
  rev: number
  statusPeca: "publicada"
  statusPublicacao: "publicada"
  /** Estado da publicação antes (agendada | manual_pendente | falha_publish). */
  statusAnterior: string
  urlPublicada: string
  /** Shortlink criado no agendamento (st1) — NÃO reescrito aqui. */
  shortlink: string | null
  shortCode: string | null
  custoAcumuladoCentavos: number
}

export interface ResultadoLoteJanela {
  canalId: number
  agendadoPara: string
  /** Peças agendadas nesta execução (transação própria por peça). */
  agendadas: ResultadoAgendar[]
  /** Aprovadas IGNORADAS por já terem publicação ativa no canal (idempotência). */
  ignoradas: number[]
  /**
   * Corrida de estado/colisão por peça (não desfaz as demais do lote) e
   * peças IGNORADAS do lote por vínculo (`canal_diferente_da_peca`, st4 —
   * registro de que a peça tem OUTRO canal e não foi agendada aqui).
   */
  falhas: Array<{ pecaId: number; codigo: string; motivo: string }>
}

/** Candidateia do `short_code`: `p{id}` → `p{id}-{canal}` → `p{id}-{canal}-{n}`. */
export function candidatosDeShortCode(pecaId: number, canalId: number): string[] {
  const lista = [`p${String(pecaId)}`, `p${String(pecaId)}-${String(canalId)}`]
  for (let n = 2; n <= 21; n++) lista.push(`p${String(pecaId)}-${String(canalId)}-${String(n)}`)
  return lista
}

// ============================================================================
// Serviço
// ============================================================================

@Injectable()
export class AgendaService {
  /** Relógio injetável para spec (produção: `new Date()`). */
  agora: () => Date = () => new Date()

  constructor(
    private readonly maquina: MaquinaFluxoService,
    private readonly fluxo: FluxoService,
    @Inject(AGENDA_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioAgenda,
  ) {}

  /** UC-04/FR-05.1: peça aprovada → publicação `agendada` (transação única). */
  async agendar(args: ArgsAgendar): Promise<ResultadoAgendar> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const peca = await repo.obterPeca(args.pecaId)
    if (!peca) {
      throw new ErroAgendaNaoEncontrado(
        `peça ${String(args.pecaId)} não existe no escopo deste projeto`,
      )
    }
    const canal = await repo.obterCanal(args.canalId)
    if (!canal) {
      throw new ErroAgendaNaoEncontrado(
        `canal ${String(args.canalId)} não existe no escopo deste projeto`,
      )
    }

    // Regra dura §10 via MÁQUINA (reaproveitada do módulo fluxo): só
    // `aprovada` agenda. Recusa não abre transação — zero escrita/auditoria.
    this.validarPecaAprovada(peca)

    // Vínculo peça→canal (Contas e canais, st4): peça direcionada a um canal
    // só agenda NELE. Recusa ANTES de abrir transação — zero escrita.
    if (peca.canalId !== null && peca.canalId !== args.canalId) {
      throw new ErroAgendaRecusada(
        "canal_diferente_da_peca",
        `a peça ${String(peca.id)} está vinculada ao canal ${String(peca.canalId)} — ` +
          `agendar no canal ${String(args.canalId)} violaria o vínculo peça→canal; ` +
          `agende no canal da peça ou vincule a peça antes`,
        {
          pecaId: peca.id,
          canalDaPeca: peca.canalId,
          canalSolicitado: args.canalId,
        },
      )
    }

    const agendadoPara = this.resolverData(args.agendadoPara, canal)

    const escrita = await this.agendarUma(repo, {
      peca,
      canal,
      agendadoPara,
      ator: args.ator,
    })
    return escrita
  }

  /** Reagendar: só publicação `agendada`; peça permanece `agendada`. */
  async reagendar(args: ArgsReagendar): Promise<ResultadoReagendar> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const publicacao = await repo.obterPublicacao(args.publicacaoId)
    if (!publicacao) {
      throw new ErroAgendaNaoEncontrado(
        `publicação ${String(args.publicacaoId)} não existe no escopo deste projeto`,
      )
    }
    if (publicacao.status !== "agendada") {
      throw new ErroAgendaRecusada(
        "publicacao_nao_reagendavel",
        `reagendar só aceita publicação "agendada" — a publicação ${String(
          publicacao.id,
        )} está em "${publicacao.status}" (publicando/publicada/cancelada não voltam por esta rota)`,
        { publicacaoId: publicacao.id, status: publicacao.status },
      )
    }
    if (args.agendadoPara.getTime() < this.agora().getTime()) {
      throw new ErroAgendaRecusada(
        "data_passada",
        `"agendadoPara" deve ser >= agora — recebida ${args.agendadoPara.toISOString()} (janela mínima: data/hora futura)`,
        { publicacaoId: publicacao.id },
      )
    }

    const escrita = await repo.aplicarReagendamento({
      publicacaoId: publicacao.id,
      pecaId: publicacao.pecaId,
      canalId: publicacao.canalId,
      agendadoParaNovo: args.agendadoPara,
      ator: args.ator,
    })
    if (!escrita.gravado) {
      throw new ErroAgendaRecusada(
        "estado_concorrente",
        `a publicação deixou de estar "agendada" entre a validação e a escrita — recarregue a agenda e tente novamente`,
        { publicacaoId: publicacao.id },
      )
    }
    return {
      publicacaoId: publicacao.id,
      pecaId: publicacao.pecaId,
      canalId: publicacao.canalId,
      agendadoParaAnterior: escrita.agendadoParaAnterior
        ? escrita.agendadoParaAnterior.toISOString()
        : null,
      agendadoPara: args.agendadoPara.toISOString(),
      status: "agendada",
    }
  }

  /**
   * UC-04/st4: marcar-publicado grava a URL e fecha a publicação.
   *
   * Validações server-side (todas ANTES de qualquer escrita):
   *  1. publicação existe no projeto (404) e está em estado marcável
   *     `agendada | manual_pendente | falha_publish` — `publicada` é
   *     IMUTÁVEL (409 `publicacao_imutavel`); `publicando`/`cancelada`
   *     recusam (409 `publicacao_nao_publicavel`);
   *  2. a peça da publicação está `agendada` — única origem do caminho do
   *     publicador nesta subtarefa (a legalidade da aresta é da máquina §10);
   *  3. FR-05.5: a peça é a REV CORRENTE da linhagem do brief (mesma regra
   *     do ManualPack — publicar rev ultrapassada é 409 `rev_diferente_aprovada`).
   *
   * Execução: `FluxoService.transicaoPublicador` (método interno — a barreira
   * v1 do kanban permanece intacta) grava `agendada → publicando → publicada`
   * com um audit por aresta numa transação; depois esta rota grava
   * `publicacoes.status='publicada'` + `url_publicada` + audit, em transação
   * própria, SEM tocar `shortlink`/`short_code` (nascem no agendamento).
   * Re-agendar/cancelar após publicação já são recusados pelos checks
   * existentes (`publicacao_nao_reagendavel` exige `agendada`). Nada reagenda
   * a linhagem automaticamente se ela receber rev+1 depois de publicada.
   */
  async marcarPublicado(args: ArgsMarcarPublicado): Promise<ResultadoMarcarPublicado> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const publicacao = await repo.obterPublicacaoPack(args.publicacaoId)
    if (!publicacao) {
      throw new ErroAgendaNaoEncontrado(
        `publicação ${String(args.publicacaoId)} não existe no escopo deste projeto`,
      )
    }
    if (publicacao.status === "publicada") {
      throw new ErroAgendaRecusada(
        "publicacao_imutavel",
        `publicação ${String(publicacao.id)} já está "publicada" — registro publicado é ` +
          `imutável (§10): url/status não mudam por esta rota; correção de conteúdo é ` +
          `sempre peça derivada com rev+1`,
        { publicacaoId: publicacao.id, urlPublicadaAtual: publicacao.urlPublicada ?? null },
      )
    }
    if (!(STATUS_PUBLICACAO_MARCAVEL as readonly string[]).includes(publicacao.status)) {
      throw new ErroAgendaRecusada(
        "publicacao_nao_publicavel",
        `marcar-publicado só aceita "agendada", "manual_pendente" ou "falha_publish" — ` +
          `a publicação ${String(publicacao.id)} está em "${publicacao.status}" ` +
          `("publicando" pertence ao worker de publicação automática; "cancelada" não publica)`,
        { publicacaoId: publicacao.id, status: publicacao.status },
      )
    }

    const peca = await repo.obterPeca(publicacao.pecaId)
    if (!peca) {
      throw new ErroAgendaNaoEncontrado(
        `peça ${String(publicacao.pecaId)} da publicação ${String(publicacao.id)} não existe`,
      )
    }
    // Peça precisa estar `agendada`; a legalidade da aresta →publicando é da
    // máquina (dona da matriz §10) — validação dupla de propósito: a rota
    // define QUAL origem é aceita, a máquina define QUAIS existem.
    const aresta = this.maquina.validarTransicaoPeca(peca.status, "publicando", {
      metadados: null,
      rev: peca.rev,
    })
    if (peca.status !== "agendada" || !aresta.ok) {
      throw new ErroAgendaRecusada(
        "peca_nao_agendada",
        aresta.motivo ??
          `só peça "agendada" pode ser marcada publicada — a peça ${String(peca.id)} ` +
            `está em "${peca.status}" (transição "${peca.status}" → "publicando" fora da matriz §10)`,
        { publicacaoId: publicacao.id, pecaId: peca.id, status: peca.status },
      )
    }

    // FR-05.5 (mesma barreira do ManualPack, st2): publicar rev diferente da
    // corrente da linhagem é bloqueado — rev ultrapassada nunca vira URL canônica.
    const revCorrente = await repo.revAprovadaCorrenteDaLinhagem(peca.briefId)
    if (revCorrente === null || revCorrente !== peca.rev) {
      throw new ErroAgendaRecusada(
        "rev_diferente_aprovada",
        `a publicação ${String(publicacao.id)} aponta a rev ${String(peca.rev)} da linhagem ` +
          `do brief ${String(peca.briefId)}, mas a rev corrente aprovada é ` +
          `${revCorrente === null ? "nenhuma" : String(revCorrente)} — publicar rev ` +
          `diferente da aprovada é bloqueado (FR-05.5); gere o pack da rev atual`,
        {
          publicacaoId: publicacao.id,
          pecaId: peca.id,
          rev: peca.rev,
          revAprovadaCorrente: revCorrente,
        },
      )
    }

    // Caminho do publicador (FluxoService interno): agendada → publicando →
    // publicada, MESMA transação, 2 auditorias. Recusa de concorrência aqui
    // não escreve nada (nem peça, nem publicação, nem audit).
    let custoAcumuladoCentavos: number
    try {
      const transicao = await this.fluxo.transicaoPublicador({
        projetoId: args.projetoId,
        pecaId: peca.id,
        ator: args.ator,
        motivo: `marcar-publicado (UC-04): ${args.urlPublicada}`,
      })
      custoAcumuladoCentavos = transicao.custoAcumuladoCentavos
    } catch (erro) {
      if (erro instanceof ErroTransicaoRecusada) {
        // Projeta a recusa do fluxo na linguagem da agenda (mesmo 409 envelope).
        throw new ErroAgendaRecusada(
          erro.codigo === "estado_concorrente" ? "estado_concorrente" : "peca_nao_agendada",
          erro.motivo,
          { publicacaoId: publicacao.id, pecaId: peca.id },
        )
      }
      throw erro
    }

    const escrita = await repo.aplicarMarcarPublicado({
      publicacaoId: publicacao.id,
      pecaId: peca.id,
      canalId: publicacao.canalId,
      urlPublicada: args.urlPublicada,
      ator: args.ator,
    })
    if (!escrita.gravado) {
      throw new ErroAgendaRecusada(
        "estado_concorrente",
        `a publicação deixou de estar em estado marcável entre a validação e a ` +
          `escrita — recarregue a agenda e tente novamente`,
        { publicacaoId: publicacao.id },
      )
    }

    return {
      publicacaoId: publicacao.id,
      pecaId: peca.id,
      canalId: publicacao.canalId,
      rev: peca.rev,
      statusPeca: "publicada",
      statusPublicacao: "publicada",
      statusAnterior: escrita.statusAnterior ?? publicacao.status,
      urlPublicada: args.urlPublicada,
      shortlink: publicacao.shortlink,
      shortCode: publicacao.shortCode,
      custoAcumuladoCentavos,
    }
  }

  /**
   * FR-05.2: "postar tudo que está aprovado na próxima janela" — agenda em
   * lote as peças `aprovadas` do canal na próxima janela, uma transação por
   * peça (tudo-ou-nada por peça; falha de concorrência em uma não desfaz as
   * demais). Idempotente: peça com publicação ATIVA do canal é ignorada.
   */
  /**
   * Peças `aprovadas` do canal na próxima janela. Vínculo peça→canal (st4):
   * a query já filtra por canal, mas a barreira é dupla — peça que chegar ao
   * lote com OUTRO canal vinculado é ignorada (não agendada no canal errado)
   * e registrada em `falhas` com `canal_diferente_da_peca`; peça sem vínculo
   * (`canalId` null) não é barrada por esta regra.
   */
  async agendarProximaJanela(args: {
    projetoId: number
    canalId: number
    ator: string | null
  }): Promise<ResultadoLoteJanela> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const canal = await repo.obterCanal(args.canalId)
    if (!canal) {
      throw new ErroAgendaNaoEncontrado(
        `canal ${String(args.canalId)} não existe no escopo deste projeto`,
      )
    }
    const parsed = parseJanela(canal.janelaPadrao)
    const alvo = parsed ? proximaJanela(parsed, this.agora()) : null
    if (!parsed || !alvo) {
      throw new ErroAgendaSemJanela(
        `canal ${String(canal.id)} não tem "janelaPadrao" configurada (formato HH:mm [+ dias]) — ` +
          "lote exige janela fixa; agende cada peça com data explícita por /api/agenda/agendar",
      )
    }

    const aprovadas = await repo.listarPecasAprovadasPorCanal(canal.id)
    const comAtiva = await repo.idsComPublicacaoAtiva(canal.id)

    const agendadas: ResultadoAgendar[] = []
    const ignoradas: number[] = []
    const falhas: ResultadoLoteJanela["falhas"] = []
    for (const peca of aprovadas) {
      if (peca.canalId !== null && peca.canalId !== canal.id) {
        // Defensivo do vínculo (st4): o lote é DO canal; peça de outro canal
        // jamais é agendada aqui — fica ignorada do lote com registro no
        // resultado (a query já filtra, a barreira não depende só do SQL).
        falhas.push({
          pecaId: peca.id,
          codigo: "canal_diferente_da_peca",
          motivo:
            `a peça ${String(peca.id)} está vinculada ao canal ${String(peca.canalId)} — ` +
            `ignorada do lote do canal ${String(canal.id)} (vínculo peça→canal; agende no canal da peça)`,
        })
        continue
      }
      if (comAtiva.has(peca.id)) {
        ignoradas.push(peca.id)
        continue
      }
      try {
        agendadas.push(
          await this.agendarUma(repo, {
            peca,
            canal,
            agendadoPara: alvo,
            ator: args.ator,
          }),
        )
      } catch (erro) {
        // Corrida de estado/colisão por peça NÃO derruba o lote: fica
        // registrada e o restante segue. Erro de infra propaga (500 honesto).
        if (
          erro instanceof ErroAgendaRecusada &&
          (erro.codigo === "estado_concorrente" || erro.codigo === "short_code_esgotado")
        ) {
          falhas.push({ pecaId: peca.id, codigo: erro.codigo, motivo: erro.motivo })
          continue
        }
        throw erro
      }
    }
    return {
      canalId: canal.id,
      agendadoPara: alvo.toISOString(),
      agendadas,
      ignoradas,
      falhas,
    }
  }

  // ----------------------------------------------------------------------------

  /** Aresta §10 `→ agendada` pela máquina canônica do módulo fluxo. */
  private validarPecaAprovada(peca: PecaAgenda): void {
    const validacao = this.maquina.validarTransicaoPeca(peca.status, "agendada")
    if (!validacao.ok) {
      throw new ErroAgendaRecusada(
        "peca_nao_aprovada",
        validacao.motivo ??
          `só peça "aprovada" agenda — a peça ${String(peca.id)} está em "${peca.status}"`,
        { pecaId: peca.id, status: peca.status },
      )
    }
  }

  /** `agendadoPara` explícito (>= agora) ou próxima janela do canal. */
  private resolverData(explicita: Date | null | undefined, canal: CanalAgenda): Date {
    if (explicita instanceof Date && !Number.isNaN(explicita.getTime())) {
      if (explicita.getTime() < this.agora().getTime()) {
        throw new ErroAgendaRecusada(
          "data_passada",
          `"agendadoPara" deve ser >= agora — recebida ${explicita.toISOString()} (janela mínima: data/hora futura)`,
          { canalId: canal.id },
        )
      }
      return explicita
    }
    const parsed = parseJanela(canal.janelaPadrao)
    const alvo = parsed ? proximaJanela(parsed, this.agora()) : null
    if (!alvo) {
      throw new ErroAgendaSemJanela(
        canal.janelaPadrao
          ? `canal ${String(canal.id)} tem "janelaPadrao" ilegável ("${canal.janelaPadrao}") — ` +
            "use formato HH:mm com dias opcionais ou envie agendadoPara explícito"
          : `canal ${String(canal.id)} não tem "janelaPadrao" configurada — ` +
            "agendar sem data exige a janela do canal (FR-05.2); envie agendadoPara explícito",
      )
    }
    return alvo
  }

  /** `short_code` livre na candidateia `p{id}` → `p{id}-{canal}` → sufixo. */
  private async escolherShortCode(
    repo: RepositorioAgenda,
    pecaId: number,
    canalId: number,
  ): Promise<string> {
    for (const candidato of candidatosDeShortCode(pecaId, canalId)) {
      if (!(await repo.shortCodeEmUso(candidato))) return candidato
    }
    throw new ErroAgendaRecusada(
      "short_code_esgotado",
      `não há short_code livre para a peça ${String(pecaId)} no canal ${String(canalId)} — ` +
        "colisões esgotaram a candidateia p{pecaId}/p{pecaId}-{canalId}",
      { pecaId, canalId },
    )
  }

  /** Agendamento de UMA peça (transação única: peça + auditoria + publicação). */
  private async agendarUma(
    repo: RepositorioAgenda,
    args: { peca: PecaAgenda; canal: CanalAgenda; agendadoPara: Date; ator: string | null },
  ): Promise<ResultadoAgendar> {
    const { peca, canal, agendadoPara, ator } = args
    const base = await repo.obterBaseShortlink()
    const campanha = await repo.obterCampanhaDoBrief(peca.briefId)
    const shortCode = await this.escolherShortCode(repo, peca.id, canal.id)
    // Shortlink com as 3 UTMs, MESMO montador do pipeline de arte (REQ-F-025):
    // `{base}/p/{pecaId}?utm_source=<canal>&utm_campaign=<campanha>&utm_content=<pecaId>`.
    const utm = montarUtmArte(
      { id: canal.id, tipo: canal.tipo, nome: canal.nome },
      campanha ? { id: campanha.id, nome: "", utmCampaign: campanha.utmCampaign } : null,
      peca.id,
      base,
    )

    const escrita = await repo.aplicarAgendamento({
      pecaId: peca.id,
      de: peca.status,
      briefId: peca.briefId,
      rev: peca.rev,
      canalId: canal.id,
      agendadoPara,
      shortCode,
      shortlink: utm.shortlink,
      ator,
      motivo: `agendada no canal ${String(canal.id)} para ${agendadoPara.toISOString()}`,
    })
    if (!escrita.gravado) {
      throw new ErroAgendaRecusada(
        "estado_concorrente",
        `estado da peça mudou entre a validação e a escrita — recarregue o ` +
          `kanban e tente novamente (tentou-se "${peca.status}" → "agendada")`,
        { pecaId: peca.id },
      )
    }
    return {
      publicacaoId: escrita.publicacaoId,
      pecaId: peca.id,
      canalId: canal.id,
      agendadoPara: agendadoPara.toISOString(),
      status: "agendada",
      shortCode,
      shortlink: utm.shortlink,
    }
  }
}
