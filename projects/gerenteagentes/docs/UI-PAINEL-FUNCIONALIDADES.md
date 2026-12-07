# UI — Painel de Funcionalidades no Mapa de agentes (GF3)

> Status: **implementada** (task-p2-1162, subtarefas 1–3, 2026-12-02).
> Atualização (03/12, task-p2-1169, **GF10**): ao **autorizar** com `MOTOR_FEATURES_ENABLED`
> ligada, o toggle da API passa a validar as pré-condições do bloco e **recusa com 400**
> listando os motivos canônicos (sem gravar); o painel já exibe essa recusa inline. Ver §3 e §6.
> Plano diretor: `FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md` §9 (Fase 0, GF3).
> Contrato da API (GF2): `CONTRATOS_API.md` §8 — rotas de funcionalidades.
> Componente: `projects/gerenteagentes/screens/FuncionalidadesPanel.tsx`.

## 1. Localização e montagem

- **Botão de acesso:** `Funcionalidades` (ícone `DashboardRounded`,
  `data-testid="btn-funcionalidades"`) no **header do Mapa de agentes**
  (`OperationMapScreen`), na barra de ações ao lado de `Nova tarefa`.
- **Abertura:** o clique liga o estado `funcionalidadesOpen` da tela, que monta um
  **`Drawer` temporary âncora `right`** (`data-testid="funcionalidades-drawer"`,
  largura `100%` no xs / `480px` no sm) renderizando o `<FuncionalidadesPanel>`.
  O painel usa como contêiner um `Dialog` (`maxWidth="sm"`,
  `data-testid="funcionalidades-panel"`); drawer e painel partilham o mesmo estado
  `open` — fechar qualquer um dos dois fecha o painel.
- **Reabertura:** o painel rebusca a lista a cada reabertura (`useEffect` sobre
  `open`), e também quando o **filtro de projeto selecionado no mapa** muda
  (prop `managedProjectId`, derivada de `filters.projetoId`).

## 2. Composição do painel

| Bloco | Conteúdo |
|---|---|
| **Lista** | Um item por funcionalidade: `nome`, progresso `N/M`, subtítulo `projeto · feat/<slug>` e chips de `status` (Em andamento/Concluída), `syncState` (Sync ok / Sync em conflito) e `deployAutorizado` (Deploy autorizado / não autorizado). Quando autorizado, linha `Autorizado por <autorizadoPor> em <autorizadoEm>` (formato `HH:mm · DD/MM/AAAA`, defensivo para data ausente/inválida). |
| **Criação** | Botão `Nova funcionalidade` abre formulário inline: seletor de **Projeto** (vindo de `projects`; opção desabilitada se o projeto não tem `slug`), **Slug** (kebab-case, mesma regex do backend `^[a-z0-9][a-z0-9-]*$`), **Nome** (obrigatório), **Descrição** e **Branch base** (opcionais). Validado no client antes do POST. |
| **Vínculo** | Por item: seletor de tarefa + botão `Vincular`. Opções vêm das `tasks` da tela (`#id título (status)`); tarefas **já vinculadas à mesma funcionalidade ficam ocultas**. Vínculo de tarefa já vinculada a outra funcionalidade é re-vínculo (a API sobrescreve). |
| **Toggle** | Por item: `Switch` "Deploy" que flipa `deployAutorizado`. O estado exibido passa a ser o objeto retornado pela API (inclui `autorizadoPor`/`autorizadoEm`). |
| **Progresso** | `N/M` no canto de cada item (semântica na §4). |

## 3. Rotas GF2 consumidas (métodos, paths e erros)

