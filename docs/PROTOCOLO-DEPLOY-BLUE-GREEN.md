# Protocolo de Deploy Blue/Green — Biblioteca Global

Este documento descreve **como subir a stack da Biblioteca Global no host** desde o incidente de 22/12/2026 (registrado em [`INCIDENTE-2026-12-22-DEPLOY-PARALELO.md`](./INCIDENTE-2026-12-22-DEPLOY-PARALELO.md)). Ele é autocontido: um humano ou motor que nunca tenha visto o incidente consegue operar o deploy a partir daqui.

## Regra de ouro

**NUNCA rode `docker compose up` cru na raiz do monorepo.** Desde as correções M1/M2/M3, o arquivo `docker-compose.yml` da raiz foi blindado para tornar isso impossível por acidente:

```bash
$ docker compose -f docker-compose.yml config --quiet   # na raiz, sem vars exportadas
# erro intencional, ex.:
# variable is required but was not set: API_HOST_PORT
# use deploy.sh (blue/green)
```

O comportamento é proposital e tem duas camadas:

1. As portas dos serviços de cor (`api`, `web`) exigem variáveis **sem default**: `${API_HOST_PORT:?use deploy.sh (blue/green)}`, `${MOTOR_HOST_PORT:?...}` e `${WEB_HOST_PORT:?...}`. Um up cru falha em segundos com essa mensagem, em vez de herdar silenciosamente as vagas 3003/3010/5174 do slot blue.
2. O campo `name:` do projeto compose deriva da cor obrigatória — `name: "biblioteca-${COMPOSE_COLOR:?use deploy.sh (blue/green)}"` — produzindo exatamente `biblioteca-blue` ou `biblioteca-green`. Um `-p biblioteca-global` explícito ainda vence o campo, mas a identidade canônica passa a ser visível no próprio arquivo.

**Atenção à interpolação eager:** o docker compose v2 interpola o arquivo INTEIRO antes de filtrar serviços. Mesmo operações parciais (`config <servico>`, `up --no-deps chat-universal`) falham sem as vars de cor — não existe "subir só os chats" sem satisfazer a obrigatoriedade. Os scripts oficiais já exportam sentinelas não-vinculantes para esses casos; se você precisar operar manualmente fora dos slots, use o mesmo padrão documentado nos scripts (`API_HOST_PORT=1 MOTOR_HOST_PORT=1 WEB_HOST_PORT=1 COMPOSE_COLOR=legacy`).

## Fluxo canônico

Use sempre um dos dois caminhos abaixo; nenhum deles exige conhecer as portas na mão.

### 1) Via Motor (produção, caminho automático)

O Motor dispara `projects/gerenteagentes/scripts/deploy-blue-green.sh` via SSH com a assinatura posicional canônica:

```
deploy-blue-green.sh $REPO_ROOT $EXPECTED_DEPLOY_COMMIT $DEPLOY_BATCH_ID [base_branch]
# base_branch default: base-desenvolvimento
```

O script resolve o slot ativo pelo state file `/home/alexandre/containers/biblioteca-global/blue-green-state` (chave `active=`), sobe a stack do **outro** slot em `-p biblioteca-{blue,green}`, aguarda API/Motor/Web, troca os upstreams do nginx e só então remove a stack anterior. O MySQL é compartilhado e nunca é recriado por este fluxo.

### 2) Via deploy.sh da raiz (entrada manual única)

```bash
cd /caminho/do/repo            # checkout no host de docker
DEPLOY_HOST_ADDR=<host> ./deploy.sh   # alias mDNS serveria/serveria.local; NUNCA fixar IP DHCP
```

`deploy.sh` sincroniza o checkout com `origin/$BASE_BRANCH` (`git reset --hard`, aborta se houver alterações locais), valida estruturalmente o compose da raiz com as sentinelas não-vinculantes (`config --quiet`) e invoca o `deploy-blue-green.sh`. As portas reais por slot são injetadas pelo próprio blue/green — nada é parametrizado na mão.

