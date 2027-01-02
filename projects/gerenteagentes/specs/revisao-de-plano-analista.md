# Revisão do plano pelo analista (funcionalidade 9 — `revisao-de-plano-analista`)

Spec da etapa de revisão do PLANO antes da materialização das subtarefas. Cobre a funcionalidade inteira como implementada nos blocos 1–4 da feat (`feat/revisao-de-plano-analista`, tarefas task-p2-1398 … task-p2-1403) + o rollout da tarefa 5/5 (flag por projeto, tela e regressão ponta a ponta). Todos os arquivos/símbolos citados foram lidos na branch; nada aqui é memória ou resumo.

Legenda de blocos (tarefas que produziram cada parte):

| Bloco | Tarefa | Entrega principal |
| --- | --- | --- |
| 1 | task-p2-1398 (plano-review-runner) | `PlanReviewRunner` + lease/capacidade da fase `plan_review` |
| 2 | task-p2-1400 (plano-review-draft-materializacao) | draft em `task_plan_reviews` + materialização condicionada ao parecer |
| 3 | task-p2-1402 (plano-review-auditoria-metricas) | auditoria/diff/métricas (`prompt_execucao_id`, `diff_json`, chat, endpoint de calibração) |
| Rollout | task-p2-1403 (plano-review-5-flag-spec-e2e) | flag por projeto `plan_review_enabled` (migration 0161), painel na tela, zero impacto com flag off, esta spec, regressão E2E e checklist final |

## 1. Problema

Antes da funcionalidade, quando o analista terminava a análise com plano, o motor materializava as subtarefas **imediatamente** — `MySqlTaskCoordinatorRepository.persistAnalysis` inseria as subtarefas do plano na mesma transação da persistência do outcome e a tarefa virava `ready`. Não existia segunda opinião: um plano incompleto, com dependências erradas ou escopo inflado só aparecia depois que as subtarefas já tinham sido despachadas para DEV/verificação.

A correção passa a existir um **revisor**: o motor envia a TAREFA PRINCIPAL + as SUBTAREFAS PROPOSTAS para um segundo modelo (sessão pela cadeia MONITOR do projeto), que devolve o plano COMPLETO revisado — idêntico às enviadas ou alterado (com mais/menos subtarefas). Só então o motor cria as subtarefas (`materializeDraftForExecution`). O contrato original do analista (`analista.plano_ou_perguntas`) permanece inalterado; a revisão é uma etapa NOVA após ele.

## 2. Arquitetura

Fluxo completo (caminho canônico em `motor-v3/src/coordinator/TaskCoordinator.ts`, bloco "task-p2-1398 subtarefa 3" ~L660–840):

```
análise → outcome.kind === 'plan'
  └─ gate da flag por projeto (§7)  [TaskCoordinator.readPlanReviewFlag]
       ├─ OFF/null → persistAnalysis({ planReviewEnabled: false }) = caminho pré-funcionalidade (§7)
       └─ ON →
          1. persistAnalysis grava o DRAFT {subtasks, coverage} em task_plan_reviews
             (plano_do_analista JSON NOT NULL; veredito NULL até o parecer chegar)
          2. PlanReviewRunner.run(): prompt → sessão MONITOR → plano completo devolvido
          3. registerPlanReviewOutcome() valida invariantes ANTES de qualquer persistência
             (planReviewMaterialization.ts — módulo puro, zero I/O)
          4. materializeDraftForExecution(): cria as subtarefas pending na transação do repositório,
             marca materializado_em/consumido_em e publica chat + fato de histórico
          5. releaseAnalysisClaim (claim ativo até o fim da materialização — invariante tarefa 1391)
```

### 2.1 Prompt em banco (`analista.revisao_plano`)

- **Seed**: migrations `0155_analyst_plan_review_contract.sql` (contrato `prompts_contratos`/`prompts_contratos_versoes`, chave `analista.revisao_plano`, status inicial draft→active) e `0156_analista_revisao_plano.sql` (prompt `prompts_agentes`, marcadores `tarefa_titulo|tarefa_descricao|plano_analista|contexto_funcionalidade`; stmts idempotentes ativam a versão e fazem backfill do vínculo com o contrato). Editável na tela de prompts como todos os outros; auditado em `prompts_execucoes`. **Sem fallback silencioso.**
- **Resolução**: `PlanReviewPromptResolver.resolve()` (`motor-v3/src/review/PlanReviewPromptResolver.ts`) lê por chave `p.chave='***' AND p.status='active'` com INNER JOIN em `prompts_versoes` (versão ativa) e LEFT JOIN em `prompts_contratos_versoes`; renderiza os marcadores de forma tolerante (marcador sem valor vira `[SEM_VALOR:<marcador>]` — o revisor trata como informação ausente, nunca assume conteúdo); INSERTa a auditoria em `prompts_execucoes` (`fallback_usado=0`, depois UPDATE com `prompt_final` + `composicao_json`). Prompt ausente/inativo ⇒ erro de configuração `prompt_configuration_missing` que impede a fase (vira skip fail-open §4, não trava a tarefa). O runner consome exclusivamente este resolver (`start.ts`: "resolver gerenciado de `analista.revisao_plano` (sem fallback hardcoded)").

### 2.2 Sessão do revisor pela cadeia MONITOR

