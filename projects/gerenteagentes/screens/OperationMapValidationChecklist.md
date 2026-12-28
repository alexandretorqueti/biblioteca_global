# Checklist de equivalência — Mapa de agentes

Checklist da nova representação visual (cockpit por camadas) em relação ao acompanhamento legado.

> Fechamento da tarefa `cockpit-v2-migracao-1` (subtarefa 7, 2026-12-25): a rota
> `mapa-agentes` renderiza o cockpit com 100% dos dados reais do V1 (useApi,
> RealtimeClient, tarefas-com-status, motor-detail, bloqueios, gates,
> capacityWait, recoveryEligibility, chat com delivery state). A maquete
> `mapa-agentes-2` foi REMOVIDA: item `mapa-agentes-2-view` do `config.ts`,
> registro `OperationMapV2Screen` no `registry.ts` e arquivos
> `OperationMapV2Screen.tsx` / `OperationMapV2.css` / `operation-map-v2-data.ts`
> apagados, sem referência órfã (testes estáticos ajustados).

## Funcionalidades

- [x] Todas as tarefas continuam acessíveis pelo mapa e pelo detalhe lateral.
- [x] Carregamento incremental das tarefas por estação permanece disponível.
- [x] Busca, projeto, status agrupado e prioridade filtram o mapa.
- [x] Seleção abre o detalhe sem navegar para outra página.
- [x] Chat, envio, estados de espera e atualização por tempo real foram preservados.
- [x] Pausar, retomar, iniciar, desbloquear e ações em massa permanecem disponíveis.
- [x] Nova tarefa, edição da tarefa e edição de subtarefa permanecem disponíveis.
- [x] Dependências de tarefa e subtarefa permanecem editáveis.
- [x] Sessões do analista e de subtarefas continuam acessíveis.
- [x] Paginação por cursor das mensagens de sessões permanece ativa ao rolar.
- [x] Logs, histórico, entregas e informações de recuperação permanecem acessíveis.

## Operação e apresentação

- [x] Estados principais e excepcionais são representados como estações do mapa.
- [x] Contadores, densidade, atividade da IA e transições são visíveis.
- [x] Tarefas deployadas não são renderizadas como uma lista ilimitada.
- [x] Status de conexão e atualização periódica permanecem visíveis.
- [x] Tema claro/escuro é respeitado pelos componentes MUI da tela e os textos permanecem legíveis.
- [x] Foco, labels, tooltips e `prefers-reduced-motion` foram mantidos na representação.
- [x] Menu “Mapa de agentes” usa rota própria e não substitui “Acompanhar Tarefa”.

## Checkpoints visuais pós-deploy — redesenho do topo (task-p2-1360)

Checklist visual do topo do Mapa de agentes depois das subtarefas 2387–2391
(barra de telemetria, cabeçalho limpo, painel de agentes e responsividade).
Conferir em produção/tela real, nos dois temas e nas duas larguras.

- [ ] **Cabeçalho em uma linha (≥901px):** "Mapa de agentes" NÃO quebra em duas linhas (`white-space: nowrap`) e o subtítulo "Controle operacional em tempo real" fica logo abaixo, sem palavra órfã; "Funcionalidades" e "Nova tarefa" alinhados à direita.
- [ ] **Sem redundância no topo:** os contadores ("N tarefas", "N executando") e o status de conexão aparecem APENAS na barra de telemetria — nada duplicado no cabeçalho.
- [ ] **Barra de métricas legível:** há espaço (gap) entre ícone, número e rótulo — nunca "0bloqueio(s)" nem "1484subtarefa(s)"; pluralização natural em pt-BR ("0 bloqueios", "1 bloqueio", "1.484 subtarefas") com separador de milhar `Intl.NumberFormat`.
- [ ] **Controles agrupados:** um único botão de ação por serviço ("Pausar motor"/"Ativar motor", "Pausar monitor"/"Ativar monitor") na barra de métricas, com a tag "Conectado" no canto direito.
- [ ] **Pulso do Monitor contido:** o efeito verde do agente ativo não vaza para fora da borda do painel de agentes (`overflow: hidden` + `padding: 20px`); nenhum recorte visual na borda arredondada.
- [ ] **Truncate do slug:** o nome longo da tarefa no card (ex.: `#gate-rework-dedupe-por-diff-do-worktree-1`) é cortado com reticências e NÃO quebra o alinhamento dos cards; o `title` traz o nome completo.
- [ ] **Faixa de deploy completa:** "↻ Realizando deploy" aparece abaixo dos cards com o slug COMPLETO (monoespaçado, sem truncamento) e a descrição legível.
- [ ] **Responsividade ≤900px (janela estreita/mobile):** os cards de agente ficam em COLUNA ÚNICA (um por linha, largura total), a barra de telemetria perde os divisores verticais e reorganiza por quebra de linha, e o grupo de controles ocupa a linha inteira — sem rolagem horizontal na página.
- [ ] **Cores e raios só dos tokens:** superfícies, bordas, acentos, raios e sombras vêm de `operation-map-tokens.ts` / tema MUI; nenhum hex solto nos componentes do topo (`OperationMapScreen`, `CockpitTelemetryBar`, `AgentStatusStrip`).
- [ ] **Tema claro e escuro:** os dois temas seguem legíveis no topo (contraste de rótulos, chips e tags).

