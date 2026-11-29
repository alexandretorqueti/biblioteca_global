/**
 * VitrineAlertasService — listagem dos alertas de falha persistidos para a
 * Global (macro #10, posição 10/11 — subtarefa 2; REQ-NF-002/REQ-NF-003).
 *
 * Somente leitura: as linhas são escritas pelos fluxos do backend
 * (`VitrineProvisionamentoWorker.finalizarFalha` grava ANTES da notificação
 * efêmera). O banco do projeto vem do proxy lazy `PROVISIONAMENTO_DB`
 * (resolução canônica via `VitrinePublicaService.obterDbProjeto()` — o
 * database nunca vem do payload; direção do grafo preservada).
 *
 * LGPD: o payload exposto espelha a tabela operacional — sem dados pessoais
 * do titular; o vínculo é feito pelos ids (`pedidoId`/`agenteId`) e a
 * `mensagem` é o resumo de erro já truncado pelo emissor.
 */
import { Inject, Injectable } from "@nestjs/common"
import { desc, eq } from "drizzle-orm"
import { alertasFalhas } from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import type { ProjetoDb } from "../crud/project-db.factory"
import { PROVISIONAMENTO_DB, type ProvisionamentoDb } from "./provisionamento.worker"

export type AlertasOrigem = "provisionamento" | "pagamento" | "integracao"
export type AlertasClasse = "transitoria" | "permanente"

export interface AlertaFalhaItem {
  id: number
  pedidoId: number | null
  agenteId: number | null
  origem: AlertasOrigem
  classe: AlertasClasse
  mensagem: string
  resolvido: boolean
  criadoEm: Date
}

export interface AlertasFiltro {
  /** undefined = todos; true/false = filtro por status de resolução. */
  resolvido?: boolean
  limite: number
}

export const ALERTAS_LIMITE_PADRAO = 50
export const ALERTAS_LIMITE_MAXIMO = 200

@Injectable()
export class VitrineAlertasService {
  constructor(@Inject(PROVISIONAMENTO_DB) private readonly resolutorDb: ProvisionamentoDb) {}

  /**
   * Lista alertas do projeto da vitrine, mais recentes primeiro
   * (`criado_em DESC, id DESC` — desempate determinístico no mesmo segundo).
   */
  async listar(filtro: AlertasFiltro): Promise<{ itens: AlertaFalhaItem[] }> {
    const db = await this.resolutorDb.obterDbProjeto()
    const linhas = await this.consultar(
      db,
      filtro.resolvido,
      Math.min(filtro.limite, ALERTAS_LIMITE_MAXIMO),
    )
    return {
      itens: linhas.map((linha) => ({
        id: Number(linha.id),
        pedidoId: linha.pedidoId === null ? null : Number(linha.pedidoId),
        agenteId: linha.agenteId === null ? null : Number(linha.agenteId),
        origem: linha.origem,
        classe: linha.classe,
        mensagem: linha.mensagem,
        resolvido: Boolean(linha.resolvido),
        criadoEm: linha.criadoEm,
      })),
    }
  }

  /** Query isolada para facilitar teste do shape/where/ordem sobre `ProjetoDb`. */
  private consultar(
    db: ProjetoDb,
    resolvido: boolean | undefined,
    limite: number,
  ): Promise<AlertaFalhaItem[]> {
    return db
      .select({
        id: alertasFalhas.id,
        pedidoId: alertasFalhas.pedidoId,
        agenteId: alertasFalhas.agenteId,
        origem: alertasFalhas.origem,
        classe: alertasFalhas.classe,
        mensagem: alertasFalhas.mensagem,
        resolvido: alertasFalhas.resolvido,
        criadoEm: alertasFalhas.criadoEm,
      })
      .from(alertasFalhas)
      .where(resolvido === undefined ? undefined : eq(alertasFalhas.resolvido, resolvido))
      .orderBy(desc(alertasFalhas.criadoEm), desc(alertasFalhas.id))
      .limit(limite) as Promise<AlertaFalhaItem[]>
  }
}
