# Verificações Pós-Deploy — UI/API (tela-verificacoes-posdeploy-20261215)

Contrato dos endpoints das verificações pós-deploy do Monitor
(`motor_postdeploy_verifications`, migrations 0082 + 0138 do motor-v3) para a
tela "Verificações pós-deploy" do app do Motor. Subtarefa 2198 (backend);
a tela (frontend) é responsabilidade de outra subtarefa da mesma task.
Refazer humano: tarefa refazer-verificacao-posdeploy-1, subtarefa 2383.
Ampliação do refazer para `'inconclusive'`: task-p2-1362 (decisão 11).

**GETs somente leitura; POST mutável.** As duas rotas GET são SELECT puro;
nenhum segredo é exposto (além das colunas de auditoria das tabelas
`motor_postdeploy_verifications`, `deploy_batches`, `deploy_requests` e
`tarefas`). A única rota que escreve é o POST `.../:id/refazer`
(transição failed/inconclusive→pending + outbox + operation log na MESMA
transação),
restrita a **admin/gerente** — operador permanece somente-leitura nas três
rotas. Autenticação: guards JWT/ProjectScope/Roles já aplicados pelo
`@Controller('gerenteagentes')`; `@Roles('admin', 'gerente', 'operador')` nos
GETs e `@Roles('admin', 'gerente')` no POST.

## Decisões registradas

1. **Namespace `motor-v3/` (não `motor/`).** A descrição da tarefa citava
   "rota sob `/api/gerenteagentes/motor/...`", mas a convenção real do app é
   `motor-v3/` (rotas irmãs `motor-v3/solucoes`, `motor-v3/tabelas`). Seguiu-se
   a convenção vigente para não fragmentar o namespace.
2. **ENUM real do status inclui `incongruent`.** A descrição da tarefa listou
   pending/running/consistent/inconclusive/failed e omitiu `incongruent`. O
   ENUM da tabela (0082 + 0138) é
   `('pending', 'running', 'consistent', 'incongruent', 'inconclusive', 'failed')`
   e o `mapStatus` do PostDeployVerifier grava INCONGRUENTE→`incongruent`. O
   filtro valida contra o ENUM da tabela, então `incongruent` é aceito; valor
   fora do enum → 400.
3. **`verdict_json` fora da listagem.** LONGTEXT pesado; a listagem traz apenas
   colunas leves + auditoria do lote. O badge de parseabilidade (`parseable`)
   vive no detalhe.
4. **`healedNote` é passthrough, nunca fabricado.** O campo não existe no
   `PostDeployVerdict` atual (defesa `contractTextHeal` em `a07690fa` age no
   parser, não no JSON persistido). O detalhe expõe o objeto COMPLETO como
   persistido; se um futuro gravador incluir `healedNote` no JSON, ele aparece
   automaticamente. A rota nunca inventa o campo.
5. **`consoleSession` e `mission` são best-effort e hoje retornam `null`.**
   - A referência à sessão do Console não é persistida: `motor_agent_sessions`
     é keyed por subtarefa e a `sessionKey` do monitor
     (`analysis-monitor-<model>-<taskId>-b<executionId>`) contém timestamp não
     gravado em dado persistido. Alterar o Verifier para gravá-la está FORA do
     escopo desta subtarefa.
   - Missão: exposta apenas se derivável de dado persistido; hoje não há
     campo de missão no `verdict_json` → `null`. Sem schema novo.
   - Passthrough: se o `verdict_json` um dia carregar `consoleSession`/
     `mission` (string), o detalhe os expõe automaticamente.
6. **Tolerância sem 500.** `verdict_json` inválido (JSON malformado ou
   não-objeto) → `verdict: null` + `verdictParseError: true`. Shape de
   verificação manual (`{status:'MANUAL', manualVerificationRequired:true}`,
   PostDeployVerifier linha ~341) → exposto como persistido com `manual: true`,
   sem raw/parseable fabricados.
7. **Refazer humano restrito a admin/gerente (decisão registrada, subtarefa 2383).**
   O botão "refazer" da tela chama o POST mutável; por ser escrita em dado
   operacional do monitor, os critérios da tarefa sugeriram como default que
   operador NÃO possa — decisão adotada: `@Roles('admin', 'gerente')`. Os GETs
   continuam aceitando operador.
