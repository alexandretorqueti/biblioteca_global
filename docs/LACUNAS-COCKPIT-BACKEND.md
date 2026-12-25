# Inventário de lacunas — Cockpit (maquete) × Backend real

Tarefa `cockpit-v2-migracao-1`, **subtarefa 6 (Camada 3)** — 2026-12-25.

**Natureza:** documento de inventário/análise. **Nenhuma linha de código funcional foi alterada nesta subtarefa.** Todos os itens listados como "sem equivalente" são **requisitos candidatos para decisão do Alexandre** e estão explicitamente **FORA DE ESCOPO DESTA TAREFA** (`mapa-agentes`: adotar o layout do cockpit com dados reais). Nada aqui pode ser implementado sem ordem humana explícita.

## Fontes comparadas (com evidência)

| Lado | Arquivos | Linhas-chave |
|---|---|---|
| Promessas visuais da maquete | `projects/gerenteagentes/screens/OperationMapV2Screen.tsx` (1523 l.), `operation-map-v2-data.ts` (502 l.) | ações em `toggleMotor` (~l.222), `toggleTaskPause` (~l.229), `cancelLiveTask` (~l.237), `createNewDraft/saveDraft/promoteDraftToMotor` (~l.251–316), `toggleSimulateAlert/resolveAlertAuto/resolveAlertManual` (~l.318–364), chat fake (~l.365–388), `baseCounts: { deployada: 426, encerrada: 12, cancelada: 14 }` (l.95) |
| Backend real (API Biblioteca + Motor v3) | `projects/gerenteagentes/api/gerenteagentes.controller.ts`, `gerenteagentes.service.ts`, rotas HTTP do motor em `motor-v3/src/start.ts` (`POST /api/motor/task/:id/external-resolution`, ~l.1830) | rotas listadas abaixo com nº de linha no controller |

---

## A. Itens sem equivalente real — **FORA DE ESCOPO DESTA TAREFA** (decisão humana necessária)

### A-1 · Simular alerta no cockpit (`toggleSimulateAlert`)
- **Maquete:** botão que injeta a tarefa fictícia #1288 ("Conflito na migration 0137_*.sql", stage `alert`) via `createSimulatedAlertTask()`; clicar de novo remove o alerta simulado.
- **Backend:** não existe e nem deve existir rota de "simular" — é funcionalidade puramente demonstrativa da maquete. O estado "Precisa de Atenção" real já vem dos bloqueios persistidos (`bloqueios` ativos, expostos por `tarefas-com-status` e pelo painel de detalhe).
- **Requisito candidato:** nenhum — manter fora. Decisão pedida apenas: confirmar que a tela final NÃO terá botão de simulação (a maquete será removida ao final da tarefa, então o efeito prático é remoção do gesto).
- **Classificação:** descarte confirmado pela própria regra da tarefa (maquete sai do ar); registrar para o checklist de paridade como "sem equivalente intencional".

### A-2 · Resolver alerta com decisão auto/manual no cockpit (`resolveAlertAuto` / `resolveAlertManual`)
- **Maquete:** dois botões no alerta simulado: resolução automática (Dev retoma sozinho) ou manual (operador decide), ambos só mexendo no estado local.
- **Backend:** existem equivalentes reais, porém **fora da superfície web**: `POST /api/motor/task/:id/external-resolution` (rota HTTP interna do motor v3, camada C do invariante de conclusão; usada hoje via operação assistida/tarefas externas) e `desbloquearTarefa` → `POST tarefas/:id/unlock` (controller l.437–445, já consumido pelo botão "Desbloquear" do V1 em `OperationMapScreen.tsx` ~l.1023/1103). Não há rota na API da Biblioteca que exponha external-resolution à UI.
- **Requisito candidato (decisão Alexandre):** expor a resolução externa governada de bloqueios na API da Biblioteca + painel de detalhe do mapa ("Resolver alerta" com trilha de auditoria)? Se sim, escopo próprio — exige contrato novo, não pode ser feito dentro desta tarefa.

