/**
 * Schema do projeto `nicapetshop` — PROVISÓRIO de setup (bootstrap mínimo).
 *
 * ⚠️ PROVISÓRIO — será substituído quando houver plano aprovado
 * (especificacaoCrud do plano macro; ver docs/ESPECIFICACAO.md). Não há plano
 * aprovado: este bootstrap contém uma única tabela de metadados placeholder
 * para materializar o `schema.ts` obrigatório ao registro dinâmico da
 * plataforma (DynamicSchemaRegistry) e às migrations do banco `projeto_8712`.
 * O modelo de dados DEFINITIVO (clientes com dados de contato e pets
 * vinculados — RF-1/RF-2) será materializado a partir da
 * `especificacaoCrud` do plano aprovado e substituirá este bootstrap.
 *
 * PROIBIDO por enquanto: implementar Cliente/Pet derivadas da descrição —
 * a missão de setup exige bootstrap neutro até o plano ser aprovado.
 *
 * Tabela:
 * - nicapetshop_meta: chave/valor genérico (metadados de bootstrap).
 */
import type { FormAnnotationsPorTabela } from "@biblioteca-global/schema-tools"
import {
  bigint,
  mysqlTable,
  text,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/mysql-core"

// ============================================================================
// NICAPETSHOP META (bootstrap — substituir pelo modelo do plano aprovado)
// ============================================================================

export const nicapetshopMeta = mysqlTable(
  "nicapetshop_meta",
  {
    id: bigint("id", { mode: "number", unsigned: true })
      .primaryKey()
      .autoincrement(),
    /** Chave do metadado (ex.: "setup.bootstrap"). */
    chave: varchar("chave", { length: 100 }).notNull(),
    /** Valor textual do metadado (bootstrap — sem dado de negócio definitivo). */
    valor: text("valor"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at")
      .notNull()
      .defaultNow()
      .onUpdateNow(),
  },
  (tabela) => [unique("nicapetshop_meta_chave_unico").on(tabela.chave)],
)

/** Anotações de formulário — labels legíveis para o GeradorSistema. */
export const annotations: FormAnnotationsPorTabela = {
  nicapetshop_meta: {
    chave: { label: "Chave", maxLength: 100 },
    valor: { label: "Valor", type: "textarea", fullWidth: true },
  },
}
