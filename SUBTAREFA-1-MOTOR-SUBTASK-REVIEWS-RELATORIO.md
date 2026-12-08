# Subtarefa 1 — Migration motor_subtask_reviews (§5) + journal + schema.ts — RELATÓRIO FINAL

**Tarefa:** task-p2-1206 · **Subtarefa:** 1902 · **Worktree:** task-p2-1206/1902/a1 · **Data:** 2026-12-07
**Execução:** ambiente completo no worktree (node_modules raiz + motor-v3 com `.package-lock.json` OK) — todas as checagens foram rodadas com as ferramentas reais do projeto.

## Arquivos alterados/criados (escopo exato)

```
A projects/gerenteagentes/migrations/0119_motor_subtask_reviews.sql   (novo)
M projects/gerenteagentes/migrations/meta/_journal.json               (+7 linhas, só a entry 119)
M projects/gerenteagentes/schema.ts                                   (export motorSubtaskReviews)
M projects/gerenteagentes/motor-v3/test/model-backfill-migration.test.ts (ajuste obrigatório — ver §4)
```

Nenhum outro arquivo de código modificado. `motor-v3/src/db/schema.ts` e `motor-v3/drizzle` (catálogo v3) NÃO tocados. Nenhum commit realizado. Base read-only não tocada.

### 1. Migration SQL — `0119_motor_subtask_reviews.sql`
- **Numeração (decisão 1 no cabeçalho):** a tarefa reservava 0118, mas `0118_motor_agent_sessions_model_backfill.sql` já existe (journal idx 118, when 1796550000000) → próximo livre = **0119** (conferido em `migrations/` e `_journal.json` na implementação).
- DDL idêntico ao §5 de `docs/REVISAO-ANALISTA-SUBTAREFAS.md` (linhas 226–261): **28 colunas**, PK(`id`), `KEY idx_subtarefa_round (subtarefa_id, round)`, `KEY idx_outcome_pending (effective_verdict, merged_at, outcome)`; `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci` (convenção 0068/0085/0103/0118).
- **Sem FK física** em `subtarefa_id` (referência lógica; §5 define só os 2 KEYs) — decisão 2 no cabeçalho.
- **`motor_agent_sessions` NÃO alterada** — decisão 3: `close_reason` é **varchar(100) livre** (`0026_motor_session_continuity.sql` linha 13; `schema.ts` linha 679); os valores `review_approved|review_rejected|review_unavailable` cabem sem DDL; a ramificação "se enum" **não se aplica**.
- Statement único, puramente aditivo — decisão 4.

### 2. ⚠️ Bug encontrado na tentativa anterior (corrigido nesta execução)
O cabeçalho de comentários do SQL continha a string literal ``--> statement-breakpoint``. O migrator do drizzle-orm **divide o arquivo pelo marcador literal `--> statement-breakpoint`** — o comentário disparava um split falso, gerando um 2º "statement" (`necessário. ... CREATE TABLE...`) que falhava com erro de sintaxe; o `drizzle-kit migrate` saía com **exit 1 sem imprimir o erro** (spinner hanji engole o `console.error`). Correção: comentário reformulado para "marcador de breakpoint" sem o literal. Após o fix, apply real passou. **Conhecimento durável: nunca escrever o literal `--> statement-breakpoint` em comentários de migrations.**

### 3. Journal — `migrations/meta/_journal.json`
- Entrada adicionada: `{idx: 119, version: "5", when: 1796601298432, tag: "0119_motor_subtask_reviews", breakpoints: true}`.
- Validado programaticamente: 120 entries, idx sequencial (0..119) ✓, `when` estritamente monotônico (1796601298432 > 1796550000000) ✓, tag == nome do arquivo sem `.sql` ✓, diff = só +7 linhas (nenhuma outra entry alterada) ✓.

### 4. `model-backfill-migration.test.ts` (ajuste necessário, único fora do escopo literal)
O teste da migration 0118 assumia que a entrada 0118 era a **última** do journal (`entry.idx === entries.length - 1`) — premissa que **quebra inevitavelmente ao adicionar qualquer migration nova**, incluindo a exigida pelos critérios desta subtarefa. Ajuste mínimo: localizar a posição da entry 0118 e validar idx/monotonicidade contra a entrada anterior (mesma intenção de asserção; zero impacto em produção). Sem este ajuste o critério "suíte verde" é impossível.

