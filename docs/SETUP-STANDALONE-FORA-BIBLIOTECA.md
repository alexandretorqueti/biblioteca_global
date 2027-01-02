# Setup standalone — projetos fora da biblioteca-global

Task **task-p2-1429** (setup 'Iniciar Desenvolvimento' suporta projetos fora do caminho da ISA sem criar ambiente). Documento curto e canônico deste fluxo; referências de código conferem com a implementação entregue nas subtarefas 1–4.

## 1. Gatilhos — quando um projeto é standalone

O setup muda de comportamento a partir de dois campos em `projeto_motor_config`:

| Campo | Valor | Efeito no gate |
|---|---|---|
| `project_layout` | `'standalone'` | checklist próprio (`repoInspected`/`analystContext`/`commitPush`) + artefato na raiz do repo (não em `<repo>/projects/<slug>`); layout NUNCA derivado por autodescoberta |
| `deploy_kind` | `'manual'` | dispensa o `smoke_test` (sem deploy próprio não há o que smoke-testar) |

A dispensa é determinística: `setupSmokeTestWaived(layout, deployKind)` retorna `true` **somente** para `layout='standalone' && deployKind='manual'`. Qualquer outro valor de `deploy_kind` (inclusive ausente/NULL) mantém a exigência de smoke HTTP 2xx real contra o deploy PRÓPRIO do projeto. Monorepo permanece byte-a-byte idêntico ao comportamento anterior (NFR: sem regressão em gerenteagentes/nicapetshop).

- Constante da dispensa: `SETUP_SMOKE_WAIVED_DEPLOY_KIND = 'manual'` — `projects/gerenteagentes/motor-v3/src/setup/ProjectSetupGate.ts`.
- Missão de setup standalone: `montarMissaoSetupStandalone()` em `projects/gerenteagentes/api/gerenteagentes.service.ts` (projetos com `project_layout='standalone'` nunca passam pelo scaffold blue-green; também não criam tarefa setup duplicada nem exigem ambiente no botão "Iniciar Desenvolvimento" — as tarefas dependentes seguem pelo preflight normal, ver §6).

## 2. Os 4 procedimentos básicos (sem criar ambiente)

O setup standalone executa APENAS os procedimentos abaixo — proibido scaffold, criação de `projects/<slug>` na biblioteca, schema-registry, banco `projeto_<id>`, Dockerfiles ou containers do monorepo:

1. **Repo de trabalho (bind + branch):** verificar que o `repo_path` está acessível AO CONTAINER DO MOTOR (bind mount); validar a branch com `git -C <repo> rev-parse --verify <branch_trabalho>`. Repo inacessível ⇒ bloqueio canônico (§5), jamais clone alternativo nem alteração de compose. Branch inexistente ⇒ bloqueio explícito (`branch_trabalho_invalida`).
2. **Artefato de contexto:** exigir `docs/CONTEXTO-ANALISTA.md` NA RAIZ do repo standalone (mesmo artefato que o preflight do ConsoleAnalystRunner exige — sem ele toda tarefa dependente falha ao iniciar a análise). Se ausente, gerar minuta mínima (identidade/escopo, repo/branch/layout, arquitetura real resumida, comandos de verificação reais do package.json) e commitar na branch de integração do setup. Lista canônica: `REQUIRED_SETUP_ARTIFACTS = ['docs/CONTEXTO-ANALISTA.md']` em `ProjectSetupGate.ts`; validação em disco por `validateProjectSetupArtifacts(projectDir)`; resolução do diretório por `resolveSetupProjectDir(repoPath, slug, layout='standalone')` (raiz do repo para standalone vs `<repoRoot>/projects/<slug>` para monorepo).
3. **Gates básicos condicionais:** rodar `build_command` e `unit_test_command` do projeto quando cadastrados no `projeto_motor_config`, registrando resultados na evidência (`gates.build` / `gates.unit_test` com command/exit_code/resumo). Comando NÃO cadastrado ⇒ omitir o gate; ausência não reprova o setup. Gate definido que falhou (exit_code ≠ 0) ⇒ bloqueio com a razão e log resumido.
4. **Evidência JSON + conclusão pelo MESMO gate determinístico:** produzir o bloco JSON (§3) no resultado da subtarefa de setup; a conclusão passa por `validateSetupCompletion({evidence, projectDir, layout, deployKind})` — mesma função do fluxo monorepo, ciente de standalone/deploy_kind (`motor-v3/src/setup/ProjectSetupGate.ts`). Consumidores idempotentes: `SetupCompletionConsumer.ts` (promove candidatos com smoke OU checklist standalone válido conforme a dispensa) e sweeper/reconciliação; promoção de candidato via `isValidSetupEvidenceCandidate(parsed, {smokeTestWaived})`.