Todas chamadas via prop `request` — wrapper fino sobre `bundle.http.request` com
`auth: "access"` (JWT do usuário; bundle ausente → rejeita com "A conexão com a
API ainda não está disponível."). O client da plataforma prefixa `/api`, i.e.
`/gerenteagentes/...` abaixo corresponde a `/api/gerenteagentes/...`. Auth
exigida pela API: JWT com roles `admin`/`gerente` (`@Roles` no controller —
**guarda de API, não do front**, ver §6).

| Rota | Uso no painel | Erros tratados |
|---|---|---|
| `GET /gerenteagentes/funcionalidades` | Carrega a lista ao abrir; anexa `?managedProjectId=<id>` apenas quando há projeto gerenciado selecionado no mapa (o backend resolve `projetos_captados.id → slug`; sem filtro lista todas) | **400** (`managedProjectId` inexistente em `projetos_captados`), 401/500/rede → aviso inline, componente permanece montado |
| `POST /gerenteagentes/funcionalidades` | Criação; body `{ projectSlug, slug, nome, descricao?, baseBranch? }` (`descricao`/`baseBranch` só enviados se preenchidos; backend default `baseBranch = "base-desenvolvimento"`) | **400** (campos obrigatórios ausentes, slug não kebab-case), **409** (`slug` duplicado no mesmo projeto — UNIQUE `(projectSlug, slug)`, a linha existente não é alterada) → mensagem inline no formulário, que **permanece aberto**; sucesso (201) fecha o formulário, limpa campos e recarrega a lista |
| `POST /gerenteagentes/funcionalidades/:id/toggle-deploy-autorizado` | Toggle; **body omitido** — o backend usa o usuário do token como `autorizadoPor` | **404** (funcionalidade inexistente) → erro inline no item; sucesso usa o objeto retornado (novo estado). **Desde a GF10:** **400** ao autorizar com pré-condições do bloco vermelhas (`deploy_autorizado=1` só com todas as tarefas `completed`/`verified`, `sync_state='ok'` e `last_synced_base_sha == HEAD da base`) — mensagem `Autorização de deploy recusada: <código> — <rótulo>[; …]` com os motivos canônicos (`bloco_incompleto`, `sync_conflict`, `base_dessincronizada`, e o próprio da API `base_head_indisponivel` quando o git está ilegível) → exibida inline no item, switch não muda; revogação e toggle com a flag desligada nunca retornam esse 400 |
| `POST /gerenteagentes/funcionalidades/:id/tarefas/:taskId/vincular` | Vínculo/re-vínculo; sem body | **400** (`:id`/`:taskId` não numéricos — `ParseIntPipe`; `funcionalidadeId inválido`), **404** (`Tarefa não encontrada` / `Funcionalidade não encontrada`) → erro inline no item; sucesso dispara `onTaskLinked(taskId, funcionalidadeId)` (§4) |

Rotas GF2 **não consumidas** por esta UI: `GET /gerenteagentes/funcionalidades/:id`
(detalle por id — a lista já traz o objeto completo) e
`PATCH /gerenteagentes/funcionalidades/:id` (edição de `nome`/`descricao`/
`baseBranch`/`status` — sem superfície na tela até a GF3 não editar nada
além do toggle).

## 4. Campos do payload e semântica do progresso

**CamelCase do drizzle — nunca snake_case no front.** Interface `Funcionalidade`
do painel (shape completo em `CONTRATOS_API.md` §8.7):

`id`, `projectSlug`, `slug`, `nome`, `descricao`, `baseBranch`,
`status` (`em_andamento` \| `concluida`), `syncState` (`ok` \| `conflict`),
`lastSyncedBaseSha`, `deployAutorizado`, `autorizadoPor`, `autorizadoEm`,
`createdAt`, `updatedAt`. A API também devolve `ambienteTesteUrl` (§7 do plano,
GF17), que a UI ainda não tipa nem exibe.

**Progresso `N/M` do bloco** — calculado client-side a partir da prop `tasks`
(tarefas do mapa, carregadas por `GET /gerenteagentes/tarefas-com-status`,
`pageSize=100`, que já traz `funcionalidadeId` por tarefa):

- **M (total)** = tarefas com `funcionalidadeId === funcionalidade.id`;
- **N (concluídas)** = subconjunto com `status ∈ {completed, verified, deployed}`;
- tarefa sem vínculo (`funcionalidadeId` nulo) não conta em bloco nenhum.

Após um vínculo bem-sucedido, o pai (`OperationMapScreen.handleFuncionalidadeLinked`)
atualiza `funcionalidadeId` da tarefa no estado local — o `N/M` recomputa **sem
refetch** e sem fechar/reabrir o painel.

## 5. Estado vazio e política de erros inline

- **Estado vazio (aceite GF3):** lista `[]` → `Nenhuma funcionalidade criada
  ainda.` (`data-testid="funcionalidades-vazio"`), **sem erro, sem toast** — a
  tela continua utilizável (botão de criação visível).
- **Carregando:** `CircularProgress` + "Carregando funcionalidades…".
- **Falha da lista:** `Alert` warning inline ("Não foi possível carregar as
  funcionalidades." + mensagem) — o componente não derruba.
- **Falha de criação:** `Alert` error dentro do formulário (400/409), que fica
  aberto com os dados digitados.
- **Falha de toggle/vínculo:** `Alert` error inline **no item** correspondente
  (erro keyed por funcionalidade; limpo a nova tentativa). Na recusa GF10 do
  toggle (400 ao autorizar) o texto já vem da API com os motivos canônicos — o
  painel não pré-valida nada no front.
- **Anti duplo-clique:** requisição em voo (`emVoo` = `criar` | `toggle:<id>` |
  `vincular:<id>`) desabilita os controles de todos os itens até concluir.

## 6. Limites explícitos do escopo entregue

- **Toggle valida na API (GF10), não no front; vínculo continua sem validação:**
  desde a task-p2-1169 a **API** recusa autorizar com 400 + motivos canônicos
  quando as pré-condições do bloco falham (`api/deploy-bloco-motivos.ts`, só com
  `MOTOR_FEATURES_ENABLED` ligada; revogar nunca valida) — o painel apenas
  reproduz a mensagem inline, sem espelhar a política no front. A retenção
  `aguardando_bloco` no dreno do motor é a guarda final (§5.1 do doc plano
  diretor). Idem vínculo: a UI não bloqueia vincular tarefa de projeto
  diferente ou já em outro bloco além do oculto da lista (§2).
- **Sem desvínculo:** não existe UI nem rota GF2 para remover vínculo — apenas
  `vincular`, que re-vincula (sobrescreve `funcionalidadeId`).
- **Sem aplicar D10 no front:** a exclusividade do Alexandre (D10) **não** é
  verificada na UI nem na API da GF2; a única guarda ativa é o `@Roles('admin',
  'gerente')` do controller. A restrição por ator fica pendente (TODO(GF3) na
  service documenta o ponto).
- **Sem edição via UI:** `PATCH /:id` (nome/descrição/baseBranch/status) não é
  consumido; `slug` é imutável por contrato.
- **Sem filtro por status/busca** na lista; o único filtro é o projeto gerenciado
  herdado do mapa.

## 7. Arquivos e cobertura de testes

| Artefato | Caminho |
|---|---|
| Painel | `projects/gerenteagentes/screens/FuncionalidadesPanel.tsx` |
| Integração na tela | `projects/gerenteagentes/screens/OperationMapScreen.tsx` (botão do header + Drawer right + wrapper `funcionalidadesRequest` + `handleFuncionalidadeLinked`) |
| Testes do painel | `projects/gerenteagentes/screens/__tests__/FuncionalidadesPanel.test.tsx` (lista/estado vazio/erro inline, progresso N/M, criação com 400/409, toggle com estado da API + anti duplo-clique, vínculo/re-vínculo com 404 inline e recomputação sem refetch) |
| Testes de integração | `projects/gerenteagentes/screens/__tests__/OperationMapScreen.funcionalidades.test.tsx` (botão abre drawer + GET; vazio sem erro; toggle contra mock; filtro → `managedProjectId`; vínculo recomputa sem refetch) |
| API consumida (GF2) | `projects/gerenteagentes/api/gerenteagentes.controller.ts` + `gerenteagentes.service.ts` (seção FUNCIONALIDADES) |
| Pré-condições do toggle (GF10) | `projects/gerenteagentes/api/deploy-bloco-motivos.ts` (espelho fiel de `motor-v3/src/deploy/DeployDrainPolicy.ts`) — testes: `api/__tests__/deploy-bloco-paridade.spec.ts` e `api/__tests__/gerenteagentes.controller.funcionalidades.spec.ts` (400 com motivos propagado pelo controller) |

## 8. Mapa de agentes — quadros dinâmicos por funcionalidade (tarefa 1221, 07/12)

O fluxo do Mapa de agentes ganha **quadros dinâmicos por funcionalidade** entre
**Concluídas** e **Deployadas**, para visualizar o lote de deploy pendente de cada bloco.

**Comportamento (R1–R7):**

- Uma tarefa `completed`/`finalizada` **vinculada a uma funcionalidade `em_andamento`** sai do
  quadro **Concluídas** e renderiza no quadro `func-<id>` com o **nome da funcionalidade**,
  subtítulo `aguardando deploy`, tom `warning` e ícone de ampulheta
  (`HourglassBottomRounded`, resolvido por prefixo `func-*`).
- **Concluídas** continua exibindo: tarefas **sem** vínculo, vínculo **anômalo**
  (func inexente na lista carregada) e tarefas de funcionalidades já **`concluida`**.
- **Deployed nunca é afetado** — só `completed`/`finalizada` migram; o quadro dinâmico
  **some** quando a func passa a `concluida` ou quando não sobra tarefa elegível nele
  (estação vazia não renderiza).
- Busca por texto e chips de filtro de status aplicam-se normalmente dentro dos quadros
  dinâmicos (mesmo pipeline `tarefasFiltradas`); **métricas/dashboard permanecem por
  status** — o quadro dinâmico é visual, não cria métrica nova.
- A ordenação do fluxo (`FlowConnector`/`animationDelay`) contempla as estações dinâmicas
  na posição `[...MAIN_FLOW até 'completed', ...estaçõesDinâmicas, 'deployed']`.

**Dados:** `screens/taskFlowHelpers.ts` exporta `estacoesFuncionalidades(tarefas, funcs)`
(subtarefa 1) — única fonte da derivação. `OperationMapScreen` busca
`GET /gerenteagentes/funcionalidades` (sem filtro, `auth: access`) dentro de `loadTasks`,
recarregando a cada refresh/WS, e propaga `funcionalidades` + `funcionalidadeId` por tarefa.
A chamada do mapa usa `query: {}` explícito — distinguível das chamadas do painel § 3 nos
testes de integração.

**Onde renderiza:** os dois fluxos da tela recebem o comportamento —
`screens/TaskFlowMap.tsx` (prop opcional `funcionalidades`; sem ela, comportamento
idêntico ao anterior) e `screens/OperationMapCanvas.tsx` (canvas de grade usado hoje pelo
Mapa de agentes em produção, mesma derivação e semântica).

**Testes (tarefa 1221):**

- Unitários do helper: `screens/__tests__/taskFlowHelpers-funcionalidade.test.ts` (subtarefa 1).
- Tela: `screens/__tests__/TaskFlowMap.test.tsx` — describe “quadros dinâmicos de
  funcionalidade” (migração para o quadro com nome da func; ausência de quadro vazio;
  func concluída/anômala ficam em Concluídas; deployed intacto; quadro some no rerender
  ao virar deployed/concluída; posição entre Concluídas e Deployadas; busca e chips de
  status dentro do quadro; métricas seguem por status).
