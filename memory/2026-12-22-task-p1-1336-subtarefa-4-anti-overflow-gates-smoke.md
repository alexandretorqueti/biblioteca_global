# 2026-12-22 — task-p1-1336 subtarefa 4: anti-overflow na JsonGrid (gates + smoke)

Entrega da subtarefa 2309 («Medidas complementares anti-overflow + gates finais
A/B e smoke manual responsivo» — requisito R5 + cobertura final de R1).

## O que mudou (código)

- `packages/ui/src/components/JsonGrid.tsx`
  - `CelulaTruncavel`: wrapper `whiteSpace:nowrap + overflow:hidden +
    textOverflow:ellipsis` com Tooltip (conteúdo integral no hover); aplicado
    em células `date` (tooltip = amostra formatada), `money` (sem tooltip —
    formato curto) e `text` (tooltip = string completa).
  - Cabeçalho em modo restrito (`ajusteResponsivo.constrained`) ganhou
    `textOverflow:ellipsis` (antes só `overflow:hidden` cortava sem reticências).
- `packages/ui/src/components/__tests__/JsonGrid.test.tsx`
  - +49 linhas: casos de truncamento (ellipsis nas células text, tooltip com o
    texto integral, cells curtas inalteradas).

## Gates A/B (executados pelo worker dev nesta subtarefa; revistos pelo
## monitor após o último edit de código — 18:17Z)

- `typecheck` raiz base vs head: `diff` vazio (523.023 bytes idênticos,
  normalizados por path) ⇒ zero novos erros; `tsc --noEmit -p packages/ui`
  exit 0 (reexecutado pelo monitor às 18:33Z).
- `lint` raiz base vs head: `diff` vazio — 1547 problemas (baseline
  conhecida da tarefa 1325), zero nos 2 arquivos tocados (eslint focado
  exit 0, reexecutado pelo monitor).
- Suíte raiz (`NODE_ENV=test`): **463 arquivos / 6902 passed / 18 skipped,
  0 falhas** (run iniciado 18:17:42Z, posterior ao último edit de código;
  logs `test-head.log`). Specs-alvo reexecutadas pelo monitor:
  JsonGrid.test + JsonGrid.responsiveColunas = **15/15 verdes**.
- `git diff --check`: limpo.
- Build: validado no gate de integração do motor (próxima etapa).

## Smoke manual responsivo (Playwright headless, grid com 12 colunas e célula
## de texto longo; larguras 360/768/1280/1920)

```
LARGURA 360:  doc=360/360  tabelas=[342(+0)]  linhas=8 → SEM_SCROLL_H; coluna longa oculta (R1_OK)
LARGURA 768:  doc=768/768  tabelas=[750(+0)]  linhas=8 → SEM_SCROLL_H; coluna longa oculta (R1_OK)
LARGURA 1280: doc=1280/1280 tabelas=[1262(+0)] linhas=8 → SEM_SCROLL_H; coluna longa oculta (R1_OK)
LARGURA 1920: doc=1920/1920 tabelas=[1902(+0)] linhas=8 → SEM_SCROLL_H; celula_longa_visivel=SIM ellipsis=SIM tooltip_hover=OK
SMOKE_OK — sem scroll horizontal em nenhuma largura; ellipsis+Tooltip comprovados.
```

Nenhuma largura apresenta barra de rolagem horizontal no documento ou no
`MuiTableContainer` (scrollWidth−clientWidth = 0 em todos); a coluna de texto
longo é ocultada pelo modo responsivo (R1, subtarefa 1) em ≤1280 e, quando
visível (1920), trunca com ellipsis + Tooltip no hover.

### Nota de ambiente (lição)

O harness de smoke (`root` próprio apontando para pasta `.smoke-s4` com
`main.tsx` importando o pacote symlinkado do workspace) morria com
`ReferenceError: $RefreshSig$ is not defined`: no stack Vite 8 (rolldown) +
@vitejs/plugin-react 5.2 o oxc injeta as chamadas de fast-refresh nos módulos
de pacotes linked, mas o wrapper/preamble não é aplicado fora do `root` ⇒
referência sem definição. Correção do harness: `server.hmr:false` no
`vite.config.mjs` do smoke (desliga fast-refresh inteiro —
`skipFastRefresh` também honra `hmr:false`; smoke headless não precisa de
HMR). Não há `fastRefresh:false` em plugin-react ≥5 (opção removida).
Artefatos brutos (logs vite/playwright, screenshots) preservados fora do repo
em `gerenteagentes/artifacts/task-p1-1336-s4/`.

## Desbloqueio (monitor)

Bloqueio 5339 (`worker_exhausted`: timeout global do worker 5010s > 5006s em
3 tentativas — o orçamento não comportou os gates A/B completos + depuração do
harness de smoke). Entrega estava pronta não-commitada no worktree dev; o
monitor validou os gates acima, corrigiu apenas o harness de smoke (artefato
temporário), commitou `motor-v3: tarefa task-p1-1336, subtarefa 4` na branch
`motor-v3-work/subtask-task-p1-1336-2309-a1` e resolveu o bloqueio via
external-resolution. Retomada: o motor segue o curso (gate de entrega +
integração da subtarefa 4 no tip da integration branch).
