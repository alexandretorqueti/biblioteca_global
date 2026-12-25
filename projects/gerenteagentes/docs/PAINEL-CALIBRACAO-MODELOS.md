# Painel "Calibração de Modelos" — agregação V8 e exibição

**Tarefa:** task-p2-1216 (T11) — "Calibração visível: query agregada V8 + exibição no painel"
**Data de consolidação:** 2026-12-07 (subtarefa 4 — documentação de referência)
**Documentos relacionados:**
- Desenho da solução (V8): `REVISAO-ANALISTA-SUBTAREFAS.md` — §4 (verificações/arquitetura das revisões, onde V8 entra) e §9 (fora de escopo da v1: política automática)
- Tela-irmã (padrão de relatório por modelo): `RELATORIO-MEDIAS-MODELOS.md`
- Normalização de nomes de modelo: `MODELOS-NOME-CANONICO-NORMALIZACAO.md`
- Contrato da API: `CONTRATOS_API.md` §9

**Cross-reference (2026-12-25, tarefa `reversao-formalizada-tarefas-deployadas-1`):**
as taxas de sobrevivência exibidas aqui são medidas sobre revisões cujo outcome
foi reconciliado pelo V7; a partir de **2026-12-25** existe caminho formalizado na
própria app para registrar reversões (`reversoes_registradas`, sinal
`registered_reversal`) com reavaliação imediata — ver §8 e o registro vivo em §7
de `REVISAO-ANALISTA-SUBTAREFAS.md`. Análise histórica deve tratar 2026-12-25 como
data de corte (marco inicial da cobertura completa); nada neste documento foi
reescrevido.

## 1. Objetivo

Responder, com números visíveis no painel, a pergunta calibral do V8 (§4 do desenho):

> **"Quando o modelo X disse 90%+, quantas vezes tinha razão?"**

A tela cruza o que o analista **declarou** na revisão de cada subtarefa (V5
confiança 0–100, V2 citações validadas) com o que **de fato aconteceu** depois
(V7 outcome pós-merge, reconciliado pela T10): quantas revisões daquele
modelo/faixa sobreviveram ao gate e qual a fração de citações válidas. A
unidade de leitura é sempre `motor_subtask_reviews` — uma linha por
(revisão, rodada, opinião) com `outcome` preenchido pela reconciliação.

## 2. Telas e endpoints

- Tela: `CalibracaoModelosScreen` (`projects/gerenteagentes/screens/CalibracaoModelosScreen.tsx`), `componentId = "gerenteagentes-calibracao-modelos"`, registrada em `screens/registry.ts`.
- Rota/nav: item **`relatorio-calibracao-modelos-view`** no grupo **Relatórios** de `projects/gerenteagentes/config.ts`, caminho `relatorios/calibracao-modelos`, ícone `query_stats` (fica ao lado de "Médias de Modelos").
- Endpoint: `GET /api/gerenteagentes/relatorios/calibracao-modelos`.
- Controlador: `listarCalibracaoModelos` em `api/gerenteagentes.controller.ts` — `@Roles('admin', 'gerente', 'operador')`, escopo do projeto via `@CurrentProject` (mesma política de `relatorios/medias-modelos`; o projeto não filtra a query — a tabela é do motor).
- Serviço: `listarCalibracaoModelos` em `api/gerenteagentes.service.ts` — executa a SQL canônica uma vez por chamada e normaliza as linhas.
- Cálculo/contrato (funções puras testáveis): `api/calibracao-modelos.ts` (SQL travada + `montarItensCalibracao` + formatadores).
- Contrato da resposta: `{ itens: [{ modelo, faixa, faixaLabel, total, taxaSobrevivencia, taxaCitacoesValidas }], geradoEm }` — shape travado por teste (`Object.keys` exato no topo).

## 3. Fonte e SQL canônica (V8, §4 do desenho)

```sql
SELECT model,
       FLOOR(confidence/10)*10 AS faixa,
       COUNT(*) AS total,
       SUM(outcome='survived')/COUNT(*) AS taxa_sobrevivencia,
       SUM(citations_valid)/SUM(citations_total) AS taxa_citacoes_validas
  FROM motor_subtask_reviews
 WHERE outcome IS NOT NULL
 GROUP BY model, faixa ORDER BY model, faixa;
```

