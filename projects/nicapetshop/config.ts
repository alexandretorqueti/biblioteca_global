/**
 * Config BASE versionada do projeto `nicapetshop` — DEFINITIVA
 * (plano macro aprovado, geracoes_projeto #12; macro-nicapetshop-4/10).
 *
 * Deriva da `especificacaoCrud` do plano (docs/ESPEC-CRUD.md) e espelha as
 * `annotations` de projects/nicapetshop/schema.ts (fonte de verdade do modelo
 * de dados). Substitui a config PROVISÓRIA do bootstrap (tabela
 * `nicapetshop_meta`, removida do schema na macro-nicapetshop-1).
 *
 * Navegação (ESPEC-CRUD §Observações):
 * - Grupo 'Cadastros' com dois itens: Clientes (/clientes) e Pets (/pets).
 * - Master-detail: a tela Clientes declara `children`
 *   [{childResource:'pet', fkField:'clienteId'}] — a ficha do cliente exibe
 *   os pets do dono (consumido por packages/ui Cadastro/GeradorSistema).
 * - defaultOrderBy: clientes por nome asc; pets por nome asc.
 * - A tela Usuários é injetada automaticamente pela plataforma (PoC §8).
 *
 * Convenções:
 * - `fields` explícitos com TODOS os campos da especificacaoCrud (nada é
 *   deixado para inferência silenciosa); nomes seguem as propriedades TS do
 *   schema.ts (mesma chave das `annotations` — aceito pelo
 *   validarConfigContraSchema, que também conhece os nomes de coluna).
 * - Máscaras/validadores conforme `mascarasValidacoes` da spec:
 *   nome do CLIENTE → validator nomeCompleto; telefone → mask+validator
 *   telefone; email → type email; cep → mask+validator cep; idade do PET →
 *   min 0 / max 40. O `nome` do pet NÃO tem validador (ESPEC-CRUD §pet não
 *   exige dois nomes — pets aceitam "Rex").
 * - `pet.clienteId` é FK inferível (campo "*Id" + `reference()` no Drizzle):
 *   declarado como multipleChoice com resource cliente e displayField "nome"
 *   (heurística de inferir-fk/gerar-fields — override explícito vence).
 * - Ícones resolvidos pelo mapa defaultIconMap (packages/ui/src/icons.tsx):
 *   'people' existe; 'pets' NÃO existe no mapa (renderizaria vazio) — por
 *   isso Pets usa 'grid'.
 */
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"

export const config: GeradorSistemaConfig = {
  app: { name: "NicaPetShop" },
  groups: [
    {
      id: "cadastros",
      label: "Cadastros",
      items: [
        {
          id: "clientes-list",
          label: "Clientes",
          path: "clientes",
          icon: "people",
          screen: {
            kind: "cadastro",
            resource: "cliente",
            title: "Clientes",
            description: "Cadastro de clientes da loja com dados de contato (RF-1).",
            fields: [
              {
                name: "nome",
                label: "Nome",
                type: "text",
                required: true,
                placeholder: "Nome completo do cliente",
                validator: "nomeCompleto",
                fullWidth: true,
              },
              {
                name: "telefone",
                label: "Telefone",
                type: "text",
                required: true,
                placeholder: "(00) 00000-0000",
                mask: "telefone",
                validator: "telefone",
              },
              {
                name: "email",
                label: "E-mail",
                type: "email",
                placeholder: "email@exemplo.com",
                fullWidth: true,
              },
              {
                name: "endereco",
                label: "Endereço",
                type: "text",
                placeholder: "Rua, avenida, etc.",
                fullWidth: true,
              },
              { name: "numero", label: "Número", type: "text", placeholder: "Nº" },
              { name: "bairro", label: "Bairro", type: "text", placeholder: "Bairro" },
              { name: "cidade", label: "Cidade", type: "text", placeholder: "Cidade" },
              {
                name: "estado",
                label: "Estado",
                type: "text",
                placeholder: "UF",
                maxLength: 2,
              },
              {
                name: "cep",
                label: "CEP",
                type: "text",
                placeholder: "00000-000",
                mask: "cep",
                validator: "cep",
              },
              {
                name: "observacoes",
                label: "Observações",
                type: "textarea",
                fullWidth: true,
              },
            ],
            overrides: {
              hiddenColumns: [
                "createdAt",
                "updatedAt",
                "telefone",
                "endereco",
                "numero",
                "bairro",
                "cidade",
                "estado",
                "cep",
                "observacoes",
              ],
              columnLabels: {
                id: "ID",
                nome: "Nome",
                telefone: "Telefone",
                email: "E-mail",
                endereco: "Endereço",
                numero: "Número",
                bairro: "Bairro",
                cidade: "Cidade",
                estado: "Estado",
                cep: "CEP",
                observacoes: "Observações",
              },
              newLabel: "Novo cliente",
            },
            // Master-detail: a ficha do cliente exibe os pets do dono
            // (pet.clienteId → cliente.id; grid de filhos somente leitura).
            children: [
              { childResource: "pet", fkField: "clienteId", label: "Pets do cliente" },
            ],
            defaultOrderBy: [{ campo: "nome", direction: "asc" }],
          },
        },
        {
          id: "pets-list",
          label: "Pets",
          path: "pets",
          icon: "grid",
          screen: {
            kind: "cadastro",
            resource: "pet",
            title: "Pets",
            description: "Fichas de pets vinculadas ao cliente dono (RF-2).",
            fields: [
              {
                // Sem validator nomeCompleto — pets aceitam um único nome
                // ("Rex"); a exigência de dois nomes é só dos clientes.
                name: "nome",
                label: "Nome",
                type: "text",
                required: true,
                placeholder: "Nome do pet",
                fullWidth: true,
              },
              {
                name: "tipo",
                label: "Tipo",
                type: "select",
                required: true,
                // Opções derivadas do enum mysqlEnum('cachorro','gato') do schema.
                options: [
                  { label: "Cachorro", value: "cachorro" },
                  { label: "Gato", value: "gato" },
                ],
              },
              { name: "raca", label: "Raça", type: "text", placeholder: "Raça (opcional)" },
              {
                name: "idade",
                label: "Idade",
                type: "number",
                required: true,
                min: 0,
                max: 40,
              },
              {
                name: "clienteId",
                label: "Cliente",
                type: "multipleChoice",
                required: true,
                // FK inferível ('*Id' + reference()): combo de clientes com
                // displayField "nome" (heurística de inferir-fk, declarada
                // explicitamente aqui — override vence a inferência).
                multipleChoice: {
                  resource: "cliente",
                  idField: "id",
                  displayField: "nome",
                },
              },
            ],
            overrides: {
              hiddenColumns: ["createdAt", "updatedAt"],
              columnLabels: {
                id: "ID",
                nome: "Nome",
                tipo: "Tipo",
                raca: "Raça",
                idade: "Idade",
                clienteId: "Cliente",
              },
              newLabel: "Novo pet",
            },
            defaultOrderBy: [{ campo: "nome", direction: "asc" }],
          },
        },
      ],
    },
  ],
}
