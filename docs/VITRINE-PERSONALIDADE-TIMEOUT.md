# Vitrine IA — timeout do gerador de personalidades (`VITRINE_PERSONALIDADE_TIMEOUT_MS`)

_Registrado em 2026-12-09 (tarefa: fix do bloqueio final do E2E do pagamento real, pedido 208)._

## Por que o default é 300000 ms (e não 120000)

O valor anterior (120000) impunha 2 minutos ao `PersonalidadeForjadorAdapter`, mas uma
forja real no console leva **~5 minutos**: o agente `definicao-personalidade-agentes`
(qwen) gera ~8KB de conteúdo (`SOUL.md` / `IDENTITY.md` / `AGENTS.md`) antes de
responder. Resultado ao vivo em 2026-12-09: `PersonalidadeTransporteError
"Forjador nao respondeu em 120000 ms"`, esgotando as 5 tentativas do
`VitrineProvisionamentoWorker` sem nunca persistir a personalidade
(`core.personas_forjadas` id=11 `failed`, `soul_md=NULL`; a resposta completa do
forjador existia na sessão do console).

O default foi elevado para **300000** em `docker-compose.yml`,
`infra/docker/compose.biblioteca.yaml` e `.env.example`. A faixa aceita pelo código é
**1000..1800000 ms** (`apps/api/src/config/env.service.ts:387-393`, getter
`vitrinePersonalidadeTimeoutMs` — `required()`, sem default no TypeScript).

## Decisão do item opcional: MANTER `required()` explícito — NÃO derivar de `FORJADOR_TIMEOUT_MS`

Avaliada e **rejeitada** a derivação `VITRINE_PERSONALIDADE_TIMEOUT_MS = f(FORJADOR_TIMEOUT_MS)`.
Justificativa em código (as duas chaves medem coisas diferentes, em camadas diferentes):

1. **`FORJADOR_TIMEOUT_MS`** (default 1740000, `env.service.ts:245-251`) é o teto do
   **polling interno do Forjador**: `ForjadorService.waitForCompletion` usa
   `Date.now() + this.env.forjadorTimeoutMs` como deadline do laço que observa o
   run do agente (`apps/api/src/modules/forjador/forjador.service.ts:109-110`).
2. **`VITRINE_PERSONALIDADE_TIMEOUT_MS`** é o **prazo ponta-a-ponta da forja visto pela
   vitrine**: aplicado por `Promise.race` no `comPrazo` do
   `PersonalidadeForjadorAdapter` (`apps/api/src/modules/vitrine-personalidade/personalidade.forjador.adapter.ts:84`
   — chamada em `enviar`, e `:100` — implementação com `setTimeout`/`clearTimeout`),
   alimentado em `personalidade.service.ts:79` (`const timeoutMs = this.env.vitrinePersonalidadeTimeoutMs`).

Derivar uma chave da outra criaria acoplamento falso (mudar o teto do polling do
Forjador silenciosamente mudaria o SLA da vitrine) e **quebraria o contrato testado**
de ausência-lança: `apps/api/src/modules/vitrine-personalidade/__tests__/personalidade.service.spec.ts:225-229`
exige que variável ausente/inválida falhe nomeando `VITRINE_PERSONALIDADE_TIMEOUT_MS`
(RF-22: provedor/timeout selecionáveis só por configuração, sem default literal no código).

## Propagação (sobreviver a switches blue-green)

A chave é propagada com default 300000 nos dois composes:

- `docker-compose.yml` (raiz — stack viva) → `VITRINE_PERSONALIDADE_TIMEOUT_MS: ${VITRINE_PERSONALIDADE_TIMEOUT_MS:-300000}`
- `infra/docker/compose.biblioteca.yaml` → mesma linha

O valor efetivo de produção vem do `.env` da raiz do repositório canônico
(deploy blue-green); ao ajustar, manter `>= 300000` e `<= 1800000`.
