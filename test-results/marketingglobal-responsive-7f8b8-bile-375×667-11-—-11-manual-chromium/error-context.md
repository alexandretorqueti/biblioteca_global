# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: marketingglobal-responsive.spec.ts >> Marketing Global — st4 revisão responsiva e pt-BR >> as 11 telas — mobile 375×667 >> 11 — 11-manual
- Location: apps/web/e2e/marketingglobal-responsive.spec.ts:213:9

# Error details

```
Error: scroll horizontal em 11-manual (mobile): doc=454 janela=375 piores=h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=428 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=430 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=390 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=425 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=427 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=433

expect(received).toBeLessThanOrEqual(expected)

Expected: <= 376
Received:    454
```

# Page snapshot

```yaml
- generic [ref=e2]:
  - generic [ref=e3]:
    - banner [ref=e4]:
      - generic [ref=e5]:
        - button "Abrir menu" [ref=e6] [cursor=pointer]
        - paragraph [ref=e10]: Manual
        - generic [ref=e11]:
          - button "Alternar tema claro/escuro" [ref=e12] [cursor=pointer]
          - button "Sair" [ref=e15] [cursor=pointer]
          - generic [ref=e19]: admin
    - navigation "Navegação principal"
    - main [ref=e20]:
      - generic [ref=e23]:
        - generic [ref=e24]:
          - heading "Manual de Uso" [level=1] [ref=e25]
          - paragraph [ref=e26]: "O Marketing Global funciona como uma linha de produção de conteúdo: ideia entra, peça sai, e tudo que você faz aqui é registrar, acompanhar e aprovar. Cada tela deste manual descreve o menu correspondente: para que serve, como usar e quais campos importam."
        - generic [ref=e27]:
          - generic [ref=e28]:
            - heading "Telas do sistema" [level=6] [ref=e29]
            - generic [ref=e30]:
              - text: Planejamento
              - generic [ref=e31]:
                - button [ref=e32] [cursor=pointer]:
                  - generic [ref=e33]:
                    - paragraph [ref=e34]: Campanhas
                    - text: /campanhas
                - button [ref=e35] [cursor=pointer]:
                  - generic [ref=e36]:
                    - paragraph [ref=e37]: Briefs
                    - text: /briefs
                - button [ref=e38] [cursor=pointer]:
                  - generic [ref=e39]:
                    - paragraph [ref=e40]: Séries
                    - text: /series
            - generic [ref=e41]:
              - text: Produção
              - generic [ref=e42]:
                - button [ref=e43] [cursor=pointer]:
                  - generic [ref=e44]:
                    - paragraph [ref=e45]: Jobs
                    - text: /jobs
                - button [ref=e46] [cursor=pointer]:
                  - generic [ref=e47]:
                    - paragraph [ref=e48]: Peças
                    - text: /pecas
            - generic [ref=e49]:
              - text: Biblioteca
              - button [ref=e51] [cursor=pointer]:
                - generic [ref=e52]:
                  - paragraph [ref=e53]: Assets
                  - text: /assets
            - generic [ref=e54]:
              - text: Publicação
              - generic [ref=e55]:
                - button [ref=e56] [cursor=pointer]:
                  - generic [ref=e57]:
                    - paragraph [ref=e58]: Canais
                    - text: /canais
                - button [ref=e59] [cursor=pointer]:
                  - generic [ref=e60]:
                    - paragraph [ref=e61]: Contas
                    - text: /contas
                - button [ref=e62] [cursor=pointer]:
                  - generic [ref=e63]:
                    - paragraph [ref=e64]: Publicações
                    - text: /publicacoes
            - generic [ref=e65]:
              - text: Configurações
              - generic [ref=e66]:
                - button [ref=e67] [cursor=pointer]:
                  - generic [ref=e68]:
                    - paragraph [ref=e69]: Agentes
                    - text: /agentes_config
                - button [ref=e70] [cursor=pointer]:
                  - generic [ref=e71]:
                    - paragraph [ref=e72]: Provedores & Modelos
                    - text: /provedores_modelos
                - button [ref=e73] [cursor=pointer]:
                  - generic [ref=e74]:
                    - paragraph [ref=e75]: Parâmetros & Brand Kit
                    - text: /configuracoes
            - generic [ref=e76]:
              - text: Governança
              - generic [ref=e77]:
                - button [ref=e78] [cursor=pointer]:
                  - generic [ref=e79]:
                    - paragraph [ref=e80]: Orçamentos
                    - text: /orcamentos
                - button [ref=e81] [cursor=pointer]:
                  - generic [ref=e82]:
                    - paragraph [ref=e83]: Auditoria
                    - text: /audit_log
            - generic [ref=e84]:
              - text: Em breve
              - generic [ref=e85]:
                - button "Dashboard em breve" [ref=e86] [cursor=pointer]:
                  - paragraph [ref=e88]:
                    - text: Dashboard
                    - generic [ref=e89]: em breve
                - button "Analytics em breve" [ref=e91] [cursor=pointer]:
                  - paragraph [ref=e93]:
                    - text: Analytics
                    - generic [ref=e94]: em breve
          - generic [ref=e96]:
            - generic [ref=e97]:
              - heading "O fluxo, em seis passos" [level=2] [ref=e99]
              - list [ref=e101]:
                - listitem [ref=e102]:
                  - paragraph [ref=e103]: "Planejamento: defina Campanhas, escreva Briefs e agrupe temas vitoriosos em Séries."
                - listitem [ref=e104]:
                  - paragraph [ref=e105]: "Produção: acompanhe a esteira em Jobs e revise as Peças geradas até aprovar."
                - listitem [ref=e106]:
                  - paragraph [ref=e107]: "Biblioteca: reutilize Assets (imagem, vídeo, áudio, roteiro, slide)."
                - listitem [ref=e108]:
                  - paragraph [ref=e109]: "Publicação: configure Canais e Contas, agende e acompanhe Publicações."
                - listitem [ref=e110]:
                  - paragraph [ref=e111]: "Configurações: mantenha Agentes, Provedores & Modelos e Parâmetros & Brand Kit."
                - listitem [ref=e112]:
                  - paragraph [ref=e113]: "Governança: controle o dinheiro em Orçamentos e a trilha em Auditoria."
              - separator [ref=e114]
              - paragraph [ref=e115]: "Todas as telas de cadastro seguem o mesmo desenho: uma lista paginada com o campo \"Filtrar registros...\" no topo, o botão de criação no canto (ex.: \"Nova campanha\"), e as ações \"Editar\" e \"Excluir\" na coluna Ações de cada linha. Campos marcados como obrigatórios bloqueiam o envio do formulário; campos de fluxo (status, custos apurados, logs) aparecem preenchidos, mas não são editáveis aqui — quem os escreve é o orquestrador ou o fluxo de aprovação."
            - generic [ref=e116]:
              - generic [ref=e118]:
                - generic [ref=e119]:
                  - heading "Campanhas" [level=2] [ref=e120]
                  - generic [ref=e121]: Planejamento
                  - generic [ref=e123]: /campanhas
                - paragraph [ref=e125]: "Agrupar briefs e assets de um mesmo esforço de marketing e carregar o valor de utm_campaign usado nos links de rastreamento. É a raiz do funil: sem campanha, não existe contabilidade de contatos por origem."
                - generic [ref=e126]:
                  - heading "Como usar" [level=6] [ref=e127]
                  - list [ref=e128]:
                    - listitem [ref=e129]:
                      - paragraph [ref=e130]: Abra o menu Planejamento › Campanhas.
                    - listitem [ref=e131]:
                      - paragraph [ref=e132]: Clique em "Nova campanha".
                    - listitem [ref=e133]:
                      - paragraph [ref=e134]: Preencha "Nome" e "UTM campaign" — os dois são obrigatórios.
                    - listitem [ref=e135]:
                      - paragraph [ref=e136]: Deixe "Ativa" ligada se a campanha aceita trabalho novo; desligue para arquivá-la.
                    - listitem [ref=e137]:
                      - paragraph [ref=e138]: Salve e vincule os briefs a ela pelo campo "Campanha" na tela Briefs.
                - generic [ref=e139]:
                  - heading "Campos e ações principais" [level=6] [ref=e140]
                  - generic [ref=e141]:
                    - generic [ref=e142]:
                      - paragraph [ref=e143]: Nome
                      - paragraph [ref=e144]: Nome de memória da campanha (obrigatório). É o que aparece nas listas.
                    - generic [ref=e145]:
                      - paragraph [ref=e146]: Campanha UTM
                      - paragraph [ref=e147]: Valor exato do parâmetro utm_campaign aplicado aos links curtos da campanha (obrigatório). É este valor que vira contato na calculadora de funil.
                    - generic [ref=e148]:
                      - paragraph [ref=e149]: Ativa
                      - paragraph [ref=e150]: "Chave liga/desliga da campanha. Padrão: ligada."
                - generic [ref=e151]:
                  - heading "Dicas" [level=6] [ref=e152]
                  - list [ref=e153]:
                    - listitem [ref=e154]:
                      - paragraph [ref=e155]: "Crie a campanha antes do brief: o vínculo facilita o filtro por origem."
                    - listitem [ref=e156]:
                      - paragraph [ref=e157]: Nunca reaproveite o mesmo "UTM campaign" em duas campanhas vivas — os dados de contatos se misturam.
                    - listitem [ref=e158]:
                      - paragraph [ref=e159]: "Prefira valores semânticos e estáveis (ex.: \"atendente-julho\"), porque o histórico fica nos links já distribuídos."
              - generic [ref=e161]:
                - generic [ref=e162]:
                  - heading "Briefs" [level=2] [ref=e163]
                  - generic [ref=e164]: Planejamento
                  - generic [ref=e166]: /briefs
                - paragraph [ref=e168]: "Registrar a unidade de trabalho da esteira: o pedido de criação aprovado para geração. É aqui que nasce toda peça (UC-01)."
                - generic [ref=e169]:
                  - heading "Como usar" [level=6] [ref=e170]
                  - list [ref=e171]:
                    - listitem [ref=e172]:
                      - paragraph [ref=e173]: Abra Planejamento › Briefs e clique em "Novo brief".
                    - listitem [ref=e174]:
                      - paragraph [ref=e175]: Preencha "Título", "Tema", "Objetivo" e "Formato" (os quatro são obrigatórios).
                    - listitem [ref=e176]:
                      - paragraph [ref=e177]: Vincule "Campanha" e "Canal" para dar contexto e destino à peça.
                    - listitem [ref=e178]:
                      - paragraph [ref=e179]: Sequencia a execução escolhendo "Agente" e, se precisar fugir do padrão, um JSON de "Overrides de modelo".
                    - listitem [ref=e180]:
                      - paragraph [ref=e181]: "Defina \"Prazo\" (data mínima: hoje) e registre o que couber em \"Observações\"."
                    - listitem [ref=e182]:
                      - paragraph [ref=e183]: Salve. O brief entra como rascunho; a transição de "Status" acontece pelo fluxo de aprovação no backend, não pelo formulário.
                - generic [ref=e184]:
                  - heading "Campos e ações principais" [level=6] [ref=e185]
                  - generic [ref=e186]:
                    - generic [ref=e187]:
                      - paragraph [ref=e188]: Título
                      - paragraph [ref=e189]: Nome curto do pedido (obrigatório).
                    - generic [ref=e190]:
                      - paragraph [ref=e191]: Tema
                      - paragraph [ref=e192]: Assunto do conteúdo (obrigatório).
                    - generic [ref=e193]:
                      - paragraph [ref=e194]: Objetivo
                      - paragraph [ref=e195]: "Finalidade da peça: Atrair, Vender, Provar ou Educar (obrigatório)."
                    - generic [ref=e196]:
                      - paragraph [ref=e197]: Formato
                      - paragraph [ref=e198]: "Tipo de entrega: Arte, Vídeo 30s, Vídeo 60s, Short ou Carrossel (obrigatório)."
                    - generic [ref=e199]:
                      - paragraph [ref=e200]: Campanha
                      - paragraph [ref=e201]: Seleção da campanha vinculada.
                    - generic [ref=e202]:
                      - paragraph [ref=e203]: Canal
                      - paragraph [ref=e204]: Canal de destino pretendido (seleção).
                    - generic [ref=e205]:
                      - paragraph [ref=e206]: Prazo
                      - paragraph [ref=e207]: Data-limite; o fluxo valida a regra de data mínima (hoje).
                    - generic [ref=e208]:
                      - paragraph [ref=e209]: Agente
                      - paragraph [ref=e210]: Agente executor cadastrado em Configurações › Agentes.
                    - generic [ref=e211]:
                      - paragraph [ref=e212]: Substituições de modelo
                      - paragraph [ref=e213]: JSON opcional com substituições de modelo/prompt só para este brief.
                    - generic [ref=e214]:
                      - paragraph [ref=e215]: Status
                      - paragraph [ref=e216]: Rascunho, Aprovado (geração), Em produção, Concluído ou Cancelado — transição SOMENTE pelo fluxo de aprovação (não editável no formulário).
                    - generic [ref=e217]:
                      - paragraph [ref=e218]: Observações
                      - paragraph [ref=e219]: Texto livre de contexto para quem executa.
                    - generic [ref=e220]:
                      - paragraph [ref=e221]: Criado por
                      - paragraph [ref=e222]: Autor do brief.
                - generic [ref=e223]:
                  - heading "Dicas" [level=6] [ref=e224]
                  - list [ref=e225]:
                    - listitem [ref=e226]:
                      - paragraph [ref=e227]: "Brief bem escrito hoje economiza recusa amanhã: Tema e Observações carregam a intenção."
                    - listitem [ref=e228]:
                      - paragraph [ref=e229]: Quando o brief chega pela API de um agente, ele entra como rascunho aguardando aprovação — nenhum agente dispara geração sozinho (UC-10).
                    - listitem [ref=e230]:
                      - paragraph [ref=e231]: Use Overrides apenas quando o preset do agente não servir; o padrão já vem do vínculo Agente › Modelo.
              - generic [ref=e233]:
                - generic [ref=e234]:
                  - heading "Séries" [level=2] [ref=e235]
                  - generic [ref=e236]: Planejamento
                  - generic [ref=e238]: /series
                - paragraph [ref=e240]: Transformar um tema mestre que funciona em N briefs de uma vez (geração em cadeia), o caminho entre o Analytics e o volume (UC-06).
                - generic [ref=e241]:
                  - heading "Como usar" [level=6] [ref=e242]
                  - list [ref=e243]:
                    - listitem [ref=e244]:
                      - paragraph [ref=e245]: Abra Planejamento › Séries e clique em "Nova série".
                    - listitem [ref=e246]:
                      - paragraph [ref=e247]: "Escreva o \"Tema mestre\" (ex.: \"10 erros de síndicos\")."
                    - listitem [ref=e248]:
                      - paragraph [ref=e249]: Informe "Nº de briefs" — entre 2 e 50.
                    - listitem [ref=e250]:
                      - paragraph [ref=e251]: Opcionalmente selecione um "Brief de origem" para ancorar a série em um tema validado.
                    - listitem [ref=e252]:
                      - paragraph [ref=e253]: Salve e acompanhe os briefs derivados na tela Briefs; o "Status" da série avança de Rascunho para Gerada e depois Concluída.
                - generic [ref=e254]:
                  - heading "Campos e ações principais" [level=6] [ref=e255]
                  - generic [ref=e256]:
                    - generic [ref=e257]:
                      - paragraph [ref=e258]: Tema mestre
                      - paragraph [ref=e259]: Assunto-raiz da série (obrigatório).
                    - generic [ref=e260]:
                      - paragraph [ref=e261]: Nº de briefs
                      - paragraph [ref=e262]: "Quantidade de briefs derivados: mínimo 2, máximo 50 (obrigatório)."
                    - generic [ref=e263]:
                      - paragraph [ref=e264]: Brief de origem
                      - paragraph [ref=e265]: Brief existente que inspirou a série.
                    - generic [ref=e266]:
                      - paragraph [ref=e267]: Status
                      - paragraph [ref=e268]: Rascunho, Gerada ou Concluída.
                - generic [ref=e269]:
                  - heading "Dicas" [level=6] [ref=e270]
                  - list [ref=e271]:
                    - listitem [ref=e272]:
                      - paragraph [ref=e273]: "Série é o que fecha o ciclo: o tema que gerou contatos no Analytics vira série a partir do topo do ranking."
                    - listitem [ref=e274]:
                      - paragraph [ref=e275]: Nº de briefs acima de 10 consome orçamento de uma só vez — confira a semana em Orçamentos antes.
              - generic [ref=e277]:
                - generic [ref=e278]:
                  - heading "Jobs" [level=2] [ref=e279]
                  - generic [ref=e280]: Produção
                  - generic [ref=e282]: /jobs
                - paragraph [ref=e284]: "Acompanhar a execução: cada job é uma etapa de geração (roteiro, imagem, TTS, render, montagem, verificação) escrita pelo orquestrador, com custo e log por etapa. A UI monitora, não opera."
                - generic [ref=e285]:
                  - heading "Como usar" [level=6] [ref=e286]
                  - list [ref=e287]:
                    - listitem [ref=e288]:
                      - paragraph [ref=e289]: Abra Produção › Jobs — a lista vem ordenada do mais recente para o mais antigo.
                    - listitem [ref=e290]:
                      - paragraph [ref=e291]: Use "Filtrar registros..." para achar jobs de um brief, tipo ou status.
                    - listitem [ref=e292]:
                      - paragraph [ref=e293]: Consulte "Prompt final", "Custo estimado", "Custo real", "Tokens usados" e "Logs" para diagnosticar a execução.
                    - listitem [ref=e294]:
                      - paragraph [ref=e295]: Job que falha passa por retry automático do orquestrador (campo "Tentativa"); esgotado o retry, vira Falho e o operador é notificado — a fila nunca trava.
                    - listitem [ref=e296]:
                      - paragraph [ref=e297]: "Evite criar ou editar jobs pelo formulário: provider, modelo, custo real, status e logs são de responsabilidade do orquestrador."
                - generic [ref=e298]:
                  - heading "Campos e ações principais" [level=6] [ref=e299]
                  - generic [ref=e300]:
                    - generic [ref=e301]:
                      - paragraph [ref=e302]: Brief
                      - paragraph [ref=e303]: Brief que originou o job (seleção).
                    - generic [ref=e304]:
                      - paragraph [ref=e305]: Tipo
                      - paragraph [ref=e306]: "Etapa da esteira: Roteiro, Imagem, TTS, Render, Montagem ou Verificação."
                    - generic [ref=e307]:
                      - paragraph [ref=e308]: Provedor
                      - paragraph [ref=e309]: Provedor usado — definido pelo orquestrador (somente leitura).
                    - generic [ref=e310]:
                      - paragraph [ref=e311]: Modelo
                      - paragraph [ref=e312]: Modelo usado — definido pelo orquestrador (somente leitura).
                    - generic [ref=e313]:
                      - paragraph [ref=e314]: Prompt
                      - paragraph [ref=e315]: Prompt solicitado na abertura do job.
                    - generic [ref=e316]:
                      - paragraph [ref=e317]: Prompt final
                      - paragraph [ref=e318]: Prompt efetivo montado pelo orquestrador (somente leitura).
                    - generic [ref=e319]:
                      - paragraph [ref=e320]: Custo estimado
                      - paragraph [ref=e321]: Estimativa em reais (a coluna guarda centavos de BRL).
                    - generic [ref=e322]:
                      - paragraph [ref=e323]: Custo real
                      - paragraph [ref=e324]: Custo apurado ao concluir o job — escrito pelo orquestrador (somente leitura).
                    - generic [ref=e325]:
                      - paragraph [ref=e326]: Status
                      - paragraph [ref=e327]: Fila, Gerando, Pronto, Falho ou Cancelado — escrita via orquestrador.
                    - generic [ref=e328]:
                      - paragraph [ref=e329]: Tentativa
                      - paragraph [ref=e330]: Número da tentativa atual do retry (somente leitura).
                    - generic [ref=e331]:
                      - paragraph [ref=e332]: Revisão
                      - paragraph [ref=e333]: Revisão da peça associada (rev) (somente leitura).
                    - generic [ref=e334]:
                      - paragraph [ref=e335]: Logs
                      - paragraph [ref=e336]: JSON de log da execução (somente leitura).
                    - generic [ref=e337]:
                      - paragraph [ref=e338]: Início
                      - paragraph [ref=e339]: Início da execução (somente leitura).
                    - generic [ref=e340]:
                      - paragraph [ref=e341]: Fim
                      - paragraph [ref=e342]: Fim da execução (somente leitura).
                    - generic [ref=e343]:
                      - paragraph [ref=e344]: Tokens usados
                      - paragraph [ref=e345]: Consumo de tokens do job (somente leitura).
                    - generic [ref=e346]:
                      - paragraph [ref=e347]: Duração (segundos)
                      - paragraph [ref=e348]: Tempo de execução (somente leitura).
                - generic [ref=e349]:
                  - heading "Dicas" [level=6] [ref=e350]
                  - list [ref=e351]:
                    - listitem [ref=e352]:
                      - paragraph [ref=e353]: "Custo é parte da criação: compare \"Custo estimado\" com \"Custo real\" para calibrar orçamentos."
                    - listitem [ref=e354]:
                      - paragraph [ref=e355]: Job Falho notifica o operador; trate pela peça correspondente (rev nova), não editando o job.
                    - listitem [ref=e356]:
                      - paragraph [ref=e357]: "Tela somente-leitura na prática: os campos importantes chegam preenchidos pelo orquestrador."
              - generic [ref=e359]:
                - generic [ref=e360]:
                  - heading "Peças" [level=2] [ref=e361]
                  - generic [ref=e362]: Produção
                  - generic [ref=e364]: /pecas
                - paragraph [ref=e366]: "O produto da esteira: cada peça gerada, com sua revisão (rev) e seu lugar na máquina de estados fila → gerando → pronta → em revisão → aprovada → agendada → publicando → publicada → analisando (com falho/falha de publicação). Aqui você revisa e prepara para publicação."
                - generic [ref=e367]:
                  - heading "Como usar" [level=6] [ref=e368]
                  - list [ref=e369]:
                    - listitem [ref=e370]:
                      - paragraph [ref=e371]: Abra Produção › Peças e localize a peça (filtro por brief, canal ou status ajuda).
                    - listitem [ref=e372]:
                      - paragraph [ref=e373]: "Peça \"Pronta\": abra o registro, confira \"URL da arte final\" e \"URL da thumbnail\" e a \"Duração (segundos)\"."
                    - listitem [ref=e374]:
                      - paragraph [ref=e375]: Aprovação e recusa acontecem pelo kanban/fluxo de aprovação — o campo "Status" não é editável no formulário.
                    - listitem [ref=e376]:
                      - paragraph [ref=e377]: "Recusou? Comente em \"Comentários\" (tela filha de Peças): o comentário vira instrução de correção e a regeração cria a próxima \"Revisão\" — a versão anterior nunca é sobrescrita."
                    - listitem [ref=e378]:
                      - paragraph [ref=e379]: Para publicação automática futura, avalie a chave "Liberada para publish automático"; o padrão é Bloqueada.
                - generic [ref=e380]:
                  - heading "Campos e ações principais" [level=6] [ref=e381]
                  - generic [ref=e382]:
                    - generic [ref=e383]:
                      - paragraph [ref=e384]: Brief
                      - paragraph [ref=e385]: Brief de origem da peça (obrigatório).
                    - generic [ref=e386]:
                      - paragraph [ref=e387]: Revisão
                      - paragraph [ref=e388]: Número da versão da peça; começa em 1 e cresce a cada regeração.
                    - generic [ref=e389]:
                      - paragraph [ref=e390]: Formato
                      - paragraph [ref=e391]: Arte, Vídeo 30s, Vídeo 60s, Short ou Carrossel (obrigatório).
                    - generic [ref=e392]:
                      - paragraph [ref=e393]: Status
                      - paragraph [ref=e394]: Fila, Gerando, Pronta, Em revisão, Aprovada, Agendada, Publicando, Publicada, Analisando, Falho, Falha de publicação ou Cancelado — transição somente pelo kanban/aprovação.
                    - generic [ref=e395]:
                      - paragraph [ref=e396]: Canal
                      - paragraph [ref=e397]: Canal destino da peça (seleção).
                    - generic [ref=e398]:
                      - paragraph [ref=e399]: URL da arte final
                      - paragraph [ref=e400]: Endereço do arquivo final.
                    - generic [ref=e401]:
                      - paragraph [ref=e402]: URL da thumbnail
                      - paragraph [ref=e403]: Endereço da miniatura.
                    - generic [ref=e404]:
                      - paragraph [ref=e405]: Metadados
                      - paragraph [ref=e406]: JSON livre de metadados técnicos da peça.
                    - generic [ref=e407]:
                      - paragraph [ref=e408]: Liberada para publish automático
                      - paragraph [ref=e409]: "Chave Bloqueada/Liberada (padrão: Bloqueada). Liberada = pode ser publicada sem revisão manual."
                    - generic [ref=e410]:
                      - paragraph [ref=e411]: Peça de origem
                      - paragraph [ref=e412]: Versão anterior da mesma peça (histórico de revisões).
                    - generic [ref=e413]:
                      - paragraph [ref=e414]: Duração (segundos)
                      - paragraph [ref=e415]: Duração da peça em segundos.
                    - generic [ref=e416]:
                      - paragraph [ref=e417]: Comentários
                      - paragraph [ref=e418]: "Ação na linha que abre a tela filha \"Comentários da peça\": registre \"Autor\" e \"Comentário\" (obrigatórios) ao recusar — a recusa injeta a instrução na próxima revisão."
                - generic [ref=e419]:
                  - heading "Dicas" [level=6] [ref=e420]
                  - list [ref=e421]:
                    - listitem [ref=e422]:
                      - paragraph [ref=e423]: "Sem checklist cumprido a peça não chega como Pronta: duração, sincronismo, legibilidade e áudio já foram verificados na produção."
                    - listitem [ref=e424]:
                      - paragraph [ref=e425]: "Peça Publicada é imutável: correção de publicada nasce como peça derivada (\"Peça de origem\"), nunca como edição."
                    - listitem [ref=e426]:
                      - paragraph [ref=e427]: Mantenha "Liberada para publish automático" desligada até decidir a política de auto-publicação — aprovação do Alexandre precede qualquer publicação.
              - generic [ref=e429]:
                - generic [ref=e430]:
                  - heading "Assets" [level=2] [ref=e431]
                  - generic [ref=e432]: Biblioteca
                  - generic [ref=e434]: /assets
                - paragraph [ref=e436]: Acervo de mídias reutilizáveis (imagem, vídeo, áudio, roteiro, slide HTML) com deduplicação por hash e tags para busca — é o estoque que evita gerar duas vezes.
                - generic [ref=e437]:
                  - heading "Como usar" [level=6] [ref=e438]
                  - list [ref=e439]:
                    - listitem [ref=e440]:
                      - paragraph [ref=e441]: Abra Biblioteca › Assets.
                    - listitem [ref=e442]:
                      - paragraph [ref=e443]: Ao registrar um upload, preencha "URL" (obrigatório) e "Hash" com a assinatura do conteúdo — hash repetido é recusa da política de dedup.
                    - listitem [ref=e444]:
                      - paragraph [ref=e445]: Classifique "Tipo" e "Origem" (Job para o que veio da esteira, Upload para o que você trouxe).
                    - listitem [ref=e446]:
                      - paragraph [ref=e447]: Vincule "Job", "Peça de origem", "Tema" e "Campanha" quando houver — é isso que torna o acervo pesquisável.
                    - listitem [ref=e448]:
                      - paragraph [ref=e449]: Use "Tags" (lista JSON) para as buscas do dia a dia.
                - generic [ref=e450]:
                  - heading "Campos e ações principais" [level=6] [ref=e451]
                  - generic [ref=e452]:
                    - generic [ref=e453]:
                      - paragraph [ref=e454]: Tipo
                      - paragraph [ref=e455]: Imagem, Vídeo, Áudio, Roteiro, Slide HTML ou Outro.
                    - generic [ref=e456]:
                      - paragraph [ref=e457]: URL
                      - paragraph [ref=e458]: Endereço da mídia no storage (obrigatório).
                    - generic [ref=e459]:
                      - paragraph [ref=e460]: Hash
                      - paragraph [ref=e461]: Assinatura única do conteúdo — evita duplicidade; não repetir.
                    - generic [ref=e462]:
                      - paragraph [ref=e463]: Tags
                      - paragraph [ref=e464]: Lista JSON de tags para busca.
                    - generic [ref=e465]:
                      - paragraph [ref=e466]: Origem
                      - paragraph [ref=e467]: Job (gerado na esteira) ou Upload (trazido manualmente).
                    - generic [ref=e468]:
                      - paragraph [ref=e469]: Job
                      - paragraph [ref=e470]: Job que gerou o asset (seleção).
                    - generic [ref=e471]:
                      - paragraph [ref=e472]: Peça de origem
                      - paragraph [ref=e473]: Peça da qual o asset deriva (seleção).
                    - generic [ref=e474]:
                      - paragraph [ref=e475]: Tema
                      - paragraph [ref=e476]: Assunto do asset.
                    - generic [ref=e477]:
                      - paragraph [ref=e478]: Campanha
                      - paragraph [ref=e479]: Campanha à qual pertence (seleção).
                - generic [ref=e480]:
                  - heading "Dicas" [level=6] [ref=e481]
                  - list [ref=e482]:
                    - listitem [ref=e483]:
                      - paragraph [ref=e484]: "Antes de gerar, procure: asset reutilizado tem custo zero."
                    - listitem [ref=e485]:
                      - paragraph [ref=e486]: Publicadas nunca são apagadas — a política de limpeza só toca o que não virou peça publicada.
              - generic [ref=e488]:
                - generic [ref=e489]:
                  - heading "Canais" [level=2] [ref=e490]
                  - generic [ref=e491]: Publicação
                  - generic [ref=e493]: /canais
                - paragraph [ref=e495]: Cadastrar os destinos de publicação (YouTube, Instagram, TikTok, LinkedIn) e vincular cada canal à conta que publica, com sua janela fixa de postagem.
                - generic [ref=e496]:
                  - heading "Como usar" [level=6] [ref=e497]
                  - list [ref=e498]:
                    - listitem [ref=e499]:
                      - paragraph [ref=e500]: Abra Publicação › Canais e clique em "Novo canal".
                    - listitem [ref=e501]:
                      - paragraph [ref=e502]: Escolha "Tipo" e dê um "Nome" (os dois obrigatórios).
                    - listitem [ref=e503]:
                      - paragraph [ref=e504]: Vincule a "Conta" já conectada em Publicação › Contas.
                    - listitem [ref=e505]:
                      - paragraph [ref=e506]: "Defina a \"Janela padrão\" de postagem (faixa/horário, ex.: 19h diário)."
                    - listitem [ref=e507]:
                      - paragraph [ref=e508]: Marque "Canal padrão" se ele for o destino automático quando nada for especificado.
                - generic [ref=e509]:
                  - heading "Campos e ações principais" [level=6] [ref=e510]
                  - generic [ref=e511]:
                    - generic [ref=e512]:
                      - paragraph [ref=e513]: Tipo
                      - paragraph [ref=e514]: YouTube, Instagram, TikTok ou LinkedIn (obrigatório).
                    - generic [ref=e515]:
                      - paragraph [ref=e516]: Nome
                      - paragraph [ref=e517]: Nome do canal para exibição (obrigatório).
                    - generic [ref=e518]:
                      - paragraph [ref=e519]: Conta
                      - paragraph [ref=e520]: Conta de publicação vinculada (seleção).
                    - generic [ref=e521]:
                      - paragraph [ref=e522]: Janela padrão
                      - paragraph [ref=e523]: Faixa/horário padrão de publicação do canal.
                    - generic [ref=e524]:
                      - paragraph [ref=e525]: Canal padrão
                      - paragraph [ref=e526]: Chave que marca este como o destino padrão.
                - generic [ref=e527]:
                  - heading "Dicas" [level=6] [ref=e528]
                  - list [ref=e529]:
                    - listitem [ref=e530]:
                      - paragraph [ref=e531]: "A janela padrão aqui é o que segura o agendamento coerente (ex.: 19h) — preencha."
                    - listitem [ref=e532]:
                      - paragraph [ref=e533]: "Canal sem conta vinculada não publica: passe primeiro em Contas."
              - generic [ref=e535]:
                - generic [ref=e536]:
                  - heading "Contas" [level=2] [ref=e537]
                  - generic [ref=e538]: Publicação
                  - generic [ref=e540]: /contas
                - paragraph [ref=e542]: "Cadastrar contas externas de publicação. O segredo OAuth nunca aparece aqui: a tela guarda apenas o ponteiro para o cofre (REQ-D-010)."
                - generic [ref=e543]:
                  - heading "Como usar" [level=6] [ref=e544]
                  - list [ref=e545]:
                    - listitem [ref=e546]:
                      - paragraph [ref=e547]: Abra Publicação › Contas e clique em "Nova conta".
                    - listitem [ref=e548]:
                      - paragraph [ref=e549]: Escolha "Tipo de canal" e escreva o "Rótulo" (obrigatórios).
                    - listitem [ref=e550]:
                      - paragraph [ref=e551]: Registre os "Scopes" aprovados para a conta.
                    - listitem [ref=e552]:
                      - paragraph [ref=e553]: A conexão real (OAuth) e o teste de conexão atualizam "Status da credencial" e "Verificado em" — esses campos não são editáveis no formulário.
                    - listitem [ref=e554]:
                      - paragraph [ref=e555]: A "Referência no cofre" é gravada pelo fluxo de conexão; confira que existe, nunca tente preenchê-la com segredo.
                - generic [ref=e556]:
                  - heading "Campos e ações principais" [level=6] [ref=e557]
                  - generic [ref=e558]:
                    - generic [ref=e559]:
                      - paragraph [ref=e560]: Tipo de canal
                      - paragraph [ref=e561]: YouTube, Instagram, TikTok ou LinkedIn (obrigatório).
                    - generic [ref=e562]:
                      - paragraph [ref=e563]: Rótulo
                      - paragraph [ref=e564]: Nome de exibição da conta (obrigatório).
                    - generic [ref=e565]:
                      - paragraph [ref=e566]: Escopos
                      - paragraph [ref=e567]: "Escopos OAuth aprovados (ex.: upload + analytics)."
                    - generic [ref=e568]:
                      - paragraph [ref=e569]: Status da credencial
                      - paragraph [ref=e570]: Desconectada, Conectada, Expirada ou Erro — atualizado pelo fluxo de conexão (somente leitura).
                    - generic [ref=e571]:
                      - paragraph [ref=e572]: Verificado em
                      - paragraph [ref=e573]: Data da última verificação de credencial (somente leitura).
                    - generic [ref=e574]:
                      - paragraph [ref=e575]: Referência no cofre
                      - paragraph [ref=e576]: Ponteiro do segredo no cofre cifrado — o segredo jamais é exibido ou armazenado aqui (somente leitura).
                - generic [ref=e577]:
                  - heading "Dicas" [level=6] [ref=e578]
                  - list [ref=e579]:
                    - listitem [ref=e580]:
                      - paragraph [ref=e581]: Status Expirada ou Erro = reconecte pelo fluxo OAuth antes de agendar qualquer publicação.
                    - listitem [ref=e582]:
                      - paragraph [ref=e583]: Um canal pode trocar de conta; a relação viva de publicação é Canal › Conta.
              - generic [ref=e585]:
                - generic [ref=e586]:
                  - heading "Publicações" [level=2] [ref=e587]
                  - generic [ref=e588]: Publicação
                  - generic [ref=e590]: /publicacoes
                - paragraph [ref=e592]: "Fila e histórico de publicações: o que foi agendado, o que saiu, com qual shortlink UTM, e as métricas de retorno (cliques e contatos) que fecham o funil."
                - generic [ref=e593]:
                  - heading "Como usar" [level=6] [ref=e594]
                  - list [ref=e595]:
                    - listitem [ref=e596]:
                      - paragraph [ref=e597]: Abra Publicação › Publicações e clique em "Nova publicação".
                    - listitem [ref=e598]:
                      - paragraph [ref=e599]: Selecione a "Peça" e o "Canal" (obrigatórios) — a agenda só aceita peça Aprovada (regra do fluxo).
                    - listitem [ref=e600]:
                      - paragraph [ref=e601]: "Defina \"Agendado para\" (data mínima: agora, respeitando a janela do canal)."
                    - listitem [ref=e602]:
                      - paragraph [ref=e603]: "No fluxo v1 (ManualPack): na hora agendada o sistema gera o pacote e notifica; você sobe no YouTube Studio e cola a URL — \"URL publicada\", \"Shortlink\" e \"Short code\" são gravados pelo fluxo."
                    - listitem [ref=e604]:
                      - paragraph [ref=e605]: Acompanhe "Tentativas" e "Status"; falha de publicação gera retry e alerta, sem travar a fila.
                    - listitem [ref=e606]:
                      - paragraph [ref=e607]: "Devolução do funil: \"Cliques\", \"Contatos\" e \"Métricas\" (JSON) retornam aqui via shortlink — é o dado que alimenta a calculadora de funil."
                - generic [ref=e608]:
                  - heading "Campos e ações principais" [level=6] [ref=e609]
                  - generic [ref=e610]:
                    - generic [ref=e611]:
                      - paragraph [ref=e612]: Peça
                      - paragraph [ref=e613]: Peça a publicar (obrigatório; somente aprovada agenda).
                    - generic [ref=e614]:
                      - paragraph [ref=e615]: Canal
                      - paragraph [ref=e616]: Canal de destino (obrigatório).
                    - generic [ref=e617]:
                      - paragraph [ref=e618]: Agendado para
                      - paragraph [ref=e619]: "Data/hora da publicação; regra de data mínima: agora."
                    - generic [ref=e620]:
                      - paragraph [ref=e621]: Tentativas
                      - paragraph [ref=e622]: Contagem de tentativas de publish (somente leitura).
                    - generic [ref=e623]:
                      - paragraph [ref=e624]: Status
                      - paragraph [ref=e625]: Agendada, Publicando, Publicada, Falha de publicação, Manual pendente ou Cancelada — transições pelo fluxo (somente leitura).
                    - generic [ref=e626]:
                      - paragraph [ref=e627]: URL publicada
                      - paragraph [ref=e628]: Endereço final no canal (gravado pelo fluxo).
                    - generic [ref=e629]:
                      - paragraph [ref=e630]: Shortlink
                      - paragraph [ref=e631]: Link curto com UTM da peça (gravado pelo fluxo).
                    - generic [ref=e632]:
                      - paragraph [ref=e633]: Short code
                      - paragraph [ref=e634]: Código único do shortlink — é o identificador do rastreamento (somente leitura).
                    - generic [ref=e635]:
                      - paragraph [ref=e636]: Cliques
                      - paragraph [ref=e637]: Cliques acumulados no shortlink (somente leitura).
                    - generic [ref=e638]:
                      - paragraph [ref=e639]: Contatos
                      - paragraph [ref=e640]: Contatos gerados via link (somente leitura).
                    - generic [ref=e641]:
                      - paragraph [ref=e642]: Métricas
                      - paragraph [ref=e643]: JSON de métricas de retorno (somente leitura).
                - generic [ref=e644]:
                  - heading "Dicas" [level=6] [ref=e645]
                  - list [ref=e646]:
                    - listitem [ref=e647]:
                      - paragraph [ref=e648]: "Nada é publicado sem aprovação: a agenda recusa peça fora de Aprovada."
                    - listitem [ref=e649]:
                      - paragraph [ref=e650]: Antes de publicar, confirme a política de "Liberada para publish automático" na peça — com chave desligada, o caminho é o ManualPack.
                    - listitem [ref=e651]:
                      - paragraph [ref=e652]: Cadastre peça e canal na mesma campanha/UTM para o shortlink herdar a rastreabilidade correta.
              - generic [ref=e654]:
                - generic [ref=e655]:
                  - heading "Agentes" [level=2] [ref=e656]
                  - generic [ref=e657]: Configurações
                  - generic [ref=e659]: /agentes_config
                - paragraph [ref=e661]: Cadastrar os agentes executores que a esteira usa para gerar (o Produtor e cia.), com o modelo padrão de cada um.
                - generic [ref=e662]:
                  - heading "Como usar" [level=6] [ref=e663]
                  - list [ref=e664]:
                    - listitem [ref=e665]:
                      - paragraph [ref=e666]: Abra Configurações › Agentes e clique em "Novo agente".
                    - listitem [ref=e667]:
                      - paragraph [ref=e668]: Preencha "Nome" e "ID do agente" (obrigatórios) — o ID é o identificador externo único usado pelo motor.
                    - listitem [ref=e669]:
                      - paragraph [ref=e670]: Selecione o "Modelo padrão" entre os cadastrados em Provedores & Modelos.
                    - listitem [ref=e671]:
                      - paragraph [ref=e672]: Ative ou desative com a chave "Ativo".
                    - listitem [ref=e673]:
                      - paragraph [ref=e674]: Vincule os briefs ao agente pela tela Briefs.
                - generic [ref=e675]:
                  - heading "Campos e ações principais" [level=6] [ref=e676]
                  - generic [ref=e677]:
                    - generic [ref=e678]:
                      - paragraph [ref=e679]: Nome
                      - paragraph [ref=e680]: Nome de exibição do agente (obrigatório).
                    - generic [ref=e681]:
                      - paragraph [ref=e682]: ID do agente
                      - paragraph [ref=e683]: "Identificador externo único, ex.: slug no motor (obrigatório, não duplicar)."
                    - generic [ref=e684]:
                      - paragraph [ref=e685]: Modelo padrão
                      - paragraph [ref=e686]: Provedor/modelo default do agente (seleção).
                    - generic [ref=e687]:
                      - paragraph [ref=e688]: Ativo
                      - paragraph [ref=e689]: Chave que habilita o agente para uso.
                - generic [ref=e690]:
                  - heading "Dicas" [level=6] [ref=e691]
                  - list [ref=e692]:
                    - listitem [ref=e693]:
                      - paragraph [ref=e694]: Agente inativo some das escolhas novas, mas o histórico de jobs fica intacto.
                    - listitem [ref=e695]:
                      - paragraph [ref=e696]: "O preset sensato vive aqui: ajuste o modelo padrão do agente em vez de fazer override em cada brief."
              - generic [ref=e698]:
                - generic [ref=e699]:
                  - heading "Provedores & Modelos" [level=2] [ref=e700]
                  - generic [ref=e701]: Configurações
                  - generic [ref=e703]: /provedores_modelos
                - paragraph [ref=e705]: Inventário de provedores e modelos de geração (LLM, Imagem, Vídeo, TTS) com endpoint, custo unitário e a chave apontada para o cofre cifrado — a chave nunca aparece no formulário (REQ-D-004).
                - generic [ref=e706]:
                  - heading "Como usar" [level=6] [ref=e707]
                  - list [ref=e708]:
                    - listitem [ref=e709]:
                      - paragraph [ref=e710]: Abra Configurações › Provedores & Modelos e clique em "Novo provedor".
                    - listitem [ref=e711]:
                      - paragraph [ref=e712]: Preencha "Nome" (obrigatório) e escolha o "Tipo" (LLM, Imagem, Vídeo ou TTS).
                    - listitem [ref=e713]:
                      - paragraph [ref=e714]: Configure o "Endpoint" do serviço.
                    - listitem [ref=e715]:
                      - paragraph [ref=e716]: "Defina \"Custo unitário\" (em reais) e a \"Unidade de custo\" (ex.: token, imagem, segundo) — é isso que alimenta a estimativa nos Jobs e o guard-rail do orçamento."
                    - listitem [ref=e717]:
                      - paragraph [ref=e718]: A "Chave no cofre" é registrada pelo fluxo seguro e fica visível só como ponteiro.
                    - listitem [ref=e719]:
                      - paragraph [ref=e720]: Use "Ativo" para entrar/sair de serviço sem apagar o cadastro.
                - generic [ref=e721]:
                  - heading "Campos e ações principais" [level=6] [ref=e722]
                  - generic [ref=e723]:
                    - generic [ref=e724]:
                      - paragraph [ref=e725]: Nome
                      - paragraph [ref=e726]: Nome do provedor/modelo (obrigatório).
                    - generic [ref=e727]:
                      - paragraph [ref=e728]: Tipo
                      - paragraph [ref=e729]: LLM, Imagem, Vídeo ou TTS.
                    - generic [ref=e730]:
                      - paragraph [ref=e731]: Endpoint
                      - paragraph [ref=e732]: URL do serviço.
                    - generic [ref=e733]:
                      - paragraph [ref=e734]: Ativo
                      - paragraph [ref=e735]: Chave que habilita o provedor para a esteira.
                    - generic [ref=e736]:
                      - paragraph [ref=e737]: Custo unitário
                      - paragraph [ref=e738]: Custo por unidade em reais (a coluna guarda centavos de BRL).
                    - generic [ref=e739]:
                      - paragraph [ref=e740]: Unidade de custo
                      - paragraph [ref=e741]: "Base da cobrança: token, imagem, segundo etc."
                    - generic [ref=e742]:
                      - paragraph [ref=e743]: Chave no cofre
                      - paragraph [ref=e744]: Ponteiro da API key cifrada — a chave jamais aparece aqui (somente leitura).
                - generic [ref=e745]:
                  - heading "Dicas" [level=6] [ref=e746]
                  - list [ref=e747]:
                    - listitem [ref=e748]:
                      - paragraph [ref=e749]: Provedor sem custo unitário gera estimativa às cegas no job — preencha antes de usar.
                    - listitem [ref=e750]:
                      - paragraph [ref=e751]: Desativar é reversível; excluir quebra vínculos de agentes e jobs históricos.
              - generic [ref=e753]:
                - generic [ref=e754]:
                  - heading "Parâmetros & Brand Kit" [level=2] [ref=e755]
                  - generic [ref=e756]: Configurações
                  - generic [ref=e758]: /configuracoes
                - paragraph [ref=e760]: "Registro chave/valor do sistema: identidade visual (brandkit), voz padrão do TTS, termos bloqueados pela regra faceless e demais parâmetros lidos pela esteira."
                - generic [ref=e761]:
                  - heading "Como usar" [level=6] [ref=e762]
                  - list [ref=e763]:
                    - listitem [ref=e764]:
                      - paragraph [ref=e765]: Abra Configurações › Parâmetros & Brand Kit.
                    - listitem [ref=e766]:
                      - paragraph [ref=e767]: Para ajustar um parâmetro existente, localize a chave e use "Editar".
                    - listitem [ref=e768]:
                      - paragraph [ref=e769]: Para um parâmetro novo, clique em "Nova configuração" com "Chave" única, "Valor" em JSON e uma "Descrição" clara.
                    - listitem [ref=e770]:
                      - paragraph [ref=e771]: "Chaves conhecidas: brandkit (cores, fontes, logo), voz_tts_padrao (voz pt-BR configurável), termos_bloqueados (palavras que nenhum prompt pode conter)."
                - generic [ref=e772]:
                  - heading "Campos e ações principais" [level=6] [ref=e773]
                  - generic [ref=e774]:
                    - generic [ref=e775]:
                      - paragraph [ref=e776]: Chave
                      - paragraph [ref=e777]: "Identificador único do parâmetro (obrigatório; ex.: brandkit)."
                    - generic [ref=e778]:
                      - paragraph [ref=e779]: Valor
                      - paragraph [ref=e780]: Conteúdo em JSON, formato livre conforme a chave.
                    - generic [ref=e781]:
                      - paragraph [ref=e782]: Descrição
                      - paragraph [ref=e783]: Para que serve o parâmetro — escreva, o próximo leitor agradece.
                - generic [ref=e784]:
                  - heading "Dicas" [level=6] [ref=e785]
                  - list [ref=e786]:
                    - listitem [ref=e787]:
                      - paragraph [ref=e788]: "termos_bloqueados é a regra faceless de código, não de confiança: o que estiver aqui é barrado em prompt e asset."
                    - listitem [ref=e789]:
                      - paragraph [ref=e790]: Mudou voz_tts_padrao? Afeta as próximas gerações; revisões antigas permanecem como saíram.
              - generic [ref=e792]:
                - generic [ref=e793]:
                  - heading "Orçamentos" [level=2] [ref=e794]
                  - generic [ref=e795]: Governança
                  - generic [ref=e797]: /orcamentos
                - paragraph [ref=e799]: "Controle do gasto semanal de geração: um registro por semana ISO com limite, gasto consolidado e alertas — o painel do guard-rail (UC-09)."
                - generic [ref=e800]:
                  - heading "Como usar" [level=6] [ref=e801]
                  - list [ref=e802]:
                    - listitem [ref=e803]:
                      - paragraph [ref=e804]: Abra Governança › Orçamentos e clique em "Novo orçamento".
                    - listitem [ref=e805]:
                      - paragraph [ref=e806]: Informe a "Semana (ISO)" no formato 2026-W49 (uma por registro) e o "Limite semanal" em reais.
                    - listitem [ref=e807]:
                      - paragraph [ref=e808]: "\"Gasto atual\" é consolidado pelos fluxos de geração — não é para editar à mão."
                    - listitem [ref=e809]:
                      - paragraph [ref=e810]: Ao chegar em 80% do limite, o sistema registra alerta no campo "Alertas"; em 100%, nova geração exige "Confirmação do administrador".
                    - listitem [ref=e811]:
                      - paragraph [ref=e812]: Consulte esta tela antes de criar séries volumosas ou jobs caros.
                - generic [ref=e813]:
                  - heading "Campos e ações principais" [level=6] [ref=e814]
                  - generic [ref=e815]:
                    - generic [ref=e816]:
                      - paragraph [ref=e817]: Semana (ISO)
                      - paragraph [ref=e818]: "Semana no formato ISO (ex.: 2026-W49) — obrigatória e única por registro."
                    - generic [ref=e819]:
                      - paragraph [ref=e820]: Limite semanal
                      - paragraph [ref=e821]: Teto de gasto da semana em reais (a coluna guarda centavos de BRL) (obrigatório).
                    - generic [ref=e822]:
                      - paragraph [ref=e823]: Gasto atual
                      - paragraph [ref=e824]: Consolidado pelos fluxos de geração (somente leitura).
                    - generic [ref=e825]:
                      - paragraph [ref=e826]: Alertas
                      - paragraph [ref=e827]: JSON dos avisos de estouro já emitidos (80%/100%).
                    - generic [ref=e828]:
                      - paragraph [ref=e829]: Confirmação do administrador
                      - paragraph [ref=e830]: Chave que libera gasto acima de 100% do limite.
                - generic [ref=e831]:
                  - heading "Dicas" [level=6] [ref=e832]
                  - list [ref=e833]:
                    - listitem [ref=e834]:
                      - paragraph [ref=e835]: "Estouro sem confirmação não acontece: o fluxo bloqueia, a confirmação é sua decisão."
                    - listitem [ref=e836]:
                      - paragraph [ref=e837]: Valores exibidos em reais; a base guarda centavos — não divida nem multiplique manualmente.
              - generic [ref=e839]:
                - generic [ref=e840]:
                  - heading "Auditoria" [level=2] [ref=e841]
                  - generic [ref=e842]: Governança
                  - generic [ref=e844]: /audit_log
                - paragraph [ref=e846]: "Trilha de auditoria de tudo que importa: quem fez o quê, em qual entidade, quando e com qual payload. Somente leitura — sem criação, edição ou exclusão pela UI (REQ-D-014)."
                - generic [ref=e847]:
                  - heading "Como usar" [level=6] [ref=e848]
                  - list [ref=e849]:
                    - listitem [ref=e850]:
                      - paragraph [ref=e851]: Abra Governança › Auditoria.
                    - listitem [ref=e852]:
                      - paragraph [ref=e853]: Use "Filtrar registros..." para buscar por "Ator", "Ação" ou "Entidade".
                    - listitem [ref=e854]:
                      - paragraph [ref=e855]: Abra o "Payload" (JSON) do registro para ver o detalhe do evento.
                    - listitem [ref=e856]:
                      - paragraph [ref=e857]: "Cascos quentes: aprovação em lote, publicação, mudança de status e confirmação de estorno de orçamento — tudo deixa rastro aqui."
                - generic [ref=e858]:
                  - heading "Campos e ações principais" [level=6] [ref=e859]
                  - generic [ref=e860]:
                    - generic [ref=e861]:
                      - paragraph [ref=e862]: Ator
                      - paragraph [ref=e863]: Quem praticou a ação (usuário ou sistema).
                    - generic [ref=e864]:
                      - paragraph [ref=e865]: Ação
                      - paragraph [ref=e866]: "O que foi feito (ex.: aprovar, publicar)."
                    - generic [ref=e867]:
                      - paragraph [ref=e868]: Entidade
                      - paragraph [ref=e869]: "Tipo do registro afetado (ex.: peca, job)."
                    - generic [ref=e870]:
                      - paragraph [ref=e871]: ID da entidade
                      - paragraph [ref=e872]: Identificador do registro afetado.
                    - generic [ref=e873]:
                      - paragraph [ref=e874]: Payload
                      - paragraph [ref=e875]: JSON com os dados do evento.
                    - generic [ref=e876]:
                      - paragraph [ref=e877]: Data/hora
                      - paragraph [ref=e878]: Momento do registro.
                - generic [ref=e879]:
                  - heading "Dicas" [level=6] [ref=e880]
                  - list [ref=e881]:
                    - listitem [ref=e882]:
                      - paragraph [ref=e883]: "A tela não tem botão de novo/excluir por design: a trilha precisa ser confiável."
                    - listitem [ref=e884]:
                      - paragraph [ref=e885]: Dúvida sobre um estado? A resposta quase sempre está na Auditoria antes de estar no código.
            - generic [ref=e886]:
              - generic [ref=e887]:
                - heading "Ainda chegando" [level=2] [ref=e888]
                - paragraph [ref=e889]: Grupos que já existem no menu, mas cujas telas serão entregues em subtarefa própria. Nada aqui está disponível ainda.
              - generic [ref=e890]:
                - generic [ref=e891]:
                  - generic [ref=e892]:
                    - heading "Dashboard" [level=6] [ref=e893]
                    - generic [ref=e894]: em breve
                  - paragraph [ref=e896]: "O grupo já existe no menu, mas ainda não há telas nele: as telas de Dashboard serão criadas em subtarefa própria do plano."
                  - paragraph [ref=e897]: "Intenção documentada (docs/marketing-global.md): visão de abertura com jobs ativos, peças aguardando aprovação, agenda da semana, gasto semanal e contatos gerados por UTM."
                - generic [ref=e898]:
                  - generic [ref=e899]:
                    - heading "Analytics" [level=6] [ref=e900]
                    - generic [ref=e901]: em breve
                  - paragraph [ref=e903]: "O grupo já existe no menu, mas ainda não há telas nele: as telas de Analytics serão criadas em subtarefa própria do plano."
                  - paragraph [ref=e904]: "Intenção documentada (docs/marketing-global.md): desempenho por peça (views, curtidas, comentários, cliques) e ranking tema × formato × contatos, com caminho do topo do ranking para Série. Hoje os dados de cliques e contatos já são coletados na tela Publicações."
  - button "Abrir HelpDesk" [ref=e905] [cursor=pointer]
```

