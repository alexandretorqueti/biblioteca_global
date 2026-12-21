/**
 * Config BASE versionada do projeto `sistema-adm-global` — Administrador Global.
 *
 * Plataforma da Global Tecnologia para gestão administrativa:
 * - Dashboard com saudação e circulares (custom)
 * - Hubs de navegação: Administrativo, RH e Painel Admin (custom)
 * - Clientes (cadastro completo com endereço e contato)
 * - Contatos do site (mensagens recebidas)
 * - Circulares (comunicados internos)
 * - Configurações: Usuários, Empresa, Departamentos, Cargos
 *
 * Menus: Início | Administrativo | RH | Configurações Admin
 * Telas: 4 custom (dashboard + 3 hubs de navegação) + CRUDs cadastro
 *
 * A tela Usuários usa o módulo central da Biblioteca Global e mantém o
 * vínculo com este projeto pelo escopo do token.
 */
import type { GeradorSistemaConfig } from "@biblioteca-global/shared"

export const config: GeradorSistemaConfig = {
  app: { name: "Administrador Global", logo: "admin_panel_settings" },
  groups: [
    // ========================================================================
    // MENU: Início (1 tela)
    // ========================================================================
    {
      id: "inicio",
      label: "Início",
      items: [
        {
          id: "dashboard",
          label: "Dashboard",
          path: "dashboard",
          icon: "home",
          screen: {
            kind: "custom",
            componentId: "sistema-adm-global-dashboard",
          },
        },
      ],
    },

    // ========================================================================
    // MENU: Administrativo (hub + clientes + contatos)
    // ========================================================================
    {
      id: "administrativo",
      label: "Administrativo",
      items: [
        {
          id: "hub-administrativo",
          label: "Hub Administrativo",
          path: "hub-administrativo",
          icon: "dashboard",
          screen: {
            kind: "custom",
            componentId: "sistema-adm-global-hub-administrativo",
          },
        },
        {
          id: "clientes-list",
          label: "Clientes",
          path: "clientes",
          icon: "people",
          screen: {
            kind: "cadastro",
            resource: "clientes",
            title: "Clientes Cadastrados",
            description: "Gerenciamento de empresas clientes",
            fields: [
              { name: "nomeFantasia", label: "Nome Fantasia", type: "text", maxLength: 100, fullWidth: true },
              { name: "razaoSocial", label: "Razão Social", type: "text", maxLength: 100, fullWidth: true, gridVisible: false },
              { name: "cnpj", label: "CNPJ", type: "text", maxLength: 20, mask: "cnpj", validator: "cnpj" },
              { name: "inscricaoMunicipal", label: "Inscrição Municipal", type: "text", maxLength: 50, gridVisible: false },
              { name: "inscricaoEstadual", label: "Inscrição Estadual", type: "text", maxLength: 50, gridVisible: false },
              { name: "logradouro", label: "Logradouro", type: "text", maxLength: 100, fullWidth: true, gridVisible: false },
              { name: "numero", label: "Número", type: "text", maxLength: 10, gridVisible: false },
              { name: "complemento", label: "Complemento", type: "text", maxLength: 50, gridVisible: false },
              { name: "bairro", label: "Bairro", type: "text", maxLength: 50, gridVisible: false },
              { name: "cidade", label: "Cidade", type: "text", maxLength: 50, gridVisible: false },
              { name: "uf", label: "UF", type: "text", maxLength: 2, gridVisible: false },
              { name: "cep", label: "CEP", type: "text", maxLength: 10, gridVisible: false },
              { name: "telefone", label: "Telefone", type: "text", maxLength: 20 },
              { name: "ramal", label: "Ramal", type: "text", maxLength: 10, gridVisible: false },
              { name: "instagram", label: "Instagram", type: "text", maxLength: 200 },
              { name: "email", label: "E-mail", type: "email", maxLength: 100, fullWidth: true },
              { name: "ativo", label: "Cliente Ativo", type: "switch", defaultValue: true, gridVisible: false },
            ],
            overrides: {
              hiddenColumns: ["data", "data_edicao", "inscricaoMunicipal", "inscricaoEstadual", "ramal", "complemento", "usuario", "instagram"],
              columnLabels: {
                id: "ID",
                nomeFantasia: "Nome Fantasia",
                cnpj: "CNPJ",
                telefone: "Telefone",
                ativo: "Status",
              },
              newLabel: "Novo Cliente",
            },
            childRoutes: [
              {
                id: "responsaveis",
                label: "Responsáveis",
                icon: "person",
                targetResource: "responsaveis",
                filterField: "clienteId",
                title: "Responsáveis do Cliente",
                fields: [
                  { name: "nome", label: "Nome", type: "text", maxLength: 100, fullWidth: true },
                  { name: "cargo", label: "Cargo", type: "text", maxLength: 100 },
                  { name: "cpf", label: "CPF", type: "text", maxLength: 14, mask: "cpf", validator: "cpf" },
                  { name: "telefone", label: "Telefone", type: "text", maxLength: 20 },
                  { name: "ramal", label: "Ramal", type: "text", maxLength: 10, gridVisible: false },
                  { name: "email", label: "E-mail", type: "email", maxLength: 100, fullWidth: true },
                  { name: "logradouro", label: "Logradouro", type: "text", maxLength: 100, fullWidth: true, gridVisible: false },
                  { name: "numero", label: "Número", type: "text", maxLength: 10, gridVisible: false },
                  { name: "complemento", label: "Complemento", type: "text", maxLength: 50, gridVisible: false },
                  { name: "bairro", label: "Bairro", type: "text", maxLength: 50, gridVisible: false },
                  { name: "cidade", label: "Cidade", type: "text", maxLength: 50, gridVisible: false },
                  { name: "uf", label: "UF", type: "text", maxLength: 2, gridVisible: false },
                  { name: "cep", label: "CEP", type: "text", maxLength: 10, gridVisible: false },
                ],
                overrides: {
                  newLabel: "Novo Responsável",
                  hiddenColumns: ["clienteId", "data", "logradouro", "numero", "complemento", "bairro", "cidade", "uf", "cep", "ramal"],
                  columnLabels: { id: "ID", nome: "Nome", cargo: "Cargo", cpf: "CPF" },
                },
              },
              {
                id: "contratos",
                label: "Contratos",
                icon: "description",
                targetResource: "contratos",
                filterField: "clienteId",
                title: "Contratos do Cliente",
                fields: [
                  { name: "numerocontrato", label: "Número", type: "text", maxLength: 50 },
                  { name: "linkcontrato", label: "Link", type: "text", maxLength: 255, fullWidth: true },
                  { name: "descricao", label: "Descrição", type: "textarea", fullWidth: true, gridVisible: false },
                  { name: "valor", label: "Valor", type: "text", maxLength: 30 },
                  { name: "inicio", label: "Início", type: "text", maxLength: 10 },
                  { name: "fim", label: "Fim", type: "text", maxLength: 10 },
                  { name: "ativo", label: "Ativo", type: "switch", defaultValue: true },
                ],
                overrides: {
                  newLabel: "Novo Contrato",
                  hiddenColumns: ["clienteId", "data", "linkcontrato", "descricao"],
                  columnLabels: { id: "ID", numerocontrato: "Número", valor: "Valor", ativo: "Status" },
                },
              },
            ],
          },
        },
        {
          id: "prestadores-list",
          label: "Prestadores de Serviço",
          path: "prestadores",
          icon: "handyman",
          screen: {
            kind: "cadastro",
            resource: "prestadores",
            title: "Prestadores Cadastrados",
            description: "Cadastro de prestadores de serviço",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, maxLength: 100, fullWidth: true },
              { name: "cpfCnpj", label: "CPF/CNPJ", type: "text", maxLength: 20 },
              { name: "telefone", label: "Telefone", type: "text", maxLength: 30 },
              { name: "email", label: "E-mail", type: "email", maxLength: 150 },
              { name: "especialidade", label: "Especialidade", type: "text", maxLength: 150 },
              { name: "observacoes", label: "Observações", type: "textarea", fullWidth: true },
              { name: "ativo", label: "Ativo", type: "switch", defaultValue: true },
            ],
          },
        },
        {
          id: "contatos-site",
          label: "Contatos do Site",
          path: "contato",
          icon: "mail",
          screen: {
            kind: "cadastro",
            resource: "api_contatosite_contatos",
            title: "Contatos Recebidos",
            description: "Mensagens recebidas pelo site",
            fields: [
              { name: "nome", label: "Nome", type: "text", maxLength: 100 },
              { name: "email", label: "E-mail", type: "email", maxLength: 150 },
              { name: "telefone", label: "Telefone", type: "text", maxLength: 20 },
              { name: "assunto", label: "Assunto", type: "text", maxLength: 150 },
              { name: "mensagem", label: "Mensagem", type: "textarea", fullWidth: true, gridVisible: false },
            ],
            overrides: {
              hiddenColumns: ["siteId", "ip", "userAgent", "origem"],
              columnLabels: {
                id: "ID",
                nome: "Nome",
                email: "E-mail",
                telefone: "Telefone",
                assunto: "Assunto",
                dataEnvio: "Data",
              },
              newLabel: "Novo Contato",
            },
          },
        },
        {
          id: "colaboradores-list",
          label: "Colaboradores",
          path: "colaboradores",
          icon: "groups",
          screen: {
            kind: "cadastro",
            resource: "colaboradores",
            title: "Colaboradores",
            description: "Cadastro de colaboradores da empresa",
            fields: [
              { name: "nomeCompleto", label: "Nome Completo", type: "text", required: true, maxLength: 200, fullWidth: true, validator: "nomeCompleto" },
              { name: "cpf", label: "CPF", type: "text", required: true, maxLength: 14, mask: "cpf", validator: "cpf" },
              { name: "rg", label: "RG", type: "text", maxLength: 20, gridVisible: false, mask: "rg", validator: "rg" },
              { name: "email", label: "E-mail", type: "email", required: true, maxLength: 200, fullWidth: true },
              { name: "telefone", label: "Telefone", type: "text", required: true, maxLength: 30, mask: "telefone", defaultValue: "+55" },
              { name: "dataNascimento", label: "Data de Nascimento", type: "date", required: true, maxDate: "2026-09-23" },
              { name: "cargoId", label: "Cargo", type: "multipleChoice", required: true, multipleChoice: { resource: "cargos", idField: "id", displayField: "nome" } },
              { name: "departamentoId", label: "Departamento", type: "multipleChoice", multipleChoice: { resource: "departamentos", idField: "id", displayField: "nome" }, gridVisible: false },
              { name: "dataAdmissao", label: "Data de Admissão", type: "date", required: true },
              { name: "tipoVinculo", label: "Tipo de Vínculo", type: "select", required: true, options: [{ value: "clt", label: "CLT" }, { value: "pj", label: "PJ" }, { value: "estagio", label: "Estágio" }, { value: "temporario", label: "Temporário" }, { value: "apprentiz", label: "Aprendiz" }] },
              { name: "logradouro", label: "Logradouro", type: "text", maxLength: 200, fullWidth: true, gridVisible: false },
              { name: "numero", label: "Número", type: "number", maxLength: 20, gridVisible: false },
              { name: "complemento", label: "Complemento", type: "text", maxLength: 100, gridVisible: false },
              { name: "bairro", label: "Bairro", type: "text", maxLength: 100, gridVisible: false },
              { name: "cidade", label: "Cidade", type: "text", maxLength: 100, gridVisible: false },
              { name: "uf", label: "UF", type: "text", maxLength: 2, gridVisible: false },
              { name: "cep", label: "CEP", type: "text", maxLength: 9, gridVisible: false, mask: "cep", validator: "cep" },
              { name: "contatoEmergenciaNome", label: "Contato de Emergência (Nome)", type: "text", maxLength: 200, fullWidth: true, gridVisible: false },
              { name: "contatoEmergenciaTelefone", label: "Contato de Emergência (Telefone)", type: "text", maxLength: 30, gridVisible: false, mask: "telefone", defaultValue: "+55" },
              { name: "ativo", label: "Ativo", type: "switch", defaultValue: true, gridVisible: false },
            ],
            overrides: {
              hiddenColumns: ["createdAt", "updatedAt", "rg", "logradouro", "numero", "complemento", "bairro", "cidade", "uf", "cep", "contatoEmergenciaNome", "contatoEmergenciaTelefone", "departamentoId", "cargoId"],
              columnLabels: {
                id: "ID",
                nomeCompleto: "Nome",
                cpf: "CPF",
                email: "E-mail",
                telefone: "Telefone",
                cargoId: "Cargo",
                tipoVinculo: "Vínculo",
                ativo: "Status",
              },
              newLabel: "Novo Colaborador",
            },
          },
        },
      ],
    },

    // ========================================================================
    // MENU: RH (hub + circulares)
    // ========================================================================
    {
      id: "rh",
      label: "RH",
      items: [
        {
          id: "hub-rh",
          label: "Hub RH",
          path: "hub-rh",
          icon: "dashboard",
          screen: {
            kind: "custom",
            componentId: "sistema-adm-global-hub-rh",
          },
        },
        {
          id: "circulares-list",
          label: "Circulares",
          path: "circular",
          icon: "campaign",
          screen: {
            kind: "cadastro",
            resource: "circular",
            title: "Circulares",
            description: "Comunicados internos da empresa",
            fields: [
              { name: "titulo", label: "Título", type: "text", required: true, maxLength: 200, fullWidth: true },
              { name: "imageUrl", label: "URL da Imagem", type: "text", maxLength: 500, fullWidth: true, gridVisible: false },
              { name: "conteudo", label: "Conteúdo", type: "textarea", required: true, fullWidth: true, gridVisible: false },
              { name: "autor", label: "Autor", type: "text", maxLength: 100 },
              { name: "ativo", label: "Ativo", type: "switch", defaultValue: true, gridVisible: false },
            ],
            overrides: {
              hiddenColumns: ["imageUrl", "autor"],
              columnLabels: {
                id: "ID",
                titulo: "Título",
                publicadoEm: "Data",
                ativo: "Status",
              },
              newLabel: "Nova Circular",
            },
          },
        },
      ],
    },

    // ========================================================================
    // MENU: Configurações Admin (hub + usuarios + config empresa + departamentos + cargos)
    // ========================================================================
    {
      id: "config-admin",
      label: "Configurações Admin",
      items: [
        {
          id: "hub-admin",
          label: "Painel Admin",
          path: "hub-admin",
          icon: "settings",
          screen: {
            kind: "custom",
            componentId: "sistema-adm-global-hub-admin",
          },
        },
        {
          id: "usuarios-list",
          label: "Usuários",
          path: "usuarios",
          icon: "manage_accounts",
          screen: {
            kind: "cadastro",
            resource: "usuarios",
            title: "Usuários do Sistema",
            description: "Gerenciamento de usuários e permissões",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, fullWidth: true },
              { name: "username", label: "Usuário", type: "text", gridVisible: false },
              { name: "email", label: "E-mail", type: "email" },
              { name: "telefone", label: "Telefone", type: "text", gridVisible: false },
              { name: "cpf", label: "CPF", type: "text", gridVisible: false },
              { name: "senhaInicial", label: "Senha inicial", type: "text", required: true, minLength: 8, helperText: "Informe uma senha com pelo menos 8 caracteres", gridVisible: false },
              {
                name: "perfil",
                label: "Perfil",
                type: "select",
                options: [
                  { label: "Administrador", value: "admin" },
                  { label: "Gerente", value: "gerente" },
                  { label: "Operador", value: "operador" },
                  { label: "Visualizador", value: "visualizador" },
                ],
                gridVisible: false,
              },
              { name: "ativo", label: "Ativo", type: "switch", defaultValue: true, gridVisible: false },
            ],
            overrides: {
              hiddenColumns: ["passwordHash", "createdAt", "updatedAt"],
              columnLabels: {
                id: "ID",
                nome: "Nome",
                email: "E-mail",
                perfil: "Perfil",
                ativo: "Status",
              },
              columns: 2,
              newLabel: "Novo usuário",
            },
          },
        },
        {
          id: "config-empresa",
          label: "Empresa",
          path: "config-empresa",
          icon: "business",
          screen: {
            kind: "cadastro",
            resource: "config_empresa",
            title: "Configurações da Empresa",
            description: "Dados e configurações da empresa",
            fields: [
              { name: "nome", label: "Nome da Empresa", type: "text", maxLength: 100, fullWidth: true },
              { name: "logoUrl", label: "URL da Logo", type: "text", maxLength: 255, fullWidth: true, gridVisible: false },
              { name: "endereco", label: "Endereço", type: "text", maxLength: 255, fullWidth: true, gridVisible: false },
              { name: "cnpj", label: "CNPJ", type: "text", maxLength: 18, mask: "cnpj", validator: "cnpj", gridVisible: false },
              { name: "telefone", label: "Telefone", type: "text", maxLength: 20, mask: "telefone", validator: "telefone", defaultValue: "+55", gridVisible: false },
            ],
            overrides: {
              hiddenColumns: [],
              columnLabels: { id: "ID", nome: "Empresa" },
              newLabel: "Nova Configuração",
            },
          },
        },
        {
          id: "departamentos-list",
          label: "Departamentos",
          path: "departamento",
          icon: "apartment",
          screen: {
            kind: "cadastro",
            resource: "departamentos",
            title: "Departamentos",
            description: "Departamentos da empresa",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, maxLength: 100, fullWidth: true },
            ],
            overrides: {
              hiddenColumns: ["createdAt", "updatedAt"],
              columnLabels: { id: "ID", nome: "Nome" },
              newLabel: "Novo Departamento",
            },
          },
        },
        {
          id: "cargos-list",
          label: "Cargos",
          path: "cargo",
          icon: "badge",
          screen: {
            kind: "cadastro",
            resource: "cargos",
            title: "Cargos",
            description: "Cargos e funções da empresa",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, maxLength: 100, fullWidth: true },
            ],
            overrides: {
              hiddenColumns: ["createdAt", "updatedAt"],
              columnLabels: { id: "ID", nome: "Nome" },
              newLabel: "Novo Cargo",
            },
          },
        },
      ],
    },


  ],
}
