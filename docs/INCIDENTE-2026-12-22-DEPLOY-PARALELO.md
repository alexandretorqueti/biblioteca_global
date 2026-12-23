# INCIDENTE 2026-12-22 — Deploy paralelo sem protocolo blue/green (colisão de slots/portas)

**Status:** corrigido em código (M1/M2/M3, tarefa `blindagem-deploy-slots-1`). Este documento registra a linha do tempo, a causa raiz e as correções para que o incidente não se repita e para que qualquer pessoa consiga diagnosticar um cenário semelhante no futuro.

## Resumo executivo

Em 22/12/2026, por volta das **~12:46 (GMT-3 / 15:46Z)**, um deploy paralelo manual rodou o `docker-compose.yml` da **raiz do monorepo** com um `docker compose up -d --build` cru, **sem o protocolo blue/green**. Como o arquivo tinha defaults perigosos (`${API_HOST_PORT:-3003}`, `${MOTOR_HOST_PORT:-3010}`, `${WEB_HOST_PORT:-5174}`) e o nome do projeto compose derivava da pasta (`biblioteca-global`, via `-p` implícito), a stack subiu **sentada nas vagas do slot blue** (portas públicas 3003/3010/5174) e ainda **assumiu a liderança do motor** através do lease `motor_queue_leadership` (key `motor-queues`). Consequência: todos os deploys canônicos blue/green falharam com `Bind for 0.0.0.0:3003 already allocated` — `deploy_requests` **666/1336** e **667/1335**, tarefas exibidas como bloqueadas (**bloqueio #5340**, `deploy_failed`, task-p1-1336) — até a janela de correção manual das **~19:55**.

## Linha do tempo (22/12/2026, horário local GMT-3)

| Hora | Evento |
|---|---|
| ~12:46 | Deploy paralelo manual: `docker compose up -d --build` cru na raiz do monorepo, fora do protocolo blue/green. Defaults herdaram as portas públicas 3003/3010/5174; projeto compose = nome da pasta (`biblioteca-global`). A stack ocupou o slot **blue** e assumiu a liderança do motor via lease `motor-queues`. Evidência no host: containers `biblioteca-global-api-1`/`biblioteca-global-web-1` com `StartedAt` 15:46:56Z (~12h46 local), label `com.docker.compose.project=biblioteca-global`, config_files = compose da raiz. |
| tarde | Deploys canônicos do motor passam a falhar com «Bind for 0.0.0.0:3003 failed: port is already allocated» — colisão **determinística**: state file `blue-green-state` dizia `active=green`, logo o script mirava o slot **blue**, cujas portas públicas estavam exatamente ocupadas pela pilha paralela. Retry sozinho falharia de novo (não era caso dos itens #3/#11/#12/#13/#20 do catálogo de soluções). Registros: `deploy_requests` 666/1336 e 667/1335; bloqueio **#5340** (`deploy_failed`) na task-p1-1336; família confirmada também em b5341 (mesma colisão, batch `deploy-f37a662f`). Produção permaneceu saudável durante o incidente (nginx → green :5175/:3004, chats respondendo 200). |
| ~19:55 | Janela de correção manual: liberação das portas pela pilha legada/paralela; deploys voltaram a funcionar. A decisão de derrubar/mover a stack que servia produção pertence ao Alexandre (o deploy faz `git reset --hard origin/base-desenvolvimento` no checkout bind-montado pela pilha + janela de 502 nos consumers da API — não é ação automática segura). |

## Causa raiz

Três mecanismos somados tornaram o erro possível **e silencioso até estourar**:

1. **Defaults perigosos no compose da raiz.** `${API_HOST_PORT:-3003}` / `${MOTOR_HOST_PORT:-3010}` / `${WEB_HOST_PORT:-5174}` permitiam que um `docker compose up` cru herdasse exatamente as portas públicas do slot blue, sem nenhum aviso.
2. **Nome de projeto derivado da pasta.** Sem `-p biblioteca-{blue,green}`, o compose usava `biblioteca-global` (nome do diretório) — identidade fora do par canônico, invisível para quem olhava só `docker ps`.
3. **Ausência de verificação prévia de posse dos slots.** O script azul/green só descobria a colisão ~20 minutos depois, no `compose up`, com o erro cru de bind — e o lease `motor-queues` podia ser assumido por qualquer processo/API que subisse nas portas do motor, desviando a liderança para a stack errada.

Além disso, a interpolação do docker compose v2 é **eager**: mesmo operações parciais (`config <servico>`, `up --no-deps chat-universal`) interpulam o arquivo inteiro antes de filtrar serviços — ou seja, não havia como "operar só os chats" sem satisfazer as variáveis de cor (lição provada em host no dia 22/12 e incorporada às sentinelas dos scripts).

## Correções implementadas (tarefa blindagem-deploy-slots-1)

### M1 — Compose da raiz sem defaults de porta + identidade de cor obrigatória

Commit `60e9ee72` (`docker-compose.yml`, `deploy.sh`, `projects/gerenteagentes/scripts/deploy-blue-green.sh`):

- Portas de cor agora exigem variável **sem default**, com mensagem: `${API_HOST_PORT:?use deploy.sh (blue/green)}`, idem `MOTOR_HOST_PORT` e `WEB_HOST_PORT`. Um `docker compose up` cru falha imediatamente com erro claro em vez de sentar numa vaga alheia.
- Identidade forçada pelo campo `name: "biblioteca-${COMPOSE_COLOR:?use deploy.sh (blue/green)}"` — produz exatamente `biblioteca-blue`/`biblioteca-green`; `-p` explícito continua vencendo o campo.
- Serviços base do mesmo arquivo (`mysql`, `minio`, `chat-universal`, `isa-chat`, `alpha-chat`, `chat-proxy`) mantiveram a semântica de sempre: vivem no projeto `biblioteca-global` (`CHAT_COMPOSE_PROJECT`) e não são porta de slot; nada foi removido ou reposicionado.
- Como a interpolação é eager, os scripts que operam fora dos slots exportam **sentinelas não-vinculantes** antes de tocar no compose da raiz: `deploy.sh` (validação estrutural `config --quiet`) usa `API_HOST_PORT=1 MOTOR_HOST_PORT=1 WEB_HOST_PORT=1 COMPOSE_COLOR=legacy`; o bundle de chats em `deploy-blue-green.sh` faz o mesmo com `--no-deps chat-universal chat-proxy -p biblioteca-global`. Os bindings reais dos chats vêm de `CHAT_UNIVERSAL_HOST_PORT`/`CHAT_PROXY_HOST_PORT`.

Regressão: `projects/gerenteagentes/motor-v3/test/compose-portas-cor-obrigatorias-m1.test.ts`.

### M2 — Preflight de slots órfãos no deploy-blue-green.sh

Commit `a0f8ad69` (`projects/gerenteagentes/scripts/deploy-blue-green.sh`, função `preflight_target_slots`):

- Antes do build/`compose up`, inspeciona via socket docker quem detém as portas-alvo do slot destino (`NEW_API_PORT`/`NEW_MOTOR_PORT`/`NEW_WEB_PORT`).
- Se pertencerem a projeto **fora do par** `biblioteca-blue`/`biblioteca-green`: **falha imediata** (exit 1, notificação de falha do lote ao Motor) com diagnóstico nomeado no log do lote — container, projeto compose, porta e `criado_em` (`StartedAt`) — em vez do erro cru de bind ~20 min depois.
- Residual do próprio slot-alvo é tolerado (o `down --remove-orphans` subsequente cuida); o outro slot do par usa portas distintas por design e nunca é intruso.
- Flag opt-in manual **`--reclaim`**: para e remove cada intrusa explicitamente, registrando cada ação no log; sem a flag o comportamento é só-falha. A assinatura posicional canônica do motor (`$1=repo_root $2=expected_commit $3=batch_id $4=base_branch`) permanece intacta — as flags nomeadas são removidas antes da atribuição dos posicionais e **o motor nunca envia `--reclaim`**.

Regressão: `projects/gerenteagentes/motor-v3/test/deploy-blue-green-preflight-slots.test.ts`.

### M3 — Vigilância de posse no Monitor (SlotOwnershipWatchdog)

Commits `88302f54` + refinamentos `d7422f7b` (`projects/gerenteagentes/motor-v3/src/monitor/slotOwnership.ts`, wiring em `src/start.ts`, barrel `src/monitor/index.ts`):

- Ciclo periódico (default 5 min, piso 30 s via `MOTOR_SLOT_WATCHDOG_INTERVAL_MS`; boot sweep imediato) que verifica duas invariantes de posse no host, por SSH canônico (`MOTOR_DEPLOY_SSH_TARGET`/`MOTOR_DEPLOY_SSH_IDENTITY`, mesmas envs do `RemoteBlueGreenDeployer`; nenhum docker.sock montado):
  - **(a) Posse de portas:** todo container publicado nas portas do par ({blue} 3003/3010/5174 ∪ {green} 3004/3011/5175) precisa ter label `com.docker.compose.project ∈ {biblioteca-blue, biblioteca-green}`. Intruso ⇒ alerta nomeado (`porta_intrusa`); container do par publicando portas das **duas** cores ao mesmo tempo ⇒ violação de identidade (`dual_color_no_mesmo_container`).
  - **(b) Holder do lease na cor ativa:** holder de `motor_queue_leadership['motor-queues']` cruzado com os hostnames dos containers da cor ativa lida do state file `blue-green-state`. Holder fora da cor ativa ⇒ alerta (`holder_lease_cor_inativa`).
- Alertas deduplicados por marcador estável `[motor-v3:slot-watchdog:<kind>:<digest>]` (primitiva canônica `insertDeduplicatedChatMessage`) no chat da tarefa operacional — external id default `task-p1-1336` (override via `MOTOR_SLOT_WATCHDOG_TASK_EXTERNAL_ID`) — mais evento estruturado `slot_ownership_violated`.
- Falha de transporte, state file ausente/sem cor ou pool indisponível ⇒ adiamento silencioso com motivo explícito (`state_file_sem_cor_ativa`, `transporte_ssh_inspect`, etc.) — nunca alerta falso, nunca derruba o loop nem o boot.

Regressão: `projects/gerenteagentes/motor-v3/test/slot-ownership-watchdog.test.ts` (9 testes).

## Evidências

- Investigação original citada nas notas de contexto do dia: `memory/2026-12-22-investigacao-posdeploy.md` (referenciada por `memory/2026-12-22-contexto-cadastro-banco-projeto-canonical.md` e `memory/2026-12-22-task-postdeploy-claim-cycle-resiliencia-banco.md`).
- Bloqueio **#5340** (`deploy_failed`, task-p1-1336): colisão determinística de slot/portas; análise completa em memória da agente bibliotecária `memory/2026-12-22-monitor-bloqueio-deploy-failed-task-p1-1336-colisao-portas-slot.md` (mesma família registrada também no b5341/batch `deploy-f37a662f`, log `/tmp/biblioteca-global-deploy-f37a662f-*.log` no host).
- Log do host com o bind failure: «Bind for 0.0.0.0:3003 failed: port is already allocated», ocupante `biblioteca-global-api-1`/`biblioteca-global-web-1` recriados às 15:46:56Z (~12h46 local), sem labels de cor, projeto compose `biblioteca-global`.

## Protocolo resultante

Como subir a stack a partir de agora — vars obrigatórias, preflight, `--reclaim` e vigilância — está documentado em [`PROTOCOLO-DEPLOY-BLUE-GREEN.md`](./PROTOCOLO-DEPLOY-BLUE-GREEN.md).
