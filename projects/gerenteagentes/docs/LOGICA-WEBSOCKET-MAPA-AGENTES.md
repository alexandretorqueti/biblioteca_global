# Lógica do WebSocket — Mapa de Agentes (da emissão do evento ao reflexo no front)

> Tarefa `task-p2-1292` (tipo verificacao, 2026-12-15). Documento gerado pelo analista a partir da leitura
> direta do código na base `50f87729`. Complementa o `docs/CONTRATO-REALTIME-MAPA-AGENTES.md` (contrato)
> descrevendo a **implementação real**, ponto a ponto, com o código-fonte e os **bugs/desvios** encontrados
> (seção 12, marcados também inline como `[DESVIO Bn]`).
>
> Caminhos relativos à raiz do monorepo `biblioteca-global`.

---

## 1. Visão geral da cadeia

```
┌─────────────────────────── PROCESSOS ───────────────────────────┐
│                                                                  │
│  API Biblioteca Global (NestJS, porta interna 3001)              │
│   ├─ GerenteAgentesModule (projects/gerenteagentes/api)          │
│   │    ├─ GerenteAgentesService  ── mutações de tarefa           │
│   │    ├─ RealtimeMutationBoundaryService ── outbox + despacho   │
│   │    ├─ TaskStatusPollerService ── fallback 30s                │
│   │    └─ OperationalFeedService ── snapshot REST do feed        │
│   ├─ CrudService (apps/api/src/modules/crud) ── CRUD genérico    │
│   └─ RealtimeModule (apps/api/src/modules/realtime)              │
│        ├─ RealtimeTicketController ── ticket JWT 30s             │
│        ├─ RealtimeController ── ingresso HTTP interno            │
│        ├─ RealtimeGateway ── WebSocket /api/realtime/ws          │
│        └─ RealtimeService ── sequências, buffers, fan-out        │
│                                                                  │
│  Motor v3 (projects/gerenteagentes/motor-v3, mesmo container)    │
│   ├─ RealtimeMutationBoundary ── grava outbox no tx do fato      │
│   ├─ RealtimeOutboxDispatcher ── drena outbox → POST ingresso    │
│   └─ RealtimeMutationPublisher ── HTTP direto (legado, parcial)  │
│                                                                  │
│  Front (apps/web + projects/gerenteagentes/screens)              │
│   └─ OperationMapScreen ── 3 sockets RealtimeClient:             │
│        canal "map" (lista), "task" (detalhe), "project-feed"     │
└──────────────────────────────────────────────────────────────────┘
```

Cinco caminhos de emissão convergem para o **mesmo** `RealtimeService.publicar()` dentro do processo da API:

| Caminho | Origem | Durabilidade | Transporte até o RealtimeService |
|---|---|---|---|
| A | Mutações da API do GerenteAgentes (criar/iniciar/pausar/retomar/cancelar/excluir/confirmar deploy) | **outbox** no mesmo tx do fato | in-process (`despachar`) + reentrega pelo dispatcher do motor |
| B | Mutações do motor-v3 (status de subtarefa, plano da análise, chat do motor, etc.) | **outbox** no mesmo tx do fato | HTTP POST `/api/internal/realtime/events` (dispatcher, 1s) |
| C | CRUD genérico da Biblioteca (`PUT/POST/DELETE /gerenteagentes/tarefas|subtarefas`) | **nenhuma** (fire-and-forget in-process) `[DESVIO B8]` | direto `realtime.publicar()` |
| D | Chat da tarefa pela API (mensagem do usuário e resposta do analista) | **nenhuma** (best-effort) `[DESVIO B8]` | direto `realtime.publicar()` |
| E | Atividade do motor (workers, durações ao vivo, estado do motor) | outbox `task_id=0` | dispatcher → ingresso → fan-out |

O front **nunca** faz polling para a lista/detalhe: carga inicial REST + eventos WebSocket; reconciliação REST
apenas em `replay_unavailable` (uma única chamada) e no poller de fallback do servidor (30s).

---

## 2. Emissão — Caminho A: mutações da API com outbox transacional

### 2.1 A fronteira: `RealtimeMutationBoundaryService`

`projects/gerenteagentes/api/realtime-mutation-boundary.service.ts` (146 linhas). Regra central: **fato e
evento no mesmo commit; publicação só depois do commit**.

```ts
/** O WebSocket é roteado pelo tenant da Biblioteca, não pelo projeto gerenciado. */
export const REALTIME_TENANT_PROJECT_ID = 640;

async executar(db, taskId, mutate, options = {}) {
  const result = await db.transaction(async (tx) => {
    const [tarefa] = await tx.select().from(tarefas).where(eq(tarefas.id, taskId)).limit(1);
    const before = await this.status(tx, tarefa);          // status canônico DERIVADO
    await mutate(tx, tarefa);                               // a mutação de negócio
    const after = await this.status(tx, tarefaAtualizada ?? tarefa);
    if (options.force || before !== after) {
      // ...dedup de evento repetido (force + mesmo type/previousStatus/status)...
      await tx.insert(realtimeEventOutbox).values({
        eventId, taskId,
        sourceTaskId: tarefa.externalId,
        projectId: REALTIME_TENANT_PROJECT_ID,              // roteamento WS = tenant 640
        type: options.type ?? 'task.status.changed',
        previousStatus, status: after,
        payload: { previousStatus, status: after,
                   managedProjectId: Number(tarefa.projetoId), ...(options.payload ?? {}) },
        perTaskSeq: Number(last?.seq ?? 0) + 1,
        deliveryStatus: 'pending', attempts: 0,
      });
    }
    return { before, after, eventIds };
  });
  await this.despachar(db, taskId, result.eventIds);        // SÓ depois do commit
  return result;
}
```

Pontos-chave:

- **Status derivado, não coluna.** `this.status()` recalcula o status canônico a partir de
  `taskRuntimeFacts` + statuses das `subtarefas` + `bloqueios` não resolvidos + `pausedAt`
  (terminal → paused → analyzing → awaiting_clarification → blocked → failed → running → completed → ready/planned).
  Evento `task.status.changed` só nasce quando a derivação muda (ou `force`).
- **`projectId` do envelope é o tenant (640)**; o projeto gerenciado vai no payload como `managedProjectId`.
  É esse `projectId` que roteia os canais do WebSocket (escopo do JWT). `[DESVIO B1/B3: o front confunde os dois]`
- **`perTaskSeq`**: ordem total por tarefa, garantida por `SELECT MAX ... FOR UPDATE` (no motor) ou
  `ORDER BY perTaskSeq DESC LIMIT 1` dentro do tx (na API).

### 2.2 O despacho pós-commit: `despachar`

