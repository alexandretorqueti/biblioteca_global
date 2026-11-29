/**
 * LgpdPedidosRepository — LGPD do titular sobre `pedidos` do projeto
 * `vitrine-ia-loja-de-atendentes-virtuais` (macro #10, posição 10/11 —
 * subtarefa 1).
 *
 * Os dados vivem no database FÍSICO do projeto (`projeto_<id>`), não no
 * core. A resolução é 100% server-side via `LGPD_PEDIDOS_DB` (factory sobre
 * `VitrinePublicaService.obterDbProjeto()` — slug fixo, nunca payload), no
 * mesmo padrão do lazy-proxy `VITRINE_INGEST_DB`.
 *
 * O pedido é endereçado SEMPRE pelo token de acompanhamento (prova de posse
 * do titular — o id interno nunca atravessa a rota). Anonimização segue o
 * padrão `anonimizarDados` do lgpd.repository: a LINHA é mantida (integridade
 * referencial de documentos/agentes e histórico de status), apenas os dados
 * pessoais são zerados/substituídos por marcador determinístico.
 */
import { Inject, Injectable } from "@nestjs/common"
import { asc, eq } from "drizzle-orm"
import { createHash } from "node:crypto"
import type {
  PedidoDadosExport,
  PedidoRetificacaoRequest,
} from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  documentos,
  pedidos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../crud/project-db.factory"

/** Fonte do database físico do projeto da vitrine (injetável p/ testes). */
export interface LgpdPedidosDb {
  obter(): Promise<ProjetoDb>
}

export const LGPD_PEDIDOS_DB = Symbol("LGPD_PEDIDOS_DB")

export const LGPD_PEDIDOS_REPOSITORY = Symbol("LGPD_PEDIDOS_REPOSITORY")

export interface LgpdPedidosRepository {
  /** Pacote completo do titular (pedido + documentos + agente) por token. */
  exportarDados(token: string): Promise<PedidoDadosExport | undefined>
  /** UPDATE restrito à allow-list do contrato; `false` se o token não casa. */
  retificarDados(token: string, dados: PedidoRetificacaoRequest): Promise<boolean>
  /** Anonimização em cascata (pedido → documentos → agente); idempotente. */
  anonimizarDados(token: string): Promise<{ pedidoId: number } | undefined>
}

function affectedRows(resultado: unknown): number {
  const bruto = resultado as
    | [{ affectedRows?: number }]
    | { affectedRows?: number }
    | undefined
  const linha = Array.isArray(bruto) ? bruto[0] : bruto
  return Number(linha?.affectedRows ?? 0)
}

@Injectable()
export class DrizzleLgpdPedidosRepository implements LgpdPedidosRepository {
  constructor(@Inject(LGPD_PEDIDOS_DB) private readonly dbFonte: LgpdPedidosDb) {}

