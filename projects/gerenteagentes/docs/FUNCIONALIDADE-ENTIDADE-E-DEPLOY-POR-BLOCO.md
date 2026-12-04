# Funcionalidade — entidade, branch por funcionalidade e deploy por bloco

> Status: **MÉTODO ATIVO — GF1–GF13 + GF17 implementadas** (conjunto mínimo do piloto [M] completo + falha definitiva do deploy do bloco §8.2 + catálogo de eventos/reações §8.3 — inerte por default, flags desligadas — + ambiente de testes por funcionalidade §7; GF14–GF16 pendentes — ver §8/§9)
> Origem: ideia do Alexandre (conversa anterior + retomada em 01/12): entidade
> `funcionalidade`, tarefas criadas dentro dela, branch única por funcionalidade,
> flag `deploy_autorizado`, e no futuro ambiente de testes por funcionalidade.
> v2 (01/12): decisões D10–D12 abaixo; resync temporal substituído por varredura
> disparada por deploy (sugestão do Alexandre).
> Atualização (02/12, task-p2-1164): **GF5 implementada** — ver status por etapa no §9.
> Atualização (02/12, task-p2-1165): **GF6 implementada** — tarefa vinculada passa a herdar criação/sync da linhagem de `feat/<slug>`; ver §3 e status no §9.
> Atualização (02/12, task-p2-1162): **GF3 implementada** — tela documentada em `UI-PAINEL-FUNCIONALIDADES.md`; ver status por etapa no §9.
> Atualização (03/12, task-p2-1167): **GF8 implementada** — executor `runFeatureSyncSweep` + hook isolado no `DeployConsumer` (receiveResult/reconcile) + alerta real de conflito no chat da tarefa (`alertFeatureSyncConflict`, dedup por funcionalidade+SHA da base; autofix segue GF14); ver status por etapa no §9.
> Atualização (03/12, task-p2-1169): **GF10 implementada** — `DeployDrainPolicy.evaluateBlockDrain` (pura) + retenção `aguardando_bloco` no `DeployRepository` (migration 0113) + toggle da API validando pré-condições e recusando com 400/motivos; ver §5.1 e status por etapa no §9.
> Atualização (03/12, task-p2-1168): **GF9 implementada** — reconciliador `FeatureSyncReconciler` (boot + ciclo, claim `project:<slug>:feature-sync-reconciler`, `reconcile()` com barreira que nunca lança) costurado em `motor-v3/src/start.ts` com `MOTOR_FEATURE_SYNC_RECONCILER_INTERVAL_MS` (default 300000) e `stop()` no shutdown; com `MOTOR_FEATURES_ENABLED` desligada o ciclo inteiro é no-op estruturado (zero SELECT de entidade/git/lease); ver status por etapa no §9.
> Atualização (03/12, task-p2-1170): **GF11 implementada** — deploy do bloco como 1 item de lote dedicado: merge único `feat/<slug> → base` com `--no-ff` (`composeBlockBatch`), promote do merge M sem segundo merge (`promoteBlockMerge`), conclusão atômica da funcionalidade na transação do lote (funcionalidade → `concluida`, eventos `TASK_DEPLOYED`); ver §5.2 e status por etapa no §9. **Revogação/bloqueio de falha de deploy (GF12, §8.2) implementada em 04/12 (task-p2-1171, ver abaixo); catálogo de eventos/reações (GF13, §8.3) implementado em 04/12 (task-p2-1172, ver abaixo); autofix de conflito/deploy (GF14/GF15, §8.1) segue pendente.**
> Atualização (04/12, task-p2-1171): **GF12 implementada** — falha DEFINITIVA do deploy do bloco (§8.2): classificador puro `classificarFalhaDeployBloco` (`motor-v3/src/deploy/block-failure.ts`) com block_reasons canônicas `feature_deploy_failed_code`/`feature_deploy_failed_infra` e default conservador `infraestrutura` para diagnóstico indeterminado; caminho atômico `failBlockBatchAtomically` na transação de `completeBatch` (falha, lote vinculado) — revoga `deploy_autorizado`, grava **um** bloqueio DA FUNCIONALIDADE (`tarefa_id`/`subtarefa_id` NULL, migration 0115), mantém as tarefas do bloco `completed` (sem `TASK_BLOCKED` por membro), devolve requests a `pending` sem batch (retenção GF10 os marca `aguardando_bloco`; re-autorização humana reenfileira — §8.2.5), cria tarefa de correção `deployfix-<batchId>` SOMENTE na classe código, alerta deduplicado no chat de cada membro (`[motor-v3:feature-deploy-failed:<func>:<batch>]`), base mantém o merge (fix-forward, nenhum git nesse caminho). Lote de bloco **nunca isola membros** (`handleComposedGateFailure`); lote avulso segue o caminho histórico byte a byte; falha transitória mantém o retry atual (`deferBatchForDrain`/`requeueForDeployRetry`). Ver §8.2, §5.2 e a linha GF12 no §9.
> Atualização (04/12, task-p2-1176): **GF17 implementada** — ambiente de testes por funcionalidade (§7): sob demanda (`POST /api/motor/funcionalidade/:id/ambiente`), o motor sobe um **compose project dedicado** `biblioteca-test-<slug>` (portas próprias 3200–3299, volumes prefixados, MySQL compartilhado **sem migrations e sem Motor** — entrypoint da imagem API substituído), buildado de `feat/<slug>`, **sem nunca tocar blue/green** (R5). URL registrada em `ambiente_teste_url` (visível no Mapa de agentes), `GET` consolida o estado lendo o arquivo remoto, `DELETE` derruba. Reconciliador periódico (`AmbienteTesteReconciler`, boot + ciclo, claim `project:<slug>:ambiente-teste-reconciler`, barreira que nunca lança) faz teardown automático ao virar `concluida` (carência `GRACE_DAYS` default 2), renova/respeita vida máxima (`MAX_AGE_DAYS` default 7) e reaproveita `subindo`/`derrubando` órfãos (`OP_TIMEOUT` default 20 min). Flag `MOTOR_AMBIENTE_TESTE_ENABLED` (governança em `motor_configuracoes`, leitura por operação) desligada = 400 e zero I/O. Plano puro `ambiente-teste-plan.ts` (`RESERVADAS_PROD` hardcoded: 3003/3004/3010/3011/3306/3308/5174/5175/6280/8080/8084 — ambiente jamais colide com produção). Ver §7 e `docs/AMBIENTE-TESTE-FUNCIONALIDADE.md`.
> Atualização (04/12, task-p2-1172): **GF13 implementada** — catálogo §8.3 registrado e **inerte por default**: seed migration `0117_gf13_catalogo_eventos_feature.sql` (4 eventos `feature_sync_conflict`/`feature_deploy_failed_code`/`feature_deploy_failed_infra`/`feature_fix_exhausted` + 1 padrão `exact`/`code` por evento + 4 primitivas + 4 ações compostas + 10 reações na ordem estrita do §8.3 + flags `MOTOR_FEATURES_ENABLED`/`MOTOR_FEATURES_AUTOFIX_ENABLED` via INSERT IGNORE com default desligado `'0'`; zero DDL; a análise reservava 0116, já publicado pela GF17) + primitivas canônicas em `motor-v3/src/primitives/feature.ts` (`createFeaturePrimitives` → `featureRevokeAuthorization`/`featureCreateFixTask`/`featureBlock`/`chatNotify`, registradas em `FEATURE_PRIMITIVES`; espelho byte a byte das chamadas diretas da GF12: revogação condicionada, tarefa `deployfix-<batchId>` idempotente por `external_id`, bloqueio com `funcionalidade_id`/tarefa NULL, chat dedup pelas âncoras existentes) + emitter `emitFeatureEvent` (`motor-v3/src/features/feature-event-emitter.ts`: gate de flag **antes de qualquer query de catálogo**, reações em ordem 1→2→3, nunca lança) costurado nos pontos já preparados da GF8/GF12 (`DeployConsumer` → `feature_sync_conflict` no hook de conflito da varredura; `DeployRepository.completeBatch` → `blockFailure.blockReason` no caminho de falha de lote vinculado, estritamente pós-commit; com flags ligadas, **zero duplicação** de efeito). `feature_fix_exhausted` nasce **seedado sem emitter** — o ponto de esgotamento de orçamento é decisão GF14/GF15. Ver §8.2/§8.3 e a linha GF13 no §9.

## 0. Decisões do Alexandre (01/12)

| # | Decisão |
|---|---------|
| D10 | Criação de funcionalidade e vínculo de tarefas: **exclusivo do Alexandre**. Motor/analista nunca criam nem vinculam sozinhos. |
| D11 | **Piloto:** a primeira funcionalidade será a própria **Revisão do Analista** (T1–T12 de `REVISAO-ANALISTA-SUBTAREFAS.md`) — o bloco que constrói a revisão testa o mecanismo de blocos. |
| D12 | **Sem resync periódico.** Status simples: `em_andamento` \| `concluida`. Ao realizar **qualquer deploy**, o motor varre todas as funcionalidades `em_andamento` e faz o merge do código atual da base para elas. |

## 1. Ideia original (como o Alexandre descreveu)

1. Nova entidade **funcionalidade**; tarefas são criadas dentro dela.
2. O motor, ao invés de criar branch a partir da base toda vez, cria **uma branch
   única por funcionalidade**; cada subtarefa herda dela.
3. A funcionalidade tem uma flag **`deploy_autorizado`**.
4. Futuro: **ambiente de testes** onde funcionalidades sobem individualmente antes
   de ir para produção.

## 2. Problema que resolve

Hoje o deploy é **oportunístico**: quando o motor ociosa, tudo que está em
`deploy_requests` vai no mesmo lote (`DEPLOY-AGRUPADO-MOTOR-OCIOSO.md`). Não existe
vínculo entre tarefas da mesma funcionalidade — se as tarefas A e B estão prontas e
a C ainda está em desenvolvimento, A+B **vão para produção pela metade**. A
entidade funcionalidade cria o bloco obrigatório: o conjunto só deploya junto,
quando o Alexandre autorizar.