- **Cadeia**: `project_model_selection tipo='MONITOR', enabled=1, ORDER BY ordem ASC` (+ exclusão de modelos em cooldown via NOT EXISTS sobre `motor_model_cooldown.until > NOW()`) — query `MONITOR_CHAIN_SQL` em `PlanReviewRunner.ts`. Constante `PLAN_REVIEW_MODEL_TIPO = 'MONITOR'`. Cadeia atual do projeto na data da feat: ordem1 `llama-cpu-qwen4/qwen4-35b-a3b-cpu`, ordem2 `llama-cpu-125b/qwen3.8-flash-next-q8`, ordem3 `deepseek/deepseek-v4-flash` (enabled=0). Nada hardcoded; nenhum filtro/exclusão do modelo do planejador em código (§9).
- **Par reservado (contrato corrigido pela tarefa 1388)**: o par reservado da tarefa dona entra na cabeça da cadeia via `orderChainFromReserved`/`derivePairProvider` quando houver reserva; a coluna dedicada `provider` é consumida sempre (`loadMonitorChain` projeta model+provider) — snapshot pré-claim e provider derivável são os contratos CORRIGIDOS por task-p2-1388, aqui CONSUMIDOS, nunca recriados. Par sem provider derivável ⇒ nunca dispatch às cegas (motivo durável próprio `plan_review_provider_unresolved`; se nenhum modelo rodou e todos eram sem provider ⇒ skip reason `configuration`).
- **Sessão**: espelho de SubtaskReviewRunner/ConsoleAnalystRunner com semântica deliberadas documentadas no header de `PlanReviewRunner.ts`: fase PRÓPRIA `plan_review` (não reaproveita `'monitor'` nem `'review'`), lease vinculado à TAREFA principal (`subtarefa_id NULL`) em `motor_active_executions`, parsing robusto + UMA correção na MESMA sessão (padrão correctiveFeedback); segunda invalidação = falha definitiva do revisor.

### 2.3 Devolução do plano completo + validação de invariantes

O revisor devolve o plano COMPLETO no mesmo schema recebido (§3). Antes de qualquer persistência/materialização:

1. `validatePlanReviewResponse()` (`planReviewResponse.ts`) — base contratual: estrutura, seqs contíguas 1..n estritamente crescentes, depends_on só para seq anteriores (sem ciclo), completion_kind válido, 1 ≤ n ≤ 20.
2. Checagens complementares em `registerPlanReviewOutcome()` (`planReviewMaterialization.ts`, módulo PURO zero I/O): presence dos requisitos quando ausentes; coerência requisito×cobertura nos DOIS formatos vigentes (snake_case contrato ↔ camelCase draft `{subtasks, coverage}` gravado por `persistAnalysis`); cobertura órfã (lista vazia ou covered_by apontando para seq inexistente); acceptance_criteria re-checado em toda subtarefa (defesa em profundidade).
3. **Veredito**: `'identico'` quando o candidato é deep-equal ao plano do analista pela projeção canônica estrutural (`subtasks`/`requirements`/`coverage`; campos exclusivos do revisor como `resumo_alteracoes` e `estrategia` são metadados e NÃO desclassificam a igualdade) — materializa-se o plano do ANALISTA; `'alterado'` caso contrário — materializa-se o REVISADO; `'rejeitado'` com violação de invariante — fail-open: materializa-se SEMPRE o plano do ANALISTA (nunca o inválido), motivo persistido em `motivo_rejeicao`.

### 2.4 Materialização condicionada ao parecer

- `materializeDraftForExecution()` (`MySqlTaskCoordinatorRepository.ts`, extração 1:1 do bloco plan que existia no antigo caminho): mesma ordem de escrita/mesmos eventos da pré-funcionalidade (INSERTs de subtarefas pending + completion_kind_inferred + UPDATE depends_on + tarefas.plan_coverage + realtime subtask.created ×N), mais: vínculo `subtarefas.task_plan_review_id` (§5, migration 0159), `UPDATE task_plan_reviews SET materializado_em=NOW(), consumido_em=NOW() WHERE id=? AND materializado_em IS NULL`, chat por veredito (§6) e fato canônico em `tarefa_eventos` projetado como history.entry.created.
- **Idempotência**: UNIQUE (`tarefa_id`,`analysis_execution_id`) na linha do draft; replay/retentativa com o mesmo analysis_execution_id reaproveita o draft (`plan_draft_reused`) e não abre segunda revisão quando o parecer já está PERSISTIDO ou a linha já foi materializada (`readPlanReviewDraftState`; evento `plan_review_reused`). Draft SEM parecer (crash antes/durante a primeira revisão) ainda é revisado normalmente — é a primeira revisão, não repetição.
- A virada para `ready` só acontece depois da materialização; falha na materialização ⇒ draft permanece não-materializado (rollback total da transação do repositório) e a análise nunca se perde.

## 3. Contrato JSON do plano (migration 0155)

Publicado como versão 1 do contrato `analista.revisao_plano` em `prompts_contratos_versoes.schema_json`. Campos obrigatórios na raiz: `subtarefas`, `requirements`, `coverage`, `estrategia`, `resumo_alteracoes`.

- `subtarefas`: array de 1..20 itens; cada item exige `seq` (inteiro ≥1), `titulo`, `scope`, `acceptance_criteria` (≥1), `deliverables` (≥1), `requirements_covered` (≥1), `depends_on` (array de seqs anteriores, sem ciclo), `completion_kind` ∈ {code_change, analysis, no_code_change, external_operation}; campo OPCIONAL `justificativa` — obrigatório apenas em subtarefas alteradas/criadas/divididas pelo revisor (curta e objetiva).
- `requirements`: array com `{id}` no padrão `^REQ-[A-Z0-9_-]+$` + `description`.
- `coverage`: `{requirement, covered_by:[seq]}` por requisito.
- `estrategia`: `{invariantes[], artefatos_compartilhados[], ordem_de_execucao[]}`.
- `resumo_alteracoes`: string SEMPRE presente — `"nenhuma"` quando o plano foi devolvido sem alterações.