```ts
async despachar(db, taskId, eventIds) {
  if (!this.realtime || eventIds.length === 0) return;
  const rows = await db.select().from(realtimeEventOutbox).where(eq(realtimeEventOutbox.taskId, taskId));
  for (const row of rows.filter(item => eventIds.includes(item.eventId))) {
    this.realtime.publicar({
      eventId: row.eventId, occurredAt: ..., source: 'gerenteagentes-api',
      projectId: Number(row.projectId), taskId: Number(row.taskId),
      ...(row.sourceTaskId ? { sourceTaskId: row.sourceTaskId } : {}),
      type: row.type, payload: row.payload ?? {},
    });
  }
}
```

- Publicação **in-process** (a API do GerenteAgentes roda dentro do processo NestJS da Biblioteca;
  `RealtimeService` é injetado via `@Optional()`).
- **Não marca a linha do outbox como `published`** `[DESVIO B12]`. Quem marca é o
  `RealtimeOutboxDispatcher` do motor, que mais tarde reenfileira a mesma linha e a posta no ingresso;
  a idempotência por `eventId` do `RealtimeService.publicar` devolve o envelope anterior e **nenhum
  duplicado chega ao cliente**. É um double-delivery deliberado que fecha o ciclo de durabilidade.

### 2.3 Exemplos de pontos de emissão na API (`api/gerenteagentes.service.ts`)

**Criar tarefa** (`criarTarefa`, ~1634–1664): dentro do mesmo tx que insere a tarefa, grava
`motorOutbox` (TASK_CREATED para o motor) **e** `realtimeEventOutbox` (`task.created`, status `draft`,
`projectId: Number(projeto.id)` = tenant do token). Após o commit:

```ts
if (realtimeEventId && this.realtimeBoundary)
  await this.realtimeBoundary.despachar(db, Number(created.id), [realtimeEventId]);
```

**Excluir tarefa** (`excluirTarefa`, 2185–2201):

```ts
if (this.realtimeBoundary) {
  await this.realtimeBoundary.executar(db, tarefaId, async (tx, atual) => {
    await this.registrarEvento(tx, atual, 'deleted', ator, 'usuario');
  }, { type: 'task.deleted', force: true, payload: { actor: ator } });
}
const resp = await this.motorRequest('DELETE', `/api/motor/task/${motorId}`, ...);
if (!resp.ok) throw new BadRequestException(`Motor rejeitou a exclusão ...`);
```

`[DESVIO B7]` O evento `task.deleted` é publicado **antes** de o motor confirmar a exclusão. Se o motor
rejeitar (HTTP != ok), a API lança erro, mas o front já removeu a bolinha do mapa — a tarefa continua no
banco e só reaparece no próximo snapshot/reload. Além disso o motor emite um **segundo** `task.deleted`
(seção 3.4), com outro `eventId`.

**Confirmar deploy** (`confirmarDeploy`, ~2784–2814): grava `task.status.changed`
`completed → deployed` no outbox dentro do tx do fato, com o comentário explícito do padrão:

```ts
// Publicação realtime no mesmo tx do fato (padrão de criarTarefa):
// sem isto a bolinha do Mapa só se movia no tick do poller de fallback
// (30s). O despachar ocorre após o commit, via realtimeBoundary.
```

**Iniciar/pausar/retomar/cancelar** (2007–2191): todos passam por `realtimeBoundary.executar(...)` —
a mutação grava o fato (`pausedAt`, terminal status, etc.) e a fronteira deriva o status e emite
`task.status.changed` automaticamente.

---

## 3. Emissão — Caminho B: motor-v3 com outbox + dispatcher

### 3.1 A fronteira transacional do motor: `RealtimeMutationBoundary`

`projects/gerenteagentes/motor-v3/src/realtime/RealtimeMutationBoundary.ts` (252 linhas).
Duas APIs:

- `executar(taskId, mutation)` — abre transação própria, `SELECT ... FOR UPDATE` na tarefa,
  resolve `before`/`after` com `DerivedTaskStatusResolver`, emite `task.status.changed` se mudou e
  `task.counters.updated` (contadores lidos no mesmo tx).
- `append(connection, taskId, before, options)` — **acrescenta a projeção numa transação que já é do
  repositório** (é o caminho canônico: fato operacional e realtime no mesmo commit). Exemplo real,
  `DevelopmentExecutionRepository.ts:638` (claim de subtarefa DEV):

```ts
await this.realtime.append(connection, Number(task.id), beforeStatus, {
  type: 'subtask.status.changed', subtaskId: Number(subtask.id),
  previousSubtaskStatus: 'pending', subtaskStatus: 'running',
})
await connection.commit()
```

O `append` emite, na ordem: (1) evento `subtask.*` se pedido; (2) `task.status.changed` se o status
derivado mudou; (3) `task.counters.updated` (sempre para eventos `subtask.*`, com contadores recalculados
no tx). `appendChatMessage`/`enqueueChatMessage` emitem `task.chat.message.created` sem recalcular status.

Gravação do evento (`insertEvent`): `perTaskSeq` via `SELECT COALESCE(MAX(per_task_seq),0)+1 ... FOR UPDATE`,
`eventId = randomUUID()`, payload enriquecido com `managedProjectId`, `delivery_status='pending'`.
Tenant: `MOTOR_REALTIME_TENANT_PROJECT_ID ?? 640`.

Tabela: `migrations/0085_realtime_event_outbox.sql` — UNIQUE em `event_id`, índices
`(task_id, per_task_seq)` e `(delivery_status, task_id, per_task_seq)`.

### 3.2 O drenador: `RealtimeOutboxDispatcher`

`motor-v3/src/realtime/RealtimeOutboxDispatcher.ts` (162 linhas). Loop de 1s (`intervalMs ?? 1_000`,
`timer.unref()`), com guarda de reentrância (`flushing`).

**Ordenação por tarefa (head-of-line com janela de desordem — task-p2-1359; bypass de dead — postdeploy-3ad93856-1436/2819):** um antecessor da
mesma tarefa bloqueia a linha somente se ainda puder ser entregue E estiver perto: dentro da janela
de N sequências (`disorderWindowN`, default 5); ou `pending` em qualquer distância (buraco real que
ainda pode/precisa ser entregue); ou `failed` dentro do seu backoff (`next_attempt_at > NOW()`).
**Linhas `dead` são buracos TERMINAIS e nunca bloqueiam**: esgotadas no teto de tentativas, saem da
seleção para sempre e suas sucessoras são publicadas atravessando o buraco — cada uma registra um
evento estruturado `realtime_outbox_dead_bypass` (um por linha/ciclo), assim como o salto de
`failed`. Linhas `published`/`superseded` também nunca bloqueiam. Consequência esperada:
**lacunas de `per_task_seq` na sequência publicada após um buraco terminal** (já era verdade para
`failed`; agora também para `dead`) — consumidores não devem assumir sequência contínua.
A própria linha só entra na seleção quando seu backoff venceu:

```sql
SELECT ... FROM realtime_event_outbox o
 WHERE o.delivery_status IN ('pending','failed')
   AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= NOW())
   AND (o.task_id = 0 OR NOT EXISTS (
        SELECT 1 FROM realtime_event_outbox earlier
         WHERE earlier.task_id = o.task_id
           AND earlier.per_task_seq < o.per_task_seq
           AND earlier.delivery_status NOT IN ('published', 'superseded', 'dead') -- postdeploy-3ad93856-1436/2819: buraco terminal fora das candidatas a bloqueadora
           AND (earlier.per_task_seq > CAST(o.per_task_seq AS SIGNED) - ?
             OR earlier.delivery_status = 'pending'
             OR (earlier.delivery_status IN ('failed') AND earlier.next_attempt_at > NOW()))))
 ORDER BY o.task_id ASC, o.per_task_seq ASC LIMIT 100
```

(`?` = `disorderWindowN`; teto de tentativas por linha `maxLineAttempts` → linha esgotada vira
`dead` e sai da seleção — ver migration motor `0019_realtime_outbox_dead_backoff`.)

O mesmo critério vale para a âncora de re-emissão no `RealtimeMutationBoundary.seqAncora`: apenas
bloqueadoras vivas (`pending`; `failed` enquanto viva na fila) ancoram — `dead` não ancora mais
(postdeploy-3ad93856-1436/2819).

`task_id = 0` é a raia isolada da atividade do motor (seção 5). A ordem por tarefa é mantida dentro
da janela; fora dela, um único `failed` com backoff longo deixa de prender a cauda inteira da tarefa
(starvation observada no incidente pós-deploy: linhas atrás do `failed` nunca eram entregues enquanto
novas entravam na mesma fila bloqueada). Alerta persistente após 5 falhas consecutivas de ciclo.

**Entrega** (`publishRow`): POST no ingresso com `idempotency-key: eventId`; sucesso →
`delivery_status='published', published_at=NOW(), attempts+1`; falha → `'failed', attempts+1, last_error`.
Nota: `taskId: Number(row.task_id) || 1` — o contrato compartilhado exige `taskId` positivo, então a
atividade (task 0) viaja como taskId 1; o front ignora o taskId para `motor.activity.updated`.

**Liderança:** em `motor-v3/src/start.ts:208–216` o dispatcher é criado no boot, mas com
`MOTOR_QUEUE_ENABLED=true` só inicia dentro de `startDurableServices()` (start.ts:324), executado
**apenas pelo holder do lease de liderança** — no overlap blue-green o standby não publica.
Sem fila durável, inicia imediatamente (standalone).

### 3.3 O ingresso HTTP: `RealtimeController` + guard

`apps/api/src/modules/realtime/realtime.controller.ts`:

```ts
@Controller("internal/realtime")
@UseGuards(RealtimeIngressGuard)
export class RealtimeController {
  @Post("events")
  aceitarEvento(@Body() body, @Headers("idempotency-key") idempotencyKey?) {
    const parsed = realtimeIngressEventSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException("Evento realtime inválido");
    if (idempotencyKey && idempotencyKey !== parsed.data.eventId)
      throw new BadRequestException("Idempotency-Key divergente do eventId");
    try {
      const evento = this.realtime.publicar(parsed.data);
      return { ok: true, duplicate: false, eventId: evento.eventId, sequence: evento.sequence };
    } catch (err) {
      if (err.message === "Evento realtime duplicado") return { ok: true, duplicate: true, eventId };
      throw err;
    }
  }
}
```

- Auth: `RealtimeIngressGuard` compara o Bearer com `env.libraryRealtimeEventsToken` via `safeCompare`
  (tempo constante). O motor usa `LIBRARY_REALTIME_EVENTS_TOKEN`
  (endpoint default `http://localhost:3001/api/internal/realtime/events`, start.ts:184–214).
- Contrato do evento: `realtimeIngressEventSchema` (`packages/shared/src/realtime.ts`) — exige
  `eventId`, `occurredAt` datetime, `source`, `projectId`/`taskId` inteiros positivos, `type` no enum
  `realtimeEventTypeSchema`, payload livre. O enum inclui tipos legados que **ninguém mais emite**
  `[DESVIO B6]`.

### 3.4 O publicador direto legado: `RealtimeMutationPublisher`

`motor-v3/src/realtime/RealtimeMutationPublisher.ts` (168 linhas): POST direto no ingresso,
**sem outbox**, resiliente (nunca propaga falha de rede ao motor; alerta persistente após 5 falhas:
"atualizações do Mapa de Agentes NÃO estão chegando ao front").

No wiring atual (`start.ts:332/589`) ele é passado aos repositórios, mas os construtores
(`MySqlTaskCoordinatorRepository.ts:114`, `DevelopmentExecutionRepository.ts:217`) fazem
`realtime instanceof RealtimeMutationBoundary ? realtime : new RealtimeMutationBoundary(pool)` —
ou seja, **o publisher direto é ignorado nesses caminhos** `[DESVIO B9]`. O único uso real restante é
`start.ts:1941`, no DELETE de tarefa do motor:

```ts
await pool.query('DELETE FROM tarefas WHERE id = ?', [task.id])
await realtime.publishDeletedTask({ taskId, projectId: task.projeto_id, sourceTaskId, ... })
```

Aqui o roteamento continua correto: `send()` usa `projectId: Number(this.config.tenantProjectId ?? 640)`
no envelope; o `project_id` gerenciado vai só como `payload.managedProjectId`.

---

## 4. Emissão — Caminhos C e D: CRUD genérico e chat (publicação direta)

### 4.1 CRUD genérico da Biblioteca

O front edita tarefa/subtarefa via `PUT /gerenteagentes/tarefas/:id` e `PUT /gerenteagentes/subtarefas/:id`
(`OperationMapScreen.tsx:1304/1332`). Essas rotas **não** estão no controller do GerenteAgentes — caem no
CRUD genérico `apps/api/src/modules/crud/crud.controller.ts:198` (`@Put(":slug/:resource/:id")`,
RolesGuard admin/gerente/operador). Após a operação suceder, `crud.service.ts:1176/1300/1359` chamam
`publicarEventoCrud(projeto, resource, "created"|"updated"|"deleted", linha)` (crud.service.ts:681–777):