## 3. Hierarquia de branches (melhoria central)

A branch de funcionalidade **não substitui** a maquinaria existente (branches de
integração por tarefa, gates diferenciais, validação) — ela **se insere entre a base
e a tarefa**. Só o alvo do merge muda:

```
base-desenvolvimento            (= verdade de produção, sempre deployável)
  └── feat/<slug-funcionalidade>   (NOVA: integration branch da funcionalidade)
        └── motor-v3-work/integration-task-pX-N   (existente: por tarefa)
              └── motor-v3/<tarefa>/<sub>/<tentativa> (existente: worktrees de subtarefa)
```

- **Hoje:** `promoteTaskBranch` mergeia a branch da tarefa em `base-desenvolvimento`
  na conclusão.
- **Com funcionalidade:** mergeia em `feat/<slug>` (mudança de 1 alvo no promote,
  mantendo o lock de integração — escopado por funcionalidade).
- **Mapeamento motor-v2 → motor-v3 (GF5, implementada):** o nome `promoteTaskBranch` é
  do motor-v2. No motor-v3 o ponto de promote é `DeployConsumer.tryIntegrateOnVerified`
  → `IntegrateOnVerify` (`motor-v3/src/deploy/`). Quando a tarefa tem
  `funcionalidade_id`, o alvo passa a ser `feat/<slug>` e o lock vira lease escopado por
  funcionalidade — `project:<slug>:integration:<feat-slug>` — resolvido por
  `resolvePromotionTarget`/`featureIntegrationResourceKey`
  (`motor-v3/src/features/promotion-target.ts`), com o lease extraído para
  `motor-v3/src/features/integration-lease.ts` (mesmo contrato SQL do lock de projeto).
  Sem vínculo, o alvo continua a base e a sequência git permanece byte a byte a histórica.
- **Subtarefas herdam da funcionalidade** automaticamente: a branch da tarefa é
  criada/sincronizada a partir de `feat/<slug>`, e os worktrees de subtarefa saem
  dela (mecânica atual intacta). **Como (GF6, implementada):** a decisão é pura em
  `resolveTaskLineageBase` (`motor-v3/src/features/lineage-base.ts`) — com
  `funcionalidade_id`, a base efetiva vira `feat/<slug>` (slug validado pela whitelist
  da GF4; slug inválido falha explícito, nunca cai silencioso para a base); sem vínculo,
  retorna `null` e o fluxo da base segue byte a byte. O ref **local** `feat/<slug>` é
  garantido por ensure idempotente (`ensureFeatureLineageRef`): ref existente nunca é
  resetado/movido; ausente, é criado da `base_branch` da entidade (`lineageFallbackBase`)
  ou, na impossibilidade, de `origin/feat/<slug>` (fetch best-effort). No sync da
  linhagem, a fonte do merge é `origin/feat/<slug>` quando o fetch a disponibiliza;
  sem origin, degrada para o ref local sem exceção nem bloqueio de preflight (conflito
  no modo degradado vira `skipped/lineage_local_conflict`; com origin, mantém a
  semântica histórica `IntegrationBaseSyncConflictError`). O avanço do worktree da
  subtarefa é sempre **fast-forward** e commits próprios da subtarefa nunca são
  descartados (`skipped/subtask_has_commits`).
- **A base não recebe nada da funcionalidade até o deploy autorizado** — isso é o
  que garante que funcionalidade incompleta nunca chega a produção.
- **Concluída sai da varredura (GF7/GF8):** quando o deploy do bloco conclui, a
  funcionalidade vira `concluida` (GF11 — conclusão atômica em `completeFeatureBlock`),
  e `planFeatureSync` (GF7, `motor-v3/src/features/feature-sync-plan.ts`) ignora
  `concluida` por definição — a entidade sai da varredura pós-deploy (D12) no mesmo
  evento que a cria. A branch `feat/<slug>` é preservada para referência (§4).

### Sincronização — varredura disparada por deploy (D12)

A base **só muda em um momento: no deploy**. Portanto a sincronização é dirigida a
evento, não a tempo:

1. **Gatilho:** após qualquer deploy com sucesso confirmado, o motor varre todas as
   funcionalidades `em_andamento` e faz `merge base → feat/<slug>` em cada uma.
2. **Invariante:** *após todo deploy, toda funcionalidade em andamento está
   sincronizada com a base.* Como a base só muda via deploy, nenhuma funcionalidade
   fica atrasada em silêncio — **não existe etapa de resync pré-deploy**.
3. **Isolamento de falha:** a varredura roda DEPOIS do deploy confirmado e nunca o
   afeta. Conflito textual em uma funcionalidade Y → `sync_state='conflict'` +
   alerta no chat; o deploy que disparou a varredura permanece intacto.
4. **Idempotência/crash:** cada funcionalidade guarda `last_synced_base_sha`; a
   varredura só mergeia se `last_synced_base_sha != HEAD da base`. Reconciliador de
   boot refaz varredura interrompida (motor morre no meio → recupera sem duplicar).
5. **Quebra semântica** (merge limpo que quebra código): não roda gate por
   varredura (caro com N funcionalidades); será capturada pelo gate diferencial da
   **próxima subtarefa** que retomar trabalho na feat — onde o custo já existe hoje.
6. **Pré-condição de autorização** (§4) verifica: `sync_state='ok'` e
   `last_synced_base_sha == HEAD da base` (ou seja: nenhum deploy aconteceu desde a
   última varredura sem que esta funcionalidade tenha sido sincronizada).

## 4. Entidade e ciclo de vida

Tabela `funcionalidades`:

```sql
CREATE TABLE funcionalidades (
  id bigint unsigned AUTO_INCREMENT PRIMARY KEY,
  project_slug varchar(100) NOT NULL,
  slug varchar(120) NOT NULL,            -- nome curto p/ branch feat/<slug>
  nome varchar(200) NOT NULL,
  descricao text,
  base_branch varchar(200) NOT NULL DEFAULT 'base-desenvolvimento',
  status varchar(20) NOT NULL DEFAULT 'em_andamento',  -- em_andamento | concluida (D12)
  sync_state varchar(20) NOT NULL DEFAULT 'ok',        -- ok | conflict
  last_synced_base_sha char(40) NULL,                  -- invariante da varredura (D12)
  deploy_autorizado tinyint(1) NOT NULL DEFAULT 0,   -- decisão humana (só Alexandre, D10)
  autorizado_por varchar(100) NULL,
  autorizado_em timestamp NULL,
  ambiente_teste_url varchar(300) NULL,  -- §7 (futuro)
  created_at timestamp NOT NULL DEFAULT (now()),
  updated_at timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_projeto_slug (project_slug, slug)
);
-- tarefas ganham: funcionalidade_id bigint unsigned NULL (FK; NULL = fluxo atual)
```

Estados (simples, D12): `em_andamento → concluida`. Conflito não é status — é a
flag `sync_state` dentro de `em_andamento`. `concluida` = deploy autorizado,
bloco mergeado na base (no-ff) e deployado; a branch `feat/<slug>` é encerrada.

- **Compatibilidade total:** tarefa sem `funcionalidade_id` segue o fluxo atual
  (lote oportunista). Nada muda até existir funcionalidade criada — e só o
  Alexandre cria (D10).
- **Deploy vira transição auditada, não só flag:** `deploy_autorizado=1` só é
  aceito/honrado pelo motor se as pré-condições verificáveis estiverem verdes
  (todas as tarefas da funcionalidade `completed`+verificadas; `sync_state='ok'`;
  `last_synced_base_sha == HEAD da base`). A decisão continua sendo humana e
  explícita (princípio 8 do plano event-driven), mas o motor **valida e recusa com
  motivo** — não deploya bloco pela metade se uma tarefa ficou pendurada.
- **Promoção à base no deploy:** merge `feat/<slug> → base` com `--no-ff` (commit
  de merge único preserva o bloco no histórico = rollback da funcionalidade
  inteira com 1 revert). Depois, blue-green normal a partir da base (script atual).
  Em seguida, a varredura (D12) sincroniza as demais funcionalidades com a nova base.
- **Descarte:** funcionalidade que não vai mais sair é marcada `concluida` com
  observação de descarte (ou removida logicamente — detalhe de UI); a branch é
  preservada para referência. Tarefas podem ser movidas para outra funcionalidade
  **antes** do primeiro merge da tarefa.

## 5. Lote de deploy (mudança no `deploy_requests`)

- `deploy_requests` ganha `funcionalidade_id NULL`.
- **Regra de drenagem do lote (motor ocioso):**
  - Pedidos SEM funcionalidade → comportamento atual (lote oportunista).
  - Pedidos COM funcionalidade → só entram no lote quando
    `deploy_autorizado=1` **e** o bloco está completo (§4). Enquanto isso, ficam
    retidos com status visível (`aguardando_bloco`).
- Um bloco autorizado entra como **1 item de deploy** (merge no-ff + gate +
  blue-green), independente de quantas tarefas contenha.

### 5.1 Retenção na prática (GF10 implementada, task-p2-1169)

- **Decisão pura:** `evaluateBlockDrain` (`motor-v3/src/deploy/DeployDrainPolicy.ts`)
  recebe fatos já resolvidos (funcionalidade, tarefas, HEAD da base) — sem SQL, git
  ou I/O — e devolve `drain`/`retain` + motivos. Pedido sem funcionalidade → sempre
  `drain` (lote oportunista atual intocado). Funcionalidade `concluida` → `drain`
  (anomalia não pode segurar o pedido para sempre). Tarefas irmãs `cancelled` são
  excluídas do conjunto; elegíveis = `completed`/`verified`.
