# PostDeployVerifier — Verificação Semântica Pós-Deploy

**Tarefa:** 971  
**Status:** Implementado  
**Data:** 2026-10-09

## Objetivo

Após cada deploy bem-sucedido, o Monitor verifica semanticamente o batch em produção e cria tarefas de correção se houver incongruência.

**Motivação:** Tarefas 964 e 960 passaram nos gates de teste mas não funcionavam corretamente em produção.

## Arquitetura

### Componentes

1. **PostDeployVerifier** (`src/monitor/PostDeployVerifier.ts`)
   - Consumidor assíncrono acionado por `DEPLOY_BATCH_SUCCEEDED`
   - Idempotente por `batch_id`
   - Nunca bloqueia o pipeline (falha = log + segue)
   - Sessão única do Monitor por lote

2. **PostDeployPromptResolver** (`src/monitor/PostDeployPromptResolver.ts`)
   - Resolve prompt gerenciado `monitor.verificacao_pos_deploy`
   - Contexto: tarefas, subtarefas, commits, test_runs, diagnósticos
   - Auditoria em `prompts_execucoes`

3. **PostDeployVerdictParser** (`src/monitor/PostDeployVerdictParser.ts`)
   - Parse de veredito estruturado: `CONSISTENTE | INCONGRUENTE | INCONCLUSIVO`
   - Findings por tarefa com descrição, evidência e severidade

4. **Primitiva `createTask`** (`src/primitives/db.ts`)
   - Cria tarefa de desenvolvimento pausada
   - External_id canônico
   - Evento `TASK_CREATED` com ator `monitor-pos-deploy`
   - Retomada via `TASK_RESUME_REQUESTED`

### Fluxo

```
DEPLOY_BATCH_SUCCEEDED
  ↓
PostDeployVerifier.handle()
  ↓
[Verifica flag motor.postdeploy_verification.active]
  ↓
[Idempotência: verifica motor_postdeploy_verifications]
  ↓
[Carrega contexto: tarefas, subtarefas, commits, test_runs, diagnósticos]
  ↓
[Resolve prompt monitor.verificacao_pos_deploy]
  ↓
[Executa missão com cadeia MONITOR]
  ↓
[Parse do veredito]
  ↓
[Aplica veredito]
  ├─ CONSISTENTE → registra auditoria
  ├─ INCONCLUSIVO → reagenda 1x, depois notifica humano
  └─ INCONGRUENTE → cria tarefas corretivas (anti-loop: máx 2 por origem)
```

## Persistência

### Tabela `motor_postdeploy_verifications`

```sql
CREATE TABLE motor_postdeploy_verifications (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  batch_id VARCHAR(255) NOT NULL UNIQUE,
  status ENUM('pending', 'running', 'consistent', 'incongruent', 'inconclusive', 'failed'),
  verdict_json LONGTEXT,
  retry_count INT UNSIGNED DEFAULT 0,
  created_at DATETIME,
  updated_at DATETIME
);
```

**Idempotência:** índice único em `batch_id` impede verificações duplicadas.

**`running` (migration 0138):** estado intermediário da claim de RETRY. O primeiro
processamento usa `INSERT IGNORE` (pending). A mensagem `DEPLOY_BATCH_SUCCEEDED`
com `payload.retry:true` usa CAS atômico
`UPDATE ... SET status='running' WHERE batch_id=? AND status='pending' AND retry_count>0`
— duplicatas/concorrência veem `running` e saltam (não há CAS por `updated_at`:
a coluna é DATETIME de resolução de segundo). Ao final, `persistVerification`
escreve o status terminal preservando `retry_count` (INCONCLUSIVO regrava
`pending` com `retry_count+1`, liberando a claim para o próximo retry).

### Retomada level-triggered (regra MEMORY 2026-12-04)

Evento edge-triggered sozinho não garante retomada (o swap blue/green pode
perder a mensagem retry do outbox ou matar a execução no meio — incidente
batch 1929: linha 457 `pending`/`retry_count=1` para sempre). No boot do motor,
após `bootScan()`:

