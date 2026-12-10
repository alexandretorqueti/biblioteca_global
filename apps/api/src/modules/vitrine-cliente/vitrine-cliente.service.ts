/**
 * VitrineClienteService — resolução servidor-side do pedido/agente do
 * CLIENTE autenticado (tarefa "Ambiente Administrativo do Cliente" —
 * subtarefa 1, tela "Meus Dados").
 *
 * Regras (contrato da subtarefa):
 * - O banco físico do projeto vem SEMPRE do resolver canônico
 *   (`VitrinePublicaService.obterDbProjeto()` — slug fixo → CORE_DB →
 *   ProjectDbFactory), nunca do payload;
 * - O usuário é o `sub` do token (JwtAuthGuard) e o e-mail é o do core
 *   revalidado a cada request pelo `ProjectScopeGuard` (resolveScope
 *   sub → core.usuarios) — nenhum campo enviado pelo cliente participa;
 * - Matching: pedidos `status = entregue` com agente provisionado `ativo`
 *   cujo `pedidos.email` casa com o e-mail do usuário e que ainda NÃO têm
 *   vínculo; na primeira resolução bem-sucedida o vínculo é persistido
 *   lazy em `pedidos.usuario_id`;
 * - Precedência: pedidos já vinculados ao usuário (`usuario_id = sub`)
 *   são SEMPRE devolvidos, mesmo se o e-mail do usuário (ou do pedido)
 *   mudar depois — o vínculo persistido vence o matching.
 */
import { Injectable } from "@nestjs/common"
import { and, asc, eq, inArray, isNull } from "drizzle-orm"
import {
  agentesProvisionados,
  pedidos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"

/** Projeção única das duas consultas (pedido + agente, aliases planos). */
const SELECAO_ME = {
  pedidoId: pedidos.id,
  nomeNegocio: pedidos.nomeNegocio,
  linkAgente: pedidos.linkAgente,
  agenteRowId: agentesProvisionados.id,
  openclawAgenteId: agentesProvisionados.openclawAgenteId,
  nomeAgente: agentesProvisionados.nome,
  linkAcesso: agentesProvisionados.linkAcesso,
} as const

type LinhaMe = {
  pedidoId: number
  nomeNegocio: string
  linkAgente: string | null
  agenteRowId: number | null
  openclawAgenteId: string | null
  nomeAgente: string | null
  linkAcesso: string | null
}

export interface VitrineClienteAgenteInfo {
  openclawAgenteId: string | null
  nome: string | null
  /** Link do agente: `pedidos.link_agente` (fonte do provisionamento), fallback `link_acesso`. */
  linkAgente: string | null
}

export interface VitrineClienteMePedido {
  pedidoId: number
  nomeNegocio: string
  /** null quando o pedido vinculado não possui registro de agente (não deve ocorrer em `entregue`). */
  agente: VitrineClienteAgenteInfo | null
}

export interface VitrineClienteMeResposta {
  pedidos: VitrineClienteMePedido[]
}

function projetarMePedido(linha: LinhaMe): VitrineClienteMePedido {
  const agente: VitrineClienteAgenteInfo | null =
    linha.agenteRowId === null
      ? null
      : {
          openclawAgenteId: linha.openclawAgenteId,
          nome: linha.nomeAgente,
          linkAgente: linha.linkAgente ?? linha.linkAcesso,
        }
  return { pedidoId: Number(linha.pedidoId), nomeNegocio: linha.nomeNegocio, agente }
}

@Injectable()
export class VitrineClienteService {
  constructor(private readonly vitrinePublica: VitrinePublicaService) {}

  /**
   * Lista os pedidos/agente do usuário autenticado. Recebe APENAS dados
   * derivados do token (sub + e-mail resolvido no core via guard) — nenhum
   * parâmetro de requisição tem caminho até aqui.
   */
  async listarMeusPedidos(
    usuarioId: number,
    emailUsuario: string | null,
  ): Promise<VitrineClienteMeResposta> {
    const db = await this.vitrinePublica.obterDbProjeto()

    // 1) Vínculo persistido vence o matching (e-mail alterado não desemparelha).
    const vinculados = (await db
      .select(SELECAO_ME)
      .from(pedidos)
      .leftJoin(agentesProvisionados, eq(agentesProvisionados.pedidoId, pedidos.id))
      .where(eq(pedidos.usuarioId, usuarioId))
      .orderBy(asc(pedidos.id))) as LinhaMe[]

    // 2) Matching por e-mail: pedido entregue com agente ativo ainda sem vínculo.
    let combinados: LinhaMe[] = []
    if (emailUsuario) {
      combinados = (await db
        .select(SELECAO_ME)
        .from(pedidos)
        .innerJoin(
          agentesProvisionados,
          and(
            eq(agentesProvisionados.pedidoId, pedidos.id),
            eq(agentesProvisionados.status, "ativo"),
          ),
        )
        .where(
          and(
            eq(pedidos.email, emailUsuario),
            eq(pedidos.status, "entregue"),
            isNull(pedidos.usuarioId),
          ),
        )
        .orderBy(asc(pedidos.id))) as LinhaMe[]

      if (combinados.length > 0) {
        // Persistência lazy do vínculo — primeira resolução.
        await db
          .update(pedidos)
          .set({ usuarioId })
          .where(
            inArray(
              pedidos.id,
              combinados.map((linha) => Number(linha.pedidoId)),
            ),
          )
      }
    }

    // União ordenada e sem duplicatas (os conjuntos são disjuntos por
    // construção: `usuario_id = sub` vs `usuario_id IS NULL`).
    const vistos = new Set<number>()
    const lista: VitrineClienteMePedido[] = []
    for (const linha of [...vinculados, ...combinados]) {
      const pedidoId = Number(linha.pedidoId)
      if (vistos.has(pedidoId)) continue
      vistos.add(pedidoId)
      lista.push(projetarMePedido(linha))
    }
    lista.sort((a, b) => a.pedidoId - b.pedidoId)
    return { pedidos: lista }
  }
}