Regras duras do contrato/prompts: devolver o plano EXATAMENTE igual quando correto é resposta válida e esperada; proibido criar subtarefa que não decorra do pedido original; saída exclusivamente JSON, sem comentários nem texto ao redor. O validador complementar (`planReviewResponse.ts`) espelha essas regras para rejeição fail-open (§4).

## 4. Política de falha: capacity_wait × fail-open plan_review_skipped

O runner é **fail-open total**: NUNCA lança erro que pendure a tarefa — todo caminho ruim vira outcome `{status:'skipped', signature:'plan_review_skipped', reason}` consumido pelo coordinator como skip registrado (veredito `'skip'`, materialização segue com o plano do analista). Motivos duráveis (`PlanReviewSkipReason`): `capacity_wait | technical_failure | invalid_response | configuration`.

### 4.1 Saturação de cota → espera durável (`capacity_wait_phase='plan_review'`)

- Gate em duas camadas antes de cada tentativa (`acquirePlanReviewCapacity`): vaga do projeto (`planReviewProjectCapacityDecision`: leases phase IN ('review','plan_review') vivos + subtarefas running/delivered/verifying contra teto) ANTES da disputa de provider (`selectProviderChainPair` phase='plan_review'). Sem capacityPort ⇒ gate desligado (paridade legado).
- Saturação ⇒ estado durável em `task_runtime_facts`: `capacity_wait_phase='plan_review'` (ENUM ampliado pela migration `0157_capacity_wait_phase_plan_review.sql`; padrão idempotente information_schema + prepared statement, precedentes 0124/0125), reason code `PLAN_REVIEW_CAPACITY_WAIT_REASON = 'plan_review_capacity_wait'`, scope/value/provider persistidos; alerta único sobrevive a reentradas pelo MESMO motivo (`capacity_wait_since`/`capacity_wait_alert_at`). A espera é **level-triggered**: o reconciler relê os facts e reexecuta run() com o mesmo executionId quando a cota liberar — sem consumir tentativa de subtarefa.
- Teto da espera: `MOTOR_PLAN_REVIEW_CAPACITY_WAIT_MAX_MS`, default `PLAN_REVIEW_CAPACITY_WAIT_CEILING_MS = 4 min` (mesma régua 3–5 min do revisor de subtarefa); reavaliação da cadeia inteira a cada `PLAN_REVIEW_CAPACITY_RETRY_INTERVAL_MS = 15 s`. Teto estourado ⇒ skip fail-open com assinatura registrada (a tarefa segue com o plano do analista). Sucesso posterior limpa a espera pendente (`clearCapacityWaitQuiet`).

### 4.2 Falha técnica / resposta inválida → skip imediato (sem promover modelo)

- **Parede de orçamento** (`context_compaction`, `finishReason='length'`, timeout de run — classificação determinística via `isBudgetFailureSignature`): fail-open IMEDIATO, **SEM troca/promoção de modelo** — padrão canônico c6e66bd7/MEMORY 12/12 ("parede é orçamento, não capacidade; trocar modelo queimaria a cadeia sem atacar a causa"). Sinalização durável + veredito `'skip'`; materializa-se o plano do analista.
- Erro de provider/desconhecido ou JSON reinválido após UMA correção na mesma sessão: tentativa consumida e cascata modelo-a-modelo normal da cadeia (cooldown ~10 min nos modelos que realmente rodaram ao esgotar tentativas, `recordModelCooldown`); cadeia esgotada ⇒ skip final com reason `technical_failure` (ou `configuration` quando nenhum modelo chegou a rodar por falta de provider derivável).
- Exceção inesperada no coordinator também vira skip registrado com a mesma assinatura canônica (`plan_review_skipped`, reason `technical_failure`) — nunca derruba persistência/materialização.

### 4.3 Configuração ausente → skip `configuration`

Prompt inexistente/inativo (`prompt_configuration_missing`) ou cadeia MONITOR vazia/integralmente em cooldown ⇒ skip reason `configuration` com alerta na assinatura; fail-open igual aos demais motivos. Não há fallback silencioso (§9).

## 5. Contagem de cota — `motor_provider_limits.limite_revisoes`

Decisão registrada na subtarefa 1 da feat e documentada em `ProviderCapacity.ts`: a fase tem lease PRÓPRIA mas conta **no MESMO bucket de revisão** da fase `'review'`.

- Leases vivos `phase IN ('review','plan_review')` somam em `review_count` por provider (`ProviderCapacity.ts`, contagem L219–243) → regidos pelo limite específico `limite_revisoes` E pelo `limite_execucao_total` compartilhado ("quem reserva é quem executa").
- Um lease vivo ocupa vaga; o release devolve a vaga (sucesso, falha ou skip — fail-open não deixa lease zumbi: TTL curto renovado por heartbeat + varredura). Lease default do projeto quando `motor_configuracoes` não tem chave: `PLAN_REVIEW_PROJECT_LIMIT_DEFAULT = 1`; TTL default do lease `PLAN_REVIEW_LEASE_TTL_MS = 120 s`.
- Consequência conservadora aceita e documentada no código: um lease ainda vivo de tarefa já terminal segura a vaga até expirar sozinho.