- `bootScan` também reivindica linhas `pending` com `retry_count>0` e
  `running` **órfãs** (`updated_at` vencido além de `timeoutMs` + 5 min) de
  batches `succeeded` dentro da janela de varredura (fonte única,
  default 336h), via claim CAS (órfãs primeiro passam por
  `resetStaleRunningVerification`, CAS `running→pending` vencido).
- `resumePendingRetries` reemite a mensagem retry para as mesmas condições
  (cobre o caso em que a mensagem se perdeu antes do consumo).
- **Órfão de primeira rodada** (`ORPHAN_FIRST_RUN_SQL`, subtarefa 2277): linha
  `pending`/`running` com `retry_count=0` **sem veredito**, `updated_at`
  vencido e sem lease viva — reemitida com `orphan_resume:true`; o consumidor
  tenta o resgate do veredito pela sessão persistida antes de re-dirigir
  execução.
- **Promoção manual** (`MANUAL_PROMOTION_SQL`, subtarefa 4
  cadastro-banco-projeto-canonical-1): linha `pending` com **veredito antigo
  preservado** e `retry_count=0` — a forma natural de promover uma verificação
  terminalizada de volta a `pending` (ex.: 552/494/488/485, 2026-12-22) não
  casava com nenhum predicate anterior (clássico exige `retry_count>0`;
  órfão exige `verdict_json IS NULL`). Mesmas três camadas conservadoras do
  órfão: forma exclusiva (`verdict_json IS NOT NULL AND retry_count=0` — o
  fluxo INCONCLUSIVO regrava `pending` sempre com `retry_count+1`),
  `updated_at` vencido além de `staleRunningMinutes` (a coluna tem
  `ON UPDATE CURRENT_TIMESTAMP`, então a própria promoção reinicia o relógio e
  a linha ganha chance primeiro pelo caminho normal de mensagem) e lease viva
  em `motor_active_executions` bloqueando o scan. A reemissão **não** liga
  `orphan_resume` (o pedido do operador é verificação nova; o veredito velho é
  substituído pelo novo no persist final). Idempotência: execução só ocorre
  via claim CAS `pending→running` — redelivery da DLQ não duplica.
- **TaskId das varreduras (fim do loop da DLQ):** `bootScan`/`resumePendingRetries`
  publicam com `task_id` = tarefa primária do lote (subquery canônica
  `COALESCE(NULLIF(t.external_id,''), t.id)` via `deploy_requests`), fallback
  `batchId` — nunca vazio. Mensagem com `taskId` vazio era rejeitada pelo
  `QueueConsumer` como `invalid-message` **antes** do handler, alimentando o
  loop publicar→DLQ→re-enfileirar→arquivar (digital: `motor_dlq_archive` com
  `deadLetterReason: 'invalid-message'`). O `DlqReconciler` (família
  `postdeploy`) complementa: ao re-enfileirar mensagem recuperável com
  `taskId` vazio, **repara** o campo com o `batchId` do payload.
- **Anti-histórico:** tudo estritamente restrito à janela de varredura — fonte
  única `resolvePostDeployScanWindowHours()` (env
  `MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS`, default **336h / 14 dias**; subtarefa 1
  da tarefa posdeploy-resgate-sem-janela-48h, 30/12/2026: a literal de 48h
  deixava zumbis 'Em execução' como os vids 703/621/610/590 fora dela para
  sempre). Linhas antigas além da janela permanecem intocadas (limpeza é tarefa
  separada, fora do escopo).
- Execução viva (`running` com `updated_at` novo) nunca é tocada.

### Adjudicação por sonda antes de nova sessão (subtarefa 2 — posdeploy-resgate-sem-janela-48h, 30/12/2026)

Ordem do Alexandre: "deploy não pode interromper nada — o motor deveria voltar e
puxar a sessão correta". Nas varreduras (`bootScan`/`resumePendingRetries`),
linha `running` com claim morto passa por `adjudicateZombieClaimByProbe` ANTES de
qualquer re-pendência/claim/exaustão — a sonda canônica compartilhada
(`postDeploySessionProbe`, mesma instância de guard/sweeper/yield) sobre
`COALESCE(monitor_session_key, session_key_expected)`:

