/**
 * Schema do projeto `marketingglobal` — PROVISÓRIO de setup (bootstrap mínimo).
 *
 * ⚠️ PROVISÓRIO — será substituído quando houver plano aprovado
 * (especificacaoCrud do plano macro; ver docs/ESPECIFICACAO.md). Não há plano
 * aprovado: este bootstrap contém uma única tabela de artefatos de marketing
 * para materializar o `schema.ts` obrigatório ao registro dinâmico da
 * plataforma (DynamicSchemaRegistry) e às migrations do banco `projeto_8709`.
 * O modelo de dados DEFINITIVO (criações de arte, versões, ferramentas online
 * e a sincronização automática prevista na descrição) será materializado a
 * partir da `especificacaoCrud` do plano aprovado e substituirá este bootstrap.
 *
 * Convenções aplicadas (mesmas de projects/voz-na-isa e
 * projects/vitrine-ia-loja-de-atendentes-virtuais):
 * - Chaves das `annotations` = nome REAL da coluna no banco (snake_case): o
 *   gerarFields consulta `anotacoes[coluna.name]` — chaves camelCase são
 *   ignoradas silenciosamente (verificado contra packages/schema-tools).
 * - Propriedades TS em camelCase; o CRUD genérico normaliza chaves via
 *   normalizarChaves.
 *
 * Tabela:
 * - marketing_artefatos: registro de uma criação de arte para marketing
 *   (bootstrap para smoke test CRUD — nenhuma sincronização implementada).
 */
import type { FormAnnotationsPorTabela } from "@biblioteca-global/schema-tools"
import {
  bigint,
  mysqlTable,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/mysql-core"

// ============================================================================
// ARTEFATOS DE MARKETING (bootstrap — substituir pelo modelo do plano aprovado)
// ============================================================================

export const marketingArtefatos = mysqlTable("marketing_artefatos", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  /** Nome/title da criação de arte (obrigatório). */
  nome: varchar("nome", { length: 200 }).notNull(),
  /** Descrição livre da peça (briefing, formato, onde será usada). */
  descricao: text("descricao"),
  /** Estado da criação (bootstrap: texto livre; o fluxo definitivo virá do plano). */
  status: varchar("status", { length: 30 }).notNull().default("rascunho"),
  /** Data de criação do registro. */
  criadoEm: timestamp("criado_em").notNull().defaultNow(),
})

/** Anotações de formulário — labels legíveis para o GeradorSistema. */
export const annotations: FormAnnotationsPorTabela = {
  marketing_artefatos: {
    nome: { label: "Nome", maxLength: 200 },
    descricao: { label: "Descrição", type: "textarea", fullWidth: true },
    status: { label: "Status", maxLength: 30 },
    criado_em: { label: "Criado em" },
  },
}
