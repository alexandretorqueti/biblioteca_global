/**
 * Gate humano de aprovação (macro #11, subtarefa 6 — UC-03; REQ-F-016 a
 * REQ-F-019, REQ-NF-002/006).
 *
 * - `aprovarLote`: UM clique para N peças. Pré-valida o lote inteiro ANTES de
 *   qualquer escrita (all-or-nothing: peça inválida ⇒ nada aplicado, a
 *   resposta lista as inválidas com o estado real). Transição por UPDATE
 *   único condicional + 1 INSERT em `audit_log` POR peça (ator, ação
 *   `peca_aprovada`, entidade `pecas`, payload com rev/custo).
 * - `recusar`: comentário obrigatório (validado antes de qualquer efeito);
 *   grava `comentarios_peca`, cria peça DERIVADA rev+1
 *   (`pecaOrigemId`→original, cópia de briefId/formato/canalId/metadados,
 *   status `fila`, `auto_publish_allowed=false`), marca a original
 *   `cancelado` (rev anterior nunca sobrescrita — artefatos intactos) e
 *   enfileira job de regeneração via `EnfileiradorService.enfileirarJob`
 *   com o texto da recusa injetado como instrução de correção no input do
 *   pipeline (chave canônica peca+rev preservada: `rev` na linha do job —
 *   mesma chave de idempotência de custo da fila — e `pecaId` na entrada).
 * - `alterarAutoPublish`: dupla confirmação é papel da UI + RolesGuard
 *   (admin-only no controller, REQ-F-019); aqui vale a regra de que a
 *   flag nasce false em toda peça nova e cada alteração deixa linha em
 *   `audit_log`.
 *
 * Agendamento/publicação/ManualPack: FORA deste escopo (tarefas 7/13).
 */
import { Inject, Injectable } from "@nestjs/common"

import { EnfileiradorService } from "../orquestrador/enfileirador.service"
import {
  ACAO_AUTO_PUBLISH_ALTERADO,
  ACAO_PECA_APROVADA,
  ACAO_PECA_RECUSADA,
  APROVACAO_RESOLVEDOR,
  ENTIDADE_PECAS,
  ESTADOS_GATE,
  type EstadoGate,
  type LinhaPecaAprovacao,
  type ResolvedorDeAprovacao,
} from "./aprovacao.repositorio"

// ── erros de negócio (o controller traduz para HTTP) ────────────────────────

/** Lote com peça inexistente/fora do gate → 409, nada foi aplicado. */
export class ErroLoteInvalido extends Error {
  constructor(
    readonly invalidas: Array<{ id: number; status: string }>,
  ) {
    super(
      `lote recusado na pré-validação: ${invalidas
        .map((i) => `peça ${String(i.id)} (${i.status})`)
        .join(", ")}`,
    )
    this.name = "ErroLoteInvalido"
  }
}

/** Peça única em estado que o gate não aceita → 409. */
export class ErroEstadoIncompativel extends Error {
  constructor(readonly pecaId: number, readonly status: string) {
    super(
      `peça ${String(pecaId)} está em "${status}"; gate aceita apenas ${ESTADOS_GATE.join("|")}`,
    )
    this.name = "ErroEstadoIncompativel"
  }
}

export class ErroPecaNaoEncontrada extends Error {
  constructor(readonly pecaId: number) {
    super(`peça ${String(pecaId)} não existe`)
    this.name = "ErroPecaNaoEncontrada"
  }
}

/** Recusa sem comentário (ausente/vazio/só-espaços) → 400, sem efeito. */
export class ErroComentarioObrigatorio extends Error {
  constructor() {
    super("comentario da recusa é obrigatório (texto não vazio)")
    this.name = "ErroComentarioObrigatorio"
  }
}

// ── tipos de resultado ──────────────────────────────────────────────────────

export interface ResultadoAprovacao {
  aprovadas: number
  pecaIds: number[]
}

export interface ResultadoRecusa {
  pecaOriginalId: number
  pecaDerivadaId: number
  revAnterior: number
  novaRev: number
  jobId: number | null
}

export interface ResultadoAutoPublish {
  pecaId: number
  autoPublishAllowed: boolean
}

/**
 * Primeiro job da cadeia por formato (espelha o enfileiramento original —
 * arte/carrossel começam em `imagem`, vídeo em `roteiro`). O worker decide o
 * pipeline pela linha; a entrada carrega a instrução de correção.
 */
export const TIPO_JOB_REGENERACAO: Record<string, string> = {
  arte: "imagem",
  carrossel: "imagem",
  video_30s: "roteiro",
  video_60s: "roteiro",
  short: "roteiro",
}