```ts
if (resource !== "tarefas" && resource !== "subtarefas") return
// só alimenta o Motor quando a tabela é a do Motor (homônimos entre projetos)
if (!tabelaTarefas || !this.ehTarefasDoMotor(tabelaTarefas)) return

if (resource === "tarefas") {
  const managedProjectId = Number(linha.projetoId ?? linha.projeto_id)
  // `tarefas.status` não existe mais: o campo só sai no evento quando há valor real
  const status = typeof linha.status === "string" ? linha.status.trim() : ""
  const payload = { id, titulo, descricao, dependsOnTaskIds, managedProjectId, updatedAt, ... }
  if (status) payload.status = status
  this.realtime.publicar({ eventId: randomUUID(), source: "crud",
    projectId: projeto.id, taskId: id, type: `task.${operacao}`, payload })
  await this.solicitarReconciliação(String(id))   // POST /api/motor/reconcile/task/:id (best-effort, 3s)
  return
}
// subtarefas: resolve o projeto da tarefa pai e publica `subtask.${operacao}`
```

`[DESVIO B8]` Diferente dos caminhos A/B, aqui **não há outbox**: publicação in-process fire-and-forget.
Se o processo cair entre o commit e o publicar, o evento se perde (a reconciliação do motor + poller de
fallback são a rede de segurança). Também é o único caminho que emite `task.updated` — os handlers do
front para esse tipo só exercised por este caminho.

### 4.2 Chat da tarefa (API)

`gerenteagentes.service.ts:3061` (mensagem do usuário) e `:3170` (resposta do analista capturada por
polling de 2s na sessão do Console, janela de 5min):

```ts
this.realtime?.publicar({
  eventId: randomUUID(), occurredAt: ..., source: 'gerenteagentes.chat',
  projectId: REALTIME_TENANT_PROJECT_ID, taskId: tarefaId,
  type: 'task.chat.message.created',
  payload: { id, tarefaId, role: 'user'|'analyst', texto, createdAt, managedProjectId },
});
```

Best-effort com try/catch e log (nunca derruba o request). O motor também emite chat via
`realtimeBoundary.enqueueChatMessage` (start.ts:1801) — esse **com** outbox. No front, o `sendChat`
ainda chama `loadChat(id)` após o POST (cinto e suspensório).

---

## 5. Emissão — Caminho E: atividade do motor (workers, durações ao vivo)

`RealtimeOutboxDispatcher.flushActivity()` (a cada flush de 1s):

```ts
const snapshot = await this.config.activityProvider()      // WorkerActivityService.getActivity()
const signature = workerActivitySignature(snapshot)
if (signature === this.lastActivitySignature) return        // só publica quando algo mudou
// INSERT realtime_event_outbox (task_id=0, type='motor.activity.updated', payload=snapshot)
```

- `activityProvider` = `workerActivityService.getActivity()` (start.ts:211): snapshot
  `{ motor: { isActive, isRunning, activeExecutionsCount, activity }, workers: [analyst, developer, manager] }`
  (`motor-v3/src/status/WorkerActivity.ts:32–43`). Cada worker traz `startedAt`/`lastHeartbeat` —
  é daí que o `AgentStatusStrip` calcula as **durações ao vivo** dos agentes.
- Dedup por assinatura evita spam de eventos idênticos; a sequência própria (`task_id=0`) não bloqueia
  nem é bloqueada pelas tarefas.
- No front, o handler do canal `map` (seção 8.2) valida `kind` contra
  `{testing, worktree, git, deploying, executing}` e atualiza `motorActive`, `motorIsRunning`,
  `motorActivity` e `workers`.

---

## 6. Distribuição — `RealtimeService` (sequência, buffers, fan-out)

`apps/api/src/modules/realtime/realtime.service.ts` (264 linhas). Estado **em memória**:

```ts
private readonly sequencias = new Map<number, number>()          // projectId → última sequence
private readonly eventos = new Map<string, TaskEventEnvelope[]>() // `${projectId}:${taskId}` → até 500
private readonly eventosPorProjeto = new Map<number, TaskEventEnvelope[]>() // feed/map → até 5000
private readonly inscritos = new Map<string, Map<WebSocket, number>>()      // canal task
private readonly inscritosFeed / inscritosMapa ...                          // canais feed/map
private readonly eventosRecebidos = new Set<string>()            // dedup por eventId
private readonly envelopesPorId = new Map<string, TaskEventEnvelope>()
```

`publicar()` — o coração:

```ts
const parsed = realtimeIngressEventSchema.safeParse(evento)
if (!parsed.success) throw new Error("Evento realtime inválido")
const anterior = this.envelopesPorId.get(input.eventId)
if (anterior) return anterior                       // idempotência por eventId
if (!this.aceitarUmaVez(input.eventId)) throw new Error("Evento realtime duplicado")
const envelope = { ...input, sequence: (this.sequencias.get(projectId) ?? 0) + 1 }
// indexa no buffer da tarefa (cap 500) e no buffer do projeto (cap 5000)
this.enviar(chave, { type: "event", event: envelope })        // inscritos do canal task
this.enviarFeed(envelope.projectId, { type: "event", event: envelope })   // project-feed
this.enviarMapa(envelope.projectId, { type: "event", event: envelope })   // map
```

- **Sequência monotônica por projeto (tenant)** — não por tarefa. Um único contador alimenta os três canais.
- **Fan-out triplo**: todo evento publicado vai simultaneamente para quem está inscrito no detalhe da
  tarefa, no feed do projeto e no mapa do projeto. `enviarPara` só envia se `readyState === 1` (OPEN).
- **Replay** (`inscrever`/`inscreverFeed`/`inscreverMapa`): se o cliente manda `lastSequence`, reenvia do
  buffer tudo que for `> lastSequence`; se `lastSequence < primeiraDoBuffer - 1`, responde
  `replayAvailable: false` → o gateway emite `*_replay_unavailable` e o front faz **uma** reconciliação REST.
- `inscreverMapa` envia **snapshot imediato** via `mapSnapshotProvider` (registrado no
  `GerenteAgentesModule.onModuleInit` → `service.construirSnapshotMapa(projectId)`).
- `obterSnapshotDetalhe(taskId, projectId, snapshot)` existe e emitiria `task_snapshot` aos inscritos do
  canal task — **mas não tem nenhum chamador no código** `[DESVIO B5]`.
- `[DESVIO B10]` `envelopesPorId` e `eventosRecebidos` crescem sem limite (há um `TODO(security)` no
  próprio arquivo reconhecendo a demanda de política de expiração/limite de conexões).
- `[DESVIO B2]` Todo o estado é em memória: **restart da API zera sequências e buffers** (ver seção 12).

### 6.1 O snapshot do mapa: `construirSnapshotMapa`

`gerenteagentes.service.ts:5481–5545`:

