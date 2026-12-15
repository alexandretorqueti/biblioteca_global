/**
 * manual-conteudo.ts — conteúdo estruturado do Manual de Uso do Marketing Global.
 *
 * Fonte de verdade: `projects/marketingglobal/config.ts` (labels de menu e
 * campos, idênticos aqui), `projects/marketingglobal/docs/ESPEC-CRUD.md`
 * (validações e regras) e `docs/marketing-global.md` do workspace do projeto
 * (UCs e intenção dos módulos). Este arquivo é só DADOS: a apresentação fica
 * em `ManualScreen.tsx`. Nada de markdown externo nem dependências novas.
 */

/** Campo ou ação relevante da tela, com o label idêntico ao do config.ts. */
export interface ManualCampo {
  /** Label exatamente como aparece no formulário/coluna da tela. */
  label: string
  /** Para que serve e como preencher (inclui quando o campo é só leitura). */
  descricao: string
}

/** Uma entrada por tela do menu que já existe (cadastro ou custom). */
export interface ManualTela {
  /** id do item de menu no config.ts (ex.: "campanhas"). */
  id: string
  /** Rótulo do menu — idêntico ao `label` do config.ts. */
  label: string
  /** Grupo do menu no config.ts (ex.: "Planejamento"). */
  grupo: string
  /** Rota da tela no painel (ex.: "/campanhas"). */
  path: string
  /** Para que serve a tela. */
  objetivo: string
  /** Passo a passo de uso. */
  comoUsar: string[]
  /** Campos e ações principais. */
  campos: ManualCampo[]
  /** Dicas de bastidor de operação. */
  dicas: string[]
}

/** Grupo do menu que ainda não tem tela — nota de estado honesta. */
export interface ManualGrupoEmBreve {
  /** id do grupo no config.ts. */
  id: string
  /** Rótulo do grupo — idêntico ao `label` do config.ts. */
  label: string
  /** O que existe hoje (estado real, sem inventar funcionalidade). */
  estado: string
  /** Intenção documentada em docs/marketing-global.md. */
  intencao: string
}

/** Cabeçalho do manual. */
export const MANUAL_TITULO = "Manual de Uso"

export const MANUAL_RESUMO =
  "O Marketing Global funciona como uma linha de produção de conteúdo: " +
  "ideia entra, peça sai, e tudo que você faz aqui é registrar, acompanhar " +
  "e aprovar. Cada tela deste manual descreve o menu correspondente: para " +
  "que serve, como usar e quais campos importam."

/** Fluxo geral do sistema, na ordem dos grupos do menu que já têm tela. */
export const MANUAL_FLUXO: string[] = [
  "Dashboard: abra o painel e leia o estado da linha — jobs ativos, aprovação pendente, agenda da semana, gasto e contatos gerados.",
  "Planejamento: defina Campanhas, escreva Briefs e agrupe temas vitoriosos em Séries.",
  "Produção: acompanhe a esteira no Kanban e em Jobs, revise as Peças e aprove em lote na Aprovação.",
  "Biblioteca: reutilize Assets (imagem, vídeo, áudio, roteiro, slide).",
  "Publicação: configure Canais e Contas, agende na Agenda (ManualPack) e acompanhe Publicações.",
  "Configurações: mantenha Agentes, Provedores & Modelos e Parâmetros & Brand Kit.",
  "Governança: controle o dinheiro em Orçamentos e a trilha em Auditoria.",
]

/** Regra comum às telas geradas (cadastro); telas custom têm layout próprio. */
export const MANUAL_NOTA_GERAL =
  "Todas as telas de cadastro seguem o mesmo desenho: uma lista paginada com " +
  "o campo \"Filtrar registros...\" no topo, o botão de criação no canto " +
  "(ex.: \"Nova campanha\"), e as ações \"Editar\" e \"Excluir\" na coluna " +
  "Ações de cada linha. Campos marcados como obrigatórios bloqueiam o " +
  "envio do formulário; campos de fluxo (status, custos apurados, logs) " +
  "aparecem preenchidos, mas não são editáveis aqui — quem os escreve é o " +
  "orquestrador ou o fluxo de aprovação. As telas de operação do fluxo " +
  "(Dashboard, Kanban, Aprovação e Agenda) não seguem esse padrão: têm layout " +
  "próprio e cada uma está documentada individualmente abaixo."

// ============================================================================
// TELAS (18 itens de menu do config.ts, na ordem do menu)
// ============================================================================

