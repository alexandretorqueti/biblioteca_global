# Paridade visual — Camada 2a (radar/orbs no Mapa de Agentes real)

Tarefa `cockpit-v2-migracao-1`, subtarefa 2 (2367). Data: 2026-12-24.

## O que mudou na tela real (`mapa-agentes`)

`OperationMapCanvas.tsx` (canvas renderizado por `OperationMapScreen.tsx`) trocou a
representação de marcadores/lista pelo **radar de orbs do cockpit**, consumindo
exclusivamente as projeções existentes do V1:

| Elemento do cockpit (maquete) | Onde no V1 real | Fonte de dados (sem endpoint novo) |
|---|---|---|
| Nós ativos (orbs 40px, gradiente por estágio) | `Marker` → orb por tarefa dentro da estação | `tarefas-com-status` via `useApi` (1:1, mesma coleção `filtered`) |
| Cor do orb = estágio | `cockpitStageForStatus(status)` → `COCKPIT_STAGE_TOKENS` (tokens da Camada 1, `operation-map-tokens.ts`) | status real do `FlowTask` |
| Pulso/animação = atividade ao vivo | `animation` do orb ligada quando `liveTaskIds` contém a tarefa (e a tarefa não está `paused`) | payload do evento realtime `motor.activity.updated` (workers ativos com `taskId` + `activity.taskIds`), já tratado em `OperationMapScreen` (estado `workers`/`motorActivity`/`motorActive`) |
| Anel de seleção (ring branco) | `cockpitOrbSelectedSx()` no orb selecionado | `selectedTaskId` (comportamento V1 preservado) |
| Badge de pausa (canto superior) | `Box` âmbar com `PauseCircleRounded` sobre orbs de tarefas `paused` | status `paused` |
| Ampulheta + número (espera de capacidade) | preservado do V1 (tarefa 1039), dentro do orb | `task.capacityWait` |
| Grupos com card escuro + título colorido + contador mono | `StationNode` com `surface-card` dos tokens; títulos em `COCKPIT_RADAR.groupTitles` | contagem por estação (idêntica a antes) |
| Lista do radar (card escuro, `#id` mono, barra de progresso, dot de estágio) | view "Lista" (`RadarListItem`) | `task.progresso` real (verified/total; 50% quando ausente, como na maquete) |
| Legenda de cores | faixa ao fim do mapa | `COCKPIT_RADAR.legend` (dev/analista/monitor/alerta) |

## Mapeamento status real → estágio do cockpit

| Status (`tarefas-com-status`) | Estágio (`StageKey`) | Cor |
|---|---|---|
| `running`, `motor_fix` | `dev` | sky→blue, pulsa quando ao vivo |
| `analyzing` | `analysis` | violet, pulsa quando ao vivo |
| `blocked`, `failed`, `awaiting_clarification` | `alert` | amber→rose, pulsa quando ao vivo |
| `completed`, `finalizada` | `monitor` | teal→emerald |
| `deployed`, `deployada` | `deployada` | emerald sólido |
| `draft`, `planned`, `ready`, `paused` | `draft` | blue (pausada ganha badge âmbar) |
| `closed` | `encerrada` | slate |
| `cancelled`, `aborted` | `cancelada` | rose |

Invariantes preservados: seleção (clique no orb → `onSelectTask`), filtros
(busca/projeto/origem/status/prioridade), carregamento incremental por estação
(5 + "+N"), animação FLIP entre estações, tooltips, ganchos de teste
(`operation-station-*`, `operation-count-*`, `operation-map-task-*`,
`operation-map-task-capacity-wait-*`). O `AgentStatusStrip`, o painel de detalhe e
a lane realtime (inclusive `sequence-restart`) não foram alterados.

## Screenshots

Este ambiente de desenvolvimento (worktree isolado, sem stack/API no ar e sem
navegador de saída para o container) não permite capturar a rota em execução.
Como evidência estática, foi serializado o DOM renderizado do canvas
(`@testing-library/react`, tema da biblioteca, 11 tarefas cobrindo todos os
estágios, 2 orbs "ao vivo", 1 pausada, 1 com espera de capacidade, 1 selecionada)
junto com o CSS injetado pelo emotion: **`PARIDADE-VISUAL-CAMADA-2A-snapshot.html`**
(ao lado deste arquivo; abrir no navegador para inspecionar). Screenshots da rota
real ficam atrelados à verificação pós-deploy da tarefa (critério "ao final" do
planejamento), comparando `mapa-agentes` × maquete.

## Validações executadas (2026-12-24)

- `npx vitest run projects/gerenteagentes/screens/__tests__/` → **44 arquivos, 574 testes, todos passando** (inclui `selection`, `capacityTabs`, `navigate`, `badge-sem-atividade`, `sequence-restart`, canvas `responsive`/`stations`, tokens da Camada 1 e os novos `OperationMapCanvas.radar.test.tsx` + `OperationMapScreen.radarLive.test.tsx`).
- `npx tsc --noEmit` (apps/web, que importa as telas via registry) → **0 erros**. `tsc -p projects/gerenteagentes` mantém os mesmos 10 erros pré-existentes da base em `api/__tests__` (verificados por `git stash`; nada em `screens/`).
- `npm run build` (apps/web) → **OK** (`rc=0`; aviso de chunk grande já existente).
- `eslint` nos 4 arquivos tocados → **0 problemas novos** (os 3 erros de `OperationMapScreen.tsx` são pré-existentes na base: `setActivities`/`mapRealtime`/`mapRecovered`, fora do escopo desta subtarefa).
