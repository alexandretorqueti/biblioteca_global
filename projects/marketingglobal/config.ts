/**
 * Config BASE versionada do projeto `marketingglobal` — Marketing Global
 * (subtarefa 4 da tarefa macro "Modelo de dados, spec CRUD e provisionamento",
 * plano geracoes_projeto #11, posição 1/14).
 *
 * Fonte de verdade das telas: ./docs/ESPEC-CRUD.md (16 entidades — a 16ª,
 * `api_keys`, sem tela: gestão pelo módulo dedicado /api/apikeys; menus e
 * máscaras); fonte do modelo: ./schema.ts. Padrão operacional:
 * projects/vitrine-ia-loja-de-atendentes-virtuais/config.ts — grupos
 * explícitos com telas, fields com label/type/required, defaultOrderBy e
 * insertable/editable; `montarConfigInicial` (packages/schema-tools) atua
 * apenas como FALLBACK: injeta a tela sistêmica de Usuários (PoC §8) e gera
 * telas de tabelas ainda não referenciadas quando o schema crescer — nada
 * disso substitui as telas escritas abaixo.
 *
 * Nomes de campo = PROPRIEDADE TS do schema (camelCase), o contrato das
 * linhas retornadas pelo CRUD genérico e aceito no body via normalizarChaves
 * (mesma regra da vitrine e de projects/sistema-adm-global).
 *
 * Decisões (ESPEC-CRUD):
 * - Grupos (8): Dashboard e Analytics são grupos custom — telas custom NÃO
 *   entram nesta subtarefa (ficam em `items: []`; plano #11 as materializa em
 *   subtarefas próprias). Planejamento (Campanhas, Briefs, Séries), Produção
 *   (Jobs, Peças), Biblioteca (Assets), Publicação (Canais, Contas,
 *   Publicações + Agenda custom), Configurações (Agentes, Provedores & Modelos,
 *   Parâmetros &
 *   Brand Kit), Governança (Orçamentos, Auditoria).
 * - `comentarios_peca` NÃO tem item de menu: é tela child de Peças via
 *   `childRoutes` com `filterField: "pecaId"` (15 telas no total).
 * - `audit_log` é SOMENTE LEITURA: todos os campos com insertable/editable
 *   false (nenhum formulário de criação/edição) e nenhuma ação de exclusão
 *   declarada — a grade apenas lista (REQ-D-014). A recisão de escrita/DELETE
 *   no backend pertence ao escopo da API (escopo do projeto), espelhando o
 *   padrão "config no front + rejeição no body" de
 *   apps/api/src/modules/crud/escopo/gestao-tarefas-global.escopo.ts.
 * - Segredos só como PONTEIRO do cofre: `credencialRef` (contas) e
 *   `chaveRef` (provedores_modelos) nunca entram em formulário de
 *   criação/edição (insertable/editable false); a grade genérica exibe o
 *   ponteiro com helperText de esclarecimento (REQ-D-010, REQ-D-004). Nas
 *   telas custom que manuseiam segredo (Contas, Provedores & Modelos) nem o
 *   ponteiro é renderizado: a coluna mostra metadados do cofre
 *   (definida — vN · data), obtidos por endpoint dedicado, nunca o valor.
 *   Provedores & Modelos segue o precedente Kanban/Jobs: a tela custom com
 *   fluxo de chave coexiste com a declaração cadastro de referência
 *   (`provedores_modelos_cadastro`), que preserva campos/máscaras do CRUD
 *   genérico (money/BRL/pt-BR em custoUnitarioCentavos). Agentes segue o
 *   mesmo precedente (`agentes_config_cadastro`): a tela custom restringe o
 *   seletor de modelo default aos ativos e traduz o 409 de agenteId único em
 *   mensagem clara. Briefs segue o precedente com a seção "Agente e modelos
 *   por etapa" (FR-01.2, subtarefa 6): tela custom + declaração
 *   `briefs_cadastro` de referência; o form grava `modeloOverrides` no shape
 *   lido pelos pipelines e o especialista mantém o JSON cru sincronizado.
 * - Campos de fluxo (transições por telas custom/orquestrador, NÃO pelo
 *   CRUD): briefs.status, jobs.status e demais colunas do orquestrador
 *   (provider/modelo/promptFinal/custoReal/attempt/rev/logs/inicio/fim/
 *   tokensUsados/duracaoSegundos), pecas.status (só kanban/aprovação),
 *   publicacoes.status/tentativas/urlPublicada/shortlink/shortCode/métricas,
 *   contas.statusCredencial/verificadoEm, orcamentos.gastoAtual — todos com
 *   insertable/editable false (a máquina de estados nunca é editável pelo
 *   painel).
 * - Enums de status/objetivo/formato com VALORES EXATOS da spec §9/§10
 *   (options abaixo espelham o mysqlEnum do schema.ts; labels apenas
 *   humanizados).
 * - Money BRL pt-BR nos campos de centavos: custoEstimadoCentavos,
 *   custoRealCentavos, limiteCentavos, gastoAtualCentavos e
 *   custoUnitarioCentavos usam type "money" + currency "BRL" +
 *   currencyLocale "pt-BR"; as colunas armazenam CENTAVOS (inteiro —
 *   convenção `*_centavos` do schema), informado no helperText.
 * - `pecas.autoPublishAllowed` é switch com trueLabel "Liberada" /
 *   falseLabel "Bloqueada" e default false (REQ-D-006).
 * - `jobs` com defaultOrderBy inicio:desc (mais recentes primeiro).
 * - `prazo` (briefs) e `agendadoPara` (publicacoes): a regra minDate
 *   hoje/agora é dinâmica e a config é serializável (sem funções) — marcada
 *   como anotação/helper no campo; validação dura pertence às telas custom
 *   do fluxo (transições NÃO entram nesta subtarefa).
 * - Required da spec: nome/utmCampaign (campanhas); titulo/tema/objetivo/
 *   formato (briefs); temaMestre/nBriefs com min 2 max 50 (series);
 *   briefId/formato/status (pecas); pecaId/autor/texto (comentarios_peca);
 *   label/canalTipo (contas); tipo/nome (canais); nome/agenteId
 *   (agentes_config); limite (orcamentos); pecaId/canalId (publicacoes);
 *   url (assets); chave (configuracoes); semanaIso (orcamentos);
 *   agendadoPara opcional.
 * - Único (dedup) de assets.hash, orcamentos.semanaIso,
 *   agentes_config.agenteId, configuracoes.chave e publicacoes.shortCode é
 *   garantido pelo backend (índice único no schema); helperText orienta o
 *   operador.
 * - SYNC DE CONFIG (regra das duas fontes): esta config é a fonte;
 *   projects/marketingglobal/config.json é a SERIALIZAÇÃO versionada
 *   (precedente projects/sistema-adm-global/config.json) para materialização
 *   em core.projetos.config — regenerate o JSON sempre que editar este
 *   arquivo (nunca edite os dois à mão separadamente).
 * - Ícones restritos ao mapa resolveIcon() do front (packages/ui/src/
 *   icons.tsx: dashboard, home, people, groups, accounts, documentacao,
 *   description, folder, grid, table, list, viewlist, settings).
 */