## 6. Auditoria / métricas de calibração e diff (bloco task-p2-1402)

### 6.1 Esquema (`task_plan_reviews`)

Migration `0158_task_plan_reviews.sql`: tabela com lifecycle documentado no header — criado_em/materializado_em/consumido_em marcam "gravado → parecer validado+materializado → consumido (não é reaberto)". Migration `0160_task_plan_reviews_auditoria_diff.sql` acresce colunas aditivas na MESMA tabela (decisão fechada com o Alexandre: nada de tabela nova):

| Coluna | Papel |
| --- | --- |
| `prompt_execucao_id BIGINT NULL` | vínculo auditável com `prompts_execucoes.id` da execução que originou ESTA revisão (referência lógica, sem FK física; NULL quando falhou antes da resolução do prompt) |
| `diff_json JSON NULL` | diff estruturado analista×revisor (§6.2); NULL em skip/rejeitado/identico sem detalhamento |
| `subtarefas_antes/subtarefas_depois INT UNSIGNED NULL` | contagens para badge "plano revisado (n→m)" sem reparsear os planos |
| `skip_assinatura VARCHAR(120) NULL` | assinatura estruturada agregável (`plan_review_skipped:<reason>[:<failureSignature>]`, ou `plan_review_rejected`) montada por `buildPlanReviewSkipAssinatura` (`planReviewDiff.ts`) — coluna própria espelha a forma já usada em motivoRejeicao |
| `duracao_ms INT UNSIGNED NULL` | tempo REAL da sessão/execução da revisão medido pelo runner via relógio injetável — preenchido inclusive nos skips (insumo do tempo médio de calibração) |
| KEY `(criado_em, veredito)` | consultas agregadas por período |

Migration `0159_subtarefas_task_plan_review_id.sql`: vínculo draft⇄subtarefas vive em `subtarefas.task_plan_review_id BIGINT UNSIGNED NULL + KEY` (1 draft → N subtarefas; NULL = caminho que não passou por revisão — urgente/legado/pré-funcionalidade), espelhando o precedente 0028.

### 6.2 Diff e chat

- `computePlanReviewDiff()` (`planReviewDiff.ts`) classifica as mudanças entre plano do analista e revisado nos dois formatos vigentes: tipos de mudança `fusao | divisao | adicao | remocao | ajuste_escopo_criterio` com contadores (`changeTypes`), listas added/removed/modified/fusions/splits consumidas pelo registro (§6.1 diff_json). Determinístico; nunca lança com entrada malformada.
- Chat por veredito na MESMA transação da materialização (`formatPlanReviewChatMessage`, INSERT em `tarefa_chats`): `'identico'` ⇒ **NULL obrigatório** (nunca poluir o chat); `'alterado'` ⇒ resumo legível das mudanças; `'skip'`/`'rejeitado'` ⇒ aviso claro com motivo/assinatura ou invariantes violadas. Fato canônico em `tarefa_eventos`: evento `plan_review_applied` (identico/alterado) ou `plan_review_skipped` (skip/rejeitado), projetado como history.entry.created após commit.
- Eventos operacionais no coordinator: `plan_review_completed`, `plan_review_skipped`, `plan_review_reused` — payload espelha a linha auditável sem duplicar projeção.

### 6.3 Endpoint/módulos de calibração do plano

- Módulo PURO `api/calibracao-revisao-plano.ts`: SQL canônica `CALIBRACAO_REVISAO_PLANO_SQL_BASE` (lê só colunas existentes desde 0160 — funciona em banco pré-0160), filtros de período, agregação por tipo de mudança/modelo/provider e normalização testável com fixture (`montarSqlCalibracaoRevisaoPlano`, `montarRelatorioCalibracaoRevisaoPlano`). Tenant-scoping implícito na conexão por projeto (mesmo padrão de `calibracao-modelos.ts`).
- Rota HTTP: `GET /gerenteagentes/relatorios/calibracao-revisao-plano?dias|desde|ate` (`gerenteagentes.controller.ts` → service). Contrato documentado em `projects/gerenteagentes/CONTRATOS_API.md`.
- Doc irmã para a revisão de SUBTAREFAS (penalidades × desfecho real): `docs/CALIBRACAO-REVISAO-METRICAS.md` + módulo `api/calibracao-revisao.ts` — referência de estilo que este bloco seguiu.

## 7. Flag por projeto (`plan_review_enabled`) e semântica on/off

Migration `0161_plan_review_enabled.sql`: coluna aditiva idempotente `projeto_motor_config.plan_review_enabled TINYINT(1) NOT NULL DEFAULT 0` (guard information_schema + prepared statement; rollback down documentado no header — exige rollback conjunto de código). Default **0 = desligado**: todo projeto existente permanece exatamente no comportamento pré-funcionalidade até ligar projeto a projeto. Coluna espelhada em `schema.ts` (`planReviewEnabled`, L184).

### Leitura e gate