## 3. Schema de evidência standalone

### Sem smoke (`deploy_kind='manual'`) — formato ensinado pela missão

```json
{
  "checklist": { "repoInspected": true, "analystContext": true, "commitPush": true },
  "gates": {
    "build":     { "command": "...", "exit_code": 0, "resumo": "<últimas linhas>" },
    "unit_test": { "command": "...", "exit_code": 0, "resumo": "<últimas linhas>" }
  },
  "origem": "setup_standalone_sem_ambiente"
}
```

- Os três itens do checklist devem ser `true`; `agentLink`, se presente, deve ser `true`.
- NÃO produzir `smoke_test`: o gate o dispensa. Se vier presente mesmo assim, o formato continua validado (url/method/status 2xx/timestamp).
- Procedência auditável: quando aprovado sem smoke, a evidência persistida recebe/aceita `origem` — a marca canônica é `SETUP_STANDALONE_EVIDENCE_ORIGIN = 'setup_standalone_sem_ambiente'` (`ProjectSetupGate.ts`). Persistida junto de `setup_status='verified'` + `setup_verified_at`.

### Com smoke (standalone COM deploy próprio: `deploy_kind ≠ 'manual'`)

Mesmo checklist standalone + gates, MAIS `smoke_test` HTTP 2xx REAL contra o ambiente PRÓPRIO do projeto (nunca contra o stack da biblioteca):

```json
{
  "checklist": { "repoInspected": true, "analystContext": true, "commitPush": true },
  "gates": { "...": "..." },
  "smoke_test": { "url": "http://...", "method": "GET", "status": 200, "response_body": "...", "timestamp": "<ISO>" },
  "origem": "setup_standalone_com_deploy"
}
```

Reprova se faltar `smoke_test` ou qualquer campo for inválido (`validateProjectSetupEvidence`: url/method string não vazia, status inteiro 2xx, timestamp ISO parseável).

## 4. Erro canônico de bind ausente — e onde corrigir

Quando o `repo_path` não resolve em nenhum candidato host↔container (original + mapeamento via `mapHostRepoPathToContainer`), `resolveSetupProjectDir` lança a mensagem canônica (também espelhada na rota de re-verificação):

> `repositório inacessível no container do Motor: <path> — bind ausente no compose (monte o repo_path como volume no container do Motor; ver /data/workspace/INFRA.md)`

O Motor **não altera** compose/OpenClaw: a correção é humana/infrastutural — montar o diretório como volume no container do Motor seguindo `/data/workspace/INFRA.md`. Na rota oficial (§5) isso vira razão explícita `'bind ausente...'`, nunca HTTP 500. Repo sem path cadastrado ⇒ erro distinto: `repo_path do projeto ausente para slug '<slug>'`.

## 5. Rota oficial de re-verificação de setup (POST) — sanar 'failed' herdado sem SQL manual

Responde à pergunta do caso painel (30/12/2026, resolvido com SQL manual replicando o grandfathering do consoleopenclaw): hoje existe caminho oficial.

