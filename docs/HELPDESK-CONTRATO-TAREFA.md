# HelpDesk — Contrato de tarefa `criar_tarefa`: garantias, tolerâncias e métricas

O agente HelpDesk encaminha solicitações de alteração ao Gerente de Agentes emitindo,
no final da resposta, um bloco de contrato legível por máquina. A emissão depende do
modelo, e o formato é rígido por desenho — por isso a conformação NÃO pode ser a única
oportunidade de registro: **a solicitação do usuário nunca pode se perder**. As quatro
garantias abaixo são do sistema, não do LLM (tarefa `helpdesk-contrato-garantias-parser-retry-fallback`,
dez/2026; complementar à task-p1-1177, que avisava o usuário da falha — aqui a falha
deixa de existir porque a criação se recupera).

Linha do tempo: 1134 criou o contrato e o ponto único de extração; 1153/1154 ajustaram
parser e reingestão; 1177 adicionou o aviso de falha (`TEXTO_FALHA_TAREFA_DRAFT` +
evento `helpdesk.tarefa_draft_falhou` + guarda anti-duplicidade); esta tarefa consolidou
parser tolerante, métricas de conformidade, retry corretivo e fallback sem perda.

## Formato canônico

O único formato ENSINADO no prompt é uma linha única (regra 9 do catálogo
`AGENT_PROMPT_CATALOG`, key `biblioteca-global.helpdesk_atendimento`, em
`projects/gerenteagentes/src/prompts/prompt-catalog.ts`, que interpola a string
`INSTRUCAO_CONTRATO_TAREFA_HELPDESK` — o texto do prompt permanece inalterado):

> Ao identificar uma solicitação de alteração, responda normalmente ao usuário e, no FINAL da resposta, inclua UMA única linha com o bloco de contrato no formato exato: criar_tarefa {"titulo":"<título objetivo da solicitação>","descricao":"<descrição completa da solicitação>"} — JSON válido em UMA linha única, sem aspas internas nem quebras de linha. O sistema remove essa linha do texto visível e cria a tarefa draft automaticamente.

O parser vive em `apps/api/src/modules/helpdesk/helpdesk-tarefa-contrato.ts`
(`extrairContratoTarefa`) e é chamado no ponto único de persistência da resposta do
agente — `persistirRespostaAgente` em `helpdesk.service.ts` —, que atende o caminho
síncrono, o reconciler e o polling de `/status`. O bloco reconhecido é removido do
texto visível e substituído pela confirmação da tarefa draft criada. Sem bloco
reconhecido, nenhum trecho é removido e a resposta é persistida com a sanitização
padrão (colapso de linhas em branco e limite da coluna `text`,
`LIMITE_TEXTO_MENSAGEM = 10_000`).

`extrairContratoTarefa` retorna `{ textoVisivel, contrato, tokenPresente }`.
`tokenPresente` distingue "token com JSON irrecuperável" de "sem token" e é a base
das métricas de conformidade. A validação exige `titulo` e `descricao` como strings
não vazias (após `trim`); caso contrário o contrato é ignorado e o texto segue
inalterado — o sistema nunca autoconstrói JSON ausente ou truncado.

## As 4 garantias

1. **Parser tolerante** — aceita variações comuns de emissão do modelo sem mudar o
   prompt (itens (a)–(e) abaixo).
2. **Métricas de conformidade** — um evento `helpdesk.conformidade_contrato` por
   resposta efetivamente persistida, classificando o contrato emitido.
3. **Retry corretivo** — sem contrato em solicitação clara de alteração, UMA nova
   chamada ao mesmo agente pede apenas a reemissão da resposta final com a linha
   canônica.
4. **Fallback sem perda** — persistindo sem contrato válido, a tarefa draft é criada
   pelo mesmo caminho canônico a partir da solicitação do usuário, com confirmação
   explícita de origem automática.

## (1) Parser tolerante — as 5 tolerâncias

A linha é reconhecida quando começa com o token `criar_tarefa` (já aparada) seguido de
espaço em branco ou fim de linha: `criar_tarefaXYZ` não é reconhecido. O objeto JSON
termina na primeira chave de fechamento **balanceada** (varredura que respeita strings
e escapes); tudo o que vier depois é ignorado.

- **(a) Code fence** — bloco dentro de ` ``` ` ou `~~~` (com ou sem info string, ex.:
  ` ```json `) é aceito; o fence que envolve **exclusivamente** o bloco de contrato é
  removido junto do texto visível. Fence com outro conteúdo, fechamento de outro trecho
  logo antes da linha de contrato, ou fence sem token, não são confundidos com o bloco.

  ````
  Claro! Encaminho aos técnicos.
  ```
  criar_tarefa {"titulo":"Incluir campo CPF","descricao":"Adicionar campo CPF no cadastro"}
  ```
  ````

- **(b) JSON multi-linha** — aceito desde que a linha inicial comece com o token
  (`criar_tarefa` sozinho na linha também vale, com o JSON iniciando na linha seguinte):

  ```
  criar_tarefa {
    "titulo": "Corrigir filtro de data",
    "descricao": "O filtro está ignorando o mês atual"
  }
  ```