```ts
const tarefasDoProjeto = await db.select({ id, titulo, externalId, pausedAt, updatedAt }).from(tarefas);
// ↑ SEM filtro por projeto: busca TODAS as tarefas do banco do motor
const tasksWithStatus = await Promise.all(tarefasDoProjeto.map(async (tarefa) => {
  const resp = await this.motorRequest('GET', `/api/motor/task/${motorId}`, ...);  // 1 HTTP por tarefa
  return { taskId, title, status: motorTask.status || 'planned', updatedAt, capacityWait };
}));
return { projectId, tasks: tasksWithStatus, counters: { total, pending, running, completed, failed } };
```

`[DESVIO B4]` Três problemas: (1) o parâmetro `projectId` só rotula o snapshot — o conteúdo é global
(o contrato §4.1 diz "todas as tarefas do projeto"); (2) **N+1 HTTP** ao motor por assinante do canal map
(cada reconnect de cada usuário refaz todas as chamadas); (3) **não inclui `counters` por tarefa**, que o
contrato §4.1 promete e o front lê (`st.counters?.total` → `undefined`, ver 8.2).

---

## 7. Transporte — Gateway WebSocket e autenticação

### 7.1 Ticket de handshake

`apps/api/src/modules/realtime/realtime-ticket.controller.ts`: `GET /api/realtime/ticket` (JwtAuthGuard)
assina JWT de **30s** com `{ sub, projetoId, kind: "ws-ticket" }`. Sem claim `perfil`, o JwtAuthGuard das
rotas HTTP rejeita o ticket como Bearer — ticket interceptado não vale para a API. Motivo: cross-origin,
cookie HttpOnly não chega no handshake WS.

### 7.2 `RealtimeGateway` (`@WebSocketGateway({ path: "/api/realtime/ws" })`)

`apps/api/src/modules/realtime/realtime.gateway.ts` (209 linhas), adapter `WsAdapter` de
`@nestjs/platform-ws` (`apps/api/src/bootstrap.ts:19`) — roteia mensagens pelo campo `event`.

**Handshake** (`handleConnection`): a promise de autenticação é registrada **sincronamente antes do
primeiro await** em `autenticoesPendentes`, porque o Nest despacha `@SubscribeMessage` sem esperar o
`handleConnection` concluir. `autenticar()` aceita ticket (exige `kind === "ws-ticket"`) ou cookie
`bg_access_token` (dev local, exige `kind == null`), valida claims (`sub`, `projetoId` numéricos) e
resolve o escopo no `authRepository`. Falha → `client.close(1008, "Não autorizado")`.

**Subscribe** (`@SubscribeMessage("subscribe")`): valida com `realtimeClientMessageSchema`; se a sessão
ainda não existe mas há autenticação pendente, aguarda até **2s** (`AUTH_WAIT_TIMEOUT_MS`) antes de
responder `INVALID_SUBSCRIPTION` — proteção da corrida handshake×subscribe. Canais:

- `project-feed` → `inscreverFeed` (+ `feed_replay_unavailable` se gap) → `feed_subscribed`;
- `map` → `handleMapSubscription`: busca snapshot no provider, `inscreverMapa` (snapshot imediato +
  replay) → `map_subscribed`; sem provider → `MAP_SNAPSHOT_UNAVAILABLE`; erro → `MAP_SNAPSHOT_FAILED`;
- `task` → exige `taskId > 0`, `inscrever` (replay; **sem snapshot**) → `subscribed`;
- `helpdesk` / `notifications` → escopo sempre do JWT (o body nunca escolhe usuário/sessão alheia).

**Ping/pong**: `@SubscribeMessage("ping")` → `{type:"pong"}`.

---

## 8. Cliente — `RealtimeClient` e os três sockets do `OperationMapScreen`

### 8.1 `RealtimeClient` (`packages/api-client/src/realtime.ts`, 163 linhas)

Ciclo de conexão:

1. `connect()` → `GET {baseUrl}/realtime/ticket` com Bearer do access token;
2. abre `new WebSocket(url?ticket=...&lastSequence=...)` (`resolveRealtimeUrl()` =
   `window.location` → `ws(s)://host/api/realtime/ws`, `apps/web/src/api/client.ts:27`);
3. `onopen` → envia o envelope **no formato do WsAdapter**:

```ts
const envelope = { event: "subscribe", data: subscribe }  // subscribe = {type:"subscribe", channel, taskId?, lastSequence?}
```

4. **Retry da corrida de autenticação**: se receber `{type:"error", code:"INVALID_SUBSCRIPTION",
   message:"Inscrição inválida"}` (assinatura exata da corrida — o servidor reutiliza o código para erros
   determinísticos), reenvia o mesmo envelope até **3 vezes a cada 400ms**; qualquer `*_subscribed`
   cancela o retry. Cada nova conexão reseta o orçamento.
5. `onmessage` → valida com `realtimeServerMessageSchema`; para `type:"event"`:

```ts
if (this.receivedEventIds.has(result.data.event.eventId)) return          // dedup por eventId
if (this.lastSequence !== undefined && result.data.event.sequence <= this.lastSequence) return
this.receivedEventIds.add(...); this.lastSequence = Math.max(this.lastSequence ?? 0, sequence)
```

   para snapshots: `this.lastSequence = Math.max(this.lastSequence ?? 0, currentSequence)`
   `[DESVIO B2: Math.max nunca reduz a sequência — ver seção 12]`.
6. `onclose` → reconecta em **1s** (mesma instância, `lastSequence` preservado); falha no ticket →
   reconecta em 5s. `close()` incrementa `connectionGeneration` (evita socket órfão quando a troca de
   tarefa fecha o cliente durante a obtenção do ticket) e limpa timers.
7. `[DESVIO B10]` `receivedEventIds` nunca é podado (cresce com a sessão da aba).

### 8.2 Canal `map` — lista de tarefas (`OperationMapScreen.tsx:487–637`)

```ts
const mapProjectId = tasks.find(t => t.id === selectedId)?.projetoId ?? tasks[0]?.projetoId ?? null
useEffect(() => {
  if (!bundle || mapProjectId == null) { setMapRealtime("closed"); return }
  const client = new RealtimeClient({
    url: resolveRealtimeUrl(), baseUrl: resolveApiBaseUrl(), channel: "map",
    lastSequence: mapLastSequenceRef.current,   // [DESVIO B2] ref NUNCA é escrito (sempre undefined)
    getAccessToken: () => bundle.getAccessToken(),
    onMessage: message => { ... },
  })
  void client.connect()
  return () => { disposed = true; client.close() }
}, [bundle, mapProjectId, loadTasks, loadActivity, loadDetail, loadOperations, loadSubtasks, selectedId])
```