- **Método e rota:** `POST /gerenteagentes/projetos/:id/setup/reverify`
- **Autorização:** JWT + escopo de projeto (`JwtAuthGuard` + `ProjectScopeGuard`) + roles `admin|gerente|operador`; alvo = `:id` numérico da tabela canônica de projetos. Controller: `projects/gerenteagentes/api/gerenteagentes.controller.ts` (`reverifySetup`). Service: `reverifyProjectSetup()` em `projects/gerenteagentes/api/gerenteagentes.service.ts`.
- **Decisão:** espelho fiel do fluxo canônico em `projects/gerenteagentes/api/setup-reverify-espelho.ts` (`avaliarReverifySetup`) — a API NestJS roda CommonJS via swc e não importa motor-v3 (ESM) em runtime; a duplicação é deliberada e travada por teste de paridade (`api/__tests__/setup-reverify-paridade.spec.ts`, compara constantes/predicados/gates sobre os mesmos fixtures). Qualquer mudança em `motor-v3/src/setup/*` DEVE ser replicada no espelho.
- **Entradas avaliadas** (ordem): 1º candidato JSON válido nas subtarefas verified da tarefa setup canônica `setup-<slug>` (por id); fallback para a evidência persistida em `projetos_captados.setup_evidence` SOMENTE se passar pelo mesmo predicado de candidata; depois gate combinado com artefatos em disco (`validateSetupCompletion`) ciente de layout/deploy_kind, incluindo a derivada monorepo quando aplicável.
- **Semântica idempotente:**
  - projeto já `'verified'` ⇒ **no-op auditado** (evento `setup_reverify_skipped`, outcome `skipped_already_verified`) — re-verificação NUNCA rebaixa um verificado; 'verified' só sai por nova execução da missão de setup;
  - aprovado ⇒ `setup_status='verified'` + `setup_verified_at` + evidência com procedência da rota (`origem_rota: 'setup_reverify'`; usa a persistida também marca `evidence_source: 'setup_evidence_persistida'`; carimba `reverified_at`) e libera as tarefas retidas pelo gate de setup com o MESMO mecanismo/critério do fluxo canônico (só bloqueios `setup_not_verified:%` resolvidos + resume via outbox, sem criar tarefa duplicada);
  - reprovado ⇒ permanece/volta a `'failed'` com `setup_error` descritivo (razões do gate; orientação de schema smoke_test quando a razão envolve smoke; repo inacessível vira a mensagem §4, nunca 500).
- **Auditoria:** evento `setup_reverified`/`setup_reverify_failed` em `tarefa_eventos` (quem pediu, resultado, razões) + mensagem legível no chat da tarefa de setup (best-effort — falha nunca reverte o fato registrado).
- **Resposta:** `{ setupStatus, reasons?, releasedTasks: [{taskId, externalId}] }`.

## 6. Diferenças para monorepo

| Aspecto | Monorepo | Standalone (`deploy_kind='manual'`) |
|---|---|---|
| Diretório alvo dos artefatos | `<repoRoot>/projects/<slug>` | raiz do próprio repo (`resolveSetupProjectDir`) |
| Checklist exigido | `structure`, `configSchemaMigrations`, `registries`, `repoPath` (+ derivável do disco) | `repoInspected`, `analystContext`, `commitPush` (NUNCA derivado) |
| Smoke test HTTP 2xx | obrigatório sempre | dispensado; opcional e validado se presente |
| Procedimentos da missão | scaffold completo (schema.ts/config/migrations/registries/Dockerfiles/agente gateway…) | apenas os 4 básicos (§2); proibido tocar a biblioteca-global |
| Conclusão verified ⇒ dispatch de tarefas | normal após checklist+smoke+artefato ok | mesmo gate determinístico adaptado; botão "Iniciar Desenvolvimento" despacha normalmente — sem tarefa setup duplicada e sem exigir ambiente; preflight das dependentes exige só o artefato §2.2, que o procedimento 2 garante |

## 7. Precedente: caso painel (30/12/2026)

O projeto **painel** (id=19, layout standalone, repo fora do monorepo) ficou com `setup_status='failed'` porque o preflight reprova projetos que nunca passaram pelo fluxo da ISA (`project_setup_preflight_failed`) e não existia rota oficial de correção — o estado foi resolvido manualmente por SQL replicando o grandfathering do consoleopenclaw. A partir desta entrega, esse cenário é sanável pela rota POST §5 (re-executa o mesmo gate canônico ciente de standalone/manual), sem SQL manual nem promoção fora do contrato.

## 8. Índice de fluxos relacionados

- Configurações operacionais do Motor v3 (inclui timeouts/fallbacks do smoke): `projects/gerenteagentes/docs/MAPEAMENTO-CONFIGURACOES-MOTOR.md`.
- Briefs históricos do ciclo de setup idempotente/evidência: `projects/gerenteagentes/docs/BRIEF-TAREFA-SETUP-IDEMPOTENTE-E-EVIDENCIA.md`, `BRIEF-TAREFA-VISIBILIDADE-SETUP-NOT-VERIFIED.md`.
- Infraestrutura/binds host↔container: `/data/workspace/INFRA.md`.
