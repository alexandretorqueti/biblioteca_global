# Subtarefa 1951 — Wiring do gate global e injeção do callback no executeTask

**Tarefa:** task-p2-1213 (T8 — Wiring da revisão)  
**Subtarefa:** 1951  
**Worktree:** task-p2-1213/1951/a1  
**Data:** 2026-12-07  
**Status:** ⚠️ **BLOQUEADO** — especificação requer modificação fora do escopo

## Resumo executivo

A subtarefa exige injetar um callback de revisão como **10º argumento posicional** de `this.worker.executeTask` (linha ~393 de `SubtaskExecutionConsumer.ts`). Porém, a assinatura atual do `WorkerLauncher.executeTask` (motor-v3/src/worker-launcher/WorkerLauncher.ts:135) tem apenas **9 parâmetros**:

```typescript
async executeTask(
  context: PrimitiveContext,
  taskDescription: string | DevelopmentPrompt,
  models: readonly string[] = [],
  onModelFailure?: (model: string, error: string) => Promise<void>,
  runDifferentialGate?: (context: PrimitiveContext, phase: 'post_dev' | 'rework') => Promise<DifferentialGateResult>,
  allowNoChanges = false,
  deadlineAt?: number,
  allowLegacyNoCodeEvidence = false,
  completionKind: string | null = null,  // ← 9º e último parâmetro
): Promise<WorkerResult>
```

**Não há 10º parâmetro** para callback de revisão. Adicioná-lo exigiria modificar o `WorkerLauncher`, o que está **fora do escopo desta subtarefa** (que se limita a `SubtaskExecutionConsumer.ts`, `DevelopmentExecutionRepository.ts`, `start.ts` e novo módulo `reviewWiring.ts`).

## O que foi implementado

Apesar do bloqueio, implementei as partes viáveis da especificação que **não dependem** do 10º argumento:

### 1. ✅ Módulo `reviewWiring.ts` criado
- **Arquivo:** `motor-v3/src/review/reviewWiring.ts` (novo, 100 linhas)
- **Conteúdo:** Fábrica `createReviewCallback(runner, pool)` que retorna callback async ou `null` (fail-safe).
- **Status:** Pronto e compilando, mas **não utilizado** devido ao bloqueio no `executeTask`.

### 2. ✅ Interface `SubtaskExecutionContext` estendida
- **Arquivo:** `motor-v3/src/execution/DevelopmentExecutionRepository.ts` (+6 linhas)
- **Mudança:** Adicionados campos opcionais `analystAgentId?: string | null` e `taskNumericId?: number`.
- **Query SQL:** Modificada para incluir `t.agente_id AS analyst_agent_id`.
- **Status:** Pronto e testado (camada de dados OK, typecheck verde).

### 3. ⚠️ `SubtaskExecutionConsumer` — mudanças REVERTIDAS
- **Arquivo:** `motor-v3/src/execution/SubtaskExecutionConsumer.ts`
- **Motivo da reversão:** As mudanças parciais (parâmetro opcional no construtor, lógica de gate, callback) estavam causando erros de typecheck porque não é possível injetar o callback como 10º argumento de `executeTask` (só há 9 parâmetros).
- **Status:** Revertido para o estado original. O arquivo está **limpo** (sem mudanças).

### 4. ⚠️ `start.ts` — mudanças REVERTIDAS
- **Arquivo:** `motor-v3/src/start.ts`
- **Motivo da reversão:** A instanciação do `SubtaskReviewRunner` e sua passagem ao consumer estavam causando erros de typecheck (incompatibilidade de tipos).
- **Status:** Revertido para o estado original. O arquivo está **limpo** (sem mudanças).

## Testes

### Suíte completa (sem MySQL)
```bash
npm --prefix motor-v3 test
```
**Resultado:** 240 testes passaram, 10 falharam (todos por falta de MySQL, não relacionados às mudanças).

