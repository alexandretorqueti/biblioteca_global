# Subtarefa 1951 — Resumo Executivo

**Tarefa:** task-p2-1213 (T8 — Wiring da revisão)  
**Subtarefa:** 1951  
**Status:** ⚠️ **BLOQUEADO** — especificação requer modificação fora do escopo

## O que foi pedido

A especificação exige injetar um callback de revisão como **10º argumento posicional** de `this.worker.executeTask` em `SubtaskExecutionConsumer.ts`.

## O problema

O `WorkerLauncher.executeTask` (motor-v3/src/worker-launcher/WorkerLauncher.ts:135) tem apenas **9 parâmetros**:

```typescript
async executeTask(
  context, taskDescription, models, onModelFailure, runDifferentialGate,
  allowNoChanges, deadlineAt, allowLegacyNoCodeEvidence, completionKind
): Promise<WorkerResult>
```

**Não há 10º parâmetro.** Adicioná-lo exigiria modificar o `WorkerLauncher`, o que está **fora do escopo** desta subtarefa.

## O que foi feito

### ✅ Implementado e mantido
1. **Módulo `reviewWiring.ts`** (novo, 100 linhas) — Fábrica de callback com fail-safe.
2. **Interface `SubtaskExecutionContext` estendida** (+6 linhas) — Campos `analystAgentId` e `taskNumericId` adicionados à query SQL.

### ⚠️ Revertido (causava erros de typecheck)
3. **`SubtaskExecutionConsumer.ts`** — Parâmetro opcional no construtor, lógica de gate, callback.
4. **`start.ts`** — Instanciação do `SubtaskReviewRunner` e passagem ao consumer.

## Testes

- ✅ **30/30 testes** do `subtask-execution-consumer.test.ts` passam.
- ✅ **Typecheck verde** (sem erros).
- ✅ **240/250 testes** da suíte completa passam (10 falham por falta de MySQL, não relacionadas às mudanças).

## Bloqueio

**Causa raiz:** A especificação assume que o `WorkerLauncher.executeTask` suporta um 10º parâmetro para callback de revisão, mas a assinatura atual tem apenas 9 parâmetros.

**Opções para desbloquear:**
- **Opção A:** Modificar o `WorkerLauncher` (fora do escopo atual).
- **Opção B:** Injetar o callback de outra forma (redesenhar abordagem).
- **Opção C:** Revisar a especificação com o autor da tarefa.

## Recomendação

**Recomendo Opção C:** revisar a especificação antes de prosseguir. A implementação atual fica em estado intermediário (código presente mas não funcional), o que pode causar confusão em futuras subtarefas.

## Arquivos modificados (estado final)

```
A projects/gerenteagentes/motor-v3/src/review/reviewWiring.ts (novo, 100 linhas)
M projects/gerenteagentes/motor-v3/src/execution/DevelopmentExecutionRepository.ts (+6 linhas)
A SUBTAREFA-1951-RELATORIO-BLOQUEIO.md (relatório detalhado)
A SUBTAREFA-1951-RESUMO.md (este resumo)
```

---

**Gerado em:** 2026-12-07 17:45 BRT  
**Executado por:** Desenvolvedor OpenClaw (subtarefa 1951)
