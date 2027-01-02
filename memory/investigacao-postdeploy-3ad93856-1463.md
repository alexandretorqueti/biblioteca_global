# Investigação pós-deploy 3ad93856 / Subtarefa 2821 — segunda sessão concorrente do mesmo commit no batch `deploy-e547d365`

**Data:** 2027-01-02 · **Agente:** programador-senior (sessão dev) · **Modo:** diagnóstico somente-leitura (`::NO_CHANGES::`)
**Base lida:** `/data/workspace/projects/codigofonte/biblioteca-global` (somente leitura) via worktree autorizado.

## 1. Escopo e método

Determinar qual ramo permitiu a criação da 2ª sessão de verificação pós-deploy (`…qwen4-35b-a3b-cpu…`, criada ~12:08:50Z) com a 1ª (`…qwen3.8-flash-next-q8-…-bpostdeploy-retry-scan-deploy-e547d365-…-1`, viva 11:51:10Z→14:07:12Z) ainda ativa, para o MESMO commit `expected_commit=8b09e09cdcc6d0e93353183e6ad0a588276cd393`.

Método (sem alterar código nem dados):
- Código-fonte no worktree: `motor-v3/src/monitor/PostDeployVerifier.ts` (gate "Gate de reutilização de sessão por commit", L~2479; retomada L2239–2242; ramos create_new/hold/resgate L2556/L2576; retry-scan executionId em L4985), `src/shared/postDeployCommitSessionLookup.ts` (matriz pura + SQL cross-batch), `src/primitives/session.ts` (`buildMonitorSessionKey`: `analysis-monitor-{modelo}-{taskId}-b{blockerRef}`, hash SHA-256(12) quando excede teto), `src/shared/postDeploySessionProbe.ts` (alive/done/dead/**unknown**, nunca crema por erro transitório).
- Banco alvo `host.docker.internal:3308/projeto_640` via script node temporário `/tmp/q1463.js` usando mysql2 da base e credenciais do `.env` apenas como env vars (valores jamais impressos). Log bruto das queries: **`/tmp/db-q1463.log`**. Schemas confirmados antes das queries (`SHOW COLUMNS`).
- Logs do container ativo na janela 11:51Z–12:09Z: **irrecuperáveis** — o container citado no finding (`biblioteca-blue-api-1`) foi substituído pela stack green (`biblioteca-green-api-1`, criado 2027-01-02T05:59Z); tentativa de acesso ao console OpenClaw (:6280) esbarrou em UNAUTHORIZED sem token válido. A conclusão apoia-se em oplog + banco + código vigente.

## 2. Evidências de produção

### 2.1 Linha de verificação (`motor_postdeploy_verifications`)
Para o commit do batch existe **uma única linha**: id **962**, status `incongruent`, retry_count=1, com verdict_json preenchido. Observação decisiva sobre a chave persistida nela: `monitor_session_key = analysis-monitor-**qwen4**-35b-a3b-cpu-postdeploy-**e7252fef-1359-high**-…-b**postdeploy-refazer-deploy-e547d365**-…-1` — ou seja, a key grava o slug do modelo corrente, taskId/batchId de OUTRA tarefa (task-p2-1359 / lote postdeploy-e7252fef) e um blockerRef "refazer". Coluna inexistente no schema real: `primary_task_id`. Campos relevantes presentes: batch_id, status, verdict_json, retry_count, monitor_session_key, claim_execution_id, intent_lease_expires_at, session_key_expected, heartbeat_at, lane_defer_*, budget_extends.

### 2.2 Timeline em `motor_operation_log` (coluna real é `tarefa_id`; log bruto `/tmp/db-q1463.log`)
| UTC | Evento | Observação |
|---|---|---|
| 11:47:06Z | `postdeploy_commit_session_create_new` | primeira rodada cria sessão inicial |
| ~11:47:2x Z | `postdeploy_manual_refazer` ×3 | pedidos manuais de refazer veredicto |
| até ~12:08Z | dezenas de `postdeploy_lane_full` skipped | fila saturada; nada novo roda |
| **12:08:43/44Z** | **`postdeploy_session_died` ×2** | sondas marcam sessões anteriores como mortas/dead |
| **12:08:46Z** | **`create_new` id 754011** — ramo exato da 2ª sessão (~12:08:50Z) | result_json = `{reason:"nenhuma sessão pós-deploy anterior com chave válida encontrada para o commit", probeReason:"sem_candidato", candidateBatchId:null, newSessionCreated:true, fallbackToCreateNew:false}` |

### 2.3 Controle positivo (mesma janela)
Registro comparável id **754016**: o lookup ACHOU candidato cross-batch e decidiu criar nova apenas porque o candidato estava dead/retornou 404 ⇒ prova que a varredura funciona quando existe candidato elegível. No incidente de 12:08 não houve candidato algum (`probeReason=sem_candidato`, `candidateBatchId=null`).

### 2.4 Tabela de sessões
`motor_agent_sessions`: zero linhas com prefixo `analysis-monitor-` em 2027-01-01 (apenas `dev-*`, purpose=development). As chaves das duas sessões concorrentes não ficam persistidas nessa tabela; elas vivem no key-space do Gateway/OpenClaw Console (não inspecionável nesta investigação por falta de credencial válida).

## 3. Classificação da causa

**Causa primária confirmada: (c) autoexclusão do batch corrente no lookup por commit**, agravada pela identidade dependente do slug de modelo/tarefa na chave — **combinação c + fator-chave-modelo**. Ficam afastadas as hipóteses isoladas:

- **(a) preservedKey vazio em resumeInSameSession:** NÃO é a causa raiz demonstrada. O oplog mostra que nem sequer chegou-se à fase de retomada: o lookup já decidiu `create_new/sem_candidato` antes de qualquer avaliação de pauseRow/preservedKey.
- **(b) sonda 'unknown' → fallback sessão nova:** NÃO. A sonda retornou morte/dead para as anteriores (`session_died` ×2 segundos antes), e o próprio create_new foi motivado por AUSÊNCIA DE CANDIDATO, não por probe ambíguo (`probeReason=sem_candidato`, não `sonda_unknown`). Taxonomia do probe (`postDeploySessionProbe.ts`) classifica corretamente e nunca crema por transitório.
- **(c) Autoexclusão + key com slug trocado:** SIM. Mecanismo:
  1. O gate (L~2479–2494) chama o lookup passando `excludeBatchId: batchId`; a varredura cobre SOMENTE OUTROS batches com mesmo expected_commit ("lookup cross-batch"). A própria linha do lote corrente nunca é candidata — inclusive sua sessão retry-scan anterior dentro do mesmo deploy-e547d365.
  2. No instante do ciclo (~12:08Z), nenhuma outra tarefa tinha linha pendente para esse commit ⇒ candidato=null ⇒ matriz cai direto em `create_new`, independentemente de a sessão qwen3.8 ainda estar viva até 14:07Z.
  3. Fator agravante estrutural: `buildMonitorSessionKey` embute `{modelo}`+`{taskId}`+`{blockerRef}`; quando a cadeia de capacidade troca de modelo entre lançamentos, nem mesmo uma futura retomada pela chave persistida reconecta à sessão real aberta pela retry-scan (a key gravada na id 962 referencia outro taskId/lote). Ou seja: além de excluir o próprio batch, a identidade da chave não sobrevive à troca de par modelo/escopo.

**Pré-condição que deixou de valer no ramo de retomada:** o ramo exige `retry:true` + `monitor_session_key` válido apontando para sessão recuperável DO MESMO ESCOPO COMMIT/BATCH + verdict nulo ou assinatura de parede. Quando o lote re-executa sob novo modelo/tentativa (`postdeploy-retry-scan-${batchId}-${retry_count}`, L4985), a key anterior fica órfã face ao excludeBatchId+self-row e o lookup jamais chega a avaliá-la → retomada impossível por construção; criação inevitável via create_new.

## 4. Portas de criação de sessão pós-deploy fora do gate (cobertura exigida pela sub 2)

1. **Primeira rodada (ciclo normal da lane):** passa pelo lookup cross-batch ANTES de inserir/atualizar a própria linha — porém há janela de corrida entre probe e insert quando duas rodadas rodam quase simultâneas; qualquer candidato intra-lote ainda não persistido é invisível ao probe (`sem_candidato`).
2. **Retry manual (`postdeploy_manual_refazer`, eventos ~11:47Z):** dispara nova tentativa sem passar pelo mesmo caminho determinístico attach/redo/retry da matriz; tratar como porta adicional na correção até prova contrária em código na sub 2.
3. **Retry-scan automático (L4985, executionId `postdeploy-retry-scan-${batchId}-${retry_count}`, com/não orphan_resume):** usa apenas chave persistida/pauseRow para retomar ou criar nomeando por retry-scan SEM consultar o lookup por commit — foi a origem da 1ª sessão qwen3.8-…-bpostdeploy-retry-scan…. Esta é a porta mais claramente fora do gate.
4. **bootScan/resume_scan pós-boot:** reconcilia estados persistidos e pode reabrir sessões por um caminho distinto dentro do PostDeployVerifier, também alheio à decisão cross-commit do gate.

**Recomendações objetivas para a Subtarefa 2:** unificar todas as portas acima numa única função de resolução pré-criação que (i) consulte o lookup INCLUINDO a própria linha/batch quando aplicável (ou compare antes de excluir), (ii) case por commit+verdict ausente e não por slug de modelo/tarefa embutidos na key, e (iii) atomize claim→insert para fechar a corrida probe/insert entre rodadas concorrentes.

## 5. Limitações desta investigação

- Logs runtime da janela perdida (container blue substituído pela green); conclusões ancoradas em oplog + banco + código-fonte vigente no worktree base.
- Key-space real das sessões no Gateway/Console OpenClaw não inspecionável sem credencial válida (:6280 UNAUTHORIZED).
- Nenhuma alteração de código ou dado foi produzida nesta subtarefa (`::NO_CHANGES::`). Query SQL bruta preservada em `/tmp/db-q1463.log`; script temporário usado: `/tmp/q1463.js` (fora do repositório, descartável).
