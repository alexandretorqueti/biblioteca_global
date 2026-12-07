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

/** Uma entrada por tela CRUD do menu do sistema. */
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

/** Fluxo geral do sistema, na ordem dos grupos do menu. */
export const MANUAL_FLUXO: string[] = [
  "Planejamento: defina Campanhas, escreva Briefs e agrupe temas vitoriosos em Séries.",
  "Produção: acompanhe a esteira em Jobs e revise as Peças geradas até aprovar.",
  "Biblioteca: reutilize Assets (imagem, vídeo, áudio, roteiro, slide).",
  "Publicação: configure Canais e Contas, agende e acompanhe Publicações.",
  "Configurações: mantenha Agentes, Provedores & Modelos e Parâmetros & Brand Kit.",
  "Governança: controle o dinheiro em Orçamentos e a trilha em Auditoria.",
]

/** Regra comum às telas geradas (cadastro): grid, filtro, paginação e ações. */
export const MANUAL_NOTA_GERAL =
  "Todas as telas de cadastro seguem o mesmo desenho: uma lista paginada com " +
  "o campo \"Filtrar registros...\" no topo, o botão de criação no canto " +
  "(ex.: \"Nova campanha\"), e as ações \"Editar\" e \"Excluir\" na coluna " +
  "Ações de cada linha. Campos marcados como obrigatórios bloqueiam o " +
  "envio do formulário; campos de fluxo (status, custos apurados, logs) " +
  "aparecem preenchidos, mas não são editáveis aqui — quem os escreve é o " +
  "orquestrador ou o fluxo de aprovação."

// ============================================================================
// TELAS (14 itens de menu do config.ts, na ordem do menu)
// ============================================================================

export const MANUAL_TELAS: ManualTela[] = [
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
    id: "dashboard",
    label: "Dashboard",
    estado:
      "O grupo já existe no menu, mas ainda não há telas nele: as telas de " +
      "Dashboard serão criadas em subtarefa própria do plano.",
    intencao:
      "Intenção documentada (docs/marketing-global.md): visão de abertura com " +
      "jobs ativos, peças aguardando aprovação, agenda da semana, gasto semanal " +
      "e contatos gerados por UTM.",
  },
  {
    id: "analytics",
    label: "Analytics",
    estado:
      "O grupo já existe no menu, mas ainda não há telas nele: as telas de " +
      "Analytics serão criadas em subtarefa própria do plano.",
    intencao:
      "Intenção documentada (docs/marketing-global.md): desempenho por peça " +
      "(views, curtidas, comentários, cliques) e ranking tema × formato × " +
      "contatos, com caminho do topo do ranking para Série. Hoje os dados de "
      + "cliques e contatos já são coletados na tela Publicações.",
  },
]
