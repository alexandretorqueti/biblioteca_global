# Investigação — Sumiço de `subtarefas.iniciada_em` desde ~2026-10-05

**Data:** 2026-12-06 · **Contexto:** tarefa `[Motor-v3] Médias de Modelos` (subtarefa 3) · **Classificação: REGRESSÃO POR OMISSÃO** (não é deprecação intencional)

## 1. Evidência de banco (fornecida pela tarefa, confirmada pelo código)

- Última `subtarefa verified` com `iniciada_em` gravada: **2026-10-05 22:04:44**.
- `duracao_segundos` **nunca** foi gravado (sempre NULL em toda a tabela) — coluna sempre existiu apenas como fallback opcional.
- Consequência no relatório "Médias de Modelos": **681 das 950** subtarefas verified sem nenhum dado de duração eram excluídas da query (`iniciada_em IS NOT NULL AND finalizada_em IS NOT NULL`), e modelos atuais (qwen4-max, qwen3.8-flash, gpt-5.6-luna…) não apareciam.

## 2. Evidência de código/histórico (git)

### Quem gravava antes (motor-v2)

- **Commit `52219d22`** (2026-08-28, `feat(motor-v2): fluxo completo com 5 fases - analyze/prepare/execute/verify/deploy`): introduziu a gravação no claim canônico de execução:
  ```ts
  // TaskWorker.ts / TaskCoordinator.ts (motor-v2)
  UPDATE projeto_640.subtarefas SET status = running, iniciada_em = NOW() WHERE id = ?
  ```
- Última forma antes da remoção — `motor-v2/src/coordinator/TaskCoordinator.ts` em `78e68d04^` (linhas 979-982):
  ```ts
  await this.db.transaction(async (tx) => {
    await this.registerActiveExecution(executionId, subtask.taskExternalId, subtask.id, "execute", tx)
    await tx.query("UPDATE subtarefas SET status = 'running', iniciada_em = NOW() WHERE id = ?", [subtask.id])
  })
  ```
  Gravação **dentro da mesma transação** do claim `pending → running`, junto do registro de execução ativa — coerente com o invariante "presença persistida e status running nascem juntos".

### Quem removeu

- **Commit `78e68d04`** (2026-10-10 16:38 UTC, `motor-v3: tarefa task-p2-967, subtarefa 1`): removeu **141 arquivos** de `motor-v2/` (TaskCoordinator.ts, TaskWorker.ts, etc.) na migração para o motor-v3. O writer de `iniciada_em` saiu junto.
- **Não existe nenhuma decisão registrada** (docs, ADR, mensagem de commit) deprecando `iniciada_em`. A mensagem de `78e68d04` não menciona o campo. Conclusão: **omissão da reescrita v2→v3**, não deprecação.
- A janela de dados (~2026-10-05 como última gravação vs. remoção em 2026-10-10) é compatível com o deploy da branch da tarefa 967 ter sido produzido/validado um pouco antes do merge do commit de remoção; o que importa é que **a partir da remoção não há mais writer**.

### Estado atual no motor-v3 (antes desta correção)

- `projects/gerenteagentes/schema.ts` L634-635: colunas `duracaoSegundos` (`duracao_segundos`, int) e `iniciadaEm` (`iniciada_em`, timestamp) continuam definidas.
- `grep -rn "iniciada_em\|iniciadaEm" projects/gerenteagentes/motor-v3/src` → **zero writers** (somente leitura no relatório `api/gerenteagentes.service.ts`).

## 3. Correção aplicada (regressão)

Restaurada a gravação nos **dois caminhos de claim canônico `pending → running`** do `MySqlDevelopmentExecutionRepository` (`src/execution/DevelopmentExecutionRepository.ts`), mantendo o padrão v2 (mesma transação do claim):

| Caminho | Caller | Correção |
|---|---|---|
| `reserveNextSubtask` (L454) | `TaskExecutionReconciler` / gatilhos de prontidão via `DevelopmentExecutionConsumer` | `SET status='running', provider=?, updated_at=NOW(), iniciada_em = COALESCE(iniciada_em, NOW())` |
| `reserveNextSubtaskInTransaction` (L1733) | `completeVerification` (L791) e `completeNoCodeExecution` (L1584) — encadeamento da próxima subtarefa | idem, com `COALESCE` |

Decisões de implementação:

- **`COALESCE(iniciada_em, NOW())`** em vez de `NOW()` puro: preserva o timestamp da **primeira** execução em re-queues/retomadas (`handleLoopAbortedExecution` devolve running→pending; depois o re-claim não deve sobrescrever o início original). É uma melhoria consciente sobre o v2 (que sobrescrevia a cada claim).
- **Caminhos NÃO tocados** (decisão documentada): `reopenTimedOutExecutionForRecovery` (failed→running, L1028), `claimPendingExecutionForRecovery` (pending→running de recuperação de sessão, L1044) e demais transições de recuperação. São reclaim de execuções já iniciadas/interrompidas — não são o "início" da subtarefa; o início original (quando houve) já está gravado. Escopo mínimo: só o claim canônico de início de execução.
- **`duracao_segundos` intocado** — permanece coluna opcional de fallback do relatório, sem writer novo (critério da subtarefa).
- Transação de conclusão de subtarefa (`completeVerification`/`finishExecution`) intocada além do UPDATE de claim citado.

## 4. Teste de regressão

`projects/gerenteagentes/motor-v3/test/subtask-iniciada-em-on-reserve.test.ts` (4 testes, verdes):

1. `reserveNextSubtask` emite o UPDATE de claim com `iniciada_em = COALESCE(iniciada_em, NOW())`;
2. a gravação acontece na mesma transação do claim (beginTransaction/commit, sem rollback);
3. o UPDATE não toca `duracao_segundos`;
4. `reserveNextSubtaskInTransaction` (caminho do encadeamento pós-verificação) também grava `iniciada_em`.

Testes linkeados reexecutados verdes: `reserve-subtask-generation-filter` (6), `subtask-execution-correlation-scope` (7), `dev-model-cooldown-capacity-wait` (8), `development-execution-consumer` (5), `development-execution-completion-intent` (6) — 32/32. `npx tsc --noEmit` limpo.

## 5. Efeito esperado

Com esta correção no ar, novas subtarefas execution voltam a ter `iniciada_em`. O relatório "Médias de Modelos" (corrigido pela subtarefa 1) passa a usar as sessões de desenvolvimento como fonte primária — a recuperação do legado histórico fica a cargo do backfill/normalização das demais subtarefas, e o fallback de timestamps volta a ser útil para subtarefas executadas após este deploy.