- **`alive`** → HOLD com histerese: CAS `running→pending` da pausa
  (`rependRunningToPendingForYield`, sem consumir `retry_count`, veredito
  intocado) + reemissão com timestamp futuro + auditoria
  `postdeploy_resume_hold_active_run`. **Nenhuma segunda sessão é aberta**; a
  retomada pós-pausa reata via adoção existente (`postdeploy_lease_adopted_live_session`)
  ou re-brief na mesma sessão. CAS perdedora ⇒ outra instância resolveu ⇒ desiste.
- **`done`** → veredito sobrevivente coletado pelo resgate canônico
  (`rescueVerdictFromProbe` → `rescueOrphanVerdict`, sem missão nova).
- **`dead`** → fluxo canônico (cremação/`resetStaleRunningVerification` +
  `promotePendingToRunning` da urgente 1413 — CAS não duplicada); na exaustão
  (`retry_count >= maxRetries`) a linha terminaliza HONESTA como `stale` mesmo
  com heartbeat dentro do prazo (zumbis 621/610/590: congelado há dias, sonda é
  evidência mais forte que relógio) — `markStaleTerminal(batchId,
  requireHeartbeatStale=false)` exige `status='running'` E lease não-viva, nunca
  deixando a linha `running` sem dono. A evidência da sonda acompanha o
  `motor_operation_log` (`via: probe_dead:session_http_404`) e o evento
  `postdeploy_running_stale_terminal` (`probeStatus`/`probeReason`).
- **`unknown`** → no-op conservador (sem evidência não se crema nem se
  zumbifica); janelas/leases históricas decidem.

No-op sem `rescueConsoleApi`, sem key, ou com dono vivo (lease vigente — gerida
pelo sweep de dono morto, migration 0145). Falha da sonda nunca derruba a
varredura (fallback explícito ao fluxo histórico). Cobertura:
`test/postdeploy-verifier-resgate-sonda-mysql.test.ts` (T1–T4, MySQL real).

### Caminho manual para linhas fora da janela de varredura

Os predicates operam apenas sobre batches `succeeded` concluídos dentro da
janela configurável (regra `db.finished_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)`
com `?` = `MOTOR_POSTDEPLOY_SCAN_WINDOW_HOURS`, default 336). Para
reverificar um lote mais antigo (ex.: 485/488/494 da investigação de
2026-12-22, batches de 15-16/12), o caminho é a **re-injeção via outbox** — o
`QueueConsumer` não consulta a janela:

```sql
-- 1) promover a linha (mantém verdict_json como evidência)
UPDATE motor_postdeploy_verifications
   SET status = 'pending', retry_count = 0
 WHERE batch_id = '<batchId>';
-- 2) publicar a mensagem retry no outbox (consumidor não consulta a janela)
INSERT INTO motor_outbox
  (message_id, type, destination_queue, task_id, execution_id,
   payload_json, timestamp, correlation_id, status, attempt)
VALUES
  (CONCAT('manual-reval-<batchId>-', UNIX_TIMESTAMP()), 'DEPLOY_BATCH_SUCCEEDED',
   'motor.postdeploy', '<task_external_id>',
   CONCAT('manual-reval-<batchId>-', UNIX_TIMESTAMP()),
   JSON_OBJECT('batchId', '<batchId>', 'retry', true),
   UTC_TIMESTAMP(), CONCAT('manual-reval-<batchId>-', UNIX_TIMESTAMP()), 'pending', 0);
```

`task_id` deve ser não-vazio (a tarefa primária do lote; em último caso o
próprio `batchId`) — ver `insertOutboxMessage`/`QueueMessage` no código. A
execução em si é a mesma do fluxo normal: claim CAS, veredito novo substitui o
antigo em `persistVerification`.

### Flag `motor.postdeploy_verification.active`

- **Default:** `true`
- **Independente** de `motor.monitor.active`
- **Seed:** migration `0081_postdeploy_verifications.sql`

## Contrato do Prompt

### Marcadores

- `**BATCHID**`: ID do batch
- `**TAREFAS**`: lista de tarefas com título, descrição, critérios, subtarefas
- `**COMMITS**`: commits do batch com diffstat
- `**TESTRUNS**`: test_runs do batch
- `**DIAGNOSTICOS**`: duração do deploy, erros registrados