export const MANUAL_TELAS: ManualTela[] = [
  // ------------------------------------------------------------------ Dashboard
  {
    id: "dashboard",
    label: "Dashboard",
    grupo: "Dashboard",
    path: "/dashboard",
    objetivo:
      "Tela de abertura do painel: visão operacional lida direto das mesmas " +
      "fontes que decidem no sistema — jobs ativos, peças aguardando aprovação, " +
      "agenda da semana, gasto semanal e contatos gerados. Nenhum número é " +
      "recalculado aqui; a tela reproduz o payload da API.",
    comoUsar: [
      "O painel abre no Dashboard (é a primeira tela do menu); a carga acontece uma vez por abertura — o selo diz \"lido do banco nesta abertura\".",
      "Não há atualização automática: clique em \"Atualizar\" no topo para reler todas as fontes.",
      "Bloco \"Jobs ativos\": contagem e lista dos jobs em fila ou rodando (tipo, brief, rev e custo); o progresso completo se vê no kanban.",
      "Bloco \"Aguardando aprovação\": peças Pronta + Em revisão; o botão \"Revisar no kanban\" leva direto ao board — aprovar e recusar acontecem lá ou na tela Aprovação.",
      "Bloco \"Agenda da semana\": peças Agendadas com data, formato e canal — somente leitura; reagendar é na tela Agenda.",
      "Bloco \"Gasto semanal\": semana ISO, gasto, limite e percentual vindos de GET /geracao/orcamento — a mesma fonte do guard-rail; alerta de 80% e bloqueio por esgotamento aparecem aqui.",
      "Bloco \"Contatos gerados\": total canônico e últimos 7 dias vindos de GET /analytics/resumo (cliques do shortlink UTM + ingestão manual).",
    ],
    campos: [
      {
        label: "Atualizar",
        descricao: "Relê tudo (CRUD de jobs, peças, publicações e canais + GET /geracao/orcamento + GET /analytics/resumo). Sem polling.",
      },
      {
        label: "Jobs ativos",
        descricao: "Jobs com status Fila ou Gerando; cada linha traz tipo, job, brief, rev e custo (real, senão estimado).",
      },
      {
        label: "Aguardando aprovação",
        descricao: "Somatório de peças Pronta e Em revisão, com o detalhe \"N prontas · M em revisão\".",
      },
      {
        label: "Revisar no kanban",
        descricao: "Navega para /producao — o board já abre nas colunas Pronta/Em revisão.",
      },
      {
        label: "Agenda da semana",
        descricao: "Peças Agendadas com data/hora da publicação, formato, rev e canal — leitura pura.",
      },
      {
        label: "Gasto semanal",
        descricao: "Gasto, limite, percentual e semana ISO da situação orçamentária; cor da barra segue os estados do guard-rail (alerta 80%, esgotado).",
      },
      {
        label: "Contatos gerados",
        descricao: "Total canônico de contatos e o chip dos últimos 7 dias, no mesmo número que alimenta o ranking e o export CSV.",
      },
    ],
    dicas: [
      "Se um bloco divergir de outra tela, a API está certa: o Dashboard não inventa conta paralela — e erro em uma fonte não esconde as demais.",
      "Sem registros, os blocos dizem que não há (empty state honesto): zero exibido é zero real.",
      "Aprovação em lote não acontece aqui: use a tela Aprovação; o Dashboard só navigationa ao kanban.",
    ],
  },
  // ------------------------------------------------------------------ Planejamento
  {
    id: "campanhas",
    label: "Campanhas",
    grupo: "Planejamento",
    path: "/campanhas",
    objetivo:
      "Agrupar briefs e assets de um mesmo esforço de marketing e carregar o " +
      "valor de utm_campaign usado nos links de rastreamento. É a raiz do funil: " +
      "sem campanha, não existe contabilidade de contatos por origem.",
    comoUsar: [
      "Abra o menu Planejamento › Campanhas.",
      "Clique em \"Nova campanha\".",
      "Preencha \"Nome\" e \"UTM campaign\" — os dois são obrigatórios.",
      "Deixe \"Ativa\" ligada se a campanha aceita trabalho novo; desligue para arquivá-la.",
      "Salve e vincule os briefs a ela pelo campo \"Campanha\" na tela Briefs.",
    ],
    campos: [
      {
        label: "Nome",
        descricao: "Nome de memória da campanha (obrigatório). É o que aparece nas listas.",
      },
      {
        label: "Campanha UTM",
        descricao:
          "Valor exato do parâmetro utm_campaign aplicado aos links curtos da campanha (obrigatório). É este valor que vira contato na calculadora de funil.",
      },
      {
        label: "Ativa",
        descricao: "Chave liga/desliga da campanha. Padrão: ligada.",
      },
    ],
    dicas: [
      "Crie a campanha antes do brief: o vínculo facilita o filtro por origem.",
      "Nunca reaproveite o mesmo \"UTM campaign\" em duas campanhas vivas — os dados de contatos se misturam.",
      "Prefira valores semânticos e estáveis (ex.: \"atendente-julho\"), porque o histórico fica nos links já distribuídos.",
    ],
  },
  {
    id: "briefs",
    label: "Briefs",
    grupo: "Planejamento",
    path: "/briefs",
    objetivo:
      "Registrar a unidade de trabalho da esteira: o pedido de criação aprovado " +
      "para geração. É aqui que nasce toda peça (UC-01).",
    comoUsar: [
      "Abra Planejamento › Briefs e clique em \"Novo brief\".",
      "Preencha \"Título\", \"Tema\", \"Objetivo\" e \"Formato\" (os quatro são obrigatórios).",
      "Vincule \"Campanha\" e \"Canal\" para dar contexto e destino à peça.",
      "Sequencia a execução escolhendo \"Agente\" e, se precisar fugir do padrão, um JSON de \"Overrides de modelo\".",
      "Defina \"Prazo\" (data mínima: hoje) e registre o que couber em \"Observações\".",
      "Salve. O brief entra como rascunho; a transição de \"Status\" acontece pelo fluxo de aprovação no backend, não pelo formulário.",
    ],
    campos: [
      { label: "Título", descricao: "Nome curto do pedido (obrigatório)." },
      { label: "Tema", descricao: "Assunto do conteúdo (obrigatório)." },
      {
        label: "Objetivo",
        descricao: "Finalidade da peça: Atrair, Vender, Provar ou Educar (obrigatório).",
      },
      {
        label: "Formato",
        descricao: "Tipo de entrega: Arte, Vídeo 30s, Vídeo 60s, Short ou Carrossel (obrigatório).",
      },
      { label: "Campanha", descricao: "Seleção da campanha vinculada." },
      { label: "Canal", descricao: "Canal de destino pretendido (seleção)." },
      { label: "Prazo", descricao: "Data-limite; o fluxo valida a regra de data mínima (hoje)." },
      { label: "Agente", descricao: "Agente executor cadastrado em Configurações › Agentes." },
      {
        label: "Substituições de modelo",
        descricao: "JSON opcional com substituições de modelo/prompt só para este brief.",
      },
      {
        label: "Status",
        descricao:
          "Rascunho, Aprovado (geração), Em produção, Concluído ou Cancelado — transição SOMENTE pelo fluxo de aprovação (não editável no formulário).",
      },
      { label: "Observações", descricao: "Texto livre de contexto para quem executa." },
      { label: "Criado por", descricao: "Autor do brief." },
    ],
    dicas: [
      "Brief bem escrito hoje economiza recusa amanhã: Tema e Observações carregam a intenção.",
      "Quando o brief chega pela API de um agente, ele entra como rascunho aguardando aprovação — nenhum agente dispara geração sozinho (UC-10).",
      "Use Overrides apenas quando o preset do agente não servir; o padrão já vem do vínculo Agente › Modelo.",
    ],
  },
  {
    id: "solicitacao",
    label: "Solicitação",
    grupo: "Planejamento",
    path: "/solicitacao",
    objetivo:
      "Pedir uma peça ponta a ponta pelo painel: o formulário cria o brief como " +
      "rascunho, o botão Gerar mostra a estimativa de custo e a situação do " +
      "orçamento antes de enfileirar, e o painel acompanha jobs, peças e custo " +
      "do pedido (F-UI-3).",
    comoUsar: [
      "Abra Planejamento › Solicitação e preencha o formulário: Título, Objetivo e Formato são obrigatórios; Tema, Tema/prompt, Canal, Campanha, Agente e Prazo são opcionais.",
      "Clique em \"Salvar rascunho\": o brief entra no CRUD como rascunho — o Status nunca é enviado pelo formulário (transições só pelo fluxo de aprovação, UC-10).",
      "Clique em \"Gerar\": a tela salva o rascunho (se ainda não salvo) e chama POST /geracao/estimativa (dry-run — nada é enfileirado). O modal mostra o custo estimado por etapa e a situação da semana (gasto, limite, projetado).",
      "Se o orçamento da semana estourar (UC-09), marque a confirmação explícita — o disparo só sai com confirmarEstouro=true. Orçamento esgotado (≥ 100%) é bloqueio absoluto: não existe confirmação nesta tela.",
      "Confirmando, a cadeia auditada roda: POST /fluxo/brief/status (rascunho → aprovado_geracao) e só então POST /geracao/solicitar.",
      "Acompanhe no bloco \"Acompanhamento\": informe o id do brief (preenchido automaticamente após solicitar) e clique em \"Consultar\" para ver jobs (status, rev, tentativa, custo estimado/real), peças (rev, status, artefato) e o custo consolidado.",
    ],
    campos: [
      { label: "Título", descricao: "Nome curto do pedido (obrigatório)." },
      { label: "Tema", descricao: "Assunto do conteúdo — opcional; usado pelo template do prompt quando preenchido." },
      {
        label: "Tema/prompt (instrução para a geração)",
        descricao: "Instrução livre opcional, enviada como prompt em POST /geracao/solicitar.",
      },
      {
        label: "Objetivo",
        descricao: "Finalidade da peça: Atrair, Vender, Provar ou Educar (obrigatório).",
      },
      {
        label: "Formato",
        descricao: "Tipo de entrega: Arte, Vídeo 30s, Vídeo 60s, Short ou Carrossel (obrigatório).",
      },
      { label: "Canal", descricao: "Canal de destino (opcional; selecionado via CRUD de canais)." },
      { label: "Campanha", descricao: "Campanha vinculada (opcional; selecionado via CRUD de campanhas)." },
      { label: "Agente", descricao: "Agente executor (opcional; selecionado via CRUD de agentes)." },
      { label: "Prazo", descricao: "Data-limite opcional; o client valida a regra de data mínima (hoje)." },
      {
        label: "Salvar rascunho",
        descricao: "Cria o brief via CRUD com status rascunho — o status nunca sai do corpo (UC-10).",
      },
      {
        label: "Gerar",
        descricao:
          "Salva o rascunho pendente e abre o modal de estimativa (POST /geracao/estimativa) antes de qualquer enfileiramento; a confirmação executa o fluxo aprovado_geracao e solicita.",
      },
      {
        label: "Consultar",
        descricao: "Relê GET /geracao/status?briefId= (jobs, peças e custo consolidado) do brief informado.",
      },
    ],
    dicas: [
      "A estimativa é dry-run: ela mostra o custo pela mesma precedência do orquestrador, mas o custo real do job é registrado pelo backend durante a geração.",
      "Brief em rascunho nunca é solicitado — a tela sempre passa pelo POST /fluxo/brief/status antes (a própria API recusa solicitação de rascunho).",
      "Recusa por orçamento mostra o código do backend (orcamento_estouro/orcamento_esgotado); a confirmação de estouro é sempre explícita e o bloqueio absoluto não tem override no front.",
    ],
  },
  {
    id: "series",
    label: "Séries",
    grupo: "Planejamento",
    path: "/series",
    objetivo:
      "Transformar um tema mestre que funciona em N briefs de uma vez (geração " +
      "em cadeia), o caminho entre o Analytics e o volume (UC-06).",
    comoUsar: [
      "Abra Planejamento › Séries e clique em \"Nova série\".",
      "Escreva o \"Tema mestre\" (ex.: \"10 erros de síndicos\").",
      "Informe \"Nº de briefs\" — entre 2 e 50.",
      "Opcionalmente selecione um \"Brief de origem\" para ancorar a série em um tema validado.",
      "Salve e acompanhe os briefs derivados na tela Briefs; o \"Status\" da série avança de Rascunho para Gerada e depois Concluída.",
    ],
    campos: [
      { label: "Tema mestre", descricao: "Assunto-raiz da série (obrigatório)." },
      {
        label: "Nº de briefs",
        descricao: "Quantidade de briefs derivados: mínimo 2, máximo 50 (obrigatório).",
      },
      { label: "Brief de origem", descricao: "Brief existente que inspirou a série." },
      {
        label: "Status",
        descricao: "Rascunho, Gerada ou Concluída.",
      },
    ],
    dicas: [
      "Série é o que fecha o ciclo: o tema que gerou contatos no Analytics vira série a partir do topo do ranking.",
      "Nº de briefs acima de 10 consome orçamento de uma só vez — confira a semana em Orçamentos antes.",
    ],
  },
  // ------------------------------------------------------------------ Produção
  {
    id: "kanban",
    label: "Kanban",
    grupo: "Produção",
    path: "/producao",
    objetivo:
      "A esteira visual das peças: nove colunas do fluxo principal (Fila, " +
      "Gerando, Pronta, Em revisão, Aprovada, Agendada, Publicando, Publicada, " +
      "Analisando) mais o raio de exceções (Falho, Falha de publicação, " +
      "Cancelado). É onde se acompanha a execução e se movimenta o estado.",
    comoUsar: [
      "Abra Produção › Kanban — as peças vêm do CRUD do escopo; sem atualização automática, use \"Atualizar\".",
      "Arraste um card para outra coluna: o estado só muda quando o servidor aceita a transição (a máquina de estados vive no back); transição inválida volta sozinha (snap-back) com o motivo visível.",
      "Clique no card para abrir o detalhe: player do artefato final, downloads (arte final e thumbnail), prompts e custos por job, linhagem de revisões e comentários.",
      "No detalhe, \"Aprovar\" faz a transição Em revisão → Aprovada (auditada); \"Recusar\" abre modal com comentário obrigatório e gera a próxima revisão (rev+1) com a instrução injetada.",
      "Os botões de transição só aparecem quando a aresta vale para o estado atual da peça.",
    ],
    campos: [
      {
        label: "Exceções",
        descricao:
          "Chip do raio de exceções ao lado das nove colunas principais — Falho, Falha de " +
          "publicação e Cancelado. As colunas do fluxo são Fila, Gerando, Pronta, Em revisão, " +
          "Aprovada, Agendada, Publicando, Publicada e Analisando; o cabeçalho de cada uma é o nome do estado.",
      },
      {
        label: "Agente",
        descricao:
          "Campos do card da peça: Agente, Modelo, Custo (real, senão estimado) e Tempo, além do " +
          "formato, do brief pai (título + status) e da revisão (rev).",
      },
      {
        label: "Atualizar",
        descricao: "Relê peças, briefs e jobs — não há polling.",
      },
      {
        label: "Aprovar",
        descricao: "No detalhe: transição Em revisão → Aprovada pelo endpoint de transição, com trilha em Auditoria.",
      },
      {
        label: "Recusar",
        descricao:
          "No detalhe: modal \"Recusar peça\" exige comentário (\"O que precisa mudar? (obrigatório)\"); " +
          "\"Recusar e gerar rev+1\" cancela a rev atual e cria a peça derivada com a instrução injetada — a anterior nunca é sobrescrita.",
      },
      {
        label: "Baixar artefato",
        descricao:
          "No detalhe: player do artefato final, downloads (\"Baixar artefato\" / \"Baixar thumbnail\"), " +
          "\"Prompts por job\", \"Histórico de revisões\" e \"Jobs e custo (por brief)\".",
      },
      {
        label: "Comentários",
        descricao: "No detalhe: comentários persistidos (autor e data) com campo \"Escreva um comentário…\" e botão \"Comentar\".",
      },
    ],
    dicas: [
      "Sem arrastar para \"empurrar\" o fluxo: se o servidor recusa (409), o card volta e o motivo aparece — a barreira dura é do back.",
      "Peça Publicada não volta de arraste: correção nasce como peça derivada, nunca como edição do registro publicado.",
      "Para aprovar muitas peças de uma vez pelo celular, use a tela Aprovação — o kanban approve uma a uma no detalhe.",
    ],
  },
  {
    id: "jobs",
    label: "Jobs",
    grupo: "Produção",
    path: "/jobs",
    objetivo:
      "Acompanhar a execução: cada job é uma etapa de geração (roteiro, imagem, " +
      "TTS, render, montagem, verificação) escrita pelo orquestrador, com custo " +
      "e log por etapa. A UI monitora, não opera.",
    comoUsar: [
      "Abra Produção › Jobs — a lista vem ordenada do mais recente para o mais antigo.",
      "Use \"Filtrar registros...\" para achar jobs de um brief, tipo ou status.",
      "Consulte \"Prompt final\", \"Custo estimado\", \"Custo real\", \"Tokens usados\" e \"Logs\" para diagnosticar a execução.",
      "Job que falha passa por retry automático do orquestrador (campo \"Tentativa\"); esgotado o retry, vira Falho e o operador é notificado — a fila nunca trava.",
      "Evite criar ou editar jobs pelo formulário: provider, modelo, custo real, status e logs são de responsabilidade do orquestrador.",
    ],
    campos: [
      { label: "Brief", descricao: "Brief que originou o job (seleção)." },
      {
        label: "Tipo",
        descricao: "Etapa da esteira: Roteiro, Imagem, TTS, Render, Montagem ou Verificação.",
      },
      { label: "Provedor", descricao: "Provedor usado — definido pelo orquestrador (somente leitura)." },
      { label: "Modelo", descricao: "Modelo usado — definido pelo orquestrador (somente leitura)." },
      { label: "Prompt", descricao: "Prompt solicitado na abertura do job." },
      { label: "Prompt final", descricao: "Prompt efetivo montado pelo orquestrador (somente leitura)." },
      {
        label: "Custo estimado",
        descricao: "Estimativa em reais (a coluna guarda centavos de BRL).",
      },
      {
        label: "Custo real",
        descricao: "Custo apurado ao concluir o job — escrito pelo orquestrador (somente leitura).",
      },
      {
        label: "Status",
        descricao: "Fila, Gerando, Pronto, Falho ou Cancelado — escrita via orquestrador.",
      },
      { label: "Tentativa", descricao: "Número da tentativa atual do retry (somente leitura)." },
      { label: "Revisão", descricao: "Revisão da peça associada (rev) (somente leitura)." },
      { label: "Logs", descricao: "JSON de log da execução (somente leitura)." },
      { label: "Início", descricao: "Início da execução (somente leitura)." },
      { label: "Fim", descricao: "Fim da execução (somente leitura)." },
      { label: "Tokens usados", descricao: "Consumo de tokens do job (somente leitura)." },
      { label: "Duração (segundos)", descricao: "Tempo de execução (somente leitura)." },
    ],
    dicas: [
      "Custo é parte da criação: compare \"Custo estimado\" com \"Custo real\" para calibrar orçamentos.",
      "Job Falho notifica o operador; trate pela peça correspondente (rev nova), não editando o job.",
      "Tela somente-leitura na prática: os campos importantes chegam preenchidos pelo orquestrador.",
    ],
  },
  {
    id: "pecas",
    label: "Peças",
    grupo: "Produção",
    path: "/pecas",
    objetivo:
      "O produto da esteira: cada peça gerada, com sua revisão (rev) e seu " +
      "lugar na máquina de estados fila → gerando → pronta → em revisão → " +
      "aprovada → agendada → publicando → publicada → analisando (com " +
      "falho/falha de publicação). Aqui você revisa e prepara para publicação.",
    comoUsar: [
      "Abra Produção › Peças e localize a peça (filtro por brief, canal ou status ajuda).",
      "Peça \"Pronta\": abra o registro, confira \"URL da arte final\" e \"URL da thumbnail\" e a \"Duração (segundos)\".",
      "Aprovação e recusa acontecem pelo kanban/fluxo de aprovação — o campo \"Status\" não é editável no formulário.",
      "Recusou? Comente em \"Comentários\" (tela filha de Peças): o comentário vira instrução de correção e a regeração cria a próxima \"Revisão\" — a versão anterior nunca é sobrescrita.",
      "Para publicação automática futura, avalie a chave \"Liberada para publish automático\"; o padrão é Bloqueada.",
    ],
    campos: [
      { label: "Brief", descricao: "Brief de origem da peça (obrigatório)." },
      { label: "Revisão", descricao: "Número da versão da peça; começa em 1 e cresce a cada regeração." },
      {
        label: "Formato",
        descricao: "Arte, Vídeo 30s, Vídeo 60s, Short ou Carrossel (obrigatório).",
      },
      {
        label: "Status",
        descricao:
          "Fila, Gerando, Pronta, Em revisão, Aprovada, Agendada, Publicando, Publicada, Analisando, Falho, Falha de publicação ou Cancelado — transição somente pelo kanban/aprovação.",
      },
      { label: "Canal", descricao: "Canal destino da peça (seleção)." },
      { label: "URL da arte final", descricao: "Endereço do arquivo final." },
      { label: "URL da thumbnail", descricao: "Endereço da miniatura." },
      { label: "Metadados", descricao: "JSON livre de metadados técnicos da peça." },
      {
        label: "Liberada para publish automático",
        descricao: "Chave Bloqueada/Liberada (padrão: Bloqueada). Liberada = pode ser publicada sem revisão manual.",
      },
      { label: "Peça de origem", descricao: "Versão anterior da mesma peça (histórico de revisões)." },
      { label: "Duração (segundos)", descricao: "Duração da peça em segundos." },
      {
        label: "Comentários",
        descricao:
          "Ação na linha que abre a tela filha \"Comentários da peça\": registre \"Autor\" e \"Comentário\" (obrigatórios) ao recusar — a recusa injeta a instrução na próxima revisão.",
      },
    ],
    dicas: [
      "Sem checklist cumprido a peça não chega como Pronta: duração, sincronismo, legibilidade e áudio já foram verificados na produção.",
      "Peça Publicada é imutável: correção de publicada nasce como peça derivada (\"Peça de origem\"), nunca como edição.",
      "Mantenha \"Liberada para publish automático\" desligada até decidir a política de auto-publicação — aprovação do Alexandre precede qualquer publicação.",
    ],
  },
  {
    id: "aprovacao",
    label: "Aprovação",
    grupo: "Produção",
    path: "/aprovacao",
    objetivo:
      "O gate humano de aprovação, desenhado mobile-first (coluna única, alvos " +
      "de toque grandes): revisar as peças Pronta/Em revisão, aprovar em lote " +
      "num único clique e recusar com comentário que vira instrução de correção.",
    comoUsar: [
      "Abra Produção › Aprovação — a lista traz só as peças do gate (Pronta e Em revisão); \"Atualizar\" relê o gate.",
      "Toque nos cartões para selecionar cada peça, ou use \"Selecionar todas\".",
      "Clique em \"Aprovar selecionadas (N)\": uma chamada única aprova tudo (all-or-nothing) — se alguma peça saiu do gate, o servidor devolve a lista das inválidas com o estado real e nada é escrito.",
      "Para recusar, use \"Recusar\" no cartão: o modal exige comentário (confirmar fica bloqueado enquanto vazio) e \"Recusar e gerar rev+1\" cancela a rev atual e enfileira a peça derivada com o feedback injetado.",
      "Admins veem o switch \"auto-publish\" por peça: ligar exige dupla confirmação na UI e o estado só muda quando o servidor confirma (tudo auditado no back).",
    ],
    campos: [
      {
        label: "Selecionar todas",
        descricao: "Marca todas as peças do gate de uma vez (a seleção é limpa quando uma peça sai do gate).",
      },
      {
        label: "Aprovar selecionadas (N)",
        descricao: "Botão do lote de aprovação (N = peças marcadas); feedback peça a peça no sucesso, lista de inválidas no 409.",
      },
      {
        label: "Recusar",
        descricao: "Por peça: modal \"Recusar peça\" com comentário obrigatório → \"Recusar e gerar rev+1\".",
      },
      {
        label: "auto-publish",
        descricao: "Chip quando a peça está liberada; switch (visível só para admin) que liga/desliga a liberação — dupla confirmação para ligar.",
      },
      {
        label: "Custo",
        descricao: "O cartão mostra \"Custo:\" real (soma do custoReal dos jobs da peça por brief+rev — mesma regra do kanban), chip de rev, formato e brief pai.",
      },
      {
        label: "Atualizar",
        descricao: "Relê o gate — sem polling.",
      },
    ],
    dicas: [
      "Feita para o celular: abrir → selecionar → aprovar leva poucos toques por lote.",
      "Recusa sem comentário não existe — o texto é a instrução que a próxima revisão recebe.",
      "Aprovar aqui não publica: a peça fica Aprovada e segue para o agendamento na Agenda.",
    ],
  },
  // ------------------------------------------------------------------ Biblioteca
  {
    id: "assets",
    label: "Assets",
    grupo: "Biblioteca",
    path: "/assets",
    objetivo:
      "Acervo de mídias reutilizáveis (imagem, vídeo, áudio, roteiro, slide HTML) " +
      "com deduplicação por hash e tags para busca — é o estoque que evita gerar duas vezes.",
    comoUsar: [
      "Abra Biblioteca › Assets.",
      "Ao registrar um upload, preencha \"URL\" (obrigatório) e \"Hash\" com a assinatura do conteúdo — hash repetido é recusa da política de dedup.",
      "Classifique \"Tipo\" e \"Origem\" (Job para o que veio da esteira, Upload para o que você trouxe).",
      "Vincule \"Job\", \"Peça de origem\", \"Tema\" e \"Campanha\" quando houver — é isso que torna o acervo pesquisável.",
      "Use \"Tags\" (lista JSON) para as buscas do dia a dia.",
    ],
    campos: [
      { label: "Tipo", descricao: "Imagem, Vídeo, Áudio, Roteiro, Slide HTML ou Outro." },
      { label: "URL", descricao: "Endereço da mídia no storage (obrigatório)." },
      { label: "Hash", descricao: "Assinatura única do conteúdo — evita duplicidade; não repetir." },
      { label: "Tags", descricao: "Lista JSON de tags para busca." },
      { label: "Origem", descricao: "Job (gerado na esteira) ou Upload (trazido manualmente)." },
      { label: "Job", descricao: "Job que gerou o asset (seleção)." },
      { label: "Peça de origem", descricao: "Peça da qual o asset deriva (seleção)." },
      { label: "Tema", descricao: "Assunto do asset." },
      { label: "Campanha", descricao: "Campanha à qual pertence (seleção)." },
    ],
    dicas: [
      "Antes de gerar, procure: asset reutilizado tem custo zero.",
      "Publicadas nunca são apagadas — a política de limpeza só toca o que não virou peça publicada.",
    ],
  },
  // ------------------------------------------------------------------ Publicação
  {
    id: "canais",
    label: "Canais",
    grupo: "Publicação",
    path: "/canais",
    objetivo:
      "Cadastrar os destinos de publicação (YouTube, Instagram, TikTok, LinkedIn) " +
      "e vincular cada canal à conta que publica, com sua janela fixa de postagem.",
    comoUsar: [
      "Abra Publicação › Canais e clique em \"Novo canal\".",
      "Escolha \"Tipo\" e dê um \"Nome\" (os dois obrigatórios).",
      "Vincule a \"Conta\" já conectada em Publicação › Contas.",
      "Defina a \"Janela padrão\" de postagem (faixa/horário, ex.: 19h diário).",
      "Marque \"Canal padrão\" se ele for o destino automático quando nada for especificado.",
    ],
    campos: [
      { label: "Tipo", descricao: "YouTube, Instagram, TikTok ou LinkedIn (obrigatório)." },
      { label: "Nome", descricao: "Nome do canal para exibição (obrigatório)." },
      { label: "Conta", descricao: "Conta de publicação vinculada (seleção)." },
      { label: "Janela padrão", descricao: "Faixa/horário padrão de publicação do canal." },
      { label: "Canal padrão", descricao: "Chave que marca este como o destino padrão." },
    ],
    dicas: [
      "A janela padrão aqui é o que segura o agendamento coerente (ex.: 19h) — preencha.",
      "Canal sem conta vinculada não publica: passe primeiro em Contas.",
    ],
  },
  {
    id: "contas",
    label: "Contas",
    grupo: "Publicação",
    path: "/contas",
    objetivo:
      "Cadastrar contas externas de publicação. O segredo OAuth nunca aparece " +
      "aqui: a tela guarda apenas o ponteiro para o cofre (REQ-D-010).",
    comoUsar: [
      "Abra Publicação › Contas e clique em \"Nova conta\".",
      "Escolha \"Tipo de canal\" e escreva o \"Rótulo\" (obrigatórios).",
      "Registre os \"Scopes\" aprovados para a conta.",
      "A conexão real (OAuth) e o teste de conexão atualizam \"Status da credencial\" e \"Verificado em\" — esses campos não são editáveis no formulário.",
      "A \"Referência no cofre\" é gravada pelo fluxo de conexão; confira que existe, nunca tente preenchê-la com segredo.",
    ],
    campos: [
      { label: "Tipo de canal", descricao: "YouTube, Instagram, TikTok ou LinkedIn (obrigatório)." },
      { label: "Rótulo", descricao: "Nome de exibição da conta (obrigatório)." },
      { label: "Escopos", descricao: "Escopos OAuth aprovados (ex.: upload + analytics)." },
      {
        label: "Status da credencial",
        descricao: "Desconectada, Conectada, Expirada ou Erro — atualizado pelo fluxo de conexão (somente leitura).",
      },
      { label: "Verificado em", descricao: "Data da última verificação de credencial (somente leitura)." },
      {
        label: "Referência no cofre",
        descricao: "Ponteiro do segredo no cofre cifrado — o segredo jamais é exibido ou armazenado aqui (somente leitura).",
      },
    ],
    dicas: [
      "Status Expirada ou Erro = reconecte pelo fluxo OAuth antes de agendar qualquer publicação.",
      "Um canal pode trocar de conta; a relação viva de publicação é Canal › Conta.",
    ],
  },
  {
    id: "publicacoes",
    label: "Publicações",
    grupo: "Publicação",
    path: "/publicacoes",
    objetivo:
      "Fila e histórico de publicações: o que foi agendado, o que saiu, com qual " +
      "shortlink UTM, e as métricas de retorno (cliques e contatos) que fecham o funil.",
    comoUsar: [
      "Abra Publicação › Publicações e clique em \"Nova publicação\".",
      "Selecione a \"Peça\" e o \"Canal\" (obrigatórios) — a agenda só aceita peça Aprovada (regra do fluxo).",
      "Defina \"Agendado para\" (data mínima: agora, respeitando a janela do canal).",
      "No fluxo v1 (ManualPack): na hora agendada o sistema gera o pacote e notifica; você sobe no YouTube Studio e cola a URL — \"URL publicada\", \"Shortlink\" e \"Short code\" são gravados pelo fluxo.",
      "Acompanhe \"Tentativas\" e \"Status\"; falha de publicação gera retry e alerta, sem travar a fila.",
      "Devolução do funil: \"Cliques\", \"Contatos\" e \"Métricas\" (JSON) retornam aqui via shortlink — é o dado que alimenta a calculadora de funil.",
    ],
    campos: [
      { label: "Peça", descricao: "Peça a publicar (obrigatório; somente aprovada agenda)." },
      { label: "Canal", descricao: "Canal de destino (obrigatório)." },
      { label: "Agendado para", descricao: "Data/hora da publicação; regra de data mínima: agora." },
      { label: "Tentativas", descricao: "Contagem de tentativas de publish (somente leitura)." },
      {
        label: "Status",
        descricao:
          "Agendada, Publicando, Publicada, Falha de publicação, Manual pendente ou Cancelada — transições pelo fluxo (somente leitura).",
      },
      { label: "URL publicada", descricao: "Endereço final no canal (gravado pelo fluxo)." },
      { label: "Shortlink", descricao: "Link curto com UTM da peça (gravado pelo fluxo)." },
      { label: "Short code", descricao: "Código único do shortlink — é o identificador do rastreamento (somente leitura)." },
      { label: "Cliques", descricao: "Cliques acumulados no shortlink (somente leitura)." },
      { label: "Contatos", descricao: "Contatos gerados via link (somente leitura)." },
      { label: "Métricas", descricao: "JSON de métricas de retorno (somente leitura)." },
    ],
    dicas: [
      "Nada é publicado sem aprovação: a agenda recusa peça fora de Aprovada.",
      "Antes de publicar, confirme a política de \"Liberada para publish automático\" na peça — com chave desligada, o caminho é o ManualPack.",
      "Cadastre peça e canal na mesma campanha/UTM para o shortlink herdar a rastreabilidade correta.",
    ],
  },
  {
    id: "agenda",
    label: "Agenda",
    grupo: "Publicação",
    path: "/agenda",
    objetivo:
      "O calendário de publicações (mês/semana) do fluxo v1 (UC-04): agendar " +
      "peça aprovada na janela do canal, baixar o ManualPack, reagendar e " +
      "fechar o ciclo marcando como publicado com a URL real.",
    comoUsar: [
      "Abra Publicação › Agenda — o calendário mostra as publicações com chips por status (Agendada, Manual pendente, Publicada, Falha de publicação, Cancelada); alterne \"Mês\"/\"Semana\" e use \"Atualizar\" para reler.",
      "\"Agendar novo\": escolha a peça (a lista só traz Aprovadas — fora disso o servidor recusa com o motivo), o \"Canal\" e a \"Data/hora\"; deixada vazia, o servidor usa a próxima janela do canal.",
      "Ícone \"Baixar pack\": gera/baixa o ManualPack — ZIP com o vídeo/artefato da rev aprovada, a thumbnail e o post.md (título, descrição, tags e link UTM). Suba o pacote no YouTube Studio.",
      "\"Marcar como publicado\": cole a \"URL publicada\" e confirme em \"Marcar publicado\" — a publicação vira Publicada e o registro fica imutável.",
      "\"Reagendar\" (ícone de relógio) muda a data/hora de publicações ainda Agendada; \"Postar aprovado · <canal>\" agenda em lote as aprovadas do canal na próxima janela.",
      "Em \"Manual pendente\" ou \"Falha de publicação\" também dá para baixar o pack e marcar publicado; o calendário só mostra o que o servidor confirmou (sem otimista, 409 com motivo).",
    ],
    campos: [
      {
        label: "Agendar novo",
        descricao: "Modal de agendamento: peça aprovada (seleção por chips), Canal, Data/hora — default \"próxima janela do canal\".",
      },
      {
        label: "Mês",
        descricao: "ToggleButton que alterna a visão do calendário com \"Semana\"; as setas navegam por período.",
      },
      {
        label: "Baixar pack",
        descricao: "ManualPack da publicação (ZIP imutável por rev; regeneração não sobrescreve a anterior).",
      },
      {
        label: "Marcar como publicado",
        descricao: "Modal com campo \"URL publicada\" (só aceita http/https) que fecha o ciclo agendada → publicada.",
      },
      {
        label: "Reagendar",
        descricao: "Somente publicações Agendada são reagendáveis no servidor.",
      },
      {
        label: "Lote por canal — próxima janela",
        descricao: "Botões \"Postar aprovado · <canal>\": agenda todas as aprovadas do canal; o resultado mostra agendadas, ignoradas e falhas.",
      },
    ],
    dicas: [
      "Só peça Aprovada entra na agenda — a barreira dura é do servidor; a tela apenas filtra a seleção.",
      "Publicação Publicada não tem botão de ação: é o registro canônico; correção vira peça derivada.",
      "A janela usada no default vem de Publicação › Canais (\"Janela padrão\") — canal sem janela exige data explícita.",
    ],
  },
  // ------------------------------------------------------------------ Configurações
  {
    id: "agentes_config",
    label: "Agentes",
    grupo: "Configurações",
    path: "/agentes_config",
    objetivo:
      "Cadastrar os agentes executores que a esteira usa para gerar (o Produtor " +
      "e cia.), com o modelo padrão de cada um.",
    comoUsar: [
      "Abra Configurações › Agentes e clique em \"Novo agente\".",
      "Preencha \"Nome\" e \"ID do agente\" (obrigatórios) — o ID é o identificador externo único usado pelo motor.",
      "Selecione o \"Modelo padrão\" entre os cadastrados em Provedores & Modelos.",
      "Ative ou desative com a chave \"Ativo\".",
      "Vincule os briefs ao agente pela tela Briefs.",
    ],
    campos: [
      { label: "Nome", descricao: "Nome de exibição do agente (obrigatório)." },
      { label: "ID do agente", descricao: "Identificador externo único, ex.: slug no motor (obrigatório, não duplicar)." },
      { label: "Modelo padrão", descricao: "Provedor/modelo default do agente (seleção)." },
      { label: "Ativo", descricao: "Chave que habilita o agente para uso." },
    ],
    dicas: [
      "Agente inativo some das escolhas novas, mas o histórico de jobs fica intacto.",
      "O preset sensato vive aqui: ajuste o modelo padrão do agente em vez de fazer override em cada brief.",
    ],
  },
  {
    id: "provedores_modelos",
    label: "Provedores & Modelos",
    grupo: "Configurações",
    path: "/provedores_modelos",
    objetivo:
      "Inventário de provedores e modelos de geração (LLM, Imagem, Vídeo, TTS) " +
      "com endpoint, custo unitário e a chave apontada para o cofre cifrado — a " +
      "chave nunca aparece no formulário (REQ-D-004).",
    comoUsar: [
      "Abra Configurações › Provedores & Modelos e clique em \"Novo provedor\".",
      "Preencha \"Nome\" (obrigatório) e escolha o \"Tipo\" (LLM, Imagem, Vídeo ou TTS).",
      "Configure o \"Endpoint\" do serviço.",
      "Defina \"Custo unitário\" (em reais) e a \"Unidade de custo\" (ex.: token, imagem, segundo) — é isso que alimenta a estimativa nos Jobs e o guard-rail do orçamento.",
      "A \"Chave no cofre\" é registrada pelo fluxo seguro e fica visível só como ponteiro.",
      "Use \"Ativo\" para entrar/sair de serviço sem apagar o cadastro.",
    ],
    campos: [
      { label: "Nome", descricao: "Nome do provedor/modelo (obrigatório)." },
      { label: "Tipo", descricao: "LLM, Imagem, Vídeo ou TTS." },
      { label: "Endpoint", descricao: "URL do serviço." },
      { label: "Ativo", descricao: "Chave que habilita o provedor para a esteira." },
      {
        label: "Custo unitário",
        descricao: "Custo por unidade em reais (a coluna guarda centavos de BRL).",
      },
      { label: "Unidade de custo", descricao: "Base da cobrança: token, imagem, segundo etc." },
      {
        label: "Chave no cofre",
        descricao: "Ponteiro da API key cifrada — a chave jamais aparece aqui (somente leitura).",
      },
    ],
    dicas: [
      "Provedor sem custo unitário gera estimativa às cegas no job — preencha antes de usar.",
      "Desativar é reversível; excluir quebra vínculos de agentes e jobs históricos.",
    ],
  },
  {
    id: "configuracoes",
    label: "Parâmetros & Brand Kit",
    grupo: "Configurações",
    path: "/configuracoes",
    objetivo:
      "Registro chave/valor do sistema: identidade visual (brandkit), voz padrão " +
      "do TTS, termos bloqueados pela regra faceless e demais parâmetros lidos pela esteira.",
    comoUsar: [
      "Abra Configurações › Parâmetros & Brand Kit.",
      "Para ajustar um parâmetro existente, localize a chave e use \"Editar\".",
      "Para um parâmetro novo, clique em \"Nova configuração\" com \"Chave\" única, \"Valor\" em JSON e uma \"Descrição\" clara.",
      "Chaves conhecidas: brandkit (cores, fontes, logo), voz_tts_padrao (voz pt-BR configurável), termos_bloqueados (palavras que nenhum prompt pode conter).",
    ],
    campos: [
      { label: "Chave", descricao: "Identificador único do parâmetro (obrigatório; ex.: brandkit)." },
      { label: "Valor", descricao: "Conteúdo em JSON, formato livre conforme a chave." },
      { label: "Descrição", descricao: "Para que serve o parâmetro — escreva, o próximo leitor agradece." },
    ],
    dicas: [
      "termos_bloqueados é a regra faceless de código, não de confiança: o que estiver aqui é barrado em prompt e asset.",
      "Mudou voz_tts_padrao? Afeta as próximas gerações; revisões antigas permanecem como saíram.",
    ],
  },
  // ------------------------------------------------------------------ Governança
  {
    id: "orcamentos",
    label: "Orçamentos",
    grupo: "Governança",
    path: "/orcamentos",
    objetivo:
      "Controle do gasto semanal de geração: um registro por semana ISO com " +
      "limite, gasto consolidado e alertas — o painel do guard-rail (UC-09).",
    comoUsar: [
      "Abra Governança › Orçamentos e clique em \"Novo orçamento\".",
      "Informe a \"Semana (ISO)\" no formato 2026-W49 (uma por registro) e o \"Limite semanal\" em reais.",
      "\"Gasto atual\" é consolidado pelos fluxos de geração — não é para editar à mão.",
      "Ao chegar em 80% do limite, o sistema registra alerta no campo \"Alertas\"; em 100%, nova geração exige \"Confirmação do administrador\".",
      "Consulte esta tela antes de criar séries volumosas ou jobs caros.",
    ],
    campos: [
      { label: "Semana (ISO)", descricao: "Semana no formato ISO (ex.: 2026-W49) — obrigatória e única por registro." },
      { label: "Limite semanal", descricao: "Teto de gasto da semana em reais (a coluna guarda centavos de BRL) (obrigatório)." },
      { label: "Gasto atual", descricao: "Consolidado pelos fluxos de geração (somente leitura)." },
      { label: "Alertas", descricao: "JSON dos avisos de estouro já emitidos (80%/100%)." },
      { label: "Confirmação do administrador", descricao: "Chave que libera gasto acima de 100% do limite." },
    ],
    dicas: [
      "Estouro sem confirmação não acontece: o fluxo bloqueia, a confirmação é sua decisão.",
      "Valores exibidos em reais; a base guarda centavos — não divida nem multiplique manualmente.",
    ],
  },
  {
    id: "audit_log",
    label: "Auditoria",
    grupo: "Governança",
    path: "/audit_log",
    objetivo:
      "Trilha de auditoria de tudo que importa: quem fez o quê, em qual " +
      "entidade, quando e com qual payload. Somente leitura — sem criação, " +
      "edição ou exclusão pela UI (REQ-D-014).",
    comoUsar: [
      "Abra Governança › Auditoria.",
      "Use \"Filtrar registros...\" para buscar por \"Ator\", \"Ação\" ou \"Entidade\".",
      "Abra o \"Payload\" (JSON) do registro para ver o detalhe do evento.",
      "Cascos quentes: aprovação em lote, publicação, mudança de status e confirmação de estorno de orçamento — tudo deixa rastro aqui.",
    ],
    campos: [
      { label: "Ator", descricao: "Quem praticou a ação (usuário ou sistema)." },
      { label: "Ação", descricao: "O que foi feito (ex.: aprovar, publicar)." },
      { label: "Entidade", descricao: "Tipo do registro afetado (ex.: peca, job)." },
      { label: "ID da entidade", descricao: "Identificador do registro afetado." },
      { label: "Payload", descricao: "JSON com os dados do evento." },
      { label: "Data/hora", descricao: "Momento do registro." },
    ],
    dicas: [
      "A tela não tem botão de novo/excluir por design: a trilha precisa ser confiável.",
      "Dúvida sobre um estado? A resposta quase sempre está na Auditoria antes de estar no código.",
    ],
  },
]