import {
  geradorSistemaConfigSchema,
  type CadastroScreenConfig,
  type GeradorSistemaConfig,
} from "@biblioteca-global/shared"

/** Enums da ESPEC-CRUD §9/§10 — valores exatos; labels só humanizados. */
const OBJETIVOS = [
  { label: "Atrair", value: "atrair" },
  { label: "Vender", value: "vender" },
  { label: "Provar", value: "provar" },
  { label: "Educar", value: "educar" },
]

const FORMATOS = [
  { label: "Arte", value: "arte" },
  { label: "Vídeo 30s", value: "video_30s" },
  { label: "Vídeo 60s", value: "video_60s" },
  { label: "Short", value: "short" },
  { label: "Carrossel", value: "carrossel" },
]

const STATUS_BRIEF = [
  { label: "Rascunho", value: "rascunho" },
  { label: "Aprovado (geração)", value: "aprovado_geracao" },
  { label: "Em produção", value: "em_producao" },
  { label: "Concluído", value: "concluido" },
  { label: "Cancelado", value: "cancelado" },
]

const STATUS_SERIE = [
  { label: "Rascunho", value: "rascunho" },
  { label: "Gerada", value: "gerada" },
  { label: "Concluída", value: "concluida" },
]

const TIPOS_JOB = [
  { label: "Roteiro", value: "roteiro" },
  { label: "Imagem", value: "imagem" },
  { label: "TTS", value: "tts" },
  { label: "Render", value: "render" },
  { label: "Montagem", value: "montagem" },
  { label: "Verificação", value: "verificacao" },
]

const STATUS_JOB = [
  { label: "Fila", value: "fila" },
  { label: "Gerando", value: "gerando" },
  { label: "Pronto", value: "pronto" },
  { label: "Falho", value: "falho" },
  { label: "Cancelado", value: "cancelado" },
]

const STATUS_PECA = [
  { label: "Fila", value: "fila" },
  { label: "Gerando", value: "gerando" },
  { label: "Pronta", value: "pronta" },
  { label: "Em revisão", value: "em_revisao" },
  { label: "Aprovada", value: "aprovada" },
  { label: "Agendada", value: "agendada" },
  { label: "Publicando", value: "publicando" },
  { label: "Publicada", value: "publicada" },
  { label: "Analisando", value: "analisando" },
  { label: "Falho", value: "falho" },
  { label: "Falha de publicação", value: "falha_publish" },
  { label: "Cancelado", value: "cancelado" },
]

const TIPOS_ASSET = [
  { label: "Imagem", value: "imagem" },
  { label: "Vídeo", value: "video" },
  { label: "Áudio", value: "audio" },
  { label: "Roteiro", value: "roteiro" },
  { label: "Slide HTML", value: "slide_html" },
  { label: "Outro", value: "outro" },
]

const ORIGENS_ASSET = [
  { label: "Job", value: "job" },
  { label: "Upload", value: "upload" },
]

const TIPOS_CANAL = [
  { label: "YouTube", value: "youtube" },
  { label: "Instagram", value: "instagram" },
  { label: "TikTok", value: "tiktok" },
  { label: "LinkedIn", value: "linkedin" },
]

const STATUS_PUBLICACAO = [
  { label: "Agendada", value: "agendada" },
  { label: "Publicando", value: "publicando" },
  { label: "Publicada", value: "publicada" },
  { label: "Falha de publicação", value: "falha_publish" },
  { label: "Manual pendente", value: "manual_pendente" },
  { label: "Cancelada", value: "cancelada" },
]

const TIPOS_PROVEDOR = [
  { label: "LLM", value: "llm" },
  { label: "Imagem", value: "image" },
  { label: "Vídeo", value: "video" },
  { label: "TTS", value: "tts" },
]