- **Motivos canônicos de retenção** (tabela `MOTIVO_BLOCO_ROTULOS`, no motor e
  espelhada na API): `autorizacao_pendente` · `bloco_incompleto` ·
  `sync_conflict` · `base_dessincronizada` — múltiplos motivos simultâneos, na
  ordem canônica acima.
- **Transições reais** (`reconcileBlockRetention` em `DeployRepository`, dentro da
  transação de `enqueuePendingDispatches` ANTES de computar os grupos de dispatch):
  - `pending → aguardando_bloco`: retenção aplicada; motivos gravados em
    `deploy_requests.last_error` como `aguardando_bloco:<motivos>` (corte 500 chars);
  - `aguardando_bloco → pending`: pré-condições verdes; libera `last_error` e o
    bloco pode entrar no dispatch do MESMO ciclo.
  Os UPDATEs são condicionados ao status lido (idempotência sob reentrega/redo).
  O valor de ENUM novo vem da migration `0113_deploy_requests_aguardando_bloco.sql`
  (aditivo ao fim do VALUES; o down falha com ERROR 1265 sob STRICT se houver
  linhas retidas — transicionar/cancelar pedidos antes de reverter).
- **Gatilhos de liberação** (todo ciclo que re-executa `enqueuePendingDispatches`
  reavalia a retenção): boot (`DeployConsumer.recoverPendingWork()`),
  `TASK_EXECUTION_COMPLETED` (`DeployConsumer.handle()`) e o reconciliador de
  batches órfãos de 5 min (`DeployOrphanBatchReconcilerCycle.runCycle()`,
  `deployOrphanBatchReconcilerTimer` = 300000 ms).
- **Guarda de profundidade no claim:** `applyBlockClaimGuard` (`DeployRepository.ts`) exclui
  do lote pedidos de blocos não-prontos e **nunca divide um bloco**
  (all-or-nothing via lock nos irmãos); seed retido → rollback sem formar lote;
  avulsos do mesmo grupo continuam sendo claimados.
- **HEAD da base:** `resolveBaseHeadForDeploy` (`motor-v3/src/features/feature-sync-exec.ts`)
  reaproveita os helpers da varredura GF8 (fetch best-effort → `origin/<base>`,
  fallback ref local; branch = `funcionalidades.base_branch`). Falha de leitura →
  `null` → `base_dessincronizada` (retém, nunca libera às cegas).
- **Flag:** tudo atrás de `MOTOR_FEATURES_ENABLED` (`motor_configuracoes`, via
  `createGovernanceFlagResolver` injetado no `DeployRepository` em `start.ts`;
  desligada/ilegível = zero queries de retenção, comportamento byte a byte o
  anterior). Consultas que tratavam `pending` como pedido em voo passaram a incluir
  `aguardando_bloco`: `DeployRequestFinalizer`, `StaleRequestedCommitRefresh`,
  `TaskUnblockedConsumer` e `MySqlTaskCoordinatorRepository` (dependente não avança
  com bloco retido).

### 5.2 Deploy do bloco como 1 item (GF11 implementada, task-p2-1170)

Mecânica real de `feat/<slug> → base` `--no-ff` + gate do conjunto + blue-green como
**1 item de deploy** (subtarefas 2–6; commits `28482a12`→`c0e38b2d` em
`motor-v3-work/integration-task-p2-1170`):

- **Claim dedicado (1 funcionalidade = 1 batch):** `claimBatch` (`DeployRepository`)
  aplica a guarda `applyBlockClaimGuard` (GF10, all-or-nothing) e, com a guarda ativa
  (`blockAware` = flag ligada + vinculados no grupo), forma o lote **apenas com os
  pedidos da funcionalidade do pedido pendente mais antigo** (determinístico: candidatos
  ordenados por `dr.id`) — independentemente do `requested_commit` de cada membro. O
  `deploy_batches` é INSERTado com `funcionalidade_id` (coluna do vínculo; NULL =
  lote avulso). Avulsos e pedidos de outras funcionalidades permanecem `pending` e são
  re-disparados no ciclo seguinte por `enqueuePendingDispatches` (boot,
  `TASK_EXECUTION_COMPLETED`, reconciliador de 5 min). Flag desligada/nenhum vinculado
  = fluxo oportunista atual byte a byte.
- **Compose do bloco:** `composeBlockBatch` (`DeployConsumer`) substitui o compose
  cherry-pick quando `blockComposeFeatureSlug` (`DeployRepository`) devolve slug
  (flag ligada + vínculo; registro ausente **lança** — fail-closed, bloco nunca
  degrada para cherry-pick aos pedaços). Passos: fetch melhor esforço de
  `origin/feat/<slug>` (degrada para ref local — mesmo padrão GF6/GF8); contenção
  fail-closed — todo `requested_commit` do lote precisa ser ancestral da feat
  (`block_batch_missing_commit`, recusa sem tocar a base); sync da base com origin;
  worktree destacado na base; **UM** `git merge --no-ff feat/<slug>` → commit de
  merge M (exatamente dois pais: base no momento do compose + tip da feat);
  conflito → `merge --abort` limpo + evento estruturado `block_batch_merge_conflict` +
  falha do lote — **nunca isola membro** (bloco não se divide); `npm ci` no worktree
  (mesma mecânica/anti-worktree-violation do `composeBatch`). `setBatchPrepared`
  grava `expected_commit = M`; o gate do conjunto segue no dispatch (união deduplicada
  de comandos), o blue-green permanece o fluxo atual de script.
- **Promote do merge único (sem segundo merge):** `promoteBlockMerge` (`DeployConsumer`)
  roda no pós-gate do caminho de bloco. Como M já é o merge `feat→base` `--no-ff` e
  passou pelo gate, o promote **não funde M de novo** (fundiria M outra vez, criaria
  um segundo commit de merge e quebraria o rollback por revert único, §8.2 item 4):
  - `origin/<base>` ainda é o 1º pai de M → avança o ref local da base para M e faz UM
    push `HEAD:<base>` (M é o único commit de merge do bloco na base);
  - M já contido em `origin/<base>` (reexecução após crash entre push e start) →
    idempotente, nenhum push;
  - base avançada desde o compose → **nenhum push**: `deferBatchForDrain` devolve os
    pedidos a `pending` (falha o lote e libera o lock na mesma transação),
    `requeueForDeployRetry` reagenda o dispatch com backoff (padrão
    `pipeline_not_drained`), log estruturado `block_promote_stale_base`.
  - Serialização: **sem** lease de integração da feat — quem serializa promote ×
    bloco é `motor_deploy_lock` (adquirido no `startPreparedBatch`) + re-checagem de
    drenagem do pipeline sob o lock; o remote rejeita non-fast-forward como árbitro
    final.
  - `recordBatchMergeCommit(batchId, M)` grava M em `task_runtime_facts.merge_commit_sha`
    (escopo do batch) — evidência para o rollback por `git revert -m 1 M`.
- **Conclusão atômica do bloco:** no sucesso, dentro da MESMA transação de
  `completeBatch` (`DeployRepository.completeFeatureBlock`): funcionalidade →
  `concluida` (UPDATE condicionado a `status='em_andamento'` — recondução nunca
  reverte/duplica; nada mais da entidade é tocado: `deploy_autorizado`, `sync_state`,
  `last_synced_base_sha` e a branch `feat/<slug>` permanecem como estão, §4) + batch/
  requests `succeeded` + `TASK_DEPLOYED` por membro (tarefas do bloco ficam `deployed`
  pelo status derivado) + `TASK_RESUME_REQUESTED` para dependentes. Evento estruturado
  `feature_block_completed` (funcionalidadeId, batchId, mergeCommitSha,
  featureStatusUpdated) ecoado somente após o commit. O caminho de falha jamais passa
  aqui — revogação de `deploy_autorizado`, bloqueio com `funcionalidade_id` e
  classificação código/infra são **GF12** (implementada 04/12, task-p2-1171 — falha
  definitiva, §8.2); o catálogo que envelopa a chamada direta foi registrado pela
  **GF13** (implementada 04/12, task-p2-1172 — §8.3/§9; flags desligadas = inerte); o
  autofix em si segue **GF14/GF15** (pendentes, §8.1). Lote sem vínculo = no-op byte a byte.
- **Testes:** `deploy-block-claim-batch` (claim dedicado), `deploy-consumer-block-compose`
  (compose --no-ff, contenção, conflito), `deploy-consumer-block-promote` +
  `deploy-consumer-block-promote-git` (promote idempotente/stale-base/push único),
  `deploy-repository-block-completion` (conclusão atômica), e a e2e `gf11-block-deploy-e2e`
  (git real + pool stateful): fluxo completo claim→compose→gate→promote→conclusão→
  `deployed`, base avançada (adiamento sem push + requeue + pump reenfileira), conflito
  (abort limpo; **pós-GF12 (task-p2-1171) este cenário virou falha definitiva do
  bloco** — revogação + bloqueio da FUNCIONALIDADE (`tarefa_id NULL`) + requests a
  `pending`/`aguardando_bloco` + tarefa de correção na feat, sem bloqueio por membro;
  a suíte foi ajustada junto) e flag desligada (oportunista byte a byte, zero queries
  de bloco).
- **Pré-condição validada no toggle (API, GF2 × GF10):** `POST
  /gerenteagentes/funcionalidades/:id/toggle-deploy-autorizado`, ao **autorizar**
  com `MOTOR_FEATURES_ENABLED` ligada, valida o bloco com
  `avaliarAutorizacaoBloco` (`api/deploy-bloco-motivos.ts` — "espelho fiel" da
  política do motor, paridade travada por teste) e **recusa com 400** listando os
  motivos canônicos (`código — rótulo`, separados por `; `), sem gravar nada. A API
  tem um motivo próprio, `base_head_indisponivel` (git ilegível → fail-closed na
  escrita; divergência deliberada e documentada: o motor maparia o caso para
  `base_dessincronizada`). **Revogar nunca valida**; flag desligada/ausente =
  comportamento GF2 anterior intocado. A retenção `aguardando_bloco` do motor
  permanece como guarda final entre a autorização e o dreno.
