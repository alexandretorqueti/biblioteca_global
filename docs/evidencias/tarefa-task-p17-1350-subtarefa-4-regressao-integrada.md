# Relatório — task-p17-1350, subtarefa 4: regressão integrada do fluxo Google da Tela de Contas

**Data:** 2026-12-23 · **Workspace:** worktree `task-p17-1350/2354/a1` · **Sem commit.**

## Escopo executado

Cobertura automatizada do cenário completo relatado pelo usuário ("fluxo confuso" + "conexão expira logo após conectar"), com transporte mockado e zero rede.

## Arquivos alterados nesta subtarefa (subtarefa 4)

| Arquivo | Mudança |
|---|---|
| `apps/api/src/modules/youtube/__tests__/contas-conexao-google-regressao.spec.ts` | NOVO spec dedicado ao relato do usuário (8 testes, todos passando). Peças reais integradas (`YoutubeOAuthService`, `TestadorYoutubeOAuth`, `ExpiraCredenciaisWorkerService`, `ContasService`, `TesteConexaoService`, `CofreService` real); único fake é a camada fetch injetável (`YOUTUBE_TRANSPORTE`). |

### Cenários cobertos pelo spec novo

- **A — conectar via fluxo correto → worker não degrada:** authorize→callback conecta; tick do worker roda ≥2 vezes mantendo `conectada` (sem audit de expiração, sem re-carimbo, zero rede extra para token vigente). Variações: payload SEM refresh_token (não degrada por falta de renovação) e access_token vencido no tick (refresh preventivo sem intervenção mantém conectada e repersiste o token novo).
- **B — invalid_grant genuíno:** tick marca `expirada` UMA única vez com audit correto (`acao=conta_oauth_expirada`, ator `oauth_youtube_refresh`, motivo canônico), ponteiro intocado; tick seguinte NÃO reprocessa (seleção por status é o filtro); teste manual devolve mensagem estática correta ("Credencial expirada: reconecte a conta"); consumidor recebe `ErroCredencialExpirada`. Canary garante que nenhum token aparece em auditoria/resposta.
- **C — H1 pós-fix (subtarefa 2):** credencial manual para canal youtube é recusada com `ErroConexaoManualYouTube` antes de qualquer efeito (status segue nulo, cofre/rede intactos) — impossível chegar a `conectada` via caminho manual; ticks subsequentes não encontram nada a degradar.

## Arquivos das subtarefas anteriores (referência do relatório)

- **Subtarefa 2** (commit `61a7b37c`) — backend: guard-rail H1 em `apps/api/src/modules/contas/contas.service.ts` + `contas.controller.ts` (credencial manual p/ youtube → 400 estático) e extensões em `__tests__/contas.spec.ts`, `expira-credenciais.worker.spec.ts`, `teste-conexao.spec.ts`.
- **Subtarefa 3** (commit `8d5a16f8`) — frontend: fluxo de conexão da tela reescrito em `projects/marketingglobal/screens/ContasScreen.tsx` + testes em `screens/__tests__/ContasScreen.test.tsx`.

## Resultado das validações

| Gate | Comando | Resultado | Log |
|---|---|---|---|
| Spec novo dedicado | vitest run no arquivo | **8 passed / 8** | `/tmp/reg-spec.log` |
| Suíte completa do repo | vitest run na raiz do worktree | **Test Files 465 passed; Tests 6940 passed, 18 skipped (6958); 0 falhas** (~52s) | `/tmp/gate-suite-full.log` |
| Typecheck apps/api | tsc --noEmit -p apps/api/tsconfig.json | 36 erros TS — TODOS pré-existentes em arquivos fora do escopo (`vitrine-publica/*spec*`, `aprovacao/audit-log-imutabilidade.spec.ts`, `crud/marketingglobal-escopo.spec.ts`); ZERO erros nos arquivos youtube/contas ou no spec novo | `/tmp/tsc-api.log` |

Observação: os 18 skips são casos marcados como skip no próprio repositório (não foram ignorados silenciosamente por esta subtarefa). Nenhum teste preexistente foi desabilitado.

::DONE::
