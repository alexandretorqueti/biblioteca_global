# Botão Confirmar Deploy — verificação de presença em produção (task-p2-1428)

**Status:** implementado nas subtarefas 1–3 do task-p2-1428 (motor: `TaskDeployVerification`; API: gate no `confirmarDeploy`; UI: aviso na recusa). Este documento é o contrato de comportamento; os shapes de HTTP estão em [CONTRATOS_API.md §5.4](../CONTRATOS_API.md#54-verificação-de-presença-em-produção-motor-v3) e a rota nova está documentada lá.

## 1. O que mudou

Antes, o botão **Confirmar Deploy** do detalhe da tarefa no Mapa de agentes (`OperationMapScreen`) registrava cegamente que o deploy foi feito fora do motor e promovia a tarefa para `deployed`. Agora, antes de promover, a API consulta o motor e exige **prova de que as entregas da tarefa já estão em produção**:

- `POST /api/gerenteagentes/tarefas/:id/confirm-deploy` com evidência positiva → promove (comportamento antigo preservado);
- sem evidência → responde `400` com `"Tarefa ainda não deployada"` + resumo dos faltantes e **nada é gravado**;
- verificação impossível (repo/ref/git inacessível) → erro honesto, nunca promoção por omissão.

A decisão humana continua existindo (a confirmação manual segue sendo um ato explícito), mas agora ela materializa apenas um fato já verificável — não substitui mais a prova.

## 2. Hierarquia de evidências (R5)

Implementação: `motor-v3/src/deploy/TaskDeployVerification.ts` (`runTaskDeployVerification`). A avaliação para no primeiro nível positivo; se nenhum provar, devolve `emProducao=false` com os faltantes explicítos.

| Nível | Tipo de evidência | O que prova | Custo |
|---|---|---|---|
| **A** | `batch_succeeded_vinculado` | Existe `deploy_requests.status='succeeded'` com `deploy_batches.status='succeeded'` vinculado à tarefa **sem geração posterior não-succeeded**. É o fato persistido pelo próprio pipeline de deploy após conclusão remota bem-sucedida — **prova canônica**, dispensa git. | SQL puro |
| **B** | `ancestralidade` | Commit de entrega autoritativo da tarefa é ancestral do ref de produção (`git merge-base --is-ancestor <commit> <prodRef>`). Convenção idêntica ao `ReviewOutcomeReconciler.gitIsAncestor`: exit code 1 = "não é ancestral" (resposta válida); demais erros propagam → bloqueio honesto. Commits agregados da tarefa (`merge_commit_sha`, `integration_commit_sha`, último `requested_commit`) têm precedência sobre `workspace_commit_sha` intermediários/no-code; sem commit agregado, todas as subtarefas com código precisam estar presentes. | Git local |
| **C** | `conteudo_identico` | Quando há arquivos alterados computáveis (`files.length > 0`), todos os arquivos alterados têm conteúdo igual ao ref (`git diff <task-commit> <prod-ref> -- <arquivos>` vazio, executado na raiz Git canônica). Qualquer arquivo divergente gera faltante deduplicado e derruba `emProducao=false`. Ref inatingível ou lista vazia **nunca** contam como "em produção". | Git local + diff |

### Ref de produção (âncora dos níveis B/C)

Antes de consultar `deploy_batches` ou executar comandos git, `repo_path` é normalizado para a **raiz Git canônica** via `mapHostRepoPathToContainer` + `git rev-parse --show-toplevel` + remoção de barra final (evitando mismatch em subprojetos do monorepo e em caminhos históricos com `/` final). A consulta em `deploy_batches` também tolera barra final (`TRIM(TRAILING '/' FROM repo_path) = ?`) e todos os comandos git usam essa raiz como `cwd`.

Resolvida em duas fontes, nesta ordem:

1. `expected_commit` do último `deploy_batches` succeeded **do mesmo repo canônico/branch** (`repo_path`, `base_branch`) — evidência A usa exatamente esse vínculo;
2. fallback canônico: `refs/remotes/origin/<baseBranch>` com `fetch origin <branch>` best-effort antes (com `FETCH_TIMEOUT_MS = 120s` propagado ao executor git; rede indisponível não aborta — rev-parse decide).

Sem nenhuma das duas resolvíveis no repo → erro explícito `ref_producao_inacessivel`. Config/repo inacessíveis → `config_repo_ausente`. git falhando → `git_indisponivel`. **`emProducao=true` jamais sai sem evidência A/B/C.**

### Arquivos alterados (union para o nível C)

- `motor_subtask_reviews.files_changed` da revisão MAIS RECENTE com valor não-nulo por subtarefa (precedente SELECT_TAREFAS_RETRABALHO);
- ∪ `git diff --name-only merge-base..commit` de cada entrega. Candidatos a commit de entrega: integration/merge sha de `task_runtime_facts`, `requested_commit` de todos os generations de `deploy_requests`, e `workspace_commit_sha` das subtarefas. Base explícita quando persistida (`facts.base_commit_sha` / `subtarefas.workspace_base_commit`), senão merge-base contra a âncora do ref de produção.

## 3. Contrato HTTP da rota nova (motor)

**GET `/api/motor/task/:id/deploy-verification`** — somente leitura; id pode ser external_id ou id numérico do motor.

| Status | Corpo | Significado |
|---|---|---|
| 200 | `{ emProducao, evidencias[], faltantes[] }` | Verificação concluída. `emProducao=false` é resposta legítima ("ainda não deployada"), não erro. |
| 404 | `{ error, code: 'task_not_found', exists: false }` | Tarefa inexistente no banco do motor. |
| 503 | `{ error, code, emProducao: null }` | Bloqueio honesto: `config_repo_ausente`, `ref_producao_inacessivel` ou `git_indisponivel`. A API trata como falha de verificação → nunca promove. |

```json
// Response 200 (exemplo com recusa)
{
  "emProducao": false,
  "evidencias": [{ "tipo": "ref_producao", "detalhe": "origin/main:a1b2c3d4e5f6" }],
  "faltantes": [
    { "arquivo": "src/api/x.ts", "motivo": "conteúdo diverge do ref de produção" },
    { "commit": "9f8e7d6c5b4a", "motivo": "sha de entrega não encontrado no repositório" }
  ]
}
```

## 4. Nova semântica de POST tarefas/:id/confirm-deploy (API da plataforma)

Ordem das validações em `GerenteAgentesService.confirmarDeploy`:

1. Tarefa existe e é `desenvolvimento` (senão 404 / 400 — inalterado);
2. Status no motor deve ser `completed` (senão 400 `"Só é possível confirmar o deploy de tarefa concluída..."` — inalterado);
3. **NOVO:** consulta `GET .../deploy-verification`; falha de transporte ou resposta inválida → 400 `"Não foi possível verificar o deploy: <motivo>"`; status HTTP != 200 → 400 com trecho do corpo;
4. **NOVO:** `emProducao=false` → 400 `"Tarefa ainda não deployada"` + sufixo opcional `— faltantes: <arquivo|commit>: <motivo>; ...` (máx. 12 faltantes, truncados). Nada é gravado: nenhum evento, nenhuma promoção;
5. `emProducao=true` → promove para `deployed` exatamente como antes; agora o evento `deploy_confirmed` carrega `{ manual: true, verificacao: { emProducao: true, evidencias } }` e a resposta inclui o mesmo bloco aditivo.

```json
// Response 200 (sucesso)
{ "id": 90, "status": "deployed", "batchId": "...", "verificacao": { "emProducao": true, "evidencias": [...] }, "message": "Deploy confirmado" }

// Response 400 (recusa — mensagem exibida verbatim na UI)
{ "statusCode": 400, "message": "Tarefa ainda não deployada — faltantes: src/a.ts: conteúdo diverge do ref de produção" }
```

## 5. Comportamento da UI (Mapa de agentes)

- Sucesso (`emProducao=true`): a API materializa um lote **manual** local — `batchId` `manual-confirm-<uuid>` com linha correspondente em `deploy_requests` (status succeeded) e evento `deploy_confirmed` `{ manual: true, verificacao: {...} }`; nada é enviado ao motor nem executado remotamente. A UI aplica update otimista (bolinha/cabeçalho viram `deployed` sem esperar WebSocket); nenhum aviso.
- Recusa 400 (`Tarefa ainda não deployada...` ou `Não foi possível verificar o deploy...`): mensagem exibida como **aviso visível** (`MuiAlert`) **dentro do painel de detalhe / Drawer** (para não ficar escondida atrás do modal em telas estreitas) e tarefa permanece `completed` — sem update otimista; o botão continua visível para nova tentativa após o problema ser resolvido.

Cobertura de teste: `screens/__tests__/OperationMapScreen.detailPanel.test.tsx` (casos recusa/sucesso com assert dentro do painel), `motor-v3/test/deploy-task-deploy-verification.test.ts` (níveis A/B/C, normalização de `repo_path`, SHAs podados, `files.length === 0`, deduplicação, precedência, múltiplas subtarefas, timeout de fetch + bloqueios honestos), `api/__tests__/gerenteagentes.service.confirm-deploy-realtime.spec.ts` (gate antes da promoção e erro 503 JSON legível).

## 6. Limitações conhecidas e casos borda

1. **Deploy manual sem histórico de batch depende do ref de produção.** Quando a confirmação é exatamente para um deploy feito fora do pipeline (o caso que motivou o botão), pode não existir lote succeeded vinculado nem recente — a verificação cai nos níveis B/C contra `origin/<baseBranch>`. Se o branch remoto estiver defasado (fetch falhou, push posterior não chegou), uma entrega já em produção pode aparecer como faltante; retry após fetch bem-sucedido resolve.
2. **Ajustes pós-deploy geram commit novo não promovido.** Correções aplicadas diretamente na base/produção depois do merge da tarefa fazem o conteúdo divergir dos commits de entrega registrados → nível C reporta faltantes legítimos. Nesses casos a resposta correta é promover por outro caminho ou registrar reversão (§3.2) — a rota não deve ser forçada.
3. **Tarefa sem entregas registradas** (nenhum sha de integração/worktree/files_changed no banco): responde `emProducao=false` com motivo explícito `tarefa_sem_entregas_registradas`, sem exigir git/repo. Não é erro — é recusa honesta para tarefas que nada entregaram ao repo.
4. **SHAs podados/inexistentes no repositório:** não derrubam mais a verificação com `503 git_indisponivel`. Se houver outro commit autoritativo válido (ex.: `integration_commit_sha`), a avaliação segue com ele; se nenhum SHA existir, responde `200` com `emProducao=false` e o faltante do commit ausente.
5. **Ref inatingível e lista vazia nunca contam como sucesso:** se o ref de produção não resolve, o resultado é bloqueio 503 (`ref_producao_inacessivel`) e a API devolve 400 "Não foi possível verificar"; se nenhum arquivo alterado for computável no nível C (`files.length === 0`), responde `emProducao=false`. Promoção por omissão está vetada por design nos três níveis.
6. **Diff não-vazio sem paths parseáveis** (rename/binário fora da union): reportado genericamente como faltante do commit; não há falso positivo de conteúdo idêntico nesse caso (o diff vazio ainda é exigido). Faltantes repetidos entre múltiplos SHAs são deduplicados.
7. **Nível A dispensa ancestralidade:** um lote succeeded vinculado (sem geração posterior não-succeeded) prova a conclusão remota do pipeline mesmo que o merge-base não seja alcançável localmente — é o fato persistido pelo deploy, não uma inferência git. Na API, `confirmarDeploy` também ordena `deploy_requests` por `id DESC` para inspecionar sempre a geração mais recente.

## 7. Referências cruzadas

- Contrato HTTP: [CONTRATOS_API.md §5.4](../CONTRATOS_API.md#54-verificação-de-presença-em-produção-motor-v3) (rota nova + nova semântica do confirm-deploy).
- Implementação motor: `motor-v3/src/deploy/TaskDeployVerification.ts` + wiring em `motor-v3/src/start.ts`.
- Gate na plataforma: `api/gerenteagentes.service.ts` → `confirmarDeploy`.
- Pipeline de deploy blue/green (contexto dos lotes): `docs/PROTOCOLO-DEPLOY-BLUE-GREEN.md` (raiz do repo), `docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md`, `docs/POSTDEPLOY-VERIFIER.md`.