- **Re-autorização resolve o bloqueio do bloco (API, GF12 subtarefa 5):** quando o
  NOVO valor do toggle é `true` **e** `MOTOR_FEATURES_ENABLED` está ligada (após a
  validação de pré-condições GF10 — tarefa de correção aberta mantém o bloco
  incompleto e recusa 400 até a correção, fechando o ciclo §8.2.5), a API resolve os
  bloqueios de BLOCO da funcionalidade (`UPDATE bloqueios SET resolved_at=NOW() WHERE
  funcionalidade_id=? AND resolved_at IS NULL AND tarefa_id IS NULL`) e devolve a
  contagem no payload (`bloqueios_resolvidos`). Revogação e flag desligada nunca
  resolvem nada (contrato GF2/GF10 inalterado, sem campo novo). **`desbloquearTarefa`
  não muda**: bloqueio de bloco (`tarefa_id NULL`) só é resolvível pela
  re-autorização. Exposição à UI: `GET /gerenteagentes/funcionalidades` (lista e item)
  passa a incluir `bloqueios_ativos: [{ block_reason, blocked_at, block_excerpt }]`
  por funcionalidade (apenas ativos de `tarefa_id NULL`; excerpt truncado a 500), e o
  detalhe da tarefa (`motorDetailTarefa`) inclui o campo SEPARADO
  `bloqueios_funcionalidade_ativos` (mesmo shape) somente quando a tarefa tem
  `funcionalidade_id` — o map legado `subtasks[].blockInfo` não muda. **Follow-up
  registrado (04/12, não bloqueia GF12):** badge/coluna visual de bloqueios em
  `FuncionalidadesPanel.tsx` — os dados já estão expostos pela API
  (`bloqueios_ativos`/`bloqueios_funcionalidade_ativos`); falta apenas a renderização.

## 6. Integrações com o que já está desenhado

- **Revisão do analista** (`REVISAO-ANALISTA-SUBTAREFAS.md`): sem mudança — a
  revisão continua por subtarefa. O veredito agregado da funcionalidade (todas as
  revisões do bloco) vira insumo do painel de autorização (§7).
- **Calibração V8:** `outcome='regressed'` de uma funcionalidade inteira (revert
  do merge commit) é detectado mais facilmente — o commit de merge no-ff é a chave.
- **Mapa de agentes:** nova visão "Funcionalidades" — tarefas agrupadas, status,
  revisões, gate do bloco, toggle `deploy_autorizado` (com validação das
  pré-condições e motivo quando recusado).
- **Analista:** ao planejar tarefa com `funcionalidade_id`, o prompt recebe o
  contexto da funcionalidade (descrição + tarefas irmãs + o que já foi integrado
  na `feat/<slug>`) — evita trabalho duplicado entre tarefas do mesmo bloco.

## 7. Ambiente de testes por funcionalidade (**IMPLEMENTADA** — GF17, task-p2-1176, 04/12; uso e envs em `docs/AMBIENTE-TESTE-FUNCIONALIDADE.md`)

Como cada funcionalidade = 1 branch, o ambiente individual fica trivial:
- Sob demanda (decisão do Alexandre, D10) enquanto a funcionalidade está
  `em_andamento`, o motor sobe um **compose project dedicado**
  (`biblioteca-test-<slug>`, portas próprias, volumes próprios) buildado a partir
  de `feat/<slug>` — mesmo padrão dos slots blue/green, sem tocá-los.
- URL registrada em `ambiente_teste_url`; link visível no Mapa de agentes.
- Derrubado automaticamente quando a funcionalidade vira `concluida` (deployada
  ou descartada), com carência de N dias.
- Evolução possível: 1 ambiente efêmero por funcionalidade ativa sob demanda,
  com dados de seed — decisão adiada até o fluxo principal estar rodando.

## 8. Gestão de falhas — conflito de merge e deploy falho (§8.2 **IMPLEMENTADA** — GF12, task-p2-1171, 04/12; §8.3 catálogo **IMPLEMENTADO** — GF13, task-p2-1172, 04/12, flags desligadas por default = inerte; §8.1 autofix segue PROPOSTA — GF14/GF15)

Princípio unificador: o motor se autocorrige criando **tarefa de correção dentro da
própria funcionalidade**; bloqueio só no nível de **funcionalidade** (nunca das
tarefas) e só após o orçamento de tentativas existente estourar (`worker_exhausted`
→ governança — D1 respeitada). Tarefas do bloco permanecem `completed`.

### 8.1 Conflito no merge da varredura (base→feat)

1. `merge --abort` imediato — a feat nunca fica meio-mergeada; `sync_state='conflict'`
   + arquivos e SHAs dos dois lados gravados.
2. Evento `feature_sync_conflict` → alerta no chat + **criação automática de tarefa
   de correção na funcionalidade** (máximo 1 aberta por vez — checagem antes de criar).
3. A tarefa é uma subtarefa normal: DEV recebe o contexto do conflito (arquivos,
   lado base, lado feat), resolve o merge em worktree, **gate diferencial valida**
   (build+testes) e a **revisão do analista audita** a resolução.
4. Resolvido → `sync_state='ok'`, `last_synced_base_sha` atualizado.
5. Estourou o orçamento → funcionalidade **bloqueada** (registro em `bloqueios` com
   `funcionalidade_id`) + alerta para decisão humana.

Enquanto `conflict` aberto: autorização de deploy recusada na pré-condição;
desenvolvimento das demais tarefas continua (lock de integração da feat serializa
promote × tarefa de correção).

### 8.2 Falha no deploy do bloco — **IMPLEMENTADA (GF12, task-p2-1171, 04/12)**

1. **Transitória** (host, script, timeout) → retry/reconciliação do fluxo de deploy
   atual; nada bloqueia.
2. **Definitiva** → `deploy_autorizado` **revogado automaticamente** (autorização
   consumida pela tentativa; re-deploy exige nova decisão humana — princípio 8) +
   registro em `bloqueios` com `funcionalidade_id` (coluna nova; UI de desbloqueio
   existente passa a enxergar bloqueios de funcionalidade).
3. **Classificação determinística da causa** (diagnóstico do gate/blue-green):
   - **Código** (gate do bloco vermelho, build quebra) → revoga autorização + cria
     **tarefa de correção na funcionalidade** com o diagnóstico no briefing.
   - **Infraestrutura** → alerta + bloqueio direto para decisão humana (tarefa de
     código não resolve host caído).
4. **A base mantém o merge do bloco (fix-forward):** a base é a verdade integrada;
   produção alcança a base no próximo deploy bem-sucedido (mesma regra do lote
   atual). Revert do merge-commit `--no-ff` só por comando humano explícito.
5. Corrigida a causa → Alexandre re-autoriza → novo deploy do bloco. Correção que
   estourar orçamento → funcionalidade segue bloqueada, decisão humana.

**Nomes canônicos do que foi implementado (task-p2-1171, commits `0bef6a8e`→`f65fa2f4`):**

- **Classificador (item 3):** `classificarFalhaDeployBloco(razao)` em `motor-v3/src/deploy/block-failure.ts` — 100% pura (sem fs/child_process/pool/relógio). Classes `codigo` | `infraestrutura`; marcadores derivados dos 4 pontos de falha reais (`composeBlockBatch`, `handleComposedGateFailure`, `reconcile`, `receiveResult`); **precedência: marcadores de CÓDIGO vencem os de INFRAESTRUTURA** (gate/build/merge/npm ci/tsc/vitest; paridade com `isPromotionFailure`); **default conservador `infraestrutura`** quando o diagnóstico é vazio/ilegível/não catalogado — nunca gera tarefa automática de código sobre evidência incerta (decisão humana).
- **block_reason do bloqueio:** `feature_deploy_failed_code` (classe código) | `feature_deploy_failed_infra` (classe infraestrutura).
- **Transação:** `DeployRepository.failBlockBatchAtomically`, executada dentro da MESMA transação de `completeBatch(batchId, false, reason)` e **somente para lote vinculado** (`deploy_batches.funcionalidade_id` NOT NULL). Lote avulso: caminho de falha vigente byte a byte (requests `failed`, bloqueios por tarefa, `TASK_BLOCKED` por membro) — `failBlockBatchAtomically` devolve `null` sem nenhuma query extra.
- **Revogação (item 2):** `UPDATE funcionalidades SET deploy_autorizado=0 WHERE id=? AND deploy_autorizado=1` (condicionada; reentrega → 0 rows). Só a flag — `status`/`sync_state`/`last_synced_base_sha`/branch intocados (§4).
- **Bloqueio da funcionalidade (item 2):** **UM** registro em `bloqueios` com `funcionalidade_id`, `tarefa_id`/`subtarefa_id` NULL, `block_command=motor-v3:deploy:<batchId>`, `block_excerpt` = diagnóstico truncado a 500. Coluna nova nenhuma: `funcionalidade_id` existe desde a GF1 (0112); a **migration 0115** (`0115_bloqueios_tarefa_nullable_gf12.sql`) torna `bloqueios.tarefa_id` NULL-able e cria o índice `bloqueios_funcionalidade_active_idx (funcionalidade_id, resolved_at)`. Leituras existentes são seguras com NULL (igualdade estrita/INNER JOIN; `evaluateDrain` usa NOT EXISTS).
- **Tarefas do bloco (item 2 / §8.2.2):** permanecem `completed`; `TASK_BLOCKED` por tarefa é **suprimido** no lote vinculado — o bloqueio é da entidade, não das tarefas.
- **Re-deploy (item 5):** requests `running` voltam a `pending` com `batch_id=NULL` e `last_error=deploy_bloco_<classe>:<diagnóstico>` (padrão `deferBatchForDrain`); a retenção GF10 os marca `aguardando_bloco` (`autorizacao_pendente`) e o toggle de **re-autorização** (§5.2, subtarefa 5 da própria task-p2-1171) resolve os bloqueios de bloco (`resolved_at=NOW()` em linhas `tarefa_id NULL`) e os reenfileira — ciclo §8.2.5 fechado sem intervenção SQL. O batch permanece `failed` com `last_error`; a base mantém o merge (**fix-forward**, item 4 — nenhum comando git no caminho de falha; revert `-m 1` só por humano explícito).
- **Tarefa de correção (item 3, só classe código):** `tarefas` com `external_id=deployfix-<batchId>` (`externalIdTarefaCorrecaoDeploy`, idempotente por external_id), `tipo='desenvolvimento'`/`status='planned'`, vinculada à funcionalidade (linhagem GF6 leva o DEV para `feat/<slug>`), briefing com diagnóstico, merge commit M (facts do promote, fallback `expected_commit`) e instruções (corrigir na feat, NÃO reverter a base, re-autorizar após). Eventos `TASK_CREATED` + `TASK_RESUME_REQUESTED` na mesma transação. Classe infraestrutura: **nenhuma tarefa** — alerta + bloqueio para decisão humana.
- **Alerta (itens 3, infraestrutura):** âncora de dedup `[motor-v3:feature-deploy-failed:<funcionalidadeId>:<batchId>]` (`markerAlertaFalhaDeployBloco`) via `insertDeduplicatedChatMessage`, no chat de CADA tarefa membro, com próximo passo por classe.
- **Eco estruturado:** log `feature_deploy_failed_code`/`feature_deploy_failed_infra` (funcionalidadeId, batchId, blockId, fixTaskExternalId, requestsReenfileirados) somente após commit da transação — rollback → nenhum eco; payload do `DEPLOY_FAILED` ganha `blockReason`/`falhaClasse`.
- **Bloco não se divide (gate):** `handleComposedGateFailure` devolve `{ isolated: false }` ANTES de qualquer atribuição/isolamento por cherry-pick quando `batch.funcionalidadeId != null` — em lote de bloco o gate vermelho é falha definitiva do bloco inteiro (isolamento por membro é só de lote avulso). `composeDeployResultReason` anexa `payload.diagnostic`/cauda do output (5 últimas linhas, corte em 500) ao reason do `DEPLOY_BATCH_RESULT_RECEIVED` para o classificador distinguir build quebrado no script (código) de host caído (infra).
- **API (subtarefa 5):** exposição `bloqueios_ativos` (lista/item de funcionalidade) e `bloqueios_funcionalidade_ativos` (detalhe da tarefa) + resolução de bloqueios na re-autorização — ver §5.2.

