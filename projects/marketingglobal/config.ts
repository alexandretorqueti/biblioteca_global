/**
 * Config do projeto `marketingglobal` — PONTE (subtarefa 2 da tarefa macro).
 *
 * A config definitiva (grupos/menus do plano, máscaras e validações em
 * conjunto com config.json) entra na subtarefa 4 desta mesma tarefa macro.
 * Enquanto isso, em vez de telas escritas à mão, a config é DERIVADA do
 * schema.ts vigente via montarConfigInicial (packages/schema-tools): uma tela
 * de cadastro por tabela ainda não referenciada + a tela sistêmica de Usuários
 * injetada pela plataforma (PoC §8). A config definitiva entra no core
 * (projetos.config, plataformaProjetoId 8709) por materialização do plano,
 * nunca por edição manual aqui.
 *
 * Sem telas custom (item 2.3 não aplicável).
 */
import { coletarTabelas, montarConfigInicial } from "@biblioteca-global/schema-tools"
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"

import * as schema from "./schema"
import { annotations } from "./schema"

/** Base mínima: identidade do app; grupos de negócio virão do plano aprovado. */
const base: GeradorSistemaConfig = {
  app: { name: "Marketing Global" },
  groups: [],
}

// Ponte mínima após a subtarefa 2 (schema.ts definitivo): as 15 tabelas são
// coletadas do módulo do schema; a config definitiva (grupos/menus do plano)
// entra na subtarefa 4 desta mesma tarefa macro.
export const config: GeradorSistemaConfig = montarConfigInicial(
  base,
  coletarTabelas({ ...schema }),
  annotations,
)