## Validação executada

- `npx eslint projects/gerenteagentes/screens/OperationMapScreen.tsx projects/gerenteagentes/screens/TaskFlowMap.tsx`
- `npx vitest run projects/gerenteagentes/screens/__tests__/TaskFlowMap.test.tsx projects/gerenteagentes/screens/__tests__/TaskMonitorScreen.test.tsx`
- Build de produção: `npm run build --prefix apps/web` — OK (log: `/tmp/gate-build-web.log`).
- Suíte completa do monorepo (`npm test -- --reporter=dot`) — **478 arquivos verdes | 1 skipped; 7072 testes ✓ | 39 skipped**, rc=0, sem erros não-tratados (log: `/tmp/gate-test.log`; execução de 2026-12-25 15:37 GMT-3, 60s). Inclui os testes estáticos do cockpit (`operation-map-tokens`, `subtabsCockpit`, `customScreens`) e as regressões do motor-v3.
- Typecheck (`npm run typecheck`, agregado de workspaces; log: `/tmp/gate-tsc.log`): `web`, `ui`, `shared`, `api-client`, `storage`, `file-extract`, `schema-tools` e os demais projetos limpos; o agregado falha por erros PRÉ-EXISTENTES na base em `apps/api` (spec `aprovacao/audit-log-imutabilidade`), `projects/gerenteagentes/api` (spec `chat-outbox`) e `projects/nicapetshop` — todos com diff ZERO contra `origin/base-desenvolvimento` nesta branch, fora do escopo do cockpit. Nenhum erro em `screens/`, `apps/web` ou no e2e novo.
- E2E de paridade: `E2E_BASE_URL=http://localhost:4173 npx playwright test mapa-agentes-cockpit-paridade` — **3/3 verdes** (log: `/tmp/gate-e2e-paridade.log`), rodado contra o build de produção (`vite preview`) porque o dev server tem bug pré-existente de HMR (Vite 8/rolldown + plugin-react 5.x, `$RefreshSig$ is not defined`).

## Paridade visual documentada (subtarefa 7 — fechamento)

Screenshots de evidência (Playwright, `fullPage`), em
`apps/web/e2e/evidencias/mapa-agentes-cockpit-paridade/`:

| Arquivo | Viewport | Tema |
| --- | --- | --- |
| `desktop-claro.png` | 1440×900 | claro |
| `desktop-escuro.png` | 1440×900 | escuro |
| `mobile-claro.png` | 375×812 | claro |
| `mobile-escuro.png` | 375×812 | escuro |

Os dados renderizados nas capturas vêm de mock FIEL dos contratos vigentes
(`apps/web/e2e/mapa-agentes-cockpit-mock-api.ts`: auth/refresh, projetos,
tarefas-com-status, motor-detail, chat, gates, bloqueios, capacity) — o mesmo
payload que a API real do motor entrega; o WebSocket não tem equivalente em
`page.route` e o badge degrada honestamente para "Reconectando…".

Paridade confirmada por asserções de DOM no próprio e2e
(`mapa-agentes-cockpit-paridade.spec.ts`), que é a evidência funcional da
renderização:

