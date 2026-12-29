# Configuração `motor.postdeploy.require_idle` — repouso do pipeline para o pós-deploy

- **Status:** vigente (implementado na tarefa task-p2-1401; gate de início desde task-p2-1385 subtarefa 3, extensão à lane de pausa/yield nesta subtarefa)
- **Localização da chave:** tabela `motor_configuracoes`, coluna `valor` (JSON), chave `motor.postdeploy.require_idle` (boolean). Não há migration nova nem chave nova — a chave já existia e é reaproveitada integralmente.

## O que a flag controla

Decide se a verificação pós-deploy respeita o **repouso do motor** (sem subtarefas `running/delivered/verifying`, sem análise em voo e sem test_gate_jobs pendentes — predicado canônico em `src/shared/motorIdlePredicate.ts`). A decisão vale nos DOIS pontos:

| Gate | Onde | Efeito quando DESLIGADA (`false`) |
|---|---|---|
| **Início** | `PostDeployVerifier.pipelineIsIdleForPostDeploy` / `handle()` (~gate `pipeline_idle`) | A verificação pós-deploy pode iniciar mesmo com o pipeline ocupado (comportamento histórico); não reemite por `postdeploy_pipeline_busy`. |
| **Pausa/yield** | `PostDeployYieldReconciler.reconcile()` (lane task-p2-1385 subtarefa 4) | Uma verificação EM ANDAR **não é pausada** quando o pipeline reativa; short-circuit antes da consulta de ociosidade, sem nenhum yield/log de pausa. |

Ambos os consumidores leem a MESMA fonte única: `postDeployRequiresIdleQuery(pool)` em `src/shared/motorIdlePredicate.ts` ("quem conta e quem usa compartilham a decisão" — o SQL da flag existe em um único lugar).

## Semântica dos valores (fail-safe LIGADO por default)

| Valor persistido em `motor_configuracoes.valor` | Resultado |
|---|---|
| ausente (sem linha na tabela) | **LIGADO** (default fail-safe — comportamento novo é o padrão) |
| `null`, string vazia `''`, `'true'`, `'1'`, boolean/number ≠ 0 | **LIGADO** |
| `'false'`, `'0'`, boolean false, number 0 | **DESLIGADO** (comportamento histórico) |
| qualquer outro valor fora do vocabulário | **LIGADO** + `console.warn` (valor inesperado nunca desliga silenciosamente) |
| erro de leitura da consulta (ex.: tabela indisponível) | **LIGADO** + `console.warn` (falha de banco NUNCA perde a configuração; o fluxo seguinte decide) |

A falha de leitura é tratada como ligada nos DOIS consumidores (`PostDeployVerifier` via delegação e `PostDeployYieldReconciler`).

## Exemplos de SQL

```sql
-- DESLIGAR: pós-deploy ignora repouso (início E pausa). Reversível sem deploy.
INSERT INTO motor_configuracoes (chave, tipo, valor, valor_padrao, regra_validacao, descricao)
VALUES ('motor.postdeploy.require_idle', 'boolean', CAST('false' AS JSON), CAST('true' AS JSON), 'booleano',
        'Pós-deploy não espera o motor em repouso')
ON DUPLICATE KEY UPDATE valor = CAST('false' AS JSON);

-- LIGAR novamente (ou restaurar o default): apagar a linha já volta ao default fail-safe.
DELETE FROM motor_configuracoes WHERE chave = 'motor.postdeploy.require_idle';
```

Mudanças na tabela têm efeito no próximo ciclo do reconciler / próxima mensagem consumida — **sem rebuild nem restart**.

## O que esta flag NÃO altera (fronteira)

- **Dreno de deploy intocado:** `DeployRepository.isMotorIdle`, `missoes_monitor_ativas`, `execucoes_ativas` e `DeployDrainPolicy` permanecem exatamente como estão; o predicado canônico compartilhado (`isMotorIdleSql`/`isMotorIdleQuery`) não foi modificado por esta configuração.
- Janela/grace/histerese do yield (`MOTOR_POSTDEPLOY_YIELD_GRACE_MS`, delay da reemissão) são independentes da flag: quando ela está ligada, tudo funciona bit-a-bit como antes.
- A flag de ativação geral da auditoria continua sendo `motor.postdeploy_verification.active`.

## Testes de regressão

- `test/postdeploy-yield-pipeline-mysql.test.ts`: `(i)` flag desligada + pipeline ocupado ⇒ reconcile() não cede nada (zero abort/evento/outbox); `(j)` flag ligada explicitamente ⇒ comportamento atual preservado; `(k)` leitura da flag falha ⇒ fail-safe ligado (cede normalmente). Casos existentes `(a)-(h)` continuam cobrindo o fluxo com a chave ausente (default ligado).
- `test/postdeploy-gate-pipeline-idle-mysql.test.ts`: casos originais do gate de início inalterados + regressão da delegação ao reader compartilhado para cada valor persistido.
