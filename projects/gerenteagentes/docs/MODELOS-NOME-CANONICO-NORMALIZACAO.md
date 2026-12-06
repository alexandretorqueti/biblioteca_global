# Nomes de modelo em `motor_agent_sessions.model` — forma canônica e regra de normalização

**Tarefa:** task-p2-1885/1888 — "Médias de Modelos: duração via sessões + normalização de nomes de modelo (gravador + backfill)"
**Data de consolidação:** 2026-12-06 (subtarefa 5)
**Fonte de verdade (código):** `projects/gerenteagentes/motor-v3/src/shared/modelNameNormalizer.ts`
**Espelho (leitura na API):** `projects/gerenteagentes/api/model-name-normalizer.ts`
**Paridade travada por teste:** `projects/gerenteagentes/api/__tests__/model-name-normalizer-paridade.spec.ts`
**Runbook do backfill histórico:** `BACKFILL-NOMES-MODELO-MOTOR-AGENT-SESSIONS.md`
**Lógica do relatório que consome:** `RELATORIO-MEDIAS-MODELOS.md`

## 1. Por que existe normalização

A coluna `motor_agent_sessions.model` era gravada como string livre com
notações inconsistentes: o mesmo modelo aparecia com e sem prefixo de provider
(`gpt-5.6-luna` vs `openai/gpt-5.6-luna`; `qwen3.8-flash` vs
`alibaba/qwen3.8-flash`) e em variantes de quantização/tamanho
(`qwen3.8-flash-next:125b-a6b-q8_0` vs `qwen3.8-flash-next@q8_0` vs
`qwen3.8-flash-next-q8`). Resultado: fragmentação em várias linhas no
relatório "Médias de Modelos".

Decisão registrada (subtarefa 1, 2026-12-06): **manter o identificador como
vem do Console**, completando o prefixo de provider quando conhecido.

## 2. Forma canônica (regra)

1. **Identificador como vem do Console, com prefixo de provider quando
   conhecido.** Ex.: `openai/gpt-5.6-luna`, `alibaba/qwen3.8-flash`. Quando o
   identificador NÃO tem provider e o modelo está na tabela
   `PROVIDER_PREFIXES`, o prefixo é completado (`gpt-5.6-luna` →
   `openai/gpt-5.6-luna`).
2. **Variantes de quantização/tamanho de um mesmo modelo físico são unificadas**
   no id canônico do grupo (`ALIAS_GROUPS`). Os grupos só contêm aliases
   **confirmados no levantamento de produção** (`SELECT DISTINCT model FROM
   motor_agent_sessions`, 2026-12-06). Exemplo: as 4 granularidades de
   `qwen3.8-flash-next` (llama.cpp 125b-a6b em q4_K_M/q8_0/q4_k_xl/q8) →
   `qwen3.8-flash-next` (sem sufixo de quantização).
3. **Aliases legados sem grupo confirmado são preservados verbatim**
   (`125b-turno`, `27b-fixed`, `r1-70b-fixed`, `deepseek-r1:70b`,
   `ollama/*`, `qwen3.8-27b-awq`, `Qwen3-Coder-Next:q4_K_M`, ...).
   Normalizar "na força" apagaria informação real. Adições futuras a
   `ALIAS_GROUPS`/`PROVIDER_PREFIXES` devem citar evidência do levantamento.
4. **Sentinelas preservados verbatim:** `''`, `console-default`, `unknown`.

### Grupos de alias cobertos (levantamento de produção 2026-12-06)