// ============================================================================
// GRUPOS SEM TELA (estado honesto — as telas vêm em subtarefa própria)
// ============================================================================

export const MANUAL_GRUPOS_EMBREVE: ManualGrupoEmBreve[] = [
  {
    id: "analytics",
    label: "Analytics",
    estado:
      "O grupo existe no menu, mas ainda não tem telas: os dados já estão " +
      "na API (GET /analytics/resumo, ranking e export CSV) e hoje quem os " +
      "consome é o bloco \"Contatos gerados\" do Dashboard; as telas vêm em " +
      "subtarefa própria do plano.",
    intencao:
      "Intenção documentada (docs/marketing-global.md): desempenho por peça " +
      "(views, curtidas, comentários, cliques) e ranking tema × formato × " +
      "contatos, com caminho do topo do ranking para Série. Hoje os dados de " +
      "cliques e contatos já são coletados na tela Publicações.",
  },
]

// ============================================================================
// FLUXO DE CAMPANHA — passo a passo end-to-end para colocar uma campanha no ar
// (fonte: docs/marketing-global.md UC-01..UC-10/FR-01..FR-09 e máquina de
// estados §10; projects/marketingglobal/docs/ESPEC-CRUD.md; fluxo v1 ManualPack).
// Toda tela citada existe no menu do config.ts com o mesmo label e path.
// ============================================================================

