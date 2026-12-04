/**
 * Validação da config contra o schema do projeto (defesa em profundidade —
 * PoC §7.4): referenciou resource ou campo que não existe na tabela → erro.
 */
import { getTableColumns } from "drizzle-orm"
import type { MySqlTable } from "drizzle-orm/mysql-core"
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"
import { camposPivotDoResource } from "./detectar-pivots"

/**
 * Resources do core atendidos por módulos específicos (não pelo CRUD
 * genérico) — legítimos na config do projeto biblioteca-global.
 */
export const RESOURCES_DO_CORE: ReadonlySet<string> = new Set([
  "usuarios",
  "projetos",
])

export class ConfigInvalidaError extends Error {
  constructor(readonly problemas: string[]) {
    super(`Config inválida contra o schema do projeto: ${problemas.join("; ")}`)
    this.name = "ConfigInvalidaError"
  }
}

export function validarConfigContraSchema(
  config: GeradorSistemaConfig,
  tabelas: Record<string, MySqlTable>,
): void {
  const problemas: string[] = []

  for (const grupo of config.groups) {
    for (const item of grupo.items) {
      const tela = item.screen
      if (tela.kind !== "cadastro") continue

      const resource = tela.resource
      const tabela = tabelas[resource]
      if (!tabela) {
        if (!RESOURCES_DO_CORE.has(resource)) {
          problemas.push(
            `item "${item.id}": resource "${resource}" não existe no schema do projeto`,
          )
        }
        continue
      }

      // Nomes aceitos: propriedade TS do schema (camelCase) E nome real da
      // coluna no banco (coluna.name, snake_case) — o gerador de fields
      // (gerarFields) e o contrato do formulário/API usam coluna.name, então
      // configs derivadas do schema carregam fields snake_case legítimos.
      // Campos VIRTUAIS de pivot N:N (ex.: "tags" em tarefas via
      // tarefa_tags) também são legítimos: o CRUD genérico os sincroniza.
      const colunasTabela = getTableColumns(tabela)
      const colunas = new Set<string>(Object.keys(colunasTabela))
      for (const coluna of Object.values(colunasTabela)) {
        colunas.add(coluna.name)
      }
      for (const campoPivot of camposPivotDoResource(tabelas, resource)) {
        colunas.add(campoPivot.campo)
      }
      for (const field of tela.fields ?? []) {
        if (!colunas.has(field.name)) {
          problemas.push(
            `item "${item.id}": field "${field.name}" não existe na tabela "${resource}"`,
          )
        }
      }
      for (const field of tela.overrides?.fields ?? []) {
        if (!colunas.has(field.name)) {
          problemas.push(
            `item "${item.id}": override de field "${field.name}" não existe na tabela "${resource}"`,
          )
        }
      }
      for (const colunaOcultada of tela.overrides?.hiddenColumns ?? []) {
        if (!colunas.has(colunaOcultada)) {
          problemas.push(
            `item "${item.id}": hiddenColumn "${colunaOcultada}" não existe na tabela "${resource}"`,
          )
        }
      }
      // gridColumns (subtask 1774): a chave é coluna da grid; tooltipFrom e a
      // raiz do caminho pontuado de link.idFrom também precisam existir como
      // coluna/propriedade da linha devolvida pelo CRUD.
      for (const [colunaGrid, cfgColuna] of Object.entries(
        tela.overrides?.gridColumns ?? {},
      )) {
        if (!colunas.has(colunaGrid)) {
          problemas.push(
            `item "${item.id}": gridColumn "${colunaGrid}" não existe na tabela "${resource}"`,
          )
        }
        if (cfgColuna?.tooltipFrom && !colunas.has(cfgColuna.tooltipFrom)) {
          problemas.push(
            `item "${item.id}": gridColumn "${colunaGrid}" tooltipFrom "${cfgColuna.tooltipFrom}" não existe na tabela "${resource}"`,
          )
        }
        const raizIdFrom = cfgColuna?.link?.idFrom?.split(".")[0]
        if (raizIdFrom && !colunas.has(raizIdFrom)) {
          problemas.push(
            `item "${item.id}": gridColumn "${colunaGrid}" link.idFrom "${raizIdFrom}" não existe na tabela "${resource}"`,
          )
        }
      }
    }
  }

  if (problemas.length > 0) {
    throw new ConfigInvalidaError(problemas)
  }
}