Nota: a inscrição real é escopada pelo `projetoId` do **JWT** (tenant); `mapProjectId` aqui é só o gatilho
"existe alguma tarefa". `[DESVIO B11]` `selectedId` (e callbacks não usados no efeito) estão nas deps →
**o socket do mapa é fechado e reaberto a cada troca de tarefa selecionada**, mesmo dentro do mesmo
projeto: novo ticket, novo subscribe, novo snapshot (com o N+1 HTTP da seção 6.1).

Handlers (`onMessage`):

- `map_replay_unavailable` → **uma** reconciliação REST: `loadTasks()` + `loadActivity()`;
- `map_snapshot` → converte `snapshot.tasks` em `Task[]` e mescla preservando seleção/descrição:

```ts
const list = snapshotTasks.map(st => ({
  id: st.taskId, titulo: st.title ?? `Tarefa ${st.taskId}`, status: st.status,
  projetoId: message.snapshot.projectId,        // [DESVIO B1] tenant (640), não o projeto gerenciado!
  updatedAt: st.updatedAt,
  subtaskCount: st.counters?.total,             // [DESVIO B4] undefined: snapshot não traz counters
  capacityWait: nextCapacityWait(st.capacityWait ?? null, st.status),
}))
setTasks(prev => { const merged = list.map(task => ({ ...previousById.get(task.id), ...task, ... })); ... })
```

- `event` por tipo:
  - `motor.activity.updated` → valida `motor.isActive/isRunning`, `activity.kind` ∈
    {testing, worktree, git, deploying, executing}, `workers[]` → alimenta o `AgentStatusStrip`
    (durações ao vivo dos agentes);
  - `task.created` → insere no topo se id ainda não existe (dedup), ordena por `updatedAt`;
    `projetoId: event.projectId` `[DESVIO B1]` de novo o tenant, ignorando `payload.managedProjectId`;
  - `task.updated` → `applyTaskUpdate` na lista + patch do detalhe se for a tarefa selecionada
    (título/descrição/tipo/status/dependsOnTaskIds, com revalidação de `capacityWait`);
  - `task.deleted` → remove da lista e limpa seleção se era a selecionada;
  - `task.status.changed` → atualiza `status`/`capacityWait`/`updatedAt` da bolinha;
  - `task.counters.updated` → atualiza `subtaskCount` (`payload.total`).
  - O comentário final é explícito: *"O detalhe possui seu próprio canal; o mapa não faz reconciliação
    REST para eventos normais (somente replay indisponível acima)."*

### 8.3 Canal `task` — detalhe da tarefa selecionada (`OperationMapScreen.tsx:638–802`)

Ao trocar `selectedId`: reseta estados, faz a carga inicial **REST**
(`refreshSelected` = `loadDetail` + `loadOperations` + `loadSubtasks` + `loadChat` + `loadTaskSolucoes`)
e abre um `RealtimeClient` com `taskId: selectedId` (canal default `task`). O servidor **não envia
snapshot** nesse canal — `task_snapshot` é tratado no cliente mas nunca chega `[DESVIO B5]`.

Handlers:

- `replay_unavailable` → uma única chamada `refreshSelected(selectedId)`;
- `task_snapshot` → aplicaria detail+chat direto (caminho morto);
- `error` → `setChatError`;
- evento com `type` contendo `"chat"` → append deduplicado por `payload.id` no chat; role ≠ user →
  `setChatWaiting(false)`; payload sem id/texto → fallback `loadChat`;
- `task.status.changed` → atualiza lista **e** `detail.task` (chip "Aguardando capacidade" lê
  `detail.task.capacityWait` — comentário cita tarefas 1039/1059);
- `task.updated` → patch completo do detalhe (título/descrição/tipo/status/dependências);
- `subtask.created|updated|deleted` → **recarrega REST** `loadSubtasks` + `loadDetail` (o payload não
  traz scope/critérios; comentário: "para que edições no drawer apareçam sem refresh manual");
- `subtask.status.changed` → patch local por `subtaskId` em `detail.subtasks` e `dbSubtasks`
  (fallback REST se faltar id/status);
- `activity.created|updated` → `loadOperations` `[DESVIO B6: eventos nunca emitidos]`;
- `history.entry.created` → append em `detail.events` `[DESVIO B6]`;
- `deploy.diagnostics.updated` → patch de `diagnostics` `[DESVIO B6]`;
- genérico `task.*`/`subtask.*` não tratado acima → `loadDetail(selectedId)` (ex.: `task.counters.updated`
  no detalhe, `task.deleted`).

### 8.4 Canal `project-feed` — quadro inferior (logs operacionais) (`OperationMapScreen.tsx:805–829`)

```ts
const feedProjectId = tasks.find(t => t.id === selectedId)?.projetoId ?? tasks[0]?.projetoId ?? null
// carga REST inicial: GET /gerenteagentes/operational-feed?limit=100 (tenant-scoped no servidor)
// depois conecta o socket channel:"project-feed"
onMessage: message => {
  if (message.type === "feed_replay_unavailable") { void loadOperationalFeed(projectId); return }
  if (message.type === "event") {
    const item = feedItemFromEnvelope(message.event)
    if (item && item.projectId === projectId) setOperationalFeed(old => mergeFeedItem(old, item))
  }
}
```

- O snapshot REST (`api/operational-feed.ts`) agrega `tarefa_chats`+entregas, `tarefa_eventos`
  (origem motor) e ações pendentes (`motor_outbox`/`motor_message_processing_state`) — **sempre do
  tenant autenticado** (`factory.obter({id: projeto.id})`); o parâmetro `projectId` do front nem é
  enviado na query.
- `screens/operational-feed-adapter.ts` converte o envelope em item do feed: tipos com `chat`/`message`
  → mensagem; `action.*`/`payload.actionType` → pending_action; demais → evento. Dedup por id
  (`message:<id>`, `event:<eventId>`...), merge com o snapshot, cap `FEED_MAX_ITEMS = 100`.
- `[DESVIO B3]` O filtro `item.projectId === projectId` compara o `projectId` do **envelope (tenant 640)**
  com `feedProjectId` = `projetoId` **gerenciado** da tarefa (vindo do REST). Enquanto a lista tem os
  valores corretos do REST, **todo evento WS do feed é descartado**. O filtro só "funciona" depois que
  o desvio B1 sobrescreve `projetoId` de todas as tarefas para 640 no `map_snapshot` — dois erros que
  se cancelam por acidente.

### 8.5 O que NÃO atualiza por WebSocket (logs, durações, histórico)