### A-3 · Toggle único do Motor (`toggleMotor`) — *parcialmente coberto*
- **Maquete:** um interruptor liga/desliga todo o motor v3 (estado visual "Motor online/pausado").
- **Backend real:** existe e é mais granular: `GET motor-state` (motor.active + monitor.active), `POST tarefas/pause-all`, `POST tarefas/resume-all`, `POST motor-monitor/pause`, `POST motor-monitor/resume`. O V1 já consome tudo isso (botões Pausar/Ativar Motor e Pausar/Ativar Monitor, `OperationMapScreen.tsx` l.1637).
- **Lacuna residual:** a maquete tem UM toggle para as duas chaves; a tela final precisa decidir se mantém os 4 botões existentes ou funde em um switch com submenu. Decisão de UX para o Alexandre; nenhuma rota nova necessária.
- **Classificação:** sem gap funcional de backend; gap de decisão de UI. Fora do escopo desta subtarefa (a barra de telemetria da Camada 2d deliberadamente não renderiza ações — ver comentário no cabeçalho de `CockpitTelemetryBar.tsx`).

### A-4 · Editor/rascunhos promovidos ao motor (`createNewDraft`, `saveDraft`, `promoteDraftToMotor`)
- **Maquete:** aba "Rascunho" com editor completo (título, repositório, prioridade Alta/Média/Baixa, briefing) e botão "Enviar para o Motor (Iniciar Análise)" que cria tarefa + dispara análise imediatamente.
- **Backend real:** fragmentado e sem equivalente direto:
  - criar rascunho: `POST tarefas` aceita `status: 'draft' | 'planned'` (service ~l.1825);
  - iniciar depois: `POST tarefas/:id/start`;
  - mas **prioridade** só existe como inteiro (`schema.ts` l.1130, default 0), não como enum textual Alta/Média/Baixa; **repositório/escopo** não é campo selecionável na criação de tarefa (o escopo vem do projeto/tipo); e a promoção vira uma única ação encadeada "criar+iniciar" que hoje exige duas chamadas ou o fluxo existente de Nova tarefa/TarefaForm.
- **Requisito candidato (decisão Alexandre):** vale um "assistente de rascunho → motor" na UI final? Se sim: mapear prioridade textual→inteira no contrato, decidir se promo é endpoint único ou par criar+start, e alinhar com o fluxo atual de Nova tarefa para não duplicar. Fora desta tarefa.

### A-5 · Chat falso com resposta automática do agente (`sendTaskChat`)
- **Maquete:** input de chat que ecoa mensagem local e responde sozinho após 600 ms ("Vou aplicar essa orientação…").
- **Backend real:** já existe equivalente verdadeiro — `GET/POST tarefas/:id/chat` (controller l.582–604) + eventos realtime `chat.*`; a Camada 2c religou as sub-abas aos endpoints reais. O chat da maquete é só ruído demonstrativo.
- **Classificação:** sem requisito; item de checklist como "maquete fake descartado pela migração". Fora do escopo desta subtarefa por definição.

### A-6 · Contadores históricos fixos da base (`baseCounts`: deployada 426 / encerrada 12 / cancelada 14)
- **Maquete:** números hardcoded exibidos no radar (histórico agrupado em clusters clicáveis).
- **Backend real:** `tarefas-com-status` retorna a coleção completa do projeto (o V1 pagina com `pageSize: 100`, mas os status finais existem na tabela); não há endpoint dedicado de contagem histórica, porém dá para derivar dos próprios dados carregados ou adicionar agregação server-side se o volume crescer. Não há lacuna funcional hoje; apenas decisão sobre onde computar (cliente vs agregado novo).
- **Requisito candidato (baixa prioridade):** endpoint/métrica de contagem por estágio histórico se o mapa passar a carregar centenas de tarefas — decidir junto com o gargalo de `pageSize`. Fora desta tarefa.

---

## B. Métricas/telemetria que a maquete mostra e o backend NÃO expõe hoje

Verificado contra `CockpitTelemetryBar.tsx` (Camada 2d), cuja tabela no cabeçalho documenta widget→fonte e cujo comentário já remete este inventário ("O que a maquete mostra e o backend NÃO expõe hoje… fica FORA desta barra"):

| Widget da barra | Fonte usada na Camada 2d | Situação |
|---|---|---|
| Motor online/pausado | `GET motor-state` + evento realtime | ✅ existe |
| N tarefas · X ativas · Y bloqueadas · Z subtarefas | coleção `tarefas-com-status` + eventos task.* / map_snapshot | ✅ existe |
| ⏳ aguardando capacidade (`capacityWait`) | campo por tarefa nos payloads | ✅ existe |
| ↻ elegíveis p/ recuperação (`recoveryEligibility.state === 'eligible'`) | campo por tarefa nos payloads | ✅ existe |
| Conexão tempo real | estado do RealtimeClient em memória da tela | ✅ existe (cliente) |