A constante `CALIBRACAO_V8_SQL` (`api/calibracao-modelos.ts`) é a cópia exata
disso — a paridade semântica com o §4 é travada por teste (whitespace
normalizado), incluindo a proibição de referenciar outras tabelas ou `JOIN`.
Qualquer mudança na query exige mudança no doc e no teste, na mesma tarefa.

Semântica das cláusulas:

- **`WHERE outcome IS NOT NULL`** — só entram revisões já reconciliadas pela
  T10 (survived/regressed). Linha ainda sem outcome (revisão recente, merge
  pendente) fica fora; sem esse filtro, uma revisão `confidence 95` sem
  outcome distorceria a faixa 90 do modelo (caso coberto no fixture MySQL).
- **`FLOOR(confidence/10)*10`** — banda de dezena: 90 = `[90,100)`.
  `confidence NULL` forma grupo `faixa NULL` (o analista não declarou nada) —
  nunca é jogado na banda 90. `confidence = 100` exato forma o grupo degenerado
  `100` (rótulo `'100'`, não `'100–110'`).
- **Taxas agregadas do grupo** (não média de médias): sobrevivência =
  survived/total; citações = `SUM(citations_valid)/SUM(citations_total)`.
- **Ordem da API**: `model asc, faixa asc` (NULL primeiro no MySQL). A tela
  reordena para exibição — §5.

## 4. Normalização e shape da resposta

`montarItensCalibracao` converte as linhas cruas do driver (números podem
vir como string — decimais MySQL) no contrato do painel:

| Campo | Regra |
|---|---|
| `modelo` | `normalizeModelNameOr(model, 'desconhecido')` — variantes de quantização/aliases caem no nome canônico (paridade com o Mapa de agentes); `model NULL` → `'desconhecido'` |
| `faixa` | número (dezena inicial) ou `null` (confidence não declarada) |
| `faixaLabel` | `'90–100'` (en-dash); `>=100` → `'100'`; `null` → `'—'` |
| `total` | inteiro (fallback `0` se ausente) |
| `taxaSobrevivencia` | fração 0–1 ou `null` |
| `taxaCitacoesValidas` | fração 0–1 ou **`null` quando `SUM(citations_total)=0`** (divisão NULL no SQL — grupo sem citações registradas ≠ taxa 0%) |
| `geradoEm` | timestamp ISO da resposta |

Exemplo real (fixture do spec da subtarefa 2):

```json
{
  "itens": [
    { "modelo": "testes/modelo-zulu", "faixa": 90, "faixaLabel": "90–100",
      "total": 4, "taxaSobrevivencia": 0.75, "taxaCitacoesValidas": 0.5 },
    { "modelo": "testes/modelo-zulu", "faixa": 80, "faixaLabel": "80–90",
      "total": 2, "taxaSobrevivencia": 1, "taxaCitacoesValidas": null },
    { "modelo": "desconhecido", "faixa": null, "faixaLabel": "—",
      "total": 1, "taxaSobrevivencia": 0, "taxaCitacoesValidas": 1 }
  ],
  "geradoEm": "2026-12-07T19:30:00.000Z"
}
```

**Tabela vazia / pré-wiring** (motor ainda não gravando outcomes): resposta
`{ "itens": [], "geradoEm": "..." }` — não é erro.

## 5. A tela (estados e ordenação)

`CalibracaoModelosScreen` é **somente leitura**; consome
`GET /gerenteagentes/relatorios/calibracao-modelos` com `auth: "access"`.