> **Fronteira GF12 × GF13/GF14 (decisão registrada 04/12; envelopada pela GF13 — task-p2-1172, 04/12):** os eventos/reações do
> §8.3 ainda não existiam em catálogo quando a GF12 implementou as reações de
> `feature_deploy_failed_code`/`feature_deploy_failed_infra` (revogar autorização,
> criar tarefa de correção, bloquear, notificar) por **chamada direta** no
> `DeployRepository`/`DeployConsumer`, atrás do vínculo de lote + flag
> `MOTOR_FEATURES_ENABLED` já existente — catálogo e flags pendentes não podiam travar o aceite
> do piloto [M]. **Estado atual:** a GF13 **envelopou** essa decisão no catálogo (seed `0117` +
> primitivas `src/primitives/feature.ts` + emitter `emitFeatureEvent` costurado nos mesmos pontos
> pós-commit da GF8/GF12), **sem nenhuma mudança de semântica na GF12**: a chamada direta permanece
> byte a byte e, com as flags do evento ligadas, as reações do catálogo usam as primitivas
> idempotentes (revogação condicionada → 0 rows na reentrega, dedup por
> `external_id=deployfix-<batchId>`, âncoras de chat `featureSyncConflictMarker`/
> `markerAlertaFalhaDeployBloco`) — zero duplicação de efeito. `feature_fix_exhausted` está
> **seedado sem emitter** até GF14/GF15 definirem o ponto de esgotamento de orçamento; o autofix
> de conflito (§8.1) segue GF14.

### 8.3 Catálogo — novos eventos/reações — **IMPLEMENTADO (GF13, task-p2-1172, 04/12)**

| Evento | Reações (occurrence) | Flag |
|---|---|---|
| `feature_sync_conflict` | 1 → `feature_create_fix_task` · 2 → `chat_notify` | `MOTOR_FEATURES_AUTOFIX_ENABLED` |
| `feature_deploy_failed_code` | 1 → `feature_revoke_authorization` · 2 → `feature_create_fix_task` · 3 → `chat_notify` | idem |
| `feature_deploy_failed_infra` | 1 → `feature_revoke_authorization` · 2 → `feature_block` · 3 → `chat_notify` | `MOTOR_FEATURES_ENABLED` |
| `feature_fix_exhausted` | 1 → `feature_block` (bloqueios + `funcionalidade_id`) · 2 → `chat_notify` (decisão humana) | `MOTOR_FEATURES_ENABLED` |

> Desde a GF12 (04/12, task-p2-1171) as duas linhas de `feature_deploy_failed_*`
> têm execução por chamada direta; a GF13 (04/12, task-p2-1172) **registrou os 4 eventos
> acima no catálogo** (seed `0117_gf13_catalogo_eventos_feature.sql`) e os converteu em
> reações governadas por flag (`emitFeatureEvent` nos pontos preparados da GF8/GF12 —
> ver fronteira no §8.2 e linha GF13 no §9), preservando integralmente a semântica
> entregue. A tabela é o conteúdo real seedado (1 padrão `exact`/`code` por evento,
> 10 reações na ordem exata, ações compostas com eco `log`); `feature_fix_exhausted`
> permanece **seedado sem emitter** até GF14/GF15. Com as duas flags desligadas
> (default da seed), nenhuma linha tem efeito.

## 9. Fatiamento em tarefas pequenas e verificáveis (planejamento operacional)

Critérios: cada tarefa = 1 módulo/migração; funções puras com suíte unitária antes de
qualquer integração; cada tarefa é deployável isolada sem mudar comportamento (flags);
aceite objetivo em testes. Marcações: **[P]** = pura/unitária (candidata a DEV local
em paralelo); **[M]** = conjunto mínimo para o piloto D11.

### Fase 0 — Entidade

| # | Tarefa | Escopo (só isso) | Aceite objetivo |
|---|--------|------------------|-----------------|
| GF1 **[M]** | Migration | `funcionalidades` (§4) + colunas `tarefas.funcionalidade_id NULL`, `deploy_requests.funcionalidade_id NULL`, `bloqueios.funcionalidade_id NULL` | Migration aplica/reverte em base local; testes atuais verdes; zero mudança de comportamento |
| GF2 **[M]** | CRUD API | Rotas de funcionalidades: create/list/get/update + toggle `deploy_autorizado` (sem pré-condições ainda) + vínculo de tarefa existente | Testes de rota (201/404/409 slug duplicado); tarefa sem vínculo inalterada |
| GF3 ✅ | UI Mapa de agentes | **Implementada (task-p2-1162):** painel `FuncionalidadesPanel` (`projects/gerenteagentes/screens/FuncionalidadesPanel.tsx`) — botão no header do `OperationMapScreen` abre drawer direito com lista (nome, status, `sync_state`, `deploy_autorizado`), criação, vínculo de tarefas existentes, toggle e progresso `N/M`, consumindo as rotas GF2 (`GET`/`POST /gerenteagentes/funcionalidades`, `POST :id/tarefas/:taskId/vincular`, `POST :id/toggle-deploy-autorizado` — 400/404/409 tratados inline). Tela documentada em `docs/UI-PAINEL-FUNCIONALIDADES.md` | Teste: tela documentada; toggle opera contra a API (pré-condições vieram na GF10 — o 400 com motivos canônicos aparece inline no item; sem pré-validação no front) — coberto por `FuncionalidadesPanel.test.tsx` e `OperationMapScreen.funcionalidades.test.tsx` |

### Fase 1 — Mecânica de branch

| # | Tarefa | Escopo | Aceite |
|---|--------|--------|--------|
| GF4 **[M]** | Branch `feat/<slug>` | Criar a branch a partir de `base_branch` ao iniciar a funcionalidade; gravar SHA; idempotente | Teste com repo git temporário: cria 1x; re-execução não duplica; aponta para HEAD da base |
| GF5 **[M]** ✅ | Promote com alvo na feat | **Implementada (task-p2-1164):** commits de integração `451d4a2f`→`f28dbd2d` em `motor-v3-work/integration-task-p2-1164` (merge final registrado pelo promote da própria tarefa). No motor-v3 o promote vive em `DeployConsumer.tryIntegrateOnVerified`/`IntegrateOnVerify` (`promoteTaskBranch` é o nome do motor-v2): tarefa com `funcionalidade_id` → merge na `feat/<slug>` sob lease `project:<slug>:integration:<feat-slug>`; sem funcionalidade → fluxo atual intocado | Teste: com feat, base não muda; sem feat, comportamento atual (testes existentes verdes) — coberto por `promotion-target`, `integrate-on-verify`, `deploy-consumer-feature-target`, `integration-lease`, `integrate-on-verify-feature` |
| GF6 **[M]** ✅ | Tarefa herda da feat | **Implementada (task-p2-1165):** commits `b1686294`→`21c5f785` (subtarefas 1–3). Decisão pura em `src/features/lineage-base.ts` (`resolveTaskLineageBase`); `GitWorktreePreparer` ganha `ensureFeatureLineageRef` (idempotente, ref local/origin), `syncFeatureLineageWithBase` (fonte `origin/feat/<slug>`, degradação para ref local sem exceção) e `lineageRef` na saída; consumidores alinhados (`SubtaskExecutionConsumer`, `MonitorResolutionConsumer`, `TestRecoveryConsumer`, `GitVerificationIntegrator`, `DeployRepository`/`DeployConsumer` no sync de integração, `DevelopmentExecutionRepository` expondo `funcionalidade_id`/slug). Tarefa sem funcionalidade: comportamento atual intocado | Teste de topologia: worktree de subtarefa enxerga commits das irmãs já integradas na feat — coberto por `gf6-topologia-branches.test.ts` (aceite: ancestridade das irmãs na integration branch e no worktree, sync com fast-forward e preservação de commits próprios, controle negativo sem vínculo), `feature-lineage-base`, `git-worktree-feature-lineage`, `feature-lineage-consumers`, `deploy-integration-branch-sync` |

