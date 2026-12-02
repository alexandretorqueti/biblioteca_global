# Integração na Verificação (motor.integration.onVerified)

**Status:** implementado (fase 1), desligado por padrão · **Origem:** decisão do Alexandre em 2026-12-02, após os incidentes das tarefas 1160/1161.

## Problema que resolve

No desenho original do motor-v3, o código de uma tarefa só encontra a base no **fim do
pipeline de deploy**: o `composeBatch` do lote faz cherry-pick dos commits de integração
de várias tarefas sobre a base e só então valida/publica. Consequências observadas
(2026-12-01/02, tarefas 1160 GF1 + 1161 GF2):

1. **Colisão tardia de entidades duplicadas** — duas tarefas que adicionam a mesma
   entrada no `migrations/meta/_journal.json` (mesmo `idx`) ou a mesma entidade no
   `schema.ts` passam nos gates individuais e explodem horas depois como
   `pre_deploy_gate_failed` / `deploy_pre_gate_member_failed` no commit composto.
2. **Workspaces abertos de base obsoleta** — tarefa nova ramifica da base do momento;
   se a tarefa anterior ainda não foi integrada (está na fila de deploy), a nova
   duplica o trabalho.
3. **Commit de deploy obsoleto** — `deploy_requests.requested_commit` congela o SHA do
   verified; qualquer push posterior na baseinvalida o gate e exige re-gate.

## O que muda (fase 1)

Quando o gate `pre_deploy` do **membro** passa e a flag está ligada, o motor integra o
commit de integração na base **imediatamente**, antes de qualquer lote:

```
antes:  verified → gate membro → fila → compose lote (cherry-picks) → gate composto → promote/push base → deploy
agora:  verified → gate membro → MERGE+PUSH base (esta feature) → fila → compose vê membro
        já ancestral da base (containment existente, DeployConsumer.composeBatch:876)
        → lote promove/deploya o estado da base sem re-escrever história
```

- **Conflito real de merge** → bloqueio `integration_conflict` (o mesmo `routeGovernedFailure`
  usado para `promotion_conflict`) → missão do monitor corrige a branch e re-enfileira.
  A base **nunca** recebe nada parcial; nada é empurrado.
- **Falha operacional** (rede, push recusado) → logado como `integrate_on_verified_deferred`
  e o **caminho legado continua dono do deploy** (zero regressão).
- **Flag desligada / linha ausente** → comportamento idêntico ao histórico.

Propagação automática do benefício: `GitWorktreePreparer` já cria workspaces a partir de
`origin/<base>` com `fetch` (linhas ~259-277). Com a base avançando no verified, toda
tarefa seguinte já enxerga o código integrado — a raiz da duplicação GF1/GF2 desaparece.

## Arquivos

| Arquivo | Papel |
| --- | --- |
| `motor-v3/src/deploy/IntegrateOnVerify.ts` | flag reader (fail-safe), selo de decisão puro, `integrateCommitIntoBase` (git real: worktree destacada → `merge --no-ff --no-commit` → `diff --check` → commit → push; desfecho estruturado espelhando o erro estruturado do `promote()`, com `isMergeConflict`/`conflicts`/`baseCommit`/`mergeBaseCommit`) |
| `motor-v3/src/deploy/DeployConsumer.ts` | `afterGate`: gate do membro sem lote composto → `tryIntegrateOnVerified` (flag → contexto → integrate → evento/fato ou bloqueio) |
| `motor-v3/src/deploy/DeployRepository.ts` | `isIntegrateOnVerifyEnabled()`, `markTaskIntegrated(databaseTaskId, baseCommit)` (grava o merge commit da base em `task_runtime_facts.integration_commit_sha` + `integration_confirmed_at`) |
| `motor-v3/test/integrate-on-verify.test.ts` | 17 testes (ver abaixo) |

Eventos novos em `tarefa_eventos`: `TASK_INTEGRATED_TO_BASE`, `TASK_INTEGRATION_CONFLICT`.
Logs estruturados: `integrate_on_verified_succeeded|deferred|error`.

## Como ligar/desligar

```sql
-- ligar
INSERT INTO motor_configuracoes (chave, valor) VALUES ('motor.integration.onVerified', '1')
  ON DUPLICATE KEY UPDATE valor = '1';
-- desligar (volta ao comportamento histórico imediatamente; leitura é por mensagem)
UPDATE motor_configuracoes SET valor = '0' WHERE chave = 'motor.integration.onVerified';
```

Não há migração de schema nesta fase; a flag vive em `motor_configuracoes` como
`motor.active` / `motor.monitor.active`.

## Provas (A + B)

**A — mecânica de git real** (repo temporário + remote bare, mesma sequência do
`promote()` em produção):
- A1 merge+push: base avança, merge commit com 2 pais, conteúdo da tarefa presente.
- A2 idempotência: commit já ancestral → `alreadyContained`, nenhum push.
- A3 conflito de linha: `isMergeConflict=true`, `conflicts=['shared.txt']`, base intacta.
- A4 **regressão exata do incidente 1160/1161**: duas tasks com `idx 112` no journal →
  a segunda colide no momento da verificação (não horas depois) e a base não é corrompida.
- A5 commit inválido / sem remote → falha operacional, nunca conflito falso.

**B — camada pura**: flag (sem linha→off, `'1'/'true'/1/true`→on, erro de query→off) e o
selo de decisão `shouldAttemptIntegration` (só com flag+passado+sem lote).

## Fora desta fase (documentado, não implementado)

- **Gate do composto redundante**: após integrar cedo, o lote ainda roda o gate no
  commit composto (== base) — defende contra regressões de terceiros; pode ser
  otimizado na fase 2.
- **Fase 2 (proposta)**: comando dedicado `INTEGRATION_REQUESTED` no bus (integração
  fora do consumidor de deploy), refresh de workspaces em execução quando a base
  avança, e `deploy_requests.requested_commit` = SHA da base promovida.