  async exportarDados(token: string): Promise<PedidoDadosExport | undefined> {
    const db = await this.dbFonte.obter()
    const linha = (
      await db
        .select({
          id: pedidos.id,
          nomeNegocio: pedidos.nomeNegocio,
          nomeContato: pedidos.nomeContato,
          email: pedidos.email,
          telefone: pedidos.telefone,
          informacoesNegocio: pedidos.informacoesNegocio,
          status: pedidos.status,
          consentimentoLgpd: pedidos.consentimentoLgpd,
          criadoEm: pedidos.criadoEm,
          emAtualizacao: pedidos.emAtualizacao,
        })
        .from(pedidos)
        .where(eq(pedidos.tokenAcompanhamento, token))
        .limit(1)
    ).at(0)
    if (!linha) return undefined
    const pedidoId = Number(linha.id)

    const docs = await db
      .select({
        nomeOriginal: documentos.nomeOriginal,
        mimeType: documentos.mimeType,
        tipoConteudo: documentos.tipoConteudo,
        tamanhoBytes: documentos.tamanhoBytes,
        textoExtraido: documentos.textoExtraido,
      })
      .from(documentos)
      .where(eq(documentos.pedidoId, pedidoId))
      .orderBy(asc(documentos.id))

    const agente = (
      await db
        .select({
          nome: agentesProvisionados.nome,
          status: agentesProvisionados.status,
          personalidade: agentesProvisionados.personalidade,
          linkAcesso: agentesProvisionados.linkAcesso,
          scriptEmbed: agentesProvisionados.scriptEmbed,
        })
        .from(agentesProvisionados)
        .where(eq(agentesProvisionados.pedidoId, pedidoId))
        .limit(1)
    ).at(0)

    return {
      nomeNegocio: linha.nomeNegocio,
      nomeContato: linha.nomeContato,
      email: linha.email,
      telefone: linha.telefone,
      informacoesNegocio: linha.informacoesNegocio ?? null,
      status: linha.status,
      consentimentoLgpd: linha.consentimentoLgpd,
      criadoEm: (linha.criadoEm as Date).toISOString(),
      emAtualizacao: (linha.emAtualizacao as Date).toISOString(),
      documentos: docs.map((doc) => ({
        nomeOriginal: doc.nomeOriginal ?? null,
        mimeType: doc.mimeType ?? null,
        tipoConteudo: doc.tipoConteudo,
        tamanhoBytes: doc.tamanhoBytes == null ? null : Number(doc.tamanhoBytes),
        textoExtraido: doc.textoExtraido ?? null,
      })),
      agente: agente
        ? {
            nome: agente.nome ?? null,
            status: agente.status,
            personalidade: agente.personalidade ?? null,
            linkAcesso: agente.linkAcesso ?? null,
            scriptEmbed: agente.scriptEmbed ?? null,
          }
        : null,
    }
  }

  async retificarDados(
    token: string,
    dados: PedidoRetificacaoRequest,
  ): Promise<boolean> {
    const db = await this.dbFonte.obter()
    // allow-list estrutural: o objeto vem do contrato .strict() do service —
    // chaves de fluxo são fisicamente impossíveis aqui.
    const resultado = await db
      .update(pedidos)
      .set({ ...dados })
      .where(eq(pedidos.tokenAcompanhamento, token))
    return affectedRows(resultado) > 0
  }

  async anonimizarDados(
    token: string,
  ): Promise<{ pedidoId: number } | undefined> {
    const db = await this.dbFonte.obter()
    const pedidoId = await this.resolverPedidoId(db, token)
    if (pedidoId === undefined) return undefined
    const marcador = createHash("sha256")
      .update(`lgpd-pedido:${pedidoId}`)
      .digest("hex")

    // Pedido: linha mantida; apenas dados pessoais substituídos.
    // status/pagamentoId/token/timestamps preservam o fluxo e a
    // repetibilidade (operação repetida continua um no-op idempotente).
    await db
      .update(pedidos)
      .set({
        nomeNegocio: "Negócio Removido",
        nomeContato: "Titular Removido",
        email: `${marcador.slice(0, 40)}@anon.invalid`,
        telefone: marcador.slice(0, 20),
        informacoesNegocio: null,
        linkAgente: null,
        scriptEmbed: null,
      })
      .where(eq(pedidos.id, pedidoId))

    // Documentos: conteúdo e localização física zerados (linhas e FK intactas).
    await db
      .update(documentos)
      .set({ nomeOriginal: null, textoExtraido: null, caminhoArmazenamento: null })
      .where(eq(documentos.pedidoId, pedidoId))

    // Agente vinculado: identidade e entregas do cliente zeradas; status e
    // contadores de fluxo mantidos (integridade referencial + rastreabilidade).
    await db
      .update(agentesProvisionados)
      .set({ nome: null, personalidade: null, linkAcesso: null, scriptEmbed: null })
      .where(eq(agentesProvisionados.pedidoId, pedidoId))

    return { pedidoId }
  }

  private async resolverPedidoId(
    db: ProjetoDb,
    token: string,
  ): Promise<number | undefined> {
    const linha = (
      await db
        .select({ id: pedidos.id })
        .from(pedidos)
        .where(eq(pedidos.tokenAcompanhamento, token))
        .limit(1)
    ).at(0)
    return linha ? Number(linha.id) : undefined
  }
}
