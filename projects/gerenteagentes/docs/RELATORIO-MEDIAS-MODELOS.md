# Relatório "Médias de Modelos" — lógica de duração e agregação

**Tarefa:** task-p2-1885/1888 — "Médias de Modelos: duração via sessões (opened_at/closed_at) + normalização de nomes de modelo (gravador + backfill)"
**Data de consolidação:** 2026-12-06 (subtarefa 5 — testes de regressão + documentação viva)
**Atualização (tarefa 1220):** 2026-12-07 — "Médias de Modelos: média só dos últimos 2 meses + ordenação clicável por colunas" (subtasks 1920 backend / 1921 frontend / 1922 docs+validação). Janela temporal: §3; ordenação da tabela: §6.
**Documentos relacionados:**
- Forma canônica e regra de normalização: `MODELOS-NOME-CANONICO-NORMALIZACAO.md`
- Backfill histórico (migration 0118) + runbook de auditoria/reversão: `BACKFILL-NOMES-MODELO-MOTOR-AGENT-SESSIONS.md`
- Investigação do sumiço de `subtarefas.iniciada_em` (regressão corrigida): `SUMICO-INICIADA-EM-SUBTAREFAS.md`

## 1. Telas e endpoints

- Tela: `RelatoriosModelosScreen` (projects/gerenteagentes/screens).
- Endpoint: `GET /gerenteagentes/relatorios/medias-modelos`.
- Serviço: `listarMediasModelos` em `projects/gerenteagentes/api/gerenteagentes.service.ts`.
- Cálculo estatístico (função pura testável): `projects/gerenteagentes/api/relatorios-medias-modelos.ts`.
- Ordenação da tabela (comparador extraído, funções puras): `projects/gerenteagentes/screens/relatorios-modelos-sort.ts` — ver §6.
- Contrato da resposta: `{ itens: [{ modelo, media, temOutlier, maiorDesvio, totalSubtarefas }] }` — o front consome esse shape (**inalterado** pela tarefa 1220: a janela é filtrada no SQL e a ordenação é client-side).

## 2. Fontes de duração (ordem de prioridade)

Desde a correção da tarefa 1885 (subtarefa 2), a duração de cada subtarefa
`verified` vem de:

1. **PRIMÁRIA — sessão de desenvolvimento:** `motor_agent_sessions` com
   `purpose='development'` JOIN por `subtarefa_id`. Duração =
   `closed_at - opened_at` da **sessão escolhida**.
   - Seleção de sessão (inalterada do comportamento histórico): com mais de
     uma sessão development para a subtarefa, usa a sessão **fechada mais
     recente anterior/equivalente à `finalizada_em`** da subtarefa
     (`ORDER BY s.closed_at DESC` + primeiro `closed_at <= finalizada_em`);
     sem nenhuma sessão nesse recorte, usa a fechada mais recente de todas.
   - **Sessão ativa (sem `closed_at`) não fornece duração** — cai no fallback.
2. **FALLBACK secundário — timestamps da própria subtarefa:**
   `COALESCE(st.duracao_segundos, TIMESTAMPDIFF(SECOND, st.iniciada_em, st.finalizada_em))`.
   Só entra quando a sessão não fornece duração válida (0/ausente/negativa).
   **Não é mais requisito** do WHERE — ver §3.
3. Subtarefa sem nenhuma das duas → linha **ignorada** (nunca entra NaN/0 na média).

### Por que a mudança

Desde ~2026-10-05 o motor parou de gravar `subtarefas.iniciada_em` (regressão
por omissão na reescrita motor-v2→v3 — ver `SUMICO-INICIADA-EM-SUBTAREFAS.md`,
corrigida na subtarefa 3) e `duracao_segundos` nunca foi gravado. O gate
antigo do WHERE (`status='verified'` E timestamps disponíveis) excluía 681 das
950 subtarefas verified, e o fallback `TIMESTAMPDIFF` inflava durações quando
`iniciada_em` era gravado muito antes da finalização (médias de 1031–19486
min na tela). As sessões de desenvolvimento sempre gravaram
`opened_at/closed_at` corretamente — passam a ser a fonte primária.