## Tabela das variáveis obrigatórias (compose da raiz)

| Variável | Quem define | Valores válidos | Observação |
|---|---|---|---|
| `API_HOST_PORT` | `deploy-blue-green.sh` (slot_values) ou sentinela dos scripts fora de slot | porta pública da API do slot: **3003** (blue) / **3004** (green); sentinela `1` fora de slots | Sem default desde M1 — erro intencional com mensagem «use deploy.sh (blue/green)». Bind `${API_HOST_PORT}:3001`. |
| `MOTOR_HOST_PORT` | idem | **3010** (blue) / **3011** (green); sentinela `1` fora de slots | Bind `${MOTOR_HOST_PORT}:3010`. Leadership do motor (`motor_queue_leadership`, key `motor-queues`) segue esta porta. |
| `WEB_HOST_PORT` | idem | **5174** (blue) / **5175** (green); sentinela `1` fora de slots | Bind `${WEB_HOST_PORT}:80` no nginx interno do web. |
| `COMPOSE_COLOR` | `deploy-blue-green.sh` (`export COMPOSE_COLOR="$slot"`) ou sentinela `legacy` nos passos fora de cor | obrigatoriamente `blue` \| `green`; sentinelas usam `legacy` apenas para satisfazer a obrigatoriedade quando o `-p` real é outro (ex.: bundle de chats em projeto `biblioteca-global`) | Alimenta o campo `name: "biblioteca-${COMPOSE_COLOR:?...}"`. O valor nunca decide portas — as vagas são fixas por slot. |

Serviços base que **não** são porta de slot e mantêm a semântica antiga (projeto compose `biblioteca-global`, override via envs próprias): `mysql`, `minio`, `chat-universal` (`CHAT_UNIVERSAL_HOST_PORT`, default 8084), `chat-proxy` (`CHAT_PROXY_HOST_PORT`, default 8080), além dos legados sob profile `legacy`: `isa-chat` (`ISA_CHAT_HOST_PORT`, default 8082) e `alpha-chat` (`ALPHA_CHAT_HOST_PORT`, default 8083). O bundle de chats é recriado pelo próprio blue/green após a troca de slot, com as sentinelas não-vinculantes acima e `-p "${CHAT_COMPOSE_PROJECT:-biblioteca-global}" --no-deps chat-universal chat-proxy`.

## Preflight de slots órfãos (M2)

Antes do build/`compose up`, o script executa `preflight_target_slots`: inspeciona via socket docker quem detém cada uma das três portas-alvo do slot destino (`docker ps -q --filter publish=<porta>` + `docker inspect` para nome, projeto compose e `StartedAt`).

- **Porta livre ou ocupada por residual do próprio slot-alvo** ⇒ segue (o `down --remove-orphans` subsequente cuida do residual).
- **Ocupada pelo outro slot do par** ⇒ nunca ocorre na prática: as vagas são distintas por design.
- **Ocupada por projeto FORA do par `biblioteca-blue`/`biblioteca-green`** ⇒ **falha imediata**, exit 1 com notificação de falha do lote ao Motor, e diagnóstico nomeado no log: container, projeto compose, porta e `criado_em`. Isso substitui o antigo «Bind for 0.0.0.0:3003 already allocated» ~20 min depois — a colisão é detectada em segundos.

### Quando usar `--reclaim` (decisão humana, logada)

```bash
projects/gerenteagentes/scripts/deploy-blue-green.sh <repo_root> [commit] [batch_id] [--reclaim]
```

Sem a flag, o preflight apenas falha. Com `--reclaim`, cada intrusa encontrada nas portas-alvo é **parada e removida explicitamente**, uma ação por linha no log (`[deploy-blue-green][preflight] reclaim: parando <container> ...`). Use somente quando você confirmou que o ocupante não deve estar naquelas portas (ex.: pilha legada residual). O motor **nunca** envia `--reclaim`; as flags nomeadas são extraídas antes dos posicionais (a flag é aceita antes ou depois dos posicionais), então a assinatura canônica `$1..$4` permanece intacta. A remoção de containers é destrutiva para quem os usa — se o ocupante serve produção ou tem dono humano, escale a decisão antes.