> **Interação conhecida (GF5 × GF10/GF11) — resolvida:** até a GF10,
> `deploy_requests` de tarefas com funcionalidade ainda podiam drenar no **lote
> oportunista** — a GF5 altera apenas o alvo do merge de integração (feat em vez da
> base) e **não o caminho do batch**. Desde a GF10 (03/12, task-p2-1169), com
> `MOTOR_FEATURES_ENABLED` ligada a retenção por bloco está **ativa**: pedidos com
> funcionalidade ficam `aguardando_bloco` até autorização + bloco completo +
> `sync_state='ok'` + sha sincronizado (§5.1). Desde a GF11 (03/12, task-p2-1170)
> o bloco drenado vira **batch dedicado** com compose/promote/conclusão por bloco
> (§5.2). Com a flag desligada (default até o piloto) todo o caminho permanece
> byte a byte o fluxo oportunista histórico.

### Fase 2 — Varredura pós-deploy (D12)

| # | Tarefa | Escopo | Aceite |
|---|--------|--------|--------|
| GF7 **[P]** | `planFeatureSync` (pura) | Função pura: features (status, sync_state, last_synced_base_sha) + baseHead → lista a mergear; ignora `concluida`, `conflict` e já sincronizadas | Suíte unitária: nenhuma pendente, sha igual/diferente, conflict ignorado, concluida ignorada |
| GF8 **[M]** ✅ | Executor + hook pós-deploy | **Implementada (task-p2-1167):** subtarefa 1 (commit `a9bed565`) — executor `runFeatureSyncSweep` em `src/features/feature-sync-exec.ts`: plano GF7 por projeto, merge `base→feat` sob lease escopado (`featureIntegrationResourceKey`), sucesso → `last_synced_base_sha`+`sync_state='ok'`, conflito → `merge --abort` + `sync_state='conflict'` + alerta no chat da tarefa (dedup por funcionalidade+SHA da base; autofix GF14), falha por feature isolada, scratch nunca sobrevive, flag `MOTOR_FEATURES_ENABLED` via `createGovernanceFlagResolver`. Subtarefa 2 — hook no `DeployConsumer`: nos caminhos de SUCESSO confirmado de `receiveResult()` (após `completeBatch(true)` + `syncInterruptedIntegrations`/`cleanupWorktrees`) e `reconcile()` (sucesso terminal), chama `sweepFeaturesAfterDeploy(batchId, taskIds)`: projeto resolvido por `DeployRepository.batchProjectForFeatureSync` (mesma fonte `deploy_requests.repo_path`/cleanup + `projetos_captados.slug` + mapeamento container↔host `projeto_motor_config`), wrapper 100% try/catch (`feature_sync_sweep_completed/skipped/failed` estruturados, nunca propaga), failure path do deploy não varre, `completeBatch`/`deploy_requests`/`tarefas` intocados; `start.ts` injeta `{ pool }` (sem pool = skip estruturado, construtores legados intactos). Subtarefa 3 — alerta real no chat: `src/features/feature-sync-alert.ts` (`alertFeatureSyncConflict`) grava mensagem 'assistant' em `tarefa_chats` via `insertDeduplicatedChatMessage` (padrão tarefa 1043) com âncora `feature-sync-conflict:<func>:<shaBase>` — reexecução do mesmo conflito não duplica, deploy novo (sha muda) gera mensagem nova; texto com slug, arquivos em conflito, SHA da base × SHA da feat e aviso de que o autofix chega na GF14; hook usa a primeira tarefa do lote como contexto e mantém o eco estruturado `feature_sync_conflict`; falha do alerta (DB) é logada e nunca propaga à varredura nem ao deploy; nenhum evento de catálogo (GF13) nem tarefa de correção (GF14) | Teste com repo temporário: merge limpo atualiza sha; conflito aborta limpo e marca; falha no meio não suja repo; deploy segue `deployed` — coberto por `feature-sync-exec` (executor) e `deploy-consumer-feature-sweep` (hook: spy 1x em receiveResult/reconcile, failed/reagendamento não disparam, throw isolado no log, e2e git real via hook com conflito/falha injetada); suítes de regressão `deploy-consumer-*`, `integrate-on-verify`, `deploy-integration-branch-sync` verdes; subtarefa 3 coberta por `feature-sync-alert.test.ts` (12 casos: 1 mensagem com slug/arquivos/SHAs, dedup por âncora, baseSha novo soma, INSERT injetado não altera `sync_state` nem derruba varredura/deploy, sem tarefa de correção/evento de catálogo — incl. e2e git real via hook) |
| GF9 ✅ | Reconciliador de boot | **Implementada (task-p2-1168):** subtarefas 1–2 — `FeatureSyncReconciler` em `motor-v3/src/features/feature-sync-reconciler.ts`: gate `MOTOR_FEATURES_ENABLED` antes de qualquer SELECT/git/lease, candidatos por projeto (`em_andamento` + `projeto_motor_config` via LEFT JOIN agregado, determinístico sob `ONLY_FULL_GROUP_BY`), claim não-bloqueante `project:<slug>:feature-sync-reconciler` (lease TTL 30s, holder próprio, release em `finally`), reexecução de `runFeatureSyncSweep` (GF8) com falhas `lease_indisponivel` reclassificadas para `skipped_active_sweep`, isolamento por projeto, guarda `inFlight` (sem sobreposição intra-processo) e `reconcile()` com barreira final — nunca lança. Subtarefa 3 — costura em `motor-v3/src/start.ts`: `new FeatureSyncReconciler(pool, { intervalMs: MOTOR_FEATURE_SYNC_RECONCILER_INTERVAL_MS \|\| 300000 })`, `await reconcile()` único no boot (adjacente a/antes do ciclo de órfãos de deploy, cobrindo a instância anterior) com log estruturado `feature_sync_boot_reconcile` (projects/planned/synced/conflicts/failures, sem throw) + `start()` no ciclo periódico + `stop()` na sequência dos demais reconciliadores em `stopDurableServices`. Flag desligada = no-op byte a byte igual ao atual | Teste: crash simulado no meio → boot completa sem duplicar merge — coberto por `feature-sync-reconciler.test.ts` (20 casos: gate de flag com zero pool.query/lease/sweep, candidatos, claim ocupado → `lease_ativo`, swept com contagens, release em finally mesmo com sweep lançando, reclassificação `lease_indisponivel`, throw em um projeto não impede os demais, `reconcile()` nunca lança com SQL quebrado, guarda `inFlight`, start/stop idempotentes, intervalMs configurável, tick periódico com pool quebrado sem unhandled rejection) e `feature-sync-reconciler-crash-boot.test.ts` (e2e git real: crash após push da 1ª de 2 features → reconcile de boot completa sem duplicar merges e ciclo seguinte idempotente; push OK com UPDATE perdido → apenas reconcilia registro, zero merge novo; varredura ativa concorrente → `skipped_active_sweep` sem merge, lease órfão expirado → exatamente 1 merge); regressões `feature-sync-exec/plan/alert`, `deploy-consumer-feature-sweep/target`, `integrate-on-verify*`, `gf6-topologia-branches` verdes |

### Fase 3 — Deploy por bloco

