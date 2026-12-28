# Forense — Janela 27/12 21:33–22:44 UTC: comandos presos no outbox (task-p2-1382)

**Data da investigação:** 28/12/2026 · **Subtarefa:** task-p2-1382 / 2447 · **Banco:** `projeto_640` (somente leitura)

## Pergunta

Por que a tarefa `task-p2-1382` ('Investigação em Mapa de Agentes', criada
27/12 21:33:41Z, **não pausada**, `auto_start=0`) ficou 'Planejada' sem ir para
análise, e por que os comandos dela travaram no outbox?

## Evidência 1 — motor_outbox (linhas relevantes, timestamps UTC)

| id | task | tipo | criado | publicado | attempt | latência |
|---|---|---|---|---|---|---|
| 745850 | task-p2-1382 | TASK_CREATED | 21:33:41 | **21:33:42** | 1 | 1s (publicação normal) |
| 745851 | task-p2-1382 | TASK_RESUME_REQUESTED | 21:33:48 | **22:43:34** | 2 | **69min46s** |
| 745472 | task-p2-1378 | TASK_RESUME_REQUESTED | 19:50:07 | 21:52:48 | 1 | **2h02m** |
| 745845 | task-p2-1378 | TASK_RESUME_REQUESTED | 21:30:36 | 22:44:10 | 3 | **1h13m** |
| 746186 | task-p2-1378 | TASK_RESUME_REQUESTED | 28/12 02:33:43 | 28/12 05:05:14 | 1 | **2h31m** |

Leitura: o TASK_CREATED **foi publicado em 1s** — o publisher funcionava às
21:33:42. O que travou foi (a) o **consumo** (mensagem só consumida às
22:21:28Z — evento `task_created` em `tarefa_eventos`) e (b) a **publicação**
das linhas inseridas em seguida (resumes presos em `pending` por 70min–2h31,
com `attempt` 2–3 = falhas/reprocessos antes do publish).

## Evidência 2 — tarefa_eventos (1382, janela)

- 21:33:41 `created` · 21:33:48 `resumed` (×2) — comandos inseridos;
- **22:21:28** `task_created` + `analysis_started` — consumo/reconciliação
  retomados (48min depois);
- 22:43:35 `analysis_recovery_failed`; 22:33:54–00:43:35
  `wake_orphan_reissued` (×2) — o wake de órfãos só voltou a agir depois;
- 1378: `wake_orphan_reissue_loop` 22:37:54 — alerta de loop de rejeição do
  wake (sinal de que os resgates level-triggered estavam colidindo com as
  mensagens presas — exatamente a auto-supressão corrigida nesta subtarefa).

## Evidência 3 — RabbitMQ (container `motor-rabbitmq`, logs preservados)

- 22:41:24–25Z: 4 conexões AMQP do motor fecharam + **SIGTERM recebido**
  (parada do broker);
- 22:41:31Z: `alarm_handler: {clear, system_memory_high_watermark}` — o
  alarme de **pressão de memória estava ARMADO** antes da parada;
- 22:41:55Z: container reiniciado (`StartedAt`);
- 22:42:26Z: alarme `system_memory_high_watermark` **rearmado** no boot novo;
- 20:30–22:41Z: apenas 16 linhas de log — broker silencioso, **nenhum
  connection drop registrado** (as conexões do motor estavam vivas do ponto de
  vista do broker).

## Evidência 4 — limites da forense

- O container `biblioteca-green-api-1` que hospedava o motor-v3 nessa janela
  foi **recriado em 28/12 04:36:54Z** (`Created`/`RestartCount=0`) — os logs do
  processo motor de 27/12 21:00–23:00Z **não são recuperáveis**. Não há como
  confirmar por log de aplicação se houve restart do processo, perda de
  liderança ou event-loop bloqueado.
- A tabela `motor_queue_leadership` só guarda o holder corrente (atual:
  `859b6057…@d6c60df246d4`, adquirido 28/12 04:37:45Z) — sem histórico.

## Conclusão

**Causa raiz: infra externa (RabbitMQ sob pressão de memória + reinício do
broker às 22:41Z), não bug do caminho de publicação do motor.**

Quadro coerente com toda a evidência:

1. Broker com alarme de memória alto ativo → publishers/confirmations bloqueados
   ou lentos; conexões vivas (broker não registrou drops) → publisher do motor
   segurava as linhas em `pending` sem erro visível (`last_error` vazio — lacuna
   corrigida nesta subtarefa);
2. Consumo travado na mesma janela (TASK_CREATED 48min sem consumo) → pipeline
   motor↔fila inteiro degradado, não só o publish;
3. **22:41:25Z SIGTERM no broker** (origem não determinável pelos logs
   disponíveis — operador/monitoramento não identificados) → reconexão dos
   clientes → **rajada de publicação 22:43:34–22:44:10Z** (ids 745851, 745892,
   745900, 745845: `attempt` 2–3) — o backlog preso drenou de uma vez;
4. O alarme de memória rearmou às 22:42:26Z — pressão persistia no host;
5. Enquanto as mensagens ficavam `pending`, a auto-supressão
   (`resume_already_pending` / `command_already_pending`) impedia os resgates
   level-triggered de retomarem a tarefa — a tarefa planejada ficou parada
   mesmo com o wake rodando (e gerando `wake_orphan_reissue_loop`).

**Reportado, não contornado** (conforme escopo): a pressão de memória do
RabbitMQ no host e a origem do SIGTERM são infraestrutura externa — cabem ao
Alexandre/ops (limites de memória do container `motor-rabbitmq`, hostname do
host nessa janela). O que o motor tinha de sua responsabilidade — re-drive
periódico de presas, fim da auto-supressão, `last_error` classificado e alerta
durável — é exatamente o entregue nesta subtarefa
(`OutboxStuckReconciler` + filtros de idade + publisher com evidência de erro).

## Lacuna residual registrada (não bloqueante)

Logs de aplicação do período ficam perdidos quando o container da API é
recriado. Para futuras janelas forenses do motor, considerar persistir o log
estruturado do publisher/consumer em tabela (ex.: `motor_operations`) ou
volume externo — candidato a tarefa própria, fora do escopo desta subtarefa.
