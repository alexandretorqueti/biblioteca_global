/**
 * Resolvedor do catálogo `termos_bloqueados` do projeto (macro #11,
 * guard-rails, subtarefa 1 — REQ-F-038: editar termos em /config vale sem
 * deploy).
 *
 * Fonte de verdade: tabela `configuracoes` do banco do projeto
 * (`ProjectDbFactory`, slug `marketingglobal`), registro
 * `chave = 'termos_bloqueados'`, `valor` json = array de strings.
 *
 * Invariante: NÃO há cache em módulo — cada validação lê o registro no
 * momento da checagem. Trocar o valor em /config entre duas validações
 * altera o resultado da segunda.
 *
 * Sem Nest controller nesta subtarefa: só funções puras + resolvedor com
 * injeção de conexão para testes (mesmo padrão de `cofre-repositorio` e
 * `pipelines/arte.repositorio`).
 */
import { eq } from "drizzle-orm"
import { executorDoDb, type ExecutorSql } from "../cofre/cofre-repositorio"
import type { ProjectDbFactory } from "../crud/project-db.factory"
import type { CoreDb } from "../../database/database.module"
import { projetos } from "../../../../../database/schema"
import { validarFaceless } from "./faceless"
import {
  CHAVE_CONFIG_TERMOS_BLOQUEADOS,
  SLUG_PROJETO_GUARDRAILS,
  type LeitorTermosBloqueados,
  type ResultadoValidacaoFaceless,
  type ResolvedorTermosBloqueados,
} from "./tipos"

// ============================================================================
// Parsing puro do valor json (exportado para specs)
// ============================================================================

/**
 * `configuracoes.valor` → array de termos. mysql2 pode entregar o json já
 * parseado (objeto) ou como string; aceita os dois.
 *
 * @returns `string[]` quando o registro existe e é array (filtrando itens
 *          não-string/em branco — pode resultar em `[]`);
 *          `null` quando o valor está ausente ou não é array utilizável
 *          (registro inexistente, json inválido, objeto solto etc.) — nesse
 *          caso o validador aplica apenas o fallback documentado.
 */
export function extrairTermosBloqueados(valor: unknown): string[] | null {
  let bruto = valor
  if (typeof bruto === "string") {
    try {
      bruto = JSON.parse(bruto)
    } catch {
      return null
    }
  }
  if (!Array.isArray(bruto)) return null
  return bruto
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

// ============================================================================
// Leitor sobre o banco do projeto
// ============================================================================

/**
 * Lê `configuracoes.chave='termos_bloqueados'` via executor SQL do projeto.
 * Uma query por chamada — sem cache.
 */
export class LeitorTermosBloqueadosMySql implements LeitorTermosBloqueados {
  constructor(private readonly executor: ExecutorSql) {}

  async ler(): Promise<string[] | null> {
    const [linhas] = await this.executor.execute(
      `SELECT valor FROM configuracoes WHERE chave = ? LIMIT 1`,
      [CHAVE_CONFIG_TERMOS_BLOQUEADOS],
    )
    const linha = (linhas as { valor?: unknown }[])[0]
    if (!linha || linha.valor === undefined || linha.valor === null) {
      return null
    }
    return extrairTermosBloqueados(linha.valor)
  }
}

// ============================================================================
// Resolvedor (produção: factory + core; spec: conexões fake injetadas)
// ============================================================================

export interface DependenciasResolvedorTermos {
  /** Encaixa em `ProjectDbFactory` (structural). */
  factory: { obter(projeto: { id: number }): Promise<unknown> }
  /** Slug → id no core; `null` = projeto não provisionado. */
  obterProjetoIdPorSlug(slug: string): Promise<number | null>
}

/**
 * Resolvedor de produção: `slug` → id no core → `ProjectDbFactory.obter` →
 * executor SQL do banco do projeto. Não cacheia nada: o leitor refaz a
 * consulta a cada `ler()`.
 */
export class ResolvedorTermosBloqueadosProjectDb
  implements ResolvedorTermosBloqueados
{
  constructor(private readonly deps: DependenciasResolvedorTermos) {}

  async paraProjeto(
    slug: string = SLUG_PROJETO_GUARDRAILS,
  ): Promise<LeitorTermosBloqueados> {
    const projetoId = await this.deps.obterProjetoIdPorSlug(slug)
    if (projetoId === null) {
      throw new Error(
        `Projeto "${slug}" não provisionado no core — guard-rail faceless sem banco de projeto.`,
      )
    }
    const db = await this.deps.factory.obter({ id: projetoId })
    return new LeitorTermosBloqueadosMySql(executorDoDb(db))
  }
}

/**
 * Wiring padrão (chamado pelos ganchos do pipeline, tarefa seguinte):
 * slug → id via tabela `projetos` do core (padrão
 * `recorrencia-agendador.repositorio`) e conexão via factory do CRUD.
 */
export function criarResolvedorTermosBloqueadosPadrao(
  factory: ProjectDbFactory,
  coreDb: CoreDb,
): ResolvedorTermosBloqueados {
  return new ResolvedorTermosBloqueadosProjectDb({
    factory: factory as unknown as DependenciasResolvedorTermos["factory"],
    async obterProjetoIdPorSlug(slug: string): Promise<number | null> {
      const linha = (
        await coreDb
          .select({ id: projetos.id })
          .from(projetos)
          .where(eq(projetos.slug, slug))
          .limit(1)
      ).at(0)
      return linha ? Number(linha.id) : null
    },
  })
}

// ============================================================================
// Composição: validar "agora" contra o /config "agora"
// ============================================================================

/**
 * Atalho usado pelos ganchos pré-geração: lê o catálogo no momento da
 * validação (sem cache) e roda o validador puro. `termos_bloqueados`
 * ausente/vazio ⇒ só o fallback documentado bloqueia (critério da
 * subtarefa).
 */
export async function validarPromptContraTermosConfig(
  prompt: string,
  leitor: LeitorTermosBloqueados,
): Promise<ResultadoValidacaoFaceless> {
  const termos = await leitor.ler()
  return validarFaceless(prompt, termos)
}

/** Token Nest para a fase de integração (sem controller nesta subtarefa). */
export const RESOLVEDOR_TERMOS_BLOQUEADOS = Symbol("RESOLVEDOR_TERMOS_BLOQUEADOS")