/** Tela envolvida em uma etapa do fluxo de campanha. */
export interface ManualFluxoEtapaTela {
  /** Label do menu — idêntico ao `label` do config.ts. */
  label: string
  /** Rota da tela no painel (ex.: "/campanhas"). */
  path: string
  /** O que se faz nessa tela dentro desta etapa. */
  acao: string
}

/** Uma etapa numerada do fluxo (a numeração é a ordem no array). */
export interface ManualFluxoCampanha {
  /** id da etapa (base da âncora na tela; ex.: "manualpack"). */
  id: string
  /** Título curto da etapa. */
  titulo: string
  /** O que acontece na etapa e por que ela existe (regras vigentes). */
  descricao: string
  /** Telas/rotas usadas nesta etapa (todas existem no menu do config.ts). */
  telas: ManualFluxoEtapaTela[]
  /** Quem executa: Alexandre aprova/opera; o sistema executa e registra. */
  responsavel: string
}

export const MANUAL_FLUXO_CAMPANHA_TITULO = "Fluxo de campanha"

export const MANUAL_FLUXO_CAMPANHA_RESUMO =
  "O caminho completo de uma campanha no ar, da primeira tela à última: " +
  "configurar o estúdio, abrir a campanha com UTM, escrever o brief, deixar " +
  "o sistema gerar, aprovar, agendar, publicar com ManualPack e fechar o ciclo " +
  "com o retorno dos contatos. Alexandre aprova; o sistema executa."