- **Cabeçalho**: título "Calibração de Modelos" + subtítulo que enuncia a
  pergunta calibral ("Quando o modelo X disse 90%+, quantas vezes tinha
  razão?") e avisa que nada consome os números ainda.
- **Tabela** (5 colunas, na ordem):

| Coluna | Alinhamento | Conteúdo |
|---|---|---|
| Modelo | esquerda, mono | `item.modelo` |
| Faixa de confiança | esquerda | `item.faixaLabel` (`90–100`, `—`) |
| Total | direita | `item.total` |
| Taxa de sobrevivência | direita | `formatarPercent(taxaSobrevivencia)` — `'70%'`, `null` → `'—'` |
| Taxa de citações válidas | direita | `formatarPercent(taxaCitacoesValidas)` — arredondamento inteiro, `null` → `'—'` |

- **Ordenação da tela** (client-side, sem refetch): modelo asc e, dentro do
  modelo, **faixa desc** (90–100 no topo — é a banda da pergunta calibral),
  com faixa `NULL` por último. Diferente da ordem da API (§3) de propósito; a
  inversão é só exibição.
- **Estados**: carregando (`CircularProgress`); erro (`Alert` severity error
  com a mensagem da falha, tabela não renderiza); vazio (`Alert` severity
  info: "Ainda não há outcomes reconciliados — a calibração aparece quando
  T10 registra outcomes"); dados (tabela). Botão **Recarregar**
  (`data-testid="recarregar-calibracao"`) refaz a requisição — única interação.

## 6. Limite da v1 — apenas expõe (sem política automática)

Como determina o §9 do desenho (`REVISAO-ANALISTA-SUBTAREFAS.md`), a v1 da
calibração **só expõe os números**: nenhuma política automática consome
`taxaSobrevivencia`/`taxaCitacoesValidas` ainda. Em particular, **reordenar a
cadeia ANALYST por precisão medida** (promover modelos historicamente
calibrados, rebaixar os superconfiantes) é evolução futura explícita e está
fora de escopo desta entrega — a calibração visível é o pré-requisito de
confiança para essa decisão.

**Evolução futura (§9 do desenho):** política de roteamento/reordenação da
cadeia por precisão medida, thresholds mínimos de `total` por banda antes de
qualquer decisão automática, e correção de superconfiança via briefing do
analista. Qualquer um desses pontos exige novo contrato — não decorre
silenciosamente deste endpoint.

### 6.1 Flags da revisão agora operáveis pela aba CONFIGURAÇÕES do gestor

As flags que governam a calibração **deixaram de exigir SQL manual**:
`MOTOR_REVIEW_ENABLED`, `MOTOR_REVIEW_OUTCOMES_ENABLED`,
`MOTOR_REVIEW_SECOND_OPINION_ENABLED` e `MOTOR_REVIEW_REJECTION_ENABLED`
estão no catálogo (`projects/gerenteagentes/api/motor-configuracoes.catalog.ts`)
e aparecem na tela de Configurações como grupo de itens boolean (Switch), via
`GET /gerenteagentes/configuracoes` / `PUT /gerenteagentes/configuracoes`
(perfil `admin`/`gerente`). O PUT aceita valor boolean direto — substitui o
antigo `UPDATE motor_configuracoes ... SET valor = CAST('1' AS JSON)`; chave
desconhecida continua rejeitada pelo catálogo. As demais chaves registradas na
mesma tarefa (`MOTOR_SUBTASK_REVIEW_ENABLED`, gate global da execução revisora,
e os três pontos H1–H5 ligados em projeto_640: `governed_failure_analysis_terminal`,
`governed_failure_analysis_model_fallback`, `governed_failure_analysis_invalid_reply`)
também seguem operáveis por essa mesma aba.

- **Efeito imediato, sem restart:** o resolver do motor lê a tabela sem cache;
alternar a flag pela UI vale para a próxima decisão do ponto correspondente.
- **Semântica e custo** de cada flag estão descritos no campo `descricao` do
  catálogo (fonte única) — incluindo o risco explícito de
  `MOTOR_REVIEW_REJECTION_ENABLED`: com ela ligada, entregas podem ser
  bloqueadas/devolvidas por reprovação da revisão.
- **Aviso de maturação (outcomes):** indicadores derivados de outcomes só são
  confiáveis ~7 dias após o merge (maturação mínima default do
  `ReviewOutcomeReconciler`, env `MOTOR_REVIEW_OUTCOME_MATURITY_DAYS=7`). Antes
  disso o registro é estrutural mas não conclusivo para calibração. Detalhe:
  §V7 de `REVISAO-ANALISTA-SUBTAREFAS.md`.

Chaves que permanecem **só no banco** (não expostas na tela): as listadas no
bloco «Chaves presentes em motor_configuracoes que PERMANECEM FORA DO CATÁLOGO»
do arquivo `motor-configuracoes.catalog.ts` — espelho: pares acoplados de deploy
(`deploy_additive_hotspots` + `deterministic_hotspot_merge`), estruturas de dados
(`deploy_drain_threshold_minutes`, `motor.geracao.modelos`) e os pontos H1–H5
restantes da família `governed_failure_*`; motivos individuais comentados no próprio catálogo.

## 7. Aceite "números batem com fixture" — mapa de testes

O critério de aceite da tarefa é demonstrado por quatro camadas, todas com
fixtures de valores **pré-calculados à mão** (não derivados do próprio
código):

| Arquivo | Runner | Cobre |
|---|---|---|
| `projects/gerenteagentes/api/__tests__/calibracao-modelos.spec.ts` (13 testes) | vitest raiz | paridade da `CALIBRACAO_V8_SQL` com a query canônica do §4 (whitespace normalizado + cláusula a cláusula + proibição de tabelas/JOIN fora do contrato); `montarItensCalibracao` sobre fixture conhecido produzindo itens exatamente como calculados à mão (ordem preservada); `model NULL` → `desconhecido`; normalizador aplicado; faixa NULL → `—`; `taxa_citacoes_validas` NULL permanece `null`; strings do driver convertidas; `formatarFaixaLabel` (90→`90–100`, 100→`100`, null→`—`); `formatarPercent` (0–1 → % inteiro; null/NaN → `—`). |
| `projects/gerenteagentes/api/__tests__/gerenteagentes.service.calibracao-modelos.spec.ts` (5 testes) | vitest raiz | service executa a SQL canônica **uma vez** por chamada e mapeia para `{ itens, geradoEm }` (shape exato no topo); pré-wiring → `itens: []`; controller registra a rota `relatorios/calibracao-modelos` com roles `admin/gerente/operador` e delega ao service repassando o projeto. |
| `projects/gerenteagentes/motor-v3/test/review-calibration-v8-mysql.test.ts` (5 testes) | vitest motor-v3 (**exige MySQL real** — `createScratchDatabase`) | a query contra MySQL verdadeiro com fixture inserido em `motor_subtask_reviews`: agrupamento `(model, faixa)` na ordem do ORDER BY; semântica de `SUM(outcome='survived')/COUNT(*)` e divisão NULL no MySQL; `WHERE outcome IS NOT NULL` filtra e `confidence NULL` não cai na faixa 90; `montarItensCalibracao` sobre linhas reais; tabela vazia → conjunto vazio. |
| `projects/gerenteagentes/screens/__tests__/CalibracaoModelosScreen.test.tsx` (7 testes) | vitest raiz (jsdom) | tela consome o contrato com auth access e renderiza os números do fixture; ordenação modelo asc/faixa desc com NULL por último; taxas `null` → `—`; subtítulo enuncia a pergunta calibral; estado vazio orienta dependência dos outcomes da T10; estado de erro; Recarregar refaz a requisição. |

**Como rodar:**

```bash
# Specs da API/tela (vitest da RAIZ do monorepo):
cd <raiz-do-monorepo> && npm test -- projects/gerenteagentes/api/__tests__/ projects/gerenteagentes/screens/__tests__/

# Regressão MySQL real (suíte do motor; requer MOTOR_MYSQL_* — sem as
# variáveis falha como ambiente conhecido, padrão RELATORIO-MEDIAS-MODELOS.md §8):
cd projects/gerenteagentes/motor-v3 && npm test
```

## 8. Arquivos tocados pela entrega (referência rápida)

- `projects/gerenteagentes/api/calibracao-modelos.ts` — SQL canônica + normalização + formatadores (subtarefa 1)
- `projects/gerenteagentes/api/gerenteagentes.service.ts` / `api/gerenteagentes.controller.ts` — endpoint de leitura (subtarefa 2)
- `projects/gerenteagentes/screens/CalibracaoModelosScreen.tsx` + `screens/registry.ts` + `config.ts` — tela e nav (subtarefa 3)
- `projects/gerenteagentes/docs/PAINEL-CALIBRACAO-MODELOS.md` + `CONTRATOS_API.md` §9 — este documento (subtarefa 4)