- Persistência via API: `GET/PUT /gerenteagentes/plan-review-config/:projectKey` (controller+service da feat, validação estrita do payload booleano). Tela: painel "Revisão de plano" na tela CONFIGURAÇÕES DO MOTOR do projeto (`screens/ConfiguracoesScreen.tsx`, componente `PlanReviewProjetoPanel`; seleção de projeto + switch persistido), com rótulo/helper explicando que o revisor usa a cadeia MONITOR do projeto (§9); campo equivalente exposto também como parâmetro gerado `planReviewEnabled` (switch) em `config.ts`.
- Motor lê UMA vez por análise, SEM cache em memória (`MySqlTaskCoordinatorRepository.getPlanReviewEnabled`: LEFT JOIN projetos_captados×projeto_motor_config com COALESCE 0): ligar/desligar vale para a PRÓXIMA análise sem redeploy. Slug inexistente ⇒ null; linha de config ausente ⇒ default 0.
- Dois caminhos honram a flag: coordinator canônico (`readPlanReviewFlag`) E recuperação de sessão perdida (`AnalysisSessionRecoveryReconciler`). Gate conservador: método ausente no repositório (fakes legados) ou leitura que LANÇA ⇒ comportamento vigente da feat preservado — falha ao ler nunca desliga a revisão.

### Semântica OFF/null (flag desligada)

Fluxo IDÊNTICO ao pré-funcionalidade: nenhuma query extra, nenhum estado novo, nenhuma sessão de revisão. Especificamente (`TaskCoordinator`, branch `planReviewOff`): NÃO invoca o runner, NÃO lê estado de draft, NÃO grava evento plan_review_*, chama `persistAnalysis(..., { planReviewEnabled: false })` = materialização direta das subtarefas na MESMA transação (zero linhas em task_plan_reviews), e NÃO chama materializeDraftForExecution (seria query extra sem efeito). Prova travada por teste dedicado: `test/plan-review-flag-off-zero-impact.test.ts` (runner espião com zero chamadas + eventos zero para flag=false e flag=null; fakes/método ausente/leitura que lança mantêm o fluxo vigente; flag=true mantém rascunho→runner→parecer idêntico à feat) e suíte MySQL real `test/plan-review-flag-persist-direct-mysql.test.ts`. Migração 0161 coberta por `test/plan-review-flag-migration-0161-mysql.test.ts`.

## 8. Regressão ponta a ponta e checklist de aceite (rollout 5/5)

Escopo da tarefa task-p2-1403: regressão E2E em ambiente real controlado — criar tarefa de teste de baixo risco no projeto piloto, ligar a flag na tela, rodar análise → revisão → materialização → primeira subtarefa DEV, e comprovar no banco/chat: draft gravado (`task_plan_reviews.plano_do_analista`), sessão do revisor NA CADEIA MONITOR configurada (modelo/provider/sessao_id da linha), subtarefas criadas só depois do parecer (`subtarefas.task_plan_review_id` preenchido, `materializado_em/consumido_em` não NULL), chat do veredito quando aplicável, e o restante do pipeline (DEV→verificação→deploy) seguindo normal. Anexar evidências (ids, trechos de log, contagens). O resultado desta execução é registrado no checklist final da funcionalidade entregue junto com a subtarefa de E2E; os critérios de aceite da spec são os listados abaixo.

Checklist dos critérios cobertos POR ESTA SPEC:

| Critério | Onde está provado |
| --- | --- |
| Prompt em banco sem fallback + auditoria prompts_execucoes | §2.1; testes `plan-review-prompt-resolver.test.ts`, suíte MySQL da feat |
| Cadeia MONITOR sem hardcode/exclusão do planejador | §2.2; `test/plan-review-runner-chain.test.ts` |
| Contrato JSON 0155 validado antes de materializar (§3/§4) | §2.3; `test/plan-review-response.test.ts`, `test/plan-review-validation-invariants.test.ts` |
| capacity_wait durável phase plan_review × fail-open sem promover modelo em parede (§4) | §4; migration 0157; `test/plan-review-runner-capacity.test.ts`, `test/plan-review-runner-failopen.test.ts`, `test/plan-review-capacity-lease-mysql-regression.test.ts` |
| Cota limite_revisoes bucket review+plan_review (§5) | §5; contagem ProviderCapacity L219–243; mesmos testes acima |
| Auditoria/diff/chat/métricas (§6) | §6; migrations 0158/0160, endpoint calibração-plano + specs dedicadas (`calibracao-revisao-plano.spec.ts`) |
| Flag on/off com zero impacto comprovado quando OFF (§7) | §7; migration 0161 + três suítes da feat (off-zero-impact, persist-direct, flag-migration) |

### 8.1 Aceite final — checklist versionado (subtarefa 5 · subtask 2521)

Checklist FINAL da funcionalidade 9, preenchido pelo resolvedor da subtarefa 5 em **30/12/2026 ~04:40 GMT-3**, após a evidência da subtarefa de E2E ligado (R6). Critérios dos entregáveis 1–5 da tarefa task-p2-1403.

**Legenda:** ✅ = verificado nesta execução com evidência referenciada · ⏸️ = pendente por dependência externa declarada (não é falha do critério).