8. **Retomada level-triggered sem espera longa para a linha re-pendurada.**
   A linha produzida pelo refazer (`pending`, retry_count preservado,
   updated_at NOVO) não casaria com os predicates clássicos de retomada até a
   janela stale (~20min). Foi acrescentado o predicate `HUMAN_REDO_SQL` ao
   `resumePendingRetries` do PostDeployVerifier: casa quando existe no outbox
   (janela 48h) uma linha DEPLOY_BATCH_SUCCEEDED cujo execution_id começa com
   o marcador determinístico gravado pelo endpoint (`postdeploy-refazer-<batchId>-`).
   Sem lease viva e com claim CAS pending→running do consumidor, a retomada é
   imediata e idempotente.
9. **Regressão do incidente 2026-12-15 (casos 431/443/454).** O bug do
   `join("\n")` do Console rasgava a palavra `VEREDITO` por fragmentos de
   streaming, produzindo `INCONCLUSIVO` falso + `parseable: false` no JSON
   persistido. As rotas expõem o `raw` INTEGRAL (quebras preservadas) para a UI
   mostrar o badge "não parseável" — sem reconstruir nem truncar. Coberto por
   teste de regressão no spec do service.
10. **Refazer manual NÃO depende da janela de 48h do scan (decisão registrada,
   subtarefa 2385 — validação ponta-a-ponta).** A varredura periódica do
   PostDeployVerifier só alcança `deploy_batches` `succeeded` concluídos nas
   últimas 48h; o endpoint `POST .../:id/refazer` **não consulta**
   `deploy_batches.finished_at` — ele opera sobre a linha de verificação
   (`motor_postdeploy_verifications.id`) e publica a mensagem de retry
   diretamente no outbox com `timestamp NOW()`. Consequência: um lote mais
   velho que 48h pode ser refeito pelo botão; a mensagem nasce fresca e o
   predicate `HUMAN_REDO_SQL` (cuja janela de 48h se aplica à LINHA DO OUTBOX
   criada pelo clique, não ao batch) casa no mesmo tick como rede de segurança
   se o processo morrer antes da entrega. Não há, portanto, estado "refazer
   indisponível por idade do lote".
11. **Refazer também no inconclusivo (decisão registrada, task-p2-1362).** O
   botão "refazer" e o endpoint passaram a aceitar `status IN ('failed',
   'inconclusive')`. Justificativa: veredito `inconclusive` é por definição
   não-terminativo (sessão morta/timeout/orçamento — classe c6e66bd7), enquanto
   `consistent`/`incongruent` são conclusões reais que não devem ser descartadas
   por um clique. `retry_count` e `verdict_json` continuam preservados (mesma
   semântica do failed); o predicate `HUMAN_REDO_SQL` e o claim CAS não
   dependem do status anterior, então nenhuma mudança no motor foi necessária.
12. **`tarefasCorretivas` no detalhe — associação por external_id canônico
    (decisão registrada, task informacao-tarefa-verificacao-posdeploy).** O
    GET `.../:id` passou a expor o campo ADITIVO `tarefasCorretivas`
    (`Array<{id, external_id, titulo}>`) com as tarefas corretivas que o
    monitor criou para o lote da verificação. A associação usa exclusivamente
    dado persistido em `tarefas.external_id`: a corretiva nasce com o id de
    `buildCorrectionExternalId` (`postdeploy-{hash8(batch_id)}-{taskId}-{sev}-{ms}`;
    hash8 = sha256 hex do batch_id nos 8 primeiros chars), e o service casa por
    prefixo `LIKE 'postdeploy-<hash8>-%'` restrito ao lote — tarefas de outros
    batches têm hash8 diferente e nunca vazam. NÃO se depende de
    tarefa_eventos/motor_operation_log: os eventos
    `'postdeploy_correction_task_created'` são gravados via safeRecord com chave
    `batch:<batchId>` e o TaskEventRecorder resolve a linha de `tarefas` com um
    INSERT...SELECT que grava 0 linhas sem correspondência — o external_id é a
    única fonte confiável hoje. Verificações consistentes/inconclusivas/históricas
    recebem `[]`; nenhuma migration nem alteração no PostDeployVerifier.

## Endpoints

Base: `/api/gerenteagentes`. Autenticação JWT + escopo de projeto + roles.

### GET `/api/gerenteagentes/motor-v3/verificacoes-pos-deploy`

Listagem paginada. Query params (string vazia → ausente):

