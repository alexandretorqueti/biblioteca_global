/**
 * Config BASE versionada do projeto biblioteca-global (admin global —
 * PoC §9.1): tela custom de usuários multi-projeto + CRUD de projetos com editor
 * de config. Resources atendidos pelos módulos específicos do core.
 */
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"

export const config: GeradorSistemaConfig = {
  app: { name: "Biblioteca Global", logo: "menu_book" },
  groups: [
    {
      id: "administracao",
      label: "Administração",
      items: [
        {
          id: "usuarios",
          label: "Usuários",
          path: "usuarios",
          icon: "people",
          screen: {
            kind: "custom",
            componentId: "biblioteca-global-usuarios-gerais",
          },
        },
        {
          id: "projetos",
          label: "Projetos",
          path: "projetos",
          icon: "folder",
          screen: {
            kind: "cadastro",
            resource: "projetos",
            title: "Projetos",
            description: "CRUD de projetos com editor de config validado",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, fullWidth: true },
              { name: "slug", label: "Slug", type: "text", required: true, helperText: "Minúsculas, sem espaços (identifica a pasta do projeto)", gridVisible: false },
              {
                name: "config",
                label: "Config (JSON)",
                type: "json",
                fullWidth: true,
                gridVisible: false,
                helperText: "Config serializada do GeradorSistema (validada contra o schema)",
              },
              { name: "ativo", label: "Ativo", type: "switch", defaultValue: true, gridVisible: false },
              // ── Conexão MySQL customizada (opcional) ────────────────
              { name: "dbHost", label: "Host do MySQL", type: "text", gridVisible: false, helperText: "Host do banco externo (ex.: dbaas.example.com). Deixe vazio para usar o padrão." },
              { name: "dbPort", label: "Porta do MySQL", type: "number", gridVisible: false, helperText: "Porta do banco externo (1-65535)" },
              { name: "dbDatabase", label: "Nome do Database", type: "text", gridVisible: false, helperText: "Nome do database no banco externo" },
              { name: "dbUser", label: "Usuário do MySQL", type: "text", gridVisible: false, helperText: "Usuário do banco externo" },
              { name: "dbPassword", label: "Senha do MySQL", type: "text", gridVisible: false, helperText: "Senha do banco externo (nunca exibida após salvar — campo de escrita)" },
            ],
            overrides: {
              hiddenColumns: ["createdAt", "updatedAt", "dbPasswordCriptografado"],
              newLabel: "Novo projeto",
            },
          },
        },
        {
          id: "logs-login",
          label: "Log de Logins",
          path: "logs-login",
          icon: "history",
          screen: { kind: "custom", componentId: "biblioteca-global-logs-login" },
        },
        {
          id: "canais-whatsapp",
          label: "Canais WhatsApp",
          path: "canais-whatsapp",
          icon: "whatsapp",
          screen: { kind: "custom", componentId: "biblioteca-global-canais-whatsapp" },
        },
        {
          // macro #10 st2 — entry-point do MASTER para criar organizações do
          // projeto de tarefas a partir da sessão biblioteca-global. O
          // registry da web agrega `projects/*/screens/registry.ts` sem
          // fronteira de projeto, então o componentId do projeto gestao
          // resolve nesta UI; a tela detecta `papelDaSessao === "master"` e
          // chama `/biblioteca-global/admin/...` (slug da sessão), rota que o
          // guard da subtarefa 1 libera apenas para o master.
          id: "organizacoes-gestao",
          label: "Organizações (Tarefas)",
          path: "organizacoes-gestao",
          icon: "folder",
          roleFilter: ["admin"],
          screen: { kind: "custom", componentId: "gestao-de-tarefas-global-organizacoes" },
        },
      ],
    },
  ],
}