/** Custo registrado da peça (metadados.custo do pipeline) — opcional. */
function custoDaPeca(peca: LinhaPecaAprovacao): Record<string, unknown> | undefined {
  const custo = peca.metadados?.custo
  return custo && typeof custo === "object" && !Array.isArray(custo)
    ? (custo as Record<string, unknown>)
    : undefined
}

/** Prompt-base da peça (metadados.prompt gravado pelo pipeline de arte). */
function promptBaseDaPeca(peca: LinhaPecaAprovacao): string {
  const p = peca.metadados?.prompt
  return typeof p === "string" && p.trim() ? p.trim() : ""
}

@Injectable()
export class AprovacaoService {
  constructor(
    @Inject(APROVACAO_RESOLVEDOR) private readonly repositorio: ResolvedorDeAprovacao,
    private readonly enfileirador: EnfileiradorService,
  ) {}

  // ── (a) aprovação unitária ou em lote — UC-03 ────────────────────────────

  async aprovarLote(args: {
    projetoId: number
    pecaIds: number[]
    ator: string
  }): Promise<ResultadoAprovacao> {
    const ids = [...new Set(args.pecaIds)]
    if (ids.length === 0) {
      throw new ErroLoteInvalido([])
    }
    const repo = await this.repositorio.paraProjeto(args.projetoId)

    // Pré-validação total: qualquer peça inexistente ou fora do gate derruba
    // o lote inteiro ANTES da primeira escrita (all-or-nothing).
    const encontradas = await repo.listarPecas(ids)
    const porId = new Map(encontradas.map((p) => [p.id, p]))
    const invalidas: Array<{ id: number; status: string }> = []
    for (const id of ids) {
      const p = porId.get(id)
      if (!p) invalidas.push({ id, status: "inexistente" })
      else if (!ESTADOS_GATE.includes(p.status as EstadoGate)) {
        invalidas.push({ id, status: p.status })
      }
    }
    if (invalidas.length > 0) throw new ErroLoteInvalido(invalidas)

    // Transição única condicional + N auditorias (1 log por peça aprovada).
    const transicionadas = await repo.aprovarLote(ids)
    if (transicionadas !== ids.length) {
      // Corrida entre pré-validação e UPDATE: nada foi auditado ainda; o
      // operador repete o clique com o kanban atualizado.
      throw new ErroLoteInvalido(
        ids.map((id) => ({ id, status: "estado-mudou" })),
      )
    }
    for (const id of ids) {
      const peca = porId.get(id)!
      await repo.registrarAudit({
        ator: args.ator,
        acao: ACAO_PECA_APROVADA,
        entidade: ENTIDADE_PECAS,
        entidadeId: id,
        payload: {
          rev: peca.rev,
          formato: peca.formato,
          custo: custoDaPeca(peca) ?? null,
        },
      })
    }
    return { aprovadas: ids.length, pecaIds: ids }
  }

  // ── (b) recusa com comentário → rev+1 instruída ─────────────────────────

