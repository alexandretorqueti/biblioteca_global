# Backfill de nomes de modelo em `motor_agent_sessions` (migration 0118)

Tarefa task-p2-1888, subtarefa 4 — "Médias de Modelos: duraÃ§Ã£o via sessões +
normalização de nomes de modelo (gravador + backfill)".

## Contexto

A coluna `motor_agent_sessions.model` era gravada como string livre com
notações inconsistentes (mesmo modelo com/sem prefixo de provider; variantes
de quantização/tamanho). O relatório "Médias de Modelos" agregava por nome
fragmentado e os modelos atuais não apareciam. A correção tem três partes:

1. **Gravador** (subtarefa 1): normalização na escrita via
   `motor-v3/src/shared/modelNameNormalizer.ts` (espelho fiel em
   `projects/gerenteagentes/api/model-name-normalizer.ts`, paridade travada
   por teste).
2. **Leitura defensiva** (subtarefa 2): agregação por nome canônico no
   relatório (`gerenteagentes.service.ts` → `normalizeModelName`).
3. **Backfill histórico** (subtarefa 4 — ESTE documento): migration
   `projects/gerenteagentes/migrations/0118_motor_agent_sessions_model_backfill.sql`
   que aplica a mesma forma canônica às linhas já gravadas, com auditoria e
   reversibilidade.

## Mapeamento (fonte única: normalizador)

O mapeamento alias→canônico é extraído de `ALIAS_GROUPS`/`PROVIDER_PREFIXES`
do normalizador (`motor-v3/src/shared/modelNameNormalizer.ts`), restrito a
aliases ≠ canônico. O teste
`motor-v3/test/model-backfill-migration.test.ts` valida que TODO alias
mapeável do levantamento de produção aparece no UPDATE correspondente e que
nenhum alias fora do mapeamento é incluído.

Grupos cobertos (levantamento `SELECT DISTINCT model FROM
motor_agent_sessions`, produção 2026-12-06):

| Canônico | Aliases observados |
|---|---|
| `qwen3.8-flash-next` | `:125b-a6b-q8_0`, `:125b-a6b-q4_K_M`, `@q4_k_xl`, `@q8_0`, `-q8` (+ variantes defensivas `:125b-a6b`, `-q4_k_m`, `-q4_k_xl`) |
| `openai/gpt-5.6-luna` | `gpt-5.6-luna` |
| `openai/gpt-5.6-sol` | `gpt-5.6-sol` |
| `openai/gpt-5.6-terra` | `gpt-5.6-terra` |
| `openai/gpt-6-luna` | `gpt-6-luna` |
| `alibaba/qwen3.8-flash` | `qwen3.8-flash` |
| `alibaba/qwen3.8-max` | `qwen3.8-max` |
| `alibaba/qwen3.7-max` | `qwen3.7-max` |
| `alibaba/qwen3.7-plus` | `qwen3.7-plus` |
| `alibaba/qwen4-max` | `qwen4-max` |

**Não mapeados (preservados verbatim — decisão registrada na subtarefa 1):**
modelos legados sem grupo de alias confirmado em produção
(`qwen3.8:27b-mtp-q8_0`, `qwen3.8-27b-awq`, `deepseek-r1:70b`, `r1-70b-fixed`,
`125b-turno`, `27b-fixed`, `Qwen3-Coder-Next:q4_K_M`, `qwen3.8-omni-flash`,
`ollama/*`, `qwen4-35b-a3b`, `ornith-*`, `webai/gemini`, `unknown`).
Normalizá-los "na força" apagaria informação real.

## Idempotência (dupla camada)

1. Cada UPDATE tem guarda `AND model <> '<canônico>'` — re-executado após o
   backfill, nada é alterado (linhas já canônicas ficam fora do filtro).
2. Auditoria via `INSERT ... SELECT ... WHERE NOT EXISTS` — um segundo
   INSERT nas mesmas linhas não insere nada (a tabela tem
   `UNIQUE(session_id)`).

A ordem dos statements é **auditoria primeiro, UPDATE depois**: o
`model_original` capturado é sempre o valor PRÉ-backfill (um UPDATE antes da
auditoria perderia o original).

## Auditoria pré-backfill (produção, 2026-12-06)

Levantamento `SELECT DISTINCT model, COUNT(*) FROM motor_agent_sessions
GROUP BY model` (total: 1271 sessões, 37 modelos distintos):