#### Prova controlada do `--reclaim` (sonda manual, opt-in)

Para exercitar o preflight M2 contra Docker **real** sem tocar na stack de produção existe a sonda [`projects/gerenteagentes/scripts/probe-preflight-reclaim.sh`](../projects/gerenteagentes/scripts/probe-preflight-reclaim.sh). Ela é **opt-in manual**: nenhum caminho automático (motor, `deploy.sh`, compose, cron) a invoca; não altera a lógica do `deploy-blue-green.sh` — apenas extrai o bloco de parsing de flags (`# >>> preflight-flags (M2) >>>` … `# <<< preflight-flags (M2) <<<`) e a função `preflight_target_slots()` pelos mesmos marcadores/padrões do harness `motor-v3/test/deploy-blue-green-preflight-slots.test.ts`.

O que a sonda faz, em portas **sintéticas altas** (default 13004/13011/15175 — nunca 3003/3004/3010/3011/5174/5175; ela aborta se houver coincidência):

1. sobe um container intruso descartável (`probe-preflight-reclaim-intrusa-<pid>`, imagem local `nginx:latest`, label `com.docker.compose.project=probe-preflight-reclaim` — projeto fora do par blue/green) prendendo as três portas sintéticas;
2. roda o preflight **sem** `--reclaim` ⇒ exige `rc != 0` com o diagnóstico nomeado (container, projeto, porta, `criado_em`) e a intrusa ainda em execução;
3. roda o preflight **com** `--reclaim` (parseado pelo bloco real de flags) ⇒ exige `rc = 0`, linha `reclaim: parando <container> …`, container ausente de `docker ps -a` e portas livres em `docker ps --filter publish` e `ss -ltn`;
4. compara snapshots `docker ps` do par `biblioteca-blue`/`biblioteca-green` antes/depois (devem ser idênticos) — prova de não-destrutividade;
5. o trap `EXIT` remove o container criado pela sonda e o diretório temporário **inclusive em falha**; `PROBE_FAIL_AFTER_CREATE=1` injeta falha logo após a criação para provar esse cleanup.

Como rodar (no host de docker, com o script ao lado do `deploy-blue-green.sh`; o motor nunca faz isso):

```bash
bash projects/gerenteagentes/scripts/probe-preflight-reclaim.sh
# prova do cleanup em cenário de falha:
PROBE_FAIL_AFTER_CREATE=1 bash projects/gerenteagentes/scripts/probe-preflight-reclaim.sh
```

Requer `bash`, daemon docker acessível, `ss` e a imagem `nginx:latest` já presente no host (a sonda não puxa da rede; override: `PROBE_INTRUDER_IMAGE`). **Evidência registrada (2026-12-23, host ServerIA):** [`docs/evidencias/probe-preflight-reclaim-2026-12-23.md`](./evidencias/probe-preflight-reclaim-2026-12-23.md) — sem `--reclaim`: `rc=1` com diagnóstico nomeado citando container/projeto/porta/`criado_em` reais; com `--reclaim`: intrusa parada e removida, portas sintéticas livres, `rc=0`; `biblioteca-blue-api-1`/`biblioteca-blue-web-1` idênticos antes/depois; nenhum artefato da sonda permaneceu no host (inclusive no cenário de falha injetada). Sem divergência entre o Docker real e a cobertura stub do harness.

## Vigilância contínua (M3 — SlotOwnershipWatchdog)

O Monitor v3 mantém um ciclo passivo de posse dos slots (`src/monitor/slotOwnership.ts`, wired em `start.ts` pós-boot-sweep):