| Param | Tipo | Descrição |
|---|---|---|
| `status` | enum | `pending` \| `running` \| `consistent` \| `incongruent` \| `inconclusive` \| `failed`. Fora do enum → 400. |
| `tarefa` | string | id numérico OU `external_id` da tarefa (casa via `EXISTS` sobre `deploy_requests`/`tarefas` do lote). |
| `de` | `YYYY-MM-DD` | início da janela sobre `pv.created_at` (`00:00:00`). |
| `ate` | `YYYY-MM-DD` | fim da janela sobre `pv.created_at` (`23:59:59`). `de > ate` → 400. |
| `page` | int ≥ 1 | default 1. |
| `pageSize` | int | clamp 1..100, default 20. |

Ordenação: `pv.created_at DESC, pv.id DESC`. Retorno `{items, total, page, pageSize}`.
Cada item: colunas leves + auditoria do lote (`batch_status`, `batch_started_at`,
`batch_finished_at`, `base_branch`, `expected_commit`) + `tarefas` (array
agregado por query complementar `batch_id IN (...)` — não multiplica linhas).

```json
{
  "items": [
    {
      "id": 431,
      "batch_id": "batch-20261215-a",
      "status": "consistent",
      "retry_count": 0,
      "created_at": "2026-12-15T12:00:00Z",
      "updated_at": "2026-12-15T12:05:00Z",
      "batch_status": "succeeded",
      "batch_started_at": "2026-12-15T11:55:00Z",
      "batch_finished_at": "2026-12-15T11:58:00Z",
      "base_branch": "base-desenvolvimento",
      "expected_commit": "eccf28c8",
      "tarefas": [
        { "id": 1290, "external_id": "task-p2-1290", "titulo": "Cockpit HTML Mapa de Agentes 2" }
      ]
    }
  ],
  "total": 7,
  "page": 1,
  "pageSize": 20
}
```

### GET `/api/gerenteagentes/motor-v3/verificacoes-pos-deploy/:id`

Detalhe com `verdict_json` COMPLETO + auditoria. `id` inteiro > 0 (senão 400);
ausente → 404.

```json
{
  "id": 443,
  "batch_id": "batch-20261215-a",
  "status": "inconclusive",
  "retry_count": 1,
  "created_at": "2026-12-15T12:00:00Z",
  "updated_at": "2026-12-15T12:20:00Z",
  "batch_status": "succeeded",
  "batch_started_at": "2026-12-15T11:55:00Z",
  "batch_finished_at": "2026-12-15T11:58:00Z",
  "base_branch": "base-desenvolvimento",
  "expected_commit": "eccf28c8",
  "verdict": {
    "status": "INCONCLUSIVO",
    "findings": [],
    "raw": "O deploy foi concluído com sucesso.\nVER\nEDITO: CONSISTENTE\nNenhuma incongruência encontrada.",
    "parseable": false
  },
  "verdictParseError": false,
  "manual": false,
  "tarefas": [
    { "id": 1290, "external_id": "task-p2-1290", "titulo": "Cockpit HTML Mapa de Agentes 2" }
  ],
  "tarefasCorretivas": [],
  "consoleSession": null,
  "mission": null
}
```

Notas do payload:

- `verdict` é o objeto JSON **como persistido** (raw com quebras preservadas,
  `parseable`, `status`, `findings`; `healedNote` somente se existir).
- `verdictParseError: true` ⇒ o JSON armazenado é inválido (`verdict: null`);
  a rota não cai em 500.
- `manual: true` ⇒ shape de verificação manual (`status: 'MANUAL'`), sem
  raw/parseable.
- `consoleSession`/`mission`: best-effort, `null` enquanto não persistidos
  (ver decisões 4–6).
- `tarefasCorretivas`: tarefas corretivas criadas pelo monitor para o lote —
  campo ADITIVO sempre presente (`[]` quando não houver; ver decisão 12).
  Shape por item: `{ id, external_id, titulo }`, ordenado por
  `created_at DESC, id DESC`. Exemplo com uma corretiva:

```json
{
  "tarefasCorretivas": [
    {
      "id": 1301,
      "external_id": "postdeploy-a1b2c3d4-1290-high-1765637039001",
      "titulo": "Correção pós-deploy: bundle antigo no ar"
    }
  ]
}
```

### POST `/api/gerenteagentes/motor-v3/verificacoes-pos-deploy/:id/refazer`

Única rota MUTÁVEL das verificações pós-deploy — botão "refazer" da tela nas
linhas com status `'failed'` OU `'inconclusive'` (task-p2-1362). Roles:
**admin/gerente** (operador → negado;
decisão registrada na decisão 7). Respostas:

