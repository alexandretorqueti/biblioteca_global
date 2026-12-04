# Funcionalidade — entidade, branch por funcionalidade e deploy por bloco

> Status: **MÉTODO ATIVO — GF1–GF10 + GF11 implementadas** (conjunto mínimo do piloto [M] completo; GF12/GF13/GF14 seguem pendentes — ver §8)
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
> Atualização (03/12, task-p2-1170): **GF11 implementada** — deploy do bloco como 1 item de lote dedicado: merge único `feat/<slug> → base` com `--no-ff` (`composeBlockBatch`), promote do merge M sem segundo merge (`promoteBlockMerge`), conclusão atômica da funcionalidade na transação do lote (funcionalidade → `concluida`, eventos `TASK_DEPLOYED`); ver §5.2 e status por etapa no §9. **Revogação/bloqueio de falha de deploy (GF12, §8.2) e autofix de conflito/deploy (GF13/GF14, §8/§8.1) seguem pendentes.**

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
  classificação código/infra são **GF12** (pendente, §8.2); autofix é **GF13/GF14**
  (pendentes, §8/§8.1). Lote sem vínculo = no-op byte a byte.
- **Testes:** `deploy-block-claim-batch` (claim dedicado), `deploy-consumer-block-compose`
  (compose --no-ff, contenção, conflito), `deploy-consumer-block-promote` +
  `deploy-consumer-block-promote-git` (promote idempotente/stale-base/push único),
  `deploy-repository-block-completion` (conclusão atômica), e a e2e `gf11-block-deploy-e2e`
  (git real + pool stateful): fluxo completo claim→compose→gate→promote→conclusão→
  `deployed`, base avançada (adiamento sem push + requeue + pump reenfileira), conflito
  (abort limpo, lote falha com bloqueios, funcionalidade intocada) e flag desligada
  (oportunista byte a byte, zero queries de bloco).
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
  `funcionalidade_id` — o map legado `subtasks[].blockInfo` não muda. Follow-up
  documentado (não bloqueia GF12): badge/coluna visual consumindo esses campos em
  `FuncionalidadesPanel.tsx`.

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

## 7. Ambiente de testes por funcionalidade (fase futura, já provisionada no desenho)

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

## 8. Gestão de falhas — conflito de merge e deploy falho (PROPOSTA, aguardando confirmação)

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

### 8.2 Falha no deploy do bloco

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

### 8.3 Catálogo — novos eventos/reações