| # | Tarefa | Escopo | Aceite |
|---|--------|--------|--------|
| GF10 **[M]** **[P-parcial]** ✅ | Retenção + pré-condições | **Implementada (task-p2-1169):** commits `5a37023f`→`e16682d0` em `motor-v3-work/integration-task-p2-1169` (subtarefas 1–4, 03/12). Subtarefa 1 — migration `0113_deploy_requests_aguardando_bloco.sql` adiciona o valor de ENUM `aguardando_bloco` em `deploy_requests.status` (aditivo; `schema.ts` alinhado; down exige transicionar linhas retidas sob STRICT). Subtarefa 2 — policy pura `evaluateBlockDrain` + `MOTIVO_BLOCO_ROTULOS` em `motor-v3/src/deploy/DeployDrainPolicy.ts` (motivos `autorizacao_pendente`/`bloco_incompleto`/`sync_conflict`/`base_dessincronizada`; avulso e bloco `concluida` drenam). Subtarefa 3 — integração em `DeployRepository`: `reconcileBlockRetention` na transação de `enqueuePendingDispatches` (pending↔`aguardando_bloco`, motivos em `last_error`; §5.1), guarda `applyBlockClaimGuard` no `claimBatch` (all-or-nothing), `funcionalidade_id` persistido no `acceptRequest`, `resolveBaseHeadForDeploy` (`feature-sync-exec`), `flagResolver` injetado no `start.ts`, `aguardando_bloco` somado às queries de pedido em voo (finalizer, stale-commit, unblocked-consumer, coordinator). Subtarefa 4 — toggle da API valida ao **autorizar** (`api/deploy-bloco-motivos.ts`: espelho fiel da política + motivo próprio `base_head_indisponivel` fail-closed; **400** com motivos canônicos sem gravar; revogar nunca valida; `FuncionalidadesPanel` exibe o 400 inline) | Testes da policy (pura): `motor-v3/test/deploy-block-drain-policy.test.ts` (17 casos — bloco incompleto retido `aguardando_bloco`, completo+autorizado+sincronizado drena, sem funcionalidade = lote atual, irmã cancelled excluída, motivos múltiplos em ordem canônica, pureza); integração: `motor-v3/test/deploy-block-retention.test.ts` (12 casos — funcionalidade_id no aceite, transições com liberação no mesmo ciclo, flag off byte-identical, guarda de profundidade all-or-nothing); API: `api/__tests__/deploy-bloco-paridade.spec.ts` (tabela de motivos motor×API, parse da flag) e `api/__tests__/gerenteagentes.controller.funcionalidades.spec.ts` (11 casos novos GF10 — 400 por motivo, todos os motivos simultâneos, tudo verde autoriza, revogação não valida, flag off/ausente = GF2, bloco concluído autoriza, controller propaga o 400 ao painel); dependência de flag: `MOTOR_FEATURES_ENABLED` (default desligado até o piloto D11; desligada = zero efeito) |
| GF11 **[M]** ✅ | Deploy do bloco | **Implementada (task-p2-1170, subtarefas 2–6; commits `28482a12`→`c0e38b2d` em `motor-v3-work/integration-task-p2-1170`, 03/12):** Subtarefa 2 — claim dedicado: `claimBatch` forma lote **apenas com os pedidos da funcionalidade do pedido pendente mais antigo** quando a guarda `applyBlockClaimGuard` (GF10) está ativa (`blockAware`), INSERTando `deploy_batches` com `funcionalidade_id`; avulsos/outras feats seguem `pending` (re-disparo no ciclo seguinte). Subtarefa 3 — compose: `blockComposeFeatureSlug` (fail-closed: vínculo sem registro lança) + `composeBlockBatch` no `DeployConsumer` — fetch melhor esforço de `origin/feat/<slug>` (degrada p/ ref local), contenção fail-closed (`requested_commit` ancestral da feat, `block_batch_missing_commit`), sync da base, worktree destacado, **UM** `merge --no-ff feat/<slug>` → merge commit M (dois pais), conflito → `merge --abort` + `block_batch_merge_conflict` + falha do lote (nunca isola membro), `npm ci` do workspace do gate; `setBatchPrepared(expected_commit=M)`. Subtarefa 4 — promote: `promoteBlockMerge` — **sem segundo merge** (M já é o merge `feat→base` validado pelo gate): 1º pai de M == `origin/<base>` → ref local da base → M + UM push `HEAD:<base>`; M já contido → idempotente; base avançada → `deferBatchForDrain` (pedidos a `pending` + lock liberado) + `requeueForDeployRetry` (backoff) + `block_promote_stale_base` (nenhum push); serialização por `motor_deploy_lock` + drenagem (sem lease da feat); `recordBatchMergeCommit(batchId, M)` no `task_runtime_facts` (rollback `git revert -m 1 M`). Subtarefa 5 — conclusão atômica: `completeFeatureBlock` na MESMA transação de `completeBatch` (sucesso) — funcionalidade → `concluida` (condicionada a `em_andamento`; nada mais da entidade tocado — `deploy_autorizado`/`sync_state`/branch preservados, §4), batch/requests `succeeded`, `TASK_DEPLOYED` por membro, `TASK_RESUME_REQUESTED` aos dependentes, eco `feature_block_completed` só após commit; caminho de falha jamais conclui (GF12). Subtarefa 6 — e2e `gf11-block-deploy-e2e` (git real + pool stateful, 4 cenários: fluxo completo claim→compose→gate→promote→conclusão→`deployed`; base avançada → adiamento sem push, requests a `pending`, dispatch reenfileirado, funcionalidade intocada; conflito → abort limpo, lote falha com bloqueios por membro, base nunca publicada *(pós-GF12, task-p2-1171: este cenário virou falha DEFINITIVA do bloco — bloqueio da funcionalidade sem bloqueio por membro; suíte ajustada, ver linha GF12)*; flag desligada → lote oportunista sem vínculo e zero queries de bloco) | Integração: bloco vira 1 merge commit (`revert -m 1` único remove o bloco inteiro da base; M gravado em `task_runtime_facts.merge_commit_sha`) — coberto por `deploy-block-claim-batch`, `deploy-consumer-block-compose`, `deploy-consumer-block-promote` + `-git`, `deploy-repository-block-completion` e `gf11-block-deploy-e2e`; tarefas do bloco ficam `deployed` (status derivado via `TASK_DEPLOYED`); funcionalidade → `concluida` (sai da varredura GF7/GF8 — `planFeatureSync` ignora `concluida`) |
| GF12 ✅ | Falha de deploy (§8.2) | **Implementada (task-p2-1171, subtarefas 1–6; commits `0bef6a8e`→`f65fa2f4`, 04/12):** Subtarefa 1 — migration `0115_bloqueios_tarefa_nullable_gf12.sql`: `bloqueios.tarefa_id` passa a admitir NULL + índice `bloqueios_funcionalidade_active_idx` (nenhuma coluna nova — `funcionalidade_id` desde a GF1/0112; `schema.ts` alinhado; down documentado e comprovado). Subtarefa 2 — classificador puro `classificarFalhaDeployBloco` em `motor-v3/src/deploy/block-failure.ts`: classes `codigo`/`infraestrutura`, block_reasons `feature_deploy_failed_code`/`feature_deploy_failed_infra`, precedência código>infra, **default conservador `infraestrutura`** (diagnóstico indeterminado nunca gera tarefa), marcadores `deployfix-<batchId>` e âncora de alerta `markerAlertaFalhaDeployBloco`. Subtarefa 3 — `DeployRepository.failBlockBatchAtomically` na MESMA transação de `completeBatch` (falha, lote vinculado): revogação condicionada de `deploy_autorizado`, UM bloqueio da funcionalidade (`tarefa_id`/`subtarefa_id` NULL), tarefas permanecem `completed` (TASK_BLOCKED por membro suprimido), requests → `pending`/`batch_id=NULL` → retenção GF10 (`aguardando_bloco`), tarefa de correção só para código (idempotente, briefing com diagnóstico + M + fix-forward, TASK_CREATED/TASK_RESUME_REQUESTED), alerta dedup por membro, eco `feature_deploy_failed_*` pós-commit; avulso byte a byte. Subtarefa 4 — `DeployConsumer`: gate de lote vinculado **nunca isola membros** (`{ isolated: false }` antes da atribuição) + `composeDeployResultReason` anexa diagnóstico/output ao reason. Subtarefa 5 — API: re-autorização resolve bloqueios de bloco (`bloqueios_resolvidos`) + exposição `bloqueios_ativos`/`bloqueios_funcionalidade_ativos` (§5.2). Subtarefa 6 — e2e de 4 cenários + ajuste do INSERT da tarefa de correção (placeholders) achado no e2e | Testes: `block-failure-classifier` (tabela de marcadores, precedência, default conservador, pureza), `deploy-repository-block-failure-gf12` (386 linhas: revogação + bloqueio funcionalidade + pending + tarefa código / infra SEM tarefa, avulso byte a byte, rollback → sem eco), `deploy-consumer-block-failure-gf12` (gate não isola lote vinculado, reason com diagnóstico), **`gf12-block-deploy-failure-e2e`** (git real + pool stateful, 4 cenários: A código → revogação+bloqueio+tarefa+retenção e re-autorização re-dispatcha e conclui fix-forward sem revert; B infra → bloqueio+alerta sem tarefa, base mantém merge; C transitória → defer+requeue, funcionalidade intocada; D avulso/flag off → bloqueios por tarefa byte a byte), `bloqueios-tarefa-nullable-gf12` (apply/revert da 0115 + leituras seguras com NULL), `funcionalidades-crud` + `gerenteagentes.service.motor-detail.spec` (API); ajustes GF11 (semântica de conflito do lote vinculado mudou de bloqueio-por-membro para falha definitiva): `gf11-block-deploy-e2e`, `deploy-repository-block-completion`, `deploy-consumer-block-promote` |

### Fase 4 — Autofix e catálogo (§8)

> **Fronteira com a GF12 (entregue 04/12):** a GF12 implementou as reações de falha de
> deploy do bloco (§8.2) por chamada direta no motor, porque catálogo e flags ainda não
> existiam. A GF13 registrou `feature_deploy_failed_*` no catálogo envelopando a chamada
> direta, sem mudança de semântica (**implementada 04/12, task-p2-1172**); GF14/GF15 tratam
> dos autofix de conflito (§8.1) e de deploy por código em catálogo, respectivamente —
> `feature_fix_exhausted` está seedado na 0117 sem emitter até lá.