- **(c) Aspas curvas** — `“ ” ’ ‘` na ESTRUTURA do JSON são convertidas em aspas retas
  antes do parse de fallback. O parse "como veio" tem prioridade: aspas curvas legítimas
  DENTRO de valores são preservadas. A normalização nunca é aplicada ao texto visível
  persistido — só ao candidato do parse. Ex.: `criar_tarefa {“titulo”:“Trocar logo”}`.

- **(d) Texto colado após o JSON** — o objeto termina na chave de fechamento balanceada
  e o resto da linha é ignorado. Ex.:
  `criar_tarefa {"titulo":"...","descricao":"..."} (observação solta do modelo)`.

- **(e) Capitalização do token** — `CRIAR_TAREFA`, `criar_Tarefa`, `Criar_tarefa` etc.
  são aceitos (regex `/^criar_tarefa(?:\s|$)/iu`). O fatiamento do token independe de
  capitalização.

## (2) Métricas de conformidade

Caso enumerado em `CASOS_CONFORMIDADE_CONTRATO` (`packages/shared/src/realtime.ts`),
avaliado sobre o contrato **originalmente emitido pelo agente** — independente de ter
sido recuperado por retry ou criado por fallback —, UM evento por resposta efetivamente
persistida (a guarda de idempotência por prefixo impede contagem dupla na reingestão):

| Caso | Condição |
|---|---|
| `contrato_valido` | contrato recuperado pelo parser tolerante |
| `contrato_tenant_rejeitado` | token presente na resposta, mas JSON irrecuperável |
| `contrato_ausente_intencao_alteracao` | nenhum token na resposta E `ehSolicitacaoAlteracao(perguntaÂncora)` positivo |

Sem token e sem intenção de alteração (consulta pura) → nenhum evento. O detector
`ehSolicitacaoAlteracao` (`helpdesk-intencao-alteracao.ts`) é conservador: exige verbo
de ação em forma de pedido ("adicione", "corrija", ...), locução explícita de vontade
("quero que", "preciso que", ...) ou relato de defeito ("não funciona", "deu erro");
infinitivos soltos não contam, e quadro de consulta PURA na abertura da frase
("como faço para...", "o que é...") contrapõe o detector.

## (3) Retry corretivo

Gatilho (em `persistirRespostaAgente`): `!contrato && !tokenPresente && !reprocessada
&& ehSolicitacaoAlteracao(perguntaÂncora)`. Implementado em `tentarRetryContrato`:
uma única re-chamada ao mesmo agente/sessionKey via `bridge.sendWithChain` (cadeia de
modelos do projeto obtida por `obterCadeiaModelos(projetoId, "analysis")`), com o prompt
curto `PROMPT_RETRY_CONTRATO_TAREFA`, que cita literalmente a instrução canônica e pede
apenas a reemissão da MESMA resposta final — sem re-argumentar o conteúdo.

Guardas: máximo 1 retry por resposta persistida (sem recursão — o resultado do retry
nunca re-dispara retry); token presente mesmo inválido NÃO dispara retry (pertence ao
caso `contrato_tenant_rejeitado`); resposta reprocessada (turno encerrado) não
re-pergunta; sem timeout próprio — usa o padrão do bridge (deadline de 30 s de
`aguardarResposta`, com HTTP de 10 s por chamada em `bffFetch`).

O eco do retry **nunca é persistido nem enviado ao core**: apenas o contrato extraído
dele (`contratoEfetivo = contrato ?? contratoRecuperado`) alimenta o caminho canônico,
e o texto visível permanece o da resposta original. Se o retry falhar ou não emitir
contrato válido, o fluxo segue para o fallback.

## (4) Fallback sem perda

Gatilho: `!contratoEfetivo && !reprocessada && ehSolicitacaoAlteracao(perguntaÂncora)`
— inclui o caso token-presente (onde o retry não se aplica). Detector negativo
(consulta pura) → comportamento atual, nenhuma tarefa criada. A tarefa é criada pelo
MESMO caminho canônico (`criarTarefaDraft` → `gerenteAgentes.criarTarefa`, utf8mb4):

- **titulo** = primeira frase da solicitação do usuário (`tituloFallbackTarefa`: corte
  em `.`, `!`, `?` ou nova linha, espaços colapsados, teto de 100 por code point — sem
  mojibake; pergunta vazia → primeiros 100 chars do texto visível);
- **descricao** = só a transcrição da pergunta original (texto da tarefa). O texto
  visível da resposta NÃO compõe a descrição (ajuste Helpdesk, tarefa-p16-1293,
  2026-12-15 — vale também para o caminho do contrato: `criarTarefaDraft` usa o
  `descricao` do contrato sem acréscimos; a resposta de atendimento ao usuário
  poluia a descrição analisada pelos técnicos);
