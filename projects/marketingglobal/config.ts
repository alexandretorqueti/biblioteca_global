/**
 * Config do projeto `marketingglobal` — PROVISÓRIA de setup (bootstrap mínimo).
 *
 * ⚠️ PROVISÓRIO — será substituída quando houver plano aprovado
 * (especificacaoCrud do plano macro; ver docs/ESPECIFICACAO.md). Em vez de
 * telas escritas à mão, a config é DERIVADA do schema.ts de bootstrap via
 * montarConfigInicial (packages/schema-tools): uma tela de cadastro por
 * tabela ainda não referenciada + a tela sistêmica de Usuários injetada pela
 * plataforma (PoC §8). Serve ao smoke test CRUD do GeradorSistema; a config
 * definitiva entra no core (projetos.config, plataformaProjetoId 8709) por
 * materialização do plano, nunca por edição manual aqui.
 *
 * Sem telas custom (item 2.3 não aplicável).
 */
import { montarConfigInicial } from "@biblioteca-global/schema-tools"
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"

import { annotations, marketingArtefatos } from "./schema"

/** Base mínima: identidade do app; grupos de negócio virão do plano aprovado. */
const base: GeradorSistemaConfig = {
  app: { name: "Marketing Global" },
  groups: [],
}

export const config: GeradorSistemaConfig = montarConfigInicial(
  base,
  { marketing_artefatos: marketingArtefatos },
  annotations,
)
