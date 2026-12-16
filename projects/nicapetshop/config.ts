/**
 * Config BASE versionada do projeto `nicapetshop` — PROVISÓRIA de setup
 * (bootstrap mínimo, sem plano macro aprovado).
 *
 * ⚠️ PROVISÓRIO — será substituído quando houver plano aprovado
 * (especificacaoCrud do plano macro; ver docs/ESPECIFICACAO.md). Esta config
 * NÃO deriva da descrição do produto: contém a única tela de cadastro da
 * tabela placeholder do schema.ts, exigida pelo bootstrap do setup. Sem telas
 * custom (2.3 não aplicável). A tela Usuários é injetada pela plataforma
 * (PoC §8). A config definitiva entra no core (projetos.config, id 8712) via
 * materialização do plano — enquanto isso o espelho versionado é esta pasta.
 */
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"

export const config: GeradorSistemaConfig = {
  app: { name: "NicaPetShop" },
  groups: [
    {
      id: "meta",
      label: "Metadados",
      items: [
        {
          id: "nicapetshop-meta-list",
          label: "Metadados",
          path: "nicapetshop_meta",
          icon: "settings",
          screen: {
            kind: "cadastro",
            resource: "nicapetshop_meta",
            title: "Metadados",
            description:
              "Tabela placeholder de metadados (bootstrap provisório — sem plano aprovado; clientes/pets só entram com o plano aprovado)",
            fields: [
              { name: "chave", label: "Chave", type: "text", required: true, maxLength: 100 },
              { name: "valor", label: "Valor", type: "textarea", fullWidth: true },
            ],
            overrides: {
              hiddenColumns: ["createdAt", "updatedAt"],
              columnLabels: {
                id: "ID",
                chave: "Chave",
              },
              newLabel: "Novo metadado",
            },
          },
        },
      ],
    },
  ],
}