## 3. Gate do WHERE — status + janela de 2 meses

Desde a tarefa 1220 (subtarefa 1920, 2026-12-07):

```sql
WHERE st.status = 'verified'
  AND COALESCE(st.finalizada_em, s.closed_at) >= DATE_SUB(NOW(), INTERVAL 2 MONTH)
```

**Semântica de "concluída no período"**: apenas subtarefas `verified` concluídas
nos últimos 2 meses (calendário) entram na média. O momento de conclusão é
`finalizada_em` da subtarefa e, quando NULL, o `closed_at` da sessão de
desenvolvimento. O relógio é `NOW()` do próprio MySQL (o da consulta), sem
clock de aplicação.

Efeito sobre a seleção de sessões elegíveis:

- **`finalizada_em` presente** — a entrada da subtarefa na média depende só do
  seu momento de conclusão: dentro da janela, todas as suas sessões
  `development` seguem candidatas e a seleção de sessão do §2.1 permanece
  inalterada; concluída há mais de 2 meses, a subtarefa sai inteira (ainda
  que exista sessão fechada recente).
- **`finalizada_em` NULL** — a elegibilidade recai por linha sobre
  `s.closed_at`: só sessões fechadas dentro da janela voltam para o JS (a
  regra de escolha do §2.1 se aplica a elas) e **sessão ativa (sem
  `closed_at`) deixa de ser relacionada** para essas subtarefas — antes ela
  podia entrar via fallback de timestamps (§2.2); agora fica fora.
- Sem `finalizada_em` e sem nenhuma sessão fechada na janela → subtarefa
  inteiramente fora da média.