| Situação | HTTP |
|---|---|
| Sucesso (linha estava `failed` ou `inconclusive`) | 201 |
| Id não existe | 404 |
| Status nem `failed` nem `inconclusive` (nenhum write acontece) | 409 |
| `id` não inteiro > 0 | 400 |

Na MESMA transação da requisição:

1. Tranca a linha (`SELECT ... FOR UPDATE`) e valida o estado; clique duplo
   concorrente se serializa no lock (o segundo recebe 409);
2. Transiciona `failed`/`inconclusive`→`pending` preservando `retry_count` e `verdict_json`
   (histórico de retries é trilha de auditoria — zerar enganaria o gate de
   exaustão); nenhuma migration nova, nenhum ENUM tocado;
3. Publica mensagem canônica de retry no outbox COM destino explícito na fila
   dedicada `motor.postdeploy`: tipo `DEPLOY_BATCH_SUCCEEDED`, payload
   `{batchId, retry:true}`, taskId nunca vazio (tarefa primária do lote via
   mesmo padrão do SCAN_TASK_ID_SUBSQL; fallback batchId), execution_id
   determinístico bounded ≤200 bytes com marcador prefixal
   `postdeploy-refazer-<batchId>-<retryCount>`;
4. Registra a ação humana em `motor_operation_log` (phase `'action'`,
   reason_code `'postdeploy_manual_refazer'`, ator + evidência da transição).

Retorno 201:

```json
{
  "id": 457,
  "batch_id": "batch-20261215-a",
  "status": "pending",
  "retry_count": 1,
  "mensagem": {
    "messageId": "...uuid...",
    "executionId": "postdeploy-refazer-batch-20261215-a-1",
    "fila": "motor.postdeploy",
    "taskId": "task-p2-1349"
  },
  "refeita_em": "2026-12-25T18:40:00Z"
}
```

Execução e retomada: o consumidor do pós-deploy claima via CAS pending→running
(`claimRetryVerification`) — duplicatas de fila não duplicam execução; se o
processo morrer após o enfileiramento, `resumePendingRetries` re-dirige a linha
em ≤ `MOTOR_POSTDEPLOY_RESUME_INTERVAL_MS` pelo predicate `HUMAN_REDO_SQL`
decisão 8, sem intervenção manual.

## Semântica de `status` na PRIMEIRA execução (task-p2-1385, subtarefa 1)

**`running` = sessão do monitor iniciada — inclusive na 1ª rodada.**

Antes: `claimVerification()` fazia `INSERT IGNORE` com `status='pending'` e a
primeira execução NUNCA promovia a linha — só `claimRetryVerification()`
(caminho de retry) fazia o CAS `pending→running`. Resultado visível: a tela
mostrava o chip **Pendente** com a sessão do monitor viva; e, como
`touchVerificationHeartbeat()` e `recordPostDeployIntent()` exigem
`status='running'`, o heartbeat (30s) e a intenção de claim
(`claim_execution_id` / `session_key_expected` /
`intent_lease_expires_at`, migrations 0142/0143) nunca eram gravados na 1ª
rodada.

Agora `PostDeployVerifier` tem um método privado **`promotePendingToRunning(
batchId, executionId)`** com o MESMO UPDATE CAS
(`SET status='running', heartbeat_at=NOW(), updated_at=NOW()` + colunas de
intenção, `WHERE batch_id=? AND status='pending'`), chamado por:

- `handle()` — logo após `claimVerification()` retornar true (1ª rodada) e
  **antes** de `logOperation`/`runVerification`; CAS sem linha (affectedRows=0)
  ⇒ duplicata → skip `'postdeploy_already_claimed'` (caminho existente);
- `claimRetryVerification()` — delega ao método (sem SQL duplicado).

Consequências (todas cobertas pelos testes):

- a linha fica `running` **no momento em que a execução do monitor começa**,
  antes de qualquer veredito (chip "Em andamento" imediato na tela);
- `touchVerificationHeartbeat` (renovação a cada 30s enquanto a lease está no
  orçamento) e `recordPostDeployIntent` passam a casar na 1ª execução;
- **`undoPendingClaim(batchId, executionId)`** — o undo das corridas de lane
  (re-checagem em `handle()` e recusa do `registerMonitorExecution` em
  `runVerification`) apaga `status='pending'` **OU**
  (`status='running' AND claim_execution_id = <executionId desta execução>`);
  **nunca** apaga linha de outra execução;