- **Aba Durações** (`tab === 5`): `loadDurations` REST (`GET /tarefas/:id/duracoes`) só dispara no efeito
  `[tab, selectedId]` (linha 460). Nenhum evento WS recarrega durações com a aba aberta. As "durações"
  que atualizam ao vivo são as dos **workers no AgentStatusStrip** (via `motor.activity.updated`, seção 5).
- **Aba Operações** (`loadOperations`, REST `operacoes-motor`): só recarrega em `refreshSelected`
  (troca de tarefa) e nos eventos `activity.created|updated` — que **nenhum emissor produz** `[DESVIO B6]`.
- **Histórico** (`detail.events`): carga REST inicial; o append ao vivo depende de `history.entry.created`,
  também sem emissor `[DESVIO B6]`.
- Ou seja: a afirmação "logs e durações refletem imediatamente" vale para o **feed operacional inferior**
  (project-feed), **chat**, **status/contadores** e **strip de agentes**; não vale para as abas
  Durações/Operações/Histórico do drawer, que são REST sob demanda.

---

## 9. Fallback de reconciliação — `TaskStatusPollerService` (30s)

`api/task-status-poller.service.ts` (232 linhas), iniciado em `GerenteAgentesModule.onModuleInit`
(`this.poller.startPolling(30000)`), junto com o registro do provider de snapshot do mapa.

- `GET http://127.0.0.1:${MOTOR_API_PORT||3010}/api/motor/tasks/by-status?since=<ts>` (normaliza o
  formato v3 `executions[]` para o cache legado por status).
- Mantém `previousStatusByTaskId`; quando detecta mudança, **não publica direto** — passa pela
  fronteira para reler o estado canônico e gravar no outbox:

```ts
const db = await this.factory.obter({ id: 640 });
await this.boundary.executar(db, numericId, async () => undefined, { force: true, previousStatus });
```

- É o caminho que ainda move a bolinha quando um evento se perde (ex.: caminhos C/D fire-and-forget,
  queda do dispatcher). Latência máxima ~30s + derivação.

---

## 10. Sequência de uma edição de tarefa (ponta a ponta, exemplo real)

1. Usuário edita título no drawer → `PUT /gerenteagentes/tarefas/1292` (OperationMapScreen:1304).
2. `CrudController.atualizar` → `CrudService.atualizar` → UPDATE no banco do tenant.
3. `publicarEventoCrud(..., "updated", linha)` → `RealtimeService.publicar` (evento `task.updated`,
   `projectId=640`, `taskId=1292`, payload com titulo/descricao/managedProjectId) + POST best-effort
   `/api/motor/reconcile/task/1292`.
4. `publicar` atribui `sequence` do tenant, indexada nos buffers, fan-out para os três canais.
5. Socket `map` do front recebe `{type:"event", event:{type:"task.updated",...}}` → dedup eventId/sequence
   → `applyTaskUpdate` na lista; socket `task` (se 1292 selecionada) → patch do detalhe. Reflexo imediato.
6. Em paralelo, uma mutação do motor (ex.: subtarefa DEV → running) grava fato+outbox no mesmo tx;
   em ≤1s o dispatcher (líder) posta no ingresso; o front recebe `subtask.status.changed` (patch local)
   + `task.status.changed`/`task.counters.updated` (bolinha e contador) no mesmo lote ordenado.

---

## 11. Proteções que existem e funcionam (não são bugs)

- **Corrida handshake×subscribe**: registro síncrono da autenticação pendente + espera de 2s no servidor
  + retry de 3×400ms no cliente com assinatura exata da mensagem de corrida.
- **Idempotência de ponta a ponta**: `eventId` (outbox) → `idempotency-key` (ingresso) →
  `envelopesPorId`/`aceitarUmaVez` (servidor) → `receivedEventIds` (cliente). Reentregas do outbox
  (inclusive o double-delivery API+motor, B12) não duplicam no front.
- **Ordem por tarefa**: `perTaskSeq` + head-of-line no dispatcher; replay com `lastSequence` e
  `*_replay_unavailable` → reconciliação REST única (sem polling).
- **Durabilidade A/B**: fato e evento no mesmo commit; WS fora do ar não desfaz nem bloqueia a mutação
  (alerta persistente após 5 falhas; drenagem quando o ingresso volta).
- **Liderança**: dispatcher só roda no holder do lease (overlap blue-green seguro).
- **Escopo**: canais sempre escopados pelo JWT (tenant); helpdesk/notifications nunca aceitam usuário
  do body; ticket WS de 30s sem `perfil` não vale como Bearer HTTP.

---

## 12. Bugs e desvios encontrados (resumo com evidência)