O que **não mudou**: continua removido o gate de timestamps como **fonte de
duração** — não há exigência de `duracao_segundos IS NOT NULL` nem de
`iniciada_em IS NOT NULL`; a janela é gate de **seleção** pelo momento de
conclusão, não gate de presença de timestamps na linha. (Testes de regressão:
`api/__tests__/relatorios-medias-modelos.spec.ts`, casos
"task-1920/1: WHERE aplica a janela de 2 meses sobre COALESCE(finalizada_em, closed_at)"
e "task-p2-1885/2 (janela 1920): WHERE tem gate temporal de seleção, mas segue sem
gate de timestamps como fonte de duração".)

## 4. Agregação por nome canônico (defensiva na leitura)

Antes de agregar, cada `model` da linha passa por `normalizeModelName`
(`api/model-name-normalizer.ts`, espelho fiel de
`motor-v3/src/shared/modelNameNormalizer.ts` — paridade travada por teste
`api/__tests__/model-name-normalizer-paridade.spec.ts`). Assim o legado
fragmentado (aliases com/sem provider, variantes de quantização) agrega em
uma única linha por modelo **mesmo antes do backfill histórico**.

Exemplos: `qwen3.8-flash` + `alibaba/qwen3.8-flash` → `alibaba/qwen3.8-flash`;
`qwen3.8-flash-next:125b-a6b-q8_0` + `qwen3.8-flash-next@q8_0` +
`qwen3.8-flash-next-q8` → `qwen3.8-flash-next`.

## 5. Outliers

`calcularEstatisticasModelo` (`api/relatorios-medias-modelos.ts`):

- Durações válidas: finitas e > 0.
- Limiar: duração **estritamente maior que 2× a média simples** do conjunto
  (`MULTIPLICADOR_OUTLIER = 2`). Valores exatamente no limiar NÃO são outliers.
- `media` exibida = média **sem** os outliers; `temOutlier`/`maiorDesvio`
  informam as execuções excluídas.
- O critério e a exclusão valem tanto para durações vindas de sessão quanto
  para as de fallback — a regra não mudou, só a fonte dos números.

## 6. Ordenação clicável da tabela (frontend)

Desde a tarefa 1220 (subtarefa 2, 2026-12-07), os 5 cabeçalhos de
`RelatoriosModelosScreen` são clicáveis via `TableSortLabel` (MUI,
`data-testid="ordenar-<coluna>"`):

| Coluna | Chave | Comparador (asc) |
|---|---|---|
| Modelo | `modelo` | string, `localeCompare` |
| Subtarefas | `totalSubtarefas` | numérico |
| Tempo médio | `media` | numérico |
| Desvio grande | `temOutlier` | numérico via `maiorDesvio` — equivalente, pois `temOutlier ⇔ maiorDesvio > 0` por construção em `calcularEstatisticasModelo` (§5); mantém empates estáveis |
| Maior desvio | `maiorDesvio` | numérico |

Comportamento:

- Clique na **mesma coluna** alterna asc/desc; clique em **outra coluna**
  reinicia para asc.
- Estado inicial: **modelo asc** — a mesma ordem em que a API já entrega,
  preservando a apresentação anterior.
- Ordenação estritamente **client-side** sobre os `itens` já recebidos: o
  contrato da API (`{ itens: [...] }`) e a requisição não mudam.
- O comparador foi extraído para `screens/relatorios-modelos-sort.ts`
  (`compararItensMediasModelos` / `ordenarItensMediasModelos`, sem mutação do
  array de entrada) para permitir teste unitário direto.
- O subtítulo da tela informa que o relatório considera apenas subtarefas
  concluídas nos últimos 2 meses (§3), mantendo a explicação de outliers.

## 7. Testes de regressão (mapa consolidado — subtarefa 5 + tarefa 1220)

| Arquivo | Runner | Cobre |
|---|---|---|
| `projects/gerenteagentes/api/__tests__/relatorios-medias-modelos.spec.ts` (18 testes) | vitest raiz (`npm test` na raiz do monorepo) | (a) cálculo de duração via sessões: caso do incidente (verified SEM `iniciada_em`/`duracao_segundos` aparece com duração = `closed_at-opened_at`); múltiplas sessões (escolhe a mais recente ≤ `finalizada_em`); sessão inexistente → fallback de timestamps; sessão ativa ignorada; sem NaN/0 na média. (c) regressão de outliers ([3,4,5,20]min → média 4, maiorDesvio 20) no contexto da nova fonte; média plausível (< 1 dia) nos dados de sessão. Agregação por nome canônico (aliases fragmentados → 1 linha). SQL do relatório (coluna física `s.model AS modelo` — regressão da tarefa 1182; **janela de 2 meses `COALESCE(st.finalizada_em, s.closed_at) >= DATE_SUB(NOW(), INTERVAL 2 MONTH)` no WHERE — regressão task-1920/1**; sem gate de timestamps como fonte de duração — task-p2-1885/2 atualizado). |
| `projects/gerenteagentes/screens/__tests__/RelatoriosModelosScreen.test.tsx` (5 testes) | vitest raiz (jsdom) | Ordenação clicável da tarefa 1220: estado inicial modelo asc com indicador ativo; cada um dos 5 cabeçalhos ordena asc no clique e alterna para desc no segundo; troca de coluna reinicia direção para asc; subtítulo informa a janela de 2 meses; conteúdo/formatting das células (Chip, maior desvio) preservados após ordenar — exercitam o comparador extraído (`screens/relatorios-modelos-sort.ts`). |
| `projects/gerenteagentes/api/__tests__/model-name-normalizer-paridade.spec.ts` (3 testes) | vitest raiz | espelho API×motor: mesma saída canônica para os fixtures de produção; contrato idempotente/nunca-lança dos dois espelhos. |
| `projects/gerenteagentes/motor-v3/test/model-name-normalizer.test.ts` (15 testes) | vitest motor-v3 (`projects/gerenteagentes/motor-v3`: `npm test`) | (b) normalização: cada grupo de alias observado → id canônico; prefixo de provider; unificação de quantização; aliases sem grupo preservados verbatim; idempotência (`n(n(x))===n(x)`); nunca lança (tipos não-string, degenerados, whitespace); `normalizeModelNameOr`. |
| `projects/gerenteagentes/motor-v3/test/model-backfill-migration.test.ts` | vitest motor-v3 | mapeamento da migration 0118 × normalizador (todo alias mapeável coberto; nenhum alias fora do mapeamento); idempotência estrutural; escopo; journal. |
| `projects/gerenteagentes/motor-v3/test/subtask-iniciada-em-on-reserve.test.ts` (4 testes) | vitest motor-v3 | regressão do achado `iniciada_em`: claim canônico `pending→running` grava `iniciada_em = COALESCE(iniciada_em, NOW())` na mesma transação, nos dois caminhos de reserve. |

**Como rodar:**

```bash
# Suíte do motor (inclui os testes motor-v3/test/*):
cd projects/gerenteagentes/motor-v3 && npm test

# Specs da API (api/__tests__/*.spec.ts são executados pelo vitest da RAIZ —
# o vitest.config.ts raiz exclui **/motor-v3/**, então os testes motor-v3 NÃO
# rodam por aqui; e projects/gerenteagentes/package.json "test" delega só ao
# motor-v3. Os dois runners são complementares e obrigatórios):
cd <raiz-do-monorepo> && npm test -- projects/gerenteagentes/api/__tests__/
```

## 8. Falha ambiental pré-existente (não corrigir)

Os testes de regressão que exigem MySQL real com credenciais (`MOTOR_MYSQL_*` /
`MYSQL_*`) falham sem as variáveis — **falha ambiental conhecida e
pré-existente na base**, registrada conforme critério da tarefa; não é
regressão desta tarefa. Execução da suíte motor-v3 em 2026-12-06 (worktree
da tarefa 1889, sem `MOTOR_MYSQL_*`): **2216 passed | 44 skipped**; as 8
falhas são todas `MySQL indisponível ... Access denied for user
'biblioteca' (using password: NO)`, em:

- `test/deploy-batch-select-mysql-regression.test.ts` (2 testes) ← a falha citada no critério de aceite da tarefa;
- `test/bloqueios-tarefa-nullable-gf12.test.ts`, `test/feature-catalog-gf13.test.ts`, `test/feature-flags-inert-gf13.test.ts`, `test/funcionalidades-ambiente-teste-gf17.test.ts`, `test/gf14-sync-conflict-autofix-e2e.test.ts`, `test/gf15-deploy-failed-autofix-e2e.test.ts`.

Reexecução em 2026-12-07 (worktree da tarefa 1220, subtarefa 1922, sem
`MOTOR_MYSQL_*`): **2239 passed | 47 skipped | 0 testes falhos**; os 8 arquivos
com falha em nível de suíte são todos da mesma classe (`createScratchDatabase`):
os 7 acima mais `test/feature-context-data-mysql-regression.test.ts`.

Todos usam `test/mysql-regression-support.ts` (`createScratchDatabase`) e não
fazem skip silencioso por decisão de design — rodam no ambiente de integração
com MySQL.

### Suíte da raiz do monorepo (vitest raiz)

Execução em 2026-12-07 (worktree 1922): **326/328 arquivos passed; 4738 tests
passed | 26 skipped; 1 test falho**. Os 2 arquivos que falham são do **apps/api
da plataforma** (`openapi.spec.ts`, `app-module-di.spec.ts`) e falham no
bootstrap do `AppModule` Nest por **variáveis de ambiente ausentes no worktree**
(`Variável de ambiente ausente: JWT_SECRET` — e na sequência `MYSQL_HOST`, se a
primeira for fornecida). Causa puramente ambiental (worktree sem `.env` do
apps/api): o diff da tarefa não toca `apps/api`, e os specs não carregam código
de `projects/gerenteagentes` antes do erro de config — falha pré-existente na
base sob o mesmo ambiente, reportada conforme a regra de honestidade.

### Typecheck (`tsc --noEmit` em projects/gerenteagentes)

Estado pré-existente na base: 13 erros em `api/__tests__` (11 em
`gerenteagentes.service.motor-detail.spec.ts`, não tocado pelas tarefas; 2 de
TS2493 no padrão `execute.mock.calls[0]` dos specs). A subtarefa 1 adicionou
mais uma instância do **mesmo padrão** de tipagem de mock em teste (3 no total)
— zero erros em código de produção (`gerenteagentes.service.ts`, `screens/*`).
O **build** (workspaces: vite apps/web com autodescoberta `import.meta.glob` dos
screens + `tsc -p tsconfig.build.json` raiz) passa sem erros.