### Veredito

```
VEREDITO: CONSISTENTE | INCONGRUENTE | INCONCLUSIVO

## Findings

### Tarefa: <task_id>
- Descrição: <o que está errado>
- Evidência: <sondagem empírica, logs, endpoints>
- Severidade: high | medium | low
```

**Tolerâncias do parser** (`motor-v3/src/monitor/PostDeployVerdictParser.ts`,
hardening 2026-12-17 após o veredito real da sessão c85689f7 / tarefa 1315):

- Rótulos de campo aceitos **planos ou em negrito**: `- Descrição:`,
  `- **Descrição:**` e `- **Descrição**:` (idem `Evidência`/`Severidade`).
  Negrito inline dentro dos valores não é alterado.
- O cabeçalho `### Tarefa:` pode carregar sufixo explicativo entre
  parênteses (ex.: `### Tarefa: task-p18-1315 (subtarefa 2260 — ...)`):
  o parser extrai apenas o token `task-…` do início da linha, para que o
  casamento `tasks.find(t => t.task_id === finding.taskId)` funcione.
- `Evidência` pode ser multilinha (lista numerada); termina no próximo
  campo `- …` ou no fim da seção.
- Cercas de código envolvendo a resposta, `VEREDITO` rasgado por newline
  (`healSplitContractKeywords`) e texto extra antes/depois continuam
  tolerados como antes.

> O briefing da missão do monitor (`migrations/0083`/`0137`) ensina o
> formato plano; qualquer dessas variações também é aceito na leitura.

## Anti-Loop

**Regra:** máximo de 2 correções por tarefa-origem.

**Implementação:**
```sql
SELECT COUNT(*) FROM tarefas
WHERE descricao LIKE '%Tarefa origem: <task_id>%'
  AND tipo = 'desenvolvimento'
```

**3ª incongruência:** notifica humano com histórico, não cria tarefa.

## Auditoria

### Eventos registrados

- `postdeploy_verification_finished`: execução do Monitor concluída
- `postdeploy_consistente`: batch consistente
- `postdeploy_inconclusivo_rescheduled`: reagendamento (INCONCLUSIVO)
- `postdeploy_inconclusivo_notified`: humano notificado após retries
- `postdeploy_correction_task_created`: tarefa corretiva criada
- `postdeploy_anti_loop_triggered`: limite de correções atingido
- `postdeploy_verification_failed`: falha do verificador
- `postdeploy_running_stale_rescued` / `postdeploy_running_stale_terminal`: resgate/terminalização honesta de zumbi (com `probeStatus`/`probeReason` quando provada pela sonda — subtarefa 2)
- `postdeploy_resume_hold_active_run`: sessão original viva detectada na varredura → hold com histerese, nenhuma segunda sessão criada (subtarefa 2)

### Operation Log

- `received`: verificação iniciada
- `decision` / `skipped`: flag off, já verificado, in-flight
- `completed`: verificação concluída
- `failed`: falha do verificador

## Configuração

### Variáveis de ambiente

- `MOTOR_POSTDEPLOY_TIMEOUT_MS`: timeout da sessão do Monitor (default: 900000 = 15 min)
- `MOTOR_POSTDEPLOY_MAX_RETRIES`: retries para INCONCLUSIVO (default: 1).
  **Decisão documentada (subtarefa 2184):** o default 1 é MANTIDO — o que
  deixava o retry teórico era o caminho de retomada quebrado (claim de retry
  inexistente + mensagem perdida no swap), não a contagem. Com o rebrief da
  subtarefa 2 (última resposta preservada) um erro de formato não esgota a
  verificação porque o veredito parseável é registrado com aviso de protocolo
  (`postdeploy_verdict_without_done_marker`) em vez de virar INCONCLUSIVO.
  Aumentar retries às cegas só repetiria custo de missão sem atacar a causa.