### 5. `schema.ts` (raiz do projeto)
- `export motorSubtaskReviews = mysqlTable("motor_subtask_reviews", {...})` espelhando o DDL: mesmos nomes/colunas, bigint unsigned autoincrement PK, varchar com lengths, text/json/int, `timestamp` (`mergedAt` nullable, `createdAt` notNull defaultNow), 2 indexes via `index().on()` (padrão `motorActiveExecutions`).
- Convenção de flags: `effort_flag`/`divergent` (`tinyint(1)`) mapeados como **`boolean().notNull().default(false)`** — padrão do projeto (`funcionalidades.deploy_autorizado`, `ativo`); `opinion_index` (tinyint comum, valores 1|2) como `int()`.

## Evidências

### Apply/revert REAL em base local — `npm run db:migrate:gerenteagentes` (drizzle-kit 0.31.10, host.docker.internal:3308, banco projeto_640)
- **Pré:** tabela `motor_subtask_reviews` inexistente; `__drizzle_migrations` = 136 linhas, última = 0118 (hash `5492bae2…`, created_at 1796550000000).
- **Apply:** `npm run db:migrate:gerenteagentes` → exit 0, `[✓] migrations applied successfully!`.
- **`SHOW CREATE TABLE motor_subtask_reviews`:** 28 colunas conferidas coluna a coluna com o §5 (incl. `id bigint unsigned AUTO_INCREMENT`, `verdict varchar(20) NOT NULL`, `citations_invalid json`, `effort_flag tinyint(1) NOT NULL DEFAULT '0'`, `divergent tinyint(1) NOT NULL DEFAULT '0'`, `merged_at timestamp NULL`, `outcome_evidence varchar(400)`, `created_at timestamp NOT NULL DEFAULT (now())`), PK + exatamente os 2 KEYs esperados (information_schema.statistics), `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`. Linha em `__drizzle_migrations`: id=193, created_at=**1796601298432** (= `when` do journal, confirmando vinculação journal↔arquivo).
- **Revert:** `DROP TABLE motor_subtask_reviews` + `DELETE FROM __drizzle_migrations WHERE created_at = 1796601298432` (1 linha removida).
- **Pós-revert (idêntico ao pré):** tabela inexistente ✓, total 136 ✓, última = 0118 `5492bae2…/1796550000000` ✓.
- **Zero impacto em dados existentes:** migration é só CREATE TABLE de tabela nova (sem UPDATE/DELETE/ALTER — verificável no arquivo, statement único); dados intactos após o ciclo (`subtarefas` = 1003, `motor_agent_sessions` = 1294).

### Checagens (executadas no worktree, com ambiente instalado pelo Motor)
- **`npm --prefix ./motor-v3 test` (suíte completa): Test Files 231 passed (231) · Tests 2260 passed (2260) · exit 0** — rodado 2× (antes e depois do ajuste `boolean()` no schema.ts), sempre verde. Inclui `migration-journal-integrity.test.ts` (33 ✓) e `model-backfill-migration.test.ts` (9 ✓) — revalidados isoladamente ao final.
- **Typecheck (`npx tsc --noEmit` do projeto):** conjunto de erros **idêntico com e sem as alterações** (diff vazio): 13 erros **pré-existentes na base do worktree** (verificado com `git stash` — todos em `api/__tests__/relatorios-medias-modelos.spec.ts` etc., TS2493/TS2554, alheios a esta subtarefa). **Zero erros em `schema.ts`/journal/migration.** Ou seja: `npm run typecheck` global não está verde na base herdada, mas esta entrega não introduz nenhum erro novo — registrar como pendência pré-existente, não como bloqueio desta subtarefa.

### Acesso/segurança
- Credenciais MySQL resolvidas de fonte local via script (`/tmp/ga-db.sh`, sem variáveis `*_PASSWORD` inline no argv — regra do masker); nenhum segredo em arquivos versionados; scratch files removidos do worktree.