| # | Severidade | Onde | Descrição |
|---|---|---|---|
| **B1** | **Alta** | `OperationMapScreen.tsx:519` (`map_snapshot`) e `:581` (`task.created`) | `projetoId` da tarefa é sobrescrito com o **tenant** (`message.snapshot.projectId` / `event.projectId` = 640) em vez de `payload.managedProjectId`. O REST inicial traz o projeto gerenciado correto; o primeiro snapshot WS corrompe `projetoId` de **todas** as tarefas → nome do projeto (`projects.find(p => p.id === t.projetoId)`), filtro por projeto e query de dependências (`tarefas-com-status?projetoId=640`) quebram. |
| **B2** | **Alta** | `packages/api-client/src/realtime.ts` (dedup por sequence + `Math.max` em snapshots) × `realtime.service.ts` (estado em memória) | Restart da API (deploy blue-green!) zera a sequência do tenant. O cliente reconecta com `lastSequence` antigo e **descarta silenciosamente** todo evento com `sequence <= lastSequence` até o contador ultrapassar o valor antigo. O `map_snapshot` usa `Math.max` (nunca reduz). Canal `task` não tem snapshot → detalhe congela. Agravante: `mapLastSequenceRef` (OperationMapScreen:301/500) **nunca é escrito** — o resume de replay entre recriações do efeito não funciona como pretendido. |
| **B3** | Média | `OperationMapScreen.tsx:824` × `api/operational-feed.ts` | Filtro do feed compara `item.projectId` (envelope = tenant 640) com `feedProjectId` (projeto gerenciado vindo do REST). Eventos WS do feed são descartados enquanto a lista está correta; só passam a valer após B1 "normalizar" tudo para 640. Acoplamento acidental entre dois erros. |
| **B4** | Média | `gerenteagentes.service.ts:5481–5545` (`construirSnapshotMapa`) | Snapshot não filtra por projeto (global, rotulado com o tenant), faz **1 HTTP ao motor por tarefa** a cada inscrição/reconnect, e **omite `counters` por tarefa** prometidos no contrato §4.1 — o merge no front espalha `subtaskCount: undefined` sobre o valor anterior. |
| **B5** | Média | `realtime.service.ts:171` (`obterSnapshotDetalhe`) | **Código morto**: nenhum chamador emite `task_snapshot`. O contrato §4.2 e o handler do front (OperationMapScreen:675) existem, mas o detalhe inicial vem sempre do REST. |
| **B6** | Média | enum `realtimeEventTypeSchema` × emissores reais | `activity.created`, `activity.updated`, `history.entry.created`, `deploy.diagnostics.updated` são aceitos pelo contrato e tratados no front, mas **nenhum código os emite** (legado v1/v2). Consequência: abas Operações/Histórico e o painel de diagnostics não atualizam ao vivo; Durações é REST puro (efeito `[tab, selectedId]`). |
| **B7** | Média | `gerenteagentes.service.ts:2185–2201` + `motor-v3/src/start.ts:1941` | `task.deleted` publicado **antes** da confirmação do motor; rejeição do motor deixa o front sem a tarefa que ainda existe no banco. Emissão dupla do mesmo fato (API via outbox + motor via publisher direto, eventIds distintos). |
| **B8** | Média | `crud.service.ts:681–777`, `gerenteagentes.service.ts:3061/3170` | Caminhos C/D publicam **sem outbox** (fire-and-forget in-process): sem durabilidade/retry, divergem do padrão A/B. Perda coberta apenas pelo poller de 30s/reconciliação. |
| **B9** | Baixa | `start.ts:184/332/589` × construtores dos repositórios | `RealtimeMutationPublisher` instanciado e passado aos repositórios, mas convertido em `RealtimeMutationBoundary` internamente — wiring enganoso; uso real só no `publishDeletedTask` (sem outbox). |
| **B10** | Baixa | `realtime.service.ts` (TODO no código), `realtime.ts` (cliente), poller | Crescimento sem limite: `envelopesPorId`, `eventosRecebidos`, `receivedEventIds` do cliente, `previousStatusByTaskId` do poller. Buffers de replay são capados (500/5000), os sets de dedup não. |
| **B11** | Baixa | `OperationMapScreen.tsx:637` | Deps do efeito do canal map incluem `selectedId` e callbacks não usados → reconnect do socket do mapa a cada seleção de tarefa (ticket + snapshot N+1 repetidos). |
| **B12** | Info | `realtime-mutation-boundary.service.ts:despachar` | Não marca outbox como `published`; a reentrega pelo dispatcher do motor é o que fecha o ciclo. Funciona pela idempotência por eventId, mas após restart da API o dedup em memória se perde e linhas `pending` já entregues in-process podem ser reenviadas ao front como eventos "novos" (mesmo eventId, nova sequence) — o dedup do cliente só cobre a instância atual. |

### Sugestões de correção (para futuras tarefas, fora do escopo desta verificação)

1. **B1/B3/B4**: incluir `managedProjectId` por tarefa no `map_snapshot` (e `counters`), e no front usar
   `payload.managedProjectId ?? previous.projetoId` em `task.created`/`map_snapshot`; alinhar o feed
   para comparar tenant com tenant (ou managed com managed) explicitamente.
2. **B2**: ao receber snapshot/`*_subscribed` com `currentSequence < lastSequence`, **resetar**
   `lastSequence = currentSequence` (servidor reiniciou); escrever `mapLastSequenceRef` a cada evento
   ou removê-lo. Alternativa robusta: epoch/geração do servidor no envelope.
3. **B7**: mover a emissão de `task.deleted` para depois da confirmação do motor (ou emitir
   `task.delete.rejected`/reconciliação quando o motor recusar).
4. **B6**: emitir os eventos de histórico/operações/diagnostics a partir dos fatos já gravados
   (`tarefa_eventos`, `motor_outbox`) ou remover handlers/contrato mortos.
5. **B8**: rotear CRUD/chat pela fronteira com outbox (mesmo padrão A/B).
6. **B11**: remover `selectedId` e callbacks não usados das deps do efeito do mapa.

---

## 13. Fontes consultadas (arquivo : linhas)

- `apps/api/src/modules/realtime/realtime.gateway.ts` (1–209) — handshake, subscribe, canais.
- `apps/api/src/modules/realtime/realtime.service.ts` (1–264) — publicar/replay/fan-out/snapshots.
- `apps/api/src/modules/realtime/realtime.controller.ts`, `realtime-ingress.guard.ts`, `realtime-ticket.controller.ts` — ingresso e ticket.
- `apps/api/src/bootstrap.ts:19` — WsAdapter.
- `apps/api/src/modules/crud/crud.controller.ts:198–245`, `crud.service.ts:681–795,1176,1300,1359` — CRUD genérico.
- `projects/gerenteagentes/api/gerenteagentes.module.ts` (1–54) — wiring poller + provider de snapshot.
- `projects/gerenteagentes/api/realtime-mutation-boundary.service.ts` (1–146) — fronteira API.
- `projects/gerenteagentes/api/task-status-poller.service.ts` (1–232) — fallback 30s.
- `projects/gerenteagentes/api/gerenteagentes.service.ts:1391–1670,2007–2201,2768–2822,3040–3190,3718–3870,5478–5545` — pontos de emissão e snapshot.
- `projects/gerenteagentes/api/operational-feed.ts` (1–184) — snapshot REST do feed.
- `projects/gerenteagentes/motor-v3/src/realtime/RealtimeMutationBoundary.ts` (1–252), `RealtimeOutboxDispatcher.ts` (1–162), `RealtimeMutationPublisher.ts` (1–168).
- `projects/gerenteagentes/motor-v3/src/start.ts:184–216,324,332,589,1801,1925–1955` — wiring/liderança/DELETE.
- `projects/gerenteagentes/motor-v3/src/execution/DevelopmentExecutionRepository.ts:207–217,628–648` — append no tx do claim.
- `projects/gerenteagentes/motor-v3/src/coordinator/MySqlTaskCoordinatorRepository.ts:104–114,700–722` — subtask.created do plano.
- `projects/gerenteagentes/motor-v3/src/status/WorkerActivity.ts:32–43,178–190` — snapshot de atividade.
- `packages/api-client/src/realtime.ts` (1–163) — cliente WS.
- `packages/shared/src/realtime.ts:26–39,180–200,226–256` — contratos zod.
- `projects/gerenteagentes/screens/OperationMapScreen.tsx:297–301,390–461,487–829,1246–1346` — os 3 sockets e handlers.
- `projects/gerenteagentes/screens/operational-feed-adapter.ts` (1–126) — adaptador do feed.
- `apps/web/src/api/client.ts:20–31` — resolveRealtimeUrl.
- `migrations/0085_realtime_event_outbox.sql` — tabela do outbox.
- `docs/CONTRATO-REALTIME-MAPA-AGENTES.md` — contrato de referência (divergências apontadas em B4/B5/B6).