| # | Critério (entregável) | Resultado | Evidência |
| --- | --- | --- | --- |
| R1 | Migration `plan_review_enabled` (flag por projeto, default desligado) aplicada no ambiente real + leitura no coordinator/start | ✅ **atualizado 01/01/2027 pós-deploy:** feat presente na base ativa `464be8cc` e compilada/servida no container ativo **green** (`biblioteca-green-api-1`) — notas obsoletas de 30/12 (feat fora da imagem azul) superadas. Migração registrada em `projects/gerenteagentes/migrations/0161_plan_review_enabled.sql`; flag confirmada persistida no banco efetivo (`projeto_motor_config`: gerenteagentes=off, biblioteca-global/consoleopenclaw/painel=on); leitura via API `GET /api/gerenteagentes/plan-review-config/:projectKey` respondendo o contrato `{ projectKey, planReviewEnabled }`. Confirmação pontual do journal drizzle aplicado pelo bootstrap idempotente fica evidenciada pelo estado do banco acima | suíte MySQL própria `test/plan-review-flag-migration-0161-mysql.test.ts` cobre a migration; endpoint com validação estrita 400 em `api/gerenteagentes.controller.ts` (`@Get/@Put('plan-review-config/:projectKey')`) + spec `api/__tests__/gerenteagentes.service.plan-review-config.spec.ts` |
| R2 | Leitura da flag no coordinator/start sem cache + teste de ZERO efeito colateral quando OFF | ✅ | `motor-v3/test/plan-review-flag-off-zero-impact.test.ts` — **10 passed** (rodado 30/12 ~04:2x GMT-3, log `/tmp/gate-r9b-plan-review-flag-off-zero-impact.log`); runner espião com zero chamadas p/ flag=false/null |
| R3 | Flag exposta na tela de configuração do projeto com rótulo + texto de ajuda (cadeia MONITOR) | ✅ **atualizado 01/01/2027 pós-deploy:** painel presente no bundle web servido pelo container ativo green (`biblioteca-green-web-1`, upstream Nginx confirmado); componente `PlanReviewProjetoPanel` em `screens/ConfiguracoesScreen.tsx` (aba "revisao-plano") + testes da tela verdes. Screenshot do painel ativo segue como evidência opcional — o desbloqueio real é a própria execução E2E (R5/R6), não o print isolado | spec §7; código no HEAD deste worktree (`git ls-tree -r HEAD \| grep -ci plan.review` → 31 ocorrências) |
| R4 | Spec completa: problema, arquitetura, contrato, política de falha, cota, auditoria/métricas e decisões fechadas | ✅ este arquivo (§§1–8), versionado no repo desde as subtarefas 1–5 da feat | `projects/gerenteagentes/specs/revisao-de-plano-analista.md` (commit `96a9870f` merge da feat; HEAD deste worktree `364f7d7b`) |
| R5 | E2E LIGADO em ambiente real: tarefa teste → análise → revisão → materialização → primeira DEV, com evidências por ids/contagens | ⏸️ **pendente pós-deploy — corrida REAL executada 01/01/2027 ~19:1x–19:2x GMT-3 e FALHOU por capacity_wait; ver registro “Corrida E2E LIGADA” abaixo:** a tarefa-teste `e2e-revisao-plano-1454-on` (id=**1532**, projeto gerenteagentes, flag ON confirmada no banco) FOI criada/iniciada pelo fluxo humano-pipeline desta correção. A análise rodou e a revisão foi solicitada à cadeia MONITOR (`prompts_execucoes.id=6134`, chave='analista.revisao_plano'), mas terminou em fail-open skip por capacidade: `task_plan_reviews.id=14`, `veredito='skip'`, modelo/provider/sessao_id=NULL, duracao_ms=240027 (~teto de 4 min da espera §4.1); eventos plan_review_capacity_resumed + stale_capacity_wait_removed ('no_eligible_subtask') + 2× plan_review_skipped; materialização fail-open sem draft revisado; subtarefas do plano ids 2835–2838 todas pending. Contador global: task_plan_reviews=14 linhas, revisões REAIS executadas pela cadeia MONITOR (veredito IN ('identico','alterado'))=**0**. Critério NÃO vencido | ver registro “Corrida E2E LIGADA — resultado” abaixo |
|R6|E2E DESLIGADO em ambiente real (`e2e-revisao-plano-1454-off`): comportamento idêntico ao pré-funcionalidade (zero linhas novas em task_plan_reviews, zero sessões de revisão, materialização direta)|✅ **atualizado 02/01/2027 ~13:2x GMT-3 — corrida E2E DESLIGADA REAL executada e VENCIDA:** tarefa-teste `e2e-revisao-plano-1454-off` (**id=1534**, external_id=`e2e-revisao-plano-1454-off`) iniciada por ordem humana; análise rodou **01:23:30Z–01:27:22Z** (sessão 1046, close_reason=`analysis_completed`) sob o build ativo **batch 2176** (`expected_commit=691cea31…`, migration 0161 + caminho `planReviewEnabled:false` verificados nesse SHA). Coleta das evidências em **2027-01-02T13:06:45Z–13:08Z** (somente-leitura): **(a)** `task_plan_reviews WHERE tarefa_id=1534` → **0 linhas** (reforço por analysis_execution_id → 0); revisões reais globais (veredito identico/alterado) = **0**; ⚠️ total global da tabela subiu de baseline 14 para **19** por corridas concorrentes legítimas de outras tarefas (ids 15–19 ≥02:5xZ, tarefas 1543/1544/1545/1559/1549) — nenhuma pertence à 1534; **(b)** eventos `tarefa_eventos … evento LIKE 'plan_review%'` para a tarefa → **0 linhas**; **(c)** sessões/prompts de revisão vinculados à tarefa → **0** (`prompts_execucoes chave='analista.revisao_plano'` = 0; único prompt da corrida id=6226 `analista.primeira_rodada_tarefa` @01:23:29Z); **(d)** materialização direta na mesma transação da análise: subtarefas **2839/2840** criadas às **01:27:22Z** com `task_plan_review_id NULL`. Comportamento idêntico ao pré-funcionalidade confirmado em ambiente real.|evidências brutas do relatório da subtask 2839 (probes SELECT via mysql2, DB projeto_640; logs /tmp/r6-probe-out.txt + /tmp/e2e-r6-probe.mjs fora do repo versionado); testes off-zero/persist-direct cobrem a SEMÂNTICA e agora têm o run de produção que faltava|
 ⏸️ **pendente pós-deploy (estado atualizado 01/01/2027):** flag OFF confirmável no projeto piloto via API (`GET plan-review-config/gerenteagentes` → `planReviewEnabled:false`) — liga/desliga funciona sem redeploy. A tarefa-teste off **ainda não existe** (nenhuma `e2e-revisao-plano-*` no banco); cria/início dela exige ordem humana (R7). Delta zero mantido desde a corrida anterior: contadores inalterados (`task_plan_reviews`=1, eventos plan_review=2, todos pré-existentes da corrida LIGADA das 02:2x UTC de 01/01) | protocolo registrado na spec §7; testes off-zero/persist-direct cobrem a SEMÂNTICA (não o run de produção); nota operacional da investigação preservada fora do repo versionado |