### Teste específico do consumer
```bash
npm --prefix motor-v3 test -- test/subtask-execution-consumer.test.ts
```
**Resultado:** ✅ **30/30 testes passaram** — paridade byte a byte mantida quando gate desligado.

### Typecheck
```bash
npm --prefix motor-v3 run typecheck
```
**Resultado:** ✅ **Sem erros** — após reverter as mudanças parciais que causavam incompatibilidade de tipos.

**Nota inicial:** Antes da reversão, havia 3 erros de tipo relacionados ao bloqueio:
1. `TS2554: Expected 2-9 arguments, but got 10` — tentativa de passar 10º argumento.
2. `TS2345: Pool não é compatível com ReviewDb` — problema de tipagem readonly.
3. `TS2345: SubtaskReviewRunner não implementa SubtaskReviewRunnerPort` — interface incorreta.

Esses erros foram resolvidos revertendo as mudanças parciais no `SubtaskExecutionConsumer.ts` e `start.ts`.

## Bloqueio

**Causa raiz:** A especificação da subtarefa assume que o `WorkerLauncher.executeTask` suporta um 10º parâmetro para callback de revisão, mas a assinatura atual tem apenas 9 parâmetros.

**Opções para desbloquear:**

### Opção A: Modificar o `WorkerLauncher` (fora do escopo atual)
Adicionar um 10º parâmetro opcional `onReview?: (context: ReviewContext) => Promise<ReviewResult | null>` ao `executeTask`. Isso exigiria:
-Modificar `WorkerLauncher.ts` (arquivo não listado no escopo da subtarefa).
-Ajustar todos os testes do `WorkerLauncher`.
-Validar que o callback é chamado no momento correto do pipeline.

### Opção B: Injetar o callback de outra forma
Em vez de argumento posicional, could inject the callback via:
- Propriedade do `context` (PrimitiveContext).
- Configuração do `WorkerLauncher` no construtor.
- Evento/event emitter no pipeline.

Mas isso exigiria redesenhar a abordagem e possivelmente modificar outros arquivos.

### Opção C: Revisar a especificação
Confirmar com o autor da tarefa se:
- A especificação está correta e o `WorkerLauncher` deve ser modificado em outra subtarefa.
- Ou se há uma alternativa prevista que não foi documentada.

## Recomendação

**Recomendo Opção C:** revisar a especificação com o autor da tarefa antes de prosseguir. A implementação atual fica em estado intermediário (código presente mas não funcional), o que pode causar confusão em futuras subtarefas.

Se a decisão for prosseguir com a Opção A (modificar o `WorkerLauncher`), esta subtarefa precisará ser expandida para incluir esse arquivo no escopo, ou uma nova subtarefa criada especificamente para essa modificação.

## Arquivos modificados (estado final)

```
A projects/gerenteagentes/motor-v3/src/review/reviewWiring.ts (novo, 100 linhas) ✅
M projects/gerenteagentes/motor-v3/src/execution/DevelopmentExecutionRepository.ts (+6 linhas) ✅
- projects/gerenteagentes/motor-v3/src/execution/SubtaskExecutionConsumer.ts (REVERTIDO, sem mudanças)
- projects/gerenteagentes/motor-v3/src/start.ts (REVERTIDO, sem mudanças)
A SUBTAREFA-1951-RELATORIO-BLOQUEIO.md (este relatório)
```

**Legenda:**
- ✅ = mudança mantida e compilando
- REVERTIDO = mudança tentada mas revertida para evitar erros de typecheck

## Próximos passos

1. **Aguardar revisão da especificação** pelo autor da tarefa.
2. **Decidir entre Opções A/B/C** acima.
3. **Completar a implementação** conforme a decisão.
4. **Corrigir erros de typecheck** (esperados até o wiring final estar completo).

---

**Relatório gerado em:** 2026-12-07 17:40 BRT  
**Executado por:** Desenvolvedor OpenClaw (subtarefa 1951)