- **status** `draft`, **autoStart** `false`, **tipo** `desenvolvimento`,
  **ator** `helpdesk:<projetoId>` (mesmo esquema da guarda anti-duplicidade);
- a guarda anti-duplicidade roda ANTES de criar (dentro de `criarTarefaDraft`);
- confirmação ao usuário: `textoConfirmacaoTarefa(tarefa, SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE)`
  — o sufixo `(registrada automaticamente)` explicita que o registro foi feito sem
  contrato do agente; sem sufixo (caminho do contrato) o texto é o canônico anterior;
- falha na criação → mesmo comportamento da 1177: resposta persistida com
  `TEXTO_FALHA_TAREFA_DRAFT` + evento `helpdesk.tarefa_draft_falhou`.

## Eventos e payloads

Ambos publicados por `publicarHelpDesk` (`apps/api/src/modules/realtime/realtime.service.ts`
→ buffer de replay + broadcast ao canal helpdesk), com schemas em
`packages/shared/src/realtime.ts`; falha no publish nunca interrompe a persistência
(try/catch com WARN).

- **`helpdesk.conformidade_contrato`** (`helpDeskConformidadeContratoEventSchema`) —
  payload `{ sessaoId: int>0, projetoId: int>0, caso: CASOS_CONFORMIDADE_CONTRATO,
  timestamp: ISO-8601 com offset }`. Todo caso publicado acompanha linha de log
  estruturado (`helpdesk.conformidade_contrato caso=<caso> sessao=<id> projeto=<id>`):
  nível `log` para `contrato_valido`, `warn` para os anômalos — a métrica fica visível
  mesmo se o publish falhar.
- **`helpdesk.tarefa_draft_falhou`** (`helpDeskTarefaDraftFalhouEventSchema`, desde a
  1177) — payload `{ sessaoId, projetoId, motivo, timestamp }`. `motivo` usa a frase
  canônica `MOTIVO_TAREFA_DRAFT_PROJETO_NAO_CADASTRADO` quando o projeto não está em
  `projetos_captados`; caso contrário, a mensagem do erro. Mede a CRIAÇÃO da tarefa; é
  independente da métrica de conformidade, que mede o CONTRATO emitido.

## Guardas consolidadas

- **1 retry por resposta** — chamada única, sem recursão; eco nunca persistido.
- **Anti-duplicidade no fallback** — `localizarTarefaDraftExistente` (subtarefa 2 da
  1177): mesmo projeto gerenciado (`projetos_captados`), título normalizado
  (`normalizarTituloTarefa`: trim + lower + colapso de espaços) e ator
  `helpdesk:<projetoId>` verificado no evento `created` de `tarefa_eventos`; somente
  tarefas não terminadas e sem subtarefas (draft/planned). Existente → reutiliza com
  `textoReutilizacaoTarefa` ("nenhuma tarefa nova foi criada"). Falha na consulta →
  fluxo normal de criação preservado.
- **Timeout do bridge** — retry sem timeout próprio; usa `sendWithChain` →
  `aguardarResposta` (30 s, correlação posicional pela âncora do prompt enviado).
- **Resposta original preservada** — o texto visível persistido é sempre o da resposta
  original do agente (nunca o eco do retry), com o bloco de contrato removido apenas
  quando reconhecido.
- **Idempotência de persistência** — guarda por prefixo do texto visível (e variante
  reprocessada) avaliada ANTES do contrato: resposta já persistida nunca reavalia
  contrato, recria tarefa nem reconta conformidade.
- **Turno anterior** — resposta reprocessada (`TEXTO_MENSAGEM_REPROCESSAMENTO`) não
  dispara retry nem fallback: a âncora não é a pergunta daquela resposta.

## Especificações de referência

- `apps/api/src/modules/helpdesk/__tests__/helpdesk-tarefa-contrato.spec.ts` — formato
  canônico (1134) e tolerâncias (a)–(e);
- `.../__tests__/conformidade-contrato-event.spec.ts` — os três casos do evento de
  conformidade;
- `.../__tests__/helpdesk-intencao-alteracao.spec.ts` — positivos, contrapositivos e
  limites do detector;
- `.../__tests__/helpdesk.service.spec.ts` — retry corretivo (describe "retry corretivo
  do contrato") e comportamento geral de persistência;
- `.../__tests__/fallback-sem-perda-tarefa-draft.spec.ts` — fallback, `tituloFallbackTarefa`
  e a assinatura aditiva de `textoConfirmacaoTarefa`;
- `.../__tests__/anti-duplicidade-tarefa-draft.spec.ts` — guarda anti-duplicidade;
- `.../__tests__/tarefa-draft-falhou-event.spec.ts` — evento de falha da 1177;
- `projects/gerenteagentes/api/__tests__/prompt-catalog.runtime.spec.ts` — o prompt do
  catálogo cita a instrução canônica (texto inalterado).

## Fora de escopo

Tool call/MCP para agentes, service token de API, mudanças no motor (projeto_id=2) e
qualquer alteração do texto canônico do prompt ou do endpoint
`POST /gerenteagentes/tarefas`.
