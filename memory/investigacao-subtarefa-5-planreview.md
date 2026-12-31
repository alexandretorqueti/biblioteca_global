# Subtarefa 5 — plano-review-4-auditoria-metricas (task-p2-1402): Mapa de Agentes

## Entrega (workspace worktree .../plano-review-4-auditoria-metricas/2500/a1)

Arquivos alterados (NENHUM commit — conforme instrução):

1. `projects/gerenteagentes/screens/OperationMapScreen.tsx` (+267/-6 vs HEAD `9de1daa4`)
   - Campo opcional `planReview?: TaskPlanReviewResumoDetalhe | null` em `Detail['task']`.
   - Helpers compartilhados: `renderPlanReviewChip({planReview, taskId})`, `normalizarPlanReviewPayload`,
     `formatarDuracaoMsPlanReview`, `PLAN_REVIEW_VEREDITOS`, `LABEL_TIPO_MUDANCA_PLANO`; testid
     `task-detail-plan-review-${selected.id}` renderizado nos DOIS cabeçalhos (split wide + Drawer narrow).
   - Handler existente de `history.entry.created`: quando evento é `plan_review_applied|skipped`
     atualiza badge ao vivo (`prev.task.planReview`) E acrescenta o evento no histórico; rótulo do item
     sai de `payload.evento ?? payload.type` (fallback envelope só por defensividade); eventos não-task/subtask
     não recarregam o detalhe. Canal exclusivo: task/feed já existente — nenhum canal novo.
   - Seção colapsável `calibracao-revisao-plano-section` (após a seção irmã): seletor 7d/30d/90d/Tudo →
     `GET /gerenteagentes/relatorios/calibracao-revisao-plano?dias=...`; totais, % identico/alterado/skip/rejeitado,
     tempo médio da sessão, distribuição por tipo de mudança e tabela por modelo; estados loading/erro/vazio.

2. `projects/gerenteagentes/screens/__tests__/OperationMapScreen.planReview.test.tsx` (novo, ~444 linhas)
   - 19 testes: badges alterado/identico/skip+rejeitado nos dois layouts + ausência de badge sem veredito;
     realtime applied/skipped atualizando badge E aba Histórico sem refresh; evento comum não inventa badge;
     seção de calibração (carregamento inicial com contadores na montagem, troca de período refazendo query
     com ?dias=..., percentuais/tipos/modelo/tempo médio, toggle, erro no cabeçalho, estado vazio).
   - Sem wrapper BibliotecaThemeProvider (deixava DOM vazio); wide/narrow via mock hoisted de useMediaQuery.

## Gates executados (logs em /tmp)

- vitest planReview+calibracaoRevisao → `/tmp/gate-regressao.log`: **2 files / 23 tests PASS** (EXIT=0).
- vitest base OperationMapScreen + chat → `/tmp/gate-regressao2.log`: **2 files / 39 tests PASS** (EXIT=0).
- tsc --noEmit apps/web → `/tmp/gate-tsc.log`: EXIT=0, `grep -c "error TS"` = **0**.
- eslint dos 2 arquivos → `/tmp/gate-lint.log`: 2 errors (`setActivities` L558, `mapRecovered` L638 — unused vars),
  AMBOS PRESENTES NA BASE: verificado lintando cópia do HEAD em caminho temporário (`/tmp/base-screen.tsx`) →
  mesmos 2 erros (linhas 451/531 na versão base). Zero lint novo introduzido; não corrigir fora de escopo.

## Nota operacional (lição da sessão)

Sessão anterior entrou em loop de ~75 chamadas idênticas reprocessando o mesmo DOM dump de teste — violação da
regra anti-loop do AGENTS.md (item 7). Regra reforçada: cada exec com propósito distinto e informação nova;
máximo 2 tentativas por hipótese; preferir grep cirúrgico no log a reprocessar dumps.