- `MOTOR_POSTDEPLOY_MAX_CORRECTIONS`: máx correções por tarefa (default: 2)
- `MOTOR_POSTDEPLOY_MAX_CONCURRENT` (subtarefa 3 — decisão do Alexandre
  2026-12-15): limite PRÓPRIO da lane de auditoria pós-deploy — quantas
  auditorias read-only rodam em paralelo (default: 1). NUNCA compartilha a
  cota do pipeline (`motor_provider_limits`): a auditoria não consulta nem
  consome limites de provider e não conta em `monitor_count`/`limite_execucao_total`
  (saiu de `ProviderCapacity.providerCapacityDecision`). Lane cheia → a
  mensagem não é reivindicada e é reemitida para `motor.postdeploy` com
  timestamp futuro (o outbox publica quando `timestamp <= NOW()`); na corrida
  (claim já feito e lane cheia no registro) o claim pendente é desfeito
  atomicamente — nenhum pending permanente (bootScan cobre o crash).
- `MOTOR_POSTDEPLOY_LANE_RETRY_DELAY_MS` (subtarefa 3): delay da reemissão
  adiada quando a lane está cheia (default: 30000 = 30s). O evento
  `postdeploy_lane_full` é registrado no sink de eventos da tarefa.
- `MOTOR_POSTDEPLOY_HEARTBEAT_STALE_SECONDS` (subtarefa 3 —
  posdeploy-lane-full-backoff-1): prazo, em segundos, além do qual uma
  verificação `motor_postdeploy_verifications` em `running` com heartbeat
  vencido é tratada como ÓRFÃ (classe 567). Default documentado: 2 ×
  `MOTOR_POSTDEPLOY_TIMEOUT_MS` (900s → 1800s), piso 60s; valor ausente ou
  inválido usa o default (retrocompatível). O frescor é gravado na coluna
  `heartbeat_at` (migration 0143 — era numerada 0142 na branch da tarefa; renumerada no merge porque a base já tinha outra 0142) no claim e na criação da sessão de monitor,
  e renovado durante a execução apenas enquanto a lease da execução está dentro
  do orçamento legítimo. Consequências do vencimento (todas CAS, nunca claim
  manual): a `postDeployLaneHasCapacity()` deixa de contar a lease-zumbi como
  ocupação; `bootScan`/`resumePendingRetries` re-pendenciam a linha, purgam as
  leases órfãs do batch e reemitem retry via outbox (caminho do INCONCLUSIVO)
  com transição registrada uma única vez no `motor_operation_log`
  (`postdeploy_running_stale_rescued`); com retries esgotados a linha vira
  terminal `stale` com alerta nomeado `postdeploy_verification_stale`.

### Desativar verificação

```sql
UPDATE motor_configuracoes
SET valor = 'false'
WHERE chave = 'motor.postdeploy_verification.active';
```

## Testes

Cobertura completa em `test/postdeploy-verifier.test.ts` e `test/postdeploy-verdict-parser.test.ts`:

- Disparo único e idempotência
- CONSISTENTE: apenas registra
- INCONGRUENTE: cria tarefa + notifica
- Anti-loop: máx 2 correções por origem
- INCONCLUSIVO: reagenda 1x, depois notifica
- Flag false: desliga sem efeitos
- Falha não bloqueante: pipeline segue

## Restrições

- **Somente leitura:** verificador não altera dados em produção
- **Não bloqueia pipeline:** falha do verificador = log + segue
- **Não altera fluxo de swap:** deploy continua igual
- **Sem compose/credenciais:** não toca em infraestrutura

## Migrations

1. `0081_postdeploy_verifications.sql`: tabela + flag
2. `0082_postdeploy_verification_prompt.sql`: prompt gerenciado

## Referências

- Tarefa 971 (Motor)
- Tarefas 964 e 960 (motivação: passaram nos gates mas não funcionavam)
- `docs/MONITOR-RESOLVEDOR-DE-BLOQUEIOS.md` (padrão do MonitorResolutionConsumer)
- `docs/MONITOR-REGISTRO-SOLUCOES.md` (catálogo de erros→soluções do Monitor — task-p2-1180; rotas de leitura e telas associadas)
- `docs/DEPLOY-AGRUPADO-MOTOR-OCIOSO.md` (fluxo de deploy)
