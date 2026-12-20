/**
 * Schema do projeto `nicapetshop` — fonte de verdade do modelo de dados.
 *
 * Materializado a partir da `especificacaoCrud` do plano macro aprovado
 * (geracoes_projeto #12, plano de geração do NicaPetShop) — substituição
 * prevista no cabeçalho do bootstrap PROVISÓRIO anterior
 * (`nicapetshop_meta`, removido). Complementado por docs/ESPECIFICACAO.md
 * (RF-1 clientes com dados de contato; RF-2 pets vinculados ao dono com
 * nome, tipo cachorro/gato, raça e idade).
 *
 * Tabelas:
 * - cliente: cadastro de clientes da loja (dados de contato — RF-1).
 * - pet: fichas de pets vinculadas ao cliente (RF-2); FK clienteId →
 *   cliente.id com `reference()` para inferência de FK pelo schema-tools
 *   (campo "*Id" + reference vira multipleChoice com displayField "nome").
 *
 * Convenções do repo (espelhando projects/gerenteagentes/schema.ts):
 * - PKs `id` bigint unsigned autoincrement (o plano cita "int"; o padrão
 *   canônico do monorepo e a direção da FK exigem bigint unsigned);
 * - timestamps createdAt/updatedAt (created_at/updated_at) com defaultNow +
 *   onUpdateNow;
 * - `annotations` tipada como FormAnnotationsPorTabela (labels pt-BR,
 *   required, placeholder, mask/validator da especificacaoCrud,
 *   min/max de pet.idade 0–40 conforme a spec do plano #12).
 */
import type { FormAnnotationsPorTabela } from "@biblioteca-global/schema-tools"
import {
  bigint,
  char,
  int,
  mysqlEnum,
  mysqlTable,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/mysql-core"

// ============================================================================
// CLIENTE (RF-1 — clientes da loja com dados de contato)
// ============================================================================

export const cliente = mysqlTable("cliente", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  /** Nome completo do cliente (validator nomeCompleto). */
  nome: varchar("nome", { length: 120 }).notNull(),
  /** Telefone de contato (mask + validator telefone). */
  telefone: varchar("telefone", { length: 20 }).notNull(),
  /** E-mail opcional (type email — validação de formato nativa). */
  email: varchar("email", { length: 160 }),
  /** Endereço (rua/logradouro) — opcional. */
  endereco: varchar("endereco", { length: 160 }),
  /** Número do endereço — opcional. */
  numero: varchar("numero", { length: 20 }),
  /** Bairro — opcional. */
  bairro: varchar("bairro", { length: 80 }),
  /** Cidade — opcional. */
  cidade: varchar("cidade", { length: 80 }),
  /** UF — opcional. */
  estado: char("estado", { length: 2 }),
  /** CEP (mask + validator cep) — opcional. */
  cep: varchar("cep", { length: 9 }),
  /** Observações livres — opcional. */
  observacoes: text("observacoes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

// ============================================================================
// PET (RF-2 — ficha de pet vinculada ao dono)
// ============================================================================

export const pet = mysqlTable("pet", {
  id: bigint("id", { mode: "number", unsigned: true })
    .primaryKey()
    .autoincrement(),
  /** Nome do pet (qualquer nome válido; sem validador nomeCompleto — spec §pet não exige dois nomes). */
  nome: varchar("nome", { length: 120 }).notNull(),
  /** Espécie — enum exato da especificacaoCrud ('cachorro' | 'gato'). */
  tipo: mysqlEnum("tipo", ["cachorro", "gato"]).notNull(),
  /** Raça — opcional (a spec cita raça sem exigir). */
  raca: varchar("raca", { length: 120 }),
  /** Idade em anos (min 0 / max 40 via annotation, conforme spec do plano #12). */
  idade: int("idade", { unsigned: true }).notNull(),
  /** FK → cliente.id (onDelete restrict: não apaga dono com pets ativos). */
  clienteId: bigint("cliente_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => cliente.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .onUpdateNow(),
})

// ============================================================================
// ANNOTATIONS — labels pt-BR e metadados de formulário para o GeradorSistema
// (mask/validator conforme `mascarasValidacoes` da especificacaoCrud #12)
// ============================================================================

export const annotations: FormAnnotationsPorTabela = {
  cliente: {
    id: { label: "Código" },
    nome: {
      label: "Nome",
      required: true,
      placeholder: "Nome completo do cliente",
      validator: "nomeCompleto",
      fullWidth: true,
    },
    telefone: {
      label: "Telefone",
      required: true,
      placeholder: "(00) 00000-0000",
      mask: "telefone",
      validator: "telefone",
    },
    email: {
      label: "E-mail",
      type: "email",
      placeholder: "email@exemplo.com",
      fullWidth: true,
    },
    endereco: {
      label: "Endereço",
      placeholder: "Rua, avenida, etc.",
      fullWidth: true,
    },
    numero: { label: "Número", placeholder: "Nº" },
    bairro: { label: "Bairro", placeholder: "Bairro" },
    cidade: { label: "Cidade", placeholder: "Cidade" },
    estado: { label: "Estado", placeholder: "UF", maxLength: 2 },
    cep: {
      label: "CEP",
      placeholder: "00000-000",
      mask: "cep",
      validator: "cep",
    },
    observacoes: {
      label: "Observações",
      type: "textarea",
      fullWidth: true,
    },
    createdAt: { label: "Criado em" },
    updatedAt: { label: "Atualizado em" },
  },
  pet: {
    id: { label: "Código" },
    // Sem validator nomeCompleto: pets têm nome simples ("Rex") — a exigência
    // de dois nomes vale só para clientes (ESPEC-CRUD §pet lista apenas idade).
    nome: {
      label: "Nome",
      required: true,
      placeholder: "Nome do pet",
      fullWidth: true,
    },
    tipo: { label: "Tipo" },
    raca: { label: "Raça", placeholder: "Raça (opcional)" },
    idade: {
      label: "Idade",
      required: true,
      min: 0,
      max: 40,
    },
    clienteId: { label: "Cliente", required: true },
    createdAt: { label: "Criado em" },
    updatedAt: { label: "Atualizado em" },
  },
}