const configBase: GeradorSistemaConfig = {
  app: { name: "Marketing Global", logo: "grid" },
  groups: [
    // ========================================================================
    // GRUPO: Dashboard (custom — ESPEC-CRUD: sem itens de CRUD aqui por
    // definição). Path raiz: o shell abre em `groups[0].items[0].path`
    // (GeradorSistema `firstPath`) e o zod de rota exige path não vazio
    // (`z.string().min(1)`) — por isso a tela raiz é o PRIMEIRO ITEM do
    // PRIMEIRO GRUPO: `/app` cai direto no dashboard (macro #11, subtarefa 5).
    // ========================================================================
    {
      id: "dashboard",
      label: "Dashboard",
      items: [
        {
          id: "dashboard",
          label: "Dashboard",
          path: "dashboard",
          icon: "dashboard",
          screen: { kind: "custom", componentId: "marketingglobal-dashboard" },
        },
      ],
    },

    // ========================================================================
    // GRUPO: Planejamento — Campanhas, Briefs, Séries
    // ========================================================================
    {
      id: "planejamento",
      label: "Planejamento",
      items: [
        {
          id: "campanhas",
          label: "Campanhas",
          path: "campanhas",
          icon: "folder",
          screen: {
            kind: "cadastro",
            resource: "campanhas",
            title: "Campanhas",
            description: "Campanhas de marketing (agrupam briefs e assets; carregam UTM)",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, fullWidth: true },
              {
                name: "utmCampaign",
                label: "Campanha UTM",
                type: "text",
                required: true,
                helperText: "Valor do parâmetro utm_campaign aplicado aos links",
              },
              { name: "ativo", label: "Ativa", type: "switch", required: false, defaultValue: true },
            ],
            overrides: {
              columnLabels: { id: "ID", utmCampaign: "UTM" },
              newLabel: "Nova campanha",
            },
          },
        },
        {
          // Briefs com seção "Agente e modelos por etapa" (macro #11, subtarefa 6,
          // FR-01.2): tela custom (precedente Provedores/Agentes) porque a grade
          // genérica expõe `modeloOverrides` apenas como textarea de JSON cru —
          // sem seletores por etapa restritos aos provedores/modelos ATIVOS do
          // tipo correspondente (llm/image/video/tts). A tela grava o contrato
          // exato já lido pelos pipelines (`modeloOverrides.<roteiro|imagem|
          // video|tts> = { providerId, modelo?, prompt? }`, preservando chaves
          // estranhas como `referencias[]`) e mantém modo especialista (JSON cru)
          // sincronizado; a precedência de resolução (modeloOverrides > default
          // do agente > 1ª ativa) é do orquestrador e não muda aqui. `status`
          // nunca sai do corpo (transições pelo fluxo de aprovação). Registro
          // via screens/registry.ts.
          id: "briefs",
          label: "Briefs",
          path: "briefs",
          icon: "description",
          screen: { kind: "custom", componentId: "marketingglobal-briefs" },
        },
        {
          // Referência de cadastro genérico de briefs (precedente Provedores/
          // Agentes): a declaração cadastro permanece na config como fonte de
          // verdade dos campos/máscaras do CRUD — titulo/tema/objetivo/formato
          // required, agenteId multipleChoice de agentes_config, modeloOverrides
          // json cru e status insertable/editable false. A experiência com
          // seletor por etapa vive na tela custom acima.
          id: "briefs_cadastro",
          label: "Briefs (cadastro)",
          path: "briefs_cadastro",
          icon: "list",
          screen: {
            kind: "cadastro",
            resource: "briefs",
            title: "Briefs",
            description: "Briefs de criação — unidade de trabalho aprovada para geração",
            fields: [
              { name: "titulo", label: "Título", type: "text", required: true, fullWidth: true },
              { name: "tema", label: "Tema", type: "text", required: true, fullWidth: true },
              { name: "objetivo", label: "Objetivo", type: "select", required: true, options: OBJETIVOS },
              { name: "formato", label: "Formato", type: "select", required: true, options: FORMATOS },
              {
                name: "campanhaId",
                label: "Campanha",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "campanhas", idField: "id", displayField: "nome" },
                helperText: "Selecione a campanha vinculada",
              },
              {
                name: "canalId",
                label: "Canal",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "canais", idField: "id", displayField: "nome" },
                helperText: "Canal de destino pretendido",
              },
              {
                name: "prazo",
                label: "Prazo",
                type: "date",
                required: false,
                // Regra "minDate hoje" é dinâmica; a config serializável não
                // carrega funções — validação dura no fluxo custom (plano #11).
                helperText: "Data mínima: hoje",
              },
              {
                name: "agenteId",
                label: "Agente",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "agentes_config", idField: "id", displayField: "nome" },
                helperText: "Agente executor do brief",
              },
              {
                name: "modeloOverrides",
                label: "Substituições de modelo",
                type: "json",
                required: false,
                helperText: "JSON com substituições de modelo/prompt para este brief",
              },
              {
                // Transições SOMENTE pelo fluxo de aprovação (backend).
                name: "status",
                label: "Status",
                type: "select",
                required: false,
                insertable: false,
                editable: false,
                options: STATUS_BRIEF,
                helperText: "Transições somente pelo fluxo de aprovação (backend)",
              },
              { name: "observacoes", label: "Observações", type: "textarea", required: false, fullWidth: true },
              { name: "criadoPor", label: "Criado por", type: "text", required: false },
            ],
            overrides: {
              columnLabels: { id: "ID", campanhaId: "Campanha", canalId: "Canal", criadoPor: "Criado por" },
              newLabel: "Novo brief",
            },
          },
        },
        {
          // F-UI-3 (tarefa mg-fui3-tela-solicitar-web-20261215, subtarefa 2):
          // tela custom "Nova solicitação" — cria o brief via CRUD com status
          // rascunho (status NUNCA sai do corpo; transições só pelo fluxo de
          // aprovação, UC-10), mostra a estimativa de custo (POST
          // /geracao/estimativa) + situação UC-09 (GET /geracao/orcamento)
          // ANTES de qualquer enfileiramento e acompanha jobs/peças/custo via
          // GET /geracao/status?briefId=. Campos obrigatórios espelham a
          // declaração briefs_cadastro acima (required da spec). Registro via
          // screens/registry.ts (componentId marketingglobal-solicitacao) —
          // sem edição de core no apps/web.
          id: "solicitacao",
          label: "Solicitação",
          path: "solicitacao",
          icon: "description",
          screen: { kind: "custom", componentId: "marketingglobal-solicitacao" },
        },
        {
          id: "series",
          label: "Séries",
          path: "series",
          icon: "viewlist",
          screen: {
            kind: "cadastro",
            resource: "series",
            title: "Séries",
            description: "Séries de briefs derivadas de um tema mestre (geração em cadeia)",
            fields: [
              { name: "temaMestre", label: "Tema mestre", type: "text", required: true, fullWidth: true },
              {
                name: "nBriefs",
                label: "Nº de briefs",
                type: "number",
                required: true,
                min: 2,
                max: 50,
                helperText: "Entre 2 e 50 briefs por série",
              },
              {
                name: "briefOrigemId",
                label: "Brief de origem",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "briefs", idField: "id", displayField: "titulo" },
              },
              { name: "status", label: "Status", type: "select", required: false, options: STATUS_SERIE },
            ],
            overrides: {
              columnLabels: { id: "ID", temaMestre: "Tema mestre", nBriefs: "Briefs", briefOrigemId: "Origem" },
              newLabel: "Nova série",
            },
          },
        },
      ],
    },

    // ========================================================================
    // GRUPO: Produção — Jobs (orchestrador), Peças (com Comentários como
    // tela child via childRoutes)
    // ========================================================================
    {
      id: "producao",
      label: "Produção",
      items: [
        {
          id: "kanban",
          label: "Kanban",
          path: "producao",
          icon: "viewlist",
          screen: { kind: "custom", componentId: "marketingglobal-producao" },
        },
        {
          id: "jobs",
          label: "Jobs",
          path: "jobs",
          icon: "list",
          screen: {
            kind: "cadastro",
            resource: "jobs",
            title: "Jobs",
            description: "Jobs de geração — progresso e resultados escritas pelo orquestrador (a UI acompanha)",
            fields: [
              {
                name: "briefId",
                label: "Brief",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "briefs", idField: "id", displayField: "titulo" },
              },
              { name: "tipo", label: "Tipo", type: "select", required: false, options: TIPOS_JOB },
              {
                name: "provider",
                label: "Provedor",
                type: "text",
                required: false,
                insertable: false,
                editable: false,
                helperText: "Definido pelo orquestrador",
              },
              {
                name: "modelo",
                label: "Modelo",
                type: "text",
                required: false,
                insertable: false,
                editable: false,
                helperText: "Definido pelo orquestrador",
              },
              { name: "prompt", label: "Prompt", type: "textarea", required: false, fullWidth: true },
              {
                name: "promptFinal",
                label: "Prompt final",
                type: "textarea",
                required: false,
                fullWidth: true,
                insertable: false,
                editable: false,
                helperText: "Prompt efetivo montado pelo orquestrador",
              },
              {
                name: "custoEstimadoCentavos",
                label: "Custo estimado",
                type: "money",
                required: false,
                currency: "BRL",
                currencyLocale: "pt-BR",
                helperText: "Valor em centavos de BRL (coluna inteira)",
              },
              {
                name: "custoRealCentavos",
                label: "Custo real",
                type: "money",
                required: false,
                currency: "BRL",
                currencyLocale: "pt-BR",
                insertable: false,
                editable: false,
                helperText: "Apurado pelo orquestrador ao concluir o job — valores em centavos de BRL",
              },
              {
                // Escrita via orquestrador — o painel não transiciona status.
                name: "status",
                label: "Status",
                type: "select",
                required: false,
                insertable: false,
                editable: false,
                options: STATUS_JOB,
                helperText: "Escrita via orquestrador",
              },
              { name: "attempt", label: "Tentativa", type: "number", required: false, insertable: false, editable: false },
              { name: "rev", label: "Revisão", type: "number", required: false, insertable: false, editable: false },
              {
                name: "logs",
                label: "Logs",
                type: "json",
                required: false,
                insertable: false,
                editable: false,
                helperText: "JSON de log da execução",
              },
              { name: "inicio", label: "Início", type: "date", required: false, insertable: false, editable: false },
              { name: "fim", label: "Fim", type: "date", required: false, insertable: false, editable: false },
              { name: "tokensUsados", label: "Tokens usados", type: "number", required: false, insertable: false, editable: false },
              { name: "duracaoSegundos", label: "Duração (segundos)", type: "number", required: false, insertable: false, editable: false },
            ],
            // ESPEC-CRUD: jobs ordenam por início decrescente (mais recentes primeiro).
            defaultOrderBy: [{ campo: "inicio", direction: "desc" }],
            overrides: {
              columnLabels: {
                id: "ID",
                briefId: "Brief",
                custoEstimadoCentavos: "Custo estimado",
                custoRealCentavos: "Custo real",
                tokensUsados: "Tokens",
                duracaoSegundos: "Duração (s)",
              },
              newLabel: "Novo job",
            },
          },
        },
        {
          id: "pecas",
          label: "Peças",
          path: "pecas",
          icon: "grid",
          screen: {
            kind: "cadastro",
            resource: "pecas",
            title: "Peças",
            description: "Peças geradas (revisáveis por rev) — status transita só pelo kanban/aprovação",
            fields: [
              {
                name: "briefId",
                label: "Brief",
                type: "multipleChoice",
                required: true,
                multipleChoice: { resource: "briefs", idField: "id", displayField: "titulo" },
              },
              {
                name: "rev",
                label: "Revisão",
                type: "number",
                required: false,
                defaultValue: 1,
                helperText: "Versão da peça (inicia em 1)",
              },
              { name: "formato", label: "Formato", type: "select", required: true, options: FORMATOS },
              {
                // Exigida pela spec, mas SOMENTE o kanban/aprovação transiciona.
                name: "status",
                label: "Status",
                type: "select",
                required: true,
                insertable: false,
                editable: false,
                options: STATUS_PECA,
                helperText: "Transições somente pelo kanban/aprovação",
              },
              {
                name: "canalId",
                label: "Canal",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "canais", idField: "id", displayField: "nome" },
              },
              { name: "artefinalUrl", label: "URL da arte final", type: "text", required: false, fullWidth: true },
              { name: "thumbnailUrl", label: "URL da thumbnail", type: "text", required: false, fullWidth: true },
              {
                name: "metadados",
                label: "Metadados",
                type: "json",
                required: false,
                helperText: "JSON livre de metadados técnicos",
              },
              {
                name: "autoPublishAllowed",
                label: "Liberada para publish automático",
                type: "switch",
                required: false,
                defaultValue: false,
                trueLabel: "Liberada",
                falseLabel: "Bloqueada",
                helperText: "Liberada = pode ser publicada sem revisão manual; padrão Bloqueada",
              },
              {
                name: "pecaOrigemId",
                label: "Peça de origem",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "pecas", idField: "id", displayField: "id" },
                helperText: "Versão anterior da mesma peça",
              },
              { name: "duracaoSegundos", label: "Duração (segundos)", type: "number", required: false },
            ],
            // Comentários de Peça: tela CHILD de Peças (ESPEC-CRUD — sem item
            // de menu próprio). Navega filtrando comentarios_peca.pecaId.
            childRoutes: [
              {
                id: "comentarios_peca",
                label: "Comentários",
                icon: "groups",
                targetResource: "comentarios_peca",
                filterField: "pecaId",
                title: "Comentários da peça",
                fields: [
                  {
                    name: "pecaId",
                    label: "Peça",
                    type: "multipleChoice",
                    required: true,
                    multipleChoice: { resource: "pecas", idField: "id", displayField: "id" },
                  },
                  { name: "autor", label: "Autor", type: "text", required: true },
                  { name: "texto", label: "Comentário", type: "textarea", required: true, fullWidth: true },
                  {
                    name: "criadoEm",
                    label: "Criado em",
                    type: "date",
                    required: false,
                    insertable: false,
                    editable: false,
                  },
                ],
                overrides: {
                  columnLabels: { id: "ID", pecaId: "Peça", criadoEm: "Criado em" },
                  newLabel: "Novo comentário",
                },
              },
            ],
            overrides: {
              columnLabels: {
                id: "ID",
                briefId: "Brief",
                artefinalUrl: "Arte final",
                thumbnailUrl: "Thumbnail",
                autoPublishAllowed: "Auto-publish",
                pecaOrigemId: "Origem",
                duracaoSegundos: "Duração (s)",
              },
              newLabel: "Nova peça",
            },
          },
        },
        {
          // Gate humano UC-03 (macro #11, subtarefa 6): aprovação em lote,
          // recusa com comentário → rev+1, auto-publish admin-only com dupla
          // confirmação. Tela custom — o componentId resolve no registry de
          // telas custom do front (screens/registry.ts), sem editar core.
          id: "aprovacao",
          label: "Aprovação",
          path: "aprovacao",
          icon: "accounts",
          screen: { kind: "custom", componentId: "marketingglobal-aprovacao" },
        },
      ],
    },

    // ========================================================================
    // GRUPO: Biblioteca — Assets
    // ========================================================================
    {
      id: "biblioteca",
      label: "Biblioteca",
      items: [
        {
          id: "assets",
          label: "Assets",
          path: "assets",
          icon: "folder",
          // Biblioteca pesquisável (macro #11, subtarefa 5 — REQ-F-033/034/035):
          // busca facetada, "usar como referência", remix com cadeia e
          // exclusão bloqueada para asset de peça publicada vivem na
          // BibliotecaScreen (precedente Contas/Agenda/Aprovação). Os campos
          // de cadastro originais foram preservados abaixo em
          // `assetsTelaCadastroReferencia` — continuam sendo a referência de
          // campos do modal "Novo asset" e do CRUD genérico.
          screen: { kind: "custom", componentId: "marketingglobal-biblioteca" },
        },
      ],
    },

    // ========================================================================
    // GRUPO: Publicação — Canais, Contas, Publicações
    // ========================================================================
    {
      id: "publicacao",
      label: "Publicação",
      items: [
        {
          id: "canais",
          label: "Canais",
          path: "canais",
          icon: "grid",
          screen: {
            kind: "cadastro",
            resource: "canais",
            title: "Canais",
            description: "Canais de destino de publicação (vínculo canal↔conta)",
            fields: [
              { name: "tipo", label: "Tipo", type: "select", required: true, options: TIPOS_CANAL },
              { name: "nome", label: "Nome", type: "text", required: true, fullWidth: true },
              {
                name: "contaId",
                label: "Conta",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "contas", idField: "id", displayField: "label" },
                helperText: "Conta de publicação vinculada",
              },
              {
                name: "janelaPadrao",
                label: "Janela padrão",
                type: "text",
                required: false,
                helperText: "Faixa/horário padrão de publicação",
              },
              { name: "canalPadrao", label: "Canal padrão", type: "switch", required: false },
            ],
            overrides: {
              columnLabels: { id: "ID", contaId: "Conta", janelaPadrao: "Janela", canalPadrao: "Padrão" },
              newLabel: "Novo canal",
            },
          },
        },
        {
          // Contas sobre o cofre (macro #11, subtarefa 5): tela custom porque o
          // fluxo Conectar→Testar→Desconectar manuseia credencial — o segredo
          // existe por um instante no POST /api/contas/:id/conectar e nunca é
          // renderizado, persistido em estado após a resposta ou exposto pelo
          // CRUD (credencialRef aparece só como "no cofre"). Registro via
          // screens/registry.ts, sem tocar o core. Multi-conta por tipo é
          // natural: a lista não filtra tipo (duas contas YouTube coexistem).
          id: "contas",
          label: "Contas",
          path: "contas",
          icon: "accounts",
          screen: { kind: "custom", componentId: "marketingglobal-contas" },
        },
        {
          id: "publicacoes",
          label: "Publicações",
          path: "publicacoes",
          icon: "viewlist",
          screen: {
            kind: "cadastro",
            resource: "publicacoes",
            title: "Publicações",
            description: "Publicações agendadas/realizadas — métricas de shortlink retornam aqui",
            fields: [
              {
                name: "pecaId",
                label: "Peça",
                type: "multipleChoice",
                required: true,
                multipleChoice: { resource: "pecas", idField: "id", displayField: "id" },
              },
              {
                name: "canalId",
                label: "Canal",
                type: "multipleChoice",
                required: true,
                multipleChoice: { resource: "canais", idField: "id", displayField: "nome" },
              },
              {
                name: "agendadoPara",
                label: "Agendado para",
                type: "date",
                required: false,
                // Regra "minDate agora" é dinâmica; a config serializável não
                // carrega funções — validação dura no fluxo de agendamento.
                helperText: "Data mínima: agora (somente peça aprovada pode ser agendada)",
              },
              { name: "tentativas", label: "Tentativas", type: "number", required: false, insertable: false, editable: false },
              {
                name: "status",
                label: "Status",
                type: "select",
                required: false,
                insertable: false,
                editable: false,
                options: STATUS_PUBLICACAO,
                helperText: "Somente peça aprovada agenda; transições pelo fluxo",
              },
              { name: "urlPublicada", label: "URL publicada", type: "text", required: false, fullWidth: true, insertable: false, editable: false },
              { name: "shortlink", label: "Shortlink", type: "text", required: false, insertable: false, editable: false },
              {
                name: "shortCode",
                label: "Short code",
                type: "text",
                required: false,
                insertable: false,
                editable: false,
                helperText: "Código único do shortlink (rastreamento)",
              },
              { name: "cliques", label: "Cliques", type: "number", required: false, insertable: false, editable: false },
              { name: "contatos", label: "Contatos", type: "number", required: false, insertable: false, editable: false },
              { name: "metrics", label: "Métricas", type: "json", required: false, insertable: false, editable: false, helperText: "JSON de métricas de retorno" },
            ],
            overrides: {
              columnLabels: {
                id: "ID",
                pecaId: "Peça",
                canalId: "Canal",
                agendadoPara: "Agendado para",
                urlPublicada: "URL",
                shortCode: "Short code",
              },
              newLabel: "Nova publicação",
            },
          },
        },
        {
          // UC-04: calendário mês/semana, reagendar, ManualPack e marcar
          // publicado (subtarefa 6 — tela custom, nunca CRUD direto).
          id: "agenda",
          label: "Agenda",
          path: "agenda",
          icon: "list",
          screen: { kind: "custom", componentId: "marketingglobal-agenda" },
        },
      ],
    },

    // ========================================================================
    // GRUPO: Analytics (custom — telas do plano #11 em subtarefa própria)
    // ========================================================================
    {
      id: "analytics",
      label: "Analytics",
      items: [],
    },

    // ========================================================================
    // GRUPO: Configurações — Agentes, Provedores & Modelos, Parâmetros &
    // Brand Kit
    // ========================================================================
    {
      id: "configuracoes",
      label: "Configurações",
      items: [
        {
          // Agentes com modelo default (macro #11, subtarefa 4): tela custom
          // (padrão Provedores/Contas) porque a grade genérica não restringe o
          // multipleChoice de `modeloDefaultId` aos provedores/modelos ATIVOS
          // nem traduz o 409 de `agentes_config_agente_id_unico` em mensagem
          // clara sobre `agenteId`. A tela grava as mesmas colunas do CRUD
          // genérico e o default alterado aqui vale para novos briefs sem
          // override (precedência do orquestrador: modeloOverrides >
          // agentes_config.modeloDefaultId > 1ª linha ativa do catálogo).
          // Registro via screens/registry.ts.
          id: "agentes_config",
          label: "Agentes",
          path: "agentes_config",
          icon: "people",
          screen: { kind: "custom", componentId: "marketingglobal-agentes" },
        },
        {
          // Referência de cadastro genérico de agentes_config (precedente
          // Provedores/Kanban): a declaração cadastro permanece na config como
          // fonte de verdade dos campos/máscaras do CRUD — nome/agenteId
          // required, agenteId único (helperText) e modeloDefaultId
          // multipleChoice de provedores_modelos. A experiência com seletor
          // restrito a ativos vive na tela custom acima.
          id: "agentes_config_cadastro",
          label: "Agentes (cadastro)",
          path: "agentes_cadastro",
          icon: "list",
          screen: {
            kind: "cadastro",
            resource: "agentes_config",
            title: "Agentes",
            description: "Agentes executores cadastrados na plataforma",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, fullWidth: true },
              {
                name: "agenteId",
                label: "ID do agente",
                type: "text",
                required: true,
                helperText: "Identificador externo único (ex.: slug no motor)",
              },
              {
                name: "modeloDefaultId",
                label: "Modelo padrão",
                type: "multipleChoice",
                required: false,
                multipleChoice: { resource: "provedores_modelos", idField: "id", displayField: "nome" },
                helperText: "Provedor/modelo default do agente",
              },
              { name: "ativo", label: "Ativo", type: "switch", required: false },
            ],
            overrides: {
              columnLabels: { id: "ID", agenteId: "ID externo", modeloDefaultId: "Modelo padrão" },
              newLabel: "Novo agente",
            },
          },
        },
        {
          // Provedores & Modelos com fluxo de chave via cofre (macro #11,
          // subtarefa 3): tela custom (padrão Contas) porque a grade genérica
          // não suporta row-action com entrada write-only nem coluna remota —
          // o status da chave vem do endpoint de metadados
          // GET /api/cofre/provedores/:id/chave, nunca da linha. A chave é
          // gravada só por POST /api/cofre/segredos (input type=password,
          // nunca repopulado/re-buscado); `chaveRef` (insertable/editable
          // false no schema) não aparece no formulário nem na grade — só
          // metadados (definida — vN · data). Registro via screens/registry.ts.
          id: "provedores_modelos",
          label: "Provedores & Modelos",
          path: "provedores_modelos",
          icon: "settings",
          screen: { kind: "custom", componentId: "marketingglobal-provedores" },
        },
        {
          // Referência de cadastro genérico de provedores_modelos (precedente
          // Kanban/Jobs do grupo Produção): a declaração cadastro permanece
          // na config como fonte de verdade dos campos/máscaras do CRUD —
          // custoUnitarioCentavos money/BRL/pt-BR e chaveRef insertable/
          // editable false (REQ-D-004/REQ-D-010). A experiência com fluxo de
          // chave via cofre vive na tela custom acima; nesta grade genérica o
          // ponteiro aparece com helperText, nunca o valor da chave.
          id: "provedores_modelos_cadastro",
          label: "Provedores (cadastro)",
          path: "provedores_cadastro",
          icon: "list",
          screen: {
            kind: "cadastro",
            resource: "provedores_modelos",
            title: "Provedores & Modelos",
            description: "Provedores/modelos de geração — a chave de API cifrada vive fora do formulário (cofre)",
            fields: [
              { name: "nome", label: "Nome", type: "text", required: true, fullWidth: true },
              { name: "tipo", label: "Tipo", type: "select", required: false, options: TIPOS_PROVEDOR },
              { name: "endpoint", label: "Endpoint", type: "text", required: false, fullWidth: true },
              { name: "ativo", label: "Ativo", type: "switch", required: false },
              {
                name: "custoUnitarioCentavos",
                label: "Custo unitário",
                type: "money",
                required: false,
                currency: "BRL",
                currencyLocale: "pt-BR",
                helperText: "Custo por unidade, em centavos de BRL",
              },
              {
                name: "unidadeCusto",
                label: "Unidade de custo",
                type: "text",
                required: false,
                helperText: "Ex.: token, imagem, segundo",
              },
              {
                // PONTEIRO DO COFRE — a chave cifrada jamais aparece no
                // formulário (REQ-D-004).
                name: "chaveRef",
                label: "Chave no cofre",
                type: "text",
                required: false,
                insertable: false,
                editable: false,
                helperText: "Ponteiro do cofre — a chave cifrada jamais aparece no formulário",
              },
            ],
            overrides: {
              columnLabels: {
                id: "ID",
                custoUnitarioCentavos: "Custo unitário",
                unidadeCusto: "Unidade",
                chaveRef: "Chave (cofre)",
              },
              newLabel: "Novo provedor",
            },
          },
        },
        {
          // Parâmetros & Brand Kit com editores estruturados das chaves canônicas
          // (macro #11, subtarefa 5): tela custom (padrão Provedores/Agentes) porque a
          // grade genérica não garante `valor` gravado como JSON válido nem dá forma a
          // brandkit (paleta hex, fontes, tom), voz_tts_padrao (voz pt-BR default —
          // nunca a voz do fundador) e termos_bloqueados (chips de strings não vazias,
          // com aviso de efeito imediato no validador — resolvedor sem cache em
          // guardrails/termos-bloqueados.ts). A tela grava as mesmas colunas do CRUD
          // genérico; a declaração cadastro de referência abaixo permanece como fonte
          // de verdade dos campos/máscaras. Registro via screens/registry.ts.
          id: "configuracoes",
          label: "Parâmetros & Brand Kit",
          path: "configuracoes",
          icon: "description",
          screen: { kind: "custom", componentId: "marketingglobal-configuracoes" },
        },
        {
          // Referência de cadastro genérico de configuracoes (precedente
          // Provedores/Agentes): chave única (helperText), valor json e descrição.
          // O CRUD genérico segue servindo qualquer chave; a experiência com
          // editores estruturados vive na tela custom acima.
          id: "configuracoes_cadastro",
          label: "Parâmetros (cadastro)",
          path: "configuracoes_cadastro",
          icon: "list",
          screen: {
            kind: "cadastro",
            resource: "configuracoes",
            title: "Parâmetros & Brand Kit",
            description: "Registros chave/valor do sistema (brandkit, voz_tts_padrao, termos_bloqueados, …)",
            fields: [
              {
                name: "chave",
                label: "Chave",
                type: "text",
                required: true,
                helperText: "Única — ex.: brandkit, voz_tts_padrao, termos_bloqueados",
              },
              { name: "valor", label: "Valor", type: "json", required: false, helperText: "JSON livre conforme a chave" },
              { name: "descricao", label: "Descrição", type: "text", required: false, fullWidth: true },
            ],
            overrides: {
              columnLabels: { id: "ID" },
              newLabel: "Nova configuração",
            },
          },
        },
      ],
    },

    // ========================================================================
    // GRUPO: Governança — Orçamentos, Auditoria (somente leitura)
    // ========================================================================
    {
      id: "governanca",
      label: "Governança",
      items: [
        {
          id: "orcamentos",
          label: "Orçamentos",
          path: "orcamentos",
          icon: "table",
          screen: {
            kind: "cadastro",
            resource: "orcamentos",
            title: "Orçamentos",
            description: "Orçamento semanal de geração (limites em centavos de BRL)",
            fields: [
              {
                name: "semanaIso",
                label: "Semana (ISO)",
                type: "text",
                required: true,
                helperText: "Semana no formato ISO (ex.: 2026-W49) — única por registro",
              },
              {
                name: "limiteCentavos",
                label: "Limite semanal",
                type: "money",
                required: true,
                currency: "BRL",
                currencyLocale: "pt-BR",
                helperText: "Valor em centavos de BRL (coluna inteira)",
              },
              {
                name: "gastoAtualCentavos",
                label: "Gasto atual",
                type: "money",
                required: false,
                currency: "BRL",
                currencyLocale: "pt-BR",
                insertable: false,
                editable: false,
                helperText: "Consolidado pelos fluxos de geração — valores em centavos de BRL",
              },
              {
                name: "alertas",
                label: "Alertas",
                type: "json",
                required: false,
                helperText: "JSON de avisos de estouro já emitidos",
              },
              { name: "confirmacaoAdmin", label: "Confirmação do administrador", type: "switch", required: false },
            ],
            overrides: {
              columnLabels: { id: "ID", semanaIso: "Semana", limiteCentavos: "Limite", gastoAtualCentavos: "Gasto atual" },
              newLabel: "Novo orçamento",
            },
          },
        },
        {
          id: "audit_log",
          label: "Auditoria",
          path: "audit_log",
          icon: "documentacao",
          screen: {
            kind: "cadastro",
            resource: "audit_log",
            title: "Auditoria",
            description: "Trilha de auditoria — SOMENTE LEITURA: sem criação, edição ou exclusão pela UI (REQ-D-014)",
            fields: [
              { name: "ator", label: "Ator", type: "text", required: false, insertable: false, editable: false },
              { name: "acao", label: "Ação", type: "text", required: false, insertable: false, editable: false },
              { name: "entidade", label: "Entidade", type: "text", required: false, insertable: false, editable: false },
              { name: "entidadeId", label: "ID da entidade", type: "number", required: false, insertable: false, editable: false },
              {
                name: "payload",
                label: "Payload",
                type: "json",
                required: false,
                insertable: false,
                editable: false,
                helperText: "JSON do evento",
              },
              { name: "em", label: "Data/hora", type: "date", required: false, insertable: false, editable: false },
            ],
            // Somente leitura: nenhum campo entra em formulário (insertable/
            // editable false acima) e nenhuma ação de exclusão é declarada.
            overrides: {
              columnLabels: { id: "ID", entidadeId: "ID entidade", em: "Quando" },
            },
          },
        },
      ],
    },

    // ========================================================================
    // GRUPO: Manual — descrição de cada tela e como usá-la. Tela custom
    // (mesmo padrão de documentacao/taqui): componentId resolve no registry
    // de telas custom do front (projects/marketingglobal/screens/registry.ts).
    // ========================================================================
    {
      id: "manual",
      label: "Manual",
      items: [
        {
          id: "manual",
          label: "Manual",
          path: "manual",
          icon: "menu_book",
          screen: { kind: "custom", componentId: "marketingglobal-manual" },
        },
      ],
    },
  ],
}