# Test source

```ts
  90  |     localStorage.setItem("bg.refreshToken", "e2e-refresh")
  91  |     localStorage.setItem("bg.projetoId", "11")
  92  |   })
  93  |   // /app em vez de /: o refresh→select-project assíncrono faria o
  94  |   // RootRedirect cair em /select antes do projeto estar definido; /app é a
  95  |   // rota final do sistema (RequireProject espera a hidratação).
  96  |   await page.goto("/app")
  97  |   // shell renderizada = projeto selecionado (o refresh→select-project é
  98  |   // assíncrono e pode cair em /select por um instante — clica para entrar).
  99  |   // card do projeto (CardActionArea com data-testid) OU botão "Acessar"
  100 |   // interno — ambos disparam selectProject; cobre hidratação lenta.
  101 |   const card = page.getByTestId("project-option-marketingglobal")
  102 |   const botao = page.getByRole("button", { name: "Acessar" })
  103 |   const emSelect = await card.isVisible({ timeout: 5_000 }).catch(() => false)
  104 |   if (emSelect) {
  105 |     await (await card.isVisible() ? card : botao).click({ timeout: 10_000 }).catch(async () => {
  106 |       await botao.click({ timeout: 10_000 })
  107 |     })
  108 |   } else {
  109 |     await expect(botao.first()).toBeVisible({ timeout: 20_000 })
  110 |     await botao.first().click()
  111 |   }
  112 |   // shell do sistema visível: drawer mobile fica keepMounted (oculto até
  113 |   // abrir) — a âncora estável é o <main> com o conteúdo da tela inicial.
  114 |   await expect(page.locator("main").first()).toBeVisible({ timeout: 20_000 })
  115 | }
  116 | 
  117 | async function navegar(page: Page, tela: Tela) {
  118 |   // O GeradorSistema do apps/web é não-controlado (sem react-router interno):
  119 |   // a navegação entre telas do menu usa o evento `bg:navigate` (contrato do
  120 |   // componente, packages/ui/src/components/GeradorSistema.tsx).
  121 |   await page.evaluate((rota: string) => {
  122 |     window.dispatchEvent(new CustomEvent("bg:navigate", { detail: { path: rota } }))
  123 |   }, tela.rota)
  124 |   const { testid, texto, css } = tela.ancora
  125 |   if (testid) await expect(page.getByTestId(testid).first()).toBeVisible({ timeout: 15_000 })
  126 |   else if (texto) await expect(page.getByText(texto, { exact: false }).first()).toBeVisible({ timeout: 15_000 })
  127 |   else if (css) await expect(page.locator(css).first()).toBeVisible({ timeout: 15_000 })
  128 |   // dá fôlego para dados assíncronos e reflow completarem
  129 |   await page.waitForTimeout(400)
  130 | }
  131 | 
  132 | interface MedidaOverflow {
  133 |   scrollWidth: number
  134 |   clientWidth: number
  135 |   piores: string[]
  136 | }
  137 | 
  138 | async function medirOverflow(page: Page): Promise<MedidaOverflow> {
  139 |   return page.evaluate(() => {
  140 |     const doc = document.documentElement
  141 |     const largura = doc.clientWidth
  142 |     const piores: string[] = []
  143 |     for (const el of Array.from(document.querySelectorAll("body *"))) {
  144 |       const rect = el.getBoundingClientRect()
  145 |       if (rect.width === 0 || rect.height === 0) continue
  146 |       if (rect.right > largura + 1 || rect.left < -1) {
  147 |         // ignora quem está dentro de um container com scroll horizontal próprio
  148 |         let no: HTMLElement | null = el as HTMLElement
  149 |         let emScroller = false
  150 |         while (no && no !== document.body) {
  151 |           const estilo = getComputedStyle(no)
  152 |           if (/auto|scroll/.test(estilo.overflowX)) {
  153 |             emScroller = true
  154 |             break
  155 |           }
  156 |           no = no.parentElement
  157 |         }
  158 |         if (emScroller) continue
  159 |         const classe = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className.slice(0, 60) : ""
  160 |         piores.push(`${el.tagName.toLowerCase()}.${classe} right=${Math.round(rect.right)}`)
  161 |         if (piores.length >= 6) break
  162 |       }
  163 |     }
  164 |     return { scrollWidth: doc.scrollWidth, clientWidth: largura, piores }
  165 |   })
  166 | }
  167 | 
  168 | async function esperarEstavel(page: Page) {
  169 |   await page.waitForFunction(
  170 |     () => {
  171 |       const el = document.querySelector('[data-testid="carregando"]')
  172 |       return el === null
  173 |     },
  174 |     { timeout: 15_000 },
  175 |   )
  176 |   await expect
  177 |     .poll(async () => page.evaluate(() => document.fonts.status), { timeout: 10_000 })
  178 |     .toBe("loaded")
  179 | }
  180 | 
  181 | async function capturar(page: Page, nome: string) {
  182 |   fs.mkdirSync(DIR_EVIDENCIAS, { recursive: true })
  183 |   await page.screenshot({ path: path.join(DIR_EVIDENCIAS, `${nome}.png`), fullPage: true })
  184 | }
  185 | 
  186 | function assertSemOverflow(medida: MedidaOverflow, contexto: string) {
  187 |   expect(
  188 |     medida.scrollWidth,
  189 |     `scroll horizontal em ${contexto}: doc=${String(medida.scrollWidth)} janela=${String(medida.clientWidth)} piores=${medida.piores.join(" | ")}`,
> 190 |   ).toBeLessThanOrEqual(medida.clientWidth + 1)
      |     ^ Error: scroll horizontal em 11-manual (mobile): doc=454 janela=375 piores=h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=428 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=430 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=390 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=425 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=427 | h2.MuiTypography-root MuiTypography-h6 css-1cfbmmo right=433
  191 | }
  192 | 
  193 | // ---------------------------------------------------------------------------
  194 | // Testes
  195 | // ---------------------------------------------------------------------------
  196 | 
  197 | test.describe("Marketing Global — st4 revisão responsiva e pt-BR", () => {
  198 |   test("scan automático não encontra strings de UI fora do pt-BR", () => {
  199 |     const raizProjeto = path.resolve(AQUI, "..", "..", "..", "projects", "marketingglobal")
  200 |     const ocorrencias = escanear(raizProjeto)
  201 |     expect(
  202 |       ocorrencias.map((o) => `${o.arquivo}:${o.num} [${o.palavras.join(", ")}] "${o.texto}"`),
  203 |       "texto de UI não pt-BR",
  204 |     ).toEqual([])
  205 |   })
  206 | 
  207 |   for (const viewport of [
  208 |     { rotulo: "mobile", ...MOBILE },
  209 |     { rotulo: "desktop", ...DESKTOP },
  210 |   ] as const) {
  211 |     test.describe(`as 11 telas — ${viewport.rotulo} ${String(viewport.width)}×${String(viewport.height)}`, () => {
  212 |       for (const [indice, tela] of TELAS.entries()) {
  213 |         test(`${String(indice + 1).padStart(2, "0")} — ${tela.nome}`, async ({ page }) => {
  214 |           const db = criarMockDb()
  215 |           await abrirApp(page, db, viewport)
  216 |           await navegar(page, tela)
  217 |           await esperarEstavel(page)
  218 |           assertSemOverflow(await medirOverflow(page), `${tela.nome} (${viewport.rotulo})`)
  219 |           if (viewport.rotulo === "mobile") {
  220 |             // alvos de toque ≥ 24×24 (WCAG 2.2 AA) — ignora invisíveis e inline de texto
  221 |             const pequenos = await page.evaluate(() => {
  222 |               const alvos = Array.from(
  223 |                 document.querySelectorAll<HTMLElement>(
  224 |                   'button, a, input[type="checkbox"], input[type="radio"], [role="button"], [role="checkbox"], [role="switch"]',
  225 |                 ),
  226 |               )
  227 |               return alvos
  228 |                 .filter((el) => {
  229 |                   const rect = el.getBoundingClientRect()
  230 |                   if (rect.width === 0 || rect.height === 0) return false
  231 |                   if (el.getAttribute("aria-hidden") === "true") return false
  232 |                   if (getComputedStyle(el).visibility === "hidden") return false
  233 |                   return rect.height < 24 || rect.width < 24
  234 |                 })
  235 |                 .slice(0, 8)
  236 |                 .map(
  237 |                   (el) =>
  238 |                     `${el.tagName.toLowerCase()}[${String(el.getAttribute("data-testid") ?? el.textContent?.trim().slice(0, 24) ?? "")}] ${String(Math.round(el.getBoundingClientRect().width))}×${String(Math.round(el.getBoundingClientRect().height))}`,
  239 |                 )
  240 |             })
  241 |             expect(pequenos, `alvos de toque < 24px em ${tela.nome}`).toEqual([])
  242 |           }
  243 |           await capturar(page, `${viewport.rotulo}-${tela.nome}`)
  244 |         })
  245 |       }
  246 |     })
  247 |   }
  248 | 
  249 |   test("fluxo-chave mobile-first: criar brief → aprovar → recusar sem zoom/scroll", async ({ page }) => {
  250 |     const db = criarMockDb()
  251 |     const inicio = Date.now()
  252 |     await abrirApp(page, db, MOBILE)
  253 | 
  254 |     // viewport correto p/ mobile (sem zoom forçado)
  255 |     const meta = await page.getAttribute('meta[name="viewport"]', "content")
  256 |     expect(meta ?? "", "meta viewport deve existir com width=device-width").toContain("width=device-width")
  257 | 
  258 |     // ---- criar brief --------------------------------------------------------
  259 |     await navegar(page, { rota: "briefs", nome: "briefs", ancora: { texto: "Novo brief" } })
  260 |     await page.getByRole("button", { name: /Novo brief/i }).click()
  261 |     const dialog = page.getByRole("dialog")
  262 |     await expect(dialog).toBeVisible()
  263 |     await dialog.getByLabel("Título").fill("Brief E2E responsivo — ciclo aprovação completo com título longo para estressar 375px")
  264 |     await dialog.getByLabel("Tema").fill("atendimento virtual")
  265 |     await dialog.getByLabel("Objetivo").click()
  266 |     await page.getByRole("option", { name: "Atrair", exact: true }).click()
  267 |     await dialog.getByLabel("Formato").click()
  268 |     await page.getByRole("option", { name: "Vídeo 60s", exact: true }).click()
  269 |     await capturar(page, "fluxo-1-novo-brief")
  270 |     await dialog.getByRole("button", { name: /Cadastrar/i }).click()
  271 |     await expect(
  272 |       page.getByRole("row", { name: /Brief E2E responsivo/ }).or(page.getByText("Brief E2E responsivo", { exact: false })).first(),
  273 |     ).toBeVisible({ timeout: 15_000 })
  274 |     assertSemOverflow(await medirOverflow(page), "briefs após criação (mobile)")
  275 |     await capturar(page, "fluxo-2-brief-criado")
  276 | 
  277 |     // ---- ciclo de aprovação --------------------------------------------------
  278 |     await navegar(page, { rota: "aprovacao", nome: "aprovacao", ancora: { testid: "tela-aprovacao" } })
  279 |     await esperarEstavel(page)
  280 |     await expect(page.getByTestId("cartao-peca-102")).toBeVisible()
  281 |     await capturar(page, "fluxo-3-aprovacao-lista")
  282 | 
  283 |     // aprovar: selecionar peça 102 e usar o botão de lote
  284 |     await page.getByTestId("checkbox-peca-102").click()
  285 |     await expect(page.getByTestId("botao-aprovar-selecionadas")).toBeEnabled()
  286 |     await capturar(page, "fluxo-4-peca-selecionada")
  287 |     await page.getByTestId("botao-aprovar-selecionadas").click()
  288 |     await expect(page.getByTestId("feedback-acao")).toBeVisible({ timeout: 15_000 })
  289 |     await capturar(page, "fluxo-5-aprovada-feedback")
  290 |     assertSemOverflow(await medirOverflow(page), "aprovacao após aprovar (mobile)")
```