| R7 | Respeito ao início humano: nenhuma tarefa iniciada/despausada sem ordem explícita do Alexandre | ✅ regra operacional vigente mantida (AGENTS.md/MEMORY.md 2026-12-15); nesta subtarefa NENHUMA tarefa foi criada ou iniciada — apenas inspeção somente-leitura do repo/containers e gates locais | nenhum comando de ingest/start emitido nesta sessão (ver transcript da subtask 2521) |
| R8 | Checklist versionado no repo e sumarizado no chat da tarefa principal | ✅ versão deste arquivo + resumo publicado no chat da tarefa 1403 pelo resolvedor | este diff (`specs/revisao-de-plano-analista.md`, seção 8.1) |
| R9 | Suíte/tsc sem regressão no worktree desta subtarefa | ✅ `tsc --noEmit` → **rc=0, zero erros** (log `/tmp/gate-tsc-subtarefa5.log`); suítes focais da feat re-executadas: validation-invariants **21 passed**, flag-off-zero-impact **10 passed**, runner-chain **7 passed** (logs em `/tmp/gate-r9*.log`) | comandos citados na coluna evidência; rodados dentro do workspace autorizado `…/plano-review-5-flag-spec-e2e/2521/a1/projects/gerenteagentes/motor-v3` |

#### Estado do ambiente real verificado em 30/12/2026 ~04:40 GMT-3 (histórico — substituído pela re-verificação abaixo)

- Container ativo após o lote de deploy posterior à feat: **blue** (`biblioteca-blue-api-1`, api :3003 / motor :3010; green não estava mais subindo).
- Branch base ativa no origin então: `base-desenvolvimento @ ad3e5855`; `git ls-tree -r ad3e5855 | grep -ci plan.review` → **0 ocorrências**; a feat permanecia apenas nas branches de integração/subtask (`motor-v3-work/integration-plano-review-{1..}`).
- Consequência honesta (à época): R1/R3/R5/R6 exigiam promoção/deploy antes da corrida E2E completa.

#### Re-verificação pós-deploy — tarefa postdeploy-fb3adfae-1454 (01/01/2027, somente leitura + docs)

- Base ativa contém a feat: commit `464be8cc` em `base-desenvolvimento` inclui código/specs das subtarefas 2655–2658 e as migrations 0161; container ativo é **green** (`biblioteca-green-api-1` :3004/:3011 servindo o dist compilado, incluindo review/PlanReviewRunner e execution/OrphanCapacityQueueReconciler); web green serve o bundle com o painel de revisão de plano.
- Flag liga/desliga operacional via API sem redeploy: `GET/PUT /api/gerenteagentes/plan-review-config/:projectKey` com contrato estrito `{ planReviewEnabled }` (validação 400 endurecida no controller). Estado do banco efetivo em 01/01: gerenteagentes=OFF; biblioteca-global/consoleopenclaw/painel=ON.
- O que continua pendente NÃO é deploy: é a execução E2E real (R5 ligado / R6 desligado), cujo início depende exclusivamente de ordem humana do Alexandre (R7) — nenhuma tarefa-teste foi criada/iniciada por esta correção documental.
- Higiene aplicada nesta atualização: removido do repo versionado o artefato fora de escopo `memory/investigacao-r6-e2e-flag-off.md` (versionado indevidamente pelo commit `4bd942bd`, na raiz do monorepo); conteúdo preservado como nota operacional fora do repositório. Nenhum código do motor alterado.
- Regra aplicada: nenhuma tarefa criada/iniciada/despausada sem ordem humana explícita do Alexandre (R7); este trabalho é puramente documental/verificação local.

#### Corrida E2E LIGADA — resultado (subtarefa R5 pós-deploy · subtask 2780 · inspeção somente-leitura em 01/01/2027 ~22:3x UTC)