- `ORPHAN_FIRST_RUN_SQL` (`status IN ('pending','running') AND retry_count=0`),
  `resetStaleRunningVerification`, `STALE_RUNNING_HEARTBEAT_SQL`, `bootScan`,
  `resumePendingRetries` e `rescueOrphanVerdict` continuam cobrindo a 1ª
  rodada — `rescueOrphanVerdict` (exige `running`) passa a casar já na
  primeira execução (comportamento desejado).

Teste de regressão dedicado:
`projects/gerenteagentes/motor-v3/test/postdeploy-first-run-running-mysql.test.ts`
(MySQL real, scratch) — (a) 1ª rodada deixa a linha `running` antes do
veredito com heartbeat/`claim_execution_id`; (b) duplicata não re-executa;
(c) undo apaga só a linha da própria execução; (d) heartbeat renovado +
intenção gravada; (e) `ORPHAN_FIRST_RUN_SQL` cobre a 1ª rodada.

## Arquivos

- `projects/gerenteagentes/api/gerenteagentes.service.ts` —
  `listarVerificacoesPosDeploy`, `detalharVerificacaoPosDeploy` (+ helpers
  `montarCondicoesVerificacoes`, `tarefasPorBatchIds`, `ehVerificacaoManual` e
  constantes de coluna/enum).
- `projects/gerenteagentes/api/gerenteagentes.controller.ts` — rotas
  `motor-v3/verificacoes-pos-deploy` e `motor-v3/verificacoes-pos-deploy/:id`.
- `projects/gerenteagentes/motor-v3/src/monitor/PostDeployVerifier.ts` —
  predicate `HUMAN_REDO_SQL` + inclusão nos dois WHEREs do
  `resumePendingRetries` (subtarefa 2383); `promotePendingToRunning` +
  promoção na 1ª rodada em `handle()` + `undoPendingClaim` com escopo de
  execução (task-p2-1385, subtarefa 1).
- `projects/gerenteagentes/motor-v3/test/postdeploy-first-run-running-mysql.test.ts`
  — regressão da semântica `running` na 1ª rodada (task-p2-1385, subtarefa 1).
- `projects/gerenteagentes/motor-v3/test/postdeploy-human-redo-refazer-mysql.test.ts`

## Validação ponta-a-ponta (subtarefa 2385, 2026-12-25)

Fluxo completo demonstrado contra MySQL real (scratch) e specs:

1. `failed`/`inconclusive` na tela → botão "refazer" visível em linha `failed`
   OU `inconclusive` (task-p2-1362) e POST
   na rota (`screens/__tests__/VerificacoesPosDeployScreen.test.tsx`, 21/21);
2. endpoint → transação `failed/inconclusive→pending` + INSERT no outbox
   (`destination_queue='motor.postdeploy'`, `timestamp NOW()`) + registro em
   `motor_operation_log` (phase `'action'`, reason_code
   `'postdeploy_manual_refazer'`, ator + evidência; 409/404 não escrevem) —
   specs do service/controller (33/33);
3. fila → consumidor: claim CAS `pending→running` (`claimRetryVerification`),
   duplicata de mensagem não duplica execução, nova verificação persiste veredito
   (`postdeploy-human-redo-refazer-mysql.test.ts` itens a–e, MySQL real);
4. retomada: `resumePendingRetries` via `HUMAN_REDO_SQL` no mesmo tick, sem
   janela stale e sem depender da idade do batch (decisão 10); lease viva
   protege execução em curso.

Gate da entrega no worktree 2385/a1: api `__tests__` verificação 33/33, tela
21/21, motor-v3 `postdeploy-*` completo 31 arquivos/239 casos ✓ (inclui as
suítes `-mysql`), `tsc --noEmit` limpo em motor-v3 e database; erros residuais
em `projects/gerenteagentes`/`apps/api` são pré-existentes em specs não
relacionadas (chat-outbox, realtime-mutation-boundary, aprovacao).
  — regressão com MySQL real: claim CAS/duplicatas, retomada imediata da linha
  do refazer, forma veredito NULL, controle negativo e proteção de lease viva.
- `projects/gerenteagentes/api/__tests__/gerenteagentes.service.verificacoes-pos-deploy.spec.ts`
- `projects/gerenteagentes/api/__tests__/gerenteagentes.controller.verificacoes-pos-deploy.spec.ts`

**Fora do escopo (não alterado):** `PostDeployVerdictParser.ts`,
`contractTextHeal.ts`, `HumanNotifier`, migrations e config do OpenClaw.
