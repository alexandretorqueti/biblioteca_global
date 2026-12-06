/**
 * ProjetoFixoService — resolução do projeto PINADO da API de agentes
 * (macro #11, posição 12/14, subtarefa 2).
 *
 * A facade de agente só existe para o `marketingglobal`: o id do projeto é
 * resolvido SEMPRE server-side (tabela `projetos` do banco CORE, leitura por
 * slug), nunca de header/body/token. É a materialização do "principal virtual
 * papel produtor passa pelo ProjectScopeGuard fixando projeto marketingglobal":
 * a chave de API não escolhe projeto — o projeto é uma constante do binding.
 *
 * O valor retorna `null` quando o projeto não existe ou está inativo — o
 * consumidor decide o HTTP (os guards devolvem 403: sem projeto ativo não há
 * escopo possível, mesmo com key válida).
 */
import { Inject, Injectable } from "@nestjs/common"

import { CORE_DB } from "../../database/database.module"
import { executorDoDb } from "../cofre/cofre-repositorio"

/** Slug canônico do projeto dono da API de agentes (binding permanente). */
export const SLUG_PROJETO_AGENTE = "marketingglobal"

export interface ProjetoFixo {
  id: number
  nome: string
  slug: string
}

const SQL_PROJETO_POR_SLUG = `SELECT id, nome, slug
  FROM projetos
 WHERE slug = ? AND ativo = TRUE
 LIMIT 1`

@Injectable()
export class ProjetoFixoService {
  constructor(@Inject(CORE_DB) private readonly coreDb: unknown) {}

  /**
   * Lida a cada request (sem cache): é exatamente a revalidação por requisição
   * que o ProjectScopeGuard faz com o pivot — desativar o projeto no core
   * derruba a API de agentes imediatamente.
   */
  async resolver(): Promise<ProjetoFixo | null> {
    const executor = executorDoDb(this.coreDb)
    const [linhas] = await executor.execute(SQL_PROJETO_POR_SLUG, [SLUG_PROJETO_AGENTE])
    const bruto = (linhas as Record<string, unknown>[])[0]
    if (!bruto) return null
    const id = Number(bruto.id)
    if (!Number.isSafeInteger(id) || id < 1) return null
    const nome = typeof bruto.nome === "string" ? bruto.nome : SLUG_PROJETO_AGENTE
    return { id, nome, slug: SLUG_PROJETO_AGENTE }
  }
}