- **Tarefa-teste:** id=**1532**, external_id=`e2e-revisao-plano-1454-on`, tipo=desenvolvimento, projeto_id=2 (gerenteagentes). Flag ON confirmada no banco efetivo (`projeto_motor_config.projeto_id=2.plan_review_enabled=1`); cadeia MONITOR configurada para o slug `gerenteagentes` (`project_model_selection`: ordem1 alibaba/qwen4-max, enabled=1).
- **Timeline da corrida (UTC):** created/task_created 22:12:2x → resumed + analysis_started 22:15:05 → prompt de revisão solicitado (`prompts_execucoes.id=6134`) → plan_review_capacity_resumed 22:20:02 (reasonCode='plan_review_capacity_wait', queueStatus='waiting') → stale_capacity_wait_removed 22:21:02 (dominatedReason='no_eligible_subtask') → plan_review_skipped ×2 + analysis_completed 22:23:54.
- **Draft:** `task_plan_reviews.id=14` — veredito='skip', modelo=NULL, provider=NULL, sessao_id=NULL, duracao_ms=**240027**, materializado_em=2027-01-01T22:23:54Z. Payload do skip (evento id=93407): `{"note":"fail-open — materializacao continua com o plano do analista","error":"plan_review_capacity_wait","reason":"capacity_wait","attempt":1}`.
- **Plano/DEV:** materialização fail-open aplicada; subtarefas do plano ids **2835–2838** (seq 1–4) todas `pending`; nenhuma sessão de revisão criada (`sessao_id` NULL).
- **Diagnóstico honesto:** a corrida NÃO venceu R5 porque a espera por cota (§4.1) esgotou sem que nenhum par MONITOR fosse reservado para revisão. Não é defeito novo confirmado no runner — a cadeia está configurada e as corridas reais de 01/01 (11:5x–15:5x UTC) produziram sessões/skip/rejeitado em task_plan_reviews ids 3–13 — mas sim contenção de capacidade na janela da corrida + encerramento por stale-wait dominado ('no_eligible_subtask'). Estado à inspeção (~22:3x UTC): fila de execução do projeto 2 com dezenas de tarefas aguardando desde ~19:24 UTC, incluindo irmãs desta correção (wait_queue ids 8739/8740 = tarefas 1531/1532); nenhum bloqueio persistido para tarefa 1454/1532.
- **Consequência:** R5 permanece ⏸️; nova tentativa exige re-execução quando houver capacidade de revisão disponível (início depende de ordem humana — R7). Nenhuma mudança de código nesta subtarefa — apenas documentação do resultado real.


## 9. Decisões fechadas com o Alexandre (nenhuma contrariada na implementação)

1. **Modelos**: o revisor segue a cadeia configurada para o MONITOR no projeto (`project_model_selection tipo='MONITOR'`, enabled=1, ordem por `ordem`) — escolha do usuário na tela de configuração. Nenhum modelo hardcoded em código (`PLAN_REVIEW_MODEL_TIPO='MONITOR'` é só o TIPO da fila).
2. **Sem exclusão automática do modelo planejador em código**: nenhum filtro/exclusão existe no runner; quem decide quais modelos entram/saem da fila é o usuário na tela. A única poda automática é cooldown genérico por falha (`motor_model_cooldown`), comum a todos os runners.
3. **Latência**: nada especial a fazer — timeouts já são configurados por modelo; cada sessão respeita o timeout do par escolhido. O teto próprio existente é só o da espera por cota (§4.1, default 4 min), que não consome tentativa e termina em fail-open honesto.
4. **Prompt**: em banco de dados, editável na tela exatamente como os outros (prompts_agentes + prompts_versoes + prompts_contratos_versoes, auditado em prompts_execucoes); SEM fallback silencioso/hardcoded — prompt ausente vira erro de configuração tratado como skip fail-open com alerta (§4.3).
5. **Não duplicar a tarefa 1388** (external_id `fix-analyst-reserva-pre-claim`): snapshot pré-claim e provider derivável do par reservado são consumidos pelo contrato corrigido (`orderChainFromReserved`, coluna provider dedicada) — nunca recriados aqui (§2.2).
6. **Cadeia MONITOR atual registrada no briefing da feat** (28/12): ordem1 llama-cpu-qwen4/qwen4-35b-a3b-cpu, ordem2 llama-cpu-125b/qwen3.8-flash-next-q8, ordem3 deepseek/deepseek-v4-flash enabled=0 — registro factual do estado na data; a fonte canônica continua sendo a tabela por projeto (§9.1).
7. **Limites**: motor_provider_limits expõe limite_revisoes para esta fase (§5), junto dos demais buckets existentes.
8. **Flag default desligada**: rollout conservador — nada muda para nenhum projeto até o Alexandre ligar projeto a projeto na tela (§7); ligar/desligar vale sem redeploy.

## Apêndice — migrations da funcionalidade

| Migration | Conteúdo |
| --- | --- |
| 0155_analyst_plan_review_contract.sql | contrato `analista.revisao_plano` em prompts_contratos/prompts_contratos_versoes (schema §3) |
| 0156_analista_revisao_plano.sql | prompt agente `analista.revisao_plano` + ativação idempotente + backfill do vínculo com o contrato |
| 0157_capacity_wait_phase_plan_review.sql | ENUM `task_runtime_facts.capacity_wait_phase` += `'plan_review'` (idempotente via information_schema/prepared) |
| 0158_task_plan_reviews.sql | tabela de drafts/revisões (`plano_do_analista`, veredito, modelo/provider/sessao_id, lifecycle criado/materializado/consumido_em; UNIQUE tarefa×executionId) |
| 0159_subtarefas_task_plan_review_id.sql | vínculo draft⇄subtarefa: `subtarefas.task_plan_review_id` NULL + KEY |
| 0160_task_plan_reviews_auditoria_diff.sql | colunas de auditoria/métricas (§6.1): prompt_execucao_id, diff_json, subtarefas_antes/depois, skip_assinatura, duracao_ms + KEY período×veredito |
| 0161_plan_review_enabled.sql | flag por projeto `projeto_motor_config.plan_review_enabled` default 0 (§7) |