| Canônico | Aliases |
|---|---|
| `qwen3.8-flash-next` | `:125b-a6b-q8_0`, `:125b-a6b-q4_K_M`, `@q4_k_xl`, `@q8_0`, `-q8` (+ defensivos `:125b-a6b`, `-q4_k_m`, `-q4_k_xl`) |
| `openai/gpt-5.6-luna` | `gpt-5.6-luna` |
| `openai/gpt-5.6-sol`, `openai/gpt-5.6-terra`, `openai/gpt-6-luna` | sem provider |
| `alibaba/qwen3.8-flash`, `alibaba/qwen3.8-max`, `alibaba/qwen3.7-max`, `alibaba/qwen3.7-plus`, `alibaba/qwen4-max` | sem provider |
| `deepseek/deepseek-v4-flash`, `deepseek/deepseek-v4-pro` | sem provider (via `PROVIDER_PREFIXES`) |

## 3. Contrato da função

`normalizeModelName(raw: string): string` — **função pura, idempotente
(`n(n(x)) === n(x)`), NUNCA lança exceção**; qualquer entrada inesperada
devolve a entrada como fallback seguro (trim quando string; não-string devolve
a própria entrada). `normalizeModelNameOr(raw: unknown, fallback: string):
string` — variante para caminhos de escrita que exigem string obrigatória.

Regra genérica de sufixo de quantização (`QUANTIZATION_SUFFIX_RE`): remove
sufixos `:...`, `@...`, `-q8_0`, `-q4_K_M` etc. do final do id base, MAS só
aceita o resultado quando pertence a um grupo de alias conhecido ou tem
prefixo de provider mapeado (evita perda de informação em modelos não
mapeados).

## 4. Onde a normalização é aplicada

| Lado | Local | Uso |
|---|---|---|
| **Escrita (gravadores)** | `motor-v3/src/start.ts` L624/L634 (INSERT sessão development) e L686 (INSERT sessão baseline_fix), via `normalizeModelNameOr(input.model, 'console-default')` | todos os INSERTs de `motor_agent_sessions.model`. Grep exaustivo (subtarefa 1) confirmou que NÃO há outros writers da coluna; demais `UPDATE motor_agent_sessions` mexem só em status/timestamps/métricas. `primitives/session.ts` não grava a coluna (só session-key). |
| **Leitura (defensiva)** | `api/gerenteagentes.service.ts` → `listarMediasModelos` agrega por `normalizeModelName(model)` | relatório Médias de Modelos agrega por nome canônico mesmo antes do backfill histórico (legado fragmentado não polui a tela). |
| **Histórico** | migration `projects/gerenteagentes/migrations/0118_motor_agent_sessions_model_backfill.sql` | backfill idempotente com auditoria (runbook no doc de backfill). |

**Nota de escopo (registrada, fora do escopo da tarefa):**
`analyst_task_sessions.model` e `motor_active_executions.model` NÃO são
normalizadas. Obs.: o `registerDevelopmentLease` chamado junto ao INSERT de
sessão DEV recebe o modelo já normalizado (lease e sessão consistentes).

## 5. Arquitetura do espelho (por que dois arquivos)

motor-v3 é um pacote ESM autocontido (rootDir próprio) e a API NestJS não
importa o código-fonte dele em runtime — padrão já consolidado no projeto
(mesmo de `api/deploy-bloco-motivos.ts` e `api/generation-telegram-notifier.ts`).
A duplicação é deliberada e a **paridade é travada por teste**:
`api/__tests__/model-name-normalizer-paridade.spec.ts` compara as duas
implementações sobre os mesmos fixtures (aliases de produção, canônicos,
degenerados, whitespace, case). Qualquer mudança no original DEVE ser
replicada no espelho.

## 6. Testes

- `motor-v3/test/model-name-normalizer.test.ts` — 15 testes: grupos de alias
  de produção, prefixo de provider, unificação de quantização, preservação de
  aliases sem grupo, idempotência, nunca-lança, `normalizeModelNameOr`.
- `api/__tests__/model-name-normalizer-paridade.spec.ts` — paridade
  espelho×original.
- `motor-v3/test/model-backfill-migration.test.ts` — migration 0118 ×
  normalizador + idempotência estrutural + escopo + journal.
- `api/__tests__/relatorios-medias-modelos.spec.ts` — agregação defensiva na
  leitura (aliases fragmentados → uma linha).