| # | Tarefa | Escopo | Aceite |
|---|--------|--------|--------|
| GF13 ✅ | Seed do catálogo + flags | **Implementada (task-p2-1172, subtarefas 1–5; commits `61bff3ad`→`39d8b9aa`, 04/12):** Subtarefa 1 — seed migration `0117_gf13_catalogo_eventos_feature.sql` (a análise reservava 0116, já publicado pela GF17/task-p2-1176 — decisão registrada no cabeçalho do arquivo): INSERT puro sem DDL; 4 eventos §8.3 em `motor_events` (category 'erro', scope 'projeto' — o enum não tem 'funcionalidade' e estendê-lo seria DDL; prioridades 62–65, livres após a 0106), 1 padrão `exact`/`code` por evento, 4 primitivas em `motor_primitives`, 4 ações compostas em `motor_actions` (primitiva canônica + eco `log`; `on_partial_failure='continue'`, não-terminal), 10 reações em `motor_reactions` na ordem exata do §8.3 (occurrence 1→2→3; `params_json.flag` documenta a flag governante) e as 2 flags em `motor_configuracoes` via INSERT IGNORE (nunca sobrescreve valor existente) com **default desligado ('0')**. Subtarefa 2 — primitivas canônicas em `motor-v3/src/primitives/feature.ts` (`createFeaturePrimitives`; instâncias `featureRevokeAuthorization`/`featureCreateFixTask`/`featureBlock`/`chatNotify` registradas no índice `FEATURE_PRIMITIVES`; `PrimitiveResult` ganha campo `message` aditivo para a causa registrada no `on_partial_failure`): espelho da semântica GF8/GF12 — revogação condicionada (`deploy_autorizado=1` como condição; reentrega → 0 rows), tarefa de correção idempotente por `external_id=deployfix-<batchId>` com TASK_CREATED/TASK_RESUME_REQUESTED apenas no INSERT real e classe infraestrutura nunca gera tarefa, bloqueio com `funcionalidade_id`+`tarefa_id` NULL (0115) dedup por `block_command`, chat via `insertDeduplicatedChatMessage` com as âncoras existentes. Subtarefa 3 — emitter `emitFeatureEvent` (`motor-v3/src/features/feature-event-emitter.ts`): gate de flag **antes de qualquer query de catálogo** (`feature_sync_conflict`/`feature_deploy_failed_code` → `MOTOR_FEATURES_AUTOFIX_ENABLED`, constante nova exportada por `feature-provision.ts`; `feature_deploy_failed_infra`/`feature_fix_exhausted` → `MOTOR_FEATURES_ENABLED`; desligada/ausente/ilegível ou evento sem flag mapeada = no-op imediato sem query), modelo **ordenado** occurrence 1→2→3 (não o progressivo do `EventClassifier` — preserva a cascata entregue da GF12), respeita `condition`/`version`/`active` das reações, **nunca lança** para o chamador (resultados/eco `feature_event_emitted`/`feature_event_skipped`/`feature_event_failed`); reusa `CatalogLoader`/`ActionExecutor`/`RuleEvaluator`/`createGovernanceFlagResolver`. Subtarefa 4 — wiring nos pontos já preparados (emissor injetável p/ teste): `DeployConsumer` — hook de conflito da varredura GF8, após eco e alerta existentes → `feature_sync_conflict`; `DeployRepository.completeBatch` — caminho de falha de lote vinculado, estritamente pós-commit → `blockFailure.blockReason` (`feature_deploy_failed_code`/`feature_deploy_failed_infra`); efeitos diretos GF8/GF12 intocados e, com a flag ligada, **zero duplicação** (primitivas idempotentes + mesmas âncoras/`external_id`); `feature_fix_exhausted` **sem emissor** (seed-only — ponto de esgotamento é decisão GF14/GF15). Subtarefa 5 — aceite do catálogo contra o seed real aplicado em MySQL | Teste do catálogo: eventos classificam e disparam ações na ordem; flags desligadas = zero efeito — coberto por `primitives-feature-gf13` (22 casos: idempotência e semântica de cada primitiva, paridade com a chamada direta da GF12), `feature-event-emitter` (25: gate de flag antes de query, evento sem flag = zero query, ordem 1→2→3, reação inativa/condição falsa pulada sem quebrar a ordem, falha de catálogo/SQL nunca lança), `gf13-feature-event-wiring-e2e` (9: hooks reais `DeployConsumer`/`DeployRepository`, emissão pós-commit, flag desligada = no-op byte a byte, sem duplicação com flag ligada, GF8/GF12 intactos), `feature-catalog-gf13` (MySQL real scratch: 0117 é seed puro, catálogo carregado pelo `CatalogLoader` real — 4 eventos/10 reações na ordem exata —, reexecução idempotente, e cada evento classifica e dispara as ações na ordem com resolver real lendo `motor_configuracoes`) e `feature-flags-inert-gf13` (default '0' do seed: `flag_desativada` com o SELECT da flag como única query vista — zero query de catálogo, zero efeito colateral) — as duas últimas seguem o padrão `mysql-regression-support` do projeto e exigem `MOTOR_MYSQL_*`; regressões `feature-sync-exec`, `feature-sync-alert`, `deploy-consumer-feature-sweep`, `deploy-repository-block-failure-gf12`, `deploy-consumer-block-failure-gf12`, `gf12-block-deploy-failure-e2e`, `gf11-block-deploy-e2e`, `rollout-policy`, `governed-failure-handler` |
| GF14 | Autofix de conflito (§8.1) | Criação automática de tarefa de correção na feat (máx. 1 aberta) com briefing: arquivos, lado base, lado feat, SHAs; resolução validada por gate + revisão do analista | Teste: conflito gera 1 tarefa com briefing completo; conflito adicional com tarefa aberta não duplica |
| GF15 | Autofix de deploy por código | Mesma mecânica da GF14 com diagnóstico do deploy no briefing | Teste análogo |

### Fase 5 — Complementos

| # | Tarefa | Escopo | Aceite |
|---|--------|--------|--------|
| GF16 | Contexto no prompt do analista | Análise de tarefa com funcionalidade recebe: descrição do bloco, tarefas irmãs, estado da feat | Snapshot do prompt cita o contexto |
| GF17 **[M]** ✅ | Ambiente de testes (§7) | **Implementada (task-p2-1176; subtarefas 1–6 e validação 7):** plano puro `ambiente-teste-plan.ts` (pares de portas 3200–3299 saltando `RESERVADAS_PROD` + portas já usadas, slug sanitizado, teto `MAX_ATIVOS`; commits `20a40357`/`5fbdd8bd`) → script host `scripts/ambiente-teste.sh` + `scripts/lib/http-wait.sh` (`8d147042`): worktree destacado no SHA da feat sob `AMBIENTE_TESTE_ROOT` (recusa raiz dentro do checkout), `.env` copiado por interpolação, `docker compose -p biblioteca-test-<slug> build/up` com healthchecks (API `/api/auth/me`<500, front `/health`==ok); serviço/remoto `ambiente-teste-exec.ts` (`46770821`): claim transacional `FOR UPDATE` (flag→`em_andamento`→sem ambiente em voo→`feat/<slug>` resolvível→portas livres→grava `subindo`+portas+projeto+commit), SSH no mesmo túnel do deploy, `GET`/reconciliador consolidam lendo `/tmp/biblioteca-global-amb-<slug>-{up,down}.status` (subindo→ativo+url; `failed:*`→erro com tail do log em `progresso`); reconciliador `ambiente-teste-reconciler.ts` (`26285c95`): carencia ao concluir (`GRACE_DAYS`), vida máxima (`MAX_AGE_DAYS`), órfãos (`OP_TIMEOUT`), no-op estruturado com flag off; rotas HTTP (`7e8635f4`): POST/GET/DELETE `/api/motor/funcionalidade/:id/ambiente` (400/motivos canônicos, 404 só inexistente/sem-ambiente). **Validação ponta a ponta (subtarefa 7):** e2e `gf17-ambiente-teste-e2e.test.ts` (git real + script real + stubs stateful docker/ss/curl + pool stateful + reconciliador real) — subida→ativo+url, derrubada manual, `concluida→carência→teardown`, e snapshot **produção intocada** (comandos docker exclusivamente `biblioteca-test-*`, zero referência a portas/estado blue/green); staging real na ServerIA (repo/MySQL scratch): front HTTP 200, API 401, `docker ps` (18) e `blue-green-state` (`active=blue`) idênticos antes/depois, sem restart do blue, teardown remove containers+volumes+worktree e libera portas. Duas correções achadas na validação: (a) `npm ci` do worktree → guarda `command -v npm` (ServerIA não tem node; build das imagens é o gate); (b) whitelist de env do compose gerado → espelhado o conjunto REQUIRED do `compose.biblioteca.yaml` de produção (PSP_*, TENANT_INGEST_TOKEN, VITRINE_*), sem o qual a API não bootava | Sobe/derruba sem tocar blue/green — coberto por `ambiente-teste-plan` (25), `ambiente-teste-script`, `funcionalidades-ambiente-teste-gf17`, `ambiente-teste-e2e`, `ambiente-teste-reconciler` (28) e `gf17-ambiente-teste-e2e` (e2e ciclo completo) + evidência real de staging 04/12 |

### Ordem, paralelismo e piloto

- **Conjunto mínimo do piloto [M]:** GF1 → GF2 → GF4 → GF5 → GF6 → GF7 → GF8 → GF10 → GF11.
- Sequência completa: mínimo, depois GF12 → GF9 → GF13 → GF14 → GF15 → GF3 → GF16 → GF17. *(status real 04/12: GF1–GF13 + GF17 entregues — GF9/GF3 anteciparam na prática e GF17/GF13 vieram antes das GF14–GF16; faltam GF14–GF16.)*
- **Paralelizáveis (DEV local):** GF7 (pura) e a policy da GF10; GF3 (UI) liberada após GF2.
- **As tarefas GF rodam no fluxo ATUAL** (avulsas, lote oportunista). O mecanismo de
  blocos só passa a ser usado no piloto: a funcionalidade "Revisão do Analista"
  (T1–T12) será criada pelo Alexandre (D10) após GF11 estar em produção.
- Flags: tudo atrás de `MOTOR_FEATURES_ENABLED` (default desligado até o piloto);
  autofix atrás de `MOTOR_FEATURES_AUTOFIX_ENABLED`.

## 10. Riscos e mitigação

| Risco | Mitigação |
|-------|-----------|
| Branch longa conflita com a base | Varredura a cada deploy (D12): divergência só existe entre deploys, e é resolvida no evento que a cria |
| Duas funcionalidades no mesmo arquivo | Conflito aparece na varredura pós-deploy do primeiro bloco (alerta imediato, `sync_state='conflict'`), antes de virar problema no deploy do segundo |
| Varredura quebrar deploy que a disparou | Impossível por construção: varredura roda após sucesso confirmado, em transações separadas, falha só marca a funcionalidade |
| Bloco segurado para sempre (esquecimento) | Alerta no chat quando funcionalidade ficar pronta (todas as tarefas completed) sem autorização por N dias |
| Mudar alvo do promote quebra fluxo atual | Tarefas sem funcionalidade mantêm alvo `base`; mudança só quando `funcionalidade_id` existe |
| Ambiente de testes consumir recurso do host | G7 por último, com teardown automático e limite de ambientes simultâneos |