- [x] Radar/orbs do cockpit visíveis na rota `mapa-agentes` (`operation-map-radar`), com estações por estágio do motor (`operation-station-running`, `operation-station-attention`).
- [x] Barra de telemetria do topo (`cockpit-telemetry-bar`) com contadores derivados dos payloads reais — "12 tarefas" conferido contra o mock de `tarefas-com-status`.
- [x] Painel secundário de detalhe com sub-abas reais; aba **Chat** aberta exibindo mensagem real do endpoint de chat e o delivery state **"Entregue"**.
- [x] Menu lateral NÃO expõe mais "Mapa de Agentes 2" (contagem 0 e varredura dos itens de menu).
- [x] Navegar para a rota antiga `mapa-agentes-2` não renderiza a maquete (sem "SOMENTE MAQUETE"; fallback do shell).
- [x] Mesma rota em viewport mobile (375×812) e nos dois temas — capturas sem erro de renderização (o spec falharia em qualquer tela branca/erro antes do screenshot).

Observação de honestidade: a inspeção visual assistida por modelo de imagem não
esteve disponível nesta sessão (provider local `terminated`); a paridade visual
está documentada pelos screenshots + asserções de DOM acima, que cobrem
presença, conteúdo e tema das regiões do cockpit.

## Resultado da verificação da subtarefa no detalhe (task-p2-1379)

Adição do botão **“Ver resultado da verificação”** ao detalhe da tarefa na aba
Execução (revisão pós-subtarefa). Distinção explícita e obrigatória:
**verificação PÓS-SUBTAREFA = revisão do analista** (`motor_subtask_reviews`,
gate `MOTOR_SUBTASK_REVIEW_ENABLED`) × **verificação PÓS-DEPLOY = monitor**
(`verificacoes-pos-deploy`, prompt `monitor.verificacao_pos_deploy`). Este
botão/endpoint NÃO misturam as duas — só a primeira.

- [x] Botão aparece apenas para subtarefas `completed|verified` COM reviews
      persistidas (`reviewCount > 0`); em execução ou sem reviews fica oculto.
- [x] Clique abre o diálogo com as rodadas/opiniões via
      `GET /api/gerenteagentes/tarefas/:id/subtarefas/:seq/verificacao`
      (módulo puro `projects/gerenteagentes/api/subtask-verificacao.ts`; zero
      linhas ⇒ array vazio, nunca erro).
- [x] Diálogo exibe por rodada: veredito efetivo, chip de opiniões divergentes,
      modelo/confiança/resumo/razões/orientação(outcome) por opinião; estado
      vazio tratado (“Nenhuma verificação registrada para esta subtarefa”).
- [x] Mock e2e espelha o contrato real
      (`apps/web/e2e/mapa-agentes-cockpit-mock-api.ts`, função
      `verificacaoSubtaskMock`) — mesma forma snake_case/camelCase consumida pela UI.
- **Validação executada nesta subtarefa (worktree task-p2-1379/2439/a1):**
  - Suíte API: `npx vitest run projects/gerenteagentes/api` → **68 arquivos | 594 testes ✓**, rc=0 (log `/tmp/gate-api.log`).
  - Suíte telas: `npx vitest run projects/gerenteagentes/screens` → **60 arquivos | 696 testes ✓**, rc=0 (log `/tmp/gate-screens.log`). Inclui os casos novos do fluxo botão→diálogo→rodadas.
  - Typecheck: `npm run typecheck` (agregado workspaces + database; log `/tmp/gate-tsc.log`). Os 4 arquivos desta tarefa têm **ZERO** erros TS; os erros remanescentes são pré-existentes na base em `apps/api`, `projects/gerenteagentes/api` e outros projetos fora do escopo (mesma assinatura registrada acima para o cockpit).
  - Build web: `npm run build --prefix apps/web` → OK, rc=0 (log `/tmp/gate-build-web.log`).
  - Fluxo ponta-a-ponta com mock (botão → diálogo → dados das rodadas): coberto pela suíte jsdom de telas (`OperationMapScreen.test.tsx`, descrição “resultado da verificação da subtarefa”), que exercita exatamente esse caminho contra bundle http fake no formato do contrato real. O spec Playwright de paridade existe mas não pôde ser executado neste ambiente por ausência do binário `chrome-headless-shell` no cache compartilhado do Playwright (não-instalável sem tocar estado fora do workspace autorizado); a evidência funcional fica nos testes jsdom + mocks citados.

## Correções de dezembro preservadas

Zero alteração em `projects/gerenteagentes/motor-v3/src` (conferido por
`git diff` na entrega): `failureSignature.ts`, `completionKindBriefing.ts`,
`utf8Truncate.ts` e o fluxo de `budget_resume_count` do WorkerLauncher
permanecem intocados — esta subtarefa só toca web/telas/testes/docs.
