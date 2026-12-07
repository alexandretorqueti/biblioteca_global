# Incidente: corrida do FETCH_HEAD global no deploy (2026-12-07)

**Lote:** `deploy-0e989d68-d603-4706-a202-5aa35b4d21d8` (batch 298) · **Tarefas:** 1220/1221 (`deploy_failed`, bloqueios 3669/3670) · **Classificação:** bug do motor (fluxo C)

## Sintoma

Script blue-green falhou em ~2s no check de ancestralidade:
`expected=5de1cd5b` não é ancestral de `current=9287784f` (origin/base real).
O `expected_commit` do lote era um merge da branch `feat/revisao-do-analista`
que **nunca esteve em origin/base**.

## Causa raiz (confirmada por reflog + grafo git)

`FETCH_HEAD` é um arquivo **global do repositório** (`.git/FETCH_HEAD`), não
por-branch. Sequência do incidente:

1. 17:13:04 UTC — fluxo GF5 (integração da feat, tarefa 1212) faz
   `git fetch origin feat/revisao-do-analista` no checkout principal.
2. O deploy do batch 298 roda `syncBaseBranchWithOrigin`:
   `git fetch origin base-desenvolvimento` → **lê `rev-parse FETCH_HEAD`**.
   Entre o fetch e o rev-parse, o fetch concorrente da feat sobrescreveu
   `FETCH_HEAD` com o tip da feat (`5de1cd5b`).
3. `pureLag` passou (base local `238d1201` é ancestral do tip da feat) →
   `merge --ff-only 5de1cd5b` **contaminou a base local** (reflog 17:13:18).
4. Compose: membros já "contidos" na base contaminada → `composed.commit = 5de1cd5b`.
5. Promote: gate `merge-base --is-ancestor expected base-LOCAL` → verdadeiro →
   **push pulado**. O remoto nunca recebeu o commit.
6. Script remoto: fetch do origin REAL (`9287784f`) → ancestralidade falha →
   `deploy_failed`. O reset do script devolveu a base local a `9287784f`
   (reflog 17:22:39).

## Correção (branch `fix/deploy-fetch-head-race`)

Regra: **nunca ler `FETCH_HEAD` após fetch em repositório compartilhado** —
usar a ref remota rastreada por-branch (`refs/remotes/origin/<branch>`),
imune a fetch concorrente de outra branch. Pontos corrigidos:

1. `DeployConsumer.syncBaseBranchWithOrigin` — fonte do sync (local do incidente).
2. `DeployConsumer.resolveOriginBaseCommit` — caminho de promote de bloco (GF11).
3. `DeployConsumer.composeBlockBatch` — fonte da feat no compose de bloco.
4. `features/feature-sync-exec.resolveFeatureStartPoint` — mesmo padrão de
   `resolveBaseHead` (que já era race-safe).

Endurecimento adicional: `promote()` gateia "já promovido" e compõe o worktree
contra a **ref rastreada do remoto de push** (não contra o ref local, que pode
estar contaminado por qualquer outro fluxo); ilegível (offline), degrada para
o comportamento local vigente.

## Validação

- Regressão com git real: `test/deploy-fetch-head-race.test.ts` — reproduz a
  contaminação (fetch da feat sobrescreve FETCH_HEAD; base local ff'd para M)
  e prova que (a) o sync vai ao origin real e (b) o promote publica no origin
  mesmo com a base local contaminada. **O teste de promote falha no código
  anterior** (evidência de que captura o bug).
- Guarda estrutural: testes de sync/promote/bloco afirmam que `FETCH_HEAD`
  nunca é consultado.
- Suíte completa motor-v3 + typecheck: ver resultado no commit/veredito.

## Lição durável

Todo `git fetch` seguido de leitura de estado em repositório compartilhado
por fluxos concorrentes deve ler a **ref rastreada por-branch**
(`refs/remotes/<remote>/<branch>`), nunca `FETCH_HEAD`. E gates de
"já publicado" devem consultar o **remoto**, não o ref local — o ref local é
cache, o remoto é a verdade.