/** Etapas na ordem de execução — não reordenar sem revisar as âncoras. */
export const MANUAL_FLUXO_CAMPANHA: ManualFluxoCampanha[] = [
  {
    id: "configuracoes",
    titulo: "Configurações (pré-requisitos)",
    descricao:
      "Antes da primeira campanha rodar, o estúdio precisa estar pronto: " +
      "agentes com modelo default, provedores com chave ativa no cofre e " +
      "custo unitário cadastrado (sem custo cadastrado não há orçamento " +
      "confiável), brand kit com voz TTS pt-BR padrão e termos bloqueados " +
      "(a regra faceless é aplicada como código, não como confiança) e o " +
      "orçamento semanal da linha de produção. Esta etapa é feita uma vez e " +
      "revisada só quando a operação muda.",
    telas: [
      {
        label: "Agentes",
        path: "/agentes_config",
        acao:
          "Cadastrar o agente de produção (ex.: comercial-global) com o " +
          "modelo default — restrito a provedores/modelos ativos.",
      },
      {
        label: "Provedores & Modelos",
        path: "/provedores_modelos",
        acao:
          "Cadastrar cada provedor por tipo (LLM, imagem, vídeo, TTS) com " +
          "custo unitário e chave no cofre; a chave é gravada uma vez e " +
          "nunca aparece na tela.",
      },
      {
        label: "Parâmetros & Brand Kit",
        path: "/configuracoes",
        acao:
          "Definir cores, logo, assinatura de descrição, voz TTS padrão " +
          "(nunca a voz do fundador) e os termos bloqueados do validador.",
      },
      {
        label: "Orçamentos",
        path: "/orcamentos",
        acao:
          "Fixar limite e gasto por semana ISO: alerta em 80% e bloqueio " +
          "com confirmação em 100% (UC-09).",
      },
    ],
    responsavel: "Alexandre (o sistema só aplica os guard-rails)",
  },
  {
    id: "canais-contas",
    titulo: "Canais e contas (rastreabilidade)",
    descricao:
      "Conecta-se a conta que vai receber o conteúdo e cadastra-se o canal " +
      "de destino. É o canal que define a janela padrão de publicação e o " +
      "utm_source do shortlink de cada peça — a rastreabilidade que vira " +
      "contato na calculadora nasce aqui, antes de qualquer peça.",
    telas: [
      {
        label: "Contas",
        path: "/contas",
        acao:
          "Conectar a conta (YouTube na v1), rodar o teste de conexão e " +
          "acompanhar o status da credencial; o token vive no cofre, nunca " +
          "na tela.",
      },
      {
        label: "Canais",
        path: "/canais",
        acao:
          "Cadastrar o canal destino, vinculado à conta, com a janela " +
          "padrão (ex.: 19h diário) que será respeitada na Agenda.",
      },
    ],
    responsavel: "Alexandre",
  },
  {
    id: "campanhas",
    titulo: "Campanha",
    descricao:
      "Abre-se o guarda-chuva que agrupa as peças do mesmo esforço. O campo " +
      "Campanha UTM (obrigatório) é o utm_campaign de todo link gerado no " +
      "fluxo — sem campanha criada, depois não há como atribuir cliques e " +
      "contatos a este esforço. Se o esforço já existe, reutilize a campanha " +
      "ativa em vez de criar outra.",
    telas: [
      {
        label: "Campanhas",
        path: "/campanhas",
        acao:
          "Criar com Nome e Campanha UTM e manter Ativa; a UTM vale para " +
          "todas as peças dos briefs ligados a esta campanha.",
      },
    ],
    responsavel: "Alexandre",
  },
  {
    id: "briefs",
    titulo: "Brief",
    descricao:
      "O brief é a ordem de produção: objetivo (atrair, vender, provar, " +
      "educar), formato (arte, vídeo 30s, vídeo 60s, short, carrossel), " +
      "campanha, canal, prazo e agente — com substituições de modelo por " +
      "etapa quando necessário. Todo brief entra como rascunho e a geração " +
      "só é liberada depois da aprovação (status aprovado_geracao); nem " +
      "brief criado por agente via API (UC-10) dispara geração sem " +
      "aprovação.",
    telas: [
      {
        label: "Briefs",
        path: "/briefs",
        acao:
          "Tela custom com seletor de modelo por etapa (roteiro, imagem, " +
          "vídeo, TTS), escrevendo o contrato modeloOverrides.",
      },
      {
        label: "Briefs (cadastro)",
        path: "/briefs_cadastro",
        acao:
          "Formulário genérico: título, tema, objetivo, formato, campanha, " +
          "canal, prazo e agente; o status não é editável aqui — quem o " +
          "transiciona é o fluxo de aprovação.",
      },
      {
        label: "Séries",
        path: "/series",
        acao:
          "Entrada alternativa: a série gera N briefs a partir de um tema " +
          "mestre (UC-06) — caminho natural do topo do ranking.",
      },
    ],
    responsavel: "Alexandre (agente via API entra como rascunho)",
  },
  {
    id: "jobs",
    titulo: "Geração (jobs e custo)",
    descricao:
      "Com o brief aprovado, o orquestrador encadeia os jobs do formato " +
      "(roteiro → slides/B-roll → TTS → render → montagem → verificação). " +
      "Cada job registra provedor, modelo, prompt final, tokens/segundos, " +
      "custo estimado e real — é isso que vira gasto semanal e, depois, CAC. " +
      "Falha de provider recebe retry automático (máx. 2) com variação de " +
      "prompt; depois disso o job vai para falho com notificação, e a fila " +
      "nunca trava.",
    telas: [
      {
        label: "Jobs",
        path: "/jobs",
        acao:
          "Acompanhar a execução por etapa: tipo, modelo, prompt, custo " +
          "estimado × real, status e logs.",
      },
      {
        label: "Kanban",
        path: "/producao",
        acao:
          "Quadro da esteira: jobs ativos, peças em cada estado e exceções " +
          "— o pulso da linha de produção.",
      },
    ],
    responsavel: "Sistema executa; Alexandre acompanha",
  },
  {
    id: "pecas",
    titulo: "Peça (pronta → em revisão)",
    descricao:
      "O resultado da montagem vira peça. Ela só aparece como pronta depois " +
      "da verificação obrigatória (checklist do Manual Global: duração, " +
      "sincronismo narração×shot, legibilidade, áudio presente) — sem " +
      "checklist, não vai para aprovação. Durante a revisão o status é " +
      "em_revisao. Recusa nunca sobrescreve: cada correção gera rev+1 e as " +
      "versões anteriores ficam no histórico.",
    telas: [
      {
        label: "Peças",
        path: "/pecas",
        acao:
          "Lista com rev, formato, status, canal e flag de publish automático " +
          "(default OFF); os comentários da peça (recusas e correções) são " +
          "tela child desta.",
      },
      {
        label: "Kanban",
        path: "/producao",
        acao:
          "Revisão card a card: preview, prompts usados, histórico de " +
          "revisões e download de artefato.",
      },
    ],
    responsavel: "Sistema gera; Alexandre revisa",
  },
  {
    id: "aprovacao",
    titulo: "Aprovação",
    descricao:
      "Etapa que só o Alexandre faz (gate humano UC-03). Aprova-se as peças " +
      "prontas individualmente ou em lote (1 clique, audit log por peça) ou " +
      "recusa-se com comentário obrigatório — o comentário vira instrução de " +
      "correção do job rev+1. Aprovação ≠ publicação: aprovar libera a peça " +
      "para agenda. Auto-publicação não é caminho padrão: exige a flag " +
      "auto_publish_allowed (default OFF) com dupla confirmação.",
    telas: [
      {
        label: "Aprovação",
        path: "/aprovacao",
        acao:
          "Selecionar em lote, aprovar selecionadas, recusar com comentário " +
          "e, para quem é admin, liberar auto-publish por peça com dupla " +
          "confirmação.",
      },
    ],
    responsavel: "Alexandre",
  },
  {
    id: "agenda",
    titulo: "Agendamento",
    descricao:
      "A peça aprovada entra no calendário do canal. A máquina de estados é " +
      "rigorosa: só peça aprovada pode ser agendada, e só peça agendada é " +
      "publicada. O agendamento respeita a janela padrão do canal (ex.: 19h " +
      "diário), com modo em lote “próxima janela” para agendar tudo o que já " +
      "está aprovado.",
    telas: [
      {
        label: "Agenda",
        path: "/agenda",
        acao:
          "Calendário mês/semana: agendar novo (data/hora + canal), " +
          "reagendar e agendar lote pela próxima janela.",
      },
      {
        label: "Canais",
        path: "/canais",
        acao: "Consultar/ajustar a janela padrão usada pelo agendamento.",
      },
    ],
    responsavel: "Alexandre",
  },
  {
    id: "manualpack",
    titulo: "Publicação com ManualPack (v1)",
    descricao:
      "Na v1 a publicação é semiautomática (UC-04): na hora agendada o " +
      "sistema gera o ManualPack — ZIP com vídeo, thumbnail e post.md " +
      "(título, descrição, tags, link UTM) — e notifica. O Alexandre sobe o " +
      "pacote no YouTube Studio e cola o link em “marcar como publicado”. O " +
      "sistema então grava a URL e o shortlink UTM único da peça " +
      "(utm_source=canal, utm_campaign=campanha, utm_content=peça). Regra " +
      "dura: nunca publicar versão diferente da aprovada; publicada é " +
      "imutável (correção = peça derivada).",
    telas: [
      {
        label: "Agenda",
        path: "/agenda",
        acao:
          "Baixar o pack na janela e colar a URL publicada em “marcar como " +
          "publicado”.",
      },
      {
        label: "Publicações",
        path: "/publicacoes",
        acao:
          "A publicação confirmada entra no registro com status, URL e " +
          "short code.",
      },
    ],
    responsavel: "Alexandre sobe; sistema gera o pack e grava URL/shortlink",
  },
  {
    id: "metricas",
    titulo: "Acompanhamento e retorno (UTM → funil)",
    descricao:
      "O ciclo fecha com dado. Em Publicações acompanha-se o status de cada " +
      "registro (agendada → publicando → publicada; falha passa por retries " +
      "e vira falha_publish com alerta) e o retorno do shortlink: cliques e " +
      "contatos gerados. Esse retorno alimenta o Dashboard (gasto semanal × " +
      "contatos) e o export CSV compatível com a calculadora-funil. O que " +
      "funciona vira série: o topo do ranking tema × formato é transformado " +
      "em série programática, e a próxima campanha começa na etapa 3.",
    telas: [
      {
        label: "Publicações",
        path: "/publicacoes",
        acao:
          "Por peça: status, URL publicada, short code e retorno de " +
          "cliques/contatos.",
      },
      {
        label: "Dashboard",
        path: "/dashboard",
        acao:
          "Visão semanal da linha: jobs ativos, aprovação pendente, agenda, " +
          "gasto e contatos gerados.",
      },
      {
        label: "Séries",
        path: "/series",
        acao:
          "Transformar o tema de melhor desempenho em série programática " +
          "(UC-06/UC-07).",
      },
    ],
    responsavel: "Sistema coleta; Alexandre decide o próximo esforço",
  },
]