/**
 * Validação em runtime da mesma fonte que o registry da web consome.
 * A tela sistêmica de Usuários é injetada pela plataforma (fallback do
 * montarConfigInicial no seed — PoC §8) e, por isso, não pertence aos
 * grupos de negócio deste projeto.
 */
export const config = geradorSistemaConfigSchema.parse(configBase)

/**
 * Referência de campos — tela de cadastro original de `/assets`.
 *
 * A navegação passou a resolver `marketingglobal-biblioteca` (tela custom,
 * macro #11), mas este bloco permanece como fonte declarativa dos campos
 * aceitos pelo CRUD genérico (`POST /:slug/assets` — mesmos nomes da
 * whitelist do back: tipo, url, hash, tags, origem, jobId, pecaOrigemId,
 * tema, campanhaId, assetOrigemId). Se a tela custom for desligada, basta
 * devolver este objeto em `screen:` do item `assets`.
 */
export const assetsTelaCadastroReferencia: CadastroScreenConfig = {
  kind: "cadastro",
  resource: "assets",
  title: "Assets",
  description: "Mídias reutilizáveis (dedup por hash; tags para busca)",
  fields: [
    { name: "tipo", label: "Tipo", type: "select", required: false, options: TIPOS_ASSET },
    { name: "url", label: "URL", type: "text", required: true, fullWidth: true },
    {
      name: "hash",
      label: "Hash",
      type: "text",
      required: false,
      helperText: "Assinatura única do conteúdo (dedup) — não repetir",
    },
    { name: "tags", label: "Tags", type: "json", required: false, helperText: "Lista JSON de tags para busca" },
    { name: "origem", label: "Origem", type: "select", required: false, options: ORIGENS_ASSET },
    {
      name: "jobId",
      label: "Job",
      type: "multipleChoice",
      required: false,
      multipleChoice: { resource: "jobs", idField: "id", displayField: "id" },
    },
    {
      name: "pecaOrigemId",
      label: "Peça de origem",
      type: "multipleChoice",
      required: false,
      multipleChoice: { resource: "pecas", idField: "id", displayField: "id" },
    },
    { name: "tema", label: "Tema", type: "text", required: false },
    {
      name: "campanhaId",
      label: "Campanha",
      type: "multipleChoice",
      required: false,
      multipleChoice: { resource: "campanhas", idField: "id", displayField: "nome" },
    },
    {
      name: "assetOrigemId",
      label: "Asset de origem",
      type: "multipleChoice",
      required: false,
      helperText: "Asset do acervo que originou este remix (cadeia de origem)",
      multipleChoice: { resource: "assets", idField: "id", displayField: "id" },
    },
    {
      name: "criadoEm",
      label: "Criado em",
      type: "date",
      required: false,
      helperText: "Data de entrada no acervo (faceta de busca por data) — preenchido pelo sistema",
      insertable: false,
      editable: false,
    },
  ],
  overrides: {
    columnLabels: {
      id: "ID",
      jobId: "Job",
      pecaOrigemId: "Peça de origem",
      campanhaId: "Campanha",
      assetOrigemId: "Asset de origem",
      criadoEm: "Criado em",
    },
    newLabel: "Novo asset",
  },
}