| model | sessões |
|---|---|
| qwen3.8-flash | 388 |
| gpt-5.6-luna | 159 |
| openai/gpt-5.6-luna | 140 |
| alibaba/qwen3.7-plus | 112 |
| qwen3.8-max | 70 |
| qwen3.8-27b-awq | 48 |
| gpt-5.6-terra | 41 |
| qwen3.7-max | 37 |
| qwen3.8:27b-mtp-q8_0 | 30 |
| qwen3.7-plus | 29 |
| qwen3.8-flash-next:125b-a6b-q8_0 | 26 |
| r1-70b-fixed | 23 |
| deepseek-r1:70b | 18 |
| 125b-turno | 18 |
| Qwen3-Coder-Next:q4_K_M | 14 |
| qwen3.8-flash-next@q4_k_xl | 12 |
| deepseek/deepseek-v4-flash | 12 |
| qwen3.8-flash-next:125b-a6b-q4_K_M | 11 |
| qwen3.8:27b | 11 |
| qwen3.8-27b-turbo-fable-cold-fusion-735-882-heretic-uncensored-neo-coder-max-mtp | 11 |
| qwen3.8-flash-next@q8_0 | 8 |
| qwen3.8-omni-flash | 7 |
| gpt-5.6-sol | 7 |
| ollama/qwen3.5:27b | 6 |
| ollama/qwen3.5:122b | 5 |
| qwen4-35b-a3b | 5 |
| ollama/qwen2.5-coder:32b | 4 |
| qwen4-max | 4 |
| ornith-1.5:397b | 3 |
| 27b-fixed | 3 |
| ollama/qwen3-coder-next:latest | 2 |
| qwen3.8-flash-next-q8 | 2 |
| gpt-6-luna | 1 |
| ornith-397b-turno | 1 |
| ollama/qwen3.8:27b-bf16 | 1 |
| unknown | 1 |
| webai/gemini | 1 |

Linhas que serão alteradas pelo backfill (aliases mapeados, != canônico):
**801 de 1271** (63%). Cobertura conferida no banco: 59/59 linhas
`LIKE '%flash-next%'` estavam no mapeamento.

## Auditoria pós-backfill (contagem por modelo canônico, esperada)

Aplicada a migration 0118, a contagem por modelo passa a:

| model (canônico) | sessões |
|---|---|
| alibaba/qwen3.8-flash | 388 |
| openai/gpt-5.6-luna | 299 |
| alibaba/qwen3.7-plus | 141 |
| alibaba/qwen3.8-max | 70 |
| qwen3.8-27b-awq | 48 |
| openai/gpt-5.6-terra | 41 |
| alibaba/qwen3.7-max | 37 |
| qwen3.8:27b-mtp-q8_0 | 30 |
| qwen3.8-flash-next | 59 |
| r1-70b-fixed | 23 |
| deepseek-r1:70b | 18 |
| 125b-turno | 18 |
| Qwen3-Coder-Next:q4_K_M | 14 |
| deepseek/deepseek-v4-flash | 12 |
| qwen3.8:27b | 11 |
| qwen3.8-27b-turbo-fable-cold-fusion-735-882-heretic-uncensored-neo-coder-max-mtp | 11 |
| qwen3.8-omni-flash | 7 |
| openai/gpt-5.6-sol | 7 |
| ollama/qwen3.5:27b | 6 |
| ollama/qwen3.5:122b | 5 |
| qwen4-35b-a3b | 5 |
| ollama/qwen2.5-coder:32b | 4 |
| alibaba/qwen4-max | 4 |
| ornith-1.5:397b | 3 |
| 27b-fixed | 3 |
| ollama/qwen3-coder-next:latest | 2 |
| openai/gpt-6-luna | 1 |
| ornith-397b-turno | 1 |
| ollama/qwen3.8:27b-bf16 | 1 |
| unknown | 1 |
| webai/gemini | 1 |

(31 modelos distintos após o backfill; total inalterado: 1271 sessões.)

> A contagem real pré/pós deve ser registrada no relatório da subtarefa após
> a aplicação em produção (a migration roda no deploy blue-green via
> `ApplyProjectMigrationsCli`; NÃO executar SQL direto no banco de produção).

## Tabela de auditoria

`motor_agent_sessions_model_backfill_audit` (additive, criada pela própria
migration):

| coluna | tipo | descrição |
|---|---|---|
| `id` | bigint unsigned PK | auto-incremento |
| `session_id` | bigint unsigned NOT NULL UNIQUE | id da sessão em `motor_agent_sessions` |
| `model_original` | varchar(200) NOT NULL | valor ANTES do backfill |
| `model_novo` | varchar(200) NOT NULL | valor canônico aplicado |
| `backfilled_at` | timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP | quando |

## Reversibilidade (script de restauração)

Para reverter o backfill (restaura `model_original` em todas as linhas
auditadas):

```sql
UPDATE motor_agent_sessions mas
  JOIN motor_agent_sessions_model_backfill_audit a ON a.session_id = mas.id
  SET mas.model = a.model_original;
```

Após a reversão, para limpar a auditoria (opcional, só se o backfill for
reaplicado do zero):

```sql
TRUNCATE TABLE motor_agent_sessions_model_backfill_audit;
```

A reversão é segura porque a auditoria captura o valor original de cada
linha alterada antes do UPDATE (ordem auditoria→UPDATE da migration).

## Aplicação em produção

Segue o pipeline normal do motor: deploy blue-green → container novo executa
`projects/gerenteagentes/motor-v3/dist/deploy/ApplyProjectMigrationsCli.js`
(drizzle migrate sobre `projects/gerenteagentes/migrations`, advisory lock
`motor:project-migrations`, antes da troca de tráfego). A migration é aplicada
uma única vez por hash em `__drizzle_migrations`. Não executar SQL direto no
banco de produção.

## Validação

- Teste de contrato: `projects/gerenteagentes/motor-v3/test/model-backfill-migration.test.ts`
  (mapeamento vs normalizador, idempotência estrutural, escopo, journal).
- Dry-run de migrations no gate do Motor (MigrationDryRunExecutor) valida o
  SQL em tabelas scratch antes do deploy.
- Build/typecheck do motor-v3 e suíte de testes do projeto.