- **(a)** Todo container publicado nas portas do par {blue 3003/3010/5174 ∪ green 3004/3011/5175} precisa pertencer ao projeto compose `biblioteca-blue` ou `biblioteca-green`. Intruso ⇒ alerta nomeado; container do par publicando portas das duas cores simultaneamente ⇒ violação de identidade.
- **(b)** O holder vigente do lease `motor_queue_leadership['motor-queues']` precisa estar na cor ativa declarada no state file `blue-green-state`. Holder fora da cor ⇒ alerta.

Transporte: SSH canônico do motor para o host de docker (`MOTOR_DEPLOY_SSH_TARGET`, default `alexandre@host.docker.internal`; identidade `MOTOR_DEPLOY_SSH_IDENTITY`, default `/root/.ssh/id_ed25519`) — as envs já são repassadas pelo compose raiz ao serviço api. Intervalo configurável via `MOTOR_SLOT_WATCHDOG_INTERVAL_MS` (default 5 min, piso 30 s). Canal do alerta: chat da tarefa operacional com external id default `task-p1-1336` (override `MOTOR_SLOT_WATCHDOG_TASK_EXTERNAL_ID`), deduplicado por marcador estável `[motor-v3:slot-watchdog:<kind>:<digest>]` + evento estruturado `slot_ownership_violated`.

**O que a vigilância deliberadamente NÃO faz:** não para containers, não remove ninguém, não reescreve o state file, não tenta reclaim e nunca atua sobre o lease. É observação pura — violação vira alerta nomeado para decisão humana. Falha de transporte, state file ausente/sem cor ou pool indisponível resultam em adiamento silencioso com motivo explícito no log (nunca alerta falso, nunca derruba o loop nem o boot). Container sem porta publicada fica fora do check (a posse real pode ser outro processo na máquina).

## Notas importantes

### `infra/docker/compose.biblioteca.yaml` está OBSOLETO

Este arquivo de infra **não é mais o compose usado pelos deploys**: desde pelo menos dezembro/2026 ele ficou desatualizado em relação ao compose da raiz (falta dos mounts do openclaw-console/chaves exigidos pelo preflight do Motor v3 ⇒ `repo_inacessivel`; sem `--env-file`, interpola blanks porque procura `.env` junto ao arquivo). O canônico é o **`docker-compose.yml` da raiz**, consumido pelo blue/green com `-p biblioteca-{blue,green}` e pelas sentinelas documentadas acima. Não use o yaml de infra para subir a stack; se for mexer nele, trate como referência legada.

### Serviço residual «legacy» e o bloqueio #5340

O incidente 22/12 envolveu a pilha residual servida sob o projeto compose `biblioteca-global` — containers `biblioteca-global-api-1`/`biblioteca-global-web-1`, origem do estado que travou os deploys (**bloqueio #5340**, task-p1-1336) até a correção manual das ~19:55. Hoje existe um serviço residual separado chamado **«legacy»** (`profiles: ['legacy']`) no compose da raiz, mantido para rollback até o aceite humano da paridade; ele é baixado no fluxo normal e só sobe explicitamente (`docker compose --profile legacy up isa-chat`). O smoke legado pós-troca do script já tolera containers ausentes (profile baixada ⇒ pulo explícito, sem falso alerta). Containers desse tipo nas portas públicas são exatamente o padrão de intruso que M2/M3 agora detectam por nome.

## Verificação rápida pós-deploy

```bash
# slot ativo declarado
cat /home/alexandre/containers/biblioteca-global/blue-green-state   # active=blue|green
# posse das portas (deve listar apenas biblioteca-blue-* ou biblioteca-green-*)
docker ps --format '{{.Names}}\t{{.Ports}}' | grep -E ':(3003|3004|3010|3011|5174|5175)'
# saúde via nginx público
curl -sS -o /dev/null -w '%{http_code}\n' http://localhost:<porta-web-do-slot>/health
```

Qualquer container fora do par nas portas acima ⇒ siga o diagnóstico do preflight (M2) ou aguarde o alerta do watchdog (M3); a decisão de remover/mover é humana e registrada no log do lote quando há `--reclaim`.