  async recusar(args: {
    projetoId: number
    pecaId: number
    comentario: string
    ator: string
  }): Promise<ResultadoRecusa> {
    // Defesa em profundidade: o controller já validou; vazio nunca chega aqui.
    const comentario = args.comentario?.trim()
    if (!comentario) throw new ErroComentarioObrigatorio()

    const repo = await this.repositorio.paraProjeto(args.projetoId)
    const original = await repo.obterPeca(args.pecaId)
    if (!original) throw new ErroPecaNaoEncontrada(args.pecaId)
    if (!ESTADOS_GATE.includes(original.status as EstadoGate)) {
      throw new ErroEstadoIncompativel(original.id, original.status)
    }

    const novaRev = original.rev + 1
    const em = new Date().toISOString()

    // 1) comentário do revisor (autor/texto/timestamp — criado_em do schema).
    await repo.inserirComentario({ pecaId: original.id, autor: args.ator, texto: comentario })

    // 2) peça DERIVADA rev+1: cópia de briefId/formato/canalId/metadados +
    //    a correção registrada (critério: "rev_2 contém o feedback");
    //    auto_publish_allowed nasce false (nunca herda liberação).
    const metadadosDerivada: Record<string, unknown> = {
      ...(original.metadados ?? {}),
      correcao: {
        origem: "recusa_aprovacao",
        pecaOrigemId: original.id,
        revAnterior: original.rev,
        autor: args.ator,
        comentario,
        em,
      },
    }
    const pecaDerivadaId = await repo.criarPecaDerivada({
      briefId: original.briefId,
      rev: novaRev,
      formato: original.formato,
      canalId: original.canalId,
      metadados: metadadosDerivada,
      pecaOrigemId: original.id,
    })

    // 3) original sai do gate como `cancelado` (rev anterior preservada —
    //    nenhum artefato sobrescrito; coluna de status é o único write).
    const cancelada = await repo.marcarCancelada(original.id)
    if (!cancelada) {
      // Corrida: estado mudou após a pré-validação. A derivada recém-criada
      // nunca será executada (a original continua dona do estado) →
      // falho explícito e o operador repete a ação.
      await repo.marcarFalhoDerivada(pecaDerivadaId, "corrida de estado na recusa")
      const reassim = await repo.obterPeca(original.id)
      throw new ErroEstadoIncompativel(original.id, reassim?.status ?? "desconhecido")
    }

    // 4) job de regeneração: feedback injetado como instrução de correção
    //    no input do pipeline; chave canônica peca+rev preservada (`rev` na
    //    linha do job → mesma chave de idempotência de custo da fila;
    //    `pecaId` da derivada na entrada).
    let jobId: number | null = null
    try {
      const promptOriginal = promptBaseDaPeca(original)
      const instrucao = `Correção solicitada na recusa (rev ${original.rev}): ${comentario}`
      const prompt = promptOriginal ? `${promptOriginal}\n\n${instrucao}` : instrucao
      const provedor = original.metadados?.provedor as
        | { id?: number; modelo?: string }
        | undefined
      const providerId =
        typeof provedor?.id === "number"
          ? String(provedor.id)
          : typeof original.metadados?.provedorId === "number"
            ? String(original.metadados.provedorId)
            : null
      const modelo =
        typeof original.metadados?.modelo === "string"
          ? original.metadados.modelo
          : typeof provedor?.modelo === "string"
            ? provedor.modelo
            : null

      const enfileirado = await this.enfileirador.enfileirarJob(args.projetoId, {
        tipo: TIPO_JOB_REGENERACAO[original.formato] ?? "imagem",
        briefId: original.briefId,
        provider: providerId,
        modelo,
        prompt,
        rev: novaRev,
        entrada: {
          prompt,
          pecaId: pecaDerivadaId,
          rev: novaRev,
          briefId: original.briefId,
          formato: original.formato,
          correcao: {
            origem: "recusa_aprovacao",
            pecaOrigemId: original.id,
            revAnterior: original.rev,
            autor: args.ator,
            comentario,
            em,
          },
        } as unknown as Parameters<EnfileiradorService["enfileirarJob"]>[1]["entrada"],
      })
      jobId = enfileirado.job.id
    } catch (erro) {
      // Sem job a peça derivada não tem o que gerar: falho explícito e o
      // erro sobe (a recusa não foi concluída — sem auditoria de recusa).
      const motivo = erro instanceof Error ? erro.message : String(erro)
      await repo.marcarFalhoDerivada(pecaDerivadaId, `regeneração: ${motivo}`)
      throw erro
    }

    // 5) auditoria da recusa (append-only, 1 linha por evento).
    await repo.registrarAudit({
      ator: args.ator,
      acao: ACAO_PECA_RECUSADA,
      entidade: ENTIDADE_PECAS,
      entidadeId: original.id,
      payload: {
        rev: original.rev,
        pecaDerivadaId,
        novaRev,
        custo: custoDaPeca(original) ?? null,
      },
    })

    return {
      pecaOriginalId: original.id,
      pecaDerivadaId,
      revAnterior: original.rev,
      novaRev,
      jobId,
    }
  }

  // ── (c) alternância de auto_publish_allowed (admin) ─────────────────────

  async alterarAutoPublish(args: {
    projetoId: number
    pecaId: number
    ativo: boolean
    ator: string
  }): Promise<ResultadoAutoPublish> {
    const repo = await this.repositorio.paraProjeto(args.projetoId)
    const peca = await repo.obterPeca(args.pecaId)
    if (!peca) throw new ErroPecaNaoEncontrada(args.pecaId)

    await repo.definirAutoPublish(peca.id, args.ativo)
    await repo.registrarAudit({
      ator: args.ator,
      acao: ACAO_AUTO_PUBLISH_ALTERADO,
      entidade: ENTIDADE_PECAS,
      entidadeId: peca.id,
      payload: {
        autoPublishAllowed: args.ativo,
        rev: peca.rev,
        anterior: peca.autoPublishAllowed,
      },
    })
    return { pecaId: peca.id, autoPublishAllowed: args.ativo }
  }
}