**Sem equivalente exposto como métrica agregada pela API do motor** (existem dados brutos, mas nenhuma rota de telemetria consolidada):

- **B-1 · Latência p50/p95 por modelo/execução.** A própria maquete cita "Telemetria de latência por modelo" como tarefa deployada (#1281), mas não há endpoint; existem relatórios históricos `relatorios/medias-modelos`, `relatorios/calibracao-modelos`, `relatorios/calibracao-revisao` e `tarefas/:id/duracoes`. Requisito candidato: métricas de latência ao vivo agregadas na barra. Decisão Alexandre — fora desta tarefa.
- **B-2 · Fila/RabbitMQ: profundidade, consumidores presos, DLQ.** O operador só vê efeito indireto (parked/held). Dados vivem no broker/filas do motor, sem leitura HTTP pública. Requisito candidato: widget de saúde da fila na telemetria. Fora desta tarefa.
- **B-3 · Throughput/uso de capacidade de providers vs limites (`providers-limites` existe como GET de configuração, l.882).** Não há métrica consumida/em cooldown em tempo real exposta à UI além das projeções por tarefa. Requisito candidato se a decisão for mostrar saturação na barra. Fora desta tarefa.

---

## C. Itens já cobertos pelo backend (não são lacuna — registro para o checklist)

| Elemento da maquete | Equivalente real verificado | Onde |
|---|---|---|
| Orbs/radar com cor = estágio + pulso = atividade viva | Camada 2a entregue (orbs no canvas V1; status→estágio via `cockpitStageForStatus`; animação via eventos realtime) | `OperationMapCanvas.tsx`, doc `docs/PARIDADE-VISUAL-CAMADA-2A.md` |
| Painel secundário split / abas execução·logs·chat religadas aos endpoints reais | Camada 2c: sub-abas ligadas a `tarefas/:id/subtarefas`, sessões, chat e eventos existentes | subtarefas 4–5 da mesma tarefa (commits na integração) |
| Barra de telemetria superior | Camada 2d (`CockpitTelemetryBar.tsx`) somente com campos já expostos | este repo, worktree atual |
| Pausar/retomar tarefa individual (`toggleTaskPause`) | `POST tarefas/:id/pause` / `resume` (+ botão V1 "Pausar/Retomar") | controller l.353–372; UI V1 ~l.1094+ |
| Cancelar tarefa (`cancelLiveTask`) | `POST tarefas/:id/cancel` (com motivo opcional); V1 mantém ação cancelar/excluir no detalhe | controller l.373–384 |
| Desbloqueio de alerta/bloqueio manual pelo operador | `POST tarefas/:id/unlock` + sanear sessão (`sanitize-session`) — usados pelo header do V1 | controller l.437–456; UI V1 l.1023/1103 |
| Ajuste/orientação ao agente em execução | `POST tarefas/:id/adjustment` + chat real `tarefas/:id/chat` + `interacao/retomar` | controller l.462–613 |
| Diagnóstico/evidência de bloqueio no painel (maquete: diagnosis/files/checklist) | bloqueios com reason/command/excerpt via motor-detail; gates/test-runs; git inspector (`tarefas/:id/git/*`, merge-simulation, promotion-conflict-analysis ± resolve) | service ~l.4520+; controller l.1056–1147, 561+ |

## D. Pendências conhecidas que NÃO pertencem a esta subtarefa

- Migração `analyst_task_session_messages` (0028) nunca aplicada ao projeto_640 — registrada como candidata própria no HEARTBEAT (entrada 2026-12-25). Não tocar aqui.
- Remoção da maquete (`mapa-agentes-2`) só no fechamento "ao final" da tarefa inteira, após paridade visual documentada — não é ação desta subtarefa.

---

### Resumo para decisão do Alexandre (todos FORA DE ESCOPO DESTA TAREFA)

1. **A-2** Expor external-resolution na API web + botão "Resolver alerta" governado? (sim/não/quando)
2. **A-3** Toggle único do Motor vs manter os 4 botões granulares existentes?
3. **A-4** Assistente rascunho→motor com prioridade textual e escopo de repo: vale construir contrato próprio ou usar fluxo Nova tarefa atual?
4. **B-1/B-2/B-3** Quais métricas agregadas entram na telemetria futura (latência por modelo, saúde de fila, saturação de providers)?
5. **A-6** Contagem histórica computada no cliente ou endpoint agregado novo?

Nenhuma das opções acima foi implementada; este documento é o insumo de paridade solicitado pela Camada 3.