| Evento | Reações (occurrence) | Flag |
|---|---|---|
| `feature_sync_conflict` | 1 → `feature_create_fix_task` · 2 → `chat_notify` | `MOTOR_FEATURES_AUTOFIX_ENABLED` |
| `feature_deploy_failed_code` | 1 → `feature_revoke_authorization` · 2 → `feature_create_fix_task` · 3 → `chat_notify` | idem |
| `feature_deploy_failed_infra` | 1 → `feature_revoke_authorization` · 2 → `feature_block` · 3 → `chat_notify` | `MOTOR_FEATURES_ENABLED` |
| `feature_fix_exhausted` | 1 → `feature_block` (bloqueios + `funcionalidade_id`) · 2 → `chat_notify` (decisão humana) | `MOTOR_FEATURES_ENABLED` |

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
| GF11 **[M]** ✅ | Deploy do bloco | **Implementada (task-p2-1170, subtarefas 2–6; commits `28482a12`→`c0e38b2d` em `motor-v3-work/integration-task-p2-1170`, 03/12):** Subtarefa 2 — claim dedicado: `claimBatch` forma lote **apenas com os pedidos da funcionalidade do pedido pendente mais antigo** quando a guarda `applyBlockClaimGuard` (GF10) está ativa (`blockAware`), INSERTando `deploy_batches` com `funcionalidade_id`; avulsos/outras feats seguem `pending` (re-disparo no ciclo seguinte). Subtarefa 3 — compose: `blockComposeFeatureSlug` (fail-closed: vínculo sem registro lança) + `composeBlockBatch` no `DeployConsumer` — fetch melhor esforço de `origin/feat/<slug>` (degrada p/ ref local), contenção fail-closed (`requested_commit` ancestral da feat, `block_batch_missing_commit`), sync da base, worktree destacado, **UM** `merge --no-ff feat/<slug>` → merge commit M (dois pais), conflito → `merge --abort` + `block_batch_merge_conflict` + falha do lote (nunca isola membro), `npm ci` do workspace do gate; `setBatchPrepared(expected_commit=M)`. Subtarefa 4 — promote: `promoteBlockMerge` — **sem segundo merge** (M já é o merge `feat→base` validado pelo gate): 1º pai de M == `origin/<base>` → ref local da base → M + UM push `HEAD:<base>`; M já contido → idempotente; base avançada → `deferBatchForDrain` (pedidos a `pending` + lock liberado) + `requeueForDeployRetry` (backoff) + `block_promote_stale_base` (nenhum push); serialização por `motor_deploy_lock` + drenagem (sem lease da feat); `recordBatchMergeCommit(batchId, M)` no `task_runtime_facts` (rollback `git revert -m 1 M`). Subtarefa 5 — conclusão atômica: `completeFeatureBlock` na MESMA transação de `completeBatch` (sucesso) — funcionalidade → `concluida` (condicionada a `em_andamento`; nada mais da entidade tocado — `deploy_autorizado`/`sync_state`/branch preservados, §4), batch/requests `succeeded`, `TASK_DEPLOYED` por membro, `TASK_RESUME_REQUESTED` aos dependentes, eco `feature_block_completed` só após commit; caminho de falha jamais conclui (GF12). Subtarefa 6 — e2e `gf11-block-deploy-e2e` (git real + pool stateful, 4 cenários: fluxo completo claim→compose→gate→promote→conclusão→`deployed`; base avançada → adiamento sem push, requests a `pending`, dispatch reenfileirado, funcionalidade intocada; conflito → abort limpo, lote falha com bloqueios por membro, base nunca publicada; flag desligada → lote oportunista sem vínculo e zero queries de bloco) | Integração: bloco vira 1 merge commit (`revert -m 1` único remove o bloco inteiro da base; M gravado em `task_runtime_facts.merge_commit_sha`) — coberto por `deploy-block-claim-batch`, `deploy-consumer-block-compose`, `deploy-consumer-block-promote` + `-git`, `deploy-repository-block-completion` e `gf11-block-deploy-e2e`; tarefas do bloco ficam `deployed` (status derivado via `TASK_DEPLOYED`); funcionalidade → `concluida` (sai da varredura GF7/GF8 — `planFeatureSync` ignora `concluida`) |
| GF12 | Falha de deploy (§8.2) | Definitiva: revoga `deploy_autorizado` + `bloqueios.funcionalidade_id` (tarefas seguem completed) + classificação código/infra | Teste: falha código → flag revogada + bloqueio na funcionalidade, tarefas intactas; infra → bloqueio sem tarefa de correção |

### Fase 4 — Autofix e catálogo (§8)

| # | Tarefa | Escopo | Aceite |
|---|--------|--------|--------|
| GF13 | Seed do catálogo | Eventos/reações §8.3 + flags `MOTOR_FEATURES_ENABLED` / `MOTOR_FEATURES_AUTOFIX_ENABLED` (seed migration + flagResolver nos pontos) | Teste do catálogo: eventos classificam e disparam ações na ordem; flags desligadas = zero efeito |
| GF14 | Autofix de conflito (§8.1) | Criação automática de tarefa de correção na feat (máx. 1 aberta) com briefing: arquivos, lado base, lado feat, SHAs; resolução validada por gate + revisão do analista | Teste: conflito gera 1 tarefa com briefing completo; conflito adicional com tarefa aberta não duplica |
| GF15 | Autofix de deploy por código | Mesma mecânica da GF14 com diagnóstico do deploy no briefing | Teste análogo |

### Fase 5 — Complementos

| # | Tarefa | Escopo | Aceite |
|---|--------|--------|--------|
| GF16 | Contexto no prompt do analista | Análise de tarefa com funcionalidade recebe: descrição do bloco, tarefas irmãs, estado da feat | Snapshot do prompt cita o contexto |
| GF17 | Ambiente de testes (§7) | Compose project dedicado sob demanda + URL + teardown ao concluir | Sobe/derruba sem tocar blue/green |

### Ordem, paralelismo e piloto

- **Conjunto mínimo do piloto [M]:** GF1 → GF2 → GF4 → GF5 → GF6 → GF7 → GF8 → GF10 → GF11.
- Sequência completa: mínimo, depois GF12 → GF9 → GF13 → GF14 → GF15 → GF3 → GF16 → GF17.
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
